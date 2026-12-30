import { describe, it, expect } from 'vitest';
import { type KeywordSettingsRead, keywordCardRefusalKey, readTypedTermsResult, splitTypedTerms, typedMissCount, typedResultKeys, typedTermsRefusalKey, keywordToggleLabel, keywordLanguageName, keywordLocationName, keywordSettingsKnown, nextKeywordSettingsRead, readKeywordCards, readKeywordSettings } from './keyword-cards.js';

const CARD = {
	id: 'k1', state: 'proposed', version: 3, accepted: [{ input: 'Lampe — Rot', term: 'lampe rot' }],
	notInCatalog: ['nope'], truncatedProducts: 250, nothingPublic: false, decided: null,
	createdAt: '2026-12-16T08:00:00Z', decidedAt: null, consumedAt: null,
};

describe('reading the search term lists of a chat', () => {
	it('keeps the catalog form of each term and drops the spelling the model named', () => {
		const [card] = readKeywordCards({ cards: [CARD] });
		expect(card!.accepted).toEqual([{ term: 'lampe rot' }]);
		expect(JSON.stringify(card)).not.toContain('Lampe — Rot');
		expect(card!.version).toBe(3);
		expect(card!.truncatedProducts).toBe(250);
		expect(card!.notInCatalog).toEqual(['nope']);
	});

	it('leaves out a card whose term has no catalog form, of an unknown state or without an integer version', () => {
		expect(readKeywordCards({ cards: [{ ...CARD, accepted: [{ input: 'x' }] }] })).toEqual([]);
		expect(readKeywordCards({ cards: [{ ...CARD, accepted: [{ input: 'x', term: '' }] }] })).toEqual([]);
		expect(readKeywordCards({ cards: [{ ...CARD, state: 'sent' }] })).toEqual([]);
		expect(readKeywordCards({ cards: [{ ...CARD, version: 1.5 }] })).toEqual([]);
		expect(readKeywordCards({ cards: [{ ...CARD, id: 'k2' }, null, 'x'] }).map((c) => c.id)).toEqual(['k2']);
	});

	it('reads an answer without a list as none', () => {
		expect(readKeywordCards(null)).toEqual([]);
		expect(readKeywordCards({ cards: 'x' })).toEqual([]);
		expect(readKeywordCards({})).toEqual([]);
	});
});

describe("the owner's country and language", () => {
	it('reads them when set, and nothing else', () => {
		expect(readKeywordSettings({ settings: { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de', ownDomain: null } }))
			.toEqual({ locationCode: 2756, languageCode: 'de' });
	});

	it('reads not set, a broken code and no answer as null', () => {
		expect(readKeywordSettings({ settings: null })).toBeNull();
		expect(readKeywordSettings({ settings: { locationCode: '2756', languageCode: 'de' } })).toBeNull();
		expect(readKeywordSettings({ settings: { locationCode: 2756, languageCode: 'DEU' } })).toBeNull();
		expect(readKeywordSettings(null)).toBeNull();
	});

	it('names a country by its name and any other location by its code', () => {
		expect(keywordLocationName(2756, 'de')).toBe('Schweiz');
		expect(keywordLocationName(2276, 'en')).toBe('Germany');
		expect(keywordLocationName(1023191, 'de')).toBe('1023191');
		expect(keywordLanguageName('fr', 'de')).toBe('Französisch');
	});
});

describe('a refused approval', () => {
	it('is worded by its code, a changed list as one to reload', () => {
		expect(keywordCardRefusalKey(409, 'settings_missing')).toBe('keyword_card.refusal.settings_missing');
		expect(keywordCardRefusalKey(409, 'stale')).toBe('keyword_card.refusal.stale');
		expect(keywordCardRefusalKey(409, 'checksum')).toBe('keyword_card.refusal.stale');
		expect(keywordCardRefusalKey(400, 'too_many')).toBe('keyword_card.refusal.too_many');
		expect(keywordCardRefusalKey(404, 'not_found')).toBe('keyword_card.refusal.not_found');
	});

	it("words a mandate's refusal as the owner's, and an unknown one in general", () => {
		// The owner-only refusal carries no code.
		expect(keywordCardRefusalKey(403, undefined)).toBe('keyword_card.owner_only');
		expect(keywordCardRefusalKey(500, undefined)).toBe('keyword_card.refusal.other');
		expect(keywordCardRefusalKey(400, 'toString')).toBe('keyword_card.refusal.other');
	});
});

describe('the read state of the country and language', () => {
	const unknown: KeywordSettingsRead = { kind: 'unknown' };
	const error: KeywordSettingsRead = { kind: 'error' };
	const absent: KeywordSettingsRead = { kind: 'absent' };
	const loaded: KeywordSettingsRead = { kind: 'loaded', settings: { locationCode: 2756, languageCode: 'de' } };
	const set = { settings: { endpoint: 'search_volume', locationCode: 2040, languageCode: 'de', ownDomain: null, updatedAt: '2026-12-17T08:00:00Z' } };

	it('is set by settings of the expected shape, from any state', () => {
		for (const prev of [unknown, error, absent, loaded]) {
			expect(nextKeywordSettingsRead(prev, { status: 200, body: set })).toEqual({ kind: 'loaded', settings: { locationCode: 2040, languageCode: 'de' } });
		}
	});

	it('says not set only for an answer that holds none, or a route that is not there yet', () => {
		for (const prev of [unknown, error, absent, loaded]) {
			expect(nextKeywordSettingsRead(prev, { status: 200, body: { settings: null } })).toEqual(absent);
			expect(nextKeywordSettingsRead(prev, { status: 404, body: undefined })).toEqual(absent);
		}
	});

	it('keeps what was known on a failure, and knows nothing more after one that came first', () => {
		const failures = [
			{ status: 500, body: undefined },
			{ status: 403, body: undefined },
			// A success whose body cannot be read, or holds settings of another shape, is a failure too.
			{ status: 200, body: undefined },
			{ status: 200, body: {} },
			{ status: 200, body: { settings: { locationCode: '2756', languageCode: 'de' } } },
			null,
		];
		for (const answer of failures) {
			expect(nextKeywordSettingsRead(loaded, answer)).toBe(loaded);
			expect(nextKeywordSettingsRead(absent, answer)).toBe(absent);
			expect(nextKeywordSettingsRead(unknown, answer)).toEqual(error);
			expect(nextKeywordSettingsRead(error, answer)).toEqual(error);
		}
	});

	it('counts only set and not set as known', () => {
		expect([unknown, error, absent, loaded].map(keywordSettingsKnown)).toEqual([false, false, true, true]);
	});
});

describe('keywordToggleLabel', () => {
	it('drops the drawn arrow and names the term', () => {
		expect(keywordToggleLabel('Ganzen Begriff zeigen \u2193', 'regal')).toBe('Ganzen Begriff zeigen: regal');
		expect(keywordToggleLabel('Show less \u2191', 'regal eiche hell')).toBe('Show less: regal eiche hell');
	});

	it('keeps a text without an arrow and an arrow inside the term as they are', () => {
		expect(keywordToggleLabel('Show whole term', 'a \u2193 b')).toBe('Show whole term: a \u2193 b');
	});
});

/** The refusal codes of `POST …/typed` (`src/server/keyword-card-typed.ts`). */
const TYPED_CODES = ['bad_request', 'not_found', 'stale', 'terms_invalid', 'unavailable', 'no_isolation', 'not_one_connection', 'erasing', 'chat_deleted', 'busy', 'rate_limited', 'store_changed', 'too_many', 'host_unknown', 'connection_refused', 'connection_scopes', 'store_unavailable', 'read_failed', 'timeout', 'aborted'] as const;

describe('own terms typed on a list', () => {
	it('splits by line and comma, drops blanks and sends one spelling once', () => {
		expect(splitTypedTerms(' Kerze ,fenster\n\n,kerze\r\nKerze')).toEqual(['Kerze', 'fenster', 'kerze']);
		expect(splitTypedTerms(' \n , ')).toEqual([]);
	});

	it('reads the card and the counts of what the check added, and nothing of another shape', () => {
		const added = { found: 2, missing: 0, alreadyFound: 1, alreadyMissing: 0, dropped: 0 };
		const out = readTypedTermsResult({ card: CARD, typed: { found: [], notInCatalog: [] }, added });
		expect(out).toEqual({ card: readKeywordCards({ cards: [CARD] })[0], added });
		expect(readTypedTermsResult({ card: CARD })).toBeNull();
		expect(readTypedTermsResult({ card: CARD, added: { ...added, found: -1 } })).toBeNull();
		expect(readTypedTermsResult({ card: CARD, added: { ...added, missing: '0' } })).toBeNull();
		expect(readTypedTermsResult({ card: CARD, added: { found: 2, missing: 0, alreadyFound: 1, alreadyMissing: 0 } })).toBeNull();
		expect(readTypedTermsResult({ card: { id: 'k1' }, added })).toBeNull();
	});

	it('picks the result line by what was added, and says the rest was there only when something was added', () => {
		const k = (found: number, missing: number, alreadyFound = 0, alreadyMissing = 0, dropped = 0) => typedResultKeys({ found, missing, alreadyFound, alreadyMissing, dropped });
		const R = 'keyword_card.typed.';
		expect(k(2, 1)).toEqual({ line: `${R}result_both`, rest: null });
		expect(k(2, 0)).toEqual({ line: `${R}result_found`, rest: null });
		expect(k(0, 3)).toEqual({ line: `${R}result_none`, rest: null });
		// Nothing added: all of them were there; no second sentence.
		expect(k(0, 0)).toEqual({ line: `${R}result_already`, rest: null });
		expect(k(0, 0, 2, 1)).toEqual({ line: `${R}result_already`, rest: null });
		// A miss a full list did not take is a new miss: never "all there", and "none found" only when no
		// typed term was a catalog form the card had; the rest sentence is left out then.
		expect(k(0, 0, 0, 0, 2)).toEqual({ line: `${R}result_none`, rest: null });
		expect(k(0, 0, 1, 1, 2)).toEqual({ line: `${R}result_missing`, rest: null });
		expect(k(1, 0, 0, 0, 3)).toEqual({ line: `${R}result_both`, rest: null });
		expect(k(1, 0, 1, 0, 2)).toEqual({ line: `${R}result_both`, rest: null });
		expect(k(0, 1, 0, 1, 2)).toEqual({ line: `${R}result_none`, rest: null });
		expect(k(0, 1, 1, 0, 2)).toEqual({ line: `${R}result_missing`, rest: null });
		// Only misses added, but a typed term was a form the card had: not "none found".
		expect(k(0, 3, 1)).toEqual({ line: `${R}result_missing`, rest: `${R}result_rest` });
		// Only misses added, and only misses were there: none was found.
		expect(k(0, 3, 0, 1)).toEqual({ line: `${R}result_none`, rest: `${R}result_rest` });
		expect(k(2, 1, 0, 1)).toEqual({ line: `${R}result_both`, rest: `${R}result_rest` });
		expect(k(2, 0, 1)).toEqual({ line: `${R}result_found`, rest: `${R}result_rest` });
	});

	it('counts the misses a full list did not take with the listed ones', () => {
		const m = (missing: number, dropped: number) => typedMissCount({ found: 1, missing, alreadyFound: 0, alreadyMissing: 0, dropped });
		expect(m(0, 0)).toBe(0);
		expect(m(1, 0)).toBe(1);
		expect(m(0, 2)).toBe(2);
		expect(m(1, 2)).toBe(3);
	});

	it('gives every refusal code the route sends a key of its own', () => {
		for (const code of TYPED_CODES) expect(typedTermsRefusalKey(409, code), code).not.toBe('keyword_card.typed.refusal.other');
		expect(typedTermsRefusalKey(403, 'forbidden')).toBe('keyword_card.typed.owner_only');
		expect(typedTermsRefusalKey(500, undefined)).toBe('keyword_card.typed.refusal.other');
	});
});
