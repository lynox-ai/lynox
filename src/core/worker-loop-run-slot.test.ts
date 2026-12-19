import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { STORE_ERASED_RESULT } from './trigger-store.js';
import { RunAbortedError } from './agent.js';
import type { Engine } from './engine.js';
import type { Session } from './session.js';
import type { NotificationRouter } from './notification-router.js';
import { currentRunOfPlan } from './plan-run-context.js';

/**
 * What a run of a due trigger does around its effect, pinned before that frame is shared with
 * the webhook drain: it holds the trigger's lease until the result
 * is recorded and gives it up however the run ended, it records the end on the trigger, and the
 * owner's stop ends it as stopped. Against a real engine database: the lease and the recorded
 * end are rows, not calls.
 */

const T0 = Date.parse('2026-01-01T09:00:30.000Z');

const dirs: string[] = [];
const closers: Array<() => void> = [];
const releases: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  for (const r of releases.splice(0)) r();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Proc {
  loop: WorkerLoop;
  history: RunHistory;
  engineDb: EngineDb;
  released: () => number;
  dispatches: () => number;
  finish: (result?: string) => void;
  fail: (error: Error) => void;
  /** The plan each turn ran as part of (`currentRunOfPlan`), read when the turn started. */
  turnPlans: () => Array<string | undefined>;
  router: NotificationRouter;
  escalate: ReturnType<typeof vi.fn>;
}

/** One engine whose agent turns hang until `finish`, `fail` or a stop ends them. */
function boot(channels = false): Proc {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-slot-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  let released = 0;
  const realRelease = manager.releaseLease.bind(manager);
  manager.releaseLease = (...a) => { realRelease(...a); released++; };
  const pending: Array<(r: string) => void> = [];
  const failing: Array<(e: Error) => void> = [];
  const turnPlans: Array<string | undefined> = [];
  const run = vi.fn(() => {
    turnPlans.push(currentRunOfPlan());
    return new Promise<string>((resolve, reject) => { pending.push(resolve); failing.push(reject); });
  });
  releases.push(() => { for (const r of pending.splice(0)) r('released'); });
  const fail = (error: Error): void => { pending.splice(0); for (const r of failing.splice(0)) r(error); };
  // The agent's own abort: what `Agent.send` throws when its controller was aborted.
  const session = {
    sessionId: 'thread-slot', _recreateAgent: vi.fn(), getAgent: () => null, getLastRunStop: () => null, promptUser: undefined, run,
    abort: () => fail(new RunAbortedError()),
  };
  const escalate = vi.fn(() => null);
  const engine = {
    getTaskManager: () => manager,
    createSession: () => session as unknown as Session,
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: escalate,
    getToolContext: () => ({ containment: null }),
    getEngineDb: () => null,
    getMandateEnds: () => null,
  } as unknown as Engine;
  const router = { hasChannels: vi.fn(() => channels), notify: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.push(() => loop.stop());
  return {
    loop, history, engineDb,
    released: () => released,
    dispatches: () => run.mock.calls.length,
    finish: (result = 'done') => { failing.splice(0); for (const r of pending.splice(0)) r(result); },
    fail,
    turnPlans: () => [...turnPlans],
    router, escalate,
  };
}

function seedCron(p: Proc): void {
  p.history.insertTrigger({
    id: 'trg-1', title: 'Daily report', source: 'cron', effect: 'run_agent',
    scheduleCron: '0 9 * * *', nextRunAt: '2026-01-01T09:00:00.000Z',
    confirmedAt: '2026-01-01T00:00:00.000Z',
  });
}

function row(p: Proc): { lease_holder: string | null; status: string; last_run_status: string | null; next_run_at: string | null } {
  return p.engineDb.getDb().prepare('SELECT lease_holder, status, last_run_status, next_run_at FROM triggers WHERE id = ?')
    .get('trg-1') as { lease_holder: string | null; status: string; last_run_status: string | null; next_run_at: string | null };
}

async function started(channels = false): Promise<Proc> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const p = boot(channels);
  seedCron(p);
  await p.loop.tick();
  await vi.waitFor(() => expect(p.dispatches()).toBe(1));
  expect(row(p).lease_holder).not.toBeNull();
  return p;
}

describe('the frame around a due trigger\'s run', () => {
  it('holds the lease while it runs, records the success, then gives the lease up', async () => {
    const written = vi.spyOn(process.stderr, 'write');
    const p = await started();
    p.finish('the report');
    await vi.waitFor(() => expect(p.released()).toBe(1));
    expect(row(p)).toMatchObject({ lease_holder: null, status: 'open', last_run_status: 'success' });
    // The cron moved on before the row was free.
    expect(row(p).next_run_at).not.toBe('2026-01-01T09:00:00.000Z');
    // A run with no event writes no event outcome, and so cannot fail to.
    expect(written.mock.calls.some((c) => String(c[0]).includes('could not record the outcome'))).toBe(false);
    written.mockRestore();
  });

  it('records a throw as failed on the trigger and still gives the lease up', async () => {
    const p = await started();
    p.fail(new Error('provider down'));
    await vi.waitFor(() => expect(p.released()).toBe(1));
    expect(row(p)).toMatchObject({ lease_holder: null, status: 'failed', last_run_status: 'failed' });
  });

  it('ends the run as stopped on the owner\'s stop, and gives the lease up', async () => {
    const p = await started();
    expect(p.loop.stopTask('trg-1')).toEqual({ kind: 'requested', via: 'session' });
    await vi.waitFor(() => expect(p.released()).toBe(1));
    expect(row(p)).toMatchObject({ lease_holder: null, last_run_status: 'stopped' });
  });

  it('runs the trigger\'s turn as part of the run of that plan', async () => {
    const p = await started();
    expect(p.turnPlans()).toEqual(['trg-1']);
    // Outside the run there is none.
    expect(currentRunOfPlan()).toBeUndefined();
    p.finish();
    await vi.waitFor(() => expect(p.released()).toBe(1));
  });

  it('CONTROL: the lease is held until the run ends', async () => {
    const p = await started();
    await Promise.resolve();
    expect(p.released()).toBe(0);
    expect(row(p).lease_holder).not.toBeNull();
    p.finish();
    await vi.waitFor(() => expect(p.released()).toBe(1));
  });
});

/**
 * A store connection's erasure that overlaps a run: the run's end books lynox's fixed sentence in
 * place of its own words and nothing of it leaves, on every way a run ends.
 */
describe('the end of a run a store erasure overlapped', () => {
  const SHOP = 'acme.myshopify.com';
  const result = (p: Proc): { last_run_result: string | null; last_run_status: string | null } =>
    p.engineDb.getDb().prepare('SELECT last_run_result, last_run_status FROM triggers WHERE id = ?').get('trg-1') as never;
  const erasureUnderWay = (p: Proc): void => {
    p.engineDb.getDb().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline)
      VALUES ('e-1', 'store', 'c-1', 'owner_remove', 'marked', 0, 'running', ?, ?)`).run(new Date(T0).toISOString(), new Date(T0 + 86_400_000).toISOString());
  };
  const ends: ReadonlyArray<[string, (p: Proc) => void, string]> = [
    ['success', (p) => p.finish(`Prices on ${SHOP} went up.`), 'success'],
    ['failure', (p) => p.fail(new Error(`fetch https://${SHOP}/admin failed`)), 'failed'],
    ['owner\'s stop', (p) => { p.loop.stopTask('trg-1'); }, 'stopped'],
  ];
  for (const [name, end, status] of ends) {
    it(`books the fixed sentence and pushes nothing at its ${name}`, async () => {
      const p = await started(true);
      erasureUnderWay(p);
      end(p);
      await vi.waitFor(() => expect(p.released()).toBe(1));
      expect(result(p)).toEqual({ last_run_result: STORE_ERASED_RESULT, last_run_status: status });
      expect(p.router.notify).not.toHaveBeenCalled();
    });
  }

  it('still pushes what is not a run\'s end: a reminder due while an erasure runs reaches the owner', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const p = boot(true);
    p.history.insertTrigger({
      id: 'trg-1', title: 'Call the bank', source: 'cron', effect: 'notify',
      scheduleCron: '0 9 * * *', nextRunAt: '2026-01-01T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z',
    });
    erasureUnderWay(p);
    await p.loop.tick();
    await vi.waitFor(() => expect(p.router.notify).toHaveBeenCalledTimes(1));
    expect(JSON.stringify((p.router.notify as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0])).toContain('Call the bank');
  });

  it('CONTROL: without an erasure the same ends book their own words and push', async () => {
    for (const [, end] of ends) {
      const p = await started(true);
      end(p);
      await vi.waitFor(() => expect(p.released()).toBe(1));
      expect(result(p).last_run_result).not.toBe(STORE_ERASED_RESULT);
      expect(p.router.notify).toHaveBeenCalled();
    }
  });
});
