/**
 * The refresh of a store connection that is being erased (`containment-erasure.ts`): refused at
 * its entry, whatever asked for it, and a refresh already out when the mark lands drops the token
 * it got instead of storing it. Real engine.db with its grant ledger; only the store's token
 * endpoint is stood in for.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StorePass } from './store-pass.js';
import type { TokenExchangeRequest, TokenExchangeResult } from './oauth-token-exchange.js';

const hold = vi.hoisted(() => ({
  dir: '',
  answer: null as null | (() => Promise<TokenExchangeResult>),
  calls: 0,
}));

vi.mock('./oauth-token-exchange.js', async (orig) => {
  const real = await orig<typeof import('./oauth-token-exchange.js')>();
  return {
    ...real,
    exchangeToken: async (_req: TokenExchangeRequest, _tc: unknown, _sent: unknown, _pass?: StorePass): Promise<TokenExchangeResult> => {
      hold.calls++;
      return hold.answer!();
    },
  };
});
vi.mock('./config.js', async (orig) => ({ ...(await orig<typeof import('./config.js')>()), getLynoxDir: () => hold.dir }));

import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { GrantLedger } from './grant-ledger.js';
import { ApiStore, accessTokenKey, refreshTokenKey, type ApiProfile } from './api-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { Containment } from './containment.js';
import { refreshStoreToken, resetStoreRefreshForTests, type StoreRefreshContext } from './store-token-refresh.js';

const ID = 'shop-acme';
const ORIGIN = 'https://acme.myshopify.com';
const KEY = 'vault-key-of-this-instance';
const SCOPE = 'read_products,write_products';
const bind = (id: string, origin: string, value: string): string => createHmac('sha256', KEY).update(`${id}|${origin}|${value}`).digest('hex');
const ENV = {
  LYNOX_SHOPIFY_EXCHANGE: '1',
  LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.example.invalid',
  LYNOX_MANAGED_INSTANCE_ID: 'inst-1',
  LYNOX_HTTP_SECRET: 's',
};
const RENEWED: TokenExchangeResult = { ok: true, status: 200, responseOk: true, text: JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, scope: SCOPE }) };

describe('the refresh of a store connection being erased', () => {
  let db: EngineDb;
  let store: ApiStore;
  let containment: Containment;
  const vault = new Map<string, string>();
  let savedEnv: Record<string, string | undefined>;

  const ctx = (): StoreRefreshContext => ({
    toolContext: {
      apiStore: store,
      exactClearance: { ensure: async () => ({ ok: true }), blockedNow: () => false, heldRefusal: () => null, reassert: async () => undefined } as never,
      storeBindingDigest: bind,
      shellIsolation: { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never,
      networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false,
      containment,
    },
    secretStore: { resolve: (n: string) => vault.get(n) ?? null, set: (n: string, v: string) => { vault.set(n, v); } } as never,
    principal: OWNER_PRINCIPAL,
  });
  const mark = (): void => {
    db.getDb().prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-1', 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')",
    ).run(ID);
  };
  const tokens = (): string => JSON.stringify([vault.get(accessTokenKey(ID)), vault.get(refreshTokenKey(ID)), store.get(ID)?.oauth_grant?.store_binding]);

  beforeEach(() => {
    hold.dir = mkdtempSync(join(tmpdir(), 'lynox-store-refresh-erasing-'));
    savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ENV);
    db = new EngineDb(join(hold.dir, 'engine.db'));
    containment = new Containment(db.getDb(), null);
    const conn = new ConnectionStore(db);
    store = new ApiStore();
    store.loadFromConnections(conn);
    store.setConnectionStore(conn);
    store.setGrantLedger(new GrantLedger(db.getDb()));
    store.setFingerprinter({
      keyCheck: 'check-k', ofValue: (v) => (v === '' ? '' : `k-${tokenFingerprint(v)}`), tokenOfValue: (v) => (v === '' ? '' : `t-${tokenFingerprint(v)}`),
      read: (name, hash) => hash(vault.get(name) ?? ''),
    });
    vault.clear();
    vault.set('SHOPIFY_CLIENT_ID', 'cid');
    vault.set('SHOPIFY_CLIENT_SECRET', 'csecret');
    vault.set(accessTokenKey(ID), 'at-old');
    vault.set(refreshTokenKey(ID), 'rt-old');
    const base: ApiProfile = {
      id: ID, name: 'Acme', base_url: ORIGIN, description: 'Acme store',
      auth: { type: 'oauth2', vault_keys: [], oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'SHOPIFY_CLIENT_ID', client_secret_key: 'SHOPIFY_CLIENT_SECRET', token_expires_at: Date.now() - 60_000, grant_type: 'refresh_token' } },
      custom_endpoint_ack: { accepted: true, hosts: ['acme.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
    } as ApiProfile;
    expect(store.save(base).ok).toBe(true);
    const written = [{ name: accessTokenKey(ID), fp: tokenFingerprint('at-old') }, { name: refreshTokenKey(ID), fp: tokenFingerprint('rt-old') }];
    expect(store.save({
      ...store.get(ID)!,
      oauth_grant: { origin: 'callback', state: 'connected', granted_scope: SCOPE.split(','), written, store_binding: bind(ID, ORIGIN, 'at-old'), minted_by: tokenFingerprint('cid'), minted_for: tokenFingerprint('rt-old') },
    }, undefined, { newConsent: true, consentRefresh: 'rt-old' }).ok).toBe(true);
    hold.calls = 0;
    hold.answer = async () => RENEWED;
    resetStoreRefreshForTests();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    db.close();
    rmSync(hold.dir, { recursive: true, force: true });
  });

  it('the control: without a mark the refresh renews and stores the new token', async () => {
    expect(await refreshStoreToken(ID, 'due', ctx())).toBe('renewed');
    expect(vault.get(accessTokenKey(ID))).toBe('at-new');
  });

  for (const trigger of ['due', 'unauthorized'] as const) {
    it(`a ${trigger} refresh under the mark answers erasing, sends nothing and leaves the stored token as it was (kills: drop the refresh refusal)`, async () => {
      mark();
      const before = tokens();
      expect(await refreshStoreToken(ID, trigger, ctx())).toBe('erasing');
      expect(hold.calls).toBe(0);
      expect(tokens()).toBe(before);
    });
  }

  it('a refresh out when the mark lands drops the token it got at the write', async () => {
    hold.answer = async () => { mark(); return RENEWED; };
    const before = tokens();
    expect(await refreshStoreToken(ID, 'due', ctx())).toBe('erasing');
    expect(hold.calls).toBe(1);
    expect(tokens()).toBe(before);
    expect(vault.get(accessTokenKey(ID))).toBe('at-old');
  });

  it('the refusal at the entry is asked before the refresh window, so a refusal is never answered from an earlier refresh', async () => {
    expect(await refreshStoreToken(ID, 'due', ctx())).toBe('renewed');
    mark();
    expect(await refreshStoreToken(ID, 'unauthorized', ctx())).toBe('erasing');
    expect(hold.calls).toBe(1);
  });
});
