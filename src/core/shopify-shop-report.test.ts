import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import {
  SHOP_REPORT_TIMEOUT_MS,
  reportShopifyShop,
  reportShopifyShopRemoved,
  reportShopifyShops,
  reportableShop,
  wireShopifyShopReports,
} from './shopify-shop-report.js';

const ENV = {
  LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.example.invalid',
  LYNOX_MANAGED_INSTANCE_ID: 'inst-1',
  LYNOX_HTTP_SECRET: 'instance-secret',
} as NodeJS.ProcessEnv;

function store(over: Partial<ApiProfile> = {}, grant: Record<string, unknown> | null = { origin: 'callback', state: 'connected', bound_shop_host: 'acme.myshopify.com' }): ApiProfile {
  return {
    id: 'acme-shop',
    name: 'Acme shop',
    base_url: 'https://acme.myshopify.com/admin/api/2025-10',
    description: 'Shopify',
    auth: {
      type: 'oauth2',
      oauth: {
        token_url: 'https://acme.myshopify.com/admin/oauth/access_token',
        grant_type: 'authorization_code',
        client_id_key: 'SHOPIFY_CLIENT_ID',
        client_secret_key: 'SHOPIFY_CLIENT_SECRET',
        preset_id: 'shopify',
        preset_params: { shop: 'acme' },
      },
    },
    ...(grant !== null ? { oauth_grant: grant } : {}),
    ...over,
  } as ApiProfile;
}

function okFetch(status = 200) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"ok":true}', { status }));
}

describe('reportableShop — only a completed store grant is reported', () => {
  it('a connection whose callback bound a shop reports that shop, lower-cased', () => {
    expect(reportableShop(store())).toBe('acme.myshopify.com');
    expect(reportableShop(store({}, { origin: 'callback', state: 'connected', bound_shop_host: 'Acme.MyShopify.com' }))).toBe('acme.myshopify.com');
  });

  it('a connection without a callback grant reports nothing (kills: origin check removed)', () => {
    expect(reportableShop(store({}, { origin: 'backfill', state: 'connected', bound_shop_host: 'acme.myshopify.com' }))).toBeNull();
    expect(reportableShop(store({}, null))).toBeNull();
  });

  it('a profile of another preset reports nothing, even on a store host (kills: preset check removed)', () => {
    const p = store();
    expect(reportableShop({ ...p, auth: { ...p.auth, oauth: { ...p.auth!.oauth!, preset_id: 'bexio' } } } as ApiProfile)).toBeNull();
  });

  it('a shop that cannot be told, or is not a store host, reports nothing', () => {
    expect(reportableShop(store({}, { origin: 'callback', state: 'connected', bound_shop_host: 'unknown:' }))).toBeNull();
    expect(reportableShop(store({}, { origin: 'callback', state: 'connected', bound_shop_host: 'evil.example.com' }))).toBeNull();
    expect(reportableShop(store({}, { origin: 'callback', state: 'connected' }))).toBeNull();
  });
});

describe('the reports to the control plane', () => {
  it('posts the shop and the connection id under the instance secret, with a timeout', async () => {
    const fetch = okFetch();
    expect(await reportShopifyShop('Acme.myshopify.com', 'acme-shop', { fetch, env: ENV })).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://cp.example.invalid/internal/instances/inst-1/shopify/shops');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['x-instance-secret']).toBe('instance-secret');
    expect(JSON.parse(init?.body as string)).toEqual({ shop: 'acme.myshopify.com', connectionId: 'acme-shop' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // A redirect is not followed: it would carry the instance secret to wherever it points.
    expect(init?.redirect).toBe('manual');
    expect(SHOP_REPORT_TIMEOUT_MS).toBe(5_000);
  });

  it('outside a provisioned instance nothing is sent', async () => {
    const fetch = okFetch();
    expect(await reportShopifyShop('acme.myshopify.com', 'acme-shop', { fetch, env: {} })).toBe(false);
    expect(await reportShopifyShops(() => [store()], { fetch, env: {} })).toBe(0);
    expect(await reportShopifyShopRemoved(store(), { fetch, env: {} })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a shop not in the store form is not sent', async () => {
    const fetch = okFetch();
    expect(await reportShopifyShop('evil.example.com', 'acme-shop', { fetch, env: ENV })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a refusal or a network error is reported as not taken and never thrown', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await reportShopifyShop('acme.myshopify.com', 'acme-shop', { fetch: okFetch(409), env: ENV })).toBe(false);
      const failing = vi.fn(async () => { throw new TypeError('fetch failed'); });
      expect(await reportShopifyShop('acme.myshopify.com', 'acme-shop', { fetch: failing, env: ENV })).toBe(false);
      // The line names the connection, never the shop.
      for (const [line] of stderr.mock.calls) expect(String(line)).not.toContain('acme.myshopify.com');
    } finally {
      stderr.mockRestore();
    }
  });

  it('a removal says removed: true for the shop the connection held', async () => {
    const fetch = okFetch();
    expect(await reportShopifyShopRemoved(store(), { fetch, env: ENV })).toBe(true);
    expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string)).toEqual({ shop: 'acme.myshopify.com', connectionId: 'acme-shop', removed: true });
    const none = okFetch();
    expect(await reportShopifyShopRemoved(store({}, null), { fetch: none, env: ENV })).toBe(false);
    expect(none).not.toHaveBeenCalled();
  });

  it('at boot every completed store grant is reported, and nothing else', async () => {
    const fetch = okFetch();
    const other = { ...store({ id: 'beta-shop' }, { origin: 'callback', state: 'refresh-dead', bound_shop_host: 'beta.myshopify.com' }) };
    const notReported = store({ id: 'gamma' }, null);
    expect(await reportShopifyShops(() => [store(), other, notReported], { fetch, env: ENV })).toBe(2);
    const sent = fetch.mock.calls.map((c) => JSON.parse(c[1]?.body as string) as { shop: string; connectionId: string });
    expect(sent).toEqual([
      { shop: 'acme.myshopify.com', connectionId: 'acme-shop' },
      { shop: 'beta.myshopify.com', connectionId: 'beta-shop' },
    ]);
  });

  it('at boot a connection removed while earlier reports were on their way is not reported as held', async () => {
    let profiles: ApiProfile[] = [store(), store({ id: 'beta-shop' }, { origin: 'callback', state: 'connected', bound_shop_host: 'beta.myshopify.com' })];
    const fetch = vi.fn(async () => {
      // The first report is on its way when the second connection is removed.
      profiles = profiles.filter((p) => p.id !== 'beta-shop');
      return new Response('{}', { status: 200 });
    });
    expect(await reportShopifyShops(() => profiles, { fetch, env: ENV })).toBe(1);
    expect(fetch.mock.calls.map((c) => (JSON.parse((c as unknown as [string, RequestInit])[1].body as string) as { connectionId: string }).connectionId)).toEqual(['acme-shop']);
  });

  it('wiring: on a provisioned instance a removal is reported and the held shops are reported once', async () => {
    const fetch = okFetch();
    const s = { onProfileRemoved: null as ((p: ApiProfile) => void) | null, knownProfiles: () => [store()] };
    expect(wireShopifyShopReports(s, { fetch, env: ENV })).toBe(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string)).toEqual({ shop: 'acme.myshopify.com', connectionId: 'acme-shop' });
    s.onProfileRemoved!(store());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetch.mock.calls[1]![1]?.body as string)).toEqual({ shop: 'acme.myshopify.com', connectionId: 'acme-shop', removed: true });
  });

  it('wiring: outside a provisioned instance nothing is wired and nothing is sent', () => {
    const fetch = okFetch();
    const s = { onProfileRemoved: null as ((p: ApiProfile) => void) | null, knownProfiles: () => [store()] };
    expect(wireShopifyShopReports(s, { fetch, env: {} })).toBe(false);
    expect(s.onProfileRemoved).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('ApiStore.onProfileRemoved', () => {
  const dirs: string[] = [];
  const engines: EngineDb[] = [];
  afterEach(() => {
    for (const e of engines.splice(0)) { try { e.close(); } catch { /* ignore */ } }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function storeWithConnections(): ApiStore {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-shop-report-'));
    dirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    const s = new ApiStore();
    s.setConnectionStore(new ConnectionStore(engine));
    return s;
  }

  it('is told of a removed profile, as it was stored, and of nothing that was not removed', () => {
    const s = storeWithConnections();
    const seen: ApiProfile[] = [];
    s.onProfileRemoved = (p) => { seen.push(p); };
    const plain: ApiProfile = { id: 'plain', name: 'Plain', base_url: 'https://api.example.invalid', description: 'x' } as ApiProfile;
    expect(s.save(plain).ok).toBe(true);
    expect(s.remove('plain', undefined, { record: 'closing' })).toBe(true);
    expect(seen.map((p) => p.id)).toEqual(['plain']);
    expect(s.remove('plain', undefined, { record: 'closing' })).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it('forgetAll (the data-dir erasure) returns every profile that goes and reports none itself', () => {
    const s = storeWithConnections();
    const seen: string[] = [];
    for (const id of ['one', 'two']) expect(s.save({ id, name: id, base_url: `https://${id}.example.invalid`, description: 'x' } as ApiProfile).ok).toBe(true);
    s.onProfileRemoved = (p) => { seen.push(p.id); };
    expect(s.forgetAll().map((p) => p.id).sort()).toEqual(['one', 'two']);
    // The erasure route reports them, and only once it knows the stores were emptied.
    expect(seen).toEqual([]);
    expect(s.getAll()).toHaveLength(0);
  });
});
