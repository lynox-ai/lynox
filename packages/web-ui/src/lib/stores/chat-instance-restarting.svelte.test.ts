// Runs in the browser-compile project (vitest.config.ts): Svelte state behaves as in the browser.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A send that reaches the server while it restarts is refused with 503 and the code
// `instance_restarting`: the message was not run, and sending it again in a moment is all there is
// to do. The chat says so, instead of the generic text that points at the settings.

type Store = typeof import('./chat.svelte.js');

vi.mock('./toast.svelte.js', () => ({ addToast: () => 1 }));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const SERVER_TEXT = 'The instance is restarting, so the message was not run. Send it again in a moment.';
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

/** The sentences, verbatim. */
const SENTENCE = {
	de: 'Die Instanz startet gerade neu. Deine Nachricht wurde nicht ausgeführt; schick sie in einem Moment nochmal.',
	en: 'The instance is restarting. Your message was not run; send it again in a moment.',
} as const;

let store: Store;
let runCalls: number;

function serve(run: (n: number) => Response): void {
	runCalls = 0;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.endsWith('/run')) return run(++runCalls);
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
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a send the server refuses while it restarts', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`${lang}: says the instance is restarting and the message was not run, and leaves the message to send again`, async () => {
			const { setLocale } = await import('../i18n.svelte.js');
			setLocale(lang);
			serve(() => json({ error: SERVER_TEXT, code: 'instance_restarting' }, 503));

			await store.sendMessage('hallo');
			await settle();

			expect(store.getChatError()).toBe(SENTENCE[lang]);
			const mine = store.getMessages().filter((m) => m.role === 'user');
			expect(mine.map((m) => m.failed), 'the message stays, marked for a tap to send again').toEqual([true]);
		});
	}

	it('is not sent a second time to the restarting instance: the first answer\'s reason stands', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		// A second send would meet a proxy's 502 without the code, as an instance going away answers.
		serve((n) => (n === 1 ? json({ error: SERVER_TEXT, code: 'instance_restarting' }, 503) : new Response('Bad Gateway', { status: 502 })));

		await store.sendMessage('hallo');
		await settle();

		expect(runCalls, 'sent once').toBe(1);
		expect(store.getChatError()).toBe(SENTENCE.en);
	});

	it('control: a 503 without that code keeps the generic text', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('de');
		serve(() => json({ error: SERVER_TEXT }, 503));

		await store.sendMessage('hallo');
		await settle();

		expect(store.getChatError()).toBe(t('chat.error_start'));
	});

	it('reads the code only on a 503: another status carrying it keeps the generic text', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('de');
		serve(() => json({ error: SERVER_TEXT, code: 'instance_restarting' }, 500));

		await store.sendMessage('hallo');
		await settle();

		expect(store.getChatError()).toBe(t('chat.error_start'));
	});
});
