import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { setLocale, getLocale, t } from '../i18n.svelte.js';

// A bulk run's reads, planned by a person with delegated access, are said in words with the
// product by its name and the store's host; the row's path, form and key stand only under
// "Technische Angaben" (U-438). A word says all its form returns (shopify-graphql.ts).

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let answer: { status: number; body: unknown } = { status: 200, body: { entries: [], before: null } };
let locale: string;

const IDA = { email: 'ida@example.invalid', display: 'IDA', mandateId: 'M-1' };
const NOW = Date.now();
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();

beforeEach(() => {
	locale = getLocale();
	setLocale('de');
	vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } })));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(locale as 'de' | 'en');
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

let nextId = 0;
const read = (action: string, target: string | null, minutesAgo = 1, phase = 'read'): Record<string, unknown> =>
	({ kind: 'event', id: `ev${String(nextId++)}`, action, target, phase, at: at(minutesAgo), person: IDA });

async function render(entries: unknown[]): Promise<void> {
	answer = { status: 200, body: { entries, before: null, complete: true } };
	const { default: AccessTrailView } = await import('./AccessTrailView.svelte');
	component = mount(AccessTrailView, { target });
	await settle();
}

const items = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('ul > li[data-entry-kind]')];
const text = (el: Element | null | undefined): string => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';


const HOST = 'shop.example.myshopify.com';
const GQL = `${HOST}/admin/api/2026-10/graphql.json`;
const bulk = (target: string, extra: Record<string, unknown> = {}, minutesAgo = 1): Record<string, unknown> =>
	({ ...read('bulk:read', target, minutesAgo), runId: 'run-1', ...extra });
/** The line without its technical details: what a person reads first. */
const mainText = (li: Element | undefined): string => {
	const copy = li?.cloneNode(true) as HTMLElement | undefined;
	copy?.querySelectorAll('[data-technical]').forEach((d) => d.remove());
	return text(copy);
};

const WORDS: ReadonlyArray<[string, string, string]> = [
	[`POST ${GQL} shopify_product_read gid://shopify/Product/7`, 'Angaben eines Produkts: Titel, Beschreibung, Typ, Hersteller, Status, Tags, SEO-Texte', 'Product details: title, description, type, vendor, status, tags, SEO texts'],
	[`POST ${GQL} shopify_media_read gid://shopify/MediaImage/3`, 'Alt-Text eines Produktbilds', 'Alt text of a product image'],
	[`POST ${GQL} shopify_products_list status:active`, 'Liste der Produkte (nur Kennungen)', 'List of products (ids only)'],
	[`POST ${GQL} shopify_media_list`, 'Liste der Produktbilder (Kennungen und Medientyp)', 'List of product images (ids and media type)'],
	['GET api.example.com/v3/items/<key>', 'Ein Eintrag mit allen Feldern', 'One record with all its fields'],
];

describe('the reads of a bulk run, in words with their host', () => {
	it('says each form with the word decided for it, in German', async () => {
		for (const [targetText, de] of WORDS) {
			await render([bulk(targetText)]);
			const [li] = items();
			expect(text(li?.querySelector('[data-word]')), targetText).toBe(de);
			expect(mainText(li), targetText).toContain('Lesezugriff (Massenlauf)');
			if (component) unmount(component);
			component = undefined;
			target.replaceChildren();
		}
	});

	it('and in English', async () => {
		setLocale('en');
		for (const [targetText, , en] of WORDS) {
			await render([bulk(targetText)]);
			const [li] = items();
			expect(text(li?.querySelector('[data-word]')), targetText).toBe(en);
			expect(mainText(li), targetText).toContain('Read access (bulk run)');
			if (component) unmount(component);
			component = undefined;
			target.replaceChildren();
		}
	});

	it('names the product and the store, and shows the path, form and key only under the technical details', async () => {
		await render([bulk(`POST ${GQL} shopify_product_read gid://shopify/Product/7`, { name: 'Teekanne Blau' })]);
		const [li] = items();
		expect(text(li?.querySelector('[data-name]'))).toBe('Teekanne Blau');
		expect(text(li?.querySelector('[data-host]'))).toBe(HOST);
		const main = mainText(li);
		for (const raw of ['graphql', 'gid://', 'shopify_product_read', 'POST', 'bulk:read']) expect(main, raw).not.toContain(raw);
		const details = li?.querySelector('details[data-technical]');
		expect(details).not.toBeNull();
		expect(details?.hasAttribute('open')).toBe(false);
		expect(text(details?.querySelector('summary'))).toBe('Technische Angaben');
		expect(text(details?.querySelector('[data-route]'))).toBe(`bulk:read · POST ${GQL} shopify_product_read gid://shopify/Product/7`);
		// The route breaks only after a slash, a query sign, `&` or `=`.
		const pieces = [...(details?.querySelector('[data-route]')?.childNodes ?? [])].filter((n) => n.nodeType === 3 && n.textContent !== '').map((n) => n.textContent ?? '');
		for (const p of pieces.slice(0, -1)) expect(p, p).toMatch(/[/?&=]$/);
		expect(pieces.join('')).toContain('gid://shopify/Product/7');
	});

	it('says "Technical details" in English', async () => {
		setLocale('en');
		await render([bulk(`POST ${GQL} shopify_media_list`)]);
		expect(text(items()[0]?.querySelector('details[data-technical] summary'))).toBe('Technical details');
	});

	it('keeps a bulk read of a form it does not know on its route, as before', async () => {
		await render([bulk(`POST ${GQL} shopify_other_read gid://shopify/Product/7`)]);
		const [li] = items();
		expect(li?.querySelector('[data-technical]')).toBeNull();
		expect(li?.querySelector('[data-word]')).toBeNull();
		expect(text(li?.querySelector('[data-route]'))).toContain('shopify_other_read');
	});

	it('folds the same read again into one line that names the store, with no path in its summary', async () => {
		const t7 = `POST ${GQL} shopify_product_read gid://shopify/Product/7`;
		await render([bulk(t7, { name: 'Teekanne Blau' }, 1), bulk(t7, { name: 'Teekanne Blau' }, 2), bulk(t7, { name: 'Teekanne Blau' }, 3)]);
		const [li] = items();
		expect(li?.dataset['entryKind']).toBe('repeat');
		const summary = li?.querySelector('[data-repeat-summary]');
		expect(text(summary)).toMatch(/^Lesezugriff \(Massenlauf\) Angaben eines Produkts: .+ \(3×, .+\) Teekanne Blau shop\.example\.myshopify\.com$/);
		expect(summary?.querySelector('[data-route]')).toBeNull();
		// Each read, opened, carries its own technical details.
		expect(li?.querySelectorAll('details [data-entry-kind="event"] details[data-technical]')).toHaveLength(3);
	});
});

describe('the date in English follows the rest of the English interface', () => {
	it('writes month before day (en-US), not 24/11/2026', async () => {
		setLocale('en');
		const e = { ...read('GET /api/threads', '/api/threads'), at: '2026-11-24T12:00:00.000Z' };
		await render([e]);
		const shown = text(items()[0]);
		expect(shown).toContain('11/24/2026');
		expect(shown).not.toContain('24/11/2026');
	});
});
