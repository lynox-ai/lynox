/**
 * Every sequence of one to three steps a store connection's id can go through — a save that
 * names no shop, a save naming shop A or B, a connect callback for A or B, a restart — on an id
 * whose chats hold a store's data and on one whose chats hold none. After every step the binding
 * invariant holds, whatever came before.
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

type Step = 'save none' | 'save A' | 'save B' | 'callback A' | 'callback B' | 'restart';
const STEPS: readonly Step[] = ['save none', 'save A', 'save B', 'callback A', 'callback B', 'restart'];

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
afterAll(() => { rmSync(root, { recursive: true, force: true }); });
let n = 0;

/** One id's world: engine.db on disk, and the store a boot made of it. */
class World {
  readonly db: EngineDb;
  readonly cs: ConnectionStore;
  store: ApiStore;
  constructor(readonly contained: boolean) {
    this.db = new EngineDb(join(root, `engine-${n++}.db`), '');
    this.cs = new ConnectionStore(this.db);
    this.store = this.boot();
  }
  boot(): ApiStore {
    const store = new ApiStore();
    store.loadFromConnections(this.cs);
    store.setConnectionStore(this.cs);
    store.setContainedNames((id) => this.contained && id === X);
    store.backfillBoundShops();
    return store;
  }
  row(): string | null {
    const r = this.db.getDb().prepare('SELECT config_json FROM connections WHERE id = ?').get(X) as { config_json: string } | undefined;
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
    }
  }
  close(): void { this.db.close(); }
}

const ALL = sequences();

describe('the shop binding of a store connection\'s id', () => {
  it('covers every sequence of one to three steps, on an id with and without held data', () => {
    expect(ALL.length).toBe(6 + 36 + 216);
  });

  for (const contained of [false, true]) {
    it(`keeps its invariant after every step of every sequence (${contained ? 'chats hold a store\'s data' : 'no data held'}): bound once a callback connected or data is held, never to two shops, never naming a shop it is not bound to, and a refused step changes nothing`, () => {
      const seen = new Set<string | null>();
      let refused = 0;
      for (const seq of ALL) {
        const world = new World(contained);
        const where = (i: number): string => `${contained ? 'held' : 'free'} [${seq.join(', ')}] after step ${i + 1}`;
        let firstBound: string | null = null;
        try {
          seq.forEach((step, i) => {
            const storedBefore = JSON.stringify(world.store.storedProfile(X) ?? null);
            const rowBefore = world.row();
            const ok = world.run(step);
            if (!ok) {
              refused++;
              expect(JSON.stringify(world.store.storedProfile(X) ?? null), where(i)).toBe(storedBefore);
              expect(world.row(), where(i)).toBe(rowBefore);
            }
            const binding = world.store.shopBinding(X, undefined, 'boot');
            expect(binding.ok, where(i)).toBe(true);
            const bound = binding.ok ? binding.bound : null;
            expect([null, A, B, SHOP_HOST_UNKNOWN], where(i)).toContain(bound);
            seen.add(bound);
            const stored = world.store.storedProfile(X);
            if (contained || stored?.oauth_grant?.origin === 'callback') expect(bound, where(i)).not.toBeNull();
            if (bound === A || bound === B) {
              for (const host of stored === undefined ? [] : namedShopHosts(stored)) expect(host.toLowerCase(), where(i)).toBe(bound);
            }
            if (firstBound !== null) expect(bound, where(i)).toBe(firstBound);
            else if (bound !== null) firstBound = bound;
          });
        } finally {
          world.close();
        }
      }
      // The sequences reach every state they should: not a run in which every step was refused.
      expect(refused).toBeGreaterThan(0);
      expect([...seen].sort()).toEqual(contained ? [SHOP_HOST_UNKNOWN] : [null, A, B].sort());
    }, 120_000);
  }
});
