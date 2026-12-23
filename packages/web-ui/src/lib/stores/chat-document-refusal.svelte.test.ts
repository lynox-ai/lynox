// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A document the engine did not read, because every reader was busy (503
// `document_busy`) or its reading passed the time or memory limit (422 `document_limit`), is
// answered with a sentence that names the file, in the reader's language, verbatim.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

const NAME = 'Jahresabschluss 2026 mit allen Anhängen und Belegen für die Revision, endgültige Fassung.pdf';
const BUSY_DE = `„${NAME}“ wurde nicht gelesen: Gerade werden schon andere Dokumente gelesen. Lade es gleich noch einmal hoch.`;
const BUSY_EN = `“${NAME}” was not read: other documents are being read right now. Upload it again in a moment.`;
const LIMIT_DE = `„${NAME}“ liess sich nicht lesen: Das Lesen hat zu lange gedauert oder zu viel Speicher gebraucht. Exportiere das Dokument als Text und lade diesen hoch.`;
const LIMIT_EN = `“${NAME}” could not be read: reading it took too long or needed too much memory. Export the document as text and upload that.`;

let store: Store;
let i18n: typeof import('../i18n.svelte.js');

let runs = 0;
function serve(run: Response): void {
	runs = 0;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/run')) { runs++; return run.clone(); }
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		return json({ messages: [], activeRun: null });
	}));
}

beforeEach(async () => {
	const saved = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => { saved.set(k, String(v)); },
		removeItem: (k: string) => { saved.delete(k); },
		clear: () => { saved.clear(); },
		key: (i: number) => [...saved.keys()][i] ?? null,
		get length() { return saved.size; },
	});
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('window', { addEventListener: () => {} });
	vi.resetModules();
	store = await import('./chat.svelte.js');
	i18n = await import('../i18n.svelte.js');
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a document the engine did not read', () => {
	it('holds both sentences verbatim in German and English', () => {
		i18n.setLocale('de');
		expect(i18n.tf('chat.document_busy', { name: NAME })).toBe(BUSY_DE);
		expect(i18n.tf('chat.document_limit', { name: NAME })).toBe(LIMIT_DE);
		i18n.setLocale('en');
		expect(i18n.tf('chat.document_busy', { name: NAME })).toBe(BUSY_EN);
		expect(i18n.tf('chat.document_limit', { name: NAME })).toBe(LIMIT_EN);
	});

	it.each([
		['de', 503, 'document_busy', BUSY_DE],
		['en', 503, 'document_busy', BUSY_EN],
		['de', 422, 'document_limit', LIMIT_DE],
		['en', 422, 'document_limit', LIMIT_EN],
	] as const)('in %s, a %i with %s shows the sentence naming the file', async (locale, status, code, sentence) => {
		i18n.setLocale(locale);
		serve(json({ error: 'not read', code, name: NAME }, status));
		await store.sendMessage('Lies das');
		await settle();
		expect(store.getChatError()).toBe(sentence);
	});

	it('sends a document no reader took once, without the retry a 503 otherwise gets', async () => {
		i18n.setLocale('en');
		serve(json({ error: 'not read', code: 'document_busy', name: NAME }, 503));
		await store.sendMessage('Lies das');
		await settle();
		expect(runs).toBe(1);
		expect(store.getChatError()).toBe(BUSY_EN);
	});

	it('shows a file name that reads like a link as written, not as a link', async () => {
		i18n.setLocale('en');
		serve(json({ error: 'not read', code: 'document_busy', name: '[Rechnung](https://example.invalid/x).pdf' }, 503));
		await store.sendMessage('Lies das');
		await settle();
		const shown = store.getChatError() ?? '';
		expect(shown).toContain('[Rechnung] (https://example.invalid/x).pdf');
		expect(/\[[^\]]+\]\(/.test(shown)).toBe(false);
	});

	it('takes neither code on another status: a 503 document_limit is not the limit sentence', async () => {
		i18n.setLocale('en');
		serve(json({ error: 'not read', code: 'document_limit', name: NAME }, 503));
		await store.sendMessage('Lies das');
		await settle();
		expect(store.getChatError()).not.toBe(LIMIT_EN);
	});
});
