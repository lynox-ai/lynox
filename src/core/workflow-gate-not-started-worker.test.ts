import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager, storedRunCause } from './task-manager.js';
import { WORKER_NOTICES, capResetAt } from './worker-notices.js';
import { _resetTenantInvariantForTests } from './saved-workflow-runner.js';
import type { Engine, LynoxHooks } from './engine.js';
import type { NotificationRouter } from './notification-router.js';

/**
 * A scheduled workflow whose run the runner's own gates refused before its first step: the daily or
 * monthly budget, used up after the worker's admission let the run through, or a check before the
 * start (`onBeforeRun`) that refused for another reason than the hold. No step ran. The worker
 * records and tells it as a run that did not start, not as a failure. The runner is the real one
 * (`runGuardedSavedWorkflow`); a real TaskManager, RunHistory and engine.db around it.
 */

const budget = vi.hoisted(() => ({ check: (): unknown => ({ allowed: true }) }));
const egress = vi.hoisted(() => ({ reduced: false }));
vi.mock('./error-egress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./error-egress.js')>()),
  isErrorTextReducedForProcess: () => egress.reduced,
}));
vi.mock('./session-budget.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-budget.js')>()),
  checkPersistentBudget: () => budget.check(),
}));
vi.mock('../tools/builtin/pipeline.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPipeline: (id: string) => ({ id, name: 'Report', mode: 'autonomous', steps: [], confirmedAt: '2026-01-01T00:00:00.000Z' }),
  runSavedWorkflow: () => { throw new Error('no step may run'); },
}));

const DUE = '2026-01-05T09:00:00.000Z';
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  vi.restoreAllMocks();
  budget.check = () => ({ allowed: true });
  egress.reduced = false;
  _resetTenantInvariantForTests();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(hooks: LynoxHooks[], schedule: { scheduleCron?: string } = { scheduleCron: '0 9 * * 1' }, due = DUE, mandateEnds: { isLive: () => boolean } | null = null): { loop: WorkerLoop; db: ReturnType<EngineDb['getDb']>; notify: ReturnType<typeof vi.fn> } {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-gate-w-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  const engine = {
    config: { language: 'en' },
    getHooks: () => hooks,
    getContext: () => null,
    getTaskManager: () => manager,
    getToolContext: () => ({ containment: null, tools: [] }),
    getMemory: () => null,
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: vi.fn(() => null),
    getEngineDb: () => engineDb,
    getMandateEnds: () => mandateEnds,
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

/** The cron's next time after `at`: the first Monday at nine (UTC) after it. */
const mondayNineAfter = (at: number): string => {
  const next = new Date(at);
  next.setUTCHours(9, 0, 0, 0);
  while (next.getUTCDay() !== 1 || next.getTime() <= at) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
};

const hookThrows = (): LynoxHooks => ({ onBeforeRun: () => { throw new Error('the control plane is unreachable'); } });

async function runOnce(p: ReturnType<typeof boot>): Promise<void> {
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await p.loop.tick();
  await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
}

describe('a scheduled workflow the runner\'s gates refused before its first step', () => {
  it('a check before the start: recorded and told as a run that did not start, not as a failure', async () => {
    const p = boot([hookThrows()]);
    await runOnce(p);
    const en = WORKER_NOTICES.en;
    const said = `${en.hookBlocked(false)} ${en.notRunSkipped}`;
    expect(row(p)).toEqual({ last_run_status: 'not_run', last_run_result: said });
    expect(p.notify).toHaveBeenCalledTimes(1);
    expect(p.notify).toHaveBeenCalledWith(expect.objectContaining({ title: `\u26A0 ${en.notRunTitle('Weekly report')}`, body: said }));
  });

  it('the daily budget used up after the admission: recorded and told as a run that did not start, with the figures', async () => {
    const p = boot([]);
    budget.check = () => ({ allowed: false, todayCostUSD: 5.12, monthCostUSD: 9, dailyLimitUSD: 5, monthlyLimitUSD: null, cap: 'daily', reason: 'Daily budget exceeded.' });
    await runOnce(p);
    const en = WORKER_NOTICES.en;
    expect(row(p).last_run_status).toBe('not_run');
    expect(row(p).last_run_result?.startsWith(en.capReached('daily', '$5.00', '$5.12'))).toBe(true);
    expect(row(p).last_run_result?.endsWith(en.notRunSkipped)).toBe(true);
    expect(p.notify).toHaveBeenCalledTimes(1);
  });

  it('a one-shot a check before the start refused is due again later, and says when', async () => {
    const p = boot([hookThrows()], {});
    const before = Date.now();
    await runOnce(p);
    const en = WORKER_NOTICES.en;
    expect(row(p).last_run_status).toBe('not_run');
    expect(row(p).last_run_result?.startsWith(`${en.hookBlocked(false)} ${en.notRunRetryAt('').slice(0, -1)}`)).toBe(true);
    expect(Date.parse(nextRunAt(p) ?? '')).toBeGreaterThan(before);
  });

  it('a one-shot the daily budget refused is due again when the day starts anew', async () => {
    const p = boot([], {});
    budget.check = () => ({ allowed: false, todayCostUSD: 5.12, monthCostUSD: 9, dailyLimitUSD: 5, monthlyLimitUSD: null, cap: 'daily', reason: 'Daily budget exceeded.' });
    const before = new Date();
    await runOnce(p);
    const after = new Date();
    expect(row(p).last_run_status).toBe('not_run');
    // The day's reset, read from either side of the run, not the hour a check's refusal waits.
    expect([capResetAt('daily', before).toISOString(), capResetAt('daily', after).toISOString()]).toContain(nextRunAt(p));
  });

  it('a run started by hand that a check before the start refused keeps its schedule, and says so', async () => {
    const p = boot([hookThrows()], undefined, '2099-01-05T09:00:00.000Z');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = Date.now();
    expect((await p.loop.runTriggerNow('p')).ok).toBe(true);
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const after = Date.now();
    const en = WORKER_NOTICES.en;
    expect(row(p)).toEqual({ last_run_status: 'not_run', last_run_result: `${en.hookBlocked(false)} ${en.notRunByHand}` });
    // The record of a run by hand takes the next time from the cron, as for the hold: no retry time.
    expect([mondayNineAfter(before), mondayNineAfter(after)]).toContain(nextRunAt(p));
  });

  it('a one-shot its owner stopped while the check refused is neither ended nor due again, and says nothing of what comes next', async () => {
    let stop = (): void => {};
    const p = boot([{ onBeforeRun: () => { stop(); throw new Error('the control plane is unreachable'); } }], {});
    stop = () => { p.db.prepare("UPDATE triggers SET status = 'stopped' WHERE id = 'p'").run(); };
    await runOnce(p);
    const en = WORKER_NOTICES.en;
    expect(row(p)).toEqual({ last_run_status: 'not_run', last_run_result: en.hookBlocked(false) });
    const after = p.db.prepare('SELECT status, next_run_at, last_run_status, last_run_cause FROM triggers WHERE id = ?').get('p') as { status: string; next_run_at: string | null; last_run_status: string; last_run_cause: string };
    expect(after.status).toBe('stopped');
    expect(after.next_run_at, 'no retry time written over it').toBe(DUE);
    expect(storedRunCause(after)).toEqual({ kind: 'not_run', cause: { kind: 'hook' }, managed: false, selfHosted: true });
  });

  it('a one-shot a mandate started by hand that the check refused keeps its schedule: a run by another person is not ended', async () => {
    const p = boot([hookThrows()], {}, '2099-01-05T09:00:00.000Z', { isLive: () => true });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const marker = p.loop.claimHandRunMinter()('p', { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'TEST-GRANT-EVA' });
    expect((await p.loop.runTriggerNow('p', marker)).ok).toBe(true);
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const en = WORKER_NOTICES.en;
    expect(row(p)).toEqual({ last_run_status: 'not_run', last_run_result: `${en.hookBlocked(false)} ${en.notRunByHand}` });
    const after = p.db.prepare('SELECT status, next_run_at, last_run_status, last_run_cause FROM triggers WHERE id = ?').get('p') as { status: string; next_run_at: string | null; last_run_status: string; last_run_cause: string };
    expect(after.status, 'not ended').not.toBe('completed');
    expect(after.next_run_at).toBe('2099-01-05T09:00:00.000Z');
    expect(storedRunCause(after)).not.toHaveProperty('next');
  });

  it.each([
    [false, 'the control plane is unreachable'],
    [true, 'stopped by hook'],
  ])('logs the check\'s own words only where error text is not reduced (reduced: %s)', async (reduced, said) => {
    egress.reduced = reduced;
    const p = boot([hookThrows()]);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const lines = stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Did not run'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(said);
    if (reduced) expect(lines[0]).not.toContain('control plane');
  });

  it('control: a refusal of the runner that is not one of its gates stays a failure', async () => {
    const p = boot([]);
    // A step runs and throws: past the gates, so a real failure.
    await runOnce(p);
    expect(row(p).last_run_status).toBe('failed');
  });
});
