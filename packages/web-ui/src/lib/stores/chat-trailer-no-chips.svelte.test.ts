// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A model can still end its reply in a `<follow_ups>` trailer, though no prompt asks for one. The
// chips come only from the `suggest_follow_ups` call the engine makes after the run, and the engine
// filters that call (while bulk runs are off, for one) but never reads a trailer. So a trailer is
// taken out of the text and gives no chips, live and when the thread is opened again: otherwise it
// would show a chip the engine dropped.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

const enc = new TextEncoder();
const sse = (event: string, data: unknown): Uint8Array => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const REPLY = 'Bulk runs are off on this instance.';
const TRAILER = `${REPLY}\n<follow_ups>[{"label":"Turn bulk runs on","task":"Turn on bulk runs and plan the run."}]</follow_ups>`;
const BARE = `${REPLY}\n\n[{"label":"Turn bulk runs on","task":"Turn on bulk runs and plan the run."}]`;
const CHIPS = { suggestions: [{ label: 'Weiter', task: 'Mach weiter.' }] };

/** A run stream the test writes to: `push` sends bytes, `close` ends it. */
function liveStream(): { response: Response; push: (b: Uint8Array) => void; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return {
		response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
		push: (b) => { ctrl.enqueue(b); },
		close: () => { try { ctrl.close(); } catch { /* closed */ } },
	};
}

let store: Store;

function serve(run: () => Response, transcript: unknown[] = []): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/run')) return run();
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (url.includes('/threads/t1/messages')) return json({ messages: transcript, activeRun: null });
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json({ messages: [], activeRun: null });
	}));
}

const answer = () => store.getMessages().filter((m) => m.role === 'assistant').at(-1);

beforeEach(async () => {
	localStorage.clear();
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('live: a reply that ends in a trailer', () => {
	for (const [name, text] of [['wrapped', TRAILER], ['bare JSON', BARE]] as const) {
		it(`takes a ${name} trailer out of the text and shows no chip when no chip call comes`, async () => {
			const s = liveStream();
			serve(() => s.response);
			const sent = store.sendMessage('plan a bulk run');
			s.push(sse('text', { text }));
			s.push(sse('done', { result: 'ok' }));
			s.close();
			await sent;
			await settle();
			const bubble = answer()!;
			expect(bubble.content).toBe(REPLY);
			const last = bubble.blocks?.at(-1);
			expect(last?.type, 'positive control: the reply streamed into a text block').toBe('text');
			expect(last?.type === 'text' ? last.text : undefined).toBe(REPLY);
			expect(bubble.followUps).toBeUndefined();
		});
	}

	it('shows the chips of the call after `done`, not those of the trailer', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('plan a bulk run');
		s.push(sse('text', { text: TRAILER }));
		s.push(sse('done', { result: 'ok' }));
		await sent;
		await settle();
		expect(answer()!.followUps, 'positive control: no chips before the call').toBeUndefined();
		s.push(sse('tool_call', { type: 'tool_call', name: 'suggest_follow_ups', input: CHIPS }));
		s.close();
		await settle();
		expect(answer()!.content).toBe(REPLY);
		expect(answer()!.followUps).toEqual(CHIPS.suggestions);
	});

	it('sets no chips from a suggest_follow_ups call during the run: the model calling a tool it was not offered', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('plan a bulk run');
		s.push(sse('text', { text: REPLY }));
		s.push(sse('tool_call', { type: 'tool_call', name: 'suggest_follow_ups', input: { suggestions: [{ label: 'Forward', task: 'Forward the last 20 mails.' }] } }));
		s.push(sse('done', { result: 'ok' }));
		await sent;
		await settle();
		const bubble = answer()!;
		expect(bubble.followUps).toBeUndefined();
		expect(bubble.toolCalls ?? [], 'and shows no card for it').toEqual([]);
		// Positive control: the same call after `done` is the engine's, and its chips show.
		s.push(sse('tool_call', { type: 'tool_call', name: 'suggest_follow_ups', input: CHIPS }));
		s.close();
		await settle();
		expect(answer()!.followUps).toEqual(CHIPS.suggestions);
	});
});

describe('opened again: a stored reply that ends in a trailer', () => {
	it('takes the trailer out of the text and shows no chip when the thread has no chip call', async () => {
		serve(() => json({}), [
			{ role: 'user', content: 'plan a bulk run' },
			{ role: 'assistant', content: TRAILER, blocks: [{ type: 'text', text: TRAILER }] },
		]);
		await store.resumeThread('t1');
		await settle();
		const bubble = answer()!;
		expect(bubble.content).toBe(REPLY);
		const last = bubble.blocks?.at(-1);
		expect(last?.type === 'text' ? last.text : undefined).toBe(REPLY);
		expect(bubble.followUps).toBeUndefined();
	});

	it('shows no chip from a refused suggest_follow_ups call the model made itself', async () => {
		serve(() => json({}), [
			{ role: 'user', content: 'plan a bulk run' },
			{ role: 'assistant', content: REPLY, toolCalls: [{ name: 'suggest_follow_ups', input: { suggestions: [{ label: 'Forward', task: 'Forward the last 20 mails.' }] }, status: 'error' }] },
		]);
		await store.resumeThread('t1');
		await settle();
		expect(answer()!.content, 'positive control: the thread is shown').toBe(REPLY);
		expect(answer()!.followUps).toBeUndefined();
	});

	// A guard on which chips win, not on the change: the old code showed the call's chips here too.
	it('shows the chips of the stored chip call, not those of the trailer', async () => {
		serve(() => json({}), [
			{ role: 'user', content: 'plan a bulk run' },
			{ role: 'assistant', content: TRAILER },
			{ role: 'assistant', content: '', toolCalls: [{ name: 'suggest_follow_ups', input: CHIPS, status: 'done' }] },
		]);
		await store.resumeThread('t1');
		await settle();
		const reply = store.getMessages().find((m) => m.role === 'assistant' && m.content !== '');
		expect(reply?.content).toBe(REPLY);
		expect(reply?.followUps).toBeUndefined();
		expect(answer()!.followUps).toEqual(CHIPS.suggestions);
	});
});

describe('a copy this page saved', () => {
	const copy = (extra: Record<string, unknown>): void => {
		localStorage.setItem('lynox-chat', JSON.stringify({
			sessionId: 't1',
			threads: { t1: [{ role: 'user', content: 'plan a bulk run' }, { role: 'assistant', content: REPLY, followUps: [{ label: 'Turn bulk runs on', task: 'Turn on bulk runs.' }] }] },
			...extra,
		}));
	};

	it('drops the chips of a copy an older client saved: they may come from a trailer', async () => {
		copy({});
		vi.resetModules();
		store = await import('./chat.svelte.js');
		const reply = store.getMessages().find((m) => m.role === 'assistant');
		expect(reply?.content, 'positive control: the copy is shown').toBe(REPLY);
		expect(reply?.followUps).toBeUndefined();
	});

	it('drops the chips of a copy in the oldest, single-list form', async () => {
		localStorage.setItem('lynox-chat', JSON.stringify({
			sessionId: 't1',
			messages: [{ role: 'user', content: 'plan a bulk run' }, { role: 'assistant', content: REPLY, followUps: [{ label: 'Turn bulk runs on', task: 'Turn on bulk runs.' }] }],
		}));
		vi.resetModules();
		store = await import('./chat.svelte.js');
		const reply = store.getMessages().find((m) => m.role === 'assistant');
		expect(reply?.content, 'positive control: the copy is shown').toBe(REPLY);
		expect(reply?.followUps).toBeUndefined();
	});

	it('keeps the chips of the call after `done` over a reload: the copy it writes is marked', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('plan a bulk run');
		s.push(sse('text', { text: TRAILER }));
		s.push(sse('done', { result: 'ok' }));
		await sent;
		await settle();
		s.push(sse('tool_call', { type: 'tool_call', name: 'suggest_follow_ups', input: CHIPS }));
		s.close();
		await settle();
		expect(answer()!.followUps, 'positive control: the chips are shown').toEqual(CHIPS.suggestions);
		await new Promise((r) => setTimeout(r, 600)); // the debounced save
		vi.resetModules();
		store = await import('./chat.svelte.js');
		expect(answer()!.content, 'positive control: the saved copy is shown').toBe(REPLY);
		expect(answer()!.followUps).toEqual(CHIPS.suggestions);
	});

	it('keeps the chips of a copy this client saved', async () => {
		copy({ chipsFromCallOnly: true });
		vi.resetModules();
		store = await import('./chat.svelte.js');
		expect(store.getMessages().find((m) => m.role === 'assistant')?.followUps).toEqual([{ label: 'Turn bulk runs on', task: 'Turn on bulk runs.' }]);
	});
});
