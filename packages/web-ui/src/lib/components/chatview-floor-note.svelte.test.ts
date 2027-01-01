import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The line that a chat which read the store was raised to Balanced, as ChatView draws it live: under
// the answer of the run that raised it, inside that answer, and nowhere for a run that did not.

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

function serve(done: Record<string, unknown>): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/run')) {
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(enc.encode(`event: text\ndata: ${JSON.stringify({ agent: 'lynox', text: 'Die Titel stehen oben.' })}\n\n`));
					c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ agent: 'lynox', ...done })}\n\n`));
					c.close();
				},
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.endsWith('/threads/t1')) return json({ thread: { skip_extraction: 1, contained: true, floor_tier: 'balanced' } });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
}

async function turnThenRender(done: Record<string, unknown>): Promise<void> {
	serve(done);
	await store.sendMessage('Zeig mir die Titel', undefined, undefined, { typed: true });
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	({ t } = await import('../i18n.svelte.js'));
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

describe('ChatView, the line that a chat was raised to Balanced', () => {
	it('stands inside the answer of the run that raised it, with its text', async () => {
		await turnThenRender({ floorNote: true });
		const notes = target.querySelectorAll('[data-floor-note]');
		expect(notes).toHaveLength(1);
		expect(notes[0]!.closest('.ai-message-wrap')).not.toBeNull();
		expect(notes[0]!.textContent).toContain(t('chat.note.contained_tier_floor'));
	});

	it('is not there for a run that did not raise it', async () => {
		await turnThenRender({});
		// Positive control: the answer is drawn, so a missing line is not a missing answer.
		expect(target.textContent).toContain('Die Titel stehen oben.');
		expect(target.querySelector('[data-floor-note]')).toBeNull();
	});
});
