// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Two facts written in one turn give two chips on the same answer. Asserted on what a reader of the
// store sees, not on the plain array the handler pushed to.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

interface Live {
	response: Response;
	/** Puts one event on the stream, with an `id:` line when a seq is given. */
	send: (type: string, data: Record<string, unknown>, seq?: number) => void;
	close: () => void;
}

/** An SSE answer that stays open until `close`. */
function liveStream(): Live {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const enc = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return {
		response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
		send: (type, data, seq) => { ctrl.enqueue(enc.encode(`${seq !== undefined ? `id: ${seq}\n` : ''}event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)); },
		close: () => { try { ctrl.close(); } catch { /* closed */ } },
	};
}

const RUN_ID = 'cccccccc-3333-4333-8333-cccccccccccc';
const STEPS = [{ id: 'recherche', task: 'look' }, { id: 'speichern', task: 'save', inputFrom: ['recherche'] }];

let store: Store;
let transcript: unknown;
let attached: Live[];
let live: Live;

beforeEach(async () => {
	localStorage.clear();
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	transcript = { messages: [], activeRun: null };
	attached = [];
	live = liveStream();
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (url.endsWith('/run')) return live.response;
		if (url.includes(`/runs/${RUN_ID}/stream`)) { const s = liveStream(); attached.push(s); return s.response; }
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json(transcript);
	}));
});
afterEach(() => {
	live.close();
	for (const s of attached) s.close();
	vi.unstubAllGlobals();
	localStorage.clear();
});

const chips = () => store.getMessages().flatMap((m) => (m.knowledgeWrites ?? []).map((w) => w.id));

describe('two facts written in one turn', () => {
	it('has the chips of both on the answer', async () => {
		void store.sendMessage('note both');
		await settle();
		live.send('knowledge_write', { id: 'a', status: 'pending_review', text: 'one' });
		await settle();
		expect(chips(), 'the first alone').toEqual(['a']);
		live.send('knowledge_write', { id: 'b', status: 'pending_review', text: 'two' });
		await settle();
		expect(chips()).toEqual(['a', 'b']);
	});
});
