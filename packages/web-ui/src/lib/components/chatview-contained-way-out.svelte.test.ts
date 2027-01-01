import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';

// The way out of a chat that only reads, as ChatView draws it: the line under the run that made
// the chat read-only, the bar above the input while it stays so, the button under a refused store
// write, bulk plan or call of another service (keyed on the reason, not on the text), and the new
// chat it opens with the user's words in the input, unsent.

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
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string }) => {
		const el = document.createElement('div');
		el.className = 'md-probe';
		el.textContent = props.content;
		anchor.before(el);
	},
}));

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let store: typeof import('../stores/chat.svelte.js');
let contained: boolean;
let runBodies: Array<Record<string, unknown>>;
/** What `GET /api/config` answers: the line of a chat opened from a read-only one reads it. */
let config: Record<string, unknown>;
let configStatus: number;

function serve(events: Array<[string, Record<string, unknown>]>): void {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/sessions')) return json({ sessionId: 't1' });
		if (url.endsWith('/run')) {
			runBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			const enc = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(c) {
					// The chips come as the server sends them: the engine's call after `done`.
					const chips = ([name, data]: [string, Record<string, unknown>]): boolean => name === 'tool_call' && data['name'] === 'suggest_follow_ups';
					const send = ([name, data]: [string, Record<string, unknown>]): void => c.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify({ agent: 'lynox', ...data })}\n\n`));
					events.filter((e) => !chips(e)).forEach(send);
					c.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ agent: 'lynox' })}\n\n`));
					events.filter(chips).forEach(send);
					c.close();
				},
			});
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}
		if (url.endsWith('/threads/t1')) return json({ thread: { skip_extraction: contained ? 1 : 0, contained } });
		if (url.endsWith('/runs/active')) return json({ runs: [] });
		if (url.endsWith('/threads/t1/messages')) return json({ messages: [] });
		if (url.endsWith('/artifacts')) return json({ artifacts: [] });
		if (url.endsWith('/config')) return json(config, configStatus);
		return json({});
	}));
}

/** One refused call, with the reason the engine streams (or none). */
const refused = (contained?: string): Array<[string, Record<string, unknown>]> => [
	['tool_call', { name: 'http_request', input: { url: 'https://shop.myshopify.com/admin/api/2025-01/products/1.json', method: 'PUT' } }],
	['tool_result', { name: 'http_request', result: 'Not sent: this chat only reads.', isError: true, ...(contained ? { contained } : {}) }],
];

async function turnThenRender(text: string, events: Array<[string, Record<string, unknown>]>): Promise<void> {
	serve(events);
	await store.sendMessage(text, undefined, undefined, { typed: true });
	await settle();
	const { default: ChatView } = await import('./ChatView.svelte');
	component = svelte.mount(ChatView, { target });
	svelte.flushSync();
	await settle();
}

const buttons = (): Element[] => [...target.querySelectorAll('[data-plan-new-chat]')];
const inHistory = (): Element[] => buttons().filter((b) => !b.closest('[data-contained-bar]'));

beforeEach(async () => {
	vi.stubGlobal('navigator', { onLine: true });
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	store = await import('../stores/chat.svelte.js');
	target = document.createElement('div');
	document.body.appendChild(target);
	contained = false;
	runBodies = [];
	config = {};
	configStatus = 200;
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
	store.newChat();
	vi.unstubAllGlobals();
});

describe('ChatView in a chat that only reads', () => {
	it('shows the line under the run that made it read-only, and the bar above the input', async () => {
		contained = true;
		await turnThenRender('Zeig mir Produkte mit schwachen Beschreibungen', []);
		expect(target.querySelectorAll('[data-contained-notice]')).toHaveLength(1);
		// Inside the answer it belongs to, not a bubble of its own.
		expect(target.querySelector('[data-contained-notice]')?.closest('.ai-message-wrap')).not.toBeNull();
		expect(target.querySelector('[data-contained-bar]')).not.toBeNull();
	});

	it('shows neither in a chat that does not', async () => {
		await turnThenRender('Hallo', []);
		expect(target.querySelector('[data-contained-notice]')).toBeNull();
		expect(target.querySelector('[data-contained-bar]')).toBeNull();
		expect(buttons()).toEqual([]);
	});

	/** A chat the first run made read-only, then a second run with these events. */
	async function laterRun(events: Array<[string, Record<string, unknown>]>): Promise<void> {
		contained = true;
		await turnThenRender('Zeig mir Produkte', []);
		expect(inHistory(), 'positive control: the line carries one').toHaveLength(1);
		serve(events);
		await store.sendMessage('Verbessere die', undefined, undefined, { typed: true });
		await settle();
		svelte.flushSync();
	}

	it('puts the button under a refused store write, keyed on the reason', async () => {
		await laterRun(refused('contained_write'));
		// The line under the first answer carries one, the refused reply its own.
		expect(inHistory()).toHaveLength(2);
	});

	it('puts the button under a refused bulk plan', async () => {
		await laterRun(refused('contained_plan'));
		expect(inHistory()).toHaveLength(2);
	});

	it('adds no second button when the refusal is in the run whose line carries one', async () => {
		contained = true;
		await turnThenRender('Verbessere die', refused('contained_write'));
		expect(target.querySelectorAll('[data-contained-notice]'), 'positive control: the line is there').toHaveLength(1);
		expect(inHistory()).toHaveLength(1);
	});

	it('puts the button under a refused call of another service or tool', async () => {
		await laterRun(refused('contained_call'));
		expect(inHistory()).toHaveLength(2);
	});

	it('puts none under a refusal whose text alone says so', async () => {
		await laterRun(refused());
		expect(inHistory(), 'only the line carries one').toHaveLength(1);
	});

	it('opens a new chat with the user\'s words in the input, unsent, and the line that says where it came from', async () => {
		contained = true;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		const sent = runBodies.length;
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		const input = target.querySelector('textarea') as HTMLTextAreaElement;
		expect(input.value).toBe('Verbessere die Beschreibungen');
		expect(runBodies.length, 'nothing is sent by opening it').toBe(sent);
		expect(target.querySelector('[data-contained-bar]')).toBeNull();
		expect(target.querySelector('[data-contained-origin]')).not.toBeNull();
		expect(target.querySelector('[data-contained-removed-hidden]')).toBeNull();
	});

	it('says under the bar\'s button that only what the user wrote comes along', async () => {
		contained = true;
		await turnThenRender('Verbessere die Beschreibungen', []);
		const note = target.querySelector('[data-contained-bar] [data-plan-new-chat-note]');
		expect(note?.textContent).toMatch(/^(In den neuen Chat kommt nur mit, was du geschrieben hast\. Brauchst du einen Text von lynox, kopiere ihn vorher\.|Only what you wrote goes to the new chat\. If you need a text from lynox, copy it first\.)$/);
		// Once, in the bar; not again under the button in the history.
		expect(target.querySelectorAll('[data-plan-new-chat-note]')).toHaveLength(1);
	});

	it('shows no such line in a chat that does not only read', async () => {
		await turnThenRender('Hallo', []);
		expect(target.querySelector('[data-plan-new-chat-note]')).toBeNull();
	});

	it('says in the new chat that the input holds the user\'s messages, only while it still holds them', async () => {
		contained = true;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		const note = (): Element | null => target.querySelector('[data-contained-origin] [data-contained-input-note]');
		expect(note()?.textContent).toMatch(/Im Eingabefeld stehen deine Nachrichten|The input holds your messages/);
		const input = target.querySelector('textarea') as HTMLTextAreaElement;
		// Pasted or retyped: the input no longer holds what was carried over, so the line would be wrong.
		input.value = 'Kürze jede Beschreibung auf drei Sätze.';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		svelte.flushSync();
		expect(note(), 'a changed input').toBeNull();
		input.value = '';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		svelte.flushSync();
		expect(note(), 'an emptied input').toBeNull();
	});

	it('promises the bulk run in that line only where this instance runs one that reads the store', async () => {
		const openWith = async (cfg: Record<string, unknown>): Promise<string> => {
			contained = true;
			await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
			config = cfg;
			(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
			svelte.flushSync();
			await settle();
			return target.querySelector('[data-contained-origin-line]')?.textContent ?? '';
		};
		const { t } = await import('../i18n.svelte.js');
		const open = await openWith({ managed: 'managed', bulk_runs: { on: true, source: 'control-plane', shopify: true } });
		expect(open).toBe(t('contained.origin_line'));
		svelte.unmount(component!); component = undefined; store.newChat();
		const closed = await openWith({ managed: 'managed', bulk_runs: { on: true, source: 'control-plane', shopify: false } });
		expect(closed).toBe([t('contained.origin_line_off'), t('contained.way_support'), t('contained.origin_line_draft')].join(' '));
	});

	const OPEN_CONFIG = { managed: 'managed', bulk_runs: { on: true, source: 'control-plane', shopify: true } };
	const CLOSED_CONFIG = { managed: 'managed', bulk_runs: { on: true, source: 'control-plane', shopify: false } };
	const originLine = (): string | null => target.querySelector('[data-contained-origin-line]')?.textContent ?? null;
	/** In the view already mounted: a contained chat again, then "Plan in a new chat". */
	async function openAgain(): Promise<void> {
		serve(refused('contained_write'));
		await store.sendMessage('Verbessere die Beschreibungen', undefined, undefined, { typed: true });
		await settle();
		svelte.flushSync();
		store.planInNewChat();
		svelte.flushSync();
		await settle();
	}

	it('shows no line when the config cannot be read', async () => {
		contained = true;
		config = OPEN_CONFIG;
		configStatus = 500;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		store.planInNewChat();
		svelte.flushSync();
		await settle();
		expect(target.querySelector('[data-contained-origin]'), 'positive control: the chat came from a read-only one').not.toBeNull();
		expect(originLine()).toBeNull();
	});

	it('reads the config again when such a chat opens again in the same view', async () => {
		const { t } = await import('../i18n.svelte.js');
		contained = true;
		config = OPEN_CONFIG;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		store.planInNewChat();
		svelte.flushSync();
		await settle();
		expect(originLine()).toBe(t('contained.origin_line'));
		store.newChat();
		svelte.flushSync();
		await settle();
		expect(originLine()).toBeNull();
		config = CLOSED_CONFIG;
		await openAgain();
		expect(originLine()).toBe([t('contained.origin_line_off'), t('contained.way_support'), t('contained.origin_line_draft')].join(' '));
	});

	it('keeps the newer config read when an older one answers after it', async () => {
		const { t } = await import('../i18n.svelte.js');
		contained = true;
		config = OPEN_CONFIG;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		let release!: () => void;
		const held = new Promise<void>((r) => { release = r; });
		const served = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
			if (!String(input).endsWith('/config')) return served(input, init);
			const answer = config;
			await held;
			return json(answer);
		}));
		store.planInNewChat();
		svelte.flushSync();
		await settle();
		expect(originLine(), 'the read is still out').toBeNull();
		store.newChat();
		svelte.flushSync();
		config = CLOSED_CONFIG;
		await openAgain();
		const closed = [t('contained.origin_line_off'), t('contained.way_support'), t('contained.origin_line_draft')].join(' ');
		expect(originLine(), 'positive control: the newer read answered').toBe(closed);
		release();
		await settle();
		svelte.flushSync();
		expect(originLine()).toBe(closed);
	});

	it('shows an example as the placeholder when the old chat holds nothing typed here', async () => {
		contained = true;
		serve([]);
		// Not from the composer: no mark, as for a chat loaded from the server.
		await store.sendMessage('Zeig mir Produkte');
		await settle();
		const { default: ChatView } = await import('./ChatView.svelte');
		component = svelte.mount(ChatView, { target });
		svelte.flushSync();
		await settle();
		const input = (): HTMLTextAreaElement => target.querySelector('textarea') as HTMLTextAreaElement;
		const before = input().placeholder;
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		expect(input().value).toBe('');
		expect(target.querySelector('[data-contained-input-note]'), 'nothing was carried over, so no line says so').toBeNull();
		expect(input().placeholder).not.toBe(before);
		expect(input().placeholder).toMatch(/Verbessere die Produktbeschreibungen|Improve the product descriptions/);
	});

	it('keeps the usual placeholder when the input holds the user\'s words', async () => {
		contained = true;
		await turnThenRender('Verbessere die Beschreibungen', []);
		const before = (target.querySelector('textarea') as HTMLTextAreaElement).placeholder;
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		expect((target.querySelector('textarea') as HTMLTextAreaElement).placeholder).toBe(before);
	});

	it('marks what the user sends from the composer as typed, so it goes across', async () => {
		contained = true;
		serve([]);
		const { default: ChatView } = await import('./ChatView.svelte');
		component = svelte.mount(ChatView, { target });
		svelte.flushSync();
		await settle();
		const input = target.querySelector('textarea') as HTMLTextAreaElement;
		input.value = 'Zeig die mit schwachen Beschreibungen';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		svelte.flushSync();
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		await settle();
		expect(runBodies.length, 'positive control: the composer sent it').toBe(1);
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		expect((target.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Zeig die mit schwachen Beschreibungen');
	});

	it('says so when hidden characters were taken out of the copied text', async () => {
		contained = true;
		await turnThenRender('Verbessere die' + String.fromCodePoint(0xe0041, 0xe0042), []);
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		expect((target.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Verbessere die');
		expect(target.querySelector('[data-contained-removed-hidden]')).not.toBeNull();
	});
});

describe('ChatView while the chat model may not plan a bulk run', () => {
	const LOCKED = { managed: 'managed', bulk_runs: { on: true, source: 'control-plane', shopify: true, plan_locked: true } };
	const OPEN = { managed: 'managed', bulk_runs: { on: true, source: 'control-plane', shopify: true, plan_locked: false } };
	const lockLine = (): string | null => target.querySelector('[data-contained-bar] [data-plan-lock-line]')?.textContent ?? null;
	const originLine = (): string | null => target.querySelector('[data-contained-origin-line]')?.textContent ?? null;
	const DE_LOCK = 'Massenläufe plant lynox mit Mistral als Chat-Modell nicht. Wähle dafür unter Einstellungen → Konfiguration → Haupt-Chat-Modell einen anderen Anbieter.';
	const EN_LOCK = 'lynox does not plan bulk runs with Mistral as the chat model. To plan one, pick another provider under Settings → Configuration → Main chat model.';

	it('the bar keeps "Plan in a new chat" and adds the line that names the switch, in German and in English', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		for (const [lang, text] of [['de', DE_LOCK], ['en', EN_LOCK]] as const) {
			setLocale(lang);
			contained = true;
			config = LOCKED;
			await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
			expect(target.querySelector('[data-contained-bar] [data-plan-new-chat]'), lang).not.toBeNull();
			expect(lockLine(), lang).toBe(text);
			svelte.unmount(component!); component = undefined; store.newChat();
		}
	});

	it('the bar adds no such line when the model may plan one, or when bulk runs are off', async () => {
		for (const cfg of [OPEN, { managed: 'managed', bulk_runs: { on: false, source: 'control-plane', shopify: true, plan_locked: false } }]) {
			contained = true;
			config = cfg;
			await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
			expect(target.querySelector('[data-contained-bar] [data-plan-new-chat]'), 'positive control: the bar is there').not.toBeNull();
			expect(lockLine()).toBeNull();
			svelte.unmount(component!); component = undefined; store.newChat();
		}
	});

	it('the opened chat names the lock and the switch, then the draft line, instead of promising a bulk run', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		setLocale('en');
		contained = true;
		config = LOCKED;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		expect(originLine()).toBe(`From a chat that only reads the store. ${EN_LOCK} ${t('contained.origin_line_draft')}`);
	});

	it('after a saved switch of the model, the bar and the opened chat\'s line are as usual without a reload', async () => {
		const { setLocale, t } = await import('../i18n.svelte.js');
		const { bumpConfigEpoch } = await import('../stores/config-epoch.svelte.js');
		setLocale('en');
		contained = true;
		config = LOCKED;
		await turnThenRender('Verbessere die Beschreibungen', refused('contained_write'));
		expect(lockLine()).toBe(EN_LOCK);
		config = OPEN;
		bumpConfigEpoch();
		svelte.flushSync();
		await settle();
		expect(lockLine()).toBeNull();
		// The opened chat too: first under the lock, then as usual after the next save.
		config = LOCKED;
		bumpConfigEpoch();
		await settle();
		(target.querySelector('[data-contained-bar] [data-plan-new-chat]') as HTMLButtonElement).click();
		svelte.flushSync();
		await settle();
		expect(originLine()).toBe(`From a chat that only reads the store. ${EN_LOCK} ${t('contained.origin_line_draft')}`);
		config = OPEN;
		bumpConfigEpoch();
		svelte.flushSync();
		await settle();
		expect(originLine()).toBe(t('contained.origin_line'));
	});
});

describe('the chip lynox adds under the lock on bulk runs', () => {
	/** The engine's chip, as it arrives: its own English text, and the mark. */
	const FIXED = { label: 'Chat model for bulk runs', task: 'How do I switch the chat model so lynox can plan bulk runs?', fixed: 'bulk_model_switch' };
	const turn = (): Array<[string, Record<string, unknown>]> => [
		['text', { text: 'lynox plant keinen Massenlauf mit Mistral.' }],
		['tool_call', { name: 'suggest_follow_ups', input: { suggestions: [{ label: 'Shop-Daten ansehen', task: 'Zeige mir die Produkte.' }, FIXED] } }],
	];
	const chips = (): HTMLButtonElement[] => [...target.querySelectorAll('button')].filter((b) => b.title !== '' && b.closest('.flex-wrap') !== null) as HTMLButtonElement[];

	it('shows it in the UI language, whatever text it arrived with, and a click sends that language\'s task', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		for (const [lang, label, task] of [
			['de', 'Chat-Modell für Massenläufe', 'Wie wechsle ich das Chat-Modell, damit lynox Massenläufe planen kann?'],
			['en', 'Chat model for bulk runs', 'How do I switch the chat model so lynox can plan bulk runs?'],
		] as const) {
			setLocale(lang);
			await turnThenRender('Ändere alle Titel', turn());
			const chip = chips().find((b) => b.textContent?.includes(label));
			expect(chip, lang).toBeDefined();
			// Positive control: the model's own chip keeps its words.
			expect(chips().some((b) => b.textContent?.includes('Shop-Daten ansehen')), lang).toBe(true);
			runBodies = [];
			chip!.click();
			await settle();
			expect(runBodies.at(-1)?.['task'], lang).toBe(task);
			svelte.unmount(component!); component = undefined; store.newChat();
		}
	});
});

