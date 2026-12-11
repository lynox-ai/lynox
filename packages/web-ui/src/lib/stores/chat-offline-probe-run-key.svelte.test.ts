// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A message failed while the client was offline. On the reconnect the store asks the server
// whether a run is live in the chat and what the transcript holds. A live run clears the failed
// state, as the message is taken to be the one it works on, unless the run names the key of
// another message: then this one stays failed and can be sent again, unless the transcript holds
// it by its key.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

const KEY = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const OTHER = 'dddddddd-4444-4444-8444-dddddddddddd';
const liveRun = (clientKey?: string) => ({ runs: [{ runId: 'r-live', threadId: 't1', status: 'running', lastPersistedSeq: 0, attachable: true, ...(clientKey !== undefined ? { clientKey } : {}) }] });
const FIRST = [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'ok' }];

let store: Store;
let calls: string[];
let listeners: Record<string, () => void>;
let active: unknown;
let threadMessages: unknown;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	listeners = {};
	vi.stubGlobal('window', { addEventListener: (event: string, fn: () => void) => { listeners[event] = fn; } });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	calls = [];
	active = { runs: [] };
	threadMessages = { messages: [], activeRun: null };
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push(`${init?.method ?? 'GET'} ${url}`);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json(active);
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/run')) {
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(c) { c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`)); c.close(); },
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		return json(threadMessages);
	}));
});
afterEach(() => { vi.unstubAllGlobals(); });

const runPosts = (): number => calls.filter((u) => u.endsWith('/run')).length;

describe('the reconnect after a message failed offline, while a run is live in the chat', () => {
	// `cleared`: the failed state goes and the chat is read again from the server, which replaces
	// the local list; kept: the message stays failed and the chat is not read again.
	it.each([
		['names the key of another message', OTHER, FIRST, KEY, false],
		['names the key of this message', KEY, FIRST, KEY, true],
		['names no key', undefined, FIRST, KEY, true],
		['names a key out of form', 'not a key', FIRST, KEY, true],
		['names the key of another message, and the transcript holds this one by its key', OTHER,
			[...FIRST, { role: 'user', content: 'offline turn', client_key: KEY }], KEY, true],
		['names the key of another message, and this message has no key', OTHER, FIRST, undefined, true],
	] as const)('that %s: the failed message is kept failed only when the run is another message\'s and the transcript lacks it, else cleared; nothing is sent', async (_case, runKey, rows, turnKey, cleared) => {
		await store.sendMessage('first');
		await settle();
		expect(runPosts(), 'positive control: a message is sent while no run is live').toBe(1);
		active = liveRun(runKey);
		threadMessages = { messages: rows, activeRun: null };
		store.getMessages().push({ role: 'user', content: 'offline turn', failed: true, failedOffline: true, ...(turnKey !== undefined ? { turnKey } : {}) });
		const before = calls.length;
		listeners.online!();
		await new Promise((r) => setTimeout(r, 700));
		await settle();
		expect(calls.some((u) => u.endsWith('/runs/active')), 'the reconnect asked whether a run is live').toBe(true);
		const transcriptReads = calls.slice(before).filter((u) => u.endsWith('/threads/t1/messages')).length;
		expect(transcriptReads, 'the probe reads the transcript once, and a clear reads it again').toBe(cleared ? 2 : 1);
		expect(store.getMessages().filter((m) => m.content === 'offline turn' && m.failed === true).map((m) => [m.failed, m.failedOffline])).toEqual(cleared ? [] : [[true, true]]);
		expect(runPosts()).toBe(1);
	});
});
