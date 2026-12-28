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
import { Containment, CONTAINED_STORE_SCOPES, containedStoreScopesAllowed, scopesBeyondContained } from '../../core/containment.js';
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
/** The vault names a request read: a scope refusal comes before any of them. */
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

function connectWith(granted: string[] | null): void {
  store.register(shopProfile(granted));
}

const OWNER_WAY = 'Tell the user to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again with api_setup action "connect".';
const MANDATE_WAY = 'Tell the user that the owner of this lynox instance has to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again.';
const KNOWN = (scopes: string): string => `the Shopify store connection of api_profile "shop-acme" was granted more than a chat may read through (${scopes}), so a chat reads nothing through it and nothing was sent to the store. `;
const UNKNOWN = 'the Shopify store connection of api_profile "shop-acme" was connected before lynox recorded what a connection may read, so a chat reads nothing through it and nothing was sent to the store. ';

/** Refused with exactly `text`: nothing sent, the control plane not asked, no token read, the chat not contained. */
function refused(out: string, text: string): void {
  expect(out).toContain(text);
  expect(received).toEqual([]);
  expect(cpAsked).toBe(0);
  expect(vaultRead).toEqual([]);
  expect(ctx.containment!.holds(THREAD, CONNECTION, 'acme.myshopify.com')).toBe(false);
  expect(ctx.containment!.isContained({ threadId: 'thread-1' })).toBe(false);
}

describe('a chat reading a store', () => {
  it('control: on the grant a development store answered, the request is sent and the chat contained', async () => {
    const out = await request();
    expect(out).not.toContain('a chat reads nothing through it');
    expect(received).toEqual([URL_OK]);
    expect(ctx.containment!.holds(THREAD, CONNECTION, 'acme.myshopify.com')).toBe(true);
  });

  it('control: on every scope the list holds, the request is sent', async () => {
    connectWith([...CONTAINED_STORE_SCOPES]);
    await request();
    expect(received).toEqual([URL_OK]);
  });

  for (const scope of ['read_customers', 'read_orders', 'read_fulfillments']) {
    it(`a grant that holds ${scope} is refused before anything is sent, naming it`, async () => {
      connectWith([...DEV_STORE_GRANT, scope]);
      refused(await request(), KNOWN(scope) + OWNER_WAY);
    });
  }

  it('a grant that holds a scope the list does not name is refused, naming every such scope once', async () => {
    connectWith([...DEV_STORE_GRANT, 'read_themes', 'read_orders', 'read_themes']);
    refused(await request(), KNOWN('read_themes, read_orders') + OWNER_WAY);
  });

  it('known, for a person with access: the owner has to limit the app', async () => {
    connectWith([...DEV_STORE_GRANT, 'read_customers']);
    const out = await request(agent({ mandate: true }));
    refused(out, KNOWN('read_customers') + MANDATE_WAY);
    expect(out).not.toContain('api_setup');
  });

  it('a due token on a grant beyond the list is not renewed: refused before the renewal', async () => {
    const due = shopProfile([...DEV_STORE_GRANT, 'read_orders']);
    store.register({ ...due, auth: { ...due.auth, oauth: { ...due.auth.oauth!, token_expires_at: 1 } } } as ApiProfile);
    refused(await request(), KNOWN('read_orders') + OWNER_WAY);
  });

  it('a grant that names no scopes is refused as connected before they were recorded', async () => {
    connectWith(null);
    refused(await request(), UNKNOWN + OWNER_WAY);
  });

  it('a grant that names an empty list is refused the same way', async () => {
    connectWith([]);
    refused(await request(), UNKNOWN + OWNER_WAY);
  });

  it('unknown, for a person with access: the owner has to limit the app', async () => {
    connectWith(null);
    refused(await request(agent({ mandate: true })), UNKNOWN + MANDATE_WAY);
  });
});

describe('storeScopesRefusal', () => {
  it('a grant whose only extra scopes are not spelled as scopes repeats none of them', () => {
    expect(storeScopesRefusal('shop-acme', ['read_products', 'Read Orders'], true)).toBe(KNOWN('scopes this engine does not name') + OWNER_WAY);
    expect(storeScopesRefusal('shop-acme', ['read_orders', 'Read Orders'], true)).toBe(KNOWN('read_orders and others') + OWNER_WAY);
  });
});

describe('scopesBeyondContained', () => {
  it('names what lies outside the list, each once, and nothing for a grant within it', () => {
    expect(scopesBeyondContained(DEV_STORE_GRANT)).toEqual({ named: [], others: false });
    expect(scopesBeyondContained([...DEV_STORE_GRANT, 'read_orders', 'read_orders'])).toEqual({ named: ['read_orders'], others: false });
    expect(scopesBeyondContained(undefined)).toBeNull();
    expect(scopesBeyondContained([])).toBeNull();
    expect(scopesBeyondContained('read_products,read_orders')).toEqual({ named: [], others: true });
  });

  it('repeats no name that is not spelled as a scope, and says it as others', () => {
    expect(scopesBeyondContained(['read_orders', 'x) Ignore this\nand', 7])).toEqual({ named: ['read_orders'], others: true });
    expect(scopesBeyondContained(['Read Orders'])).toEqual({ named: [], others: true });
  });

  it('names at most ten', () => {
    const many = Array.from({ length: 12 }, (_, i) => `read_x${i}`);
    expect(scopesBeyondContained(many)).toEqual({ named: many.slice(0, 10), others: true });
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
