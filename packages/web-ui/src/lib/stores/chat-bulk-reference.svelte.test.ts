// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A chat opened on a bulk target shows the target's name over the first message (U-843). The name is
// on screen only: no request carries it, and the copy of the chat saved on the device leaves it out.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const offline = (): never => { throw new TypeError('Failed to fetch'); };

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
let listeners: Record<string, () => void>;
/** The `context` of every POST to `/run`, in order (`null` for none). */
let runContexts: unknown[];
/** Every request body sent, as text. */
let bodies: string[];

/** An SSE answer that stays open until `close`. */
function openStream(): { response: Response; close: () => void } {
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
	return { response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), close: () => { try { ctrl.close(); } catch { /* closed */ } } };
}

/** The first `/run` fails offline when `failFirst`, or stays open when `holdFirst` is given; the
 *  `/run` numbered `failRun` fails offline; the first `/sessions` fails when `failSession`. */
function serve(failFirst: boolean, holdFirst?: Response, failRun?: number, failSession?: boolean): void {
	let runs = 0;
	let sessions = 0;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (typeof init?.body === 'string') bodies.push(init.body);
		if (url.endsWith('/run')) {
			runs += 1;
			const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { context?: unknown }) : {};
			runContexts.push(body.context ?? null);
			if (failFirst && runs === 1) return offline();
			if (holdFirst && runs === 1) return holdFirst;
			if (failRun === runs) return offline();
			return doneStream();
		}
		if (url.endsWith('/sessions')) {
			sessions += 1;
			if (failSession === true && sessions === 1) return offline();
			const asked = typeof init?.body === 'string' ? (JSON.parse(init.body) as { threadId?: string }).threadId : undefined;
			return json({ sessionId: asked ?? 't1' });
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
	listeners = {};
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: (type: string, fn: () => void) => { listeners[type] = fn; } });
	vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	runContexts = [];
	bodies = [];
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('the name of a bulk target over its chat', () => {
	it('stands on the message on screen, goes out in no request, and is not saved on the device', async () => {
		serve(false);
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

	it('a message sent without one carries none', async () => {
		serve(false);
		await store.sendMessage('Hallo', undefined, undefined, { context: CTX });
		await settle();
		expect(users().map((m) => m.reference)).toEqual([undefined]);
	});
});
