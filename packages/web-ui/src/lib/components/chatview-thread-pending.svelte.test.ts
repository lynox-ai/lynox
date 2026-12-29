import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The line under the chat counts the facts from this conversation that wait for review. The
// server holds the count; a write queued during a live turn must reach the line in that turn,
// not only after a reload.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app') }) }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(), afterNavigate: vi.fn(), beforeNavigate: vi.fn(), onNavigate: vi.fn(), invalidate: vi.fn(), invalidateAll: vi.fn(),
}));
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string }) => {
		const el = document.createElement('div');
		el.className = 'md-probe';
		el.textContent = props.content;
		anchor.before(el);
	},
}));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let t: (key: string) => string;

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

/** A server for thread t1: `count()` answers the waiting-facts count (or a whole response), the
 *  run streams `run`. Every count request is counted in `asked`. */
let asked = 0;
function serve(run: { body: ReadableStream<Uint8Array> }, count: () => Promise<number | Response>): void {
	asked = 0;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.includes('/knowledge/queue/count?thread=t1')) {
			asked++;
			const answer = await count();
			return typeof answer === 'number' ? json({ pendingCount: answer }) : answer;
		}
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/sessions/t1/run')) return new Response(run.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/threads/t1')) return json({ thread: null });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
}

function queued(id: string): Record<string, unknown> {
	return { id, status: 'pending_review', kind: 'fact', subject: 'note', text: `note ${id}`, agent: 'lynox' };
}

function pendingLine(): string | undefined {
	const button = [...target.querySelectorAll('button')].find((b) => b.textContent === t('chat.knowledge.thread_pending_open'));
	return button?.parentElement?.querySelector('span')?.textContent?.trim();
}

const many = (n: number): string => t('chat.knowledge.thread_pending_many').replace('{count}', String(n));

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	t = (await import('../i18n.svelte.js')).t;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

async function mount(): Promise<void> {
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
}

describe('the waiting-facts line in a live turn', () => {
	it('counts two writes queued in one turn as 2 without a reload', async () => {
		const run = sseStream();
		let waiting = 0;
		serve(run, async () => waiting);
		await mount();
		const turn = store.sendMessage('remember two things');
		await settle();
		waiting = 1;
		run.send('knowledge_write', queued('k1'));
		await settle();
		waiting = 2;
		run.send('knowledge_write', queued('k2'));
		await settle();
		svelte.flushSync();
		expect(pendingLine()).toBe(many(2));
		run.send('done', { agent: 'lynox' });
		run.close();
		await turn; await settle();
		svelte.flushSync();
		expect(pendingLine()).toBe(many(2));
	});

	it('adds a write queued in this turn to the facts already waiting when the chat was opened', async () => {
		const run = sseStream();
		let waiting = 1;
		serve(run, async () => waiting);
		await store.resumeThread('t1');
		await settle();
		await mount();
		expect(pendingLine()).toBe(t('chat.knowledge.thread_pending_one'));
		const turn = store.sendMessage('remember one more');
		await settle();
		waiting = 2;
		run.send('knowledge_write', queued('k2'));
		await settle();
		svelte.flushSync();
		expect(pendingLine()).toBe(many(2));
		run.send('done', { agent: 'lynox' });
		run.close();
		await turn; await settle();
	});

	it('keeps the newer count when an older answer arrives after it', async () => {
		const run = sseStream();
		const answers: Array<(n: number) => void> = [];
		serve(run, () => new Promise<number>((resolve) => { answers.push(resolve); }));
		await mount();
		const turn = store.sendMessage('remember two things');
		await settle();
		run.send('knowledge_write', queued('k1'));
		await settle();
		run.send('knowledge_write', queued('k2'));
		await settle();
		const [first, second] = answers.slice(-2) as [(n: number) => void, (n: number) => void];
		expect(answers.length).toBeGreaterThanOrEqual(2);
		second(2);
		await settle();
		first(1);
		await settle();
		svelte.flushSync();
		expect(pendingLine()).toBe(many(2));
		run.send('done', { agent: 'lynox' });
		run.close();
		await turn; await settle();
	});

	it.each([
		['the request fails', (): Promise<number | Response> => Promise.reject(new TypeError('network down'))],
		['the server answers with an error', (): Promise<number | Response> => Promise.resolve(json({ error: 'unavailable' }, 503))],
	])('keeps the count it has when asking again during the turn fails: %s', async (_case, failing) => {
		const run = sseStream();
		let down = false;
		serve(run, () => (down ? failing() : Promise.resolve(1)));
		await store.resumeThread('t1');
		await settle();
		await mount();
		expect(pendingLine()).toBe(t('chat.knowledge.thread_pending_one'));
		const turn = store.sendMessage('remember one more');
		await settle();
		down = true;
		const before = asked;
		run.send('knowledge_write', queued('k2'));
		await settle();
		svelte.flushSync();
		expect(asked).toBe(before + 1);
		expect(pendingLine()).toBe(t('chat.knowledge.thread_pending_one'));
		run.send('done', { agent: 'lynox' });
		run.close();
		await turn; await settle();
	});

	it('drops a count that answers after the chat was left', async () => {
		const run = sseStream();
		const answers: Array<(n: number) => void> = [];
		serve(run, () => new Promise<number>((resolve) => { answers.push(resolve); }));
		await store.resumeThread('t1');
		await settle();
		expect(answers.length).toBe(1);
		store.newChat();
		await mount();
		answers[0]?.(1);
		await settle();
		svelte.flushSync();
		expect(pendingLine()).toBeUndefined();
		expect(store.getThreadPendingCount()).toBe(0);
	});
});
