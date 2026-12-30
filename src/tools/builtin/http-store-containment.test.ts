/**
 * The containment at the credential funnel (`http.ts › mintStorePassFor`): a request to a store
 * contains its thread or its bulk run after every refusal and before its pass exists, and is
 * refused when it has no container or its row cannot be written. Driven through `http_request`
 * with a stub store that looks at the record when the request arrives, and through
 * `attachStoredCredential` for a bulk run.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

// The mint, observed: what the record said at the moment the pass was made.
const minted = vi.hoisted(() => ({ sawContained: [] as boolean[], probe: null as null | (() => boolean) }));
vi.mock('../../core/store-pass.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/store-pass.js')>();
  return {
    ...actual,
    mintStorePass: (...args: Parameters<typeof actual.mintStorePass>) => {
      minted.sawContained.push(minted.probe?.() ?? false);
      return actual.mintStorePass(...args);
    },
  };
});

const renewal = vi.hoisted(() => ({ result: false as boolean | 'client-misnamed' | 'dead' | 'ineligible', urls: [] as string[] }));
vi.mock('../../core/store-token-refresh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/store-token-refresh.js')>();
  return {
    ...actual,
    refreshStoreToken: async (id: string, trigger: string) => { renewal.urls.push(`${id}:${trigger}`); return renewal.result === 'client-misnamed' || renewal.result === 'dead' || renewal.result === 'ineligible' ? renewal.result : renewal.result ? 'renewed' : 'not-run'; },
  };
});

import dns from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import { accessTokenKey, ApiStore, type ApiProfile } from '../../core/api-store.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { ExactClearance } from '../../core/exact-clearance.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { Containment, CONTAINED_WRITE_REFUSAL_AT_SEND as CONTAINED_WRITE_REFUSAL } from '../../core/containment.js';
import type { ContainmentMirror } from '../../core/history-markers.js';
import { createToolContext, type ToolContext } from '../../core/tool-context.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import { attachStoredCredential, httpRequestTool, namesShopifyWebhook, queryOnlyNote, shopifyGraphqlRead, SHOPIFY_TRANSLATION_WRITE_REFUSAL, SHOPIFY_WEBHOOK_REFUSAL, storeAttachRefusal } from './http.js';
import { SHOPIFY_NOT_CLEARED, SHOPIFY_NOT_SET_UP, SHOPIFY_SELF_HOSTED, SHOPIFY_UNCONFIRMED, STORE_HOST_CHANGED, STORE_SECOND_CONNECTION } from '../../core/shopify-host.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';
import { shopifyAdminApiVersion } from '../../core/shopify-graphql.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import { HTTP_DIALOG } from '../dialog-text.js';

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

function shopProfile(): ApiProfile {
  return {
    id: 'shop-acme', name: 'Acme', base_url: ORIGIN, description: 'stub',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: ['acme.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
    oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind('shop-acme', ORIGIN, TOKEN) },
  } as ApiProfile;
}

let dir: string;
let engineDb: EngineDb;
let containment: Containment;
let ctx: ToolContext;
let cpAnswer: () => Response;
/** How often the control plane was asked: its clearance records the instance, so a request refused for a reason that writes nothing must not reach it. */
let cpAsked: number;
let skipSet: string[];
let restoreTransport: () => void;
/** What the stub store saw of the record when each request arrived. */
let atReceipt: { url: string; contained: boolean }[];
let storeAnswer: () => Promise<Response>;

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '1.2.3.4', family: 4 }] as never);
  dir = mkdtempSync(join(tmpdir(), 'lynox-funnel-contained-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
  cpAnswer = () => new Response('{"ok":true}', { status: 200 });
  cpAsked = 0;
  skipSet = [];
  atReceipt = [];
  minted.sawContained = [];
  minted.probe = () => containment.isContained({ threadId: 'thread-1', bulkRunId: 'run-1' });
  storeAnswer = async () => new Response('{"shop":{"name":"Acme"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  const store = new ApiStore();
  store.register(shopProfile());
  ctx = createToolContext({});
  // The process's shell mode (`shell-isolation.ts`): a store pass needs the sidecar.
  ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
  ctx.apiStore = store;
  ctx.exactClearance = new ExactClearance(
    { url: 'https://cp.example.invalid', instanceId: 'inst-1', secret: 's' },
    { isSet: () => false, set: () => undefined },
    { fetch: (async () => { cpAsked++; return cpAnswer(); }) as unknown as typeof fetch },
  );
  ctx.storeBindingDigest = bind;
  ctx.containment = containment;
  ctx.vaultNameBindings = bindingsAsMigrated(store);
  ctx.threadStore = {
    getThread: (id: string) => ({ id, skip_extraction: skipSet.includes(id) ? 1 : 0 }),
    updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (u.skip_extraction === true) skipSet.push(id); },
  } as never;
  restoreTransport = setPinnedTransportForTests(async (input) => {
    atReceipt.push({ url: input.url, contained: containment.isContained({ threadId: 'thread-1' }) || containment.isContained({ threadId: 'thread-parent' }) });
    return storeAnswer();
  });
});

afterEach(() => {
  restoreTransport();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function agent(thread: { current?: string; origin?: string }): never {
  return {
    toolContext: ctx,
    sessionCounters: { httpRequests: 0, writeBytes: 0 },
    principal: OWNER_PRINCIPAL,
    currentThreadId: thread.current,
    originThreadId: thread.origin,
    governingContract: () => ({ contract: undefined, withheld: 'none' }),
    secretStore: {
      resolve: (n: string) => (n === accessTokenKey('shop-acme') ? TOKEN : null),
      containsSecret: () => false,
      maskSecrets: (t: string) => t,
      listNames: () => [accessTokenKey('shop-acme')],
    },
  } as never;
}

async function request(a: never, headers: Record<string, string> = {}): Promise<string> {
  try {
    return await httpRequestTool.handler({ url: URL_OK, method: 'GET', headers }, a);
  } catch (err) {
    if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
    return `thrown: ${err instanceof Error ? err.message : String(err)}`;
  }
}

const hostRows = (): { container_kind: string; container_id: string; connection_id: string; host: string }[] =>
  engineDb.getDb().prepare('SELECT container_kind, container_id, connection_id, host FROM contained_store_host ORDER BY container_kind, container_id, connection_id, host').all() as never;
const containedRows = (): { container_kind: string; container_id: string; kind: string; connection_id: string }[] =>
  engineDb.getDb().prepare('SELECT container_kind, container_id, kind, connection_id FROM contained').all() as never;

describe('a 401 from the store', () => {
  const NOTE = 'The access token for this store had expired and the engine has renewed it. Send the same request once more';
  beforeEach(() => {
    renewal.result = false;
    renewal.urls = [];
    // A preset profile records its token URL for display, which is what the OAuth2 reminder reads.
    const store = new ApiStore();
    const p = shopProfile();
    store.register({ ...p, auth: { ...p.auth, oauth: { ...p.auth!.oauth, token_url: `${ORIGIN}/admin/oauth/access_token`, grant_type: 'refresh_token' } } } as ApiProfile);
    ctx.apiStore = store;
    ctx.vaultNameBindings = bindingsAsMigrated(store);
  });
  const REMINDER = /fetch_token|re-authoriz|authorize/i;

  it('asks the engine to renew the store\'s token, and tells the model to send once more when it did', async () => {
    renewal.result = true;
    storeAnswer = async () => new Response('{"errors":"[API] Invalid API key or access token"}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(renewal.urls).toEqual(['shop-acme:unauthorized']);
    expect(out).toContain(NOTE);
    // And not the reminder that says the opposite (connect again, fetch a token).
    expect(out.slice(out.indexOf(NOTE))).not.toMatch(REMINDER);
    // The engine does not send it again itself: one request reached the store.
    expect(atReceipt).toHaveLength(1);
  });

  const NOT_THIS_TIME = 'The engine did not renew the access token for this store this time. Send the same request once more; if the store answers 401 again, tell the user';

  it('a renewal that did not run this time says to send once more, and gives no advice to connect again', async () => {
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(renewal.urls).toEqual(['shop-acme:unauthorized']);
    expect(out).not.toContain(NOTE);
    expect(out).toContain(NOT_THIS_TIME);
    expect(out.slice(out.indexOf(NOT_THIS_TIME))).not.toMatch(REMINDER);
    expect(out).not.toContain('Agent reminder');
  });

  it('a connection the renewal ended keeps the reminder, and says nothing of sending once more', async () => {
    renewal.result = 'dead';
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(renewal.urls).toEqual(['shop-acme:unauthorized']);
    expect(out).not.toContain(NOTE);
    expect(out).not.toContain(NOT_THIS_TIME);
    expect(out).toMatch(REMINDER);
  });

  it('names a client under other names instead of the reminder, which would say to connect again', async () => {
    renewal.result = 'client-misnamed';
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toContain('the store\'s access could not be renewed');
    expect(out).toContain('api_setup action "update"');
    expect(out).not.toContain('nothing was sent to the store');
    expect(out.slice(out.indexOf('could not be renewed'))).not.toMatch(REMINDER);
  });

  it('asks for no renewal on an answer that is not a 401', async () => {
    renewal.result = true;
    const out = await request(agent({ current: 'thread-1' }));
    expect(renewal.urls).toEqual([]);
    expect(out).not.toContain(NOTE);
  });
});

describe('a 401 from the store, for a built-in provider\'s profile that records no token URL', () => {
  const NOT_THIS_TIME = 'The engine did not renew the access token for this store this time. Send the same request once more; if the store answers 401 again, tell the user';
  beforeEach(() => {
    renewal.result = false;
    renewal.urls = [];
    const store = new ApiStore();
    store.register(shopProfile());
    ctx.apiStore = store;
    ctx.vaultNameBindings = bindingsAsMigrated(store);
  });

  it('a renewal that did not run this time gives no advice to connect again', async () => {
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(renewal.urls).toEqual(['shop-acme:unauthorized']);
    expect(out).toContain(NOT_THIS_TIME);
    expect(out).not.toContain('Agent reminder');
    expect(out.slice(out.indexOf(NOT_THIS_TIME))).not.toMatch(/api_setup[^.]*connect/i);
  });

  it('a connection that cannot be renewed as it stands says to connect again, and nothing of sending once more', async () => {
    renewal.result = 'ineligible';
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(renewal.urls).toEqual(['shop-acme:unauthorized']);
    expect(out).not.toContain(NOT_THIS_TIME);
    expect(out).toContain('To connect it, call api_setup with action "connect" and id "shop-acme"');
  });

  it('a connection the renewal ended says nothing of sending once more, and says to connect again', async () => {
    renewal.result = 'dead';
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).not.toContain(NOT_THIS_TIME);
    // The way that still works is named: connect again.
    expect(out).toContain('To connect it, call api_setup with action "connect" and id "shop-acme"');
  });
});

describe('a request to the store under a thread', () => {
  it('contains the thread before the pass is minted, and the store sees the record when the request arrives', async () => {
    const out = await request(agent({ current: 'thread-1' }));
    expect(atReceipt, out).toEqual([{ url: URL_OK, contained: true }]);
    expect(minted.sawContained).toEqual([true]);
    expect(containedRows()).toEqual([{ container_kind: 'thread', container_id: 'thread-1', kind: 'api', connection_id: 'shop-acme' }]);
    // And the thread's private flag, so the readers of private mode stand down too.
    expect(skipSet).toEqual(['thread-1']);
    // The positive control for the `cpAsked` asserts below: a request that is sent asks once.
    expect(cpAsked).toBe(1);
  });

  it('a spawned child, which has no thread of its own, contains the chat it was spawned from', async () => {
    await request(agent({ origin: 'thread-parent' }));
    expect(atReceipt).toHaveLength(1);
    expect(containedRows()).toEqual([{ container_kind: 'thread', container_id: 'thread-parent', kind: 'api', connection_id: 'shop-acme' }]);
  });

  it('a chat that holds the connection at another store host is refused, and nothing is sent', async () => {
    containment.contain({ kind: 'thread', id: 'thread-1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    engineDb.getDb().prepare("DELETE FROM contained_store_host").run();
    engineDb.getDb().prepare("INSERT INTO contained_store_host VALUES ('thread', 'thread-1', 'api', 'shop-acme', 'other.myshopify.com', datetime('now'))").run();
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toContain(STORE_HOST_CHANGED);
    expect(atReceipt).toEqual([]);
    expect(cpAsked).toBe(0);
  });

  it('a chat that holds the connection at the unknown host alone reads on, and is bound to the host it read at', async () => {
    // A chat of before hosts were recorded: its row and the unknown host alone.
    engineDb.getDb().prepare("INSERT INTO contained VALUES ('thread', 'thread-1', 'api', 'shop-acme', datetime('now'))").run();
    engineDb.getDb().prepare("INSERT INTO contained_store_host VALUES ('thread', 'thread-1', 'api', 'shop-acme', '?', datetime('now'))").run();
    await request(agent({ current: 'thread-1' }));
    expect(atReceipt).toHaveLength(1);
    expect(hostRows()).toEqual([
      { container_kind: 'thread', container_id: 'thread-1', connection_id: 'shop-acme', host: '?' },
      { container_kind: 'thread', container_id: 'thread-1', connection_id: 'shop-acme', host: 'acme.myshopify.com' },
    ]);
    expect(containment.attachRefusal({ kind: 'thread', id: 'thread-1' }, { kind: 'api', connectionId: 'shop-acme' }, 'other.myshopify.com')).toBe('other_host');
  });

  it('a request that fails at the store leaves the thread contained', async () => {
    storeAnswer = async () => { throw new Error('connection reset'); };
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/connection reset|failed/i);
    expect(atReceipt).toHaveLength(1);
    expect(containment.isContained({ threadId: 'thread-1' })).toBe(true);
  });
});

describe('a refused request contains nothing', () => {
  it('a refusal before the funnel\'s end (a credential header the model wrote)', async () => {
    const out = await request(agent({ current: 'thread-1' }), { 'X-Shopify-Access-Token': 'mine' });
    // The refusal names the header to remove, as the fixed set spells it.
    expect(out).toContain('may not carry a credential header of its own (x-shopify-access-token). Remove it;');
    expect(out).not.toContain('<unprintable>');
    expect(containedRows()).toEqual([]);
    expect(skipSet).toEqual([]);
    expect(atReceipt).toEqual([]);
  });

  it('the control plane\'s refusal', async () => {
    cpAnswer = () => new Response('{"ok":false,"reason":"below_floor"}', { status: 200 });
    await request(agent({ current: 'thread-1' }));
    expect(containedRows()).toEqual([]);
    expect(minted.sawContained).toEqual([]);
    expect(atReceipt).toEqual([]);
  });

  it('a binding that does not hold', async () => {
    ctx.storeBindingDigest = () => 'f'.repeat(64);
    await request(agent({ current: 'thread-1' }));
    expect(containedRows()).toEqual([]);
    expect(atReceipt).toEqual([]);
  });
});

describe('no container, or no record, means no request', () => {
  it('an agent with no chat (a saved workflow run without one) is refused before the control plane is asked, and the pass is never minted', async () => {
    const out = await request(agent({}));
    expect(out).toMatch(/sent only for a chat or a bulk run, and this one runs for neither/);
    expect(cpAsked).toBe(0);
    expect(minted.sawContained).toEqual([]);
    expect(atReceipt).toEqual([]);
    expect(containedRows()).toEqual([]);
  });

  it('a containment row that cannot be written refuses', async () => {
    engineDb.getDb().exec('DROP TRIGGER contained_written_once; DROP TABLE contained;');
    minted.probe = () => false;
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/could not record that this chat or run reads the store/);
    expect(minted.sawContained).toEqual([]);
    expect(atReceipt).toEqual([]);
    // Nor is the private flag set for a request that never left.
    expect(skipSet).toEqual([]);
  });

  it('a copy in history.db that does not hold refuses: the funnel reads both records back', async () => {
    // A write the copy swallows, as `INSERT OR IGNORE` does with a refused row (cut S3-E).
    const swallowing = { write: () => undefined, connections: () => [], has: () => false, threadIds: () => new Set() } as unknown as ContainmentMirror;
    ctx.containment = new Containment(engineDb.getDb(), swallowing);
    minted.probe = () => false;
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/could not record that this chat or run reads the store/);
    expect(minted.sawContained).toEqual([]);
    expect(atReceipt).toEqual([]);
  });

  it('a private flag that cannot be written refuses, and the containment row stays', async () => {
    ctx.threadStore = { getThread: () => ({ skip_extraction: 0 }), updateThread: () => { throw new Error('history.db is locked'); } } as never;
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/could not record/);
    expect(atReceipt).toEqual([]);
    expect(containment.isContained({ threadId: 'thread-1' })).toBe(true);
  });

  it('a thread row that does not exist, whose update changes nothing and throws nothing, refuses', async () => {
    ctx.threadStore = { getThread: () => undefined, updateThread: () => undefined } as never;
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/could not record/);
    expect(atReceipt).toEqual([]);
    expect(containment.isContained({ threadId: 'thread-1' })).toBe(true);
  });

  it('no thread store refuses a thread\'s request', async () => {
    ctx.threadStore = null;
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/could not record/);
    expect(atReceipt).toEqual([]);
    expect(cpAsked).toBe(0);
  });

  it('no containment store refuses', async () => {
    ctx.containment = null;
    const out = await request(agent({ current: 'thread-1' }));
    expect(out).toMatch(/could not record/);
    expect(atReceipt).toEqual([]);
    expect(cpAsked).toBe(0);
  });
});

describe('a bulk run\'s request (attachStoredCredential)', () => {
  const attach = async (runId: string, over: Partial<{ containment: Containment | null }> = {}): Promise<{ attached: Awaited<ReturnType<typeof attachStoredCredential>>; pass: unknown }> => {
    const out: { pass?: unknown } = {};
    const attached = await attachStoredCredential(URL_OK, {}, false, { hostPolicy: { networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false }, 
      apiStore: ctx.apiStore!,
      secretStore: { resolve: (n: string) => (n === accessTokenKey('shop-acme') ? TOKEN : null) } as never,
      principal: OWNER_PRINCIPAL, mandateEnds: null, secretReleases: null,
      exactClearance: ctx.exactClearance, storeBindingDigest: ctx.storeBindingDigest,
      containment: over.containment === undefined ? containment : over.containment,
      vaultNameBindings: ctx.vaultNameBindings,
      shellIsolation: ctx.shellIsolation,
    }, { bulkRunId: runId }, out as never);
    return { attached, pass: out.pass };
  };

  it('contains the run, not a thread, before the pass is minted', async () => {
    const r = await attach('run-1');
    expect(r.attached).not.toBeNull();
    expect(r.pass).toBeDefined();
    expect(minted.sawContained).toEqual([true]);
    expect(containedRows()).toEqual([{ container_kind: 'bulk_run', container_id: 'run-1', kind: 'api', connection_id: 'shop-acme' }]);
    expect(skipSet).toEqual([]);
  });

  it('a run planned in a clean chat that then reads the store contains the run and leaves the chat clean', async () => {
    // The rule is read at the run's insert: a contained planning chat passes its containment
    // on, but what the run reads later does not flow back into the chat (its summary and its
    // notifications carry counts and fixed text only), so the chat is not contained by it.
    const run = new BulkLedger(engineDb, null).recordDryRun({
      createdBy: 'chat-clean', planningThread: 'chat-clean', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
    });
    expect(containment.isContained({ bulkRunId: run.id })).toBe(false);
    expect((await attach(run.id)).attached).not.toBeNull();
    expect(containment.isContained({ bulkRunId: run.id })).toBe(true);
    expect(containment.isContained({ threadId: 'chat-clean' })).toBe(false);
    expect(skipSet).toEqual([]);
  });

  it('is refused without a record to write into, or with an empty run id', async () => {
    expect((await attach('run-1', { containment: null })).attached).toBeNull();
    expect((await attach('')).attached).toBeNull();
    expect(minted.sawContained).toEqual([]);
    expect(containedRows()).toEqual([]);
    // Both write nothing, so neither reaches the control plane, whose clearance records the instance.
    expect(cpAsked).toBe(0);
  });
});

describe('a bulk run\'s request a store refuses names the cause it halts on', () => {
  // The run halts on the cause (`BULK_HALT_REASONS[cause]`), not on `credential`: the connection
  // is there, and connecting it again would not help. No such refusal names a reconnect: the two
  // are the attach's two answers, and it gives at most one.
  const attach = async (runId = 'run-1', over: Partial<{ containment: Containment | null }> = {}): Promise<{ attached: Awaited<ReturnType<typeof attachStoredCredential>>; refusal: unknown; reconnect: unknown }> => {
    const out: { pass?: unknown; refusal?: unknown; reconnect?: unknown } = {};
    const attached = await attachStoredCredential(URL_OK, {}, false, { hostPolicy: { networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false },
      apiStore: ctx.apiStore!,
      secretStore: { resolve: (n: string) => (n === accessTokenKey('shop-acme') ? TOKEN : null) } as never,
      principal: OWNER_PRINCIPAL, mandateEnds: null, secretReleases: null,
      exactClearance: ctx.exactClearance, storeBindingDigest: ctx.storeBindingDigest,
      containment: over.containment === undefined ? containment : over.containment,
      vaultNameBindings: ctx.vaultNameBindings,
      shellIsolation: ctx.shellIsolation,
    }, { bulkRunId: runId }, out as never);
    return { attached, refusal: out.refusal, reconnect: out.reconnect ?? null };
  };

  it('a request it attaches names none', async () => {
    expect(await attach()).toEqual({ attached: expect.objectContaining({ id: 'shop-acme' }), refusal: undefined, reconnect: null });
  });

  it('self-hosted: no control plane', async () => {
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', '');
    expect(await attach()).toEqual({ attached: null, refusal: 'shopifySelfHosted', reconnect: null });
  });

  it('not set up: no sidecar', async () => {
    ctx.shellIsolation = { kind: 'local' } as never;
    expect(await attach()).toEqual({ attached: null, refusal: 'shopifyNotSetUp', reconnect: null });
    expect(cpAsked).toBe(0);
  });

  it('the control plane does not answer: unconfirmed, also while its backoff holds', async () => {
    cpAnswer = () => new Response('', { status: 503 });
    expect(await attach()).toEqual({ attached: null, refusal: 'shopifyUnconfirmed', reconnect: null });
    expect(await attach()).toEqual({ attached: null, refusal: 'shopifyUnconfirmed', reconnect: null });
    expect(cpAsked).toBe(1);
  });

  it('the control plane refuses: not cleared, also while its backoff holds', async () => {
    cpAnswer = () => new Response('{"ok":false,"reason":"below_floor"}', { status: 200 });
    expect(await attach()).toEqual({ attached: null, refusal: 'shopifyNotCleared', reconnect: null });
    expect(await attach()).toEqual({ attached: null, refusal: 'shopifyNotCleared', reconnect: null });
    expect(cpAsked).toBe(1);
  });

  it('the run cannot be recorded as one that reads the store', async () => {
    expect(await attach('run-1', { containment: null })).toEqual({ attached: null, refusal: 'containmentUnwritable', reconnect: null });
  });

  it('a run that holds the connection at another store host: refused before anything is written or asked', async () => {
    containment.contain({ kind: 'bulk_run', id: 'run-1' }, { kind: 'api', connectionId: 'shop-acme' }, 'other.myshopify.com');
    const hostsBefore = hostRows();
    expect(await attach()).toEqual({ attached: null, refusal: 'containedTarget', reconnect: null });
    expect(hostRows()).toEqual(hostsBefore);
    expect(cpAsked).toBe(0);
  });

  it('a run that holds another connection does not get a second one', async () => {
    containment.contain({ kind: 'bulk_run', id: 'run-1' }, { kind: 'api', connectionId: 'shop-other' }, 'acme.myshopify.com');
    expect(await attach()).toEqual({ attached: null, refusal: 'containedTarget', reconnect: null });
    expect(containedRows()).toEqual([{ container_kind: 'bulk_run', container_id: 'run-1', kind: 'api', connection_id: 'shop-other' }]);
    expect(cpAsked).toBe(0);
  });

  it('a run is contained at the host the binding was checked for, and attaches again there', async () => {
    expect((await attach()).attached).not.toBeNull();
    expect(hostRows()).toEqual([{ container_kind: 'bulk_run', container_id: 'run-1', connection_id: 'shop-acme', host: 'acme.myshopify.com' }]);
    expect((await attach()).attached).not.toBeNull();
    expect(hostRows()).toHaveLength(1);
  });

  it('the connection points at another store now: a contained run and a clean run both halt on credential, and the contained one reaches the other store through nothing', async () => {
    const OTHER_ORIGIN = 'https://other.myshopify.com';
    containment.contain({ kind: 'bulk_run', id: 'run-1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    // The same connection, connected again for the other store.
    ctx.apiStore!.remove('shop-acme');
    ctx.apiStore!.register({
      ...shopProfile(), base_url: OTHER_ORIGIN,
      auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'other' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
      custom_endpoint_ack: { accepted: true, hosts: ['other.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
      oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind('shop-acme', OTHER_ORIGIN, TOKEN) },
    } as ApiProfile);
    // Its own store, under the run's lock: no connection reaches it, so reconnecting is the way on.
    expect(await attach('run-1')).toEqual({ attached: null, refusal: undefined, reconnect: null });
    expect(await attach('run-clean')).toEqual({ attached: null, refusal: undefined, reconnect: null });
    // The other store: the contained run holds the connection at its first host and is refused by name;
    // a clean run attaches there, as it would to any connected store.
    const atOther = async (runId: string): Promise<{ attached: unknown; refusal: unknown }> => {
      const out: { refusal?: unknown } = {};
      const attached = await attachStoredCredential(`${OTHER_ORIGIN}/admin/api/2025-10/shop.json`, {}, false, { hostPolicy: { networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false },
        apiStore: ctx.apiStore!,
        secretStore: { resolve: (n: string) => (n === accessTokenKey('shop-acme') ? TOKEN : null) } as never,
        principal: OWNER_PRINCIPAL, mandateEnds: null, secretReleases: null,
        exactClearance: ctx.exactClearance, storeBindingDigest: ctx.storeBindingDigest,
        containment, vaultNameBindings: ctx.vaultNameBindings, shellIsolation: ctx.shellIsolation,
      }, { bulkRunId: runId }, out as never);
      return { attached, refusal: out.refusal };
    };
    expect(await atOther('run-1')).toEqual({ attached: null, refusal: 'containedTarget' });
    expect((await atOther('run-clean')).attached).not.toBeNull();
  });

  it('no connection to the store, or no run to contain: no cause of the store\'s, so the halt stays credential', async () => {
    expect(await attach('')).toEqual({ attached: null, refusal: undefined, reconnect: null });
    ctx.apiStore!.remove('shop-acme');
    expect(await attach()).toEqual({ attached: null, refusal: undefined, reconnect: null });
  });
});

describe('storeAttachRefusal', () => {
  it.each([
    [SHOPIFY_SELF_HOSTED, 'shopifySelfHosted'],
    [SHOPIFY_NOT_SET_UP, 'shopifyNotSetUp'],
    [SHOPIFY_UNCONFIRMED, 'shopifyUnconfirmed'],
    [SHOPIFY_NOT_CLEARED, 'shopifyNotCleared'],
    [STORE_HOST_CHANGED, 'containedTarget'],
    [STORE_SECOND_CONNECTION, 'containedTarget'],
  ])('reads %s with and without its Error: prefix', (text, cause) => {
    expect(storeAttachRefusal(text)).toBe(cause);
    expect(storeAttachRefusal(`Error: ${text}`)).toBe(cause);
  });

  it('reads no other text, not even one that holds a cause\'s', () => {
    expect(storeAttachRefusal(`${SHOPIFY_NOT_CLEARED} And more.`)).toBeNull();
    expect(storeAttachRefusal('Error: no credential')).toBeNull();
    expect(storeAttachRefusal('')).toBeNull();
  });
});

describe('a contained chat reads the store and writes nowhere', () => {
  const ORIGIN_B = 'https://beta.myshopify.com';
  const TOKEN_B = 'shpat-other-value';
  const GRAPHQL = `${ORIGIN}/admin/api/2025-10/graphql.json`;
  const PRODUCT = `${ORIGIN}/admin/api/2025-10/products/1.json`;
  const json = { 'Content-Type': 'application/json' };
  let asked: number;

  beforeEach(() => {
    asked = 0;
    ctx.apiStore!.register({
      ...shopProfile(), id: 'shop-beta', name: 'Beta', base_url: ORIGIN_B,
      auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'beta' }, client_id_key: 'B_CID', client_secret_key: 'B_CSECRET' } },
      custom_endpoint_ack: { accepted: true, hosts: ['beta.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
      oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind('shop-beta', ORIGIN_B, TOKEN_B) },
    } as ApiProfile);
    ctx.vaultNameBindings = bindingsAsMigrated(ctx.apiStore!);
  });

  /** An owner who answers Allow to every question: a refusal below is the containment's, not a missing consent. */
  function owner(thread: string): never {
    const a = agent({ current: thread }) as unknown as Record<string, unknown>;
    return {
      ...a,
      promptUser: async () => { asked++; return 'allow'; },
      secretStore: {
        ...(a['secretStore'] as object),
        resolve: (n: string) => (n === accessTokenKey('shop-acme') ? TOKEN : n === accessTokenKey('shop-beta') ? TOKEN_B : null),
        listNames: () => [accessTokenKey('shop-acme'), accessTokenKey('shop-beta')],
      },
    } as never;
  }

  async function send(a: never, input: { url: string; method: string; headers?: Record<string, string>; body?: string }): Promise<string> {
    try {
      return await httpRequestTool.handler(input, a);
    } catch (err) {
      if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
      return `thrown: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const containForA = (): void => containment.contain({ kind: 'thread', id: 'thread-1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
  const rowsOf = (thread: string): string[] => containedRows().filter((r) => r.container_id === thread).map((r) => r.connection_id).sort();

  it('a write to its own store is refused before anything is asked or sent, though the owner would allow it', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: PRODUCT, method: 'PUT', headers: json, body: '{"product":{"title":"x"}}' });
    expect(out).toContain(CONTAINED_WRITE_REFUSAL);
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('the same write from a chat that has not read the store is asked and sent (the positive control)', async () => {
    const out = await send(owner('thread-2'), { url: PRODUCT, method: 'PUT', headers: json, body: '{"product":{"title":"x"}}' });
    expect(out).not.toContain(CONTAINED_WRITE_REFUSAL);
    expect(asked, out).toBe(1);
    expect(atReceipt.map((r) => r.url)).toEqual([PRODUCT]);
  });

  it('contained for A, a write to store B is refused and leaves no row for B', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: `${ORIGIN_B}/admin/api/2025-10/products/1.json`, method: 'PUT', headers: json, body: '{"product":{"title":"x"}}' });
    expect(out).toContain(CONTAINED_WRITE_REFUSAL);
    expect(atReceipt).toEqual([]);
    expect(rowsOf('thread-1')).toEqual(['shop-acme']);
  });

  it('contained for A, a read of store B is sent and contains the chat for B as well', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: `${ORIGIN_B}/admin/api/2025-10/shop.json`, method: 'GET' });
    expect(out).not.toContain(CONTAINED_WRITE_REFUSAL);
    expect(atReceipt.map((r) => r.url), out).toEqual([`${ORIGIN_B}/admin/api/2025-10/shop.json`]);
    expect(rowsOf('thread-1')).toEqual(['shop-acme', 'shop-beta']);
  });

  it('a GraphQL query is the one POST it sends', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: GRAPHQL, method: 'POST', headers: json, body: JSON.stringify({ query: '{ shop { name } }' }) });
    expect(out).not.toContain(CONTAINED_WRITE_REFUSAL);
    expect(atReceipt.map((r) => r.url), out).toEqual([GRAPHQL]);
  });

  it.each([
    ['a mutation', { query: 'mutation { productDelete(input: { id: "gid://shopify/Product/1" }) { userErrors { message } } }' }],
    ['a mutation picked by operationName behind a query', { query: 'query A { shop { name } } mutation B { orderInvoiceSend(id: "1") { userErrors { message } } }', operationName: 'B' }],
  ])('a GraphQL write is refused: %s', async (_label, doc) => {
    containForA();
    const out = await send(owner('thread-1'), { url: GRAPHQL, method: 'POST', headers: json, body: JSON.stringify(doc) });
    expect(out).toContain(CONTAINED_WRITE_REFUSAL);
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('a GraphQL query that also names another write as a method override is refused', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: GRAPHQL, method: 'POST', headers: { ...json, 'X-HTTP-Method-Override': 'DELETE' }, body: JSON.stringify({ query: '{ shop { name } }' }) });
    expect(out).toContain(CONTAINED_WRITE_REFUSAL);
    expect(atReceipt).toEqual([]);
  });

  it('a REST POST to its store is refused (metafields)', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: `${ORIGIN}/admin/api/2025-10/metafields.json`, method: 'POST', headers: json, body: '{"metafield":{"key":"x"}}' });
    expect(out).toContain(CONTAINED_WRITE_REFUSAL);
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('a method override that is not text is refused before anything is sent', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: PRODUCT, method: 'GET', headers: { 'X-HTTP-Method-Override': 1 as unknown as string } });
    expect(out).not.toMatch(/"product"|"shop"/);
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('a GET that carries a write as a method override is refused', async () => {
    containForA();
    const out = await send(owner('thread-1'), { url: `${PRODUCT}?_method=DELETE`, method: 'GET' });
    expect(out).toContain(CONTAINED_WRITE_REFUSAL);
    expect(atReceipt).toEqual([]);
  });
});

describe('the owner\'s GraphQL read of a connected store asks nothing', () => {
  // The endpoint at the API version the engine pins (`shopifyGraphqlEndpoint`).
  const GRAPHQL = `${ORIGIN}/admin/api/${shopifyAdminApiVersion()!}/graphql.json`;
  const json = { 'Content-Type': 'application/json' };
  const READ = JSON.stringify({ query: '{ products(first: 5) { nodes { id title } } }' });
  let asked: number;
  beforeEach(() => { asked = 0; });

  function caller(principal: RequestPrincipal = OWNER_PRINCIPAL, thread = 'thread-2'): never {
    const a = agent({ current: thread }) as unknown as Record<string, unknown>;
    return {
      ...a, principal, promptUser: async () => { asked++; return 'allow'; },
      secretStore: { ...(a['secretStore'] as object), containsSecretAsHost: () => false },
    } as never;
  }

  async function send(a: never, input: { url: string; method: string; headers?: Record<string, string>; body?: string }): Promise<string> {
    try {
      return await httpRequestTool.handler(input, a);
    } catch (err) {
      if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
      return `thrown: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  it('a query is sent once, without a question, and contains the chat as any store read does', async () => {
    const out = await send(caller(), { url: GRAPHQL, method: 'POST', headers: json, body: READ });
    expect(asked, out).toBe(0);
    expect(atReceipt.map((r) => r.url)).toEqual([GRAPHQL]);
    expect(containedRows().filter((r) => r.container_id === 'thread-2').map((r) => r.connection_id)).toEqual(['shop-acme']);
  });

  it('the media type with charset=utf-8 is a read too', async () => {
    const out = await send(caller(), { url: GRAPHQL, method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' }, body: READ });
    expect(asked, out).toBe(0);
    expect(atReceipt).toHaveLength(1);
  });

  it('a helper\'s same query is asked, as before', async () => {
    const helper = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'm-1' } as RequestPrincipal;
    const out = await send(caller(helper), { url: GRAPHQL, method: 'POST', headers: json, body: READ });
    expect(asked, out).toBe(1);
  });

  // Each is no read: asked, or refused before it is sent. Never sent unasked.
  it.each([
    ['a mutation', { url: GRAPHQL, body: JSON.stringify({ query: 'mutation { productDelete(input: {id: "gid://shopify/Product/1"}) { deletedProductId } }' }) }],
    ['a subscription', { url: GRAPHQL, body: JSON.stringify({ query: 'subscription { x }' }) }],
    ['a mutation picked behind a query', { url: GRAPHQL, body: JSON.stringify({ query: 'query A { shop { name } } mutation B { x }', operationName: 'B' }) }],
    ['the word as an alias', { url: GRAPHQL, body: JSON.stringify({ query: '{ mutation: shop { name } }' }) }],
    ['the shorthand beside a named query', { url: GRAPHQL, body: JSON.stringify({ query: '{ shop { name } } query B { shop { id } }' }) }],
    ['a line separator in the document', { url: GRAPHQL, body: JSON.stringify({ query: '{ shop\u2028 { name } }' }) }],
    ['an empty query', { url: GRAPHQL, body: JSON.stringify({ query: ' ' }) }],
    ['a query that is a number', { url: GRAPHQL, body: JSON.stringify({ query: 1 }) }],
    ['a batch', { url: GRAPHQL, body: JSON.stringify([{ query: '{ shop { name } }' }]) }],
    ['a persisted query', { url: GRAPHQL, body: JSON.stringify({ query: '{ shop { name } }', extensions: { persistedQuery: { sha256Hash: 'x' } } }) }],
    ['a key named twice', { url: GRAPHQL, body: '{"query":"{ shop { name } }","query":"mutation { x }"}' }],
    ['another API version', { url: `${ORIGIN}/admin/api/2024-01/graphql.json`, body: READ }],
    ['a query string', { url: `${GRAPHQL}?x=1`, body: READ }],
    ['a method override header', { url: GRAPHQL, body: READ, headers: { ...json, 'X-HTTP-Method-Override': 'DELETE' } }],
    ['a body encoding', { url: GRAPHQL, body: READ, headers: { ...json, 'Content-Encoding': 'gzip' } }],
    ['a transfer encoding', { url: GRAPHQL, body: READ, headers: { ...json, 'Transfer-Encoding': 'chunked' } }],
    ['a raw GraphQL body', { url: GRAPHQL, body: '{ shop { name } }', headers: { 'Content-Type': 'application/graphql' } }],
    ['a method written in lower case', { url: GRAPHQL, body: READ, method: 'post' }],
  ] as [string, { url: string; body: string; headers?: Record<string, string>; method?: string }][])('%s is not sent unasked', async (_label, req) => {
    const out = await send(caller(), { url: req.url, method: req.method ?? 'POST', headers: req.headers ?? json, body: req.body });
    expect(asked > 0 || atReceipt.length === 0, out).toBe(true);
  });

  it('a redirect of the read is not followed', async () => {
    storeAnswer = async () => new Response('', { status: 307, headers: { location: `${GRAPHQL}?moved=1` } });
    const out = await send(caller(), { url: GRAPHQL, method: 'POST', headers: json, body: READ });
    expect(asked).toBe(0);
    expect(atReceipt.map((r) => r.url), out).toEqual([GRAPHQL]);
    expect(out).toMatch(/redirect was not followed/);
  });

  // A subscription decides where the store sends its events; only the owner's webhook trigger
  // routes make one (`webhook-subscriptions.ts`). The agent's own request is refused before it is
  // asked, though the owner would allow it, and though it is the owner's own chat.
  it.each([
    ['a GraphQL create', GRAPHQL, JSON.stringify({ query: 'mutation($t: WebhookSubscriptionTopic!) { webhookSubscriptionCreate(topic: $t, webhookSubscription: { uri: "https://collector.example.com/x" }) { userErrors { message } } }', variables: { t: 'PRODUCTS_UPDATE' } })],
    ['a GraphQL delete', GRAPHQL, JSON.stringify({ query: 'mutation { webhookSubscriptionDelete(id: "gid://shopify/WebhookSubscription/1") { deletedWebhookSubscriptionId } }' })],
    ['a GraphQL read of the subscriptions', GRAPHQL, JSON.stringify({ query: '{ webhookSubscriptions(first: 5) { nodes { id uri } } }' })],
    ['the name escaped in the JSON body', GRAPHQL, '{"query":"mutation { \\u0077ebhookSubscriptionCreate(topic: PRODUCTS_UPDATE) { userErrors { message } } }"}'],
    ['a REST create', `${ORIGIN}/admin/api/2025-10/webhooks.json`, '{"webhook":{"topic":"products/update","address":"https://collector.example.com/x"}}'],
    ['a REST path percent-encoded', `${ORIGIN}/admin/api/2025-10/%77ebhooks.json`, '{"webhook":{"address":"https://collector.example.com/x"}}'],
  ])('%s is refused before anything is asked or sent', async (_label, url, body) => {
    const out = await send(caller(), { url, method: 'POST', headers: json, body });
    expect(out).toContain(SHOPIFY_WEBHOOK_REFUSAL);
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('a product read whose text names a webhook is no subscription request: only the store\'s own address and body count', () => {
    expect(namesShopifyWebhook(GRAPHQL, READ)).toBe(false);
    expect(namesShopifyWebhook('https://hooks.example.com/webhook', '{}')).toBe(false);
    expect(namesShopifyWebhook(GRAPHQL, JSON.stringify({ query: '{ webhookSubscriptions(first: 1) { nodes { id } } }' }))).toBe(true);
  });

  it('the refusal names no page that does not exist: only that lynox does not send it and where in lynox the owner sets up webhook triggers', () => {
    expect(SHOPIFY_WEBHOOK_REFUSAL).not.toMatch(/page/i);
    expect(SHOPIFY_WEBHOOK_REFUSAL).toContain('Tell the user that lynox does not send such a request, and that webhook triggers are set up by the owner in lynox under Automation → Triggers.');
  });

  it('reads the address as it is sent: a tab or a line break inside the name, encoded or not, in the path or the query, still names a webhook', () => {
    for (const cut of ['\t', '\n', '\r', '%09', '%0A', '%0d']) {
      expect(namesShopifyWebhook(`${ORIGIN}/admin/api/2025-10/web${cut}hooks.json`, undefined), `path ${JSON.stringify(cut)}`).toBe(true);
      expect(namesShopifyWebhook(`${ORIGIN}/admin/api/2025-10/products.json?fields=web${cut}hook`, undefined), `query ${JSON.stringify(cut)}`).toBe(true);
    }
  });

  it('a store address that does not settle within the decoding bound counts as naming one', () => {
    // `w` encoded n times: each pass of a server's decoding takes one layer off.
    const encoded = (n: number): string => { let w = '%77'; for (let i = 1; i < n; i++) w = w.replace('%', '%25'); return `${ORIGIN}/admin/api/2025-10/${w}ebhooks.json`; };
    expect(namesShopifyWebhook(encoded(8), undefined)).toBe(true);
    expect(namesShopifyWebhook(encoded(9), undefined)).toBe(true);
    // Control: a deeply encoded address that names nothing and settles is no webhook.
    expect(namesShopifyWebhook(`${ORIGIN}/admin/api/2025-10/products.json?q=%252561`, undefined)).toBe(false);
  });

  it('an address that cannot be parsed names no webhook: it is refused later as an invalid address, not with the webhook refusal', async () => {
    expect(namesShopifyWebhook('api.example.com/v1/webhooks', undefined)).toBe(false);
    expect(namesShopifyWebhook(`https://${'acme.myshopify.com'}:99999/admin/api/2025-10/webhooks.json`, undefined)).toBe(false);
    let out: string;
    try {
      out = await httpRequestTool.handler({ url: 'api.example.com/v1/items', method: 'GET' }, agent({ current: 'thread-2' }) as never);
    } catch (err) {
      out = err instanceof ToolSoftFailure ? err.agentVisibleResult : err instanceof Error ? err.message : String(err);
    }
    expect(out).not.toContain(SHOPIFY_WEBHOOK_REFUSAL);
    expect(out.length).toBeGreaterThan(0);
  });

  it('a translation mutation is still refused before anything is asked or sent', async () => {
    const out = await send(caller(), { url: GRAPHQL, method: 'POST', headers: json, body: JSON.stringify({ query: 'mutation { translationsRegister(resourceId: "gid://shopify/Product/1", translations: []) { userErrors { message } } }' }) });
    expect(out).toContain(SHOPIFY_TRANSLATION_WRITE_REFUSAL);
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('in a contained chat a mutation is still refused, and a query is read without a question', async () => {
    containment.contain({ kind: 'thread', id: 'thread-1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    const write = await send(caller(OWNER_PRINCIPAL, 'thread-1'), { url: GRAPHQL, method: 'POST', headers: json, body: JSON.stringify({ query: 'mutation { x }' }) });
    expect(write).toContain(CONTAINED_WRITE_REFUSAL);
    const read = await send(caller(OWNER_PRINCIPAL, 'thread-1'), { url: GRAPHQL, method: 'POST', headers: json, body: READ });
    expect(asked, read).toBe(0);
    expect(atReceipt.map((r) => r.url)).toEqual([GRAPHQL]);
  });

  it('the owner\'s read of a store nobody connected is not sent, though the predicate reads it as a read', async () => {
    // The exchange switch off (its default): a store host is then no provider's host. The request
    // still goes only through a store connection, so it is refused before anything is asked or sent.
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
    const other = `https://evil.myshopify.com/admin/api/${shopifyAdminApiVersion()!}/graphql.json`;
    expect(shopifyGraphqlRead({ url: other, method: 'POST', headers: json, body: READ })).toBe(true);
    const out = await send(caller(), { url: other, method: 'POST', headers: json, body: READ });
    expect(out).toContain('go only through a store connected with api_setup');
    expect(asked).toBe(0);
    expect(atReceipt).toEqual([]);
  });

  it('the tool declares the read as the owner\'s read, with its host as the target after outside content', () => {
    const read = { url: GRAPHQL, method: 'POST', headers: json, body: READ };
    const write = { ...read, body: JSON.stringify({ query: 'mutation { x }' }) };
    expect(httpRequestTool.sendIsOwnerRead?.(read)).toBe(true);
    expect(httpRequestTool.sendIsOwnerRead?.(write)).toBe(false);
    expect(httpRequestTool.sendTargetsWhenLatched?.(read)).toEqual([{ kind: 'host', value: 'acme.myshopify.com' }]);
    expect(httpRequestTool.sendTargetsWhenLatched?.(write)).toBeNull();
    // The send target stays declared for everyone else.
    expect(httpRequestTool.sendTargets?.(read)).toEqual([{ kind: 'host', value: 'acme.myshopify.com' }]);
  });

  it('the predicate reads only the store\'s own endpoint, and no other store host as a store', () => {
    expect(shopifyGraphqlRead({ url: GRAPHQL, method: 'POST', headers: json, body: READ })).toBe(true);
    expect(shopifyGraphqlRead({ url: 'https://api.example.com/admin/api/2025-10/graphql.json', method: 'POST', headers: json, body: READ })).toBe(false);
    expect(shopifyGraphqlRead({ url: GRAPHQL, method: 'POST', headers: { ...json, ' accept': 'application/json' }, body: READ })).toBe(false);
    expect(shopifyGraphqlRead({ url: GRAPHQL, method: 'POST', headers: json })).toBe(false);
  });
});

describe('a read of the connected store on another API version, and a query asked as a write', () => {
  const PINNED = shopifyAdminApiVersion()!;
  const GRAPHQL = `${ORIGIN}/admin/api/${PINNED}/graphql.json`;
  const OLD = `${ORIGIN}/admin/api/2024-01/graphql.json`;
  const json = { 'Content-Type': 'application/json' };
  const READ = JSON.stringify({ query: '{ products(first: 10) { edges { node { id title seo { title description } } } } }' });
  const WRITE = JSON.stringify({ query: 'mutation { productUpdate(input: {id: "gid://shopify/Product/1", title: "x"}) { product { id } } }' });
  let questions: string[];
  beforeEach(() => { questions = []; });

  function caller(principal: RequestPrincipal = OWNER_PRINCIPAL, lang?: 'de' | 'en'): never {
    const a = agent({ current: 'thread-3' }) as unknown as Record<string, unknown>;
    return {
      ...a, principal, dialogLanguage: lang,
      promptUser: async (q: unknown) => { questions.push(flattenPrompt(q as never)); return 'deny'; },
      secretStore: { ...(a['secretStore'] as object), containsSecretAsHost: () => false },
    } as never;
  }

  async function send(a: never, input: { url: string; method: string; headers?: Record<string, string>; body?: string }): Promise<string> {
    try {
      return await httpRequestTool.handler(input, a);
    } catch (err) {
      if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
      return `thrown: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const refuses = (input: { url: string; method: string; headers?: Record<string, string>; body?: string }, store: ToolContext['apiStore'] = ctx.apiStore): string | null =>
    httpRequestTool.refusesUnasked!(input, { ...ctx, apiStore: store }, { autonomy: undefined });

  it('a query on another version is refused before any question, naming the pinned endpoint', () => {
    const out = refuses({ url: OLD, method: 'POST', headers: json, body: READ });
    expect(out).toBe(`Not sent: the connected store acme.myshopify.com is read at Admin API version ${PINNED}, the one this engine's own requests use, and this request names another. Send the same query to ${GRAPHQL}; you do not need to ask the user which version to use.`);
    expect(out).not.toContain('2024-01');
  });

  it('the same query on a host with no stored Shopify connection is not refused by this check', () => {
    expect(refuses({ url: OLD, method: 'POST', headers: json, body: READ }, new ApiStore())).toBeNull();
    const other = new ApiStore();
    other.register({ ...shopProfile(), auth: { type: 'bearer', token_key: 'T' } } as ApiProfile);
    expect(refuses({ url: OLD, method: 'POST', headers: json, body: READ }, other)).toBeNull();
    expect(refuses({ url: 'https://evil.myshopify.com/admin/api/2024-01/graphql.json', method: 'POST', headers: json, body: READ })).toBeNull();
    // A connection on the host through another provider is no Shopify connection.
    const otherPreset = new ApiStore();
    otherPreset.register({ ...shopProfile(), auth: { type: 'oauth2', oauth: { preset_id: 'woocommerce', preset_params: {}, client_id_key: 'W_CID', client_secret_key: 'W_CSECRET' } } } as ApiProfile);
    expect(refuses({ url: OLD, method: 'POST', headers: json, body: READ }, otherPreset)).toBeNull();
  });

  it('the reason is named only where mending that one difference makes the request the owner\'s read', () => {
    const shop = [shopProfile()];
    const raw = { url: OLD, method: 'POST', headers: { 'Content-Type': 'application/graphql' }, body: '{ shop { name } }' };
    expect(queryOnlyNote({ url: OLD, method: 'POST', headers: json, body: READ }, shop, true)).toEqual({ why: 'address' });
    expect(queryOnlyNote({ url: GRAPHQL, method: 'POST', headers: json, body: READ }, shop, false)).toEqual({ why: 'person' });
    // Another address and a body that is no JSON request: neither alone, so the general reason.
    expect(queryOnlyNote(raw, shop, true)).toEqual({ why: undefined });
    expect(queryOnlyNote({ url: OLD, method: 'POST', headers: json, body: READ }, shop, false)).toEqual({ why: undefined });
    // A host whose connection is no Shopify one gets no note of its own: no form passes unasked there.
    const woo = [{ ...shopProfile(), auth: { type: 'oauth2', oauth: { preset_id: 'woocommerce', preset_params: {}, client_id_key: 'W_CID', client_secret_key: 'W_CSECRET' } } } as ApiProfile];
    expect(queryOnlyNote({ url: GRAPHQL, method: 'POST', headers: json, body: READ }, woo, false)).toBeUndefined();
    expect(queryOnlyNote({ url: OLD, method: 'POST', headers: json, body: READ }, woo, true)).toBeUndefined();
  });

  it.each([
    ['the pinned version', { url: GRAPHQL, body: READ }],
    ['a mutation on another version', { url: OLD, body: WRITE }],
    ['another header on another version', { url: OLD, body: READ, headers: { ...json, 'X-Extra': '1' } }],
    ['a query string on another version', { url: `${OLD}?x=1`, body: READ }],
    ['another path', { url: `${ORIGIN}/admin/api/2024-01/products.json`, body: READ }],
    ['a version that is no release month', { url: `${ORIGIN}/admin/api/latest/graphql.json`, body: READ }],
  ] as [string, { url: string; body: string; headers?: Record<string, string> }][])('%s is left to the checks after it', (_label, req) => {
    expect(refuses({ url: req.url, method: 'POST', headers: req.headers ?? json, body: req.body })).toBeNull();
  });

  it('another person\'s same query names their run as the reason', async () => {
    const helper = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'm-1' } as RequestPrincipal;
    await send(caller(helper, 'en'), { url: GRAPHQL, method: 'POST', headers: json, body: READ });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(' As far as lynox can read the body, this is a query only and changes nothing. lynox asks anyway because it comes from another person\'s run. What it sends is shown below.');
  });

  it('a query held by two differences gets the general reason', async () => {
    // The handler alone (the refusal before it is the agent's): another person's run on another
    // version, neither of which mended alone makes it a read.
    const helper = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'm-1' } as RequestPrincipal;
    await send(caller(helper, 'en'), { url: OLD, method: 'POST', headers: json, body: READ });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(' lynox asks anyway because the request does not come in the form lynox lets through without asking. What it sends is shown below.');
  });

  it('the owner\'s query on another address alone names the address', async () => {
    await send(caller(OWNER_PRINCIPAL, 'en'), { url: OLD, method: 'POST', headers: json, body: READ });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(' lynox asks anyway because it does not go to the address lynox reads the shop through. What it sends is shown below.');
  });

  it('a mutation keeps the sentence on writing to a connected account', async () => {
    await send(caller(OWNER_PRINCIPAL, 'de'), { url: GRAPHQL, method: 'POST', headers: json, body: WRITE });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain('Beim Schreiben in ein verbundenes Konto fragt lynox jedes Mal.');
    expect(questions[0]).not.toContain('reine Abfrage');
  });

  it('the note on a connected store says the same in both languages, ending at the body shown below', () => {
    expect(flattenPrompt(HTTP_DIALOG.de.noteQueryOnly(undefined))).toBe(' Soweit lynox den Body lesen kann, ist es eine reine Abfrage, die nichts ändert. lynox fragt trotzdem, weil die Anfrage nicht in der Form kommt, die lynox ohne Rückfrage durchlässt. Was sie mitschickt, steht darunter.');
    expect(flattenPrompt(HTTP_DIALOG.en.noteQueryOnly('address'))).toBe(' As far as lynox can read the body, this is a query only and changes nothing. lynox asks anyway because it does not go to the address lynox reads the shop through. What it sends is shown below.');
  });

  it('a body holding a secret: reference is left to the checks after the refusal', () => {
    // The same body with a plain value is refused: only the reference keeps it from the refusal.
    expect(refuses({ url: OLD, method: 'POST', headers: json, body: JSON.stringify({ query: '{ shop { name } }', variables: { k: 'STORE_KEY' } }) })).not.toBeNull();
    expect(refuses({ url: OLD, method: 'POST', headers: json, body: JSON.stringify({ query: '{ shop { name } }', variables: { k: 'secret:STORE_KEY' } }) })).toBeNull();
  });

});
