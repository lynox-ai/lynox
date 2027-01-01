import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// A card opened large and a diagram saved from a chat name the chat in the save request, so the
// engine can stamp the save from a chat that read a store as that chat's. Text that is not a
// chat's names none.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

vi.mock('shiki', () => ({
	codeToHtml: async (code: string) => `<pre class="shiki"><code>${code.replace(/</g, '&lt;')}</code></pre>`,
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('mermaid', () => ({
	default: { initialize: () => {}, render: async () => ({ svg: '<svg data-test="diagram"></svg>' }) },
}));
const toasts = vi.hoisted(() => [] as string[]);
vi.mock('../stores/toast.svelte.js', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	addToast: (text: string) => { toasts.push(text); },
}));

// Spelled in two parts: a module parser reads the comment opener as an HTML-like comment.
const OPEN = '<!' + '--';
const fence = (lang: string, body: string): string => '```' + lang + '\n' + body + '\n```';
const markdownCard = fence('artifact', `${OPEN} type: markdown -->\n${OPEN} title: Bericht -->\n# Umsatz`);
const diagram = fence('mermaid', 'graph TD; A-->B');
const dataCard = fence('artifact', `${OPEN} type: csv -->\n${OPEN} title: Liste -->\nsku,title\nA1,Teekanne`);
// A data card of nothing but invisible characters: it gets no copy button.
const invisibleDataCard = fence('artifact', `${OPEN} type: csv -->\n${OPEN} title: Liste -->\n${String.fromCodePoint(0x200b)}${String.fromCodePoint(0x2060)}`);
// A data card with an empty file: it gets no copy button either, but not for invisible characters.
const emptyDataCard = fence('artifact', `${OPEN} type: csv -->\n${OPEN} title: Liste -->\n  `);
const htmlCard = fence('html', '<!DOCTYPE html><html><head><title>Regel</title></head><body><p>Teekanne</p></body></html>');

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let saves: Record<string, unknown>[];

async function settle(ms = 0): Promise<void> {
	if (ms > 0) await new Promise((r) => setTimeout(r, ms));
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(content: string, props: Record<string, unknown>): Promise<void> {
	const { default: MarkdownRenderer } = await import('./MarkdownRenderer.svelte');
	component = mount(MarkdownRenderer, { target, props: { content, links: { links: 'checked', allowed: new Set<string>() }, ...props } });
	// Past the 400 ms debounce of the rich blocks.
	await settle(500);
}

async function click(selector: string): Promise<void> {
	const btn = target.querySelector<HTMLButtonElement>(selector);
	if (!btn) throw new Error(`no ${selector}`);
	btn.click();
	await settle();
}

beforeEach(() => {
	saves = [];
	toasts.length = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		if (init?.method === 'POST' && String(url).endsWith('/artifacts')) {
			saves.push(JSON.parse(String(init.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ id: 'a1', title: 't', content: 'c', type: 'markdown', version: 1 }), { status: 201 });
		}
		return new Response('[]', { status: 200 });
	}));
	vi.spyOn(window, 'prompt').mockReturnValue('Diagramm');
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('the chat a save from the renderer comes from', () => {
	it('is named when a card is opened large in a chat', async () => {
		await render(markdownCard, { containedChat: true, sourceThreadId: 't-shop' });
		await click('.artifact-md button[data-action="expand"]');
		expect(saves).toHaveLength(1);
		expect(saves[0]).toMatchObject({ title: 'Bericht', type: 'markdown', source_thread_id: 't-shop' });
	});

	it('is named when a diagram is saved in a chat', async () => {
		await render(diagram, { containedChat: true, sourceThreadId: 't-shop' });
		await click('.mermaid-save');
		expect(saves).toHaveLength(1);
		expect(saves[0]).toMatchObject({ type: 'mermaid', source_thread_id: 't-shop' });
	});

	it('is named in a chat whose answer is not marked as reading a store, so the engine decides', async () => {
		await render(markdownCard, { sourceThreadId: 't-plain' });
		await click('.artifact-md button[data-action="expand"]');
		expect(saves[0]).toMatchObject({ source_thread_id: 't-plain' });
	});

	it.each([
		['no chat is given', {}],
		['the chat is not known yet', { sourceThreadId: null }],
	])('is left out when %s (control)', async (_name, props) => {
		await render(markdownCard, props);
		await click('.artifact-md button[data-action="expand"]');
		if (component) unmount(component);
		target.replaceChildren();
		await render(diagram, props);
		await click('.mermaid-save');
		expect(saves).toHaveLength(2);
		for (const save of saves) expect(save).not.toHaveProperty('source_thread_id');
	});
});

const HELD_DE = 'Das stammt aus einem Bericht oder Lauf, der über eine Shop-Verbindung gelesen haben kann. Darum speichert lynox es hier nicht noch einmal als eigenes Dokument. Es bleibt hier sichtbar.';
const HELD_EN = 'This comes from a report or run that may have read through a store connection, so lynox does not save it again as a document of its own here. It stays visible here.';
const COPY_DE = 'Die Daten kannst du auf der Karte kopieren.';
const COPY_EN = 'You can copy the data from the card.';
const INVISIBLE_DE = 'Die Daten auf der Karte bestehen nur aus unsichtbaren Zeichen.';
const INVISIBLE_EN = 'The data on the card consists only of invisible characters.';
const STAMP_DE = 'Dieser Chat hat über eine Shop-Verbindung gelesen. Darum öffnet lynox Daten daraus nicht als eigenes Dokument.';
const STAMP_EN = 'This chat read through a store connection, so lynox does not open data from it as a document of its own.';

async function inLocale(locale: 'de' | 'en', run: () => Promise<void>): Promise<void> {
	const { setLocale, getLocale } = await import('../i18n.svelte.js');
	const before = getLocale();
	setLocale(locale);
	try { await run(); } finally { setLocale(before); }
}

describe('a save from text that may hold store data, with no chat to stamp it as', () => {
	it.each([
		['a stamped report', { stamped: true }],
		['a run\'s answer in the history', { framesHeld: 'history' }],
		['a contained chat', { containedChat: true }],
	])('is not sent from %s, and the toast says why (de, en)', async (_name, props) => {
		for (const [locale, text] of [['de', HELD_DE], ['en', HELD_EN]] as const) {
			await inLocale(locale, async () => {
				toasts.length = 0;
				await render(markdownCard, props);
				await click('.artifact-md button[data-action="expand"]');
				if (component) unmount(component);
				target.replaceChildren();
				await render(diagram, props);
				await click('.mermaid-save');
				if (component) unmount(component);
				component = undefined;
				target.replaceChildren();
				expect(toasts).toEqual([text, text]);
			});
		}
		expect(saves).toEqual([]);
		expect(window.prompt).not.toHaveBeenCalled();
	});

	it('of a data card adds that the card copies its data (de, en)', async () => {
		for (const [locale, text] of [['de', `${HELD_DE} ${COPY_DE}`], ['en', `${HELD_EN} ${COPY_EN}`]] as const) {
			await inLocale(locale, async () => {
				toasts.length = 0;
				await render(dataCard, { stamped: true });
				await click('.artifact-container button[data-action="expand"]');
				if (component) unmount(component);
				component = undefined;
				target.replaceChildren();
				expect(toasts).toEqual([text]);
			});
		}
		expect(saves).toEqual([]);
	});

	it('of a data card without a copy button says the card holds only invisible characters, and names no copy (de, en)', async () => {
		for (const [locale, text] of [['de', `${HELD_DE} ${INVISIBLE_DE}`], ['en', `${HELD_EN} ${INVISIBLE_EN}`]] as const) {
			await inLocale(locale, async () => {
				toasts.length = 0;
				await render(invisibleDataCard, { stamped: true });
				expect(target.querySelector('.artifact-container button[data-action="copy"]'), 'the card has no copy button').toBeNull();
				await click('.artifact-container button[data-action="expand"]');
				if (component) unmount(component);
				component = undefined;
				target.replaceChildren();
				expect(toasts).toEqual([text]);
			});
		}
		expect(saves).toEqual([]);
	});

	it('of an empty data card adds neither a copy nor invisible characters (de, en)', async () => {
		for (const [locale, text] of [['de', HELD_DE], ['en', HELD_EN]] as const) {
			await inLocale(locale, async () => {
				toasts.length = 0;
				await render(emptyDataCard, { stamped: true });
				expect(target.querySelector('.artifact-container[data-raw] button[data-action="expand"]'), 'positive control: the data card is there').not.toBeNull();
				expect(target.querySelector('.artifact-container button[data-action="copy"]'), 'the card has no copy button').toBeNull();
				await click('.artifact-container button[data-action="expand"]');
				if (component) unmount(component);
				component = undefined;
				target.replaceChildren();
				expect(toasts).toEqual([text]);
			});
		}
		expect(saves).toEqual([]);
	});

	it('is sent with the chat where the history names it (control)', async () => {
		await render(diagram, { framesHeld: 'history', sourceThreadId: 't-run' });
		await click('.mermaid-save');
		expect(saves).toHaveLength(1);
		expect(saves[0]).toMatchObject({ type: 'mermaid', source_thread_id: 't-run' });
		expect(toasts).not.toContain(HELD_DE);
		expect(toasts).not.toContain(HELD_EN);
	});
});

describe('a card refused from a chat that read a store, where the card stays the only copy', () => {
	beforeEach(() => {
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (init?.method === 'POST' && String(url).endsWith('/artifacts')) {
				saves.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return new Response(JSON.stringify({ code: 'artifact_stamp_type' }), { status: 409 });
			}
			return new Response('[]', { status: 200 });
		}));
	});

	it.each([
		['a data card with its copy button adds that the card copies its data', dataCard, ` ${COPY_DE}`, ` ${COPY_EN}`],
		['a data card without a copy button says it holds only invisible characters', invisibleDataCard, ` ${INVISIBLE_DE}`, ` ${INVISIBLE_EN}`],
		['an HTML card, which has no copy button by design, adds nothing', htmlCard, '', ''],
	])('%s (de, en)', async (_name, card, addDe, addEn) => {
		for (const [locale, text] of [['de', `${STAMP_DE}${addDe}`], ['en', `${STAMP_EN}${addEn}`]] as const) {
			await inLocale(locale, async () => {
				toasts.length = 0;
				await render(card, { sourceThreadId: 't-shop' });
				await click('.artifact-container button[data-action="expand"]');
				if (component) unmount(component);
				component = undefined;
				target.replaceChildren();
				expect(toasts).toEqual([text]);
			});
		}
		expect(saves).toHaveLength(2);
	});
});

describe('a data card refused for another reason', () => {
	it('adds no copy note to that refusal (control)', async () => {
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (init?.method === 'POST' && String(url).endsWith('/artifacts')) {
				saves.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				return new Response(JSON.stringify({ code: 'artifact_placeholder' }), { status: 422 });
			}
			return new Response('[]', { status: 200 });
		}));
		await inLocale('de', async () => {
			await render(dataCard, { sourceThreadId: 't-shop' });
			expect(target.querySelector('.artifact-container button[data-action="copy"]'), 'positive control: the card has its copy button').not.toBeNull();
			await click('.artifact-container button[data-action="expand"]');
		});
		expect(saves).toHaveLength(1);
		expect(toasts).toEqual(['Das ist nur ein Platzhalter des Assistenten, kein Dokument. Es wurde nichts gespeichert.']);
	});
});
