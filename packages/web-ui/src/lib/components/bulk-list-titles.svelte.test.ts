import { describe, it, expect, afterEach } from 'vitest';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { bulkHaltText, bulkListFilterText, bulkListStatusText, bulkTitlesNotFoundText, type BulkRunDetailData } from './bulk-runs.js';

// A run over a few products the owner named by title, rendered with the real texts (U-670):
// "the products", as two may share a title; each title isolated in its own quotes.
describe('the lines of a run over products named by title, word for word', () => {
	const before = getLocale();
	afterEach(() => setLocale(before));
	const plain = (text: string | null): string | null => text?.replace(/[\u2068\u2069]/g, '') ?? null;
	const filterLine = (lang: 'de' | 'en', title: string | readonly string[]): string | null => {
		setLocale(lang);
		return plain(bulkListFilterText({ title }, { t, tf }));
	};
	const missingLine = (lang: 'de' | 'en', missing: readonly string[] | null | undefined): string | null => {
		setLocale(lang);
		return plain(bulkTitlesNotFoundText(missing, { t, tf }));
	};

	it('names the title, or the titles, the run reads', () => {
		expect(filterLine('de', 'Bio Tee')).toBe('Gelesen werden nur die Produkte mit dem Titel „Bio Tee“.');
		expect(filterLine('en', 'Bio Tee')).toBe('Only the products titled “Bio Tee” are read.');
		expect(filterLine('de', ['Bio Tee', 'Grüntee'])).toBe('Gelesen werden nur die Produkte mit einem dieser Titel: „Bio Tee“ oder „Grüntee“.');
		expect(filterLine('en', ['Bio Tee', 'Grüntee'])).toBe('Only the products with one of these titles are read: “Bio Tee” or “Grüntee”.');
	});

	it('has no status line: the title line names the products in whatever status they are', () => {
		setLocale('de');
		expect(bulkListStatusText({ title: 'Bio Tee' }, { t, tf })).toBeNull();
		expect(bulkListStatusText({ product_type: 'Tee' }, { t, tf })).toBe(t('bulk.list.any_status'));
	});

	it('names the titles no product holds, one or several, and nothing where every title was found', () => {
		expect(missingLine('de', ['Gibt es nicht'])).toBe('Im Shop gibt es kein Produkt mit dem Titel „Gibt es nicht“. Es ist nicht in diesem Lauf. lynox sucht nach dem ganzen Titel, nicht nach einem Teil davon oder einem ähnlichen. Prüf den Titel im Shop und bitte lynox im Chat, dafür einen neuen Lauf zu planen.');
		expect(missingLine('en', ['Gibt es nicht'])).toBe('The store has no product titled “Gibt es nicht”. It is not in this run. lynox looks for the whole title, not for part of it or a similar one. Check the title in the store, then ask lynox in a chat to plan a new run for it.');
		expect(missingLine('de', ['X', 'Y'])).toBe('Im Shop gibt es kein Produkt mit diesen Titeln: „X“, „Y“. Sie sind nicht in diesem Lauf. lynox sucht nach dem ganzen Titel, nicht nach einem Teil davon oder einem ähnlichen. Prüf die Titel im Shop und bitte lynox im Chat, dafür einen neuen Lauf zu planen.');
		expect(missingLine('en', ['X', 'Y'])).toBe('The store has no product with these titles: “X”, “Y”. They are not in this run. lynox looks for the whole title, not for part of it or a similar one. Check the titles in the store, then ask lynox in a chat to plan a new run for them.');
		for (const none of [[], null, undefined]) expect(missingLine('de', none)).toBeNull();
	});

	it('isolates each title, so a title in another script cannot reorder the sentence', () => {
		setLocale('en');
		expect(bulkTitlesNotFoundText(['\u05e9\u05dc\u05d5\u05dd'], { t, tf })).toContain('\u2068\u05e9\u05dc\u05d5\u05dd\u2069');
	});

	it('gives a run that listed more than five products of its titles its own next step', () => {
		setLocale('en');
		const run = {
			phase: 'planned', haltKey: 'listTooLarge', targetSystem: 'http', costUsd: 0, costCapUsd: null, judge: null,
			listFirstPage: null, judgeServedBy: null, judgeOwnKey: false, listForm: 'shopify_filtered',
		} as unknown as Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'targetSystem' | 'costUsd' | 'costCapUsd' | 'judge' | 'listFirstPage' | 'judgeServedBy' | 'judgeOwnKey'>;
		expect(bulkHaltText({ ...run, listForm: 'shopify_filtered', listFilters: { title: 'Same' } }, true, { t, tf }, false)?.before).toBe(t('bulk.halt.listTooLarge_before_title'));
		expect(bulkHaltText({ ...run, listForm: 'shopify_filtered', listFilters: { product_type: 'Tee' } }, true, { t, tf }, false)?.before).toBe(t('bulk.halt.listTooLarge_before_shopify'));
	});
});
