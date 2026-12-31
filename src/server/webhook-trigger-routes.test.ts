import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';
import type { Engine } from '../core/engine.js';
import type { ApiProfile } from '../core/api-store.js';
import { MANDATE_TAG_PREFIX } from '../core/request-principal.js';
import { WorkflowStore } from '../core/workflow-store.js';
import type { WebhookSubscriptionApi } from '../core/webhook-subscriptions.js';
import { mintRouteToken, parseWebhookSpec } from '../core/webhook-verifiers.js';
import { setContainmentErasureForTests } from '../core/containment-erasure.js';
import { OWNER_PRINCIPAL, principalTag } from '../core/request-principal.js';

/**
 * The webhook trigger routes on a real engine, with a stub store behind the subscriptions: only
 * the owner's browser session creates, deletes or enables one; a token is refused, a helper by the
 * routes' owner-only stance; no answer carries the route token or the address.
 */
describe('webhook trigger routes (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ORIGIN = 'https://lynox.my-company.ch';
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_FEATURE_INBOUND_WEBHOOKS', 'ORIGIN', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_INSTANCE_ID'];
  const tokens: string[] = [];
  const removed: string[] = [];
  let next = 500;
  let stub: WebhookSubscriptionApi;

  const request = (auth: 'token' | 'session', method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: auth === 'token'
        ? { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }
        : { cookie: `lynox_session=${webUiLoginSession(SECRET, null)!.token}`, 'sec-fetch-site': 'same-origin', 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const webhookRows = (): Array<{ id: string; condition_json: string }> =>
    engine().getEngineDb()!.getDb().prepare("SELECT id, condition_json FROM triggers WHERE source = 'webhook'").all() as Array<{ id: string; condition_json: string }>;
  const body = { title: 'Product changed', pipelineId: 'wf-products', connectionId: 'shop-a', topic: 'products/update' };

  function shopProfile(id: string, extra: Partial<ApiProfile> = {}): ApiProfile {
    return {
      id, name: 'Shop', base_url: `https://${id}.myshopify.com`, description: 'store',
      auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: id } } },
      ...extra,
    } as ApiProfile;
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-webhook-routes-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'true';
    process.env['ORIGIN'] = ORIGIN;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    stub = {
      create: async (_c, _t, routeToken) => { tokens.push(routeToken); return { ok: true, subscriptionId: `gid://shopify/WebhookSubscription/${String(next++)}` }; },
      remove: async (_c, id) => { removed.push(id); return true; },
      list: async () => ({ ok: true, ids: new Set(), complete: true }),
    };
    engine().setWebhookSubscriptionApi(stub);
    new WorkflowStore(engine().getEngineDb()!).upsert({ id: 'wf-products', name: 'Products', definitionJson: '{}', isTemplate: false }, null);
    const store = engine().getApiStore()!;
    for (const p of [shopProfile('shop-a'), shopProfile('shop-m', { created_by: `${MANDATE_TAG_PREFIX}m-1` } as Partial<ApiProfile>)]) {
      const stored = store.save(p);
      if (!stored.ok) throw new Error(stored.reason);
    }
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  beforeEach(() => {
    process.env['ORIGIN'] = ORIGIN;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
  });

  it('every route is the owner\'s alone by its stance', () => {
    const table = api.routeStancesForTesting();
    for (const key of ['POST /api/triggers/webhook', 'DELETE /api/triggers/webhook/:id', 'POST /api/triggers/webhook/:id/enable']) {
      expect(table.find((r) => `${r.method} ${r.path}` === key)?.stance?.kind, key).toBe('owner-only');
    }
  });

  it('refuses a token, the owner\'s included, and creates nothing', async () => {
    const res = await request('token', 'POST', '/api/triggers/webhook', body);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe('session_only');
    expect(webhookRows()).toEqual([]);
    expect(tokens).toEqual([]);
  });

  it('refuses a connection a mandate made', async () => {
    const res = await request('session', 'POST', '/api/triggers/webhook', { ...body, connectionId: 'shop-m' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe('mandate_connection');
    expect(tokens).toEqual([]);
  });

  it('refuses a topic outside the list', async () => {
    const res = await request('session', 'POST', '/api/triggers/webhook', { ...body, topic: 'orders/create' });
    expect(res.status).toBe(400);
    expect(tokens).toEqual([]);
  });

  it('refuses an ORIGIN that is not public https, and names it', async () => {
    process.env['ORIGIN'] = 'http://localhost:3000';
    const res = await request('session', 'POST', '/api/triggers/webhook', body);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/ORIGIN.*tunnel/s);
    expect(tokens).toEqual([]);
  });

  it('the owner\'s session creates one, and the answer carries neither the token nor the address', async () => {
    const res = await request('session', 'POST', '/api/triggers/webhook', body);
    const text = await res.text();
    expect(res.status, text).toBe(201);
    expect(tokens).toHaveLength(1);
    expect(text).not.toContain(tokens[0]!);
    expect(text).not.toContain(ORIGIN);
    expect(text).not.toContain('/api/webhooks/');
    expect(webhookRows()).toHaveLength(1);
    expect(JSON.stringify(webhookRows())).not.toContain(tokens[0]!);
  });

  it('a second one for the same connection and topic is refused with 409', async () => {
    const res = await request('session', 'POST', '/api/triggers/webhook', body);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe('topic_taken');
    expect(tokens).toHaveLength(1);
  });

  it('a workflow that needs a person along the way is refused with its own code, and nothing is subscribed', async () => {
    const { getPipelineStore } = await import('../tools/builtin/pipeline.js');
    const id = 'wf-needs-person';
    getPipelineStore().set(id, {
      id, name: 'Needs a person', goal: 'g', template: true, mode: 'interactive',
      steps: [{ id: 'k', task: 'ask_secret for the key' }],
    } as unknown as Parameters<ReturnType<typeof getPipelineStore>['set']>[1]);
    try {
      // The same connection and topic as the trigger above: the workflow is refused before the topic is.
      const res = await request('session', 'POST', '/api/triggers/webhook', { ...body, pipelineId: id });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code?: string }).code).toBe('workflow_needs_person');
      expect(tokens).toHaveLength(1);
    } finally {
      getPipelineStore().delete(id);
    }
  });

  it('the plain task delete refuses a trigger that holds a subscription', async () => {
    const id = webhookRows()[0]!.id;
    const res = await request('session', 'DELETE', `/api/tasks/${id}`);
    expect(res.status).toBe(409);
    expect(webhookRows()).toHaveLength(1);
  });

  it('re-enable under a token is refused; in the session it is refused while the subscription stands', async () => {
    const id = webhookRows()[0]!.id;
    expect((await request('token', 'POST', `/api/triggers/webhook/${id}/enable`)).status).toBe(403);
    expect((await request('session', 'POST', `/api/triggers/webhook/${id}/enable`)).status).toBe(409);
  });

  it('delete under a token is refused; in the session it removes the subscription and the trigger', async () => {
    const id = webhookRows()[0]!.id;
    const sub = parseWebhookSpec(webhookRows()[0]!.condition_json)?.subscriptionId;
    expect((await request('token', 'DELETE', `/api/triggers/webhook/${id}`)).status).toBe(403);
    expect(removed).toEqual([]);
    const res = await request('session', 'DELETE', `/api/triggers/webhook/${id}`);
    expect(res.status).toBe(200);
    expect(removed).toEqual([sub]);
    expect(webhookRows()).toEqual([]);
  });

  it('refuses every route without LYNOX_HTTP_SECRET and names the variable', async () => {
    delete process.env['LYNOX_HTTP_SECRET'];
    const res = await request('session', 'POST', '/api/triggers/webhook', body);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string; error: string })).toMatchObject({ code: 'http_secret_required', error: expect.stringContaining('LYNOX_HTTP_SECRET') });
    expect(webhookRows()).toEqual([]);
  });

  it('the plain task delete names the webhook trigger route to delete it with, and no page', async () => {
    const res = await request('session', 'POST', '/api/triggers/webhook', { ...body, topic: 'products/delete' });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const refused = await request('session', 'DELETE', `/api/tasks/${id}`);
    expect(refused.status).toBe(409);
    const text = ((await refused.json()) as { error: string }).error;
    expect(text).toContain('DELETE /api/triggers/webhook/:id');
    expect(text).not.toMatch(/page/i);
    expect((await request('session', 'DELETE', `/api/triggers/webhook/${id}`)).status).toBe(200);
  });

  it('with the switch off a trigger is still deleted with its subscription; create and enable stay refused', async () => {
    const made = await request('session', 'POST', '/api/triggers/webhook', { ...body, topic: 'products/create' });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    const row = webhookRows().find((r) => r.id === id)!;
    const sub = parseWebhookSpec(row.condition_json)?.subscriptionId;
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'false';
    try {
      const create = await request('session', 'POST', '/api/triggers/webhook', { ...body, topic: 'products/update' });
      expect(create.status).toBe(409);
      expect(((await create.json()) as { code: string }).code).toBe('webhooks_off');
      const enable = await request('session', 'POST', `/api/triggers/webhook/${id}/enable`);
      expect(enable.status).toBe(409);
      expect(((await enable.json()) as { code: string }).code).toBe('webhooks_off');
      // Even off, a token is refused: the switch opens nothing else.
      expect((await request('token', 'DELETE', `/api/triggers/webhook/${id}`)).status).toBe(403);
      const del = await request('session', 'DELETE', `/api/triggers/webhook/${id}`);
      expect(del.status).toBe(200);
      expect(removed).toContain(sub);
      expect(webhookRows().find((r) => r.id === id)).toBeUndefined();
    } finally {
      process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'true';
    }
  });

  /** A webhook trigger on `connectionId` with a subscription, as the route stores one. */
  function triggerOn(connectionId: string): { id: string; subscriptionId: string } {
    const owner = principalTag(OWNER_PRINCIPAL);
    const subscriptionId = `gid://shopify/WebhookSubscription/${String(next++)}`;
    const made = engine().getTaskManager()!.createWebhookTrigger({
      title: 'On a connection', pipelineId: 'wf-products', verifier: 'shopify-hmac', connectionId, topic: 'products/update',
      confirmedAt: new Date().toISOString(), confirmedBy: owner, createdBy: owner, route: mintRouteToken(), subscriptionId,
    });
    return { id: made.trigger.id, subscriptionId };
  }
  const stateOf = (id: string): string | undefined => parseWebhookSpec(webhookRows().find((r) => r.id === id)!.condition_json)?.state;
  function plainProfile(id: string): void {
    const stored = engine().getApiStore()!.save({
      id, name: 'Plain', base_url: `https://${id}.example.com`, description: 'plain', auth: { type: 'none' },
      custom_endpoint_ack: { accepted: true, hosts: [`${id}.example.com`], accepted_at: '2026-12-28T00:00:00.000Z' },
    } as ApiProfile);
    if (!stored.ok) throw new Error(stored.reason);
  }

  it('the erase of a store connection deletes its triggers\' subscriptions before the erasure begins', async () => {
    const stored = engine().getApiStore()!.save(shopProfile('shop-e'));
    if (!stored.ok) throw new Error(stored.reason);
    const t = triggerOn('shop-e');
    const restore = setContainmentErasureForTests(true);
    try {
      const res = await request('session', 'POST', '/api/connections/shop-e/erase');
      expect(res.status, await res.text()).toBe(202);
      expect(removed).toContain(t.subscriptionId);
    } finally {
      restore();
    }
  });

  it('an erase that is refused deletes no subscription and leaves the trigger as it was', async () => {
    plainProfile('plain-x');
    const t = triggerOn('plain-x');
    const restore = setContainmentErasureForTests(true);
    try {
      const res = await request('session', 'POST', '/api/connections/plain-x/erase');
      expect(res.status).toBe(404);
      expect(removed).not.toContain(t.subscriptionId);
      expect(stateOf(t.id)).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('the settings delete of a connection deletes its triggers\' subscriptions first', async () => {
    plainProfile('plain-y');
    const t = triggerOn('plain-y');
    const res = await request('session', 'DELETE', '/api/api-profiles/plain-y');
    expect(res.status, await res.text()).toBe(200);
    expect(removed).toContain(t.subscriptionId);
    expect(stateOf(t.id)).toBe('connection_removed');
  });

  it('a settings delete whose removal throws tells the triggers whose subscription went that the connection stayed', async () => {
    plainProfile('plain-z');
    const t = triggerOn('plain-z');
    const store = engine().getApiStore()!;
    const original = store.remove.bind(store);
    store.remove = () => { throw new Error('disk gone'); };
    try {
      const res = await request('session', 'DELETE', '/api/api-profiles/plain-z');
      expect(res.status).toBe(500);
    } finally {
      store.remove = original;
    }
    expect(removed).toContain(t.subscriptionId);
    expect(stateOf(t.id)).toBe('removed_by_provider');
  });

  it('an error that is no refusal answers 500 with only what is known, and not that nothing was left at the store', async () => {
    const create = stub.create;
    stub.create = async () => { throw new Error('socket hang up'); };
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const res = await request('session', 'POST', '/api/triggers/webhook', { ...body, connectionId: 'shop-a', topic: 'products/create' });
      expect(res.status).toBe(500);
      const text = ((await res.json()) as { error: string }).error;
      expect(text).toBe('The webhook trigger change stopped with an error, and how far it got is not known. Look at the trigger before you try again.');
      expect(text).not.toMatch(/nothing was sent|undone/i);
    } finally {
      stub.create = create;
      stderr.mockRestore();
    }
  });
});
