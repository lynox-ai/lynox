// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isChatRunClientKey } from '../contract/http.js';
import { newTurnKey, collapseKeyedRetries } from '../utils/chat-turn-key.js';
import { offlineTurnArrived, trailingTurnNote } from '../utils/active-runs.js';

// Every user message gets one key when its bubble is made and sends it as `client_key` with every
// send of it, so a send repeated after its answer was lost does not run the turn twice. The
// server's answers to that key (running, being prepared, run already, not checked) start nothing
// here either. A message the server holds under its key is one bubble, however often it was sent.

type Store = typeof import('./chat.svelte.js');
type I18n = typeof import('../i18n.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const offline = (): never => { throw new TypeError('Failed to fetch'); };

/** An SSE answer that ends with `done`, after an optional text. */
function doneStream(text?: string): Response {
	const enc = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			if (text !== undefined) c.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ text })}\n\n`));
			c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
			c.close();
		},
	});
	return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** An SSE answer that stays open until `close`. */
function openStream(): { response: Response; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return { response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), close: () => { try { ctrl.close(); } catch { /* closed */ } } };
}

let store: Store;
let i18n: I18n;
let calls: string[];
/** The `client_key` of every POST to `/run`, in order. */
let runKeys: (string | undefined)[];
let listeners: Record<string, () => void>;
let transcript: unknown;

/** Every request goes to `route` first; then sessions, the registry and transcripts as an idle thread. */
function serve(route: (url: string, n: number, init?: RequestInit) => Response | Promise<Response | undefined> | undefined): void {
	const seen: Record<string, number> = {};
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push(`${init?.method ?? 'GET'} ${url}`);
		if (url.endsWith('/run') && typeof init?.body === 'string') {
			runKeys.push((JSON.parse(init.body) as { client_key?: string }).client_key);
		}
		const key = url.replace(/^.*\/api/, '');
		seen[key] = (seen[key] ?? 0) + 1;
		const r = await route(url, seen[key]!, init);
		if (r) return r;
		if (url.endsWith('/sessions')) {
			const asked = typeof init?.body === 'string' ? (JSON.parse(init.body) as { threadId?: string }).threadId : undefined;
			return json({ sessionId: asked ?? 't1' });
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (url.endsWith('/run')) return doneStream('answer');
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json(transcript);
	}));
}

const runPosts = (): number => calls.filter((u) => u.startsWith('POST') && u.endsWith('/run')).length;
const users = () => store.getMessages().filter((m) => m.role === 'user');

/** A thread `t1` saved in this browser, as a reload finds it. */
function saveThread(messages: unknown[], queue?: unknown[]): void {
	localStorage.setItem('lynox-chat', JSON.stringify({ sessionId: 't1', threads: { t1: messages }, ...(queue ? { queues: { t1: queue } } : {}) }));
}

const KEY_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const KEY_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const RUN_ID = 'cccccccc-3333-4333-8333-cccccccccccc';

beforeEach(async () => {
	localStorage.clear();
	listeners = {};
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; } });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	i18n = await import('../i18n.svelte.js');
	calls = [];
	runKeys = [];
	transcript = { messages: [], activeRun: null };
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('the key a message gets', () => {
	it('a new message gets a key of the server form and sends it as client_key', async () => {
		serve(() => undefined);
		await store.sendMessage('hello');
		await settle();
		const key = users()[0]!.turnKey;
		expect(isChatRunClientKey(key)).toBe(true);
		expect(runKeys).toEqual([key]);
	});

	it('without crypto.randomUUID every new bubble gets a hex key the server accepts', async () => {
		const real = globalThis.crypto;
		vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
		expect(newTurnKey()).toMatch(/^[0-9a-f]{32}$/);
		serve(() => undefined);
		await store.sendMessage('one');
		await settle();
		await store.sendMessage('two');
		await settle();
		const keys = users().map((m) => m.turnKey);
		for (const k of keys) {
			expect(k).toMatch(/^[0-9a-f]{32}$/);
			expect(isChatRunClientKey(k)).toBe(true);
		}
		expect(keys[0]).not.toBe(keys[1]);
		expect(runKeys).toEqual(keys);
	});

	it('a new message after a failed one gets a new key, and the failed one keeps its own', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? offline() : undefined));
		await store.sendMessage('first');
		await settle();
		const failed = users()[0]!;
		expect(failed.failed).toBe(true);
		const failedKey = failed.turnKey;
		await store.sendMessage('second');
		await settle();
		const second = users().find((m) => m.content === 'second')!;
		expect(isChatRunClientKey(second.turnKey)).toBe(true);
		expect(second.turnKey).not.toBe(failedKey);
		expect(failed.turnKey).toBe(failedKey);
		expect(runKeys).toEqual([failedKey, second.turnKey]);
	});
});

describe('every way of sending a message again sends its key', () => {
	it('the tap on a failed message sends the key it was first sent with', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? offline() : undefined));
		await store.sendMessage('go');
		await settle();
		const msg = users()[0]!;
		const key = msg.turnKey;
		await store.retryFailedTurn(msg, 'go');
		await settle();
		expect(runPosts()).toBe(2);
		expect(runKeys).toEqual([key, key]);
		expect(users().map((m) => m.turnKey)).toEqual([key]);
	});

	it('the reconnect re-sends a failed message (refire) with the key it was first sent with', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? offline() : undefined));
		await store.sendMessage('go');
		await settle();
		const key = users()[0]!.turnKey;
		expect(users()[0]!.sendUnconfirmed).toBe(true);
		listeners['online']!();
		await settle();
		await wait(650);
		await settle();
		expect(runPosts()).toBe(2);
		expect(runKeys).toEqual([key, key]);
	});

	it('the 5xx retry sends the same key again', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? new Response('bad gateway', { status: 502 }) : undefined));
		await store.sendMessage('go');
		await wait(2200);
		await settle();
		expect(runPosts()).toBe(2);
		expect(runKeys[0]).toBe(users()[0]!.turnKey);
		expect(runKeys[1]).toBe(runKeys[0]);
	});

	it('the busy poll sends the same key again', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? json({ error: 'A run is already in progress for this session' }, 409) : undefined));
		await store.sendMessage('go');
		await wait(3200);
		await settle();
		expect(runPosts()).toBe(2);
		expect(runKeys[0]).toBe(users()[0]!.turnKey);
		expect(runKeys[1]).toBe(runKeys[0]);
	});

	it('the Retry on an interrupted run sends the key of the interrupted message', async () => {
		saveThread([]);
		transcript = {
			messages: [{ role: 'user', content: 'go', client_key: KEY_A, created_at: '2026-01-01T00:00:00Z' }],
			activeRun: { runId: 'r1', status: 'interrupted', lastPersistedSeq: 0 },
		};
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		expect(store.getRunInterrupted()).toEqual({ runId: 'r1' });
		await store.retryInterruptedRun();
		await settle();
		expect(runKeys).toEqual([KEY_A]);
	});

	it('the tap on a held message sends the key the held bubble got', async () => {
		saveThread([{ role: 'user', content: 'later', held: true, turnKey: KEY_A, createdAt: '2026-01-01T00:00:00Z' }]);
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		const held = users().find((m) => m.held)!;
		expect(held.turnKey).toBe(KEY_A);
		await store.sendHeldMessage(held);
		await settle();
		expect(runKeys).toEqual([KEY_A]);
		expect(users().filter((m) => m.content === 'later').map((m) => m.turnKey)).toEqual([KEY_A]);
	});

	it('a queued message saved before keys existed gets one key on loading, and its bubble and its send carry it', async () => {
		saveThread([{ role: 'user', content: 'later', queued: true, queueId: 'q1', createdAt: '2026-01-01T00:00:00Z' }], [{ id: 'q1', task: 'later' }]);
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		await wait(150);
		await settle();
		expect(runPosts()).toBe(1);
		const bubble = users().find((m) => m.content === 'later')!;
		expect(isChatRunClientKey(bubble.turnKey)).toBe(true);
		expect(runKeys).toEqual([bubble.turnKey]);
	});
});

describe('the answers to a key start nothing', () => {
	it('turn_in_progress, then 404 on its stream: the conversation is loaded and nothing is sent again', async () => {
		serve((url) => {
			if (url.endsWith('/run')) return json({ error: 'This message is already running', code: 'turn_in_progress', runId: RUN_ID }, 409);
			if (url.includes(`/runs/${RUN_ID}/stream`)) return json({ error: 'not found' }, 404);
			// The run ended before the stream was reached: the transcript holds the message and its answer.
			if (url.endsWith('/threads/t1/messages')) return json({ messages: [{ role: 'user', content: 'go', client_key: runKeys[0] }, { role: 'assistant', content: 'the answer' }], activeRun: null });
			return undefined;
		});
		await store.sendMessage('go');
		await settle();
		expect(runPosts()).toBe(1);
		const streamAt = calls.findIndex((u) => u.includes(`/runs/${RUN_ID}/stream?since=0`));
		expect(streamAt).toBeGreaterThanOrEqual(0);
		expect(calls.slice(streamAt).some((u) => u.endsWith('/threads/t1/messages'))).toBe(true);
		expect(store.getMessages().map((m) => m.content)).toEqual(['go', 'the answer']);
		expect(users()[0]!.failed).toBeFalsy();
		expect(store.getIsStreaming()).toBe(false);
	});

	it('turn_in_progress with a runId attaches to that run\'s stream instead of sending again', async () => {
		serve((url) => {
			if (url.endsWith('/run')) return json({ error: 'This message is already running', code: 'turn_in_progress', runId: RUN_ID }, 409);
			if (url.includes(`/runs/${RUN_ID}/stream`)) return doneStream('from the running turn');
			return undefined;
		});
		await store.sendMessage('go');
		await settle();
		expect(runPosts()).toBe(1);
		expect(calls.filter((u) => u.includes(`/runs/${RUN_ID}/stream`))).toHaveLength(1);
	});

	it('turn_in_progress without a runId sends the same request again after retryAfterMs', async () => {
		let firstAt = 0;
		let secondAt = 0;
		serve((url, n) => {
			if (!url.endsWith('/run')) return undefined;
			if (n === 1) { firstAt = Date.now(); return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 600 }, 409); }
			secondAt = Date.now();
			return undefined;
		});
		await store.sendMessage('go');
		await wait(800);
		await settle();
		expect(runPosts()).toBe(2);
		expect(runKeys[1]).toBe(runKeys[0]);
		// The named wait, not the floor (250 ms) nor the default (1000 ms).
		expect(secondAt - firstAt).toBeGreaterThanOrEqual(550);
		expect(secondAt - firstAt).toBeLessThan(950);
		expect(users()[0]!.failed).toBeFalsy();
	});

	it('503 turn_unknown sends the same request again after retryAfterMs', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1
			? json({ error: 'The message could not be checked', code: 'turn_unknown', retryAfterMs: 300 }, 503)
			: undefined));
		await store.sendMessage('go');
		await wait(450);
		await settle();
		expect(runPosts()).toBe(2);
		expect(runKeys[1]).toBe(runKeys[0]);
		expect(users()[0]!.failed).toBeFalsy();
	});

	it('a tap on an unconfirmed message after its turn finished starts no second run: turn_already_ran loads the conversation and clears the failed mark', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? offline() : undefined));
		await store.sendMessage('go');
		await settle();
		const msg = users()[0]!;
		const key = msg.turnKey;
		expect(msg.failed && msg.sendUnconfirmed).toBe(true);
		transcript = { messages: [{ role: 'user', content: 'go', client_key: key }, { role: 'assistant', content: 'the answer' }], activeRun: null };
		serve((url) => (url.endsWith('/run') ? json({ error: 'This message has already been run', code: 'turn_already_ran' }, 409) : undefined));
		const before = runPosts();
		await store.retryFailedTurn(msg, 'go');
		await settle();
		// The tap's one send, answered "already ran": nothing is sent after it.
		expect(runPosts() - before).toBe(1);
		expect(runKeys).toEqual([key, key]);
		expect(calls.some((u) => u.includes('/stream'))).toBe(false);
		expect(store.getMessages().map((m) => m.content)).toEqual(['go', 'the answer']);
		expect(users()[0]!.failed).toBeFalsy();
		expect(store.getChatError()).toBeNull();
		expect(store.getIsStreaming()).toBe(false);
	});
});

describe('the mark for a send the instance did not answer', () => {
	it('a 502 without a code marks the bubble "No response — tap to retry", in German and English', async () => {
		serve((url) => (url.endsWith('/run') ? new Response('bad gateway', { status: 502 }) : undefined));
		await store.sendMessage('go');
		await wait(2200);
		await settle();
		const msg = users()[0]!;
		expect(msg.failed).toBe(true);
		expect(msg.noResponse).toBe(true);
		i18n.setLocale('de');
		expect(i18n.t('chat.send_no_response')).toBe('Keine Antwort — tippen zum Wiederholen');
		i18n.setLocale('en');
		expect(i18n.t('chat.send_no_response')).toBe('No response — tap to retry');
	});

	it('a 503 with the server\'s restart code keeps the "not sent" mark', async () => {
		serve((url) => (url.endsWith('/run') ? json({ error: 'restarting', code: 'instance_restarting' }, 503) : undefined));
		await store.sendMessage('go');
		await settle();
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.noResponse).toBeFalsy();
	});
});

describe('a message the server holds under its key is one bubble', () => {
	const FAILED_THEN_RAN = [
		{ role: 'user', content: 'go', client_key: KEY_A },
		{ role: 'assistant', content: '', note: { code: 'provider_error' } },
		{ role: 'user', content: 'go', client_key: KEY_A },
		{ role: 'assistant', content: 'the answer' },
	];
	const STOPPED_THEN_RAN = [
		{ role: 'user', content: 'go', client_key: KEY_A },
		{ role: 'assistant', content: 'part of an answer' },
		{ role: 'assistant', content: '', note: { code: 'run_interrupted' } },
		{ role: 'user', content: 'go', client_key: KEY_A },
		{ role: 'assistant', content: 'the answer' },
	];

	it('a transcript with two rows of one key (failed, then run) shows one bubble, and the failure note stays in place', async () => {
		saveThread([]);
		transcript = { messages: FAILED_THEN_RAN, activeRun: null };
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		expect(users().map((m) => m.turnKey)).toEqual([KEY_A]);
		expect(store.getMessages().map((m) => m.note?.code ?? m.content)).toEqual(['provider_error', 'go', 'the answer']);
	});

	it('after a stop that kept the question, both questions stay visible', async () => {
		saveThread([]);
		transcript = { messages: STOPPED_THEN_RAN, activeRun: null };
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		expect(users().map((m) => m.content)).toEqual(['go', 'go']);
		expect(collapseKeyedRetries(STOPPED_THEN_RAN)).toHaveLength(5);
	});

	it('trailingTurnNote and offlineTurnArrived count a folded group of one key as one row', () => {
		const withNote = [...FAILED_THEN_RAN.slice(0, 3), { role: 'assistant', content: '', note: { code: 'tool_loop_break' } }];
		expect(trailingTurnNote({ messages: withNote }, 1)).toEqual({ code: 'tool_loop_break' });
		expect(trailingTurnNote({ messages: withNote }, 2)).toBeNull();
		expect(offlineTurnArrived({ messages: FAILED_THEN_RAN }, 0, 'go')).toBe(true);
		expect(offlineTurnArrived({ messages: FAILED_THEN_RAN }, 1, 'go')).toBe(false);
	});

	it('offlineTurnArrived counts each key once: after a failed send and its run (two rows of one key) it says the turn arrived, by its key', () => {
		const rows = [{ role: 'user', content: 'earlier', client_key: KEY_B }, { role: 'assistant', content: 'ok' }, ...FAILED_THEN_RAN];
		expect(offlineTurnArrived({ messages: rows }, 1, 'go', KEY_A)).toBe(true);
		// The key decides over the words: another message with the same words is not this one.
		expect(offlineTurnArrived({ messages: rows }, 1, 'go', KEY_B)).toBe(false);
	});

	it('serverLength compares after the fold: a transcript longer only by a failed send\'s row does not replace a failed bubble the server never had', async () => {
		saveThread([
			{ role: 'user', content: 'go', turnKey: KEY_A },
			{ role: 'assistant', content: 'the answer' },
			{ role: 'user', content: 'lost', turnKey: KEY_B, failed: true },
		]);
		// Three rows, two once folded; a run is still live, so a shorter transcript is not taken.
		transcript = { messages: FAILED_THEN_RAN.slice(0, 3), activeRun: { runId: 'r1', status: 'running', lastPersistedSeq: 0 } };
		serve((url) => (url.includes('/runs/r1/stream') ? json({}, 404) : undefined));
		await store.resumeThread('t1');
		await settle();
		expect(users().map((m) => m.content)).toEqual(['go', 'lost']);
		expect(users()[1]!.failed).toBe(true);
	});

	it('a queued turn whose message the server has shows one bubble after a reconcile, and is not sent again', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'two', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'two', turnKey: KEY_A }],
		);
		transcript = { messages: [{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' }], activeRun: null };
		// No answer about a review: the queue waits, as after a reload.
		serve((url) => (url.endsWith('/changeset') ? json({}, 500) : undefined));
		await store.resumeThread('t1');
		await settle();
		expect(users().filter((m) => m.content === 'two')).toHaveLength(1);
		expect(store.getQueueLength()).toBe(1);
		// The message reached the server meanwhile (another tab, a send whose answer was lost).
		transcript = { messages: [...(transcript as { messages: unknown[] }).messages, { role: 'user', content: 'two', client_key: KEY_A }, { role: 'assistant', content: 'two answered' }], activeRun: null };
		await store.reconcileThread();
		await settle();
		await wait(150);
		await settle();
		expect(users().filter((m) => m.content === 'two')).toHaveLength(1);
		expect(users().find((m) => m.content === 'two')!.queued).toBeFalsy();
		expect(store.getQueueLength()).toBe(0);
		expect(runPosts()).toBe(0);
	});
});

describe('fixes around the key', () => {
	it('a new message whose bubble a reopen dropped while it was sent is put back with the key its send carried, and the tap sends that key', async () => {
		saveThread([]);
		let releaseRun!: () => void;
		const runGate = new Promise<void>((r) => { releaseRun = r; });
		let releaseResume!: () => void;
		const resumeGate = new Promise<void>((r) => { releaseResume = r; });
		serve(async (url, n, init) => {
			if (url.endsWith('/run') && n === 1) { await runGate; return offline(); }
			if (url.endsWith('/sessions') && typeof init?.body === 'string' && init.body.includes('threadId')) { await resumeGate; }
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		const sentKey = runKeys[0];
		expect(isChatRunClientKey(sentKey)).toBe(true);
		// Reopened from the saved copy, which does not hold the message yet.
		void store.resumeThread('t1');
		await settle();
		expect(users()).toHaveLength(0);
		releaseRun();
		await settle();
		const back = users().find((m) => m.content === 'go')!;
		expect(back.failed).toBe(true);
		expect(back.turnKey).toBe(sentKey);
		releaseResume();
		await settle();
		const shown = users().find((m) => m.content === 'go')!;
		await store.retryFailedTurn(shown, 'go');
		await settle();
		expect(runKeys).toEqual([sentKey, sentKey]);
	});

	it('the tap on a failed message no longer on screen sends it as a new bubble with its own key', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? offline() : undefined));
		await store.sendMessage('go');
		await settle();
		const key = users()[0]!.turnKey;
		const offScreen = { ...users()[0]! };
		await store.retryFailedTurn(offScreen, 'go');
		await settle();
		expect(runKeys).toEqual([key, key]);
		expect(users().filter((m) => m.turnKey === key && !m.failed)).toHaveLength(1);
	});

	it('a message whose only server row failed stays queued with its entry after a reopen', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		transcript = {
			messages: [
				{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' },
				{ role: 'user', content: 'go', client_key: KEY_A }, { role: 'assistant', content: '', note: { code: 'provider_error' } },
			],
			activeRun: null,
		};
		// No answer about a review: the queue waits, as after a reload.
		serve((url) => (url.endsWith('/changeset') ? json({}, 500) : undefined));
		await store.resumeThread('t1');
		await settle();
		expect(store.getQueueLength()).toBe(1);
		expect(users().filter((m) => m.content === 'go' && m.queued && m.queueId === 'q1' && m.turnKey === KEY_A)).toHaveLength(1);
		expect(runPosts()).toBe(0);
	});

	it('a failed bubble the server holds as answered under its key does not keep a shorter settled transcript from being taken', async () => {
		saveThread([
			{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' },
			{ role: 'user', content: 'go', turnKey: KEY_A, failed: true },
		]);
		transcript = { messages: [{ role: 'user', content: 'go', client_key: KEY_A }, { role: 'assistant', content: 'the answer' }], activeRun: null };
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		expect(store.getMessages().map((m) => m.content)).toEqual(['go', 'the answer']);
		expect(users()[0]!.failed).toBeFalsy();
	});

	it('the busy poll keeps polling when an answer to the key ends on a busy 409, and the turn then runs', async () => {
		const busy = (): Response => json({ error: 'A run is already in progress for this session' }, 409);
		serve((url, n) => {
			if (!url.endsWith('/run')) return undefined;
			if (n === 1 || n === 3) return busy();
			if (n === 2) return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 250 }, 409);
			return undefined;
		});
		void store.sendMessage('go');
		await wait(6700);
		await settle();
		expect(runPosts()).toBe(4);
		expect(new Set(runKeys).size).toBe(1);
		expect(users()[0]!.failed).toBeFalsy();
		expect(store.getMessages().some((m) => m.role === 'assistant' && m.content === 'answer')).toBe(true);
	});

	it('an answer to the key inside the busy poll ends the poll: turn_already_ran loads the conversation', async () => {
		serve((url, n) => {
			if (url.endsWith('/run')) return n === 1 ? json({ error: 'A run is already in progress for this session' }, 409) : json({ error: 'This message has already been run', code: 'turn_already_ran' }, 409);
			if (url.endsWith('/threads/t1/messages')) return json({ messages: [{ role: 'user', content: 'go', client_key: runKeys[0] }, { role: 'assistant', content: 'the answer' }], activeRun: null });
			return undefined;
		});
		await store.sendMessage('go');
		await wait(3400);
		await settle();
		expect(runPosts()).toBe(2);
		expect(store.getIsStreaming()).toBe(false);
		expect(store.getMessages().map((m) => m.content)).toEqual(['go', 'the answer']);
		expect(users()[0]!.queued).toBeFalsy();
	});

	it('an answer to the key that lands after another thread opened leaves that thread\'s error and state', async () => {
		let releaseRun!: () => void;
		const runGate = new Promise<void>((r) => { releaseRun = r; });
		serve(async (url, n, init) => {
			if (url.endsWith('/run') && n === 1) { await runGate; return json({ error: 'This message has already been run', code: 'turn_already_ran' }, 409); }
			if (url.endsWith('/sessions') && typeof init?.body === 'string' && init.body.includes('"t2"')) return json({ error: 'boom' }, 500);
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		const opened = i18n.t('chat.error_open_thread');
		expect(store.getChatError()).toBe(opened);
		const streamingBefore = store.getIsStreaming();
		releaseRun();
		await settle();
		expect(store.getChatError()).toBe(opened);
		expect(store.getSessionId()).toBe('t2');
		expect(store.getIsStreaming()).toBe(streamingBefore);
		expect(store.getRetryStatus()).toBeNull();
	});

	it('an answer to the key that lands after another thread opened and started its own turn leaves that turn streaming', async () => {
		let releaseRun!: () => void;
		const runGate = new Promise<void>((r) => { releaseRun = r; });
		const open = openStream();
		serve(async (url, n) => {
			if (url.endsWith('/sessions/t1/run') && n === 1) { await runGate; return json({ error: 'This message has already been run', code: 'turn_already_ran' }, 409); }
			if (url.endsWith('/sessions/t2/run')) return open.response;
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		void store.sendMessage('other');
		await settle();
		expect(store.getIsStreaming()).toBe(true);
		releaseRun();
		await settle();
		expect(store.getSessionId()).toBe('t2');
		expect(store.getIsStreaming()).toBe(true);
		open.close();
		await settle();
	});

	it('a wait for a key that ends after another thread opened and started its own turn leaves that turn streaming', async () => {
		const open = openStream();
		serve((url) => {
			if (url.endsWith('/sessions/t1/run')) return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 600 }, 409);
			if (url.endsWith('/sessions/t2/run')) return open.response;
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		void store.sendMessage('other');
		await settle();
		expect(store.getIsStreaming()).toBe(true);
		await wait(800);
		await settle();
		expect(calls.filter((u) => u.endsWith('/sessions/t1/run'))).toHaveLength(1);
		expect(store.getSessionId()).toBe('t2');
		expect(store.getIsStreaming()).toBe(true);
		open.close();
		await settle();
	});

	it('a stop during a wait for a key inside the busy poll ends the wait: nothing more is sent, the message is failed', async () => {
		serve((url, n) => {
			if (!url.endsWith('/run')) return undefined;
			if (n === 1) return json({ error: 'A run is already in progress for this session' }, 409);
			return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 2000 }, 409);
		});
		void store.sendMessage('go');
		await wait(3400);
		await settle();
		expect(runPosts()).toBe(2);
		await store.abortRun();
		await settle();
		await wait(2300);
		await settle();
		expect(runPosts()).toBe(2);
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.queued).toBeFalsy();
		expect(store.getIsStreaming()).toBe(false);
	});

	it('a message stopped in the busy poll is not sent again on the next online event, and a tap still sends it', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? json({ error: 'A run is already in progress for this session' }, 409) : undefined));
		void store.sendMessage('go');
		await wait(500);
		await settle();
		expect(runPosts()).toBe(1);
		await store.abortRun();
		await settle();
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.stoppedByUser).toBe(true);
		listeners['online']!();
		await settle();
		await wait(650);
		await settle();
		expect(runPosts()).toBe(1);
		await store.retryFailedTurn(users()[0]!, 'go');
		await settle();
		expect(runPosts()).toBe(2);
		expect(users()[0]!.stoppedByUser).toBe(false);
	});

	it('a tap on a stopped message made offline clears the stop mark, so the next online event sends it', async () => {
		serve((url, n) => (url.endsWith('/run') && n === 1 ? json({ error: 'A run is already in progress for this session' }, 409) : undefined));
		void store.sendMessage('go');
		await wait(500);
		await settle();
		await store.abortRun();
		await settle();
		expect(users()[0]!.stoppedByUser).toBe(true);
		vi.stubGlobal('navigator', { onLine: false });
		await store.retryFailedTurn(users()[0]!, 'go');
		await settle();
		expect(runPosts()).toBe(1);
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.stoppedByUser).toBe(false);
		vi.stubGlobal('navigator', { onLine: true });
		listeners['online']!();
		await settle();
		await wait(650);
		await settle();
		expect(runPosts()).toBe(2);
	});

	it('a queued message that still carries a stop mark loses it when its run takes the bubble', async () => {
		saveThread([{ role: 'user', content: 'later', queued: true, queueId: 'q1', turnKey: KEY_A, stoppedByUser: true, createdAt: '2026-01-01T00:00:00Z' }], [{ id: 'q1', task: 'later', turnKey: KEY_A }]);
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		await wait(150);
		await settle();
		expect(runPosts()).toBe(1);
		expect(users().find((m) => m.content === 'later')!.stoppedByUser).toBe(false);
	});

	it('a message stopped in the wait for its key is not sent again on the next online event', async () => {
		serve((url, n) => {
			if (!url.endsWith('/run')) return undefined;
			if (n === 1) return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 2000 }, 409);
			return undefined;
		});
		void store.sendMessage('go');
		await wait(300);
		await settle();
		expect(runPosts()).toBe(1);
		await store.abortRun();
		await settle();
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.stoppedByUser).toBe(true);
		listeners['online']!();
		await settle();
		await wait(650);
		await settle();
		expect(runPosts()).toBe(1);
	});

	it('a reopen while the message\'s run is live counts its unanswered last row as arrived: one bubble, the queue entry goes, nothing is sent after the run ends', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const before = [{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', client_key: KEY_A }];
		let ended = false;
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/threads/t1/messages')) {
				return json(ended
					? { messages: [...before, { role: 'assistant', content: 'the answer' }], activeRun: null }
					: { messages: before, activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 } });
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		// While the run is live: its message is the server's last row, one bubble, no entry waits.
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`))).toBe(true);
		expect(users().filter((m) => m.content === 'go')).toHaveLength(1);
		expect(store.getQueueLength()).toBe(0);
		ended = true;
		live.close();
		await settle();
		await wait(300);
		await settle();
		expect(users().filter((m) => m.content === 'go')).toHaveLength(1);
		expect(runPosts()).toBe(0);
	});

	it('a reopen while the message\'s run is live and only an empty answer row without a note follows it still counts it as arrived: one bubble, no entry waits', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/changeset')) return json({}, 500);
			if (url.endsWith('/threads/t1/messages')) {
				return json({
					messages: [
						{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' },
						// An answer made only of non-text blocks projects to an empty row with no note.
						{ role: 'user', content: 'go', client_key: KEY_A }, { role: 'assistant', content: '' },
					],
					activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 },
				});
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`))).toBe(true);
		expect(users().filter((m) => m.content === 'go')).toHaveLength(1);
		expect(store.getQueueLength()).toBe(0);
		expect(runPosts()).toBe(0);
		live.close();
		await settle();
	});

	it.each([
		['an approved mail\'s outcome', { code: 'approval_sent', approval: { id: 'ap-1', outcome: 'sent' } }],
		['an approved mail\'s failed send', { code: 'approval_failed', approval: { id: 'ap-1', outcome: 'other' } }],
		['an approved mail\'s unknown outcome', { code: 'approval_unknown', approval: { id: 'ap-1', outcome: 'other' } }],
		['a compaction marker', { code: 'context_compacted' }],
	])('a reopen while the message\'s run is live and %s follows its row still counts it as arrived: one bubble, the queue entry goes, nothing is sent after the run ends', async (_what, note) => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const before = [
			{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' },
			{ role: 'user', content: 'go', client_key: KEY_A }, { role: 'assistant', content: '', note },
		];
		let ended = false;
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/changeset')) return json({}, 500);
			if (url.endsWith('/threads/t1/messages')) {
				return json(ended
					? { messages: [...before, { role: 'assistant', content: 'the answer' }], activeRun: null }
					: { messages: before, activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 } });
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`))).toBe(true);
		expect(users().filter((m) => m.content === 'go')).toHaveLength(1);
		expect(store.getQueueLength()).toBe(0);
		ended = true;
		live.close();
		await settle();
		await wait(300);
		await settle();
		expect(users().filter((m) => m.content === 'go')).toHaveLength(1);
		expect(runPosts()).toBe(0);
	});

	it.each([
		// Another message's run: the server row and the copy waiting to send it again both show, and
		// the copy is sent once that run ends.
		['names another message\'s key', 'dddddddd-4444-4444-8444-dddddddddddd', 1, 2, [KEY_A]],
		['names this message\'s key', KEY_A, 0, 1, []],
		// A key out of form is no key: the rule by position holds.
		['names a key out of form', 'not a key', 0, 1, []],
	] as const)('a reopen while a run is live that %s: the unanswered last row counts as the run\'s unless a valid key names another message, and what waits is sent after the run ends', async (_what, runKey, waiting, bubbles, sentAfter) => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		// The last row has no answer and no note, as after a crash that wrote none.
		const rows = [{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', client_key: KEY_A }];
		let ended = false;
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/threads/t1/messages')) {
				return json(ended
					? { messages: rows, activeRun: null }
					: { messages: rows, activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0, clientKey: runKey } });
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(store.getQueueLength()).toBe(waiting);
		expect(users().filter((m) => m.content === 'go')).toHaveLength(bubbles);
		expect(users().filter((m) => m.content === 'go' && m.queued === true && m.queueId === 'q1' && m.turnKey === KEY_A)).toHaveLength(waiting);
		ended = true;
		live.close();
		await settle();
		await wait(300);
		await settle();
		expect(runKeys).toEqual(sentAfter);
	});

	it('a reopen while a run is live keeps a message waiting when a note this client does not know follows its row', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/changeset')) return json({}, 500);
			if (url.endsWith('/threads/t1/messages')) {
				return json({
					messages: [
						{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' },
						{ role: 'user', content: 'go', client_key: KEY_A }, { role: 'assistant', content: '', note: { code: 'some_later_code' } },
					],
					activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 },
				});
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(store.getQueueLength()).toBe(1);
		expect(users().filter((m) => m.content === 'go' && m.queued && m.queueId === 'q1' && m.turnKey === KEY_A)).toHaveLength(1);
		live.close();
		await settle();
	});

	it('after the most waits for a key being prepared the message is failed and unconfirmed, and nothing more is sent', async () => {
		serve((url) => (url.endsWith('/run') ? json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 1 }, 409) : undefined));
		void store.sendMessage('go');
		await wait(8200);
		await settle();
		expect(runPosts()).toBe(31);
		const msg = users()[0]!;
		expect(msg.failed).toBe(true);
		expect(msg.sendUnconfirmed).toBe(true);
		expect(store.getIsStreaming()).toBe(false);
		await wait(600);
		expect(runPosts()).toBe(31);
	});

	it('after the most waits for a key that could not be checked the message is failed but not unconfirmed: nothing was started', async () => {
		serve((url) => (url.endsWith('/run') ? json({ error: 'The message could not be checked', code: 'turn_unknown', retryAfterMs: 1 }, 503) : undefined));
		void store.sendMessage('go');
		await wait(8200);
		await settle();
		expect(runPosts()).toBe(31);
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.sendUnconfirmed).toBeFalsy();
	});

	it('a stop during the wait for a key ends it: the message is failed and unconfirmed, nothing more is sent', async () => {
		serve((url) => (url.endsWith('/run') ? json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 600 }, 409) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		await wait(800);
		await settle();
		expect(runPosts()).toBe(1);
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.sendUnconfirmed).toBe(true);
		expect(store.getIsStreaming()).toBe(false);
	});

	it('a runId not of the stream id form is not attached to: the same request goes again', async () => {
		for (const bad of ['../x', 'a/b']) {
			calls = [];
			runKeys = [];
			serve((url, n) => (url.endsWith('/run') && n === 1
				? json({ error: 'This message is already running', code: 'turn_in_progress', runId: bad, retryAfterMs: 250 }, 409)
				: undefined));
			await store.sendMessage(`go ${bad}`);
			await wait(400);
			await settle();
			expect(calls.some((u) => u.includes('/runs/') && u.includes('/stream'))).toBe(false);
			expect(runPosts()).toBe(2);
			expect(runKeys[1]).toBe(runKeys[0]);
		}
	});

	it('a reopen while another message runs keeps a failed message waiting: a failure note after its row means it did not arrive', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/changeset')) return json({}, 500);
			if (url.endsWith('/threads/t1/messages')) {
				return json({
					messages: [
						{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' },
						{ role: 'user', content: 'go', client_key: KEY_A }, { role: 'assistant', content: '', note: { code: 'provider_error' } },
					],
					activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 },
				});
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`))).toBe(true);
		expect(store.getQueueLength()).toBe(1);
		expect(users().filter((m) => m.content === 'go' && m.queued && m.queueId === 'q1' && m.turnKey === KEY_A)).toHaveLength(1);
		live.close();
		await settle();
	});

	it('a reconcile while the message\'s run is live counts its unanswered last row as arrived: one bubble, the queue entry goes', async () => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const settled = [{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' }];
		let running = false;
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			// No answer about a review: the queue waits.
			if (url.endsWith('/changeset')) return json({}, 500);
			if (url.endsWith('/threads/t1/messages')) {
				return json(running
					? { messages: [...settled, { role: 'user', content: 'go', client_key: KEY_A }], activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 } }
					: { messages: settled, activeRun: null });
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(store.getQueueLength()).toBe(1);
		// The message reached the server meanwhile, and its run is live.
		running = true;
		await store.reconcileThread();
		await settle();
		expect(users().filter((m) => m.content === 'go')).toHaveLength(1);
		expect(store.getQueueLength()).toBe(0);
		expect(runPosts()).toBe(0);
		live.close();
		await settle();
	});

	it.each([
		['another message\'s key', 'dddddddd-4444-4444-8444-dddddddddddd', 1],
		['this message\'s key', KEY_A, 0],
	] as const)('a reconcile while a run is live that names %s counts the unanswered last row as arrived only for its own key', async (_what, runKey, waiting) => {
		saveThread(
			[{ role: 'user', content: 'one', turnKey: KEY_B }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go', queued: true, queueId: 'q1', turnKey: KEY_A }],
			[{ id: 'q1', task: 'go', turnKey: KEY_A }],
		);
		const settled = [{ role: 'user', content: 'one', client_key: KEY_B }, { role: 'assistant', content: 'ok' }];
		let running = false;
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			// No answer about a review: the queue waits.
			if (url.endsWith('/changeset')) return json({}, 500);
			if (url.endsWith('/threads/t1/messages')) {
				return json(running
					? { messages: [...settled, { role: 'user', content: 'go', client_key: KEY_A }], activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0, clientKey: runKey } }
					: { messages: settled, activeRun: null });
			}
			return undefined;
		});
		await store.resumeThread('t1');
		await settle();
		expect(store.getQueueLength()).toBe(1);
		running = true;
		await store.reconcileThread();
		await settle();
		expect(store.getQueueLength()).toBe(waiting);
		expect(users().filter((m) => m.content === 'go' && m.queued === true && m.queueId === 'q1' && m.turnKey === KEY_A)).toHaveLength(waiting);
		expect(runPosts()).toBe(0);
		live.close();
		await settle();
	});

	it('a resend of an interrupted message that a scheduled question holds keeps the message\'s key, and the tap on the held bubble sends it', async () => {
		saveThread([]);
		transcript = {
			messages: [{ role: 'user', content: 'go', client_key: KEY_A, created_at: '2026-01-01T00:00:00Z' }],
			activeRun: { runId: 'r1', status: 'interrupted', lastPersistedSeq: 0 },
		};
		const SCHEDULED = { runs: [{ runId: 'sq1', threadId: 't1', status: 'awaiting_input', lastPersistedSeq: 0, attachable: false }] };
		let activeAnswers: unknown[] = [];
		let activeDefault: unknown = SCHEDULED;
		serve((url) => (url.endsWith('/runs/active') ? json(activeAnswers.length > 0 ? activeAnswers.shift() : activeDefault) : undefined));
		await store.resumeThread('t1');
		await settle();
		expect(store.getRunInterrupted()).toEqual({ runId: 'r1' });
		// The nav's poll saw the question, as in the app.
		const threads = await import('./threads.svelte.js');
		const stopPoll = threads.startActiveRunsPoll(600_000);
		await settle();
		stopPoll();
		expect(threads.getRunStatus('t1')).toBe('awaiting_input');
		// Nothing waits when the resend asks first; the question is there when the send asks.
		activeAnswers = [{ runs: [] }, SCHEDULED];
		activeDefault = { runs: [] };
		await store.retryInterruptedRun();
		await settle();
		expect(runPosts()).toBe(0);
		const held = users().find((m) => m.held)!;
		expect(held.turnKey).toBe(KEY_A);
		await store.sendHeldMessage(held);
		await settle();
		expect(runKeys).toEqual([KEY_A]);
	});

	it('a stop after a wait for a key inside the busy poll ended on busy again stops the poll: nothing more is sent', async () => {
		const busy = (): Response => json({ error: 'A run is already in progress for this session' }, 409);
		serve((url, n) => {
			if (!url.endsWith('/run')) return undefined;
			if (n === 2) return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 250 }, 409);
			return busy();
		});
		void store.sendMessage('go');
		await wait(3700);
		await settle();
		// The wait for the key went by and the poll sleeps again on a busy thread.
		expect(runPosts()).toBe(3);
		await store.abortRun();
		await settle();
		await wait(3400);
		await settle();
		expect(runPosts()).toBe(3);
		expect(users()[0]!.failed).toBe(true);
		expect(store.getIsStreaming()).toBe(false);
	});
});

describe('a stop while the message waits, outside an open wait', () => {
	it('a stop before the first busy answer ends the poll: nothing more is sent, the message is marked stopped and not sent again online', async () => {
		let answer!: () => void;
		const gate = new Promise<void>((r) => { answer = r; });
		serve(async (url, n) => {
			if (url.endsWith('/run') && n === 1) { await gate; return json({ error: 'A run is already in progress for this session' }, 409); }
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		expect(runPosts()).toBe(1);
		await store.abortRun();
		await settle();
		answer();
		await settle();
		await wait(3300);
		await settle();
		expect(runPosts()).toBe(1);
		expect(users()[0]!.failed).toBe(true);
		expect(users()[0]!.stoppedByUser).toBe(true);
		listeners['online']!();
		await settle();
		await wait(650);
		await settle();
		expect(runPosts()).toBe(1);
	});

	it('a stop before the first answer to the key ends the wait it names: nothing more is sent, the message is marked stopped at once', async () => {
		let answer!: () => void;
		const gate = new Promise<void>((r) => { answer = r; });
		serve(async (url, n) => {
			if (url.endsWith('/run') && n === 1) { await gate; return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 5000 }, 409); }
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await settle();
		answer();
		await settle();
		expect(users()[0]!.failed, 'failed before the named wait would end').toBe(true);
		expect(users()[0]!.stoppedByUser).toBe(true);
		await wait(5300);
		await settle();
		expect(runPosts(), 'nothing sent after the named wait').toBe(1);
	});

	it('a stop after the thread was opened again during the busy poll marks only its own message', async () => {
		serve((url) => (url.endsWith('/run') ? json({ error: 'A run is already in progress for this session' }, 409) : undefined));
		void store.sendMessage('go');
		await wait(300);
		await settle();
		const key = users()[0]!.turnKey;
		expect(isChatRunClientKey(key), 'positive control: the waiting message has its key').toBe(true);
		// The thread opened again is a list loaded anew, with more before the waiting message.
		transcript = { messages: [{ role: 'user', content: 'zero' }, { role: 'assistant', content: 'fine' }, { role: 'user', content: 'go', client_key: key }], activeRun: null };
		await store.resumeThread('t2');
		await settle();
		await store.resumeThread('t1');
		await settle();
		expect(store.getMessages().map((m) => m.content), 'positive control: the list opened again').toEqual(['zero', 'fine', 'go']);
		await store.abortRun();
		await settle();
		const [zero, go] = [users()[0]!, users()[1]!];
		expect(zero.failed, 'another message is not marked').toBeFalsy();
		expect(zero.stoppedByUser, 'another message is not marked stopped').toBeFalsy();
		expect(go.failed, 'its own message is failed').toBe(true);
		expect(go.stoppedByUser, 'its own message is marked stopped').toBe(true);
		expect(store.getMessages().map((m) => m.content), 'nothing is removed from the list').toEqual(['zero', 'fine', 'go']);
	});

	it('a stop after a message before it was removed marks its own message, not what moved to its place', async () => {
		saveThread([{ role: 'user', content: 'held one', held: true, turnKey: KEY_B, createdAt: '2026-01-01T00:00:00Z' }]);
		serve((url) => (url.endsWith('/run') ? json({ error: 'A run is already in progress for this session' }, 409) : undefined));
		await store.resumeThread('t1');
		await settle();
		const held = store.getMessages().find((m) => m.content === 'held one');
		expect(held, 'positive control: the held message is before the waiting one').toBeDefined();
		void store.sendMessage('go');
		await wait(300);
		await settle();
		store.removeHeldMessage(held!);
		await settle();
		const go = store.getMessages().find((m) => m.content === 'go');
		expect(go, 'positive control: the waiting message stays').toBeDefined();
		await store.abortRun();
		await settle();
		expect(go!.failed, 'its own message is failed').toBe(true);
		expect(go!.stoppedByUser, 'its own message is marked stopped').toBe(true);
		expect(store.getMessages().filter((m) => m.failed), 'nothing else is marked').toEqual([go]);
	});

	it('a stop after a newer turn started in the thread opened again leaves the older message, which the server\'s list holds by its key, unmarked', async () => {
		let first: string | undefined;
		const newer = openStream();
		serve((url, _n, init) => {
			if (!url.endsWith('/run')) return undefined;
			const key = typeof init?.body === 'string' ? (JSON.parse(init.body) as { client_key?: string }).client_key : undefined;
			first ??= key;
			if (key === first) return json({ error: 'A run is already in progress for this session' }, 409);
			return newer.response;
		});
		void store.sendMessage('go');
		await wait(300);
		await settle();
		const key = users()[0]!.turnKey;
		// The list opened again holds the older message by its key: the server has it.
		transcript = { messages: [{ role: 'user', content: 'go', client_key: key }], activeRun: null };
		await store.resumeThread('t2');
		await settle();
		await store.resumeThread('t1');
		await settle();
		void store.sendMessage('next');
		await settle();
		expect(store.getIsStreaming(), 'positive control: the newer turn streams').toBe(true);
		expect(runPosts(), 'positive control: the older poll still waits, it has sent once').toBe(2);
		await store.abortRun();
		await settle();
		const posts = runPosts();
		await wait(3400);
		await settle();
		expect(runPosts(), 'positive control: the older poll ended with the stop').toBe(posts);
		const go = store.getMessages().find((m) => m.content === 'go');
		expect(go, 'positive control: the older message is in the list').toBeDefined();
		expect(go!.failed, 'the older turn does not mark it failed').toBeFalsy();
		expect(go!.stoppedByUser, 'the older turn does not mark it stopped').toBeFalsy();
		newer.close();
		await settle();
	});
});

describe('where a streaming run writes', () => {
	it('a message removed before the run\'s bubble leaves the next event in that bubble and reads its suggestions there', async () => {
		const enc = new TextEncoder();
		let ctrl!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
		const emit = (text: string): void => ctrl.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ text })}\n\n`));
		saveThread([{ role: 'user', content: 'held one', held: true, turnKey: KEY_B, createdAt: '2026-01-01T00:00:00Z' }]);
		serve((url) => (url.endsWith('/run') ? new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) : undefined));
		await store.resumeThread('t1');
		await settle();
		const held = store.getMessages().find((m) => m.content === 'held one');
		expect(held, 'positive control: the held message is before the run').toBeDefined();
		void store.sendMessage('go');
		await settle();
		emit('one');
		await settle();
		expect(store.getMessages().map((m) => m.content), 'positive control: the run writes into its bubble').toEqual(['held one', 'go', 'one']);
		store.removeHeldMessage(held!);
		await settle();
		emit(' two');
		await settle();
		expect(store.getMessages().map((m) => m.content)).toEqual(['go', 'one two']);
		emit('\n<follow_ups>\n[{"label":"Next","task":"Do next"}]\n</follow_ups>');
		await settle();
		ctrl.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
		ctrl.close();
		await settle();
		const bubble = store.getMessages()[1]!;
		expect(bubble.followUps, 'its suggestions are read from its own bubble').toEqual([{ label: 'Next', task: 'Do next' }]);
		expect(bubble.content, 'and taken out of its text').toBe('one two');
	});
});

describe('a message stopped before it started (turn_stopped)', () => {
	const STOPPED = { error: 'This message was stopped before it ran', code: 'turn_stopped' };
	const BUSY = { error: 'A run is already in progress for this session' };

	/** The message ended as stopped: no error, nothing streaming, nothing waiting, nothing unconfirmed. */
	function expectEndedStopped(): void {
		const msg = users().at(-1)!;
		expect(msg.stoppedByUser).toBe(true);
		expect(msg.failed).toBe(true);
		expect(msg.queued).toBeFalsy();
		expect(msg.sendUnconfirmed).toBeFalsy();
		expect(store.getChatError()).toBeNull();
		expect(store.getIsStreaming()).toBe(false);
		expect(store.getRetryStatus()).toBeNull();
	}

	it('on the first send, from a stop this tab did not give, ends as stopped and is not sent again', async () => {
		serve((url) => (url.endsWith('/run') ? json(STOPPED, 409) : undefined));
		await store.sendMessage('go');
		await settle();
		expectEndedStopped();
		// Past one poll interval of the busy answer: nothing was sent again.
		await wait(3400);
		await settle();
		expect(runPosts()).toBe(1);
		expect(calls.some((u) => u.includes('/abort')), 'this tab gave no stop').toBe(false);
	});

	it('inside the busy poll ends the poll as stopped, and nothing is sent after it', async () => {
		serve((url, n) => (url.endsWith('/run') ? json(n === 1 ? BUSY : STOPPED, 409) : undefined));
		await store.sendMessage('go');
		await wait(3400);
		await settle();
		expect(runPosts(), 'positive control: the busy answer was polled once').toBe(2);
		expectEndedStopped();
		await wait(3400);
		await settle();
		expect(runPosts()).toBe(2);
	});

	it('after the wait of a key still being prepared ends as stopped, and nothing is sent after it', async () => {
		serve((url, n) => (url.endsWith('/run')
			? json(n === 1 ? { error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 250 } : STOPPED, 409)
			: undefined));
		await store.sendMessage('go');
		await wait(600);
		await settle();
		expect(runPosts(), 'positive control: the key was sent again after its wait').toBe(2);
		expect(new Set(runKeys).size).toBe(1);
		expectEndedStopped();
		await wait(3400);
		await settle();
		expect(runPosts()).toBe(2);
	});

	it('while a question of the run waits, ends as stopped and not as blocked by that question', async () => {
		serve((url) => (url.endsWith('/pending-prompt')
			? json({ pending: true, promptType: 'ask_user', question: 'Which list, A or B?', options: ['A', 'B'], promptId: 'p1' })
			: undefined));
		await store.sendMessage('first');
		await settle();
		await store.checkPendingPrompt();
		expect(store.getPendingPermission(), 'positive control: the question is open in this tab').not.toBeNull();
		serve((url) => (url.endsWith('/run') ? json(STOPPED, 409) : undefined));
		const before = runPosts();
		await store.sendMessage('go');
		await settle();
		expect(runPosts() - before, 'positive control: the message was sent').toBe(1);
		expect(store.getChatError()).not.toBe(i18n.t('chat.error_blocked_by_prompt'));
		expectEndedStopped();
	});
});

describe('where a message the key answers ends is saved', () => {
	const STOPPED = { error: 'This message was stopped before it ran', code: 'turn_stopped' };
	/** The user rows of thread `t1` as this browser saved them. */
	const savedUsers = (thread = 't1'): Array<{ content: string; failed?: boolean; stoppedByUser?: boolean; queued?: boolean }> => {
		const root = JSON.parse(localStorage.getItem('lynox-chat') ?? '{}') as { threads?: Record<string, Array<{ role: string; content: string }>> };
		return (root.threads?.[thread] ?? []).filter((m) => m.role === 'user');
	};

	it('a message the server stopped before it started is saved as stopped, so a reload shows it stopped', async () => {
		serve((url) => (url.endsWith('/run') ? json(STOPPED, 409) : undefined));
		await store.sendMessage('go');
		await settle();
		expect(users().at(-1)!.stoppedByUser, 'positive control: stopped on screen').toBe(true);
		await wait(700);
		await settle();
		const saved = savedUsers().find((m) => m.content === 'go');
		expect(saved?.stoppedByUser, 'the saved copy says stopped').toBe(true);
		expect(saved?.failed).toBe(true);
		expect(saved?.queued).toBeFalsy();
		// A reload reads the saved copy.
		vi.resetModules();
		store = await import('./chat.svelte.js');
		serve(() => undefined);
		await store.resumeThread('t1');
		await settle();
		expect(users().find((m) => m.content === 'go')?.stoppedByUser, 'the reload shows it stopped').toBe(true);
		expect(runPosts(), 'the reload sent nothing').toBe(1);
	});

	it('a message whose thread was left before the stop came back is marked stopped in that thread\'s saved copy', async () => {
		let answer!: (r: Response) => void;
		serve((url) => {
			if (url.endsWith('/sessions/t1/run')) return new Promise<Response>((r) => { answer = r; });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		expect(runPosts(), 'positive control: the message went out').toBe(1);
		// Another thread is opened while the answer is out.
		await store.resumeThread('t2');
		await settle();
		answer(json(STOPPED, 409));
		await settle();
		await wait(700);
		await settle();
		const saved = savedUsers('t1').find((m) => m.content === 'go');
		expect(saved, 'the message is kept in its thread').toBeDefined();
		expect(saved?.stoppedByUser, 'marked stopped in the saved copy').toBe(true);
		expect(saved?.failed).toBe(true);
		expect(store.getChatError(), 'the other thread is told nothing').toBeNull();
	});

	it('a message whose thread was opened again before the stop came back is marked stopped in the list shown and saved', async () => {
		let answer!: (r: Response) => void;
		serve((url) => {
			if (url.endsWith('/sessions/t1/run')) return new Promise<Response>((r) => { answer = r; });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await wait(700);
		// The same thread opened again while the answer is out; the server lists the message under its key.
		transcript = { messages: [{ role: 'user', content: 'go', client_key: users().find((m) => m.content === 'go')!.turnKey }], activeRun: null };
		await store.resumeThread('t1');
		await settle();
		expect(users().find((m) => m.content === 'go'), 'positive control: the message is in the list shown again').toBeDefined();
		answer(json(STOPPED, 409));
		await settle();
		expect(users().find((m) => m.content === 'go')?.stoppedByUser, 'marked stopped on screen').toBe(true);
		await wait(700);
		await settle();
		expect(savedUsers().find((m) => m.content === 'go')?.stoppedByUser, 'and saved so').toBe(true);
	});
});

describe('a key wait that runs out while its thread shows the message\'s run', () => {
	it('a wait for the key that runs out after a reopen attached the message\'s run leaves that run\'s message alone, and the message settles when the run ends', async () => {
		const live = openStream();
		serve((url) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/run')) return json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 250 }, 409);
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		const key = users().find((m) => m.content === 'go')!.turnKey;
		// The thread opened again while the key is being prepared: the server lists the message, its run is live.
		transcript = { messages: [{ role: 'user', content: 'go', client_key: key }], activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 } };
		await store.resumeThread('t1');
		await settle();
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`)), 'positive control: the run is attached').toBe(true);
		// Every wait the key allows runs out.
		await wait(9000);
		await settle();
		expect(runPosts(), 'positive control: the key was sent again until its waits ran out').toBeGreaterThan(20);
		const posts = runPosts();
		const shown = users().find((m) => m.content === 'go');
		expect(shown?.failed, 'the attached run\'s message is not marked failed').toBeFalsy();
		expect(shown?.sendUnconfirmed, 'nor unconfirmed').toBeFalsy();
		// The run ends without an answer: the thread is loaded as the server has it, nothing hangs, nothing is sent.
		transcript = { messages: [{ role: 'user', content: 'go', client_key: key }], activeRun: null };
		live.close();
		await settle();
		await wait(400);
		await settle();
		const settled = users().find((m) => m.content === 'go');
		expect(settled, 'the message stays in the thread').toBeDefined();
		expect(settled?.queued, 'not waiting to be sent').toBeFalsy();
		expect(settled?.failed, 'not marked failed for a run the server has').toBeFalsy();
		expect(store.getIsStreaming(), 'nothing streams').toBe(false);
		expect(store.getChatError()).toBeNull();
		expect(runPosts(), 'nothing sent after the run ended').toBe(posts);
	}, 20_000);

});

describe('a stop reaches the sends still waiting in its own thread, and only those', () => {
	/** The thread shown again with a live run, as a reopen during the wait finds it. */
	function liveAgain(live: { response: Response }): void {
		const key = users().find((m) => m.content === 'go')!.turnKey;
		transcript = { messages: [{ role: 'user', content: 'go', client_key: key }], activeRun: { runId: RUN_ID, status: 'running', lastPersistedSeq: 0 } };
		serve((url, n) => {
			if (url.includes(`/runs/${RUN_ID}/stream`)) return live.response;
			if (url.endsWith('/run')) return n === 1 ? json({ error: 'bad gateway' }, 502) : doneStream('again');
			return undefined;
		});
	}

	it('control: without a stop, the waiting send goes once more after its wait', async () => {
		const live = openStream();
		serve((url) => (url.endsWith('/run') ? json({ error: 'bad gateway' }, 502) : undefined));
		void store.sendMessage('go');
		await settle();
		expect(runPosts()).toBe(1);
		liveAgain(live);
		await store.resumeThread('t1');
		await settle();
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`)), 'the live run is attached').toBe(true);
		await wait(2300);
		await settle();
		expect(runPosts(), 'the waiting send went once more').toBe(2);
		live.close();
		await settle();
	});

	it('a stop in another thread does not reach the send that waits there: it goes once more after its wait', async () => {
		serve((url, n) => (url.endsWith('/sessions/t1/run') ? (n === 1 ? json({ error: 'bad gateway' }, 502) : doneStream('again')) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		await store.abortRun();
		await settle();
		await wait(2300);
		await settle();
		expect(calls.filter((u) => u.startsWith('POST') && u.endsWith('/sessions/t1/run')), 'the send in t1 went once more').toHaveLength(2);
	});

	it('a stop in another thread still stops that thread\'s own send waiting for its retry, and leaves the first thread\'s alone', async () => {
		const post = (thread: string): number => calls.filter((u) => u.startsWith('POST') && u.endsWith(`/sessions/${thread}/run`)).length;
		serve((url, n) => (/\/sessions\/t[12]\/run$/.test(url) ? (n === 1 ? json({ error: 'bad gateway' }, 502) : doneStream('again')) : undefined));
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		void store.sendMessage('two');
		await settle();
		expect(post('t2'), 'positive control: the send in t2 went out and waits for its retry').toBe(1);
		await store.abortRun();
		await settle();
		await wait(2300);
		await settle();
		expect(post('t2'), 'the stopped send in t2 is not sent again').toBe(1);
		expect(users().find((m) => m.content === 'two')?.stoppedByUser, 'and ends stopped').toBe(true);
		expect(post('t1'), 'the send in t1 went once more').toBe(2);
	});

	it('a stop of the attached run also stops the send that waits for its retry: nothing is sent again', async () => {
		const live = openStream();
		serve((url) => (url.endsWith('/run') ? json({ error: 'bad gateway' }, 502) : undefined));
		void store.sendMessage('go');
		await settle();
		liveAgain(live);
		await store.resumeThread('t1');
		await settle();
		expect(calls.some((u) => u.includes(`/runs/${RUN_ID}/stream`)), 'positive control: the live run is attached').toBe(true);
		await store.abortRun();
		await settle();
		await wait(2300);
		await settle();
		expect(runPosts(), 'the waiting send sent nothing again').toBe(1);
		live.close();
		await settle();
	});
});
