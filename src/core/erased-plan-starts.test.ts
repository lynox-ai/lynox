import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EVENT_TRIGGER_NOT_LIVE, WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { WorkflowStore } from './workflow-store.js';
import { InboundEventStore } from './inbound-events.js';
import { ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT, recordErasedPlanIds } from './erased-plans.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import type { Engine } from './engine.js';
import type { Session } from './session.js';
import type { NotificationRouter, NotificationMessage } from './notification-router.js';
import type { TriggerRecord } from '../types/index.js';

/**
 * A plan a store connection's erasure recorded (`erased-plans.ts`) does not start while its row
 * still exists: not on a due time, not for an event, not by hand. A real TaskManager, RunHistory and
 * engine.db; the agent session, the saved-workflow runner and the notification router are doubles,
 * so what they were asked to do is what the tests read.
 */

// The workflow an event runs is a stand-in: whether the runner is called is the subject here.
const runner = vi.hoisted(() => ({
  run: vi.fn<(...args: unknown[]) => Promise<{ ok: boolean; status?: string; runId?: string; error?: string }>>(),
  hasher: { value: null as EngineDb | null },
}));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: (...args: unknown[]) => runner.run(...args) }));
vi.mock('../tools/builtin/pipeline.js', async (importOriginal) => {
  const { withOwnerStamp } = await import('./workflow-stamp.js');
  return {
    ...(await importOriginal<object>()),
    getPipeline: (id: string) => {
      const planned = { id, name: 'Orders', mode: 'autonomous', steps: [] } as unknown as PlannedPipeline;
      return runner.hasher.value === null ? planned : withOwnerStamp(runner.hasher.value, planned, '2026-10-01T00:00:00.000Z');
    },
  };
});

const DUE = '2026-01-05T09:00:00.000Z';
const TITLE = 'Weekly order digest for Kim';

interface Proc {
  loop: WorkerLoop;
  manager: TaskManager;
  history: RunHistory;
  engineDb: EngineDb;
  db: ReturnType<EngineDb['getDb']>;
  ledger: InboundEventStore;
  sent: NotificationMessage[];
  sessionsBuilt: () => number;
  agentRuns: () => number;
}

const dirs: string[] = [];
const closers: Array<() => void> = [];

beforeEach(() => {
  vi.stubEnv('LYNOX_FEATURE_INBOUND_WEBHOOKS', 'true');
  runner.run.mockReset();
  runner.run.mockResolvedValue({ ok: true, status: 'completed', runId: 'run-1' });
});

afterEach(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  runner.hasher.value = null;
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(): Proc {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-erased-starts-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  runner.hasher.value = engineDb;
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  new WorkflowStore(engineDb).upsert({ id: 'wf-orders', name: 'Orders', definitionJson: '{}', isTemplate: false }, null);
  const run = vi.fn(async () => 'done');
  const session = {
    sessionId: 'thread-erased', _recreateAgent: vi.fn(), getAgent: () => null, getLastRunStop: () => null, promptUser: undefined,
    abort: vi.fn(), run,
  };
  const createSession = vi.fn(() => session as unknown as Session);
  const engine = {
    getTaskManager: () => manager,
    getToolContext: () => ({ containment: null }),
    createSession,
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getApprovalStore: () => null,
    getThreadStore: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: vi.fn(() => null),
    getEngineDb: () => engineDb,
    getMandateEnds: () => null,
    getAuditLog: () => null,
  } as unknown as Engine;
  const sent: NotificationMessage[] = [];
  const router = {
    hasChannels: () => true,
    notify: vi.fn(async (m: NotificationMessage) => { sent.push(m); return [{ channel: 'push', outcome: 'delivered' }]; }),
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000, undefined, { heartbeatMs: 20, ttlMs: 60_000 });
  closers.push(() => loop.stop());
  return {
    loop, manager, history, engineDb, db: engineDb.getDb(), ledger: new InboundEventStore(engineDb), sent,
    sessionsBuilt: () => createSession.mock.calls.length, agentRuns: () => run.mock.calls.length,
  };
}

/** The owner's weekly agent plan, due now. */
function plan(p: Proc, id = 'p'): string {
  p.history.insertTrigger({
    id, title: TITLE, description: `Summarise the orders of ${TITLE}`, source: 'cron', effect: 'run_agent',
    scheduleCron: '0 9 * * 1', nextRunAt: DUE, confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
  });
  return id;
}

let erasures = 0;
/** What an erasure writes before it deletes anything: the plans it is about to delete. */
function recordErased(p: Proc, ...planIds: string[]): void {
  erasures++;
  recordErasedPlanIds(p.db, `er-${String(erasures)}`, planIds);
}

/** The owner's one-shot agent plan, due now, with no retries. */
function oneShot(p: Proc, id = 'p'): string {
  p.history.insertTrigger({
    id, title: TITLE, description: `Summarise the orders of ${TITLE}`, source: 'manual', effect: 'run_agent',
    nextRunAt: DUE, maxRetries: 0, confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
  });
  return id;
}

/** An erasure whose plans are unknown (its record did not read when they moved to their table). */
function recordCorrupt(p: Proc): void {
  erasures++;
  p.db.prepare('INSERT INTO erased_plans_unknown (erasure_id) VALUES (?)').run(`er-${String(erasures)}`);
}

/** Every read of the record throws (no such table) until {@link readable}. */
function unreadable(p: Proc): void {
  p.db.exec('ALTER TABLE erased_plans RENAME TO erased_plans_away');
}

/** The record reads again: the table is back, and no erasure's plans are unknown. */
function readable(p: Proc): void {
  const away = p.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erased_plans_away'").get();
  if (away !== undefined) p.db.exec('ALTER TABLE erased_plans_away RENAME TO erased_plans');
  p.db.prepare('DELETE FROM erased_plans_unknown').run();
}

function row(p: Proc, id = 'p'): { status: string; next_run_at: string | null; last_run_at: string | null; last_run_status: string | null; last_run_result: string | null; lease_holder: string | null } | undefined {
  return p.db.prepare('SELECT status, next_run_at, last_run_at, last_run_status, last_run_result, lease_holder FROM triggers WHERE id = ?').get(id) as never;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

async function tick(p: Proc): Promise<void> {
  await p.loop.tick();
  await settle();
}

/** Whether any push carried the plan's words. */
const pushedPlanWords = (p: Proc): boolean => p.sent.some((m) => `${m.title}\n${m.body}`.includes(TITLE));

describe('a due time', () => {
  it('builds no session and runs no agent turn for a recorded plan; records the stop with the fixed sentence, moves the schedule past this time, and pushes nothing', async () => {
    const p = boot();
    plan(p);
    recordErased(p, 'p');
    await tick(p);
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.agentRuns()).toBe(0);
    const r = row(p)!;
    expect([r.last_run_status, r.last_run_result]).toEqual(['stopped', ERASED_PLAN_RESULT]);
    expect(r.next_run_at).not.toBe(DUE);
    expect(Date.parse(r.next_run_at!)).toBeGreaterThan(Date.now());
    expect(r.lease_holder).toBeNull();
    expect(p.sent).toEqual([]);
  });

  it('does not record the recorded plan again on the next tick, and still builds no session', async () => {
    const p = boot();
    plan(p);
    recordErased(p, 'p');
    await tick(p);
    const first = row(p)!.last_run_at;
    await tick(p);
    expect(row(p)!.last_run_at).toBe(first);
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.sent).toEqual([]);
  });

  it('control: the same plan without the record builds a session and runs its agent turn', async () => {
    const p = boot();
    plan(p);
    recordErased(p, 'another-plan');
    await tick(p);
    expect(p.sessionsBuilt()).toBe(1);
    expect(p.agentRuns()).toBe(1);
    expect(row(p)!.last_run_status).toBe('success');
  });

  it('reads the record fresh, not from the row getDue returned: a record written after the read keeps the run from starting', async () => {
    const p = boot();
    plan(p);
    const due = p.manager.getTrigger('p') as TriggerRecord;
    // Another engine process records the plan between the due read and the run.
    recordErased(p, 'p');
    await (p.loop as unknown as { executeTask: (t: TriggerRecord, c: number | null) => Promise<void> }).executeTask(due, null);
    await settle();
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.agentRuns()).toBe(0);
    expect(row(p)!.last_run_result).toBe(ERASED_PLAN_RESULT);
  });

  it.each([
    ['cannot be read', (p: Proc): void => { unreadable(p); }],
    ['names unknown plans', (p: Proc): void => { recordCorrupt(p); }],
  ])('leaves a one-shot without retries due and untouched while the record %s, says so once, and runs it once the record reads again', async (_what, spoil) => {
    const p = boot();
    oneShot(p);
    spoil(p);
    const said: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { said.push(String(chunk)); return true; });
    try {
      await tick(p);
      await tick(p);
    } finally {
      spy.mockRestore();
    }
    expect(said.filter((l) => l.includes('could not read whether plan p is being deleted'))).toHaveLength(1);
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.agentRuns()).toBe(0);
    // Nothing recorded, nothing leased: still due at its time.
    const r = row(p)!;
    expect([r.status, r.next_run_at, r.last_run_at, r.last_run_status, r.lease_holder]).toEqual(['open', DUE, null, null, null]);
    expect(p.sent).toEqual([]);
    readable(p);
    await tick(p);
    await vi.waitFor(() => expect(p.agentRuns()).toBe(1));
    await vi.waitFor(() => expect(row(p)!.last_run_status).toBe('success'));
  });

  it('refuses in the run frame when the record cannot be read there: no session, no agent turn, recorded as a failure with the fixed sentence, no push with the plan words', async () => {
    const p = boot();
    plan(p);
    const due = p.manager.getTrigger('p') as TriggerRecord;
    // The read throws (no such table): the plan may be one the erasure recorded.
    p.db.exec('DROP TABLE erased_plans');
    await (p.loop as unknown as { executeTask: (t: TriggerRecord, c: number | null) => Promise<void> }).executeTask(due, null);
    await settle();
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.agentRuns()).toBe(0);
    const r = row(p)!;
    expect([r.last_run_status, r.last_run_result]).toEqual(['failed', ERASED_PLANS_UNREADABLE_RESULT]);
    expect(p.sent).toEqual([]);
    expect(pushedPlanWords(p)).toBe(false);
  });

  it('refuses in the run frame while an erasure\'s plans are unknown, as when the record cannot be read', async () => {
    const p = boot();
    plan(p);
    const due = p.manager.getTrigger('p') as TriggerRecord;
    recordCorrupt(p);
    await (p.loop as unknown as { executeTask: (t: TriggerRecord, c: number | null) => Promise<void> }).executeTask(due, null);
    await settle();
    expect(p.agentRuns()).toBe(0);
    expect(row(p)!.last_run_result).toBe(ERASED_PLANS_UNREADABLE_RESULT);
    expect(pushedPlanWords(p)).toBe(false);
  });

  it('pushes nothing with the plan words when the refusal\'s own write throws, writes the run no second time, and builds no session', async () => {
    const p = boot();
    plan(p);
    recordErased(p, 'p');
    // The first write fails; a second one, from any catch that tried again, would go through.
    const write = vi.spyOn(p.manager, 'recordTaskRun').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY: database is locked'); });
    await tick(p);
    // The throw hit the refusal's own write, and nothing wrote the run after it.
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]!.slice(0, 3)).toEqual(['p', ERASED_PLAN_RESULT, 'stopped']);
    expect(row(p)!.last_run_result).toBeNull();
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.agentRuns()).toBe(0);
    expect(pushedPlanWords(p)).toBe(false);
    expect(p.sent).toEqual([]);
  });
});

describe('Run now', () => {
  it('answers not_found for a recorded plan and starts nothing: no session, no lease, no run recorded', async () => {
    const p = boot();
    plan(p);
    recordErased(p, 'p');
    expect(await p.loop.runTriggerNow('p')).toEqual({ ok: false, reason: 'not_found' });
    await settle();
    expect(p.sessionsBuilt()).toBe(0);
    expect(p.agentRuns()).toBe(0);
    const r = row(p)!;
    expect([r.last_run_status, r.last_run_at, r.lease_holder]).toEqual([null, null, null]);
    expect(p.sent).toEqual([]);
  });

  it('answers not_found and starts nothing when the record cannot be read', async () => {
    const p = boot();
    plan(p);
    p.db.exec('DROP TABLE erased_plans');
    expect(await p.loop.runTriggerNow('p')).toEqual({ ok: false, reason: 'not_found' });
    await settle();
    expect(p.sessionsBuilt()).toBe(0);
    expect([row(p)!.last_run_status, row(p)!.lease_holder]).toEqual([null, null]);
  });

  it('answers not_found and starts nothing while an erasure\'s plans are unknown', async () => {
    const p = boot();
    plan(p);
    recordCorrupt(p);
    expect(await p.loop.runTriggerNow('p')).toEqual({ ok: false, reason: 'not_found' });
    await settle();
    expect(p.sessionsBuilt()).toBe(0);
    expect([row(p)!.last_run_status, row(p)!.lease_holder]).toEqual([null, null]);
  });

  it('control: the same plan without the record starts and runs its agent turn', async () => {
    const p = boot();
    plan(p);
    expect(await p.loop.runTriggerNow('p')).toEqual({ ok: true });
    await vi.waitFor(() => expect(p.agentRuns()).toBe(1));
  });

  it('reads the record at every start: a plan that ran before it was recorded answers not_found afterwards and starts no second run', async () => {
    const p = boot();
    plan(p);
    expect(await p.loop.runTriggerNow('p')).toEqual({ ok: true });
    await vi.waitFor(() => expect(p.agentRuns()).toBe(1));
    await vi.waitFor(() => expect(row(p)!.lease_holder).toBeNull());
    recordErased(p, 'p');
    expect(await p.loop.runTriggerNow('p')).toEqual({ ok: false, reason: 'not_found' });
    await settle();
    expect(p.sessionsBuilt()).toBe(1);
    expect(p.agentRuns()).toBe(1);
  });
});

describe('an event', () => {
  let seq = 0;
  const arrivedAt = (): string => new Date(Date.now() - 60 * 60 * 1000 + (++seq) * 1000).toISOString();
  function webhookPlan(p: Proc): string {
    return p.manager.createWebhookTrigger({ title: TITLE, pipelineId: 'wf-orders', verifier: 'shared-token', confirmedAt: '2026-10-01T00:00:00.000Z' }).trigger.id;
  }
  function deliver(p: Proc, triggerId: string): string {
    p.ledger.record({ triggerId, dedupKey: `k-${String(seq)}-${triggerId}`, headers: {}, state: 'received', values: { values: { email: 'kim@example.com' }, unread: {} }, now: arrivedAt() });
    return p.ledger.listByTrigger(triggerId).at(-1)!.id;
  }
  const eventOf = (p: Proc, t: string, id: string) => p.ledger.listByTrigger(t).find((e) => e.id === id)!;
  const settled = async (p: Proc, t: string, id: string, state: string): Promise<void> => {
    await vi.waitFor(() => expect(eventOf(p, t, id).state).toBe(state), { timeout: 5_000 });
    await vi.waitFor(() => expect(row(p, t)!.lease_holder).toBeNull(), { timeout: 5_000 });
  };

  it('does not call the workflow runner for a recorded plan; the event and a later one fail with the fixed sentence, and no later tick pushes either', async () => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    recordErased(p, t);
    await p.loop.tick();
    await settled(p, t, id, 'failed');
    expect(runner.run).not.toHaveBeenCalled();
    expect(p.sessionsBuilt()).toBe(0);
    expect(eventOf(p, t, id).reason).toBe(ERASED_PLAN_RESULT);
    // The next pass reports the ended event: it is told to no one.
    await tick(p);
    await tick(p);
    expect(p.sent).toEqual([]);
    // A webhook trigger keeps accepting events until the erasure deletes it, and refuses each.
    expect(row(p, t)!.last_run_result).toBe(ERASED_PLAN_RESULT);
    const next = deliver(p, t);
    await p.loop.tick();
    await settled(p, t, next, 'failed');
    expect(eventOf(p, t, next).reason).toBe(ERASED_PLAN_RESULT);
    expect(runner.run).not.toHaveBeenCalled();
    await tick(p);
    expect(p.sent).toEqual([]);
  });

  it.each([
    ['cannot be read', (p: Proc): void => { unreadable(p); }],
    ['names unknown plans', (p: Proc): void => { recordCorrupt(p); }],
  ])('leaves an event received and does not call the workflow runner while the record %s; it runs once the record reads again', async (_what, spoil) => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    spoil(p);
    await tick(p);
    await tick(p);
    expect(runner.run).not.toHaveBeenCalled();
    expect(eventOf(p, t, id).state).toBe('received');
    expect([row(p, t)!.last_run_at, row(p, t)!.lease_holder]).toEqual([null, null]);
    expect(p.sent).toEqual([]);
    readable(p);
    await p.loop.tick();
    await settled(p, t, id, 'done');
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it('drops no event of a plan switched off while the record cannot be read, so no pass reports it under the plan\'s title', async () => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    unreadable(p);
    // Switched off by its owner: no longer accepting, which would drop the waiting event as not live.
    p.db.prepare('UPDATE triggers SET enabled = 0 WHERE id = ?').run(t);
    await tick(p);
    await tick(p);
    expect(eventOf(p, t, id).state).toBe('received');
    expect(p.sent).toEqual([]);
    expect(pushedPlanWords(p)).toBe(false);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('drops the events of a plan that is gone as not live while an erasure\'s plans are unknown, as without the mark', async () => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    recordCorrupt(p);
    // The plan itself is gone: it has no title a report could carry, so the hold has nothing to protect.
    p.db.prepare('DELETE FROM triggers WHERE id = ?').run(t);
    await tick(p);
    expect(eventOf(p, t, id)).toMatchObject({ state: 'dropped', reason: EVENT_TRIGGER_NOT_LIVE });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('control: the same event of a plan without the record calls the workflow runner and ends done', async () => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    await p.loop.tick();
    await settled(p, t, id, 'done');
    expect(runner.run).toHaveBeenCalledTimes(1);
  });
});
