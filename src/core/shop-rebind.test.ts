/**
 * A store connection bound to one shop is not moved to another: neither a profile save nor a
 * connect callback binds it to a second shop host. The way there is to disconnect the first shop,
 * which erases what lynox holds from it, and to connect the new one.
 */
import { describe, it, expect } from 'vitest';
import { ApiStore, boundShopHost, shopRebindOfSave, type ApiProfile } from './api-store.js';
import { SHOP_REBIND_TEXT, shopRebindRefusal } from './shopify-host.js';

const X = 'shop-acme';

function shopProfile(shop: string, over: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id: X, name: 'Acme', base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
    ...over,
  } as ApiProfile;
}
const connected = { oauth_grant: { origin: 'callback', state: 'connected' } } as Partial<ApiProfile>;

describe('the comparison of two shop hosts', () => {
  it('reads hosts that differ only in case or a trailing dot as the same shop (kills: un-normalized comparison)', () => {
    expect(shopRebindRefusal('acme.myshopify.com', 'ACME.myshopify.com')).toBeNull();
    expect(shopRebindRefusal('SHOP.myshopify.com', 'shop.myshopify.com')).toBeNull();
    expect(shopRebindRefusal('acme.myshopify.com', 'acme.myshopify.com.')).toBeNull();
  });

  it('refuses another shop with the text naming the way there (kills: comparison removed)', () => {
    expect(shopRebindRefusal('acme.myshopify.com', 'other.myshopify.com')).toBe(SHOP_REBIND_TEXT);
    expect(SHOP_REBIND_TEXT).toContain('first disconnect this one in lynox');
    expect(SHOP_REBIND_TEXT).toContain('ask lynox support to erase the store\'s data');
  });

  it('refuses nothing without a bound shop or without a next one', () => {
    expect(shopRebindRefusal(null, 'other.myshopify.com')).toBeNull();
    expect(shopRebindRefusal('acme.myshopify.com', null)).toBeNull();
  });
});

describe('the shop a connection is bound to', () => {
  it('is its store host once its connect callback wrote a grant, and none before', () => {
    expect(boundShopHost(shopProfile('acme', connected))).toBe('acme.myshopify.com');
    expect(boundShopHost(shopProfile('acme'))).toBeNull();
    expect(boundShopHost(undefined)).toBeNull();
  });
});

describe('a profile save', () => {
  function storeWith(p: ApiProfile): ApiStore {
    const store = new ApiStore();
    expect(store.register(p)).toBe(true);
    return store;
  }

  it('that would move a connected profile to another shop is refused, and the profile is unchanged (kills: comparison removed)', () => {
    const store = storeWith(shopProfile('acme', connected));
    const before = JSON.stringify(store.storedProfile(X));
    expect(store.save(shopProfile('other', connected))).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    // Only the base moved: refused just the same.
    expect(store.save({ ...shopProfile('acme', connected), base_url: 'https://other.myshopify.com' })).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
    expect(JSON.stringify(store.storedProfile(X))).toBe(before);
  });

  it('that moves only the parameter keeps the connection on the shop its base names, and a later move of the base is refused', () => {
    const store = storeWith(shopProfile('acme', connected));
    const paramOnly = shopProfile('acme', { ...connected, auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'other' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } } } as Partial<ApiProfile>);
    expect(store.save(paramOnly).ok).toBe(true);
    expect(boundShopHost(store.storedProfile(X))).toBe('acme.myshopify.com');
    expect(store.save({ ...paramOnly, base_url: 'https://other.myshopify.com' })).toEqual({ ok: false, reason: SHOP_REBIND_TEXT });
  });

  it('on the same shop is saved, whatever the case of its parameter or its base (control)', () => {
    const store = storeWith(shopProfile('acme', connected));
    expect(store.save(shopProfile('acme', { ...connected, description: 'changed' })).ok).toBe(true);
    expect(store.save(shopProfile('ACME', { ...connected, base_url: 'https://ACME.myshopify.com/admin/api/2026-01' })).ok).toBe(true);
    expect(store.get(X)?.description).toBe('store');
  });

  it('with a base whose host ends in a dot names the same shop (kills: un-normalized comparison)', () => {
    expect(shopRebindOfSave(shopProfile('acme', connected), shopProfile('acme', { ...connected, base_url: 'https://acme.myshopify.com./admin' }))).toBeNull();
    expect(shopRebindOfSave(shopProfile('acme', connected), shopProfile('acme', { ...connected, base_url: 'https://other.myshopify.com./admin' }))).toBe(SHOP_REBIND_TEXT);
  });

  it('of a profile never connected may change its shop', () => {
    const store = storeWith(shopProfile('acme'));
    expect(store.save(shopProfile('other')).ok).toBe(true);
    expect(store.get(X)?.base_url).toBe('https://other.myshopify.com');
  });
});
