import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// A call of a delegated sub-agent that came back without success (a soft failure) reads in the
// chat's sub-agent panel as the transcript's row reads it: a noun or a raw name shows the words
// "unsuccessful" beside it, a failed form says it already and keeps the words for a screen
// reader only. Without them an ok call and a soft-failed call of a noun looked the same.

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


/** Sends a message, renders the chat, and lets one child make the given calls and end. */
async function delegate(locale: 'de' | 'en', calls: ReadonlyArray<{ name: string; input: Record<string, unknown>; softFailure: boolean; isError?: true }>): Promise<void> {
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
	void store.sendMessage('set up the shop connection');
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	stream.send('spawn', { spawnId: 's1', subAgents: [{ id: 's1:0', name: 'researcher', role: 'researcher' }], agent: 'lynox' });
	await settle();
	for (const c of calls) {
		stream.send('tool_call', { name: c.name, input: c.input, subAgent: 'researcher', subAgentId: 's1:0', agent: 'lynox' });
		stream.send('tool_result', { name: c.name, result: c.isError ? 'Error: refused' : c.softFailure ? 'nothing was done' : 'ok', subAgent: 'researcher', subAgentId: 's1:0', agent: 'lynox', ...(c.softFailure ? { softFailure: true } : {}), ...(c.isError ? { isError: true } : {}) });
	}
	stream.send('spawn_child_done', { spawnId: 's1', subAgent: 'researcher', subAgentId: 's1:0', ok: true, elapsedS: 3, costUsd: 0, agent: 'lynox' });
	await settle();
	svelte.flushSync();
}

const childRows = (): HTMLElement[] => [...target.querySelectorAll('[role="group"] ul li')] as HTMLElement[];
const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const shown = (row: HTMLElement): string[] => [...row.querySelectorAll('span:not(.sr-only)')].map((el) => text(el));

describe('ChatView sub-agent panel with a call that came back without success', () => {
	it.each([
		['de', 'API-Verbindungen', 'ohne Erfolg'],
		['en', 'API connections', 'unsuccessful'],
	] as const)('%s: a noun call that failed softly shows the words, the one that worked does not', async (locale, noun, words) => {
		await delegate(locale, [
			{ name: 'api_setup', input: { action: 'list' }, softFailure: false },
			{ name: 'api_setup', input: { action: 'list' }, softFailure: true },
		]);
		const rows = childRows();
		// The fold keeps them apart by outcome: two rows of the same noun.
		expect(rows.map((r) => shown(r)[1])).toEqual([noun, noun]);
		expect(text(rows[0])).not.toContain(words);
		const word = rows[1]!.querySelector('[data-testid="spawn-row-unsuccessful"]');
		expect(text(word)).toBe(words);
		// After the panel's separator: without it "shop unsuccessful" read as a connection's name.
		expect(text(word!.previousElementSibling)).toBe('·');
		expect(word!.previousElementSibling!.getAttribute('aria-hidden')).toBe('true');
		expect(rows[1]!.querySelector('.sr-only')).toBeNull();
	});

	it.each([
		['de', 'Datei lesen fehlgeschlagen: b.md', 'ohne Erfolg'],
		['en', 'Could not read file: b.md', 'unsuccessful'],
	] as const)('%s: a call that reads its failed form keeps the words for a screen reader only', async (locale, failedRow, words) => {
		await delegate(locale, [{ name: 'read_file', input: { path: 'b.md' }, softFailure: true }]);
		const [row] = childRows();
		expect(shown(row!)[1]).toBe(failedRow);
		expect(row!.querySelector('[data-testid="spawn-row-unsuccessful"]')).toBeNull();
		expect(text(row!.querySelector('.sr-only'))).toBe(words);
		// No separator either: it would stand alone at the row's end. The one "·" is the row's mark.
		expect(shown(row!).filter((s) => s === '·')).toHaveLength(1);
	});

	it.each([
		['de', 'ohne Erfolg'],
		['en', 'unsuccessful'],
	] as const)('%s: a call that errored keeps its own mark and gets neither the words nor a separator', async (locale, words) => {
		await delegate(locale, [{ name: 'api_setup', input: { action: 'list' }, softFailure: false, isError: true }]);
		const [row] = childRows();
		// Its own mark: the row starts with the error cross, in the error colour.
		const mark = row!.querySelector('span');
		expect(text(mark)).toBe('✗');
		expect(mark!.classList.contains('text-danger')).toBe(true);
		expect(text(row)).not.toContain(words);
		expect(row!.querySelector('[data-testid="spawn-row-unsuccessful"]')).toBeNull();
		expect(row!.querySelector('.sr-only')).toBeNull();
		// No separator: the only marks in the row are the cross.
		expect(shown(row!).filter((s) => s === '·')).toHaveLength(0);
	});
});
