/**
 * Every sequence of one to three steps a store connection's id can go through, from three
 * starting points (nothing stored; a connection an older engine made for shop A before it
 * recorded the shop; one it made on no store host), with a non-store profile beside it. The
 * steps: a save that names no shop, a save naming shop A or B, a connect callback for A or B, a
 * restart with its boot backfill, the engine's own revocation and refresh saves, a removal, and
 * chats starting or ceasing to hold a store's data, or the read of that failing, for every id. After every step the
 * binding invariant holds, whatever came before.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiStore, SHOP_HOST_UNKNOWN, namedShopHosts, type ApiProfile } from './api-store.js';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { presetStoreHost } from './oauth-presets.js';

const X = 'shop-x';
const A = 'acme.myshopify.com';
const B = 'beta.myshopify.com';

function shopProfile(shop: string): ApiProfile {
  return {
    id: X, name: 'Store', base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
  } as ApiProfile;
}
/** A profile under the same id that names no shop: another base, and a parameter that derives no host. */
function noShop(): ApiProfile {
  return {
    ...shopProfile('acme'), base_url: 'https://proxy.example/v1',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: '-' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: ['proxy.example'], accepted_at: '2026-10-18T00:00:00.000Z' },
  } as ApiProfile;
}
const NEIGHBOUR: ApiProfile = { id: 'crm', name: 'CRM', base_url: 'https://api.crm.example', description: 'crm', auth: { type: 'bearer', vault_keys: ['CRM_KEY'] } } as ApiProfile;

type Start = 'nothing stored' | 'legacy connection to A' | 'legacy connection on no store host';
const STARTS: readonly Start[] = ['nothing stored', 'legacy connection to A', 'legacy connection on no store host'];
type Step = 'save none' | 'save A' | 'save B' | 'callback A' | 'callback B' | 'restart' | 'revoke' | 'refresh' | 'remove'
  | 'data held' | 'data erased' | 'data read fails';
const STEPS: readonly Step[] = ['save none', 'save A', 'save B', 'callback A', 'callback B', 'restart', 'revoke', 'refresh', 'remove', 'data held', 'data erased', 'data read fails'];

function sequences(): Step[][] {
  const out: Step[][] = [];
  const grow = (prefix: Step[]): void => {
    if (prefix.length > 0) out.push(prefix);
    if (prefix.length === 3) return;
    for (const s of STEPS) grow([...prefix, s]);
  };
  grow([]);
  return out;
}

const root = mkdtempSync(join(tmpdir(), 'lynox-shop-binding-'));
const db = new EngineDb(join(root, 'engine.db'), '');
const cs = new ConnectionStore(db);
afterAll(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

type Data = 'none' | 'held' | 'read fails';

/** One id's world on engine.db, from its starting point, and the store a boot made of it. */
class World {
  data: Data = 'none';
  store: ApiStore;
  constructor(start: Start) {
    db.getDb().prepare('DELETE FROM connections').run();
    const writer = new ApiStore();
    writer.setConnectionStore(cs);
    expect(writer.save(NEIGHBOUR).ok).toBe(true);
    if (start !== 'nothing stored') {
      expect(writer.save(start === 'legacy connection to A' ? shopProfile('acme') : noShop()).ok).toBe(true);
      // As an older engine left it: a connect callback's grant, with no shop recorded.
      const cfg = JSON.parse(this.row(X)!) as ApiProfile;
      db.getDb().prepare('UPDATE connections SET config_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...cfg, oauth_grant: { origin: 'callback', state: 'connected' } }), X);
    }
    this.store = this.boot();
  }
  boot(): ApiStore {
    const store = new ApiStore();
    store.loadFromConnections(cs);
    store.setConnectionStore(cs);
    // Answers for every id, the profile beside the store's included.
    store.setContainedNames(() => {
      if (this.data === 'read fails') throw new Error('history.db is busy');
      return this.data === 'held';
    });
    store.backfillBoundShops();
    return store;
  }
  row(id: string): string | null {
    const r = db.getDb().prepare('SELECT config_json FROM connections WHERE id = ?').get(id) as { config_json: string } | undefined;
    return r?.config_json ?? null;
  }
  /** The connect callback as the route runs it: the profile still naming the signed shop, the
   *  binding asked before the token is stored, then the save that records the shop. */
  callback(shop: string): boolean {
    const current = this.store.get(X);
    if (current === undefined) return false;
    if (presetStoreHost(current) !== shop) return false;
    if (!this.store.shopBinding(X, current, 'callback', shop).ok) return false;
    const next: ApiProfile = { ...current, oauth_grant: { ...current.oauth_grant, origin: 'callback', state: 'connected' } };
    return this.store.save(next, undefined, { boundShopHost: shop, newConsent: true }).ok;
  }
  run(step: Step): boolean {
    switch (step) {
      case 'save none': return this.store.save(noShop()).ok;
      case 'save A': return this.store.save(shopProfile('acme')).ok;
      case 'save B': return this.store.save(shopProfile('beta')).ok;
      case 'callback A': return this.callback(A);
      case 'callback B': return this.callback(B);
      case 'restart': this.store = this.boot(); return true;
      case 'revoke': {
        if (this.store.get(X) === undefined) return false;
        try { this.store.markRevokedWithRecord(X, 'fp-refused', new Date(0), true); return true; } catch { return false; }
      }
      case 'refresh': {
        // The save a refresh makes after its vault write: the stored profile, a new expiry.
        const p = this.store.get(X);
        if (p === undefined || p.auth?.oauth === undefined) return false;
        return this.store.save({ ...p, auth: { ...p.auth, oauth: { ...p.auth.oauth, token_expires_at: 1 } }, oauth_grant: { ...p.oauth_grant, refresh_expires_at: 2 } }).ok;
      }
      case 'remove': return this.store.remove(X, undefined, { record: 'closing' });
      case 'data held': this.data = 'held'; return true;
      case 'data erased': this.data = 'none'; return true;
      case 'data read fails': this.data = 'read fails'; return true;
    }
  }
}

const ALL = sequences();
const bindingOf = (store: ApiStore): string | null => {
  const b = store.shopBinding(X, undefined, 'boot');
  expect(b.ok).toBe(true);
  return b.ok ? b.bound : null;
};

describe('the shop binding of a store connection\'s id', () => {
  it('covers every sequence of one to three steps', () => {
    expect(ALL.length).toBe(12 + 144 + 1728);
  });

  for (const start of STARTS) {
    it(`never takes two shops for an id that holds data or is bound, binds nothing and brings in no shop while data is held with nothing bound or the binding is unknown, binds once a callback connected, never names a shop it is not bound to, changes nothing on a refused step, and never touches the profile beside it (${start})`, () => {
      const seen = new Set<string | null>();
      let refused = 0;
      for (const seq of ALL) {
        const world = new World(start);
        const neighbourRow = world.row(NEIGHBOUR.id);
        const neighbour = JSON.stringify(world.store.storedProfile(NEIGHBOUR.id));
        const where = (i: number): string => `${start} [${seq.join(', ')}] after step ${i + 1}`;
        let firstBound = bindingOf(world.store);
        seq.forEach((step, i) => {
          const storedBefore = JSON.stringify(world.store.storedProfile(X) ?? null);
          const rowBefore = world.row(X);
          const namedBefore = new Set(world.store.storedProfile(X) === undefined ? [] : namedShopHosts(world.store.storedProfile(X)!));
          const boundBefore = bindingOf(world.store);
          const heldBefore = world.data !== 'none';
          const ok = world.run(step);
          if (!ok) {
            refused++;
            expect(JSON.stringify(world.store.storedProfile(X) ?? null), where(i)).toBe(storedBefore);
            expect(world.row(X), where(i)).toBe(rowBefore);
          }
          expect(world.row(NEIGHBOUR.id), where(i)).toBe(neighbourRow);
          expect(JSON.stringify(world.store.storedProfile(NEIGHBOUR.id)), where(i)).toBe(neighbour);
          const bound = bindingOf(world.store);
          seen.add(bound);
          expect([null, A, B, SHOP_HOST_UNKNOWN], where(i)).toContain(bound);
          const stored = world.store.storedProfile(X);
          const named = stored === undefined ? [] : namedShopHosts(stored).map((h) => h.toLowerCase());
          if (stored?.oauth_grant?.origin === 'callback') expect(bound, where(i)).not.toBeNull();
          if (bound === A || bound === B) for (const host of named) expect(host, where(i)).toBe(bound);
          // Unknown: no step brings a shop in.
          if (boundBefore === SHOP_HOST_UNKNOWN && bound === SHOP_HOST_UNKNOWN) for (const host of named) expect(namedBefore.has(host), where(i)).toBe(true);
          // Data held and nothing bound: an accepted step binds nothing and brings no shop in.
          if (ok && heldBefore && boundBefore === null) {
            expect(bound, where(i)).toBeNull();
            for (const host of named) expect(namedBefore.has(host), where(i)).toBe(true);
          }
          // A binding stays as it is until the profile is removed.
          if (step === 'remove' && ok) firstBound = null;
          if (firstBound !== null) expect(bound, where(i)).toBe(firstBound);
          else if (bound !== null) firstBound = bound;
        });
      }
      // The sequences reach the states they should: not a run in which every step was refused.
      expect(refused).toBeGreaterThan(0);
      // A removal frees the id, so every start reaches nothing bound and both shops after it.
      const expected = start === 'legacy connection on no store host' ? [null, A, B, SHOP_HOST_UNKNOWN] : [null, A, B];
      expect([...seen].sort()).toEqual([...expected].sort());
    }, 300_000);
  }
});
