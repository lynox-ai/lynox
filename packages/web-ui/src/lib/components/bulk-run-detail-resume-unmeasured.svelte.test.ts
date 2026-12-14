import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// Writing on a run whose form became unmeasured after an approval that did not confirm it: the
// block that offers writing on asks for the same confirmation as the approval, and the resume
// sends it. A run halted on anything else is not asked, unless the engine refuses it for that.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// Halted while writing: one target written, one left.
const RUN: BulkRunDetailData = {
	id: 'r1', createdAt: '2026-12-14T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'writing', total: 2,
	changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
	kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: 'engine English', haltKey: 'writeFormUnconfirmed',
	costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: null, failureLimit: 0, resumeOpen: 1, resumeTries: 1, resumeSends: 1, deselected: 0,
	checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
	listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
};
const TARGETS: BulkTarget[] = [1, 2].map((seq) => ({
	seq, key: `gid://shopify/Product/${seq}`, change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'],
}));

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let shown: BulkRunDetailData;
/** The bodies the resume route was sent, in order. */
let resumeBodies: Record<string, unknown>[];
/** The code each resume is refused with, in order; once used up, the resume is accepted. */
let refusals: string[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	shown = RUN;
	resumeBodies = [];
	refusals = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'POST') {
			if (u.endsWith('/resume')) {
				resumeBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				const code = refusals.shift();
				return code === undefined ? reply({}) : reply({ error: 'engine English', code }, 409);
			}
			return reply({});
		}
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: TARGETS.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(shown);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

const writeOn = (): HTMLButtonElement =>
	[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('bulk.resume.write'))!;
const confirmBox = (): HTMLInputElement | null => target.querySelector<HTMLInputElement>('[data-testid="bulk-resume-unmeasured-confirm"]');
/** The block that offers writing on. */
const block = (): Element => writeOn().closest('div.space-y-3')!;

describe('writing on a run whose form became unmeasured after its approval', () => {
	it('asks for the approval\'s confirmation in the block that offers writing on, holds the button until it is given, and sends it', async () => {
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim()).toBe(t('bulk.halt.writeFormUnconfirmed'));
		// The approval's own note, and a statement of its own that names writing on, in the block that offers it.
		expect(block().querySelector('[data-testid="bulk-resume-unmeasured-note"]')?.textContent?.trim()).toBe(t('bulk.approve.unmeasured_note'));
		expect(confirmBox()).not.toBeNull();
		expect(block().contains(confirmBox())).toBe(true);
		expect(confirmBox()!.closest('label')?.textContent?.trim()).toBe(t('bulk.resume.unmeasured_confirm'));
		expect(writeOn().disabled).toBe(true);
		const hint = target.querySelector('[data-testid="bulk-resume-confirm-first"]');
		expect(hint?.textContent?.trim()).toBe(t('bulk.resume.confirm_first'));
		expect(writeOn().getAttribute('aria-describedby')).toBe(hint?.id);
		confirmBox()!.click();
		await settle();
		expect(writeOn().disabled).toBe(false);
		expect(target.querySelector('[data-testid="bulk-resume-confirm-first"]')).toBeNull();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1', unmeasuredConfirmed: true }]);
	});

	it('does not ask a run halted on anything else, and sends no confirmation with its resume', async () => {
		shown = { ...RUN, haltKey: 'unavailable', writeForm: 'measured' };
		await render();
		expect(confirmBox()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-resume-unmeasured-note"]')).toBeNull();
		expect(writeOn().disabled).toBe(false);
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }]);
	});

	it('asks for it once the engine refuses writing on without it, says why, and sends it with the next resume', async () => {
		shown = { ...RUN, haltKey: 'unavailable' };
		refusals = ['unmeasured_unconfirmed'];
		await render();
		expect(confirmBox()).toBeNull();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }]);
		expect([...target.querySelectorAll('[data-testid="bulk-action-error"]')].map((p) => p.textContent?.trim())).toEqual([t('bulk.resume.refused.unmeasured_unconfirmed')]);
		expect(confirmBox()).not.toBeNull();
		expect(writeOn().disabled).toBe(true);
		confirmBox()!.click();
		await settle();
		writeOn().click();
		await settle();
		expect(resumeBodies).toEqual([{ checksum: 'c1' }, { checksum: 'c1', unmeasuredConfirmed: true }]);
	});
});
