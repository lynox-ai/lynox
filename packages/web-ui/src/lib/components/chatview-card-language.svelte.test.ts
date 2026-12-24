import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// A confirmation is one language. The engine words it in the language of the page that
// started the run and says which (`consentLanguage`); the card draws its buttons and its other
// words in that language, not in the page's current one. So a card the engine worded in German
// shows German buttons on a page set to English, and an open card keeps its words when the page
// switches its language or is reloaded. Every kind of card has the same parts in both languages.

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
vi.mock('./MarkdownRenderer.svelte', () => ({ default: () => {} }));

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

type Lang = 'de' | 'en';

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let i18n: typeof import('../i18n.svelte.js');
let contract: typeof import('../contract/prompt.js');
let buttonsOf: typeof import('../utils/consent-buttons.js');
let run: ReturnType<typeof sseStream> | undefined;
let runBodies: Array<Record<string, unknown>>;

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	i18n = await import('../i18n.svelte.js');
	contract = await import('../contract/prompt.js');
	buttonsOf = await import('../utils/consent-buttons.js');
	runBodies = [];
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
	i18n.setLocale('de');
	vi.unstubAllGlobals();
});

async function mount(): Promise<void> {
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
	svelte.flushSync();
}

/** A live question on a page in `page`: the engine asks with `extra`. */
async function ask(page: Lang, extra: Record<string, unknown>): Promise<void> {
	i18n.setLocale(page);
	const stream = sseStream();
	run = stream;
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/sessions/t1/run')) {
			runBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return new Response(stream.body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.endsWith('/sessions/t1/pending-prompt')) return json({ pending: false });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	void store.sendMessage('go');
	await settle();
	stream.send('prompt', { question: 'Mail an kunde@example.org senden?', promptId: 'p1', agent: 'lynox', ...extra });
	await settle();
	await mount();
}

/** A reload on a page in `page`: the thread's open question comes back from `/pending-prompt` with `extra`. */
async function reload(page: Lang, extra: Record<string, unknown>): Promise<void> {
	i18n.setLocale(page);
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		if (url.includes('/threads/t2/messages')) return json({ messages: [{ role: 'user', content: 'go' }], activeRun: null });
		if (url.endsWith('/sessions/t2/pending-prompt')) {
			return json({ pending: true, promptId: 'p2', promptType: 'ask_user', kind: 'single', question: 'Mail an kunde@example.org senden?', createdAt: '2026-12-22 05:00:00', ...extra });
		}
		if (url.endsWith('/sessions')) return json({ sessionId: 't2' });
		if (url.endsWith('/config')) return json({ viewer: 'owner', locks: {} });
		if (url.endsWith('/onboarding/status')) return json({ knowledgeDone: true, skipped: true, durableMemory: false, firstSessionAt: 'x' });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		return json({});
	}));
	await store.resumeThread('t2');
	await settle();
	await mount();
}

const cardButtons = (): string[] => {
	const card = target.querySelector<HTMLElement>('[data-prompt-kind="permission"]');
	if (!card) throw new Error('the card did not render — the fixture is wrong');
	return [...card.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()).filter((s) => s !== '');
};

/** Every card the engine draws, as its marker says: each kind, a Google write with each action. */
const CARDS: ReadonlyArray<{ consent: string; consentAction?: string }> = [
	...(['guard', 'deep', 'send', 'google', 'merge', 'apply', 'retire', 'plan', 'formula', 'formula-text'] as const).map((consent) => ({ consent })),
	...(['upload', 'create', 'move', 'share', 'overwrite', 'append', 'format', 'update', 'delete'] as const).map((consentAction) => ({ consent: 'google', consentAction })),
];

/** The i18n keys of a card's buttons, in order. */
function labelKeys(consent: string, consentAction?: string): string[] {
	if (consent === 'guard') return ['chat.allow', 'chat.deny'];
	if (consent === 'deep') return ['chat.consent_allow_deep', 'chat.consent_run_balanced', 'chat.consent_cancel'];
	return buttonsOf.consentButtons(consent as never, consentAction as never).map((b) => b.label);
}

describe('every kind of confirmation has the same parts in both languages', () => {
	for (const c of CARDS) {
		const name = c.consentAction ? `${c.consent} (${c.consentAction})` : c.consent;
		it(`${name}: drawn in the language it was worded in, whatever the page's`, async () => {
			const options = [...contract.CONSENT_KEYS[c.consent as keyof typeof contract.CONSENT_KEYS]];
			const drawn: Record<Lang, string[]> = { de: [], en: [] };
			for (const [page, worded] of [['en', 'de'], ['de', 'en']] as const) {
				await ask(page, { options, ...c, consentLanguage: worded });
				drawn[worded] = cardButtons();
				svelte.unmount(component!);
				component = undefined;
				run?.close();
				store.newChat();
			}
			const keys = labelKeys(c.consent, c.consentAction);
			for (const lang of ['de', 'en'] as const) {
				// Each button in the card's language, translated: no key shows raw.
				expect(drawn[lang], lang).toEqual(keys.map((k) => i18n.tIn(lang, k)));
				for (const k of keys) expect(i18n.tIn(lang, k), `${lang} ${k}`).not.toBe(k);
			}
			// The same parts in both: as many buttons, each sending the same key.
			expect(drawn.de.length).toBe(keys.length);
			expect(drawn.en.length).toBe(keys.length);
			expect(drawn.de, 'positive control: the two languages differ').not.toEqual(drawn.en);
		});
	}
});

describe('an open card keeps its language', () => {
	it('when the page switches its language', async () => {
		await ask('en', { options: ['send', 'cancel'], consent: 'send', consentLanguage: 'de' });
		const before = cardButtons();
		expect(before).toEqual([i18n.tIn('de', 'chat.consent.send'), i18n.tIn('de', 'chat.consent_cancel')]);
		i18n.setLocale('de');
		svelte.flushSync();
		i18n.setLocale('en');
		svelte.flushSync();
		await settle();
		expect(cardButtons()).toEqual(before);
	});

	it('after a reload on a page in the other language', async () => {
		await reload('en', { options: ['allow', 'deny'], consent: 'guard', consentLanguage: 'de' });
		expect(cardButtons()).toEqual([i18n.tIn('de', 'chat.allow'), i18n.tIn('de', 'chat.deny')]);
		i18n.setLocale('de');
		svelte.flushSync();
		await settle();
		expect(cardButtons()).toEqual([i18n.tIn('de', 'chat.allow'), i18n.tIn('de', 'chat.deny')]);
	});

	it('its countdown is in its language too', async () => {
		await ask('en', { options: ['send', 'cancel'], consent: 'send', consentLanguage: 'de', timeoutMs: 30 * 60_000, expiresInMs: 30 * 60_000 });
		const expiry = target.querySelector('[data-prompt-expiry]')?.textContent ?? '';
		expect(expiry).not.toBe('');
		const n = /\d+/.exec(expiry)?.[0] ?? '';
		expect(expiry).toBe(i18n.tfIn('de', 'chat.prompt_expires_min', { n }));
		expect(expiry).not.toBe(i18n.tfIn('en', 'chat.prompt_expires_min', { n }));
	});

	it('the bar above the input speaks it too', async () => {
		await ask('en', { options: ['allow', 'deny'], consent: 'guard', consentLanguage: 'de' });
		const bar = target.querySelector('[data-prompt-anchor-deny]');
		expect(bar?.textContent?.trim()).toBe(i18n.tIn('de', 'chat.deny'));
		expect(i18n.tIn('de', 'chat.deny')).not.toBe(i18n.tIn('en', 'chat.deny'));
	});

	it('the line that says who asks speaks it too', async () => {
		await ask('en', { options: ['allow', 'deny'], consent: 'guard', consentLanguage: 'de', subagent: true, subagent_name: 'helper', workflow_name: 'Report', step_id: 's1' });
		const card = target.querySelector<HTMLElement>('[data-prompt-kind="permission"]');
		const text = card?.textContent ?? '';
		expect(text).toContain(i18n.tIn('de', 'chat.prompt_origin_subagent'));
		expect(text).toContain(i18n.tfIn('de', 'chat.prompt_origin_workflow', { name: 'Report' }));
		expect(text).toContain(i18n.tfIn('de', 'chat.prompt_origin_step', { id: 's1' }));
		expect(text).not.toContain(i18n.tIn('en', 'chat.prompt_origin_subagent'));
	});

	it('a link in its text that is not checked reads in its language', async () => {
		await ask('en', { question: 'Mail senden mit [Angebot](https://unknown.example/a)?', options: ['send', 'cancel'], consent: 'send', consentLanguage: 'de' });
		const question = target.querySelector<HTMLElement>('[data-prompt-kind="permission"] [data-prompt-question]');
		expect(question?.textContent).toContain(i18n.tfIn('de', 'markdown.link_unchecked', { text: 'Angebot', address: 'unknown.example/a' }));
	});

	it('a card from an engine that does not say its language uses the page\'s, as before', async () => {
		await ask('en', { options: ['send', 'cancel'], consent: 'send' });
		expect(cardButtons()).toEqual([i18n.tIn('en', 'chat.consent.send'), i18n.tIn('en', 'chat.consent_cancel')]);
	});

	it('a language the page has no words for is no language', async () => {
		await ask('en', { options: ['send', 'cancel'], consent: 'send', consentLanguage: 'fr' });
		expect(cardButtons()).toEqual([i18n.tIn('en', 'chat.consent.send'), i18n.tIn('en', 'chat.consent_cancel')]);
	});
});

describe('the run says the page\'s language', () => {
	for (const page of ['de', 'en'] as const) {
		it(`${page}: the run request carries it`, async () => {
			await ask(page, { options: ['send', 'cancel'], consent: 'send', consentLanguage: page });
			expect(runBodies[0]?.['page_language']).toBe(page);
		});
	}
});
