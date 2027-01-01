import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLocale, setLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

// A search term list in a store chat: the owner ticks the terms one by one and approves exactly
// those. The card shows, and the approval sends, the catalog form the server built, never the
// spelling the model named. Nothing is ticked at first and there is no "select all". Each term sits
// in its own clipped, direction-isolated box of at most three lines, which opens on the card itself.
// A mandate sees the list and not the approval.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const HERE = dirname(fileURLToPath(import.meta.url));

const TEXTS = {
	de: {
		title: 'Suchbegriffe an DataForSEO senden',
		note: 'Die Begriffe gehen an dein eigenes DataForSEO-Konto. Dort bleiben sie 365 Tage gespeichert, auch auf Servern in den USA. lynox löscht sie dort nicht.',
		approve: 'Diese Begriffe freigeben',
		none: 'Hak mindestens einen Begriff an.',
		count1: 'Angehakt: 1. Nur diese gehen raus.',
		settings: 'Land: Schweiz · Sprache: Deutsch',
		missing: 'Land und Sprache für Suchbegriffe sind noch nicht gesetzt. Freigeben geht erst, wenn sie gesetzt sind.',
		refusedSettings: 'Land und Sprache für Suchbegriffe sind noch nicht gesetzt. Erst dann lässt sich die Liste freigeben.',
		ownerOnly: 'Freigeben kann diese Liste nur der Inhaber dieser Instanz.',
		more: 'Ganzen Begriff zeigen ↓',
		moreLabel: 'Ganzen Begriff zeigen',
		lessLabel: 'Weniger zeigen',
		less: 'Weniger zeigen ↑',
		decided: 'Freigegeben: 1 von 2 vorgeschlagenen Begriffen. Nur sie gehen an dein DataForSEO-Konto. Bitte lynox in diesem Chat, sie nachzuschlagen.',
	},
	en: {
		title: 'Send search terms to DataForSEO',
		note: 'The terms go to your own DataForSEO account. They stay stored there for 365 days, also on servers in the USA. lynox does not delete them there.',
		approve: 'Approve these terms',
		none: 'Tick at least one term.',
		count1: 'Ticked: 1. Only these go out.',
		settings: 'Country: Switzerland · Language: German',
		missing: 'The country and language for search terms are not set yet. Approving works only once they are set.',
		refusedSettings: 'The country and language for search terms are not set yet. Only then can the list be approved.',
		ownerOnly: 'Only the owner of this instance can approve this list.',
		more: 'Show whole term ↓',
		moreLabel: 'Show whole term',
		lessLabel: 'Show less',
		less: 'Show less ↑',
		decided: 'Approved: 1 of 2 suggested terms. Only these go to your DataForSEO account. Ask lynox in this chat to look them up.',
	},
} as const;

type Card = Record<string, unknown>;
function makeCard(o: Card = {}): Card {
	return {
		id: 'k1', state: 'proposed', version: 1,
		// The model named "Lampe — Rot"; the catalog form built from it is "lampe rot".
		accepted: [{ input: 'Lampe — Rot', term: 'lampe rot' }, { input: 'Regal', term: 'regal' }],
		notInCatalog: [], truncatedProducts: null, nothingPublic: false, decided: null,
		createdAt: '2026-12-16T08:00:00Z', decidedAt: null, consumedAt: null,
		...o,
	};
}

let component: Record<string, unknown> | undefined;
let target: HTMLElement;
let viewer: 'owner' | 'mandate' | 'none';
let cards: Card[];
let settings: Record<string, unknown> | null;
let settingsStatus: number;
let decideAnswer: { status: number; body: unknown };
let calls: { url: string; method: string; body: unknown }[];
let configDown: boolean;
let decideGates: Promise<void>[];
let configGate: Promise<void> | null;
let settingsDown: boolean;
/** Answers for the next reads of the settings, in order; each may wait for its gate. */
let settingsReplies: { gate?: Promise<void>; status: number; body?: unknown; drop?: boolean }[];
let decideDrops: boolean;
/** The answer of `POST …/typed`; `next` is the card list the server holds after it. */
let typedAnswer: { status: number; body: unknown; next?: Card[] };
/** The country and language the fixture's settings show, as the approval sends them. */
const SHOWN = { locationCode: 2756, languageCode: 'de' };
const NO_DU = /\b(du|dich|dir|dein\w*)\b/i;
const locale = getLocale();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	viewer = 'owner';
	cards = [makeCard()];
	settings = { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de', ownDomain: null, updatedAt: '2026-12-16T08:00:00Z' };
	settingsStatus = 200;
	decideAnswer = { status: 200, body: { card: makeCard({ state: 'decided', version: 2, decided: ['lampe rot'] }) } };
	calls = [];
	configDown = false;
	decideGates = [];
	configGate = null;
	settingsDown = false;
	settingsReplies = [];
	decideDrops = false;
	typedAnswer = { status: 500, body: {} };
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const method = init?.method ?? 'GET';
		calls.push({ url: u, method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config') && configGate !== null) await configGate;
		if (u.endsWith('/config')) return configDown ? reply({ error: 'unavailable' }, 503) : reply({ managed: true, viewer });
		if (u.endsWith('/keyword-settings') && settingsDown) throw new TypeError('Failed to fetch');
		if (u.endsWith('/keyword-settings') && settingsReplies.length > 0) {
			const r = settingsReplies.shift()!;
			if (r.gate !== undefined) await r.gate;
			if (r.drop === true) throw new TypeError('Failed to fetch');
			return r.body === undefined ? new Response('not json', { status: r.status }) : reply(r.body, r.status);
		}
		if (u.endsWith('/keyword-settings')) return viewer === 'owner' ? reply({ settings }, settingsStatus) : reply({ error: 'owner only' }, 403);
		if (/\/keyword-cards\/[^/]+\/typed$/.test(u)) { if (typedAnswer.next !== undefined) cards = typedAnswer.next; return reply(typedAnswer.body, typedAnswer.status); }
		if (/\/keyword-cards\/[^/]+\/decide$/.test(u)) { const gate = decideGates.shift(); if (gate !== undefined) await gate; if (decideDrops) throw new TypeError('Failed to fetch'); return reply(decideAnswer.body, decideAnswer.status); }
		if (/\/threads\/[^/]+\/keyword-cards$/.test(u)) return reply({ cards });
		return reply({}, 404);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(locale);
});

async function settle(): Promise<void> {
	for (let i = 0; i < 12; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
async function render(threadId = 'shop-chat'): Promise<void> {
	const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
	component = mount(ChatKeywordCards, { target, props: { threadId } });
	await settle();
}
const q = (sel: string): HTMLElement | null => target.querySelector<HTMLElement>(sel);
const text = (sel: string): string => q(sel)?.textContent?.trim() ?? '';
const boxes = (): string[] => [...target.querySelectorAll('[data-keyword-card-terms] [data-keyword-term-box]')].map((b) => b.textContent ?? '');
const checks = (): HTMLInputElement[] => [...target.querySelectorAll<HTMLInputElement>('[data-keyword-term-check]')];
async function tickTerm(term: string): Promise<void> {
	const box = checks().find((c) => c.getAttribute('data-keyword-term-check') === term)!;
	box.click();
	await settle();
}

describe('a search term list in a store chat', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`shows the catalog forms with nothing ticked, the account note and the owner's country and language, in ${lang}`, async () => {
			setLocale(lang);
			await render();
			expect(calls[0]!.url).toMatch(/\/threads\/shop-chat\/keyword-cards$/);
			expect(text('[data-keyword-card] h2')).toBe(TEXTS[lang].title);
			// The catalog form, never the model's spelling.
			expect(boxes()).toEqual(['lampe rot', 'regal']);
			expect(target.textContent).not.toContain('Lampe — Rot');
			expect(checks().map((c) => c.checked)).toEqual([false, false]);
			expect(text('[data-keyword-card-account-note]')).toBe(TEXTS[lang].note);
			expect(text('[data-keyword-card-settings]')).toBe(TEXTS[lang].settings);
			expect(q('[data-keyword-card-settings-missing]')).toBeNull();
			expect((q('[data-keyword-card-approve]') as HTMLButtonElement).disabled).toBe(true);
			expect(q('[data-keyword-card-approve]')!.textContent?.trim()).toBe(TEXTS[lang].approve);
			expect(text('[data-keyword-card-count]')).toBe(TEXTS[lang].none);
		});

		it(`says the country and language are not set when the owner has none, in ${lang}`, async () => {
			setLocale(lang);
			settings = null;
			await render();
			expect(q('[data-keyword-card-settings]')).toBeNull();
			expect(text('[data-keyword-card-settings-missing]')).toBe(TEXTS[lang].missing);
		});

		it(`words a refused approval by its code, in ${lang}`, async () => {
			setLocale(lang);
			settings = null;
			decideAnswer = { status: 409, body: { error: 'Set the location and language for keyword searches first.', code: 'settings_missing' } };
			await render();
			await tickTerm('lampe rot');
			q('[data-keyword-card-approve]')!.click();
			await settle();
			expect(text('[data-keyword-card-refusal]')).toBe(TEXTS[lang].refusedSettings);
			// The note above says the same before the click; after it, only the refusal stands.
			expect(q('[data-keyword-card-settings-missing]')).toBeNull();
			// The server's English line is not shown.
			expect(target.textContent).not.toContain('Set the location');
		});

		it(`opens a term longer than three lines on the card itself, in ${lang}`, async () => {
			setLocale(lang);
			const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
				return this.hasAttribute('data-keyword-term-box') && this.textContent === 'regal' ? 200 : 0;
			});
			try {
				await render();
				const toggles = [...target.querySelectorAll<HTMLButtonElement>('[data-keyword-term-toggle]')];
				// Only the cut term gets the button.
				expect(toggles).toHaveLength(1);
				expect(toggles[0]!.textContent?.trim()).toBe(TEXTS[lang].more);
				expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');
				// The arrow is only drawn; it is not part of what a screen reader reads.
				expect(toggles[0]!.getAttribute('aria-label')).toBe(`${TEXTS[lang].moreLabel}: regal`);
				toggles[0]!.click();
				await settle();
				const open = q('[data-keyword-term-toggle]')!;
				expect(open.getAttribute('aria-expanded')).toBe('true');
				expect(open.textContent?.trim()).toBe(TEXTS[lang].less);
				expect(open.getAttribute('aria-label')).toBe(`${TEXTS[lang].lessLabel}: regal`);
				const box = [...target.querySelectorAll('[data-keyword-term-box]')].find((b) => b.textContent === 'regal')!;
				expect(box.getAttribute('data-keyword-term-open')).toBe('true');
				// Opening a term ticks nothing.
				expect(checks().map((c) => c.checked)).toEqual([false, false]);
				// The approval does not wait for it: tick the open term and the closed one, approve both.
				await tickTerm('regal');
				await tickTerm('lampe rot');
				expect((q('[data-keyword-card-approve]') as HTMLButtonElement).disabled).toBe(false);
				q('[data-keyword-card-approve]')!.click();
				await settle();
				expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ version: 1, selected: ['regal', 'lampe rot'], shown: SHOWN }]);
			} finally {
				height.mockRestore();
			}
		});

		it(`shows a mandate the list without the approval, in ${lang}`, async () => {
			setLocale(lang);
			viewer = 'mandate';
			await render();
			expect(boxes()).toEqual(['lampe rot', 'regal']);
			expect(checks().every((c) => c.disabled)).toBe(true);
			expect(q('[data-keyword-card-approve]')).toBeNull();
			expect(text('[data-keyword-card-owner-only]')).toBe(TEXTS[lang].ownerOnly);
			// The owner's settings are not asked for in a mandate's session.
			expect(calls.some((c) => c.url.endsWith('/keyword-settings'))).toBe(false);
		});

		it(`shows a decided list as the terms that go out, without boxes to tick, in ${lang}`, async () => {
			setLocale(lang);
			cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z' })];
			await render();
			expect(checks()).toHaveLength(0);
			expect(q('[data-keyword-card-approve]')).toBeNull();
			expect([...target.querySelectorAll('[data-keyword-card-decided] [data-keyword-term-box]')].map((b) => b.textContent)).toEqual(['lampe rot']);
			expect(text('[data-keyword-card-sent-count]')).toBe(TEXTS[lang].decided);
		});
	}

	it('approves exactly the ticked catalog forms at the version the owner saw, then reloads', async () => {
		await render();
		await tickTerm('lampe rot');
		expect(text('[data-keyword-card-count]')).toBe(TEXTS[getLocale() === 'de' ? 'de' : 'en'].count1);
		expect((q('[data-keyword-card-approve]') as HTMLButtonElement).disabled).toBe(false);
		q('[data-keyword-card-approve]')!.click();
		await settle();
		const post = calls.filter((c) => c.method === 'POST');
		expect(post).toHaveLength(1);
		expect(post[0]!.url).toMatch(/\/threads\/shop-chat\/keyword-cards\/k1\/decide$/);
		// The built form, never the spelling the model named.
		expect(post[0]!.body).toEqual({ version: 1, selected: ['lampe rot'], shown: SHOWN });
		const lists = calls.filter((c) => c.method === 'GET' && /\/keyword-cards$/.test(c.url));
		expect(lists.length).toBeGreaterThanOrEqual(2);
	});

	it('says an approval made here in the announcement region, and leaves the focus where it moved to', async () => {
		await render();
		await tickTerm('lampe rot');
		// The owner already types elsewhere while the approval is out.
		const elsewhere = document.createElement('textarea');
		document.body.appendChild(elsewhere);
		try {
			cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'] })];
			q('[data-keyword-card-approve]')!.click();
			elsewhere.focus();
			await settle();
			const line = q('[data-keyword-card="k1"] [data-keyword-card-sent-count]')!;
			// The line itself is no live region: only the one announcement region speaks.
			expect(line.getAttribute('role')).toBeNull();
			expect(line.textContent?.trim()).not.toBe('');
			expect(q('[data-keyword-card-announce]')!.getAttribute('role')).toBe('status');
			expect(text('[data-keyword-card-announce]')).toBe(line.textContent?.trim());
			expect(document.activeElement).toBe(elsewhere);
		} finally {
			elsewhere.remove();
		}
	});

	it('sends nothing for an untick, and nothing when no term is ticked', async () => {
		await render();
		await tickTerm('lampe rot');
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});

	it('offers no way to tick every term at once', async () => {
		await render();
		const buttons = [...target.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
		// The check of own terms and the approval; nothing that ticks.
		expect(buttons).toEqual(getLocale() === 'de' ? ['Im Katalog prüfen', TEXTS.de.approve] : ['Check in catalog', TEXTS.en.approve]);
		expect(checks()).toHaveLength(2);
	});

	it('puts each term in its own direction-isolated box, a right-to-left one and one with an overlay mark too', async () => {
		cards = [makeCard({ accepted: [{ input: 'x', term: '\u05E1\u05E4\u05E8' }, { input: 'y', term: 'la\u0336mpe' }] })];
		await render();
		const all = [...target.querySelectorAll('[data-keyword-term-box]')];
		expect(all.map((b) => b.textContent)).toEqual(['\u05E1\u05E4\u05E8', 'la\u0336mpe']);
		for (const b of all) {
			const bdi = b.querySelector('bdi');
			expect(bdi?.getAttribute('dir')).toBe('auto');
			expect(bdi?.textContent).toBe(b.textContent);
			// The whole term is also its title.
			expect(b.getAttribute('title')).toBe(b.textContent);
		}
	});

	it('styles the box clipped on every side, isolated, and at most three lines with a visible cut', async () => {
		const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
			return this.hasAttribute('data-keyword-term-box') && this.textContent === 'regal' ? 200 : 0;
		});
		try {
			await render();
			const box = (term: string): HTMLElement => [...target.querySelectorAll<HTMLElement>('[data-keyword-term-box]')].find((b) => b.textContent === term)!;
			const closed = box('regal').className.split(/\s+/);
			for (const rule of ['overflow-hidden', '[contain:paint]', 'isolate', '[unicode-bidi:isolate]', 'leading-5', '[overflow-wrap:anywhere]', '[display:-webkit-box]', '[-webkit-line-clamp:3]', 'max-h-[3.75rem]']) {
				expect(closed, rule).toContain(rule);
			}
			q('[data-keyword-term-toggle]')!.click();
			await settle();
			const open = box('regal').className.split(/\s+/);
			// Open, only the three-line limit falls; the clipping and the isolation stay.
			expect(open).toContain('[-webkit-line-clamp:unset]');
			expect(open).not.toContain('[-webkit-line-clamp:3]');
			expect(open).not.toContain('max-h-[3.75rem]');
			for (const rule of ['overflow-hidden', '[contain:paint]', 'isolate', '[unicode-bidi:isolate]']) expect(open, rule).toContain(rule);
			expect(box('regal').querySelector('bdi')?.className).toContain('[unicode-bidi:isolate]');
		} finally {
			height.mockRestore();
		}
	});

	it('names the list limit the server holds', () => {
		const core = readFileSync(join(HERE, '../../../../../src/core/shop-catalog-terms.ts'), 'utf8');
		const max = /export const CATALOG_TERMS_MAX = (\d+);/.exec(core)?.[1];
		expect(max).toBeDefined();
		const i18n = readFileSync(join(HERE, '../i18n.svelte.ts'), 'utf8');
		const line = i18n.split('\n').find((l) => l.includes("'keyword_card.refusal.too_many'")) ?? '';
		expect(line).toContain(`höchstens ${max} Begriffe`);
		expect(line).toContain(`at most ${max} terms`);
	});

	it('shows no block for a chat without lists', async () => {
		cards = [];
		await render();
		expect(q('[data-keyword-cards]')).toBeNull();
		expect(q('[data-keyword-cards-error]')).toBeNull();
	});

	it('lists terms not found in the catalog apart, without boxes to tick, and says when the read was capped', async () => {
		setLocale('de');
		cards = [makeCard({ notInCatalog: ['regal eiche hell'], truncatedProducts: 250 })];
		await render();
		const apart = q('[data-keyword-card-not-in-catalog]')!;
		expect(apart.querySelector('p')?.textContent?.trim()).toBe('Nicht im Katalog gefunden. Diese Begriffe gehen nicht raus:');
		expect([...apart.querySelectorAll('[data-keyword-term-box]')].map((b) => b.textContent)).toEqual(['regal eiche hell']);
		expect(apart.querySelector('input')).toBeNull();
		expect(checks().map((c) => c.getAttribute('data-keyword-term-check'))).toEqual(['lampe rot', 'regal']);
		expect(text('[data-keyword-card-truncated]')).toBe('Gelesen wurden die ersten 250 Produkte. Begriffe aus weiteren Produkten fehlen in dieser Liste.');
	});

	it('says a store without public products has no terms from the catalog', async () => {
		setLocale('de');
		cards = [makeCard({ accepted: [], nothingPublic: true })];
		await render();
		expect(text('[data-keyword-card-nothing-public]')).toBe('In diesem Shop ist kein Produkt öffentlich. Darum gibt es keine Begriffe aus dem Katalog.');
		expect(checks()).toHaveLength(0);
		// Nothing proposed, nothing goes out: only the heading and why stay.
		expect([...target.querySelectorAll('[data-keyword-card] p')].map((p) => p.textContent?.trim())).toEqual(['In diesem Shop ist kein Produkt öffentlich. Darum gibt es keine Begriffe aus dem Katalog.']);
		expect(q('[data-keyword-card-approve]')).toBeNull();
		expect(q('[data-keyword-card-count]')).toBeNull();
		expect(q('[data-keyword-card-account-note]')).toBeNull();
		expect(q('[data-keyword-card-settings]')).toBeNull();
		// No field for own terms: with nothing public, no term can be found.
		expect(q('[data-keyword-card-typed]')).toBeNull();
		// Capped as well: still only the heading and why.
		if (component) unmount(component);
		cards = [makeCard({ accepted: [], nothingPublic: true, truncatedProducts: 250 })];
		await render();
		expect(q('[data-keyword-card-truncated]')).toBeNull();
		expect([...target.querySelectorAll('[data-keyword-card] p')]).toHaveLength(1);
	});

	it('says why a list without terms has none when the store does have public products', async () => {
		setLocale('de');
		cards = [makeCard({ accepted: [] })];
		await render();
		// Outside the field for own terms, only why there are none: the owner's own terms may be found.
		expect([...target.querySelectorAll('[data-keyword-card] p')].filter((p) => p.closest('[data-keyword-card-typed]') === null).map((p) => p.textContent?.trim())).toEqual(['Für diese Liste wurde kein Begriff im Katalog gefunden.']);
		expect(q('[data-keyword-card-typed]')).not.toBeNull();
		expect(q('[data-keyword-card-approve]')).toBeNull();
	});

	it('speaks to no one as the owner while it is not yet known whose session this is', async () => {
		setLocale('de');
		viewer = 'owner';
		let answer!: () => void;
		configGate = new Promise<void>((r) => { answer = r; });
		await render();
		expect(text('[data-keyword-card-sub]')).toBe('Vorgeschlagen aus Katalogfeldern der Produkte in diesem Shop. Nichts ist vorausgewählt. Es geht nur raus, was der Inhaber dieser Instanz einzeln anhakt.');
		expect(target.textContent).not.toMatch(NO_DU);
		expect(checks().every((c) => c.disabled)).toBe(true);
		// Known to be the owner: addressed as the owner.
		answer();
		await settle();
		expect(text('[data-keyword-card-sub]')).toBe('Vorgeschlagen aus Katalogfeldern deiner Produkte. Nichts ist vorausgewählt. Es geht nur raus, was du hier einzeln anhakst.');
	});

	it('tells a mandate about the owner and the account of this instance, never addressing it as the owner', async () => {
		setLocale('de');
		viewer = 'mandate';
		await render();
		expect(text('[data-keyword-card-sub]')).toBe('Vorgeschlagen aus Katalogfeldern der Produkte in diesem Shop. Nichts ist vorausgewählt. Es geht nur raus, was der Inhaber dieser Instanz einzeln anhakt.');
		expect(text('[data-keyword-card-account-note]')).toBe('Die Begriffe gehen an das DataForSEO-Konto dieser Instanz. Dort bleiben sie 365 Tage gespeichert, auch auf Servern in den USA. lynox löscht sie dort nicht.');
		expect(target.textContent).not.toMatch(NO_DU);
		if (component) unmount(component);
		cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z' })];
		await render();
		expect(text('[data-keyword-card-sent-count]')).toBe('Freigegeben: 1 von 2 vorgeschlagenen Begriffen. Nur sie gehen an das DataForSEO-Konto dieser Instanz.');
		expect(target.textContent).not.toMatch(NO_DU);
		if (component) unmount(component);
		cards = [makeCard({ state: 'consumed', version: 3, decided: ['lampe rot'], consumedAt: '2026-12-16T09:05:00Z' })];
		setLocale('en');
		await render();
		expect(text('[data-keyword-card-sent-count]')).toBe('Sent: 1 of 2 suggested terms, to the DataForSEO account of this instance.');
		expect(target.textContent).not.toMatch(/\byour?\b/i);
	});

	it('drops the ticks of a list that changed while the page was away, and keeps those of one that did not', async () => {
		cards = [makeCard(), makeCard({ id: 'k2' })];
		await render();
		const tickOn = async (card: string, term: string): Promise<void> => {
			target.querySelector<HTMLInputElement>(`[data-keyword-card="${card}"] [data-keyword-term-check="${term}"]`)!.click();
			await settle();
		};
		await tickOn('k1', 'lampe rot');
		await tickOn('k2', 'regal');
		// The list k1 got a term added in the meantime; k2 is as it was.
		cards = [makeCard({ version: 2, accepted: [{ input: 'Lampe — Rot', term: 'lampe rot' }, { input: 'Regal', term: 'regal' }, { input: 'Tisch', term: 'tisch' }] }), makeCard({ id: 'k2' })];
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		const ticks = (card: string): boolean[] => [...target.querySelectorAll<HTMLInputElement>(`[data-keyword-card="${card}"] [data-keyword-term-check]`)].map((c) => c.checked);
		expect(ticks('k1')).toEqual([false, false, false]);
		expect(ticks('k2')).toEqual([false, true]);
		expect((target.querySelector('[data-keyword-card="k1"] [data-keyword-card-approve]') as HTMLButtonElement).disabled).toBe(true);
		// Approving k1 now sends nothing until the owner ticks again on the list as it is.
		(target.querySelector('[data-keyword-card="k1"] [data-keyword-card-approve]') as HTMLButtonElement).click();
		await settle();
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});

	it('reads the country and language again after a refusal for missing settings and when the page is back', async () => {
		settings = null;
		decideAnswer = { status: 409, body: { code: 'settings_missing' } };
		await render();
		const reads = (): number => calls.filter((c) => c.url.endsWith('/keyword-settings')).length;
		const first = reads();
		expect(first).toBeGreaterThanOrEqual(1);
		await tickTerm('lampe rot');
		// Set in another tab meanwhile.
		settings = { endpoint: 'search_volume', locationCode: 2276, languageCode: 'de', ownDomain: null, updatedAt: '2026-12-16T10:00:00Z' };
		q('[data-keyword-card-approve]')!.click();
		await settle();
		expect(reads()).toBe(first + 1);
		setLocale('de');
		await settle();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Deutschland · Sprache: Deutsch');
		// Set now: the refusal that said they were not is gone, not shown beside the line.
		expect(q('[data-keyword-card-refusal]')).toBeNull();
		settings = { endpoint: 'search_volume', locationCode: 2040, languageCode: 'de', ownDomain: null, updatedAt: '2026-12-16T11:00:00Z' };
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(reads()).toBe(first + 2);
		expect(text('[data-keyword-card-settings]')).toBe('Land: Österreich · Sprache: Deutsch');
	});

	it('keeps every approval and every box off while one approval is out', async () => {
		cards = [makeCard(), makeCard({ id: 'k2' })];
		let open!: () => void;
		decideGates = [new Promise<void>((r) => { open = r; })];
		await render();
		target.querySelector<HTMLInputElement>('[data-keyword-card="k1"] [data-keyword-term-check="lampe rot"]')!.click();
		await settle();
		target.querySelector<HTMLInputElement>('[data-keyword-card="k2"] [data-keyword-term-check="regal"]')!.click();
		await settle();
		(target.querySelector('[data-keyword-card="k1"] [data-keyword-card-approve]') as HTMLButtonElement).click();
		await settle();
		const approveOf = (card: string): HTMLButtonElement => target.querySelector(`[data-keyword-card="${card}"] [data-keyword-card-approve]`) as HTMLButtonElement;
		expect(approveOf('k1').disabled).toBe(true);
		expect(approveOf('k2').disabled).toBe(true);
		expect(checks().every((c) => c.disabled)).toBe(true);
		open();
		await settle();
		expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
	});

	it('says why the boxes are off when it cannot be read whose session this is', async () => {
		configDown = true;
		vi.useFakeTimers();
		try {
			const { loadSettingsViewer } = await import('../stores/settings-viewer.svelte.js');
			const first = loadSettingsViewer();
			await vi.advanceTimersByTimeAsync(60_000);
			await first;
		} finally {
			vi.useRealTimers();
		}
		setLocale('de');
		await render();
		expect(checks().every((c) => c.disabled)).toBe(true);
		expect(q('[data-keyword-card-approve]')).toBeNull();
		expect(text('[data-keyword-card-viewer-unknown]')).toBe('Gerade lässt sich nicht prüfen, wer diese Liste freigeben darf. Lade die Seite neu.');
		// Not known to be the owner: not addressed as one.
		expect(text('[data-keyword-card-sub]')).toBe('Vorgeschlagen aus Katalogfeldern der Produkte in diesem Shop. Nichts ist vorausgewählt. Es geht nur raus, was der Inhaber dieser Instanz einzeln anhakt.');
		expect(text('[data-keyword-card-account-note]')).toBe('Die Begriffe gehen an das DataForSEO-Konto dieser Instanz. Dort bleiben sie 365 Tage gespeichert, auch auf Servern in den USA. lynox löscht sie dort nicht.');
		expect(target.textContent).not.toMatch(NO_DU);
		expect(q('[data-keyword-card-owner-only]')).toBeNull();
	});

	it('lets an approval from the chat before touch nothing in the next chat, its lock least of all', async () => {
		cards = [makeCard()];
		let openA!: () => void;
		let openB!: () => void;
		decideGates = [new Promise<void>((r) => { openA = r; }), new Promise<void>((r) => { openB = r; })];
		decideAnswer = { status: 409, body: { code: 'stale' } };
		const props = $state({ threadId: 'shop-chat' });
		const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
		component = mount(ChatKeywordCards, { target, props });
		await settle();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		// Another chat while the first approval is out: its boxes are free.
		cards = [makeCard({ id: 'k3' })];
		props.threadId = 'other-chat';
		await settle();
		expect(checks().every((c) => !c.disabled)).toBe(true);
		await tickTerm('regal');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		expect(checks().every((c) => c.disabled)).toBe(true);
		// The answer from the chat before arrives: the approval here is still out, so all stays locked.
		openA();
		await settle();
		expect(checks().every((c) => c.disabled)).toBe(true);
		expect((q('[data-keyword-card-approve]') as HTMLButtonElement).disabled).toBe(true);
		expect(q('[data-keyword-card-refusal]')).toBeNull();
		openB();
		await settle();
		expect(calls.filter((c) => c.method === 'POST').map((c) => c.url.replace(/^.*\/threads\//, ''))).toEqual(['shop-chat/keyword-cards/k1/decide', 'other-chat/keyword-cards/k3/decide']);
		// Its own answer is shown and frees the boxes.
		expect(q('[data-keyword-card-refusal]')).not.toBeNull();
		expect(checks().every((c) => !c.disabled)).toBe(true);
	});
	it('keeps the country and language shown when a later read of them fails, and says they are not set only when none are', async () => {
		setLocale('de');
		await render();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
		const reads = (): number => calls.filter((c) => c.url.endsWith('/keyword-settings')).length;
		const before = reads();
		// A server error: the line stays, not "not set".
		settingsStatus = 500;
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		// A dropped connection: the same.
		settingsStatus = 200;
		settingsDown = true;
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(reads()).toBe(before + 2);
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
		expect(q('[data-keyword-card-settings-missing]')).toBeNull();
		// A route that is not there yet reads as not set.
		settingsDown = false;
		settingsStatus = 404;
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(q('[data-keyword-card-settings]')).toBeNull();
		expect(q('[data-keyword-card-settings-missing]')).not.toBeNull();
	});

	it('shows a list approved while the person was in another chat as approved once back in its chat', async () => {
		let openA!: () => void;
		decideGates = [new Promise<void>((r) => { openA = r; })];
		const props = $state({ threadId: 'shop-chat' });
		const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
		component = mount(ChatKeywordCards, { target, props });
		await settle();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		props.threadId = 'other-chat';
		await settle();
		// Back before the approval answers: the list is read while it is still undecided.
		props.threadId = 'shop-chat';
		await settle();
		expect(q('[data-keyword-card-approve]')).not.toBeNull();
		const lists = (): number => calls.filter((c) => /\/threads\/shop-chat\/keyword-cards$/.test(c.url)).length;
		const before = lists();
		cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z' })];
		openA();
		await settle();
		expect(lists()).toBe(before + 1);
		expect(q('[data-keyword-card-approve]')).toBeNull();
		expect(q('[data-keyword-card-sent-count]')).not.toBeNull();
		expect(q('[data-keyword-card-refusal]')).toBeNull();
	});
	it('does not read the list of the chat before into the next chat when its approval succeeds there late', async () => {
		let openA!: () => void;
		decideGates = [new Promise<void>((r) => { openA = r; })];
		const props = $state({ threadId: 'shop-chat' });
		const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
		component = mount(ChatKeywordCards, { target, props });
		await settle();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		cards = [makeCard({ id: 'k3' })];
		props.threadId = 'other-chat';
		await settle();
		const reads = (): number => calls.filter((c) => /\/threads\/shop-chat\/keyword-cards$/.test(c.url)).length;
		const before = reads();
		cards = [makeCard({ id: 'k1', state: 'decided', version: 2, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z' })];
		openA();
		await settle();
		expect(reads()).toBe(before);
		expect([...target.querySelectorAll('[data-keyword-card]')].map((c) => c.getAttribute('data-keyword-card'))).toEqual(['k3']);
		expect(q('[data-keyword-card-approve]')).not.toBeNull();
	});
	it('says nothing about the country and language while no read has said what they are', async () => {
		settingsReplies = [{ status: 500 }];
		await render();
		expect(calls.filter((c) => c.url.endsWith('/keyword-settings')).length).toBe(1);
		expect(q('[data-keyword-card-settings]')).toBeNull();
		expect(q('[data-keyword-card-settings-missing]')).toBeNull();
		// A success whose body cannot be read says nothing either.
		settingsReplies = [{ status: 200 }];
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(q('[data-keyword-card-settings]')).toBeNull();
		expect(q('[data-keyword-card-settings-missing]')).toBeNull();
		// Then one that does: the line.
		setLocale('de');
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
	});

	it('keeps the line when a read answers with a body it cannot read', async () => {
		setLocale('de');
		await render();
		settingsReplies = [{ status: 200, body: { settings: { locationCode: '2040', languageCode: 'de' } } }];
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
		expect(q('[data-keyword-card-settings-missing]')).toBeNull();
	});

	it('applies an earlier answer that says what the settings are after a later read failed, but never an older one over a newer', async () => {
		setLocale('de');
		settings = null;
		await render();
		expect(q('[data-keyword-card-settings-missing]')).not.toBeNull();
		// Two reads out: the first will say the settings, the second fails first.
		let openFirst!: () => void;
		settingsReplies = [
			{ gate: new Promise<void>((r) => { openFirst = r; }), status: 200, body: { settings: { endpoint: 'search_volume', locationCode: 2040, languageCode: 'de', ownDomain: null, updatedAt: '2026-12-17T08:00:00Z' } } },
			{ status: 500 },
		];
		document.dispatchEvent(new Event('visibilitychange'));
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		openFirst();
		await settle();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Österreich · Sprache: Deutsch');
		// Two reads out again, the newer answers first: the older one that comes after changes nothing.
		let openOlder!: () => void;
		settingsReplies = [
			{ gate: new Promise<void>((r) => { openOlder = r; }), status: 200, body: { settings: null } },
			{ status: 200, body: { settings: { endpoint: 'search_volume', locationCode: 2276, languageCode: 'de', ownDomain: null, updatedAt: '2026-12-17T09:00:00Z' } } },
		];
		document.dispatchEvent(new Event('visibilitychange'));
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Deutschland · Sprache: Deutsch');
		openOlder();
		await settle();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Deutschland · Sprache: Deutsch');
		expect(q('[data-keyword-card-settings-missing]')).toBeNull();
	});

	it('reads the list again in its chat after an approval whose answer never came, but not after a refusal', async () => {
		for (const [drop, status, again] of [[true, 200, 1], [false, 409, 0], [false, 502, 1]] as const) {
			let openA!: () => void;
			decideGates = [new Promise<void>((r) => { openA = r; })];
			decideDrops = drop;
			decideAnswer = { status, body: status === 200 ? { card: makeCard() } : {} };
			cards = [makeCard()];
			const props = $state({ threadId: 'shop-chat' });
			const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
			component = mount(ChatKeywordCards, { target, props });
			await settle();
			await tickTerm('lampe rot');
			q('[data-keyword-card-approve]')!.click();
			await settle();
			props.threadId = 'other-chat';
			await settle();
			props.threadId = 'shop-chat';
			await settle();
			const lists = (): number => calls.filter((c) => /\/threads\/shop-chat\/keyword-cards$/.test(c.url)).length;
			const before = lists();
			openA();
			await settle();
			expect([drop, status, lists() - before]).toEqual([drop, status, again]);
			expect(q('[data-keyword-card-refusal]')).toBeNull();
			unmount(component);
			component = undefined;
		}
	});
	it('does not read the list of the chat before into the next chat when its approval gets no answer there', async () => {
		let openA!: () => void;
		decideGates = [new Promise<void>((r) => { openA = r; })];
		decideDrops = true;
		const props = $state({ threadId: 'shop-chat' });
		const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
		component = mount(ChatKeywordCards, { target, props });
		await settle();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		cards = [makeCard({ id: 'k3' })];
		props.threadId = 'other-chat';
		await settle();
		const reads = (): number => calls.filter((c) => /\/threads\/shop-chat\/keyword-cards$/.test(c.url)).length;
		const before = reads();
		openA();
		await settle();
		expect(reads()).toBe(before);
		expect([...target.querySelectorAll('[data-keyword-card]')].map((c) => c.getAttribute('data-keyword-card'))).toEqual(['k3']);
		expect(q('[data-keyword-card-refusal]')).toBeNull();
	});
	it('keeps a refusal for missing settings when the read after it fails', async () => {
		setLocale('de');
		decideAnswer = { status: 409, body: { code: 'settings_missing' } };
		await render();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
		await tickTerm('lampe rot');
		// Removed in another tab meanwhile; the read after the refusal fails.
		settingsReplies = [{ status: 500 }];
		const reads = (): number => calls.filter((c) => c.url.endsWith('/keyword-settings')).length;
		const before = reads();
		q('[data-keyword-card-approve]')!.click();
		await settle();
		expect(text('[data-keyword-card-refusal]')).toBe('Land und Sprache für Suchbegriffe sind noch nicht gesetzt. Erst dann lässt sich die Liste freigeben.');
		// The refusal asked for the settings once, and that read failed.
		expect(reads()).toBe(before + 1);
		expect(settingsReplies).toHaveLength(0);
		// The same when a read on return fails.
		settingsReplies = [{ status: 200, drop: true }];
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(reads()).toBe(before + 2);
		expect(settingsReplies).toHaveLength(0);
		expect(q('[data-keyword-card-refusal]')).not.toBeNull();
	});

	it('keeps a refusal for missing settings that a read sent before it answers as set', async () => {
		setLocale('de');
		decideAnswer = { status: 409, body: { code: 'settings_missing' } };
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		// The first read waits; the read the refusal starts fails.
		settingsReplies = [{ gate, status: 200, body: { settings } }, { status: 500 }];
		await render();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		expect(q('[data-keyword-card-refusal]')).not.toBeNull();
		release();
		await settle();
		expect(settingsReplies).toHaveLength(0);
		// The older read says set, and the line shows it; it was sent before the refusal, so the refusal stays.
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
		expect(text('[data-keyword-card-refusal]')).toBe('Land und Sprache für Suchbegriffe sind noch nicht gesetzt. Erst dann lässt sich die Liste freigeben.');
	});

	it('clears a refusal for missing settings once a read sent after it answers as set', async () => {
		setLocale('de');
		decideAnswer = { status: 409, body: { code: 'settings_missing' } };
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		// Not set at first; the read the refusal starts waits, then says set.
		settingsReplies = [{ status: 200, body: { settings: null } }, { gate, status: 200, body: { settings: { locationCode: 2756, languageCode: 'de' } } }];
		await render();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
		expect(q('[data-keyword-card-refusal]')).not.toBeNull();
		release();
		await settle();
		expect(settingsReplies).toHaveLength(0);
		expect(q('[data-keyword-card-refusal]')).toBeNull();
		expect(text('[data-keyword-card-settings]')).toBe('Land: Schweiz · Sprache: Deutsch');
	});

	it('clears a refusal for missing settings per card, by the reads sent after that card was refused', async () => {
		setLocale('de');
		decideAnswer = { status: 409, body: { code: 'settings_missing' } };
		cards = [makeCard(), makeCard({ id: 'k2', accepted: [{ input: 'Tisch', term: 'tisch rund' }, { input: 'Stuhl', term: 'stuhl grau' }] })];
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		// Not set at first; the read after the first card's refusal waits and then says set, the one after the second fails.
		settingsReplies = [{ status: 200, body: { settings: null } }, { gate, status: 200, body: { settings: { locationCode: 2756, languageCode: 'de' } } }, { status: 500 }];
		await render();
		await tickTerm('lampe rot');
		q('[data-keyword-card="k1"] [data-keyword-card-approve]')!.click();
		await settle();
		await tickTerm('tisch rund');
		q('[data-keyword-card="k2"] [data-keyword-card-approve]')!.click();
		await settle();
		expect(q('[data-keyword-card="k1"] [data-keyword-card-refusal]')).not.toBeNull();
		expect(q('[data-keyword-card="k2"] [data-keyword-card-refusal]')).not.toBeNull();
		release();
		await settle();
		expect(settingsReplies).toHaveLength(0);
		// Sent after the first refusal: it clears that one; sent before the second: that one stays.
		expect(q('[data-keyword-card="k1"] [data-keyword-card-refusal]')).toBeNull();
		expect(q('[data-keyword-card="k2"] [data-keyword-card-refusal]')).not.toBeNull();
	});
});

describe('the country and language of a search term list', () => {
	const PAGE = '/app/settings/search-terms';
	const href = (sel: string): string | null => q(sel)?.getAttribute('href') ?? null;

	for (const lang of ['de', 'en'] as const) {
		const W = lang === 'de'
			? { change: 'Ändern', set: 'In den Einstellungen festlegen', changed: 'Land oder Sprache für Suchbegriffe wurden inzwischen geändert. Prüf die Angabe über dem Knopf und gib die Liste noch einmal frei.' }
			: { change: 'Change', set: 'Set them in Settings', changed: 'The country or language for search terms changed in the meantime. Check the line above the button and approve the list again.' };

		it(`gives the owner a link to change them, beside the line, in ${lang}`, async () => {
			setLocale(lang);
			await render();
			expect(href('[data-keyword-card-settings-change]')).toBe(PAGE);
			expect(text('[data-keyword-card-settings-change]')).toBe(W.change);
			expect(q('[data-keyword-card-settings-change]')!.parentElement!.textContent).toMatch(new RegExp(`\\S ${W.change}$`));
			expect(q('[data-keyword-card-settings-link]')).toBeNull();
		});

		it(`gives the owner a link to set them, in the note and in the refusal, in ${lang}`, async () => {
			setLocale(lang);
			settings = null;
			decideAnswer = { status: 409, body: { code: 'settings_missing' } };
			await render();
			expect(href('[data-keyword-card-settings-link]')).toBe(PAGE);
			expect(text('[data-keyword-card-settings-link]')).toBe(W.set);
			expect(q('[data-keyword-card-settings-link]')!.parentElement!.textContent).toContain(`. ${W.set}`);
			await tickTerm('lampe rot');
			q('[data-keyword-card-approve]')!.click();
			await settle();
			expect(q('[data-keyword-card-settings-missing]')).toBeNull();
			const links = [...target.querySelectorAll('[data-keyword-card-settings-link]')];
			expect(links).toHaveLength(1);
			expect(links[0]!.closest('[role="alert"]')).not.toBeNull();
			expect(links[0]!.getAttribute('href')).toBe(PAGE);
			// The link stands apart from the sentence before it, in the note as in the refusal.
			expect(links[0]!.closest('[role="alert"]')!.textContent).toContain(`. ${W.set}`);
		});

		it(`words a refusal for changed settings and reads them again, in ${lang}`, async () => {
			setLocale(lang);
			decideAnswer = { status: 409, body: { code: 'settings_changed' } };
			await render();
			await tickTerm('lampe rot');
			const reads = (): number => calls.filter((c) => c.url.endsWith('/keyword-settings')).length;
			const before = reads();
			settings = { locationCode: 2040, languageCode: 'de' };
			q('[data-keyword-card-approve]')!.click();
			await settle();
			expect(text('[data-keyword-card-refusal]')).toBe(W.changed);
			expect(reads()).toBe(before + 1);
			expect(text('[data-keyword-card-settings]')).toBe(lang === 'de' ? 'Land: Österreich · Sprache: Deutsch' : 'Country: Austria · Language: German');
		});
	}

	it('sends no country and language when none are shown', async () => {
		settings = null;
		decideAnswer = { status: 409, body: { code: 'settings_missing' } };
		await render();
		await tickTerm('lampe rot');
		q('[data-keyword-card-approve]')!.click();
		await settle();
		const post = calls.filter((c) => c.method === 'POST');
		expect(post).toHaveLength(1);
		expect(post[0]!.body).toEqual({ version: 1, selected: ['lampe rot'] });
	});

	it('gives no link to anyone but the owner', async () => {
		viewer = 'mandate';
		await render();
		expect(q('[data-keyword-card="k1"]')).not.toBeNull();
		expect(q('[data-keyword-card-owner-only]')).not.toBeNull();
		expect(target.querySelector('a')).toBeNull();
		viewer = 'none';
		if (component) unmount(component);
		component = undefined;
		resetSettingsViewer();
		target.innerHTML = '';
		await render();
		expect(q('[data-keyword-card="k1"]')).not.toBeNull();
		expect(q('[data-keyword-card-owner-only]')).not.toBeNull();
		expect(target.querySelector('a')).toBeNull();
	});

	it('tells a known session that is neither owner nor mandate who approves', async () => {
		setLocale('de');
		viewer = 'none';
		await render();
		expect(q('[data-keyword-card-approve]')).toBeNull();
		expect(text('[data-keyword-card-owner-only]')).toBe('Freigeben kann diese Liste nur der Inhaber dieser Instanz.');
		expect(q('[data-keyword-card-viewer-unknown]')).toBeNull();
	});
});

describe('an approval made here', () => {
	it('moves the focus from the card onto its approved line, and puts nothing in the announcement', async () => {
		await render();
		await tickTerm('lampe rot');
		cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'] })];
		const button = q('[data-keyword-card-approve]')!;
		button.focus();
		button.click();
		await settle();
		const line = q('[data-keyword-card="k1"] [data-keyword-card-sent-count]')!;
		expect(document.activeElement).toBe(line);
		expect(line.getAttribute('tabindex')).toBe('-1');
		expect(text('[data-keyword-card-announce]')).toBe('');
	});

	it('announces nothing when a chat opens with a decided list, nor when the language switches', async () => {
		setLocale('de');
		cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'] })];
		await render();
		expect(text('[data-keyword-card-sent-count]')).not.toBe('');
		expect(text('[data-keyword-card-announce]')).toBe('');
		expect(target.querySelectorAll('[role="status"]')).toHaveLength(1);
		setLocale('en');
		await settle();
		expect(text('[data-keyword-card-announce]')).toBe('');
	});
});

describe('own terms typed on a search term list', () => {
	const WORDS = {
		de: {
			title: 'Eigene Begriffe prüfen',
			hint: 'Ein Begriff pro Zeile oder mit Komma getrennt. lynox sucht sie im Katalog deines Shops. Gefundene kommen in die Liste oben und lassen sich dort anhaken.',
			check: 'Im Katalog prüfen',
			result: '1 gefunden, oben zum Anhaken. 1 nicht im Katalog gefunden, nicht wählbar.',
			erasing: 'Diese Shop-Verbindung wird gerade entfernt. lynox hat nichts gelesen und nichts gesendet. Willst du den Shop weiter nutzen, bitte lynox im Chat, ihn neu zu verbinden, sobald das Entfernen abgeschlossen ist.',
			tooMany: 'Höchstens 200 Begriffe auf einmal. Gerade sind es 201.',
		},
		en: {
			title: 'Check your own terms',
			hint: "One term per line, or separated by commas. lynox looks for them in your store's catalog. Terms it finds join the list above, where you can tick them.",
			check: 'Check in catalog',
			result: '1 found, ready to tick above. 1 not found in the catalog, cannot be chosen.',
			erasing: 'This store connection is being removed. lynox read nothing and sent nothing. To keep using the store, ask lynox in the chat to connect it again once the removal is complete.',
			tooMany: 'At most 200 terms at once. There are 201 now.',
		},
	} as const;

	/** Each cause of a refused catalog read, in its fixed words: before the first page, and after it where a page can come first. */
	const CAUSES = {
		de: [
			[{ code: 'connection_scopes', scopes: { named: ['read_orders', 'read_customers'], others: false } }, 'Die Verbindung zu diesem Shop darf mehr lesen, als ein Chat über sie lesen darf (read_orders, read_customers). Darum hat lynox nichts gelesen und nichts gesendet. Schränk die App des Shops in Shopify auf Zugriffe für Produkte, Dateien, Bestand und Übersetzungen ein und bitte lynox danach im Chat, den Shop neu zu verbinden. Nur neu verbinden hilft nicht, denn der Shop gibt dann wieder dieselben Zugriffe.'],
			[{ code: 'connection_scopes', scopes: { named: ['read_orders', 'read_customers', 'read_shipping', 'read_returns'], others: false }, partly: true }, 'Die Verbindung zu diesem Shop darf mehr lesen, als ein Chat über sie lesen darf (read_orders, read_customers, read_shipping und weitere). Darum hat lynox das Lesen abgebrochen, nichts hinzugefügt und nichts gesendet. Schränk die App des Shops in Shopify auf Zugriffe für Produkte, Dateien, Bestand und Übersetzungen ein und bitte lynox danach im Chat, den Shop neu zu verbinden. Nur neu verbinden hilft nicht, denn der Shop gibt dann wieder dieselben Zugriffe.'],
			[{ code: 'connection_scopes', scopes: { named: ['read_orders'], others: true } }, 'Die Verbindung zu diesem Shop darf mehr lesen, als ein Chat über sie lesen darf (read_orders und weitere). Darum hat lynox nichts gelesen und nichts gesendet. Schränk die App des Shops in Shopify auf Zugriffe für Produkte, Dateien, Bestand und Übersetzungen ein und bitte lynox danach im Chat, den Shop neu zu verbinden. Nur neu verbinden hilft nicht, denn der Shop gibt dann wieder dieselben Zugriffe.'],
			[{ code: 'connection_scopes', scopes: null }, 'Diese Shop-Verbindung stammt aus der Zeit, bevor lynox festhielt, was eine Verbindung lesen darf. Darum hat lynox nichts gelesen und nichts gesendet. Schränk die App des Shops in Shopify auf Zugriffe für Produkte, Dateien, Bestand und Übersetzungen ein und bitte lynox danach im Chat, den Shop neu zu verbinden.'],
			[{ code: 'connection_scopes', scopes: null, partly: true }, 'Diese Shop-Verbindung stammt aus der Zeit, bevor lynox festhielt, was eine Verbindung lesen darf. Darum hat lynox das Lesen abgebrochen, nichts hinzugefügt und nichts gesendet. Schränk die App des Shops in Shopify auf Zugriffe für Produkte, Dateien, Bestand und Übersetzungen ein und bitte lynox danach im Chat, den Shop neu zu verbinden.'],
			// `partly` on an erasure also comes after a complete read (the server asks again once the
			// read is done), so the words claim no stop.
			[{ code: 'erasing', partly: true }, 'Diese Shop-Verbindung wird gerade entfernt. lynox hat nichts hinzugefügt und nichts gesendet. Willst du den Shop weiter nutzen, bitte lynox im Chat, ihn neu zu verbinden, sobald das Entfernen abgeschlossen ist.'],
			[{ code: 'store_unavailable' }, 'Shopify-Shops erreicht lynox nur auf einer Instanz, die lynox betreibt. Darum lassen sich die Begriffe hier nicht am Katalog prüfen. Neu verbinden ändert daran nichts. lynox hat nichts gelesen und nichts gesendet.'],
			[{ code: 'connection_refused' }, 'Der Shop hat das Lesen seines Katalogs abgelehnt. Bitte lynox im Chat, den Shop neu zu verbinden, und versuch es dann noch einmal.'],
		],
		en: [
			[{ code: 'connection_scopes', scopes: { named: ['read_orders', 'read_customers'], others: false } }, 'The connection to this store may read more than a chat may read through it (read_orders, read_customers). So lynox read nothing and sent nothing. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then ask lynox in the chat to connect the store again. Connecting again alone does not help, because the store then grants the same scopes again.'],
			[{ code: 'connection_scopes', scopes: { named: ['read_orders', 'read_customers', 'read_shipping', 'read_returns'], others: false }, partly: true }, 'The connection to this store may read more than a chat may read through it (read_orders, read_customers, read_shipping and more). So lynox stopped reading, added nothing and sent nothing. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then ask lynox in the chat to connect the store again. Connecting again alone does not help, because the store then grants the same scopes again.'],
			[{ code: 'connection_scopes', scopes: { named: ['read_orders'], others: true } }, 'The connection to this store may read more than a chat may read through it (read_orders and more). So lynox read nothing and sent nothing. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then ask lynox in the chat to connect the store again. Connecting again alone does not help, because the store then grants the same scopes again.'],
			[{ code: 'connection_scopes', scopes: null }, 'This store connection dates from before lynox recorded what a connection may read. So lynox read nothing and sent nothing. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then ask lynox in the chat to connect the store again.'],
			[{ code: 'connection_scopes', scopes: null, partly: true }, 'This store connection dates from before lynox recorded what a connection may read. So lynox stopped reading, added nothing and sent nothing. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then ask lynox in the chat to connect the store again.'],
			[{ code: 'erasing', partly: true }, 'This store connection is being removed. lynox added nothing and sent nothing. To keep using the store, ask lynox in the chat to connect it again once the removal is complete.'],
			[{ code: 'store_unavailable' }, 'lynox reaches Shopify stores only on an instance that lynox runs. So the terms cannot be checked against the catalog here. Connecting again does not change that. lynox read nothing and sent nothing.'],
			[{ code: 'connection_refused' }, 'The store refused to let its catalog be read. Ask lynox in the chat to connect the store again, then try again.'],
		],
	} as const;
	const after = (): Card => makeCard({
		version: 2,
		accepted: [{ input: 'Kerze', term: 'kerze' }, { input: 'Lampe — Rot', term: 'lampe rot' }, { input: 'Regal', term: 'regal' }],
		notInCatalog: ['fenster'],
	});
	const input = (): HTMLTextAreaElement => q('[data-keyword-card-typed-input]') as HTMLTextAreaElement;
	const checkButton = (): HTMLButtonElement => q('[data-keyword-card-typed-check]') as HTMLButtonElement;
	async function type(value: string): Promise<void> {
		const field = input();
		field.value = value;
		field.dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
	}

	for (const lang of ['de', 'en'] as const) {
		it(`checks the typed terms and shows the found one to tick and the other as not in the catalog read, in ${lang}`, async () => {
			setLocale(lang);
			typedAnswer = { status: 200, body: { card: after(), typed: { found: [{ input: 'Kerze', term: 'kerze' }], notInCatalog: ['fenster'] }, added: { found: 1, missing: 1, alreadyFound: 0, alreadyMissing: 0, dropped: 0 } }, next: [after()] };
			await render();
			expect(text('[data-keyword-card-typed] label')).toBe(WORDS[lang].title);
			expect(text('[data-keyword-card-typed] p')).toBe(WORDS[lang].hint);
			expect(checkButton().textContent?.trim()).toBe(WORDS[lang].check);
			// Nothing typed: nothing to check.
			expect(checkButton().disabled).toBe(true);
			await type('Kerze, fenster\n\n Kerze ');
			expect(checkButton().disabled).toBe(false);
			checkButton().click();
			await settle();
			const sent = calls.filter((c) => c.url.endsWith(`/keyword-cards/k1/typed`));
			expect(sent).toHaveLength(1);
			expect(sent[0]!.url).toMatch(/\/threads\/shop-chat\/keyword-cards\/k1\/typed$/);
			expect(sent[0]!.method).toBe('POST');
			// One term per line or comma, blanks dropped, the same spelling sent once.
			expect(sent[0]!.body).toEqual({ version: 1, terms: ['Kerze', 'fenster'] });
			// The found term is one to tick; the other is listed apart and cannot be ticked.
			expect(checks().map((c) => c.getAttribute('data-keyword-term-check'))).toEqual(['kerze', 'lampe rot', 'regal']);
			const apart = q('[data-keyword-card-not-in-catalog]')!;
			expect([...apart.querySelectorAll('[data-keyword-term-box]')].map((b) => b.textContent)).toEqual(['fenster']);
			expect(apart.querySelector('input')).toBeNull();
			expect(text('[data-keyword-card-typed-result]')).toBe(WORDS[lang].result);
			expect(input().value).toBe('');
			expect(q('[data-keyword-card-typed-refusal]')).toBeNull();
		});

		it(`words a refused check by its code and adds nothing, in ${lang}`, async () => {
			setLocale(lang);
			typedAnswer = { status: 409, body: { error: 'This store connection is being removed. Nothing was added.', code: 'erasing' } };
			await render();
			await type('kerze');
			checkButton().click();
			await settle();
			expect(text('[data-keyword-card-typed-refusal]')).toBe(WORDS[lang].erasing);
			expect(q('[data-keyword-card-typed-result]')).toBeNull();
			// What was typed stays, so it can be checked again.
			expect(input().value).toBe('kerze');
			expect(checks().map((c) => c.getAttribute('data-keyword-term-check'))).toEqual(['lampe rot', 'regal']);
		});

		it(`words each cause of a refused catalog read in its own sentence, in ${lang}`, async () => {
			setLocale(lang);
			for (const [body, words] of CAUSES[lang]) {
				// A fresh card for each cause.
				if (component) unmount(component);
				component = undefined;
				typedAnswer = { status: 409, body: { error: 'x', ...body } };
				await render();
				await type('kerze');
				checkButton().click();
				await settle();
				expect(text('[data-keyword-card-typed-refusal]'), JSON.stringify(body)).toBe(words);
				expect(q('[data-keyword-card-typed-result]')).toBeNull();
			}
		});

		it(`says when more terms are typed than one check takes, and does not send them, in ${lang}`, async () => {
			setLocale(lang);
			await render();
			await type(Array.from({ length: 201 }, (_, i) => `kerze${String(i)}`).join('\n'));
			expect(text('[data-keyword-card-typed-too-many]')).toBe(WORDS[lang].tooMany);
			expect(checkButton().disabled).toBe(true);
			checkButton().click();
			await settle();
			expect(calls.some((c) => c.url.endsWith('/typed'))).toBe(false);
		});
	}

	it('words every refusal code of the check in both languages', async () => {
		const { typedTermsRefusalKey } = await import('./keyword-cards.js');
		const { t } = await import('../i18n.svelte.js');
		const codes = ['bad_request', 'not_found', 'stale', 'terms_invalid', 'unavailable', 'no_isolation', 'not_one_connection', 'erasing', 'chat_deleted', 'busy', 'rate_limited', 'store_changed', 'too_many', 'host_unknown', 'connection_refused', 'connection_scopes', 'store_unavailable', 'read_failed', 'timeout', 'aborted'];
		for (const lang of ['de', 'en'] as const) {
			setLocale(lang);
			for (const key of [...codes.map((c) => typedTermsRefusalKey(409, c)), typedTermsRefusalKey(403, 'forbidden'), typedTermsRefusalKey(500, undefined)]) {
				expect(t(key), `${key} ${lang}`).not.toBe(key);
			}
		}
	});

	it('keeps the terms ticked before the check', async () => {
		setLocale('de');
		typedAnswer = { status: 200, body: { card: after(), typed: { found: [{ input: 'Kerze', term: 'kerze' }], notInCatalog: ['fenster'] }, added: { found: 1, missing: 1, alreadyFound: 0, alreadyMissing: 0, dropped: 0 } }, next: [after()] };
		await render();
		await tickTerm('regal');
		await type('kerze');
		checkButton().click();
		await settle();
		expect(checks().filter((c) => c.checked).map((c) => c.getAttribute('data-keyword-term-check'))).toEqual(['regal']);
		q('[data-keyword-card-approve]')!.click();
		await settle();
		// The approval names the version the check left the list at.
		expect(calls.filter((c) => c.url.endsWith('/decide')).map((c) => c.body)).toEqual([{ version: 2, selected: ['regal'], shown: SHOWN }]);
	});

	it('offers the field on a list none of whose terms were found, when the store has public products', async () => {
		setLocale('de');
		cards = [makeCard({ accepted: [], notInCatalog: ['wolke'] })];
		await render();
		expect(q('[data-keyword-card-typed-input]')).not.toBeNull();
		expect(q('[data-keyword-card-approve]')).toBeNull();
	});

	it('shows the counts the server sends, in each of its forms, and says when the rest was there', async () => {
		setLocale('de');
		// Two forms found and new: the card after the check holds both.
		const two = (version: number): Card => makeCard({
			version,
			accepted: [{ input: 'Kerze', term: 'kerze' }, { input: 'Lampe — Rot', term: 'lampe rot' }, { input: 'Regal', term: 'regal' }, { input: 'Wolke', term: 'wolke' }],
		});
		const answer = (version: number, added: Record<string, number>): typeof typedAnswer =>
			({ status: 200, body: { card: two(version), typed: { found: [], notInCatalog: [] }, added }, next: [two(version)] });
		const check = async (value: string): Promise<void> => { await type(value); checkButton().click(); await settle(); };
		const rest = (): string | null => q('[data-keyword-card-typed-rest]')?.textContent?.trim() ?? null;
		typedAnswer = answer(2, { found: 2, missing: 0, alreadyFound: 0, alreadyMissing: 0, dropped: 0 });
		await render();
		await check('Kerze, Wolke');
		expect(text('[data-keyword-card-typed-result]')).toBe('2 gefunden, oben zum Anhaken.');
		expect(rest()).toBeNull();
		// Nothing new: all of them were there, never "none found".
		typedAnswer = answer(3, { found: 0, missing: 0, alreadyFound: 1, alreadyMissing: 1, dropped: 0 });
		await check('kerze, fenster');
		expect(text('[data-keyword-card-typed-result]')).toBe('Alle schon vorhanden, nichts hinzugefügt.');
		expect(rest()).toBeNull();
		// Only a miss new, and a found term was there already: the misses alone, then the rest.
		typedAnswer = answer(4, { found: 0, missing: 1, alreadyFound: 1, alreadyMissing: 0, dropped: 0 });
		await check('kerze, regen');
		expect(q('[data-keyword-card-typed-result]')!.firstChild?.textContent?.trim()).toBe('1 nicht im Katalog gefunden, nicht wählbar.');
		expect(rest()).toBe('Die übrigen sind schon vorhanden.');
		// Only a miss new, and nothing found: none found.
		typedAnswer = answer(5, { found: 0, missing: 1, alreadyFound: 0, alreadyMissing: 0, dropped: 0 });
		await check('wolke2');
		expect(text('[data-keyword-card-typed-result]')).toBe('Keiner davon im Katalog gefunden, nicht wählbar.');
		setLocale('en');
		await settle();
		expect(text('[data-keyword-card-typed-result]')).toBe('None of them found in the catalog, cannot be chosen.');
		typedAnswer = answer(6, { found: 0, missing: 0, alreadyFound: 1, alreadyMissing: 0, dropped: 0 });
		await check('kerze');
		expect(text('[data-keyword-card-typed-result]')).toBe('All of them already there, nothing added.');
		// The not-in-catalog list is full: the new misses were not there, so never "all there".
		typedAnswer = answer(8, { found: 0, missing: 0, alreadyFound: 0, alreadyMissing: 0, dropped: 2 });
		await check('regen, sturm');
		expect(text('[data-keyword-card-typed-result]')).toBe('None of them found in the catalog, cannot be chosen.');
		expect(rest()).toBeNull();
		typedAnswer = answer(7, { found: 0, missing: 2, alreadyFound: 1, alreadyMissing: 0, dropped: 0 });
		await check('kerze, regen, sturm');
		expect(q('[data-keyword-card-typed-result]')!.firstChild?.textContent?.trim()).toBe('2 not found in the catalog, cannot be chosen.');
		expect(rest()).toBe('The rest are already there.');
		// The list is full and something was added: the misses it did not take count with the listed one,
		// and no rest sentence, since the card does not show every term the check met.
		typedAnswer = answer(9, { found: 1, missing: 1, alreadyFound: 1, alreadyMissing: 0, dropped: 2 });
		await check('kerze, wolke, regen, sturm, hagel');
		expect(text('[data-keyword-card-typed-result]')).toBe('1 found, ready to tick above. 3 not found in the catalog, cannot be chosen.');
		expect(rest()).toBeNull();
		typedAnswer = answer(10, { found: 0, missing: 1, alreadyFound: 1, alreadyMissing: 0, dropped: 2 });
		await check('kerze, regen, sturm, hagel');
		expect(text('[data-keyword-card-typed-result]')).toBe('3 not found in the catalog, cannot be chosen.');
		expect(rest()).toBeNull();
	});

	it('offers no field to a mandate, nor on a decided list', async () => {
		viewer = 'mandate';
		await render();
		expect(q('[data-keyword-card-typed]')).toBeNull();
		if (component) unmount(component);
		component = undefined;
		resetSettingsViewer();
		viewer = 'owner';
		cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z' })];
		await render();
		expect(q('[data-keyword-card-typed]')).toBeNull();
	});
});

describe('after a run of this chat', () => {
	const listReads = (): number => calls.filter((c) => c.method === 'GET' && /\/threads\/[^/]+\/keyword-cards$/.test(c.url)).length;

	it('shows a list the run sent as sent and a list it proposed, without a reload, and reads nothing while the run goes on', async () => {
		cards = [makeCard({ state: 'decided', version: 2, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z' })];
		const props = $state({ threadId: 'shop-chat', streaming: true });
		const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
		setLocale('en');
		component = mount(ChatKeywordCards, { target, props });
		await settle();
		expect(q('[data-keyword-card="k1"]')!.getAttribute('data-keyword-card-state')).toBe('decided');
		const before = listReads();
		// The run sends k1 and proposes k2 on the server.
		cards = [
			makeCard({ state: 'consumed', version: 3, decided: ['lampe rot'], decidedAt: '2026-12-16T09:00:00Z', consumedAt: '2026-12-16T09:05:00Z' }),
			makeCard({ id: 'k2' }),
		];
		props.streaming = true;
		await settle();
		expect(listReads()).toBe(before);
		props.streaming = false;
		await settle();
		expect(listReads()).toBe(before + 1);
		expect(q('[data-keyword-card="k1"]')!.getAttribute('data-keyword-card-state')).toBe('consumed');
		expect(text('[data-keyword-card="k1"] [data-keyword-card-sent-count]')).toBe('Sent: 1 of 2 suggested terms, to your DataForSEO account.');
		expect(q('[data-keyword-card="k2"]')!.getAttribute('data-keyword-card-state')).toBe('proposed');
	});

	it('reads the lists once on mount when no run goes on, and again only after a run that starts and ends', async () => {
		const props = $state({ threadId: 'shop-chat', streaming: false });
		const { default: ChatKeywordCards } = await import('./ChatKeywordCards.svelte');
		component = mount(ChatKeywordCards, { target, props });
		await settle();
		const first = listReads();
		expect(first).toBe(1);
		props.streaming = true;
		await settle();
		expect(listReads()).toBe(first);
		props.streaming = false;
		await settle();
		expect(listReads()).toBe(first + 1);
	});
});
