import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// While a turn runs, the input row has a stop button with a real name (it used to read out its
// own key, `chat.abort`), and once there is text in the field a send button next to it that
// queues the message. On a touch screen Enter is a newline, so that button is the only way to
// queue there.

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

function sseStream(): { body: ReadableStream<Uint8Array>; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return { body, close: () => { try { ctrl.close(); } catch { /* closed already */ } } };
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let i18n: typeof import('../i18n.svelte.js');
let run: ReturnType<typeof sseStream> | undefined;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	i18n = await import('../i18n.svelte.js');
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
});

/** Starts a run that stays open and renders the chat while it runs. */
async function running(locale: 'de' | 'en'): Promise<void> {
	i18n.setLocale(locale);
	const stream = sseStream();
	run = stream;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions/t1/run')) return new Response(stream.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/secrets/status')) return json({ managed: null });
		if (url.endsWith('/config')) return json({ viewer: 'owner', locks: {} });
		if (url.endsWith('/onboarding/status')) return json({ knowledgeDone: true, skipped: true, durableMemory: false, firstSessionAt: 'x' });
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/threads/t1')) return json({ thread: null });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	void store.sendMessage('summarise the quarter');
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	svelte.flushSync();
	expect(store.getIsStreaming(), 'the run is still open').toBe(true);
}

const field = (): HTMLTextAreaElement => target.querySelector('textarea') as HTMLTextAreaElement;
const button = (name: string): HTMLButtonElement | null =>
	[...target.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === name) ?? null;

async function type(text: string): Promise<void> {
	field().value = text;
	field().dispatchEvent(new Event('input', { bubbles: true }));
	svelte.flushSync();
	await settle();
	svelte.flushSync();
}

describe('the stop button while a turn runs', () => {
	it('de: its name and its title are „Antwort stoppen“', async () => {
		await running('de');
		const stop = button('Antwort stoppen');
		expect(stop, 'a button named „Antwort stoppen“').not.toBeNull();
		expect(stop?.getAttribute('aria-label')).toBe('Antwort stoppen');
		expect(stop?.getAttribute('title')).toBe('Antwort stoppen');
		expect(button('chat.abort'), 'no button carries the raw key').toBeNull();
	});

	it('en: its name and its title are "Stop response"', async () => {
		await running('en');
		const stop = button('Stop response');
		expect(stop?.getAttribute('aria-label')).toBe('Stop response');
		expect(stop?.getAttribute('title')).toBe('Stop response');
		expect(button('chat.abort')).toBeNull();
	});
});

describe('queueing a message while a turn runs', () => {
	it('with an empty field there is stop and no send', async () => {
		await running('de');
		expect(button('Antwort stoppen')).not.toBeNull();
		expect(button('Senden')).toBeNull();
	});

	it('with text in the field a send button stands next to stop, and a click queues the message and empties the field', async () => {
		await running('de');
		await type('and the year before');
		const send = button('Senden');
		expect(send, 'a send button while the turn runs').not.toBeNull();
		expect(send?.disabled).toBe(false);
		expect(button('Antwort stoppen'), 'stop stays').not.toBeNull();
		expect(store.getQueueLength()).toBe(0);
		send?.click();
		await settle();
		svelte.flushSync();
		expect(store.getQueueLength()).toBe(1);
		expect(field().value).toBe('');
		expect(button('Senden'), 'the send button goes with the text').toBeNull();
	});

	it('send stands left of stop, and stop stays the last button of the row with or without text', async () => {
		await running('de');
		const row = (): HTMLButtonElement[] => [...(field().closest('div.flex-1')?.parentElement?.querySelectorAll('button') ?? [])];
		expect(row().at(-1)?.getAttribute('aria-label'), 'empty field: stop is last').toBe('Antwort stoppen');
		await type('and the year before');
		const labels = row().map((b) => b.getAttribute('aria-label'));
		expect(labels.at(-1), 'with text: stop is still last').toBe('Antwort stoppen');
		expect(labels.at(-2), 'send right before it').toBe('Senden');
	});

	it('a file alone, with an empty field, also brings the send button, and a click queues it', async () => {
		await running('de');
		const input = target.querySelector('input[type="file"]') as HTMLInputElement;
		Object.defineProperty(input, 'files', { configurable: true, value: [new File(['q3 figures'], 'q3.txt', { type: 'text/plain' })] });
		input.dispatchEvent(new Event('change', { bubbles: true }));
		await settle();
		svelte.flushSync();
		expect(field().value).toBe('');
		const send = button('Senden');
		expect(send, 'a send button for the file alone').not.toBeNull();
		send?.click();
		await settle();
		svelte.flushSync();
		expect(store.getQueueLength()).toBe(1);
	});

	it('en: the send button is named "Send"', async () => {
		await running('en');
		await type('one more');
		expect(button('Send')).not.toBeNull();
	});
});
