/**
 * The store credential's one way out of a chat. Every chat request that carries a store
 * connection's credential contains the chat; no other path attaches one: not `api_setup` (view,
 * list, create, update, connect, fetch_token, delete of the store connection, a bootstrap from a
 * docs page or an OpenAPI address), and not `bulk_plan`, which plans a list on the store without
 * reading it. A public, credential-free read of a shop's pages is out of scope; such a read is
 * driven here only to show it goes out without the credential.
 *
 * Two parts: the funnel (`http_request` with the stored credential contains the chat before the
 * store sees the request) and the rest (each other path sends nothing that carries the credential,
 * never reads its slot, and leaves the chat as it was). A run's half (`attachStoredCredential`) is
 * tested in http-store-containment.test.ts. The handlers are called directly here; a `secret:`
 * reference to a store slot in a tool's input is refused before any handler runs, and that refusal
 * is tested in token-slot-reach.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

let lynoxDir: string;
vi.mock('../../core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/config.js')>();
  return { ...actual, getLynoxDir: () => lynoxDir };
});

// The docs extraction is a model call: stubbed, so the bootstrap's only requests are its reads.
vi.mock('../../core/llm-helper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/llm-helper.js')>();
  return { ...actual, callForStructuredJson: vi.fn() };
});

import dns from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import { accessTokenKey, refreshTokenKey, ApiStore, type ApiProfile } from '../../core/api-store.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { ExactClearance } from '../../core/exact-clearance.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { Containment } from '../../core/containment.js';
import { createToolContext, type ToolContext } from '../../core/tool-context.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { setContainmentErasureForTests, type ErasureBegin } from '../../core/containment-erasure.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import * as llmHelper from '../../core/llm-helper.js';
import { OAUTH_PRESETS } from '../../core/oauth-presets.js';
import { httpRequestTool } from './http.js';
import { apiSetupTool } from './api-setup.js';
import { bulkPlanAnswer, bulkPlanTool } from './bulk.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';
import { testAuditLog } from '../../../tests/helpers/audit-log.js';

const STORE_HOST = 'acme.myshopify.com';
const ORIGIN = `https://${STORE_HOST}`;
const URL_OK = `${ORIGIN}/admin/api/2025-10/shop.json`;
const DOCS_URL = `${ORIGIN}/pages/api-docs`;
/** The same shop's public pages on a domain of its own: no store host, so a plain page read. */
const SHOP_PAGE = 'https://shop.acme.example/pages/api-docs';
const TOKEN = 'shpat-guard-value';
const REFRESH = 'shprt-guard-refresh-value';
const KEY = 'vault-key-of-this-instance';
const THREAD = 'thread-1';
const ACCESS_SLOT = accessTokenKey('shop-acme');
const PINNED = OAUTH_PRESETS.get('shopify')?.adminApiVersion ?? '';
const bind = (id: string, origin: string, value: string): string => createHmac('sha256', KEY).update(`${id}|${origin}|${value}`).digest('hex');

const ENV = {
  LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.example.invalid',
  LYNOX_MANAGED_INSTANCE_ID: 'inst-1',
  LYNOX_HTTP_SECRET: 's',
  ORIGIN: 'https://tenant.lynox.example',
  LYNOX_FEATURE_API_SETUP_V2: '1',
  LYNOX_FEATURE_SHOPIFY_BULK_READ: '1',
};

function shopProfile(): ApiProfile {
  return {
    id: 'shop-acme', name: 'Acme', base_url: ORIGIN, description: 'stub',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'SHOPIFY_CLIENT_ID', client_secret_key: 'SHOPIFY_CLIENT_SECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [STORE_HOST], redirect_hosts: [STORE_HOST], accepted_at: '2026-10-18T00:00:00.000Z' },
    oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind('shop-acme', ORIGIN, TOKEN) },
  } as ApiProfile;
}

/** One request as it left: through the pinned transport or through `fetch`. */
interface Sent { via: 'transport' | 'fetch'; url: string; headers: Record<string, string>; body: string; contained: boolean }

/** Every name whose value the vault handed out. Presence checks (`holds`) are allowed and not logged. */
interface VaultLog { reads: string[] }

let dir: string;
let engineDb: EngineDb;
let containment: Containment;
let ledger: BulkLedger;
let ctx: ToolContext;
let sent: Sent[];
let vault: VaultLog;
/** Every question put to the user, as text. */
let asked: string[];
let restoreTransport: () => void;
let fetchSpy: { mockRestore(): void };

const isContained = (): boolean => containment.isContained({ threadId: THREAD });

function headersOf(h: unknown): Record<string, string> {
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h as [string, string][]);
  if (h !== null && typeof h === 'object') return Object.fromEntries(Object.entries(h as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {};
}

/** Whether a request carries one of the store's tokens (access or refresh) anywhere: address, headers or body. */
const carriesToken = (s: Sent): boolean => [TOKEN, REFRESH].some((tok) => s.url.includes(tok) || Object.values(s.headers).some((v) => v.includes(tok)) || s.body.includes(tok));
const toStore = (): Sent[] => sent.filter((s) => { try { return new URL(s.url).hostname === STORE_HOST; } catch { return false; } });

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '1.2.3.4', family: 4 }] as never);
  dir = mkdtempSync(join(tmpdir(), 'lynox-store-guard-'));
  lynoxDir = join(dir, 'home');
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
  ledger = new BulkLedger(engineDb, null);
  sent = [];
  vault = { reads: [] };
  asked = [];
  const store = new ApiStore();
  store.register(shopProfile());
  ctx = createToolContext({});
  ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
  ctx.apiStore = store;
  ctx.auditLog = testAuditLog().log;
  ctx.bulkLedger = ledger;
  ctx.exactClearance = new ExactClearance(
    { url: 'https://cp.example.invalid', instanceId: 'inst-1', secret: 's' },
    { isSet: () => false, set: () => undefined },
    { fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      sent.push({ via: 'fetch', url, headers: headersOf(init?.headers), body: typeof init?.body === 'string' ? init.body : '', contained: isContained() });
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch },
  );
  ctx.storeBindingDigest = bind;
  ctx.containment = containment;
  ctx.vaultNameBindings = bindingsAsMigrated(store);
  const skip: string[] = [];
  ctx.threadStore = {
    getThread: (id: string) => ({ id, skip_extraction: skip.includes(id) ? 1 : 0 }),
    updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (u.skip_extraction === true) skip.push(id); },
  } as never;
  const page = (url: string): Response => url.includes('/admin/api/')
    ? new Response('{"shop":{"name":"Acme"}}', { status: 200, headers: { 'content-type': 'application/json' } })
    : new Response('<html><body><h1>Acme API</h1><p>Public docs of the store.</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  restoreTransport = setPinnedTransportForTests(async (input) => {
    sent.push({ via: 'transport', url: input.url, headers: headersOf(input.headers), body: input.body?.toString('utf8') ?? '', contained: isContained() });
    return page(input.url);
  });
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    // Recorded before anything awaits: a request counts as contained as it leaves.
    const contained = isContained();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const fromRequest = input instanceof Request ? headersOf(input.headers) : {};
    const headers = { ...fromRequest, ...headersOf(init?.headers) };
    // Pushed before the body is read: a body that cannot be read still leaves the send on record.
    const entry: Sent = { via: 'fetch', url, headers, body: '', contained };
    sent.push(entry);
    const raw = init?.body ?? (input instanceof Request ? input.body : null);
    if (raw !== null && raw !== undefined) {
      try { entry.body = await new Response(raw).text(); } catch { entry.body = '<unreadable>'; }
    }
    return page(url);
  });
  vi.mocked(llmHelper.callForStructuredJson).mockReset();
  vi.mocked(llmHelper.callForStructuredJson).mockResolvedValue({ data: { description: 'Acme store API', auth: { type: 'none' } }, inputTokens: 1, outputTokens: 1, costUsd: 0, model: 'claude-sonnet-4-6', tier: 'balanced' } as never);
});

afterEach(() => {
  fetchSpy.mockRestore();
  restoreTransport();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** The vault, recording every name whose value it hands out; a presence check is answered, not logged. */
function recordingVault(): Record<string, unknown> {
  const values: Record<string, string> = {
    [ACCESS_SLOT]: TOKEN,
    [refreshTokenKey('shop-acme')]: REFRESH,
    SHOPIFY_CLIENT_ID: 'client-id-value',
    SHOPIFY_CLIENT_SECRET: 'client-secret-value',
  };
  const read = (n: string): string | null => { vault.reads.push(n); return values[n] ?? null; };
  const refs = (input: unknown): string[] => [...JSON.stringify(input ?? null).matchAll(/secret:([A-Za-z0-9_]+)/g)].map((m) => m[1]!);
  return {
    resolve: read,
    getMasked: (n: string) => (read(n) === null ? null : '****'),
    holds: (n: string) => n in values,
    listNames: () => Object.keys(values),
    listAgentVisibleNames: () => Object.keys(values),
    containsSecret: () => false,
    containsSecretAsHost: () => false,
    maskSecrets: (t: string) => t,
    maskAll: (t: string) => t,
    recordConsent: () => undefined,
    hasConsent: () => true,
    isExpired: () => false,
    extractSecretNames: refs,
    findUnresolvedSecretRefs: (input: unknown) => refs(input).filter((n) => !(n in values)),
    resolveSecretRefs: (input: unknown) => {
      const text = JSON.stringify(input ?? null).replace(/secret:([A-Za-z0-9_]+)/g, (whole, n: string) => read(n) ?? whole);
      return JSON.parse(text) as unknown;
    },
    deleteSecret: () => true,
    set: () => undefined,
  };
}

function agent(): never {
  return {
    name: 'a',
    toolContext: ctx,
    sessionCounters: { httpRequests: 0, writeBytes: 0, costUSD: 0 },
    principal: OWNER_PRINCIPAL,
    currentThreadId: THREAD,
    // A question is a string or a prompt text of segments: kept as text, to be searched.
    promptUser: async (q: unknown) => { asked.push(typeof q === 'string' ? q : JSON.stringify(q)); return 'allow'; },
    governingContract: () => ({ contract: undefined, withheld: 'none' }),
    secretStore: recordingVault(),
  } as never;
}

async function setup(input: Record<string, unknown>): Promise<string> {
  try {
    return await apiSetupTool.handler(input as unknown as Parameters<typeof apiSetupTool.handler>[0], agent());
  } catch (err) {
    if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
    return `thrown: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** The three things no path but the funnel may do: send the credential, read its slot, contain. */
function expectNoCredentialPath(out: string, opts: { refreshSlot?: boolean } = {}): void {
  expect(sent.filter(carriesToken), out).toEqual([]);
  expect(vault.reads, out).not.toContain(ACCESS_SLOT);
  if (opts.refreshSlot !== false) expect(vault.reads, out).not.toContain(refreshTokenKey('shop-acme'));
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain(REFRESH);
  expect(isContained(), out).toBe(false);
}

describe('every request that carries a store credential contains the chat; no other path attaches one', () => {
  it('the funnel: a read through http_request carries the stored token, and the store sees the chat contained when it arrives', async () => {
    let out: string;
    try {
      out = await httpRequestTool.handler({ url: URL_OK, method: 'GET' }, agent());
    } catch (err) {
      out = err instanceof ToolSoftFailure ? err.agentVisibleResult : String(err);
    }
    expect(toStore(), out).toHaveLength(1);
    const [req] = toStore();
    expect(req!.url).toBe(URL_OK);
    expect(Object.values(req!.headers).some((v) => v.includes(TOKEN)), out).toBe(true);
    expect(req!.contained, out).toBe(true);
    expect(isContained()).toBe(true);
  });

  it('api_setup list and view send nothing, never read the access token out, and leave the chat uncontained', async () => {
    const list = await setup({ action: 'list' });
    expect(list).toContain('shop-acme');
    const view = await setup({ action: 'view', id: 'shop-acme' });
    expect(view).toContain('shop-acme');
    expect(sent).toEqual([]);
    expectNoCredentialPath(list + view);
  });

  it('api_setup create of a store profile and update of the connected one send nothing, never read the access token out, and leave the chat uncontained', async () => {
    const created = await setup({ action: 'create', profile: {
      id: 'shop-beta', name: 'Beta', base_url: `https://beta.myshopify.com/admin/api/${PINNED}`, description: 'The admin API of another store',
      auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'beta' }, scope: 'read_products' } },
    } });
    expect(created).not.toMatch(/^(Error|Blocked|Validation|Profile is incomplete)/);
    // A new store connection is saved under an id of its own, not the written "shop-beta".
    const beta = ctx.apiStore!.getAll().find((p) => p.base_url.includes('beta.myshopify.com'));
    expect(beta?.id).toMatch(/^store-[0-9a-f]{12}$/);
    const { oauth_grant: _grant, ...stored } = shopProfile();
    const updated = await setup({ action: 'update', profile: { ...stored, description: 'The admin API of Acme' } });
    expect(updated).not.toMatch(/^(Error|Blocked|Validation|Profile is incomplete)/);
    expect(ctx.apiStore!.get('shop-acme')?.description).toBe('The admin API of Acme');
    expect(sent).toEqual([]);
    expectNoCredentialPath(created + updated);
  });

  it('api_setup connect hands out the link, sends nothing, never reads the access token out, and leaves the chat uncontained', async () => {
    const out = await setup({ action: 'connect', id: 'shop-acme' });
    expect(out).toContain('https://tenant.lynox.example/');
    expect(sent).toEqual([]);
    expectNoCredentialPath(out);
  });

  it('api_setup fetch_token for the store sends nothing and never reads the access token out, with or without a refresh grant, and leaves the chat uncontained', async () => {
    const plain = await setup({ action: 'fetch_token', id: 'shop-acme' });
    expect(plain).toMatch(/^Error: .*Nothing was sent/);
    expect(vault.reads, plain).not.toContain(refreshTokenKey('shop-acme'));
    // With a refresh grant declared, the exchange for a store host is refused at the exchange
    // itself: only the connect callback's exchange pass may post there.
    const p = shopProfile();
    ctx.apiStore!.remove('shop-acme');
    ctx.apiStore!.register({ ...p, auth: { ...p.auth, oauth: { ...p.auth!.oauth, grant_type: 'refresh_token' } } } as ApiProfile);
    ctx.vaultNameBindings = bindingsAsMigrated(ctx.apiStore!);
    const refresh = await setup({ action: 'fetch_token', id: 'shop-acme' });
    expect(refresh).toMatch(/^Error: token exchange refused: .*only through api_setup action "connect"/);
    expect(sent, plain + refresh).toEqual([]);
    // For the refresh grant this case holds what leaves: nothing is sent and the answer carries no token.
    expectNoCredentialPath(plain + refresh, { refreshSlot: false });
  });

  it('api_setup bootstrap of a page on the store host is refused before it is sent, and from the shop\'s public page as docs and as an OpenAPI address goes out without a credential header; none reads the access token out or contains the chat', async () => {
    // The store's own host: a page read without a store pass never leaves (`fetchPinned`).
    const atStore = await setup({ action: 'bootstrap', docs_url: DOCS_URL });
    expect(atStore).toMatch(/^Error: docs fetch failed .*refused before it was sent/);
    expect(toStore(), atStore).toEqual([]);
    // The shop's public pages on a domain of its own: read, once, with no credential header.
    const atShop = await setup({ action: 'bootstrap', docs_url: SHOP_PAGE });
    expect(sent.map((s) => s.url), atShop).toEqual([SHOP_PAGE]);
    const names = Object.keys(sent[0]!.headers).map((k) => k.toLowerCase());
    expect(names).not.toContain('authorization');
    expect(names).not.toContain('x-shopify-access-token');
    // The same page as an OpenAPI address: the second discovery read, again with no credential.
    const asSpec = await setup({ action: 'bootstrap', openapi_url: SHOP_PAGE });
    expect(sent.map((s) => s.url), asSpec).toEqual([SHOP_PAGE, SHOP_PAGE]);
    const specNames = Object.keys(sent[1]!.headers).map((k) => k.toLowerCase());
    expect(specNames).not.toContain('authorization');
    expect(specNames).not.toContain('x-shopify-access-token');
    expectNoCredentialPath(atStore + atShop + asSpec);
  });

  // Up to the hand-off to the erasure: the erasure run itself reads the token slots to purge them
  // from the vault (a read to remove, never a send); that run is tested in its own files.
  it('api_setup delete of the store connection asks the user and starts the erasure for it; up to that hand-off it sends nothing, never reads the access token out, and leaves the chat uncontained', async () => {
    const restoreErasure = setContainmentErasureForTests(true);
    try {
      const begun: string[] = [];
      ctx.containmentErasure = { wouldStart: () => true, begin: (id: string): ErasureBegin => { begun.push(id); return { kind: 'started', id: 'e-1' }; } } as never;
      const out = await setup({ action: 'delete', id: 'shop-acme' });
      expect(asked, out).toHaveLength(1);
      expect(asked[0]).toContain('shop-acme');
      expect(begun, out).toEqual(['shop-acme']);
      expect(out).toContain('(erasure e-1)');
      expect(sent, out).toEqual([]);
      expectNoCredentialPath(out);
    } finally {
      restoreErasure();
    }
  });

  it('api_setup delete of the store connection deletes its webhook triggers\' subscriptions only for an erasure that starts, before it begins', async () => {
    const restoreErasure = setContainmentErasureForTests(true);
    try {
      const order: string[] = [];
      const kept = vi.fn();
      ctx.beforeConnectionRemoved = async (id: string) => { order.push(`subscriptions ${id}`); return { kept }; };
      let starts = true;
      let answer: ErasureBegin = { kind: 'started', id: 'e-1' };
      ctx.containmentErasure = { wouldStart: () => starts, begin: (id: string): ErasureBegin => { order.push(`begin ${id}`); return answer; } } as never;
      await setup({ action: 'delete', id: 'shop-acme' });
      expect(order).toEqual(['subscriptions shop-acme', 'begin shop-acme']);
      expect(kept).not.toHaveBeenCalled();
      // Refused: nothing is deleted at the store, and the triggers are left as they are.
      order.length = 0;
      starts = false;
      answer = { kind: 'refused', text: 'a token would stay' };
      expect(await setup({ action: 'delete', id: 'shop-acme' })).toContain('a token would stay');
      expect(order).toEqual(['begin shop-acme']);
      // Begun by another call in between: the triggers whose subscription went are told.
      order.length = 0;
      starts = true;
      answer = { kind: 'existing', id: 'e-0' };
      await setup({ action: 'delete', id: 'shop-acme' });
      expect(order).toEqual(['subscriptions shop-acme', 'begin shop-acme']);
      expect(kept).toHaveBeenCalledTimes(1);
    } finally {
      restoreErasure();
    }
  });

  it('bulk_plan of a list on the store records the plan, sends nothing, never reads the access token out, and leaves the chat uncontained', async () => {
    const out = await bulkPlanAnswer({ target_system: 'http', target_host: STORE_HOST, source_list: { form: 'shopify', after: { title: 'x' } } } as Parameters<typeof bulkPlanTool.handler>[0], agent());
    expect(out).toMatch(/^List dry run recorded/);
    expect(ledger.listRuns(10)).toHaveLength(1);
    expect(sent).toEqual([]);
    expectNoCredentialPath(out);
  });
});
