import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { WORKER_NOTICES } from './worker-notices.js';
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
  _resetTenantInvariantForTests();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(hooks: LynoxHooks[]): { loop: WorkerLoop; db: ReturnType<EngineDb['getDb']>; notify: ReturnType<typeof vi.fn> } {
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
    id: 'p', title: 'Weekly report', source: 'cron', effect: 'run_workflow', pipelineId: 'wf', scheduleCron: '0 9 * * 1', nextRunAt: DUE,
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner',
  });
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  return { loop, db: engineDb.getDb(), notify };
}

function row(p: ReturnType<typeof boot>): { last_run_status: string | null; last_run_result: string | null } {
  return p.db.prepare('SELECT last_run_status, last_run_result FROM triggers WHERE id = ?').get('p') as never;
}

async function runOnce(p: ReturnType<typeof boot>): Promise<void> {
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await p.loop.tick();
  await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
}

describe('a scheduled workflow the runner\'s gates refused before its first step', () => {
  it('a check before the start: recorded and told as a run that did not start, not as a failure', async () => {
    const p = boot([{ onBeforeRun: () => { throw new Error('the control plane is unreachable'); } }]);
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

  it('control: a refusal of the runner that is not one of its gates stays a failure', async () => {
    const p = boot([]);
    // A step runs and throws: past the gates, so a real failure.
    await runOnce(p);
    expect(row(p).last_run_status).toBe('failed');
  });
});
