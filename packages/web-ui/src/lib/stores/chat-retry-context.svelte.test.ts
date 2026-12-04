// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A turn opened with a context (an approval's "change in chat", a run's "fix") sends it with its
// first send. Every send of the same turn again carries it too: the tap on a failed message,
// shown or no longer on screen, the re-send on reconnect, and a message waiting in the queue
// across a reload. A turn opened without one sends none again.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const offline = (): never => { throw new TypeError('Failed to fetch'); };

function doneStream(): Response {
	const enc = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
			c.close();
		},
	});
	return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

let store: Store;
let listeners: Record<string, () => void>;
/** The `context` of every POST to `/run`, in order (`null` for none). */
let runContexts: unknown[];

/** An SSE answer that stays open until `close`. */
function openStream(): { response: Response; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return { response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), close: () => { try { ctrl.close(); } catch { /* closed */ } } };
}

/** The first `/run` fails offline when `failFirst`, or stays open when `holdFirst` is given; the
 *  `/run` numbered `failRun` fails offline; the first `/sessions` fails when `failSession`. */
function serve(failFirst: boolean, holdFirst?: Response, failRun?: number, failSession?: boolean): void {
	let runs = 0;
	let sessions = 0;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/run')) {
			runs += 1;
			const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { context?: unknown }) : {};
			runContexts.push(body.context ?? null);
			if (failFirst && runs === 1) return offline();
			if (holdFirst && runs === 1) return holdFirst;
			if (failRun === runs) return offline();
			return doneStream();
		}
		if (url.endsWith('/sessions')) {
			sessions += 1;
			if (failSession === true && sessions === 1) return offline();
			const asked = typeof init?.body === 'string' ? (JSON.parse(init.body) as { threadId?: string }).threadId : undefined;
			return json({ sessionId: asked ?? 't1' });
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json({ messages: [], activeRun: null });
	}));
}

const users = () => store.getMessages().filter((m) => m.role === 'user');
const CTX = { kind: 'approval' as const, id: 'apr-1' };

beforeEach(async () => {
	localStorage.clear();
	listeners = {};
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; } });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	runContexts = [];
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('a failed turn sent again keeps the context it was opened with', () => {
	it('the tap on the failed message on screen sends its context again', async () => {
		serve(true);
		await store.sendMessage('change the date', undefined, undefined, { context: CTX });
		await settle();
		const msg = users()[0]!;
		expect(msg.failed).toBe(true);
		await store.retryFailedTurn(msg, 'change the date');
		await settle();
		expect(runContexts).toEqual([CTX, CTX]);
	});

	it('the tap on a failed message no longer on screen sends its context again', async () => {
		serve(true);
		await store.sendMessage('change the date', undefined, undefined, { context: CTX });
		await settle();
		const offScreen = { ...users()[0]! };
		await store.retryFailedTurn(offScreen, 'change the date');
		await settle();
		expect(runContexts).toEqual([CTX, CTX]);
	});

	it('the re-send on reconnect sends its context again', async () => {
		serve(true);
		await store.sendMessage('change the date', undefined, undefined, { context: CTX });
		await settle();
		expect(users()[0]!.failed).toBe(true);
		listeners['online']!();
		await settle();
		await wait(650);
		await settle();
		expect(runContexts).toEqual([CTX, CTX]);
	});

	it('a turn that failed before its message was shown keeps its context for the tap', async () => {
		serve(false, undefined, undefined, true);
		await store.sendMessage('change the date', undefined, undefined, { context: CTX });
		await settle();
		const msg = users()[0]!;
		expect(msg.failed, 'positive control: failed before any run was sent').toBe(true);
		expect(runContexts).toEqual([]);
		await store.retryFailedTurn(msg, 'change the date');
		await settle();
		expect(runContexts).toEqual([CTX]);
	});

	it('a message that waited while a run streamed and then failed keeps its context for the tap', async () => {
		const first = openStream();
		serve(false, first.response, 2);
		void store.sendMessage('first');
		await settle();
		await store.sendMessage('change the date', undefined, undefined, { context: CTX });
		await settle();
		first.close();
		await settle();
		await wait(600);
		await settle();
		const msg = users().find((m) => m.content === 'change the date')!;
		expect(msg.failed, 'positive control: its send failed').toBe(true);
		await store.retryFailedTurn(msg, 'change the date');
		await settle();
		expect(runContexts).toEqual([null, CTX, CTX]);
	});

	it('a turn opened without a context sends none again', async () => {
		serve(true);
		await store.sendMessage('hello');
		await settle();
		await store.retryFailedTurn(users()[0]!, 'hello');
		await settle();
		expect(runContexts).toEqual([null, null]);
	});
});

describe('a waiting message keeps its context across a reload', () => {
	it('a message sent while a run streams is saved in the queue with its context', async () => {
		const first = openStream();
		serve(false, first.response);
		void store.sendMessage('first');
		await settle();
		await store.sendMessage('change the date', undefined, undefined, { context: CTX });
		await settle();
		expect(users().find((m) => m.content === 'change the date')!.queued).toBe(true);
		const saved = JSON.parse(localStorage.getItem('lynox-chat') ?? '{}') as { queues?: Record<string, { task: string; context?: unknown }[]> };
		expect(saved.queues?.['t1']?.map((q) => ({ task: q.task, context: q.context }))).toEqual([{ task: 'change the date', context: CTX }]);
		// The first run is left open: its end would send the waiting message after this test.
	});

	it('a queue entry saved with a context sends it when the thread opens again', async () => {
		localStorage.setItem('lynox-chat', JSON.stringify({
			sessionId: 't1',
			threads: { t1: [{ role: 'user', content: 'change the date', queued: true, queueId: 'q1', context: CTX }] },
			queues: { t1: [{ id: 'q1', task: 'change the date', context: CTX }] },
		}));
		serve(false);
		await store.resumeThread('t1');
		await settle();
		await wait(650);
		await settle();
		expect(runContexts).toEqual([CTX]);
	});
});
