import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { BulkLedger } from '../core/bulk-ledger.js';
import { mintBulkContract } from '../core/bulk-external.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';
import { plannerOriginOf } from '../core/planner-origin.js';
import type { EngineDb } from '../core/engine-db.js';
import type { Containment } from '../core/containment.js';
import type { ThreadStore } from '../core/thread-store.js';
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';

/**
 * A chat opened with "Plan in a new chat" names the shop chat it came from on its first run. The
 * server records that chat only after its own checks (the chat exists and is contained, the person
 * may read it, the planner is new), never as the id comes, and a bulk run planned in the planner is
 * then listed for the shop chat (`GET /api/threads/:id/bulk-runs`), read as the shop chat is. On a
 * booted engine; the record is written before the provider key is checked, so no model is needed.
 */
describe('a planner chat records the shop chat it was opened from (real engine)', () => {
  // Built at runtime, never a literal: this repo is public and the commit scan looks for keys.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_DURABLE_MEMORY_ENABLED'];
  const saved: Record<string, string | undefined> = {};
  let api: InstanceType<typeof LynoxHTTPApi> | undefined;
  let baseUrl: string;
  let dir: string | undefined;
  const MANDATE = {
    kind: 'mandate' as const, email: 'recipient@example.invalid', display: 'TEST-DISPLAY',
    mandate_id: 'TEST-MANDATE-1', mandate_expires_at: '2100-01-01T00:00:00.000Z',
  };

  type Engine = { getEngineDb: () => EngineDb | null; getToolContext: () => { containment: Containment | null }; getThreadStore: () => ThreadStore | null };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const db = (): EngineDb => engine().getEngineDb()!;
  const contain = (threadId: string): void => {
    engine().getToolContext().containment!.contain({ kind: 'thread', id: threadId }, { kind: 'shopify', connectionId: 'p-1' }, 'shop-a.example');
  };

  async function call(path: string, init: { method?: string; body?: Record<string, unknown>; cookie?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (init.cookie !== undefined) headers['Cookie'] = `lynox_session=${init.cookie}`;
    else headers['Authorization'] = `Bearer ${SECRET}`;
    return fetch(`${baseUrl}${path}`, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  }
  async function newChat(cookie?: string): Promise<string> {
    const res = await call('/api/sessions', { method: 'POST', body: {}, ...(cookie !== undefined ? { cookie } : {}) });
    const text = await res.text();
    const id = (JSON.parse(text) as { sessionId?: unknown }).sessionId;
    // A chat that was not created would make every check below pass for the wrong reason.
    if (typeof id !== 'string' || id === '') throw new Error(`no chat: ${String(res.status)} ${text}`);
    return id;
  }
  async function firstRun(planner: string, origin: string, cookie?: string): Promise<void> {
    await call(`/api/sessions/${planner}/run`, { method: 'POST', body: { task: 'improve the descriptions', context: { kind: 'contained-origin', id: origin } }, ...(cookie !== undefined ? { cookie } : {}) });
  }
  const mandateCookie = (): string => webUiLoginSession(SECRET, MANDATE)!.token;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-planner-origin-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    // A mandate signs in only where durable knowledge is on.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    await call('/api/config', { method: 'PUT', body: { bulk_runs_enabled: true } });
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  it('records a contained chat the owner names on the planner\'s first run', async () => {
    const shop = await newChat();
    contain(shop);
    const planner = await newChat();
    await firstRun(planner, shop);
    expect(plannerOriginOf(db(), planner)).toBe(shop);
  });

  it('records nothing for a chat that is not contained, one that does not exist, or the planner itself', async () => {
    const clean = await newChat();
    const p1 = await newChat();
    await firstRun(p1, clean);
    expect(plannerOriginOf(db(), p1)).toBeNull();
    const p2 = await newChat();
    await firstRun(p2, 'no-such-chat');
    expect(plannerOriginOf(db(), p2)).toBeNull();
    // Contained, but no chat of that id: the containment store alone does not make it a chat.
    contain('gone-chat');
    expect(engine().getToolContext().containment!.isContained({ threadId: 'gone-chat' })).toBe(true);
    const p4 = await newChat();
    await firstRun(p4, 'gone-chat');
    expect(plannerOriginOf(db(), p4)).toBeNull();
    const p3 = await newChat();
    contain(p3);
    await firstRun(p3, p3);
    expect(plannerOriginOf(db(), p3)).toBeNull();
  });

  it('records nothing for a person who may not read the shop chat', async () => {
    const shop = await newChat();
    contain(shop);
    const planner = await newChat(mandateCookie());
    await firstRun(planner, shop, mandateCookie());
    expect(plannerOriginOf(db(), planner)).toBeNull();
  });

  it('records a contained chat the person started themselves', async () => {
    const shop = await newChat(mandateCookie());
    contain(shop);
    const planner = await newChat(mandateCookie());
    await firstRun(planner, shop, mandateCookie());
    expect(plannerOriginOf(db(), planner)).toBe(shop);
  });

  it('keeps the first record: a later run naming another chat does not move it', async () => {
    const shop = await newChat();
    contain(shop);
    const other = await newChat();
    contain(other);
    const planner = await newChat();
    await firstRun(planner, shop);
    await firstRun(planner, other);
    expect(plannerOriginOf(db(), planner)).toBe(shop);
  });

  it('records nothing for a chat that already holds messages', async () => {
    const shop = await newChat();
    contain(shop);
    const used = await newChat();
    engine().getThreadStore()!.appendMessages(used, [{ role: 'user', content: 'an earlier question' }], 0);
    await firstRun(used, shop);
    expect(plannerOriginOf(db(), used)).toBeNull();
  });

  it('lists for the shop chat the runs planned in its planner and none from other chats', async () => {
    const shop = await newChat();
    contain(shop);
    const planner = await newChat();
    await firstRun(planner, shop);
    const ledger = new BulkLedger(db(), null);
    const plan = (createdBy: string): string => ledger.recordDryRun({
      createdBy, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
    }).id;
    const fromPlanner = plan(planner);
    const elsewhere = plan(await newChat());
    // Another shop chat with a planner of its own: its run stays with that chat.
    const otherShop = await newChat();
    contain(otherShop);
    const otherPlanner = await newChat();
    await firstRun(otherPlanner, otherShop);
    const fromOtherPlanner = plan(otherPlanner);
    const res = await call(`/api/threads/${shop}/bulk-runs`);
    expect(res.status).toBe(200);
    const ids = ((await res.json()) as { runs: Array<{ id: string }> }).runs.map((r) => r.id);
    expect(ids).toEqual([fromPlanner]);
    expect(ids).not.toContain(elsewhere);
    expect(ids).not.toContain(fromOtherPlanner);
    const otherIds = ((await (await call(`/api/threads/${otherShop}/bulk-runs`)).json()) as { runs: Array<{ id: string }> }).runs.map((r) => r.id);
    expect(otherIds).toEqual([fromOtherPlanner]);
  });

  it('lists for the shop chat a run planned against a web address by a sub-agent of its planner', async () => {
    const shop = await newChat();
    contain(shop);
    const planner = await newChat();
    await firstRun(planner, shop);
    const ledger = new BulkLedger(db(), null);
    const key = 'https://shop-b.example/products/1';
    // A sub-agent's run names no chat of its own, only the one it ran for.
    const out = ledger.recordExternalPlan({
      createdBy: undefined, planningThread: planner, principal: OWNER_PRINCIPAL, ownerWatching: true,
      host: 'shop-b.example', targets: [{ key, invalid: 'after_not_object' }], contract: mintBulkContract('shop-b.example', [key]),
    });
    if (!out.ok) throw new Error(out.reason);
    const ids = ((await (await call(`/api/threads/${shop}/bulk-runs`)).json()) as { runs: Array<{ id: string }> }).runs.map((r) => r.id);
    expect(ids).toEqual([out.status.id]);
  });

  it('refuses the list of a shop chat to a person who may not read it', async () => {
    const shop = await newChat();
    contain(shop);
    const res = await call(`/api/threads/${shop}/bulk-runs`, { cookie: mandateCookie() });
    expect(res.status).toBe(403);
  });

  it('says a run planned in a chat that read shop data carries values from shop data, and a clean one does not', async () => {
    const ledger = new BulkLedger(db(), null);
    const plan = (createdBy: string): string => ledger.recordDryRun({
      createdBy, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
    }).id;
    const read = async (id: string): Promise<unknown> => ((await (await call(`/api/bulk/runs/${id}`)).json()) as { valuesFromShopData: unknown }).valuesFromShopData;
    const shopChat = await newChat();
    contain(shopChat);
    expect(await read(plan(shopChat))).toBe(true);
    expect(await read(plan(await newChat()))).toBe(false);
  });

  it('says a run whose source carries a shop\'s stamp carries values from shop data, planned in a clean chat or in none', async () => {
    const ledger = new BulkLedger(db(), null);
    const key = 'https://shop-a.example/products/1';
    const stamp = [{ kind: 'shopify', connectionId: 'p-1', host: 'shop-a.example' }] as const;
    const plan = (createdBy: string | undefined, sourceStamp?: typeof stamp): string => {
      const out = ledger.recordExternalPlan({
        createdBy, sourceStamp, principal: OWNER_PRINCIPAL, ownerWatching: true,
        host: 'shop-a.example', targets: [{ key, invalid: 'after_not_object' }], contract: mintBulkContract('shop-a.example', [key]),
      });
      if (!out.ok) throw new Error(out.reason);
      return out.status.id;
    };
    const read = async (id: string): Promise<unknown> => ((await (await call(`/api/bulk/runs/${id}`)).json()) as { valuesFromShopData: unknown }).valuesFromShopData;
    const clean = await newChat();
    const runs = [plan(clean, stamp), plan(undefined, stamp), plan(clean), plan(undefined)];
    expect(await read(runs[0]!)).toBe(true);
    expect(await read(runs[1]!)).toBe(true);
    // The same plans without a stamp, in the clean chat and in none: nothing came from a shop.
    expect(await read(runs[2]!)).toBe(false);
    expect(await read(runs[3]!)).toBe(false);
    // Discarded, so the previews waiting for approval stay under the cap for the tests after this.
    for (const id of runs) ledger.discardRun(id);
  });

  it('says a run planned in a planner opened from a shop chat was, one from another chat was not, and one with no chat was not', async () => {
    const shop = await newChat();
    contain(shop);
    const planner = await newChat();
    await firstRun(planner, shop);
    const ledger = new BulkLedger(db(), null);
    const plan = (createdBy: string | undefined, planningThread?: string): string => ledger.recordDryRun({
      createdBy, planningThread, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
    }).id;
    const read = async (id: string): Promise<unknown> => ((await (await call(`/api/bulk/runs/${id}`)).json()) as { plannedFromShopChat: unknown }).plannedFromShopChat;
    expect(await read(plan(planner))).toBe(true);
    // A sub-agent's run names no chat of its own, only the one it ran for.
    const childRun = plan(undefined, planner);
    expect(await read(childRun)).toBe(true);
    expect(((await (await call(`/api/threads/${shop}/bulk-runs`)).json()) as { runs: Array<{ id: string }> }).runs.map((r) => r.id)).toContain(childRun);
    expect(await read(plan(await newChat()))).toBe(false);
    expect(await read(plan(undefined))).toBe(false);
  });

  it('refuses the first run of a planner another person started, and records nothing', async () => {
    const shop = await newChat();
    contain(shop);
    const planner = await newChat();
    const res = await call(`/api/sessions/${planner}/run`, { method: 'POST', body: { task: 'x', context: { kind: 'contained-origin', id: shop } }, cookie: mandateCookie() });
    // The run route refuses before the record is reached; the record's own check is the second wall.
    expect(res.status).toBe(403);
    expect(plannerOriginOf(db(), planner)).toBeNull();
  });

  it('records nothing for a planner another person started, when the record is reached past the route\'s refusal', async () => {
    // The shop chat is the delegate's own, so only the planner's starter stands between them.
    const shop = await newChat(mandateCookie());
    contain(shop);
    const planner = await newChat();
    const record = (api as unknown as { _recordPlannerOrigin: (p: RequestPrincipal, planner: string, origin: string) => boolean })._recordPlannerOrigin.bind(api);
    const delegate: RequestPrincipal = { kind: 'mandate', email: MANDATE.email, mandateId: MANDATE.mandate_id };
    expect(record(delegate, planner, shop)).toBe(false);
    expect(plannerOriginOf(db(), planner)).toBeNull();
    // The same planner and chat are recorded for the person who started the planner.
    expect(record(OWNER_PRINCIPAL, planner, shop)).toBe(true);
    expect(plannerOriginOf(db(), planner)).toBe(shop);
  });
});
