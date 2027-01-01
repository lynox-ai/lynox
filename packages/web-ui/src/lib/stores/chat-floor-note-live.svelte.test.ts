// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The run that moves a chat which has read the store to Balanced writes the line that says so. The
// engine tells the live view on `done`; the line then stands under the answer at once, as a reload
// shows it, and not only after a reload.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function doneStream(done: Record<string, unknown>): Response {
	const enc = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ text: 'Die Titel stehen oben.', agent: 'lynox' })}\n\n`));
			c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify(done)}\n\n`));
			c.close();
		},
	});
	return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

let store: Store;

function serve(done: Record<string, unknown>): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/run')) return doneStream(done);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json({ messages: [], activeRun: null });
	}));
}

const floorNotes = () => store.getMessages().filter((m) => m.floorNote === true);

beforeEach(async () => {
	localStorage.clear();
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('the line that a chat was raised to Balanced, live', () => {
	it('stands on the answer of the run that wrote it, which stays the last message', async () => {
		serve({ result: 'Die Titel stehen oben.', floorNote: true });
		await store.sendMessage('Zeig mir die Titel.');
		await settle();
		await wait(600);
		const rows = store.getMessages();
		expect(floorNotes()).toHaveLength(1);
		// On the answer, and the answer stays the last message: its follow-ups hang on the last one.
		const last = rows[rows.length - 1]!;
		expect(last.floorNote).toBe(true);
		expect(last.role).toBe('assistant');
		expect(last.content + JSON.stringify(last.blocks ?? [])).toContain('Die Titel stehen oben.');
	});

	it('is not added by a run that did not write it', async () => {
		serve({ result: 'Die Titel stehen oben.' });
		await store.sendMessage('Zeig mir die Titel.');
		await settle();
		await wait(600);
		// Positive control: the answer arrived, so a missing line is not a missing run.
		expect(JSON.stringify(store.getMessages())).toContain('Die Titel stehen oben.');
		expect(floorNotes()).toHaveLength(0);
	});
});
