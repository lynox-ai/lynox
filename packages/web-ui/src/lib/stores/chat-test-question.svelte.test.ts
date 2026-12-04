// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A question a member's test run by hand asks, as the owner's client is told of it (U-529): the
// engine sends only whom it waits for, and the store opens no card for it, so the owner has
// nothing to answer with. The nav learns the same from the list of active runs.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

const TEST_QUESTION = { pending: true, promptId: 'p-test', promptType: 'ask_user', testQuestionOf: 'helper@example.org', createdAt: '2026-12-04 08:00:00' };
const ORDINARY = { pending: true, promptId: 'p-own', promptType: 'ask_user', question: 'Which list, A or B?', options: ['A', 'B'] };

let store: Store;
let pending: unknown;
let active: unknown;
let stopPoll: (() => void) | null = null;
/** The pending-prompt route fails (500): the store learns nothing from it. */
let pendingFails = false;
/** Events the next run streams before its end. */
let runEvents: Array<[string, unknown]> = [];
/** When set, the next run stays open after its events until this resolves (a run's end closes its cards). */
let runOpenUntil: Promise<void> | null = null;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	pending = { pending: false };
	active = { runs: [] };
	pendingFails = false;
	runEvents = [];
	runOpenUntil = null;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json(active);
		if (url.endsWith('/pending-prompt')) return pendingFails ? json({}, 500) : json(pending);
		if (url.endsWith('/run')) {
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({ async start(c) { for (const [event, data] of runEvents) c.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); if (runOpenUntil !== null) await runOpenUntil; c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`)); c.close(); } });
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		return json({ messages: [], activeRun: null });
	}));
	await store.sendMessage('first');
	await settle();
});
afterEach(() => { stopPoll?.(); stopPoll = null; vi.unstubAllGlobals(); });

describe('a member\'s test question, as the owner\'s client is told of it', () => {
	it('opens no answer card, reports none, keeps whom it waits for, and clears once nothing waits', async () => {
		pending = TEST_QUESTION;
		const card = await store.checkPendingPrompt();
		expect(card, 'no card comes back: nothing waits for the owner').toBeNull();
		expect(store.getPendingTestQuestion()).toEqual({ promptId: 'p-test', who: 'helper@example.org' });
		expect(store.getPendingPermission()).toBeNull();
		expect(store.getPendingTabsPrompt()).toBeNull();
		expect(store.getPendingSecretPrompt()).toBeNull();
		expect(store.getPendingMailConnect()).toBeNull();
		pending = { pending: false };
		await store.checkPendingPrompt();
		expect(store.getPendingTestQuestion()).toBeNull();
	});

	it('control: an ordinary question opens its card and no test line', async () => {
		pending = ORDINARY;
		expect(await store.checkPendingPrompt()).toBe('question');
		expect(store.getPendingPermission()?.question).toBe('Which list, A or B?');
		expect(store.getPendingTestQuestion()).toBeNull();
	});

	it('a test line gives way to an ordinary question asked after it', async () => {
		pending = TEST_QUESTION;
		await store.checkPendingPrompt();
		pending = ORDINARY;
		await store.checkPendingPrompt();
		expect(store.getPendingTestQuestion()).toBeNull();
		expect(store.getPendingPermission()?.question).toBe('Which list, A or B?');
	});

	for (const [kind, earlier, read] of [
		['question', ORDINARY, () => store.getPendingPermission()],
		['tabs', { pending: true, promptId: 'p-tabs', promptType: 'ask_user', kind: 'tabs', questions: [{ question: 'Shop?' }] }, () => store.getPendingTabsPrompt()],
		['secret', { pending: true, promptId: 'p-sec', promptType: 'ask_secret', kind: 'secret', question: 'Token?', secretName: 'SHOP_TOKEN' }, () => store.getPendingSecretPrompt()],
		['mail', { pending: true, promptId: 'p-mail', promptType: 'connect_mail', kind: 'mail', question: 'Mail?', mailConnect: { id: 'a', displayName: 'Shop', address: 'shop@example.org', preset: 'custom', type: 'personal', imap: {}, smtp: {} } }, () => store.getPendingMailConnect()],
	] as const) {
		it(`a ${kind} card left from an earlier question goes when a test question is all that waits`, async () => {
			pending = earlier;
			await store.checkPendingPrompt();
			expect(read(), 'positive control: the card is open').not.toBeNull();
			pending = TEST_QUESTION;
			await store.checkPendingPrompt();
			expect(read()).toBeNull();
			expect(store.getPendingTestQuestion()?.who).toBe('helper@example.org');
		});
	}

	for (const [event, data, card] of [
		['prompt', { question: 'Which list?', options: ['A'], promptId: 'n1' }, () => store.getPendingPermission()],
		['prompt_tabs', { questions: [{ question: 'Shop?' }], promptId: 'n2' }, () => store.getPendingTabsPrompt()],
		['secret_prompt', { name: 'SHOP_TOKEN', prompt: 'Token?', promptId: 'n3' }, () => store.getPendingSecretPrompt()],
		['mail_connect_prompt', { promptId: 'n4', id: 'a', displayName: 'Shop', address: 'shop@example.org', preset: 'custom', type: 'personal', imap: {}, smtp: {} }, () => store.getPendingMailConnect()],
	] as const) {
		it(`a ${event} event of the chat's own run replaces the test line`, async () => {
			pending = TEST_QUESTION;
			await store.checkPendingPrompt();
			expect(store.getPendingTestQuestion(), 'positive control').not.toBeNull();
			runEvents = [[event, data]];
			let end!: () => void;
			runOpenUntil = new Promise<void>((r) => { end = r; });
			const sent = store.sendMessage('go');
			await settle();
			// While the run is open (its end closes its cards):
			expect(store.getPendingTestQuestion()).toBeNull();
			expect(card(), 'the new question\'s card is open in its place').not.toBeNull();
			end();
			await sent;
			await settle();
		});
	}

	it('the line goes with a new chat', async () => {
		pending = TEST_QUESTION;
		await store.checkPendingPrompt();
		expect(store.getPendingTestQuestion(), 'positive control').not.toBeNull();
		store.newChat();
		expect(store.getPendingTestQuestion()).toBeNull();
	});

	it('the line goes when another thread is opened, even if that thread\'s question cannot be asked', async () => {
		pending = TEST_QUESTION;
		await store.checkPendingPrompt();
		expect(store.getPendingTestQuestion(), 'positive control: the line is set in t1').not.toBeNull();
		// The other thread's pending-prompt fails, so only the switch itself can clear the line.
		pendingFails = true;
		await store.resumeThread('t2');
		await settle();
		expect(store.getPendingTestQuestion()).toBeNull();
	});

	const runPosts = (): number => (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => String(c[0]).endsWith('/run')).length;

	/** The nav's poll sees a question waiting in t1, as in the app (AppShell starts it). */
	async function pollSeesQuestion(): Promise<void> {
		const threads = await import('./threads.svelte.js');
		stopPoll = threads.startActiveRunsPoll(600_000);
		await settle();
		expect(threads.getRunStatus('t1'), 'positive control: the poll sees the question').toBe('awaiting_input');
	}

	it('the owner\'s message is not held behind a member\'s test question', async () => {
		active = { runs: [{ runId: 'p-test', threadId: 't1', status: 'awaiting_input', attachable: false, testQuestionOf: 'helper@example.org' }] };
		pending = TEST_QUESTION;
		await pollSeesQuestion();
		const before = runPosts();
		await store.sendMessage('second');
		await settle();
		expect(runPosts() - before).toBe(1);
		expect(store.getMessages().some((m) => m.content === 'second' && m.held === true)).toBe(false);
	});

	it('control: the owner\'s message is held behind a question that waits for the owner', async () => {
		active = { runs: [{ runId: 'p-own', threadId: 't1', status: 'awaiting_input', attachable: false }] };
		pending = ORDINARY;
		await pollSeesQuestion();
		const before = runPosts();
		await store.sendMessage('second');
		await settle();
		expect(runPosts() - before).toBe(0);
		expect(store.getMessages().some((m) => m.content === 'second' && m.held === true)).toBe(true);
	});

	it('the nav learns whom a thread\'s test question waits for, and an ordinary question names no one', async () => {
		active = { runs: [
			{ runId: 'p-test', threadId: 't1', status: 'awaiting_input', attachable: false, testQuestionOf: 'helper@example.org' },
			{ runId: 'p-own', threadId: 't2', status: 'awaiting_input', attachable: false },
		] };
		const threads = await import('./threads.svelte.js');
		stopPoll = threads.startActiveRunsPoll(600_000);
		await settle();
		expect([threads.getRunStatus('t1'), threads.getTestQuestionOf('t1')]).toEqual(['awaiting_input', 'helper@example.org']);
		expect([threads.getRunStatus('t2'), threads.getTestQuestionOf('t2')]).toEqual(['awaiting_input', undefined]);
	});
});
