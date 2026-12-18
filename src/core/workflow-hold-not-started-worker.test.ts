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
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(): { loop: WorkerLoop; db: ReturnType<EngineDb['getDb']>; notify: ReturnType<typeof vi.fn> } {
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
    id: 'p', title: 'Weekly report', source: 'cron', effect: 'run_workflow', pipelineId: 'wf', scheduleCron: '0 9 * * 1', nextRunAt: DUE,
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner',
  });
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  return { loop, db: engineDb.getDb(), notify };
}

function row(p: ReturnType<typeof boot>): { last_run_status: string | null; last_run_result: string | null } {
  return p.db.prepare('SELECT last_run_status, last_run_result FROM triggers WHERE id = ?').get('p') as never;
}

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

  it('control: another refusal of the runner stays a failure', async () => {
    const p = boot();
    runner.run = () => Promise.resolve({ ok: false, error: 'Run blocked: the control plane is unreachable' });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    expect(row(p).last_run_status).toBe('failed');
  });
});
