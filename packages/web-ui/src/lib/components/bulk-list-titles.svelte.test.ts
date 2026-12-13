import { describe, it, expect, afterEach } from 'vitest';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { bulkHaltText, bulkInvalidText, bulkListFilterText, bulkListStatusText, bulkTitlesNotFoundText, type BulkRunDetailData } from './bulk-runs.js';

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

	it('says why a product the search listed under another spelling of the title is left out, and keeps the group sentence elsewhere (U-672)', () => {
		setLocale('de');
		expect(bulkInvalidText('not_in_filter', true, true, { t, tf }, { field: undefined, host: null, dataStore: false, titled: true })).toBe('Die Shopify-Suche hat dieses Produkt mitgeliefert, aber sein Titel ist anders geschrieben als genannt (etwa ü statt u). lynox ändert es nicht. Ist es das gemeinte Produkt, bitte lynox im Chat, den Lauf mit dem Titel neu zu planen, wie der Shop ihn zeigt.');
		setLocale('en');
		expect(bulkInvalidText('not_in_filter', true, true, { t, tf }, { field: undefined, host: null, dataStore: false, titled: true })).toBe("Shopify's search returned this product, but its title is spelled differently from the one named (for example ü instead of u). lynox does not change it. If it is the product you meant, ask lynox in the chat to plan the run again with the title as the store shows it.");
		expect(bulkInvalidText('not_in_filter', true, true, { t, tf }, { field: undefined, host: null, dataStore: false, titled: false })).toBe(t('bulk.invalid.not_in_filter'));
	});

	it('gives a run that listed more than five products of its titles its own sentence, and a group run its old step', () => {
		setLocale('en');
		const run = {
			phase: 'planned', haltKey: 'listTooLarge', targetSystem: 'http', costUsd: 0, costCapUsd: null, judge: null,
			listFirstPage: null, judgeServedBy: null, judgeOwnKey: false, listForm: 'shopify_filtered',
		} as unknown as Pick<BulkRunDetailData, 'phase' | 'haltKey' | 'targetSystem' | 'costUsd' | 'costCapUsd' | 'judge' | 'listFirstPage' | 'judgeServedBy' | 'judgeOwnKey'>;
		expect(bulkHaltText({ ...run, listForm: 'shopify_filtered', listFilters: { title: 'Same' } }, true, { t, tf }, false)).toEqual({
			cause: "List read: more than five products have the titles named, so this run writes nothing. Ask lynox in a chat to plan it again for fewer titles, or for a group such as a product type. In a group run's preview you can deselect single products.",
			before: null,
		});
		setLocale('de');
		expect(bulkHaltText({ ...run, listForm: 'shopify_filtered', listFilters: { title: 'Same' } }, true, { t, tf }, false)?.cause).toBe('Liste gelesen: Mehr als fünf Produkte haben die genannten Titel, darum schreibt dieser Lauf nichts. Bitte lynox im Chat, ihn für weniger Titel neu zu planen oder für eine Gruppe wie einen Produkttyp. In der Vorschau eines Gruppenlaufs kannst du einzelne Produkte abwählen.');
		expect(bulkHaltText({ ...run, listForm: 'shopify_filtered', listFilters: { product_type: 'Tee' } }, true, { t, tf }, false)?.before).toBe(t('bulk.halt.listTooLarge_before_shopify'));
	});
});
