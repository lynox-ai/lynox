import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import type { KeywordCardParams } from '../core/keyword-cards.js';
import type { Stamp } from '../core/containment.js';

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
      expect(Object.keys(card).sort()).toEqual(['accepted', 'consumedAt', 'createdAt', 'decided', 'decidedAt', 'id', 'notInCatalog', 'nothingPublic', 'state', 'truncatedProducts', 'version']);
      for (const hidden of ['shop-acme', 'acme.myshopify.com', 'stamp', 'checksum', 'consumedBy', 'threadId']) expect(text, hidden).not.toContain(hidden);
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
  });

  describe('deciding a card', () => {
    it('is refused without keyword settings, and the card stays proposed', async () => {
      const c = propose('shop-owner', ['lampe']);
      const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'] });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code?: string }).code).toBe('settings_missing');
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('decides for the owner, once: the same click again is refused', async () => {
      const c = propose('shop-owner', ['lampe', 'besen']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'] });
        const text = await res.text();
        expect(res.status, text).toBe(200);
        expect(JSON.parse(text)).toMatchObject({ card: { state: 'decided', decided: ['lampe'] } });
        expect(text).not.toContain('checksum');
        const again = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['besen'] });
        expect(again.status).toBe(409);
        expect(((await again.json()) as { code?: string }).code).toBe('stale');
      });
      expect(cards().get(c.id)!.decided).toEqual(['lampe']);
    });

    it('lets two decisions racing on one version through only once', async () => {
      const c = propose('shop-owner', ['lampe', 'besen']);
      await withSettings(async () => {
        const [a, b] = await Promise.all([
          ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['lampe'] }),
          ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['besen'] }),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
      });
      expect(cards().get(c.id)!.state).toBe('decided');
    });

    it('is the owner\'s alone: a mandate is refused also in the chat it started, with settings, and the card stays proposed', async () => {
      const c = propose('shop-ida', ['besen']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-ida/keyword-cards/${c.id}/decide`, mandateCookie, { version: c.version, selected: ['besen'] });
        const text = await res.text();
        expect(res.status, text).toBe(403);
        expect(text).toContain('approve a keyword list');
      });
      expect(cards().get(c.id)!.state).toBe('proposed');
    });

    it('answers a card of another chat as one that is not there, and decides nothing', async () => {
      const c = propose('shop-ida', ['besen']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['besen'] });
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

    it('refuses a term the card did not accept', async () => {
      const c = propose('shop-owner', ['lampe']);
      await withSettings(async () => {
        const res = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['nope'] });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code?: string }).code).toBe('not_accepted');
      });
    });
  });

  describe('PUT /api/keyword-settings', () => {
    const OK = { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de' };

    it('refuses a mandate and stores nothing', async () => {
      const res = await ask('PUT', '/api/keyword-settings', mandateCookie, OK);
      expect(res.status).toBe(403);
      expect(engine().getKeywordSettingsStore()!.get()).toBeNull();
    });

    it('stores the owner\'s settings, reads an empty or absent domain as none, and binds the next decision to them', async () => {
      for (const ownDomain of [undefined, null, '']) {
        const res = await ask('PUT', '/api/keyword-settings', ownerCookie, ownDomain === undefined ? OK : { ...OK, ownDomain });
        expect(res.status, String(ownDomain)).toBe(200);
        expect(((await res.json()) as { settings: { ownDomain: unknown } }).settings.ownDomain, String(ownDomain)).toBeNull();
      }
      const res = await ask('PUT', '/api/keyword-settings', ownerCookie, { ...OK, ownDomain: 'shop.example.ch' });
      expect(((await res.json()) as { settings: unknown }).settings).toMatchObject({ ...OK, ownDomain: 'shop.example.ch' });
      expect(engine().getKeywordCardSettings()!.params()).toEqual(OK);
      const c = propose('shop-owner', ['vase']);
      const decided = await ask('POST', `/api/threads/shop-owner/keyword-cards/${c.id}/decide`, ownerCookie, { version: c.version, selected: ['vase'] });
      expect(decided.status).toBe(200);
      expect(cards().get(c.id)!.params).toEqual(OK);
    });

    it('refuses each field that does not fit, with its own code, and keeps what was stored', async () => {
      await ask('PUT', '/api/keyword-settings', ownerCookie, { ...OK, ownDomain: 'shop.example.ch' });
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ ...OK, endpoint: 'backlinks' }, 'endpoint'],
        [{ ...OK, endpoint: undefined }, 'endpoint'],
        [{ ...OK, locationCode: '2756' }, 'location'],
        [{ ...OK, locationCode: 0 }, 'location'],
        [{ ...OK, languageCode: 'DE' }, 'language'],
        [{ ...OK, ownDomain: 'https://shop.example.ch' }, 'domain'],
        [{ ...OK, ownDomain: 42 }, 'domain'],
      ];
      for (const [body, code] of cases) {
        const res = await ask('PUT', '/api/keyword-settings', ownerCookie, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(((await res.json()) as { code?: string }).code, JSON.stringify(body)).toBe(code);
      }
      expect(engine().getKeywordSettingsStore()!.get()).toMatchObject({ ...OK, ownDomain: 'shop.example.ch' });
    });

    it('answers without engine.db that the settings are not available', async () => {
      const spy = vi.spyOn(engine(), 'getKeywordSettingsStore').mockReturnValue(null);
      try {
        const res = await ask('PUT', '/api/keyword-settings', ownerCookie, OK);
        expect(res.status).toBe(503);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
