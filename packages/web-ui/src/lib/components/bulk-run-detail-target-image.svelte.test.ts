import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { bulkDiscussName, bulkImageName, bulkProbeTarget, bulkTargetLabel, bulkTargetName, type BulkRunDetailData, type BulkTarget, type BulkTargetImage } from './bulk-runs.js';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';

// An image target of a Shopify image run is named by its product's title from the
// run's own media list and its place among the product's images, never by its key: „<Produkt> ·
// Bild 2 von 3“, „von m“ only where the list held all of them, „· auch an anderen Produkten“ where
// the list showed the image at another product too. Its field reads „Alt-Text“. The link opens its
// product in the admin, as a product's does.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const HOST = 'demo.myshopify.com';
const SYSTEM = `http:${HOST}`;
const KEY = (n: number): string => `gid://shopify/MediaImage/${String(n)}`;
const i18n = { t, tf };

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-11-15T07:50:00Z', targetSystem: SYSTEM, phase: 'previewed', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}
const alt = (n: number, title?: string, image?: BulkTargetImage): BulkTarget => ({
	seq: n, key: KEY(n), change: 'update',
	diff: { kind: 'fields', fields: [{ field: 'alt', before: '', after: `Alt ${String(n)}` }] },
	error: null, deselected: false, ...(title === undefined ? {} : { title }), ...(image === undefined ? {} : { image }),
}) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let targets: BulkTarget[];
let run: BulkRunDetailData | null;
let locale: string;

beforeEach(() => {
	locale = getLocale();
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	targets = [];
	run = null;
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run ?? makeRun({ total: targets.length }));
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(locale as 'de' | 'en');
});

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const text = (e: Element): string => (e.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('an image target\'s name, in each case', () => {
	const cases: [string | undefined, BulkTargetImage | undefined, string, string][] = [
		['Linen Shirt', { n: 2, of: 3, parent: 7 }, 'Linen Shirt · Bild 2 von 3', 'Linen Shirt · image 2 of 3'],
		['Linen Shirt', { n: 2, parent: 7 }, 'Linen Shirt · Bild 2', 'Linen Shirt · image 2'],
		[undefined, { n: 2, of: 3, parent: 7 }, 'Bild 2 von 3', 'Image 2 of 3'],
		[undefined, { n: 2, parent: 7 }, 'Bild 2', 'Image 2'],
		['  ', { n: 2, parent: 7 }, 'Bild 2', 'Image 2'],
		[undefined, undefined, 'Bild ohne Namen', 'Unnamed image'],
		['Linen Shirt', { n: 2, of: 3, parent: 7, shared: true }, 'Linen Shirt · Bild 2 von 3 · auch an anderen Produkten', 'Linen Shirt · image 2 of 3 · also on other products'],
		[undefined, { n: 1, parent: 7, shared: true }, 'Bild 1 · auch an anderen Produkten', 'Image 1 · also on other products'],
	];

	it('is the product and the place, the place alone, or an image without a name — never its key', () => {
		for (const [title, image, de, en] of cases) {
			setLocale('de');
			expect(bulkImageName(title, image, i18n), `de ${String(title)} ${JSON.stringify(image)}`).toBe(de);
			setLocale('en');
			expect(bulkImageName(title, image, i18n), `en ${String(title)} ${JSON.stringify(image)}`).toBe(en);
		}
	});

	it('is the same name in a sentence and in the chat\'s reference line, and links to its product', () => {
		setLocale('de');
		expect(bulkTargetLabel(SYSTEM, { key: KEY(3), image: { n: 2, of: 3, parent: 7 } }, i18n)).toBe('Bild 2 von 3');
		expect(bulkTargetLabel(SYSTEM, { key: KEY(3) }, i18n)).toBe('Bild ohne Namen');
		expect(bulkDiscussName(SYSTEM, { key: KEY(3), title: 'Linen Shirt', image: { n: 2, of: 3, parent: 7 } }, i18n)).toBe('Linen Shirt · Bild 2 von 3');
		expect(bulkTargetName(SYSTEM, { key: KEY(3), image: { parent: 7 } })).toEqual({ number: '7', adminUrl: `https://${HOST}/admin/products/7`, image: true });
		expect(bulkTargetName(SYSTEM, { key: KEY(3) })).toEqual({ number: null, adminUrl: null, image: true });
		// Not on a host that is not a store, and not for a key that is not exactly an image's.
		expect(bulkTargetName('http:shop.example.com', { key: KEY(3), image: { parent: 7 } })).toEqual({ number: null, adminUrl: null });
		expect(bulkTargetName(SYSTEM, { key: `${KEY(3)}x`, image: { parent: 7 } })).toEqual({ number: null, adminUrl: null });
	});
});

describe('an image run in the preview', () => {
	it('names each target by its product and its place, links to the product, and never shows the key', async () => {
		setLocale('de');
		targets = [
			alt(1, 'Linen Shirt', { n: 1, of: 2, parent: 7, shared: true }),
			alt(2, 'Linen Shirt', { n: 2, of: 2, parent: 7 }),
			alt(3, undefined, { n: 1, parent: 9 }),
			alt(4),
		];
		await render();
		const titles = [...target.querySelectorAll('[data-testid="bulk-target-title"]')].map(text);
		expect(titles).toEqual(['Linen Shirt · Bild 1 von 2 · auch an anderen Produkten', 'Linen Shirt · Bild 2 von 2']);
		expect([...target.querySelectorAll('[data-testid="bulk-target-image-name"]')].map(text)).toEqual(['Bild 1', 'Bild ohne Namen']);
		const links = [...target.querySelectorAll<HTMLAnchorElement>('[data-testid="bulk-target-admin"]')];
		expect(links.map((a) => a.getAttribute('href'))).toEqual([7, 7, 9].map((n) => `https://${HOST}/admin/products/${String(n)}`));
		expect(target.querySelector('[data-testid="bulk-target-key"]')).toBeNull();
		expect(target.textContent).not.toContain('gid://');
		// The field is named, not shown as its code.
		expect(target.textContent).toContain(t('bulk.field.shopify.alt'));
		expect(t('bulk.field.shopify.alt')).toBe('Alt-Text');
	});

	it('reads the same in English', async () => {
		setLocale('en');
		targets = [alt(1, 'Linen Shirt', { n: 1, of: 2, parent: 7 }), alt(2, undefined, { n: 2, of: 2, parent: 7, shared: true })];
		await render();
		expect([...target.querySelectorAll('[data-testid="bulk-target-title"]')].map(text)).toEqual(['Linen Shirt · image 1 of 2']);
		expect([...target.querySelectorAll('[data-testid="bulk-target-image-name"]')].map(text)).toEqual(['Image 2 of 2 · also on other products']);
		expect(t('bulk.field.shopify.alt')).toBe('Alt text');
		expect(target.textContent).toContain('Alt text');
	});
});

// The probe sentence names its target as the target list does: never by its key. An image
// probe has no admin link (it never had one), and one the page has not loaded says that it is
// not loaded here yet, never „Bild ohne Namen“; that stays for a loaded one without title or place.
describe('an image run\'s probe', () => {
	const probed = (n: number, found = false): BulkRunDetailData => makeRun({ phase: 'writing', undone: 0, undoneBy: null, total: 3, applied: 1,
		haltKey: 'probeRequired', haltReason: 'probeRequired', probe: { key: KEY(n), fields: ['alt'], ...(found ? { found: true } : {}) } });

	it('is its product\'s title with its place, its place alone, an image without a name, or one not loaded here yet', () => {
		setLocale('de');
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), title: 'Linen Shirt', image: { n: 2, of: 3, parent: 7 }, loaded: true }, i18n)).toEqual({ kind: 'name', name: 'Linen Shirt', id: null, place: 'Bild 2 von 3' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), image: { n: 2, of: 3, parent: 7 }, loaded: true }, i18n)).toEqual({ kind: 'product', text: 'Bild 2 von 3' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: true }, i18n)).toEqual({ kind: 'product', text: 'Bild ohne Namen' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: false }, i18n)).toEqual({ kind: 'product', text: 'ein Bild, das hier noch nicht geladen ist' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: false, found: true }, i18n)).toEqual({ kind: 'product', text: 'einem hier noch nicht geladenen Bild' });
		expect(bulkTargetLabel(SYSTEM, { key: KEY(3), loaded: false }, i18n)).toBe('Bild, hier noch nicht geladen');
		expect(bulkTargetLabel(SYSTEM, { key: KEY(3), loaded: true }, i18n)).toBe('Bild ohne Namen');
		setLocale('en');
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: false }, i18n)).toEqual({ kind: 'product', text: 'an image not loaded here yet' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: false, found: true }, i18n)).toEqual({ kind: 'product', text: 'an image not loaded here yet' });
		expect(bulkTargetLabel(SYSTEM, { key: KEY(3), loaded: false }, i18n)).toBe('Image, not loaded here yet');
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: true }, i18n)).toEqual({ kind: 'product', text: 'Unnamed image' });
		// After „a change to“ a loaded image without a title is named mid-sentence, in lower case.
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), image: { n: 2, of: 3, parent: 7 }, loaded: true, found: true }, i18n)).toEqual({ kind: 'product', text: 'image 2 of 3' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), image: { n: 2, parent: 7 }, loaded: true, found: true }, i18n)).toEqual({ kind: 'product', text: 'image 2' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: true, found: true }, i18n)).toEqual({ kind: 'product', text: 'an unnamed image' });
		setLocale('de');
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), image: { n: 2, of: 3, parent: 7 }, loaded: true, found: true }, i18n)).toEqual({ kind: 'product', text: 'Bild 2 von 3' });
		expect(bulkProbeTarget(SYSTEM, { key: KEY(3), loaded: true, found: true }, i18n)).toEqual({ kind: 'product', text: 'einem Bild ohne Namen' });
	});

	it('reads so in the sentence, has no admin link, and never shows the key', async () => {
		const cases: ['de' | 'en', boolean, BulkTarget[], string, string | null][] = [
			// Among the loaded targets, with a title: the box holds the title, its place follows.
			['de', false, [alt(1, 'Linen Shirt', { n: 1, of: 2, parent: 7 })], 'Linen Shirt', '·\u00A0Bild 1 von 2'],
			// Loaded without a title: its place alone.
			['de', false, [alt(1, undefined, { n: 1, of: 2, parent: 7 })], 'angehalten: Bild 1 von 2.', null],
			// Loaded with neither title nor place (a run listed before its places were kept).
			['de', false, [alt(1)], 'angehalten: Bild ohne Namen.', null],
			// Not among the loaded targets: not loaded here yet, in the case each sentence takes.
			['de', false, [alt(2, 'Linen Shirt', { n: 2, of: 2, parent: 7 })], 'angehalten: ein Bild, das hier noch nicht geladen ist.', null],
			['de', true, [alt(2, 'Linen Shirt', { n: 2, of: 2, parent: 7 })], 'eine Änderung an einem hier noch nicht geladenen Bild geschickt,', null],
			['en', false, [alt(2, 'Linen Shirt', { n: 2, of: 2, parent: 7 })], 'stopped: an image not loaded here yet.', null],
			['en', true, [alt(2, 'Linen Shirt', { n: 2, of: 2, parent: 7 })], 'sent a change to an image not loaded here yet but', null],
			// Loaded without a title, after „a change to“: in lower case.
			['en', true, [alt(1, undefined, { n: 1, of: 2, parent: 7 })], 'sent a change to image 1 of 2 but', null],
			['en', true, [alt(1)], 'sent a change to an unnamed image but', null],
			['de', true, [alt(1)], 'eine Änderung an einem Bild ohne Namen geschickt,', null],
		];
		for (const [lang, found, loaded, name, place] of cases) {
			setLocale(lang);
			run = probed(1, found);
			targets = loaded;
			await render();
			const explain = target.querySelector('[data-testid="bulk-probe-explain"]');
			expect(explain, name).not.toBeNull();
			expect(text(explain!), name).toContain(name);
			expect(explain!.querySelector('[data-testid="bulk-probe-image"]')?.textContent ?? null, name).toBe(place);
			expect(target.textContent, name).not.toContain('gid://');
			expect(target.querySelector('[data-testid="bulk-probe-admin"]'), name).toBeNull();
			unmount(component!); component = undefined; target.replaceChildren();
		}
	});
});
