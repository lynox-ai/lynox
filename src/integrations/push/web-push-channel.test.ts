import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('web-push', () => ({
  default: {
    generateVAPIDKeys: vi.fn(() => ({ publicKey: 'pub', privateKey: 'priv' })),
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(async () => undefined),
  },
}));

import webPush from 'web-push';
import Database from 'better-sqlite3';
import { MAX_MANDATE_SUBSCRIPTIONS, WebPushNotificationChannel } from './web-push-channel.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';

let dataDir: string;
let channel: WebPushNotificationChannel;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), 'lynox-webpush-test-'));
	channel = new WebPushNotificationChannel(dataDir);
	channel.subscribe('https://push.example/abc', 'p256dh-key', 'auth-key', OWNER_PRINCIPAL);
	(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
	(webPush.sendNotification as ReturnType<typeof vi.fn>).mockImplementation(async () => undefined);
});

afterEach(async () => {
	await rm(dataDir, { recursive: true, force: true });
});

describe('WebPushNotificationChannel — msg.data passthrough', () => {
	it('forwards channel-specific data (e.g. itemId) into the rendered payload', async () => {
		await channel.send({
			title: 'Inbox',
			body: 'New mail',
			priority: 'normal',
			data: { itemId: 'inb_42' },
		});
		const sendArgs = (webPush.sendNotification as ReturnType<typeof vi.fn>).mock.calls[0];
		const payload = JSON.parse(sendArgs?.[1] as string) as { data: Record<string, unknown> };
		expect(payload.data.itemId).toBe('inb_42');
		expect(payload.data.priority).toBe('normal');
	});

	it('does NOT let caller-supplied data.priority override the typed priority field', async () => {
		await channel.send({
			title: 'Inbox',
			body: 'New mail',
			priority: 'high',
			// A caller crafted (or copy-pasted) `data` with overlapping keys —
			// the channel must keep the typed `priority` as authoritative.
			data: { itemId: 'inb_42', priority: 'low' },
		});
		const sendArgs = (webPush.sendNotification as ReturnType<typeof vi.fn>).mock.calls[0];
		const payload = JSON.parse(sendArgs?.[1] as string) as { data: Record<string, unknown> };
		expect(payload.data.priority).toBe('high');
		expect(payload.data.itemId).toBe('inb_42');
	});

	it('omits data passthrough when msg.data is undefined (no extra keys)', async () => {
		await channel.send({
			title: 'Inbox',
			body: 'New mail',
			priority: 'normal',
		});
		const sendArgs = (webPush.sendNotification as ReturnType<typeof vi.fn>).mock.calls[0];
		const payload = JSON.parse(sendArgs?.[1] as string) as { data: Record<string, unknown> };
		// JSON.stringify drops undefined values, so taskId is absent when
		// the caller didn't set one. Only `priority` survives.
		expect(Object.keys(payload.data).sort()).toEqual(['priority']);
	});
});

describe('WebPushNotificationChannel — tag', () => {
	it('gives two untagged messages sent in the same millisecond tags of their own, so neither replaces the other', async () => {
		const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
		try {
			await Promise.all([
				channel.send({ title: 'a', body: 'a', priority: 'normal' }),
				channel.send({ title: 'b', body: 'b', priority: 'normal' }),
			]);
		} finally {
			now.mockRestore();
		}
		const tags = (webPush.sendNotification as ReturnType<typeof vi.fn>).mock.calls
			.map((call) => (JSON.parse(call[1] as string) as { tag: string }).tag);
		expect(tags).toHaveLength(2);
		expect(new Set(tags).size).toBe(2);
	});

	it('keeps a caller\'s taskId as the tag', async () => {
		await channel.send({ title: 'a', body: 'a', priority: 'normal', taskId: 'lynox-approval-queue' });
		const payload = JSON.parse((webPush.sendNotification as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string) as { tag: string };
		expect(payload.tag).toBe('lynox-approval-queue');
	});
});

describe('WebPushNotificationChannel — outcome', () => {
	it('reports delivered when a subscription accepted the push', async () => {
		expect(await channel.send({ title: 't', body: 'b', priority: 'normal' })).toBe('delivered');
	});

	it('reports no_recipient with no subscription: nobody was told, and nothing was tried', async () => {
		channel.unsubscribe('https://push.example/abc');
		expect(await channel.send({ title: 't', body: 'b', priority: 'normal' })).toBe('no_recipient');
		expect(webPush.sendNotification).not.toHaveBeenCalled();
	});

	it('reports no_recipient when the only subscription is gone (404/410), and drops it', async () => {
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
		expect(await channel.send({ title: 't', body: 'b', priority: 'normal' })).toBe('no_recipient');
		expect(webPush.sendNotification).toHaveBeenCalledTimes(1);
		// It was dropped: the next send tries nothing.
		expect(await channel.send({ title: 't', body: 'b', priority: 'normal' })).toBe('no_recipient');
		expect(webPush.sendNotification).toHaveBeenCalledTimes(1);
	});

	it('reports failed, not no_recipient, when a 404 and a refused send meet: a send was tried and did not get through', async () => {
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
		channel.subscribe('https://push.example/second', 'k', 'a', OWNER_PRINCIPAL);
		const send = webPush.sendNotification as ReturnType<typeof vi.fn>;
		send.mockImplementation(async (sub: { endpoint: string }) => {
			throw Object.assign(new Error('x'), { statusCode: sub.endpoint === 'https://push.example/abc' ? 404 : 503 });
		});
		expect(await channel.send({ title: 't', body: 'b', priority: 'normal' })).toBe('failed');
		send.mockImplementation(async () => undefined);
		stderr.mockRestore();
	});

	it('reports failed when every subscription refused it', async () => {
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error('down'), { statusCode: 500 }));
		expect(await channel.send({ title: 't', body: 'b', priority: 'normal' })).toBe('failed');
		stderr.mockRestore();
	});
});

// PRD customer-granted-operator-access §3.13 B3: a subscription a mandate adds is its own and ends
// with the grant it was added under. The owner's subscriptions are the control throughout.
describe('WebPushNotificationChannel — a mandate\'s subscriptions', () => {
	const mandate = (email: string, mandateId: string): RequestPrincipal => ({ kind: 'mandate', email, mandateId });
	const EVA = mandate('eva@example.invalid', 'TEST-MANDATE-1');
	const sendCalls = (): string[] => (webPush.sendNotification as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as { endpoint: string }).endpoint);
	let live: Set<string>;
	let ch: WebPushNotificationChannel;

	beforeEach(() => {
		live = new Set(['TEST-MANDATE-1', 'TEST-MANDATE-2']);
		ch = new WebPushNotificationChannel(dataDir, { isMandateLive: (id) => live.has(id) });
	});

	it('reaches a live mandate\'s device, and after the grant ended neither reaches nor keeps it', async () => {
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('ok');
		await ch.send({ title: 't', body: 'b', priority: 'normal' });
		expect(sendCalls().sort()).toEqual(['https://push.example/abc', 'https://push.example/eva']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		live.delete('TEST-MANDATE-1');
		await ch.send({ title: 't', body: 'b', priority: 'normal' });
		expect(sendCalls()).toEqual(['https://push.example/abc']);
		expect(ch.addedBy('https://push.example/eva')).toBeUndefined();
		// The owner's stays, mandate or not.
		expect(ch.addedBy('https://push.example/abc')).toEqual({ created_by: null });
	});

	it('reports delivered only when one of the owner\'s devices took it, however many of a mandate\'s did', async () => {
		const send = webPush.sendNotification as ReturnType<typeof vi.fn>;
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('ok');
		// Both take it: delivered, and both were reached (the distribution stays as it is).
		expect(await ch.send({ title: 't', body: 'b', priority: 'high' })).toBe('delivered');
		expect(sendCalls().sort()).toEqual(['https://push.example/abc', 'https://push.example/eva']);
		// The owner's device takes it, the mandate's refuses: delivered.
		send.mockClear();
		send.mockImplementation(async (sub: { endpoint: string }) => { if (sub.endpoint === 'https://push.example/eva') throw Object.assign(new Error('boom'), { statusCode: 500 }); });
		expect(await ch.send({ title: 't', body: 'b', priority: 'high' })).toBe('delivered');
		// The owner's device refuses, the mandate's takes it: sent, but not delivered.
		send.mockClear();
		send.mockImplementation(async (sub: { endpoint: string }) => { if (sub.endpoint === 'https://push.example/abc') throw Object.assign(new Error('boom'), { statusCode: 500 }); });
		expect(await ch.send({ title: 't', body: 'b', priority: 'high' })).toBe('reached_others');
		expect(sendCalls()).toContain('https://push.example/eva');
		// The owner's subscription is gone (expired), only the mandate's is left: not delivered either.
		send.mockImplementation(async (sub: { endpoint: string }) => { if (sub.endpoint === 'https://push.example/abc') throw Object.assign(new Error('gone'), { statusCode: 410 }); });
		await ch.send({ title: 't', body: 'b', priority: 'high' });
		send.mockClear();
		send.mockImplementation(async () => undefined);
		expect(await ch.send({ title: 't', body: 'b', priority: 'high' })).toBe('reached_others');
		expect(sendCalls()).toEqual(['https://push.example/eva']);
		// Nobody takes it, and the owner has no subscription left: no_recipient. The mandate's device
		// that refused is not the owner's, so it does not make the owner's notice a failed send.
		send.mockImplementation(async () => { throw Object.assign(new Error('boom'), { statusCode: 500 }); });
		expect(await ch.send({ title: 't', body: 'b', priority: 'high' })).toBe('no_recipient');
		// With an owner's device again, and it refuses too: failed.
		expect(ch.subscribe('https://push.example/abc2', 'k', 'a', OWNER_PRINCIPAL)).toBe('ok');
		expect(await ch.send({ title: 't', body: 'b', priority: 'high' })).toBe('failed');
		ch.unsubscribe('https://push.example/abc2');
		send.mockImplementation(async () => undefined);
		// The mandate's own test send still reaches its device and counts as sent for it.
		const own = await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal' }, EVA);
		expect([own.sent, own.sentToOwner]).toEqual([1, 0]);
	});

	it('through the router: a push only a mandate\'s device took reads not_delivered, and the owner\'s inbox push does not reach that device but counts for the throttle on the owner\'s', async () => {
		const { NotificationRouter, summarizeDelivery } = await import('../../core/notification-router.js');
		const { createInboxNotifier } = await import('../inbox/notifier.js');
		const send = webPush.sendNotification as ReturnType<typeof vi.fn>;
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('ok');
		send.mockImplementation(async (sub: { endpoint: string }) => { if (sub.endpoint === 'https://push.example/abc') throw Object.assign(new Error('gone'), { statusCode: 410 }); });
		const router = new NotificationRouter();
		router.register(ch);
		// A push for every device: not delivered, as the owner's device did not take it. (An
		// escalation is the owner's alone; its own case is the test after the next.)
		expect(summarizeDelivery(await router.notify({ title: 'Needs you', body: 'b', priority: 'high' }))).toBe('not_delivered');
		// The owner's subscription is gone now; only the mandate's device is left. The inbox push
		// carries the owner's mail and goes to the owner's devices only, so it reaches nobody.
		let t = 1_000_000;
		const notifier = createInboxNotifier({ router, now: () => t, perMinute: () => 1, perHour: () => 10 });
		const item = (id: string) => ({ id, bucket: 'requires_user', accountId: 'acc', subject: 's', reasonDe: 'r', fromAddress: 'a@example.invalid' }) as unknown as Parameters<typeof notifier.notifyNewItem>[0];
		send.mockClear();
		expect(await notifier.notifyNewItem(item('i1'))).toBe(false);
		expect(sendCalls()).toEqual([]);
		// With an owner's device again: it takes the push, and that push counts for the inbox throttle
		// (1 a minute), so the next one within the minute is held back.
		send.mockImplementation(async () => undefined);
		expect(ch.subscribe('https://push.example/abc3', 'k', 'a', OWNER_PRINCIPAL)).toBe('ok');
		expect(await notifier.notifyNewItem(item('i2'))).toBe(true);
		t += 1_000;
		expect(await notifier.notifyNewItem(item('i3'))).toBe(false);
		expect(sendCalls()).toEqual(['https://push.example/abc3']);
		ch.unsubscribe('https://push.example/abc3');
		send.mockImplementation(async () => undefined);
	});

	// A push for every device where the owner set up none and a helper did: it names no case, so
	// nothing says the owner's settings are not the cause.
	it('through the router: no device of the owner\'s and a helper\'s that took it reads not_delivered with no case', async () => {
		const { NotificationRouter, summarizeDelivery, deliveryCase } = await import('../../core/notification-router.js');
		ch.unsubscribe('https://push.example/abc');
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('ok');
		const router = new NotificationRouter();
		router.register(ch);
		const report = await router.notify({ title: 'Needs you', body: 'b', priority: 'high' });
		expect(report).toEqual([{ channel: ch.name, outcome: 'reached_others' }]);
		expect(summarizeDelivery(report)).toBe('not_delivered');
		expect(deliveryCase(report)).toBeUndefined();
	});

	// An escalation goes to the owner's devices alone: with only a helper's device, it reached
	// nobody it was for, and the reason is the owner's missing setup.
	it('through the router: an escalation where only a helper set up a device reaches nobody and names the owner\'s missing setup', async () => {
		const { NotificationRouter, summarizeDelivery, deliveryCase } = await import('../../core/notification-router.js');
		ch.unsubscribe('https://push.example/abc');
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('ok');
		const router = new NotificationRouter();
		router.register(ch);
		const report = await router.notify({ title: 'Needs you', body: 'b', priority: 'high', audience: 'owner' });
		expect(report).toEqual([{ channel: ch.name, outcome: 'no_recipient' }]);
		expect(summarizeDelivery(report)).toBe('not_delivered');
		expect(deliveryCase(report)).toBe('no_subscription');
		expect(sendCalls()).toEqual([]);
	});

	it('through the router: with no subscription the inbox notifier is told false, and the throttle counts nothing', async () => {
		const { NotificationRouter } = await import('../../core/notification-router.js');
		const { createInboxNotifier } = await import('../inbox/notifier.js');
		ch.unsubscribe('https://push.example/abc');
		const router = new NotificationRouter();
		router.register(ch);
		let t = 1_000_000;
		const notifier = createInboxNotifier({ router, now: () => t, perMinute: () => 1, perHour: () => 10 });
		const item = (id: string) => ({ id, bucket: 'requires_user', accountId: 'acc', subject: 's', reasonDe: 'r', fromAddress: 'a@example.invalid' }) as unknown as Parameters<typeof notifier.notifyNewItem>[0];
		expect(await notifier.notifyNewItem(item('i1'))).toBe(false);
		// Nothing was counted: once a device is set up, the next one goes out within the same minute.
		expect(ch.subscribe('https://push.example/abc', 'p256dh-key', 'auth-key', OWNER_PRINCIPAL)).toBe('ok');
		t += 1_000;
		expect(await notifier.notifyNewItem(item('i2'))).toBe(true);
	});

	it('counts a mandate with no store of ends as ended: nothing is stored for it', async () => {
		const blind = new WebPushNotificationChannel(dataDir);
		expect(blind.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('no_grant');
		expect(blind.addedBy('https://push.example/eva')).toBeUndefined();
		expect(blind.subscriptionCount()).toBe(1);
	});

	it('refuses a mandate whose grant has already ended, or whose end was never recorded', () => {
		live.delete('TEST-MANDATE-1');
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('no_grant');
		expect(ch.addedBy('https://push.example/eva')).toBeUndefined();
	});

	it('does not let a mandate take over a subscription someone else added in the same browser', async () => {
		// The owner's browser already holds this endpoint; a mandate turning notifications on there gets it back.
		expect(ch.subscribe('https://push.example/abc', 'k2', 'a2', EVA)).toBe('taken');
		expect(ch.addedBy('https://push.example/abc')).toEqual({ created_by: null });
		ch.subscribe('https://push.example/max', 'k', 'a', mandate('max@example.invalid', 'TEST-MANDATE-2'));
		expect(ch.subscribe('https://push.example/max', 'k', 'a', EVA)).toBe('taken');
		expect(ch.addedBy('https://push.example/max')).toEqual({ created_by: 'mandate:max@example.invalid' });
		// Its own endpoint again is fine.
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(ch.subscribe('https://push.example/eva', 'k3', 'a3', EVA)).toBe('ok');
	});

	it('clears ended grants before it counts the room a mandate may take', () => {
		live.add('TEST-MANDATE-OLD');
		for (let i = 1; i < 50; i++) ch.subscribe(`https://push.example/old-${i}`, 'k', 'a', i <= 5 ? mandate(`old${i}@example.invalid`, 'TEST-MANDATE-OLD') : OWNER_PRINCIPAL);
		expect(ch.subscriptionCount()).toBe(50);
		live.delete('TEST-MANDATE-OLD');
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('ok');
		expect(ch.addedBy('https://push.example/old-1')).toBeUndefined();
	});

	it('keeps telling the owner when a grant lookup fails, and keeps but skips that mandate\'s', async () => {
		let busy = false;
		const flaky = new WebPushNotificationChannel(dataDir, { isMandateLive: (id) => { if (busy && id === 'TEST-MANDATE-2') throw new Error('engine.db busy'); return live.has(id); } });
		const max = mandate('max@example.invalid', 'TEST-MANDATE-2');
		flaky.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(flaky.subscribe('https://push.example/max', 'k', 'a', max)).toBe('ok');
		busy = true;
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
		// Another subscribe runs the purge: a lookup that fails must not remove the row.
		flaky.subscribe('https://push.example/owner-2', 'k', 'a', OWNER_PRINCIPAL);
		expect(stderr.mock.calls.some(([line]) => String(line).includes('access grant could not be checked: engine.db busy'))).toBe(true);
		stderr.mockRestore();
		await flaky.send({ title: 't', body: 'b', priority: 'normal' });
		expect(sendCalls().sort()).toEqual(['https://push.example/abc', 'https://push.example/eva', 'https://push.example/owner-2']);
		expect(flaky.addedBy('https://push.example/max')).toEqual({ created_by: 'mandate:max@example.invalid' });
		expect(flaky.subscribe('https://push.example/max-2', 'k', 'a', max)).toBe('unavailable');
		busy = false;
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		await flaky.sendDetailed({ title: 't', body: 'b', priority: 'normal' }, max);
		expect(sendCalls()).toEqual(['https://push.example/max']);
	});

	it('lets the owner take an endpoint a mandate holds, in the owner\'s own browser', () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', OWNER_PRINCIPAL)).toBe('ok');
		expect(ch.addedBy('https://push.example/eva')).toEqual({ created_by: null });
		live.delete('TEST-MANDATE-1');
		expect(ch.subscriptionCount()).toBe(2);
	});

	it('refuses a mandate whose session names no grant', () => {
		expect(ch.subscribe('https://push.example/x', 'k', 'a', { kind: 'mandate', email: 'eva@example.invalid' })).toBe('no_grant');
		expect(ch.addedBy('https://push.example/x')).toBeUndefined();
	});

	it('records who added it, and a later grant of the same address does not keep the earlier one\'s', () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(ch.addedBy('https://push.example/eva')).toEqual({ created_by: 'mandate:eva@example.invalid' });
		live.delete('TEST-MANDATE-1');
		expect(ch.subscriptionCount(mandate('eva@example.invalid', 'TEST-MANDATE-2'))).toBe(0);
	});

	// A message for one side (the owner's and the mandates' sentences about a mail waiting for the
	// owner's approval) reaches that side's devices only, and a device of the other
	// side cannot make it count as delivered.
	it('sends an owner message to the owner\'s devices only', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'owner' })).toBe('delivered');
		expect(sendCalls()).toEqual(['https://push.example/abc']);
		// The same message without an audience still reaches both, so the audience is what decides.
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		await ch.send({ title: 't', body: 'b', priority: 'normal' });
		expect(sendCalls().sort()).toEqual(['https://push.example/abc', 'https://push.example/eva']);
	});

	it('sends a mandates message to its live grant\'s devices only, and none after the grant ended', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-1' })).toBe('delivered');
		expect(sendCalls()).toEqual(['https://push.example/eva']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		live.delete('TEST-MANDATE-1');
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-1' })).toBe('no_recipient');
		expect(sendCalls()).toEqual([]);
	});

	// A sentence about one grant's entry reaches that grant's devices only; a mandates' message that
	// names no grant reaches none, so leaving the grant out cannot widen it to every mandate.
	it('sends a mandates message to the named grant\'s devices only, and to none without a grant', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		ch.subscribe('https://push.example/max', 'k', 'a', mandate('max@example.invalid', 'TEST-MANDATE-2'));
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-2' })).toBe('delivered');
		expect(sendCalls()).toEqual(['https://push.example/max']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'mandates' })).toBe('no_recipient');
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-9' })).toBe('no_recipient');
		expect(sendCalls()).toEqual([]);
		// Control: the same message without a side still reaches every device.
		await ch.send({ title: 't', body: 'b', priority: 'normal' });
		expect(sendCalls().sort()).toEqual(['https://push.example/abc', 'https://push.example/eva', 'https://push.example/max']);
	});

	// The mandates' sentence of a notice every reader gets: every live grant's devices, none of the
	// owner's, and the owner's device never makes it count as told.
	it('sends an all-mandates message to every live grant\'s devices and none of the owner\'s', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal', audience: 'all_mandates' })).toEqual({ sent: 1, sentToOwner: 0, failed: 0, failedOwner: 0, cleaned: 0 });
		expect(sendCalls()).toEqual(['https://push.example/eva']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		ch.subscribe('https://push.example/max', 'k', 'a', mandate('max@example.invalid', 'TEST-MANDATE-2'));
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'all_mandates' })).toBe('delivered');
		expect(sendCalls().sort()).toEqual(['https://push.example/eva', 'https://push.example/max']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		// A mandate's device that refused it: nobody it is for was told.
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error('down'), { statusCode: 500 }));
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'all_mandates' })).toBe('failed');
		// Their failure is never counted as the owner's, and the owner's device is not tried.
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		expect(await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal', audience: 'all_mandates' })).toEqual({ sent: 0, sentToOwner: 0, failed: 2, failedOwner: 0, cleaned: 0 });
		expect(sendCalls().sort()).toEqual(['https://push.example/eva', 'https://push.example/max']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockReset();
		stderr.mockRestore();
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		// With no mandate's device at all, there is nobody it is for: skipped, not failed. The owner's
		// device takes no part either way.
		ch.unsubscribe('https://push.example/eva');
		ch.unsubscribe('https://push.example/max');
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'all_mandates' })).toBe('skipped');
		expect(sendCalls()).toEqual([]);
	});

	it('sends an all-mandates message to no device of an ended grant, nor of one whose state cannot be read', async () => {
		let busy = false;
		const flaky = new WebPushNotificationChannel(dataDir, { isMandateLive: (id) => { if (busy && id === 'TEST-MANDATE-2') throw new Error('engine.db busy'); return live.has(id); } });
		live.add('TEST-MANDATE-3');
		flaky.subscribe('https://push.example/eva', 'k', 'a', EVA);
		flaky.subscribe('https://push.example/max', 'k', 'a', mandate('max@example.invalid', 'TEST-MANDATE-2'));
		flaky.subscribe('https://push.example/jo', 'k', 'a', mandate('jo@example.invalid', 'TEST-MANDATE-3'));
		live.delete('TEST-MANDATE-3');
		busy = true;
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
		expect((await flaky.sendDetailed({ title: 't', body: 'b', priority: 'normal', audience: 'all_mandates' })).sent).toBe(1);
		stderr.mockRestore();
		expect(sendCalls()).toEqual(['https://push.example/eva']);
	});

	// A side narrows what `onlyFor` allows and never widens it.
	it('keeps a side within `onlyFor`: one mandate\'s own for the mandates\' side, nothing of the owner\'s', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		ch.subscribe('https://push.example/max', 'k', 'a', mandate('max@example.invalid', 'TEST-MANDATE-2'));
		await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-1' }, EVA);
		expect(sendCalls()).toEqual(['https://push.example/eva']);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		// A grant named on the message cannot reach past `onlyFor`.
		expect((await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-2' }, EVA)).sent).toBe(0);
		expect(sendCalls()).toEqual([]);
		(webPush.sendNotification as ReturnType<typeof vi.fn>).mockClear();
		expect((await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal', audience: 'owner' }, EVA)).sent).toBe(0);
		expect(sendCalls()).toEqual([]);
	});

	it('does not count an owner message as delivered when only a mandate\'s device exists', async () => {
		ch.unsubscribe('https://push.example/abc');
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'owner' })).toBe('no_recipient');
		expect(sendCalls()).toEqual([]);
		// Without an audience, the mandate's device is reached, but only as someone other than the owner.
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal' })).toBe('reached_others');
		// The mandates' side counts its own: reaching the mandate is its delivery.
		expect(await ch.send({ title: 't', body: 'b', priority: 'normal', audience: 'mandates', mandateId: 'TEST-MANDATE-1' })).toBe('delivered');
	});

	it('counts and sends for a mandate only its own', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		ch.subscribe('https://push.example/max', 'k', 'a', mandate('max@example.invalid', 'TEST-MANDATE-2'));
		expect(ch.subscriptionCount()).toBe(3);
		expect(ch.subscriptionCount(EVA)).toBe(1);
		await ch.sendDetailed({ title: 't', body: 'b', priority: 'normal' }, EVA);
		expect(sendCalls()).toEqual(['https://push.example/eva']);
	});

	it('counts for the owner\'s test only the owner\'s devices, and sends it there only', async () => {
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		const test = { title: 'lynox', body: 'b', priority: 'normal' as const, audience: 'owner' as const };
		expect(ch.subscriptionCount(OWNER_PRINCIPAL)).toBe(2);
		expect(ch.subscriptionCount(OWNER_PRINCIPAL, test)).toBe(1);
		const r = await ch.sendDetailed(test, OWNER_PRINCIPAL);
		expect(sendCalls()).toEqual(['https://push.example/abc']);
		expect(r.sent).toBe(1);
		// A helper's device alone: nothing for the owner's test to count.
		ch.unsubscribe('https://push.example/abc');
		expect(ch.subscriptionCount(OWNER_PRINCIPAL, test)).toBe(0);
	});

	it(`keeps at most ${MAX_MANDATE_SUBSCRIPTIONS} per mandate, making room among its own only`, () => {
		for (let i = 0; i < MAX_MANDATE_SUBSCRIPTIONS + 2; i++) expect(ch.subscribe(`https://push.example/eva-${i}`, 'k', 'a', EVA)).toBe('ok');
		expect(ch.subscriptionCount(EVA)).toBe(MAX_MANDATE_SUBSCRIPTIONS);
		expect(ch.addedBy('https://push.example/eva-0')).toBeUndefined();
		expect(ch.addedBy(`https://push.example/eva-${MAX_MANDATE_SUBSCRIPTIONS + 1}`)).toBeDefined();
		expect(ch.addedBy('https://push.example/abc')).toEqual({ created_by: null });
	});

	it('refuses a mandate when the instance is full of the owner\'s, and removes none of them', () => {
		for (let i = 1; i < 50; i++) ch.subscribe(`https://push.example/owner-${i}`, 'k', 'a', OWNER_PRINCIPAL);
		expect(ch.subscriptionCount()).toBe(50);
		expect(ch.subscribe('https://push.example/eva', 'k', 'a', EVA)).toBe('full');
		expect(ch.subscriptionCount()).toBe(50);
		expect(ch.addedBy('https://push.example/abc')).toEqual({ created_by: null });
	});

	it('always lets the owner in: when mandates fill the instance, the oldest of theirs makes room', () => {
		ch.unsubscribe('https://push.example/abc');
		for (let m = 0; m < 10; m++) {
			const id = `TEST-MANDATE-F${m}`;
			live.add(id);
			for (let i = 0; i < MAX_MANDATE_SUBSCRIPTIONS; i++) ch.subscribe(`https://push.example/m${m}-${i}`, 'k', 'a', mandate(`m${m}@example.invalid`, id));
		}
		expect(ch.subscriptionCount()).toBe(50);
		expect(ch.subscribe('https://push.example/owner', 'k', 'a', OWNER_PRINCIPAL)).toBe('ok');
		expect(ch.addedBy('https://push.example/owner')).toEqual({ created_by: null });
		expect(ch.subscriptionCount()).toBe(50);
		expect(ch.addedBy('https://push.example/m0-0')).toBeUndefined();
	});

	it('when the instance is full, the owner makes room from the owner\'s own oldest first, even with a mandate\'s older', () => {
		// The mandate's subscription is the oldest of all, so "the oldest of all" and "the owner's own
		// oldest" name different rows here.
		ch.unsubscribe('https://push.example/abc');
		ch.subscribe('https://push.example/eva', 'k', 'a', EVA);
		for (let i = 1; i < 50; i++) ch.subscribe(`https://push.example/owner-${i}`, 'k', 'a', OWNER_PRINCIPAL);
		expect(ch.subscriptionCount()).toBe(50);
		expect(ch.subscribe('https://push.example/owner-new', 'k', 'a', OWNER_PRINCIPAL)).toBe('ok');
		expect(ch.addedBy('https://push.example/owner-1')).toBeUndefined();
		expect(ch.addedBy('https://push.example/eva')).toEqual({ created_by: 'mandate:eva@example.invalid' });
	});

	it('opens a file from before as the owner\'s, adding the two columns', async () => {
		const legacyDir = join(dataDir, 'legacy');
		await mkdir(legacyDir);
		const old = new Database(join(legacyDir, 'push-subscriptions.db'));
		old.exec(`CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, keys_p256dh TEXT NOT NULL, keys_auth TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
		old.prepare('INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth) VALUES (?, ?, ?)').run('https://push.example/old', 'k', 'a');
		old.close();
		const migrated = new WebPushNotificationChannel(legacyDir, { isMandateLive: () => false });
		expect(migrated.addedBy('https://push.example/old')).toEqual({ created_by: null });
		expect(migrated.subscriptionCount()).toBe(1);
	});
});

describe('WebPushNotificationChannel — a vapid-keys.json that does not parse', () => {
	it('fails naming the file, and quotes none of it: the file holds the private key', async () => {
		const { writeFileSync } = await import('node:fs');
		const dir = await mkdtemp(join(tmpdir(), 'lynox-webpush-corrupt-'));
		try {
			// An unquoted value: V8's message for it quotes the input around the fault.
			writeFileSync(join(dir, 'vapid-keys.json'), '{"publicKey": "pub", "privateKey": PRIVATE-KEY-MATERIAL-zz}');
			let err: unknown = null;
			try { new WebPushNotificationChannel(dir); } catch (e) { err = e; }
			expect(err).toBeInstanceOf(Error);
			expect((err as Error).message).toBe(`${join(dir, 'vapid-keys.json')} is not valid JSON`);
			// The seed is one whose parser message does quote it, or the assert above proves nothing.
			let parserMessage = '';
			try { JSON.parse('{"publicKey": "pub", "privateKey": PRIVATE-KEY-MATERIAL-zz}'); } catch (e) { parserMessage = (e as Error).message; }
			expect(parserMessage).toContain('PRIVATE-KE');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
