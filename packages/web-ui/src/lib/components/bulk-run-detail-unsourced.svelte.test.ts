import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { bulkClaimPieces, bulkLineSpans, bulkUnsourcedFilteredText, bulkUnsourcedChip, bulkUnsourcedCountText, bulkUnsourcedLegendKey, bulkUnsourcedSeenText, bulkUnsourcedManyText, bulkUnsourcedDeselectText, bulkUnsourcedOrder, bulkUnsourcedRefusedText, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';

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
/** A target taken out is greyed in its name cell (and its values), not as a whole row: the ways on stay at full strength. */
const nameCell = (r: Element): string => r.querySelector('[data-testid="bulk-target-cell"]')!.className;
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

describe('a claim word', () => {
	it('is a piece of its own kind where the engine names its place a word, and only there', () => {
		const text = 'Hochwertige Kanne, 2 l.';
		expect(bulkClaimPieces(text, [[0, 11], [19, 22]], [[0, 11]])).toEqual([
			{ text: 'Hochwertige', unsourced: true, word: true }, { text: ' Kanne, ' }, { text: '2 l', unsourced: true }, { text: '.' },
		]);
		// Counter: a word place the engine does not list among its places is not marked.
		expect(bulkClaimPieces(text, [[19, 22]], [[0, 11]])).toEqual([{ text: 'Hochwertige Kanne, ' }, { text: '2 l', unsourced: true }, { text: '.' }]);
	});
});

describe('bulkLineSpans', () => {
	it('moves the places of the changed lines into each line', () => {
		const lines = ['Aus Glas, 1,5 l.', 'Fasst 2 kg.'];
		expect(bulkLineSpans([[10, 15], [23, 27]], lines, 0)).toEqual([[10, 15]]);
		expect(bulkLineSpans([[10, 15], [23, 27]], lines, 1)).toEqual([[6, 10]]);
		expect(lines[1]!.slice(6, 10)).toBe('2 kg');
	});

	it('marks a place across a line break on each line it reaches, cut to the line', () => {
		const lines = ['Fasst 250', 'ml aus Glas'];
		// "250\nml" is one place, 6 to 12 in the lines joined.
		expect(bulkLineSpans([[6, 12]], lines, 0)).toEqual([[6, 9]]);
		expect(bulkLineSpans([[6, 12]], lines, 1)).toEqual([[0, 2]]);
		expect(lines[0]!.slice(6, 9)).toBe('250');
		expect(lines[1]!.slice(0, 2)).toBe('ml');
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

	it('says how many marked targets came on screen, never more than there are, and nothing uncounted', () => {
		expect(bulkUnsourcedSeenText({ targets: 3, of: 9, read: true, seen: 1 }, i18n)).toBe(tf('bulk.unsourced.seen', { n: '1', x: '3' }));
		expect(bulkUnsourcedSeenText({ targets: 3, of: 9, read: true, seen: 7 }, i18n)).toBe(tf('bulk.unsourced.seen', { n: '3', x: '3' }));
		expect(bulkUnsourcedSeenText({ targets: 3, of: 9, read: true }, i18n)).toBeNull();
		expect(bulkUnsourcedSeenText({ targets: 0, of: 9, read: true, seen: 0 }, i18n)).toBeNull();
	});

	it('gives the hint only past half of the targets the run writes', () => {
		expect(bulkUnsourcedManyText({ targets: 5, of: 9, read: true }, i18n)).toBe(t('bulk.unsourced.many'));
		// Counter: one target on its own is checked or taken out, not planned again.
		expect(bulkUnsourcedManyText({ targets: 1, of: 1, read: true }, i18n)).toBeNull();
		// Counter: exactly half is not more than half.
		expect(bulkUnsourcedManyText({ targets: 4, of: 8, read: true }, i18n)).toBeNull();
		expect(bulkUnsourcedManyText({ targets: 0, of: 0, read: true }, i18n)).toBeNull();
		expect(bulkUnsourcedManyText(null, i18n)).toBeNull();
	});

	it('asks to check one value written to every target, not to tighten a rule the run has not', () => {
		expect(bulkUnsourcedManyText({ targets: 5, of: 9, read: true, sameValue: true }, i18n)).toBe(t('bulk.unsourced.same_value'));
		// Below half too: the value is the same in every target, so one marked is every target's question.
		expect(bulkUnsourcedManyText({ targets: 1, of: 9, read: true, sameValue: true }, i18n)).toBe(t('bulk.unsourced.same_value'));
		// Counter: nothing marked, or one target on its own, says nothing.
		expect(bulkUnsourcedManyText({ targets: 0, of: 9, read: true, sameValue: true }, i18n)).toBeNull();
		expect(bulkUnsourcedManyText({ targets: 1, of: 1, read: true, sameValue: true }, i18n)).toBeNull();
		// Counter: a run whose rows bring their own values keeps the hint past half.
		expect(bulkUnsourcedManyText({ targets: 5, of: 9, read: true, sameValue: false }, i18n)).toBe(t('bulk.unsourced.many'));
		expect(bulkUnsourcedManyText({ targets: 1, of: 9, read: true, sameValue: false }, i18n)).toBeNull();
	});

	it('words the same-value hint as U-806 set it, German and English', () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		expect(bulkUnsourcedManyText({ targets: 5, of: 5, read: true, sameValue: true }, i18n)).toBe('Dieser Lauf schreibt denselben Wert in alle Ziele, und darin stehen Angaben ohne Quelle. Prüf, ob sie für jedes Ziel stimmen. Wenn nicht, bitte lynox im Chat, den Wert zu ändern und den Lauf neu zu planen.');
		setLocale('en');
		expect(bulkUnsourcedManyText({ targets: 5, of: 5, read: true, sameValue: true }, i18n)).toBe('This run writes the same value to every target, and it contains claims without a source. Check that they are true for every target. If not, ask lynox in the chat to change the value and to plan the run again.');
	});

	it('names the button with the sentence\'s count, and one target on its own', () => {
		expect(bulkUnsourcedDeselectText({ targets: 4, of: 9, read: true }, i18n)).toBe(tf('bulk.unsourced.deselect', { x: '4' }));
		expect(bulkUnsourcedDeselectText({ targets: 1, of: 9, read: true }, i18n)).toBe(t('bulk.unsourced.deselect_one'));
		expect(bulkUnsourcedDeselectText({ targets: 0, of: 9, read: true }, i18n)).toBeNull();
	});

	it('puts the marked targets still written first, each part in its order', () => {
		const order = bulkUnsourcedOrder([
			{ seq: 1 }, { seq: 2, unsourcedCount: 1 }, { seq: 3, unsourcedCount: 2, deselected: true }, { seq: 4, unsourcedCount: 1 }, { seq: 5 },
		]).map((x) => x.seq);
		expect(order).toEqual([2, 4, 1, 3, 5]);
	});

	it('says the refusal with the engine\'s counts', () => {
		expect(bulkUnsourcedRefusedText({ seen: 1, targets: 3 }, i18n)).toBe(tf('bulk.approve.refused.unsourced_unseen', { n: '1', x: '3' }));
		expect(bulkUnsourcedRefusedText({ seen: 0, targets: 1 }, i18n)).toBe(t('bulk.approve.refused.unsourced_unseen_single'));
	});

	it('words the German button, counter and hint as U-638 set them', () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		expect(bulkUnsourcedDeselectText({ targets: 3, of: 9, read: true }, i18n)).toBe('Die 3 markierten Ziele nicht schreiben');
		expect(bulkUnsourcedDeselectText({ targets: 1, of: 9, read: true }, i18n)).toBe('Das markierte Ziel nicht schreiben');
		expect(bulkUnsourcedSeenText({ targets: 3, of: 9, read: true, seen: 2 }, i18n)).toBe('Davon im Bild bisher: 2 von 3.');
		expect(bulkUnsourcedManyText({ targets: 5, of: 9, read: true }, i18n)).toBe('Mehr als die Hälfte der Ziele enthält Angaben ohne Quelle. Bitte lynox im Chat, die Regel zu schärfen, zum Beispiel mit „nur Angaben aus den Produktdaten“, und den Lauf neu zu planen.');
		setLocale('en');
		expect(bulkUnsourcedDeselectText({ targets: 3, of: 9, read: true }, i18n)).toBe("Don't write the 3 marked targets");
		expect(bulkUnsourcedSeenText({ targets: 3, of: 9, read: true, seen: 2 }, i18n)).toBe('On screen so far: 2 of 3.');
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

	it('drops "they are marked" when every counted target is past the most claims, in both languages', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('de');
		expect(bulkUnsourcedCountText({ targets: 2, of: 5, read: true }, i18n, 2)).toBe('2 von 5 Zielen enthalten Angaben ohne Quelle.');
		expect(bulkUnsourcedCountText({ targets: 1, of: 5, read: true }, i18n, 1)).toBe('1 von 5 Zielen enthält Angaben ohne Quelle.');
		expect(bulkUnsourcedCountText({ targets: 1, of: 1, read: true }, i18n, 1)).toBe('Das Ziel enthält Angaben ohne Quelle.');
		setLocale('en');
		expect(bulkUnsourcedCountText({ targets: 2, of: 5, read: true }, i18n, 2)).toBe('2 of 5 targets contain claims without a source.');
		expect(bulkUnsourcedCountText({ targets: 1, of: 5, read: true }, i18n, 1)).toBe('1 of 5 targets contains claims without a source.');
		expect(bulkUnsourcedCountText({ targets: 1, of: 1, read: true }, i18n, 1)).toBe('The target contains claims without a source.');
	});

	it('counter: keeps "they are marked" while one counted target is not past the most claims', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('de');
		expect(bulkUnsourcedCountText({ targets: 2, of: 5, read: true }, i18n, 1)).toBe('2 von 5 Zielen enthalten Angaben ohne Quelle. Sie sind in der Vorschau markiert.');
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

	it('marks a claim across a line break on both lines it reaches', async () => {
		run = makeRun({ targetSystem: 'workspace', total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, unsourced: { targets: 1, of: 1, read: true, products: false } });
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			// A deletion joined "500" and "ml": the engine shows both lines, the claim 6 to 12 in them.
			if (/\/targets\?/.test(u)) return reply({ targets: [{
				seq: 1, key: 'notes/kanne.txt', change: 'update', error: null, deselected: false,
				diff: { kind: 'text', from: 0, removed: ['Fasst 500', 'XYZ', 'ml aus Glas'], added: ['Fasst 500', 'ml aus Glas'] },
				unsourced: [{ field: '', spans: [[6, 12]], claims: ['500|ml'] }], unsourcedCount: 1,
			}] });
			return reply(run);
		}));
		await render();
		const marks = [...rows()[0]!.querySelectorAll<HTMLElement>('[data-testid="bulk-unsourced-mark"]')];
		expect(marks.map((m) => m.textContent!.replace(t('bulk.unsourced.mark'), ''))).toEqual(['500', 'ml']);
	});

	it('marks a claim word with its own mark, apart from a number', async () => {
		run = makeRun({ total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, unsourced: { targets: 1, of: 1, read: true } });
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: [{
				...TARGETS()[0]!,
				diff: { kind: 'fields', fields: [{ field: 'seo_description', before: 'Kanne.', after: 'Hochwertige Kanne, 2 l.' }] },
				unsourced: [{ field: 'seo_description', spans: [[0, 11], [19, 22]], words: [[0, 11]], claims: ['2|l', 'premium|#w'] }], unsourcedCount: 2,
			}] });
			return reply(run);
		}));
		await render();
		const [word, number] = [...rows()[0]!.querySelectorAll<HTMLElement>('[data-testid="bulk-unsourced-mark"]')];
		expect(word!.textContent).toBe(`Hochwertige${t('bulk.unsourced.mark')}`);
		expect(word!.className).toContain('decoration-dotted');
		expect(word!.className).not.toContain('bg-warning');
		expect(number!.className).toContain('decoration-solid');
		expect(number!.className).toContain('bg-warning/15');
	});

	it('lists the marked targets first', async () => {
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: [{ ...TARGETS()[1]!, seq: 0 }, TARGETS()[0]!] });
			return reply(run);
		}));
		await render();
		expect(rows().map((r) => r.dataset['seq'])).toEqual(['1', '0']);
	});

	it('says how many marked targets were on screen, and past half the hint', async () => {
		run = makeRun({ unsourced: { targets: 2, of: 3, read: true, seen: 1 } });
		await render();
		expect(byId('bulk-unsourced-seen')!.textContent).toBe(tf('bulk.unsourced.seen', { n: '1', x: '2' }));
		expect(byId('bulk-unsourced-count')!.textContent).toBe(`${tf('bulk.unsourced.count', { x: '2', y: '3' })} ${tf('bulk.unsourced.seen', { n: '1', x: '2' })}`);
		expect(byId('bulk-unsourced-many')!.textContent).toBe(t('bulk.unsourced.many'));
	});

	it('counter: no hint at half or below', async () => {
		run = makeRun({ unsourced: { targets: 1, of: 2, read: true, seen: 0 } });
		await render();
		expect(byId('bulk-unsourced-many')).toBeNull();
	});

	it('asks a run writing one value to every target to check it, without the rule hint', async () => {
		run = makeRun({ unsourced: { targets: 1, of: 2, read: true, seen: 0, sameValue: true } });
		await render();
		expect(byId('bulk-unsourced-many')!.textContent).toBe(t('bulk.unsourced.same_value'));
	});

	it('takes every marked target out in one act, against the checksum shown, and loads the run anew', async () => {
		const calls: { url: string; body: unknown }[] = [];
		let taken = false;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (init?.method === 'POST') calls.push({ url: u, body: JSON.parse(String(init.body ?? 'null')) });
			if (u.endsWith('/deselect-unsourced')) { taken = true; return reply({ checksum: 'c2', taken: 1 }); }
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: TARGETS().map((x) => (taken && x.seq === 1 ? { ...x, deselected: true } : x)) });
			return reply(taken ? { ...run, checksum: 'c2', deselected: 1, unsourced: { targets: 0, of: 1, read: true, seen: 0 } } : run);
		}));
		await render();
		const button = byId('bulk-unsourced-deselect')!;
		expect(button.textContent).toBe(t('bulk.unsourced.deselect_one'));
		button.click();
		await settle();
		const post = calls.find((c) => c.url.endsWith('/deselect-unsourced'));
		expect(post?.url).toContain('/bulk/runs/r1/deselect-unsourced');
		expect(post?.body).toEqual({ checksum: 'c1' });
		expect(byId('bulk-unsourced-deselect')).toBeNull();
		expect(byId('bulk-unsourced-count')).toBeNull();
		// Nothing marked is written any more: no legend over marks that are not approved.
		expect(byId('bulk-unsourced-legend')).toBeNull();
		expect(nameCell(rows().find((r) => r.dataset['seq'] === '1')!)).toContain('opacity-60');
	});

	it('turns the filter off once every marked target is taken out, so the targets still written show', async () => {
		let taken = false;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (init?.method === 'POST' && u.endsWith('/deselect-unsourced')) { taken = true; return reply({ checksum: 'c2', taken: 1 }); }
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: TARGETS().map((x) => (taken && x.seq === 1 ? { ...x, deselected: true } : x)) });
			return reply(taken ? { ...run, checksum: 'c2', deselected: 1, unsourced: { targets: 0, of: 1, read: true, seen: 0 } } : run);
		}));
		await render();
		byId('bulk-unsourced-filter')!.querySelector('input')!.click();
		await settle();
		expect(rows()).toHaveLength(1);
		byId('bulk-unsourced-deselect')!.click();
		await settle();
		// Both rows again: the one still written and the one taken out, greyed; no filter left on.
		expect(rows()).toHaveLength(2);
		expect(rows().filter((r) => !nameCell(r).includes('opacity-60'))).toHaveLength(1);
		expect(byId('bulk-unsourced-filter')).toBeNull();
		expect(byId('bulk-unsourced-filtered')).toBeNull();
	});

	it.each([
		['none_marked', false],
		['checksum', true],
	] as const)('on a %s answer to the take-out, the filter stays on: %s (on only while marked targets are left)', async (code, filtered) => {
		// none_marked: another tab already took the marked target out. checksum: nothing moved.
		let gone = false;
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
			if (init?.method === 'POST' && u.endsWith('/deselect-unsourced')) { gone = code === 'none_marked'; return reply({ error: 'refused', code }, 409); }
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: TARGETS().map((x) => (gone && x.seq === 1 ? { ...x, deselected: true } : x)) });
			return reply(gone ? { ...run, deselected: 1, unsourced: { targets: 0, of: 1, read: true, seen: 0 } } : run);
		}));
		await render();
		byId('bulk-unsourced-filter')!.querySelector('input')!.click();
		await settle();
		expect(rows()).toHaveLength(1);
		byId('bulk-unsourced-deselect')!.click();
		await settle();
		expect(rows()).toHaveLength(filtered ? 1 : 2);
		expect(byId('bulk-unsourced-filtered') !== null).toBe(filtered);
	});

	it('says a refused approval under the button row, where the owner clicked, with the engine\'s counts', async () => {
		run = makeRun({ unsourced: { targets: 2, of: 3, read: true, seen: 0 } });
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/approve')) return reply({ error: 'Refused.', code: 'unsourced_unseen', unsourced: { seen: 1, targets: 2 } }, 409);
			if (init?.method === 'POST') return reply({});
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: TARGETS() });
			return reply(run);
		}));
		await render();
		const approve = [...target.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent!.trim() === t('bulk.approve.write_one'))!;
		approve.click();
		await settle();
		const errors = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-action-error"]')];
		expect(errors.map((e) => e.textContent)).toEqual([tf('bulk.approve.refused.unsourced_unseen', { n: '1', x: '2' })]);
		// Right under the row of that button, not at the page's error place below.
		expect(errors[0]!.previousElementSibling).toBe(approve.parentElement);
		expect(byId('bulk-unsourced-seen')!.textContent).toBe(tf('bulk.unsourced.seen', { n: '1', x: '2' }));
	});

	it('words the refusal as U-638 set it', () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		expect(bulkUnsourcedRefusedText({ seen: 1, targets: 3 }, i18n)).toBe('Freigeben geht erst, wenn jedes markierte Ziel im Bild war oder nicht geschrieben wird. Im Bild bisher: 1 von 3. Sie stehen oben in der Liste.');
		expect(bulkUnsourcedRefusedText({ seen: 0, targets: 1 }, i18n)).toBe('Freigeben geht erst, wenn das markierte Ziel im Bild war oder nicht geschrieben wird. Es steht oben in der Liste.');
		setLocale('en');
		expect(bulkUnsourcedRefusedText({ seen: 1, targets: 3 }, i18n)).toBe('You can approve once every marked target has been on screen or is not written. On screen so far: 1 of 3. They are at the top of the list.');
	});

	it('takes a target out, its greyed row still marked; put back, it stands first again with its marks', async () => {
		const calls: string[] = [];
		let state: 'all' | 'out' | 'back' = 'all';
		const list = (): BulkTarget[] => [{ ...TARGETS()[1]!, seq: 0 }, { ...TARGETS()[0]!, deselected: state === 'out' }];
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (init?.method === 'POST') calls.push(u);
			if (u.endsWith('/deselect-unsourced')) { state = 'out'; return reply({ checksum: 'c2', taken: 1 }); }
			if (u.endsWith('/targets/1/reselect')) { state = 'back'; return reply({ checksum: 'c3' }); }
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: list() });
			if (/\/seen$/.test(u)) return reply({ marked: 0, unsourced: null });
			if (state === 'out') return reply({ ...run, checksum: 'c2', deselected: 1, unsourced: { targets: 0, of: 1, read: true, seen: 0 } });
			if (state === 'back') return reply({ ...run, checksum: 'c3', deselected: 0, unsourced: { targets: 1, of: 2, read: true, seen: 0 } });
			return reply(run);
		}));
		await render();
		expect(rows().map((r) => r.dataset['seq'])).toEqual(['1', '0']);
		byId('bulk-unsourced-deselect')!.click();
		await settle();
		// Out: last in the list, greyed, its marks still there.
		const out = rows().find((r) => r.dataset['seq'] === '1')!;
		expect(rows().map((r) => r.dataset['seq'])).toEqual(['0', '1']);
		expect(nameCell(out)).toContain('opacity-60');
		expect(out.querySelectorAll('[data-testid="bulk-unsourced-mark"]').length).toBe(2);
		// Put back: first again, marked, and counted in the sentence.
		const back = [...out.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent!.trim() === t('bulk.deselect.on'))!;
		back.click();
		await settle();
		expect(calls.some((c) => c.endsWith('/targets/1/reselect'))).toBe(true);
		expect(rows().map((r) => r.dataset['seq'])).toEqual(['1', '0']);
		const first = rows()[0]!;
		expect(nameCell(first)).not.toContain('opacity-60');
		expect(first.querySelectorAll('[data-testid="bulk-unsourced-mark"]').length).toBe(2);
		expect(first.querySelector('[data-testid="bulk-unsourced-chip"]')).not.toBeNull();
		expect(byId('bulk-unsourced-count')!.textContent).toContain(tf('bulk.unsourced.count_one', { y: '2' }));
	});

	it('counter: shows no marks, chip or legend once the run is past its approval', async () => {
		run = makeRun({ phase: 'done', unsourced: null });
		await render();
		expect(rows()).toHaveLength(2);
		expect(target.querySelector('[data-testid="bulk-unsourced-mark"]')).toBeNull();
		expect(target.querySelector('[data-testid="bulk-unsourced-chip"]')).toBeNull();
		expect(byId('bulk-unsourced-legend')).toBeNull();
		expect(rows()[0]!.querySelector('[data-testid="bulk-after"]')!.textContent).toBe(DESC_AFTER);
	});

	it('counter: offers the button to the owner only', async () => {
		viewerOf = 'mandate';
		await render();
		expect(byId('bulk-unsourced-legend')).not.toBeNull();
		expect(byId('bulk-unsourced-deselect')).toBeNull();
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

describe("a marked target's list of claims counts once it came on screen", () => {
	/** A stand-in for the browser's observer: naming a row stands for all of its marks on screen. */
	type Seen = { target: Element; isIntersecting: boolean };
	let report: ((entries: Seen[]) => void) | null;
	const marksOf = (row: Element): Element[] => [...row.querySelectorAll('[data-testid="bulk-seen-mark"], [data-testid="bulk-unsourced-list-mark"]')];
	beforeEach(() => {
		report = null;
		vi.stubGlobal('IntersectionObserver', class {
			constructor(cb: (entries: Seen[]) => void) {
				report = (entries) => cb(entries.flatMap((e) => marksOf(e.target).map((m) => ({ ...e, target: m }))));
			}
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		});
	});

	const HASH = 'a'.repeat(32);
	const OEKO = 'Bezug aus Oeko-Tex-Standard-100 zertifiziert.';
	async function shown(text: string, marked: Partial<BulkTarget>, answers: number[] = [], viewer: 'owner' | 'mandate' = 'owner'): Promise<{ row: Element; posts: unknown[]; again: () => Promise<void> }> {
		run = makeRun({ total: 1, changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, unsourced: { targets: 1, of: 1, read: true, seen: 0 } });
		const posts: unknown[] = [];
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer });
			if (/\/targets\?/.test(u)) return reply({ targets: [{ ...TARGETS()[0]!, diff: { kind: 'fields', fields: [{ field: 'seo_description', before: 'Kanne.', after: text }] }, ...marked }] });
			if (u.endsWith('/seen')) {
				posts.push(JSON.parse(String(init?.body ?? 'null')));
				// The status of each answer in turn, then 200: a refusal, a rate limit, a failure.
				const status = answers[posts.length - 1] ?? 200;
				if (status !== 200) return new Response(JSON.stringify({ code: 'x' }), { status, headers: { 'Content-Type': 'application/json' } });
				return reply({ marked: 0, unsourced: { seen: 1 } });
			}
			return reply(run);
		}));
		await render();
		const row = rows()[0]!;
		// The row comes on screen (again).
		const again = async (): Promise<void> => {
			report!([{ target: row, isIntersecting: true }]);
			await new Promise((r) => setTimeout(r, 450));
			await settle();
		};
		await again();
		return { row, posts, again };
	}

	const U806_LIST = { unsourced: [{ field: 'seo_description', spans: [[6, 7], [9, 14]] as [number, number][], claims: ['2|', '100|%'] }], unsourcedCount: 2,
		unsourcedList: [{ ids: ['2|'], excerpt: '2' }, { ids: ['100|%'], excerpt: '100 %' }], unsourcedHash: HASH };
	it.each([
		['de', 'Angaben ohne Quelle: „2“, „100 %“'],
		['en', 'Claims without a source: “2”, “100 %”'],
	] as const)('words the list in %s as U-806 set it: each claim in its own quotes', async (locale, line) => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale(locale);
		const { row } = await shown('Titel 2, 100 %', U806_LIST);
		expect(row.querySelector('[data-testid="bulk-unsourced-list"]')!.textContent).toBe(line);
	});

	it('quotes only what the text shows: a claim it shows no words for stands as its key, unquoted', async () => {
		const { row } = await shown('Titel 2', { ...U806_LIST, unsourcedList: [{ ids: ['2|'], excerpt: '2' }, { ids: ['1.5|l'], excerpt: '1.5|l' }] });
		expect(row.querySelector('[data-testid="bulk-unsourced-list"]')!.textContent).toBe(`${t('bulk.unsourced.list')} ${tf('bulk.list.value', { value: '2' })}, 1.5|l`);
	});

	it('shows every claim in words in the row, and reports the list with the hash shown beside it', async () => {
		// A word holding a number: the marks overlap, the list has both claims.
		const list = [{ ids: ['oekotex|#w'], excerpt: 'Oeko-Tex-Standard-100' }, { ids: ['100|'], excerpt: '100' }];
		const { row, posts } = await shown(OEKO, {
			unsourced: [{ field: 'seo_description', spans: [[10, 31], [28, 31]], words: [[10, 31]], claims: ['100|', 'oekotex|#w'] }],
			unsourcedCount: 2, unsourcedList: list, unsourcedHash: HASH,
		});
		const text = row.querySelector('[data-testid="bulk-unsourced-list"]')!.textContent;
		expect(text).toBe(`${t('bulk.unsourced.list')} ${tf('bulk.list.value', { value: 'Oeko-Tex-Standard-100' })}, ${tf('bulk.list.value', { value: '100' })}`);
		expect([...row.querySelectorAll('[data-testid="bulk-unsourced-entry"]')].map((e) => e.getAttribute('data-ids'))).toEqual(['oekotex|#w', '100|']);
		expect(row.querySelector('[data-testid="bulk-unsourced-chip"]')!.textContent).toContain('2');
		// A run without verdicts reports no row: the list alone.
		expect(posts).toEqual([{ acks: [{ seq: 1, hash: HASH }] }]);
		// The engine's count of lists on screen is what the box under the list says.
		expect(document.querySelector('[data-testid="bulk-unsourced-seen"]')!.textContent).toBe(tf('bulk.unsourced.seen', { n: '1', x: '1' }));
	});

	it('lists a claim the marks leave out, past the most places', async () => {
		const list = [{ ids: ['5|g'], excerpt: '5 g' }, { ids: ['7|kg'], excerpt: '7 kg' }];
		const { row, posts } = await shown('Becher 5 g, Kanne 7 kg.', {
			unsourced: [{ field: 'seo_description', spans: [[7, 10]], claims: ['5|g', '7|kg'] }],
			unsourcedCount: 2, unsourcedList: list, unsourcedHash: HASH,
		});
		expect(row.querySelector('[data-testid="bulk-unsourced-list"]')!.textContent).toContain('7 kg');
		expect(posts).toEqual([{ acks: [{ seq: 1, hash: HASH }] }]);
	});

	it('counter: past the most claims says why in place of the list and the marks, and reports no list', async () => {
		const { row, posts } = await shown(DESC_AFTER, { unsourced: [{ field: 'seo_description', spans: Array.of([16, 21] as [number, number]), words: Array.of([16, 21] as [number, number]), claims: ['1.5|l'] }], unsourcedCount: 101, unsourcedOver: true });
		expect(row.querySelector('[data-testid="bulk-unsourced-list"]')).toBeNull();
		expect(row.querySelector('[data-testid="bulk-unsourced-over"]')!.textContent).toBe(t('bulk.unsourced.over'));
		// No place is marked: marks that stop somewhere would make the rest look sourced.
		expect(row.querySelectorAll('[data-testid="bulk-unsourced-mark"]')).toHaveLength(0);
		expect(row.querySelector('[data-testid="bulk-after"]')!.textContent).toBe(DESC_AFTER);
		expect(row.querySelector('[data-testid="bulk-unsourced-list-mark"]')).toBeNull();
		expect(posts).toEqual([]);
	});

	it('counter: keeps "they are marked" when the target past the most claims is taken out and another is marked', async () => {
		run = makeRun({ total: 2, unsourced: { targets: 1, of: 2, read: true, seen: 0 } });
		const marked = (seq: number, o: Partial<BulkTarget>): BulkTarget => ({
			...TARGETS()[0]!, seq, key: `gid://shopify/Product/${String(seq)}`,
			unsourced: [{ field: 'seo_description', spans: Array.of([16, 21] as [number, number]), claims: ['1.5|l'] }], ...o,
		});
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (/\/targets\?/.test(u)) return reply({ targets: [
				marked(1, { unsourcedCount: 1, unsourcedList: [{ ids: ['1.5|l'], excerpt: '1,5 l' }], unsourcedHash: 'a'.repeat(32) }),
				marked(2, { unsourcedCount: 101, unsourcedOver: true, deselected: true }),
			] });
			return reply(run);
		}));
		await render();
		expect(byId('bulk-unsourced-count')!.textContent).toContain(tf('bulk.unsourced.count_one', { y: '2' }));
	});

	it('says nothing is marked and shows no legend when the only marked target is past the most claims', async () => {
		await shown(DESC_AFTER, { unsourced: [{ field: 'seo_description', spans: Array.of([16, 21] as [number, number]), claims: ['1.5|l'] }], unsourcedCount: 101, unsourcedOver: true });
		expect(byId('bulk-unsourced-count')!.textContent).toContain(t('bulk.unsourced.count_single_unmarked'));
		expect(byId('bulk-unsourced-count')!.textContent).not.toContain(t('bulk.unsourced.count_single'));
		expect(byId('bulk-unsourced-legend')).toBeNull();
	});

	it('tells a mandate past the most claims why there is no list, not what approving waits for', async () => {
		const { row } = await shown(DESC_AFTER, { unsourced: [{ field: 'seo_description', spans: [[16, 21]], claims: ['1.5|l'] }], unsourcedCount: 101, unsourcedOver: true }, [], 'mandate');
		expect(row.querySelector('[data-testid="bulk-unsourced-over"]')!.textContent).toBe(t('bulk.unsourced.over_mandate'));
		expect(row.querySelectorAll('[data-testid="bulk-unsourced-mark"]')).toHaveLength(0);
	});

	it('counter: still marks the places of a target under the most claims', async () => {
		const { row } = await shown(DESC_AFTER, { unsourced: [{ field: 'seo_description', spans: [[16, 21]], claims: ['1.5|l'] }], unsourcedCount: 1, unsourcedList: [{ ids: ['1.5|l'], excerpt: '1,5 l' }], unsourcedHash: HASH });
		const marks = [...row.querySelectorAll('[data-testid="bulk-unsourced-mark"]')];
		expect(marks).toHaveLength(1);
		expect(marks[0]!.textContent!.trim().startsWith('1,5 l')).toBe(true);
	});

	it('counter: a list without a hash is shown, and not reported', async () => {
		const { posts } = await shown(DESC_AFTER, { unsourced: [{ field: 'seo_description', spans: [[16, 21]], claims: ['1.5|l'] }], unsourcedCount: 1, unsourcedList: [{ ids: ['1.5|l'], excerpt: '1,5 l' }] });
		expect(posts).toEqual([]);
	});

	const LISTED: Partial<BulkTarget> = { unsourced: [{ field: 'seo_description', spans: [[16, 21]], claims: ['1.5|l'] }], unsourcedCount: 1, unsourcedList: [{ ids: ['1.5|l'], excerpt: '1,5 l' }], unsourcedHash: HASH };
	it.each([[503], [429]])('sends a list again when it comes on screen again after a %i', async (status) => {
		const { posts, again } = await shown(DESC_AFTER, LISTED, [status]);
		expect(posts).toEqual([{ acks: [{ seq: 1, hash: HASH }] }]);
		await again();
		expect(posts).toEqual([{ acks: [{ seq: 1, hash: HASH }] }, { acks: [{ seq: 1, hash: HASH }] }]);
	});

	it('reports a list again that comes on screen again after a refusal, and not before', async () => {
		const { posts, again } = await shown(DESC_AFTER, LISTED, [409]);
		expect(posts).toHaveLength(1);
		await new Promise((r) => setTimeout(r, 450));
		expect(posts).toHaveLength(1);
		await again();
		expect(posts).toEqual([{ acks: [{ seq: 1, hash: HASH }] }, { acks: [{ seq: 1, hash: HASH }] }]);
	});

	it('counter: reports a list once it was taken', async () => {
		const { posts, again } = await shown(DESC_AFTER, LISTED);
		await again();
		expect(posts).toEqual([{ acks: [{ seq: 1, hash: HASH }] }]);
	});
});

describe('the lists of marked targets waiting to be reported', () => {
	type Seen = { target: Element; isIntersecting: boolean };
	let report: ((entries: Seen[]) => void) | null;
	const marksOf = (row: Element): Element[] => [...row.querySelectorAll('[data-testid="bulk-seen-mark"], [data-testid="bulk-unsourced-list-mark"]')];
	beforeEach(() => {
		report = null;
		vi.stubGlobal('IntersectionObserver', class {
			constructor(cb: (entries: Seen[]) => void) {
				report = (entries) => cb(entries.flatMap((e) => marksOf(e.target).map((m) => ({ ...e, target: m }))));
			}
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		});
	});

	const A = 'a'.repeat(32);
	const B = 'b'.repeat(32);
	const listed = (seq: number, hash: string): BulkTarget => ({
		seq, key: `gid://shopify/Product/${String(seq)}`, change: 'update', error: null, deselected: false, title: `Kanne ${String(seq)}`,
		diff: { kind: 'fields', fields: [{ field: 'seo_description', before: 'Kanne.', after: DESC_AFTER }] } as BulkTarget['diff'],
		unsourced: [{ field: 'seo_description', spans: [[16, 21]], claims: ['1.5|l'] }], unsourcedCount: 1, unsourcedList: [{ ids: ['1.5|l'], excerpt: '1,5 l' }], unsourcedHash: hash,
	});
	/** Two marked targets; each report answered by the next status in `answers`, then 200. */
	async function two(answers: number[], o: { config?: Promise<void>; props?: { runId: string; onBack: () => void; onOpen: () => void } } = {}): Promise<{ posts: { url: string; body: unknown }[]; show: (seq: number) => Promise<void> }> {
		const posts: { url: string; body: unknown }[] = [];
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			const u = String(url);
			const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) { await o.config; return reply({ managed: true, viewer: 'owner' }); }
			const id = /\/bulk\/runs\/([^/?]+)/.exec(u)?.[1] ?? 'r1';
			if (/\/targets\?/.test(u)) return reply({ targets: [listed(1, `${id}${A}`.slice(0, 32)), listed(2, `${id}${B}`.slice(0, 32))] });
			if (u.endsWith('/seen')) {
				posts.push({ url: u, body: JSON.parse(String(init?.body ?? 'null')) });
				const status = answers[posts.length - 1] ?? 200;
				if (status !== 200) return new Response(JSON.stringify({ code: 'x' }), { status, headers: { 'Content-Type': 'application/json' } });
				return reply({ marked: 0, unsourced: { seen: 1 } });
			}
			return reply({ ...makeRun({ total: 2, unsourced: { targets: 2, of: 2, read: true, seen: 0 } }), id });
		}));
		if (o.props === undefined) await render();
		else {
			const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
			component = mount(BulkRunDetail, { target, props: o.props });
			await settle();
		}
		const show = async (seq: number): Promise<void> => {
			report!([{ target: rows().find((r) => r.querySelector(`[data-seq="${String(seq)}"]`) !== null)!, isIntersecting: true }]);
			await new Promise((r) => setTimeout(r, 450));
			await settle();
		};
		return { posts, show };
	}
	const hashOf = (id: string, h: string): string => `${id}${h}`.slice(0, 32);

	it.each([[503], [429]])('sends a list turned away by a %i with the next report another list starts', async (status) => {
		const { posts, show } = await two([status]);
		await show(1);
		expect(posts.map((p) => p.body)).toEqual([{ acks: [{ seq: 1, hash: hashOf('r1', A) }] }]);
		// Only the other list comes on screen: the first one rides along.
		await show(2);
		expect(posts.map((p) => p.body)).toEqual([{ acks: [{ seq: 1, hash: hashOf('r1', A) }] }, { acks: [{ seq: 1, hash: hashOf('r1', A) }, { seq: 2, hash: hashOf('r1', B) }] }]);
	});

	it('counter: does not send a refused list with the next report another list starts', async () => {
		const { posts, show } = await two([409]);
		await show(1);
		await show(2);
		expect(posts.map((p) => p.body)).toEqual([{ acks: [{ seq: 1, hash: hashOf('r1', A) }] }, { acks: [{ seq: 2, hash: hashOf('r1', B) }] }]);
	});

	it('counter: never sends a list waiting for one run to the next run the page shows', async () => {
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		const { posts, show } = await two([503], { props });
		await show(1);
		props.runId = 'r2';
		await settle();
		await show(2);
		expect(posts.map((p) => p.url.includes('/runs/r2/'))).toEqual([false, true]);
		expect(posts[1]!.body).toEqual({ acks: [{ seq: 2, hash: hashOf('r2', B) }] });
	});

	it('sends a list that came on screen before the page knew whose session it is, once it knows', async () => {
		resetSettingsViewer();
		let known!: () => void;
		const config = new Promise<void>((r) => { known = r; });
		const { posts, show } = await two([], { config });
		await show(1);
		expect(posts).toEqual([]);
		known();
		await new Promise((r) => setTimeout(r, 450));
		await settle();
		expect(posts.map((p) => p.body)).toEqual([{ acks: [{ seq: 1, hash: hashOf('r1', A) }] }]);
	});
});
