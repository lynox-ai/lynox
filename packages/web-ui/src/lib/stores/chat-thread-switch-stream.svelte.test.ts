// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A run that keeps streaming after another thread was opened writes nothing into that thread:
// neither its text nor the card of a question it asks. Nor does it write into its own thread once
// that was opened again and a re-attach to the run owns the stream there.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const sse = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

const T2 = [{ role: 'user', content: 'plan the week' }, { role: 'assistant', content: 'Here is the plan.' }];
const TRAILER = 'Here is the plan.\n<follow_ups>[{"label":"Book it","task":"book the slot"}]</follow_ups>';
const T1 = [{ role: 'user', content: 'edit the notes' }, { role: 'assistant', content: 'Editing the notes.' }];
const PROMPT = { question: 'Send the mail to the supplier?', options: ['Yes', 'No'], promptId: 'p-old' };

let store: Store;
/** Sends one event on the stream of the run started by the send. */
let emit: ((chunk: string) => void) | null;
let endRun: (() => void) | null;
/** Every run's stream, in the order the runs started. */
let runs: Array<{ emit: (chunk: string) => void; end: () => void; drop: () => void }>;
/** When set, t1's transcript lists the run as running, so opening t1 re-attaches to it. */
let t1Running: boolean;
/** t1's transcript as the server has it; mid-run it can be shorter than the page's copy. */
let t1Transcript: Array<{ role: string; content: string }>;
let streamGets: number;
/** Sends one event on the re-attach's stream. */
let reattachEmit: ((chunk: string) => void) | null;
/** t2's transcript as the server has it, and whether it lists a run there as running. */
let t2Transcript: Array<{ role: string; content: string }>;
let t2Running: boolean;
/** The id the server gives a chat that has none yet. */
let newSessionId: string;
/** While set, the re-attach's stream answers only once it settles. */
let streamHeld: Promise<void> | null;
/** When set, the re-attach's stream is refused as not the reader's to follow. */
let streamRefused: boolean;
/** While set, `/runs/active` and `/pending-prompt` answer only once it settles. */
let activeHeld: Promise<void> | null;
let pendingHeld: Promise<void> | null;
/** When set, `/runs/active` lists run-a as running in t1. */
let activeRunA: boolean;

function serve(): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) {
			const body = init?.body ? JSON.parse(String(init.body)) as { threadId?: string } : {};
			// The server keeps a thread id in lower case, as the engine does with a UUID.
			return json({ sessionId: (body.threadId ?? newSessionId).toLowerCase() });
		}
		if (url.endsWith('/runs/active')) {
			if (activeHeld) await activeHeld;
			return json({ runs: activeRunA ? [{ runId: 'run-a', threadId: 't1', status: 'running', lastPersistedSeq: 0 }] : [] });
		}
		if (/\/pending-prompt$/.test(url)) {
			if (pendingHeld) await pendingHeld;
			return json({ pending: false });
		}
		if (url.includes('/runs/run-a/stream')) {
			streamGets++;
			if (streamHeld) await streamHeld;
			if (streamRefused) return json({ code: 'contained_thread', error: 'not yours to read' }, 403);
			// The re-attach holds the stream open; the test sends on it.
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({ start(c) { reattachEmit = (chunk) => { c.enqueue(enc.encode(chunk)); }; } });
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.endsWith('/run')) {
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(c) {
					emit = (chunk) => { c.enqueue(enc.encode(chunk)); };
					endRun = () => { c.enqueue(enc.encode(sse('done', { result: 'ok' }))); c.close(); };
					runs.push({ emit, end: endRun, drop: () => { c.close(); } });
				},
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		const thread = /\/threads\/([^/]+)\/messages$/.exec(url.toLowerCase());
		if (thread?.[1] === 't2') return json({ messages: t2Transcript, activeRun: t2Running ? { runId: 'run-b', status: 'running', lastPersistedSeq: 0 } : null });
		if (thread?.[1] === 't3') return json({ messages: [], activeRun: null });
		if (thread?.[1] === 't1') return json({ messages: t1Transcript, activeRun: t1Running ? { runId: 'run-a', status: 'running', lastPersistedSeq: 0 } : null });
		return json({});
	}));
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	emit = null;
	endRun = null;
	runs = [];
	t1Running = false;
	t1Transcript = T1;
	reattachEmit = null;
	t2Transcript = T2;
	t2Running = false;
	newSessionId = 't1';
	streamHeld = null;
	streamRefused = false;
	activeHeld = null;
	pendingHeld = null;
	activeRunA = false;
	streamGets = 0;
	serve();
});
afterEach(() => { vi.unstubAllGlobals(); });

/** The page keeps its copy of each thread, as a browser does. */
function keepCopies(): Map<string, string> {
	const saved = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => { saved.set(k, v); },
		removeItem: (k: string) => { saved.delete(k); },
	});
	return saved;
}

/** Puts a copy of a thread into the page's storage. */
function seedCopy(saved: Map<string, string>, thread: string, list: Array<{ role: string; content: string }>): void {
	const root = JSON.parse(saved.get('lynox-chat') ?? '{"threads":{}}') as { threads: Record<string, unknown> };
	root.threads[thread] = list;
	saved.set('lynox-chat', JSON.stringify(root));
}

/** Sends on the re-attach's stream if it is still open; a stream the store let go takes nothing. */
function emitIfOpen(chunk: string): void {
	try { reattachEmit?.(chunk); } catch { /* the store cancelled the stream */ }
}

/** A run streams in t1; then t2 is opened. */
async function runInT1ThenOpenT2(): Promise<void> {
	void store.sendMessage('edit the notes');
	await settle();
	expect(emit, 'positive control: the run in t1 streams').toBeTypeOf('function');
	await store.resumeThread('t2');
	await settle();
	expect(store.getMessages().map((m) => m.content), 'positive control: t2 shows its own messages').toEqual(['plan the week', 'Here is the plan.']);
}

describe('a run that streams on after another thread was opened', () => {
	it('writes none of its text into that thread', async () => {
		await runInT1ThenOpenT2();
		emit!(sse('text', { text: ' The notes are edited.' }));
		await settle();
		expect(store.getMessages().map((m) => m.content), 't2 keeps its own messages').toEqual(['plan the week', 'Here is the plan.']);
		endRun!();
		await settle();
		expect(store.getMessages().map((m) => m.content), 't2 keeps its own messages after the run ends').toEqual(['plan the week', 'Here is the plan.']);
	});

	it('when it ends, leaves the reply streaming in that thread as it is', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		expect(runs.length, 'positive control: the run in t1 streams').toBe(1);
		await store.resumeThread('t3');
		await settle();
		void store.sendMessage('plan the trip');
		await settle();
		expect(runs.length, 'positive control: a run in t3 streams').toBe(2);
		runs[1]!.emit(sse('text', { text: TRAILER }));
		await settle();
		expect(store.getMessages()[1]?.content, 'positive control: the reply in t3 carries its trailer while it streams').toBe(TRAILER);

		runs[0]!.end(); // t1's run ends while t3's still streams
		await settle();
		expect(store.getMessages()[1]?.content, 't3 keeps its reply').toBe(TRAILER);
		expect(store.getMessages()[1]?.followUps, 'no suggestions set on it').toBeUndefined();
	});

	it('when it ends, leaves a reply in the page copy of that thread as it is', async () => {
		const saved = keepCopies();
		void store.sendMessage('edit the notes');
		await settle();
		expect(runs.length, 'positive control: the run in t1 streams').toBe(1);
		// t2's page copy still carries its trailer; the server, with a run there still going, has less.
		seedCopy(saved, 't2', [{ role: 'user', content: 'plan the trip' }, { role: 'assistant', content: TRAILER }]);
		t2Transcript = [{ role: 'user', content: 'plan the trip' }];
		t2Running = true;
		await store.resumeThread('t2');
		await settle();
		expect(store.getMessages()[1]?.content, 'positive control: t2 shows its page copy').toBe(TRAILER);

		runs[0]!.end();
		await settle();
		expect(store.getMessages()[1]?.content, 't2 keeps its reply').toBe(TRAILER);
		expect(store.getMessages()[1]?.followUps, 'no suggestions set on it').toBeUndefined();
	});

	it('puts no card of its question into that thread', async () => {
		await runInT1ThenOpenT2();
		emit!(sse('prompt', PROMPT));
		await settle();
		expect(store.getPendingPermission(), 'no card of the old run in t2').toBeNull();
	});

	it('does not move the resume checkpoint with events it no longer shows', async () => {
		await runInT1ThenOpenT2();
		emit!(`id: 7\n${sse('text', { text: ' The notes are edited.' })}`);
		await settle();
		expect(store.getLastAppliedSeq(), 'the checkpoint stays where the shown thread has it').toBe(0);
	});

	it('writes none of its text into its own thread opened again, where a re-attach owns the stream', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		expect(emit, 'positive control: the run in t1 streams').toBeTypeOf('function');
		t1Running = true;
		await store.resumeThread('t1');
		await settle();
		expect(streamGets, 'positive control: opening t1 re-attached to the run').toBe(1);
		expect(store.getMessages().map((m) => m.content), 'positive control: t1 shows the server transcript').toEqual(['edit the notes', 'Editing the notes.']);

		emit!(sse('text', { text: ' The notes are edited.' }));
		await settle();
		expect(store.getMessages().map((m) => m.content), 'only the re-attach writes into t1').toEqual(['edit the notes', 'Editing the notes.']);
	});

	it('when it ends in its own thread opened again, leaves the reply the re-attach streams as it is', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		t1Running = true;
		t1Transcript = [{ role: 'user', content: 'edit the notes' }];
		await store.resumeThread('t1');
		await settle();
		expect(streamGets, 'positive control: opening t1 re-attached to the run').toBe(1);
		reattachEmit!(sse('text', { text: TRAILER }));
		await settle();
		const streamed = store.getMessages().findIndex((m) => m.content === TRAILER);
		expect(streamed, 'positive control: the re-attach streams the reply with its trailer where the first stream had its bubble').toBe(1);

		endRun!(); // the first stream of the run ends while the re-attach still streams
		await settle();
		expect(store.getMessages()[streamed]?.content, 'the re-attach keeps its reply').toBe(TRAILER);
		expect(store.getMessages()[streamed]?.followUps, 'no suggestions set on it').toBeUndefined();
	});

	it('in its own thread opened again without a re-attach, still turns the trailer into suggestions at its end', async () => {
		const saved = keepCopies();
		void store.sendMessage('edit the notes');
		await settle();
		expect(runs.length, 'positive control: the run in t1 streams').toBe(1);
		await store.resumeThread('t2');
		await settle();
		// The page's copy of t1 is ahead of the server, which has only the question so far.
		seedCopy(saved, 't1', [{ role: 'user', content: 'edit the notes' }, { role: 'assistant', content: '' }]);
		t1Running = true;
		t1Transcript = [{ role: 'user', content: 'edit the notes' }];
		await store.resumeThread('t1');
		await settle();
		expect(streamGets, 'positive control: no re-attach, the page keeps its own copy').toBe(0);

		emit!(sse('text', { text: TRAILER }));
		await settle();
		endRun!();
		await settle();
		expect(store.getMessages().at(-1)?.content, 'the trailer is stripped').toBe('Here is the plan.');
		expect(store.getMessages().at(-1)?.followUps?.map((f) => f.label), 'the suggestion is set').toEqual(['Book it']);
	});

	it('ending after a newer run started in its own thread, still turns its own trailer into suggestions', async () => {
		void store.sendMessage('plan the trip');
		await settle();
		runs[0]!.emit(sse('text', { text: TRAILER }));
		runs[0]!.emit(sse('error', { error: 'provider failed' })); // the run failed; its stream stays open briefly
		await settle();
		void store.sendMessage('try again');
		await settle();
		expect(runs.length, 'positive control: a newer run streams in the same thread').toBe(2);

		runs[0]!.end();
		await settle();
		expect(store.getMessages()[1]?.content, 'the trailer of the first run is stripped').toBe('Here is the plan.');
		expect(store.getMessages()[1]?.followUps?.map((f) => f.label), 'its suggestion is set').toEqual(['Book it']);
	});

	it('control: in its own thread, still open, its end turns the trailer into suggestions', async () => {
		void store.sendMessage('plan the trip');
		await settle();
		emit!(sse('text', { text: TRAILER }));
		await settle();
		endRun!();
		await settle();
		expect(store.getMessages().at(-1)?.content, 'the trailer is stripped').toBe('Here is the plan.');
		expect(store.getMessages().at(-1)?.followUps?.map((f) => f.label), 'the suggestion is set').toEqual(['Book it']);
	});

	it('control: in its own thread, still open, the text and the question show and the checkpoint moves', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		emit!(`id: 3\n${sse('text', { text: 'The notes are edited.' })}`);
		emit!(sse('prompt', PROMPT));
		await settle();

		expect(store.getMessages().at(-1)?.content, 'the text lands in the bubble of the run').toBe('The notes are edited.');
		expect(store.getLastAppliedSeq(), 'the checkpoint moves with the event shown').toBe(3);
		expect(store.getPendingPermission()?.question, 'the card shows').toBe('Send the mail to the supplier?');
	});
});

describe('a re-attached run after a new chat was started', () => {
	it('shows no card of its key request and writes none of its text into the new chat', async () => {
		t1Running = true;
		await store.resumeThread('t1');
		await settle();
		expect(streamGets, 'positive control: opening t1 re-attached to the run').toBe(1);
		reattachEmit!(sse('text', { text: ' Still editing.' }));
		await settle();
		expect(store.getMessages().at(-1)?.content, 'positive control: the re-attach writes into t1').toContain('Still editing.');
		store.newChat();
		await settle();
		reattachEmit!(sse('secret_prompt', { name: 'SHOP_TOKEN', prompt: 'Your shop token', promptId: 's-old' }));
		reattachEmit!(sse('text', { text: ' More.' }));
		await settle();
		expect(store.getPendingSecretPrompt(), 'no card in the new chat').toBeNull();
		expect(store.getMessages(), 'nothing written into the new chat').toEqual([]);
	});

	it('writes nothing into the new chat once a message there took the index it started at', async () => {
		// The run's answer is not stored yet: its bubble sits at index 1, where the new chat's
		// first answer goes too.
		t1Transcript = [T1[0]!];
		t1Running = true;
		newSessionId = 't3';
		await store.resumeThread('t1');
		await settle();
		reattachEmit!(sse('text', { text: ' Still editing.' }));
		await settle();
		expect(store.getMessages()[1]?.content, 'positive control: the re-attach writes into t1 at index 1').toContain('Still editing.');
		store.newChat();
		void store.sendMessage('plan the trip');
		await settle();
		expect(store.getMessages().map((m) => m.role), 'positive control: the new chat has its question and answer at 0 and 1').toEqual(['user', 'assistant']);
		reattachEmit!(sse('secret_prompt', { name: 'SHOP_TOKEN', prompt: 'Your shop token', promptId: 's-old' }));
		reattachEmit!(sse('text', { text: ' More.' }));
		await settle();
		expect(store.getPendingSecretPrompt(), 'no card of the old run in the new chat').toBeNull();
		expect(store.getMessages()[1]?.content ?? '', 'none of its text in the new chat').not.toContain('More.');
		expect(store.getMessages().map((m) => m.role), 'the new chat keeps its own two messages').toEqual(['user', 'assistant']);
		runs[0]!.end();
		await settle();
		expect(store.getMessages().map((m) => m.role), 'the new chat keeps its answer after its run ended').toEqual(['user', 'assistant']);
	});

	it('does not take over the new chat when its stream answers only after the new chat was started', async () => {
		let release!: () => void;
		streamHeld = new Promise<void>((r) => { release = r; });
		t1Running = true;
		await store.resumeThread('t1');
		await settle();
		expect(streamGets, 'positive control: opening t1 asked for the run stream').toBe(1);
		store.newChat();
		release();
		await settle();
		expect(store.getIsStreaming(), 'the new chat is not streaming').toBe(false);
		void store.sendMessage('plan the trip');
		await settle();
		expect(store.getQueueLength(), 'a send in the new chat runs at once instead of waiting').toBe(0);
		expect(runs.length, 'the send started its run').toBe(1);
	});

	it('shows no refusal of its stream in the new chat when the refusal arrives after the new chat was started', async () => {
		let release!: () => void;
		streamHeld = new Promise<void>((r) => { release = r; });
		streamRefused = true;
		t1Running = true;
		await store.resumeThread('t1');
		await settle();
		expect(streamGets, 'positive control: opening t1 asked for the run stream').toBe(1);
		store.newChat();
		release();
		await settle();
		expect(store.getThreadReadRefusal(), 'no refusal notice in the new chat').toBeNull();
	});

	it('control: shows the refusal of its stream in its own thread', async () => {
		streamRefused = true;
		t1Running = true;
		await store.resumeThread('t1');
		await settle();
		expect(store.getThreadReadRefusal(), 'the refusal shows in t1').toBe('contained.thread_read_refused');
	});
});

describe('a re-attached run opened from a link with the thread id in capitals', () => {
	it('still streams into its thread, which the server names in lower case', async () => {
		t1Running = true;
		await store.resumeThread('T1');
		await settle();
		expect(streamGets, 'positive control: opening the thread re-attached to the run').toBe(1);
		reattachEmit!(sse('text', { text: ' Still editing.' }));
		await settle();
		expect(store.getMessages().at(-1)?.content, 'the re-attach writes into the thread').toContain('Still editing.');
		const allowedCount = (): number => { const policy = store.getLinkPolicy(); return 'allowed' in policy ? policy.allowed.size : -1; };
		const before = allowedCount();
		expect(before, 'positive control: the thread checks its links').toBeGreaterThanOrEqual(0);
		reattachEmit!(sse('allowed_target', { address: 'https://example.org/notes' }));
		await settle();
		expect(allowedCount(), 'a target the run read becomes a link in its thread').toBe(before + 1);
	});
});

describe('a re-attach called after a new chat with a send took the window before it', () => {
	it('opening the thread: writes nothing into the new chat', async () => {
		let release!: () => void;
		pendingHeld = new Promise<void>((r) => { release = r; });
		t1Running = true;
		newSessionId = 't3';
		void store.resumeThread('t1');
		await settle();
		pendingHeld = null;
		expect(streamGets, 'positive control: opening t1 waits before its re-attach').toBe(0);
		store.newChat();
		void store.sendMessage('plan the trip');
		await settle();
		runs[0]!.emit(sse('text', { text: 'Trip plan.' }));
		runs[0]!.end();
		await settle();
		expect(store.getIsStreaming(), 'positive control: the new chat\'s run ended').toBe(false);
		release();
		await settle();
		expect(streamGets, 'positive control: the re-attach was called').toBe(1);
		emitIfOpen(sse('text', { text: ' From the old run.' }));
		emitIfOpen(sse('secret_prompt', { name: 'SHOP_TOKEN', prompt: 'Your shop token', promptId: 's-old' }));
		await settle();
		expect(store.getMessages().map((m) => m.content).join(' '), 'none of the old run\'s text in the new chat').not.toContain('From the old run.');
		expect(store.getPendingSecretPrompt(), 'no card of the old run in the new chat').toBeNull();
		expect(store.getIsStreaming(), 'the new chat is not taken over').toBe(false);
	});

	it('after a dropped stream: writes nothing into the new chat and leaves its run streaming', async () => {
		void store.sendMessage('edit the notes');
		await settle();
		runs[0]!.emit(sse('text', { text: 'Editing.' }));
		await settle();
		let release!: () => void;
		activeHeld = new Promise<void>((r) => { release = r; });
		activeRunA = true;
		runs[0]!.drop();
		await settle();
		activeHeld = null;
		expect(streamGets, 'positive control: the dropped turn waits before its re-attach').toBe(0);
		newSessionId = 't3';
		store.newChat();
		void store.sendMessage('plan the trip');
		await settle();
		runs[1]!.emit(sse('text', { text: 'Trip plan.' }));
		await settle();
		expect(store.getMessages()[1]?.content, 'positive control: the new chat streams its own run').toContain('Trip plan.');
		release();
		await settle();
		expect(streamGets, 'positive control: the dropped turn called the re-attach').toBe(1);
		emitIfOpen(sse('text', { text: ' From the old run.' }));
		emitIfOpen(sse('secret_prompt', { name: 'SHOP_TOKEN', prompt: 'Your shop token', promptId: 's-old' }));
		await settle();
		expect(store.getMessages().map((m) => m.content).join(' '), 'none of the old run\'s text in the new chat').not.toContain('From the old run.');
		expect(store.getPendingSecretPrompt(), 'no card of the old run in the new chat').toBeNull();
		expect(store.getIsStreaming(), 'the new chat\'s run is still streaming').toBe(true);
		runs[1]!.emit(sse('text', { text: ' More of the trip.' }));
		await settle();
		expect(store.getMessages()[1]?.content, 'the new chat\'s run still writes into it').toContain('More of the trip.');
	});
});
