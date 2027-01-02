import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { loginSession } from '../../packages/web-ui/src/lib/server/auth.js';
import type { Engine } from '../core/engine.js';
import type { ApiProfile } from '../core/api-store.js';
import { WorkflowStore } from '../core/workflow-store.js';
import { InboundEventStore, type EventLimitKind } from '../core/inbound-events.js';
import { TriggerStore } from '../core/trigger-store.js';
import { WEBHOOK_ALARM_WINDOW_MS, WebhookDeliveryCounts } from '../core/webhook-alarm.js';
import { mintRouteToken } from '../core/webhook-verifiers.js';
import { MAX_WAITING_EVENTS } from './webhook-receiver.js';
import { OWNER_PRINCIPAL, principalTag } from '../core/request-principal.js';
import { configurePersistentBudget, resetPersistentBudget, setPersistentCaps } from '../core/session-budget.js';
import { EVENT_CAP_NOT_STARTED, EVENT_HOLD_NOT_STARTED, EVENT_MAPPING_REFUSED, EVENT_READ_REFUSED, EVENT_RUN_FAILED_EN, EVENT_RUN_LIMIT_NOT_STARTED, EVENT_SHOP_MOVED, EVENT_STOPPED, EVENT_VALUES_UNREADABLE, WEBHOOK_ASKS_RESULT, WORKER_NOTICES, eventLimitStopped, firstRunUnconfirmedReason } from '../core/worker-notices.js';

/**
 * What the trigger page reads of a webhook trigger, on a real engine: the switch in the config,
 * the `webhook` field of the owner's list, the list of failed and dropped events, and the start by
 * hand of a failed event. None of them carries the route token, the address or the subscription.
 */
describe('webhook trigger view routes (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ORIGIN = 'https://lynox.my-company.ch';
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  let mandateCookie: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_FEATURE_INBOUND_WEBHOOKS', 'ORIGIN', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_DURABLE_MEMORY_ENABLED'];
  let next = 900;
  let dedup = 0;

  type Auth = 'token' | 'session' | 'mandate';
  const request = (auth: Auth, method: string, path: string): Promise<Response> => {
    (api as unknown as { rateCounts: Map<string, unknown> }).rateCounts.clear();
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: auth === 'token'
        ? { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }
        : { cookie: `lynox_session=${auth === 'mandate' ? mandateCookie : loginSession(SECRET, null)!.token}`, 'sec-fetch-site': 'same-origin', 'Content-Type': 'application/json' },
    });
  };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const ledger = (): InboundEventStore => new InboundEventStore(engine().getEngineDb()!);

  /** A webhook trigger on the shop connection with a subscription, as the create route stores one. */
  function trigger(topic: 'products/create' | 'products/update' | 'products/delete'): { id: string; subscriptionId: string; token: string } {
    const owner = principalTag(OWNER_PRINCIPAL);
    const subscriptionId = `gid://shopify/WebhookSubscription/${String(next++)}`;
    const route = mintRouteToken();
    const made = engine().getTaskManager()!.createWebhookTrigger({
      title: `On ${topic}`, pipelineId: 'wf-products', verifier: 'shopify-hmac', connectionId: 'shop-a', topic,
      confirmedAt: new Date().toISOString(), confirmedBy: owner, createdBy: owner, route, subscriptionId,
    });
    return { id: made.trigger.id, subscriptionId, token: route.token };
  }

  /**
   * One recorded event of `triggerId`, ended as `end`. Each event is received at least a millisecond
   * after the one before: two events in the same millisecond have no order, and the list sorts by time.
   */
  function event(triggerId: string, end: 'received' | 'failed' | 'dropped' | 'failed_no_values' | 'failed_unreadable', reason = 'The workflow run did not complete.', limitKind?: EventLimitKind): string {
    const l = ledger();
    const key = `k-${String(dedup++)}`;
    const now = new Date(Date.now() + dedup).toISOString();
    l.record({ triggerId, dedupKey: key, now, headers: { 'x-shopify-topic': 'products/update' }, state: end === 'dropped' ? 'dropped' : 'received', reason: end === 'dropped' ? reason : undefined, values: { title: 'Secret value of a third party' } });
    const id = l.listByTrigger(triggerId).find((e) => e.dedupKey === key)!.id;
    if (end === 'failed' || end === 'failed_no_values' || end === 'failed_unreadable') {
      expect(l.begin(id, 'a-1')).toBe(true);
      expect(l.finish(id, 'a-1', { state: 'failed', reason, ...(limitKind === undefined ? {} : { limitKind }) })).toBe(true);
    }
    if (end === 'failed_no_values') engine().getEngineDb()!.getDb().prepare('UPDATE inbound_events SET values_json = NULL WHERE id = ?').run(id);
    // Values kept, but under a key this instance no longer has: the stored text does not decrypt.
    if (end === 'failed_unreadable') engine().getEngineDb()!.getDb().prepare('UPDATE inbound_events SET values_json = ? WHERE id = ?').run(`enc:${randomBytes(48).toString('base64')}`, id);
    return id;
  }
  const stateOf = (eventId: string): string | undefined =>
    (engine().getEngineDb()!.getDb().prepare('SELECT state FROM inbound_events WHERE id = ?').get(eventId) as { state: string } | undefined)?.state;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-webhook-view-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'true';
    // A mandate is let in only on the durable memory tools, as on the fleet.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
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
    const m = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-WEBHOOK',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    if (m === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    new WorkflowStore(engine().getEngineDb()!).upsert({ id: 'wf-products', name: 'Products', definitionJson: '{}', isTemplate: false }, null);
    const stored = engine().getApiStore()!.save({
      id: 'shop-a', name: 'Shop Alpha', base_url: 'https://shop-a.myshopify.com', description: 'store',
      auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'shop-a' } } },
    } as ApiProfile);
    if (!stored.ok) throw new Error(stored.reason);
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
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'true';
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    // Each test makes its own triggers: none of an earlier one stands in its list.
    engine().getEngineDb()!.getDb().prepare("DELETE FROM triggers WHERE source = 'webhook'").run();
  });

  it('the config says whether webhook triggers are switched on', async () => {
    const on = (await (await request('session', 'GET', '/api/config')).json()) as { inbound_webhooks?: { on: boolean } };
    expect(on.inbound_webhooks).toEqual({ on: true });
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'false';
    const off = (await (await request('session', 'GET', '/api/config')).json()) as { inbound_webhooks?: { on: boolean } };
    expect(off.inbound_webhooks).toEqual({ on: false });
  });

  it('the new routes are the owner\'s alone by their stance', () => {
    const table = api.routeStancesForTesting();
    for (const key of ['GET /api/triggers/webhook/:id/events', 'POST /api/triggers/webhook/:id/events/:eventId/run']) {
      expect(table.find((r) => `${r.method} ${r.path}` === key)?.stance?.kind, key).toBe('owner-only');
    }
  });

  it('the owner\'s list carries the webhook field with topic, state, connection, counts and alarm; never the token, the address or the subscription', async () => {
    const t = trigger('products/update');
    event(t.id, 'received');
    event(t.id, 'failed');
    event(t.id, 'dropped', 'The trigger takes no events now.');
    // Two hours ago: an hour with a failure and a repeat, and none passed since.
    const counts = new WebhookDeliveryCounts(engine().getEngineDb()!, () => Date.now() - 2 * WEBHOOK_ALARM_WINDOW_MS);
    counts.count(t.id, 'failure');
    counts.count(t.id, 'duplicate');
    const res = await request('session', 'GET', '/api/triggers');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const row = (JSON.parse(text) as { triggers: Array<{ id: string; webhook?: unknown }> }).triggers.find((r) => r.id === t.id);
    expect(row?.webhook).toEqual({
      topic: 'products/update', state: 'active', connection_id: 'shop-a', connection_name: 'Shop Alpha', waiting: 1, failed: 1,
      alarm: { window_start: expect.any(String), failures: 1, duplicates: 1 },
    });
    for (const secret of [t.token, t.subscriptionId, ORIGIN, '/api/webhooks/', 'subscription_id', 'route_token']) expect(text, secret).not.toContain(secret);
  });

  it('the list says a trigger whose subscription the provider removed, and a person with access gets no webhook field', async () => {
    const t = trigger('products/delete');
    expect(new TriggerStore(engine().getEngineDb()!).setWebhookState(t.id, 'removed_by_provider', t.subscriptionId)).toBe(true);
    const owner = (await (await request('session', 'GET', '/api/triggers')).json()) as { triggers: Array<{ id: string; webhook?: { state: string; alarm: unknown } }> };
    expect(owner.triggers.find((r) => r.id === t.id)?.webhook).toMatchObject({ state: 'removed_by_provider', alarm: null });
    const res = await request('mandate', 'GET', '/api/triggers');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const rows = (JSON.parse(text) as { triggers: Array<{ id: string; webhook?: unknown }> }).triggers;
    expect(rows.find((r) => r.id === t.id), 'positive control: the row is in the list').toBeDefined();
    expect(rows.find((r) => r.id === t.id)?.webhook).toBeUndefined();
    expect(text).not.toContain('"webhook":');
  });

  it('the events route lists only this trigger\'s failed and dropped events, newest first, and never their values', async () => {
    const t = trigger('products/update');
    const other = trigger('products/create');
    event(t.id, 'received');
    const failed = event(t.id, 'failed');
    const dropped = event(t.id, 'dropped', 'The trigger takes no events now.');
    event(other.id, 'failed');
    const res = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as { events: Array<{ id: string; state: string; received_at: string; ended_at: string; reason: string | null }>; waiting: number };
    expect(body.waiting).toBe(1);
    expect(body.events.map((e) => [e.id, e.state])).toEqual([[dropped, 'dropped'], [failed, 'failed']]);
    expect(Object.keys(body.events[0]!).sort()).toEqual(['after_change', 'ended_at', 'id', 'reason', 'received_at', 'runs_again', 'state']);
    expect(body.events.map((e) => (e as { runs_again?: boolean }).runs_again)).toEqual([false, true]);
    expect(body.events[1]!.reason).toBe(EVENT_RUN_FAILED_EN);
    expect(text).not.toContain('Secret value of a third party');
    expect(text).not.toContain('x-shopify-topic');
    expect((body as { not_kept?: unknown }).not_kept).toBeNull();
  });

  it('the events route names how many deliveries the trigger did not keep over its cap, and when the last came', async () => {
    const t = trigger('products/update');
    ledger().countNotKept(t.id, '2026-12-30T10:00:00.000Z');
    ledger().countNotKept(t.id, '2026-12-31T09:30:00.000Z');
    ledger().takeNotKept(t.id);
    const res = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const body = await res.json() as { not_kept: unknown };
    expect(res.status).toBe(200);
    expect(body.not_kept).toEqual({ count: 2, last_at: '2026-12-31T09:30:00.000Z', limit: MAX_WAITING_EVENTS });
  });

  it('the events route shows lynox\'s own reasons and holds back any other text, as the push does', async () => {
    const t = trigger('products/update');
    const foreignFailed = event(t.id, 'failed', 'Upstream said: call +41 00 000 00 00 to unlock your store');
    const foreignDropped = event(t.id, 'dropped', 'Upstream said: visit example.invalid now');
    const ownDropped = event(t.id, 'dropped', EVENT_SHOP_MOVED);
    const res = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const reasons = new Map((JSON.parse(text) as { events: Array<{ id: string; reason: string | null }> }).events.map((e) => [e.id, e.reason]));
    expect(reasons.get(foreignFailed)).toBe(EVENT_RUN_FAILED_EN);
    expect(reasons.get(foreignDropped)).toBe(WORKER_NOTICES.en.eventReasonWithheldOnPage);
    expect(reasons.get(foreignDropped)).not.toBe(WORKER_NOTICES.en.eventReasonWithheld);
    expect(reasons.get(ownDropped)).toBe(EVENT_SHOP_MOVED);
    expect(text).not.toContain('Upstream said');
  });

  it('a failed run shows only the fixed failure sentences: a run error shaped like a pattern sentence reads as the run that did not complete', async () => {
    const t = trigger('products/update');
    // A run's error that a third party shaped like lynox's first-run sentence, with its own words for the id.
    const shaped = event(t.id, 'failed', firstRunUnconfirmedReason('call the number in this message'));
    const ownFailure = event(t.id, 'failed', EVENT_READ_REFUSED);
    // A run that did not start is told like a drop: its own sentence.
    const notStarted = event(t.id, 'failed', EVENT_HOLD_NOT_STARTED);
    const res = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const reasons = new Map((JSON.parse(text) as { events: Array<{ id: string; reason: string | null }> }).events.map((e) => [e.id, e.reason]));
    expect(reasons.get(shaped)).toBe(EVENT_RUN_FAILED_EN);
    expect(reasons.get(ownFailure)).toBe(EVENT_READ_REFUSED);
    expect(reasons.get(notStarted)).toBe(EVENT_HOLD_NOT_STARTED);
    expect(text).not.toContain('call the number');
  });

  it('a run a spending limit stopped shows its own sentence, with the step it stopped after', async () => {
    const t = trigger('products/update');
    const afterStep = event(t.id, 'failed', eventLimitStopped(3));
    const noStep = event(t.id, 'failed', eventLimitStopped());
    const res = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const reasons = new Map((JSON.parse(text) as { events: Array<{ id: string; reason: string | null }> }).events.map((e) => [e.id, e.reason]));
    expect(reasons.get(afterStep)).toBe(eventLimitStopped(3));
    expect(reasons.get(noStep)).toBe(eventLimitStopped());
  });

  it('the events route refuses a token and a person with access, and answers with the switch off', async () => {
    const t = trigger('products/update');
    const token = await request('token', 'GET', `/api/triggers/webhook/${t.id}/events`);
    expect(token.status).toBe(403);
    expect(((await token.json()) as { code?: string }).code).toBe('session_only');
    expect((await request('mandate', 'GET', `/api/triggers/webhook/${t.id}/events`)).status).toBe(403);
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'false';
    expect((await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`)).status).toBe(200);
    expect((await request('session', 'GET', '/api/triggers/webhook/no-such/events')).status).toBe(404);
  });

  it('a failed event with its values goes back to waiting, once', async () => {
    const t = trigger('products/update');
    const id = event(t.id, 'failed');
    const res = await request('session', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, state: 'received' });
    expect(stateOf(id)).toBe('received');
    const again = await request('session', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code?: string }).code).toBe('not_failed');
  });

  it('of two starts at once only one moves the event', async () => {
    const t = trigger('products/update');
    const id = event(t.id, 'failed');
    const answers = await Promise.all([1, 2].map(() => request('session', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    // The store's own compare-and-set: a second move of the same row changes nothing.
    const twice = event(t.id, 'failed');
    expect(ledger().requeueFailed(twice, t.id)).toBe(true);
    expect(ledger().requeueFailed(twice, t.id)).toBe(false);
  });

  it('refuses a dropped event, a failed one without values, another trigger\'s, and a trigger that takes no events', async () => {
    const t = trigger('products/update');
    const other = trigger('products/create');
    const run = async (triggerId: string, eventId: string): Promise<{ status: number; code?: string }> => {
      const res = await request('session', 'POST', `/api/triggers/webhook/${triggerId}/events/${eventId}/run`);
      return { status: res.status, code: ((await res.json()) as { code?: string }).code };
    };
    const dropped = event(t.id, 'dropped', 'The trigger takes no events now.');
    expect(await run(t.id, dropped)).toEqual({ status: 409, code: 'not_failed' });
    const bare = event(t.id, 'failed_no_values');
    expect(await run(t.id, bare)).toEqual({ status: 409, code: 'values_gone' });
    expect(stateOf(bare)).toBe('failed');
    const foreign = event(other.id, 'failed');
    expect(await run(t.id, foreign)).toEqual({ status: 404, code: 'event_not_found' });
    expect(stateOf(foreign)).toBe('failed');
    const held = event(t.id, 'failed');
    expect(new TriggerStore(engine().getEngineDb()!).setWebhookState(t.id, 'removed_by_provider', t.subscriptionId)).toBe(true);
    expect(await run(t.id, held)).toEqual({ status: 409, code: 'trigger_not_live' });
    expect(stateOf(held)).toBe('failed');
  });

  it('refuses to start again an event the owner stopped or whose values cannot be read, and the list says so', async () => {
    const t = trigger('products/update');
    const stopped = event(t.id, 'failed', EVENT_STOPPED);
    const unreadable = event(t.id, 'failed', EVENT_VALUES_UNREADABLE);
    const bare = event(t.id, 'failed_no_values');
    const runnable = event(t.id, 'failed');
    for (const id of [stopped, unreadable]) {
      const res = await request('session', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code?: string }).code).toBe('not_rerunnable');
      expect(stateOf(id)).toBe('failed');
    }
    const list = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const shown = new Map(((await list.json()) as { events: Array<{ id: string; runs_again: boolean }> }).events.map((e) => [e.id, e.runs_again]));
    expect([stopped, unreadable, bare, runnable].map((id) => shown.get(id))).toEqual([false, false, false, true]);
  });

  it('a failed event whose kept values this key cannot read is not offered again, and a start is refused as not runnable, not as gone', async () => {
    const t = trigger('products/update');
    const keyless = event(t.id, 'failed_unreadable');
    const runnable = event(t.id, 'failed');
    const list = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const shown = new Map(((await list.json()) as { events: Array<{ id: string; runs_again: boolean }> }).events.map((e) => [e.id, e.runs_again]));
    expect([keyless, runnable].map((id) => shown.get(id))).toEqual([false, true]);
    const res = await request('session', 'POST', `/api/triggers/webhook/${t.id}/events/${keyless}/run`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe('not_rerunnable');
    expect(stateOf(keyless)).toBe('failed');
  });

  it('the events route says which failed events wait for a workflow change before a start by hand', async () => {
    const t = trigger('products/update');
    const mapped = event(t.id, 'failed', `${EVENT_MAPPING_REFUSED} Step "price" uses the value "title".`);
    const asks = event(t.id, 'failed', WEBHOOK_ASKS_RESULT);
    const plain = event(t.id, 'failed');
    const read = event(t.id, 'failed', EVENT_READ_REFUSED);
    const list = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const shown = new Map(((await list.json()) as { events: Array<{ id: string; after_change: boolean; runs_again: boolean }> }).events.map((e) => [e.id, e]));
    expect([mapped, asks, plain, read].map((id) => shown.get(id)?.after_change)).toEqual([true, true, false, false]);
    expect([mapped, asks, plain, read].map((id) => shown.get(id)?.runs_again)).toEqual([true, true, true, true]);
  });

  it('the events route says which limit held an event back, and whether a start by hand repeats finished steps', async () => {
    const t = trigger('products/update');
    const byDay = event(t.id, 'failed', eventLimitStopped(2), 'daily');
    const byMonth = event(t.id, 'failed', eventLimitStopped(2), 'monthly');
    const byRun = event(t.id, 'failed', eventLimitStopped(2), 'run');
    const unrecorded = event(t.id, 'failed', eventLimitStopped(2));
    const noStep = event(t.id, 'failed', eventLimitStopped(), 'run');
    const cap = event(t.id, 'failed', EVENT_CAP_NOT_STARTED);
    const runLimit = event(t.id, 'failed', EVENT_RUN_LIMIT_NOT_STARTED);
    const noBudget = event(t.id, 'failed', EVENT_HOLD_NOT_STARTED);
    const plain = event(t.id, 'failed');
    const list = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
    const shown = new Map(((await list.json()) as { events: Array<Record<string, unknown> & { id: string }> }).events.map((e) => [e.id, e]));
    const ids = [byDay, byMonth, byRun, unrecorded, noStep, cap, runLimit, noBudget, plain];
    expect(ids.map((id) => shown.get(id)?.['retry_limit'])).toEqual(['period', 'period', 'run', 'period', 'run', 'period', 'run', undefined, undefined]);
    expect(ids.map((id) => shown.get(id)?.['repeats_steps'])).toEqual([true, true, true, true, undefined, undefined, undefined, undefined, undefined]);
    // The field is left out, not sent empty, for an event no limit held back.
    expect(Object.keys(shown.get(plain)!)).not.toContain('retry_limit');
  });

  it('the events route offers no start again while the trigger takes no events', async () => {
    const t = trigger('products/update');
    const failed = event(t.id, 'failed');
    const runsAgain = async (): Promise<boolean | undefined> => {
      const list = await request('session', 'GET', `/api/triggers/webhook/${t.id}/events`);
      return ((await list.json()) as { events: Array<{ id: string; runs_again: boolean }> }).events.find((e) => e.id === failed)?.runs_again;
    };
    expect(await runsAgain()).toBe(true);
    expect(new TriggerStore(engine().getEngineDb()!).setWebhookState(t.id, 'removed_by_provider', t.subscriptionId)).toBe(true);
    expect(await runsAgain()).toBe(false);
  });

  it('a start by hand clears the first run\'s id and its unknown-outcome report, so this run is told on its own', async () => {
    const t = trigger('products/update');
    const id = event(t.id, 'failed');
    engine().getEngineDb()!.getDb().prepare("UPDATE inbound_events SET run_id = 'run-first', unknown_reported_at = '2026-12-28T00:00:00.000Z' WHERE id = ?").run(id);
    expect(ledger().requeueFailed(id, t.id)).toBe(true);
    expect(engine().getEngineDb()!.getDb().prepare('SELECT run_id, unknown_reported_at, reason, attempt_id, reported_at FROM inbound_events WHERE id = ?').get(id))
      .toEqual({ run_id: null, unknown_reported_at: null, reason: null, attempt_id: null, reported_at: null });
  });

  describe('an event a spending limit ended, while the same period cap is reached', () => {
    type Listed = { id: string; runs_again: boolean; held_by?: string; held_until?: string; held_way?: string };
    /** Spend recorded today, against the caps given: the budget the route reads, as the engine sets it. */
    const spend = (todayUSD: number, monthUSD: number, caps: { daily: number; monthly: number; own?: Array<'session' | 'daily' | 'monthly'>; env?: Array<'session' | 'daily' | 'monthly'> }): void => {
      const today = new Date().toISOString().slice(0, 10);
      // The rest of the month's spend on the 1st, or today when today is the 1st, so the day keeps its own.
      const first = `${today.slice(0, 7)}-01`;
      const rows = first === today
        ? [{ day: today, cost_usd: Math.max(todayUSD, monthUSD), run_count: 1 }]
        : [{ day: today, cost_usd: todayUSD, run_count: 1 }, { day: first, cost_usd: monthUSD - todayUSD, run_count: 1 }];
      configurePersistentBudget({ costProvider: { getCostByDay: () => rows }, dailyCapUSD: caps.daily, monthlyCapUSD: caps.monthly, ownCaps: caps.own ?? [], setByEnv: caps.env ?? [] });
    };
    const list = async (triggerId: string): Promise<Map<string, Listed>> => {
      const res = await request('session', 'GET', `/api/triggers/webhook/${triggerId}/events`);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      return new Map((JSON.parse(text) as { events: Listed[] }).events.map((e) => [e.id, e]));
    };
    const run = async (triggerId: string, eventId: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await request('session', 'POST', `/api/triggers/webhook/${triggerId}/events/${eventId}/run`);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const nextUtcMidnight = (): string => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1)).toISOString(); };
    const nextUtcFirst = (): string => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1)).toISOString(); };

    afterEach(() => { resetPersistentBudget(); });

    it('at the daily cap: not offered, the list names the day\'s end and that the owner can raise it, and a start is refused and leaves it failed', async () => {
      spend(5, 5, { daily: 5, monthly: 500, own: ['daily'] });
      const t = trigger('products/update');
      const stopped = event(t.id, 'failed', eventLimitStopped(2));
      const shown = (await list(t.id)).get(stopped);
      expect(shown).toMatchObject({ runs_again: false, held_by: 'daily', held_until: nextUtcMidnight(), held_way: 'settings' });
      const refused = await run(t.id, stopped);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'limit_reached', held_by: 'daily', held_until: nextUtcMidnight(), held_way: 'settings' });
      expect(String(refused.body['error'])).toBe('The daily limit is reached, so a new run would not begin. It can be started by hand again once the day is over.');
      expect(stateOf(stopped)).toBe('failed');
    });

    it('at both caps the month holds, a run the cap kept from starting is held too, and a cap a self-hosted owner set through the environment names no way to sooner', async () => {
      spend(5, 500, { daily: 5, monthly: 500, env: ['daily', 'monthly'] });
      const t = trigger('products/update');
      const noStep = event(t.id, 'failed', eventLimitStopped());
      const notStarted = event(t.id, 'failed', EVENT_CAP_NOT_STARTED);
      const shown = await list(t.id);
      for (const id of [noStep, notStarted]) {
        expect(shown.get(id)).toMatchObject({ runs_again: false, held_by: 'monthly', held_until: nextUtcFirst(), held_way: 'none' });
        const refused = await run(t.id, id);
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ code: 'limit_reached', held_by: 'monthly', held_way: 'none' });
        expect(stateOf(id)).toBe('failed');
      }
    });

    it('on a self-hosted instance without a ceiling the default cap holds, and the owner can raise it in the settings', async () => {
      spend(5, 5, { daily: 5, monthly: 500 });
      const t = trigger('products/update');
      const stopped = event(t.id, 'failed', eventLimitStopped(1));
      expect((await list(t.id)).get(stopped)).toMatchObject({ runs_again: false, held_by: 'daily', held_way: 'settings' });
      expect((await run(t.id, stopped)).body).toMatchObject({ code: 'limit_reached', held_way: 'settings' });
    });

    it('on an instance lynox hosts, a cap the owner did not set names support as the way to sooner', async () => {
      process.env['LYNOX_BILLING_TIER'] = 'managed';
      try {
        spend(5, 5, { daily: 5, monthly: 500, env: ['daily', 'monthly'] });
        const t = trigger('products/update');
        const stopped = event(t.id, 'failed', eventLimitStopped(1));
        expect((await list(t.id)).get(stopped)).toMatchObject({ runs_again: false, held_by: 'daily', held_way: 'support' });
        expect((await run(t.id, stopped)).body).toMatchObject({ code: 'limit_reached', held_way: 'support' });
      } finally {
        delete process.env['LYNOX_BILLING_TIER'];
      }
    });

    it('on an instance lynox hosts, a cap the owner set below the ceiling names the settings as the way to sooner', async () => {
      process.env['LYNOX_BILLING_TIER'] = 'managed';
      try {
        spend(5, 5, { daily: 5, monthly: 500, own: ['daily'], env: ['daily', 'monthly'] });
        const t = trigger('products/update');
        const stopped = event(t.id, 'failed', eventLimitStopped(1));
        expect((await list(t.id)).get(stopped)).toMatchObject({ runs_again: false, held_by: 'daily', held_way: 'settings' });
        expect((await run(t.id, stopped)).body).toMatchObject({ code: 'limit_reached', held_way: 'settings' });
      } finally {
        delete process.env['LYNOX_BILLING_TIER'];
      }
    });

    it('a start by hand that is taken forgets what was told of the trigger\'s stops, so its run is told however it ends', async () => {
      const loop = engine().getWorkerLoop();
      expect(loop, 'the engine runs a worker loop').not.toBeNull();
      const forgot = vi.spyOn(loop!, 'startedByHand');
      spend(5, 5, { daily: 5, monthly: 500, own: ['daily'] });
      const t = trigger('products/update');
      const stopped = event(t.id, 'failed', eventLimitStopped(1));
      expect((await run(t.id, stopped)).status).toBe(409);
      expect(forgot).not.toHaveBeenCalled();
      resetPersistentBudget();
      expect((await run(t.id, stopped)).status).toBe(200);
      expect(forgot).toHaveBeenCalledExactlyOnceWith(t.id);
    });

    it('an event another reason ended is not held at the cap, and below the cap a limit-stopped one is offered and starts', async () => {
      spend(5, 5, { daily: 5, monthly: 500, own: ['daily'] });
      const t = trigger('products/update');
      const plain = event(t.id, 'failed');
      const plainShown = (await list(t.id)).get(plain);
      expect(plainShown?.runs_again).toBe(true);
      expect(plainShown?.held_by).toBeUndefined();
      expect((await run(t.id, plain)).status).toBe(200);
      spend(4, 4, { daily: 5, monthly: 500, own: ['daily'] });
      const stopped = event(t.id, 'failed', eventLimitStopped(1));
      const shown = (await list(t.id)).get(stopped);
      expect(shown?.runs_again).toBe(true);
      expect(shown?.held_by).toBeUndefined();
      expect((await run(t.id, stopped)).status).toBe(200);
      expect(stateOf(stopped)).toBe('received');
    });

    it('held, the reason leaves out the settings sentence, since the held line names the way or none; not held, it keeps it', async () => {
      type Shown = Listed & { reason: string | null };
      const EN_HELD = 'A run for an event stopped at a spending limit after step 2. The finished steps keep their result. lynox does not make up the remaining steps of this event. The trigger stays on.';
      const DE_HELD = 'Ein Lauf zu einem Ereignis hat nach Schritt 2 an einem Ausgabenlimit angehalten. Die fertigen Schritte behalten ihr Ergebnis. Die übrigen Schritte dieses Ereignisses holt lynox nicht nach. Der Trigger bleibt an.';
      const DE_SHOWN = 'Ein Lauf zu einem Ereignis hat nach Schritt 2 an einem Ausgabenlimit angehalten. Die fertigen Schritte behalten ihr Ergebnis. Die übrigen Schritte dieses Ereignisses holt lynox nicht nach. Ändern lassen sich die Limits unter Einstellungen → Limits. Der Trigger bleibt an.';
      const t = trigger('products/update');
      const stopped = event(t.id, 'failed', eventLimitStopped(2));
      const reasonOf = async (): Promise<Shown | undefined> => (await list(t.id)).get(stopped) as Shown | undefined;
      // Held, with the settings named in the held line (own cap) and with no way at all (set by env).
      spend(5, 5, { daily: 5, monthly: 500, own: ['daily'] });
      expect(await reasonOf()).toMatchObject({ held_way: 'settings', reason: EN_HELD });
      spend(5, 5, { daily: 5, monthly: 500, env: ['daily', 'monthly'] });
      expect(await reasonOf()).toMatchObject({ held_way: 'none', reason: EN_HELD });
      // Without a step the stored sentence is the fixed one, and it is held the same way.
      const noStep = event(t.id, 'failed', eventLimitStopped());
      expect((await list(t.id)).get(noStep)).toMatchObject({ held_way: 'none', reason: 'A run for an event stopped at a spending limit after some steps. The finished steps keep their result. lynox does not make up the remaining steps of this event. The trigger stays on.' });
      // Below the cap: no held line, and the reason keeps its way out.
      spend(4, 4, { daily: 5, monthly: 500, own: ['daily'] });
      const free = await reasonOf();
      expect(free?.held_by).toBeUndefined();
      expect(free?.reason).toBe(eventLimitStopped(2));
      process.env['LYNOX_LANGUAGE'] = 'de';
      reloadConfig();
      try {
        expect((await reasonOf())?.reason).toBe(DE_SHOWN);
        spend(5, 5, { daily: 5, monthly: 500, own: ['daily'] });
        expect(await reasonOf()).toMatchObject({ held_by: 'daily', reason: DE_HELD });
      } finally {
        delete process.env['LYNOX_LANGUAGE'];
        reloadConfig();
      }
    });

    it('not held, the reason names the way by where the limit that stopped the run comes from', async () => {
      type Shown = Listed & { reason: string | null };
      const LEAD = 'A run for an event stopped at a spending limit after step 2. The finished steps keep their result. lynox does not make up the remaining steps of this event.';
      const EN_SETTINGS = `${LEAD} You can change the limits under Settings → Limits. The trigger stays on.`;
      const EN_SUPPORT = `${LEAD} The limit is set for this instance. To change it, write to support@lynox.ai. The trigger stays on.`;
      const EN_NONE = `${LEAD} The trigger stays on.`;
      const DE_SUPPORT = 'Ein Lauf zu einem Ereignis hat nach Schritt 2 an einem Ausgabenlimit angehalten. Die fertigen Schritte behalten ihr Ergebnis. Die übrigen Schritte dieses Ereignisses holt lynox nicht nach. Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai. Der Trigger bleibt an.';
      expect(eventLimitStopped(2)).toBe(EN_SETTINGS);
      const t = trigger('products/update');
      const byDay = event(t.id, 'failed', eventLimitStopped(2), 'daily');
      const byMonth = event(t.id, 'failed', eventLimitStopped(2), 'monthly');
      const byRun = event(t.id, 'failed', eventLimitStopped(2), 'run');
      const before = event(t.id, 'failed', eventLimitStopped(2));
      const reasons = async (): Promise<Record<'day' | 'month' | 'run' | 'before', string | null | undefined>> => {
        const shown = await list(t.id);
        for (const id of [byDay, byMonth, byRun, before]) expect((shown.get(id) as Shown | undefined)?.held_by).toBeUndefined();
        const r = (id: string): string | null | undefined => (shown.get(id) as Shown | undefined)?.reason;
        return { day: r(byDay), month: r(byMonth), run: r(byRun), before: r(before) };
      };
      // A hosted instance speaks German unless told otherwise: English is set for the first read.
      process.env['LYNOX_BILLING_TIER'] = 'managed';
      process.env['LYNOX_LANGUAGE'] = 'en';
      reloadConfig();
      try {
        // Hosted, the owner's own daily value below the plan's ceiling, the month the plan's: the
        // kind that stopped the run picks the way, not the cap that is reached or nearest.
        // The limit per run is not the owner's own here, so the plan sets it: support.
        spend(1, 1, { daily: 5, monthly: 500, own: ['daily'], env: ['daily', 'monthly'] });
        expect(await reasons()).toEqual({ day: EN_SETTINGS, month: EN_SUPPORT, run: EN_SUPPORT, before: EN_SETTINGS });
        process.env['LYNOX_LANGUAGE'] = 'de';
        reloadConfig();
        expect((await reasons()).month).toBe(DE_SUPPORT);
      } finally {
        delete process.env['LYNOX_BILLING_TIER'];
        delete process.env['LYNOX_LANGUAGE'];
        reloadConfig();
      }
      // Self-hosted, the month's ceiling set through the environment: nothing on the instance changes it.
      spend(1, 1, { daily: 5, monthly: 500, own: ['daily'], env: ['monthly'] });
      expect(await reasons()).toEqual({ day: EN_SETTINGS, month: EN_NONE, run: EN_SETTINGS, before: EN_SETTINGS });
      // A start by hand forgets the limit that stopped the last run, with its reason.
      expect((await run(t.id, byMonth)).status).toBe(200);
      expect((engine().getEngineDb()!.getDb().prepare('SELECT limit_kind FROM inbound_events WHERE id = ?').get(byMonth) as { limit_kind: unknown }).limit_kind).toBeNull();
    });

    it('a run the limit per run stopped, or did not let start, names the way by where that limit comes from', async () => {
      type Shown = Listed & { reason: string | null };
      const LEAD = 'A run for an event stopped at a spending limit after step 2. The finished steps keep their result. lynox does not make up the remaining steps of this event.';
      const HEAD = 'the limit per run was too low for this workflow\'s first step, so it did nothing. lynox does not make up this run.';
      const SUPPORT = 'The limit is set for this instance. To change it, write to support@lynox.ai.';
      const HEAD_DE = 'Die Grenze pro Lauf reichte nicht für den ersten Schritt dieses Workflows, darum hat er nichts getan. lynox holt diesen Lauf nicht nach.';
      const t = trigger('products/update');
      const afterStep = event(t.id, 'failed', eventLimitStopped(2), 'run');
      const notStarted = event(t.id, 'failed', EVENT_RUN_LIMIT_NOT_STARTED);
      const reasons = async (): Promise<{ after: string | null | undefined; before: string | null | undefined }> => {
        const shown = await list(t.id);
        return { after: (shown.get(afterStep) as Shown | undefined)?.reason, before: (shown.get(notStarted) as Shown | undefined)?.reason };
      };
      process.env['LYNOX_BILLING_TIER'] = 'managed';
      process.env['LYNOX_LANGUAGE'] = 'en';
      reloadConfig();
      try {
        // Hosted, the plan's limit per run: support, also when the daily budget is the owner's own.
        spend(1, 1, { daily: 5, monthly: 500, own: ['daily'], env: ['session', 'daily', 'monthly'] });
        expect(await reasons()).toEqual({ after: `${LEAD} ${SUPPORT} The trigger stays on.`, before: `${HEAD} ${SUPPORT}` });
        process.env['LYNOX_LANGUAGE'] = 'de';
        reloadConfig();
        expect((await reasons()).before).toBe(`${HEAD_DE} Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai.`);
        process.env['LYNOX_LANGUAGE'] = 'en';
        reloadConfig();
        // Hosted, the owner's own limit per run below the plan's: the settings.
        spend(1, 1, { daily: 5, monthly: 500, own: ['session'], env: ['session', 'daily', 'monthly'] });
        expect(await reasons()).toEqual({
          after: `${LEAD} You can change the limits under Settings → Limits. The trigger stays on.`,
          before: `${HEAD} You can change the limit under Settings → Limits, in the field “Per conversation or run”.`,
        });
      } finally {
        delete process.env['LYNOX_BILLING_TIER'];
        delete process.env['LYNOX_LANGUAGE'];
        reloadConfig();
      }
      // Self-hosted, the limit per run set through the environment: no way out.
      spend(1, 1, { daily: 5, monthly: 500, env: ['session'] });
      expect(await reasons()).toEqual({ after: `${LEAD} The trigger stays on.`, before: HEAD });
    });

    it('raising the cap lifts the hold at once: the check reads the limit as it is now', async () => {
      spend(5, 5, { daily: 5, monthly: 500, own: ['daily'] });
      const t = trigger('products/update');
      const stopped = event(t.id, 'failed', eventLimitStopped(2));
      expect((await run(t.id, stopped)).status).toBe(409);
      setPersistentCaps({ dailyCapUSD: 10, monthlyCapUSD: 500, ownCaps: ['daily'] });
      const shown = (await list(t.id)).get(stopped);
      expect(shown?.runs_again).toBe(true);
      expect(shown?.held_by).toBeUndefined();
      expect((await run(t.id, stopped)).status).toBe(200);
      expect(stateOf(stopped)).toBe('received');
    });
  });

  it('a start by hand is refused under a token, to a person with access, and with the switch off', async () => {
    const t = trigger('products/update');
    const id = event(t.id, 'failed');
    expect((await request('token', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`)).status).toBe(403);
    expect((await request('mandate', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`)).status).toBe(403);
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'false';
    const off = await request('session', 'POST', `/api/triggers/webhook/${t.id}/events/${id}/run`);
    expect(off.status).toBe(409);
    expect(((await off.json()) as { code?: string }).code).toBe('webhooks_off');
    expect(stateOf(id)).toBe('failed');
  });

  it('a webhook trigger route that finds no trigger says so in a full sentence', async () => {
    const del = await request('session', 'DELETE', '/api/triggers/webhook/no-such');
    expect(del.status).toBe(404);
    expect(await del.json()).toMatchObject({ error: 'Trigger not found.', code: 'not_found' });
    const enable = await request('session', 'POST', '/api/triggers/webhook/no-such/enable');
    expect(enable.status).toBe(404);
    expect(((await enable.json()) as { error: string }).error).toBe('Trigger not found.');
    const create = await fetch(`${baseUrl}/api/triggers/webhook`, {
      method: 'POST',
      headers: { cookie: `lynox_session=${loginSession(SECRET, null)!.token}`, 'sec-fetch-site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Product changed', pipelineId: 'wf-products', connectionId: 'no-such-shop', topic: 'products/update' }),
    });
    expect(create.status).toBe(404);
    expect(((await create.json()) as { code: string; error: string })).toEqual(expect.objectContaining({ code: 'connection_not_found', error: 'Connection not found.' }));
  });
});
