// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The way back from a chat opened with "Plan in a new chat": once the server took that chat's
// first run, this device keeps where it came from, across a reload, and "Back to the shop chat"
// opens the old chat with a fixed sentence in its input, unsent. Nothing from the new chat goes
// with it.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));
vi.mock('./threads.svelte.js', () => ({ loadThreads: async () => {}, getRunStatus: () => undefined }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); };

let store: Store;
let runBodies: Array<Record<string, unknown>>;
let containedAfterRun: boolean;
let sessionCount: number;
let failRuns: number;
/** While set, the server answers the next run only once it resolves. */
let runGate: Promise<void> | null;
/** The device's localStorage, kept across a reload of the store module. */
let saved: Map<string, string>;

const SENTENCE = 'Lies, was du dir im anderen Chat gemerkt hast, und mach hier weiter.';

function serve(): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) {
			const body = init?.body ? (JSON.parse(String(init.body)) as { threadId?: unknown }) : {};
			if (typeof body.threadId === 'string') return json({ sessionId: body.threadId });
			sessionCount++;
			return json({ sessionId: `t${sessionCount}` });
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/run')) {
			if (failRuns > 0) { failRuns--; return new Response('boom', { status: 500 }); }
			if (runGate) { const gate = runGate; runGate = null; await gate; }
			runBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ text: 'Antwort.' })}\n\n`));
					c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
					c.close();
				},
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (/\/threads\/[^/]+$/.test(url) && (init?.method ?? 'GET') === 'GET') {
			return json({ thread: { skip_extraction: containedAfterRun ? 1 : 0, contained: containedAfterRun } });
		}
		return json({ messages: [], activeRun: null });
	}));
}

function stubStorage(): void {
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => { saved.set(k, v); },
		removeItem: (k: string) => { saved.delete(k); },
	});
}

async function loadStore(): Promise<void> {
	vi.resetModules();
	store = await import('./chat.svelte.js');
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null });
	saved = new Map();
	stubStorage();
	await loadStore();
	runBodies = [];
	containedAfterRun = false;
	sessionCount = 0;
	failRuns = 0;
	runGate = null;
	serve();
});
afterEach(() => { vi.unstubAllGlobals(); });

const origins = (): unknown => (JSON.parse(saved.get('lynox-chat') ?? '{}') as { origins?: unknown }).origins;

/** A chat that only reads (t1), then "Plan in a new chat" and the new chat's first run (t2). */
async function newChatFromContained(): Promise<void> {
	containedAfterRun = true;
	await store.sendMessage('Zeig mir Produkte mit schwachen Beschreibungen', undefined, undefined, { typed: true });
	await settle();
	expect(store.getThreadContained(), 'positive control: the old chat only reads').toBe(true);
	store.planInNewChat();
	expect(store.getWayBackOrigin(), 'no way back before the server took a run').toBeNull();
	containedAfterRun = false;
	await store.sendMessage(store.getContainedPrefill() ?? '', undefined, undefined, { typed: true });
	await settle();
	expect(store.getSessionId(), 'positive control: the new chat is t2').toBe('t2');
}

describe('the way back from a chat opened with "Plan in a new chat"', () => {
	it('is kept on this device once the server took the first run', async () => {
		await newChatFromContained();
		expect(store.getWayBackOrigin()).toBe('t1');
		expect(origins()).toEqual({ t2: 't1' });
	});

	it('is not kept while the first run fails, and is once a send goes through', async () => {
		containedAfterRun = true;
		await store.sendMessage('Zeig mir Produkte', undefined, undefined, { typed: true });
		await settle();
		store.planInNewChat();
		containedAfterRun = false;
		failRuns = 1;
		await store.sendMessage('Verbessere die Texte', undefined, undefined, { typed: true });
		await settle();
		expect(store.getMessages().some((m) => m.failed === true), 'positive control: the send failed').toBe(true);
		expect(store.getWayBackOrigin()).toBeNull();
		expect(origins()).toBeUndefined();
		await store.sendMessage('Verbessere die Texte', undefined, undefined, { typed: true });
		await settle();
		expect(store.getWayBackOrigin()).toBe('t1');
	});

	/** The shop chat (t1), "Plan in a new chat", and the new chat's first run (t2) held at the server. */
	async function heldFirstRun(): Promise<{ open: () => void; sending: Promise<void> }> {
		containedAfterRun = true;
		await store.sendMessage('Zeig mir Produkte', undefined, undefined, { typed: true });
		await settle();
		store.planInNewChat();
		containedAfterRun = false;
		let open!: () => void;
		runGate = new Promise<void>((r) => { open = r; });
		const sending = store.sendMessage('Verbessere die Texte', undefined, undefined, { typed: true });
		await settle();
		expect(store.getSessionId(), 'positive control: the new chat is t2, its run not yet taken').toBe('t2');
		return { open, sending };
	}

	it('is not kept for a chat dropped while the server had not yet taken its first run', async () => {
		const { open, sending } = await heldFirstRun();
		store.dropPersistedThread('t2');
		open();
		await sending;
		await settle();
		expect(runBodies.at(-1)?.['context'], 'positive control: the server took the held run, with where it came from')
			.toEqual({ kind: 'contained-origin', id: 't1' });
		expect(origins()).toBeUndefined();
	});

	it('is not kept for a chat the server called deleted, even once it is in use again on this page', async () => {
		const { open, sending } = await heldFirstRun();
		const served = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => (
			String(input).endsWith('/sessions') ? new Response('gone', { status: 410 }) : served(input, init)
		)));
		await store.resumeThread('t2');
		expect(store.getSessionId(), 'positive control: the 410 opened a new chat instead').not.toBe('t2');
		vi.stubGlobal('fetch', served);
		// In use again here, as an unarchive or a turn start does: only the server's word keeps it out.
		store.forgetDroppedThread('t2');
		open();
		await sending;
		await settle();
		expect(runBodies.at(-1)?.['context'], 'positive control: the server took the held run, with where it came from')
			.toEqual({ kind: 'contained-origin', id: 't1' });
		expect(origins()).toBeUndefined();
	});

	it('is not kept for a chat that was not opened from one that only reads', async () => {
		await store.sendMessage('Hallo', undefined, undefined, { typed: true });
		await settle();
		expect(store.getWayBackOrigin()).toBeNull();
		expect(origins()).toBeUndefined();
	});

	it('survives a reload, and belongs to its own chat only', async () => {
		await newChatFromContained();
		await loadStore();
		serve();
		void store.resumeThread('t2');
		expect(store.getWayBackOrigin()).toBe('t1');
		void store.resumeThread('t1');
		expect(store.getWayBackOrigin()).toBeNull();
		store.newChat();
		expect(store.getWayBackOrigin()).toBeNull();
	});

	it('is there for the chat a reload opens', async () => {
		saved.set('lynox-chat', JSON.stringify({ sessionId: 't2', threads: { t2: [] }, origins: { t2: 't1' } }));
		await loadStore();
		expect(store.getSessionId(), 'positive control: the reload opens t2').toBe('t2');
		expect(store.getWayBackOrigin()).toBe('t1');
	});

	it('goes with the chat\'s saved copy when the chat is deleted', async () => {
		await newChatFromContained();
		store.dropPersistedThread('t2');
		expect(origins()).toEqual({});
		expect(store.getWayBackOrigin()).toBeNull();
	});

	it('stays with an archived chat, and is there again once it is restored', async () => {
		await newChatFromContained();
		store.dropPersistedThread('t2', { keepOrigin: true });
		expect(origins()).toEqual({ t2: 't1' });
		store.newChat();
		store.forgetDroppedThread('t2');
		void store.resumeThread('t2');
		expect(store.getWayBackOrigin()).toBe('t1');
	});

	it('reads only pairs of ids from what was saved', async () => {
		saved.set('lynox-chat', JSON.stringify({ sessionId: null, threads: {}, origins: { a: 5, b: 'b', c: 't1', '': 't1', d: '' } }));
		await loadStore();
		serve();
		for (const [id, want] of [['a', null], ['b', null], ['c', 't1'], ['d', null]] as const) {
			void store.resumeThread(id);
			expect(store.getWayBackOrigin(), id).toBe(want);
		}
	});

	it('leaves the rest of a saved copy readable when its origins is not an object', async () => {
		saved.set('lynox-chat', JSON.stringify({ sessionId: 'x', threads: { x: [] }, origins: ['t1'] }));
		await loadStore();
		expect(store.getSessionId()).toBe('x');
		expect(store.getWayBackOrigin()).toBeNull();
	});
});

describe('"Back to the shop chat"', () => {
	it('opens the old chat with the sentence in its input, and sends nothing', async () => {
		await newChatFromContained();
		const sent = runBodies.length;
		store.returnToOriginChat(SENTENCE);
		expect(store.getSessionId()).toBe('t1');
		expect(store.getWayBackPrefill()).toBe(SENTENCE);
		await settle();
		expect(store.getWayBackPrefill(), 'the opening does not clear the sentence it was given').toBe(SENTENCE);
		expect(runBodies.length).toBe(sent);
	});

	it('takes nothing from the new chat: the run sent there carries only what the user sends', async () => {
		await newChatFromContained();
		await store.sendMessage('MARKER-from-the-new-chat');
		await settle();
		store.returnToOriginChat(SENTENCE);
		await settle();
		containedAfterRun = true;
		await store.sendMessage(store.getWayBackPrefill() ?? '');
		await settle();
		const last = runBodies[runBodies.length - 1]!;
		expect(last['task']).toBe(SENTENCE);
		expect(last['context']).toBeUndefined();
		expect(last['typed']).toBeUndefined();
		expect(JSON.stringify(last)).not.toContain('MARKER');
		// Spent once sent.
		expect(store.getWayBackPrefill()).toBeNull();
	});

	it('is forgotten by another chat', async () => {
		await newChatFromContained();
		store.returnToOriginChat(SENTENCE);
		store.newChat();
		expect(store.getWayBackPrefill()).toBeNull();
		store.returnToOriginChat(SENTENCE);
		expect(store.getSessionId(), 'a chat without a way back opens nothing').toBeNull();
		expect(store.getWayBackPrefill()).toBeNull();
	});
});
