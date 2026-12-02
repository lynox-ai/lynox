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
const RESTORE_TEXT = 'A migration restore is in progress; the instance restarts in a moment.';
const RESTORE_SENTENCE = {
	de: 'Die Instanz spielt gerade Daten ein und startet danach neu. Deine Nachricht wurde nicht ausgeführt; schick sie nochmal, sobald das fertig ist.',
	en: 'The instance is restoring data and will restart afterwards. Your message was not run; send it again once that is done.',
} as const;
const UNRESPONSIVE = {
	de: 'Die Instanz hat nicht geantwortet, vielleicht startet sie gerade neu. Schick deine Nachricht in einem Moment nochmal.',
	en: 'The instance did not respond; it may be restarting. Send your message again in a moment.',
} as const;
const refused = (): Response => json({ error: SERVER_TEXT, code: 'instance_restarting' }, 503);

/** Sends with the clock in hand and runs it on in steps; says whether the send was over within
 *  them. The caller asserts it, so a send that never ends fails the test that it belongs to. */
async function sendOnTheClock(stepMs: number, steps: number): Promise<boolean> {
	let over = false;
	const sent = store.sendMessage('hallo').finally(() => { over = true; });
	for (let i = 0; i < steps && !over; i++) await vi.advanceTimersByTimeAsync(stepMs);
	if (!over) return false;
	await sent;
	await vi.advanceTimersByTimeAsync(stepMs);
	return true;
}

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
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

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

	it('a 503 without that code says the instance did not respond, not the generic text', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('de');
		serve(() => json({ error: SERVER_TEXT }, 503));

		await store.sendMessage('hallo');
		await settle();

		expect(store.getChatError()).toBe(UNRESPONSIVE.de);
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

describe('a send that a proxy answers with 502 or 503 and no code', () => {
	for (const [lang, status] of [['en', 503], ['en', 502], ['de', 502]] as const) {
		it(`${lang}, ${status}: after the retry, says the instance did not respond, and leaves the message to send again`, async () => {
			const { setLocale } = await import('../i18n.svelte.js');
			setLocale(lang);
			vi.useFakeTimers();
			serve(() => new Response('Bad Gateway', { status }));

			expect(await sendOnTheClock(1000, 40), 'the send is over within 40000 ms on the clock').toBe(true);

			expect(runCalls, 'the first send and its one retry').toBe(2);
			expect(store.getChatError()).toBe(UNRESPONSIVE[lang]);
			const mine = store.getMessages().filter((m) => m.role === 'user');
			expect(mine.map((m) => m.failed), 'the message stays, marked for a tap to send again').toEqual([true]);
		});
	}

	it('a 503 with sign-in text is still a sign-in error', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve(() => json({ error: 'invalid_api_key' }, 503));

		expect(await sendOnTheClock(1000, 40), 'the send is over within 40000 ms on the clock').toBe(true);

		expect(store.getChatError()).toBe(t('chat.error_auth'));
		expect(store.getAuthError()).toBe(true);
	});

	it('control: a 503 that refuses to open the session keeps the generic text', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('en');
		runCalls = 0;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith('/run')) { runCalls++; return json({}); }
			if (url.endsWith('/sessions')) return json({ error: 'Service Unavailable' }, 503);
			if (url.endsWith('/runs/active')) return json({ runs: [] });
			return json({ messages: [], activeRun: null });
		}));

		await store.sendMessage('hallo');
		await settle();

		expect(runCalls, 'no run without a session').toBe(0);
		expect(store.getChatError()).toBe(t('chat.error_start'));
	});

	it('control: a 503 read out of a reply\'s text comes from the AI service and keeps the generic text', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('en');
		const sse = '503 {"type":"error","error":{"type":"api_error","message":"upstream"}}';
		serve(() => new Response(`event: text\ndata: ${JSON.stringify({ text: sse })}\n\nevent: done\ndata: {}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

		await store.sendMessage('hallo');
		await settle();

		expect(store.getChatError()).toBe(t('chat.error_start'));
	});
});

describe('a send the server refuses while it restores data', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`${lang}: says the instance restores data and the message was not run, and leaves the message to send again`, async () => {
			const { setLocale } = await import('../i18n.svelte.js');
			setLocale(lang);
			serve(() => json({ error: RESTORE_TEXT, code: 'instance_restoring' }, 503));

			await store.sendMessage('hallo');
			await settle();

			expect(store.getChatError()).toBe(RESTORE_SENTENCE[lang]);
			const mine = store.getMessages().filter((m) => m.role === 'user');
			expect(mine.map((m) => m.failed), 'the message stays, marked for a tap to send again').toEqual([true]);
		});
	}

	it('is not sent a second time either', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		serve((n) => (n === 1 ? json({ error: RESTORE_TEXT, code: 'instance_restoring' }, 503) : new Response('Bad Gateway', { status: 502 })));

		await store.sendMessage('hallo');
		await settle();

		expect(runCalls, 'sent once').toBe(1);
		expect(store.getChatError()).toBe(RESTORE_SENTENCE.en);
	});
});

describe('the refusal reached by way of a retry', () => {
	it('after a 429 and its one retry, the refusal says the instance is restarting', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve((n) => (n === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '1' } }) : refused()));

		expect(await sendOnTheClock(500, 20), 'the send is over within 10000 ms on the clock').toBe(true);

		expect(runCalls, 'the first send and its retry, and no third').toBe(2);
		expect(store.getChatError()).toBe(SENTENCE.en);
	});

	it('after waiting on a busy chat (409), the refusal says the instance is restarting', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve((n) => (n === 1 ? json({ error: 'A run is already in progress' }, 409) : refused()));

		expect(await sendOnTheClock(1000, 20), 'the send is over within 20000 ms on the clock').toBe(true);

		expect(runCalls, 'the first send and one poll').toBe(2);
		expect(store.getChatError()).toBe(SENTENCE.en);
		const mine = store.getMessages().filter((m) => m.role === 'user');
		expect(mine.map((m) => [m.queued ?? false, m.failed]), 'no longer waiting, marked for a tap').toEqual([[false, true]]);
	});
});

describe('which codes decide before the text', () => {
	it('a 503 with another code the chat knows does not step in front of the sign-in check', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve(() => json({ error: 'authentication failed', code: 'stream_incomplete' }, 503));

		expect(await sendOnTheClock(500, 20), 'the send is over within 10000 ms on the clock').toBe(true);

		expect(store.getChatError()).toBe(t('chat.error_auth'));
		expect(store.getAuthError()).toBe(true);
	});

	it('a 500 with sign-in text and the restart code is a sign-in error', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('en');
		serve(() => json({ error: 'invalid_api_key', code: 'instance_restarting' }, 500));

		await store.sendMessage('hallo');
		await settle();

		expect(store.getChatError()).toBe(t('chat.error_auth'));
		expect(store.getAuthError()).toBe(true);
	});
});

describe('an error answer whose body never ends', () => {
	it('does not hold the send: past the bound the status decides, and the message is marked', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve(() => new Response(new ReadableStream<Uint8Array>({ start() { /* never sends, never closes */ } }), { status: 502 }));

		expect(await sendOnTheClock(1000, 40), 'the send is over within 40000 ms on the clock').toBe(true);

		expect(store.getIsStreaming(), 'the send is over').toBe(false);
		expect(runCalls, 'the first send and its one retry').toBe(2);
		expect(store.getChatError()).toBe(UNRESPONSIVE.en);
		const mine = store.getMessages().filter((m) => m.role === 'user');
		expect(mine.map((m) => m.failed)).toEqual([true]);
	});

	it('control: the same answer with a body that ends is read as before', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve(() => new Response('Bad Gateway', { status: 502 }));

		expect(await sendOnTheClock(1000, 40), 'the send is over within 40000 ms on the clock').toBe(true);

		expect(store.getIsStreaming()).toBe(false);
		expect(store.getChatError()).toBe(UNRESPONSIVE.en);
		expect(store.getChatErrorDetail(), 'the body was read').toBe('Bad Gateway');
	});

	let letGo = 0;
	const endless = (status: number): Response =>
		new Response(new ReadableStream<Uint8Array>({ start() { /* never sends, never closes */ }, cancel() { letGo++; } }), { status });

	it('lets go of each answer whose body never ends, so its connection is free again', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		letGo = 0;
		serve(() => endless(503));

		expect(await sendOnTheClock(1000, 40), 'the send is over within 40000 ms on the clock').toBe(true);

		expect(runCalls).toBe(2);
		expect(letGo, 'both answers, the first and its retry').toBe(2);
	});

	it('a 503 whose body never ends does not hold the send either, and keeps the status as its detail', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve(() => endless(503));

		expect(await sendOnTheClock(1000, 40), 'the send is over within 40000 ms on the clock').toBe(true);

		expect(store.getIsStreaming(), 'the send is over').toBe(false);
		expect(runCalls, 'the first send and its one retry').toBe(2);
		expect(store.getChatError()).toBe(UNRESPONSIVE.en);
		expect(store.getChatErrorDetail()).toBe('HTTP 503');
	});

	it('a 409 whose body never ends is waited on as a busy chat, and the refusal after it still reads', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		vi.useFakeTimers();
		serve((n) => (n === 1 ? endless(409) : refused()));

		// Its body is read once for both review checks: one bound and one poll, not a bound per check.
		expect(await sendOnTheClock(1000, 10), 'the send is over within 10000 ms on the clock').toBe(true);

		expect(store.getIsStreaming(), 'the send is over').toBe(false);
		expect(runCalls, 'the first send and one poll').toBe(2);
		expect(store.getChatError()).toBe(SENTENCE.en);
	});
});
