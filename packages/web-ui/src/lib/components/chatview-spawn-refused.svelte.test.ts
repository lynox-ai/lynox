import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// In a chat that read shop data, every tool call of a delegated sub-agent is refused, yet the
// sub-agent still ends its turn. The engine marks it `refused` on `spawn_child_done`; the chat's
// sub-agent panel shows it with ✗ and "refused", and counts it apart: "0 of 9 done, 9 refused",
// never a green check and "done 9/9".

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

const ids = Array.from({ length: 9 }, (_, i) => `s1:${i}`);

/** Sends a message, renders the chat, and lets the engine report a nine-child batch. */
async function delegate(locale: 'de' | 'en', refused: (i: number) => boolean): Promise<void> {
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
	void store.sendMessage('find the positions');
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	stream.send('spawn', { spawnId: 's1', subAgents: ids.map((id, i) => ({ id, name: `researcher-${i + 1}`, role: 'researcher' })), agent: 'lynox' });
	await settle();
	ids.forEach((id, i) => stream.send('spawn_child_done', {
		spawnId: 's1', subAgent: `researcher-${i + 1}`, subAgentId: id, ok: true, elapsedS: 3, costUsd: 0, agent: 'lynox',
		...(refused(i) ? { refused: true } : {}),
	}));
	await settle();
	svelte.flushSync();
}

const panel = (): Element | null => target.querySelector('[role="group"]');
const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('ChatView sub-agent panel with refused children', () => {
	it.each([
		['de', '0 von 9 fertig, 9 abgewiesen', 'abgewiesen'],
		['en', '0 of 9 done, 9 refused', 'refused'],
	] as const)('reads %s: %s', async (locale, sum, word) => {
		await delegate(locale, () => true);
		expect(text(target.querySelector('[data-testid="spawn-refused-sum"]'))).toBe(sum);
		expect(target.querySelectorAll('[data-testid="spawn-child-refused"]')).toHaveLength(9);
		expect(text(target.querySelector('[data-testid="spawn-child-refused"]'))).toBe(word);
		expect(text(panel())).not.toContain('9/9');
		expect(text(panel())).not.toContain('✓');
	});

	it('counts only the refused ones apart when some children ran', async () => {
		await delegate('en', (i) => i < 2);
		expect(text(target.querySelector('[data-testid="spawn-refused-sum"]'))).toBe('7 of 9 done, 2 refused');
		expect(target.querySelectorAll('[data-testid="spawn-child-refused"]')).toHaveLength(2);
		// The side panel's roll-up gets the same split.
		const { getContext } = await import('../stores/context-panel.svelte.js');
		const done = getContext()?.spawnDone ?? [];
		expect(done.filter((d) => d.refused === true).map((d) => d.name)).toEqual(['researcher-1', 'researcher-2']);
	});

	it('keeps "done 9/9" when nothing was refused', async () => {
		await delegate('en', () => false);
		expect(target.querySelector('[data-testid="spawn-refused-sum"]')).toBeNull();
		expect(text(panel())).toContain('9/9');
	});
});
