import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';
import { bulkClaimPieces, bulkLineSpans, bulkUnsourcedFilteredText, bulkUnsourcedChip, bulkUnsourcedCountText, bulkUnsourcedLegendKey, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';

// Numbers and measures a target's new text states that nothing the run read carries (U-532): marked
// where they stand, counted per target and for the run, and a filter to see only those targets.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const i18n = { t, tf };
const DESC_AFTER = 'Kanne aus Glas, 1,5 l, für 1,5 l Tee.';

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-10-28T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'previewed', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		unsourced: { targets: 1, of: 2, read: true },
		...o,
	};
}
const TARGETS = (): BulkTarget[] => [
	{
		seq: 1, key: 'gid://shopify/Product/1', change: 'update', error: null, deselected: false, title: 'Kanne',
		diff: { kind: 'fields', fields: [{ field: 'seo_description', before: 'Kanne aus Glas.', after: DESC_AFTER }] } as BulkTarget['diff'],
		unsourced: [{ field: 'seo_description', spans: [[16, 21], [27, 32]], claims: ['1.5|l'] }], unsourcedCount: 1,
	},
	{
		seq: 2, key: 'gid://shopify/Product/2', change: 'update', error: null, deselected: false, title: 'Becher',
		diff: { kind: 'fields', fields: [{ field: 'seo_description', before: 'Becher.', after: 'Becher aus Glas.' }] } as BulkTarget['diff'],
	},
];

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let viewerOf: 'owner' | 'mandate';

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	viewerOf = 'owner';
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: viewerOf });
		if (/\/targets\?/.test(u)) return reply({ targets: TARGETS() });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

const rows = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-target-row"]')];
const byId = (id: string): HTMLElement | null => target.querySelector(`[data-testid="${id}"]`);

describe('bulkClaimPieces', () => {
	it('cuts a value at every place, the pieces joined are the value', () => {
		const pieces = bulkClaimPieces(DESC_AFTER, [[27, 32], [16, 21]]);
		expect(pieces).toEqual([
			{ text: 'Kanne aus Glas, ' }, { text: '1,5 l', unsourced: true }, { text: ', für ' }, { text: '1,5 l', unsourced: true }, { text: ' Tee.' },
		]);
		expect(pieces.map((p) => p.text).join('')).toBe(DESC_AFTER);
	});

	it('drops a place that overlaps, runs past the value or splits a surrogate pair, never shifts one', () => {
		expect(bulkClaimPieces('ab 5 l', [[3, 6], [4, 6], [5, 99]])).toEqual([{ text: 'ab ' }, { text: '5 l', unsourced: true }]);
		expect(bulkClaimPieces('\u{1F600}5', [[1, 3]])).toEqual([{ text: '\u{1F600}5' }]);
	});
});

describe('bulkLineSpans', () => {
	it('moves the places of the changed lines into each line', () => {
		const lines = ['Aus Glas, 1,5 l.', 'Fasst 2 kg.'];
		expect(bulkLineSpans([[10, 15], [23, 27]], lines, 0)).toEqual([[10, 15]]);
		expect(bulkLineSpans([[10, 15], [23, 27]], lines, 1)).toEqual([[6, 10]]);
		expect(lines[1]!.slice(6, 10)).toBe('2 kg');
	});
});

describe('the counts', () => {
	it('says the chip and the sentence in the singular and the plural, and nothing at zero', () => {
		expect(bulkUnsourcedChip({ unsourcedCount: 3 }, i18n)).toBe(tf('bulk.unsourced.chip', { n: '3' }));
		expect(bulkUnsourcedChip({}, i18n)).toBeNull();
		expect(bulkUnsourcedCountText({ targets: 1, of: 9, read: true }, i18n)).toBe(tf('bulk.unsourced.count_one', { y: '9' }));
		expect(bulkUnsourcedCountText({ targets: 4, of: 9, read: true }, i18n)).toBe(tf('bulk.unsourced.count', { x: '4', y: '9' }));
		expect(bulkUnsourcedCountText({ targets: 0, of: 9, read: true }, i18n)).toBeNull();
		expect(bulkUnsourcedCountText(null, i18n)).toBeNull();
	});

	it('says the filter line in the singular and the plural', () => {
		expect(bulkUnsourcedFilteredText(1, i18n)).toBe(t('bulk.unsourced.filtered_one'));
		expect(bulkUnsourcedFilteredText(4, i18n)).toBe(tf('bulk.unsourced.filtered', { n: '4' }));
	});

	it('takes the legend that says the run read no product data only for a run that kept no read, and says data for a run that writes no shop', () => {
		expect(bulkUnsourcedLegendKey({ targets: 1, of: 1, read: true, products: true })).toBe('bulk.unsourced.legend');
		expect(bulkUnsourcedLegendKey({ targets: 1, of: 1, read: false, products: true })).toBe('bulk.unsourced.legend_unread');
		expect(bulkUnsourcedLegendKey({ targets: 1, of: 1, read: true, products: false })).toBe('bulk.unsourced.legend_data');
		expect(bulkUnsourcedLegendKey({ targets: 1, of: 1, read: false, products: false })).toBe('bulk.unsourced.legend_data_unread');
	});

	it('says one target on its own as the target, not as one of one', () => {
		expect(bulkUnsourcedCountText({ targets: 1, of: 1, read: true }, i18n)).toBe(t('bulk.unsourced.count_single'));
	});

	it('words the German sentence as U-532 set it', () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		expect(bulkUnsourcedCountText({ targets: 1, of: 5, read: true }, i18n)).toBe('1 von 5 Zielen enthält Angaben ohne Quelle. Sie sind in der Vorschau markiert.');
		expect(bulkUnsourcedCountText({ targets: 2, of: 5, read: true }, i18n)).toBe('2 von 5 Zielen enthalten Angaben ohne Quelle. Sie sind in der Vorschau markiert.');
		expect(bulkUnsourcedChip({ unsourcedCount: 2 }, i18n)).toBe('2 ohne Quelle');
		expect(bulkUnsourcedCountText({ targets: 1, of: 1, read: true }, i18n)).toBe('Das Ziel enthält Angaben ohne Quelle. Sie sind in der Vorschau markiert.');
	});
});

describe('approving a preview with numbers nothing the run read carries', () => {
	it('marks each place in the new value, with its words for a screen reader, the chip on that target only, the legend and the sentence', async () => {
		await render();
		const [kanne, becher] = rows();
		const marks = [...kanne!.querySelectorAll<HTMLElement>('[data-testid="bulk-unsourced-mark"]')];
		expect(marks.map((m) => m.textContent)).toEqual([`1,5 l${t('bulk.unsourced.mark')}`, `1,5 l${t('bulk.unsourced.mark')}`]);
		expect(marks[0]!.querySelector('.sr-only')?.textContent).toBe(t('bulk.unsourced.mark'));
		expect(marks[0]!.title).toBe(t('bulk.unsourced.legend'));
		expect(kanne!.querySelector('[data-testid="bulk-after"]')!.textContent!.replaceAll(t('bulk.unsourced.mark'), '')).toBe(DESC_AFTER);
		expect(kanne!.querySelector('[data-testid="bulk-unsourced-chip"]')!.textContent).toBe(tf('bulk.unsourced.chip', { n: '1' }));
		// Counter: a target whose numbers all have a source carries no mark and no chip.
		expect(becher!.querySelector('[data-testid="bulk-unsourced-mark"]')).toBeNull();
		expect(becher!.querySelector('[data-testid="bulk-unsourced-chip"]')).toBeNull();
		expect(byId('bulk-unsourced-legend')!.textContent).toBe(t('bulk.unsourced.legend'));
		expect(byId('bulk-unsourced-count')!.textContent).toBe(tf('bulk.unsourced.count_one', { y: '2' }));
	});

	it('shows only the marked targets while the filter is on, and all again once it is off', async () => {
		await render();
		expect(rows()).toHaveLength(2);
		const box = byId('bulk-unsourced-filter')!.querySelector('input')!;
		expect(byId('bulk-unsourced-filtered')).toBeNull();
		box.click();
		await settle();
		expect(rows()).toHaveLength(1);
		expect(rows()[0]!.querySelector('[data-testid="bulk-unsourced-chip"]')).not.toBeNull();
		expect(byId('bulk-unsourced-filtered')!.textContent).toBe(t('bulk.unsourced.filtered_one'));
		box.click();
		await settle();
		expect(rows()).toHaveLength(2);
		expect(byId('bulk-unsourced-filtered')).toBeNull();
	});

	it('says to a mandate that the owner sees the same marks, and to a run without a kept read that it read no product data', async () => {
		viewerOf = 'mandate';
		run = makeRun({ unsourced: { targets: 1, of: 2, read: false } });
		await render();
		expect(byId('bulk-unsourced-legend')!.textContent).toBe(t('bulk.unsourced.legend_unread_mandate'));
	});

	it('marks the claim of a target that is one text in its changed line', async () => {
		run = makeRun({ targetSystem: 'workspace', total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, unsourced: { targets: 1, of: 1, read: true, products: false } });
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: [{
				seq: 1, key: 'notes/kanne.txt', change: 'update', error: null, deselected: false,
				diff: { kind: 'text', from: 1, removed: ['Aus Glas.'], added: ['Aus Glas, 1,5 l.', 'Fasst 2 kg.'] },
				unsourced: [{ field: '', spans: [[10, 15], [23, 27]], claims: ['1.5|l', '2|kg'] }], unsourcedCount: 2,
			}] });
			return reply(run);
		}));
		await render();
		const marks = [...rows()[0]!.querySelectorAll<HTMLElement>('[data-testid="bulk-unsourced-mark"]')];
		expect(marks.map((m) => m.textContent!.replace(t('bulk.unsourced.mark'), ''))).toEqual(['1,5 l', '2 kg']);
		expect(rows()[0]!.querySelector('[data-testid="bulk-unsourced-chip"]')!.textContent).toBe(tf('bulk.unsourced.chip', { n: '2' }));
		// Files, not a shop: the legend says data, the sentence names the one target.
		expect(byId('bulk-unsourced-legend')!.textContent).toBe(t('bulk.unsourced.legend_data'));
		expect(byId('bulk-unsourced-count')!.textContent).toBe(t('bulk.unsourced.count_single'));
	});

	it('shows no legend, sentence or filter where no target is marked', async () => {
		run = makeRun({ unsourced: { targets: 0, of: 2, read: true } });
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: TARGETS().map((x) => ({ ...x, unsourced: undefined, unsourcedCount: undefined })) });
			return reply(run);
		}));
		await render();
		expect(byId('bulk-unsourced-legend')).toBeNull();
		expect(byId('bulk-unsourced-count')).toBeNull();
		expect(byId('bulk-unsourced-filter')).toBeNull();
	});
});
