import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import {
  fanoutCeilingCents, KeywordCardStore, keywordCardChecksum, keywordCardsSink, KEYWORD_CARDS_SINK, KEYWORD_FANOUT_ROUNDS_MAX,
  type KeywordCard, type KeywordCardParams, type KeywordFanout,
} from './keyword-cards.js';
import { DATAFORSEO_ENDPOINTS, maxDataForSeoTaskUsd } from './dataforseo-endpoints.js';
import { buildCatalogForm, CATALOG_TERMS_MAX, type CatalogMatch } from './shop-catalog-terms.js';
import { NO_CONTAINED_IDS, type ContainedSinkCtx } from './contained-sinks.js';
import type { Stamp } from './containment.js';

const SHOP: Stamp = [{ kind: 'api', connectionId: 'shop-1', host: 'acme.myshopify.com' }];
const OTHER: Stamp = [{ kind: 'api', connectionId: 'shop-2', host: 'other.myshopify.com' }];
const PARAMS: KeywordCardParams = { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de' };
const settings = (p: KeywordCardParams | null = PARAMS) => ({ params: () => p });
/** What the owner was shown: the settings as set. */
const SHOWN = { locationCode: PARAMS.locationCode, languageCode: PARAMS.languageCode };
/** A fan-out within its bounds: two rounds of three terms cost at most 2 * 3 * 2.4 = 14.4 cents. */
const FANOUT: KeywordFanout = { endpoint: 'related_keywords', rounds: 2, perRound: 3, capCents: 10, rule: 'top_volume' };
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function match(forms: Array<[string, string]>, extra: Partial<CatalogMatch> = {}): CatalogMatch {
  return { accepted: forms.map(([input, catalogForm]) => ({ input, catalogForm })), notInCatalog: [], truncated: null, nothingPublic: false, ...extra };
}

describe('KeywordCardStore', () => {
  let dir: string;
  let engine: EngineDb;
  let store: KeywordCardStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-keyword-cards-'));
    engine = new EngineDb(join(dir, 'engine.db'));
    store = new KeywordCardStore(engine.getDb());
  });
  afterEach(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('a proposal', () => {
    it('keeps one term per catalog form, the first input of it, in canonical order', () => {
      const out = store.propose('t1', SHOP, match([['Lampe Rot', 'lampe rot'], ['zeta', 'zeta'], ['LAMPE ROT', 'lampe rot'], ['a', 'aa'], ['glas', 'glas-flasche']]));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.accepted).toEqual([
        { input: 'a', catalogForm: 'aa' },
        { input: 'glas', catalogForm: 'glas-flasche' },
        { input: 'Lampe Rot', catalogForm: 'lampe rot' },
        { input: 'zeta', catalogForm: 'zeta' },
      ]);
      expect(out.card.state).toBe('proposed');
      expect(out.card.stamp).toEqual(SHOP);
      expect(out.card.threadId).toBe('t1');
    });

    it('orders a form beyond the BMP after one in U+E000..U+FFFF, by code point and not by code unit', () => {
      // Both letters keep their form through the build: U+FA0E is a unified ideograph in the
      // compatibility block, U+20000 the first of Extension B.
      const high = 'a\uFA0E';
      const astral = 'a\u{20000}';
      // By code unit the astral form's lead surrogate (U+D840) sorts first; by code point it is last.
      expect(astral < high).toBe(true);
      const out = store.propose('t1', SHOP, match([['x', astral], ['y', high]]));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.accepted.map((t) => t.catalogForm)).toEqual([high, astral]);
    });

    it('stores what was not in the catalog, a cut-short read and a shop with nothing public', () => {
      const out = store.propose('t1', SHOP, match([], { notInCatalog: ['foo', 'bar'], truncated: { productsRead: 5000 }, nothingPublic: true }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.notInCatalog).toEqual(['foo', 'bar']);
      expect(out.card.truncatedProducts).toBe(5000);
      expect(out.card.nothingPublic).toBe(true);
    });

    it('is a new card every time, also for the same list', () => {
      const a = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      const b = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!a.ok || !b.ok) throw new Error('fixture');
      expect(a.card.id).not.toBe(b.card.id);
      expect(store.listForThread('t1').map((c) => c.id).sort()).toEqual([a.card.id, b.card.id].sort());
    });

    it('counts the cards of one chat, damaged ones too, and no other chat\'s', () => {
      expect(store.countForThread('t1')).toBe(0);
      const a = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      store.propose('t1', SHOP, match([['glas', 'glas']]));
      store.propose('t2', SHOP, match([['glas', 'glas']]));
      if (!a.ok) throw new Error('fixture');
      engine.getDb().prepare('UPDATE keyword_cards SET accepted_json = ? WHERE id = ?').run('x', a.card.id);
      expect(store.countForThread('t1')).toBe(2);
      expect(store.countForThread('t2')).toBe(1);
      expect(store.countForThread('t3')).toBe(0);
    });

    it('counts the cards of one chat in one state alone when the state is given', () => {
      const a = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      store.propose('t1', SHOP, match([['glas', 'glas']]));
      store.propose('t2', SHOP, match([['glas', 'glas']]));
      if (!a.ok) throw new Error('fixture');
      expect(store.countForThread('t1', 'proposed')).toBe(2);
      const d = store.decide(a.card.id, a.card.version, ['lampe'], settings(), { locationCode: PARAMS.locationCode, languageCode: PARAMS.languageCode });
      if (!d.ok) throw new Error(`decide: ${d.refusal}`);
      expect(store.countForThread('t1', 'proposed')).toBe(1);
      expect(store.countForThread('t1', 'decided')).toBe(1);
      expect(store.countForThread('t1', 'consumed')).toBe(0);
      expect(store.countForThread('t1')).toBe(2);
      expect(store.countForThread('t2', 'decided')).toBe(0);
    });

    it('throws for a form the catalog match does not build: upper case, a format character, a line separator, empty, a fullwidth letter', () => {
      for (const bad of ['Lampe', 'lam\u200Bpe', 'lampe\u2028rot', '', 'lampe  rot', ' lampe', 'x\uFF41', '\uFB01nale']) {
        expect(() => store.propose('t1', SHOP, match([['x', bad]])), JSON.stringify(bad)).toThrow(/catalog forms/);
      }
      expect(store.listForThread('t1')).toEqual([]);
    });

    it('keeps a mark on its letter, as the catalog form is built', () => {
      const form = buildCatalogForm('\u0915\u093F\u0924\u093E\u092C');
      expect(form).toBe('\u0915\u093F\u0924\u093E\u092C');
      const out = store.propose('t1', SHOP, match([['book', form]]));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.accepted[0]!.catalogForm).toBe('\u0915\u093F\u0924\u093E\u092C');
    });

    it('refuses more forms than one card takes', () => {
      const many = Array.from({ length: CATALOG_TERMS_MAX + 1 }, (_, i): [string, string] => [`t${String(i)}`, `t${String(i)}`]);
      expect(store.propose('t1', SHOP, match(many))).toEqual({ ok: false, refusal: 'too_many' });
      expect(store.listForThread('t1')).toEqual([]);
    });
  });

  describe('typed terms', () => {
    it('join the card by catalog form while it is proposed and at the version they saw', () => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']], { notInCatalog: ['x'] }));
      if (!p.ok) throw new Error('fixture');
      const out = store.addTyped(p.card.id, p.card.version, match([['LAMPE', 'lampe'], ['besen', 'besen']], { notInCatalog: ['y'] }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.accepted.map((t) => t.catalogForm)).toEqual(['besen', 'lampe']);
      expect(out.card.notInCatalog).toEqual(['x', 'y']);
      expect(out.card.version).toBe(p.card.version + 1);
      // The second write with the version it saw before is refused.
      expect(store.addTyped(p.card.id, p.card.version, match([['fenster', 'fenster']]))).toEqual({ ok: false, refusal: 'stale' });
    });

    it('are refused once the card is decided', () => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
      if (!d.ok) throw new Error(d.refusal);
      expect(store.addTyped(p.card.id, d.card.version, match([['besen', 'besen']]))).toEqual({ ok: false, refusal: 'stale' });
    });

    it('list a term not in the catalog once, in any spelling the match reads as the same, also against what the card holds', () => {
      const p = store.propose('t1', SHOP, match([], { notInCatalog: ['Kerze'] }));
      if (!p.ok) throw new Error('fixture');
      const out = store.addTyped(p.card.id, p.card.version, match([], { notInCatalog: ['kerze', 'KERZE ', 'fenster', 'Fenster', '--', '--'] }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.notInCatalog).toEqual(['Kerze', 'fenster', '--']);
      expect(out.added).toEqual({ found: 0, missing: 2, alreadyFound: 0, alreadyMissing: 1, dropped: 0 });
      // A second check of the same terms adds nothing to the list.
      const again = store.addTyped(p.card.id, out.card.version, match([], { notInCatalog: ['FENSTER', 'kerze'] }));
      if (!again.ok) throw new Error(again.refusal);
      expect(again.card.notInCatalog).toEqual(['Kerze', 'fenster', '--']);
      expect(again.added).toEqual({ found: 0, missing: 0, alreadyFound: 0, alreadyMissing: 2, dropped: 0 });
    });

    it('take a term off the not-in-catalog list once it is found, and count only the new catalog forms', () => {
      const p = store.propose('t1', SHOP, match([['besen', 'besen']], { notInCatalog: ['Kerze', 'wolke'] }));
      if (!p.ok) throw new Error('fixture');
      const out = store.addTyped(p.card.id, p.card.version, match([['KERZE', 'kerze'], ['Besen', 'besen']], { notInCatalog: ['fenster'] }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.accepted.map((t) => t.catalogForm)).toEqual(['besen', 'kerze']);
      expect(out.card.notInCatalog).toEqual(['wolke', 'fenster']);
      expect(out.added).toEqual({ found: 1, missing: 1, alreadyFound: 1, alreadyMissing: 0, dropped: 0 });
    });

    it('take a miss off the list when a new spelling of a form the card has matches it, and count what was there once per term', () => {
      const p = store.propose('t1', SHOP, match([['Kerze', 'kerze']], { notInCatalog: ['Duftkerze', 'wolke'] }));
      if (!p.ok) throw new Error('fixture');
      // "DUFTKERZE" is found as the form the card has; the earlier miss "Duftkerze" leaves the list.
      const out = store.addTyped(p.card.id, p.card.version, match([['DUFTKERZE', 'kerze'], ['duftkerze', 'kerze']], { notInCatalog: ['WOLKE', 'wolke', 'regen'] }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.accepted).toEqual([{ input: 'Kerze', catalogForm: 'kerze' }]);
      expect(out.card.notInCatalog).toEqual(['wolke', 'regen']);
      // Two inputs of one form count once, and two spellings of one miss count once.
      expect(out.added).toEqual({ found: 0, missing: 1, alreadyFound: 1, alreadyMissing: 1, dropped: 0 });
    });

    it(`keep at most ${String(CATALOG_TERMS_MAX)} terms not in the catalog, and add the found terms all the same`, () => {
      const first = Array.from({ length: CATALOG_TERMS_MAX - 1 }, (_, i) => `besen${String(i)}`);
      const p = store.propose('t1', SHOP, match([], { notInCatalog: first }));
      if (!p.ok) throw new Error('fixture');
      // One more miss fits; the second is not listed, and the found term joins the card.
      const out = store.addTyped(p.card.id, p.card.version, match([['kerze', 'kerze']], { notInCatalog: ['fenster', 'wolke'] }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.notInCatalog).toHaveLength(CATALOG_TERMS_MAX);
      expect(out.card.notInCatalog.at(-1)).toBe('fenster');
      expect(out.card.accepted.map((t) => t.catalogForm)).toEqual(['kerze']);
      expect(out.added).toEqual({ found: 1, missing: 1, alreadyFound: 0, alreadyMissing: 0, dropped: 1 });
    });

    it('count the misses a full list does not take, once per term, as dropped and not as added', () => {
      const full = Array.from({ length: CATALOG_TERMS_MAX }, (_, i) => `besen${String(i)}`);
      const p = store.propose('t1', SHOP, match([], { notInCatalog: full }));
      if (!p.ok) throw new Error('fixture');
      const out = store.addTyped(p.card.id, p.card.version, match([], { notInCatalog: ['kerze', 'Kerze', 'fenster'] }));
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.notInCatalog).toEqual(full);
      expect(out.added).toEqual({ found: 0, missing: 0, alreadyFound: 0, alreadyMissing: 0, dropped: 2 });
    });

    it(`refuse more than ${String(CATALOG_TERMS_MAX)} catalog forms, and leave the card as it was`, () => {
      const many = Array.from({ length: CATALOG_TERMS_MAX }, (_, i): [string, string] => [`besen${String(i)}`, `besen${String(i)}`]);
      const p = store.propose('t1', SHOP, match(many));
      if (!p.ok) throw new Error('fixture');
      expect(store.addTyped(p.card.id, p.card.version, match([['kerze', 'kerze']]))).toEqual({ ok: false, refusal: 'too_many' });
      expect(store.get(p.card.id)!.version).toBe(p.card.version);
    });
  });

  describe('the decision', () => {
    function proposed(forms: string[]): { id: string; version: number } {
      const p = store.propose('t1', SHOP, match(forms.map((f) => [f, f])));
      if (!p.ok) throw new Error('fixture');
      return { id: p.card.id, version: p.card.version };
    }

    it('takes a subset of the accepted forms, sorted, and checksums exactly the stored forms with the endpoint, location and language', () => {
      const c = proposed(['zeta', 'lampe rot', 'besen']);
      const out = store.decide(c.id, c.version, ['zeta', 'lampe rot'], settings(), SHOWN);
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.state).toBe('decided');
      expect(out.card.decided).toEqual(['lampe rot', 'zeta']);
      expect(out.card.params).toEqual(PARAMS);
      // One form everywhere: the checksum input is the stored form, byte for byte.
      expect(out.card.checksum).toBe(keywordCardChecksum(PARAMS, out.card.decided!));
      expect(out.card.checksum).toBe(keywordCardChecksum(PARAMS, ['lampe rot', 'zeta']));
    });

    it('builds a checksum that changes with the endpoint, the location, the language and every form', () => {
      const base = keywordCardChecksum(PARAMS, ['a', 'b']);
      expect(keywordCardChecksum({ ...PARAMS, endpoint: 'serp_organic' }, ['a', 'b'])).not.toBe(base);
      expect(keywordCardChecksum({ ...PARAMS, locationCode: 2276 }, ['a', 'b'])).not.toBe(base);
      expect(keywordCardChecksum({ ...PARAMS, languageCode: 'en' }, ['a', 'b'])).not.toBe(base);
      expect(keywordCardChecksum(PARAMS, ['a'])).not.toBe(base);
      expect(keywordCardChecksum(PARAMS, ['a', 'c'])).not.toBe(base);
      expect(keywordCardChecksum(PARAMS, ['a b'])).not.toBe(keywordCardChecksum(PARAMS, ['a', 'b']));
    });

    it('refuses an empty selection and a form the card did not accept, and changes nothing', () => {
      const c = proposed(['lampe']);
      expect(store.decide(c.id, c.version, [], settings(), SHOWN)).toEqual({ ok: false, refusal: 'not_accepted' });
      expect(store.decide(c.id, c.version, ['lampe', 'Lampe'], settings(), SHOWN)).toEqual({ ok: false, refusal: 'not_accepted' });
      expect(store.decide(c.id, c.version, ['fenster'], settings(), SHOWN)).toEqual({ ok: false, refusal: 'not_accepted' });
      expect(store.get(c.id)!.state).toBe('proposed');
    });

    it('is refused without settings for keyword searches', () => {
      const c = proposed(['lampe']);
      expect(store.decide(c.id, c.version, ['lampe'], null, SHOWN)).toEqual({ ok: false, refusal: 'settings_missing' });
      expect(store.decide(c.id, c.version, ['lampe'], settings(null), SHOWN)).toEqual({ ok: false, refusal: 'settings_missing' });
      expect(store.get(c.id)!.state).toBe('proposed');
    });

    it('binds only the location and language the owner was shown: none, or any other, is refused', () => {
      const c = proposed(['lampe']);
      for (const shown of [null, { locationCode: 2276, languageCode: 'de' }, { locationCode: 2756, languageCode: 'fr' }, { locationCode: 2756, languageCode: 'DE' }, { locationCode: 2756, languageCode: 'de ' }]) {
        expect(store.decide(c.id, c.version, ['lampe'], settings(), shown), JSON.stringify(shown)).toEqual({ ok: false, refusal: 'settings_changed' });
      }
      expect(store.get(c.id)!.state).toBe('proposed');
      const out = store.decide(c.id, c.version, ['lampe'], settings(), { locationCode: 2756, languageCode: 'de' });
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.params).toEqual(PARAMS);
    });

    it('reads the settings once, so what it compares is what it binds', () => {
      const c = proposed(['lampe']);
      let calls = 0;
      const changing = { params: () => (++calls === 1 ? PARAMS : { ...PARAMS, locationCode: 2276 }) };
      const out = store.decide(c.id, c.version, ['lampe'], changing, SHOWN);
      if (!out.ok) throw new Error(out.refusal);
      expect(calls).toBe(1);
      expect(out.card.params).toEqual(PARAMS);
    });

    it('happens once: a second decision is refused, also with the version it saw', () => {
      const c = proposed(['lampe', 'besen']);
      const first = store.decide(c.id, c.version, ['lampe'], settings(), SHOWN);
      if (!first.ok) throw new Error(first.refusal);
      expect(store.decide(c.id, c.version, ['besen'], settings(), SHOWN)).toEqual({ ok: false, refusal: 'stale' });
      expect(store.decide(c.id, first.card.version, ['besen'], settings(), SHOWN)).toEqual({ ok: false, refusal: 'stale' });
      expect(store.get(c.id)!.decided).toEqual(['lampe']);
    });

    it('answers not_found for a card that is not there', () => {
      expect(store.decide('nope', 0, ['lampe'], settings(), SHOWN)).toEqual({ ok: false, refusal: 'not_found' });
    });
  });

  describe('the one use', () => {
    function decided(): { id: string; checksum: string } {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
      if (!d.ok) throw new Error('fixture');
      return { id: d.card.id, checksum: d.card.checksum! };
    }

    it('consumes a decided card once, with its checksum and someone watching, and records the run', () => {
      const c = decided();
      const out = store.consume(c.id, c.checksum, 'run-1', true);
      if (!out.ok) throw new Error(out.refusal);
      expect(out.card.state).toBe('consumed');
      expect(out.card.consumedBy).toBe('run-1');
      // A second run, a spawned child or a workflow step: the store does not ask who calls.
      expect(store.consume(c.id, c.checksum, 'run-2', true)).toEqual({ ok: false, refusal: 'stale' });
      expect(store.get(c.id)!.consumedBy).toBe('run-1');
    });

    it('is refused with nobody watching, and the card stays decided', () => {
      const c = decided();
      expect(store.consume(c.id, c.checksum, 'run-1', false)).toEqual({ ok: false, refusal: 'owner_absent' });
      expect(store.get(c.id)!.state).toBe('decided');
    });

    it('is refused with another checksum, and the card stays decided', () => {
      const c = decided();
      expect(store.consume(c.id, keywordCardChecksum(PARAMS, ['other']), 'run-1', true)).toEqual({ ok: false, refusal: 'checksum' });
      expect(store.get(c.id)!.state).toBe('decided');
    });

    it('is refused for a card that is only proposed', () => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      expect(store.consume(p.card.id, keywordCardChecksum(PARAMS, ['lampe']), 'run-1', true)).toEqual({ ok: false, refusal: 'stale' });
    });
  });

  describe('a card changed by another connection while it is used', () => {
    for (const [column, value] of [
      ['params_json', JSON.stringify({ ...PARAMS, locationCode: 2276 })], ['decided_json', '["glas"]'],
    ] as const) {
      it(`is not used when ${column} changes, with its version, between the check and the use`, () => {
        const p = store.propose('t1', SHOP, match([['lampe', 'lampe'], ['glas', 'glas']]));
        if (!p.ok) throw new Error('fixture');
        const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
        if (!d.ok) throw new Error('fixture');
        const other = new Database(join(dir, 'engine.db'));
        const read = store.get.bind(store);
        // The check reads the card; a second connection then rewrites it before the use.
        const spy = vi.spyOn(store, 'get').mockImplementationOnce((id: string) => {
          const card = read(id);
          other.prepare(`UPDATE keyword_cards SET ${column} = ?, version = version + 1 WHERE id = ?`).run(value, id);
          return card;
        });
        try {
          expect(store.consume(d.card.id, d.card.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'stale' });
        } finally {
          spy.mockRestore();
          other.close();
        }
        const row = engine.getDb().prepare('SELECT state, consumed_by FROM keyword_cards WHERE id = ?').get(d.card.id) as { state: string; consumed_by: string | null };
        expect(row).toEqual({ state: 'decided', consumed_by: null });
      });
    }

    it('returns the card it checked, with the use recorded', () => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
      if (!d.ok) throw new Error('fixture');
      const out = store.consume(d.card.id, d.card.checksum!, 'run-1', true);
      if (!out.ok) throw new Error('not consumed');
      expect(out.card).toEqual(store.get(d.card.id));
      expect(out.card).toMatchObject({ state: 'consumed', version: d.card.version + 1, consumedBy: 'run-1', decided: ['lampe'], params: PARAMS });
    });
  });

  describe('a damaged card', () => {
    const damage = (id: string, column: string, value: string | null): void => {
      engine.getDb().prepare(`UPDATE keyword_cards SET ${column} = ? WHERE id = ?`).run(value, id);
    };

    for (const [column, value] of [
      ['accepted_json', 'x'], ['accepted_json', '{}'], ['accepted_json', '[{"input":"a"}]'], ['accepted_json', '[1]'],
      ['not_in_catalog_json', 'x'], ['not_in_catalog_json', '[1]'], ['decided_json', 'x'], ['decided_json', '"lampe"'],
    ] as const) {
      it(`with ${column} = ${value} is not there, and leaves the chat's other cards readable`, () => {
        const bad = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
        const good = store.propose('t1', SHOP, match([['glas', 'glas']]));
        if (!bad.ok || !good.ok) throw new Error('fixture');
        damage(bad.card.id, column, value);
        expect(store.get(bad.card.id)).toBeNull();
        expect(store.listForThread('t1').map((c) => c.id)).toEqual([good.card.id]);
        expect(store.addTyped(bad.card.id, bad.card.version, match([['besen', 'besen']]))).toEqual({ ok: false, refusal: 'not_found' });
        expect(store.decide(bad.card.id, bad.card.version, ['lampe'], settings(), SHOWN)).toEqual({ ok: false, refusal: 'not_found' });
      });
    }

    it('is not used once its decided terms cannot be read', () => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
      if (!d.ok) throw new Error('fixture');
      damage(d.card.id, 'decided_json', 'x');
      expect(store.consume(d.card.id, d.card.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'not_found' });
      expect((engine.getDb().prepare('SELECT state FROM keyword_cards WHERE id = ?').get(d.card.id) as { state: string }).state).toBe('decided');
    });

    it('reads damaged settings as none, and the card stays readable', () => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
      if (!d.ok) throw new Error('fixture');
      damage(d.card.id, 'params_json', 'x');
      expect(store.get(d.card.id)).toMatchObject({ state: 'decided', params: null, decided: ['lampe'] });
    });

    for (const [column, value] of [
      ['params_json', 'x'], ['params_json', '{}'], ['params_json', JSON.stringify({ ...PARAMS, locationCode: 2276 })], ['decided_json', '["glas"]'],
    ] as const) {
      it(`is not used once ${column} = ${value} no longer reads back to its checksum, and stays decided`, () => {
        const p = store.propose('t1', SHOP, match([['lampe', 'lampe'], ['glas', 'glas']]));
        if (!p.ok) throw new Error('fixture');
        const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN);
        if (!d.ok) throw new Error('fixture');
        damage(d.card.id, column, value);
        expect(store.consume(d.card.id, d.card.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'checksum' });
        expect(store.get(d.card.id)!.state).toBe('decided');
      });
    }
  });

  describe('the sink', () => {
    const ctx = (connectionId: string | null, threads: string[] = []): ContainedSinkCtx =>
      ({ kind: connectionId === null ? 'chat' : 'api', connectionId, containerIds: { ...NO_CONTAINED_IDS, threads } });
    function card(thread: string, stamp: Stamp): string {
      const p = store.propose(thread, stamp, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      return p.card.id;
    }

    it('is a tx sink on engine.db that reads the chats and runs for a chat its user deletes too', () => {
      expect(keywordCardsSink.name).toBe(KEYWORD_CARDS_SINK);
      expect(keywordCardsSink.target).toEqual({ kind: 'tx', db: 'engine' });
      expect(keywordCardsSink.reads).toEqual(['threads']);
      expect(keywordCardsSink.connectionOnly).toBeUndefined();
    });

    it('takes the cards of a chat its user deletes, and no other chat\'s', () => {
      const mine = card('t1', SHOP);
      const other = card('t2', SHOP);
      const n = engine.getDb().transaction(() => keywordCardsSink.erase(ctx(null, ['t1']), engine.getDb()))();
      expect(n).toBe(1);
      expect(store.get(mine)).toBeNull();
      expect(store.get(other)).not.toBeNull();
    });

    it('takes every card stamped with the erased connection at any host, and every unreadable one, and keeps another connection\'s', () => {
      const atHost = card('t1', SHOP);
      const atOtherHost = card('t2', [{ kind: 'api', connectionId: 'shop-1', host: 'renamed.myshopify.com' }]);
      const both = card('t3', [...SHOP, ...OTHER]);
      const foreign = card('t4', OTHER);
      const unreadable = card('t5', OTHER);
      engine.getDb().prepare('UPDATE keyword_cards SET stamp_json = ? WHERE id = ?').run('not json', unreadable);
      const n = engine.getDb().transaction(() => keywordCardsSink.erase(ctx('shop-1'), engine.getDb()))();
      expect(n).toBe(4);
      for (const id of [atHost, atOtherHost, both, unreadable]) expect(store.get(id), id).toBeNull();
      expect(store.get(foreign)).not.toBeNull();
    });

    it('takes, in a connection\'s erasure, a card of an erased chat whose stamp names no connection of it', () => {
      const id = card('t9', OTHER);
      expect(engine.getDb().transaction(() => keywordCardsSink.erase(ctx('shop-1', ['t9']), engine.getDb()))()).toBe(1);
      expect(store.get(id)).toBeNull();
    });

    it('takes nothing of a connection of another kind with the same id', () => {
      const id = card('t1', SHOP);
      const other: ContainedSinkCtx = { kind: 'mail', connectionId: 'shop-1', containerIds: NO_CONTAINED_IDS };
      expect(engine.getDb().transaction(() => keywordCardsSink.erase(other, engine.getDb()))()).toBe(0);
      expect(store.get(id)).not.toBeNull();
    });
  });

  describe('a fan-out', () => {
    /** A card proposed with `forms` and decided on `selected`, with `fanout` when given. */
    function decidedWith(fanout: KeywordFanout | null, forms: string[] = ['lampe', 'glas'], selected: string[] = ['lampe']): KeywordCard {
      const p = store.propose('t1', SHOP, match(forms.map((f) => [f, f])));
      if (!p.ok) throw new Error('fixture');
      const d = store.decide(p.card.id, p.card.version, selected, settings(), SHOWN, fanout);
      if (!d.ok) throw new Error(d.refusal);
      return d.card;
    }
    /** The same card, used by `run`. */
    function consumedWith(fanout: KeywordFanout | null, run = 'run-1'): KeywordCard {
      const d = decidedWith(fanout);
      const c = store.consume(d.id, d.checksum!, run, true);
      if (!c.ok) throw new Error(c.refusal);
      return c.card;
    }
    const proposedId = (): { id: string; version: number } => {
      const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
      if (!p.ok) throw new Error('fixture');
      return { id: p.card.id, version: p.card.version };
    };
    const column = (id: string, name: string): unknown =>
      (engine.getDb().prepare(`SELECT ${name} AS v FROM keyword_cards WHERE id = ?`).get(id) as { v: unknown }).v;

    describe('the checksum', () => {
      it('without a fan-out equals the sha256 of the first version\'s canonical JSON, and decide stores that hash with no fan-out', () => {
        // The serialization as it was before fan-outs existed, built here by hand.
        const firstVersion = sha256(JSON.stringify(['keyword-card-v1', 'search_volume', 2756, 'de', ['lampe']]));
        expect(keywordCardChecksum(PARAMS, ['lampe'])).toBe(firstVersion);
        expect(keywordCardChecksum(PARAMS, ['lampe'], null)).toBe(firstVersion);
        const d = decidedWith(null);
        expect(d.checksum).toBe(firstVersion);
        expect(d.fanout).toBeNull();
        expect(column(d.id, 'fanout_json')).toBeNull();
      });

      // A literal beside the hash computed above: a change to the first version's serialization
      // that the test's own hand-built JSON would follow still fails here.
      it('equals a fixed hex literal for the first version\'s checksum of a card deciding "lampe"', () => {
        expect(keywordCardChecksum(PARAMS, ['lampe'])).toBe('e4258b15b589dd7328737f2102adc7f829d9c2bc0e5edd5758278c38d8135119');
      });

      it('with a fan-out equals the sha256 of the second tag and the five fan-out fields, differs from the first version, and decide stores it with the fan-out', () => {
        const second = sha256(JSON.stringify(['keyword-card-v2', 'search_volume', 2756, 'de', ['lampe'], ['related_keywords', 2, 3, 10, 'top_volume']]));
        expect(keywordCardChecksum(PARAMS, ['lampe'], FANOUT)).toBe(second);
        expect(second).not.toBe(keywordCardChecksum(PARAMS, ['lampe']));
        const d = decidedWith(FANOUT);
        expect(d.checksum).toBe(second);
        expect(d.fanout).toEqual(FANOUT);
        expect(JSON.parse(String(column(d.id, 'fanout_json')))).toEqual(FANOUT);
      });

      for (const [field, changed] of [
        ['endpoint', { endpoint: 'keyword_suggestions' }], ['rounds', { rounds: 3 }], ['perRound', { perRound: 4 }],
        ['capCents', { capCents: 11 }], ['rule', { rule: 'word_match' }],
      ] as const) {
        it(`changes when the fan-out's ${field} changes`, () => {
          expect(keywordCardChecksum(PARAMS, ['lampe'], { ...FANOUT, ...changed })).not.toBe(keywordCardChecksum(PARAMS, ['lampe'], FANOUT));
        });
      }

      it('stores only the five fan-out fields, so an extra field is neither kept nor hashed', () => {
        const d = decidedWith({ ...FANOUT, extra: 'x' } as unknown as KeywordFanout);
        expect(JSON.parse(String(column(d.id, 'fanout_json')))).toEqual(FANOUT);
        expect(d.checksum).toBe(keywordCardChecksum(PARAMS, ['lampe'], FANOUT));
      });
    });

    describe('the one use', () => {
      it('consumes a card decided with a fan-out, and returns it with the fan-out', () => {
        const c = consumedWith(FANOUT);
        expect(c.state).toBe('consumed');
        expect(c.fanout).toEqual(FANOUT);
      });

      for (const [what, value] of [
        ['a changed cap', JSON.stringify({ ...FANOUT, capCents: 11 })],
        ['a changed rule', JSON.stringify({ ...FANOUT, rule: 'word_match' })],
        ['a removed fan-out', null],
        ['a fan-out of the right shape with other values', JSON.stringify({ ...FANOUT, rounds: KEYWORD_FANOUT_ROUNDS_MAX + 1 })],
      ] as const) {
        it(`is refused as checksum when fanout_json holds ${what}, and the card stays decided`, () => {
          const d = decidedWith(FANOUT);
          engine.getDb().prepare('UPDATE keyword_cards SET fanout_json = ? WHERE id = ?').run(value, d.id);
          expect(store.consume(d.id, d.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'checksum' });
          expect(store.get(d.id)!.state).toBe('decided');
        });
      }

      for (const value of ['x', '{}', '[1]', JSON.stringify({ ...FANOUT, endpoint: 'search_volume' }), JSON.stringify({ ...FANOUT, capCents: '10' })]) {
        it(`is not there when fanout_json = ${value} on a card decided without a fan-out, so it is not used as a plain card`, () => {
          const d = decidedWith(null);
          engine.getDb().prepare('UPDATE keyword_cards SET fanout_json = ? WHERE id = ?').run(value, d.id);
          expect(store.get(d.id)).toBeNull();
          expect(store.consume(d.id, d.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'not_found' });
          expect(column(d.id, 'state')).toBe('decided');
        });
      }

      it('is not there when fanout_json is damaged on a card decided with a fan-out, and is not used', () => {
        const d = decidedWith(FANOUT);
        engine.getDb().prepare('UPDATE keyword_cards SET fanout_json = ? WHERE id = ?').run('x', d.id);
        expect(store.get(d.id)).toBeNull();
        expect(store.consume(d.id, d.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'not_found' });
        expect(column(d.id, 'state')).toBe('decided');
      });

      it('reads back a fan-out whose cap is above today\'s ceiling as it was decided, uses it and records its rounds', () => {
        // As if decided under a price table that allowed more: the read checks the shape, not today's ceiling.
        const d = decidedWith(FANOUT);
        const earlier: KeywordFanout = { ...FANOUT, capCents: fanoutCeilingCents(FANOUT.endpoint, FANOUT.rounds, FANOUT.perRound) * 10 };
        engine.getDb().prepare('UPDATE keyword_cards SET fanout_json = ?, checksum = ? WHERE id = ?')
          .run(JSON.stringify(earlier), keywordCardChecksum(PARAMS, ['lampe'], earlier), d.id);
        const read = store.get(d.id)!;
        expect(read.fanout).toEqual(earlier);
        const c = store.consume(d.id, read.checksum!, 'run-1', true);
        if (!c.ok) throw new Error(c.refusal);
        expect(c.card.fanout).toEqual(earlier);
        expect(store.recordRound(d.id, 'run-1', { endpoint: FANOUT.endpoint, sent: ['lampe'] }).ok).toBe(true);
      });

      it('is refused as checksum when a fan-out is added to a card decided without one, and the card stays decided', () => {
        const d = decidedWith(null);
        engine.getDb().prepare('UPDATE keyword_cards SET fanout_json = ? WHERE id = ?').run(JSON.stringify(FANOUT), d.id);
        expect(store.consume(d.id, d.checksum!, 'run-1', true)).toEqual({ ok: false, refusal: 'checksum' });
        expect(store.get(d.id)!.state).toBe('decided');
      });
    });

    describe('the cap ceiling', () => {
      it('is one task price from the table times the rounds and the tasks per round, rounded up to a cent', () => {
        // A Labs task: its price plus the fixed number of items it asks for, at the item price.
        const labs = DATAFORSEO_ENDPOINTS.related_keywords.price;
        expect(maxDataForSeoTaskUsd('related_keywords', [])).toBeCloseTo(labs.perTaskUsd + DATAFORSEO_ENDPOINTS.related_keywords.fixed['limit']! * labs.perItemUsd, 10);
        expect(maxDataForSeoTaskUsd('related_keywords', [])).toBeCloseTo(0.024, 10);
        // One term per task: 2.4 cents each.
        expect(fanoutCeilingCents('related_keywords', 1, 1)).toBe(3);
        expect(fanoutCeilingCents('keyword_suggestions', 2, 3)).toBe(15);
        expect(fanoutCeilingCents('related_keywords', KEYWORD_FANOUT_ROUNDS_MAX, CATALOG_TERMS_MAX)).toBe(3 * 200 * 24 / 10);
        // A list of up to its most terms per task: one task per round for any count up to that.
        expect(DATAFORSEO_ENDPOINTS.keyword_ideas.seed.kind).toBe('list');
        expect(fanoutCeilingCents('keyword_ideas', 1, 1)).toBe(3);
        expect(fanoutCeilingCents('keyword_ideas', KEYWORD_FANOUT_ROUNDS_MAX, CATALOG_TERMS_MAX)).toBe(8);
      });

      it('rounds a whole number of cents to itself, not to the next cent', () => {
        // 95 tasks at 2.4 cents are 228 cents in decimal, but a hair above it in binary floating point.
        expect(1 * 95 * maxDataForSeoTaskUsd('related_keywords', []) * 100).toBeGreaterThan(228);
        expect(fanoutCeilingCents('related_keywords', 1, 95)).toBe(228);
        expect(fanoutCeilingCents('related_keywords', 1, 50)).toBe(120);
      });
    });

    describe('its bounds', () => {
      const ceiling = fanoutCeilingCents(FANOUT.endpoint, FANOUT.rounds, FANOUT.perRound);
      for (const [what, fanout] of [
        ['rounds 0', { ...FANOUT, rounds: 0 }],
        ['rounds above the most', { ...FANOUT, rounds: KEYWORD_FANOUT_ROUNDS_MAX + 1 }],
        ['rounds not whole', { ...FANOUT, rounds: 1.5 }],
        ['perRound 0', { ...FANOUT, perRound: 0 }],
        ['perRound above the card maximum', { ...FANOUT, perRound: CATALOG_TERMS_MAX + 1 }],
        ['capCents 0', { ...FANOUT, capCents: 0 }],
        ['capCents one above the ceiling', { ...FANOUT, capCents: ceiling + 1 }],
        ['capCents not whole', { ...FANOUT, capCents: 9.5 }],
        ['the search volume endpoint', { ...FANOUT, endpoint: 'search_volume' }],
        ['the SERP endpoint', { ...FANOUT, endpoint: 'serp_organic' }],
        ['an endpoint off the list', { ...FANOUT, endpoint: 'ranked_keywords' }],
        ['an inherited key as endpoint', { ...FANOUT, endpoint: '__proto__' }],
        ['an unknown rule', { ...FANOUT, rule: 'model_pick' }],
      ] as const) {
        it(`refuses ${what} as fanout_invalid, and the card stays proposed`, () => {
          const c = proposedId();
          expect(store.decide(c.id, c.version, ['lampe'], settings(), SHOWN, fanout as unknown as KeywordFanout)).toEqual({ ok: false, refusal: 'fanout_invalid' });
          expect(store.get(c.id)!.state).toBe('proposed');
        });
      }

      it('accepts rounds 1 and the most, perRound 1 and the card maximum, capCents 1 and exactly the ceiling', () => {
        for (const fanout of [
          { ...FANOUT, rounds: 1, capCents: 1 }, { ...FANOUT, rounds: KEYWORD_FANOUT_ROUNDS_MAX, capCents: 1 },
          { ...FANOUT, perRound: 1, capCents: 1 }, { ...FANOUT, perRound: CATALOG_TERMS_MAX },
          { ...FANOUT, capCents: 1 }, { ...FANOUT, capCents: ceiling },
          { ...FANOUT, endpoint: 'keyword_suggestions' as const }, { ...FANOUT, endpoint: 'keyword_ideas' as const, capCents: 1 },
          { ...FANOUT, rule: 'word_match' as const },
        ]) {
          const c = proposedId();
          const out = store.decide(c.id, c.version, ['lampe'], settings(), SHOWN, fanout);
          if (!out.ok) throw new Error(`${JSON.stringify(fanout)}: ${out.refusal}`);
          expect(out.card.fanout, JSON.stringify(fanout)).toEqual(fanout);
        }
      });
    });

    describe('recording a round', () => {
      const round = (sent: string[], endpoint: string = FANOUT.endpoint) =>
        ({ endpoint, sent }) as Parameters<KeywordCardStore['recordRound']>[2];
      const offer = (id: string, forms: string[]): void => {
        if (!store.addCandidates(id, 'run-1', forms).ok) throw new Error('fixture');
      };
      /** The first round, of the decided form only: candidates can come back only after it. */
      const firstRound = (id: string, endpoint: string = FANOUT.endpoint): void => {
        if (!store.recordRound(id, 'run-1', round(['lampe'], endpoint)).ok) throw new Error('fixture');
      };
      /** One task of a Labs endpoint, from the price table: 2.4 cents. */
      const TASK_USD = maxDataForSeoTaskUsd('related_keywords', []);

      it('keeps each round the run that used the card sent, in order, with the worst case computed from the price table', () => {
        const c = consumedWith(FANOUT);
        const first = store.recordRound(c.id, 'run-1', round(['lampe']));
        if (!first.ok) throw new Error(first.refusal);
        offer(c.id, ['stehlampe', 'lampen']);
        const second = store.recordRound(c.id, 'run-1', round(['stehlampe', 'lampen']));
        if (!second.ok) throw new Error(second.refusal);
        const rounds = store.get(c.id)!.sentRounds;
        expect(rounds.map((r) => ({ endpoint: r.endpoint, sent: r.sent }))).toEqual([
          { endpoint: 'related_keywords', sent: ['lampe'] },
          { endpoint: 'related_keywords', sent: ['stehlampe', 'lampen'] },
        ]);
        expect(rounds[0]!.maxUsd).toBeCloseTo(TASK_USD, 10);
        expect(rounds[1]!.maxUsd).toBeCloseTo(2 * TASK_USD, 10);
      });

      it('records the worst case from the price table, not one the caller passes', () => {
        const c = consumedWith(FANOUT);
        expect(store.recordRound(c.id, 'run-1', { endpoint: FANOUT.endpoint, sent: ['lampe'], maxUsd: 0 } as Parameters<KeywordCardStore['recordRound']>[2]).ok).toBe(true);
        expect(store.get(c.id)!.sentRounds[0]!.maxUsd).toBeCloseTo(TASK_USD, 10);
      });

      it('prices a round of an endpoint that takes a list as one task per list', () => {
        const d = decidedWith({ endpoint: 'keyword_ideas', rounds: 2, perRound: 3, capCents: 5, rule: 'top_volume' });
        if (!store.consume(d.id, d.checksum!, 'run-1', true).ok) throw new Error('fixture');
        firstRound(d.id, 'keyword_ideas');
        offer(d.id, ['stehlampe', 'lampen']);
        expect(store.recordRound(d.id, 'run-1', round(['lampe', 'stehlampe', 'lampen'], 'keyword_ideas')).ok).toBe(true);
        expect(store.get(d.id)!.sentRounds[1]!.maxUsd).toBeCloseTo(TASK_USD, 10);
      });

      it('is refused as stale for another run and for a card not yet used, and records nothing', () => {
        const c = consumedWith(FANOUT);
        expect(store.recordRound(c.id, 'run-2', round(['lampe']))).toEqual({ ok: false, refusal: 'stale' });
        const d = decidedWith(FANOUT);
        expect(store.recordRound(d.id, 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'stale' });
        expect(store.get(c.id)!.sentRounds).toEqual([]);
        expect(store.get(d.id)!.sentRounds).toEqual([]);
      });

      it('is refused as fanout_invalid on a used card without a fan-out, and records nothing', () => {
        const c = consumedWith(null);
        expect(store.recordRound(c.id, 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(column(c.id, 'rounds_json')).toBeNull();
      });

      it('answers not_found for a card that is not there', () => {
        expect(store.recordRound('nope', 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'not_found' });
      });

      it('is refused as stale by the write itself when the row names another run than the card read for the check, and records nothing', () => {
        const c = consumedWith(FANOUT);
        const read = store.get.bind(store);
        // The check is handed a card that claims the other run; only the row still names run-1.
        const spy = vi.spyOn(store, 'get').mockImplementationOnce((id: string) => {
          const card = read(id);
          return card === null ? null : { ...card, consumedBy: 'run-2' };
        });
        try {
          expect(store.recordRound(c.id, 'run-2', round(['lampe']))).toEqual({ ok: false, refusal: 'stale' });
        } finally {
          spy.mockRestore();
        }
        expect(store.get(c.id)!.sentRounds).toEqual([]);
      });

      it('is refused as stale when another connection changes the card between the check and the write, and keeps that change', () => {
        const c = consumedWith(FANOUT);
        const other = new Database(join(dir, 'engine.db'));
        const read = store.get.bind(store);
        const spy = vi.spyOn(store, 'get').mockImplementationOnce((id: string) => {
          const card = read(id);
          other.prepare('UPDATE keyword_cards SET candidates_json = ?, version = version + 1 WHERE id = ?').run('["stehlampe"]', id);
          return card;
        });
        try {
          expect(store.recordRound(c.id, 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'stale' });
        } finally {
          spy.mockRestore();
          other.close();
        }
        expect(store.get(c.id)).toMatchObject({ sentRounds: [], candidates: ['stehlampe'] });
      });

      it('takes exactly as many rounds as were decided, and refuses the next one within the cap', () => {
        const c = consumedWith(FANOUT);
        for (let i = 0; i < FANOUT.rounds; i++) expect(store.recordRound(c.id, 'run-1', round(['lampe'])).ok, String(i)).toBe(true);
        // A third round of one term would cost 7.2 cents in all, within the cap of 10: only the round count refuses it.
        expect(store.recordRound(c.id, 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.get(c.id)!.sentRounds).toHaveLength(FANOUT.rounds);
      });

      it('takes exactly the decided terms per round, and refuses one more', () => {
        const c = consumedWith(FANOUT);
        firstRound(c.id);
        offer(c.id, ['a', 'b', 'c', 'd']);
        expect(store.recordRound(c.id, 'run-1', round(['a', 'b', 'c', 'd']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.recordRound(c.id, 'run-1', round(['a', 'b', 'c'])).ok).toBe(true);
      });

      it('refuses a round that would carry the total past the cap, records nothing of it, and takes a smaller one', () => {
        const d = decidedWith({ ...FANOUT, capCents: 9 });
        if (!store.consume(d.id, d.checksum!, 'run-1', true).ok) throw new Error('fixture');
        firstRound(d.id);
        offer(d.id, ['a', 'b', 'c']);
        // 2.4 cents, then 7.2 more would be 9.6 against a cap of 9; 4.8 more is 7.2.
        expect(store.recordRound(d.id, 'run-1', round(['a', 'b', 'c']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.get(d.id)!.sentRounds).toHaveLength(1);
        expect(store.recordRound(d.id, 'run-1', round(['a', 'b'])).ok).toBe(true);
      });

      it('takes a round that brings the total exactly to the cap, and refuses any round after it', () => {
        const d = decidedWith({ ...FANOUT, rounds: 3, perRound: 5, capCents: 12 });
        if (!store.consume(d.id, d.checksum!, 'run-1', true).ok) throw new Error('fixture');
        firstRound(d.id);
        offer(d.id, ['a', 'b', 'c', 'd']);
        // One task, then four more, at 2.4 cents are exactly 12; a third round is still allowed by the count.
        expect(store.recordRound(d.id, 'run-1', round(['a', 'b', 'c', 'd'])).ok).toBe(true);
        expect(store.recordRound(d.id, 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
      });

      it('refuses a round that sends the same form twice as fanout_invalid, and records nothing', () => {
        const c = consumedWith(FANOUT);
        expect(store.recordRound(c.id, 'run-1', round(['lampe', 'lampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.get(c.id)!.sentRounds).toEqual([]);
      });

      it('refuses a form that is neither a decided form nor a candidate of this card as fanout_invalid, and records nothing', () => {
        const c = consumedWith(FANOUT);
        // `glas` was accepted but not chosen; `stehlampe` is not a candidate yet.
        expect(store.recordRound(c.id, 'run-1', round(['glas']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.recordRound(c.id, 'run-1', round(['lampe', 'stehlampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.get(c.id)!.sentRounds).toEqual([]);
        firstRound(c.id);
        offer(c.id, ['stehlampe']);
        expect(store.recordRound(c.id, 'run-1', round(['lampe', 'stehlampe'])).ok).toBe(true);
      });

      it('refuses a candidate in the first round as fanout_invalid, even one the card holds, and records nothing', () => {
        const c = consumedWith(FANOUT);
        // Written past the store: the store itself takes no candidate before a round.
        engine.getDb().prepare('UPDATE keyword_cards SET candidates_json = ?, version = version + 1 WHERE id = ?').run('["stehlampe"]', c.id);
        expect(store.recordRound(c.id, 'run-1', round(['stehlampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.recordRound(c.id, 'run-1', round(['lampe', 'stehlampe']))).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(store.get(c.id)!.sentRounds).toEqual([]);
      });

      it('refuses to record a round or add candidates as checksum when the stored fan-out no longer matches the decision, and writes nothing', () => {
        const c = consumedWith(FANOUT);
        firstRound(c.id);
        const before = store.get(c.id)!;
        engine.getDb().prepare('UPDATE keyword_cards SET fanout_json = ? WHERE id = ?').run(JSON.stringify({ ...FANOUT, capCents: 1000 }), c.id);
        expect(store.recordRound(c.id, 'run-1', round(['lampe']))).toEqual({ ok: false, refusal: 'checksum' });
        expect(store.addCandidates(c.id, 'run-1', ['stehlampe'])).toEqual({ ok: false, refusal: 'checksum' });
        expect(store.get(c.id)).toMatchObject({ sentRounds: before.sentRounds, candidates: [] });
      });

      for (const [what, r] of [
        ['no terms', round([])],
        ['a form the catalog match does not build', round(['Lampe'])],
        ['an empty form', round([''])],
        ['another endpoint than decided', round(['lampe'], 'keyword_ideas')],
      ] as const) {
        it(`refuses a round with ${what} as fanout_invalid, and records nothing`, () => {
          const c = consumedWith(FANOUT);
          expect(store.recordRound(c.id, 'run-1', r)).toEqual({ ok: false, refusal: 'fanout_invalid' });
          expect(store.get(c.id)!.sentRounds).toEqual([]);
        });
      }
    });

    describe('adding candidates', () => {
      /** A used card that has recorded its first round, so candidates may come back. */
      const usedOnce = (): KeywordCard => {
        const c = consumedWith(FANOUT);
        if (!store.recordRound(c.id, 'run-1', { endpoint: FANOUT.endpoint, sent: ['lampe'] }).ok) throw new Error('fixture');
        return c;
      };

      it('keeps built forms the run that used the card offers, in the order offered', () => {
        const c = usedOnce();
        const out = store.addCandidates(c.id, 'run-1', ['stehlampe', 'lampenschirm']);
        if (!out.ok) throw new Error(out.refusal);
        expect(out.card.candidates).toEqual(['stehlampe', 'lampenschirm']);
        expect(store.get(c.id)!.candidates).toEqual(['stehlampe', 'lampenschirm']);
      });

      it('is refused as stale for another run, also with nothing new to add, and for a card not yet used, and keeps nothing', () => {
        const c = consumedWith(FANOUT);
        expect(store.addCandidates(c.id, 'run-2', ['stehlampe'])).toEqual({ ok: false, refusal: 'stale' });
        // Also when it offers nothing new, so there would be nothing to write.
        expect(store.addCandidates(c.id, 'run-2', [])).toEqual({ ok: false, refusal: 'stale' });
        const d = decidedWith(FANOUT);
        expect(store.addCandidates(d.id, 'run-1', ['stehlampe'])).toEqual({ ok: false, refusal: 'stale' });
        expect(store.get(c.id)!.candidates).toEqual([]);
        expect(store.get(d.id)!.candidates).toEqual([]);
      });

      it('is refused as fanout_invalid on a used card without a fan-out, and keeps nothing', () => {
        const c = consumedWith(null);
        expect(store.addCandidates(c.id, 'run-1', ['stehlampe'])).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(column(c.id, 'candidates_json')).toBeNull();
      });

      it('is refused as fanout_invalid before the run has recorded a round, and keeps nothing', () => {
        const c = consumedWith(FANOUT);
        expect(store.addCandidates(c.id, 'run-1', ['stehlampe'])).toEqual({ ok: false, refusal: 'fanout_invalid' });
        expect(column(c.id, 'candidates_json')).toBeNull();
      });

      it('drops a decided form, a duplicate in one call and across calls, and a form the catalog match does not build', () => {
        const c = usedOnce();
        // `lampe` is the decided form; `glas` was accepted but not chosen, so it may come back.
        expect(store.addCandidates(c.id, 'run-1', ['lampe', 'stehlampe', 'stehlampe', 'Stehlampe', 'steh\u200Blampe', '', 'glas']).ok).toBe(true);
        expect(store.addCandidates(c.id, 'run-1', ['stehlampe', 'lampenschirm']).ok).toBe(true);
        expect(store.get(c.id)!.candidates).toEqual(['stehlampe', 'glas', 'lampenschirm']);
      });

      it('holds at most the card maximum, the first ones offered, and takes no more once full', () => {
        const c = usedOnce();
        const offered = Array.from({ length: CATALOG_TERMS_MAX + 5 }, (_, i) => `k${String(i)}`);
        expect(store.addCandidates(c.id, 'run-1', offered).ok).toBe(true);
        expect(store.get(c.id)!.candidates).toEqual(offered.slice(0, CATALOG_TERMS_MAX));
        const before = store.get(c.id)!.version;
        expect(store.addCandidates(c.id, 'run-1', ['more']).ok).toBe(true);
        expect(store.get(c.id)!.candidates).toHaveLength(CATALOG_TERMS_MAX);
        expect(store.get(c.id)!.candidates).not.toContain('more');
        expect(store.get(c.id)!.version).toBe(before);
      });
    });

    describe('a damaged record of the run', () => {
      for (const [col, value] of [['rounds_json', 'x'], ['rounds_json', '[{"endpoint":"search_volume","sent":[],"maxUsd":0}]'], ['rounds_json', '[{"endpoint":"related_keywords","sent":[1],"maxUsd":0}]'], ['candidates_json', 'x'], ['candidates_json', '[1]']] as const) {
        it(`with ${col} = ${value} is not there, and leaves the chat's other cards readable`, () => {
          const bad = consumedWith(FANOUT);
          const good = store.propose('t1', SHOP, match([['besen', 'besen']]));
          if (!good.ok) throw new Error('fixture');
          engine.getDb().prepare(`UPDATE keyword_cards SET ${col} = ? WHERE id = ?`).run(value, bad.id);
          expect(store.get(bad.id)).toBeNull();
          expect(store.listForThread('t1').map((x) => x.id)).toContain(good.card.id);
          expect(store.listForThread('t1').map((x) => x.id)).not.toContain(bad.id);
        });
      }
    });

    describe('the sink', () => {
      function withRun(thread: string, stamp: Stamp): string {
        const p = store.propose(thread, stamp, match([['lampe', 'lampe']]));
        if (!p.ok) throw new Error('fixture');
        const d = store.decide(p.card.id, p.card.version, ['lampe'], settings(), SHOWN, FANOUT);
        if (!d.ok) throw new Error('fixture');
        if (!store.consume(d.card.id, d.card.checksum!, 'run-1', true).ok) throw new Error('fixture');
        if (!store.recordRound(d.card.id, 'run-1', { endpoint: FANOUT.endpoint, sent: ['lampe'] }).ok) throw new Error('fixture');
        if (!store.addCandidates(d.card.id, 'run-1', ['stehlampe']).ok) throw new Error('fixture');
        return d.card.id;
      }
      const rowCount = (id: string): number => (engine.getDb().prepare('SELECT COUNT(*) AS n FROM keyword_cards WHERE id = ?').get(id) as { n: number }).n;

      it('takes a card with rounds and candidates in the erasure of its store connection', () => {
        const id = withRun('t1', SHOP);
        expect(store.get(id)!.candidates).toEqual(['stehlampe']);
        const n = engine.getDb().transaction(() => keywordCardsSink.erase({ kind: 'api', connectionId: 'shop-1', containerIds: NO_CONTAINED_IDS }, engine.getDb()))();
        expect(n).toBe(1);
        expect(rowCount(id)).toBe(0);
      });

      it('takes a card with rounds and candidates when its user deletes the chat', () => {
        const id = withRun('t1', SHOP);
        expect(store.get(id)!.sentRounds).toHaveLength(1);
        const n = engine.getDb().transaction(() => keywordCardsSink.erase({ kind: 'chat', connectionId: null, containerIds: { ...NO_CONTAINED_IDS, threads: ['t1'] } }, engine.getDb()))();
        expect(n).toBe(1);
        expect(rowCount(id)).toBe(0);
      });
    });

    it('migrates a card decided before the fan-out columns: the columns come empty, and the card is used with its first checksum', () => {
      const d = decidedWith(null);
      const path = join(dir, 'engine.db');
      engine.close();
      const raw = new Database(path);
      raw.exec(`ALTER TABLE keyword_cards DROP COLUMN candidates_json; ALTER TABLE keyword_cards DROP COLUMN rounds_json; ALTER TABLE keyword_cards DROP COLUMN fanout_json;
        ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; DELETE FROM schema_version WHERE version >= 105;`);
      raw.close();
      engine = new EngineDb(path);
      store = new KeywordCardStore(engine.getDb());
      const columns = (engine.getDb().prepare(`SELECT name, type FROM pragma_table_info('keyword_cards') WHERE name IN ('fanout_json', 'rounds_json', 'candidates_json') ORDER BY name`).all());
      expect(columns).toEqual([{ name: 'candidates_json', type: 'TEXT' }, { name: 'fanout_json', type: 'TEXT' }, { name: 'rounds_json', type: 'TEXT' }]);
      expect(engine.getDb().prepare('SELECT fanout_json, rounds_json, candidates_json FROM keyword_cards WHERE id = ?').get(d.id)).toEqual({ fanout_json: null, rounds_json: null, candidates_json: null });
      expect(store.get(d.id)).toMatchObject({ fanout: null, sentRounds: [], candidates: [] });
      expect(store.consume(d.id, d.checksum!, 'run-1', true).ok).toBe(true);
    });
  });

  it('is emptied by the owner\'s erasure of everything', () => {
    const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
    if (!p.ok) throw new Error('fixture');
    engine.deleteAllData();
    expect((engine.getDb().prepare('SELECT COUNT(*) AS n FROM keyword_cards').get() as { n: number }).n).toBe(0);
  });
});
