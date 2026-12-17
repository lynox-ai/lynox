import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from '../i18n.svelte.js';
import { configure } from '../config.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { dismissToast, getToasts } from '../stores/toast.svelte.js';
import { KEYWORD_LANGUAGE_CODES, KEYWORD_LOCATION_CODES } from './keyword-cards.js';

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

/**
 * The settings page for search terms: the owner picks a country and a language from the closed
 * lists, named in the UI language and sorted by that name, and saves only that field; a mandate
 * reads the values under the owner notice.
 */
let component: Record<string, unknown> | undefined;
let target: HTMLElement;
let viewer: 'owner' | 'mandate' | 'none';
let configStatus: number;
let stored: Record<string, unknown> | undefined;
let putAnswer: { status: number; body: unknown };
let calls: { url: string; method: string; body: unknown }[];
const locale = getLocale();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	for (const toast of getToasts()) dismissToast(toast.id);
	viewer = 'owner';
	configStatus = 200;
	stored = undefined;
	putAnswer = { status: 200, body: { ok: true } };
	calls = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const method = init?.method ?? 'GET';
		calls.push({ url: u, method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config') && method === 'GET') return configStatus === 200 ? reply({ viewer, ...(stored === undefined ? {} : { keyword_settings: stored }) }) : reply({ error: 'unavailable' }, configStatus);
		if (u.endsWith('/config') && method === 'PUT') return reply(putAnswer.body, putAnswer.status);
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
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
async function render(): Promise<void> {
	const { default: Page } = await import('./KeywordSearchSettings.svelte');
	component = mount(Page, { target });
	await settle();
}
/** The read-only rows as "Label: value", one per row. */
const rows = (): string[] => [...target.querySelectorAll('[data-testid="read-only-rows"] > div')].map((r) => r.textContent?.replace(/\s+/g, ' ').trim() ?? '');
const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => target.querySelector<T>(sel);
const text = (sel: string): string => q(sel)?.textContent?.trim() ?? '';
const options = (sel: string): { value: string; label: string; disabled: boolean }[] =>
	[...q<HTMLSelectElement>(sel)!.options].map((o) => ({ value: o.value, label: o.textContent?.trim() ?? '', disabled: o.disabled }));
async function choose(sel: string, value: string): Promise<void> {
	const select = q<HTMLSelectElement>(sel)!;
	select.value = value;
	select.dispatchEvent(new Event('change', { bubbles: true }));
	await settle();
}

const WORDS = {
	de: {
		title: 'Suchbegriffe',
		intro: 'DataForSEO wertet freigegebene Suchbegriffe für dieses Land und diese Sprache aus. Ohne diese Angaben lässt sich keine Suchbegriff-Liste freigeben.',
		choose: 'Bitte wählen', country: 'Land', language: 'Sprache', saved: 'Gespeichert.', notSet: 'Nicht gesetzt',
		swiss: 'Schweiz', german: 'Deutsch',
	},
	en: {
		title: 'Search terms',
		intro: 'DataForSEO looks up approved search terms for this country and language. Without them, no search term list can be approved.',
		choose: 'Choose', country: 'Country', language: 'Language', saved: 'Saved.', notSet: 'Not set',
		swiss: 'Switzerland', german: 'German',
	},
} as const;

describe('the search terms settings page', () => {
	for (const lang of ['de', 'en'] as const) {
		const W = WORDS[lang];

		it(`preselects nothing while nothing is set, and offers the lists sorted by name, in ${lang}`, async () => {
			setLocale(lang);
			await render();
			expect(q('h1')!.textContent?.trim()).toBe(W.title);
			expect(q('header p')!.textContent?.trim()).toBe(W.intro);
			for (const [sel, codes] of [['[data-testid="search-terms-country"]', KEYWORD_LOCATION_CODES.map(String)], ['[data-testid="search-terms-language"]', [...KEYWORD_LANGUAGE_CODES]]] as const) {
				const opts = options(sel);
				expect(q<HTMLSelectElement>(sel)!.value).toBe('');
				expect(opts[0]).toEqual({ value: '', label: W.choose, disabled: false });
				const rest = opts.slice(1);
				expect(rest.map((o) => o.value).sort()).toEqual([...codes].sort());
				const labels = rest.map((o) => o.label);
				expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b, lang)));
				// Each one by its name, never by its code.
				for (const o of rest) expect(o.label).not.toBe(o.value);
			}
			expect(q<HTMLButtonElement>('[data-testid="search-terms-save"]')!.disabled).toBe(true);
		});

		it(`shows what is set and saves only this field, then confirms, in ${lang}`, async () => {
			setLocale(lang);
			stored = { location_code: 2756, language_code: 'de' };
			await render();
			const country = q<HTMLSelectElement>('[data-testid="search-terms-country"]')!;
			expect(country.value).toBe('2756');
			expect(country.selectedOptions[0]!.textContent?.trim()).toBe(W.swiss);
			expect(q<HTMLSelectElement>('[data-testid="search-terms-language"]')!.selectedOptions[0]!.textContent?.trim()).toBe(W.german);
			// Once set, "choose" can no longer be picked.
			expect(options('[data-testid="search-terms-country"]')[0]!.disabled).toBe(true);
			await choose('[data-testid="search-terms-country"]', '2040');
			q('[data-testid="search-terms-save"]')!.click();
			await settle();
			const put = calls.filter((c) => c.method === 'PUT');
			expect(put).toHaveLength(1);
			expect(put[0]!.body).toEqual({ keyword_settings: { location_code: 2040, language_code: 'de' } });
			expect(getToasts().map((x) => x.message)).toContain(W.saved);
		});

		it(`shows a mandate the values as text under the owner notice, without a picker, in ${lang}`, async () => {
			setLocale(lang);
			viewer = 'mandate';
			stored = { location_code: 2756, language_code: 'de' };
			await render();
			expect(q('[data-testid="owner-only-notice"]')).not.toBeNull();
			expect(q('select')).toBeNull();
			expect(q('[data-testid="search-terms-save"]')).toBeNull();
			expect(rows()).toEqual([`${W.country}: ${W.swiss}`, `${W.language}: ${W.german}`]);
		});

		it(`shows a mandate "not set" while nothing is set, in ${lang}`, async () => {
			setLocale(lang);
			viewer = 'mandate';
			await render();
			expect(rows()).toEqual([`${W.country}: ${W.notSet}`, `${W.language}: ${W.notSet}`]);
		});
	}

	it('saves nothing until both are chosen', async () => {
		await render();
		await choose('[data-testid="search-terms-country"]', '2276');
		expect(q<HTMLButtonElement>('[data-testid="search-terms-save"]')!.disabled).toBe(true);
		await choose('[data-testid="search-terms-language"]', 'fr');
		expect(q<HTMLButtonElement>('[data-testid="search-terms-save"]')!.disabled).toBe(false);
		q('[data-testid="search-terms-save"]')!.click();
		await settle();
		expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ keyword_settings: { location_code: 2276, language_code: 'fr' } }]);
	});

	it('says on the page that the settings could not be loaded, instead of loading forever', async () => {
		setLocale('de');
		configStatus = 503;
		await render();
		expect(text('[data-testid="search-terms-load-failed"]')).toBe('Die Einstellungen für Suchbegriffe konnten nicht geladen werden.');
		expect(q('select')).toBeNull();
		expect(target.textContent).not.toContain('Lädt');
	});

	it('shows the page once a later load answers, after one that failed', async () => {
		configStatus = 503;
		stored = { location_code: 2756, language_code: 'de' };
		await render();
		expect(q('[data-testid="search-terms-load-failed"]')).not.toBeNull();
		configStatus = 200;
		try {
			// A new address for the engine reads the settings again.
			configure({ apiBase: '/api-next' });
			await settle();
			expect(calls.filter((c) => c.url === '/api-next/config')).toHaveLength(1);
			expect(q('[data-testid="search-terms-load-failed"]')).toBeNull();
			expect(q<HTMLSelectElement>('[data-testid="search-terms-country"]')!.value).toBe('2756');
		} finally {
			configure({ apiBase: '/api' });
		}
	});

	it('shows a known session that is neither owner nor mandate the values as text, without a picker', async () => {
		setLocale('de');
		viewer = 'none';
		stored = { location_code: 2756, language_code: 'de' };
		await render();
		expect(q('[data-testid="owner-only-notice"]')).not.toBeNull();
		expect(q('select')).toBeNull();
		expect(q('[data-testid="search-terms-save"]')).toBeNull();
		expect(rows()).toEqual(['Land: Schweiz', 'Sprache: Deutsch']);
	});

	it('reads each stored field off the lists as not set, and keeps the other', async () => {
		stored = { location_code: 2756, language_code: 'pt' };
		await render();
		expect(q<HTMLSelectElement>('[data-testid="search-terms-country"]')!.value).toBe('2756');
		expect(q<HTMLSelectElement>('[data-testid="search-terms-language"]')!.value).toBe('');
		// Not set means nothing to save until a language is chosen.
		expect(q<HTMLButtonElement>('[data-testid="search-terms-save"]')!.disabled).toBe(true);
	});

	it('reads a stored value off the lists as not set', async () => {
		stored = { location_code: 2208, language_code: 'pt' };
		await render();
		expect(q<HTMLSelectElement>('[data-testid="search-terms-country"]')!.value).toBe('');
		expect(q<HTMLSelectElement>('[data-testid="search-terms-language"]')!.value).toBe('');
	});

	it('says a refused save and keeps the choice', async () => {
		setLocale('de');
		stored = { location_code: 2756, language_code: 'de' };
		putAnswer = { status: 400, body: { error: 'Invalid config' } };
		await render();
		q('[data-testid="search-terms-save"]')!.click();
		await settle();
		expect(getToasts().some((x) => x.type === 'error')).toBe(true);
		expect(getToasts().map((x) => x.message)).not.toContain('Gespeichert.');
		expect(q<HTMLSelectElement>('[data-testid="search-terms-country"]')!.value).toBe('2756');
	});
});
