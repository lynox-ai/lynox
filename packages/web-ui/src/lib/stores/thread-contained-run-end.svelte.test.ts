import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Drives real turns through the chat store, with the server saying whether the chat is contained
// once a run has ended. Every run end reads it (`runEnded`), some without the run's answer, and
// the line under the answer must survive the read that comes first.

type Store = typeof import('./chat.svelte.js');

function sseStream(): { body: ReadableStream<Uint8Array>; send: (type: string, data: unknown) => void; close: () => void } {
	const enc = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return {
		body,
		send: (type, data) => ctrl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)),
		close: () => ctrl.close(),
	};
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let store: Store;
/** What `/threads/t1` says now. */
let thread: Record<string, unknown>;
/** The stream of the next `/run`. */
let run: ReturnType<typeof sseStream>;
/** Holds the next `/threads/t1` read until it settles, when set. */
let threadHold: Promise<void> | null;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	thread = { id: 't1', skip_extraction: 1, contained: false };
	threadHold = null;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		// The private-mode switch: refused because the chat only reads.
		if (url.endsWith('/threads/t1') && init?.method === 'PATCH') return json({ error: 'x', code: 'contained' }, 409);
		if (url.endsWith('/threads/t1') && threadHold) {
			const said = { ...thread };
			const hold = threadHold;
			threadHold = null;
			await hold;
			return json({ thread: said });
		}
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/sessions/t1/run')) return new Response(run.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/threads/t1')) return json({ thread: { ...thread } });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		return json({}, 404);
	}));
});

afterEach(() => {
	store.newChat();
	vi.unstubAllGlobals();
});

/** Sends one turn whose run streams an answer, then `between` (an `error` event ends the stream
 *  early on the page, without the answer), then `done`. */
async function turn(between: (r: ReturnType<typeof sseStream>) => void = () => {}): Promise<void> {
	run = sseStream();
	const sent = store.sendMessage('read the orders');
	await settle();
	run.send('text', { text: 'here are the orders', agent: 'lynox' });
	await settle();
	between(run);
	await settle();
	run.send('done', { agent: 'lynox' });
	run.close();
	await sent;
	await settle();
}

const answers = (): Array<{ content: string; containedNotice?: boolean }> =>
	(store.getMessages() as Array<{ role: string; content: string; containedNotice?: boolean }>).filter((m) => m.role === 'assistant');

describe('a run that contains the chat: the line under its answer, read at the run end', () => {
	it('a plain run end puts the line under the answer (control)', async () => {
		thread.contained = true;
		await turn();
		expect(store.getThreadContained()).toBe(true);
		expect(answers().at(-1)?.containedNotice).toBe(true);
	});

	it('an error event ends the stream first, without the answer: the line still lands', async () => {
		thread.contained = true;
		await turn((r) => r.send('error', { error: 'tool failed' }));
		expect(store.getThreadContained()).toBe(true);
		expect(answers().at(-1)?.containedNotice).toBe(true);
	});

	it('a chat already contained when the run began gets no line', async () => {
		thread.contained = true;
		await turn();
		await turn();
		expect(answers().map((a) => a.containedNotice === true)).toEqual([true, false]);
	});

	it('a failed check: locked, no line, and taken back once the engine reads the record again', async () => {
		thread.contained = true;
		thread.contained_unknown = 'provisioned';
		await turn();
		expect(store.getThreadContained()).toBe(true);
		expect(store.getThreadContainedUnknown()).toBe('provisioned');
		expect(answers().at(-1)?.containedNotice).not.toBe(true);
		// The engine reads its record again: this chat never read store data.
		thread.contained = false;
		delete thread.contained_unknown;
		await store.reconcileThread();
		await settle();
		expect(store.getThreadContained()).toBe(false);
		expect(store.getThreadContainedUnknown()).toBeNull();
	});

	it('a failed check that turns out recorded: stays locked, now as a record', async () => {
		thread.contained = true;
		thread.contained_unknown = 'self-hosted';
		await turn();
		expect(store.getThreadContainedUnknown()).toBe('self-hosted');
		delete thread.contained_unknown;
		await store.reconcileThread();
		await settle();
		expect(store.getThreadContained()).toBe(true);
		expect(store.getThreadContainedUnknown()).toBeNull();
	});

	it('a run that starts before the previous run end was read gets no line of its own', async () => {
		thread.contained = true;
		let release!: () => void;
		threadHold = new Promise<void>((r) => { release = r; });
		// The first run ends; whether it contained the chat is still on its way…
		await turn();
		// …while the next run starts…
		run = sseStream();
		const sent = store.sendMessage('and the refunds');
		await settle();
		// …and only then the answer lands: the chat was contained before the second run.
		release();
		await settle();
		run.send('text', { text: 'here are the refunds', agent: 'lynox' });
		run.send('done', { agent: 'lynox' });
		run.close();
		await sent;
		await settle();
		expect(answers().map((a) => a.containedNotice === true)).toEqual([true, false]);
	});

	it('a lock that lands while an older read is in flight is not taken back by that read', async () => {
		await turn();
		expect(store.getThreadContained()).toBe(false);
		let release!: () => void;
		threadHold = new Promise<void>((r) => { release = r; });
		// A read starts and is told "not contained"…
		const reconcile = store.reconcileThread();
		await settle();
		// …the switch's refusal locks the chat meanwhile…
		await store.toggleSkipExtraction();
		expect(store.getThreadContained()).toBe(true);
		// …and the older answer arrives after it.
		release();
		await reconcile;
		await settle();
		expect(store.getThreadContained()).toBe(true);
	});

	it('a recorded containment is not taken back by a later read', async () => {
		thread.contained = true;
		await turn();
		thread.contained = false;
		await store.reconcileThread();
		await settle();
		expect(store.getThreadContained()).toBe(true);
	});
});

describe('whether a message may show a document in a frame: only the answer that delivered it says', () => {
	async function turnDone(frames: unknown): Promise<void> {
		run = sseStream();
		const sent = store.sendMessage('show the page');
		await settle();
		run.send('text', { text: 'here', agent: 'lynox' });
		run.send('done', frames === undefined ? { agent: 'lynox' } : { agent: 'lynox', frames });
		run.close();
		await sent;
		await settle();
	}

	it('takes `frames` from the run\'s done', async () => {
		await turnDone('ok');
		expect(answers().at(-1)).toMatchObject({ frames: 'ok' });
		await turnDone('contained');
		expect(answers().at(-1)).toMatchObject({ frames: 'contained' });
	});

	it('marks `reload` when the stream ended without it, and takes no value it does not know', async () => {
		await turnDone(undefined);
		expect((answers().at(-1) as { frames?: unknown }).frames).toBe('reload');
		await turnDone('yes');
		expect((answers().at(-1) as { frames?: unknown }).frames).toBe('reload');
	});

	it('never saves it on the device', async () => {
		await turnDone('ok');
		await new Promise((r) => setTimeout(r, 600));
		const saved = localStorage.getItem('lynox-chat') ?? '';
		expect(saved, 'positive control: the chat is saved').toContain('here');
		expect(saved).not.toContain('"frames"');
	});

	it('a re-attached stream adds to no message a read marked: its text lands unmarked', async () => {
		const answered = vi.mocked(fetch).getMockImplementation()!;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/threads/t1/messages')) {
				return json({
					messages: [
						{ role: 'user', content: 'read the orders' },
						{ role: 'assistant', content: 'so far' },
					],
					activeRun: { runId: 'r1', status: 'running', lastPersistedSeq: 2 },
					frames: 'ok',
				});
			}
			if (url.includes('/runs/r1/stream')) {
				const s = sseStream();
				setTimeout(() => { s.send('text', { text: ' and from the shop', agent: 'lynox' }); s.close(); }, 0);
				return new Response(s.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			if (url.endsWith('/runs/active')) return json({ runs: [{ runId: 'r1', sessionId: 't1', status: 'running' }] });
			return answered(input, init);
		}));
		await store.resumeThread('t1');
		await settle();
		const all = answers() as Array<{ content: string; frames?: unknown }>;
		// The read's message keeps its text and its mark; what the stream sent after it is a
		// message no answer marked. Were the stream to add to the marked one, its mark would cover
		// text the read never saw.
		const marked = all.filter((a) => a.frames === 'ok');
		expect(marked.map((a) => a.content)).toEqual(['so far']);
		const streamed = all.find((a) => a.content.includes('from the shop'));
		expect(streamed, 'positive control: the stream ran').toBeDefined();
		expect(streamed!.frames).not.toBe('ok');
	});

	it.each([
		['text', { text: ' and the page', agent: 'lynox' }],
		['tool_call', { name: 'artifact_save', input: { title: 'Page', content: '<h1>page</h1>' }, agent: 'lynox' }],
	] as const)('drops it when the live run writes on into the copy a read of its thread delivered: %s', async (type, event) => {
		run = sseStream();
		const sent = store.sendMessage('read the orders');
		await settle();
		run.send('text', { text: 'so far', agent: 'lynox' });
		await settle();
		// The same chat is opened again while its run streams: a read delivers its copy, marked, and
		// the re-attach to the run is refused, so the run's own stream goes on writing.
		const answered = vi.mocked(fetch).getMockImplementation()!;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/threads/t1/messages')) {
				return json({
					messages: [{ role: 'user', content: 'read the orders' }, { role: 'assistant', content: 'so far' }],
					activeRun: { runId: 'r1', status: 'running', lastPersistedSeq: 2 },
					frames: 'ok',
				});
			}
			if (url.includes('/runs/r1/stream')) return json({ error: 'gone' }, 404);
			return answered(input, init);
		}));
		await store.resumeThread('t1');
		await settle();
		const marked = (answers() as Array<{ content: string; frames?: unknown }>).filter((a) => a.frames === 'ok');
		expect(marked.length, 'positive control: the read marked its copy').toBeGreaterThan(0);
		run.send(type, event);
		await settle();
		const grown = (answers() as Array<{ content: string; frames?: unknown; toolCalls?: unknown[] }>).find((a) => a.content.startsWith('so far'));
		expect(grown, 'positive control: the read\'s copy').toBeDefined();
		expect(type === 'text' ? grown!.content.includes('and the page') : (grown!.toolCalls ?? []).length > 0, 'positive control: the run wrote into it').toBe(true);
		expect(grown!.frames).not.toBe('ok');
		run.close();
		await sent;
	});

	it('CONTROL: a read with `frames` marks the messages it delivered', async () => {
		const answered = vi.mocked(fetch).getMockImplementation()!;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
			if (String(input).endsWith('/threads/t1/messages')) {
				return json({ messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }], activeRun: null, frames: 'ok' });
			}
			return answered(input, init);
		}));
		await store.resumeThread('t1');
		await settle();
		expect((answers().at(-1) as { frames?: unknown }).frames).toBe('ok');
	});
});
