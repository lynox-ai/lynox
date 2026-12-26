import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Engine } from './engine.js';
import type { NotificationMessage } from './notification-router.js';
import type { EscalateOpts } from './escalation.js';
import type { OriginRefusal } from './origin-notices.js';
import type { PlannedPipeline } from '../types/index.js';

/**
 * A scheduled workflow that held an overwrite of existing table rows (nobody was there to say yes):
 * the run did not do its work, is booked failed with the tables and rows as its cause, and is not
 * tried again. Harness as in worker-loop-read-refused.test.ts; the workflow runner is a double that
 * ends as the real one does (workflow-steps-overwrite-tally.test.ts drives that one).
 */

const runner = vi.hoisted(() => ({ result: {} as Record<string, unknown>, planned: {} as Record<string, unknown>, during: null as (() => void) | null }));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: async () => { runner.during?.(); return runner.result; } }));
vi.mock('../tools/builtin/pipeline.js', async (orig) => ({
  ...(await orig<typeof import('../tools/builtin/pipeline.js')>()),
  getPipeline: () => runner.planned,
}));

const { WorkerLoop } = await import('./worker-loop.js');
const { RunHistory } = await import('./run-history.js');
const { EngineDb } = await import('./engine-db.js');
const { TaskManager, storedRunCause } = await import('./task-manager.js');
const { ThreadStore } = await import('./thread-store.js');
const { NotificationRouter } = await import('./notification-router.js');
const { escalateToUser } = await import('./escalation.js');
const { WORKER_NOTICES } = await import('./worker-notices.js');
const { MandateEnds } = await import('./mandate-ends.js');
const { AuditLog } = await import('./audit-log.js');
const { STEP_READ_REFUSED_ERROR, REPLAY_CALL_MOVED_STEP_ERROR } = await import('../types/orchestration.js');

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PAST = '2026-01-01T09:00:00.000Z';
const HOST = 'source.example.net';
const page = (...values: string[]): OriginRefusal => ({ targets: { values, unreadable: false }, noun: 'page', origin: { kind: 'readContent' } });
const mail: OriginRefusal = { targets: { values: ['x@other.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } };
const refusedRun = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true, status: 'failed', runId: 'run-1', error: STEP_READ_REFUSED_ERROR,
  stepErrors: [{ stepId: 'fetch', error: STEP_READ_REFUSED_ERROR, costUsd: 0 }], readsRefusedOnly: true, originRefusals: [page(HOST)], ...over,
});

const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
});

interface Opts { cron?: boolean; maxRetries?: number; mandate?: boolean; byMandate?: boolean; lang?: 'de' | 'en' }

function boot(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-overwrite-held-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const history = new RunHistory(join(dir, 'history.db'));
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { history.close(); engineDb.close(); });
  const db = engineDb.getDb();
  const manager = new TaskManager(history);
  const threads = new ThreadStore(history.getDb());
  const router = new NotificationRouter();
  const pushed: NotificationMessage[] = [];
  router.register({ name: 'push', send: async (msg) => { pushed.push(msg); return 'delivered'; } });
  const ends = new MandateEnds(db);
  const nowS = Math.floor(Date.now() / 1000);
  ends.record({ kind: 'mandate', email: 'eva@example.com', mandateId: 'M-1', mandateExp: nowS + 86_400 }, nowS - 60);
  const audit = new AuditLog(db);
  const reported: Array<Promise<void>> = [];
  const engine = {
    getTaskManager: () => manager, getToolContext: () => ({ containment: null }), getPromptStore: () => null,
    getRunHistory: () => history, getSecretStore: () => null, getBulkLedger: () => null,
    config: { language: o.lang ?? 'en' }, getUserConfig: () => ({}), workerRunModelOverride: () => ({}),
    escalateToUser: (opts: EscalateOpts) => {
      let done!: () => void;
      reported.push(new Promise((r) => { done = r; }));
      return escalateToUser(threads, router, { ...opts, onReported: (d, detail) => { try { opts.onReported?.(d, detail); } finally { done(); } } });
    },
    getEngineDb: () => null, getAuditLog: () => audit, getMandateEnds: () => ends,
  } as unknown as Engine;
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  runner.during = null;
  runner.planned = { id: 'wf', name: 'Research', mode: 'autonomous', confirmedAt: '2026-01-01T00:00:00.000Z', steps: [{ id: 'fetch', task: 'Read the source' }] } satisfies Partial<PlannedPipeline>;
  db.prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf', 'Research', '{}')").run();
  if (o.byMandate === true) db.prepare("UPDATE workflows SET created_by = 'mandate:eva@example.com', created_mandate_id = 'M-1' WHERE id = 'wf'").run();
  history.insertTrigger({
    id: 'trg', title: 'Research', source: 'cron', effect: 'run_workflow', nextRunAt: PAST, pipelineId: 'wf',
    ...(o.cron === false ? {} : { scheduleCron: '0 9 * * *' }), ...(o.maxRetries !== undefined ? { maxRetries: o.maxRetries } : {}),
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    ...(o.mandate === true ? { createdBy: 'mandate:eva@example.com', createdMandateId: 'M-1' } : {}),
  });
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.push(() => loop.stop());
  const row = () => db.prepare('SELECT * FROM triggers WHERE id = ?').get('trg') as Record<string, string | number | null>;
  const ended = async (go: () => Promise<unknown>): Promise<void> => {
    db.prepare("UPDATE triggers SET last_run_at = NULL WHERE id = 'trg'").run();
    await go();
    await vi.waitFor(() => { expect(row()['last_run_at']).not.toBeNull(); }, { timeout: 30_000 });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    await Promise.all(reported);
  };
  return {
    row, pushed,
    /** One due run that ends as `result`. */
    run: async (result: Record<string, unknown>) => { runner.result = result; await ended(async () => { db.prepare("UPDATE triggers SET next_run_at = ? WHERE id = 'trg'").run(PAST); await loop.tick(); }); },
    byHand: async (result: Record<string, unknown>) => { runner.result = result; await ended(() => loop.runTriggerNow('trg')); },
    pause: () => { db.prepare("UPDATE triggers SET enabled = 0 WHERE id = 'trg'").run(); },
    owner: () => pushed.filter((m) => m.audience === 'owner').length,
    chat: () => { const id = (history.getDb().prepare('SELECT id FROM threads').all() as Array<{ id: string }>)[0]?.id; return id === undefined ? '' : JSON.stringify(threads.getMessages(id)); },
  };
}

const held = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true, status: 'completed', runId: 'run-1', stepErrors: [], overwritesHeld: [{ table: 'products', rows: 120 }], ...over,
});
const causeOf = (row: Record<string, string | number | null>) => storedRunCause({ last_run_status: row['last_run_status'] as string, last_run_cause: row['last_run_cause'] as string });

describe('a scheduled workflow that held an overwrite', () => {
  it('fails with the held tables and rows as its cause, the owner\'s way through the chat, and the schedule goes on', async () => {
    const t = boot();
    await t.run(held({ overwritesHeld: [{ table: 'products', rows: 120 }, { table: 'orders', rows: 30 }, { table: 'products', rows: 5 }] }));
    const row = t.row();
    expect(row['last_run_status']).toBe('failed');
    expect(row['last_run_result']).toMatch(/^Pipeline failed/);
    expect(causeOf(row)).toEqual({ kind: 'overwrite_held', tables: ['orders', 'products'], rows: 155, only: true, asks: true });
    expect(row['next_run_at']).not.toBe(PAST);
    expect(t.pushed.map((m) => m.title)).toEqual(['✗ Research']);
  });

  it.each([
    ['ended', held()],
    ['failed on another step too', held({ status: 'failed', error: 'step two failed', stepErrors: [{ stepId: 'b', error: 'x', costUsd: 0 }] })],
    ['threw', { ok: false, error: 'Workflow execution failed: step two threw', overwritesHeld: [{ table: 'products', rows: 120 }] }],
  ])('a one-time run with retries that %s is not run again', async (how, result) => {
    const t = boot({ cron: false, maxRetries: 3 });
    await t.run(result);
    expect(t.row()).toMatchObject({ last_run_status: 'failed', next_run_at: null });
    expect(causeOf(t.row())).toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 120, asks: true, ...(how === 'ended' ? { only: true } : {}) });
  });

  it('one that completed with another failed step (`on_failure: continue`) is not held alone', async () => {
    const t = boot();
    await t.run(held({ stepErrors: [{ stepId: 'b', error: 'x', costUsd: 0 }] }));
    expect(causeOf(t.row())).toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 120, asks: true });
  });

  it('a call held for what the owner could not be shown names no way through the chat, which holds it too', async () => {
    const t = boot();
    await t.run(held({ overwritesHeld: [{ table: 'products', rows: 120, unshowable: true }] }));
    expect(causeOf(t.row())).toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 120, only: true });
  });

  it('an event that ended so is told in its own sentence', async () => {
    const { OWN_FAILURE_REASONS, EVENT_OVERWRITE_HELD } = await import('./worker-loop.js');
    expect(OWN_FAILURE_REASONS.has(EVENT_OVERWRITE_HELD)).toBe(true);
  });

  it('a workflow someone the owner let in wrote names no way through the chat', async () => {
    const t = boot({ byMandate: true });
    await t.run(held());
    expect(causeOf(t.row())).toEqual({ kind: 'overwrite_held', tables: ['products'], rows: 120, only: true });
  });

  it('a page it was refused is the cause it names first', async () => {
    const page: OriginRefusal = { targets: { values: ['source.example.net'], unreadable: false }, noun: 'page', origin: { kind: 'readContent' } };
    const t = boot();
    await t.run(held({ originRefusals: [page], readsRefusedOnly: true }));
    // Not as all that kept it from its work: it also held an overwrite.
    expect(causeOf(t.row())).toEqual({ kind: 'read_refused', hosts: ['source.example.net'], asks: true });
  });

  it('CONTROL: a run that held nothing stays a success', async () => {
    const t = boot();
    await t.run(held({ overwritesHeld: undefined }));
    expect(t.row()['last_run_status']).toBe('success');
    expect(causeOf(t.row())).toBeNull();
  });
});
