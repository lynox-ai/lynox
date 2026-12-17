// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A turn the user stopped before its stream began is not sent again by any of the ways a turn
// is sent once more before its stream: the retry after a rate limit, the retry after a provider
// error, and the wait for an open review, whose answer would send it. It ends marked stopped,
// with no error told, and nothing sends it again by itself.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function sseStream(): { body: ReadableStream<Uint8Array>; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return { body, close: () => ctrl.close() };
}
const streamAnswer = (s: { body: ReadableStream<Uint8Array> }): Response =>
	new Response(s.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

let store: Store;
let urls: string[];

/** Every request goes to `route` first; a session request opens t1. */
function serve(route: (url: string, n: number) => Response | Promise<Response> | undefined): void {
	const seen: Record<string, number> = {};
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		urls.push(url);
		const key = url.replace(/^.*\/api/, '');
		seen[key] = (seen[key] ?? 0) + 1;
		const r = await route(url, seen[key]!);
		if (r) return r;
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/abort')) return json({ ok: true });
		return json({ messages: [], activeRun: null });
	}));
}

const runPosts = (): string[] => urls.filter((u) => u.endsWith('/run'));
const ownMsg = () => store.getMessages().find((m) => m.role === 'user' && m.content === 'go');

/** A promise held open until the test lets it go. */
function held<T>(): { promise: Promise<T>; release: (v: T) => void } {
	let release!: (v: T) => void;
	const promise = new Promise<T>((r) => { release = r; });
	return { promise, release };
}

/** The turn ended stopped: one send only, marked stopped and failed, no error, no queue, idle. */
function expectEndedStopped(): void {
	expect(runPosts(), 'nothing sent again').toHaveLength(1);
	const msg = ownMsg();
	expect(msg?.stoppedByUser, 'marked as stopped').toBe(true);
	expect(msg?.failed, 'failed, for a tap').toBe(true);
	expect(msg?.queued, 'not waiting to be sent').toBeFalsy();
	expect(store.getChatError(), 'a stop is not told as an error').toBeFalsy();
	expect(store.getQueueLength(), 'nothing queued to send it').toBe(0);
	expect(store.getIsStreaming()).toBe(false);
}

beforeEach(async () => {
	const data = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => { data.set(k, v); },
		removeItem: (k: string) => { data.delete(k); },
	});
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	urls = [];
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a turn stopped before its stream is not sent again', () => {
	it('control: a rate-limited send is sent once more after the wait', async () => {
		const s = sseStream();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? json({ error: 'slow down' }, 429, { 'Retry-After': '0' }) : streamAnswer(s)) : undefined));
		void store.sendMessage('go');
		await settle();
		await wait(50);
		expect(runPosts()).toHaveLength(2);
		s.close();
		await settle();
	});

	it('stopped while the send is out, then rate-limited: not sent again, ends stopped, the server said it did not run', async () => {
		const answer = held<Response>();
		serve((url) => (url.endsWith('/run') ? answer.promise : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(json({ error: 'slow down' }, 429, { 'Retry-After': '0' }));
		await settle();
		await wait(50);
		expectEndedStopped();
		expect(ownMsg()?.sendUnconfirmed, 'refused: no run started').toBeFalsy();
	});

	it('control: a send that meets a provider error is sent once more after the wait', async () => {
		const s = sseStream();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? json({ error: 'bad gateway' }, 502) : streamAnswer(s)) : undefined));
		void store.sendMessage('go');
		await settle();
		await wait(2200);
		expect(runPosts()).toHaveLength(2);
		s.close();
		await settle();
	});

	it('stopped while the send is out, then a provider error: not sent again, ends stopped and unconfirmed', async () => {
		const answer = held<Response>();
		serve((url) => (url.endsWith('/run') ? answer.promise : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(json({ error: 'bad gateway' }, 502));
		await settle();
		await wait(2200);
		expectEndedStopped();
		expect(ownMsg()?.sendUnconfirmed, 'it may have run: asked about before a send').toBe(true);
	});

	it('control: a message the open review holds waits in the queue', async () => {
		serve((url) => {
			if (url.endsWith('/run')) return json({ error: 'held', code: 'review_pending', runId: 'run-7' }, 409);
			if (url.endsWith('/changeset')) return json({ error: 'no' }, 500);
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		expect(ownMsg()?.queueId, 'put back to wait for the review').toBeTruthy();
	});

	it('stopped while the send is out, then held for the open review: not put back to wait, ends stopped', async () => {
		const answer = held<Response>();
		serve((url) => {
			if (url.endsWith('/run')) return answer.promise;
			if (url.endsWith('/changeset')) return json({ error: 'no' }, 500);
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(json({ error: 'held', code: 'review_pending', runId: 'run-7' }, 409));
		await settle();
		expectEndedStopped();
		expect(ownMsg()?.queueId, 'not put back to wait for the review').toBeFalsy();
		expect(urls.some((u) => u.endsWith('/changeset')), 'the review card is not fetched for it').toBe(false);
		expect(ownMsg()?.sendUnconfirmed, 'refused: no run started').toBeFalsy();
	});
});
