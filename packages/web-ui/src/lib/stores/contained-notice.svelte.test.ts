import { describe, it, expect } from 'vitest';
import { tIn, tfIn } from '../i18n.svelte.js';
import {
	CONTAINED_VIEW_OFF, containedNoticeKeys, containedTextKeys, mistralStoreLineKey, readContainedView, type ContainedView,
} from './contained-text.js';
import { containedLineText } from './contained-way-out.js';

type Locale = 'de' | 'en';
const view = (over: Partial<ContainedView>): ContainedView => ({ ...CONTAINED_VIEW_OFF, ...over });
const notice = (v: ContainedView, l: Locale): string => {
	const n = containedNoticeKeys(v);
	return `${tIn(l, n.title)} ${n.body.map((k) => tIn(l, k)).join(' ')}`;
};
const bar = (keeps: boolean, unknown: 'provisioned' | null, l: Locale): string =>
	containedTextKeys('bar', unknown, keeps).map((k) => tIn(l, k)).join(' ');
const line = (key: string, l: Locale): string =>
	containedLineText(key, (k) => tIn(l, k), (k, vars) => tfIn(l, k, vars));

const OFF_NOTICE = {
	de: 'Dieser Chat liest ab jetzt nur noch. Er hat Daten aus deinem Shop gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr und schickt nichts nach draussen. Lesen und erklären geht weiter.',
	en: 'This chat only reads from now on. It read data from your store. Such data can contain hidden instructions, so this chat changes nothing and sends nothing out anymore. Reading and explaining still work.',
};

describe('a chat that read a store, with tables and reports open to it', () => {
	it('says in the bar what the chat no longer does', () => {
		expect(bar(true, null, 'de')).toBe('Ändert den Shop nicht mehr: Dieser Chat hat Shop-Daten gelesen.');
		expect(bar(true, null, 'en')).toBe('Changes nothing in the store now: this chat read store data.');
		expect(bar(true, 'provisioned', 'de')).toBe('Ändert den Shop nicht: lynox kann gerade nicht prüfen, ob dieser Chat Shop-Daten gelesen hat. Das betrifft alle Chats. Schreib an support@lynox.ai.');
		expect(bar(true, 'provisioned', 'en')).toBe('Changes nothing in the store: lynox cannot check right now whether this chat read store data. This affects all chats. Write to support@lynox.ai.');
	});

	it('names DataForSEO and the deletion only where they hold, for the owner', () => {
		expect(notice(view({ keeps: true, keywordWay: true, erasure: true }), 'de')).toBe('Dieser Chat ändert ab jetzt nichts mehr im Shop. Er hat Daten aus deinem Shop gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr im Shop und schickt nichts nach draussen, ausser Suchbegriffen, die du auf einer Karte freigibst, an DataForSEO. Tabellen und Berichte kann er weiter anlegen. Sie werden gelöscht, wenn die Shop-Verbindung entfernt wird.');
		expect(notice(view({ keeps: true, keywordWay: true, erasure: true }), 'en')).toBe('From now on, this chat changes nothing in your store. It read data from your store. Such data can contain hidden instructions, so this chat changes nothing in your store and sends nothing out anymore, except search terms you approve on a card, to DataForSEO. It can still create tables and reports. They are deleted when the store connection is removed.');
		expect(notice(view({ keeps: true, keywordWay: true }), 'de')).toBe('Dieser Chat ändert ab jetzt nichts mehr im Shop. Er hat Daten aus deinem Shop gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr im Shop und schickt nichts nach draussen, ausser Suchbegriffen, die du auf einer Karte freigibst, an DataForSEO. Tabellen und Berichte kann er weiter anlegen.');
		expect(notice(view({ keeps: true, keywordWay: true }), 'en')).toBe('From now on, this chat changes nothing in your store. It read data from your store. Such data can contain hidden instructions, so this chat changes nothing in your store and sends nothing out anymore, except search terms you approve on a card, to DataForSEO. It can still create tables and reports.');
		expect(notice(view({ keeps: true, erasure: true }), 'de')).toBe('Dieser Chat ändert ab jetzt nichts mehr im Shop. Er hat Daten aus deinem Shop gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr im Shop und schickt nichts nach draussen. Tabellen und Berichte kann er weiter anlegen. Sie werden gelöscht, wenn die Shop-Verbindung entfernt wird.');
		expect(notice(view({ keeps: true, erasure: true }), 'en')).toBe('From now on, this chat changes nothing in your store. It read data from your store. Such data can contain hidden instructions, so this chat changes nothing in your store and sends nothing out anymore. It can still create tables and reports. They are deleted when the store connection is removed.');
		expect(notice(view({ keeps: true }), 'de')).toBe('Dieser Chat ändert ab jetzt nichts mehr im Shop. Er hat Daten aus deinem Shop gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr im Shop und schickt nichts nach draussen. Tabellen und Berichte kann er weiter anlegen.');
		expect(notice(view({ keeps: true }), 'en')).toBe('From now on, this chat changes nothing in your store. It read data from your store. Such data can contain hidden instructions, so this chat changes nothing in your store and sends nothing out anymore. It can still create tables and reports.');
	});

	it('names the owner of this instance and its store for a mandate', () => {
		expect(notice(view({ keeps: true, keywordWay: true, erasure: true, mandate: true }), 'de')).toBe('Dieser Chat ändert ab jetzt nichts mehr im Shop. Er hat Daten aus dem Shop dieser Instanz gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr im Shop und schickt nichts nach draussen, ausser Suchbegriffen, die der Inhaber dieser Instanz auf einer Karte freigibt, an DataForSEO. Tabellen und Berichte kann er weiter anlegen. Sie werden gelöscht, wenn die Shop-Verbindung entfernt wird.');
		expect(notice(view({ keeps: true, keywordWay: true, erasure: true, mandate: true }), 'en')).toBe("From now on, this chat changes nothing in this instance's store. It read data from this instance's store. Such data can contain hidden instructions, so this chat changes nothing in this instance's store and sends nothing out anymore, except search terms that the owner of this instance approves on a card, to DataForSEO. It can still create tables and reports. They are deleted when the store connection is removed.");
		expect(notice(view({ keeps: true, mandate: true }), 'de')).toBe('Dieser Chat ändert ab jetzt nichts mehr im Shop. Er hat Daten aus dem Shop dieser Instanz gelesen. Solche Daten können versteckte Anweisungen enthalten. Darum ändert dieser Chat nichts mehr im Shop und schickt nichts nach draussen. Tabellen und Berichte kann er weiter anlegen.');
		expect(notice(view({ keeps: true, mandate: true }), 'en')).toBe("From now on, this chat changes nothing in this instance's store. It read data from this instance's store. Such data can contain hidden instructions, so this chat changes nothing in this instance's store and sends nothing out anymore. It can still create tables and reports.");
	});

	it('keeps the read-only texts while the chat cannot keep store data, whatever else holds', () => {
		for (const l of ['de', 'en'] as const) {
			for (const keywordWay of [false, true]) for (const erasure of [false, true]) for (const mandate of [false, true]) {
				const v = view({ keeps: false, keywordWay, erasure, mandate });
				expect(notice(v, l), `${l} ${keywordWay} ${erasure} ${mandate}`).toBe(OFF_NOTICE[l]);
			}
			expect(bar(false, null, l)).toBe(containedTextKeys('bar', null).map((k) => tIn(l, k)).join(' '));
			expect(bar(false, 'provisioned', l)).toBe(containedTextKeys('bar', 'provisioned').map((k) => tIn(l, k)).join(' '));
		}
		expect(bar(false, null, 'de')).toBe('Nur lesen: dieser Chat hat Shop-Daten gelesen.');
	});

	it('leaves the other places of the read-only state as they were', () => {
		for (const slot of ['locked', 'badge', 'error'] as const) {
			for (const unknown of [null, 'provisioned', 'self-hosted'] as const) {
				expect(containedTextKeys(slot, unknown, true), `${slot} ${unknown}`).toEqual(containedTextKeys(slot, unknown));
			}
		}
	});
});

describe('a chat whose model may not read the store', () => {
	it('names Mistral and where to pick another provider, for the owner and for a mandate', () => {
		expect(line(mistralStoreLineKey(view({ mistralStore: true }))!, 'de')).toBe('Shop-Daten gibt lynox bisher nicht an Mistral weiter. Mit Mistral als Chat-Modell liest dieser Chat darum nichts aus dem Shop. Soll er den Shop lesen, wähle unter Einstellungen → Konfiguration → Haupt-Chat-Modell einen anderen Anbieter.');
		expect(line(mistralStoreLineKey(view({ mistralStore: true }))!, 'en')).toBe('lynox does not pass store data to Mistral so far. With Mistral as the chat model, this chat therefore reads nothing from the store. For it to read the store, pick another provider under Settings → Configuration → Main chat model.');
		expect(line(mistralStoreLineKey(view({ mistralStore: true, mandate: true }))!, 'de')).toBe('Shop-Daten gibt lynox bisher nicht an Mistral weiter. Mit Mistral als Chat-Modell liest dieser Chat darum nichts aus dem Shop. Soll er den Shop lesen, muss der Inhaber dieser Instanz unter Einstellungen → Konfiguration → Haupt-Chat-Modell einen anderen Anbieter wählen.');
		expect(line(mistralStoreLineKey(view({ mistralStore: true, mandate: true }))!, 'en')).toBe('lynox does not pass store data to Mistral so far. With Mistral as the chat model, this chat therefore reads nothing from the store. For it to read the store, the owner of this instance has to pick another provider under Settings → Configuration → Main chat model.');
	});

	it('says nothing where the engine does not refuse the model', () => {
		expect(mistralStoreLineKey(view({ keeps: true, keywordWay: true, erasure: true, mandate: true }))).toBeNull();
	});
});

describe('what the page reads from the config', () => {
	const cfg = (contained: unknown, viewer?: string): unknown => ({ contained, ...(viewer === undefined ? {} : { viewer }) });

	it('takes each value only when the engine sends true', () => {
		expect(readContainedView(true, cfg({ keeps: true, keyword_way: true, erasure: true, mistral_store: true }, 'mandate')))
			.toEqual({ keeps: true, keywordWay: true, erasure: true, mistralStore: true, mandate: true });
		expect(readContainedView(true, cfg({ keeps: true }, 'owner'))).toEqual(view({ keeps: true }));
		expect(readContainedView(true, cfg({ keeps: 'true', keyword_way: 1, erasure: null, mistral_store: 'yes' }, 'mandate')))
			.toEqual(view({ mandate: true }));
	});

	it('reads a config it could not get as off', () => {
		expect(readContainedView(false, cfg({ keeps: true }))).toEqual(CONTAINED_VIEW_OFF);
		expect(readContainedView(true, null)).toEqual(CONTAINED_VIEW_OFF);
		expect(readContainedView(true, {})).toEqual(CONTAINED_VIEW_OFF);
		expect(readContainedView(true, cfg(null, 'mandate'))).toEqual(CONTAINED_VIEW_OFF);
	});
});
