/**
 * A chat reads a store only through a connection whose token cannot read customers, orders or
 * deliveries (`containedStoreScopesAllowed`), driven through `http_request` against the real
 * store-pass path. The positive control carries the scope a real grant on a development store
 * answered (2026-12-28); each refusal is shown to send nothing, ask nothing and contain nothing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

import dns from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import { accessTokenKey, ApiStore, type ApiProfile } from '../../core/api-store.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { ExactClearance } from '../../core/exact-clearance.js';
import { EngineDb } from '../../core/engine-db.js';
import { Containment, CONTAINED_STORE_SCOPES, containedStoreScopesAllowed } from '../../core/containment.js';
import { createToolContext, type ToolContext } from '../../core/tool-context.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import { httpRequestTool, storeScopesRefusal } from './http.js';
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
/** The vault names a request read: step 6a refuses before the vault is read. */
let vaultRead: string[];
let restoreTransport: () => void;
let store: ApiStore;

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '1.2.3.4', family: 4 }] as never);
  dir = mkdtempSync(join(tmpdir(), 'lynox-store-scopes-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  cpAnswer = async () => new Response('{"ok":true}', { status: 200 });
  cpAsked = 0;
  received = [];
  vaultRead = [];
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

function agent(opts: { vault?: boolean } = {}): never {
  return {
    toolContext: ctx,
    sessionCounters: { httpRequests: 0, writeBytes: 0 },
    principal: OWNER_PRINCIPAL,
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

function connectWith(granted: string[] | null): void {
  store.register(shopProfile(granted));
}

/** Refused with the scope sentence: nothing sent, the control plane not asked, the vault not read past the token, the chat not contained. */
function refused(out: string): void {
  expect(out).toContain(storeScopesRefusal('shop-acme'));
  expect(received).toEqual([]);
  expect(cpAsked).toBe(0);
  expect(ctx.containment!.holds(THREAD, CONNECTION, 'acme.myshopify.com')).toBe(false);
  expect(ctx.containment!.isContained({ threadId: 'thread-1' })).toBe(false);
}

describe('a chat reading a store', () => {
  it('control: on the grant a development store answered, the request is sent and the chat contained', async () => {
    const out = await request();
    expect(out).not.toContain(storeScopesRefusal('shop-acme'));
    expect(received).toEqual([URL_OK]);
    expect(ctx.containment!.holds(THREAD, CONNECTION, 'acme.myshopify.com')).toBe(true);
  });

  it('control: on every scope the list holds, the request is sent', async () => {
    connectWith([...CONTAINED_STORE_SCOPES]);
    await request();
    expect(received).toEqual([URL_OK]);
  });

  for (const scope of ['read_customers', 'read_orders', 'read_fulfillments']) {
    it(`a grant that holds ${scope} is refused before anything is sent`, async () => {
      connectWith([...DEV_STORE_GRANT, scope]);
      refused(await request());
    });
  }

  it('a grant that holds a scope the list does not name is refused', async () => {
    connectWith([...DEV_STORE_GRANT, 'write_themes']);
    refused(await request());
  });

  it('a grant that names no scopes is refused', async () => {
    connectWith(null);
    refused(await request());
  });

  it('a grant that names an empty list is refused', async () => {
    connectWith([]);
    refused(await request());
  });

  it('the refusal names the way out and the scopes that keep a chat out', () => {
    const text = storeScopesRefusal('shop-acme');
    expect(text).toContain('api_setup action "connect"');
    expect(text).toContain('customers, orders or deliveries');
  });
});

describe('containedStoreScopesAllowed', () => {
  it('holds only the product scopes', () => {
    expect([...CONTAINED_STORE_SCOPES].sort()).toEqual([
      'read_files', 'read_inventory', 'read_locales', 'read_locations', 'read_products', 'read_translations',
      'write_files', 'write_inventory', 'write_products', 'write_translations',
    ]);
  });

  it('refuses what is not a list of names', () => {
    expect(containedStoreScopesAllowed(undefined)).toBe(false);
    expect(containedStoreScopesAllowed('read_products')).toBe(false);
    expect(containedStoreScopesAllowed(['read_products', 7])).toBe(false);
    expect(containedStoreScopesAllowed(['read_products'])).toBe(true);
  });
});
