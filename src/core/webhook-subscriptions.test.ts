import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { TriggerStore, WebhookTopicTakenError } from './trigger-store.js';
import { WorkflowStore } from './workflow-store.js';
import { ConnectionStore } from './connection-store.js';
import { hashRouteToken, parseWebhookSpec } from './webhook-verifiers.js';
import { ORIGIN_NOT_PUBLIC_TEXT, WebhookSubscriptions, WebhookTriggerRefused, type WebhookConnectionView, type WebhookSubscriptionApi } from './webhook-subscriptions.js';

/**
 * The subscriptions of the webhook triggers, against a stub store: the order of each step, what
 * refuses before anything is sent, and the start check. No network.
 */

const ORIGIN = 'https://lynox.my-company.ch';
const subId = (n: number): string => `gid://shopify/WebhookSubscription/${String(n)}`;

interface Call { op: 'create' | 'remove' | 'list'; connectionId: string; detail: string; triggers: number }

describe('webhook subscriptions', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  let store: TriggerStore;
  let calls: Call[];
  let tokens: string[];
  let next: number;
  let held: Set<string>;
  let createOk: boolean;
  let removeOk: boolean;
  let list: (signal: AbortSignal) => Promise<{ ok: true; ids: ReadonlySet<string>; complete: boolean } | { ok: false }>;
  let views: Record<string, WebhookConnectionView>;
  let logs: string[];
  let subs: WebhookSubscriptions;

  const triggerCount = (): number => (engine.getDb().prepare("SELECT COUNT(*) AS n FROM triggers WHERE source = 'webhook'").get() as { n: number }).n;

  beforeEach(() => {
    vi.stubEnv('ORIGIN', ORIGIN);
    dir = mkdtempSync(join(tmpdir(), 'lynox-webhook-subs-'));
    history = new RunHistory(join(dir, 'test.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    store = new TriggerStore(engine);
    new WorkflowStore(engine).upsert({ id: 'wf-products', name: 'Products', definitionJson: '{}', isTemplate: false }, null);
    for (const id of ['shop-a', 'shop-b']) {
      new ConnectionStore(engine).upsert({
        id, kind: 'api', name: 'Shop', subjectId: null, direction: 'outbound',
        configJson: JSON.stringify({ base_url: `https://${id}.myshopify.com/admin/api/2026-10`, auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: id } } } }),
        vaultKeys: [], status: 'active',
      });
    }
    calls = []; tokens = []; next = 100; held = new Set(); createOk = true; removeOk = true; logs = [];
    list = async () => ({ ok: true, ids: new Set(held), complete: true });
    views = {
      'shop-a': { shopHost: 'shop-a.myshopify.com', mandateMade: false },
      'shop-b': { shopHost: 'shop-b.myshopify.com', mandateMade: false },
    };
    const api: WebhookSubscriptionApi = {
      create: async (connectionId, topic, routeToken) => {
        calls.push({ op: 'create', connectionId, detail: topic, triggers: triggerCount() });
        tokens.push(routeToken);
        if (!createOk) return { ok: false };
        const id = subId(next++);
        held.add(id);
        return { ok: true, subscriptionId: id };
      },
      remove: async (connectionId, subscriptionId) => {
        calls.push({ op: 'remove', connectionId, detail: subscriptionId, triggers: triggerCount() });
        if (!removeOk) return false;
        held.delete(subscriptionId);
        return true;
      },
      list: async (connectionId, signal) => {
        calls.push({ op: 'list', connectionId, detail: '', triggers: triggerCount() });
        return list(signal);
      },
    };
    subs = new WebhookSubscriptions({ engineDb: engine, taskManager: tm, api, connection: (id) => views[id], log: (line) => { logs.push(line); } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    try { engine.close(); } catch { /* closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const input = (topic = 'products/update', connectionId = 'shop-a') => ({ title: 'Product changed', pipelineId: 'wf-products', connectionId, topic });
  const spec = (id: string) => parseWebhookSpec((engine.getDb().prepare('SELECT condition_json FROM triggers WHERE id = ?').get(id) as { condition_json: string }).condition_json);
  async function refusal(work: Promise<unknown>): Promise<WebhookTriggerRefused> {
    try { await work; } catch (err) { if (err instanceof WebhookTriggerRefused) return err; throw err; }
    throw new Error('not refused');
  }

  describe('create', () => {
    it('subscribes first, then stores the trigger with its topic and subscription id under the token it subscribed', async () => {
      const trigger = await subs.create(input());
      expect(calls.map((c) => [c.op, c.triggers])).toEqual(Array.of(['create', 0]));
      expect(spec(trigger.id)).toMatchObject({ verifier: 'shopify-hmac', topic: 'products/update', subscriptionId: subId(100) });
      expect(store.findWebhookReceiver(hashRouteToken(tokens[0]!))?.id).toBe(trigger.id);
      expect(JSON.stringify(trigger)).not.toContain(tokens[0]!);
    });

    it('stores nothing when the store does not create the subscription', async () => {
      createOk = false;
      const err = await refusal(subs.create(input()));
      expect([err.status, err.code]).toEqual([502, 'subscription_failed']);
      expect(triggerCount()).toBe(0);
    });

    it('deletes the subscription again when the trigger cannot be stored', async () => {
      vi.spyOn(tm, 'createWebhookTrigger').mockImplementation(() => { throw new Error('disk full'); });
      await refusal(subs.create(input()));
      expect(calls.map((c) => [c.op, c.detail])).toEqual(Array.of(['create', 'products/update'], ['remove', subId(100)]));
      expect(held.size).toBe(0);
    });

    it('refuses a topic outside the list before anything is sent', async () => {
      const err = await refusal(subs.create(input('orders/create')));
      expect([err.status, err.code]).toEqual([400, 'topic']);
      expect(calls).toEqual([]);
    });

    it('refuses a second trigger for the same connection and topic before anything is sent, and takes another topic', async () => {
      await subs.create(input());
      const err = await refusal(subs.create(input()));
      expect([err.status, err.code]).toEqual([409, 'topic_taken']);
      expect(calls.filter((c) => c.op === 'create')).toHaveLength(1);
      await subs.create(input('products/delete'));
      await subs.create(input('products/update', 'shop-b'));
      expect(triggerCount()).toBe(3);
    });

    it.each(Array.of(['no ORIGIN', ''], ['plain http', 'http://lynox.my-company.ch'], ['localhost', 'https://localhost:3000']))('refuses %s, naming ORIGIN and the tunnel', async (_l, origin) => {
      vi.stubEnv('ORIGIN', origin);
      const err = await refusal(subs.create(input()));
      expect([err.status, err.code, err.message]).toEqual([409, 'origin_not_public', ORIGIN_NOT_PUBLIC_TEXT]);
      expect(err.message).toMatch(/ORIGIN/);
      expect(err.message).toMatch(/tunnel/);
      expect(calls).toEqual([]);
    });

    it('refuses a connection a mandate made', async () => {
      views['shop-a'] = { shopHost: 'shop-a.myshopify.com', mandateMade: true };
      const err = await refusal(subs.create(input()));
      expect([err.status, err.code]).toEqual([403, 'mandate_connection']);
      expect(calls).toEqual([]);
    });

    it('refuses a connection that is no Shopify store, and one that does not exist', async () => {
      views['shop-a'] = { shopHost: null, mandateMade: false };
      expect((await refusal(subs.create(input()))).code).toBe('not_shopify');
      expect((await refusal(subs.create(input('products/update', 'gone')))).status).toBe(404);
      expect(calls).toEqual([]);
    });
  });

  it('the store refuses a second trigger for one topic inside its insert as well', () => {
    const p = { title: 't', pipelineId: 'wf-products', verifier: 'shopify-hmac' as const, connectionId: 'shop-a', topic: 'products/update' as const };
    tm.createWebhookTrigger(p);
    expect(() => tm.createWebhookTrigger(p)).toThrow(WebhookTopicTakenError);
  });

  describe('delete', () => {
    it('deletes the subscription first, then the trigger', async () => {
      const trigger = await subs.create(input());
      expect(await subs.remove(trigger.id)).toBe(true);
      expect(calls.map((c) => [c.op, c.triggers])).toEqual(Array.of(['create', 0], ['remove', 1]));
      expect(triggerCount()).toBe(0);
      expect(held.size).toBe(0);
    });

    it('keeps the trigger when the subscription cannot be deleted and the store still lists it', async () => {
      const trigger = await subs.create(input());
      removeOk = false;
      const err = await refusal(subs.remove(trigger.id));
      expect([err.status, err.code]).toEqual([502, 'subscription_not_removed']);
      expect(triggerCount()).toBe(1);
    });

    it('deletes the trigger when the store no longer has its subscription', async () => {
      const trigger = await subs.create(input());
      removeOk = false;
      held.clear();
      expect(await subs.remove(trigger.id)).toBe(true);
      expect(triggerCount()).toBe(0);
    });

    it('keeps the trigger when the delete fails and the list does not reach its end', async () => {
      const trigger = await subs.create(input());
      removeOk = false;
      held.clear();
      list = async () => ({ ok: true, ids: new Set(), complete: false });
      await refusal(subs.remove(trigger.id));
      expect(triggerCount()).toBe(1);
    });
  });

  describe('connection removed', () => {
    it('deletes the subscriptions of that connection\'s triggers first, and the removal sets their state', async () => {
      const a = await subs.create(input());
      const a2 = await subs.create(input('products/delete'));
      await subs.create(input('products/update', 'shop-b'));
      calls = [];
      await subs.beforeConnectionRemoved('shop-a');
      expect(calls.map((c) => [c.op, c.connectionId, c.detail]).sort()).toEqual(Array.of(['remove', 'shop-a', subId(100)], ['remove', 'shop-a', subId(101)]));
      new ConnectionStore(engine).removeApiWithRecord('shop-a', 'closing', new Date());
      expect(spec(a.id)?.state).toBe('connection_removed');
      expect(spec(a2.id)?.state).toBe('connection_removed');
      expect([...held]).toEqual([subId(102)]);
    });

    it('a delete that fails does not hold the removal up and is logged without an address', async () => {
      await subs.create(input());
      removeOk = false;
      await subs.beforeConnectionRemoved('shop-a');
      expect(logs.join('\n')).toMatch(/could not be removed/);
      expect(logs.join('\n')).not.toContain(ORIGIN);
    });

    it('a connection kept after its subscriptions went sets those triggers to removed by the provider, and only those', async () => {
      const a = await subs.create(input());
      const a2 = await subs.create(input('products/delete'));
      // The second one's delete fails: its subscription stands, and the trigger stays as it was.
      const api = (subs as unknown as { deps: { api: WebhookSubscriptionApi } }).deps.api;
      const remove = api.remove;
      api.remove = async (c, id) => (id === subId(101) ? false : remove(c, id));
      const deleted = await subs.beforeConnectionRemoved('shop-a');
      expect(deleted).toEqual([{ triggerId: a.id, subscriptionId: subId(100) }]);
      subs.connectionKept(deleted);
      expect(spec(a.id)?.state).toBe('removed_by_provider');
      expect(spec(a2.id)?.state).toBeUndefined();
      // The owner enables it again: a new subscription under a new token.
      await subs.reenable(a.id);
      expect(spec(a.id)).toMatchObject({ subscriptionId: subId(102) });
      expect(spec(a.id)?.state).toBeUndefined();
    });

    it('a connection that went after all is not marked kept', async () => {
      const a = await subs.create(input());
      const deleted = await subs.beforeConnectionRemoved('shop-a');
      new ConnectionStore(engine).removeApiWithRecord('shop-a', 'closing', new Date());
      subs.connectionKept(deleted);
      expect(spec(a.id)?.state).toBe('connection_removed');
    });
  });

  describe('re-enable', () => {
    it('subscribes under a new token; the old token opens nothing, the new one the trigger', async () => {
      const trigger = await subs.create(input());
      const old = tokens[0]!;
      expect(store.setWebhookState(trigger.id, 'removed_by_provider', subId(100))).toBe(true);
      await subs.reenable(trigger.id);
      const fresh = tokens[1]!;
      expect(fresh).not.toBe(old);
      expect(store.findWebhookReceiver(hashRouteToken(old))).toBeUndefined();
      expect(store.findWebhookReceiver(hashRouteToken(fresh))?.id).toBe(trigger.id);
      expect(spec(trigger.id)).toMatchObject({ subscriptionId: subId(101) });
      expect(spec(trigger.id)?.state).toBeUndefined();
    });

    it('a re-enable that loses its race removes the new subscription again and logs it, without an address or a token', async () => {
      const trigger = await subs.create(input());
      expect(store.setWebhookState(trigger.id, 'removed_by_provider', subId(100))).toBe(true);
      vi.spyOn(store.constructor.prototype as TriggerStore, 'replaceWebhookRoute').mockReturnValue(false);
      expect((await refusal(subs.reenable(trigger.id))).code).toBe('changed');
      expect(calls.filter((c) => c.op === 'remove').map((c) => c.detail)).toEqual([subId(101)]);
      expect(logs.join('\n')).toMatch(/changed while it was being enabled; the new subscription was removed again/);
      removeOk = false;
      expect((await refusal(subs.reenable(trigger.id))).code).toBe('changed');
      expect(logs.join('\n')).toMatch(/could not be removed again/);
      for (const t of tokens) expect(logs.join('\n')).not.toContain(t);
      expect(logs.join('\n')).not.toContain(ORIGIN);
    });

    it('refuses a trigger whose subscription was not removed, and one whose connection was', async () => {
      const trigger = await subs.create(input());
      expect((await refusal(subs.reenable(trigger.id))).code).toBe('not_removed');
      new ConnectionStore(engine).removeApiWithRecord('shop-a', 'closing', new Date());
      expect((await refusal(subs.reenable(trigger.id))).code).toBe('connection_removed');
      expect(calls.filter((c) => c.op === 'create')).toHaveLength(1);
    });
  });

  describe('the start check', () => {
    it('reads each connection once and sets a trigger whose subscription is gone to removed by the provider', async () => {
      const a = await subs.create(input());
      const a2 = await subs.create(input('products/delete'));
      const b = await subs.create(input('products/update', 'shop-b'));
      held.delete(subId(100));
      calls = [];
      await subs.startCheck();
      expect(calls.map((c) => [c.op, c.connectionId]).sort()).toEqual(Array.of(['list', 'shop-a'], ['list', 'shop-b']));
      expect(spec(a.id)?.state).toBe('removed_by_provider');
      expect(spec(a2.id)?.state).toBeUndefined();
      expect(spec(b.id)?.state).toBeUndefined();
      expect(calls.some((c) => c.op === 'create')).toBe(false);
      const said = logs.join('\n');
      expect(said).toContain(a.id);
      for (const t of tokens) expect(said).not.toContain(t);
      expect(said).not.toContain(ORIGIN);
    });

    it('a list that fails, throws or does not reach its end sets nothing', async () => {
      const a = await subs.create(input());
      held.clear();
      for (const answer of [
        async () => ({ ok: false as const }),
        async (): Promise<never> => { throw new Error(`${ORIGIN}/api/webhooks/${tokens[0]!}`); },
        async () => ({ ok: true as const, ids: new Set<string>(), complete: false }),
      ]) {
        list = answer;
        await subs.startCheck();
        expect(spec(a.id)?.state).toBeUndefined();
      }
      const said = logs.join('\n');
      expect(said).not.toContain(tokens[0]!);
      expect(said).not.toContain(ORIGIN);
    });

    it('a store that does not answer ends at the timeout, once, and sets nothing', async () => {
      const a = await subs.create(input());
      held.clear();
      list = (signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason as Error); }); });
      calls = [];
      await subs.startCheck(20);
      expect(calls).toHaveLength(1);
      expect(spec(a.id)?.state).toBeUndefined();
    });
  });
});
