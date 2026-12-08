import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { BULK_FIELD_PART_WHOLE_MAX } from './bulk-runs.js';

// A WooCommerce run's fields carry the names the shop's own German admin gives them (U-597), as a
// Shopify run's carry the Shopify admin's: `regular_price` reads „Regulärer Preis“, not as a value
// box with the raw name in it. WooCommerce runs on the shop's own host, so the page knows the run by
// its list form or its targets' addresses.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const HOST = 'shop.example.com';
const WOO_KEY = (n: number): string => `https://${HOST}/wp-json/wc/v3/products/${n}`;

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-12-08T00:00:00Z', targetSystem: `http:${HOST}`, phase: 'done', total: 1,
		changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: 'PATCH', probeConfirmed: true, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 1, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}
const written = (key: string, fields: string[]): BulkTarget =>
	({ seq: 1, key, change: 'update', diff: { kind: 'fields', fields: fields.map((field) => ({ field, before: '13.00', after: '19.90' })) }, error: null, deselected: false, written: true, undone: false }) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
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

const fieldNames = (): string[] => [...target.querySelectorAll('[data-testid="bulk-field-name"]')].map((e) => e.textContent?.trim() ?? '');
const ownNames = (): string[] => [...target.querySelectorAll('[data-testid="bulk-field-own-name"]')].map((e) => e.textContent ?? '');

async function inLocale(locale: 'de' | 'en', body: () => Promise<void>): Promise<void> {
	const before = getLocale();
	setLocale(locale);
	try { await body(); } finally { setLocale(before); }
}

describe('a WooCommerce run\'s field names', () => {
	const ALL = ['name', 'description', 'short_description', 'regular_price', 'sale_price', 'sku', 'status', 'slug', 'tags', 'categories'];

	it('names every field a run can write by the shop\'s German admin, as lynox\'s own word without a value box', async () => {
		await inLocale('de', async () => {
			targets = [written(WOO_KEY(11), ALL)];
			await render();
			expect(fieldNames()).toEqual(['Produktname:', 'Beschreibung:', 'Kurzbeschreibung:', 'Regulärer Preis:', 'Angebotspreis:', 'Artikelnummer:', 'Status:', 'Titelform:', 'Schlagwörter:', 'Kategorien:']);
			expect(ownNames()).toEqual([]);
		});
	});

	it('names them in English as well', async () => {
		await inLocale('en', async () => {
			targets = [written(WOO_KEY(11), ALL)];
			await render();
			expect(fieldNames()).toEqual(['Product name:', 'Description:', 'Short description:', 'Regular price:', 'Sale price:', 'SKU:', 'Status:', 'Slug:', 'Tags:', 'Categories:']);
		});
	});

	it('knows a run by its list form when its target\'s address is not a product\'s', async () => {
		await inLocale('de', async () => {
			run = makeRun({ listForm: 'woocommerce' });
			targets = [written(`https://${HOST}/shop/item-11`, ['regular_price'])];
			await render();
			expect(fieldNames()).toEqual(['Regulärer Preis:']);
		});
	});

	it('shows a field it has no name for by its own name, in the value box', async () => {
		await inLocale('de', async () => {
			targets = [written(WOO_KEY(11), ['meta_data', 'regular_price'])];
			await render();
			expect(fieldNames()).toEqual(['meta_data:', 'Regulärer Preis:']);
			expect(ownNames()).toEqual(['meta_data']);
		});
	});

	it('names each target\'s fields by its own address: a product\'s by the shop\'s word, a category\'s raw', async () => {
		await inLocale('de', async () => {
			const category = { ...written(`https://${HOST}/wp-json/wc/v3/products/categories/3`, ['name']), seq: 2 };
			targets = [written(WOO_KEY(11), ['name']), category];
			await render();
			expect(fieldNames()).toEqual(['Produktname:', 'name:']);
			expect(ownNames()).toEqual(['name']);
			// The same, whichever target the page has first.
			if (component) unmount(component);
			target.replaceChildren();
			targets = [{ ...category, seq: 1 }, { ...written(WOO_KEY(11), ['name']), seq: 2 }];
			await render();
			expect(fieldNames()).toEqual(['name:', 'Produktname:']);
		});
	});

	it('names the probe\'s fields by the probe\'s own address, not by the targets the page has', async () => {
		await inLocale('de', async () => {
			const probe = (key: string): BulkRunDetailData => makeRun({ phase: 'writing', probeConfirmed: false, haltReason: 'probeRequired', haltKey: 'probeRequired', probe: { key, fields: ['regular_price'] } });
			const explain = (): string => target.querySelector('[data-testid="bulk-probe-explain"]')?.textContent ?? '';
			run = probe(WOO_KEY(11));
			targets = [written(`https://${HOST}/wp-json/wc/v3/products/categories/3`, ['regular_price'])];
			await render();
			expect(explain()).toContain('Regulärer Preis');
			expect(fieldNames()).toEqual(['regular_price:']);
			if (component) unmount(component);
			target.replaceChildren();
			run = probe(`https://${HOST}/wp-json/wc/v3/products/categories/3`);
			targets = [written(WOO_KEY(11), ['regular_price'])];
			await render();
			expect(explain()).toContain('regular_price');
			expect(explain()).not.toContain('Regulärer Preis');
			expect(fieldNames()).toEqual(['Regulärer Preis:']);
		});
	});

	it('keeps a field name\'s wide part from holding its box whole, so the table stays on the screen', async () => {
		await inLocale('de', async () => {
			const wide = '\u5024'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1);
			targets = [written(`https://${HOST}/api/items/11`, [wide])];
			await render();
			const part = target.querySelector('[data-testid="bulk-field-own-name"] span');
			expect(part?.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
			expect(part?.classList.contains('[overflow-wrap:break-word]')).toBe(false);
		});
	});

	it('names the field in the list of markup a new value adds by the shop\'s name too', async () => {
		await inLocale('de', async () => {
			targets = [{ ...written(WOO_KEY(11), ['description']), markupChanges: [{ field: 'description', added: [{ kind: 'element', namespace: 'html', element: 'b', attributes: [], text: null, inTemplate: false }], removed: [] }] } as BulkTarget];
			await render();
			const markup = target.querySelector('[data-testid="bulk-markup"]');
			expect(markup?.textContent).toContain('Beschreibung');
			expect(markup?.textContent).not.toContain('description');
		});
	});

	it('control: a run that is neither WooCommerce\'s nor Shopify\'s keeps the raw name in its box', async () => {
		await inLocale('de', async () => {
			targets = [written(`https://${HOST}/api/items/11`, ['regular_price'])];
			await render();
			expect(fieldNames()).toEqual(['regular_price:']);
			expect(ownNames()).toEqual(['regular_price']);
		});
	});
});

describe('a field name without a readable name, in its box', () => {
	const parts = (): Element[] => [...(target.querySelector('[data-testid="bulk-field-own-name"]')?.children ?? [])].filter((e) => e.nodeName === 'SPAN');
	const wrapOf = (e: Element): string => (e.classList.contains('[overflow-wrap:break-word]') ? 'whole' : '') + (e.classList.contains('[overflow-wrap:anywhere]') ? 'anywhere' : '');

	it('keeps each part up to the cap whole, so the column is at least as wide as it', async () => {
		const name = `${'a'.repeat(BULK_FIELD_PART_WHOLE_MAX - 1)}_net`;
		targets = [written(WOO_KEY(11), [name])];
		await render();
		expect(parts().map((p) => p.textContent)).toEqual([`${'a'.repeat(BULK_FIELD_PART_WHOLE_MAX - 1)}_`, 'net']);
		expect(parts().map(wrapOf)).toEqual(['whole', 'whole']);
	});

	it('lets a part longer than the cap break where its line ends, so it does not push the table past the screen', async () => {
		const name = `${'a'.repeat(BULK_FIELD_PART_WHOLE_MAX + 1)}_net`;
		targets = [written(WOO_KEY(11), [name])];
		await render();
		expect(parts().map((p) => p.textContent)).toEqual([`${'a'.repeat(BULK_FIELD_PART_WHOLE_MAX)}a_`, 'net']);
		expect(parts().map(wrapOf)).toEqual(['anywhere', 'whole']);
	});
});
