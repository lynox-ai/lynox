import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// ChatView tells the renderer, per message, whether a document may show in a frame: only when the
// answer of the engine that delivered the message said so. A real turn goes through the chat
// store, then ChatView renders it.

// `svelte` resolves to its server entry under node, where `mount` throws; mount with the client entry.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
// Loaded after `vi.resetModules()` with the store and ChatView, so all three share one runtime.
let svelte: SvelteClient;

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app') }) }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(), afterNavigate: vi.fn(), beforeNavigate: vi.fn(), onNavigate: vi.fn(), invalidate: vi.fn(), invalidateAll: vi.fn(),
}));
// Each render records what ChatView told the renderer about frames, which is what these tests read.
const rendered = vi.hoisted(() => [] as Array<{ content: string; framesHeld: unknown; containedChat: unknown }>);
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string; framesHeld?: unknown; containedChat?: unknown }) => {
		rendered.push({ content: props.content, framesHeld: props.framesHeld, containedChat: props.containedChat });
		anchor.before(document.createElement('div'));
	},
}));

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

const PAGE = '```html\n<!DOCTYPE html><p>page</p>\n```';

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	target = document.createElement('div');
	document.body.appendChild(target);
	rendered.length = 0;
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

/** Runs a turn whose answer holds a page, ending with `done` carrying `frames` (or not), then
 *  renders ChatView and returns what the answer was rendered with. */
async function answerRenderedWith(frames: unknown): Promise<{ framesHeld: unknown; containedChat: unknown }> {
	const run = sseStream();
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/sessions/t1/run')) return new Response(run.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/threads/t1')) return json({ thread: { id: 't1', contained: false } });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	const turn = store.sendMessage('make the page');
	await settle();
	run.send('text', { text: PAGE, agent: 'lynox' });
	run.send('done', frames === undefined ? { agent: 'lynox' } : { agent: 'lynox', frames });
	run.close();
	await turn; await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	const last = rendered.filter((r) => r.content.includes('<!DOCTYPE html>')).at(-1);
	if (!last) throw new Error('the answer was not rendered');
	return { framesHeld: last.framesHeld, containedChat: last.containedChat };
}

describe('ChatView frames a message\'s documents only on the word of the answer that delivered it', () => {
	it('`ok`: frames', async () => {
		expect(await answerRenderedWith('ok')).toEqual({ framesHeld: false, containedChat: false });
	});

	it('`contained`: code with the chat\'s note', async () => {
		expect(await answerRenderedWith('contained')).toEqual({ framesHeld: false, containedChat: true });
	});

	it('`code`: code', async () => {
		expect((await answerRenderedWith('code')).framesHeld).toBe('code');
	});

	it('the device\'s copy of a message the engine called clean: the placeholder until a read', async () => {
		await answerRenderedWith('ok');
		await new Promise((r) => setTimeout(r, 600));
		expect(localStorage.getItem('lynox-chat') ?? '', 'positive control: saved on the device').toContain('<!DOCTYPE html>');
		// The page is opened again: the chat comes from the device, and the engine is not reached.
		if (component) svelte.unmount(component);
		component = undefined;
		rendered.length = 0;
		vi.resetModules();
		svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
		store = await import('../stores/chat.svelte.js');
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			if (String(input).endsWith('/artifacts')) return json({ artifacts: [] });
			return json({ error: 'down' }, 503);
		}));
		const { default: ChatView } = await import('./ChatView.svelte');
		component = svelte.mount(ChatView, { target });
		svelte.flushSync();
		await settle();
		const last = rendered.filter((r) => r.content.includes('<!DOCTYPE html>')).at(-1);
		expect(last, 'positive control: the device\'s copy is shown').toBeDefined();
		expect(last!.framesHeld).toBe('loading');
	});

	it('no word: the placeholder for a stream that ended without it', async () => {
		expect((await answerRenderedWith(undefined)).framesHeld).toBe('reload');
	});
});
