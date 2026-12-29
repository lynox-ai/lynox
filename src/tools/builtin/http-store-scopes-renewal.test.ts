/**
 * The scope bound of a chat's store read around a due token's renewal: asked before the renewal
 * starts, and asked again on the profile as read after it, where a connect may have saved a wider
 * grant with its own token and binding while the renewal waited. The renewal is a stand-in that
 * records its calls and can save such a grant; everything else is the real store-pass path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

/** What the stand-in renewal does while it runs, set by a test. */
const duringRenewal: { run: () => void } = { run: () => undefined };
const renewals: string[] = [];
vi.mock('../../core/store-token-refresh.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../core/store-token-refresh.js')>();
  return {
    ...real,
    refreshStoreToken: async (profileId: string, trigger: string) => {
      renewals.push(`${profileId}:${trigger}`);
      duringRenewal.run();
      return 'not-run' as const;
    },
  };
});

import dns from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import { accessTokenKey, ApiStore, type ApiProfile } from '../../core/api-store.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { ExactClearance } from '../../core/exact-clearance.js';
import { EngineDb } from '../../core/engine-db.js';
import { Containment } from '../../core/containment.js';
import { createToolContext, type ToolContext } from '../../core/tool-context.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import { attachChatReadCredential, httpRequestTool, storeScopesRefusal } from './http.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';

/** The `scope` a development store's token answer named on 2026-12-28, as the callback records it. */
const DEV_STORE_GRANT = 'write_products,write_files,write_translations,read_locales'.split(',');

const ORIGIN = 'https://acme.myshopify.com';
const URL_OK = `${ORIGIN}/admin/api/2025-10/shop.json`;
const TOKEN = 'shpat-store-value';
const KEY = 'vault-key-of-this-instance';
const bind = (id: string, origin: string, value: string): string => createHmac('sha256', KEY).update(`${id}|${origin}|${value}`).digest('hex');

const ENV = {
  LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.example.invalid',
  LYNOX_MANAGED_INSTANCE_ID: 'inst-1',
  LYNOX_HTTP_SECRET: 's',
};

function shopProfile(granted: string[] | null = DEV_STORE_GRANT): ApiProfile {
  return {
    id: 'shop-acme', name: 'Acme', base_url: ORIGIN, description: 'stub',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: ['acme.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
    oauth_grant: { origin: 'callback', state: 'connected', ...(granted !== null ? { granted_scope: granted } : {}), store_binding: bind('shop-acme', ORIGIN, TOKEN) },
  } as ApiProfile;
}

let dir: string;
let engineDb: EngineDb;
let ctx: ToolContext;
let cpAnswer: () => Promise<Response>;
let cpAsked: number;
let received: string[];
/** The vault names a request read: a scope refusal comes before any of them. */
let vaultRead: string[];
let restoreTransport: () => void;
let store: ApiStore;

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '1.2.3.4', family: 4 }] as never);
  dir = mkdtempSync(join(tmpdir(), 'lynox-store-scopes-renewal-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  cpAnswer = async () => new Response('{"ok":true}', { status: 200 });
  cpAsked = 0;
  received = [];
  vaultRead = [];
  renewals.length = 0;
  duringRenewal.run = () => undefined;
  store = new ApiStore();
  store.register(shopProfile());
  ctx = createToolContext({});
  ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
  ctx.apiStore = store;
  ctx.exactClearance = new ExactClearance(
    { url: 'https://cp.example.invalid', instanceId: 'inst-1', secret: 's' },
    { isSet: () => false, set: () => undefined },
    { fetch: (async () => { cpAsked++; return cpAnswer(); }) as unknown as typeof fetch },
  );
  ctx.storeBindingDigest = bind;
  ctx.containment = new Containment(engineDb.getDb(), null);
  ctx.vaultNameBindings = bindingsAsMigrated(store);
  ctx.threadStore = { getThread: (id: string) => ({ id, skip_extraction: 1 }), updateThread: () => undefined } as never;
  restoreTransport = setPinnedTransportForTests(async (input) => {
    received.push(input.url);
    return new Response('{"shop":{"name":"Acme"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(() => {
  restoreTransport();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const MANDATE = Object.freeze({ kind: 'mandate' as const, email: 'helper@example.invalid', label: 'Helper', mandateId: 'm-1' });

function agent(opts: { vault?: boolean; mandate?: boolean } = {}): never {
  return {
    toolContext: ctx,
    sessionCounters: { httpRequests: 0, writeBytes: 0 },
    principal: opts.mandate === true ? MANDATE : OWNER_PRINCIPAL,
    currentThreadId: 'thread-1',
    governingContract: () => ({ contract: undefined, withheld: 'none' }),
    ...(opts.vault === false ? {} : {
      secretStore: {
        resolve: (n: string) => { vaultRead.push(n); return n === accessTokenKey('shop-acme') ? TOKEN : null; },
        containsSecret: () => false,
        maskSecrets: (t: string) => t,
        listNames: () => [accessTokenKey('shop-acme')],
      },
    }),
  } as never;
}

async function request(a: never = agent()): Promise<string> {
  try {
    return await httpRequestTool.handler({ url: URL_OK, method: 'GET', headers: {} }, a);
  } catch (err) {
    if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
    return `thrown: ${err instanceof Error ? err.message : String(err)}`;
  }
}

const THREAD = { kind: 'thread' as const, id: 'thread-1' };
const CONNECTION = { kind: 'api', connectionId: 'shop-acme' };
const OWNER_WAY = 'Tell the user to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again with api_setup action "connect".';

/** A profile whose token is due, with `granted` recorded. */
function dueProfile(granted: string[]): ApiProfile {
  const p = shopProfile(granted);
  return { ...p, auth: { ...p.auth, oauth: { ...p.auth.oauth!, token_expires_at: 1 } } } as ApiProfile;
}

describe('a chat reading a store whose token is due', () => {
  it('control: on the dev-store grant, the renewal runs and the request is sent', async () => {
    store.register(dueProfile(DEV_STORE_GRANT));
    await request();
    expect(renewals).toEqual(['shop-acme:due']);
    expect(received).toEqual([URL_OK]);
  });

  it('on a grant beyond the list, the renewal does not start and nothing is sent', async () => {
    store.register(dueProfile([...DEV_STORE_GRANT, 'read_orders']));
    const out = await request();
    expect(out).toContain('was granted more than a chat may read through (read_orders)');
    expect(renewals).toEqual([]);
    expect(vaultRead).toEqual([]);
    expect(received).toEqual([]);
  });

  it('a wider grant a connect saved while the renewal waited is refused, before the token is read', async () => {
    store.register(dueProfile(DEV_STORE_GRANT));
    // The connect's save: a wider grant, with a binding over the same token, so the binding check holds.
    duringRenewal.run = () => { store.register(shopProfile([...DEV_STORE_GRANT, 'read_customers'])); };
    const out = await request();
    expect(renewals).toEqual(['shop-acme:due']);
    expect(out).toContain(`the Shopify store connection of api_profile "shop-acme" was granted more than a chat may read through (read_customers), so a chat reads nothing through it and nothing was sent to the store. ${OWNER_WAY}`);
    expect(vaultRead).toEqual([]);
    expect(received).toEqual([]);
    expect(cpAsked).toBe(0);
    expect(ctx.containment!.holds(THREAD, CONNECTION, 'acme.myshopify.com')).toBe(false);
  });

  it('a read the engine sends for the chat reports the wider grant a connect saved while the renewal waited', async () => {
    store.register(dueProfile(DEV_STORE_GRANT));
    duringRenewal.run = () => { store.register(shopProfile([...DEV_STORE_GRANT, 'read_customers'])); };
    const out: Parameters<typeof attachChatReadCredential>[5] = {};
    const got = await attachChatReadCredential(URL_OK, {}, 'GET', ctx, agent(), out);
    expect(got).toBeNull();
    expect(renewals).toEqual(['shop-acme:due']);
    // The grant as read after the renewal, not the one the attach began with.
    expect(out!.scopes).toEqual({ granted: [...DEV_STORE_GRANT, 'read_customers'] });
    expect(vaultRead).toEqual([]);
    expect(received).toEqual([]);
  });
});
