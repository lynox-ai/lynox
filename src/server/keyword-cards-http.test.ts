import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import { keywordCardChecksum, type KeywordCardParams, type KeywordFanout } from '../core/keyword-cards.js';
import type { Stamp } from '../core/containment.js';
import type { CatalogMatch } from '../core/shop-catalog-terms.js';
import { KEYWORD_TYPED_PARTLY_TEXT, KEYWORD_TYPED_REFUSALS, TypedTermsCheck, TYPED_CHECKS_PER_WINDOW } from './keyword-card-typed.js';

/**
 * The catalog read the typed-terms route calls, counted and, where a test sets `instead`, answered
 * by the test: the read itself (funnel, policy, trail, match) is the proposal's and is tested there.
 */
const catalogRead = vi.hoisted(() => ({
  calls: [] as unknown[][],
  instead: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock('../tools/builtin/catalog-read.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tools/builtin/catalog-read.js')>();
  return {
    ...real,
    readCatalogTerms: (...args: Parameters<typeof real.readCatalogTerms>) => {
      catalogRead.calls.push(args);
      return catalogRead.instead !== null ? catalogRead.instead(...args) as ReturnType<typeof real.readCatalogTerms> : real.readCatalogTerms(...args);
    },
  };
});

/**
 * The keyword card routes, on a real engine through the real dispatcher: the cards of a chat are
 * read as the chat is (`readsThread`), and only the owner decides one (`ownerOnly`), once.
 */
describe('the keyword card routes (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const IDA = 'mandate:ida@example.invalid';
  const SHOP: Stamp = [{ kind: 'api', connectionId: 'shop-acme', host: 'acme.myshopify.com' }];
  const PARAMS: KeywordCardParams = { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de' };
  /** What the owner was shown: the settings as set. */
  const SHOWN = { locationCode: PARAMS.locationCode, languageCode: PARAMS.languageCode };
  /** A fan-out within its bounds: two rounds of three terms cost at most 15 cents. */
  const FANOUT: KeywordFanout = { endpoint: 'related_keywords', rounds: 2, perRound: 3, capCents: 10, rule: 'top_volume' };
  type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };
  let api: LynoxHTTPApi;
  let dir: string;
  let base: string;
  let ownerCookie: string;
  let mandateCookie: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
  const engine = (): Engine => (api as unknown as Inner).engine;
  const cards = () => engine().getKeywordCardStore()!;

  const ask = async (method: string, path: string, cookie: string, body?: unknown): Promise<Response> => {
    (api as unknown as Inner).rateCounts.clear();
    return fetch(`${base}${path}`, {
      method,
      headers: { cookie: `lynox_session=${cookie}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  const propose = (thread: string, forms: string[]): { id: string; version: number } => {
    const out = cards().propose(thread, SHOP, { accepted: forms.map((f) => ({ input: f.toUpperCase(), catalogForm: f })), notInCatalog: ['nope'], truncated: null, nothingPublic: false });
    if (!out.ok) throw new Error('fixture');
    return { id: out.card.id, version: out.card.version };
  };
  const withSettings = <T>(fn: () => Promise<T>): Promise<T> => {
    const spy = vi.spyOn(engine(), 'getKeywordCardSettings').mockReturnValue({ params: () => PARAMS });
    return fn().finally(() => spy.mockRestore());
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-keyword-cards-http-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    // A mandate is let in only on the durable memory tools (660a-2), as on the fleet.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as Inner).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-CARDS',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    ownerCookie = o;
    const threads = engine().getThreadStore()!;
    const containment = engine().getToolContext().containment!;
    // The owner's shop chat and the mandate's own, both contained for the shop.
    threads.createThread('shop-owner', { title: 'a', created_by: 'owner' });
    threads.createThread('shop-ida', { title: 'b', created_by: IDA });
    containment.contain({ kind: 'thread', id: 'shop-owner' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    containment.contain({ kind: 'thread', id: 'shop-ida' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  describe('reading the cards of a chat', () => {
    it('shows the owner the card\'s terms and state, and never its stamp, checksum or the run that used it', async () => {
      const c = propose('shop-owner', ['lampe rot']);
      const res = await ask('GET', '/api/threads/shop-owner/keyword-cards', ownerCookie);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      const body = JSON.parse(text) as { cards: Array<Record<string, unknown>> };
      const card = body.cards.find((x) => x['id'] === c.id)!;
      expect(card).toMatchObject({ state: 'proposed', version: 0, accepted: [{ input: 'LAMPE ROT', term: 'lampe rot' }], notInCatalog: ['nope'], decided: null });
      expect(Object.keys(card).sort()).toEqual(['accepted', 'candidates', 'consumedAt', 'createdAt', 'decided', 'decidedAt', 'fanout', 'id', 'notInCatalog', 'nothingPublic', 'sentRounds', 'state', 'truncatedProducts', 'version']);
      expect(card).toMatchObject({ fanout: null, sentRounds: [], candidates: [] });
      for (const hidden of ['shop-acme', 'acme.myshopify.com', 'stamp', 'checksum', 'consumedBy', 'threadId']) expect(text, hidden).not.toContain(hidden);
    });

    it('shows the owner the fan-out, the terms each round sent and the candidates of a used card, and never the run or the worst case', async () => {
      const c = propose('shop-owner', ['lampe', 'glas']);
      const d = cards().decide(c.id, c.version, ['lampe'], { params: () => PARAMS }, SHOWN, FANOUT);
      if (!d.ok) throw new Error(d.refusal);
      if (!cards().consume(c.id, d.card.checksum!, 'run-fanout-7', true).ok) throw new Error('fixture');
      if (!cards().recordRound(c.id, 'run-fanout-7', { endpoint: 'related_keywords', sent: ['lampe'] }).ok) throw new Error('fixture');
      if (!cards().addCandidates(c.id, 'run-fanout-7', ['stehlampe']).ok) throw new Error('fixture');
      const res = await ask('GET', '/api/threads/shop-owner/keyword-cards', ownerCookie);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      const card = (JSON.parse(text) as { cards: Array<Record<string, unknown>> }).cards.find((x) => x['id'] === c.id)!;
      expect(card).toMatchObject({ state: 'consumed', fanout: FANOUT, sentRounds: [{ endpoint: 'related_keywords', sent: ['lampe'] }], candidates: ['stehlampe'] });
      for (const hidden of ['run-fanout-7', 'maxUsd', 'checksum']) expect(text, hidden).not.toContain(hidden);
    });

    it('lets a mandate read the cards of the contained chat it started, and not those of the owner\'s', async () => {
      propose('shop-ida', ['besen']);
      const own = await ask('GET', '/api/threads/shop-ida/keyword-cards', mandateCookie);
      expect(own.status).toBe(200);
      expect(await own.text()).toContain('besen');
      const foreign = await ask('GET', '/api/threads/shop-owner/keyword-cards', mandateCookie);
      const text = await foreign.text();
      expect(foreign.status, text).not.toBe(200);
      expect(text).not.toContain('lampe rot');
    });

    it('shows a mandate no fan-out, no sent rounds and no candidates of a card in the chat it started, while the owner sees all three', async () => {
      const out = cards().propose('shop-ida', SHOP, { accepted: [{ input: 'Besen', catalogForm: 'besen' }], notInCatalog: [], truncated: null, nothingPublic: false });
      if (!out.ok) throw new Error('fixture');
      const id = out.card.id;
      const d = cards().decide(id, out.card.version, ['besen'], { params: () => PARAMS }, SHOWN, FANOUT);
      if (!d.ok) throw new Error(d.refusal);
      if (!cards().consume(id, d.card.checksum!, 'run-ida', true).ok) throw new Error('fixture');
      if (!cards().recordRound(id, 'run-ida', { endpoint: 'related_keywords', sent: ['besen'] }).ok) throw new Error('fixture');
      if (!cards().addCandidates(id, 'run-ida', ['kehrbesen']).ok) throw new Error('fixture');

      const asMandate = await ask('GET', '/api/threads/shop-ida/keyword-cards', mandateCookie);
      const mandateText = await asMandate.text();
      expect(asMandate.status, mandateText).toBe(200);
      const seen = (JSON.parse(mandateText) as { cards: Array<Record<string, unknown>> }).cards.find((x) => x['id'] === id)!;
      expect(seen).toMatchObject({ state: 'consumed', decided: ['besen'] });
      for (const key of ['fanout', 'sentRounds', 'candidates']) expect(Object.keys(seen), key).not.toContain(key);
      for (const hidden of ['kehrbesen', 'related_keywords', 'capCents']) expect(mandateText, hidden).not.toContain(hidden);

      const asOwner = await ask('GET', '/api/threads/shop-ida/keyword-cards', ownerCookie);
      const ownerText = await asOwner.text();
      expect(asOwner.status, ownerText).toBe(200);
      const shown = (JSON.parse(ownerText) as { cards: Array<Record<string, unknown>> }).cards.find((x) => x['id'] === id)!;
      expect(shown).toMatchObject({ fanout: FANOUT, sentRounds: [{ endpoint: 'related_keywords', sent: ['besen'] }], candidates: ['kehrbesen'] });
    });
  });

  describe('deciding a card', () => {
    it('is refused without keyword settings, and the card stays proposed', async () => {
      const c = propose('shop-owner', ['lampe']);
      const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: SHOWN });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code?: string }).code).toBe('settings_missing');
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('decides for the owner, once: the same click again is refused', async () => {
      const c = propose('shop-owner', ['lampe', 'besen']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: SHOWN });
        const text = await res.text();
        expect(res.status, text).toBe(200);
        expect(JSON.parse(text)).toMatchObject({ card: { state: 'decided', decided: ['lampe'] } });
        expect(text).not.toContain('checksum');
        const again = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['besen'], shown: SHOWN });
        expect(again.status).toBe(409);
        expect(((await again.json()) as { code?: string }).code).toBe('stale');
      });
      expect(cards().get(c.id)!.decided).toEqual(['lampe']);
    });

    it('lets two decisions racing on one version through only once', async () => {
      const c = propose('shop-owner', ['lampe', 'besen']);
      await withSettings(async () => {
        const [a, b] = await Promise.all([
          ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: SHOWN }),
          ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['besen'], shown: SHOWN }),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
      });
      expect(cards().get(c.id)!.state).toBe('decided');
    });

    it('is the owner\'s alone: a mandate is refused also in the chat it started, with settings, and the card stays proposed', async () => {
      const c = propose('shop-ida', ['besen']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-ida/keyword-cards/${c.id}/decide`, mandateCookie, { version: c.version, selected: ['besen'], shown: SHOWN });
        const text = await res.text();
        expect(res.status, text).toBe(403);
        expect(text).toContain('approve a keyword list');
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('answers a card of another chat as one that is not there, and decides nothing', async () => {
      const c = propose('shop-ida', ['besen']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['besen'], shown: SHOWN });
        expect(res.status).toBe(404);
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('refuses a body without a version or with a selection that is not a list of terms', async () => {
      const c = propose('shop-owner', ['lampe']);
      for (const body of [{ selected: ['lampe'] }, { version: '0', selected: ['lampe'] }, { version: 0, selected: 'lampe' }, { version: 0, selected: [1] }, { version: 0.5, selected: ['lampe'] }]) {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(((await res.json()) as { code?: string }).code, JSON.stringify(body)).toBe('bad_request');
      }
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('binds only what the owner was shown: other values, or none, are refused and the card stays proposed', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        for (const shown of [undefined, { locationCode: 2276, languageCode: 'de' }, { locationCode: 2756, languageCode: 'fr' }, { locationCode: 2756, languageCode: 'DE' }]) {
          const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], ...(shown === undefined ? {} : { shown }) });
          expect(res.status, JSON.stringify(shown)).toBe(409);
          expect(((await res.json()) as { code?: string }).code, JSON.stringify(shown)).toBe('settings_changed');
        }
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('refuses "shown" that is not a location number and a language', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        for (const shown of [null, 'x', { locationCode: '2756', languageCode: 'de' }, { locationCode: 2756.5, languageCode: 'de' }, { locationCode: 2756 }]) {
          const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown });
          expect(res.status, JSON.stringify(shown)).toBe(400);
          expect(((await res.json()) as { code?: string }).code, JSON.stringify(shown)).toBe('bad_request');
        }
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('refuses a term the card did not accept', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['nope'], shown: SHOWN });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code?: string }).code).toBe('not_accepted');
      });
    });
  });

  describe('deciding a card with a fan-out', () => {
    const decide = (id: string, version: number, fanout: unknown): Promise<Response> =>
      ask('POST', `/api/threads/shop-owner/keyword-cards/${id}/decide`, ownerCookie, { version, selected: ['lampe'], shown: SHOWN, fanout });

    it('decides for the owner with the fan-out bound in the checksum, and shows the fan-out on the card', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        const res = await decide(c.id, c.version, FANOUT);
        const text = await res.text();
        expect(res.status, text).toBe(200);
        expect(JSON.parse(text)).toMatchObject({ card: { state: 'decided', decided: ['lampe'], fanout: FANOUT } });
      });
      const stored = cards().get(c.id)!;
      expect(stored.fanout).toEqual(FANOUT);
      expect(stored.checksum).toBe(keywordCardChecksum(PARAMS, ['lampe'], FANOUT));
      expect(stored.checksum).not.toBe(keywordCardChecksum(PARAMS, ['lampe']));
    });

    it('decides without a fan-out exactly as before: no fan-out stored and the first checksum', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: SHOWN });
        expect(res.status).toBe(200);
      });
      expect(cards().get(c.id)).toMatchObject({ fanout: null, checksum: keywordCardChecksum(PARAMS, ['lampe']) });
    });

    it('refuses a fan-out that is not an object of the five typed fields as bad_request, and the card stays proposed', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        for (const fanout of [
          null, 'x', [], { ...FANOUT, rounds: '2' }, { ...FANOUT, perRound: 1.5 }, { ...FANOUT, capCents: null },
          { ...FANOUT, endpoint: 5 }, { ...FANOUT, rule: ['top_volume'] }, { endpoint: FANOUT.endpoint, rounds: 2, perRound: 3, capCents: 10 },
        ]) {
          const res = await decide(c.id, c.version, fanout);
          expect(res.status, JSON.stringify(fanout)).toBe(400);
          expect(((await res.json()) as { code?: string }).code, JSON.stringify(fanout)).toBe('bad_request');
        }
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('refuses a fan-out outside its bounds as fanout_invalid with 400, and the card stays proposed', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        for (const fanout of [
          { ...FANOUT, rounds: 4 }, { ...FANOUT, perRound: 0 }, { ...FANOUT, capCents: 16 },
          { ...FANOUT, endpoint: 'search_volume' }, { ...FANOUT, endpoint: 'serp_organic' }, { ...FANOUT, rule: 'model_pick' },
        ]) {
          const res = await decide(c.id, c.version, fanout);
          expect(res.status, JSON.stringify(fanout)).toBe(400);
          expect(((await res.json()) as { code?: string }).code, JSON.stringify(fanout)).toBe('fanout_invalid');
        }
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });
  });

  describe('the keyword settings', () => {
    const put = (body: unknown) => ask('PUT', '/api/config', ownerCookie, body);
    const read = async (cookie: string) => { const res = await ask('GET', '/api/keyword-settings', cookie); return { status: res.status, body: (await res.json()) as { settings?: unknown } }; };

    it('are read by the owner only, null until set', async () => {
      expect(await read(ownerCookie)).toEqual({ status: 200, body: { settings: null } });
      expect((await read(mandateCookie)).status).toBe(403);
      expect(engine().getKeywordCardSettings()).toBeNull();
    });

    it('are set by the owner through the config, read back, and bind a decision', async () => {
      const res = await put({ keyword_settings: { location_code: 2040, language_code: 'it' } });
      expect(res.status, await res.text()).toBe(200);
      expect(await read(ownerCookie)).toEqual({ status: 200, body: { settings: { locationCode: 2040, languageCode: 'it' } } });
      expect(engine().getKeywordCardSettings()!.params()).toEqual({ endpoint: 'search_volume', locationCode: 2040, languageCode: 'it' });
      const c = propose('shop-owner', ['lampe']);
      const stale = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: { locationCode: 2756, languageCode: 'de' } });
      expect(((await stale.json()) as { code?: string }).code).toBe('settings_changed');
      const ok = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: { locationCode: 2040, languageCode: 'it' } });
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(cards().get(c.id)!.params).toEqual({ endpoint: 'search_volume', locationCode: 2040, languageCode: 'it' });
    });

    it('refuse a country or language outside the lists, and keep what was set', async () => {
      const set = await put({ keyword_settings: { location_code: 2528, language_code: 'nl' } });
      expect(set.status, await set.text()).toBe(200);
      const before = await read(ownerCookie);
      expect(before).toEqual({ status: 200, body: { settings: { locationCode: 2528, languageCode: 'nl' } } });
      for (const ks of [{ location_code: 2208, language_code: 'de' }, { location_code: 2756, language_code: 'pt' }, { location_code: 2756, language_code: 'DE' }, { location_code: 2756.0001, language_code: 'de' }, { location_code: 2756, language_code: 'de', endpoint: 'serp_organic' }, { location_code: 2756 }]) {
        const res = await put({ keyword_settings: ks });
        expect(res.status, JSON.stringify(ks)).toBe(400);
      }
      expect(await read(ownerCookie)).toEqual(before);
    });

    it('are set by the owner of a managed instance too, and refused there outside the lists', async () => {
      process.env['LYNOX_BILLING_TIER'] = 'managed';
      try {
        const ok = await put({ keyword_settings: { location_code: 2250, language_code: 'fr' } });
        expect(ok.status, await ok.text()).toBe(200);
        expect(await read(ownerCookie)).toEqual({ status: 200, body: { settings: { locationCode: 2250, languageCode: 'fr' } } });
        const off = await put({ keyword_settings: { location_code: 2208, language_code: 'fr' } });
        expect(off.status).toBe(400);
        expect(await read(ownerCookie)).toEqual({ status: 200, body: { settings: { locationCode: 2250, languageCode: 'fr' } } });
      } finally {
        delete process.env['LYNOX_BILLING_TIER'];
      }
    });

    it('count as not set when the stored value is off the lists, the rest still loads, the value saves back unchanged and a change off the lists is refused', async () => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ display_name: 'Probe', keyword_settings: { location_code: 2208, language_code: 'pt' } }));
      reloadConfig();
      await engine().reloadUserConfig();
      expect(engine().getUserConfig().display_name).toBe('Probe');
      expect(engine().getKeywordCardSettings()).toBeNull();
      expect(await read(ownerCookie)).toEqual({ status: 200, body: { settings: null } });
      const c = propose('shop-owner', ['lampe']);
      const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'], shown: { locationCode: 2208, languageCode: 'pt' } });
      expect(((await res.json()) as { code?: string }).code).toBe('settings_missing');
      // Saved back unchanged with another field, the stored value does not block the save.
      const again = await put({ display_name: 'Probe 2', keyword_settings: { location_code: 2208, language_code: 'pt' } });
      expect(again.status, await again.text()).toBe(200);
      expect(engine().getUserConfig().display_name).toBe('Probe 2');
      expect(engine().getUserConfig().keyword_settings).toEqual({ location_code: 2208, language_code: 'pt' });
      expect(engine().getKeywordCardSettings()).toBeNull();
      // The same value with its keys in the other order is still unchanged.
      const reordered = await put({ display_name: 'Probe 3', keyword_settings: { language_code: 'pt', location_code: 2208 } });
      expect(reordered.status, await reordered.text()).toBe(200);
      expect(engine().getUserConfig().display_name).toBe('Probe 3');
      // Changed to another value off the lists, or given a third key, it is refused and the stored value stays.
      const changed = await put({ keyword_settings: { location_code: 2208, language_code: 'it' } });
      expect(changed.status).toBe(400);
      const extra = await put({ keyword_settings: { location_code: 2208, language_code: 'pt', x: 1 } });
      expect(extra.status).toBe(400);
      expect(engine().getUserConfig().keyword_settings).toEqual({ location_code: 2208, language_code: 'pt' });
    });

    it('are not written by a mandate', async () => {
      const before = await read(ownerCookie);
      const res = await ask('PUT', '/api/config', mandateCookie, { keyword_settings: { location_code: 2756, language_code: 'de' } });
      expect(res.status).toBe(403);
      expect(await read(ownerCookie)).toEqual(before);
    });
  });

  describe('typed terms on a card (owner only, through the catalog read)', () => {
    const KERZE: Stamp = [{ kind: 'api', connectionId: 'shop-kerze', host: 'kerze-laden.myshopify.com' }];
    const OTHER = { kind: 'api', connectionId: 'shop-fenster' } as const;
    type Shell = ReturnType<Engine['getToolContext']>['shellIsolation'];
    let shellBefore: Shell;
    let n = 0;
    let clock = 0;
    const threads = () => engine().getThreadStore()!;
    const containment = () => engine().getToolContext().containment!;
    /** A new chat contained for the store, with a proposed card on it. */
    const chatWithCard = (createdBy = 'owner', stamp: Stamp = KERZE, containedFor: Stamp = stamp): { thread: string; id: string; version: number } => {
      const thread = `typed-${String(++n)}`;
      threads().createThread(thread, { title: 't', created_by: createdBy });
      for (const c of containedFor) containment().contain({ kind: 'thread', id: thread }, { kind: c.kind, connectionId: c.connectionId }, c.host);
      const out = cards().propose(thread, stamp, { accepted: [{ input: 'Besen', catalogForm: 'besen' }], notInCatalog: ['regenschirm'], truncated: null, nothingPublic: false });
      if (!out.ok) throw new Error('fixture');
      return { thread, id: out.card.id, version: out.card.version };
    };
    const found = (accepted: Array<[string, string]>, notInCatalog: string[]): CatalogMatch =>
      ({ accepted: accepted.map(([input, catalogForm]) => ({ input, catalogForm })), notInCatalog, truncated: null, nothingPublic: false });
    const typed = (c: { thread: string; id: string }, body: unknown, cookie = ownerCookie): Promise<Response> =>
      ask('POST', `/api/threads/${c.thread}/keyword-cards/${c.id}/typed`, cookie, body);
    /** The card as stored, minus nothing: compared whole before and after a refusal. */
    const stored = (id: string) => cards().get(id);

    /** The check as the server built it, with the clock it was given. */
    let built: TypedTermsCheck;
    beforeAll(() => {
      built = (api as unknown as { typedTerms: TypedTermsCheck }).typedTerms;
      const ctx = engine().getToolContext();
      shellBefore = ctx.shellIsolation;
      ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
    });
    afterAll(() => { engine().getToolContext().shellIsolation = shellBefore; });
    beforeEach(() => {
      catalogRead.calls = [];
      catalogRead.instead = async () => ({ ok: true, match: found([['Kerze', 'kerze']], ['wolke']) });
      // Each test starts with an empty window of checks, on a clock the test moves.
      clock = 0;
      (api as unknown as { typedTerms: TypedTermsCheck }).typedTerms = new TypedTermsCheck(() => clock);
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it('has a status and a text for each refusal; the web UI words the same codes', () => {
      expect(Object.keys(KEYWORD_TYPED_REFUSALS).sort()).toEqual(['aborted', 'bad_request', 'busy', 'chat_deleted', 'connection_refused', 'connection_scopes', 'erasing', 'host_unknown', 'no_isolation', 'not_found', 'not_one_connection', 'rate_limited', 'read_failed', 'stale', 'store_changed', 'store_unavailable', 'terms_invalid', 'timeout', 'too_many', 'unavailable']);
    });

    it('adds the found terms in their catalog form and lists the rest as not in the catalog read', async () => {
      const c = chatWithCard();
      catalogRead.instead = async () => ({ ok: true, match: found([['KERZE', 'kerze'], ['Fenster rahmen', 'fenster-rahmen']], ['wolke', 'Wolke']) });
      const res = await typed(c, { version: c.version, terms: ['KERZE', 'Fenster rahmen', 'wolke', 'Wolke'] });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      const body = JSON.parse(text) as { card: Record<string, unknown>; typed: Record<string, unknown> };
      expect(body.card).toMatchObject({
        id: c.id, state: 'proposed', version: c.version + 1,
        accepted: [{ input: 'Besen', term: 'besen' }, { input: 'Fenster rahmen', term: 'fenster-rahmen' }, { input: 'KERZE', term: 'kerze' }],
        notInCatalog: ['regenschirm', 'wolke'],
      });
      expect(body.typed).toEqual({ found: [{ input: 'KERZE', term: 'kerze' }, { input: 'Fenster rahmen', term: 'fenster-rahmen' }], notInCatalog: ['wolke', 'Wolke'] });
      // What this check added: two new catalog forms, and "wolke" once.
      expect((body as Record<string, unknown>)['added']).toEqual({ found: 2, missing: 1, alreadyFound: 0, alreadyMissing: 0, dropped: 0 });
      // One read: for the person on the route, in the card's chat, of exactly the card's connection.
      expect(catalogRead.calls).toHaveLength(1);
      const [reader, , connection, threadId, terms] = catalogRead.calls[0]! as [Record<string, unknown>, unknown, unknown, string, string[]];
      expect(reader).toMatchObject({ principal: { kind: 'owner' }, currentThreadId: c.thread, currentRunId: undefined });
      expect(connection).toEqual(KERZE[0]);
      expect(threadId).toBe(c.thread);
      expect(terms).toEqual(['KERZE', 'Fenster rahmen', 'wolke', 'Wolke']);
      for (const hidden of ['shop-kerze', 'kerze-laden']) expect(text, hidden).not.toContain(hidden);
    });

    it('is the owner\'s alone: a mandate is refused, also in the chat it started, and nothing is read', async () => {
      for (const c of [chatWithCard(IDA), chatWithCard()]) {
        const before = stored(c.id);
        const res = await typed(c, { version: c.version, terms: ['kerze'] }, mandateCookie);
        const text = await res.text();
        expect(res.status, text).toBe(403);
        expect(text).toContain('add terms to a keyword list');
        expect(stored(c.id)).toEqual(before);
      }
      expect(catalogRead.calls).toHaveLength(0);
    });

    it('refuses a decided card, a stale version and a card of another chat, and reads nothing', async () => {
      const decided = chatWithCard();
      const d = cards().decide(decided.id, decided.version, ['besen'], { params: () => PARAMS }, SHOWN);
      if (!d.ok) throw new Error(d.refusal);
      const r1 = await typed(decided, { version: d.card.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      expect((await r1.json() as { code: string }).code).toBe('stale');
      const c = chatWithCard();
      const r2 = await typed(c, { version: c.version + 1, terms: ['kerze'] });
      expect(r2.status).toBe(409);
      expect((await r2.json() as { code: string }).code).toBe('stale');
      const other = chatWithCard();
      const r3 = await typed({ thread: other.thread, id: c.id }, { version: c.version, terms: ['kerze'] });
      expect(r3.status).toBe(404);
      expect(catalogRead.calls).toHaveLength(0);
      expect(stored(c.id)!.version).toBe(c.version);
    });

    it('refuses a body without a version or terms, and terms the proposal would refuse, and reads nothing', async () => {
      const c = chatWithCard();
      const bad = await typed(c, { terms: ['kerze'] });
      expect(bad.status).toBe(400);
      expect((await bad.json() as { code: string }).code).toBe('bad_request');
      const cases: Array<[unknown[], string]> = [
        [[], 'Type at least one search term.'],
        [Array.from({ length: 201 }, (_, i) => `kerze${String(i)}`), 'Check at most 200 search terms at once.'],
        [['x'.repeat(201)], 'A search term is at most 200 characters long.'],
        [['ker\u200bze'], 'A search term holds a control or invisible character. Type it again without it.'],
        [['--', '!!'], 'No search term holds a letter or digit.'],
      ];
      for (const [terms, message] of cases) {
        const res = await typed(c, { version: c.version, terms });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'terms_invalid', error: message });
      }
      expect(catalogRead.calls).toHaveLength(0);
    });

    it('refuses on an instance whose shell does not run apart from lynox, and reads nothing', async () => {
      const c = chatWithCard();
      const ctx = engine().getToolContext();
      const sidecar = ctx.shellIsolation;
      ctx.shellIsolation = shellBefore.kind === 'sidecar' ? ({ kind: 'local' } as never) : shellBefore;
      try {
        const res = await typed(c, { version: c.version, terms: ['kerze'] });
        expect(res.status).toBe(409);
        expect((await res.json() as { code: string }).code).toBe('no_isolation');
      } finally {
        ctx.shellIsolation = sidecar;
      }
      expect(catalogRead.calls).toHaveLength(0);
    });

    it('refuses a card not stamped with exactly one connection, or a chat that reads another one too, and reads nothing', async () => {
      const two = chatWithCard('owner', [...KERZE, { ...OTHER, host: 'fenster-laden.myshopify.com' }]);
      const r1 = await typed(two, { version: two.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      expect((await r1.json() as { code: string }).code).toBe('not_one_connection');
      // The card names two connections, the chat reads only one of them (the first in the stamp's
      // order): still not one.
      const fenster: Stamp = [{ ...OTHER, host: 'fenster-laden.myshopify.com' }];
      const wider = chatWithCard('owner', [...KERZE, ...fenster], fenster);
      const r3 = await typed(wider, { version: wider.version, terms: ['kerze'] });
      expect(r3.status).toBe(409);
      expect((await r3.json() as { code: string }).code).toBe('not_one_connection');
      const mixed = chatWithCard();
      containment().contain({ kind: 'thread', id: mixed.thread }, OTHER, 'fenster-laden.myshopify.com');
      const r2 = await typed(mixed, { version: mixed.version, terms: ['kerze'] });
      expect(r2.status).toBe(409);
      expect((await r2.json() as { code: string }).code).toBe('not_one_connection');
      expect(catalogRead.calls).toHaveLength(0);
    });

    it('refuses while the connection is being erased, before the read and after it, and leaves the card as it was', async () => {
      const c = chatWithCard();
      const before = stored(c.id);
      const erasing = vi.spyOn(containment(), 'erasing').mockReturnValue(true);
      const r1 = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      expect((await r1.json() as { code: string }).code).toBe('erasing');
      expect(catalogRead.calls).toHaveLength(0);
      erasing.mockReturnValue(false);
      // The erasure starts while the catalog is read.
      catalogRead.instead = async () => { erasing.mockReturnValue(true); return { ok: true, match: found([['kerze', 'kerze']], []) }; };
      const r2 = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(r2.status).toBe(409);
      // After the read: neither the card nor the message says that nothing was read.
      expect(await r2.json()).toMatchObject({ code: 'erasing', partly: true, error: KEYWORD_TYPED_PARTLY_TEXT.erasing });
      expect(catalogRead.calls).toHaveLength(1);
      expect(stored(c.id)).toEqual(before);
    });

    it('says a refusal before the read without "partly", so the card may say nothing was read', async () => {
      const c = chatWithCard();
      vi.spyOn(containment(), 'erasing').mockReturnValue(true);
      const body = await (await typed(c, { version: c.version, terms: ['kerze'] })).json() as Record<string, unknown>;
      expect(body['code']).toBe('erasing');
      expect(body['error']).toBe(KEYWORD_TYPED_REFUSALS.erasing[1]);
      expect('partly' in body).toBe(false);
    });

    it('answers an erasure the read found as erasing, with "partly" only when a page was read before it', async () => {
      const c = chatWithCard();
      const before = stored(c.id);
      catalogRead.instead = async () => ({ ok: false, refusal: 'connection_erasing' });
      const r1 = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      const b1 = await r1.json() as Record<string, unknown>;
      expect(b1['code']).toBe('erasing');
      expect('partly' in b1).toBe(false);
      catalogRead.instead = async () => ({ ok: false, refusal: 'connection_erasing', partly: true });
      expect(await (await typed(c, { version: c.version, terms: ['kerze'] })).json()).toMatchObject({ code: 'erasing', partly: true });
      expect(stored(c.id)).toEqual(before);
    });

    it('names the scopes a connection holds beyond the list, or none where it records none, and adds nothing', async () => {
      const c = chatWithCard();
      const before = stored(c.id);
      catalogRead.instead = async () => ({ ok: false, refusal: 'connection_scopes', beyond: { named: ['read_orders', 'read_customers'], others: false } });
      const r1 = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      const b1 = await r1.json() as Record<string, unknown>;
      expect(b1).toMatchObject({ code: 'connection_scopes', scopes: { named: ['read_orders', 'read_customers'], others: false } });
      expect('partly' in b1).toBe(false);
      catalogRead.instead = async () => ({ ok: false, refusal: 'connection_scopes', beyond: null, partly: true });
      expect(b1['error']).toBe(KEYWORD_TYPED_REFUSALS.connection_scopes[1]);
      expect(await (await typed(c, { version: c.version, terms: ['kerze'] })).json()).toMatchObject({ code: 'connection_scopes', scopes: null, partly: true, error: KEYWORD_TYPED_PARTLY_TEXT.connection_scopes });
      expect(stored(c.id)).toEqual(before);
    });

    it('says a self-hosted instance by its own code, not as a refusal connecting again would fix', async () => {
      const c = chatWithCard();
      catalogRead.instead = async () => ({ ok: false, refusal: 'store_unavailable' });
      const res = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(res.status).toBe(409);
      expect((await res.json() as { code: string }).code).toBe('store_unavailable');
    });

    it('refuses for a deleted chat, before the read and after it, and adds nothing', async () => {
      const gone = chatWithCard();
      threads().deleteThread(gone.thread);
      const r1 = await typed(gone, { version: gone.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      expect((await r1.json() as { code: string }).code).toBe('chat_deleted');
      expect(catalogRead.calls).toHaveLength(0);
      const c = chatWithCard();
      const before = stored(c.id);
      catalogRead.instead = async () => { threads().deleteThread(c.thread); return { ok: true, match: found([['kerze', 'kerze']], []) }; };
      const r2 = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(r2.status).toBe(409);
      expect((await r2.json() as { code: string }).code).toBe('chat_deleted');
      expect(stored(c.id)).toEqual(before);
    });

    it('adds nothing when the chat reads another store too once the catalog was read', async () => {
      const c = chatWithCard();
      const before = stored(c.id);
      catalogRead.instead = async () => {
        containment().contain({ kind: 'thread', id: c.thread }, OTHER, 'fenster-laden.myshopify.com');
        return { ok: true, match: found([['kerze', 'kerze']], []) };
      };
      const res = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(res.status).toBe(409);
      expect((await res.json() as { code: string }).code).toBe('store_changed');
      expect(stored(c.id)).toEqual(before);
    });

    it('words a failed read by its cause and adds nothing', async () => {
      const c = chatWithCard();
      catalogRead.instead = async () => ({ ok: false, refusal: 'connection_refused' });
      const res = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(res.status).toBe(502);
      expect((await res.json() as { code: string }).code).toBe('connection_refused');
      expect(stored(c.id)!.version).toBe(c.version);
    });

    it('refuses a second check of the same card while the first one reads, and lets the first through', async () => {
      const c = chatWithCard();
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      catalogRead.instead = async () => { await gate; return { ok: true, match: found([['kerze', 'kerze']], []) }; };
      const first = typed(c, { version: c.version, terms: ['kerze'] });
      // Wait until the first check is reading.
      for (let i = 0; i < 200 && catalogRead.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      expect(catalogRead.calls).toHaveLength(1);
      const second = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(second.status).toBe(429);
      expect((await second.json() as { code: string }).code).toBe('busy');
      open();
      const done = await first;
      expect(done.status, await done.text()).toBe(200);
      expect(catalogRead.calls).toHaveLength(1);
    });

    it(`refuses more than ${String(TYPED_CHECKS_PER_WINDOW)} checks in a minute, without reading`, async () => {
      catalogRead.instead = async () => ({ ok: false, refusal: 'read_failed' });
      const c = chatWithCard();
      for (let i = 0; i < TYPED_CHECKS_PER_WINDOW; i++) expect((await typed(c, { version: c.version, terms: ['kerze'] })).status).toBe(502);
      const res = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(res.status).toBe(429);
      expect((await res.json() as { code: string }).code).toBe('rate_limited');
      expect(catalogRead.calls).toHaveLength(TYPED_CHECKS_PER_WINDOW);
      // A minute later on the server's clock, the next check reads again.
      clock += 60_000;
      expect((await typed(c, { version: c.version, terms: ['kerze'] })).status).toBe(502);
      expect(catalogRead.calls).toHaveLength(TYPED_CHECKS_PER_WINDOW + 1);
    });

    it('counts its window on the server\'s own rate clock, as the server builds it', async () => {
      const inner = api as unknown as { typedTerms: TypedTermsCheck; rateNow: () => number };
      const rateNow = inner.rateNow;
      let now = 5_000_000;
      inner.typedTerms = built;
      inner.rateNow = () => now;
      try {
        catalogRead.instead = async () => ({ ok: false, refusal: 'read_failed' });
        const c = chatWithCard();
        for (let i = 0; i < TYPED_CHECKS_PER_WINDOW; i++) expect((await typed(c, { version: c.version, terms: ['kerze'] })).status).toBe(502);
        expect((await typed(c, { version: c.version, terms: ['kerze'] })).status).toBe(429);
        // Only the server's rate clock moves, not the wall clock: the window ends all the same.
        now += 60_000;
        expect((await typed(c, { version: c.version, terms: ['kerze'] })).status).toBe(502);
      } finally {
        inner.rateNow = rateNow;
      }
    });

    it('answers stale when the card is approved or changed while the catalog is read, and adds nothing', async () => {
      const c = chatWithCard();
      catalogRead.instead = async () => {
        const d = cards().decide(c.id, c.version, ['besen'], { params: () => PARAMS }, SHOWN);
        if (!d.ok) throw new Error(d.refusal);
        return { ok: true, match: found([['kerze', 'kerze']], ['wolke']) };
      };
      const r1 = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(r1.status).toBe(409);
      expect((await r1.json() as { code: string }).code).toBe('stale');
      expect(stored(c.id)!.accepted.map((t) => t.catalogForm)).toEqual(['besen']);
      const other = chatWithCard();
      catalogRead.instead = async () => {
        // Another check of the same card got there first.
        if (!cards().addTyped(other.id, other.version, found([], ['regen'])).ok) throw new Error('fixture');
        return { ok: true, match: found([['kerze', 'kerze']], []) };
      };
      const r2 = await typed(other, { version: other.version, terms: ['kerze'] });
      expect(r2.status).toBe(409);
      expect((await r2.json() as { code: string }).code).toBe('stale');
      expect(stored(other.id)!.accepted.map((t) => t.catalogForm)).toEqual(['besen']);
    });

    it('answers too_many when the found terms would take the card past its limit, and adds nothing', async () => {
      const c = chatWithCard();
      const full = Array.from({ length: 200 }, (_, i): [string, string] => [`besen${String(i)}`, `besen${String(i)}`]);
      catalogRead.instead = async () => ({ ok: true, match: found(full, []) });
      const res = await typed(c, { version: c.version, terms: ['kerze'] });
      expect(res.status).toBe(400);
      expect((await res.json() as { code: string }).code).toBe('too_many');
      expect(stored(c.id)!.version).toBe(c.version);
    });
  });
});
