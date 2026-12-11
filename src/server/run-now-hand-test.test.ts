import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import type { RequestPrincipal } from '../core/request-principal.js';

/**
 * "Run now" on a plan that waits for an answer from a mandate's test run by hand, through a real
 * engine, the real route and the real worker loop. Only that mandate answers such a question, so
 * the owner is told whose answer the start waits for (`awaiting_hand_test`, the address in its
 * own field), whether the test run still waits in this process or not, while the mandate that
 * tests it, under the grant it asked under, keeps "waiting for your answer". An ordinary
 * question keeps `awaiting_answer` for the owner. Every refusal leaves the plan and its question
 * as they were.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
const IDA: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandateId: 'TEST-MANDATE-RUN-NOW' };
const OWNER_TEXT = 'This task is waiting for an answer from the person testing it — it can be started again once they have answered';
const OWN_TEXT = 'This task is waiting for your answer — answer its question instead of starting it again';

type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

describe('Run now on a plan waiting for a mandate\'s test question (real engine)', () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;
  let mandateCookie: string;
  let laterGrantCookie: string;

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    dir = mkdtempSync(join(tmpdir(), 'lynox-run-now-hand-test-'));
    process.env['LYNOX_DATA_DIR'] = dir;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as Inner).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    engine = (api as unknown as Inner).engine;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: IDA.kind === 'mandate' ? IDA.email : '', display: 'IDA', mandate_id: 'TEST-MANDATE-RUN-NOW',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    // The same address under a later grant: another grant, which the answer routes refuse.
    const later = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-RUN-NOW-LATER',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined || later === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    laterGrantCookie = later;
    ownerCookie = o;
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  const ask = async (path: string, cookie: string): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { cookie: `lynox_session=${cookie}` } });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };
  const db = (): import('better-sqlite3').Database => engine.getEngineDb()!.getDb();

  let n = 0;
  /** A plan IDA proposed, parked on a question its run asked; the owner confirmed it while the
   *  question was still open (unconfirmed, the owner's start is refused as `awaits_owner_stamp`
   *  first, tested below). */
  const waitingPlan = (handRun: boolean, confirmed = true): { id: string; promptId: string } => {
    const id = `rn-${String(++n)}`;
    engine.getRunHistory()!.insertTrigger({
      id, title: 'Weekly', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2027-01-04T08:00:00.000Z',
      ...(confirmed ? { confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner' } : {}),
      createdBy: 'mandate:ida@example.invalid', createdMandateId: 'TEST-MANDATE-RUN-NOW',
    });
    db().prepare("UPDATE triggers SET status = 'waiting', waiting_until = ? WHERE id = ?").run('2027-01-01T00:00:00.000Z', id);
    const promptId = engine.getPromptStore()!.insertAskUser(`sess-${id}`, 'Which shop?', undefined, undefined, undefined, undefined, id, { principal: IDA, ...(handRun ? { handRun: true } : {}) });
    return { id, promptId };
  };
  /** The plan and its question, as a refused start must leave them. */
  const state = (id: string, promptId: string): unknown => ({
    trigger: db().prepare('SELECT status, last_run_at, lease_holder FROM triggers WHERE id = ?').get(id),
    prompt: engine.getPromptStore()!.getById(promptId)?.status,
  });
  const UNTOUCHED = { trigger: { status: 'waiting', last_run_at: null, lease_holder: null }, prompt: 'pending' };

  it('the owner is told whose answer the start waits for, with the address in its own field, and nothing changes', async () => {
    const { id, promptId } = waitingPlan(true);
    const res = await ask(`/api/triggers/${id}/run`, ownerCookie);
    expect([res.status, res.json['code'], res.json['error'], res.json['tester']]).toEqual([409, 'awaiting_hand_test', OWNER_TEXT, 'ida@example.invalid']);
    expect(state(id, promptId)).toEqual(UNTOUCHED);
  }, 60_000);

  it('control: before the owner confirms it, the owner is asked to confirm first, as before', async () => {
    const { id, promptId } = waitingPlan(true, false);
    const res = await ask(`/api/triggers/${id}/run`, ownerCookie);
    expect([res.status, res.json['code'], res.json['tester']]).toEqual([409, 'awaits_owner_stamp', undefined]);
    expect(state(id, promptId)).toEqual(UNTOUCHED);
  }, 60_000);

  it('the mandate testing it is told to answer its own question, and nothing changes', async () => {
    const { id, promptId } = waitingPlan(true);
    const res = await ask(`/api/triggers/${id}/run`, mandateCookie);
    expect([res.status, res.json['code'], res.json['error'], res.json['tester']]).toEqual([409, 'awaiting_answer', OWN_TEXT, undefined]);
    expect(state(id, promptId)).toEqual(UNTOUCHED);
  }, 60_000);

  it('the same address under a later grant cannot answer it either, so it is told whose answer the start waits for', async () => {
    const { id, promptId } = waitingPlan(true);
    const res = await ask(`/api/triggers/${id}/run`, laterGrantCookie);
    expect([res.status, res.json['code'], res.json['error'], res.json['tester']]).toEqual([409, 'awaiting_hand_test', OWNER_TEXT, 'ida@example.invalid']);
    expect(state(id, promptId)).toEqual(UNTOUCHED);
  }, 60_000);

  /** A run of this process parked on the plan's question: it stays in `activeTasks` while it waits. */
  const live = (id: string): () => void => {
    const active = (engine.getWorkerLoop() as unknown as { activeTasks: Map<string, unknown> }).activeTasks;
    active.set(id, { effect: 'run_agent' });
    return () => { active.delete(id); };
  };

  it('while the test run still waits in this process, the owner is told whose answer it waits for, not "already running"', async () => {
    const { id, promptId } = waitingPlan(true);
    const end = live(id);
    try {
      const res = await ask(`/api/triggers/${id}/run`, ownerCookie);
      expect([res.status, res.json['code'], res.json['tester']]).toEqual([409, 'awaiting_hand_test', 'ida@example.invalid']);
      expect(state(id, promptId)).toEqual(UNTOUCHED);
    } finally { end(); }
  }, 60_000);

  it('control: a live run waiting on an ordinary question still answers "already running"', async () => {
    const { id, promptId } = waitingPlan(false);
    const end = live(id);
    try {
      const res = await ask(`/api/triggers/${id}/run`, ownerCookie);
      // A real parked run renews its lease, so its answer may carry the time a start can go
      // through; this fixture holds none. What has to hold is the plain "already running".
      expect([res.status, res.json['code'], res.json['tester']]).toEqual([409, 'already_running', undefined]);
      expect(String(res.json['error'])).toMatch(/^Trigger is already running/);
      expect(state(id, promptId)).toEqual(UNTOUCHED);
    } finally { end(); }
  }, 60_000);

  it('control: an ordinary question of the same mandate keeps awaiting_answer for the owner', async () => {
    const { id, promptId } = waitingPlan(false);
    const res = await ask(`/api/triggers/${id}/run`, ownerCookie);
    expect([res.status, res.json['code'], res.json['error'], res.json['tester']]).toEqual([409, 'awaiting_answer', OWN_TEXT, undefined]);
    expect(state(id, promptId)).toEqual(UNTOUCHED);
  }, 60_000);
});
