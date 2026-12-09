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

beforeEach(() => {
	toasts.length = 0;
	patches.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const m = /\/inbox\/items\/([^/]+)\/action$/.exec(u);
		if (m !== null) {
			patches.push({ id: decodeURIComponent(m[1]!), action: (JSON.parse(String(init?.body)) as { action: unknown }).action });
			return json({ ok: true });
		}
		if (u.includes('/inbox/items?')) return json({ items: [item('m1'), item('m2')] });
		return json({ counts: {} });
	}));
});
afterEach(() => vi.unstubAllGlobals());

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
		first.handler();
		await vi.waitFor(() => expect(patches).toEqual([{ id: 'm1', action: null }]));
		expect(getLastAction(), 'the pending undo of the later mail stays').toEqual({ kind: 'archive', itemId: 'm2' });
	});

	it('shows no hide confirmation for other actions', async () => {
		const { loadInboxItems, setItemAction } = await import('./inbox.svelte.js');
		await loadInboxItems('requires_user');
		await setItemAction('m1', 'replied');
		expect(toasts).toEqual([]);
	});
});
