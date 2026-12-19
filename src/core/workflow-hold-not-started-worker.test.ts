import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { WORKER_NOTICES } from './worker-notices.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';

/**
 * A scheduled workflow whose run the runner's admission refused because nothing of the AI budget
 * was free (`runGuardedSavedWorkflow`, `refusal.code` `hold_exhausted`): no step ran. The worker
 * records and tells it as a run that did not start, not as a failure. A real TaskManager,
 * RunHistory and engine.db; the runner is a double that answers with the refusal.
 */

const runner = vi.hoisted(() => ({ run: (..._args: unknown[]): unknown => undefined }));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: (...args: unknown[]) => runner.run(...args) }));
vi.mock('../tools/builtin/pipeline.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPipeline: (id: string) => ({ id, name: 'Report', mode: 'autonomous', steps: [], confirmedAt: '2026-01-01T00:00:00.000Z' }),
}));

const DUE = '2026-01-05T09:00:00.000Z';
const LATER = '2099-01-05T09:00:00.000Z';
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(schedule: { scheduleCron?: string } = { scheduleCron: '0 9 * * 1' }, due = DUE): { loop: WorkerLoop; db: ReturnType<EngineDb['getDb']>; notify: ReturnType<typeof vi.fn> } {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-hold-w-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  const escalateToUser = vi.fn(() => null);
  const engine = {
    getTaskManager: () => manager,
    getToolContext: () => ({ containment: null }),
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser,
    getEngineDb: () => engineDb,
    getMandateEnds: () => null,
    getAuditLog: () => null,
    getApprovalStore: () => null,
  } as unknown as Engine;
  const notify = vi.fn(async () => []);
  const router = { hasChannels: () => true, notify } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.push(() => loop.stop());
  engineDb.getDb().prepare("INSERT INTO workflows (id, name, definition_json, created_by, created_at) VALUES ('wf', 'Report', ?, 'owner', '2026-01-01 00:00:00')")
    .run(JSON.stringify({ id: 'wf', name: 'Report', steps: [] }));
  history.insertTrigger({
    id: 'p', title: 'Weekly report', source: 'cron', effect: 'run_workflow', pipelineId: 'wf', ...schedule, nextRunAt: due,
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner',
  });
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  return { loop, db: engineDb.getDb(), notify };
}

function row(p: ReturnType<typeof boot>): { last_run_status: string | null; last_run_result: string | null } {
  return p.db.prepare('SELECT last_run_status, last_run_result FROM triggers WHERE id = ?').get('p') as never;
}

function nextRunAt(p: ReturnType<typeof boot>): string | null {
  return (p.db.prepare('SELECT next_run_at FROM triggers WHERE id = ?').get('p') as { next_run_at: string | null }).next_run_at;
}

const held = (): Promise<unknown> => Promise.resolve({ ok: false, error: 'Run blocked: held', refusal: { code: 'hold_exhausted', cap: '$5.00' } });

describe('a scheduled workflow the hold refused before its first step', () => {
  it('is recorded and told as a run that did not start, not as a failure', async () => {
    const p = boot();
    runner.run = () => Promise.resolve({ ok: false, error: 'Run blocked: held', refusal: { code: 'hold_exhausted', cap: '$5.00' } });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const en = WORKER_NOTICES.en;
    expect(row(p)).toEqual({ last_run_status: 'not_run', last_run_result: `${en.holdExhausted} ${en.notRunSkipped}` });
    expect(p.notify).toHaveBeenCalledTimes(1);
    expect(p.notify).toHaveBeenCalledWith(expect.objectContaining({ title: `\u26A0 ${en.notRunTitle('Weekly report')}`, body: `${en.holdExhausted} ${en.notRunSkipped}` }));
  });

  it('is due again later as a one-shot, and says when', async () => {
    const p = boot({});
    runner.run = held;
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = Date.now();
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const en = WORKER_NOTICES.en;
    expect(row(p).last_run_status).toBe('not_run');
    expect(row(p).last_run_result?.startsWith(`${en.holdExhausted} ${en.notRunRetryAt('').slice(0, -1)}`)).toBe(true);
    expect(Date.parse(nextRunAt(p) ?? '')).toBeGreaterThan(before);
  });

  /** The cron's next time after `at`: the first Monday at nine (UTC) after it. */
  const mondayNineAfter = (at: number): string => {
    const next = new Date(at);
    next.setUTCHours(9, 0, 0, 0);
    while (next.getUTCDay() !== 1 || next.getTime() <= at) next.setUTCDate(next.getUTCDate() + 1);
    return next.toISOString();
  };

  // The record of a run by hand takes the next time from the trigger's cron, as for an agent run:
  // the stored time before it (far ahead here) is not kept, and no retry time is set.
  it('leaves a run started by hand on its cron, and says so', async () => {
    // Not due yet, so only the start by hand runs it.
    const p = boot(undefined, LATER);
    runner.run = held;
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = Date.now();
    expect((await p.loop.runTriggerNow('p')).ok).toBe(true);
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const after = Date.now();
    const en = WORKER_NOTICES.en;
    expect(row(p)).toEqual({ last_run_status: 'not_run', last_run_result: `${en.holdExhausted} ${en.notRunByHand}` });
    // The record's own clock lies between the two reads: the cron's next time from either, not a
    // retry and not switched off.
    expect([mondayNineAfter(before), mondayNineAfter(after)]).toContain(nextRunAt(p));
  });

  // Recorded a moment before the cron's time, the next time is that same time.
  it('takes the cron\'s time a moment ahead as the next time of a run started by hand', async () => {
    // The faked clock still moves on with real time, so half a minute is room for the run.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-04T08:59:30.000Z'));
    try {
      const p = boot(undefined, LATER);
      runner.run = held;
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      expect((await p.loop.runTriggerNow('p')).ok).toBe(true);
      await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
      expect(nextRunAt(p)).toBe('2027-01-04T09:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('control: another refusal of the runner stays a failure', async () => {
    const p = boot();
    runner.run = () => Promise.resolve({ ok: false, error: 'Run blocked: the control plane is unreachable' });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    expect(row(p).last_run_status).toBe('failed');
  });
});
