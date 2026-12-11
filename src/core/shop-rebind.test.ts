/**
 * A store connection bound to one shop is not moved to another: neither a profile save nor a
 * connect callback binds it to a second shop host. The shop it is bound to is the engine's own
 * record, written by the connect callback alone; the way to another shop is to disconnect the
 * first one, which erases what lynox holds from it, and to connect the new one.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiStore, SHOP_HOST_UNKNOWN, boundShopHost, callbackRebindRefusal, shopRebindOfSave, type ApiProfile } from './api-store.js';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { SHOP_ID_HELD_TEXT, SHOP_REBIND_TEXT, shopRebindRefusal } from './shopify-host.js';

const X = 'shop-acme';
const ACME = 'acme.myshopify.com';

function shopProfile(shop: string, over: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id: X, name: 'Acme', base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
    ...over,
  } as ApiProfile;
}
const boundTo = (host: string): Partial<ApiProfile> => ({ oauth_grant: { origin: 'callback', state: 'connected', bound_shop_host: host } } as Partial<ApiProfile>);
/** A profile that names no shop at all: another base, and a parameter that derives no host. */
const noShop = (over: Partial<ApiProfile> = {}): ApiProfile => shopProfile('acme', {
  base_url: 'https://proxy.example/v1',
  auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: '-' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
  custom_endpoint_ack: { accepted: true, hosts: ['proxy.example'], accepted_at: '2026-10-18T00:00:00.000Z' },
  ...over,
} as Partial<ApiProfile>);

function storeWith(p: ApiProfile): ApiStore {
  const store = new ApiStore();
  expect(store.register(p)).toBe(true);
  return store;
}

describe('the comparison of two shop hosts', () => {
  it('reads hosts that differ only in case or a trailing dot as the same shop (kills: un-normalized comparison)', () => {
    expect(shopRebindRefusal(ACME, 'ACME.myshopify.com')).toBeNull();
    expect(shopRebindRefusal('SHOP.myshopify.com', 'shop.myshopify.com')).toBeNull();
    expect(shopRebindRefusal(ACME, 'acme.myshopify.com.')).toBeNull();
  });

  it('refuses another shop with the text naming the way there (kills: comparison removed)', () => {
    expect(shopRebindRefusal(ACME, 'other.myshopify.com')).toBe(SHOP_REBIND_TEXT);
    expect(SHOP_REBIND_TEXT).toContain('first disconnect this one in lynox');
    expect(SHOP_REBIND_TEXT).toContain('ask lynox support to erase the store\'s data');
  });

  it('refuses nothing without a bound shop or without a next one', () => {
    expect(shopRebindRefusal(null, 'other.myshopify.com')).toBeNull();
    expect(shopRebindRefusal(ACME, null)).toBeNull();
  });
});

describe('the shop a connection is bound to', () => {
  it('is the host its connect callback recorded, and nothing read off the profile\'s base or parameter (kills: boundShopHost reads profile fields again)', () => {
    expect(boundShopHost(shopProfile('acme', boundTo(ACME)))).toBe(ACME);
    // Connected, on a store host, but with no host recorded: bound to nothing.
    expect(boundShopHost(shopProfile('acme', { oauth_grant: { origin: 'callback', state: 'connected' } } as Partial<ApiProfile>))).toBeNull();
    // The recorded host, wherever the profile points now.
    expect(boundShopHost(shopProfile('other', boundTo(ACME)))).toBe(ACME);
    expect(boundShopHost(undefined)).toBeNull();
  });
});

describe('a profile save', () => {
  it('that would move a bound connection to another shop is refused, and the profile is unchanged (kills: comparison removed)', () => {
    const store = storeWith(shopProfile('acme', boundTo(ACME)));
    const before = JSON.stringify(store.storedProfile(X));
    expect(store.save(shopProfile('other', boundTo(ACME)))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(store.save({ ...shopProfile('acme', boundTo(ACME)), base_url: 'https://other.myshopify.com' })).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(JSON.stringify(store.storedProfile(X))).toBe(before);
  });

  it('naming no shop at all is refused too, so two saves cannot carry a bound connection to another shop', () => {
    const store = storeWith(shopProfile('acme', boundTo(ACME)));
    const before = JSON.stringify(store.storedProfile(X));
    // Save 1 would name no shop; save 2 would then name another one.
    expect(store.save(noShop(boundTo(ACME)))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(JSON.stringify(store.storedProfile(X))).toBe(before);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
  });

  it('on the same shop is saved, whatever the case of its parameter or its base, and stays bound (control)', () => {
    const store = storeWith(shopProfile('acme', boundTo(ACME)));
    expect(store.save(shopProfile('acme', { ...boundTo(ACME), description: 'changed' })).ok).toBe(true);
    expect(store.save(shopProfile('ACME', { ...boundTo(ACME), base_url: 'https://ACME.myshopify.com/admin/api/2026-01' })).ok).toBe(true);
    expect(store.get(X)?.base_url).toBe('https://ACME.myshopify.com/admin/api/2026-01');
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
  });

  it('with a base whose host ends in a dot names the same shop (kills: un-normalized comparison)', () => {
    expect(shopRebindOfSave(ACME, shopProfile('acme', { base_url: 'https://acme.myshopify.com./admin' }))).toBeNull();
    expect(shopRebindOfSave(ACME, shopProfile('acme', { base_url: 'https://other.myshopify.com./admin' }))).toBe(SHOP_REBIND_TEXT);
  });

  it('keeps the engine\'s bound host whatever the saved profile carries (kills: save writes the bound host through)', () => {
    const store = storeWith(shopProfile('acme', boundTo(ACME)));
    // A grant in the body naming another shop, and a body with no grant at all.
    expect(store.save(shopProfile('acme', boundTo('other.myshopify.com'))).ok).toBe(true);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    expect(store.save(shopProfile('acme', { description: 'no grant in the body' })).ok).toBe(true);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    // A profile never connected cannot bind itself through its body either.
    const fresh = storeWith(shopProfile('acme'));
    expect(fresh.save(shopProfile('acme', boundTo('other.myshopify.com'))).ok).toBe(true);
    expect(boundShopHost(fresh.storedProfile(X))).toBeNull();
  });

  it('of the connect callback records the shop the provider signed for, normalized', () => {
    const store = storeWith(shopProfile('acme'));
    expect(store.save(shopProfile('acme'), undefined, { boundShopHost: 'ACME.myshopify.com.' }).ok).toBe(true);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    // And a callback for another shop than the bound one stores nothing.
    expect(store.save(shopProfile('acme'), undefined, { boundShopHost: 'other.myshopify.com' })).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
  });

  it('of a profile never connected may change its shop', () => {
    const store = storeWith(shopProfile('acme'));
    expect(store.save(shopProfile('other')).ok).toBe(true);
    expect(store.get(X)?.base_url).toBe('https://other.myshopify.com');
  });
});

describe('an id no profile is stored under, whose earlier connection\'s data chats still hold', () => {
  it('takes no profile that names a shop, any shop, since the host on record cannot be told; one that names none, or another id, is saved', () => {
    const store = new ApiStore();
    store.setContainedNames((id) => id === X);
    expect(store.save(shopProfile('acme'))).toEqual({ ok: false, reason: SHOP_ID_HELD_TEXT });
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: SHOP_ID_HELD_TEXT });
    expect(store.storedProfile(X)).toBeUndefined();
    expect(store.save(noShop()).ok).toBe(true);
    const other = new ApiStore();
    other.setContainedNames((id) => id === X);
    expect(other.save(shopProfile('acme', { id: 'shop-new' })).ok).toBe(true);
    expect(SHOP_ID_HELD_TEXT).toContain('ask lynox support to erase the store\'s data');
  });
});

describe('the boot backfill of the bound shop, for connections made before the callback recorded it', () => {
  const opened: { dir: string; db: EngineDb }[] = [];
  afterEach(() => {
    for (const { dir, db } of opened.splice(0)) { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  /** engine.db holding `profiles` with `grant` written straight into each row, as an older engine left it. */
  function seeded(profiles: ApiProfile[], grant: (p: ApiProfile) => Record<string, unknown> | undefined): ConnectionStore {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-bound-shop-'));
    const db = new EngineDb(join(dir, 'engine.db'), '');
    opened.push({ dir, db });
    const cs = new ConnectionStore(db);
    dbs.set(cs, db);
    const writer = new ApiStore();
    writer.setConnectionStore(cs);
    for (const p of profiles) {
      expect(writer.save(p).ok).toBe(true);
      const g = grant(p);
      if (g === undefined) continue;
      const row = db.getDb().prepare('SELECT config_json FROM connections WHERE id = ?').get(p.id) as { config_json: string };
      const cfg = JSON.parse(row.config_json) as ApiProfile;
      db.getDb().prepare('UPDATE connections SET config_json = ? WHERE id = ?').run(JSON.stringify({ ...cfg, oauth_grant: { ...(cfg.oauth_grant ?? {}), ...g } }), p.id);
    }
    return cs;
  }
  function boot(cs: ConnectionStore): { store: ApiStore; bound: number } {
    const store = new ApiStore();
    store.loadFromConnections(cs);
    store.setConnectionStore(cs);
    return { store, bound: store.backfillBoundShops() };
  }
  const legacy = (): Record<string, unknown> => ({ origin: 'callback', state: 'connected' });
  const dbs = new Map<ConnectionStore, EngineDb>();
  /** The stored row's profile JSON as engine.db holds it. */
  const rowOf = (cs: ConnectionStore, id: string): string => {
    const row = dbs.get(cs)!.getDb().prepare('SELECT config_json FROM connections WHERE id = ?').get(id) as { config_json: string } | undefined;
    expect(row).toBeDefined();
    return row!.config_json;
  };
  /** The store profile on the bare Shopify domain: a base that names no store, and a parameter that derives none. */
  const genericBase = (): ApiProfile => noShop({ base_url: 'https://myshopify.com/admin', custom_endpoint_ack: { accepted: true, hosts: ['myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' } } as Partial<ApiProfile>);

  it('binds a connected store to the one store its profile names, normalized, and a save then cannot move it', () => {
    const cs = seeded([shopProfile('Acme')], legacy);
    const { store, bound } = boot(cs);
    expect(bound).toBe(1);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    expect(JSON.parse(rowOf(cs, X)).oauth_grant.bound_shop_host).toBe(ACME);
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(store.save(shopProfile('acme')).ok).toBe(true);
  });

  it('binds a store on the bare Shopify domain to no host but the unknown one, never to that domain (kills: backfill binds a generic base host)', () => {
    const cs = seeded([genericBase()], legacy);
    const { store } = boot(cs);
    expect(boundShopHost(store.storedProfile(X))).toBe(SHOP_HOST_UNKNOWN);
    expect(boundShopHost(store.storedProfile(X))).not.toBe('myshopify.com');
  });

  it('binds a store that names no store host to the unknown host: every save that names a shop is refused until a connect records one (kills: unknown host left unbound)', () => {
    const cs = seeded([noShop()], legacy);
    const { store, bound } = boot(cs);
    expect(bound).toBe(1);
    expect(boundShopHost(store.storedProfile(X))).toBe(SHOP_HOST_UNKNOWN);
    const before = rowOf(cs, X);
    expect(store.save(shopProfile('acme'))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(rowOf(cs, X)).toBe(before);
    // Only a fresh connect callback replaces it, with the shop the provider signed for.
    expect(callbackRebindRefusal(SHOP_HOST_UNKNOWN, 'acme.myshopify.com')).toBeNull();
    expect(callbackRebindRefusal(ACME, 'other.myshopify.com')).toBe(SHOP_REBIND_TEXT);
    expect(store.save(shopProfile('acme'), undefined, { boundShopHost: 'ACME.myshopify.com' }).ok).toBe(true);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
  });

  it('touches no grant that carries the field, and a second boot changes nothing, byte for byte', () => {
    const cs = seeded([shopProfile('acme'), shopProfile('beta', { id: 'shop-beta' }), noShop({ id: 'shop-none' })],
      (p) => (p.id === 'shop-beta' ? { origin: 'callback', state: 'connected', bound_shop_host: 'gamma.myshopify.com' } : legacy()));
    const kept = rowOf(cs, 'shop-beta');
    expect(boot(cs).bound).toBe(2);
    expect(rowOf(cs, 'shop-beta')).toBe(kept);
    const after = [X, 'shop-beta', 'shop-none'].map((id) => rowOf(cs, id));
    const again = boot(cs);
    expect(again.bound).toBe(0);
    expect([X, 'shop-beta', 'shop-none'].map((id) => rowOf(cs, id))).toEqual(after);
    expect(boundShopHost(again.store.storedProfile('shop-beta'))).toBe('gamma.myshopify.com');
  });

  it('leaves a store whose grant no connect callback made, and a callback connection to no store, unbound (control)', () => {
    const google: ApiProfile = { id: 'gmail', name: 'Mail', base_url: 'https://gmail.googleapis.com', description: 'mail', auth: { type: 'oauth2', oauth: { token_url: 'https://oauth2.googleapis.com/token', grant_type: 'refresh_token', client_id_key: 'G_CID', client_secret_key: 'G_CSECRET' } } } as ApiProfile;
    const cs = seeded([shopProfile('acme'), google], (p) => (p.id === X ? { state: 'connected' } : legacy()));
    const before = [X, 'gmail'].map((id) => rowOf(cs, id));
    const { store, bound } = boot(cs);
    expect(bound).toBe(0);
    expect(boundShopHost(store.storedProfile(X))).toBeNull();
    expect([X, 'gmail'].map((id) => rowOf(cs, id))).toEqual(before);
  });
});
