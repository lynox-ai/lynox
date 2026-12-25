import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The review card for changed files opens below the message list once a run ends, and the list
// gives up that height: the end of the answer would slide under the card. The chat keeps the end
// in view whenever the card appears or changes height.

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
		el.textContent = props.content;
		anchor.before(el);
	},
}));

function sseStream(): { body: ReadableStream<Uint8Array>; send: (type: string, data: unknown) => void; close: () => void } {
	const enc = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return {
		body,
		send: (type, data) => ctrl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)),
		close: () => { try { ctrl.close(); } catch { /* closed already */ } },
	};
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let run: ReturnType<typeof sseStream> | undefined;
let observers: Array<{ cb: () => void; els: Element[] }>;
const RealRO = globalThis.ResizeObserver;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	observers = [];
	globalThis.ResizeObserver = class {
		private o: { cb: () => void; els: Element[] };
		constructor(cb: () => void) { this.o = { cb, els: [] }; observers.push(this.o); }
		observe(el: Element): void { this.o.els.push(el); }
		unobserve(): void {}
		disconnect(): void { this.o.els = []; }
	} as unknown as typeof ResizeObserver;
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	run?.close();
	run = undefined;
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	localStorage.removeItem('lynox-chat');
	vi.unstubAllGlobals();
	globalThis.ResizeObserver = RealRO;
});

const FILES = [{ file: 'notes.md', status: 'added', diff: '+a', added: 1, removed: 0 }];

async function runThatWroteAFile(): Promise<void> {
	const stream = sseStream();
	run = stream;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions/t1/run')) return new Response(stream.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/sessions/t1/changeset')) return json({ hasChanges: true, runId: 'r1', files: FILES });
		if (url.endsWith('/config')) return json({ viewer: 'owner', locks: {} });
		if (url.endsWith('/onboarding/status')) return json({ knowledgeDone: true, skipped: true, durableMemory: false, firstSessionAt: 'x' });
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	void store.sendMessage('write the notes');
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	stream.send('text', { text: 'Here are the notes. This is the end of the answer.' });
	stream.send('changeset_ready', {});
	stream.send('done', {});
	stream.close();
	await settle();
	svelte.flushSync();
	await settle();
	svelte.flushSync();
}

describe('the end of the answer when the review card opens below it', () => {
	it('is scrolled back into view when the card appears or changes height', async () => {
		await runThatWroteAFile();
		const card = target.querySelector('[data-changeset-review]');
		expect(card, 'positive control: the card is there').not.toBeNull();
		const watching = observers.filter((o) => o.els.includes(card!));
		expect(watching.length, 'the card is watched for its height').toBe(1);
		const messages = [...target.querySelectorAll<HTMLElement>('div')].find((d) => d.className.includes('overflow-y-auto') && d.className.includes('flex-1'));
		expect(messages, 'positive control: the message list is there').toBeTruthy();
		Object.defineProperty(messages!, 'scrollHeight', { value: 1200, configurable: true });
		messages!.scrollTop = 400;
		watching[0]!.cb();
		expect(messages!.scrollTop).toBe(1200);
	});
});
