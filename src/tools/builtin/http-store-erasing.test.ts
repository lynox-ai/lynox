/**
 * The credential funnel while a store connection is being erased (`containment-erasure.ts`): the
 * attach is refused before the control plane is asked (step 1b), a mark set during that ask is
 * refused by engine.db's trigger, a bulk run halts by name, and a refresh that answers `erasing`
 * stops the request. Driven through `http_request` and `attachStoredCredential` with a stub store.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

const renewal = vi.hoisted(() => ({ result: 'not-run' as string, asked: [] as string[] }));
vi.mock('../../core/store-token-refresh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/store-token-refresh.js')>();
  return { ...actual, refreshStoreToken: async (id: string, trigger: string) => { renewal.asked.push(`${id}:${trigger}`); return renewal.result; } };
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
import { attachStoredCredential, httpRequestTool, storeAttachRefusal, storeExchangePassFor } from './http.js';
import { STORE_EXCHANGE_PATH } from '../../core/store-pass.js';
import { CONNECTION_ERASING } from '../../core/shopify-host.js';
import { ContainmentErasure, setContainmentErasureForTests } from '../../core/containment-erasure.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';

const ORIGIN = 'https://acme.myshopify.com';
const URL_OK = `${ORIGIN}/admin/api/2025-10/shop.json`;
const TOKEN = 'shpat-store-value';
const KEY = 'vault-key-of-this-instance';
const X = 'shop-acme';
const bind = (id: string, origin: string, value: string): string => createHmac('sha256', KEY).update(`${id}|${origin}|${value}`).digest('hex');

function shopProfile(over: Record<string, unknown> = {}): ApiProfile {
  return {
    id: X, name: 'Acme', base_url: ORIGIN, description: 'stub',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET', ...over } },
    custom_endpoint_ack: { accepted: true, hosts: ['acme.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
    oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind(X, ORIGIN, TOKEN) },
  } as ApiProfile;
}

let dir: string;
let engineDb: EngineDb;
let containment: Containment;
let ctx: ToolContext;
let cpAsked: number;
let skipSet: string[];
let restoreTransport: () => void;
let sent: string[];
let storeAnswer: () => Promise<Response>;
let restoreSwitch: () => void;

function useStore(profile: ApiProfile): void {
  const store = new ApiStore();
  store.register(profile);
  ctx.apiStore = store;
  ctx.vaultNameBindings = bindingsAsMigrated(store);
}

beforeEach(() => {
  vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', 'https://cp.example.invalid');
  vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-1');
  vi.stubEnv('LYNOX_HTTP_SECRET', 's');
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '1.2.3.4', family: 4 }] as never);
  dir = mkdtempSync(join(tmpdir(), 'lynox-funnel-erasing-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
  cpAsked = 0;
  skipSet = [];
  sent = [];
  renewal.result = 'not-run';
  renewal.asked = [];
  storeAnswer = async () => new Response('{"shop":{"name":"Acme"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  ctx = createToolContext({});
  ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
  useStore(shopProfile());
  ctx.exactClearance = new ExactClearance(
    { url: 'https://cp.example.invalid', instanceId: 'inst-1', secret: 's' },
    { isSet: () => false, set: () => undefined },
    { fetch: (async () => { cpAsked++; return new Response('{"ok":true}', { status: 200 }); }) as unknown as typeof fetch },
  );
  ctx.storeBindingDigest = bind;
  ctx.containment = containment;
  ctx.threadStore = {
    getThread: (id: string) => ({ id, skip_extraction: skipSet.includes(id) ? 1 : 0 }),
    updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (u.skip_extraction === true) skipSet.push(id); },
  } as never;
  restoreTransport = setPinnedTransportForTests(async (input) => { sent.push(input.url); return storeAnswer(); });
  restoreSwitch = setContainmentErasureForTests(true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreSwitch();
  restoreTransport();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function agent(threadId: string): never {
  return {
    toolContext: ctx,
    sessionCounters: { httpRequests: 0, writeBytes: 0 },
    principal: OWNER_PRINCIPAL,
    currentThreadId: threadId,
    originThreadId: undefined,
    governingContract: () => ({ contract: undefined, withheld: 'none' }),
    secretStore: {
      resolve: (n: string) => (n === accessTokenKey(X) ? TOKEN : null),
      containsSecret: () => false,
      maskSecrets: (t: string) => t,
      listNames: () => [accessTokenKey(X)],
    },
  } as never;
}

async function request(threadId: string): Promise<string> {
  try {
    return await httpRequestTool.handler({ url: URL_OK, method: 'GET', headers: {} }, agent(threadId));
  } catch (err) {
    if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
    return `thrown: ${err instanceof Error ? err.message : String(err)}`;
  }
}

const containedRows = (): unknown[] => engineDb.getDb().prepare('SELECT container_kind, container_id, connection_id FROM contained').all();

function erasure(): ContainmentErasure {
  return new ContainmentErasure({
    db: engineDb.getDb(), mirror: null, apiStore: () => ctx.apiStore, containment: () => containment,
    secretStore: () => null, waitBoundMs: 20,
  });
}

/** The mark for X, written as `begin` writes it, without a run behind it. */
function markRow(): void {
  engineDb.getDb().prepare(
    "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-1', 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')",
  ).run(X);
}

describe('an attach for a connection being erased', () => {
  it('the control: without a mark the request is sent and contains its thread', async () => {
    await request('thread-1');
    expect(sent).toEqual([URL_OK]);
    expect(containedRows()).toHaveLength(1);
  });

  it('is refused at step 1b, before the control plane is asked, and contains nothing', async () => {
    markRow();
    const out = await request('thread-1');
    expect(out).toContain(CONNECTION_ERASING);
    expect(cpAsked).toBe(0);
    expect(sent).toEqual([]);
    expect(containedRows()).toEqual([]);
    expect(skipSet).toEqual([]);
    expect(storeAttachRefusal(`Error: ${CONNECTION_ERASING}`)).toBe('connectionErasing');
  });

  it('a mark set while the clearance is asked is refused by engine.db\'s trigger, so step 1b is not the only guard, and the refusal names the erasure', async () => {
    const clearance = ctx.exactClearance!;
    const ensure = clearance.ensure.bind(clearance);
    clearance.ensure = async () => { const got = await ensure(); markRow(); return got; };
    const out = await request('thread-1');
    expect(cpAsked).toBe(1);
    expect(out).toContain(CONNECTION_ERASING);
    expect(out).not.toContain('could not record that this chat or run reads the store');
    expect(sent).toEqual([]);
    expect(containedRows()).toEqual([]);
  });

  it('a bulk run whose mark is set while the clearance is asked halts on connectionErasing, not on an unwritable record', async () => {
    const clearance = ctx.exactClearance!;
    const ensure = clearance.ensure.bind(clearance);
    clearance.ensure = async () => { const got = await ensure(); markRow(); return got; };
    const out: { refusal?: unknown; pass?: unknown } = {};
    const attached = await attachStoredCredential(URL_OK, {}, false, {
      hostPolicy: { networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false },
      apiStore: ctx.apiStore!,
      secretStore: { resolve: (n: string) => (n === accessTokenKey(X) ? TOKEN : null) } as never,
      principal: OWNER_PRINCIPAL, mandateEnds: null, secretReleases: null,
      exactClearance: ctx.exactClearance, storeBindingDigest: ctx.storeBindingDigest,
      containment, vaultNameBindings: ctx.vaultNameBindings, shellIsolation: ctx.shellIsolation,
    }, { bulkRunId: 'run-1' }, out as never);
    expect(cpAsked).toBe(1);
    expect(attached).toBeNull();
    expect(out.refusal).toBe('connectionErasing');
    expect(containedRows()).toEqual([]);
  });

  it('an attach from a new thread between the mark and the second read of the containers is refused and writes no row', async () => {
    containment.contain({ kind: 'thread', id: 'thread-old' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    const e = erasure();
    let during = '';
    e.seams.afterMark = async () => { during = await request('thread-new'); };
    const begun = e.begin(X);
    expect(begun.kind).toBe('started');
    await e.runOnce(begun.kind === 'started' ? begun.id : '');
    expect(during).toContain(CONNECTION_ERASING);
    expect(sent).toEqual([]);
    expect(containedRows()).toEqual([{ container_kind: 'thread', container_id: 'thread-old', connection_id: X }]);
    expect(e.read(begun.kind === 'started' ? begun.id : '')?.containers.threads).toEqual(['thread-old']);
  });

  it('a bulk run\'s attach is refused by name, connectionErasing, and contains nothing', async () => {
    markRow();
    const out: { refusal?: unknown; pass?: unknown } = {};
    const attached = await attachStoredCredential(URL_OK, {}, false, {
      hostPolicy: { networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false },
      apiStore: ctx.apiStore!,
      secretStore: { resolve: (n: string) => (n === accessTokenKey(X) ? TOKEN : null) } as never,
      principal: OWNER_PRINCIPAL, mandateEnds: null, secretReleases: null,
      exactClearance: ctx.exactClearance, storeBindingDigest: ctx.storeBindingDigest,
      containment, vaultNameBindings: ctx.vaultNameBindings, shellIsolation: ctx.shellIsolation,
    }, { bulkRunId: 'run-1' }, out as never);
    expect(attached).toBeNull();
    expect(out.refusal).toBe('connectionErasing');
    expect(out.pass).toBeUndefined();
    expect(containedRows()).toEqual([]);
    expect(cpAsked).toBe(0);
  });
});

describe('a refresh that answers erasing', () => {
  it('a due refresh stops the request before anything is sent', async () => {
    useStore(shopProfile({ token_expires_at: Date.now() - 60_000, grant_type: 'refresh_token' }));
    renewal.result = 'erasing';
    const out = await request('thread-1');
    expect(renewal.asked).toEqual([`${X}:due`]);
    expect(out).toContain(CONNECTION_ERASING);
    expect(sent).toEqual([]);
    expect(containedRows()).toEqual([]);
  });

  it('a 401 renewal says the connection is being erased, and not to connect again', async () => {
    renewal.result = 'erasing';
    storeAnswer = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    const out = await request('thread-1');
    expect(renewal.asked).toEqual([`${X}:unauthorized`]);
    expect(out).toContain('the store\'s access was not renewed');
    expect(out).toContain(CONNECTION_ERASING);
    expect(out).not.toContain('Agent reminder');
  });
});

describe('the exchange pass of a connect for a connection being erased', () => {
  const tokenUrl = `${ORIGIN}${STORE_EXCHANGE_PATH}`;

  it('the control: without a mark the pass is minted after the clearance is asked', async () => {
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
    const got = await storeExchangePassFor({ profileId: X, origin: ORIGIN } as never, tokenUrl, 'code=c', ctx);
    expect(typeof got).not.toBe('string');
    expect(cpAsked).toBe(1);
  });

  it('answers erasing and never asks the clearance, so no code is exchanged for it', async () => {
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
    markRow();
    expect(await storeExchangePassFor({ profileId: X, origin: ORIGIN } as never, tokenUrl, 'code=c', ctx)).toBe('erasing');
    expect(cpAsked).toBe(0);
  });
});
