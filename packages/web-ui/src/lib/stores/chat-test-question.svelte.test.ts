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

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	pending = { pending: false };
	active = { runs: [] };
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json(active);
		if (url.endsWith('/pending-prompt')) return json(pending);
		if (url.endsWith('/run')) {
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`)); c.close(); } });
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

	it('a card left from an earlier question goes when a test question is all that waits', async () => {
		pending = ORDINARY;
		await store.checkPendingPrompt();
		expect(store.getPendingPermission(), 'positive control: the card is open').not.toBeNull();
		pending = TEST_QUESTION;
		await store.checkPendingPrompt();
		expect(store.getPendingPermission()).toBeNull();
		expect(store.getPendingTestQuestion()?.who).toBe('helper@example.org');
	});

	it('the line goes with a new chat and with another thread', async () => {
		pending = TEST_QUESTION;
		await store.checkPendingPrompt();
		expect(store.getPendingTestQuestion(), 'positive control').not.toBeNull();
		store.newChat();
		expect(store.getPendingTestQuestion()).toBeNull();
		await store.checkPendingPrompt();
		pending = { pending: false };
		await store.resumeThread('t2');
		expect(store.getPendingTestQuestion()).toBeNull();
	});

	it('the owner\'s message is not held behind a member\'s test question', async () => {
		active = { runs: [{ runId: 'p-test', threadId: 't1', status: 'awaiting_input', attachable: false, testQuestionOf: 'helper@example.org' }] };
		pending = TEST_QUESTION;
		const runsBefore = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => String(c[0]).endsWith('/run')).length;
		await store.sendMessage('second');
		await settle();
		const runsAfter = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => String(c[0]).endsWith('/run')).length;
		expect(runsAfter - runsBefore).toBe(1);
		expect(store.getMessages().some((m) => m.content === 'second' && m.held === true)).toBe(false);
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
