// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A chat opened on a bulk target shows the target's name over the first message (U-843). The name is
// on screen only: no request carries it, the copy of the chat saved on the device and the JSON export
// leave it out, and a first message that fails keeps it.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function doneStream(): Response {
	const enc = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ result: 'ok' })}\n\n`));
			c.close();
		},
	});
	return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

let store: Store;
/** Every request body sent, as text. */
let bodies: string[];
/** The `context` of every POST to `/run`, in order. */
let runContexts: unknown[];

/** `refuseSession`: the first `POST /sessions` is refused, so the turn fails before it starts. */
function serve(refuseSession = false): void {
	let sessions = 0;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (typeof init?.body === 'string') bodies.push(init.body);
		if (url.endsWith('/run')) {
			runContexts.push(typeof init?.body === 'string' ? (JSON.parse(init.body) as { context?: unknown }).context ?? null : null);
			return doneStream();
		}
		if (url.endsWith('/sessions')) {
			sessions += 1;
			if (refuseSession && sessions === 1) return json({ error: 'no' }, 403);
			return json({ sessionId: 't1' });
		}
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/changeset')) return json({ hasChanges: false, files: [] });
		if (/\/threads\/[^/]+$/.test(url)) return json({ thread: null });
		return json({ messages: [], activeRun: null });
	}));
}

const users = () => store.getMessages().filter((m) => m.role === 'user');
const CTX = { kind: 'bulk-target' as const, runId: 'run-a', seq: 3 };

beforeEach(async () => {
	localStorage.clear();
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	bodies = [];
	runContexts = [];
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('the name of a bulk target over its chat', () => {
	it('stands on the message on screen, goes out in no request, and is not saved on the device', async () => {
		serve();
		await store.sendMessage('Lass uns einen Wert finden.', undefined, undefined, { context: CTX, reference: 'Kanne Gusseisen' });
		await settle();
		await wait(600);
		expect(users().map((m) => m.reference)).toEqual(['Kanne Gusseisen']);
		expect(runContexts).toEqual([CTX]);
		// Positive control: the bodies hold the message, so a search in them finds what is there.
		expect(bodies.some((b) => b.includes('Lass uns einen Wert finden.'))).toBe(true);
		expect(bodies.filter((b) => b.includes('Kanne') || b.includes('reference'))).toEqual([]);
		const saved = localStorage.getItem('lynox-chat') ?? '';
		expect(saved).toContain('Lass uns einen Wert finden.');
		expect(saved).not.toContain('Kanne');
	});

	it('is not in the JSON export either', async () => {
		serve();
		await store.sendMessage('Lass uns einen Wert finden.', undefined, undefined, { context: CTX, reference: 'Kanne Gusseisen' });
		await settle();
		const file = store.exportAsJSON();
		expect(file).toContain('Lass uns einen Wert finden.');
		expect(file).not.toContain('Kanne');
	});

	it('a first message that fails before its turn starts keeps it', async () => {
		serve(true);
		await store.sendMessage('Lass uns einen Wert finden.', undefined, undefined, { context: CTX, reference: 'Kanne Gusseisen' });
		await settle();
		const [msg] = users();
		expect(msg?.failed).toBe(true);
		expect(msg?.reference).toBe('Kanne Gusseisen');
	});

	it('a saved thread that is not a list does not stop the save', async () => {
		localStorage.setItem('lynox-chat', JSON.stringify({ sessionId: null, threads: { old: 'not a list' } }));
		vi.resetModules();
		store = await import('./chat.svelte.js');
		serve();
		await store.sendMessage('Lass uns einen Wert finden.', undefined, undefined, { context: CTX, reference: 'Kanne Gusseisen' });
		await settle();
		await wait(600);
		const saved = localStorage.getItem('lynox-chat') ?? '';
		expect(saved).toContain('Lass uns einen Wert finden.');
		expect(saved).not.toContain('Kanne');
	});

	it('a saved thread with an entry that is not a message does not stop the save; the entry stays as it was', async () => {
		localStorage.setItem('lynox-chat', JSON.stringify({ sessionId: null, threads: { old: [null, { role: 'user', content: 'alt' }] } }));
		vi.resetModules();
		store = await import('./chat.svelte.js');
		serve();
		await store.sendMessage('Lass uns einen Wert finden.', undefined, undefined, { context: CTX, reference: 'Kanne Gusseisen' });
		await settle();
		await wait(600);
		const saved = localStorage.getItem('lynox-chat') ?? '';
		expect(saved).toContain('Lass uns einen Wert finden.');
		expect(saved).not.toContain('Kanne');
		expect((JSON.parse(saved) as { threads: Record<string, unknown> }).threads['old']).toEqual([null, { role: 'user', content: 'alt' }]);
	});

	it('a message sent without one carries none', async () => {
		serve();
		await store.sendMessage('Hallo', undefined, undefined, { context: CTX });
		await settle();
		expect(users().map((m) => m.reference)).toEqual([undefined]);
	});
});
