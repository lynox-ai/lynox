import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The wiring half of the lost-result card check: ChatView must hand the whole tool call to
// `shouldRenderArtifactCard`, not just its status, or a save swept to `done` at the end of the
// run still draws a card. A real turn goes through the chat store, then ChatView renders it.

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
// The real renderer does not parse in this project's transform; the card is a ```artifact fence
// handed to it as content, which is all these tests read.
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string; sourceThreadId?: string | null }) => {
		const el = document.createElement('div');
		el.className = 'md-probe';
		el.textContent = props.content;
		// The chat a save from the renderer names (a card opened large, a diagram saved).
		el.dataset['source'] = String(props.sourceThreadId ?? '');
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
		close: () => ctrl.close(),
	};
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

const DOC = '<h1>Pitch</h1><p>Three budget options.</p>';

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
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

/** Runs a turn with one `artifact_save` call and the given result (or none), then renders ChatView. */
async function renderSave(result: Record<string, unknown> | null, opts: { frames?: string; type?: string; listed?: Array<{ id: string; type: string }> } = {}): Promise<string[]> {
	const run = sseStream();
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/sessions/t1/run')) return new Response(run.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/threads/t1')) return json({ thread: null });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: (opts.listed ?? []).map((a) => ({ title: 'Pitch', description: '', createdAt: '', updatedAt: '', threadId: 't1', ...a })) });
		return json({});
	}));
	const turn = store.sendMessage('write the pitch');
	await settle();
	run.send('tool_call', { name: 'artifact_save', input: { title: 'Pitch', content: DOC, ...(opts.type ? { type: opts.type } : {}) }, agent: 'lynox' });
	await settle();
	if (result) run.send('tool_result', { name: 'artifact_save', agent: 'lynox', ...result });
	run.send('done', opts.frames ? { agent: 'lynox', frames: opts.frames } : { agent: 'lynox' });
	run.close();
	await turn; await settle();
	// The probe renderer draws once: load the gallery before mounting, so the first draw has it.
	if (opts.listed) await (await import('../stores/artifacts.svelte.js')).loadArtifacts();

	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	return [...target.querySelectorAll('.md-probe')].map((el) => el.textContent ?? '').filter((t) => t.includes(DOC));
}

describe('ChatView draws an artifact_save card only for a save whose result arrived', () => {
	it('draws the card when the save\'s result arrived', async () => {
		const cards = await renderSave({ result: 'Saved artifact "Pitch" (id: ab12cd34, v1).' });
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain('```artifact');
	});

	it('hands the renderer the chat it shows, so a save from a card names it', async () => {
		const cards = await renderSave({ result: 'Saved artifact "Pitch" (id: ab12cd34, v1).' });
		expect(cards).toHaveLength(1);
		const probes = [...target.querySelectorAll<HTMLElement>('.md-probe')].filter((el) => (el.textContent ?? '').includes(DOC));
		expect(probes.map((el) => el.dataset['source'])).toEqual(['t1']);
	});

	it('hands the renderer the chat it shows for an answer reopened without blocks, too', async () => {
		const ANSWER = 'A diagram reopened from the thread.';
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith('/sessions')) return json({ sessionId: 't9' });
			if (url.endsWith('/threads/t9')) return json({ thread: null });
			if (url.endsWith('/threads/t9/messages')) return json({ messages: [{ role: 'user', content: 'draw it' }, { role: 'assistant', content: ANSWER }] });
			if (url.endsWith('/runs/active')) return json({ runs: [] });
			if (url.endsWith('/artifacts')) return json({ artifacts: [] });
			return json({});
		}));
		await store.resumeThread('t9');
		await settle();
		const { default: ChatView } = await import('./ChatView.svelte');
		component = svelte.mount(ChatView, { target });
		svelte.flushSync();
		await settle();
		const probes = [...target.querySelectorAll<HTMLElement>('.md-probe')].filter((el) => el.textContent === ANSWER);
		expect(probes.map((el) => el.dataset['source'])).toEqual(['t9']);
	});

	it('draws no card when the result never arrived and the end of the run swept the call to done', async () => {
		expect(await renderSave(null)).toEqual([]);
	});
});

describe('ChatView shows a saved artifact\'s card with the type the store keeps', () => {
	const SAVED = { result: 'Created a new artifact "Pitch" (id: ab12cd34, v1).' };

	it('a save without a type in a store chat shows as markdown, not as an html page', async () => {
		const cards = await renderSave(SAVED, { frames: 'contained' });
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain('<!-- type: markdown -->');
	});

	it('an html save in a store chat shows as text, never as an html card', async () => {
		const cards = await renderSave(SAVED, { frames: 'contained', type: 'html' });
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain('<!-- type: text -->');
	});

	it('in a store chat, the card takes the type the gallery lists for the saved id', async () => {
		const cards = await renderSave(SAVED, { frames: 'contained', listed: [{ id: 'ab12cd34', type: 'text' }] });
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain('<!-- type: text -->');
	});

	it('in a store chat, an id the gallery lists as html does not make the card html', async () => {
		const cards = await renderSave(SAVED, { frames: 'contained', listed: [{ id: 'ab12cd34', type: 'html' }] });
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain('<!-- type: markdown -->');
	});

	it('a save without a type elsewhere stays an html card', async () => {
		const cards = await renderSave(SAVED, { frames: 'ok' });
		expect(cards).toHaveLength(1);
		expect(cards[0]).not.toContain('<!-- type:');
	});
});
