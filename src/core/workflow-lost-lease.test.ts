import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop, type ActiveTask } from './worker-loop.js';
import { runLeaseHeld, WORKFLOW_LEASE_LOST_RESULT } from './run-lease-gate.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { PromptStore } from './prompt-store.js';
import { MandateEnds } from './mandate-ends.js';
import { AuditLog } from './audit-log.js';
import { WORKFLOW_STOPPED_ERROR } from '../orchestrator/workflow-stop.js';
import { OWN_RUN_ERRORS } from '../tools/builtin/diagnose-workflow.js';
import type { Engine } from './engine.js';
import type { NotificationMessage, NotificationRouter } from './notification-router.js';
import type { SubAgentPromptHandles } from '../orchestrator/runtime-adapter.js';

/**
 * A scheduled workflow run whose lease goes while it runs: another process took it for lost, or its
 * renewal before a step's tool call failed. The run takes no further step, a question it waits on
 * ends, and its end is booked only under its lease: as a failure when the lease may still be its
 * own, and neither booked nor told when another process took the run.
 *
 * Two real worker loops on the same database files stand for two engine processes, over a real
 * TaskManager, run history, engine.db and prompt store. The saved-workflow runner is replaced and
 * stands below the claim: it plays the steps as the runner does, reading the stop it was handed
 * before each step, and each step makes one tool call through the gate the step's agent asks
 * (`runLeaseHeld`). What the loop hands it, and what the loop books and tells, is the subject.
 */

interface RunOpts {
  runId?: string;
  parentPrompt?: SubAgentPromptHandles;
  stopSignal?: AbortSignal;
  endSignal?: AbortSignal;
  endError?: string;
  abortScope?: { members: Set<{ abort: () => void }> };
}

const wf = vi.hoisted(() => ({
  /** The process whose runs are stepped by hand; any other process's run completes at once. */
  stepped: undefined as unknown,
  /** Whether the stepped run's first step asks its owner before its call. */
  asks: false,
  steps: 3,
  /** Each step the stepped run reached, and whether its call was let go. */
  reached: 0,
  calls: [] as boolean[],
  gates: [] as Array<() => void>,
  answers: [] as string[],
  ended: undefined as Record<string, unknown> | undefined,
  /** The agent of the step in flight, as the runner puts it in the run's scope. */
  agents: [] as AbortController[],
  /** What the stepped run was handed, and what its end carries besides. */
  handed: undefined as RunOpts | undefined,
  extra: {} as Record<string, unknown>,
}));
vi.mock('./saved-workflow-runner.js', () => ({
  runGuardedSavedWorkflow: async (engine: unknown, _id: unknown, _params: unknown, opts: RunOpts) => {
    if (engine !== wf.stepped) return { ok: true, status: 'completed', runId: 'r-other' };
    wf.handed = opts;
    const runId = opts.runId ?? 'r-stepped';
    const end = (r: Record<string, unknown>): Record<string, unknown> => { wf.ended = { ...r, ...wf.extra }; return wf.ended; };
    for (let i = 0; i < wf.steps; i++) {
      // As the runner reads them before each step: the owner's stop first, then an end of another kind.
      if (opts.stopSignal?.aborted === true) return end({ ok: true, status: 'failed', error: WORKFLOW_STOPPED_ERROR, runId });
      if (opts.endSignal?.aborted === true) return end({ ok: true, status: 'failed', error: opts.endError, runId });
      wf.reached += 1;
      const agent = new AbortController();
      wf.agents.push(agent);
      opts.abortScope?.members.add(agent);
      if (i === 0 && wf.asks) wf.answers.push(await opts.parentPrompt!.parentAskUserPrompt!('Which list?', ['A', 'B'], { stepId: 's0', workflowName: 'Weekly offer' } as never));
      await new Promise<void>((r) => { wf.gates.push(r); });
      wf.calls.push(runLeaseHeld());
      opts.abortScope?.members.delete(agent);
    }
    return end({ ok: true, status: 'completed', runId });
  },
}));
vi.mock('../tools/builtin/pipeline.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPipeline: (id: string) => (wf.asks
    ? { id, name: 'Weekly offer', mode: 'interactive', steps: [{ id: 's0', task: 'ask_user which list to send' }], confirmedAt: '2026-01-01T00:00:00.000Z' }
    : { id, name: 'Weekly offer', mode: 'autonomous', steps: [{ id: 's0', task: 'send it' }], confirmedAt: '2026-01-01T00:00:00.000Z' }),
}));

const H = 3600_000;
const PAST = '2026-01-05T09:00:00.000Z';
const DISMISSED = '__dismissed__';

const dirs: string[] = [];
const loops: WorkerLoop[] = [];
const closers: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  Object.assign(wf, { stepped: undefined, asks: false, steps: 3, reached: 0, calls: [], gates: [], answers: [], ended: undefined, agents: [], handed: undefined, extra: {} });
});

afterEach(async () => {
  for (const loop of loops.splice(0)) loop.stop();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  for (const c of closers.splice(0).reverse()) c();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Proc {
  loop: WorkerLoop;
  engine: Engine;
  history: RunHistory;
  tm: TaskManager;
  db: ReturnType<EngineDb['getDb']>;
  prompts: PromptStore;
  notify: ReturnType<typeof vi.fn>;
}

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-wf-lease-'));
  dirs.push(dir);
  return dir;
}

/** One engine process on the files in `dir`. */
function boot(dir: string, heartbeatMs = 60_000): Proc {
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const tm = new TaskManager(history);
  const prompts = new PromptStore(history.getDb());
  const engine = {
    getTaskManager: () => tm,
    getToolContext: () => ({ containment: null }),
    getPromptStore: () => prompts,
    getRunHistory: () => history,
    getThreadStore: () => null,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: () => null,
    escalationReporter: () => () => {},
    getEngineDb: () => engineDb,
    getMandateEnds: () => new MandateEnds(engineDb.getDb()),
    getAuditLog: () => new AuditLog(engineDb.getDb()),
    getApprovalStore: () => null,
  } as unknown as Engine;
  const notify = vi.fn(async (_m: NotificationMessage) => []);
  const router = { hasChannels: () => true, notify } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000, 300_000, { heartbeatMs, ttlMs: 15 * 60_000 });
  loops.push(loop);
  // The owner stamped the workflow's steps as they are (`workflow-stamp.ts`).
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  return { loop, engine, history, tm, db: engineDb.getDb(), prompts, notify };
}

/** The owner's hourly schedule of a saved workflow, due now; or a one-shot with retries. */
function plan(p: Proc, over: { once?: true; maxRetries?: number } = {}): void {
  p.db.prepare("INSERT INTO workflows (id, name, definition_json, created_at) VALUES ('wf', 'Weekly offer', ?, '2026-01-01 00:00:00')")
    .run(JSON.stringify({ id: 'wf', name: 'Weekly offer', steps: [] }));
  p.history.insertTrigger({
    id: 'p', title: 'Weekly offer', source: over.once === true ? 'manual' : 'cron', effect: 'run_workflow', pipelineId: 'wf',
    ...(over.once === true ? {} : { scheduleCron: '0 * * * *' }), nextRunAt: PAST,
    ...(over.maxRetries !== undefined ? { maxRetries: over.maxRetries } : {}),
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner',
  });
}

interface Row { status: string; last_run_status: string | null; last_run_result: string | null; last_run_id: string | null; retry_count: number | null; lease_holder: string | null }
function row(p: Proc): Row {
  return p.db.prepare('SELECT status, last_run_status, last_run_result, last_run_id, retry_count, lease_holder FROM triggers WHERE id = ?').get('p') as Row;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
}

/** Up to five seconds of real time: a workflow run imports its runner before its first step. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => { setTimeout(r, 5); });
  expect(cond(), what).toBe(true);
}

/** The lease runs out without a renewal, and the lost run's start moves back. */
function lapse(p: Proc): void {
  p.db.prepare('UPDATE triggers SET lease_until = ?, lease_since = ? WHERE id = ?')
    .run(new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 2 * H).toISOString(), 'p');
}

const active = (p: Proc): Map<string, ActiveTask> => (p.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks;
const next = (): void => { wf.gates.shift()?.(); };

/** `a` starts the run, and its first step's call goes under the lease; the second step waits at its call. */
async function firstStepDone(a: Proc): Promise<ActiveTask> {
  await a.loop.tick();
  await until(() => wf.gates.length === 1, 'the run reached its first call');
  next();
  await until(() => wf.calls.length === 1 && wf.gates.length === 1, 'its first call went and it reached the second');
  return active(a).get('p')!;
}

describe('a workflow run whose lease goes while it runs', () => {
  it('CONTROL: while its lease holds, the run makes every step\'s call and is booked a success', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    plan(a);
    await firstStepDone(a);
    next();
    await until(() => wf.gates.length === 1, 'it reached its third call');
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls).toEqual([true, true, true]);
    expect(row(a).last_run_status).toBe('success');
  });

  it('another process took it for lost and the heartbeat finds that: the call in flight is refused, no further step runs, nothing is booked over that record and nothing told', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    wf.stepped = a.engine;
    plan(a);
    const entry = await firstStepDone(a);
    lapse(a);
    await b.loop.tick();
    await settle();
    const taken = row(b);
    expect(taken.last_run_status, 'the other process took it for lost').toBe('interrupted');
    const pushedByA = a.notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(entry.leaseStop?.signal.aborted, 'its heartbeat stopped the workflow').toBe(true);
    expect(entry.controller.signal.aborted, 'by its own stop, not the controller its questions read as a teardown').toBe(false);
    expect(wf.agents.map((x) => x.signal.aborted), 'and the agent of the step in flight was aborted').toEqual([false, true]);
    expect(wf.handed?.stopSignal?.aborted, 'the runner reads no owner\'s stop: nobody stopped it').toBe(false);
    expect(wf.handed?.endSignal?.aborted, 'it reads an end of its own').toBe(true);
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls, 'the call in flight was refused').toEqual([true, false]);
    expect(wf.reached, 'and no step after it ran').toBe(2);
    expect(row(b), 'the other process\'s record stands').toEqual(taken);
    expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
  });

  it('another process took it for lost before the heartbeat came: the gate refuses the next call, and no further step runs', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    wf.stepped = a.engine;
    plan(a);
    const entry = await firstStepDone(a);
    // The stall: the lease ran out, and the heartbeat has not come round since.
    lapse(a);
    entry.leaseUntil = Date.now() - 1;
    await b.loop.tick();
    await settle();
    const taken = row(b);
    expect(taken.last_run_status, 'the other process took it for lost').toBe('interrupted');
    const pushedByA = a.notify.mock.calls.length;
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls, 'its second call was not let go').toEqual([true, false]);
    expect(wf.reached, 'and its third step never ran').toBe(2);
    expect(row(b), 'the other process\'s record stands').toEqual(taken);
    expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
  });

  it('a run parked on its question when the heartbeat finds its lease taken ends there: its question is withdrawn, nothing booked, nothing told', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    wf.stepped = a.engine;
    wf.asks = true;
    plan(a);
    await a.loop.tick();
    const pending = (): { id: string; status: string; closed_reason: string | null } | undefined =>
      a.history.getDb().prepare('SELECT id, status, closed_reason FROM pending_prompts ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as never;
    await until(() => pending()?.status === 'pending', 'the run asked its owner');
    lapse(a);
    await b.loop.tick();
    await settle();
    const taken = row(b);
    expect(taken.last_run_status, 'the other process took it for lost').toBe('interrupted');
    const pushedByA = a.notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await until(() => wf.answers.length === 1, 'its wait ended instead of waiting on');
    expect(wf.answers, 'without an answer').toEqual([DISMISSED]);
    // The step goes on with the dismissal, as a step's agent does, to its call.
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls, 'its step\'s call was refused').toEqual([false]);
    expect(wf.reached, 'and no step after it ran').toBe(1);
    expect(pending(), 'its question was withdrawn, not kept for a next process').toMatchObject({ status: 'expired', closed_reason: 'run_stopped' });
    expect(row(b), 'the other process\'s record stands').toEqual(taken);
    expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
  });

  it('a renewal that throws at a step\'s call: the call is refused, no further step runs, and the run, which may still hold its lease, is booked and told as failed', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    plan(a);
    const entry = await firstStepDone(a);
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const pushed = a.notify.mock.calls.length;
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls, 'its second call was not let go').toEqual([true, false]);
    expect(wf.reached, 'and its third step never ran').toBe(2);
    expect(wf.ended, 'the runner returned before the rest of the run, with the lease\'s sentence in its own record').toMatchObject({ status: 'failed', error: WORKFLOW_LEASE_LOST_RESULT });
    expect(entry.displaced, 'not displaced: the lease may still be its own').not.toBe(true);
    const r = row(a);
    expect(r.last_run_status, 'booked as failed, not as a success').toBe('failed');
    expect(r.last_run_result).toContain(WORKFLOW_LEASE_LOST_RESULT);
    expect(r.last_run_id, 'the trigger still names the run').toBe('r-stepped');
    expect(a.notify.mock.calls.slice(pushed).map(([m]) => (m as NotificationMessage).title), 'told as failed').toEqual(['\u2717 Weekly offer']);
  });

  it('a renewal that throws at the last step\'s call: the run that finished its steps is still booked and told as failed', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    wf.steps = 2;
    plan(a);
    const entry = await firstStepDone(a);
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls).toEqual([true, false]);
    expect(wf.ended?.['status'], 'the runner saw every step through').toBe('completed');
    expect(row(a).last_run_status, 'booked as failed, not as a success').toBe('failed');
  });

  it('a renewal that throws at a call while the owner stops the run: it is booked as the owner\'s stop, not as a failure, and not retried', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    plan(a, { once: true, maxRetries: 2 });
    const entry = await firstStepDone(a);
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    expect(a.loop.stopTask('p').kind).toBe('requested');
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.calls).toEqual([true, false]);
    expect(row(a)).toMatchObject({ last_run_status: 'stopped', retry_count: 0 });
  });

  it('a one-shot whose replaying step did not make its recorded call is not tried again after a lease end either', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    wf.extra = { replayRefused: true };
    plan(a, { once: true, maxRetries: 2 });
    const entry = await firstStepDone(a);
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(row(a)).toMatchObject({ last_run_status: 'failed', retry_count: 0 });
  });

  it('CONTROL: without that, a one-shot with retries that ends so is tried again', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    plan(a, { once: true, maxRetries: 2 });
    const entry = await firstStepDone(a);
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(row(a)).toMatchObject({ last_run_status: 'failed', retry_count: 1 });
  });

  it('taken for lost while the runner was still at its admission, which then refused the run: the refusal is told by nobody here either', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    wf.stepped = a.engine;
    wf.extra = { ok: false, status: undefined, error: undefined, refusal: { code: 'hold_exhausted' } };
    plan(a);
    await firstStepDone(a);
    lapse(a);
    await b.loop.tick();
    await settle();
    const taken = row(b);
    expect(taken.last_run_status, 'the other process took it for lost').toBe('interrupted');
    const pushedByA = a.notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.ended?.['refusal'], 'the runner refused it').toEqual({ code: 'hold_exhausted' });
    expect(row(b), 'the other process\'s record stands').toEqual(taken);
    expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
  });

  it('a renewal that throws at a call while the admission refuses the run for the hold: it is booked as not run with the hold, not as a lease end', async () => {
    const a = boot(newDir());
    wf.stepped = a.engine;
    wf.extra = { ok: false, status: undefined, error: undefined, refusal: { code: 'hold_exhausted' } };
    plan(a);
    const entry = await firstStepDone(a);
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const pushed = a.notify.mock.calls.length;
    next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(wf.ended?.['refusal'], 'the runner refused it').toEqual({ code: 'hold_exhausted' });
    expect(entry.displaced, 'nobody took it').not.toBe(true);
    const r = row(a);
    expect(r.last_run_status, 'booked as not run, the admission\'s own end').toBe('not_run');
    expect(r.last_run_result, 'with the hold\'s reason').not.toContain(WORKFLOW_LEASE_LOST_RESULT);
    const cause = (a.db.prepare('SELECT last_run_cause FROM triggers WHERE id = ?').get('p') as { last_run_cause: string | null }).last_run_cause;
    expect(JSON.parse(cause ?? '{}'), 'the stored cause is the hold\'s').toMatchObject({ kind: 'not_run', cause: { kind: 'hold' } });
    const told = a.notify.mock.calls.slice(pushed).map(([m]) => (m as NotificationMessage).title);
    expect(told, 'told as a run that did not start, not as failed').not.toContain('\u2717 Weekly offer');
    expect(told.length).toBeGreaterThan(0);
  });

  it('the run\'s own record of that end is read as lynox\'s own sentence, not as a step\'s quoted error', () => {
    expect(OWN_RUN_ERRORS.has(WORKFLOW_LEASE_LOST_RESULT)).toBe(true);
  });
});
