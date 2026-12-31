import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// A chat opened on a bulk target (U-843): ChatView shows the target's name over the first message, in
// the box of a foreign value, in the page's language; a message without one shows no such line.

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
let setLocale: (l: 'de' | 'en') => void;

function serve(route: (url: string) => Response | undefined): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const r = route(url);
		if (r) return r;
		// The engine answers with the chat it opened, as `POST /sessions` does: a UUID in lower case,
		// an escalation id as asked, and a fresh id when none was asked for. These tests use short names
		// where a real chat would carry a UUID; the mock hands them back as asked.
		if (url.endsWith('/sessions')) {
			const asked = typeof init?.body === 'string' ? (JSON.parse(init.body) as { threadId?: string }).threadId : undefined;
			return json({ sessionId: asked === undefined ? 'fresh' : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(asked) ? asked.toLowerCase() : asked });
		}
		if (url.endsWith('/run')) return new Response(new TextEncoder().encode('event: done\ndata: {"result":"ok"}\n\n'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
}

async function renderAndSend(reference?: string): Promise<void> {
	serve(() => undefined);
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	await store.sendMessage('Lass uns einen Wert finden.', undefined, undefined, { context: { kind: 'bulk-target', runId: 'run-a', seq: 3 }, ...(reference !== undefined ? { reference } : {}) });
	await settle();
	svelte.flushSync();
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	setLocale = (await import('../i18n.svelte.js')).setLocale;
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
	setLocale('de');
});

describe('ChatView: the bulk target a chat was opened on', () => {
	it('names it over the first message, the name in the box of a foreign value', async () => {
		await renderAndSend('Kanne Gusseisen');
		const line = target.querySelector('[data-testid="chat-bulk-reference"]');
		expect(line?.textContent).toBe('Ziel aus dem Massenlauf: Kanne Gusseisen');
		expect(line?.querySelector('bdi[data-foreign-value]')?.textContent).toBe('Kanne Gusseisen');
	});

	it('in English too', async () => {
		setLocale('en');
		await renderAndSend('Kanne Gusseisen');
		expect(target.querySelector('[data-testid="chat-bulk-reference"]')?.textContent).toBe('Target from the bulk run: Kanne Gusseisen');
	});

	it('a message without one shows no such line', async () => {
		await renderAndSend();
		expect(target.textContent).toContain('Lass uns einen Wert finden.');
		expect(target.querySelector('[data-testid="chat-bulk-reference"]')).toBeNull();
	});
});
