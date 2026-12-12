/**
 * The settings page's refused delete of a store connection, word for word in both languages and
 * both versions: an instance lynox runs names lynox support, a self-hosted one never does. Which
 * version shows follows the instance's way out; until that answer is in, the self-hosted one.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { t, setLocale, getLocale } from './i18n.svelte.js';
import { storeDeleteRefusalKey } from './utils/api-delete-notice.js';

const SUPPORT = /lynox support|lynox-Support/;

describe('the refused delete of a store connection', () => {
	const initial = getLocale();
	afterEach(() => setLocale(initial));

	it('on an instance lynox runs, English', () => {
		setLocale('en');
		expect(t('apis.delete_store_support')).toBe('Removing a store connection erases what lynox holds from that store, and that is not possible here yet. Nothing was changed. To remove it, ask lynox support to erase the store\'s data.');
	});
	it('on an instance lynox runs, German', () => {
		setLocale('de');
		expect(t('apis.delete_store_support')).toBe('Beim Entfernen einer Shop-Verbindung wird gelöscht, was lynox aus dem Shop hat, und das geht hier noch nicht. Es wurde nichts geändert. Um sie zu entfernen, bitte den lynox-Support, die Daten des Shops zu löschen.');
	});
	it('on a self-hosted instance, English', () => {
		setLocale('en');
		expect(t('apis.delete_store_support_self')).toBe('Removing a store connection erases what lynox holds from that store, and this version cannot do that yet. Nothing was changed. The data stays on this instance until a later version can erase it.');
	});
	it('on a self-hosted instance, German', () => {
		setLocale('de');
		expect(t('apis.delete_store_support_self')).toBe('Beim Entfernen einer Shop-Verbindung wird gelöscht, was lynox aus dem Shop hat, und das geht in dieser Version noch nicht. Es wurde nichts geändert. Die Daten bleiben auf dieser Instanz, bis eine spätere Version sie löschen kann.');
	});
	it('self-hosted, names no lynox support in either language', () => {
		for (const locale of ['en', 'de'] as const) {
			setLocale(locale);
			expect(t('apis.delete_store_support_self')).not.toMatch(SUPPORT);
		}
	});
	it('names lynox support only once the instance is known to be run by lynox', () => {
		expect(storeDeleteRefusalKey('managed')).toBe('apis.delete_store_support');
		expect(storeDeleteRefusalKey('self')).toBe('apis.delete_store_support_self');
		expect(storeDeleteRefusalKey('loading')).toBe('apis.delete_store_support_self');
		expect(storeDeleteRefusalKey('failed')).toBe('apis.delete_store_support_self');
	});
});

describe('a bulk run whose store connection is being erased, in German', () => {
	const initial = getLocale();
	afterEach(() => setLocale(initial));

	it('halted', () => {
		setLocale('de');
		expect(t('bulk.halt.connectionErasing')).toBe('Die Shop-Verbindung wird gerade gelöscht. Der Lauf kann nicht weitergehen.');
	});
	it('not approvable', () => {
		setLocale('de');
		expect(t('bulk.reach.approve.connectionErasing')).toBe('Die Shop-Verbindung wird gerade gelöscht. Dieser Lauf lässt sich nicht freigeben.');
	});
});
