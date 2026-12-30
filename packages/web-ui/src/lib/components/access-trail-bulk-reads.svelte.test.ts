import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { setLocale, getLocale, t } from '../i18n.svelte.js';
import { BULK_READ_FIELDS } from '../access-trail-words.js';
import { SHOPIFY_READ_DOCUMENTS, SHOPIFY_METAFIELD_READ_DOCUMENTS, SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS, SHOPIFY_WEBHOOK_DOCUMENTS } from '../../../../../src/core/shopify-graphql.js';
import { SHOPIFY_SHOP_LOCALES_DOCUMENT, SHOPIFY_TRANSLATION_READ_DOCUMENT } from '../../../../../src/core/shopify-translation-shape.js';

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

// The rows as the engine writes them (`graphqlRead`, bulk-external.ts; `shopifyReadRequest`).
const WORDS: ReadonlyArray<[string, string, string]> = [
	[`POST ${GQL} shopify_product_read gid://shopify/Product/7`, 'Angaben eines Produkts: Titel, Handle, Beschreibung, Produkttyp, Anbieter, Status, Tags, SEO-Texte', 'Product details: title, handle, description, product type, vendor, status, tags, SEO texts'],
	[`POST ${GQL} shopify_media_read gid://shopify/MediaImage/3`, 'Alt-Text eines Produktbilds', 'Alt text of a product image'],
	[`POST ${GQL} shopify_products_list id:>0 AND status:"active"`, 'Liste der Produkte (nur Kennungen)', 'List of products (ids only)'],
	[`POST ${GQL} shopify_media_list id:>0`, 'Liste der Produktmedien (Kennungen, Titel der Produkte und Medientyp)', 'List of product media (ids, product titles and media type)'],
	[`POST ${GQL} shopify_metafield_read gid://shopify/Product/7`, 'Angaben eines Produkts und seine Metafelder: Titel, Handle, Beschreibung, Produkttyp, Anbieter, Tags, SEO-Texte, dazu je Metafeld Schlüssel, Wert und die Prüfsumme des Werts', "Details of a product and its metafields: title, handle, description, product type, vendor, tags, SEO texts, and for each metafield its key, its value and the value's checksum"],
	[`POST ${GQL} shopify_metafield_value_read gid://shopify/Product/7`, 'Name eines Produkts und seine Metafelder: Titel, Handle, dazu je Metafeld Schlüssel, Wert und die Prüfsumme des Werts', "The name of a product and its metafields: title, handle, and for each metafield its key, its value and the value's checksum"],
	[`POST ${GQL} shopify_metafield_definition custom.material`, 'Definition eines Metafelds: Namespace, Schlüssel, Typ und wofür es gilt', 'Definition of a metafield: namespace, key, type and what it applies to'],
];

describe('the reads of a bulk run, in words with their host', () => {
	it('says each form with the word decided for it, in German, and not its form or key', async () => {
		for (const [targetText, de] of WORDS) {
			await render([bulk(targetText)]);
			const [li] = items();
			expect(text(li?.querySelector('[data-word]')), targetText).toBe(de);
			expect(mainText(li), targetText).toContain('Lesezugriff (Massenlauf)');
			expect(mainText(li), targetText).not.toMatch(/shopify_|gid:\/\/|custom\./);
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
			expect(mainText(li), targetText).not.toMatch(/shopify_|gid:\/\/|custom\./);
			if (component) unmount(component);
			component = undefined;
			target.replaceChildren();
		}
	});

	it('names an image read as the target list does: its product and its place, never its key', async () => {
		const IMG = `POST ${GQL} shopify_media_read gid://shopify/MediaImage/3`;
		const cases: [Record<string, unknown>, string, string][] = [
			[{ name: 'Linen Shirt', image: { n: 2, of: 3 } }, 'Linen Shirt · Bild 2 von 3', 'Linen Shirt · image 2 of 3'],
			[{ name: 'Linen Shirt', image: { n: 2 } }, 'Linen Shirt · Bild 2', 'Linen Shirt · image 2'],
			[{ image: { n: 2, of: 3 } }, 'Bild 2 von 3', 'Image 2 of 3'],
			[{ name: 'Linen Shirt', image: { n: 2, of: 3, shared: true } }, 'Linen Shirt · Bild 2 von 3 · auch an anderen Produkten', 'Linen Shirt · image 2 of 3 · also on other products'],
		];
		for (const [extra, de, en] of cases) {
			for (const [lang, want] of [['de', de], ['en', en]] as const) {
				setLocale(lang);
				await render([bulk(IMG, extra)]);
				const [li] = items();
				expect(text(li?.querySelector('[data-name]')), `${lang} ${JSON.stringify(extra)}`).toBe(want);
				expect(mainText(li)).not.toContain('gid://');
				if (component) unmount(component);
				component = undefined;
				target.replaceChildren();
			}
		}
		setLocale('de');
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

	it('says a catalog read for search terms as its own kind, with its word and host, and never as a bulk run', async () => {
		const row = `POST ${GQL} shopify_catalog_list id:>0`;
		const catalog = (minutesAgo = 1): Record<string, unknown> => read('catalog:read', row, minutesAgo);
		const de = 'Liste der Produkte im Onlineshop: Kennungen, Titel, Produkttyp, Anbieter, Status, Kategorie, ob Geschenkkarte, Adresse im Onlineshop';
		await render([catalog()]);
		let [li] = items();
		expect(text(li?.querySelector('[data-word]'))).toBe(de);
		expect(text(li?.querySelector('[data-host]'))).toBe(HOST);
		expect(mainText(li)).toContain('Lesezugriff (Suchbegriffe)');
		expect(mainText(li)).not.toContain('Massenlauf');
		for (const raw of ['graphql', 'shopify_catalog_list', 'POST', 'catalog:read', 'id:>']) expect(mainText(li), raw).not.toContain(raw);
		expect(text(li?.querySelector('details[data-technical] [data-route]'))).toBe(`catalog:read · ${row}`);
		if (component) unmount(component);
		component = undefined;
		target.replaceChildren();
		setLocale('en');
		await render([catalog()]);
		[li] = items();
		expect(mainText(li)).toContain('Read access (search terms)');
		expect(text(li?.querySelector('[data-word]'))).toBe('List of products in the Online Store: ids, title, product type, vendor, status, category, whether a gift card, Online Store address');
		if (component) unmount(component);
		component = undefined;
		target.replaceChildren();
		// The catalog form under a bulk run's action has no word: a bulk run never reads it.
		setLocale('de');
		await render([bulk(row)]);
		[li] = items();
		expect(li?.querySelector('[data-word]')).toBeNull();
		expect(mainText(li)).toContain('Lesezugriff (Massenlauf)');
	});

	it('says "Technical details" in English', async () => {
		setLocale('en');
		await render([bulk(`POST ${GQL} shopify_media_list id:>0`)]);
		expect(text(items()[0]?.querySelector('details[data-technical] summary'))).toBe('Technical details');
	});

	it('keeps a REST read on its path, with no word: its row cannot tell a list page from one record', async () => {
		await render([bulk('GET api.example.com/wp-json/wc/v3/products')]);
		const [li] = items();
		expect(li?.querySelector('[data-word]')).toBeNull();
		expect(li?.querySelector('[data-technical]')).toBeNull();
		expect(mainText(li)).toContain('Lesezugriff (Massenlauf)');
		expect(text(li?.querySelector('[data-route]'))).toBe('GET api.example.com/wp-json/wc/v3/products');
		expect(mainText(li)).not.toContain('bulk:read');
	});

	it('folds REST list pages into one line that names the path, not a record', async () => {
		const page = 'GET api.example.com/wp-json/wc/v3/products';
		await render([bulk(page, {}, 1), bulk(page, {}, 2), bulk(page, {}, 3)]);
		const summary = text(items()[0]?.querySelector('[data-repeat-summary]'));
		expect(summary).toMatch(/^Lesezugriff \(Massenlauf\) GET api\.example\.com\/wp-json\/wc\/v3\/products \(3×, .+\)$/);
		expect(summary).not.toContain('bulk:read');
	});

	it('keeps a bulk read of a form it does not know on its row, under its kind', async () => {
		await render([bulk(`POST ${GQL} shopify_other_read gid://shopify/Product/7`)]);
		const [li] = items();
		expect(li?.querySelector('[data-technical]')).toBeNull();
		expect(li?.querySelector('[data-word]')).toBeNull();
		expect(mainText(li)).toContain('Lesezugriff (Massenlauf)');
		expect(text(li?.querySelector('[data-route]'))).toBe(`POST ${GQL} shopify_other_read gid://shopify/Product/7`);
	});

	it('says the word of a read whose address did not parse, and shows no host for it', async () => {
		const raw = 'POST <unparsed url> shopify_product_read gid://shopify/Product/7';
		await render([bulk(raw, {}, 1), bulk(`POST ${GQL} shopify_media_list id:>0`, {}, 2)]);
		const [unparsed, parsed] = items();
		expect(text(unparsed?.querySelector('[data-word]'))).toMatch(/^Angaben eines Produkts/);
		expect(unparsed?.querySelector('[data-host]')).toBeNull();
		expect(mainText(unparsed)).not.toContain('unparsed');
		expect(text(unparsed?.querySelector('details[data-technical] [data-route]'))).toBe(`bulk:read · ${raw}`);
		// A parsed one beside it keeps its host.
		expect(text(parsed?.querySelector('[data-host]'))).toBe(HOST);
	});

	it('keeps the reads of one product by two runs on two lines, each with its run\'s name', async () => {
		const t7 = `POST ${GQL} shopify_product_read gid://shopify/Product/7`;
		await render([
			bulk(t7, { name: 'Teekanne Rot', runId: 'run-2' }, 1), bulk(t7, { name: 'Teekanne Rot', runId: 'run-2' }, 2),
			bulk(t7, { name: 'Teekanne Blau', runId: 'run-1' }, 3), bulk(t7, { name: 'Teekanne Blau', runId: 'run-1' }, 4),
		]);
		const lines = items();
		expect(lines.map((li) => li.dataset['entryKind'])).toEqual(['repeat', 'repeat']);
		expect(lines.map((li) => text(li.querySelector('[data-repeat-summary] [data-name]')))).toEqual(['Teekanne Rot', 'Teekanne Blau']);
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

describe('the date in English is written as the other English views write it', () => {
	it('writes day before month (en-GB), not 11/24/2026', async () => {
		setLocale('en');
		// Noon in the test's own time zone, so the day is the 24th wherever it runs.
		const e = { ...read('GET /api/threads', '/api/threads'), at: new Date(2026, 10, 24, 12).toISOString() };
		await render([e]);
		const shown = text(items()[0]);
		expect(shown).toContain('24/11/2026');
		expect(shown).not.toContain('11/24/2026');
	});
});

/**
 * The fields a query document selects, as dotted paths below its root field: `nodes` wrappers and
 * inline fragments are transparent, arguments and `pageInfo` (paging, not data) are left out.
 */
function selectedFields(doc: string): string[] {
	const body = doc.replace(/\([^)]*\)/g, '').replace(/\.\.\.\s*on\s+\w+/g, '').replace(/\b\w+\s*:\s*(?=\w)/g, '');
	const tokens: string[] = body.match(/[{}]|\w+/g) ?? [];
	const out: string[] = [];
	// The open selections: each the field it belongs to, '' for a fragment's own braces.
	const path: string[] = [];
	let pending: string | null = null;
	for (const tok of tokens.slice(tokens.indexOf('{') + 1)) {
		if (tok === '{') { path.push(pending ?? ''); pending = null; continue; }
		if (tok === '}') { path.pop(); pending = null; continue; }
		pending = tok;
		if (path.length === 0) continue; // the root field (product, products, node)
		const shown = [...path.slice(1), tok].filter((x) => x !== 'nodes' && x !== '');
		if (tok === 'nodes' || shown.includes('pageInfo') || shown.length === 0) continue;
		out.push(shown.join('.'));
	}
	return [...new Set(out)];
}

/** How each selected field is said in the word, in both languages. */
const FIELD_TERMS: Readonly<Record<string, { de: RegExp; en: RegExp }>> = {
	id: { de: /Kennungen|eines Produkts|eines Produktbilds/, en: /ids|Product details|of a product\b/ },
	title: { de: /Titel/, en: /title/ },
	handle: { de: /\bHandle\b/, en: /\bhandle\b/ },
	descriptionHtml: { de: /Beschreibung/, en: /description/ },
	productType: { de: /Produkttyp/, en: /product type/ },
	vendor: { de: /Anbieter/, en: /vendor/ },
	status: { de: /Status/, en: /status/ },
	tags: { de: /Tags/, en: /tags/ },
	seo: { de: /SEO-Texte/, en: /SEO texts/ },
	'seo.title': { de: /SEO-Texte/, en: /SEO texts/ },
	'seo.description': { de: /SEO-Texte/, en: /SEO texts/ },
	alt: { de: /Alt-Text/, en: /Alt text/ },
	media: { de: /Produktmedien/, en: /product media/ },
	'media.id': { de: /Kennungen/, en: /ids/ },
	'media.mediaContentType': { de: /Medientyp/, en: /media type/ },
	namespace: { de: /Namespace/, en: /namespace/ },
	key: { de: /Schlüssel/, en: /key/ },
	ownerType: { de: /wofür es gilt/, en: /what it applies to/ },
	isGiftCard: { de: /Geschenkkarte/, en: /gift card/ },
	onlineStoreUrl: { de: /Adresse im Onlineshop/, en: /Online Store address/ },
	category: { de: /Kategorie/, en: /category/ },
	'category.name': { de: /Kategorie/, en: /category/ },
	metafield: { de: /Metafelder/, en: /\b[Mm]etafields\b/ },
	'metafield.key': { de: /Schlüssel/, en: /key/ },
	'metafield.value': { de: /\bWert\b/, en: /\bvalue\b/ },
	'metafield.compareDigest': { de: /Prüfsumme/, en: /checksum/ },
	type: { de: /\bTyp\b/, en: /\btype\b/ },
	'type.name': { de: /\bTyp\b/, en: /\btype\b/ },
	resourceId: { de: /eines Produkts/, en: /of a product\b/ },
	translatableContent: { de: /je Originaltext/, en: /for each original text/ },
	'translatableContent.key': { de: /Schlüssel/, en: /key/ },
	'translatableContent.value': { de: /\bWert\b/, en: /\bvalue\b/ },
	'translatableContent.digest': { de: /Prüfsumme/, en: /checksum/ },
	'translatableContent.locale': { de: /\bSprache\b/, en: /\blanguage\b/ },
	translations: { de: /je Übersetzung/, en: /for each translation/ },
	'translations.key': { de: /Schlüssel/, en: /key/ },
	'translations.value': { de: /\bWert\b/, en: /\bvalue\b/ },
	'translations.outdated': { de: /veraltet/, en: /out of date/ },
	'translations.locale': { de: /\bSprache\b/, en: /\blanguage\b/ },
	locale: { de: /Sprachen/, en: /languages/ },
	primary: { de: /Hauptsprache/, en: /main one/ },
	published: { de: /veröffentlicht/, en: /published/ },
};

describe('each bulk read word says every field its query selects', () => {
	const SRC = readFileSync(join(__dirname, '../../../../../src/core/shopify-graphql.ts'), 'utf8');
	// A form's document as the engine sends it: a fixed one, or the first of those built per call
	// (one field per key, each aliased; the test below holds every later one to the same fields).
	// The translation form's documents sit in its own module, beside its other assumptions.
	const BUILT: Readonly<Record<string, string | undefined>> = {
		shopify_metafield_read: SHOPIFY_METAFIELD_READ_DOCUMENTS[0],
		shopify_metafield_value_read: SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS[0],
		shopify_translation_read: SHOPIFY_TRANSLATION_READ_DOCUMENT,
		shopify_shop_locales: SHOPIFY_SHOP_LOCALES_DOCUMENT,
		shopify_webhook_subscriptions: SHOPIFY_WEBHOOK_DOCUMENTS.list,
	};
	// The read type of the engine, every form it can read (the write forms are another type).
	const READ_TYPE = /export type ShopifyRead =[\s\S]+?;\n\n/.exec(SRC)?.[0] ?? '';
	const doc = (form: string): string => {
		const d = (SHOPIFY_READ_DOCUMENTS as Readonly<Record<string, string | undefined>>)[form] ?? BUILT[form];
		if (d === undefined) throw new Error(`no query document for ${form}`);
		return d;
	};

	it('names the fields of each document as the view declares them', () => {
		for (const [form, fields] of Object.entries(BULK_READ_FIELDS)) expect(selectedFields(doc(form)), form).toEqual(fields);
		// A document built per call reads the same fields for every number of keys.
		SHOPIFY_METAFIELD_READ_DOCUMENTS.forEach((d, i) => expect(selectedFields(d), `metafield read ${String(i + 1)}`).toEqual(BULK_READ_FIELDS['shopify_metafield_read']));
		SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS.forEach((d, i) => expect(selectedFields(d), `metafield value read ${String(i + 1)}`).toEqual(BULK_READ_FIELDS['shopify_metafield_value_read']));
		// Every read form of the engine has a word: each form of its read type, and each fixed document.
		const forms = new Set([...SRC.matchAll(/^\s+(shopify_\w+): 'query/gm), ...READ_TYPE.matchAll(/readonly form: '(shopify_\w+)'/g)].map((m) => m[1]));
		expect([...forms].sort()).toEqual(Object.keys(BULK_READ_FIELDS).sort());
	});

	it('and each word says each of them, in German and English', () => {
		const key = (form: string): string => `access_trail.bulk_read.${({ shopify_product_read: 'product', shopify_media_read: 'media', shopify_products_list: 'products_list', shopify_media_list: 'media_list', shopify_webhook_subscriptions: 'webhook_subscriptions', shopify_metafield_definition: 'metafield_definition', shopify_metafield_read: 'metafields', shopify_metafield_value_read: 'metafield_values', shopify_translation_read: 'translations', shopify_shop_locales: 'shop_locales', shopify_catalog_list: 'catalog' } as Record<string, string>)[form]!}`;
		for (const lang of ['de', 'en'] as const) {
			setLocale(lang);
			for (const [form, fields] of Object.entries(BULK_READ_FIELDS)) {
				const word = t(key(form));
				for (const f of fields) expect(FIELD_TERMS[f]?.[lang].test(word), `${lang} ${form} ${f}: ${word}`).toBe(true);
			}
		}
	});

	it('reads a document as the engine writes it, and sees a field added to it', () => {
		expect(selectedFields('query($id: ID!) { product(id: $id) { id title seo { title } } }')).toEqual(['id', 'title', 'seo', 'seo.title']);
		expect(selectedFields('query($id: ID!) { node(id: $id) { ... on MediaImage { id alt } } }')).toEqual(['id', 'alt']);
		expect(selectedFields('query { products(first: 1) { nodes { id media(first: 2) { nodes { id } pageInfo { hasNextPage } } } } }')).toEqual(['id', 'media', 'media.id']);
		expect(selectedFields('query($id: ID!) { product(id: $id) { id title handle } }')).not.toEqual(['id', 'title']);
		expect(selectedFields('query($id: ID!, $k0: String!) { product(id: $id) { id m0: metafield(namespace: "custom", key: $k0) { key value } } }')).toEqual(['id', 'metafield', 'metafield.key', 'metafield.value']);
	});
});
