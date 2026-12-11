// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The sends that start by themselves — a turn queued behind a running one, and the re-send of a
// failed turn after a reconnect — wait for an open changeset review as a typed send does. The
// check is made when the turn would start, not when it was queued: a review can open in between.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let store: Store;
let runTasks: string[];
let listeners: Record<string, () => void>;
let changed: Array<{ file: string; status: string; diff: string }>;
/** While set, the first run's stream stays open until it resolves. */
let holdFirstRun: Promise<void> | null;
/** While set, the changeset answer waits until it resolves. */
let holdChangeset: Promise<void> | null;
/** Per thread: its changeset answer waits until the promise here resolves. */
let holdChangesetIn: Map<string, Promise<void>>;
/** While set, the next `/run` waits for it and is refused: the open review holds the message. */
let refuseNextRunForReview: Promise<void> | null;
/** Per thread: what its changeset answer names, in place of `changed`. */
let changedIn: Map<string, Array<{ file: string; status: string; diff: string }>>;
/** While set, every run after the first streams until it resolves. */
let holdLaterRuns: Promise<void> | null;
/** While true, the first run's own stream drops before its end, once it is released. */
let dropFirstRun: boolean;
/** The transcript the server gives for a thread without a live run. */
let serverTranscript: Array<{ role: string; content: string }>;
let reviewStatus: number;
let changesetFails: boolean;
let saved: Map<string, string>;
/** Opening a thread again waits until its promise here resolves. */
let holdReopen: Map<string, Promise<void>>;
/** While set, the answer to a review waits until it resolves. */
let holdReview: Promise<void> | null;
/** A run the server still runs in a thread, for a thread opened again to re-attach to. */
let liveRunIn: string | null;
/** How the stream of the run re-attached to answers: as usual, not found (the run had ended),
 *  dropped before its end, not reachable, or its reading refused. */
let liveStream: 'done' | 'gone' | 'aborted' | 'unreachable' | 'refused';
/** While true, the registry lists the live run, with this status. */
let liveRunActive: boolean;
let liveRunStatus: 'running' | 'interrupted';
/** The transcript the server gives with the live run; long enough, the chat takes it and re-attaches. */
let liveTranscript: Array<{ role: string; content: string }>;
/** How often the live run's stream was asked for. */
let liveStreamGets: number;
/** How often the registry of runs was asked. */
let activeGets: number;
let newSessions: number;
/** How often the review was asked for. */
let changesetGets: number;

const notes = [{ file: 'notes.md', status: 'modified', diff: '-a\n+b' }];

function serve(): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/changeset/review')) {
			if (holdReview) await holdReview;
			return json({ ok: reviewStatus === 200 }, reviewStatus);
		}
		if (url.endsWith('/sessions')) {
			const body = init?.body ? JSON.parse(String(init.body)) as { threadId?: string } : {};
			const held = body.threadId ? holdReopen.get(body.threadId) : undefined;
			if (held) await held;
			// A thread opened again keeps its id; new chats get t1, then t2.
			return json({ sessionId: body.threadId ?? (newSessions++ === 0 ? 't1' : 't2') });
		}
		if (url.endsWith('/runs/active')) activeGets++;
		if (url.endsWith('/runs/active')) return json({ runs: liveRunActive ? [{ runId: 'r-live', threadId: 't1', status: liveRunStatus, lastPersistedSeq: 0 }] : [] });
		if (url.endsWith('/run') && refuseNextRunForReview) {
			const held = refuseNextRunForReview;
			refuseNextRunForReview = null;
			await held;
			return json({ error: 'review pending', code: 'review_pending' }, 409);
		}
		if (url.endsWith('/run')) {
			const body = JSON.parse(String(init?.body)) as { task?: string };
			runTasks.push(String(body.task));
			const held = runTasks.length === 1 ? holdFirstRun : holdLaterRuns;
			const enc = new TextEncoder();
			const stream = new ReadableStream<Uint8Array>({
				async start(c) {
					if (held) await held;
					if (dropFirstRun && runTasks.length === 1) { c.error(new Error('dropped')); return; }
					const files = changed; // what the run changed is known when it ends
					if (files.length > 0) c.enqueue(enc.encode(`event: changeset_ready\ndata: ${JSON.stringify({ fileCount: files.length })}\n\n`));
					c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
					c.close();
				},
			});
			return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.includes('/runs/r-live/stream')) {
			liveStreamGets++;
			if (liveStream === 'gone') return json({ error: 'not found' }, 404);
			if (liveStream === 'unreachable') throw new TypeError('network');
			if (liveStream === 'refused') return json({ error: 'refused', code: 'contained_thread' }, 403);
			if (liveStream === 'aborted') {
				return new Response(new ReadableStream<Uint8Array>({ start(c) { c.error(new Error('dropped')); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			const enc = new TextEncoder();
			return new Response(new ReadableStream<Uint8Array>({
				start(c) { c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`)); c.close(); },
			}), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.endsWith('/changeset')) {
			changesetGets++;
			const sid = /\/sessions\/([^/]+)\/changeset$/.exec(url)?.[1] ?? '';
			const heldIn = holdChangesetIn.get(sid);
			if (heldIn) await heldIn;
			const filesIn = changedIn.get(sid);
			if (filesIn) return json({ hasChanges: filesIn.length > 0, runId: 'run-7', files: filesIn });
			if (holdChangeset) {
				// A time limit given to this fetch would end it here, as the network would.
				const signal = init?.signal;
				await Promise.race([holdChangeset, new Promise<never>((_, reject) => {
					signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError')));
				})]);
			}
			if (changesetFails) return json({ error: 'unavailable' }, 503);
			return json({ hasChanges: changed.length > 0, runId: 'run-7', files: changed });
		}
		if (liveRunIn !== null && url.includes(`/threads/${liveRunIn}/messages`)) {
			liveRunIn = null; // re-attached once; the reconcile after it sees no live run
			return json({ messages: liveTranscript, activeRun: { runId: 'r-live', status: 'running', lastPersistedSeq: 0 } });
		}
		return json({ messages: serverTranscript, activeRun: null });
	}));
}

beforeEach(async () => {
	saved = new Map();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => { saved.set(k, String(v)); },
		removeItem: (k: string) => { saved.delete(k); },
		clear: () => { saved.clear(); },
		key: (i: number) => [...saved.keys()][i] ?? null,
		get length() { return saved.size; },
	});
	vi.stubGlobal('navigator', { onLine: true });
	listeners = {};
	vi.stubGlobal('window', { addEventListener: (event: string, fn: () => void) => { listeners[event] = fn; } });
	vi.stubGlobal('document', { querySelector: () => null });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	runTasks = [];
	changed = [];
	holdFirstRun = null;
	holdChangeset = null;
	holdChangesetIn = new Map();
	refuseNextRunForReview = null;
	changedIn = new Map();
	holdLaterRuns = null;
	dropFirstRun = false;
	serverTranscript = [];
	holdReopen = new Map();
	holdReview = null;
	liveRunIn = null;
	liveStream = 'done';
	liveRunActive = false;
	liveRunStatus = 'running';
	liveTranscript = [{ role: 'user', content: 'earlier' }];
	liveStreamGets = 0;
	activeGets = 0;
	newSessions = 0;
	changesetGets = 0;

	reviewStatus = 200;
	changesetFails = false;
	serve();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** A run that streams until released, with a message typed and queued behind it. */
async function queueBehindRun(context?: { kind: 'approval'; id: string }): Promise<() => void> {
	let release!: () => void;
	holdFirstRun = new Promise<void>((r) => { release = r; });
	void store.sendMessage('edit the notes');
	await settle();
	await store.sendMessage('then this', undefined, undefined, context ? { context } : undefined);
	expect(store.getMessages().find((m) => m.content === 'then this')?.queued, 'positive control: the message is queued').toBe(true);
	return release;
}

describe('a turn queued behind a run waits for the review that run left open', () => {
	it('the review the run left open holds the queued turn, which stays queued and is sent once the review is answered', async () => {
		const release = await queueBehindRun();
		changed = notes;
		release();
		await settle();
		await wait(200); // past the drain delay
		await settle();
		expect(store.getPendingChangeset(), 'positive control: the review is open').not.toBeNull();
		expect(runTasks, 'nothing sent past the review').toEqual(['edit the notes']);
		expect(store.getMessages().find((m) => m.content === 'then this')?.queued, 'the turn keeps its place').toBe(true);

		changed = [];
		await store.submitChangesetReview('accept');
		await wait(200);
		await settle();
		expect(runTasks, 'answering the review sends it').toEqual(['edit the notes', 'then this']);
	});

	it('a review whose fetch is still in flight when the run ends holds the queued turn too', async () => {
		const release = await queueBehindRun();
		changed = notes;
		let answer!: () => void;
		holdChangeset = new Promise<void>((r) => { answer = r; });
		release();
		await settle();
		await wait(200); // the drain is due while the review is still being fetched
		await settle();
		answer();
		await settle();
		await wait(50);
		await settle();
		expect(store.getPendingChangeset(), 'positive control: the review opened').not.toBeNull();
		expect(runTasks, 'nothing sent past the review').toEqual(['edit the notes']);
	});

	it('a refused answer whose new fetch fails keeps the queued turn, unsent', async () => {
		const release = await queueBehindRun();
		changed = notes;
		release();
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'positive control: the review is open').not.toBeNull();
		reviewStatus = 409;
		changesetFails = true;
		await store.submitChangesetReview('accept');
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'positive control: no review is shown now').toBeNull();
		expect(runTasks, 'nothing sent past the review the server may still hold').toEqual(['edit the notes']);
		expect(store.getMessages().find((m) => m.content === 'then this')?.queued, 'the turn keeps its place').toBe(true);
	});

	it('a re-send asked for while the end-of-run drain waits for the fetch starts no second turn, and waits behind', async () => {
		const release = await queueBehindRun();
		changed = notes; // the run announces changes, so their fetch starts
		let answer!: () => void;
		holdChangeset = new Promise<void>((r) => { answer = r; });
		holdLaterRuns = new Promise<void>(() => {}); // the next turn keeps streaming
		release();
		await settle();
		// A reconnect re-sends a failed turn while the end-of-run drain still waits for the fetch.
		store.getMessages().push({ role: 'user', content: 'sent while offline', failed: true });
		listeners.online!();
		await settle();
		expect(store.getMessages().find((m) => m.content === 'sent while offline')?.queued, 'positive control: queued for the re-send').toBe(true);
		await wait(700); // the re-send's drain was folded into the one that waits for the fetch
		changed = []; // the server answers: nothing to review
		answer();
		await settle();
		await wait(50);
		await settle();
		expect(runTasks, 'one turn started').toEqual(['edit the notes', 'then this']);
		expect(store.getMessages().find((m) => m.content === 'sent while offline')?.queued, 'the other waits behind it').toBe(true);
	});

	it('a drain still waiting from the chat left for a new one does not start a second turn there', async () => {
		const release = await queueBehindRun(); // in t1
		changed = notes;
		let answer!: () => void;
		holdChangeset = new Promise<void>((r) => { answer = r; });
		release();
		await settle(); // t1's drain is due and will wait for t1's review fetch
		store.newChat();
		changed = [];
		let releaseA!: () => void;
		holdLaterRuns = new Promise<void>((r) => { releaseA = r; });
		void store.sendMessage('A');
		await settle();
		holdLaterRuns = new Promise<void>(() => {}); // the turn after A keeps streaming
		await store.sendMessage('B');
		await store.sendMessage('C');
		expect(store.getQueueLength(), 'positive control: two turns wait in the new chat').toBe(2);
		releaseA();
		await settle();
		await wait(200); // the new chat's drain is due too and waits for the same fetch
		answer();
		await settle();
		await wait(50);
		await settle();
		expect(runTasks, 'one turn started in the new chat').toEqual(['edit the notes', 'A', 'B']);
		expect(store.getMessages().find((m) => m.content === 'C')?.queued, 'the other waits behind it').toBe(true);
	});

	it('a review answer that comes after more than 8 s still shows the review, and the queued turn holds', async () => {
		const release = await queueBehindRun();
		changed = notes;
		let answer!: () => void;
		holdChangeset = new Promise<void>((r) => { answer = r; });
		release();
		await settle();
		await wait(9_000); // past a time limit of 8 s or less, were the fetch given one
		answer();
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'the slow review is shown').not.toBeNull();
		expect(runTasks, 'nothing sent past it').toEqual(['edit the notes']);
		expect(store.getMessages().find((m) => m.content === 'then this')?.queued, 'the turn keeps its place').toBe(true);
	}, 20_000);

	for (const how of ['a reconcile', 'opening the thread again'] as const) {
		it(`${how}: a queued turn the review holds keeps its bubble, waiting, once, when the server transcript is taken`, async () => {
			const release = await queueBehindRun();
			changed = notes;
			release();
			await settle();
			await wait(200);
			await settle();
			expect(store.getPendingChangeset(), 'positive control: the review is open').not.toBeNull();
			expect(store.getQueueLength(), 'positive control: the turn waits').toBe(1);
			// The server has every message the chat sent, and not the waiting one: as many as the
			// chat shows without it, so the transcript is taken only when the waiting one is not counted.
			const own = store.getMessages().filter((m) => m.content !== 'then this').length;
			serverTranscript = Array.from({ length: own }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `server ${i}` }));
			if (how === 'a reconcile') await store.reconcileThread();
			else await store.resumeThread('t1');
			await settle();
			expect(store.getMessages().some((m) => m.content === `server ${own - 1}`), 'the server transcript was taken').toBe(true);
			const bubbles = store.getMessages().filter((m) => m.content === 'then this');
			expect(bubbles, 'the waiting turn keeps one bubble').toHaveLength(1);
			expect(bubbles[0]?.queued, 'shown waiting').toBe(true);
			expect(store.getQueueLength(), 'the turn still waits').toBe(1);
		});
	}

	it('with no review the queued turn is sent after the run (control)', async () => {
		const release = await queueBehindRun();
		release();
		await settle();
		await wait(200);
		await settle();
		expect(runTasks).toEqual(['edit the notes', 'then this']);
	});
});

describe('a turn queued before a reload waits for the review the server holds', () => {
	const seed = (): void => {
		saved.set('lynox-chat', JSON.stringify({
			sessionId: 't9',
			threads: { t9: [{ role: 'user', content: 'typed before reload', queued: true, queueId: 'q1' }] },
			queues: { t9: [{ id: 'q1', task: 'typed before reload' }] },
		}));
	};

	it('the review is fetched and shown, and the restored turn stays queued, unsent', async () => {
		seed();
		changed = notes;
		await store.resumeThread('t9');
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'the review the server holds is shown').not.toBeNull();
		expect(runTasks, 'nothing sent past it').toEqual([]);
		expect(store.getMessages().find((m) => m.content === 'typed before reload')?.queued, 'the turn stays queued').toBe(true);
	});

	it('a re-send due in the thread left behind neither sends there nor stops the restored turn', async () => {
		seed();
		await store.sendMessage('first');
		await settle();
		store.getMessages().push({ role: 'user', content: 'sent while offline', failed: true });
		listeners.online!();
		await settle();
		expect(store.getMessages().find((m) => m.content === 'sent while offline')?.queued, 'positive control: the re-send is due').toBe(true);
		await store.resumeThread('t9');
		await settle();
		await wait(700); // past both delays
		await settle();
		expect(runTasks, 'the restored turn goes, once, and the re-send of the other thread does not').toEqual(['first', 'typed before reload']);
	});

	it('a drain due before the thread was left and opened again does not go past its review', async () => {
		const release = await queueBehindRun(); // in t1; a queued turn is saved with the thread
		release();
		await settle(); // the run ended: its drain is due in 100 ms
		await store.resumeThread('t9');
		// Back to the first thread; the server holds a review there, and the opening is slow.
		changed = notes;
		holdReopen.set('t1', new Promise<void>(() => {}));
		void store.resumeThread('t1');
		await settle();
		expect(store.getQueueLength(), 'positive control: the queue came back with the thread').toBe(1);
		await wait(200); // past the drain delay, before the review could be asked for
		await settle();
		expect(runTasks, 'the earlier drain does not send past the review').toEqual(['edit the notes']);
	});

	it('the review a thread asked for, answered after another thread opened, shows no card there and holds nothing there', async () => {
		// The first thread's run ends with a review, and its fetch is slow.
		changed = notes; // the run says so (changeset_ready)
		changedIn.set('t1', notes);
		let answerT1!: () => void;
		holdChangesetIn.set('t1', new Promise<void>((r) => { answerT1 = r; }));
		await store.sendMessage('edit the notes');
		await settle();
		expect(changesetGets, 'positive control: the first thread asked for its review').toBeGreaterThan(0);
		// Another thread opens; it holds no review.
		changedIn.set('t9', []);
		await store.resumeThread('t9');
		await settle();
		answerT1();
		await settle();
		expect(store.getPendingChangeset(), 'the first thread\'s review is not shown in the other one').toBeNull();
		await store.sendMessage('in the other thread');
		await settle();
		expect(runTasks, 'a message typed there is sent, not held by the other thread\'s review').toEqual(['edit the notes', 'in the other thread']);
	});

	it('a message the open review holds, refused after another thread opened, waits in its thread on the way back, not sent', async () => {
		let refuse!: () => void;
		refuseNextRunForReview = new Promise<void>((r) => { refuse = r; });
		void store.sendMessage('held by the review');
		await settle();
		expect(store.getMessages().find((m) => m.content === 'held by the review'), 'positive control: the message is on screen').toBeDefined();
		await store.resumeThread('t9');
		await settle();
		refuse(); // the server answers: the review of the last run holds it
		await settle();
		changedIn.set('t1', notes); // and that review is still open on the way back
		await store.resumeThread('t1');
		await settle();
		const back = store.getMessages().find((m) => m.content === 'held by the review');
		expect(back, 'the message is still there').toBeDefined();
		expect(back?.queued, 'it waits').toBe(true);
		expect(store.getPendingChangeset(), 'behind the review that holds it').not.toBeNull();
		expect(runTasks, 'nothing sent past the review').toEqual([]);
	});

	it('a message the open review holds, refused after another thread opened, waits there too when the thread had a saved copy from before it', async () => {
		await store.resumeThread('t1'); // the thread was open before: it has a saved copy, without the message
		await settle();
		let refuse!: () => void;
		refuseNextRunForReview = new Promise<void>((r) => { refuse = r; });
		void store.sendMessage('held by the review');
		await settle();
		await store.resumeThread('t9');
		await settle();
		refuse();
		await settle();
		const savedT1 = (JSON.parse(saved.get('lynox-chat') ?? '{}') as { threads?: Record<string, Array<{ content: string; queued?: boolean }>> }).threads?.t1;
		expect(savedT1, 'positive control: the saved copy is there').toBeDefined();
		changedIn.set('t1', notes);
		await store.resumeThread('t1');
		await settle();
		const back = store.getMessages().find((m) => m.content === 'held by the review');
		expect(back?.queued, 'it waits').toBe(true);
		expect(runTasks, 'nothing sent past the review').toEqual([]);
	});

	it('a message with a context the open review holds, refused after another thread opened, waits in its thread\'s saved queue with that context', async () => {
		const ctx = { kind: 'approval' as const, id: 'apr-1' };
		let refuse!: () => void;
		refuseNextRunForReview = new Promise<void>((r) => { refuse = r; });
		void store.sendMessage('held by the review', undefined, undefined, { context: ctx });
		await settle();
		await store.resumeThread('t9');
		await settle();
		expect(store.getSessionId(), 'positive control: the other thread is on screen').toBe('t9');
		refuse(); // held while another thread is open: the saved copy of t1 takes it
		await settle();
		const root = JSON.parse(saved.get('lynox-chat') ?? '{}') as {
			threads?: Record<string, Array<{ content: string; queued?: boolean; context?: unknown; turnKey?: string }>>;
			queues?: Record<string, Array<{ task: string; context?: unknown; turnKey?: string }>>;
		};
		const heldMsg = root.threads?.t1?.find((m) => m.content === 'held by the review');
		expect(heldMsg?.queued, 'positive control: it waits in the saved copy').toBe(true);
		expect(heldMsg?.turnKey, 'positive control: the message keeps its key').toBeTypeOf('string');
		expect(root.queues?.t1?.map((q) => [q.task, q.context, q.turnKey]), 'the saved queue entry carries the context, with the message\'s key').toEqual([['held by the review', ctx, heldMsg?.turnKey]]);
		expect(root.queues?.t9 ?? [], 'nothing waits in the thread on screen').toEqual([]);
		expect(store.getQueueLength(), 'nor in its live queue').toBe(0);
	});

	it('the review of a run, answered after its thread was opened again, shows its card there', async () => {
		changed = notes; // the run ends with a review (changeset_ready)
		changedIn.set('t1', notes);
		let answer!: () => void;
		holdChangesetIn.set('t1', new Promise<void>((r) => { answer = r; }));
		await store.sendMessage('edit the notes');
		await settle();
		expect(changesetGets, 'positive control: the thread asked for its review').toBeGreaterThan(0);
		expect(store.getQueueLength(), 'nothing queued: the opening does not ask itself').toBe(0);
		await store.resumeThread(store.getSessionId()!); // the same thread, opened again
		await settle();
		answer();
		await settle();
		expect(store.getPendingChangeset(), 'the card shows in the opening').not.toBeNull();
	});

	it('a message with a file the open review holds, refused after another thread opened, is back failed, not held', async () => {
		let refuse!: () => void;
		refuseNextRunForReview = new Promise<void>((r) => { refuse = r; });
		void store.sendMessage('held with a file', [{ name: 'a.txt', type: 'text/plain', data: 'YQ==' }]);
		await settle();
		expect(store.getMessages().find((m) => m.content.includes('held with a file')), 'positive control: the message is on screen').toBeDefined();
		await store.resumeThread('t9');
		await settle();
		refuse();
		await settle();
		changedIn.set('t1', notes);
		await store.resumeThread('t1');
		await settle();
		const back = store.getMessages().filter((m) => m.content.includes('held with a file'));
		expect(back, 'one bubble').toHaveLength(1);
		expect(back[0]?.failed, 'failed: its file cannot be sent again').toBe(true);
		expect(back[0]?.held, 'not held: a tap would send it without its file').toBeFalsy();
		expect(back[0]?.queued, 'not waiting either').toBeFalsy();
		expect(runTasks, 'nothing sent past the review').toEqual([]);
	});

	it('a message the open review holds, refused after its thread was opened again, waits there, not sent', async () => {
		let refuse!: () => void;
		refuseNextRunForReview = new Promise<void>((r) => { refuse = r; });
		void store.sendMessage('held by the review');
		await settle();
		const sid = store.getSessionId();
		expect(sid, 'positive control: the message went to a thread').not.toBeNull();
		changedIn.set(sid!, notes);
		await store.resumeThread(sid!); // the same thread, opened again before the answer
		await settle();
		refuse();
		await settle();
		const back = store.getMessages().find((m) => m.content === 'held by the review');
		expect(back?.queued, 'it waits in the thread on screen').toBe(true);
		expect(store.getPendingChangeset(), 'behind the review that holds it').not.toBeNull();
		expect(runTasks, 'nothing sent past the review').toEqual([]);
	});

	it('an answer to a review that arrives after another thread opened clears neither its review nor sends its turn', async () => {
		const release = await queueBehindRun(); // t1 leaves a review open
		changed = notes;
		release();
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'positive control: t1 shows its review').not.toBeNull();
		let answered!: () => void;
		holdReview = new Promise<void>((r) => { answered = r; });
		void store.submitChangesetReview('accept'); // the answer is on its way
		await settle();
		seed(); // t9 has a turn queued, and the server holds a review there too
		await store.resumeThread('t9');
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'positive control: t9 shows its own review').not.toBeNull();
		answered();
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 't9\'s review stays shown').not.toBeNull();
		expect(runTasks, 'nothing sent past it').toEqual(['edit the notes']);
	});

	it('an accepted answer that arrives before the thread opened since asked for its review sends nothing there', async () => {
		const release = await queueBehindRun();
		changed = notes;
		release();
		await settle();
		await wait(200);
		await settle();
		expect(store.getPendingChangeset(), 'positive control: t1 shows its review').not.toBeNull();
		let answered!: () => void;
		holdReview = new Promise<void>((r) => { answered = r; });
		void store.submitChangesetReview('accept');
		await settle();
		seed();
		holdReopen.set('t9', new Promise<void>(() => {})); // t9 has not asked for its review yet
		void store.resumeThread('t9');
		await settle();
		expect(store.getQueueLength(), 'positive control: t9\'s queue is back').toBe(1);
		answered();
		await settle();
		await wait(200);
		await settle();
		expect(runTasks, 'nothing sent in t9').toEqual(['edit the notes']);
	});

	it('a refused answer that arrives after another thread opened asks nothing and sends nothing there', async () => {
		const release = await queueBehindRun();
		changed = notes;
		release();
		await settle();
		await wait(200);
		await settle();
		let answered!: () => void;
		holdReview = new Promise<void>((r) => { answered = r; });
		reviewStatus = 409;
		void store.submitChangesetReview('accept');
		await settle();
		seed();
		changed = []; // no review in t9
		holdReopen.set('t9', new Promise<void>(() => {})); // t9 has not asked for its review yet
		void store.resumeThread('t9');
		await settle();
		const asked = changesetGets;
		answered();
		await settle();
		await wait(200);
		await settle();
		expect(changesetGets, 'no review fetched for the thread it did not answer').toBe(asked);
		expect(runTasks, 'nothing sent in t9').toEqual(['edit the notes']);
	});

	it('a re-attached run that ends after another thread opened does not drain that thread\'s queue', async () => {
		liveRunIn = 't1';
		changed = notes;
		let answer!: () => void;
		holdChangeset = new Promise<void>((r) => { answer = r; }); // t1's fetch after its re-attach waits
		await store.resumeThread('t1');
		await settle();
		seed(); // t9 has a turn queued, and its opening is slow
		holdReopen.set('t9', new Promise<void>(() => {}));
		void store.resumeThread('t9');
		await settle();
		expect(store.getQueueLength(), 'positive control: t9\'s queue is back').toBe(1);
		changed = [];
		answer(); // t1's re-attach ends now
		await settle();
		await wait(200);
		await settle();
		expect(runTasks, 'nothing sent in t9 before it asked for its review').toEqual([]);
	});

	it('a run that ends after another thread opened does not drain that thread\'s queue', async () => {
		let release!: () => void;
		holdFirstRun = new Promise<void>((r) => { release = r; });
		void store.sendMessage('edit the notes'); // t1's run streams on
		await settle();
		seed(); // t9 has a turn queued; its review cannot be read, so its opening keeps the turn waiting
		changesetFails = true;
		await store.resumeThread('t9');
		await settle();
		await wait(200);
		await settle();
		expect(store.getQueueLength(), 'positive control: t9\'s turn waits').toBe(1);
		expect(runTasks, 'positive control: the opening sent nothing').toEqual(['edit the notes']);
		release(); // t1's run ends now
		await settle();
		await wait(200);
		await settle();
		expect(runTasks, 'the turn t9 keeps waiting is not sent').toEqual(['edit the notes']);
		expect(store.getMessages().find((m) => m.content === 'typed before reload')?.queued).toBe(true);
	});

	it('a run that ends after its thread was opened again does not send the turn that opening keeps waiting', async () => {
		const release = await queueBehindRun(); // t1's run streams on, a turn queued behind it
		changesetFails = true; // the review cannot be read, so the opening keeps the turn waiting
		await store.resumeThread('t1');
		await settle();
		await wait(200);
		await settle();
		expect(store.getQueueLength(), 'positive control: the turn waits').toBe(1);
		expect(runTasks, 'positive control: the opening sent nothing').toEqual(['edit the notes']);
		release(); // the run from before the opening ends now
		await settle();
		await wait(200);
		await settle();
		expect(runTasks, 'the waiting turn is not sent').toEqual(['edit the notes']);
	});

	it('a run that ends after a new chat was started does not drain the new chat\'s queue', async () => {
		let release!: () => void;
		holdFirstRun = new Promise<void>((r) => { release = r; });
		void store.sendMessage('edit the notes'); // t1's run streams on
		await settle();
		store.newChat();
		holdLaterRuns = new Promise<void>(() => {}); // the new chat's run streams on
		void store.sendMessage('in the new chat');
		await settle();
		await store.sendMessage('queued in the new chat');
		expect(store.getQueueLength(), 'positive control: the new chat has a turn queued').toBe(1);
		release(); // t1's run ends now
		await settle();
		await wait(200);
		await settle();
		expect(runTasks, 'the queued turn waits for the new chat\'s own run').toEqual(['edit the notes', 'in the new chat']);
	});

	it('a run that ends after a new chat was started leaves the new chat\'s run streaming, and a message typed there waits behind it', async () => {
		let release!: () => void;
		holdFirstRun = new Promise<void>((r) => { release = r; });
		void store.sendMessage('edit the notes'); // t1's run streams on
		await settle();
		store.newChat();
		holdLaterRuns = new Promise<void>(() => {}); // the new chat's run streams on
		void store.sendMessage('in the new chat');
		await settle();
		expect(store.getIsStreaming(), 'positive control: the new chat\'s run streams').toBe(true);
		release(); // t1's run ends now
		await settle();
		expect(store.getIsStreaming(), 'the new chat\'s run still streams').toBe(true);
		await store.sendMessage('typed in the new chat');
		expect(store.getMessages().find((m) => m.content === 'typed in the new chat')?.queued, 'the message waits behind that run').toBe(true);
		expect(runTasks, 'and is not sent past it').toEqual(['edit the notes', 'in the new chat']);
	});

	describe('a turn queued behind a run, when its thread is opened again and the run had ended by the re-attach', () => {
		const reopenWhileRunning = async (stream: 'gone'): Promise<() => void> => {
			const release = await queueBehindRun(); // t1's run streams on, a turn queued behind it
			liveRunIn = 't1';
			liveStream = stream;
			liveTranscript = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `turn ${i}` }));
			await store.resumeThread('t1');
			await settle();
			await wait(200);
			await settle();
			expect(liveStreamGets, 'positive control: the opening re-attached to the live run').toBe(1);
			return release;
		};

		it('the queued turn is sent when the run had ended by then and no review holds it', async () => {
			const release = await reopenWhileRunning('gone');
			release(); // the run from before the opening ends: it drains nothing here
			await settle();
			await wait(200);
			await settle();
			expect(runTasks, 'the turn goes once').toEqual(['edit the notes', 'then this']);
		});

		it('the queued turn is not sent when the review cannot be read', async () => {
			changesetFails = true;
			const release = await reopenWhileRunning('gone');
			release();
			await settle();
			await wait(200);
			await settle();
			expect(store.getQueueLength(), 'the turn still waits').toBe(1);
			expect(runTasks, 'nothing sent past a review the chat could not read').toEqual(['edit the notes']);
		});

		it('the queued turn is not sent while a review is open', async () => {
			changed = notes;
			const release = await reopenWhileRunning('gone');
			release();
			await settle();
			await wait(200);
			await settle();
			expect(store.getPendingChangeset(), 'positive control: the review is shown').not.toBeNull();
			expect(runTasks, 'nothing sent past it').toEqual(['edit the notes']);
		});
	});

	describe('a turn queued behind a run, when its thread is opened again and the re-attach lets go before the run ends', () => {
		const reopenAndLose = async (stream: 'aborted' | 'unreachable' | 'refused', context?: { kind: 'approval'; id: string }): Promise<void> => {
			const release = await queueBehindRun(context); // t1's run streams on, a turn queued behind it
			liveRunIn = 't1';
			liveStream = stream;
			liveRunActive = true; // the server still runs it
			liveTranscript = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `turn ${i}` }));
			await store.resumeThread('t1');
			await settle();
			expect(liveStreamGets, 'positive control: the opening tried to re-attach').toBe(1);
			release(); // the stream of the run from before the opening ends here; it drains nothing
			await settle();
			await wait(2300); // past one ask of the registry
			await settle();
		};

		for (const stream of ['aborted', 'unreachable', 'refused'] as const) {
			it(`${stream}: the queued turn waits while the run runs, and goes once it ended and no review holds it`, async () => {
				await reopenAndLose(stream);
				expect(runTasks, 'nothing sent while the server still runs the run').toEqual(['edit the notes']);
				expect(store.getQueueLength(), 'the turn still waits').toBe(1);
				liveRunActive = false; // the run ends on the server
				await wait(2300);
				await settle();
				await wait(200);
				await settle();
				expect(runTasks, 'the turn goes once, after the run\'s end').toEqual(['edit the notes', 'then this']);
			});
		}

		it('a run a restart left interrupted counts as ended: the queued turn goes', async () => {
			await reopenAndLose('aborted');
			expect(runTasks, 'positive control: nothing sent while it runs').toEqual(['edit the notes']);
			liveRunStatus = 'interrupted'; // still listed, no longer running
			await wait(2300);
			await settle();
			await wait(200);
			await settle();
			expect(runTasks, 'the turn goes').toEqual(['edit the notes', 'then this']);
		});

		it('a run still going after six minutes: the wait stops, and the queued turn is failed for a tap, not sent', async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true }); // real time runs on; the six minutes are jumped
			await reopenAndLose('aborted');
			expect(store.getQueueLength(), 'positive control: the turn waits').toBe(1);
			await vi.advanceTimersByTimeAsync(6 * 60_000 + 10_000);
			await settle();
			expect(activeGets, 'positive control: the registry was asked up to the cap').toBeGreaterThanOrEqual(180);
			const bubbles = store.getMessages().filter((m) => m.content === 'then this');
			expect(bubbles, 'one bubble for the turn').toHaveLength(1);
			const turn = bubbles[0];
			expect(turn?.failed, 'failed, for a tap to send again').toBe(true);
			expect(turn?.queued, 'no longer shown waiting').toBeFalsy();
			expect(store.getQueueLength(), 'nothing left in the queue').toBe(0);
			const asked = activeGets;
			await vi.advanceTimersByTimeAsync(60_000);
			await settle();
			expect(activeGets, 'the registry is asked no more').toBe(asked);
			liveRunActive = false; // the run ends after all
			await vi.advanceTimersByTimeAsync(10_000);
			await settle();
			expect(runTasks, 'nothing sent on its own').toEqual(['edit the notes']);
		});

		it('a run still going after six minutes: a queued turn whose bubble was taken off the list comes back failed, with the context it was opened with', async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			const ctx = { kind: 'approval' as const, id: 'apr-1' };
			await reopenAndLose('aborted', ctx);
			expect(store.getQueueLength(), 'positive control: the turn waits').toBe(1);
			// Made by hand: the waiting bubble is gone from the screen while its turn still waits.
			const messages = store.getMessages();
			const i = messages.findIndex((m) => m.content === 'then this');
			expect(i, 'positive control: the bubble was shown').toBeGreaterThanOrEqual(0);
			messages.splice(i, 1);
			await vi.advanceTimersByTimeAsync(6 * 60_000 + 10_000);
			await settle();
			const back = store.getMessages().filter((m) => m.content === 'then this');
			expect(back.map((m) => [m.failed, m.context]), 'back, failed for a tap, with its context').toEqual([[true, ctx]]);
		});

		it('a run that ends within the six minutes: the queued turn goes as before (control)', async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			await reopenAndLose('aborted');
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			await settle();
			expect(runTasks, 'positive control: nothing sent while it runs').toEqual(['edit the notes']);
			liveRunActive = false;
			await vi.advanceTimersByTimeAsync(5_000);
			await settle();
			await vi.advanceTimersByTimeAsync(500);
			await settle();
			expect(runTasks, 'the turn goes once').toEqual(['edit the notes', 'then this']);
		});

		it('a second re-attach that also lets go while the wait runs starts no second wait', async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			await reopenAndLose('unreachable');
			const gets = liveStreamGets;
			liveRunIn = 't1'; // the server still lists the run for the thread
			await store.reconcileThread(); // the chat view mounts again and re-attaches to the same run
			await settle();
			expect(liveStreamGets, 'positive control: it tried to re-attach again').toBeGreaterThan(gets);
			const asked = activeGets;
			await vi.advanceTimersByTimeAsync(20_000);
			await settle();
			expect(activeGets - asked, 'one wait: an ask every two seconds, not two').toBeLessThanOrEqual(11);
		});

		for (const stream of ['aborted', 'unreachable', 'refused'] as const) {
			it(`${stream}: the queued turn is not sent after the run's end while a review is open`, async () => {
				await reopenAndLose(stream);
				changed = notes;
				liveRunActive = false;
				await wait(2300);
				await settle();
				await wait(200);
				await settle();
				expect(store.getPendingChangeset(), 'positive control: the review is shown').not.toBeNull();
				expect(runTasks, 'nothing sent past it').toEqual(['edit the notes']);
				expect(store.getQueueLength(), 'the turn still waits').toBe(1);
			});
		}
	});

	describe('a turn queued behind a run whose own stream drops, when the re-attach lets go before the run ends', () => {
		const dropAndLose = async (stream: 'aborted' | 'unreachable' | 'refused'): Promise<void> => {
			const release = await queueBehindRun(); // t1's run streams on, a turn queued behind it
			dropFirstRun = true;
			liveStream = stream;
			liveRunActive = true; // the server still runs it
			release(); // the run's own stream drops here, without its end
			await settle();
			expect(liveStreamGets, 'positive control: the run tried to re-attach').toBe(1);
			await wait(2300); // past one ask of the registry
			await settle();
		};

		for (const stream of ['aborted', 'unreachable', 'refused'] as const) {
			it(`${stream}: the queued turn waits while the run runs, and goes once it ended and no review holds it`, async () => {
				await dropAndLose(stream);
				expect(runTasks, 'nothing sent while the server still runs the run').toEqual(['edit the notes']);
				expect(store.getQueueLength(), 'the turn still waits').toBe(1);
				liveRunActive = false; // the run ends on the server
				await wait(2300);
				await settle();
				await wait(200);
				await settle();
				expect(runTasks, 'the turn goes once, after the run\'s end').toEqual(['edit the notes', 'then this']);
			});

			it(`${stream}: the queued turn is not sent after the run's end while a review is open`, async () => {
				await dropAndLose(stream);
				changed = notes;
				liveRunActive = false;
				await wait(2300);
				await settle();
				await wait(200);
				await settle();
				expect(store.getPendingChangeset(), 'positive control: the review is shown').not.toBeNull();
				expect(runTasks, 'nothing sent past it').toEqual(['edit the notes']);
				expect(store.getQueueLength(), 'the turn still waits').toBe(1);
			});
		}
	});

	it('with no review the restored turn is sent (control)', async () => {
		seed();
		await store.resumeThread('t9');
		await settle();
		await wait(200);
		await settle();
		expect(runTasks).toEqual(['typed before reload']);
	});
});

describe('the re-send after a reconnect waits for a review that opened before it starts', () => {
	it('a review that opens in the re-send delay holds the re-sent turn', async () => {
		store.getMessages().push({ role: 'user', content: 'sent while offline', failed: true });
		expect(listeners.online, 'positive control: the store listens for online').toBeTypeOf('function');
		listeners.online!();
		await settle();
		expect(store.getMessages().find((m) => m.content === 'sent while offline')?.queued, 'positive control: queued for the re-send').toBe(true);
		// Within the re-send delay a run leaves a review open.
		changed = notes;
		await store.sendMessage('edit the notes');
		await settle();
		expect(store.getPendingChangeset(), 'positive control: the review is open').not.toBeNull();
		await wait(700); // past the re-send delay
		await settle();
		expect(runTasks, 'nothing re-sent past the review').toEqual(['edit the notes']);
	});

	it('with no review the re-sent turn goes after the delay (control)', async () => {
		store.getMessages().push({ role: 'user', content: 'sent while offline', failed: true });
		listeners.online!();
		await settle();
		await wait(700);
		await settle();
		expect(runTasks).toEqual(['sent while offline']);
	});
});
