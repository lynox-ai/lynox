import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { BULK_FIELD_PART_WHOLE_MAX } from './bulk-runs.js';

// A WooCommerce run's fields carry the names the shop's own German admin gives them (U-597), as a
// Shopify run's carry the Shopify admin's: `regular_price` reads „Regulärer Preis“, not as a value
// box with the raw name in it. WooCommerce runs on the shop's own host, so the page knows a field by
// its own address: a row by its target's, the probe sentence by the probe's; only the lists of the
// run's fields without an address go by the list form.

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

	it('names the rule\'s fields by the list form, and a row by its own address only', async () => {
		await inLocale('de', async () => {
			const judged = (listForm: string | null): BulkRunDetailData => makeRun({
				// A list run halts at its start after the list is read; a run given its targets one by one awaits its start.
				phase: 'planned', haltKey: listForm === null ? 'awaitingStart' : 'listed', haltReason: 'engine English', checksum: null, listForm,
				judge: { tier: 'standard', unjudged: 1 }, judgeRuleHash: 'h1', judgeServedBy: { provider: 'anthropic', label: 'Modell' },
				judgeRule: { rule: 'r', tier: 'standard', schema: { properties: { regular_price: { type: 'string' } } } },
				list: listForm === null ? null : { state: 'done' }, startDomains: null,
			} as Partial<BulkRunDetailData>);
			// Planned: nothing is written yet.
			const planned = (key: string, field: string): BulkTarget => ({ ...written(key, [field]), written: false });
			const startFields = (): string[] => [...target.querySelectorAll('[data-testid="bulk-start-field"]')].map((li) => li.textContent?.trim() ?? '');
			run = judged('woocommerce');
			// A list run stored before its form read products only can hold an order: its row stays raw.
			targets = [planned(`https://${HOST}/wp-json/wc/v3/orders/7`, 'status')];
			await render();
			expect(startFields()).toEqual(['Regulärer Preis: Betrag']);
			expect(fieldNames()).toEqual(['status:']);
			if (component) unmount(component);
			target.replaceChildren();
			// Products given one by one, on an engine that does not say all are products: the rows by the
			// shop's word, the rule's list (without an address) raw, though every row the page loaded is one.
			run = judged(null);
			targets = [planned(WOO_KEY(11), 'regular_price')];
			await render();
			expect(startFields()).toEqual(['regular_price: Text']);
			expect(fieldNames()).toEqual(['Regulärer Preis:']);
		});
	});

	describe('a run given its products one by one', () => {
		const direct = (wooProductsOnly: boolean | undefined): BulkRunDetailData => makeRun({
			phase: 'planned', haltKey: 'awaitingStart', haltReason: 'engine English', checksum: null, listForm: null, wooProductsOnly,
			judge: { tier: 'standard', unjudged: 2 }, judgeRuleHash: 'h1', judgeServedBy: { provider: 'anthropic', label: 'Modell' },
			judgeRule: { rule: 'r', tier: 'standard', schema: { properties: {
				regular_price: { type: 'string', maxLength: 20 }, sale_price: { type: 'string' }, sku: { type: 'string', maxLength: 20 },
				name: { type: 'string', minLength: 1, maxLength: 80 },
			} } },
			list: null, startDomains: null,
		} as Partial<BulkRunDetailData>);
		const planned = (key: string, field: string): BulkTarget => ({ ...written(key, [field]), written: false });
		const startFields = (): string[] => [...target.querySelectorAll('[data-testid="bulk-start-field"]')].map((li) => li.textContent?.trim() ?? '');

		it('names the rule\'s fields by the shop\'s word, and a price as an amount, where the engine says every target is a product', async () => {
			await inLocale('de', async () => {
				run = direct(true);
				targets = [planned(WOO_KEY(11), 'regular_price')];
				await render();
				expect(startFields()).toEqual(['Regulärer Preis: Betrag, höchstens 20 Zeichen', 'Angebotspreis: Betrag', 'Artikelnummer: Text, höchstens 20 Zeichen', 'Produktname: Text, 1 bis 80 Zeichen']);
			});
		});

		it('in English as well', async () => {
			await inLocale('en', async () => {
				run = direct(true);
				targets = [planned(WOO_KEY(11), 'regular_price')];
				await render();
				expect(startFields()).toEqual(['Regular price: Amount, at most 20 characters', 'Sale price: Amount', 'SKU: Text, at most 20 characters', 'Product name: Text, 1 to 80 characters']);
			});
		});

		it('words a target lynox leaves out as on a WooCommerce list, where the engine says every target is a product', async () => {
			const leftOut = { ...planned(WOO_KEY(11), 'description'), change: 'invalid', diff: { kind: 'none' }, error: 'html_too_long' } as BulkTarget;
			const sentence = (): string | undefined => target.querySelector('[data-testid="bulk-invalid-text"]')?.textContent?.trim();
			await inLocale('de', async () => {
				run = direct(true);
				targets = [leftOut];
				await render();
				expect(sentence()).toContain('selbst in WordPress unter Produkte');
				if (component) unmount(component);
				target.replaceChildren();
				// Without the engine's word, the generic sentence, as before.
				run = direct(false);
				await render();
				expect(sentence()).not.toContain('WordPress');
			});
		});

		it('keeps them raw, a price as text, where one target is no product, though every row the page loaded is one', async () => {
			await inLocale('de', async () => {
				run = direct(false);
				targets = [planned(WOO_KEY(11), 'regular_price')];
				await render();
				expect(startFields()).toEqual(['regular_price: Text, höchstens 20 Zeichen', 'sale_price: Text', 'sku: Text, höchstens 20 Zeichen', 'name: Text, 1 bis 80 Zeichen']);
				expect(fieldNames()).toEqual(['Regulärer Preis:']);
			});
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

	it('names the probe\'s fields by the probe\'s own address, the rows each by its own', async () => {
		await inLocale('de', async () => {
			const category = `https://${HOST}/wp-json/wc/v3/products/categories/3`;
			const probe = (key: string): BulkRunDetailData => makeRun({ phase: 'writing', total: 2, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, probeConfirmed: false, haltReason: 'The run waits until its first write is confirmed.', haltKey: 'probeRequired', probe: { key, fields: ['name'] } });
			const explain = (): string => target.querySelector('[data-testid="bulk-probe-explain"]')?.textContent ?? '';
			// Waiting at the probe: only the probe's own target is written.
			const both = (probeKey: string): BulkTarget[] => [WOO_KEY(11), category].map((key, i) => ({ ...written(key, ['name']), seq: i + 1, written: key === probeKey }));
			run = probe(WOO_KEY(11));
			targets = both(WOO_KEY(11));
			await render();
			expect(explain()).toContain('Produktname');
			expect(fieldNames()).toEqual(['Produktname:', 'name:']);
			if (component) unmount(component);
			target.replaceChildren();
			run = probe(category);
			targets = both(category);
			await render();
			expect(explain()).not.toContain('Produktname');
			expect(target.querySelector('[data-testid="bulk-probe-explain"] [data-testid="bulk-field-own-name"]')?.textContent).toBe('name');
			expect(fieldNames()).toEqual(['Produktname:', 'name:']);
		});
	});

	it('names a product\'s fields by the shop\'s word in every sentence of its row, without a list form', async () => {
		await inLocale('de', async () => {
			const invalid = (o: Record<string, unknown>, seq: number): BulkTarget =>
				({ seq, key: WOO_KEY(10 + seq), change: 'invalid', diff: { kind: 'none' }, deselected: false, ...o }) as unknown as BulkTarget;
			targets = [
				invalid({ error: 'secret_in_context', contextField: 'regular_price' }, 1),
				invalid({ error: 'verdict_invalid', refusalDetail: { field: 'short_description', kind: 'maxLength', limit: 60 } }, 2),
				invalid({ error: 'shortcode_changed', refusedValues: [{ field: 'description', value: '[gallery]' }, { field: 'short_description', value: '[gallery]' }] }, 3),
				{ ...written(WOO_KEY(14), ['name']), seq: 4, sentUnchanged: ['sku', 'slug'] } as BulkTarget,
			];
			await render();
			const texts = (id: string): string[] => [...target.querySelectorAll(`[data-testid="${id}"]`)].map((e) => e.textContent ?? '');
			const invalidTexts = texts('bulk-invalid-text');
			expect(invalidTexts.some((x) => x.includes('Regulärer Preis') && !x.includes('regular_price'))).toBe(true);
			expect(invalidTexts.some((x) => x.includes('Kurzbeschreibung') && !x.includes('short_description'))).toBe(true);
			expect(texts('bulk-refused-field').map((x) => x.trim())).toEqual(['Beschreibung:', 'Kurzbeschreibung:']);
			const unchanged = texts('bulk-sent-unchanged').join(' ');
			expect(unchanged).toContain('Artikelnummer');
			expect(unchanged).toContain('Titelform');
			expect(unchanged).not.toContain('sku');
		});
	});

	it('keeps a field name\'s wide part from holding its box whole, so the table stays on the screen', async () => {
		await inLocale('de', async () => {
			// A character of a block the width rule counts twice only since it covers every emoji block.
			const wide = '\u{1F680}'.repeat(BULK_FIELD_PART_WHOLE_MAX / 2 + 1);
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
