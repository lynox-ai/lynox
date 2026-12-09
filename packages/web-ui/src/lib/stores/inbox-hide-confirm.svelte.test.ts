import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hiding a mail changes nothing in the mailbox: the confirmation says so, offers an undo of that
// one mail, and the undo leaves a pending undo of another mail in place.

type Action = { label: string; handler: () => void };
const toasts: Array<{ message: string; type: string; durationMs: number | null | undefined; action: Action | undefined }> = [];
vi.mock('./toast.svelte.js', () => ({
	addToast: (message: string, type: string, durationMs?: number | null, action?: Action) => {
		toasts.push({ message, type, durationMs, action });
		return 1;
	},
}));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const item = (id: string) => ({
	id, tenantId: 't', accountId: 'a', channel: 'email', threadKey: `k-${id}`, bucket: 'requires_user',
	confidence: 1, reasonDe: '', classifiedAt: '2026-12-01T00:00:00Z', classifierVersion: 'v', unsnoozeOnReply: false,
	fromAddress: 'x@example.org',
});

const patches: Array<{ id: string; action: unknown }> = [];
const reloads: string[] = [];

beforeEach(() => {
	toasts.length = 0;
	patches.length = 0;
	reloads.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const m = /\/inbox\/items\/([^/]+)\/action$/.exec(u);
		if (m !== null) {
			patches.push({ id: decodeURIComponent(m[1]!), action: (JSON.parse(String(init?.body)) as { action: unknown }).action });
			return json({ ok: true });
		}
		if (/\/inbox\/items\/[^/]+\/snooze$/.test(u)) return json({ ok: true });
		if (u.endsWith('/inbox/items/bulk-action')) {
			const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
			return json({ bulkId: 'b1', applied: ids, skipped: [] });
		}
		if (u.includes('/inbox/undo/')) return json({ ok: true, reverted: 1, skipped: 0 });
		if (u.includes('/inbox/items?')) {
			reloads.push(u);
			return json({ items: u.includes('snoozedOnly') ? [item('s1')] : [item('m1'), item('m2')] });
		}
		return json({ counts: {} });
	}));
});
afterEach(async () => {
	vi.unstubAllGlobals();
	const { setLocale } = await import('../i18n.svelte.js');
	setLocale('de');
});

describe('hiding one mail', () => {
	it('confirms in both languages that only lynox hides it, with an undo for that mail', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		const { loadInboxItems, setItemAction } = await import('./inbox.svelte.js');
		setLocale('de');
		await loadInboxItems('requires_user');
		expect(await setItemAction('m1', 'archived')).toBe(true);
		expect(toasts).toHaveLength(1);
		expect(toasts[0]!.message).toBe('Nur in lynox ausgeblendet. Im Postfach bleibt die Mail unverändert.');
		expect(toasts[0]!.durationMs).toBe(8_000);
		expect(toasts[0]!.action?.label).toBe('Rückgängig');

		setLocale('en');
		toasts.length = 0;
		await loadInboxItems('requires_user');
		await setItemAction('m2', 'archived');
		expect(toasts[0]!.message).toBe('Hidden in lynox only. The email stays as it is in your mailbox.');
		expect(toasts[0]!.action?.label).toBe('Undo');
	});

	it('undoes exactly the mail its toast names and keeps the undo of a later one', async () => {
		const { loadInboxItems, setItemAction, getLastAction } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'archived');
		const first = toasts[0]!.action!;
		await loadInboxItems('requires_user');
		await setItemAction('m2', 'archived');
		expect(getLastAction()).toEqual({ kind: 'archive', itemId: 'm2' });

		patches.length = 0;
		reloads.length = 0;
		first.handler();
		// The undo has run to its end once it reloaded the list.
		await vi.waitFor(() => expect(reloads.length).toBeGreaterThan(0));
		expect(patches).toEqual([{ id: 'm1', action: null }]);
		expect(getLastAction(), 'the pending undo of the later mail stays').toEqual({ kind: 'archive', itemId: 'm2' });
	});

	it('confirms a hide from the snoozed zone too, and its undo reloads that zone', async () => {
		const { loadSnoozedItems, setItemAction } = await import('./inbox.svelte.js');
		await loadSnoozedItems();
		expect(await setItemAction('s1', 'archived')).toBe(true);
		expect(toasts.map((x) => x.message)).toEqual(['Nur in lynox ausgeblendet. Im Postfach bleibt die Mail unverändert.']);
		reloads.length = 0;
		toasts[0]!.action!.handler();
		await vi.waitFor(() => expect(reloads.some((u) => u.includes('snoozedOnly'))).toBe(true));
		expect(patches.at(-1)).toEqual({ id: 's1', action: null });
	});

	it('does not undo a newer action on the same mail from the hide\'s toast', async () => {
		const { loadInboxItems, setItemAction, setItemSnooze } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'archived');
		const hide = toasts[0]!.action!;
		await setItemAction('m1', 'replied');
		patches.length = 0;
		hide.handler();
		await new Promise((r) => setTimeout(r, 20));
		expect(patches, 'a reply after the hide stays').toEqual([]);

		await loadInboxItems('requires_user');
		await setItemAction('m2', 'archived');
		const second = toasts.at(-1)!.action!;
		await setItemSnooze('m2', new Date(Date.now() + 3_600_000));
		patches.length = 0;
		second.handler();
		await new Promise((r) => setTimeout(r, 20));
		expect(patches, 'a snooze after the hide stays').toEqual([]);
	});

	it('does not let an earlier hide\'s toast undo a later hide of the same mail', async () => {
		const { loadInboxItems, setItemAction, undoLastAction } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'archived');
		const earlier = toasts.at(-1)!.action!;
		await undoLastAction();
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'archived');
		patches.length = 0;
		earlier.handler();
		await new Promise((r) => setTimeout(r, 20));
		expect(patches, 'the second hide stays').toEqual([]);
	});

	it('does not undo a mail from a hide\'s toast after a bulk action or a bulk undo', async () => {
		const { loadInboxItems, setItemAction, toggleBulkSelection, applyBulkAction, undoBulk } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'archived');
		const hide = toasts.at(-1)!.action!;
		toggleBulkSelection('m1', ['m1', 'm2']);
		expect(await applyBulkAction('snoozed')).not.toBeNull();
		patches.length = 0;
		hide.handler();
		await new Promise((r) => setTimeout(r, 20));
		expect(patches, 'the bulk snooze stays').toEqual([]);

		await loadInboxItems('requires_user');
		await setItemAction('m2', 'archived');
		const second = toasts.at(-1)!.action!;
		expect(await undoBulk('b1', 'requires_user')).toBe(true);
		patches.length = 0;
		second.handler();
		await new Promise((r) => setTimeout(r, 20));
		expect(patches, 'after a bulk undo no earlier hide is undone').toEqual([]);
	});

	it('does not undo a hide of a mail that a bulk undo has just restored', async () => {
		const { loadInboxItems, setItemAction, toggleBulkSelection, applyBulkAction, undoBulk } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		toggleBulkSelection('m1', ['m1', 'm2']);
		expect(await applyBulkAction('archived')).not.toBeNull();
		await setItemAction('m1', 'archived');
		const hide = toasts.at(-1)!.action!;
		expect(await undoBulk('b1', 'requires_user')).toBe(true);
		patches.length = 0;
		hide.handler();
		await new Promise((r) => setTimeout(r, 20));
		expect(patches, 'the state the bulk undo restored stays').toEqual([]);
	});

	it('shows no hide confirmation for other actions', async () => {
		const { loadInboxItems, setItemAction } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'replied');
		expect(toasts).toEqual([]);
	});
});
