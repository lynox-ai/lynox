// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A turn the user stopped before its stream began is not sent again by any of the ways a turn
// is sent once more before its stream: the retry after a rate limit, the retry after a provider
// error, and the wait for an open review, whose answer would send it. A stop during the wait
// before a retry ends that wait at once. The turn ends marked stopped, with no error told, and
// nothing sends it again by itself, also when the user sends and stops another turn meanwhile.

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
function serve(route: (url: string, n: number, signal?: AbortSignal) => Response | Promise<Response> | undefined): void {
	const seen: Record<string, number> = {};
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		urls.push(url);
		const key = url.replace(/^.*\/api/, '');
		seen[key] = (seen[key] ?? 0) + 1;
		const r = await route(url, seen[key]!, init?.signal ?? undefined);
		if (r) return r;
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/abort')) return json({ ok: true });
		return json({ messages: [], activeRun: null });
	}));
}

const runPosts = (): string[] => urls.filter((u) => u.endsWith('/run'));
const ownMsg = () => store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
const heldForReview = (): Response => json({ error: 'held', code: 'review_pending', runId: 'run-7' }, 409);
const reviewCard = (): Response => json({ hasChanges: true, runId: 'run-7', files: [{ file: 'notes.md', status: 'modified', diff: '+a' }] });

/** A request that is never answered and fails as a browser's does when its signal is aborted. */
function cutByAbort(signal: AbortSignal | undefined): Promise<Response> {
	return new Promise<Response>((_, reject) => {
		signal?.addEventListener('abort', () => { reject(new DOMException('The operation was aborted.', 'AbortError')); }, { once: true });
	});
}
const busy = (): Response => json({ error: 'A run is already in progress for this session' }, 409);

/** A promise held open until the test lets it go. */
function held<T>(): { promise: Promise<T>; release: (v: T) => void } {
	let release!: (v: T) => void;
	const promise = new Promise<T>((r) => { release = r; });
	return { promise, release };
}

/** The turn ended stopped: no send after `sends`, marked stopped and failed, no error, no queue, idle. */
function expectEndedStopped(sends = 1): void {
	expect(runPosts(), 'nothing sent again').toHaveLength(sends);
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
		// The server asks for a long wait: a stopped turn does not wait it out.
		answer.release(json({ error: 'slow down' }, 429, { 'Retry-After': '30' }));
		await settle();
		expectEndedStopped();
		expect(store.getRetryStatus(), 'no retry notice for a stopped turn').toBeNull();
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

	it('control: a message the open review holds waits for it, queued, with the review card shown', async () => {
		serve((url) => {
			if (url.endsWith('/run')) return heldForReview();
			if (url.endsWith('/changeset')) return reviewCard();
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		expect(ownMsg(), 'waits to be sent').toMatchObject({ queued: true, failed: false });
		expect(store.getQueueLength(), 'in the queue').toBe(1);
		expect(store.getPendingChangeset(), 'the review card is shown').not.toBeNull();
	});

	it('stopped while the send is out, then held for the open review: not put back to wait, ends stopped', async () => {
		const answer = held<Response>();
		serve((url) => {
			if (url.endsWith('/run')) return answer.promise;
			if (url.endsWith('/changeset')) return reviewCard();
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(heldForReview());
		await settle();
		expectEndedStopped();
		expect(ownMsg()?.queueId, 'not put back to wait for the review').toBeFalsy();
		expect(urls.some((u) => u.endsWith('/changeset')), 'the review card is not fetched for it').toBe(false);
		expect(ownMsg()?.sendUnconfirmed, 'refused: no run started').toBeFalsy();
	});

	it('stopped during the wait before the retry: the wait ends at once, nothing is sent, the retry notice goes', async () => {
		serve((url) => (url.endsWith('/run') ? json({ error: 'slow down' }, 429, { 'Retry-After': '30' }) : undefined));
		void store.sendMessage('go');
		await settle();
		expect(store.getRetryStatus(), 'waiting to send again').not.toBeNull();
		await store.abortRun();
		await settle();
		expectEndedStopped();
		expect(store.getRetryStatus(), 'the retry notice is gone').toBeNull();
	});

	it('stopped, then another turn sent and stopped before the first one is answered: the first is still not sent again', async () => {
		const first = held<Response>();
		const second = held<Response>();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? first.promise : n === 2 ? second.promise : json({ error: 'sent again' }, 500)) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		void store.sendMessage('next');
		await settle();
		expect(runPosts(), 'the second turn is out').toHaveLength(2);
		await store.abortRun();
		await settle();
		first.release(json({ error: 'slow down' }, 429, { 'Retry-After': '0' }));
		await settle();
		await wait(50);
		expect(runPosts(), 'the first turn is not sent again').toHaveLength(2);
		expect(ownMsg()?.stoppedByUser, 'the first turn is marked stopped').toBe(true);
		second.release(json({ error: 'slow down' }, 429, { 'Retry-After': '0' }));
		await settle();
		await wait(50);
		expect(runPosts(), 'nor the second').toHaveLength(2);
	});

	it('stopped, then another turn sent and stopped, then the first is held for the review: it is not put back to wait', async () => {
		const first = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return n === 1 ? first.promise : new Promise<Response>(() => {});
			if (url.endsWith('/changeset')) return reviewCard();
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		void store.sendMessage('next');
		await settle();
		await store.abortRun();
		await settle();
		first.release(heldForReview());
		await settle();
		expect(store.getQueueLength(), 'nothing waits for the review').toBe(0);
		expect(urls.some((u) => u.endsWith('/changeset')), 'the review card is not fetched for it').toBe(false);
	});

	it('a stop of an earlier turn does not end a later one: its rate-limited send is sent once more', async () => {
		const first = held<Response>();
		const s = sseStream();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? first.promise : n === 2 ? json({ error: 'slow down' }, 429, { 'Retry-After': '0' }) : streamAnswer(s)) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		first.release(json({ error: 'slow down' }, 429, { 'Retry-After': '0' }));
		await settle();
		void store.sendMessage('next');
		await settle();
		await wait(50);
		expect(runPosts(), 'the later turn is sent again after its wait').toHaveLength(3);
		const later = store.getMessages().find((m) => m.role === 'user' && m.content === 'next');
		expect(later?.stoppedByUser, 'the later turn is not stopped').toBeFalsy();
		s.close();
		await settle();
	});

	it('stopped while a busy poll asks again: the poll ends there, nothing more is sent, ends stopped', async () => {
		serve((url, n, signal) => {
			if (url.endsWith('/run')) return n === 1 ? busy() : cutByAbort(signal);
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await wait(3_300); // the first poll
		await settle();
		expect(runPosts(), 'the poll asks again').toHaveLength(2);
		await store.abortRun();
		await settle();
		await wait(3_300); // a second poll, were the loop still running
		await settle();
		expectEndedStopped(2);
	});

	it('stopped, then another turn sent and stopped, then the first is answered busy: no poll sends it again', async () => {
		const first = held<Response>();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? first.promise : n === 2 ? new Promise<Response>(() => {}) : busy()) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		void store.sendMessage('next');
		await settle();
		await store.abortRun();
		await settle();
		first.release(busy());
		await settle();
		await wait(3_300); // past one busy-poll interval: a poll would have asked again
		await settle();
		expect(runPosts(), 'the first turn is not sent again').toHaveLength(2);
		expect(ownMsg()?.stoppedByUser, 'the first turn is marked stopped').toBe(true);
	});

	it('stopped, then another turn sent and stopped, then the first is answered as still running: no wait sends it again', async () => {
		const first = held<Response>();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? first.promise : n === 2 ? new Promise<Response>(() => {}) : json({ error: 'running', code: 'turn_in_progress', retryAfterMs: 50 }, 409)) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		void store.sendMessage('next');
		await settle();
		await store.abortRun();
		await settle();
		first.release(json({ error: 'running', code: 'turn_in_progress', retryAfterMs: 50 }, 409));
		await settle();
		await wait(300);
		await settle();
		expect(runPosts(), 'the first turn is not sent again').toHaveLength(2);
		expect(ownMsg()?.stoppedByUser, 'the first turn is marked stopped').toBe(true);
	});

	it('a turn stopped before its rate limit came leaves the retry notice of a newer turn alone', async () => {
		const first = held<Response>();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? first.promise : json({ error: 'slow down' }, 429, { 'Retry-After': '30' })) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		void store.sendMessage('next');
		await settle();
		expect(store.getRetryStatus(), 'the newer turn waits to send again').not.toBeNull();
		first.release(json({ error: 'slow down' }, 429, { 'Retry-After': '0' }));
		await settle();
		await wait(50);
		expect(store.getRetryStatus(), 'still the newer turn\'s notice').not.toBeNull();
		expect(ownMsg()?.stoppedByUser, 'the first turn ended stopped').toBe(true);
	});

	it('stopped after a lost session was opened again, then rate-limited: not sent a third time, ends refused', async () => {
		const resent = held<Response>();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? json({ error: 'no session' }, 404) : n === 2 ? resent.promise : json({ error: 'sent again' }, 500)) : undefined));
		void store.sendMessage('go');
		await settle();
		expect(runPosts(), 'sent again into the session opened again').toHaveLength(2);
		await store.abortRun();
		resent.release(json({ error: 'slow down' }, 429, { 'Retry-After': '0' }));
		await settle();
		await wait(50);
		expectEndedStopped(2);
		expect(ownMsg()?.sendUnconfirmed, 'refused: no run started').toBeFalsy();
	});
});
