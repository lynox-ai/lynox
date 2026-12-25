// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { t } from '../i18n.svelte.js';

// A turn whose run request finds its session gone (404) opens the session again for its own
// thread and sends once more. That happens only while the turn's thread is still the open one: a
// new chat or another thread opened in the meantime keeps its own session, gets nothing of the
// old thread's run, and the turn ends as one that did not run.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

function sseStream(): { body: ReadableStream<Uint8Array>; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return { body, close: () => ctrl.close() };
}

let store: Store;
/** Each request, with the thread a session request names (undefined for a new chat). */
let calls: Array<{ url: string; threadId?: string }>;

/** Every request goes to `route` first; a session request opens the thread it names, else t1. */
function serve(route: (url: string, n: number) => Response | Promise<Response> | undefined): void {
	const seen: Record<string, number> = {};
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const asked = url.endsWith('/sessions') && typeof init?.body === 'string'
			? (JSON.parse(init.body) as { threadId?: string }).threadId
			: undefined;
		calls.push({ url, ...(asked !== undefined ? { threadId: asked } : {}) });
		const key = url.replace(/^.*\/api/, '');
		seen[key] = (seen[key] ?? 0) + 1;
		const r = await route(url, seen[key]!);
		if (r) return r;
		if (url.endsWith('/sessions')) return json({ sessionId: asked ?? 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		return json({ messages: [], activeRun: null });
	}));
}

/** Back in thread t1: its message is there, failed, and not marked as possibly run. */
async function expectFailedInT1(): Promise<void> {
	await store.resumeThread('t1');
	await settle();
	const msg = store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
	expect(msg?.failed, 'failed in its thread').toBe(true);
	expect(msg?.sendUnconfirmed, 'the server answered: it did not run').toBeFalsy();
}

const runPosts = (): string[] => calls.filter((c) => c.url.endsWith('/run')).map((c) => c.url);
const resumes = (): Array<string | undefined> => calls.filter((c) => c.url.endsWith('/sessions')).map((c) => c.threadId);

/** A promise held open until the test lets it go. */
function held<T>(): { promise: Promise<T>; release: (v: T) => void } {
	let release!: (v: T) => void;
	const promise = new Promise<T>((r) => { release = r; });
	return { promise, release };
}

beforeEach(async () => {
	const data = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => { data.set(k, v); },
		removeItem: (k: string) => { data.delete(k); },
	});
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	calls = [];
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a run request that finds its session gone (404)', () => {
	it('control: in its own thread, the session is opened again for that thread and the run sent once more', async () => {
		const s = sseStream();
		serve((url, n) => (url.endsWith('/run') ? (n === 1 ? json({ error: 'no session' }, 404) : new Response(s.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) : undefined));
		void store.sendMessage('go');
		await settle();
		expect(resumes()).toEqual([undefined, 't1']);
		expect(runPosts()).toEqual([expect.stringMatching(/\/sessions\/t1\/run$/), expect.stringMatching(/\/sessions\/t1\/run$/)]);
		expect(store.getSessionId()).toBe('t1');
		s.close();
		await settle();
	});

	it('answered after a new chat was opened: the old thread is asked for, its session is not taken, the new chat keeps none', async () => {
		// Asking is how a deleted thread is learned of (410); what the server opens is not taken.
		const answer = held<Response>();
		serve((url) => (url.endsWith('/run') ? answer.promise : undefined));
		void store.sendMessage('go');
		await settle();
		store.newChat();
		answer.release(json({ error: 'no session' }, 404));
		await settle();
		expect(store.getSessionId(), 'the new chat is not bound to the old thread').toBeNull();
		expect(resumes(), 'the old thread is asked for').toEqual([undefined, 't1']);
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		expect(store.getMessages(), 'the new chat shows nothing of the old turn').toEqual([]);
		expect(store.getChatError(), 'no error in the new chat').toBeNull();
		await expectFailedInT1();
	});

	it('when a new chat is opened while the session is being opened again: the new chat keeps none, nothing is sent', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		expect(resumes()).toEqual([undefined, 't1']);
		store.newChat();
		reopened.release(json({ sessionId: 't1' }));
		await settle();
		expect(store.getSessionId(), 'the new chat is not bound to the old thread').toBeNull();
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		expect(store.getMessages()).toEqual([]);
		expect(store.getChatError(), 'no error in the new chat').toBeNull();
		await expectFailedInT1();
	});

	it('when another thread is opened while the session is being opened again: that thread keeps its session, its list and no error', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			if (url.includes('/threads/t2/messages')) return json({ messages: [{ role: 'user', content: 'other' }, { role: 'assistant', content: '' }], activeRun: null });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		reopened.release(json({ sessionId: 't1' }));
		await settle();
		expect(store.getSessionId()).toBe('t2');
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		expect(store.getMessages().map((m) => [m.role, m.content, m.failed === true])).toEqual([['user', 'other', false], ['assistant', '', false]]);
		expect(store.getChatError()).toBeNull();
		await expectFailedInT1();
	});

	it('when its own thread is opened again meanwhile: nothing is sent into the new opening', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t1');
		await settle();
		reopened.release(json({ sessionId: 't1' }));
		await settle();
		expect(store.getSessionId()).toBe('t1');
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		expect(store.getIsStreaming()).toBe(false);
	});

	it('when the user stops while the first send is out: on its 404 no session is opened again and nothing is sent', async () => {
		const answer = held<Response>();
		serve((url) => {
			if (url.endsWith('/run')) return answer.promise;
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(json({ error: 'no session' }, 404));
		await settle();
		expect(resumes(), 'no session request after the stop').toEqual([undefined]);
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		const msg = store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
		expect(msg?.stoppedByUser, 'marked as stopped').toBe(true);
		expect(store.getMessages().some((m) => m.role === 'assistant' && !m.content), 'empty answer removed').toBe(false);
		expect(store.getIsStreaming()).toBe(false);
	});

	it('when the user stops while the session is being opened again: nothing is sent once it is open', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		reopened.release(json({ sessionId: 't1' }));
		await settle();
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		const msg = store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
		expect(msg?.stoppedByUser, 'marked as stopped').toBe(true);
		expect(store.getIsStreaming()).toBe(false);
	});

	it('when the stop request itself fails: the turn still ends, stopped, and is saved so', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			if (url.endsWith('/abort')) throw new TypeError('Failed to fetch');
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		expect(await store.abortRun(), 'the stop request failed').toBe(false);
		// The failed stop leaves the turn running on screen; only the turn's own end can stop it.
		expect(store.getIsStreaming()).toBe(true);
		reopened.release(json({ sessionId: 't1' }));
		await settle();
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		expect(store.getIsStreaming(), 'the turn ended itself').toBe(false);
		const msg = store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
		expect(msg?.stoppedByUser, 'marked as stopped').toBe(true);
		expect(store.getMessages().some((m) => m.role === 'assistant' && !m.content), 'empty answer removed').toBe(false);
		// Saved after the debounce, with the mark.
		await new Promise((r) => setTimeout(r, 600));
		const saved = JSON.parse(localStorage.getItem('lynox-chat') ?? '{}') as { threads?: Record<string, Array<{ content: string; stoppedByUser?: boolean }>> };
		expect(saved.threads?.['t1']?.find((m) => m.content === 'go')?.stoppedByUser, 'saved as stopped').toBe(true);
	});

	it('when the user stops and the new session request then fails: the turn ends stopped, with no error and nothing sent', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise.then(() => { throw new TypeError('Failed to fetch'); });
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		reopened.release(json({}));
		await settle();
		const msg = store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
		expect(msg?.stoppedByUser, 'marked as stopped').toBe(true);
		expect(store.getChatError(), 'a stop is not told as an error').toBeNull();
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		expect(store.getIsStreaming()).toBe(false);
	});

	it('when the user stops and then opens another thread: the turn is saved stopped in its own thread', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		await store.resumeThread('t2');
		await settle();
		reopened.release(json({ sessionId: 't1' }));
		await settle();
		expect(store.getSessionId()).toBe('t2');
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
		const saved = JSON.parse(localStorage.getItem('lynox-chat') ?? '{}') as { threads?: Record<string, Array<{ content: string; stoppedByUser?: boolean; failed?: boolean }>> };
		const own = saved.threads?.['t1']?.find((m) => m.content === 'go');
		expect(own?.failed, 'saved failed in its thread').toBe(true);
		expect(own?.stoppedByUser, 'saved as stopped in its thread').toBe(true);
	});

	it('when the user stops and the turn then ends by a throw: a message queued behind it waits, it is not sent', async () => {
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise.then(() => { throw new TypeError('Failed to fetch'); });
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		void store.sendMessage('next');
		await settle();
		expect(store.getMessages().find((m) => m.content === 'next')?.queued, 'queued behind the turn').toBe(true);
		await store.abortRun();
		reopened.release(json({}));
		await settle();
		await new Promise((r) => setTimeout(r, 300));
		await settle();
		expect(runPosts(), 'the queued message is not sent').toHaveLength(1);
		expect(store.getMessages().find((m) => m.content === 'next')?.queued, 'still waiting').toBe(true);
	});

	it('when the user stops while the first send is out and that send then fails: the turn ends stopped, with no error', async () => {
		const answer = held<Response>();
		serve((url) => {
			if (url.endsWith('/run')) return answer.promise.then(() => { throw new TypeError('Failed to fetch'); });
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(json({}));
		await settle();
		const msg = store.getMessages().find((m) => m.role === 'user' && m.content === 'go');
		expect(msg?.stoppedByUser, 'marked as stopped').toBe(true);
		expect(store.getChatError(), 'a stop is not told as an error').toBeNull();
		expect(store.getIsStreaming()).toBe(false);
	});

	it('a later turn that fails is not taken for the stopped one: it gets its error and no stop mark', async () => {
		let failNext = false;
		const answer = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) {
				if (n === 1) return answer.promise.then(() => { throw new TypeError('Failed to fetch'); });
				if (failNext) throw new TypeError('Failed to fetch');
			}
			if (url.endsWith('/abort')) return json({ ok: true });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.abortRun();
		answer.release(json({}));
		await settle();
		failNext = true;
		void store.sendMessage('later');
		await settle();
		const later = store.getMessages().find((m) => m.role === 'user' && m.content === 'later');
		expect(later?.failed, 'failed').toBe(true);
		expect(later?.stoppedByUser, 'not marked as stopped').toBeFalsy();
		expect(store.getChatError(), 'its error is told').toBe(t('chat.error_connection'));
	});

	it('when the login ran out while another thread was opened: that thread\'s messages are left as they are, and the login is asked for', async () => {
		vi.stubGlobal('window', { addEventListener: () => {}, location: { pathname: '/app', search: '', href: '/app' } });
		const reopened = held<Response>();
		serve((url, n) => {
			if (url.endsWith('/run')) return json({ error: 'no session' }, 404);
			if (url.endsWith('/sessions') && n === 2) return reopened.promise;
			if (url.includes('/threads/t2/messages')) return json({ messages: [{ role: 'user', content: 'other' }, { role: 'assistant', content: '' }], activeRun: null });
			return undefined;
		});
		void store.sendMessage('go');
		await settle();
		await store.resumeThread('t2');
		await settle();
		reopened.release(json({ error: 'unauthorized' }, 401));
		await settle();
		expect(store.getMessages().map((m) => [m.role, m.content, m.failed === true])).toEqual([['user', 'other', false], ['assistant', '', false]]);
		expect(store.getChatError()).toBe(t('chat.error_session_expired'));
		expect(runPosts(), 'nothing sent again').toHaveLength(1);
	});
});
