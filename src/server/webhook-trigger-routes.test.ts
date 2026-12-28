import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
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
import { parseWebhookSpec } from '../core/webhook-verifiers.js';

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
    const stub: WebhookSubscriptionApi = {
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
});
