import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { KeywordCardStore, keywordCardChecksum, keywordCardsSink, KEYWORD_CARDS_SINK, type KeywordCardParams } from './keyword-cards.js';
import { buildCatalogForm, CATALOG_TERMS_MAX, type CatalogMatch } from './shop-catalog-terms.js';
import { NO_CONTAINED_IDS, type ContainedSinkCtx } from './contained-sinks.js';
import type { Stamp } from './containment.js';

const SHOP: Stamp = [{ kind: 'api', connectionId: 'shop-1', host: 'acme.myshopify.com' }];
const OTHER: Stamp = [{ kind: 'api', connectionId: 'shop-2', host: 'other.myshopify.com' }];
const PARAMS: KeywordCardParams = { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de' };
const settings = (p: KeywordCardParams | null = PARAMS) => ({ params: () => p });
/** What the owner was shown: the settings as set. */
const SHOWN = { locationCode: PARAMS.locationCode, languageCode: PARAMS.languageCode };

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

  it('is emptied by the owner\'s erasure of everything', () => {
    const p = store.propose('t1', SHOP, match([['lampe', 'lampe']]));
    if (!p.ok) throw new Error('fixture');
    engine.deleteAllData();
    expect((engine.getDb().prepare('SELECT COUNT(*) AS n FROM keyword_cards').get() as { n: number }).n).toBe(0);
  });
});
