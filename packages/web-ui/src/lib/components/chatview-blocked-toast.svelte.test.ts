import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readable } from 'svelte/store';

// A run the engine blocked before the model raises a toast. When the chat's note already carries
// the reason (`done` marks the result as the engine's `run_blocked` notice), the toast only points
// there instead of repeating the sentence. Without that note the toast carries the reason itself,
// and a reason too long for it is cut after a whole word and marked with "…".

const CLIENT_ENTRY = vi.hoisted(() => {
	const { createRequire: req } = require('node:module') as typeof import('node:module');
	const { dirname: dir, join: jn } = require('node:path') as typeof import('node:path');
	return jn(dir(req(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
});
vi.mock('svelte', async () => import(/* @vite-ignore */ CLIENT_ENTRY));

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

const SHORT = 'Abrechnungsdienst nicht erreichbar. Versuch es gleich noch einmal.';
// 248 characters: past the toast's 200, and the 200th character falls inside "erneut".
const LONG = 'Der Abrechnungsdienst ist leider gerade nicht erreichbar, darum hat lynox diese Nachricht nicht an das KI-Modell geschickt. Sobald der Dienst wieder antwortet, prüft lynox zuerst den Guthabenstand erneut und du kannst die Nachricht nochmals senden.';

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

/** One turn whose stream is a `run_blocked` warning with `detail`, then `done` (with the engine's
 *  `notice`, when given). */
async function blockedTurn(detail: string, prefix: string, notice?: string): Promise<void> {
	const enc = new TextEncoder();
	const warning = { code: 'run_blocked', detail, agent: 'lynox' };
	const done = { result: `${prefix}${detail}`, ...(notice ? { notice } : {}) };
	const body = `event: warning\ndata: ${JSON.stringify(warning)}\n\nevent: done\ndata: ${JSON.stringify(done)}\n\n`;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 'blocked' });
		if (url.endsWith('/run')) return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		if (url.endsWith('/onboarding/status')) return json({ knowledgeDone: true, skipped: true, durableMemory: false, firstSessionAt: 'x' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		return json({});
	}));
	const store = await import('../stores/chat.svelte.js');
	await store.sendMessage('Werte aus');
	await settle();
}

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	(await import('../stores/settings-viewer.svelte.js')).resetSettingsViewer();
	(await import('../i18n.svelte.js')).setLocale('de');
	toasts.length = 0;
});

afterEach(async () => {
	vi.unstubAllGlobals();
	localStorage.clear();
	(await import('../stores/chat.svelte.js')).newChat();
	(await import('../i18n.svelte.js')).setLocale('de');
});

describe('the toast of a blocked run', () => {
	it('only points to the chat when the note carries the reason, in German', async () => {
		// Kills: the toast repeating the reason next to the note that already shows it.
		await blockedTurn(SHORT, 'Lauf blockiert: ', 'run_blocked');
		expect(toasts).toEqual(['Anfrage blockiert. Den Grund siehst du im Chat.']);
		expect(toasts[0]).toBe('Anfrage blockiert. Den Grund siehst du im Chat.');
	});

	it('only points to the chat when the note carries the reason, in English', async () => {
		// Kills: a pointer sentence without its English line.
		(await import('../i18n.svelte.js')).setLocale('en');
		await blockedTurn(SHORT, 'Run blocked: ', 'run_blocked');
		expect(toasts).toHaveLength(1);
		expect(toasts[0]).toBe('Request blocked. The reason is in the chat.');
	});

	it('carries a short reason whole when no note shows it', async () => {
		// Kills: the pointer sentence raised without a note to point to.
		await blockedTurn(SHORT, 'Run blocked: ');
		expect(toasts).toHaveLength(1);
		expect(toasts[0]).toBe(`Anfrage blockiert: ${SHORT}`);
	});

	it('cuts a long reason after a whole word and marks the cut, when no note shows it', async () => {
		// Kills: cutting at the 200th character (mid-word, "ern"), and a cut without "…".
		expect(LONG.length).toBeGreaterThan(200);
		await blockedTurn(LONG, 'Run blocked: ');
		expect(toasts).toHaveLength(1);
		expect(toasts[0]).toBe('Anfrage blockiert: Der Abrechnungsdienst ist leider gerade nicht erreichbar, darum hat lynox diese Nachricht nicht an das KI-Modell geschickt. Sobald der Dienst wieder antwortet, prüft lynox zuerst den Guthabenstand…');
	});
});

describe('cutAtWord', () => {
	it('keeps a text within the limit as it is, and cuts a longer one after its last whole word', async () => {
		const { cutAtWord } = await import('../stores/blocked-toast.js');
		expect(cutAtWord('eins zwei drei', 14)).toBe('eins zwei drei');
		expect(cutAtWord('eins zwei drei', 12)).toBe('eins zwei…');
		expect(cutAtWord('eins, zwei drei', 7)).toBe('eins…');
		expect(cutAtWord('eins zwei drei', 9)).toBe('eins zwei…');
		expect(cutAtWord('Donaudampfschifffahrt', 10)).toBe('Donaudampf…');
		// A cut inside one long word that would split a surrogate pair drops its lone first half.
		expect(cutAtWord('abc\u{1F600}def', 4)).toBe('abc…');
	});
});

describe('the toast of a blocked run read through a re-attach', () => {
	it('carries the reason, raised at the stream\'s done', async () => {
		// The re-attach reader handles `done` itself, without passing it on. Kills: a toast held for
		// `done` that this reader never raises.
		const enc = new TextEncoder();
		const warning = { code: 'run_blocked', detail: SHORT, agent: 'lynox' };
		const done = { result: `Run blocked: ${SHORT}`, notice: 'run_blocked' };
		let threadRead = false;
		const body = `id: 1\nevent: warning\ndata: ${JSON.stringify(warning)}\n\nid: 2\nevent: done\ndata: ${JSON.stringify(done)}\n\n`;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			const url = String(input);
			// Live at the first read only: the reconcile after `done` reads the thread again.
			if (url.endsWith('/threads/t9/messages')) {
				const live = !threadRead;
				threadRead = true;
				return json({ messages: [{ role: 'user', content: 'Werte aus' }], ...(live ? { activeRun: { runId: 'r9', status: 'running', lastPersistedSeq: 0 } } : {}) });
			}
			if (url.endsWith('/threads/t9')) return json({ thread: null });
			if (url.endsWith('/sessions')) return json({ sessionId: 't9' });
			if (url.includes('/runs/r9/stream')) return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			if (url.endsWith('/runs/active')) return json({ runs: [] });
			return json({});
		}));
		const store = await import('../stores/chat.svelte.js');
		await store.resumeThread('t9');
		await settle();
		expect(toasts).toEqual([`Anfrage blockiert: ${SHORT}`]);
	});
});
