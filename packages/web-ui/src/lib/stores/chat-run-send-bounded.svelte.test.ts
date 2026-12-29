// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The sends that start a turn. Each is cut when the headers of its answer do not come within a
// bound (a longer one when it carries files), and a rate limit's wait before the one send again is
// capped. The bound applies to the wait for an answer's headers.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** An SSE answer whose text and end come when the test says. Bound to `signal` as a browser's
 *  fetch body is: aborting it errors the body. */
function heldStream(signal?: AbortSignal | null): { response: Response; text: (t: string) => void; end: () => void } {
	const enc = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			ctrl = c;
			signal?.addEventListener('abort', () => { try { c.error(new DOMException('The operation was aborted.', 'AbortError')); } catch { /* closed */ } }, { once: true });
		},
	});
	return {
		response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
		text: (t) => ctrl.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ text: t })}\n\n`)),
		end: () => { ctrl.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`)); ctrl.close(); },
	};
}

/** An SSE answer that ends with `done`, after a text. */
function doneStream(text: string): Response {
	const s = heldStream();
	s.text(text);
	s.end();
	return s.response;
}

/** A send answered when the test says. It ends early only when its signal is aborted; without a
 *  signal only `answer` ends it. */
function later(init?: RequestInit): { promise: Promise<Response>; answer: (r: Response) => void; signal: AbortSignal | null | undefined } {
	let answer!: (r: Response) => void;
	const promise = new Promise<Response>((resolve, reject) => {
		answer = resolve;
		init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
	});
	return { promise, answer, signal: init?.signal };
}

let store: Store;
/** Every request, as `METHOD url`. */
let calls: string[];
/** The `client_key` of every POST to `/run`, in order. */
let runKeys: (string | undefined)[];
let transcript: unknown;
/** Answers before the defaults below; `n` counts the requests to the same path. */
let route: (url: string, n: number, init?: RequestInit) => Response | Promise<Response> | undefined;

beforeEach(async () => {
	const saved = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => { saved.set(k, String(v)); },
		removeItem: (k: string) => { saved.delete(k); },
		clear: () => { saved.clear(); },
		key: (i: number) => [...saved.keys()][i] ?? null,
		get length() { return saved.size; },
	});
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	calls = [];
	runKeys = [];
	transcript = { messages: [], activeRun: null };
	route = () => undefined;
	const seen: Record<string, number> = {};
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push(`${init?.method ?? 'GET'} ${url}`);
		if (url.endsWith('/run') && typeof init?.body === 'string') runKeys.push((JSON.parse(init.body) as { client_key?: string }).client_key);
		const key = url.replace(/^.*\/api/, '');
		seen[key] = (seen[key] ?? 0) + 1;
		const answered = route(url, seen[key]!, init);
		if (answered) return answered;
		if (url.endsWith('/sessions')) {
			const asked = typeof init?.body === 'string' ? (JSON.parse(init.body) as { threadId?: string }).threadId : undefined;
			return json({ sessionId: asked ?? 't1' });
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/abort')) return json({ ok: true });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (url.endsWith('/run')) return doneStream('answer');
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json(transcript);
	}));
	vi.useFakeTimers();
	vi.resetModules();
	store = await import('./chat.svelte.js');
	const { setLocale } = await import('../i18n.svelte.js');
	setLocale('en');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Runs the clock on by `ms`, letting promises settle on the way. */
const clock = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const mine = () => store.getMessages().filter((m) => m.role === 'user');
const posts = (path: string): number => calls.filter((c) => c.startsWith('POST') && c.endsWith(path)).length;
const FILE = { name: 'big.pdf', type: 'application/pdf', data: 'JVBERi0=' };
describe('the time a send waits for its answer', () => {
	it('without files is bound: past it the message is failed, unconfirmed and shown as without an answer, and the instance is said not to have answered', async () => {
		const { t } = await import('../i18n.svelte.js');
		route = (url, _n, init) => (url.endsWith('/run') ? later(init).promise : undefined);
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(store.RUN_SEND_HEADERS_MS - 100);
		expect(over, 'positive control: still waiting just before the bound').toBe(false);

		await clock(200);

		expect(over, 'the send is over at the bound').toBe(true);
		expect(posts('/run'), 'nothing is sent again').toBe(1);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse, 'shown as without an answer, not as not sent').toBe(true);
		expect(store.getChatError(), 'as after a 502 or 503 without a code, not as a lost connection').toBe(t('chat.error_instance_unresponsive'));
	});

	it('cut at the bound while another thread is open: its saved copy is shown as without an answer on coming back', async () => {
		route = (url, _n, init) => (url.endsWith('/sessions/t1/run') ? later(init).promise : undefined);
		void store.sendMessage('go');
		await clock(100);
		await store.resumeThread('t2');
		await clock(100);

		await clock(store.RUN_SEND_HEADERS_MS + 100);
		await store.resumeThread('t1');
		await clock(500);

		const back = mine().find((m) => m.content === 'go');
		expect(back?.failed, 'positive control: the saved copy is the failed message').toBe(true);
		expect(back?.sendUnconfirmed).toBe(true);
		expect(back?.noResponse, 'shown as without an answer, not as not sent').toBe(true);
	});

	it('a send that fails on the network before the bound is shown as not sent, not as without an answer, and the connection is said to be lost', async () => {
		const { t } = await import('../i18n.svelte.js');
		route = (url) => {
			if (url.endsWith('/run')) throw new TypeError('Failed to fetch');
			return undefined;
		};
		void store.sendMessage('go');
		await clock(500);

		expect(mine()[0]!.failed, 'positive control: failed').toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse ?? false, 'a network failure keeps its own label').toBe(false);
		expect(store.getChatError(), 'and its own banner').toBe(t('chat.error_connection'));
	});

	it('with files has the longer bound: an upload may take longer than the bound without files, and is cut at its own', async () => {
		let first!: ReturnType<typeof later>;
		route = (url, _n, init) => (url.endsWith('/run') ? (first = later(init)).promise : undefined);
		let over = false;
		void store.sendMessage('read this', [FILE]).finally(() => { over = true; });
		await clock(100);
		expect(posts('/run'), 'positive control: the send went out').toBe(1);
		expect(store.RUN_SEND_HEADERS_FILES_MS, 'positive control: the bound with files is the longer one').toBeGreaterThan(store.RUN_SEND_HEADERS_MS);

		await clock(store.RUN_SEND_HEADERS_FILES_MS - 1000);

		expect(over, 'still on its way past the bound without files').toBe(false);
		expect(first.signal?.aborted ?? false).toBe(false);
		expect(mine()[0]!.failed ?? false).toBe(false);

		await clock(2000);

		expect(over, 'cut at its own bound').toBe(true);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed, 'the upload may have reached the server').toBe(true);
	});

	it('ends with the headers: a stream that came in time is not aborted past the bound, goes on and ends as the server ends it', async () => {
		let stream!: ReturnType<typeof heldStream>;
		let signal: AbortSignal | null | undefined;
		route = (url, _n, init) => {
			if (!url.endsWith('/run')) return undefined;
			signal = init?.signal;
			return (stream = heldStream(init?.signal)).response;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(100);
		expect(store.getIsStreaming(), 'positive control: the stream is open').toBe(true);
		expect(signal, 'positive control: the send carries a signal').toBeInstanceOf(AbortSignal);

		await clock(store.RUN_SEND_HEADERS_MS + 1000);
		expect(signal?.aborted, 'the send\'s signal is not aborted past the bound').toBe(false);
		stream.text('late answer');
		await clock(100);
		expect(over, 'the stream is still open past the bound').toBe(false);

		stream.end();
		await clock(100);
		expect(over).toBe(true);
		const answer = store.getMessages().filter((m) => m.role === 'assistant').at(-1);
		expect(answer?.content, 'the text sent past the bound arrived').toContain('late answer');
		expect(mine()[0]!.failed ?? false).toBe(false);
		expect(store.getChatError()).toBeNull();
	});
});

describe('a message whose send was cut at the bound that the server took all the same', () => {
	/** Sends `go`, lets its send run into the bound, and gives back its bubble. */
	async function cutAtTheBound(): Promise<ReturnType<typeof mine>[number]> {
		route = (url, _n, init) => (url.endsWith('/run') ? later(init).promise : undefined);
		void store.sendMessage('go');
		await clock(store.RUN_SEND_HEADERS_MS + 100);
		const msg = mine()[0]!;
		expect(msg.failed && msg.sendUnconfirmed, 'positive control: marked not sent, unconfirmed').toBe(true);
		return msg;
	}

	it('ran to its end: the tap sends it once with its key, finds it ran, shows the conversation and clears the mark; nothing runs twice', async () => {
		const msg = await cutAtTheBound();
		const key = msg.turnKey;
		transcript = { messages: [{ role: 'user', content: 'go', client_key: key }, { role: 'assistant', content: 'the answer' }], activeRun: null };
		route = (url) => (url.endsWith('/run') ? json({ error: 'This message has already been run', code: 'turn_already_ran' }, 409) : undefined);

		await store.retryFailedTurn(msg, 'go');
		await clock(500);

		expect(posts('/run'), 'the first send and the tap\'s one').toBe(2);
		expect(runKeys, 'both sends carry the message\'s key').toEqual([key, key]);
		expect(store.getMessages().map((m) => m.content), 'one bubble and its answer').toEqual(['go', 'the answer']);
		expect(mine()[0]!.failed ?? false, 'no longer marked not sent').toBe(false);
		expect(store.getChatError()).toBeNull();
		expect(store.getIsStreaming()).toBe(false);
	});

	it('is still running: the tap sends nothing and attaches the running turn\'s stream', async () => {
		const msg = await cutAtTheBound();
		const running = heldStream();
		route = (url) => {
			if (url.endsWith('/runs/active')) return json({ runs: [{ runId: 'run-1', threadId: 't1', status: 'running', lastPersistedSeq: 0 }] });
			if (url.includes('/runs/run-1/stream')) return running.response;
			return undefined;
		};

		await store.retryFailedTurn(msg, 'go');
		await clock(500);

		expect(posts('/run'), 'nothing is sent again').toBe(1);
		expect(calls.some((u) => u.includes('/runs/run-1/stream')), 'the running turn\'s stream is attached').toBe(true);
		running.end();
		await clock(500);
	});
});

describe('a rate-limited send', () => {
	it('waits at most the cap, however long Retry-After says, then sends once again', async () => {
		route = (url, n) => (url.endsWith('/run') && n === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '3600' } }) : undefined);
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(store.RUN_RETRY_AFTER_MAX_MS - 100);
		expect(posts('/run'), 'still waiting just before the cap').toBe(1);

		await clock(200);

		expect(posts('/run'), 'sent again at the cap').toBe(2);
		await clock(100);
		expect(over).toBe(true);
		expect(mine()[0]!.failed ?? false).toBe(false);
	});

	it('reads a Retry-After that names no number of seconds as 5 s, and a negative one as 5 s too', () => {
		expect(store.retryAfterWaitMs(null)).toBe(5000);
		expect(store.retryAfterWaitMs('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(5000);
		expect(store.retryAfterWaitMs('soon')).toBe(5000);
		expect(store.retryAfterWaitMs('-3')).toBe(5000);
		expect(store.retryAfterWaitMs('2'), 'control: a number is read').toBe(2000);
		expect(store.retryAfterWaitMs('0'), 'control: no wait is no wait').toBe(0);
	});
});

describe('the send again at the start of a turn has the bound', () => {
	it('the send again after a rate limit is cut at the bound too', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } }) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(1500);
		expect(posts('/run'), 'positive control: sent again after the wait').toBe(2);

		await clock(store.RUN_SEND_HEADERS_MS + 100);

		expect(over, 'the second send is over at the bound').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse, 'shown as without an answer').toBe(true);
	});

	it('the send again after a lost session is cut at the bound too', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? json({ error: 'Session not found' }, 404) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(500);
		expect(posts('/run'), 'positive control: sent again after the session was made again').toBe(2);

		await clock(store.RUN_SEND_HEADERS_MS + 100);

		expect(over, 'the second send is over at the bound').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse, 'shown as without an answer').toBe(true);
	});

	it('the send again after a provider error is cut at the bound too', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? new Response('Bad Gateway', { status: 502 }) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(2500);
		expect(posts('/run'), 'positive control: sent again after the wait').toBe(2);

		await clock(store.RUN_SEND_HEADERS_MS + 100);

		expect(over, 'the second send is over at the bound').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse, 'shown as without an answer').toBe(true);
	});
});

// The same message sent again while it waits (after the wait its key names, and in the busy poll)
// is bound like the sends that start a turn: without one, a send whose answer never came kept the
// message waiting with no end, and only a stop ended it.
describe('the send again while a message waits has the bound', () => {
	it('the send again after the wait of a key still being prepared is cut at the bound', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 1000 }, 409) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(1500);
		expect(posts('/run'), 'positive control: sent again after the wait').toBe(2);
		await clock(store.RUN_SEND_HEADERS_MS - 600);
		expect(over, 'positive control: still waiting just before the bound').toBe(false);

		await clock(700);

		expect(over, 'the second send is over at the bound').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse, 'shown as without an answer').toBe(true);
	});

	it('the send again in the busy poll is cut at the bound', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? json({ error: 'A run is already in progress for this session' }, 409) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(3500);
		expect(posts('/run'), 'positive control: polled once').toBe(2);
		await clock(store.RUN_SEND_HEADERS_MS - 600);
		expect(over, 'positive control: still waiting just before the bound').toBe(false);

		await clock(700);

		expect(over, 'the poll is over at the bound').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.sendUnconfirmed).toBe(true);
		expect(mine()[0]!.noResponse, 'shown as without an answer').toBe(true);
	});

	it('a stop while the send again in the busy poll waits for its answer ends it as stopped, not as without an answer', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? json({ error: 'A run is already in progress for this session' }, 409) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(3500);
		expect(posts('/run'), 'positive control: polled once').toBe(2);

		await store.abortRun();
		await clock(100);

		expect(over, 'the stop ends the send at once').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.stoppedByUser).toBe(true);
		expect(mine()[0]!.noResponse, 'a stop is not a send without an answer').toBeFalsy();
	});

	it('a stop while the send again after a key\'s wait waits for its answer ends it as stopped, not as without an answer', async () => {
		route = (url, n, init) => {
			if (!url.endsWith('/run')) return undefined;
			return n === 1 ? json({ error: 'This message is already being started', code: 'turn_in_progress', retryAfterMs: 1000 }, 409) : later(init).promise;
		};
		let over = false;
		void store.sendMessage('go').finally(() => { over = true; });
		await clock(1500);
		expect(posts('/run'), 'positive control: sent again after the wait').toBe(2);

		await store.abortRun();
		await clock(100);

		expect(over, 'the stop ends the send at once').toBe(true);
		expect(posts('/run'), 'nothing more is sent').toBe(2);
		expect(mine()[0]!.failed).toBe(true);
		expect(mine()[0]!.stoppedByUser).toBe(true);
		expect(mine()[0]!.noResponse, 'a stop is not a send without an answer').toBeFalsy();
	});
});
