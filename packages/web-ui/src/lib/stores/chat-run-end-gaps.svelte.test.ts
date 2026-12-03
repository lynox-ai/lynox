// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Two edges of a run's end in the chat store:
// - A re-attach that lets go of a live run leaves a queued message waiting. A reconcile that
//   finds the run still going takes the server's transcript, keeps the waiting bubble once at its
//   end, holds the message back and re-attaches.
// - The run-ended notice comes from a run in the open chat, not from one in a chat the user left.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

let store: Store;
let finishRun: (() => void) | null;
/** While true, the run's own stream drops before its end, and the server lists it as running. */
let dropRun: boolean;
/** The run the server answers for t1's transcript, or null. */
let activeRun: { runId: string; status: string; lastPersistedSeq: number } | null;
let runPosts: number;
let streamGets: number;
let runEndedEvents: number;
/** The transcript per thread. */
let messagesIn: Map<string, Array<{ role: string; content: string }>>;

function serve(): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) {
			const body = init?.body ? JSON.parse(String(init.body)) as { threadId?: string } : {};
			return json({ sessionId: body.threadId ?? 't1' });
		}
		if (url.endsWith('/runs/active')) return json({ runs: dropRun ? [{ runId: 'run-a', threadId: 't1', status: 'running', lastPersistedSeq: 0 }] : [] });
		if (url.includes('/runs/run-a/stream')) {
			streamGets++;
			throw new TypeError('network');
		}
		if (/\/pending-prompt$/.test(url)) return json({ pending: false });
		if (url.endsWith('/run')) {
			runPosts++;
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(c) {
					finishRun = () => {
						if (dropRun) { c.error(new Error('dropped')); return; }
						c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
						c.close();
					};
				},
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		const thread = /\/threads\/([^/]+)\/messages$/.exec(url);
		if (thread) {
			const tid = thread[1] ?? '';
			return json({ messages: messagesIn.get(tid) ?? [], activeRun: tid === 't1' ? activeRun : null });
		}
		return json({});
	}));
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	runEndedEvents = 0;
	vi.stubGlobal('window', {
		addEventListener: () => {},
		dispatchEvent: (e: Event) => { if (e.type === 'lynox:run-ended') runEndedEvents++; return true; },
	});
	vi.stubGlobal('document', { querySelector: () => null });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	finishRun = null;
	dropRun = false;
	activeRun = null;
	runPosts = 0;
	streamGets = 0;
	messagesIn = new Map([
		['t1', [{ role: 'user', content: 'edit the notes' }, { role: 'assistant', content: 'Editing the notes now.' }]],
		['t2', [{ role: 'user', content: 'plan the week' }, { role: 'assistant', content: 'Done.' }]],
	]);
	serve();
});
// A new chat empties the queue, so the wait a let-go started in this test stops before the next.
afterEach(() => { store.newChat(); vi.unstubAllGlobals(); });

describe('a reconcile after a re-attach let go of a live run', () => {
	it('takes the server transcript, keeps the waiting message once at its end, holds it back and re-attaches', async () => {
		dropRun = true;
		void store.sendMessage('edit the notes');
		await settle();
		expect(finishRun, 'positive control: the run streams').toBeTypeOf('function');
		void store.sendMessage('and the list');
		await settle();
		expect(store.getQueueLength(), 'positive control: the second message waits').toBe(1);
		finishRun!(); // the stream drops; the re-attach cannot reach it and lets go
		await settle();
		expect(streamGets, 'positive control: the run tried to re-attach').toBe(1);
		expect(store.getIsStreaming(), 'positive control: nothing streams after the let-go').toBe(false);

		// The server has moved on while the run goes on: the reconcile below takes that transcript.
		activeRun = { runId: 'run-a', status: 'running', lastPersistedSeq: 0 };
		messagesIn.set('t1', [
			{ role: 'user', content: 'edit the notes' },
			{ role: 'assistant', content: 'Editing the notes now.' },
			{ role: 'assistant', content: 'Two notes changed so far.' },
		]);
		await store.reconcileThread();
		await settle();
		// Longer than a queued send's delay, shorter than the wait's next ask.
		await new Promise((r) => setTimeout(r, 300));

		expect(store.getMessages().map((m) => m.content), 'the server transcript, then the waiting message once')
			.toEqual(['edit the notes', 'Editing the notes now.', 'Two notes changed so far.', 'and the list']);
		expect(store.getMessages().at(-1)?.queued, 'the waiting bubble stays marked as queued').toBe(true);
		expect(store.getQueueLength(), 'the waiting message is held back').toBe(1);
		expect(runPosts, 'no second run is started while the run goes on').toBe(1);
		expect(streamGets, 'the reconcile re-attaches to the live run').toBe(2);
	});
});

describe('the run-ended notice', () => {
	it('comes once from a run that ends in the open chat', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		expect(finishRun, 'positive control: the run streams').toBeTypeOf('function');
		finishRun!();
		await settle();
		expect(runEndedEvents).toBe(1);
	});

	it('does not come from a run that ends in a chat the user left', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		expect(finishRun, 'positive control: the run streams').toBeTypeOf('function');
		await store.resumeThread('t2');
		await settle();
		const before = runEndedEvents;
		finishRun!(); // t1's run ends after t2 was opened
		await settle();
		expect(runEndedEvents - before).toBe(0);
	});
});
