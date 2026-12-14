// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The follow-up chips come after `done`: the server makes one call for them once the run is over
// and sends them on the same stream (`follow_ups_after_done`). The turn ends at `done`, so the
// input is free while the chips are still on their way; when they come they belong to the
// answer they follow, and nothing else in the rest of the stream counts.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

const enc = new TextEncoder();
const sse = (event: string, data: unknown): Uint8Array => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const CHIPS = { suggestions: [{ label: 'Weiter', task: 'Mach weiter.' }] };
const chipEvent = (input: unknown = CHIPS, extra: Record<string, unknown> = {}): Uint8Array =>
	sse('tool_call', { type: 'tool_call', name: 'suggest_follow_ups', input, ...extra });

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
let runBodies: Record<string, unknown>[];

function serve(run: () => Response): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/run')) {
			if (typeof init?.body === 'string') runBodies.push(JSON.parse(init.body) as Record<string, unknown>);
			return run();
		}
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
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
	runBodies = [];
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('chips after `done`', () => {
	it('asks for them: every run sends follow_ups_after_done', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('hallo');
		s.push(sse('text', { text: 'Antwort' }));
		s.push(sse('done', { result: 'ok' }));
		s.close();
		await sent;
		expect(runBodies[0]?.['follow_ups_after_done']).toBe(true);
	});

	it('frees the input at `done`, and the chips land on that answer when they come', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('hallo');
		s.push(sse('text', { text: 'Antwort' }));
		s.push(sse('done', { result: 'ok' }));
		await sent;
		await settle();
		// The stream is still open: the chips are on their way, and the turn is over.
		expect(store.getIsStreaming()).toBe(false);
		const bubble = answer()!;
		expect(bubble.content).toContain('Antwort');
		expect(bubble.followUps).toBeUndefined();

		s.push(chipEvent());
		s.close();
		await settle();
		expect(answer()).toBe(bubble);
		expect(bubble.followUps).toEqual(CHIPS.suggestions);
	});

	it('takes chips sent in the same chunk as `done`', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('hallo');
		s.push(sse('text', { text: 'Antwort' }));
		const both = new Uint8Array([...sse('done', { result: 'ok' }), ...chipEvent()]);
		s.push(both);
		s.close();
		await sent;
		await settle();
		expect(answer()!.followUps).toEqual(CHIPS.suggestions);
	});

	it('shows no chips when the stream ends without them, and leaves the answer as it was', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('hallo');
		s.push(sse('text', { text: 'Antwort' }));
		s.push(sse('done', { result: 'ok' }));
		s.close();
		await sent;
		await settle();
		const bubble = answer()!;
		expect(bubble.followUps).toBeUndefined();
		expect(bubble.content).toContain('Antwort');
	});

	it('ignores everything else after `done`: a sub-agent\'s chips, another tool, text', async () => {
		const s = liveStream();
		serve(() => s.response);
		const sent = store.sendMessage('hallo');
		s.push(sse('text', { text: 'Antwort' }));
		s.push(sse('done', { result: 'ok' }));
		await sent;
		s.push(chipEvent(CHIPS, { subAgentId: 'child-1' }));
		s.push(sse('tool_call', { type: 'tool_call', name: 'web_search', input: { query: 'x' } }));
		s.push(sse('text', { text: 'nachgeschoben' }));
		s.close();
		await settle();
		const bubble = answer()!;
		expect(bubble.followUps).toBeUndefined();
		expect(bubble.content).not.toContain('nachgeschoben');
	});

	it('a new message sent while the chips are out goes through, and late chips stay on the first answer', async () => {
		const first = liveStream();
		let n = 0;
		serve(() => (n++ === 0 ? first.response : (() => {
			const s = liveStream();
			s.push(sse('text', { text: 'Zweite Antwort' }));
			s.push(sse('done', { result: 'ok' }));
			s.close();
			return s.response;
		})()));
		const sent = store.sendMessage('eins');
		first.push(sse('text', { text: 'Erste Antwort' }));
		first.push(sse('done', { result: 'ok' }));
		await sent;
		await settle();
		const firstBubble = answer()!;

		await store.sendMessage('zwei');
		await settle();
		const secondBubble = answer()!;
		expect(secondBubble).not.toBe(firstBubble);
		expect(secondBubble.content).toContain('Zweite Antwort');

		first.push(chipEvent());
		first.close();
		await settle();
		expect(firstBubble.followUps).toEqual(CHIPS.suggestions);
		expect(secondBubble.followUps).toBeUndefined();
	});
});

describe('drainLateFollowUps', () => {
	const reader = (chunks: string[]): ReadableStreamDefaultReader<Uint8Array> =>
		new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } }).getReader();

	it('reads an event split across chunks', async () => {
		const apply = vi.fn();
		const ev = new TextDecoder().decode(chipEvent());
		await store.drainLateFollowUps(reader([ev.slice(0, 20), ev.slice(20)]), new TextDecoder(), [''], apply);
		expect(apply).toHaveBeenCalledWith(CHIPS.suggestions);
	});

	it('adds nothing for malformed or empty chips, and a broken stream ends it quietly', async () => {
		const apply = vi.fn();
		await store.drainLateFollowUps(reader(['event: tool_call\ndata: {not json\n\n']), new TextDecoder(), [''], apply);
		await store.drainLateFollowUps(reader([new TextDecoder().decode(chipEvent({ suggestions: [] }))]), new TextDecoder(), [''], apply);
		const broken = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error('reset')); } }).getReader();
		await expect(store.drainLateFollowUps(broken, new TextDecoder(), [''], apply)).resolves.toBeUndefined();
		expect(apply).not.toHaveBeenCalled();
	});
});
