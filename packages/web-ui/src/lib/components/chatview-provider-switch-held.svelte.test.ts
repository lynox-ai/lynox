import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readable } from 'svelte/store';

// A turn refused while model calls are held until the owner decides on the switch to Anthropic
// (`run_blocked` with the reason `provider_switch_held`) is a note worded for its reader: the owner
// reads where to decide, a person with access that the owner decides first. The engine's fixed
// English sentence is neither the reply nor a detail line.

// As in chatview-thinking-loop-model: the client entry of `svelte` stands in for its server entry.
const CLIENT_ENTRY = vi.hoisted(() => {
	const { createRequire: req } = require('node:module') as typeof import('node:module');
	const { dirname: dir, join: jn } = require('node:path') as typeof import('node:path');
	return jn(dir(req(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
});
vi.mock('svelte', async () => import(/* @vite-ignore */ CLIENT_ENTRY));
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};

const toasts: string[] = [];
vi.mock('../stores/toast.svelte.js', async (importActual) => ({
	...(await importActual<typeof import('../stores/toast.svelte.js')>()),
	addToast: (message: string) => { toasts.push(message); return 1; },
}));
vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app') }) }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(), afterNavigate: vi.fn(), beforeNavigate: vi.fn(), onNavigate: vi.fn(), invalidate: vi.fn(), invalidateAll: vi.fn(),
}));
vi.mock('./MarkdownRenderer.svelte', () => ({ default: () => {} }));

const ENGINE_SENTENCE = 'Nothing was sent to a model: Shopify is set up on this instance, which needs everything lynox has been sending to Mistral to go to Anthropic, and the owner of this instance has not decided yet.';
const OWNER_DE = 'Nichts wurde an ein Modell gesendet. Entscheide zuerst auf der Karte über dem Eingabefeld, ob lynox zu Anthropic wechselt.';
const OWNER_EN = 'Nothing was sent to a model. First decide on the card above the input field whether lynox switches to Anthropic.';
const MEMBER_DE = 'darüber entscheidet zuerst der Inhaber dieser Instanz. Bis dahin antwortet lynox nicht';
const TITLE_DE = 'Vor dem Senden geprüft';

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let svelte: SvelteClient;
let target: HTMLElement;
let component: Record<string, unknown> | undefined;

/** One turn the engine refused while held, read by `viewer`. */
async function heldTurn(viewer: 'owner' | 'mandate', reason: string | undefined = 'provider_switch_held'): Promise<typeof import('../stores/chat.svelte.js')> {
	const enc = new TextEncoder();
	const warning = { code: 'run_blocked', detail: ENGINE_SENTENCE, agent: 'lynox', ...(reason ? { reason } : {}) };
	const done = { result: ENGINE_SENTENCE, notice: 'run_blocked' };
	const body = `event: warning\ndata: ${JSON.stringify(warning)}\n\nevent: done\ndata: ${JSON.stringify(done)}\n\n`;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 'held' });
		if (url.endsWith('/run')) return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		// The card itself is not the subject here: the hold is not told to the page.
		if (url.endsWith('/config')) return json({ viewer, locks: {} });
		if (url.endsWith('/onboarding/status')) return json({ knowledgeDone: true, skipped: true, durableMemory: false, firstSessionAt: 'x' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	(await import('../stores/settings-viewer.svelte.js')).noteSettingsViewer({ viewer, locks: {} });
	const store = await import('../stores/chat.svelte.js');
	await store.sendMessage('Werte aus');
	await settle();
	return store;
}

async function mountChat(): Promise<void> {
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	svelte.flushSync();
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	svelte = (await import('svelte')) as unknown as SvelteClient;
	(await import('../stores/settings-viewer.svelte.js')).resetSettingsViewer();
	(await import('../i18n.svelte.js')).setLocale('de');
	toasts.length = 0;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(async () => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	localStorage.clear();
	(await import('../stores/chat.svelte.js')).newChat();
	(await import('../stores/settings-viewer.svelte.js')).resetSettingsViewer();
	(await import('../i18n.svelte.js')).setLocale('de');
});

describe('a turn refused while model calls are held until the owner decides', () => {
	it('becomes a provider_switch_held note, not a reply, a toast or a lynox notice', async () => {
		const store = await heldTurn('owner');
		const last = store.getMessages().at(-1);
		expect(last?.note).toEqual({ code: 'provider_switch_held' });
		expect(last?.content ?? '').toBe('');
		expect(last?.blocks?.some((b) => b.type === 'notice') ?? false).toBe(false);
		expect(toasts).toEqual([]);
	});

	it('the owner reads where to decide, in German and in English, and never the engine sentence', async () => {
		await heldTurn('owner');
		await mountChat();
		expect(target.textContent).toContain(TITLE_DE);
		expect(target.textContent).toContain(OWNER_DE);
		expect(target.textContent).not.toContain(MEMBER_DE);
		expect(target.textContent).not.toContain(ENGINE_SENTENCE);
		(await import('../i18n.svelte.js')).setLocale('en');
		svelte.flushSync();
		await settle();
		svelte.flushSync();
		expect(target.textContent).toContain(OWNER_EN);
		expect(target.textContent).not.toContain(ENGINE_SENTENCE);
	});

	it('a person with access reads that the owner decides first, not a card they cannot use', async () => {
		await heldTurn('mandate');
		await mountChat();
		expect(target.textContent).toContain(MEMBER_DE);
		expect(target.textContent).not.toContain(OWNER_DE);
		expect(target.textContent).not.toContain(ENGINE_SENTENCE);
	});

	it('kept as the note a reload shows: its stored detail, the engine sentence, is not shown', async () => {
		// A reload projects the kept note with its detail; the code alone words it.
		const store = await heldTurn('owner');
		const last = store.getMessages().at(-1)!;
		last.note = { code: 'provider_switch_held', detail: ENGINE_SENTENCE };
		await mountChat();
		expect(target.textContent).toContain(OWNER_DE);
		expect(target.textContent).not.toContain(ENGINE_SENTENCE);
	});
});
