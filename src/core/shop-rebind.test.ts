/**
 * A store connection bound to one shop is not moved to another: neither a profile save nor a
 * connect callback binds it to a second shop host, and an id whose shop cannot be told takes
 * neither. The shop it is bound to is the engine's own record, written by the connect callback
 * and, for a connection made before that, by the boot; the way to another shop is to disconnect
 * the first one, which erases what lynox holds from it, and to connect the new one.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiStore, SHOP_HOST_UNKNOWN, boundShopHost, refreshTokenKey, shopBindingRefusal, type ApiProfile } from './api-store.js';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { shopIdHeldText, shopRebindText } from './shop-binding-text.js';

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

/** A stored profile on `shop`, bound to `host`. */
const on = (host: string, shop = 'acme'): ApiProfile => shopProfile(shop, boundTo(host));
const free = (): boolean => false;

describe('the comparison of two shop hosts', () => {
  it('reads hosts that differ only in case or a trailing dot as the same shop (kills: un-normalized comparison)', () => {
    expect(shopBindingRefusal(on(ACME), free, 'callback', shopProfile('acme'), 'ACME.myshopify.com')).toEqual({ ok: true, bound: ACME });
    expect(shopBindingRefusal(on('SHOP.myshopify.com', 'shop'), free, 'callback', shopProfile('shop'), 'shop.myshopify.com').ok).toBe(true);
    expect(shopBindingRefusal(on(ACME), free, 'callback', shopProfile('acme'), 'acme.myshopify.com.').ok).toBe(true);
  });

  it('refuses another shop with the text for this kind of instance (kills: comparison removed)', () => {
    expect(shopBindingRefusal(on(ACME), free, 'callback', shopProfile('acme'), 'other.myshopify.com')).toEqual({ ok: false, reason: shopRebindText(), kind: 'rebind' });
  });

  it('refuses nothing on an id with nothing bound, and the boot nothing at all', () => {
    expect(shopBindingRefusal(undefined, free, 'save', shopProfile('other'))).toEqual({ ok: true, bound: null });
    expect(shopBindingRefusal(on(SHOP_HOST_UNKNOWN), () => { throw new Error('not asked'); }, 'boot', undefined)).toEqual({ ok: true, bound: SHOP_HOST_UNKNOWN });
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
    expect(store.save(shopProfile('other', boundTo(ACME)))).toEqual({ ok: false, reason: shopRebindText() });
    expect(store.save({ ...shopProfile('acme', boundTo(ACME)), base_url: 'https://other.myshopify.com' })).toEqual({ ok: false, reason: shopRebindText() });
    expect(JSON.stringify(store.storedProfile(X))).toBe(before);
  });

  it('naming no shop at all is refused too, so two saves cannot carry a bound connection to another shop', () => {
    const store = storeWith(shopProfile('acme', boundTo(ACME)));
    const before = JSON.stringify(store.storedProfile(X));
    // Save 1 would name no shop; save 2 would then name another one.
    expect(store.save(noShop(boundTo(ACME)))).toEqual({ ok: false, reason: shopRebindText() });
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopRebindText() });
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
    expect(shopBindingRefusal(on(ACME), free, 'save', shopProfile('acme', { base_url: 'https://acme.myshopify.com./admin' }))).toEqual({ ok: true, bound: ACME });
    expect(shopBindingRefusal(on(ACME), free, 'save', shopProfile('acme', { base_url: 'https://other.myshopify.com./admin' }))).toEqual({ ok: false, reason: shopRebindText(), kind: 'rebind' });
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
    expect(store.save(shopProfile('acme'), undefined, { boundShopHost: 'other.myshopify.com' })).toEqual({ ok: false, reason: shopRebindText() });
  });

  it('of a profile never connected may change its shop', () => {
    const store = storeWith(shopProfile('acme'));
    expect(store.save(shopProfile('other')).ok).toBe(true);
    expect(store.get(X)?.base_url).toBe('https://other.myshopify.com');
  });
});

describe('an id whose chats still hold what an earlier store connection under it read', () => {
  it('takes no profile that names a shop, any shop, since the host on record cannot be told; one that names none is saved, and a later save naming a shop is refused again', () => {
    const store = new ApiStore();
    store.setContainedNames((id) => id === X);
    expect(store.save(shopProfile('acme'))).toEqual({ ok: false, reason: shopIdHeldText() });
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopIdHeldText() });
    expect(store.save(shopProfile('acme'), undefined, { boundShopHost: ACME })).toEqual({ ok: false, reason: shopIdHeldText() });
    expect(store.storedProfile(X)).toBeUndefined();
    expect(store.save(noShop()).ok).toBe(true);
    const before = JSON.stringify(store.storedProfile(X));
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopIdHeldText() });
    expect(store.shopBinding(X, shopProfile('other'), 'callback', 'other.myshopify.com')).toEqual({ ok: false, reason: shopIdHeldText(), kind: 'held' });
    expect(JSON.stringify(store.storedProfile(X))).toBe(before);
    expect(store.save(shopProfile('acme', { id: 'shop-new' })).ok).toBe(true);
  });

  it('counts a read of it that fails as holding data, for a step that names a shop only', () => {
    const store = new ApiStore();
    store.setContainedNames(() => { throw new Error('history.db is busy'); });
    expect(store.save(shopProfile('acme'))).toEqual({ ok: false, reason: shopIdHeldText() });
    expect(store.save(noShop()).ok).toBe(true);
  });

  it('bound to one shop, takes a save of that shop (control)', () => {
    const store = storeWith(shopProfile('acme', boundTo(ACME)));
    store.setContainedNames((id) => id === X);
    expect(store.save(shopProfile('acme', { description: 'changed' })).ok).toBe(true);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopRebindText() });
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
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopRebindText() });
    expect(store.save(shopProfile('acme')).ok).toBe(true);
  });

  it('binds a store on the bare Shopify domain to no host but the unknown one, never to that domain (kills: backfill binds a generic base host)', () => {
    const cs = seeded([genericBase()], legacy);
    const { store } = boot(cs);
    expect(boundShopHost(store.storedProfile(X))).toBe(SHOP_HOST_UNKNOWN);
    expect(boundShopHost(store.storedProfile(X))).not.toBe('myshopify.com');
  });

  it('binds a store that names no store host to the unknown host, a dead end: every connect callback and every save naming other shops than it does is refused (kills: unknown host left unbound)', () => {
    const cs = seeded([noShop()], legacy);
    const { store, bound } = boot(cs);
    expect(bound).toBe(1);
    expect(boundShopHost(store.storedProfile(X))).toBe(SHOP_HOST_UNKNOWN);
    const before = rowOf(cs, X);
    expect(store.save(shopProfile('acme'))).toEqual({ ok: false, reason: shopRebindText() });
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopRebindText() });
    expect(rowOf(cs, X)).toBe(before);
    // A connect callback does not lift it either: the way out is the erasure.
    expect(store.shopBinding(X, shopProfile('acme'), 'callback', ACME)).toEqual({ ok: false, reason: shopRebindText(), kind: 'unknown' });
    expect(store.save(shopProfile('acme'), undefined, { boundShopHost: ACME })).toEqual({ ok: false, reason: shopRebindText() });
    expect(rowOf(cs, X)).toBe(before);
    expect(boundShopHost(store.storedProfile(X))).toBe(SHOP_HOST_UNKNOWN);
  });

  it('under the unknown host, takes the engine\'s own save of the same profile, which names the same shops, and keeps it unknown (kills: unknown refuses same-shop save)', () => {
    const cs = seeded([noShop()], legacy);
    const { store } = boot(cs);
    const p = store.storedProfile(X)!;
    expect(store.save({ ...p, oauth_grant: { ...p.oauth_grant, state: 'refresh-dead' } })).toEqual({ ok: true, isNew: false });
    expect(boundShopHost(store.storedProfile(X))).toBe(SHOP_HOST_UNKNOWN);
    expect(store.save(shopProfile('acme'))).toEqual({ ok: false, reason: shopRebindText() });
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

  it('binds a profile the boot held back as well, so bringing it back cannot name another shop', () => {
    const cs = seeded([shopProfile('acme')], legacy);
    // Held back at boot: its client secret sits under its own refresh name.
    const row = dbs.get(cs)!.getDb().prepare('SELECT config_json FROM connections WHERE id = ?').get(X) as { config_json: string };
    const cfg = JSON.parse(row.config_json) as ApiProfile;
    cfg.auth!.oauth!.client_secret_key = refreshTokenKey(X);
    dbs.get(cs)!.getDb().prepare('UPDATE connections SET config_json = ? WHERE id = ?').run(JSON.stringify(cfg), X);
    const { store, bound } = boot(cs);
    expect(store.get(X)).toBeUndefined();
    expect(bound).toBe(1);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
    expect(JSON.parse(rowOf(cs, X)).oauth_grant.bound_shop_host).toBe(ACME);
    expect(store.save(shopProfile('other'))).toEqual({ ok: false, reason: shopRebindText() });
  });

  it('read error at boot: no mark, and the next boot binds (kills: backfill writes on read error)', () => {
    const cs = seeded([shopProfile('acme')], legacy);
    const before = rowOf(cs, X);
    const first = new ApiStore();
    first.loadFromConnections(cs);
    first.setConnectionStore(cs);
    expect(first.backfillBoundShops(() => { throw new Error('the profile could not be read'); })).toBe(0);
    expect(rowOf(cs, X)).toBe(before);
    expect(boundShopHost(first.storedProfile(X))).toBeNull();
    const { store, bound } = boot(cs);
    expect(bound).toBe(1);
    expect(boundShopHost(store.storedProfile(X))).toBe(ACME);
  });

  it('writes down nothing for data chats hold, whether the read says so or fails: a profile no connect callback made stays as it is (kills: backfill writes held)', () => {
    const plain: ApiProfile = { id: 'crm', name: 'CRM', base_url: 'https://api.crm.example', description: 'crm', auth: { type: 'bearer', vault_keys: ['CRM_KEY'] } } as ApiProfile;
    const cs = seeded([plain, noShop({ id: 'shop-none' })], () => undefined);
    const before = ['crm', 'shop-none'].map((id) => rowOf(cs, id));
    for (const contained of [() => true, () => { throw new Error('history.db is busy'); }]) {
      const store = new ApiStore();
      store.loadFromConnections(cs);
      store.setConnectionStore(cs);
      store.setContainedNames(contained);
      expect(store.backfillBoundShops()).toBe(0);
      expect(['crm', 'shop-none'].map((id) => rowOf(cs, id))).toEqual(before);
    }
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

describe('the reason a refusal carries', () => {
  const legacyStore = (): ApiProfile => shopProfile('acme', { oauth_grant: { origin: 'callback', state: 'connected' } } as Partial<ApiProfile>);
  const unreadable = (): string | null => { throw new Error('the profile could not be read'); };

  it('a host that cannot be read: unknown, at boot and on a callback', () => {
    expect(shopBindingRefusal(legacyStore(), free, 'boot', undefined, undefined, unreadable)).toEqual({ ok: false, reason: 'the store host of this connection could not be read', kind: 'unknown' });
    expect(shopBindingRefusal(legacyStore(), free, 'callback', shopProfile('acme'), ACME, unreadable)).toEqual({ ok: false, reason: shopRebindText(), kind: 'unknown' });
  });

  it('another shop: rebind; nothing bound while data is held: held', () => {
    expect(shopBindingRefusal(on(ACME), free, 'save', shopProfile('other'))).toMatchObject({ ok: false, kind: 'rebind' });
    expect(shopBindingRefusal(on(ACME), free, 'save', noShop())).toMatchObject({ ok: false, kind: 'rebind' });
    expect(shopBindingRefusal(undefined, () => true, 'callback', shopProfile('acme'), ACME)).toMatchObject({ ok: false, kind: 'held' });
  });
});
