import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { EngineDb } from './engine-db.js';
import { DataStore } from './data-store.js';
import { BulkLedger, BULK_CLAIM_STALE_MS, BULK_HALT_REASONS, BULK_PHASE_NOT_KEPT, BULK_REQUEST_TIMEOUT_MS, bulkFailureLimit } from './bulk-ledger.js';
import type { PlannedTarget } from './bulk-ledger.js';
import { BulkSecretError, BulkWriteConflict, BulkWriterHalt, bulkWriterFor, runBulkEffect, workspaceWriter, type BulkRunTrail, type TargetWriter } from './bulk-apply.js';
import { TriggerStore } from './trigger-store.js';
import { BULK_NOTICES } from './bulk-notices.js';
import { WORKER_NOTICES } from './worker-notices.js';
import { deriveSourceEffect } from './task-manager.js';
import { WorkerLoop } from './worker-loop.js';
import { setTenantWorkspace, clearTenantWorkspace } from './workspace.js';
import { bulkPlanTool, bulkStatusTool, bulkPlanAnswer } from '../tools/builtin/bulk.js';
import { taskListTool } from '../tools/builtin/task.js';
import { recallToolResultTool } from '../tools/builtin/recall-tool-result.js';
import { ToolResultBlobStore } from './tool-result-blob-store.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';
import type { IAgent, MemoryScopeRef, TriggerRecord } from '../types/index.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';

/**
 * Acceptance for the apply/undo slice of PRD bulk-changes-reversible (§7 b–e, g, h;
 * §3.4/§3.5): an approved run is written by a worker effect off its trigger, a stop at
 * ~80 % resumes without writing any target twice, two loops on one ledger never both
 * write a target, an undo is a second approved run that restores exactly what was
 * applied, an atomic run is all or nothing, and a target someone else changed is a
 * conflict — shown, not overwritten.
 */

// The 210-target runs write real files with an fsync each and two engine.db commits per
// target; ~2–5 s alone, more under the full suite's load.
vi.setConfig({ testTimeout: 30_000 });

const scope: MemoryScopeRef = { type: 'context', id: 'bulk-apply-test' };
const MARK = 'ZXQ-SECRET-MARK';

let dir: string;
let ws: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let store: DataStore;

function agent(): IAgent {
  return { toolContext: { bulkLedger: ledger, dataStore: store }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent;
}

function runIdOf(result: string): string {
  const m = /Bulk run ([0-9a-f-]{36})/.exec(result);
  if (!m) throw new Error(`no run id in: ${result}`);
  return m[1]!;
}

/** Plan workspace targets through the model-facing tool, the way a run starts. */
async function planFiles(rows: { target: string; after: string }[], atomic = false): Promise<string> {
  writeFileSync(join(ws, 'src.json'), JSON.stringify(rows));
  const out = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json', atomic }, agent());
  return runIdOf(out);
}

function approve(runId: string, extra: { maxTargets?: number; now?: number } = {}): void {
  // The owner's page showed every target: a new text's numbers no read carries hold the approval until then.
  const total = ledger.getStatus(runId)?.total ?? 0;
  ledger.markSeen(runId, Array.from({ length: total }, (_, i) => i));
  ledger.ackUnsourced(runId, ledger.getPreview(runId).flatMap((t) => (t.unsourcedHash !== undefined ? [{ seq: t.seq, hash: t.unsourcedHash }] : [])));
  const out = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, ...extra });
  if (!out.ok) throw new Error(`approve refused: ${out.reason}`);
}

/** Wraps a writer and counts writes per key — the "no target twice" witness. */
function counting(inner: TargetWriter, delayMs = 0): { writer: TargetWriter; writes: Map<string, number> } {
  const writes = new Map<string, number>();
  return {
    writes,
    writer: {
      async read(key) {
        if (delayMs > 0) await sleep(delayMs);
        return inner.read(key);
      },
      async write(key, after) {
        writes.set(key, (writes.get(key) ?? 0) + 1);
        return inner.write(key, after);
      },
    },
  };
}

/** An in-memory target system for loop-logic tests. `fail` keys throw on write. */
function memory(initial: Record<string, string>, fail: Set<string> = new Set()): { writer: TargetWriter; state: Map<string, string> } {
  const state = new Map(Object.entries(initial));
  return {
    state,
    writer: {
      async read(key) {
        return state.has(key) ? { absent: false, value: state.get(key)! } : { absent: true };
      },
      async write(key, after) {
        if (fail.has(key)) throw new Error(`boom ${MARK}`);
        if (after.absent) state.delete(key);
        else state.set(key, after.value as string);
        return 'ok';
      },
    },
  };
}

/** Record a dry run of in-memory targets directly: key k<i>, before v<i>, after w<i>. */
function recordMemoryRun(n: number, opts: { atomic?: boolean } = {}): { runId: string; initial: Record<string, string> } {
  const initial: Record<string, string> = {};
  const targets: PlannedTarget[] = [];
  for (let i = 0; i < n; i++) {
    const key = `k${String(i).padStart(3, '0')}`;
    initial[key] = `v${String(i)}`;
    targets.push({ key, before: { absent: false, value: `v${String(i)}` }, after: `w${String(i)}` });
  }
  const s = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets, atomic: opts.atomic });
  return { runId: s.id, initial };
}

const effectDeps = (writer: TargetWriter, now?: () => number) => ({ ledger, trailFor: () => null, writerFor: () => writer, ...(now ? { now } : {}) });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-apply-')));
  ws = join(dir, 'workspace');
  mkdirSync(ws);
  setTenantWorkspace(ws);
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  store = new DataStore(join(dir, 'datastore.db'));
});

afterEach(() => {
  clearTenantWorkspace();
  engineDb.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 210 files: 140 exist and change, 70 are created. */
function seedFiles(): { target: string; after: string }[] {
  mkdirSync(join(ws, 'pages'));
  const rows: { target: string; after: string }[] = [];
  for (let i = 0; i < 210; i++) {
    const name = `pages/p${String(i).padStart(3, '0')}.md`;
    if (i < 140) writeFileSync(join(ws, name), `old ${String(i)}\n${MARK}\n`);
    rows.push({ target: name, after: `new ${String(i)}\n` });
  }
  return rows;
}

describe('approval → trigger → worker effect → handler (§7 b)', () => {
  it('writes a 210-file run through a real worker tick off the trigger the approval armed', async () => {
    const rows = seedFiles();
    const runId = await planFiles(rows);
    approve(runId);

    const triggers = new TriggerStore(engineDb);
    const due = triggers.getDue();
    expect(due.map((t) => [t.effect, t.bulk_run_id])).toEqual([['bulk_apply', runId]]);

    const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
      triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
      triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
    });
    const notify = vi.fn(async () => {});
    const engine = {
      getTaskManager: () => ({
        getDueTriggers: () => triggers.getDue(),
        getExpiredWaitingTriggers: () => [],
        endWait: () => false,
        claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
        getTrigger: (id: string) => triggers.getById(id),
        recordTaskRun,
      }),
      getToolContext: () => ({ containment: null }),
      getBulkLedger: () => ledger,
      getDataStore: () => store,
      getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
      getUserConfig: () => ({}),
      getEngineDb: () => null,
      getMandateEnds: () => null,
    } as unknown as Engine;
    const router = { hasChannels: () => true, notify } as unknown as NotificationRouter;
    const loop = new WorkerLoop(engine, router, 60_000);
    await loop.tick();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 25_000 });

    for (let i = 0; i < 210; i++) {
      expect(readFileSync(join(ws, `pages/p${String(i).padStart(3, '0')}.md`), 'utf-8')).toBe(`new ${String(i)}\n`);
    }
    const s = ledger.getStatus(runId)!;
    expect([s.phase, s.applied, s.failed, s.conflicts]).toEqual(['done', 210, 0, 0]);
    expect(recordTaskRun.mock.calls[0]![2]).toBe('success');
    // The run result and the notification are counts — never a target's content.
    expect(recordTaskRun.mock.calls[0]![1]).not.toContain(MARK);
    expect(JSON.stringify(notify.mock.calls)).not.toContain(MARK);
    // One-shot: done, the trigger is no longer due.
    expect(triggers.getDue()).toEqual([]);

    // §7 (e): the same rule planned again finds nothing to change.
    const again = ledger.getStatus(await planFiles(rows))!;
    expect(again.changes).toEqual({ update: 0, create: 0, delete: 0, unchanged: 210, invalid: 0 });
  });

  // 966: the worker hands the instance's notice language to the write, so the result it records
  // and pushes is the owner's language.
  it('records and pushes a written run in German on an instance set to German', async () => {
    const runId = await planFiles(seedFiles().slice(0, 3));
    approve(runId);
    const triggers = new TriggerStore(engineDb);
    const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
      triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
      triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
    });
    const notify = vi.fn(async (_m: { body: string }) => {});
    const engine = {
      getTaskManager: () => ({
        getDueTriggers: () => triggers.getDue(),
        getExpiredWaitingTriggers: () => [],
        endWait: () => false,
        claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
        getTrigger: (id: string) => triggers.getById(id),
        recordTaskRun,
      }),
      getToolContext: () => ({ containment: null }),
      getBulkLedger: () => ledger,
      getDataStore: () => store,
      getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
      getUserConfig: () => ({}),
      getEngineDb: () => null,
      getMandateEnds: () => null,
      config: { language: 'de' },
    } as unknown as Engine;
    const loop = new WorkerLoop(engine, { hasChannels: () => true, notify } as unknown as NotificationRouter, 60_000);
    await loop.tick();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 25_000 });
    const said = 'Massenlauf fertig. 3 geschrieben, von 3 Zielen.';
    expect(recordTaskRun.mock.calls[0]!.slice(1, 3)).toEqual([said, 'success']);
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    expect(notify.mock.calls[0]![0].body).toBe(said);
  });

  it('bulk_status after the run reports counts and phase, no content', async () => {
    const runId = await planFiles(seedFiles());
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    const out = await bulkStatusTool.handler({ run_id: runId }, agent());
    expect(out).toContain('phase done');
    expect(out).toContain('Applied 210, failed 0, conflicts 0, undone 0.');
    expect(out).not.toContain(MARK);
    expect(out).not.toContain('new 1');
  });

  it('a run left pending (a dead loop\'s fresh claim) re-arms its trigger instead of ending it', async () => {
    const { runId } = recordMemoryRun(2);
    approve(runId);
    expect(ledger.claimTarget(runId, 1)).toBe(true); // held by a loop that died
    const triggers = new TriggerStore(engineDb);
    const recordTaskRun = vi.fn((id: string, _r: string, status: string) => {
      triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
    });
    const engine = {
      getTaskManager: () => ({ getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
        claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers), recordTaskRun }),
      getToolContext: () => ({ containment: null }),
      getBulkLedger: () => ledger,
      getDataStore: () => store,
      getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
      getUserConfig: () => ({}),
      getEngineDb: () => null,
      getMandateEnds: () => null,
    } as unknown as Engine;
    // The in-memory targets need an in-memory writer: route the run to one.
    const { writer } = memory({ k000: 'v0', k001: 'v1' });
    const mod = await import('./bulk-apply.js');
    const spy = vi.spyOn(mod, 'bulkWriterFor').mockReturnValue(writer);
    try {
      const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
      const before = Date.now();
      await loop.tick();
      await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
      await vi.waitFor(() => expect(triggers.getById(`bulk-${runId}`)!.status).toBe('open'), { timeout: 10_000 });
      const t = triggers.getById(`bulk-${runId}`)!;
      expect(Date.parse(t.next_run_at!)).toBeGreaterThanOrEqual(before + 25_000);
      expect(ledger.getStatus(runId)!.applied).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('a worker tick with a bulk trigger but no ledger records a skip and writes nothing', async () => {
    const recordTaskRun = vi.fn();
    const task = { id: 'bulk-x', title: 'Bulk run x', effect: 'bulk_apply', bulk_run_id: 'x', source: 'manual' } as unknown as TriggerRecord;
    const engine = {
      getTaskManager: () => ({ getDueTriggers: () => [task], getExpiredWaitingTriggers: () => [], endWait: () => false,
        claimLease: () => 'claimed', renewLease: () => true, releaseLease: () => {}, recordTaskRun }),
      getToolContext: () => ({ containment: null }),
      getBulkLedger: () => null,
      getUserConfig: () => ({}),
      getEngineDb: () => null,
      getMandateEnds: () => null,
    } as unknown as Engine;
    const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
    await loop.tick();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalledWith('bulk-x', expect.stringContaining('not available'), 'failed', { leaseHolder: expect.any(String), onLeaseLost: expect.any(Function) }), { timeout: 10_000 });
  });
});

/** Run one tick of a real WorkerLoop over a memory run; returns what it recorded and announced. */
// `notes`: the owner's pushes; `grants`: what every grant reads of the same end.
async function tickMemoryRun(runId: string, writer: TargetWriter): Promise<{ status: string; notes: Array<{ title: string; priority: string }>; grants: Array<{ title: string; body: string }> }> {
  const triggers = new TriggerStore(engineDb);
  const recordTaskRun = vi.fn((_id: string, _r: string, _status: string) => false);
  const notify = vi.fn(async (_n: { title: string; priority: string; body: string; audience?: string }) => {});
  const engine = {
    getTaskManager: () => ({ getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
      claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers), recordTaskRun }),
    getToolContext: () => ({ containment: null }),
    getBulkLedger: () => ledger,
    getDataStore: () => store,
    getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
    getUserConfig: () => ({}),
    getEngineDb: () => null,
    getMandateEnds: () => null,
  } as unknown as Engine;
  const mod = await import('./bulk-apply.js');
  const spy = vi.spyOn(mod, 'bulkWriterFor').mockReturnValue(writer);
  try {
    const loop = new WorkerLoop(engine, { hasChannels: () => true, notify } as unknown as NotificationRouter, 60_000);
    await loop.tick();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
    await vi.waitFor(() => expect(notify).toHaveBeenCalled(), { timeout: 10_000 });
  } finally {
    spy.mockRestore();
  }
  expect(recordTaskRun).toHaveBeenCalledTimes(1);
  const sent = notify.mock.calls.map((c) => c[0]);
  return { status: recordTaskRun.mock.calls[0]![2], notes: sent.filter((n) => n.audience === 'owner'), grants: sent.filter((n) => n.audience === 'all_mandates') };
}

// A run that stops at its approved maximum did what it was told and waits for the owner. As
// `failed` with a high-priority ✗ it was a failure the owner learned to read past — right
// next to the real ones, which a failure halt still is.
describe('a planned halt is not a failure', () => {
  it('a run at its approved maximum is recorded `halted` and announced without ✗, at normal priority', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId, { maxTargets: 2 });
    const out = await tickMemoryRun(runId, memory(initial).writer);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.maxTargets);
    expect(out.status).toBe('halted');
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]!.priority).toBe('normal');
    // Every grant reads only that the run ended, under the same title.
    expect(out.grants.map((n) => [n.title, n.body])).toEqual([['\u23F8 Bulk run halted', WORKER_NOTICES.en.runEndForMandates('ended')]]);
    expect(out.notes[0]!.title.startsWith('\u23F8 ')).toBe(true);
    expect(out.notes[0]!.title).toBe('\u23F8 Bulk run halted');
  });

  it('a failure halt is still recorded `failed` and announced with ✗ at high priority', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const out = await tickMemoryRun(runId, memory(initial, new Set(['k010', 'k011', 'k012'])).writer);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.consecutiveFailures);
    expect(out.status).toBe('failed');
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]!.priority).toBe('high');
    expect(out.notes[0]!.title.startsWith('\u2717 ')).toBe(true);
    // It halted and can be continued: the title says so, the mark says it was a failure (U-324).
    expect(out.notes[0]!.title).toBe('\u2717 Bulk run halted');
  });

  it('a run refused because it is already halted is titled halted too, read from its ledger', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    ledger.halt(runId, BULK_HALT_REASONS.consecutiveFailures);
    const out = await tickMemoryRun(runId, memory(initial).writer);
    expect(out.status).toBe('failed');
    expect(out.notes.map((n) => n.title)).toEqual(['\u2717 Bulk run halted']);
  });

  it('a run that ended before it was approved is titled failed, though it holds a reason: nothing waits to go on', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ?`).run(BULK_HALT_REASONS.superseded, runId);
    const out = await tickMemoryRun(runId, memory(initial).writer);
    expect(out.status).toBe('failed');
    expect(out.notes.map((n) => n.title)).toEqual(['\u2717 Bulk run failed']);
  });
});

describe('the effect can only come from the approval (§7 b, the derivation property)', () => {
  // MUTATION: map any task_type onto `bulk_apply` in deriveSourceEffect → this fails.
  it('no create-path intent derives a bulk effect', () => {
    const intents = ['bulk_apply', 'bulk_undo', 'bulk_preview', 'bulk', 'backup', 'reminder', 'pipeline', 'watch', 'manual', '', 'run_agent'];
    for (const taskType of intents) {
      for (const extra of [{}, { scheduleCron: '0 9 * * *' }, { pipelineId: 'wf' }, { watchConfig: '{}' }]) {
        const { effect } = deriveSourceEffect({ taskType, ...extra });
        expect(effect.startsWith('bulk_'), `${taskType} ${JSON.stringify(extra)}`).toBe(false);
      }
    }
  });

  it('a bulk trigger keeps its effect and run id through a field update', async () => {
    const runId = await planFiles([{ target: 'a.txt', after: 'x' }]);
    approve(runId);
    const triggers = new TriggerStore(engineDb);
    triggers.updateFields(`bulk-${runId}`, { title: 'renamed', scheduleCron: '0 9 * * *', status: 'open' });
    const t = triggers.getById(`bulk-${runId}`)!;
    expect([t.effect, t.bulk_run_id]).toEqual(['bulk_apply', runId]);
  });

  it('refuses a run that was never approved and writes nothing', async () => {
    writeFileSync(join(ws, 'a.txt'), 'before');
    const runId = await planFiles([{ target: 'a.txt', after: 'after' }]);
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    expect(out.status).toBe('refused');
    expect(readFileSync(join(ws, 'a.txt'), 'utf-8')).toBe('before');
    expect(ledger.getStatus(runId)!.phase).toBe('previewed');
    // Refused by the phase check itself — the expiry check would halt it instead.
    expect(ledger.getStatus(runId)!.haltReason).toBeNull();
  });

  // The customer texts count an undo as a bulk run of its own: it writes only after the owner
  // confirmed its list, like the run it takes back.
  it('refuses an undo that was never approved and takes nothing back', async () => {
    const { runId } = recordMemoryRun(2);
    approve(runId);
    const { writer, state } = memory({ k000: 'v0', k001: 'v1' });
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    expect(state.get('k000')).toBe('w0');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('refused');
    expect([state.get('k000'), state.get('k001')]).toEqual(['w0', 'w1']);
    expect(ledger.getStatus(undo.status.id)!.phase).toBe('previewed');
    // Refused by the phase check itself — the expiry check would halt it instead.
    expect(ledger.getStatus(undo.status.id)!.haltReason).toBeNull();
    // Control: the same undo, approved, takes both back.
    approve(undo.status.id);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([state.get('k000'), state.get('k001')]).toEqual(['v0', 'v1']);
  });

  it('refuses an effect that does not match the run kind', async () => {
    const { runId } = recordMemoryRun(2);
    approve(runId);
    const { writer, state } = memory({ k000: 'v0', k001: 'v1' });
    expect((await runBulkEffect(runId, 'bulk_undo', effectDeps(writer))).status).toBe('refused');
    expect(state.get('k000')).toBe('v0');
    // And the other way round: an undo run fired as bulk_apply.
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    expect((await runBulkEffect(undo.status.id, 'bulk_apply', effectDeps(writer))).status).toBe('refused');
    expect(state.get('k000')).toBe('w0');
  });
});

describe('a target found already holding its value', () => {
  const rows = (runId: string) => engineDb.getDb()
    .prepare('SELECT seq, found_unsent, write_sent, applied_at IS NOT NULL AS applied, undone_at IS NOT NULL AS undone FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId);

  it('counts as unchanged in the head of the run and of its undo, a target the run changed as written', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    // Someone set the second target to its planned value before the run reached it.
    state.set('k001', 'w1');
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const s = ledger.getStatus(runId)!;
    // Applied counts all three (the working line reaches its end); the head says what changed.
    expect([s.applied, s.foundAsPlanned]).toEqual([3, 1]);
    expect(s.heads).toMatchObject({ written: 2, unchanged: 1, takenBack: 0 });

    // The undo takes back the two the run wrote; someone already set the third target back.
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(undo.status.total).toBe(2);
    approve(undo.status.id);
    state.set('k002', 'v2');
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([state.get('k000'), state.get('k001'), state.get('k002')]).toEqual(['v0', 'w1', 'v2']);
    const u = ledger.getStatus(undo.status.id)!;
    expect([u.applied, u.foundAsPlanned]).toEqual([2, 1]);
    // In the undo's head: one taken back by it ("written" there), one it found already back.
    expect(u.heads).toMatchObject({ written: 1, unchanged: 1, takenBack: 0 });
    // In the source's head: the found one stays unchanged; both the run wrote are taken back, the
    // one the undo found already back included (its old value is there again).
    expect(ledger.getStatus(runId)!.heads).toMatchObject({ written: 0, unchanged: 1, takenBack: 2 });
    // Through the `unchanged` branch, not `takenBack`: an undo's own rows carry no `undone_at`
    // (the source's rows do), and the one it found is marked found and never sent to.
    // The undo plans newest first: its first row is the third target, the one found already back.
    expect(rows(undo.status.id)).toEqual([
      { seq: 0, found_unsent: 1, write_sent: 0, applied: 1, undone: 0 },
      { seq: 1, found_unsent: 0, write_sent: 1, applied: 1, undone: 0 },
    ]);
  });

  it('marks the found target on its row, as many as the run counts found, and no other', async () => {
    const { runId, initial } = recordMemoryRun(3);
    const found = (id: string) => ledger.getPreview(id).map((t) => [t.seq, t.found === true, t.written]);
    // Before the write: nothing found, nothing written.
    expect(found(runId)).toEqual([[0, false, false], [1, false, false], [2, false, false]]);
    approve(runId);
    const { writer, state } = memory(initial);
    state.set('k001', 'w1');
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    // The one found already holding its value is marked found and not written; the head agrees.
    expect(found(runId)).toEqual([[0, false, true], [1, true, false], [2, false, true]]);
    expect(ledger.getPreview(runId).filter((t) => t.found === true).length).toBe(ledger.getStatus(runId)!.foundAsPlanned);
    // The key is absent where it does not hold, as the page reads it.
    expect(Object.hasOwn(ledger.getPreview(runId)[0]!, 'found')).toBe(false);

    // The undo: the target it finds already back is marked on its own row, and the source's found
    // one stays found once the undo has taken back the two the run wrote.
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    state.set('k002', 'v2');
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect(found(undo.status.id)).toEqual([[0, true, false], [1, false, true]]);
    expect(ledger.getPreview(undo.status.id).filter((t) => t.found === true).length).toBe(ledger.getStatus(undo.status.id)!.foundAsPlanned);
    expect(found(runId).map(([seq, f]) => [seq, f])).toEqual([[0, false], [1, true], [2, false]]);
  });

  it.each([
    ['taken out', 'deselected_at', "'2026-12-24T08:00:00.000Z'"],
    ['left unchanged by the plan', 'change', "'unchanged'"],
    ['left out by the plan', 'change', "'invalid'"],
    ['undone', 'undone_at', "'2026-12-24T08:00:00.000Z'"],
  ])('does not mark a found target found once it is %s, as the head no longer counts it found', async (_what, column, value) => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    state.set('k001', 'w1');
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const marked = () => ledger.getPreview(runId).filter((t) => t.found === true).map((t) => t.seq);
    expect(marked()).toEqual([1]);
    expect(ledger.getStatus(runId)!.foundAsPlanned).toBe(1);
    // The found target's row put in a state the head ranks before its found branch: it is no longer found.
    engineDb.getDb().prepare(`UPDATE bulk_targets SET ${column} = ${value} WHERE run_id = ? AND seq = 1`).run(runId);
    expect(marked()).toEqual([]);
  });
});

describe('approval checks (§7 g)', () => {
  it('approve refuses a checksum that is not the current one', async () => {
    const runId = await planFiles([{ target: 'a.txt', after: 'x' }]);
    expect(ledger.approve(runId, { checksum: 'stale' })).toEqual({ ok: false, reason: 'checksum' });
    expect(new TriggerStore(engineDb).getDue()).toEqual([]);
  });

  it('a ledger changed after approval is refused and halted, nothing written', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = 0')
      .run(engineDb.enc(JSON.stringify('evil')), runId);
    const { writer, state } = memory(initial);
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status).toBe('refused');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.checksum);
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2']);
  });

  it('an expired approval is refused', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId, { now: Date.now() - 2 * 24 * 60 * 60_000 });
    const { writer, state } = memory(initial);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('refused');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.expired);
    expect(state.get('k000')).toBe('v0');
  });

  /** A pass that starts 5 s before the approval of a 3-target run expires, on a clock that moves
   *  3 s with every write: its own budget (60 s) would let it write all three. */
  function passNearExpiry(atomic: boolean, onWrite: (runId: string, at: number) => void = () => {}) {
    const { runId, initial } = recordMemoryRun(3, { atomic });
    const approvedAt = Date.now();
    approve(runId, { now: approvedAt });
    const expiresAt = Date.parse(ledger.getRunForApply(runId)!.expiresAt!);
    const mem = memory(initial);
    let wrote = 0;
    const clock = (): number => expiresAt - 5_000 + wrote * 3_000;
    const writtenAt: number[] = [];
    const writer: TargetWriter = {
      read: (key) => mem.writer.read(key),
      async write(key, after) {
        writtenAt.push(clock());
        wrote++;
        onWrite(runId, clock());
        return mem.writer.write(key, after);
      },
    };
    return { runId, initial, state: mem.state, expiresAt, writtenAt, deps: effectDeps(writer, clock) };
  }

  it('a pass begun shortly before the approval expires sends nothing after it and halts on the expiry', async () => {
    const { runId, state, expiresAt, writtenAt, deps } = passNearExpiry(false);
    const out = await runBulkEffect(runId, 'bulk_apply', deps);
    expect(out.status).toBe('halted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.expired);
    // The owner's line names the expiry too, not the time budget.
    expect(out.summary.startsWith(BULK_NOTICES.en.halted('apply', BULK_HALT_REASONS.expired))).toBe(true);
    expect(writtenAt).toHaveLength(2);
    expect(writtenAt.every((at) => at <= expiresAt)).toBe(true);
    expect(state.get('k002')).toBe('v2');
  });

  it('an atomic pass reaching the approval expiry rolls back rather than writing on', async () => {
    const { runId, initial, state, expiresAt, writtenAt, deps } = passNearExpiry(true);
    expect((await runBulkEffect(runId, 'bulk_apply', deps)).status).toBe('aborted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicTimeRolledBack);
    // Two forward writes, both before the expiry; the two after it only took them back.
    expect(writtenAt).toHaveLength(4);
    expect(writtenAt.slice(0, 2).every((at) => at <= expiresAt)).toBe(true);
    expect(writtenAt.slice(2).every((at) => at > expiresAt)).toBe(true);
    expect([...state.values()]).toEqual(Object.values(initial));
  });

  it('a resume during the pass renews the approval, and the pass writes on under it', async () => {
    let resumed = false;
    const { runId, state, deps } = passNearExpiry(false, (id, at) => {
      if (resumed) return;
      resumed = true;
      expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, now: at }).ok).toBe(true);
    });
    expect((await runBulkEffect(runId, 'bulk_apply', deps)).status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2']);
  });

  it('an expiry that stops reading as a date during the pass halts it on the expiry, no further target written', async () => {
    const { runId, state, writtenAt, deps } = passNearExpiry(false, (id) => {
      engineDb.getDb().prepare('UPDATE bulk_runs SET expires_at = ? WHERE id = ?').run('not a date', id);
    });
    expect((await runBulkEffect(runId, 'bulk_apply', deps)).status).toBe('halted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.expired);
    expect(writtenAt).toHaveLength(1);
    expect([...state.values()]).toEqual(['w0', 'v1', 'v2']);
  });

  it('an approval whose expiry does not read as a date is refused as expired, nothing written', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    engineDb.getDb().prepare('UPDATE bulk_runs SET expires_at = ? WHERE id = ?').run('not a date', runId);
    const { writer, state } = memory(initial);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('refused');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.expired);
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2']);
  });

  it('stops at the approved maximum', async () => {
    const { runId, initial } = recordMemoryRun(10);
    approve(runId, { maxTargets: 3 });
    const { writer, state } = memory(initial);
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status).toBe('halted');
    // The run did what its approval said: a planned halt, which the trigger records as one.
    expect(out.planned).toBe(true);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.maxTargets);
    expect([...state.values()].filter((v) => v.startsWith('w'))).toHaveLength(3);
  });

  it('counts a write that failed against the approved maximum: it may have reached its target', async () => {
    const { runId, initial } = recordMemoryRun(25);
    approve(runId, { maxTargets: 3 });
    const mem = memory(initial, new Set(['k000']));
    const { writer, writes } = counting(mem.writer);
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status).toBe('halted');
    // Under the failure thresholds, yet a write failed: not the planned halt, a failure the
    // owner must see.
    expect(out.planned).toBeUndefined();
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.maxTargets);
    expect([...writes.keys()]).toEqual(['k000', 'k001', 'k002']);
  });

  it('refuses maxTargets outside 1..writing targets', async () => {
    const { runId } = recordMemoryRun(3);
    const checksum = ledger.computeChecksum(runId)!;
    expect(ledger.approve(runId, { checksum, maxTargets: 4 })).toEqual({ ok: false, reason: 'bad_max_targets' });
    expect(ledger.approve(runId, { checksum, maxTargets: 0 })).toEqual({ ok: false, reason: 'bad_max_targets' });
  });
});

describe('stop at ~80 % and resume (§7 c)', () => {
  it('resumes a time-budget halt after a human resume, no target written twice', async () => {
    const rows = seedFiles();
    const runId = await planFiles(rows);
    approve(runId);
    // A clock that jumps past the run's budget once 168 targets (80 %) are written.
    const { writer, writes } = counting(workspaceWriter());
    let t = Date.now();
    const clock = (): number => ((ledger.getStatus(runId)?.applied ?? 0) >= 168 ? t + 10 * 60 * 60_000 : t);
    const first = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, clock));
    expect(first.status).toBe('halted');
    expect(ledger.getStatus(runId)!.applied).toBe(168);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.timeBudget);
    // Re-firing the trigger while halted writes nothing.
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('refused');

    const resumed = ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! });
    expect(resumed.ok).toBe(true);
    t = Date.now();
    const second = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, () => t));
    expect(second.status).toBe('done');
    expect(ledger.getStatus(runId)!.applied).toBe(210);
    expect([...writes.values()].every((n) => n === 1)).toBe(true);
    expect(writes.size).toBe(210);
  });

  it('a restart re-fires the trigger and the next loop finishes, taking the dead loop\'s stale claim', async () => {
    const rows = seedFiles();
    const runId = await planFiles(rows);
    approve(runId);
    // Loop 1 "dies" on its 169th target: the write never returns, nothing is recorded.
    let n = 0;
    const inner = workspaceWriter();
    const dying: TargetWriter = {
      read: (k) => inner.read(k),
      write: (k, a) => (++n === 169 ? new Promise<string>(() => {}) : inner.write(k, a)),
    };
    void runBulkEffect(runId, 'bulk_apply', effectDeps(dying));
    await vi.waitFor(() => expect(n).toBe(169), { timeout: 20_000 });
    expect(ledger.getStatus(runId)!.applied).toBe(168);

    // "Restart": a fresh ledger on the same file, the trigger still due.
    engineDb.close();
    engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
    ledger = new BulkLedger(engineDb, null);
    const [trigger] = new TriggerStore(engineDb).getDue();
    expect(trigger?.bulk_run_id).toBe(runId);

    const { writer, writes } = counting(workspaceWriter());
    // Right after the restart the dead loop's claim is still fresh: the run waits.
    const early = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(early.status).toBe('pending');
    const later = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, () => Date.now() + BULK_CLAIM_STALE_MS + 1_000));
    expect(later.status).toBe('done');
    expect(ledger.getStatus(runId)!.applied).toBe(210);
    // 41 not yet written plus the claimed one; none of the 168 again.
    expect(writes.size).toBe(42);
    expect([...writes.values()].every((c) => c === 1)).toBe(true);
    expect(readFileSync(join(ws, 'pages/p168.md'), 'utf-8')).toBe('new 168\n');
  });

  it('a target written but not recorded (died in between) is recognised, not written again', async () => {
    const { runId, initial } = recordMemoryRun(5);
    approve(runId);
    const { writer, state } = memory(initial);
    state.set('k002', 'w2');
    const spy = counting(writer);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(spy.writer))).status).toBe('done');
    expect(spy.writes.has('k002')).toBe(false);
    expect(ledger.getStatus(runId)!.applied).toBe(5);
  });

  it('an undo takes back a target a dead loop of the run wrote, not one someone else set', async () => {
    // Written by a loop of this run that died before recording it: the target is marked sent.
    const sent = recordMemoryRun(3);
    approve(sent.runId);
    const one = memory(sent.initial);
    ledger.markSent(sent.runId, 1);
    one.state.set('k001', 'w1');
    expect((await runBulkEffect(sent.runId, 'bulk_apply', effectDeps(one.writer))).status).toBe('done');
    expect(ledger.countUndoable(sent.runId)).toBe(3);
    // Set by someone else: never sent to, so the run changed nothing there.
    const other = recordMemoryRun(3);
    approve(other.runId);
    const two = memory(other.initial);
    two.state.set('k001', 'w1');
    expect((await runBulkEffect(other.runId, 'bulk_apply', effectDeps(two.writer))).status).toBe('done');
    expect(ledger.countUndoable(other.runId)).toBe(2);
  });

  // MUTATION: drop the `claimed_at IS NULL OR claimed_at < ?` guard (or the whole
  // condition) from BulkLedger.claimTarget → two loops write the same targets.
  it('two loops on one ledger never both write a target', async () => {
    const rows = seedFiles();
    const runId = await planFiles(rows);
    approve(runId);
    const { writer, writes } = counting(workspaceWriter(), 1);
    const [a, b] = await Promise.all([
      runBulkEffect(runId, 'bulk_apply', effectDeps(writer)),
      runBulkEffect(runId, 'bulk_apply', effectDeps(writer)),
    ]);
    // Whichever loop finds the last target taken may end `pending`; at least one closes the run.
    // The message carries both outcomes, so a failure names the status it saw.
    const outcomes = JSON.stringify([a, b]);
    expect([a.status, b.status].every((st) => st === 'done' || st === 'pending'), outcomes).toBe(true);
    expect([a.status, b.status]).toContain('done');
    expect(writes.size).toBe(210);
    expect([...writes.entries()].filter(([, c]) => c !== 1)).toEqual([]);
    expect(ledger.getStatus(runId)!.applied).toBe(210);
    expect(ledger.getStatus(runId)!.phase).toBe('done');
  });

  // The interleaving above, forced: while this loop writes its first target, a second loop
  // writes and records the rest, so the approved maximum (here the default: every target)
  // is reached with targets still on this loop's stale list.
  it('a run finished by another loop at the approved maximum closes as done, not halted', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer: inner, state } = memory(initial);
    const writer: TargetWriter = {
      read: (key) => inner.read(key),
      async write(key, after) {
        if (key === 'k000') {
          for (const seq of [1, 2]) {
            expect(ledger.claimTarget(runId, seq, Date.now())).toBe(true);
            state.set(`k00${String(seq)}`, `w${String(seq)}`);
            ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, seq, 'ok');
          }
        }
        return inner.write(key, after);
      },
    };
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status, JSON.stringify(out)).toBe('done');
    expect(ledger.getStatus(runId)!.haltReason).toBeNull();
    expect(ledger.getStatus(runId)!.phase).toBe('done');
    expect(ledger.getStatus(runId)!.applied).toBe(3);
  });

  // As above, but the other loop leaves a target it never sent to (a conflict) on this loop's
  // stale list, which the maximum then makes this loop pass over.
  // MUTATION: halt on the maximum without first asking whether `listPending(...)` still holds
  // a target → a fully recorded run ends halted instead of done.
  it('a run another loop finished closes as done even when this loop passed a target over at the maximum', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId, { maxTargets: 2 });
    const { writer: inner } = memory(initial);
    const writer: TargetWriter = {
      read: (key) => inner.read(key),
      async write(key, after) {
        if (key === 'k000') {
          expect(ledger.claimTarget(runId, 1, Date.now())).toBe(true);
          ledger.recordFailed(runId, 1, 'conflict');
          expect(ledger.claimTarget(runId, 2, Date.now())).toBe(true);
          ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, 2, 'ok');
        }
        return inner.write(key, after);
      },
    };
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status, JSON.stringify(out)).toBe('done');
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', haltReason: null, applied: 2 });
  });
});

describe('a target taken over by a second loop while the first still runs', () => {
  // Loop A reads its target, then stops running past the claim bound (its heartbeat does not beat
  // at the default interval within a test); loop B, on a later clock, takes the target over.
  // A then sends no further write to that target and records nothing on it.
  const T0 = Date.UTC(2026, 10, 20, 12);
  const PAST = T0 + BULK_CLAIM_STALE_MS + 1_000;
  /** A clock that reads `at` until moved. */
  const clock = (at: number) => { const c = { at, now: () => c.at }; return c; };
  const row = (runId: string, seq = 0) => engineDb.getDb()
    .prepare('SELECT error, applied_at IS NOT NULL AS applied, claimed_at, failed_once FROM bulk_targets WHERE run_id = ? AND seq = ?').get(runId, seq) as
    { error: string | null; applied: number; claimed_at: string | null; failed_once: number | null };
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
  /** A writer over `state` that counts its own writes, and runs `stall` once, after its first read. */
  function loopWriter(state: Map<string, string>, stall?: () => Promise<void>, afterWrite?: () => Promise<void>) {
    const w = { writes: 0, writer: undefined as unknown as TargetWriter };
    let stalled = false;
    w.writer = {
      async read(key) {
        const got = state.has(key) ? { absent: false as const, value: state.get(key)! } : { absent: true as const };
        if (stall && !stalled) { stalled = true; await stall(); }
        return got;
      },
      async write(key, after) {
        w.writes++;
        if (after.absent) {
          // As the workspace writer: deleting a file that is gone fails (ENOENT).
          if (!state.has(key)) throw new Error('ENOENT');
          state.delete(key);
        } else state.set(key, after.value as string);
        await afterWrite?.();
        return 'ok';
      },
    };
    return w;
  }

  it('update: the first loop sends nothing to a target the second took over and wrote, and finds the run done', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const b = loopWriter(state);
    const aw = loopWriter(state, async () => {
      a.at = PAST;
      expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(b.writer, () => PAST))).status).toBe('done');
    });
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw.writer, a.now))).status).toBe('done');
    expect([aw.writes, b.writes]).toEqual([0, 1]);
    expect(state.get('k000')).toBe('w0');
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
  });

  it('owner change: a change made after the second loop wrote is not overwritten by the first', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const b = loopWriter(state);
    const aw = loopWriter(state, async () => {
      a.at = PAST;
      await runBulkEffect(runId, 'bulk_apply', effectDeps(b.writer, () => PAST));
      state.set('k000', 'owner');
    });
    await runBulkEffect(runId, 'bulk_apply', effectDeps(aw.writer, a.now));
    expect(aw.writes).toBe(0);
    expect(state.get('k000')).toBe('owner');
  });

  it('delete: the first loop neither deletes again nor records a failure while the second has deleted and not yet recorded', async () => {
    const s0 = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k000', before: { absent: true }, after: 'w0' }],
    });
    approve(s0.id);
    const state = new Map<string, string>();
    expect((await runBulkEffect(s0.id, 'bulk_apply', effectDeps(loopWriter(state).writer))).status).toBe('done');
    const undo = ledger.planUndo(s0.id);
    if (!undo.ok) throw new Error(undo.reason);
    const runId = undo.status.id;
    approve(runId, { now: T0 });
    const a = clock(T0);
    const bDeleted = gate();
    const bRecords = gate();
    const b = loopWriter(state, undefined, async () => { bDeleted.open(); await bRecords.p; });
    let bRun!: Promise<unknown>;
    const aw = loopWriter(state, async () => {
      a.at = PAST;
      bRun = runBulkEffect(runId, 'bulk_undo', effectDeps(b.writer, () => PAST));
      await bDeleted.p;
    });
    // A resumes with the file gone and B's write not yet recorded: the order in which a second
    // delete would record a false failure first.
    expect((await runBulkEffect(runId, 'bulk_undo', effectDeps(aw.writer, a.now))).status).toBe('pending');
    expect(aw.writes).toBe(0);
    expect(row(runId)).toMatchObject({ error: null, applied: 0 });
    bRecords.open();
    await bRun;
    expect(state.has('k000')).toBe(false);
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
    expect(ledger.getRunForApply(runId)!.failed).toBe(0);
  });

  it('a loop that stops longer than two request deadlines but within the bound keeps its target', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const b = loopWriter(state);
    const within = T0 + 2 * BULK_REQUEST_TIMEOUT_MS;
    const aw = loopWriter(state, async () => {
      a.at = within;
      await runBulkEffect(runId, 'bulk_apply', effectDeps(b.writer, () => within));
    });
    await runBulkEffect(runId, 'bulk_apply', effectDeps(aw.writer, a.now));
    expect([aw.writes, b.writes]).toEqual([1, 0]);
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
  });

  it('a send retried after a refusal renews the claim each time and still goes out', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    // A clock that moves a second per reading, so each renewal stamps a new time.
    let t = T0;
    const ticking = () => (t += 1_000);
    let sends = 0;
    const writer: TargetWriter = {
      reportsSend: true,
      async read(key) { claimed = row(runId).claimed_at; return { absent: false, value: state.get(key)! }; },
      async write(key, after, onSend, onRefused) {
        onSend?.(); sends++; stamps.push(row(runId).claimed_at); onRefused?.(); // a 429, retried
        onSend?.(); sends++; stamps.push(row(runId).claimed_at);
        state.set(key, after.absent ? '' : after.value as string);
        return 'written';
      },
    };
    const stamps: (string | null)[] = [];
    let claimed: string | null = null;
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, ticking))).status).toBe('done');
    expect(sends).toBe(2);
    // Each send moved the claim on: the first past the time it was claimed at, the second past the first.
    expect(stamps).toHaveLength(2);
    expect(stamps[0]! > claimed!).toBe(true);
    expect(stamps[1]! > stamps[0]!).toBe(true);
    expect(state.get('k000')).toBe('w0');
    expect(row(runId)).toMatchObject({ error: null, applied: 1, claimed_at: null });
  });

  it('a loop that loses its target while waiting to retry a refused send does not send the retry', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    let aSends = 0;
    let bSends = 0;
    const b: TargetWriter = {
      reportsSend: true,
      async read(key) { return { absent: false, value: state.get(key)! }; },
      async write(key, after, onSend) { onSend?.(); bSends++; state.set(key, after.absent ? '' : after.value as string); return 'written'; },
    };
    const aw: TargetWriter = {
      reportsSend: true,
      async read(key) { return { absent: false, value: state.get(key)! }; },
      async write(key, after, onSend, onRefused) {
        onSend?.(); aSends++; onRefused?.(); // a 429: the writer waits out its Retry-After …
        a.at = PAST;
        await runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST)); // … and B takes over
        onSend?.(); aSends++; // the retry
        state.set(key, 'late');
        return 'written';
      },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now))).status).toBe('done');
    expect([aSends, bSends]).toEqual([1, 1]);
    expect(state.get('k000')).toBe('w0');
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
  });

  it('a loop that takes over a target already sent to sends nothing, and the first loop\'s late answer is not recorded over it', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    let bSends = 0;
    const b: TargetWriter = {
      reportsSend: true,
      async read(key) { return { absent: false, value: state.get(key)! }; },
      async write() { bSends++; return 'written'; },
    };
    const a = clock(T0);
    const aWriter: TargetWriter = {
      reportsSend: true,
      async read(key) { return { absent: false, value: state.get(key)! }; },
      async write(key, after, onSend) {
        onSend?.();
        // Out, and not yet visible: the loop stops past the bound while B takes over.
        a.at = PAST;
        await runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST));
        state.set(key, after.absent ? '' : after.value as string);
        return 'written';
      },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aWriter, a.now))).status).toBe('done');
    expect(bSends).toBe(0);
    // B left it unclear, as for a send of a loop that died; A, no longer its holder, records nothing.
    expect(row(runId)).toMatchObject({ error: 'sent_unknown', applied: 0 });
  });

  it('a loop that lost its target finds an atomic run the other loop finished, and leaves it written', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const b = loopWriter(state);
    let reads = 0;
    const aw: TargetWriter = {
      async read(key) {
        const got = { absent: false as const, value: state.get(key)! };
        if (++reads === 2) {
          // On its second target A stops past the bound and its deadline; B takes over the rest.
          a.at = PAST;
          expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(b.writer, () => PAST))).status).toBe('done');
        }
        return got;
      },
      async write(key, after) { state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now))).status).toBe('done');
    expect([state.get('k000'), state.get('k001'), state.get('k002')]).toEqual(['w0', 'w1', 'w2']);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', haltReason: null, applied: 3 });
  });

  it('a loop that lost its target records no conflict over the other loop\'s claim', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const bHolds = gate();
    const bInRead = gate();
    const b: TargetWriter = {
      async read(key) { bInRead.open(); await bHolds.p; return { absent: false, value: state.get(key)! }; },
      async write(key, after) { state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    let bRun!: Promise<unknown>;
    const aw: TargetWriter = {
      async read() {
        a.at = PAST;
        bRun = runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST));
        await bInRead.p;
        return { absent: false, value: 'changed meanwhile' }; // what A read is a conflict
      },
      async write() { throw new Error('A must not write'); },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now))).status).toBe('pending');
    expect(row(runId)).toMatchObject({ error: null, applied: 0, claimed_at: new Date(PAST).toISOString() });
    bHolds.open();
    await bRun;
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
  });

  it('a loop that lost its target does not give back the other loop\'s claim on its writer\'s halt', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const bHolds = gate();
    const bInRead = gate();
    const b: TargetWriter = {
      async read(key) { bInRead.open(); await bHolds.p; return { absent: false, value: state.get(key)! }; },
      async write(key, after) { state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    let bRun!: Promise<unknown>;
    const aw: TargetWriter = {
      async read() {
        a.at = PAST;
        bRun = runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST));
        await bInRead.p;
        throw new BulkWriterHalt(BULK_HALT_REASONS.credential);
      },
      async write() { throw new Error('A must not write'); },
    };
    // The writer's halt still halts the run (the run still writes, unhalted); the claim stays the other loop's.
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now))).status).toBe('halted');
    expect(row(runId).claimed_at).toBe(new Date(PAST).toISOString());
    bHolds.open();
    await bRun;
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
  });

  it('the owner\'s stop reaching a loop that lost its target: no further target is written, and the run stops', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const bHolds = gate();
    const bInRead = gate();
    let bFirst = true;
    const b: TargetWriter = {
      async read(key) { if (bFirst) { bFirst = false; bInRead.open(); await bHolds.p; } return { absent: false, value: state.get(key)! }; },
      async write(key, after) { state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    let bRun!: Promise<{ status: string }>;
    let aWrites = 0;
    const aw: TargetWriter = {
      async read(key) {
        const got = { absent: false as const, value: state.get(key)! };
        if (key === 'k000') {
          a.at = PAST;
          bRun = runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST));
          await bInRead.p;
          ledger.requestStop(runId); // the owner stops the run while B holds the first target
        }
        return got;
      },
      async write(key, after) { aWrites++; state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now));
    expect(out.status).toBe('stopped');
    expect(aWrites).toBe(0);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
    bHolds.open();
    expect((await bRun).status).toBe('halted');
    // B recorded the target it held and wrote no further one.
    expect([state.get('k000'), state.get('k001'), state.get('k002')]).toEqual(['w0', 'v1', 'v2']);
    expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.stoppedByOwner });
  });

  // A halt loop A meets after B took its target over still halts the run, and B, holding that
  // target, records it and writes no further one.
  it.each([
    ['markup the host added', BULK_HALT_REASONS.markupAddedByShop],
    ['a writer halt (contract)', BULK_HALT_REASONS.contract],
    ['a writer halt (credential)', BULK_HALT_REASONS.credential],
  ] as const)('a loop that lost its target still halts the run on %s', async (_what, reason) => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const bHolds = gate();
    const bInRead = gate();
    let bFirst = true;
    let bWrites = 0;
    const b: TargetWriter = {
      async read(key) { if (bFirst) { bFirst = false; bInRead.open(); await bHolds.p; } return { absent: false, value: state.get(key)! }; },
      async write(key, after) { bWrites++; state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    let bRun!: Promise<{ status: string }>;
    const takeOver = async () => {
      a.at = PAST;
      bRun = runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST));
      await bInRead.p;
    };
    const markup = reason === BULK_HALT_REASONS.markupAddedByShop;
    const aw: TargetWriter = {
      async read(key) {
        if (!markup) { await takeOver(); throw new BulkWriterHalt(reason); }
        return { absent: false, value: state.get(key)! };
      },
      async write(key, after) {
        state.set(key, `${String(after.absent ? '' : after.value)}<p></p>`);
        await takeOver(); // the read-back stalls past the bound
        return { result: 'written', actual: { value: state.get(key), estimated: false }, hostAddedMarkup: true };
      },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now))).status).toBe('halted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(reason);
    bHolds.open();
    expect((await bRun).status).toBe('halted');
    expect([state.get('k001'), state.get('k002')]).toEqual(['v1', 'v2']);
    expect(bWrites).toBeLessThanOrEqual(1);
    expect(ledger.getStatus(runId)!.haltReason).toBe(reason);
    // B recorded the target it held: A's writer halt left it unwritten, so B wrote it; on markup
    // A's write landed with the host's addition, so B found it changed and left it, a conflict.
    const seq0 = engineDb.getDb().prepare('SELECT applied_at IS NOT NULL AS applied, error, claimed_at FROM bulk_targets WHERE run_id = ? AND seq = 0').get(runId) as { applied: number; error: string | null; claimed_at: string | null };
    expect(seq0.claimed_at).toBeNull();
    if (markup) expect([seq0.applied, seq0.error]).toEqual([0, 'conflict']);
    else expect([seq0.applied, seq0.error]).toEqual([1, null]);
  });

  it('a loop that lost its target does not overwrite the end the other loop gave the run', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const b = loopWriter(state);
    const aw: TargetWriter = {
      async read(key) { return { absent: false, value: state.get(key)! }; },
      async write(key, after) {
        state.set(key, after.absent ? '' : after.value as string);
        a.at = PAST;
        expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(b.writer, () => PAST))).status).toBe('done');
        return { result: 'written', actual: null, hostAddedMarkup: true };
      },
    };
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now));
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', haltReason: null });
    // A reports the other loop's end, not a halt of its own.
    expect(out.summary).not.toContain(BULK_HALT_REASONS.markupAddedByShop);
    expect(out.summary).toContain('stopped by another loop');
  });

  it('the first loop records nothing on a target the second holds and has not finished', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const state = new Map(Object.entries(initial));
    const a = clock(T0);
    const bHolds = gate();
    const bInRead = gate();
    const b: TargetWriter = {
      async read(key) { bInRead.open(); await bHolds.p; return { absent: false, value: state.get(key)! }; },
      async write(key, after) { state.set(key, after.absent ? '' : after.value as string); return 'ok'; },
    };
    let aWrites = 0;
    let bRun!: Promise<unknown>;
    const aw: TargetWriter = {
      async read(key) {
        const got = { absent: false as const, value: state.get(key)! };
        a.at = PAST;
        bRun = runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => PAST));
        await bInRead.p;
        return got;
      },
      async write() { aWrites++; return 'ok'; },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(aw, a.now))).status).toBe('pending');
    // A has returned while B still holds the target: A left no trace on it.
    expect(aWrites).toBe(0);
    expect(row(runId)).toMatchObject({ error: null, applied: 0, failed_once: 0 });
    expect(row(runId).claimed_at).toBe(new Date(PAST).toISOString());
    bHolds.open();
    await bRun;
    expect(row(runId)).toMatchObject({ error: null, applied: 1 });
  });
});

describe('the claim heartbeat while a target is written', () => {
  const T0 = Date.UTC(2026, 10, 20, 12);
  const LATE = T0 + 2 * BULK_CLAIM_STALE_MS;
  const beatDeps = (writer: TargetWriter, now: () => number) => ({ ...effectDeps(writer, now), claimHeartbeatMs: 5 });

  it('keeps a live loop\'s target through a request that runs longer than the bound', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const { writer: inner, state } = memory(initial);
    let at = T0;
    let bWrites = 0;
    const b: TargetWriter = { read: (k) => inner.read(k), async write(k, a) { bWrites++; return inner.write(k, a); } };
    let aWrites = 0;
    const aw: TargetWriter = {
      async read(key) {
        const got = await inner.read(key);
        // The request runs on past twice the bound; the heartbeat beats meanwhile.
        at = LATE;
        await sleep(40);
        expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => LATE + 1_000))).status).toBe('pending');
        return got;
      },
      async write(k, a) { aWrites++; return inner.write(k, a); },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', beatDeps(aw, () => at))).status).toBe('done');
    expect([aWrites, bWrites]).toEqual([1, 0]);
    expect(state.get('k000')).toBe('w0');
  });

  it('a loop whose target was taken while it read leaves the other loop\'s halt standing', async () => {
    const { runId } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const b: TargetWriter = {
      async read() { throw new BulkWriterHalt(BULK_HALT_REASONS.unauthorized); },
      async write() { throw new Error('B must not write'); },
    };
    const aw: TargetWriter = {
      reportsSend: true,
      async read(key) {
        // A's own clock stays: its claim goes stale for B, which takes the target, halts the run
        // on its own writer's halt and gives the target back; A's next beat finds it gone.
        expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(b, () => T0 + BULK_CLAIM_STALE_MS + 1_000))).status).toBe('halted');
        await sleep(40);
        throw new BulkWriterHalt(BULK_HALT_REASONS.credential);
      },
      async write() { throw new Error('A must not write'); },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', beatDeps(aw, () => T0))).status).toBe('halted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.unauthorized);
  });

  it('a beat that fails (the store busy) is caught and does not lose the target', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId, { now: T0 });
    const { writer: inner, state } = memory(initial);
    let at = T0;
    const renew = ledger.renewClaim.bind(ledger);
    let thrown = 0;
    const spy = vi.spyOn(ledger, 'renewClaim').mockImplementation((...args) => {
      if (thrown === 0) { thrown++; throw new Error('SQLITE_BUSY'); }
      return renew(...args);
    });
    try {
      const aw: TargetWriter = {
        async read(key) { const got = await inner.read(key); at = T0 + 1_000; await sleep(40); return got; },
        write: (k, a) => inner.write(k, a),
      };
      expect((await runBulkEffect(runId, 'bulk_apply', beatDeps(aw, () => at))).status).toBe('done');
    } finally {
      spy.mockRestore();
    }
    expect(thrown).toBe(1);
    expect(state.get('k000')).toBe('w0');
  });

  it('leaves no heartbeat running after the target, also when its write throws', async () => {
    // Only the heartbeat's own interval is counted (its period here is 5 ms).
    const realSet = globalThis.setInterval.bind(globalThis);
    const realClear = globalThis.clearInterval.bind(globalThis);
    const live = new Set<ReturnType<typeof setInterval>>();
    let started = 0;
    const set = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      const h = realSet(fn, ms);
      if (ms === 5) { live.add(h); started++; }
      return h;
    }) as typeof setInterval);
    const clear = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((h: ReturnType<typeof setInterval>) => {
      live.delete(h);
      realClear(h);
    }) as typeof clearInterval);
    try {
      const { runId, initial } = recordMemoryRun(2);
      approve(runId);
      const { writer } = memory(initial);
      expect((await runBulkEffect(runId, 'bulk_apply', beatDeps(writer, Date.now))).status).toBe('done');
      expect([started, live.size]).toEqual([2, 0]);

      const second = recordMemoryRun(1);
      approve(second.runId);
      // The local write fails, and booking that answer then throws out of the target's write.
      const throwing = vi.spyOn(ledger, 'markRefused').mockImplementation(() => { throw new Error('store gone'); });
      try {
        const failing = memory(second.initial, new Set(['k000'])).writer;
        await expect(runBulkEffect(second.runId, 'bulk_apply', beatDeps(failing, Date.now))).rejects.toThrow('store gone');
      } finally {
        throwing.mockRestore();
      }
      expect([started, live.size]).toEqual([3, 0]);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });
});

describe('the owner view', () => {
  it('serves at most 500 targets per page', () => {
    const { runId } = recordMemoryRun(501);
    expect(ledger.getPreview(runId, { limit: 5000 })).toHaveLength(500);
    expect(ledger.getPreview(runId, { offset: 500 })).toHaveLength(1);
  });

  it('serves only the targets the plan changes when asked, the written ones first and then plan order, paged among them', () => {
    // Eight targets, two of them changed late in the plan: the page that names what a run wrote
    // finds them without loading the unchanged ones before them.
    const targets: PlannedTarget[] = Array.from({ length: 8 }, (_, i) => {
      const key = `k${String(i)}`;
      return { key, before: { absent: false, value: `v${String(i)}` }, after: i === 5 || i === 7 ? `w${String(i)}` : `v${String(i)}` };
    });
    const { id } = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets });
    expect(ledger.getStatus(id)!.changes).toMatchObject({ update: 2, unchanged: 6 });
    expect(ledger.getPreview(id, { changed: true }).map((t) => [t.key, t.change])).toEqual([['k5', 'update'], ['k7', 'update']]);
    expect(ledger.getPreview(id, { changed: true, offset: 1, limit: 1 }).map((t) => t.key)).toEqual(['k7']);
    // Control: without it, every target in plan order.
    expect(ledger.getPreview(id).map((t) => t.key)).toEqual(['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7']);
    expect(ledger.getPreview(id, { changed: false, limit: 2 }).map((t) => t.key)).toEqual(['k0', 'k1']);
    // Once the run wrote the later one, it comes first among the changed; plan order stays without it.
    approve(id);
    expect(ledger.claimTarget(id, 7)).toBe(true);
    ledger.recordApplied({ id, kind: 'apply', sourceRunId: null }, 7, 'ok');
    expect(ledger.getPreview(id, { changed: true }).map((t) => [t.key, t.written])).toEqual([['k7', true], ['k5', false]]);
    expect(ledger.getPreview(id).map((t) => t.key).slice(5)).toEqual(['k5', 'k6', 'k7']);
  });

  it('serves the targets with an error from the run right after the written ones, a read that failed among them, not a reason the plan left one out for', () => {
    // Eight changed targets: the page opens on a first page of six, so a failed target late in the
    // plan has to come before the open ones to be seen there.
    const targets: PlannedTarget[] = Array.from({ length: 8 }, (_, i) => ({ key: `k${String(i)}`, before: { absent: false, value: 'v' }, after: `w${String(i)}` }));
    const { id } = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets });
    approve(id);
    // k6 written, k7 failed, k5 a conflict; k3 left out at planning on a failed read, k4 for another reason.
    expect(ledger.claimTarget(id, 6)).toBe(true);
    ledger.recordApplied({ id, kind: 'apply', sourceRunId: null }, 6, 'ok');
    expect(ledger.claimTarget(id, 7)).toBe(true);
    ledger.recordFailed(id, 7, 'write_failed');
    expect(ledger.claimTarget(id, 5)).toBe(true);
    ledger.recordFailed(id, 5, 'conflict');
    const db = engineDb.getDb();
    db.prepare("UPDATE bulk_targets SET change = 'invalid', error = 'read_failed' WHERE run_id = ? AND seq = 3").run(id);
    db.prepare("UPDATE bulk_targets SET change = 'invalid', error = 'not_found' WHERE run_id = ? AND seq = 4").run(id);
    expect(ledger.getPreview(id, { changed: true }).map((t) => t.key)).toEqual(['k6', 'k3', 'k5', 'k7', 'k0', 'k1', 'k2', 'k4']);
    // The first page of six holds the written one and every one with an error from the run.
    expect(ledger.getPreview(id, { changed: true, limit: 6 }).map((t) => t.key)).toEqual(['k6', 'k3', 'k5', 'k7', 'k0', 'k1']);
    // Control: without it, plan order.
    expect(ledger.getPreview(id).map((t) => t.key)).toEqual(['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7']);
  });
});

describe('the claim predicate (BulkLedger.claimTarget)', () => {
  // Asserted directly: in the loop, an applied target that is claimed again only reaches
  // the "already holds the planned state" path, which hides a claim that should never
  // have been granted — harmless for a local file, a second request for an external one.
  it('grants a claim only on a target that is open, or held by a dead loop', () => {
    const { runId } = recordMemoryRun(3);
    approve(runId);
    const t0 = Date.now();
    expect(ledger.claimTarget(runId, 0, t0)).toBe(true);
    expect(ledger.claimTarget(runId, 0, t0 + 1_000)).toBe(false);
    expect(ledger.claimTarget(runId, 0, t0 + BULK_CLAIM_STALE_MS + 1_000)).toBe(true);

    ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, 0, 'ok');
    expect(ledger.claimTarget(runId, 0, t0 + 10 * BULK_CLAIM_STALE_MS)).toBe(false);

    expect(ledger.claimTarget(runId, 1, t0)).toBe(true);
    ledger.recordFailed(runId, 1, 'write_failed');
    expect(ledger.claimTarget(runId, 1, t0 + 10 * BULK_CLAIM_STALE_MS)).toBe(false);
  });

  it('records nothing for an undo target another loop took over, and leaves the run it takes back as it was', async () => {
    const { runId, initial } = recordMemoryRun(2);
    approve(runId);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial).writer))).status).toBe('done');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    const forUndo = { id: undo.status.id, kind: 'undo' as const, sourceRunId: runId };
    const undoneAt = (): (string | null)[] => (engineDb.getDb()
      .prepare('SELECT undone_at FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId) as { undone_at: string | null }[]).map((r) => r.undone_at);
    const appliedAt = (): string | null => (engineDb.getDb()
      .prepare('SELECT applied_at FROM bulk_targets WHERE run_id = ? AND seq = 0').get(undo.status.id) as { applied_at: string | null }).applied_at;

    const a = Date.now();
    const b = a + BULK_CLAIM_STALE_MS + 1_000;
    expect(ledger.claimTarget(undo.status.id, 0, a)).toBe(true);
    expect(ledger.claimTarget(undo.status.id, 0, b)).toBe(true); // a second loop takes it over
    // The first loop's record lands nowhere: not on the undo target, not on the run it takes back.
    expect(ledger.recordApplied(forUndo, 0, 'ok', b + 1, null, null, false, false, a)).toBe(false);
    expect(appliedAt()).toBeNull();
    expect(undoneAt()).toEqual([null, null]);
    expect(ledger.getStatus(undo.status.id)!.applied).toBe(0);
    // The loop that holds the claim records, and takes the source target back.
    expect(ledger.recordApplied(forUndo, 0, 'ok', b + 2, null, null, false, false, b)).toBe(true);
    expect(appliedAt()).not.toBeNull();
    expect(undoneAt().filter((x) => x !== null)).toHaveLength(1);
  });
});

describe('a run closed by the other loop', () => {
  // The loop that finds the run already closed must report `done`, not a halt: the
  // worker turns a non-done outcome into a failure notice.
  it('a slow loop that finds the run done by a fast one reports done', async () => {
    const { runId, initial } = recordMemoryRun(40);
    approve(runId);
    const { writer } = memory(initial);
    const slow: TargetWriter = { read: async (k) => { await sleep(20); return writer.read(k); }, write: (k, a) => writer.write(k, a) };
    const [fast, late] = await Promise.all([
      runBulkEffect(runId, 'bulk_apply', effectDeps(writer)),
      runBulkEffect(runId, 'bulk_apply', effectDeps(slow)),
    ]);
    expect([fast.status, late.status]).toEqual(['done', 'done']);
    expect(ledger.getStatus(runId)!.applied).toBe(40);
  });
});

/**
 * The owner's stop of a running write, driven through a REAL worker tick: the dispatch that
 * hands the signal over, `stopTask`, the loop's check between targets and the run record.
 * The writer holds target `holdAt` open until released, so the stop arrives while that
 * target is being written — the case the stop must not cut through.
 */
async function stopMidWrite(n: number, holdAt: string, opts: { atomic?: boolean; shutdown?: boolean; heldElsewhere?: number } = {}): Promise<{
  runId: string; state: Map<string, string>; writes: Map<string, number>; writer: TargetWriter;
  records: Array<[string, string, string]>; notified: number; stopAnswer: unknown;
}> {
  const { runId, initial } = recordMemoryRun(n, opts);
  approve(runId);
  // A target a loop that died still holds by a fresh claim: this loop passes it over.
  if (opts.heldElsewhere !== undefined) expect(ledger.claimTarget(runId, opts.heldElsewhere)).toBe(true);
  const { writer: inner, state } = memory(initial);
  const { writer: counted, writes } = counting(inner);
  let entered!: () => void;
  const inWrite = new Promise<void>((r) => { entered = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held = false;
  const writer: TargetWriter = {
    read: (k, f) => counted.read(k, f),
    async write(key, after, sent) {
      if (key === holdAt && !held) {
        held = true;
        entered();
        await gate;
      }
      return counted.write(key, after, sent);
    },
  };
  const triggers = new TriggerStore(engineDb);
  const records: Array<[string, string, string]> = [];
  const recordTaskRun = vi.fn((id: string, result: string, status: string) => {
    records.push([id, result, status]);
    triggers.updateFields(id, { status: status === 'success' ? 'completed' : status === 'stopped' ? 'stopped' : 'failed', nextRunAt: null });
  });
  const engine = {
    getTaskManager: () => ({ getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
      claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers), recordTaskRun }),
    getToolContext: () => ({ containment: null }),
    getBulkLedger: () => ledger,
    getDataStore: () => store,
    getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
    getUserConfig: () => ({}),
    getEngineDb: () => null,
    getMandateEnds: () => null,
  } as unknown as Engine;
  const notify = vi.fn(async () => {});
  const mod = await import('./bulk-apply.js');
  const spy = vi.spyOn(mod, 'bulkWriterFor').mockReturnValue(writer);
  try {
    const loop = new WorkerLoop(engine, { hasChannels: () => true, notify } as unknown as NotificationRouter, 60_000);
    await loop.tick();
    await inWrite;
    const stopAnswer = opts.shutdown === true ? (loop.stop(), null) : loop.stopTask(`bulk-${runId}`);
    release();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
    return { runId, state, writes, writer: counted, records, notified: notify.mock.calls.length, stopAnswer };
  } finally {
    release();
    spy.mockRestore();
  }
}

/**
 * Bulk runs switched OFF while a run waits between two ticks: `stopBulkTasks` cannot reach
 * it, because nothing is running.
 * Its trigger then fires on an engine whose live ledger is null. Driven through a REAL worker
 * tick on the real ledger: the tick must end the run as the owner's stop would, and write
 * nothing — not skip it and leave it unhalted with its trigger spent.
 */
async function tickWhileOff(n: number, opts: { atomic?: boolean; heldElsewhere?: number; byOperator?: boolean; language?: 'de' | 'en'; ownerStopped?: boolean } = {}): Promise<{
  runId: string; state: Map<string, string>; writes: Map<string, number>; records: Array<[string, string, string]>;
  pushes: Array<{ title: string; body: string; audience?: string }>;
}> {
  const { runId, initial } = recordMemoryRun(n, opts);
  approve(runId);
  if (opts.heldElsewhere !== undefined) expect(ledger.claimTarget(runId, opts.heldElsewhere)).toBe(true);
  const { writer: inner, state } = memory(initial);
  const { writer, writes } = counting(inner);
  const triggers = new TriggerStore(engineDb);
  const records: Array<[string, string, string]> = [];
  const recordTaskRun = vi.fn((id: string, result: string, status: string) => {
    records.push([id, result, status]);
    triggers.updateFields(id, { status: status === 'success' ? 'completed' : status === 'stopped' ? 'stopped' : 'failed', nextRunAt: null });
  });
  let on = true;
  const engine = {
    getTaskManager: () => ({ getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
      claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers), recordTaskRun }),
    getToolContext: () => ({ containment: null }),
    getBulkLedger: () => (on ? ledger : null),
    getBulkLedgerSwitchedOff: () => (on ? null : ledger),
    // Left out unless the test says who turned bulk runs off: a stand-in without it reads as the owner.
    ...(opts.byOperator === undefined ? {} : { bulkOffByOperator: () => opts.byOperator }),
    ...(opts.language === undefined ? {} : { config: { language: opts.language } }),
    getDataStore: () => store,
    getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
    getUserConfig: () => ({}),
    getEngineDb: () => null,
    getMandateEnds: () => null,
  } as unknown as Engine;
  const mod = await import('./bulk-apply.js');
  const spy = vi.spyOn(mod, 'bulkWriterFor').mockReturnValue(writer);
  const pushes: Array<{ title: string; body: string; audience?: string }> = [];
  try {
    const loop = new WorkerLoop(engine, { hasChannels: () => true, notify: vi.fn(async (m: { title: string; body: string; audience?: string }) => { pushes.push(m); return []; }) } as unknown as NotificationRouter, 60_000);
    if (opts.heldElsewhere !== undefined) {
      // One tick while on: it writes what it can and ends pending on the held target, re-armed.
      await loop.tick();
      await vi.waitFor(() => expect(records).toHaveLength(1), { timeout: 10_000 });
      expect(records[0]![1], 'the tick while on ended waiting on the held target').toContain('another loop holds');
      expect(triggers.getById(`bulk-${runId}`)?.status, 're-armed').toBe('open');
      triggers.updateFields(`bulk-${runId}`, { nextRunAt: new Date(Date.now() - 1_000).toISOString() });
    }
    on = false;
    // The owner stopped the run before the tick that finds bulk runs off.
    if (opts.ownerStopped === true) expect(ledger.requestStop(runId)).toBe(true);
    const before = records.length;
    await loop.tick();
    await vi.waitFor(() => expect(records.length).toBeGreaterThan(before), { timeout: 10_000 });
    // A push is sent without being awaited: give it the turn it takes.
    await sleep(0);
    return { runId, state, writes, records: records.slice(before), pushes };
  } finally {
    spy.mockRestore();
  }
}

describe('bulk runs switched off while a run waits between ticks', () => {
  it('an approved run whose trigger fires while off is halted as stopped, nothing written', async () => {
    const out = await tickWhileOff(4);
    expect(out.writes.size, 'nothing written').toBe(0);
    const s = ledger.getStatus(out.runId)!;
    expect([s.applied, s.haltReason]).toEqual([0, BULK_HALT_REASONS.stoppedByOwner]);
    expect(out.records.map((r) => r[2])).toEqual(['stopped']);
  });

  it('an approved ATOMIC run nothing was written for is halted, not ended for good — it can be resumed', async () => {
    const out = await tickWhileOff(4, { atomic: true });
    expect(out.writes.size, 'nothing written').toBe(0);
    const s = ledger.getStatus(out.runId)!;
    // Halted before it began to write: it never left `approved`.
    expect([s.phase, s.applied, s.haltReason]).toEqual(['approved', 0, BULK_HALT_REASONS.stoppedByOwner]);
    expect(out.records.map((r) => r[2])).toEqual(['stopped']);
    // Resumable: once on again, the run writes all of it.
    expect(ledger.resume(out.runId, { checksum: ledger.computeChecksum(out.runId)! }).ok).toBe(true);
  });

  it('a half-written ATOMIC run that waited on a held target is rolled back when its tick fires while off', async () => {
    const out = await tickWhileOff(3, { atomic: true, heldElsewhere: 0 });
    // The tick while on wrote k001 and k002; the one while off took them back.
    expect([...out.state.values()]).toEqual(['v0', 'v1', 'v2']);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicStoppedRolledBack]);
    expect(out.records.map((r) => r[2])).toEqual(['stopped']);
  });
});

/**
 * Bulk runs turned off by the lynox team, not the owner: a pool instance restarted without the
 * control plane's flag (`Engine.bulkOffByOperator`). The tick ends the run as above, under the
 * team's own reason, and tells the owner alone, with the way to get bulk runs back.
 */
describe('bulk runs turned off by the lynox team while a run waits between ticks', () => {
  it('a write run is halted with the team\'s reason, recorded as stopped, and only the owner is told, in English', async () => {
    const out = await tickWhileOff(4, { byOperator: true });
    expect(out.writes.size, 'nothing written').toBe(0);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.applied, s.haltReason]).toEqual(['approved', 0, BULK_HALT_REASONS.bulkRunsOff]);
    expect(out.records.map((r) => [r[1], r[2]])).toEqual([['Bulk runs turned off by the lynox team. 0 applied, of 4 targets.', 'stopped']]);
    expect(out.pushes.map((p) => [p.body, p.audience])).toEqual([
      ['Bulk runs turned off by the lynox team. If they should work here again, write to support@lynox.ai.', 'owner'],
    ]);
    expect(out.pushes[0]!.title).toBe('⏹ Bulk run stopped');
    // Resumable once bulk runs are on again.
    expect(ledger.resume(out.runId, { checksum: ledger.computeChecksum(out.runId)! }).ok).toBe(true);
  });

  it('tells the owner in German on a German instance', async () => {
    const out = await tickWhileOff(4, { byOperator: true, language: 'de' });
    expect(out.records.map((r) => r[1])).toEqual(['Massenläufe vom lynox-Team ausgeschaltet. 0 geschrieben, von 4 Zielen.']);
    expect(out.pushes.map((p) => [p.body, p.audience])).toEqual([
      ['Massenläufe vom lynox-Team ausgeschaltet. Sollen sie hier wieder laufen, schreib an support@lynox.ai.', 'owner'],
    ]);
  });

  it('a half-written ATOMIC run is rolled back under the team\'s reason, and only the owner is told', async () => {
    const out = await tickWhileOff(3, { atomic: true, heldElsewhere: 0, byOperator: true });
    expect([...out.state.values()]).toEqual(['v0', 'v1', 'v2']);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicOffRolledBack]);
    expect(out.records.map((r) => r[2])).toEqual(['stopped']);
    expect(out.records[0]![1].startsWith('Bulk runs turned off by the lynox team. The run applied completely or not at all, so lynox took everything back. ')).toBe(true);
    expect(out.pushes.map((p) => [p.body, p.audience])).toEqual([
      ['Bulk runs turned off by the lynox team. If they should work here again, write to support@lynox.ai.', 'owner'],
    ]);
  });

  it('an ATOMIC undo stopped by the team restores what it took back, and says so in its own sentence', async () => {
    const { runId } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer, state } = memory({ k000: 'v0', k001: 'v1', k002: 'v2' });
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    expect(ledger.getRunForApply(undo.status.id)!.atomic).toBeTruthy();
    // The team's off reaches the undo after its first take-back, between two targets.
    let writes = 0;
    const stopping: TargetWriter = {
      read: (k, f) => writer.read(k, f),
      async write(k, after, ...rest) {
        const r = await writer.write(k, after, ...rest);
        if (++writes === 1) ledger.requestStop(undo.status.id);
        return r;
      },
    };
    const out = await runBulkEffect(undo.status.id, 'bulk_undo', { ...effectDeps(stopping), stopCause: 'operator' });
    expect(out.status).toBe('stopped');
    expect(out.summary.startsWith('Bulk runs turned off by the lynox team. The undo applied completely or not at all, so nothing is changed. ')).toBe(true);
    const s = ledger.getStatus(undo.status.id)!;
    expect([s.phase, s.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicOffRolledBack]);
    // What the run wrote is there again: the undo took back nothing in the end.
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2']);
    // In German too.
    expect(BULK_NOTICES.de.atomicEnded('operator', true, true)).toBe('Massenläufe vom lynox-Team ausgeschaltet. Die Rücknahme galt nur ganz oder gar nicht, darum ist nichts geändert.');
  });

  it('tells the owner once per turning off: two runs and further ticks make one push; on again and off again, one more', async () => {
    const triggers = new TriggerStore(engineDb);
    const records: Array<[string, string, string]> = [];
    const recordTaskRun = vi.fn((id: string, result: string, status: string) => {
      records.push([id, result, status]);
      triggers.updateFields(id, { status: status === 'success' ? 'completed' : status === 'stopped' ? 'stopped' : 'failed', nextRunAt: null });
    });
    let on = false;
    const engine = {
      getTaskManager: () => ({ getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
        claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers), recordTaskRun }),
      getToolContext: () => ({ containment: null }),
      getBulkLedger: () => (on ? ledger : null),
      getBulkLedgerSwitchedOff: () => (on ? null : ledger),
      bulkOffByOperator: () => !on,
      getDataStore: () => store,
      getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
      getUserConfig: () => ({}),
      getEngineDb: () => null,
      getMandateEnds: () => null,
    } as unknown as Engine;
    const approved = (): string => {
      const { runId } = recordMemoryRun(2);
      approve(runId);
      return runId;
    };
    const { writer } = memory({ k000: 'v0', k001: 'v1' });
    const mod = await import('./bulk-apply.js');
    const spy = vi.spyOn(mod, 'bulkWriterFor').mockReturnValue(writer);
    const pushes: Array<{ body: string; audience?: string }> = [];
    try {
      const loop = new WorkerLoop(engine, { hasChannels: () => true, notify: vi.fn(async (m: { body: string; audience?: string }) => { pushes.push(m); return []; }) } as unknown as NotificationRouter, 60_000);
      const tickUntil = async (n: number): Promise<void> => {
        await loop.tick();
        await vi.waitFor(() => expect(records.length).toBe(n), { timeout: 10_000 });
        await sleep(0);
      };
      const first = [approved(), approved()];
      await tickUntil(2);
      // Each run keeps its own result.
      expect(records.map((r) => r[1])).toEqual(['Bulk runs turned off by the lynox team. 0 applied, of 2 targets.', 'Bulk runs turned off by the lynox team. 0 applied, of 2 targets.']);
      for (const id of first) expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.bulkRunsOff);
      // A further tick with nothing due, and one that halts a third run: still the one push.
      await loop.tick();
      approved();
      await tickUntil(3);
      expect(pushes.map((p) => [p.body, p.audience])).toEqual([
        ['Bulk runs turned off by the lynox team. If they should work here again, write to support@lynox.ai.', 'owner'],
      ]);
      // On again: a run is written. Off again: the next halt tells the owner again, once.
      on = true;
      approved();
      await tickUntil(4);
      expect(records[3]![2]).toBe('success');
      on = false;
      approved();
      approved();
      await tickUntil(6);
      // The written run's own push between them is its success, not the team's off.
      const offPushes = pushes.filter((p) => p.body === 'Bulk runs turned off by the lynox team. If they should work here again, write to support@lynox.ai.');
      expect(offPushes.map((p) => p.audience)).toEqual(['owner', 'owner']);
      // The written run's success: the owner's push, and every grant's fixed sentence of it.
      expect(pushes.filter((p) => p.audience === 'owner')).toHaveLength(3);
      expect(pushes).toHaveLength(4);
    } finally {
      spy.mockRestore();
    }
  });

  it('a run the owner stopped before the tick stays the owner\'s stop when the lynox team turned bulk runs off: no team reason, no push', async () => {
    const stopped = await tickWhileOff(4, { byOperator: true, ownerStopped: true });
    expect(ledger.getStatus(stopped.runId)!.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
    expect(stopped.records.map((r) => r[2])).toEqual(['stopped']);
    expect(stopped.pushes).toEqual([]);
    expect(stopped.writes.size).toBe(0);
    // Control: the same tick without the owner's mark is the team's off, and the owner is told.
    const off = await tickWhileOff(4, { byOperator: true });
    expect(ledger.getStatus(off.runId)!.haltReason).toBe(BULK_HALT_REASONS.bulkRunsOff);
    expect(off.pushes.map((p) => p.audience)).toEqual(['owner']);
  });

  it('a mark the tick set itself is the lynox team\'s, although the mark is there when the cause is read: the team\'s reason and the owner\'s push', async () => {
    // Every read of the mark finds it, as one does after this tick set it: only the tick's own
    // setting of the mark tells it apart from the owner's.
    const read = vi.spyOn(ledger, 'isStopRequested').mockReturnValue(true);
    try {
      const out = await tickWhileOff(4, { byOperator: true });
      expect(ledger.getStatus(out.runId)!.haltReason).toBe(BULK_HALT_REASONS.bulkRunsOff);
      expect(out.records.map((r) => r[2])).toEqual(['stopped']);
      expect(out.pushes.map((p) => p.audience)).toEqual(['owner']);
    } finally {
      read.mockRestore();
    }
  });

  it('the owner\'s own off (or an engine that cannot say) stays the owner\'s stop: no push', async () => {
    for (const byOperator of [false, undefined]) {
      const out = await tickWhileOff(4, byOperator === undefined ? {} : { byOperator });
      expect(ledger.getStatus(out.runId)!.haltReason, String(byOperator)).toBe(BULK_HALT_REASONS.stoppedByOwner);
      expect(out.pushes, String(byOperator)).toEqual([]);
    }
  });
});

describe('the owner stops a running write — between targets, never inside one', () => {
  it('a stop during the write of target k leaves k written and recorded; k+1 is not written', async () => {
    const out = await stopMidWrite(10, 'k003');
    expect(out.stopAnswer).toEqual({ kind: 'requested', via: 'signal' });
    expect([...out.state.values()]).toEqual(['w0', 'w1', 'w2', 'w3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9']);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.applied, s.failed, s.haltReason]).toEqual(['writing', 4, 0, BULK_HALT_REASONS.stoppedByOwner]);
    // Recorded as the owner's stop — no failure, no retry — and the record names the count.
    expect(out.records).toHaveLength(1);
    expect(out.records[0]![2]).toBe('stopped');
    expect(out.records[0]![1]).toContain('4 applied');
    // Said as a sentence, not the reason the run stores (that stays in the ledger, above).
    expect(out.records[0]![1]).toContain('Stopped manually.');
    expect(out.notified, 'the owner asked; nobody is notified of it').toBe(0);
  });

  it('after the stop, an undo takes back exactly the targets written', async () => {
    const out = await stopMidWrite(10, 'k003');
    const undo = ledger.planUndo(out.runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(undo.status.total).toBe(4);
    approve(undo.status.id);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(out.writer))).status).toBe('done');
    expect([...out.state.values()]).toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9']);
  });

  it('a resume after the stop writes the rest, none of them twice', async () => {
    const out = await stopMidWrite(10, 'k003');
    expect(ledger.resume(out.runId, { checksum: ledger.computeChecksum(out.runId)! }).ok).toBe(true);
    expect((await runBulkEffect(out.runId, 'bulk_apply', effectDeps(out.writer))).status).toBe('done');
    expect([...out.state.values()].every((v) => v.startsWith('w'))).toBe(true);
    expect([...out.writes.values()].every((c) => c === 1), JSON.stringify([...out.writes])).toBe(true);
    expect(out.writes.size).toBe(10);
  });

  it('a stopped atomic run rolls back, with a reason that says it was stopped', async () => {
    const out = await stopMidWrite(6, 'k002', { atomic: true });
    expect([...out.state.values()]).toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5']);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicStoppedRolledBack]);
    expect(out.records[0]![2]).toBe('stopped');
    expect(out.records[0]![1]).toContain('stopped and rolled back');
  });

  it('a stop on the last target this loop can write is not lost to the pending re-arm', async () => {
    // The rest is held by another loop: the loop ends `pending`, which re-arms the trigger.
    // Re-armed after a stop, the next tick would write on behind the owner's 202.
    // The held target comes FIRST, so the stop lands on the loop's last pass: no check
    // between targets is left to read it, and the loop ends on the pending branch.
    const out = await stopMidWrite(2, 'k001', { heldElsewhere: 0 });
    expect(out.stopAnswer).toEqual({ kind: 'requested', via: 'signal' });
    const s = ledger.getStatus(out.runId)!;
    expect([s.applied, s.haltReason]).toEqual([1, BULK_HALT_REASONS.stoppedByOwner]);
    expect(out.records[0]![2]).toBe('stopped');
    const t = new TriggerStore(engineDb).getById(`bulk-${out.runId}`)!;
    expect([t.status, t.next_run_at ?? null], 'nothing re-armed').toEqual(['stopped', null]);
  });

  it('a stopped ATOMIC run on its pending branch rolls back, not left half written', async () => {
    const out = await stopMidWrite(3, 'k002', { atomic: true, heldElsewhere: 0 });
    expect([out.state.get('k001'), out.state.get('k002')]).toEqual(['v1', 'v2']);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicStoppedRolledBack]);
    expect(out.records[0]![2]).toBe('stopped');
  });

  it('a shutdown during a write is not the owner\'s stop: the run writes on', async () => {
    const out = await stopMidWrite(6, 'k002', { shutdown: true });
    expect([...out.state.values()].every((v) => v.startsWith('w'))).toBe(true);
    const s = ledger.getStatus(out.runId)!;
    expect([s.phase, s.haltReason]).toEqual(['done', null]);
    expect(out.records[0]![2]).toBe('success');
  });
});

/** A run trail that counts its rows: the audit row before a call and the row after it. */
function countingTrail(): { trail: BulkRunTrail; begun: () => number; ended: () => Array<Parameters<BulkRunTrail['end']>> } {
  let begun = 0;
  const ended: Array<Parameters<BulkRunTrail['end']>> = [];
  return {
    trail: { begin: () => { begun++; }, end: (...a) => { ended.push(a); } },
    begun: () => begun,
    ended: () => ended,
  };
}

describe('a run stopped before its call sends anything writes no audit row', () => {
  it('a non-atomic run stopped in the ledger before its first target writes no row before or after, is halted as stopped and sends nothing', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    expect(ledger.requestStop(runId)).toBe(true);
    const { writer: inner, state } = memory(initial);
    const { writer, writes } = counting(inner);
    const t = countingTrail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => t.trail });
    expect([t.begun(), t.ended().length], 'no row before, no row after').toEqual([0, 0]);
    expect(out.status).toBe('stopped');
    expect(out.summary).toContain('Stopped manually.');
    const s = ledger.getStatus(runId)!;
    expect([s.applied, s.haltReason]).toEqual([0, BULK_HALT_REASONS.stoppedByOwner]);
    expect(writes.size, 'nothing sent').toBe(0);
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
  });

  it('a run whose stop the ledger refused to mark writes no row before or after, is halted as stopped and sends nothing', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    const { writer: inner, state } = memory(initial);
    const { writer, writes } = counting(inner);
    const t = countingTrail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => t.trail, stopMarkFailed: () => true });
    expect([t.begun(), t.ended().length], 'no row before, no row after').toEqual([0, 0]);
    expect(out.status).toBe('stopped');
    expect(ledger.isStopRequested(runId), 'the stop came by the signal, not the mark').toBe(false);
    const s = ledger.getStatus(runId)!;
    expect([s.applied, s.haltReason]).toEqual([0, BULK_HALT_REASONS.stoppedByOwner]);
    expect(writes.size, 'nothing sent').toBe(0);
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
  });

  it('a stopped ATOMIC run with recorded writes writes its row before and after, and rolls back', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    // Another loop holds the first target: the first call writes the other two and ends pending.
    expect(ledger.claimTarget(runId, 0)).toBe(true);
    const { writer: inner, state } = memory(initial);
    const { writer } = counting(inner);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('pending');
    expect([state.get('k001'), state.get('k002')]).toEqual(['w1', 'w2']);
    expect(ledger.requestStop(runId)).toBe(true);
    const t = countingTrail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => t.trail });
    expect(t.begun(), 'one row before').toBe(1);
    expect(t.ended().map((e) => e[0]), 'one row after, stopped').toEqual(['stopped']);
    expect(out.status).toBe('stopped');
    expect([state.get('k001'), state.get('k002')], 'rolled back').toEqual(['v1', 'v2']);
    const s = ledger.getStatus(runId)!;
    expect([s.phase, s.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicStoppedRolledBack]);
  });

  it('a run already writing, its last call ended pending, then stopped: writes its row before and after with the stop, and sends nothing more', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    // Another loop holds the first target: the first call writes the other two and ends pending.
    expect(ledger.claimTarget(runId, 0)).toBe(true);
    const { writer: inner, state } = memory(initial);
    const { writer, writes } = counting(inner);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('pending');
    expect(ledger.getStatus(runId)!.phase).toBe('writing');
    const sends = (): number => [...writes.values()].reduce((a, b) => a + b, 0);
    const sentBefore = sends();
    expect(ledger.requestStop(runId)).toBe(true);
    const t = countingTrail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => t.trail });
    expect(t.begun(), 'one row before').toBe(1);
    expect(t.ended().map((e) => e[0]), 'one row after, stopped').toEqual(['stopped']);
    expect(out.status).toBe('stopped');
    expect(sends(), 'nothing more sent').toBe(sentBefore);
    expect(state.get('k000')).toBe('v0');
    const s = ledger.getStatus(runId)!;
    expect([s.phase, s.haltReason]).toEqual(['writing', BULK_HALT_REASONS.stoppedByOwner]);
  });

  it('a run without a stop writes its row before and after, and writes every target', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    const { writer: inner, state } = memory(initial);
    const { writer } = counting(inner);
    const t = countingTrail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => t.trail });
    expect(t.begun(), 'one row before').toBe(1);
    expect(t.ended().map((e) => `${e[0]} ${String(e[1])}`), 'one row after, done, four written').toEqual(['done 4']);
    expect(out.status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2', 'w3']);
  });
});

describe('halt thresholds', () => {
  it('halts after three failures in a row', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const { writer } = memory(initial, new Set(['k010', 'k011', 'k012']));
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status).toBe('halted');
    // A failure halt is not a planned one: it stays a failure for the owner.
    expect(out.planned).toBeUndefined();
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.applied, s.failed, s.phase]).toEqual([BULK_HALT_REASONS.consecutiveFailures, 10, 3, 'writing']);
    expect(out.summary).not.toContain(MARK);
  });

  it('counts the targets failed now: after a resume and a second pass the counts never add up past the run', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const fail = new Set(['k005', 'k015', 'k025', 'k035', 'k045', 'k055', 'k065']);
    const { writer } = memory(initial, fail);
    const halted = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(halted.status).toBe('halted');
    expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.failureRate, failed: 6 });
    expect(halted.summary).toContain('6 failed,');
    // What the resume button shows: six failed so far; five may fail in the next pass and the
    // sixth halts it; the fifty not written are what it tries.
    expect(ledger.getStatus(runId)).toMatchObject({ applied: 50, failedOnce: 6, failureLimit: 5, resumeOpen: 50, resumeTries: 50 });
    // The six now write; three later targets fail. Three of 100 is under 5 % for this pass —
    // the halt counts per pass — so the run finishes.
    fail.clear();
    for (const k of ['k070', 'k080', 'k090']) fail.add(k);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    const done = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(done.status).toBe('done');
    const s = ledger.getStatus(runId)!;
    expect([s.phase, s.applied, s.conflicts, s.failed]).toEqual(['done', 97, 0, 3]);
    // Over both passes: the six of the first, written since, and the three of the second.
    expect(s.failedOnce).toBe(9);
    expect(s.applied + s.conflicts + s.failed).toBeLessThanOrEqual(s.total);
    // The notice after the run and what the model reads say the same count.
    expect(done.summary).toContain('97 applied, 3 failed, of');
    expect(await bulkStatusTool.handler({ run_id: runId }, agent())).toContain('Applied 97, failed 3, conflicts 0, undone 0.');
  });

  it('a written target is not counted failed, whatever a loop that lost its claim recorded on it', async () => {
    const { runId, initial } = recordMemoryRun(10);
    approve(runId);
    const { writer } = memory(initial, new Set());
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    // A loop records no failure on a written target now (its records are fenced on the claim and
    // on `applied_at IS NULL`), but a row from before that fence can still carry one.
    engineDb.getDb().prepare("UPDATE bulk_targets SET error = 'write_failed' WHERE run_id = ? AND seq = 0").run(runId);
    expect(ledger.getStatus(runId)).toMatchObject({ applied: 10, failed: 0 });
  });

  it('halts once more than 5 % failed, scattered', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const fail = new Set(['k005', 'k015', 'k025', 'k035', 'k045', 'k055', 'k065']);
    const { writer } = memory(initial, fail);
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status).toBe('halted');
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.failed]).toEqual([BULK_HALT_REASONS.failureRate, 6]);
  });

  it('under the thresholds the run finishes with its failures counted', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const { writer } = memory(initial, new Set(['k050']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    expect([ledger.getStatus(runId)!.applied, ledger.getStatus(runId)!.failed]).toEqual([99, 1]);
  });

  it('a conflict breaks a run of failures', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const { writer } = memory({ ...initial, k011: 'someone else' }, new Set(['k010', 'k012', 'k013']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.failed, s.conflicts, s.applied]).toEqual([null, 3, 1, 96]);
    expect(s.failedOnce, 'a conflict is not a failure').toBe(3);
  });

  it('the failure limit the status shows is the one the halt keeps', async () => {
    // 60 × 0.05 is exactly 3: three may fail, the fourth halts.
    expect(bulkFailureLimit(60)).toBe(3);
    const scattered = ['k005', 'k020', 'k035', 'k050'];
    const under = recordMemoryRun(60);
    approve(under.runId);
    const three = await runBulkEffect(under.runId, 'bulk_apply', effectDeps(memory(under.initial, new Set(scattered.slice(0, 3))).writer));
    expect([three.status, ledger.getStatus(under.runId)!.failureLimit, ledger.getStatus(under.runId)!.failed]).toEqual(['done', 3, 3]);
    const over = recordMemoryRun(60);
    approve(over.runId);
    expect((await runBulkEffect(over.runId, 'bulk_apply', effectDeps(memory(over.initial, new Set(scattered)).writer))).status).toBe('halted');
    const s = ledger.getStatus(over.runId)!;
    expect([s.haltReason, s.failed]).toEqual([BULK_HALT_REASONS.failureRate, s.failureLimit + 1]);
    // 30 × 0.05 is 1.5: one may fail, the second halts — rounded, the status would say two.
    const half = recordMemoryRun(30);
    approve(half.runId);
    await runBulkEffect(half.runId, 'bulk_apply', effectDeps(memory(half.initial, new Set(['k005', 'k020'])).writer));
    expect(ledger.getStatus(half.runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.failureRate, failed: 2, failureLimit: 1 });
  });

  it('a run approved before failures were recorded per target has no total', async () => {
    const { runId, initial } = recordMemoryRun(20);
    approve(runId);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial, new Set(['k004'])).writer))).status).toBe('done');
    expect(ledger.getStatus(runId)!.failedOnce).toBe(1);
    // As the migration leaves an approved run: unknown on its targets.
    engineDb.getDb().prepare('UPDATE bulk_targets SET failed_once = NULL WHERE run_id = ? AND seq = 4').run(runId);
    expect(ledger.getStatus(runId)!.failedOnce).toBeNull();
    // One failure recorded now does not make the earlier passes known.
    // k004 is still to write, so the record lands.
    ledger.recordFailed(runId, 4, 'write_failed');
    expect(engineDb.getDb().prepare('SELECT failed_once AS f FROM bulk_targets WHERE run_id = ? AND seq = 4').get(runId)).toEqual({ f: null });
    expect(ledger.getStatus(runId)!.failedOnce).toBeNull();
  });

  it('resume arms the trigger again, after a halt ended it', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const { writer } = memory(initial, new Set(['k010', 'k011', 'k012']));
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const triggers = new TriggerStore(engineDb);
    // What the worker's run record does to a one-shot trigger that failed.
    triggers.updateFields(`bulk-${runId}`, { status: 'failed', nextRunAt: null });
    expect(triggers.getDue()).toEqual([]);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    expect(triggers.getDue().map((t) => [t.id, t.effect])).toEqual([[`bulk-${runId}`, 'bulk_apply']]);
  });

  it('resume retries failed targets', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const fail = new Set(['k010', 'k011', 'k012']);
    const { writer, state } = memory(initial, fail);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    fail.clear();
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    expect([...state.values()].every((v) => v.startsWith('w'))).toBe(true);
  });
});

describe('undo — a second approval, its own run (§7 d)', () => {
  it('after a full run restores every changed file and removes every created one', async () => {
    const rows = seedFiles();
    const runId = await planFiles(rows);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    // A run that is done, not undone, names no undo.
    expect(ledger.undoneBy(runId)).toBeNull();

    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect([undo.status.kind, undo.status.sourceRunId, undo.status.phase]).toEqual(['undo', runId, 'previewed']);
    expect(undo.status.changes).toMatchObject({ update: 140, delete: 70 });
    // Planning an undo writes nothing; it needs its own approval.
    expect(readFileSync(join(ws, 'pages/p000.md'), 'utf-8')).toBe('new 0\n');
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(workspaceWriter()))).status).toBe('refused');
    approve(undo.status.id);
    expect(new TriggerStore(engineDb).getById(`bulk-${undo.status.id}`)?.effect).toBe('bulk_undo');
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(workspaceWriter()))).status).toBe('done');

    for (let i = 0; i < 210; i++) {
      const p = join(ws, `pages/p${String(i).padStart(3, '0')}.md`);
      if (i < 140) expect(readFileSync(p, 'utf-8')).toBe(`old ${String(i)}\n${MARK}\n`);
      else expect(existsSync(p)).toBe(false);
    }
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    expect(ledger.getStatus(runId)!.undone).toBe(210);
    // The owner's page names the undo and when its last target was taken back;
    // the undo itself is not undone, so it names none.
    const lastUndone = (engineDb.getDb().prepare('SELECT MAX(undone_at) AS at FROM bulk_targets WHERE run_id = ?').get(runId) as { at: string }).at;
    expect(ledger.undoneBy(runId)).toEqual({ runId: undo.status.id, at: lastUndone });
    expect(ledger.undoneBy(undo.status.id)).toBeNull();
    // Nothing left to take back.
    expect(ledger.planUndo(runId)).toEqual({ ok: false, reason: 'not_undoable' });
  });

  it('names the undo that finished, not a second one planned beside it, and when it took the last target back', async () => {
    const runId = await planFiles(seedFiles());
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    const first = ledger.planUndo(runId);
    if (!first.ok) throw new Error(first.reason);
    // A previewed undo holds nothing, so a second one can be planned beside it; it never runs.
    const second = ledger.planUndo(runId);
    if (!second.ok) throw new Error(second.reason);
    approve(first.status.id);
    const t0 = new Date().toISOString();
    expect((await runBulkEffect(first.status.id, 'bulk_undo', effectDeps(workspaceWriter()))).status).toBe('done');
    const t1 = new Date().toISOString();
    expect(ledger.getStatus(second.status.id)!.phase).toBe('previewed');
    const by = ledger.undoneBy(runId)!;
    expect(by.runId).toBe(first.status.id);
    // The time lies inside the undo's own run.
    expect(by.at >= t0 && by.at <= t1).toBe(true);
  });

  it('after a halt at 80 % takes back exactly the applied targets', async () => {
    const { runId, initial } = recordMemoryRun(10);
    approve(runId, { maxTargets: 8 });
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'v8', 'v9']);

    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(undo.status.total).toBe(8);
    approve(undo.status.id);
    const order: string[] = [];
    const tracking: TargetWriter = { read: (k) => writer.read(k), write: async (k, a) => { order.push(k); return writer.write(k, a); } };
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(tracking))).status).toBe('done');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9']);
    // Reverse order (§3.5).
    expect(order).toEqual(['k007', 'k006', 'k005', 'k004', 'k003', 'k002', 'k001', 'k000']);
  });

  it('refuses to plan an undo of a run still writing', async () => {
    const { runId } = recordMemoryRun(3);
    approve(runId);
    expect(ledger.planUndo(runId)).toEqual({ ok: false, reason: 'not_undoable' });
  });

  it('an undo of the undo re-applies the run', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 3 });
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2']);
    // The run's writes stand again: it reads done, none of its targets is taken back, and no
    // undo is named for it. The first undo is the one taken back now.
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', undone: 0 });
    const left = engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND undone_at IS NOT NULL').get(runId) as { n: number };
    expect(left.n).toBe(0);
    expect(ledger.undoneBy(runId)).toBeNull();
    expect(ledger.getStatus(undo.status.id)!.phase).toBe('undone');
    expect(ledger.undoneBy(undo.status.id)!.runId).toBe(redo.status.id);
    // Done again, so it can be taken back again: that undo covers all three, is planned after the
    // values were written back, and so is approved and takes them back.
    const again = ledger.planUndo(runId);
    if (!again.ok) throw new Error(again.reason);
    expect(again.status.total).toBe(3);
    approve(again.status.id);
    expect((await runBulkEffect(again.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2']);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 3 });
  });

  it('an undo of the undo that writes nothing back leaves the run undone', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    // Someone else changed every target since: each is a conflict, none is written back.
    for (const k of state.keys()) state.set(k, 'someone else');
    await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer));
    expect(ledger.getStatus(redo.status.id)!.conflicts).toBe(3);
    expect(ledger.getStatus(undo.status.id)!.phase).toBe('done');
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 3 });
  });

  it('an undo of the undo of a run halted at its maximum puts it back halted where it stopped', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId, { maxTargets: 2 });
    const { writer, state } = memory(initial);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('halted');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'v2', 'v3']);
    // Its two writes stand again, and it is back in the phase the undo took it from: halted at its
    // maximum, so the owner can resume it for the two it never wrote.
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'writing', haltReason: BULK_HALT_REASONS.maxTargets, undone: 0 });
    const kept = engineDb.getDb().prepare('SELECT phase_before_undo AS p FROM bulk_runs WHERE id = ?').get(runId) as { p: string | null };
    expect(kept.p).toBeNull();
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 4 }).ok).toBe(true);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2', 'w3']);
  });

  /** A run taken back before v79 kept no phase: as an older engine left it. */
  const forgetPhase = (runId: string): void => {
    engineDb.getDb().prepare('UPDATE bulk_runs SET phase_before_undo = NULL WHERE id = ?').run(runId);
  };

  it('an undo of the undo of a run taken back before its phase was kept puts a finished run back done', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    forgetPhase(runId);
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2']);
    // No halt reason: it stood done, the only phase a run without one is taken back from.
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', haltReason: null, undone: 0 });
  });

  it('refuses an undo of the undo of a halted run taken back before its phase was kept, at plan and at approval', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId, { maxTargets: 2 });
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    // One planned while the phase was still kept, then the run is as an older engine left it.
    const early = ledger.planUndo(undo.status.id);
    if (!early.ok) throw new Error(early.reason);
    forgetPhase(runId);
    expect(ledger.planUndo(undo.status.id)).toEqual({ ok: false, reason: 'phase_not_kept' });
    expect(ledger.approve(early.status.id, { checksum: ledger.computeChecksum(early.status.id)! })).toEqual({ ok: false, reason: 'phase_not_kept' });
    // Nothing was written, and the run still reads taken back.
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 2 });
    // The run itself reads taken back, so it has nothing left to undo.
    expect(ledger.planUndo(runId)).toEqual({ ok: false, reason: 'not_undoable' });
  });

  it('refuses to resume an undo of the undo that halted before the run lost its phase', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId, { maxTargets: 2 });
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id, { maxTargets: 1 });
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    // Halted before v79, the run stood as an undo left it: taken back, no phase kept. Since then
    // the write of the undo of the undo puts the run back at once (its value stands again on one
    // target), so the state is set here as such an older halt left it.
    forgetPhase(runId);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'undone' WHERE id = ?`).run(runId);
    expect(ledger.resume(redo.status.id, { checksum: ledger.computeChecksum(redo.status.id)!, maxTargets: 2 })).toEqual({ ok: false, reason: 'phase_not_kept' });
    // The one it wrote stays, as a halt leaves it; the other is not written.
    expect([...state.values()].filter((v) => v.startsWith('w'))).toHaveLength(1);
  });

  it('says why such an undo is refused, word for word', () => {
    expect(BULK_PHASE_NOT_KEPT).toBe('This run was undone before lynox kept the phase a run had before its undo, so it cannot be reapplied. Nothing was written. To write its values again, plan a new bulk run with the same targets and values; it needs its own approval.');
  });

  it('an undo of the undo of the undo takes the run back again', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const chain = [runId];
    for (let i = 0; i < 3; i++) {
      const u = ledger.planUndo(chain[i]!);
      if (!u.ok) throw new Error(u.reason);
      approve(u.status.id);
      expect((await runBulkEffect(u.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
      chain.push(u.status.id);
    }
    const [, u1, u2, u3] = chain as [string, string, string, string];
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2']);
    // The values alternate down the chain, and so does what each run reads.
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 3 });
    expect(ledger.getStatus(u1)).toMatchObject({ phase: 'done', undone: 0 });
    expect(ledger.getStatus(u2)).toMatchObject({ phase: 'undone', undone: 3 });
    expect(ledger.getStatus(u3)).toMatchObject({ phase: 'done', undone: 0 });
    // The undo that took the run back is the first one, in force again.
    expect(ledger.undoneBy(runId)!.runId).toBe(u1);
  });

  it('an undo whose chain loops back on itself still writes and finishes', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    // No run of the product links like this: the run now names the undo of its undo as its
    // source, target by target, so every walk up the chain comes back to where it started.
    const db = engineDb.getDb();
    db.prepare('UPDATE bulk_runs SET source_run_id = ? WHERE id = ?').run(redo.status.id, runId);
    db.prepare('UPDATE bulk_targets SET source_seq = seq WHERE run_id = ?').run(runId);
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['w0', 'w1', 'w2']);
    expect(ledger.getStatus(redo.status.id)!.phase).toBe('done');
  });

  // On the loop the walk up meets each target at several distances; the nearest decides. The
  // undo's targets (one link up) are taken back, the run's (two) stand again, and the undo of the
  // undo's own (three) read taken back although they stand: only broken data links like this.
  it('an undo whose chain loops back on itself marks each run of the loop by its nearest distance', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    const db = engineDb.getDb();
    db.prepare('UPDATE bulk_runs SET source_run_id = ? WHERE id = ?').run(redo.status.id, runId);
    db.prepare('UPDATE bulk_targets SET source_seq = seq WHERE run_id = ?').run(runId);
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    const marks = (id: string): number[] => (db.prepare('SELECT undone_at IS NOT NULL AS u FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { u: number }[]).map((r) => r.u);
    expect(marks(runId)).toEqual([0, 0, 0]);
    expect(marks(undo.status.id)).toEqual([1, 1, 1]);
    expect(marks(redo.status.id)).toEqual([1, 1, 1]);
    expect([ledger.getStatus(runId)!.phase, ledger.getStatus(undo.status.id)!.phase]).toEqual(['done', 'undone']);
  });

  /** A run and three undos in a row, the last one approved but not started. */
  const chainOfUndos = async (opts: { atomic?: boolean } = {}): Promise<{ runId: string; u1: string; u2: string; u3: string; writer: TargetWriter; state: Map<string, string> }> => {
    const { runId, initial } = recordMemoryRun(3, opts);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const ids = [runId];
    for (let i = 0; i < 3; i++) {
      const u = ledger.planUndo(ids[i]!);
      if (!u.ok) throw new Error(u.reason);
      ids.push(u.status.id);
      if (i < 2) {
        approve(u.status.id);
        expect((await runBulkEffect(u.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
      }
    }
    const [, u1, u2, u3] = ids as [string, string, string, string];
    return { runId, u1, u2, u3, writer, state };
  };
  /** Each run reads taken back exactly when none of its targets stands. */
  const phaseMatchesTargets = (id: string): void => {
    const s = ledger.getStatus(id)!;
    expect({ id, undone: s.phase === 'undone' }).toEqual({ id, undone: s.undone === s.total });
  };

  // An undo halted part way: the targets it wrote flipped those up the chain, and the runs there
  // read as those targets stand now, not as they stood before it started or only at its end.
  it('an undo that halts part way down a chain leaves each run above its source in the phase its targets give', async () => {
    const { runId, u1, u2, u3, state } = await chainOfUndos();
    const { writer } = memory(Object.fromEntries(state));
    approve(u3, { maxTargets: 1 });
    expect((await runBulkEffect(u3, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    // One link up from the source: the undo that took the run back has one target standing again.
    expect(ledger.getStatus(u1)).toMatchObject({ phase: 'done', undone: 2 });
    // Two links up: the run has one target taken back again, two of its writes still stand.
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', undone: 1 });
    phaseMatchesTargets(u1);
    phaseMatchesTargets(runId);
    // The source keeps its phase while the undo is on its way: two of its targets still stand.
    expect(ledger.getStatus(u2)).toMatchObject({ phase: 'done', undone: 1 });
  });

  // The halt can come before the loop records the write it already sent: the write recorded after
  // the halt still sets the runs above, with no second halt or end to settle them.
  it('an undo of the undo whose write is recorded after its halt reads the run done again', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    let halted = false;
    const haltFirst: TargetWriter = {
      read: (k, f) => writer.read(k, f),
      write: async (k, a, ...rest) => {
        if (!halted) { halted = true; ledger.halt(redo.status.id, BULK_HALT_REASONS.unavailable); }
        return writer.write(k, a, ...rest);
      },
    };
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(haltFirst))).status).toBe('halted');
    expect(ledger.getStatus(redo.status.id)).toMatchObject({ phase: 'writing', applied: 1 });
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', undone: 2 });
  });

  // An older engine recorded the writes of an undo of the undo without setting the runs above,
  // and the loop died before its end: the end, with nothing left to write, sets them.
  it('an undo of the undo that ends after an older engine recorded its writes sets the run above by its targets', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    // As the older engine left it: every write recorded, the run still taken back, the undo of
    // the undo still writing and its source not yet closed.
    const db = engineDb.getDb();
    db.prepare(`UPDATE bulk_runs SET phase_before_undo = phase, phase = 'undone' WHERE id = ?`).run(runId);
    db.prepare(`UPDATE bulk_runs SET phase = 'writing' WHERE id = ?`).run(redo.status.id);
    db.prepare(`UPDATE bulk_runs SET phase = phase_before_undo, phase_before_undo = NULL WHERE id = ?`).run(undo.status.id);
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    expect(ledger.finish({ id: redo.status.id, kind: 'undo', sourceRunId: undo.status.id })).toBe(true);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', undone: 0 });
    expect(ledger.getStatus(undo.status.id)).toMatchObject({ phase: 'undone', undone: 3 });
  });

  // A rollback of an atomic undo of the undo takes its writes back, and the run above reads taken
  // back again — unless the rollback leaves a write of it standing, then the run is not.
  it.each([
    ['takes every write back', false, 'undone', 3],
    ['leaves one write standing', true, 'done', 2],
  ] as const)('an atomic undo of the undo whose rollback %s leaves the run in the phase its targets give', async (_, stuck, phase, undone) => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    // The first write lands, the second is refused, and the rollback of the first fails when `stuck`.
    let refused = false;
    const refusing: TargetWriter = {
      read: (k, f) => writer.read(k, f),
      write: async (k, a, ...rest) => {
        if (k === 'k001' && !refused) { refused = true; throw new Error('refused'); }
        if (refused && stuck && k === 'k000') throw new Error('stuck');
        return writer.write(k, a, ...rest);
      },
    };
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(refusing))).status).toBe('aborted');
    expect(state.get('k000')).toBe(stuck ? 'w0' : 'v0');
    expect(ledger.getStatus(runId)).toMatchObject({ phase, undone });
    phaseMatchesTargets(runId);
  });

  // A loop that lost its lease mid-rollback records nothing: the target stays written, and the run
  // above keeps the phase that write gave it. The loop that holds the run records the rollback.
  it('a rollback recorded without the run lease leaves the run above as the write left it', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    const { writer } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id, { maxTargets: 1 });
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', undone: 2 });
    const { seq } = engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? AND applied_at IS NOT NULL').get(redo.status.id) as { seq: number };
    const run = { id: redo.status.id, kind: 'undo' as const, sourceRunId: undo.status.id };
    expect(ledger.recordRolledBack(run, seq, Date.now(), { triggerId: 'gone', holder: 'gone' })).toBe('lease');
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', undone: 2 });
    expect(ledger.recordRolledBack(run, seq)).toBe(true);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 3 });
  });

  // A failed write the rollback settles: it finds the target as before the run and marks it
  // settled. The preview says so (undone, not applied), and the page reads the row as standing
  // before the run instead of open.
  it('an atomic local run settles its failed write in the rollback, and the preview says the target is undone, not applied', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial, new Set(['k001']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2']);
    expect(ledger.getPreview(runId).find((t) => t.key === 'k001')).toMatchObject({ error: 'write_failed', undone: true, applied: false });
    expect(ledger.getStatus(runId)!.heads).toMatchObject({ settled: 1, takenBack: 1 });
  });

  /** A writer whose write to `k001` lands and then throws, and every write after it too, the
   *  rollback's included; with `lands` false a write back (the second to a key) throws without
   *  landing. */
  const throwsAfter = (initial: Record<string, string>, lands: boolean): { writer: TargetWriter; state: Map<string, string>; reads: Map<string, number> } => {
    const { writer, state } = memory(initial);
    let failing = false;
    const sent = new Set<string>();
    const reads = new Map<string, number>();
    return {
      state,
      reads,
      writer: {
        read: (k, f) => { reads.set(k, (reads.get(k) ?? 0) + 1); return writer.read(k, f); },
        write: async (k, a, ...rest) => {
          const back = sent.has(k);
          sent.add(k);
          if (k === 'k001') failing = true;
          if (!failing) return writer.write(k, a, ...rest);
          if (!back || lands) await writer.write(k, a, ...rest);
          throw new Error('answered with an error');
        },
      },
    };
  };

  // The write lands and the writer throws, forwards and on the way back: the rollback reads the
  // target again, finds its value from before the run, and books it taken back.
  it('an atomic local run whose writes back land and throw reads each target again and rolls back complete', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer, state, reads } = throwsAfter(initial, true);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2']);
    // Each target the rollback wrote back is read three times: forwards, before its write back,
    // and again after that write threw.
    expect(Object.fromEntries(reads)).toEqual({ k000: 3, k001: 3 });
    expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.atomicRolledBack, undone: 1 });
    const preview = ledger.getPreview(runId);
    expect(preview.find((t) => t.key === 'k000')).toMatchObject({ undone: true });
    expect(preview.find((t) => t.key === 'k001')).toMatchObject({ error: 'write_failed', applied: false, undone: true });
    expect(ledger.getStatus(runId)!.heads).toMatchObject({ settled: 1, takenBack: 1 });
  });

  // The writes back throw without landing: the targets still hold the run's values, and the
  // rollback says so instead of booking them taken back.
  it('an atomic local run whose writes back throw without landing leaves its targets to check by hand', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer, state } = throwsAfter(initial, false);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['w0', 'w1', 'v2']);
    expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.atomicRollbackIncomplete, undone: 0 });
    const preview = ledger.getPreview(runId);
    expect(preview.find((t) => t.key === 'k000')).toMatchObject({ written: true, undone: false });
    expect(preview.find((t) => t.key === 'k001')).toMatchObject({ error: 'write_failed', undone: false });
  });

  // The chain walks are bounded at 64 links (flipChain and finish alike): the last undo of a
  // chain of 66 runs reaches the run 64 links above it and not the one 65 above.
  it('an undo at the end of a chain of 66 runs sets the run 64 links up and leaves the one 65 up', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const chain = [runId];
    for (let i = 0; i < 65; i++) {
      // Before the last undo the run's target is marked taken back (nothing of it stands): a walk
      // that reached 65 links would take the run back; one bounded at 64 leaves it done.
      if (i === 64) engineDb.getDb().prepare(`UPDATE bulk_targets SET undone_at = '2026-11-29T00:00:00.000Z' WHERE run_id = ?`).run(runId);
      const u = ledger.planUndo(chain.at(-1)!);
      if (!u.ok) throw new Error(`${String(i)}: ${u.reason}`);
      approve(u.status.id);
      expect((await runBulkEffect(u.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
      chain.push(u.status.id);
    }
    // 65 undos: an odd number, so the run's value is taken back.
    expect(state.get('k000')).toBe('v0');
    const undone = (id: string): number => (engineDb.getDb().prepare('SELECT undone_at IS NOT NULL AS u FROM bulk_targets WHERE run_id = ?').get(id) as { u: number }).u;
    // 64 links up from the last undo (index 65) is index 1, an undo: an even distance, its write
    // stands again, so it reads done and its target is not marked taken back.
    expect(ledger.getStatus(chain[1]!)!.phase).toBe('done');
    expect(undone(chain[1]!)).toBe(0);
    // 63 links up, index 2: taken back.
    expect(ledger.getStatus(chain[2]!)!.phase).toBe('undone');
    expect(undone(chain[2]!)).toBe(1);
    // 65 links up is the run itself, past the bound of both walks: its phase and its target's mark
    // are left as they were.
    expect(ledger.getStatus(runId)!.phase).toBe('done');
    expect((engineDb.getDb().prepare('SELECT undone_at AS at FROM bulk_targets WHERE run_id = ?').get(runId) as { at: string }).at).toBe('2026-11-29T00:00:00.000Z');
  }, 60_000);

  it('an atomic undo of the undo that rolls back leaves the run taken back', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    const redo = ledger.planUndo(undo.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    approve(redo.status.id);
    // It writes k002 and k001 back, then meets someone else's value on k000 and rolls back.
    state.set('k000', 'someone else');
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['someone else', 'v1', 'v2']);
    expect(ledger.getStatus(undo.status.id)).toMatchObject({ phase: 'done', undone: 0 });
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'undone', undone: 3 });
  });
});

describe('an undo and the marks for claims without a source', () => {
  it('marks nothing on an undo, which writes back what the run read, and holds no approval for it', async () => {
    const s = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k000', before: { absent: false, value: 'Fasst 1 l.' }, after: 'Fasst 2 l.' }],
    });
    // The run itself marks the volume no read carries.
    expect(ledger.unsourcedCounts(s.id)).toMatchObject({ targets: 1, of: 1 });
    expect(ledger.getPreview(s.id)[0]!.unsourcedCount).toBe(1);
    approve(s.id);
    const { writer } = memory({ k000: 'Fasst 1 l.' });
    expect((await runBulkEffect(s.id, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const undo = ledger.planUndo(s.id);
    if (!undo.ok) throw new Error(undo.reason);
    // The undo writes "1 l" back over "2 l": read, not invented.
    expect(ledger.getPreview(undo.status.id)[0]!.unsourced).toBeUndefined();
    expect(ledger.unsourcedCounts(undo.status.id)).toMatchObject({ targets: 0 });
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
  });
});

describe('a run and an undo of it never write at the same time', () => {
  /** Four targets, halted after two at the approved maximum. */
  async function halfWritten(): Promise<{ runId: string; state: Map<string, string>; writer: TargetWriter }> {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId, { maxTargets: 2 });
    const { writer, state } = memory(initial);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('halted');
    return { runId, state, writer };
  }
  const resumeAll = (runId: string) => ledger.resume(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 4 });
  const approveUndo = (undoId: string) => ledger.approve(undoId, { checksum: ledger.computeChecksum(undoId)! });

  it('a run is not resumed while an undo of it is approved', async () => {
    const { runId } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(approveUndo(undo.status.id).ok).toBe(true);
    expect(resumeAll(runId)).toEqual({ ok: false, reason: 'undo_open' });
    // Refused before anything moved: the run is still halted where it stopped.
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'writing', haltReason: BULK_HALT_REASONS.maxTargets, applied: 2 });
  });

  it('a previewed undo holds nothing: the run resumes, and the undo is then refused while it writes', async () => {
    const { runId } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(resumeAll(runId).ok).toBe(true);
    expect(approveUndo(undo.status.id)).toEqual({ ok: false, reason: 'source_running' });
  });

  it('an undo planned before the run wrote more is refused as stale', async () => {
    const { runId, writer } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(undo.status.total).toBe(2);
    expect(resumeAll(runId).ok).toBe(true);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    expect(approveUndo(undo.status.id)).toEqual({ ok: false, reason: 'undo_stale' });
    expect(ledger.getStatus(runId)!.phase).toBe('done');
    expect(ledger.getStatus(undo.status.id)!.phase).toBe('previewed');
    // A fresh plan covers all four.
    const again = ledger.planUndo(runId);
    if (!again.ok) throw new Error(again.reason);
    expect(again.status.total).toBe(4);
  });

  it('a second undo is refused while the first is approved — planned or approved', async () => {
    const { runId } = await halfWritten();
    const first = ledger.planUndo(runId);
    const second = ledger.planUndo(runId);
    if (!first.ok || !second.ok) throw new Error('plan refused');
    expect(approveUndo(first.status.id).ok).toBe(true);
    expect(ledger.planUndo(runId)).toEqual({ ok: false, reason: 'undo_open' });
    expect(approveUndo(second.status.id)).toEqual({ ok: false, reason: 'undo_open' });
  });

  it('once the undo is done, the run is undone and stays that way', async () => {
    const { runId, state, writer } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(approveUndo(undo.status.id).ok).toBe(true);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
    expect(resumeAll(runId)).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('a halted undo resumes — it does not hold itself', async () => {
    const { runId, writer, state } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, maxTargets: 1 }).ok).toBe(true);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    expect(ledger.resume(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, maxTargets: 2 }).ok).toBe(true);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
  });

  it('an approved undo whose loop never ran resumes — its own approval does not hold it', async () => {
    const { runId } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(approveUndo(undo.status.id).ok).toBe(true);
    expect(ledger.getStatus(undo.status.id)).toMatchObject({ phase: 'approved', haltReason: null });
    expect(ledger.resume(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
  });

  it('a halted undo holds nothing: the run resumes, and the undo then waits for it and is stale after it', async () => {
    const { runId, writer, state } = await halfWritten();
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, maxTargets: 1 }).ok).toBe(true);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    // An undo that may never be resumed must not hold its source.
    expect(resumeAll(runId).ok).toBe(true);
    const resumeUndo = () => ledger.resume(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, maxTargets: 2 });
    expect(resumeUndo()).toEqual({ ok: false, reason: 'source_running' });
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    expect(resumeUndo()).toEqual({ ok: false, reason: 'undo_stale' });
    // k001 was taken back by the halted undo and stays so; the run did not write it again.
    expect([...state.values()]).toEqual(['w0', 'v1', 'w2', 'w3']);
  });

  it('an undo of a run another undo already took back is refused as stale, not told the run still writes', async () => {
    const { runId, writer } = await halfWritten();
    const first = ledger.planUndo(runId);
    const second = ledger.planUndo(runId);
    if (!first.ok || !second.ok) throw new Error('plan refused');
    expect(approveUndo(first.status.id).ok).toBe(true);
    await runBulkEffect(first.status.id, 'bulk_undo', effectDeps(writer));
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    expect(approveUndo(second.status.id)).toEqual({ ok: false, reason: 'undo_stale' });
  });

  it('a halted undo waits for an undo of a sibling undo — the whole family writes one at a time', async () => {
    const { runId, writer, state } = await halfWritten();
    // U takes back one of the two, then halts.
    const u = ledger.planUndo(runId);
    if (!u.ok) throw new Error(u.reason);
    expect(ledger.approve(u.status.id, { checksum: ledger.computeChecksum(u.status.id)!, maxTargets: 1 }).ok).toBe(true);
    expect((await runBulkEffect(u.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    // U2 takes back the other; the run is undone.
    const u2 = ledger.planUndo(runId);
    if (!u2.ok) throw new Error(u2.reason);
    expect(approveUndo(u2.status.id).ok).toBe(true);
    expect((await runBulkEffect(u2.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    // An undo of U2 writes the run's value back; while it may write, U waits.
    const redo = ledger.planUndo(u2.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    expect(approveUndo(redo.status.id).ok).toBe(true);
    const resumeU = () => ledger.resume(u.status.id, { checksum: ledger.computeChecksum(u.status.id)!, maxTargets: 2 });
    expect(resumeU()).toEqual({ ok: false, reason: 'undo_open' });
    expect((await runBulkEffect(redo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('done');
    // After it, U is stale: its source was taken back, and what U would write over is the redo.
    expect(resumeU()).toEqual({ ok: false, reason: 'undo_stale' });
    expect(state.get('k000')).toBe('w0');
  });

  it('a new undo is not planned while a run two levels down the family may write', async () => {
    const { runId, writer } = await halfWritten();
    // U takes back one of the two and halts: the run is stopped, not undone.
    const u = ledger.planUndo(runId);
    if (!u.ok) throw new Error(u.reason);
    expect(ledger.approve(u.status.id, { checksum: ledger.computeChecksum(u.status.id)!, maxTargets: 1 }).ok).toBe(true);
    expect((await runBulkEffect(u.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('halted');
    // An undo of U is approved: not a direct undo of the run, but of its family.
    const redo = ledger.planUndo(u.status.id);
    if (!redo.ok) throw new Error(redo.reason);
    expect(approveUndo(redo.status.id).ok).toBe(true);
    expect(ledger.planUndo(runId)).toEqual({ ok: false, reason: 'undo_open' });
  });

  it('a local target whose write failed is not part of the undo: nothing reached it', async () => {
    // One failure in a hundred stays under the halt thresholds: 99 applied, 1 failed.
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    const { writer } = memory(initial, new Set(['k010']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    // A local write's outcome is known: its failure is not counted unclear.
    expect(ledger.getStatus(runId)).toMatchObject({ applied: 99, failed: 1, sentUnknown: 0 });
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(undo.status.total).toBe(99);
  });
});

describe('conflicts — shown, not overwritten (§7 h)', () => {
  it('an undo leaves a file someone changed after the run and restores the rest', async () => {
    const rows = seedFiles();
    const runId = await planFiles(rows);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    writeFileSync(join(ws, 'pages/p003.md'), 'edited by someone else\n');
    rmSync(join(ws, 'pages/p150.md'));

    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(workspaceWriter()))).status).toBe('done');
    expect(readFileSync(join(ws, 'pages/p003.md'), 'utf-8')).toBe('edited by someone else\n');
    expect(readFileSync(join(ws, 'pages/p004.md'), 'utf-8')).toBe(`old 4\n${MARK}\n`);
    // p150 was created by the run and deleted since: it already holds the undo's end
    // state, so it counts as taken back, not as a conflict. p003 is the one conflict.
    expect(existsSync(join(ws, 'pages/p150.md'))).toBe(false);
    const s = ledger.getStatus(undo.status.id)!;
    expect([s.conflicts, s.applied, s.failed]).toEqual([1, 209, 0]);
    // The source is not fully undone while one of its targets still stands.
    expect(ledger.getStatus(runId)!.phase).toBe('done');
    // So its page does not say it was taken back, though a finished undo of it exists.
    expect(ledger.undoneBy(runId)).toBeNull();
    // Put back what the run wrote, and a second undo takes the rest. Its page names that one,
    // though both undos finished and were planned within the same second (`created_at` has seconds).
    writeFileSync(join(ws, 'pages/p003.md'), 'new 3\n');
    const rest = ledger.planUndo(runId);
    if (!rest.ok) throw new Error(rest.reason);
    engineDb.getDb().prepare('UPDATE bulk_runs SET created_at = (SELECT created_at FROM bulk_runs WHERE id = ?) WHERE id = ?').run(undo.status.id, rest.status.id);
    approve(rest.status.id);
    expect((await runBulkEffect(rest.status.id, 'bulk_undo', effectDeps(workspaceWriter()))).status).toBe('done');
    expect(ledger.getStatus(runId)!.phase).toBe('undone');
    expect(ledger.undoneBy(runId)?.runId).toBe(rest.status.id);
  });

  it('a file changed between approval and apply is a conflict, not overwritten', async () => {
    writeFileSync(join(ws, 'a.txt'), 'planned-before');
    writeFileSync(join(ws, 'b.txt'), 'b-before');
    const runId = await planFiles([{ target: 'a.txt', after: 'A' }, { target: 'b.txt', after: 'B' }]);
    approve(runId);
    writeFileSync(join(ws, 'a.txt'), 'changed meanwhile');
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    expect(readFileSync(join(ws, 'a.txt'), 'utf-8')).toBe('changed meanwhile');
    expect(readFileSync(join(ws, 'b.txt'), 'utf-8')).toBe('B');
    expect(ledger.getStatus(runId)!.conflicts).toBe(1);
  });
});

describe('atomic runs (§3.1, decided 30.9.)', () => {
  it('a failing target rolls back what was written and aborts; undo is refused', async () => {
    const { runId, initial } = recordMemoryRun(10, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial, new Set(['k006']));
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(out.status).toBe('aborted');
    expect([...state.values()]).toEqual(Object.values(initial));
    const s = ledger.getStatus(runId)!;
    expect([s.phase, s.haltReason, s.undone]).toEqual(['aborted', BULK_HALT_REASONS.atomicRolledBack, 6]);
    expect(ledger.planUndo(runId)).toEqual({ ok: false, reason: 'atomic_partial' });
    // Its trigger firing again (a restart, a model re-arming the task) writes nothing:
    // an aborted run is not approved any more.
    const refire = await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial).writer));
    expect(refire.status).toBe('refused');
    const again = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(again.writer));
    expect([...again.state.values()]).toEqual(Object.values(initial));
  });

  it('a rollback leaves a target someone else set to the planned value as it found it', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    // k001 already holds its planned value, set by someone else; k003 fails and rolls the run back.
    const { writer, state } = memory({ ...initial, k001: 'w1' }, new Set(['k003']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'w1', 'v2', 'v3']);
  });

  // A loop that marked a send and wrote, then died before recording it: the target holds the
  // run's write but is not among the applied ones. The next pass fails before reaching it.
  function sentUnrecorded(runId: string, seq: number): void {
    ledger.markSent(runId, seq);
    const row = engineDb.getDb().prepare('SELECT write_sent, applied_at FROM bulk_targets WHERE run_id = ? AND seq = ?').get(runId, seq);
    expect(row).toEqual({ write_sent: 1, applied_at: null });
  }

  it('a rollback takes back a target a dead loop sent to and never recorded', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    sentUnrecorded(runId, 3);
    // k003 holds the dead loop's write; k002 fails and rolls the run back before k003 is read.
    const { writer, state } = memory({ ...initial, k003: 'w3' }, new Set(['k002']));
    const order: string[] = [];
    const reads = new Map<string, number>();
    const logged: TargetWriter = {
      read: (k) => { reads.set(k, (reads.get(k) ?? 0) + 1); return writer.read(k); },
      write: async (k, a) => { if (!a.absent && String(a.value).startsWith('v')) order.push(k); return writer.write(k, a); },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(logged))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicRolledBack);
    // Newest first, the unrecorded target in its place among the recorded ones.
    expect(order).toEqual(['k003', 'k001', 'k000']);
    // Each target read once by the pass that reached it and once by the rollback: a recorded one
    // is not also read as an unrecorded one.
    expect(Object.fromEntries(reads)).toEqual({ k000: 2, k001: 2, k002: 2, k003: 1 });
    // Settled, so not one the owner's view marks; counted as neither applied nor undone.
    expect(ledger.getPreview(runId).find((t) => t.key === 'k003')).toMatchObject({ written: false, undone: true });
    expect(ledger.getStatus(runId)!.undone).toBe(2);
    expect(ledger.getStatus(runId)!.applied).toBe(2);
  });

  it('a target a dead loop sent to whose write never landed needs no taking back', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    sentUnrecorded(runId, 3);
    const { writer, state } = memory(initial, new Set(['k002']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicRolledBack);
  });

  it('a rollback takes back a failed target whose write landed before it failed', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    const landsThenFails: TargetWriter = {
      read: (k) => writer.read(k),
      write: async (k, a) => {
        const r = await writer.write(k, a);
        // The run's own write only; the rollback's write back succeeds.
        if (k === 'k002' && !a.absent && a.value === 'w2') throw new Error(`boom after landing ${MARK}`);
        return r;
      },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(landsThenFails))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'v1', 'v2', 'v3']);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicRolledBack);
  });

  it('a target a dead loop sent to that someone changed since makes the rollback incomplete', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    sentUnrecorded(runId, 3);
    const { writer, state } = memory({ ...initial, k003: 'someone else' }, new Set(['k002']));
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect(state.get('k003')).toBe('someone else');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicRollbackIncomplete);
    // The page has the one it left to mark: the incomplete rollback names a target to check.
    const view = ledger.getPreview(runId).map((t) => [t.key, t.written, t.undone]);
    expect(view).toEqual([['k000', true, true], ['k001', true, true], ['k002', false, true], ['k003', true, false]]);
  });

  it('a conflict also rolls an atomic run back', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    const { writer, state } = memory({ ...initial, k002: 'someone else' });
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('aborted');
    expect([...state.values()]).toEqual(['v0', 'v1', 'someone else', 'v3']);
    // The conflicting target was never sent to: it is not the run's to take back, and the
    // rollback of what the run wrote is complete.
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicRolledBack);
  });

  it('a rollback that finds a target changed says so', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial, new Set(['k003']));
    const sneaky: TargetWriter = {
      read: (k) => writer.read(k),
      write: async (k, a) => {
        const r = await writer.write(k, a);
        if (k === 'k002') state.set('k000', 'touched');
        return r;
      },
    };
    await runBulkEffect(runId, 'bulk_apply', effectDeps(sneaky));
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicRollbackIncomplete);
    expect(state.get('k000')).toBe('touched');
    // The owner's view names the one target the rollback left: written by the run, not taken
    // back. The ones it took back are undone, and the one that failed was never written: its
    // send was read back as before the run, which settles it.
    const view = ledger.getPreview(runId).map((t) => [t.key, t.written, t.undone]);
    expect(view).toEqual([['k000', true, false], ['k001', true, true], ['k002', true, true], ['k003', false, true]]);
  });

  // The page marks what the rollback would still take back, no more: the same set. The row below
  // is made by hand — a non-writing target recorded as applied, which no write path produces
  // today — so the marking cannot drift from the rollback's own predicate unseen.
  it('marks exactly the set the rollback takes back', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial, new Set(['k003'])).writer));
    const forced = engineDb.getDb().prepare(
      `UPDATE bulk_targets SET change = 'unchanged', undone_at = NULL
       WHERE run_id = ? AND applied_at IS NOT NULL AND seq = (SELECT MIN(seq) FROM bulk_targets WHERE run_id = ?)`,
    ).run(runId, runId);
    expect(forced.changes).toBe(1);
    const marked = ledger.getPreview(runId).filter((t) => t.written && !t.undone).map((t) => t.key).sort();
    const rollbackSet = [...ledger.listAppliedDesc(runId), ...ledger.listSentUnrecordedDesc(runId)];
    expect(marked).toEqual(rollbackSet.map((t) => t.key).sort());
    expect(marked).toEqual([]);
  });

  it('a target found already as planned is not one the run wrote', async () => {
    const { runId, initial } = recordMemoryRun(3, { atomic: true });
    approve(runId);
    const { writer } = memory({ ...initial, k000: 'w0' }, new Set(['k002']));
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    // k002 failed: sent, read back as before the run, settled by the rollback.
    expect(ledger.getPreview(runId).map((t) => [t.key, t.written, t.undone])).toEqual([['k000', false, false], ['k001', true, true], ['k002', false, true]]);
  });

  it('an atomic run cannot be approved with a cap below its size', () => {
    const { runId } = recordMemoryRun(5, { atomic: true });
    expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 3 }))
      .toEqual({ ok: false, reason: 'bad_max_targets' });
  });

  it('an atomic run out of time rolls back instead of halting half written', async () => {
    const { runId, initial } = recordMemoryRun(10, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    const t = Date.now();
    const clock = (): number => ((ledger.getStatus(runId)?.applied ?? 0) >= 4 ? t + 10 * 60 * 60_000 : t);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, clock))).status).toBe('aborted');
    expect([...state.values()]).toEqual(Object.values(initial));
    // Its reason says time ran out: no target failed, so "could not be written" would be wrong.
    expect([ledger.getStatus(runId)!.phase, ledger.getStatus(runId)!.haltReason]).toEqual(['aborted', BULK_HALT_REASONS.atomicTimeRolledBack]);
  });

  it('an atomic run out of time whose rollback does not complete says both', async () => {
    const { runId, initial } = recordMemoryRun(6, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    const t = Date.now();
    const clock = (): number => ((ledger.getStatus(runId)?.applied ?? 0) >= 3 ? t + 10 * 60 * 60_000 : t);
    const sneaky: TargetWriter = {
      read: (k) => writer.read(k),
      write: async (k, a) => {
        const r = await writer.write(k, a);
        if (k === 'k002') state.set('k001', 'touched');
        return r;
      },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(sneaky, clock))).status).toBe('aborted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.atomicTimeRollbackIncomplete);
    expect(ledger.getPreview(runId).filter((p) => p.written && !p.undone).map((p) => p.key)).toEqual(['k001']);
  });

  it('an atomic run out of time after ONE write rolls it back: one write is already half written', async () => {
    const { runId, initial } = recordMemoryRun(5, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    const t = Date.now();
    const clock = (): number => ((ledger.getStatus(runId)?.applied ?? 0) >= 1 ? t + 10 * 60 * 60_000 : t);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, clock))).status).toBe('aborted');
    expect([...state.values()]).toEqual(Object.values(initial));
  });

  it('an atomic run out of time before its first write halts, and a resume writes every target', async () => {
    const { runId, initial } = recordMemoryRun(5, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    let t = Date.now();
    // Out of time before the first target: nothing is written, so nothing is half written. The
    // clock jumps after its first two reads (the approval's expiry, then the run's deadline), so
    // the deadline check in front of the first target already finds the time gone.
    let reads = 0;
    const late = (): number => (++reads > 2 ? t + 10 * 60 * 60_000 : t);
    const first = await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, late));
    expect(first.status).toBe('halted');
    expect(ledger.getStatus(runId)!.phase).not.toBe('aborted');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.timeBudget);
    expect([...state.values()]).toEqual(Object.values(initial));
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    t = Date.now();
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer, () => t))).status).toBe('done');
    expect(ledger.getStatus(runId)!.applied).toBe(5);
  });

  // The undo of an atomic run is atomic too. When IT rolls back, the source's targets
  // stand again — they must not stay marked undone, or the source could never be undone.
  it('an atomic undo that rolls back leaves the source undoable', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    state.set('k001', 'someone else'); // undo runs k003, k002, then conflicts on k001
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer))).status).toBe('aborted');
    expect([state.get('k003'), state.get('k002')]).toEqual(['w3', 'w2']);
    expect(ledger.getStatus(runId)!.undone).toBe(0);
    state.set('k001', 'w1');
    expect(ledger.planUndo(runId).ok).toBe(true);
  });

  it('a fully applied atomic run is undone whole', async () => {
    const { runId, initial } = recordMemoryRun(5, { atomic: true });
    approve(runId);
    const { writer, state } = memory(initial);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(writer))).status).toBe('done');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(undo.status.atomic).toBe(true);
    approve(undo.status.id);
    await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(writer));
    expect([...state.values()]).toEqual(Object.values(initial));
  });
});

describe('workspace writes stay in the file area (A-review obligation)', () => {
  it('a directory swapped for a symlink after planning is path_changed; nothing lands outside', async () => {
    mkdirSync(join(ws, 'sub'));
    writeFileSync(join(ws, 'sub', 'f.txt'), 'inside');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'f.txt'), 'outside-original');
    const runId = await planFiles([{ target: 'sub/f.txt', after: 'written' }]);
    approve(runId);
    rmSync(join(ws, 'sub'), { recursive: true });
    symlinkSync(outside, join(ws, 'sub'));
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    expect(readFileSync(join(outside, 'f.txt'), 'utf-8')).toBe('outside-original');
    expect(ledger.getStatus(runId)!.failed).toBe(1);
    expect(ledger.getPreview(runId)[0]!.error).toBe('path_changed');
  });

  it('a symlink planted at the leaf is not followed', async () => {
    writeFileSync(join(ws, 'leaf.txt'), 'before');
    const secret = join(dir, 'secret.txt');
    writeFileSync(secret, 'before');
    const runId = await planFiles([{ target: 'leaf.txt', after: 'written' }]);
    approve(runId);
    rmSync(join(ws, 'leaf.txt'));
    symlinkSync(secret, join(ws, 'leaf.txt'));
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    expect(readFileSync(secret, 'utf-8')).toBe('before');
    // The file is reached without following links, so the link at the leaf is refused before
    // anything is read — and left as it is.
    const { lstatSync } = await import('node:fs');
    expect(lstatSync(join(ws, 'leaf.txt')).isSymbolicLink()).toBe(true);
    expect(ledger.getPreview(runId)[0]!.error).toBe('path_changed');
  });

  it('a symlink planted between read and write is refused, and nothing is written through it', async () => {
    writeFileSync(join(ws, 'r.txt'), 'before');
    const secret = join(dir, 'secret-r.txt');
    writeFileSync(secret, 'secret', { mode: 0o600 });
    const key = realpathSync(join(ws, 'r.txt'));
    const w = workspaceWriter();
    expect(await w.read(key)).toEqual({ absent: false, value: 'before' });
    rmSync(key);
    symlinkSync(secret, key);
    await expect(w.write(key, { absent: false, value: 'written' })).rejects.toThrow();
    await expect(w.write(key, { absent: true })).rejects.toThrow();
    expect(readFileSync(secret, 'utf-8')).toBe('secret');
    const { lstatSync, statSync } = await import('node:fs');
    expect(lstatSync(key).isSymbolicLink()).toBe(true);
    expect(statSync(secret).mode & 0o777).toBe(0o600);
  });

  // The leaf guards behind the confinement check only matter when a path is swapped AFTER
  // that check. A resolver that vouches for the key stands in for that moment.
  describe('each guard on its own, with the confinement check outrun', () => {
    const vouches = (t: string): string => t;

    it('the read does not follow a symlink at the leaf', async () => {
      writeFileSync(join(dir, 'same.txt'), 'before');
      const key = join(ws, 'leaf-r.txt');
      symlinkSync(join(dir, 'same.txt'), key);
      expect(await workspaceWriter(vouches).read(key)).toBe('foreign');
    });

    it('the write refuses a symlink at the leaf and copies no mode from it', async () => {
      const secret = join(dir, 'secret-w.txt');
      writeFileSync(secret, 'secret', { mode: 0o600 });
      const key = join(ws, 'leaf-w.txt');
      symlinkSync(secret, key);
      await expect(workspaceWriter(vouches).write(key, { absent: false, value: 'x' })).rejects.toThrow();
      const { lstatSync, statSync } = await import('node:fs');
      expect(lstatSync(key).isSymbolicLink()).toBe(true);
      expect([readFileSync(secret, 'utf-8'), statSync(secret).mode & 0o777]).toEqual(['secret', 0o600]);
    });

    it('a key that no longer resolves to itself is refused before mkdir and before unlink', async () => {
      const refuses = (): null => null;
      const fresh = join(ws, 'never', 'made.txt');
      await expect(workspaceWriter(refuses).write(fresh, { absent: false, value: 'x' })).rejects.toThrow();
      expect(existsSync(join(ws, 'never'))).toBe(false);
      writeFileSync(join(ws, 'keep.txt'), 'k');
      await expect(workspaceWriter(refuses).write(join(ws, 'keep.txt'), { absent: true })).rejects.toThrow();
      expect(existsSync(join(ws, 'keep.txt'))).toBe(true);
    });

    it('directories mkdir created are checked again before the file goes in', async () => {
      // Vouches once (the check before mkdir), refuses after: a directory made on the way
      // that no longer resolves inside the area stops the write.
      let calls = 0;
      const flips = (t: string): string | null => (++calls === 1 ? t : null);
      const key = join(ws, 'made', 'here.txt');
      await expect(workspaceWriter(flips).write(key, { absent: false, value: 'x' })).rejects.toThrow();
      expect(existsSync(key)).toBe(false);
      expect(calls).toBe(2);
    });
  });

  it('creates missing directories inside the area and keeps an existing file\'s mode', async () => {
    writeFileSync(join(ws, 'x.sh'), 'old', { mode: 0o750 });
    const runId = await planFiles([{ target: 'x.sh', after: 'new' }, { target: 'deep/er/n.txt', after: 'n' }]);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(workspaceWriter()));
    expect(readFileSync(join(ws, 'deep/er/n.txt'), 'utf-8')).toBe('n');
    const { statSync } = await import('node:fs');
    expect(statSync(join(ws, 'x.sh')).mode & 0o777).toBe(0o750);
  });
});

describe('data-store runs', () => {
  function seedStore(): void {
    store.createCollection({
      name: 'products', scope, uniqueKey: ['sku'],
      columns: [
        { name: 'sku', type: 'string' }, { name: 'price', type: 'number' },
        { name: 'owner', type: 'subject', subjectKind: 'person' },
      ],
    }, { kind: 'owner' });
    const records = [];
    for (let i = 0; i < 150; i++) records.push({ sku: `S${String(i)}`, price: i, owner: `subj-${String(i)}` });
    store.insertRecords({ collection: 'products', records, stamp: TEST_STAMP }, { kind: 'owner' });
  }

  it('applies 210 rows, keeps subject cells verbatim, and the undo restores and removes', async () => {
    seedStore();
    // Resolving a subject cell as a name would create a subject — must never happen.
    const resolve = vi.fn(() => { throw new Error('resolved a subject cell'); });
    store.setSubjectBridge({ resolve, findAll: () => [], name: () => null });
    const rows = [];
    for (let i = 0; i < 210; i++) rows.push({ target: `S${String(i)}`, price: 1000 + i });
    writeFileSync(join(ws, 'prices.json'), JSON.stringify(rows));
    const runId = runIdOf(await bulkPlanAnswer(
      { target_system: 'data_store', target_collection: 'products', source_file: 'prices.json' }, agent()));
    approve(runId);
    const writerFor = (run: Parameters<typeof bulkWriterFor>[0]) => bulkWriterFor(run, store);
    expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor })).status).toBe('done');

    const all = store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', limit: 500 }).rows;
    expect(all).toHaveLength(210);
    expect(store.getCollectionInfo('products', { kind: 'owner' })!.recordCount).toBe(210);
    const s7 = all.find((r) => r['sku'] === 'S7')!;
    expect([s7['price'], s7['owner']]).toEqual([1007, 'subj-7']);
    expect(all.find((r) => r['sku'] === 'S200')!['owner']).toBeNull();
    expect(resolve).not.toHaveBeenCalled();

    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor })).status).toBe('done');
    const back = store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', limit: 500 }).rows;
    expect(back).toHaveLength(150);
    expect(back.find((r) => r['sku'] === 'S7')).toMatchObject({ price: 7, owner: 'subj-7' });
    expect(resolve).not.toHaveBeenCalled();
    expect(store.getCollectionInfo('products', { kind: 'owner' })!.recordCount).toBe(150);
  });

  describe('the stamp of a run\'s writes (_source_grants)', () => {
    const writerFor = (run: Parameters<typeof bulkWriterFor>[0]) => bulkWriterFor(run, store);
    /** An agent whose conversation holds `grants`; null: one that holds no grant set. */
    const agentWith = (grants: string[] | null): IAgent => ({
      ...agent(), ...(grants === null ? {} : { conversationGrants: { members: () => [...grants] } }),
    } as unknown as IAgent);
    const applyPlanned = async (out: string, deps: { writerFor: typeof writerFor } = { writerFor }): Promise<string> => {
      const runId = runIdOf(out);
      approve(runId);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, ...deps })).status).toBe('done');
      return runId;
    };
    /** Plan from a workspace file: a file carries no stamp, so the run's stamp holds unknown. */
    const planAndApply = async (rows: { target: string; price: number }[], planner: IAgent): Promise<string> => {
      writeFileSync(join(ws, 'p.json'), JSON.stringify(rows));
      return applyPlanned(await bulkPlanTool.handler(
        { target_system: 'data_store', target_collection: 'products', source_file: 'p.json' }, planner));
    };
    /** Add rows to the collection `staged` (made on first use), stamped by a write with `stamp`. */
    const stage = (rows: { target: string; price: number }[], stamp: string[]): void => {
      if (!store.getCollectionInfo('staged', { kind: 'owner' })) {
        store.createCollection({ name: 'staged', scope, columns: [{ name: 'target', type: 'string' }, { name: 'price', type: 'number' }] }, { kind: 'owner' });
      }
      store.insertRecords({ collection: 'staged', records: rows, stamp: { grants: stamp, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
    };
    const planStaged = async (planner: IAgent, atomic = false): Promise<string> => applyPlanned(await bulkPlanTool.handler(
      { target_system: 'data_store', target_collection: 'products', source_collection: 'staged', atomic }, planner));
    /** Plan from the collection `staged`, whose rows a write stamped with `stamp`. */
    const planFromCollection = async (rows: { target: string; price: number }[], stamp: string[], planner: IAgent, atomic = false): Promise<string> => {
      stage(rows, stamp);
      return planStaged(planner, atomic);
    };
    const undoOf = async (runId: string, w: typeof writerFor = writerFor): Promise<{ id: string; status: string }> => {
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      approve(undo.status.id);
      return { id: undo.status.id, status: (await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: w })).status };
    };
    const grantsOf = (sku: string): readonly string[] | undefined => store.sourceOfRow('products', 'sku', sku, { kind: 'owner' })?.grants;

    it('a row a run creates from a collection holds the planning conversation\'s grants and the source rows\', not unknown', async () => {
      seedStore();
      await planFromCollection([{ target: 'NEW1', price: 1 }], ['gX'], agentWith(['gA']));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows).toHaveLength(1);
      expect(grantsOf('NEW1')).toEqual(['gA', 'gX']);
    });

    it('a source row without a stamp (NULL, as from before the columns) puts unknown beside the conversation\'s grants', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], ['gX']);
      store['db'].prepare('UPDATE ds_staged SET _source_grants = NULL').run();
      await planStaged(agentWith(['gA']));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows).toHaveLength(1);
      expect(grantsOf('NEW1')).toEqual(['gA', 'unknown']);
    });

    it('the stamp of a source row past the first read chunk reaches the rows the run creates', async () => {
      seedStore();
      // 500 rows (one chunk of `BULK_QUERY_PAGE`) under gY, and the 501st alone under gZ.
      stage(Array.from({ length: 500 }, (_, i) => ({ target: `N${String(i)}`, price: i })), ['gY']);
      stage([{ target: 'N500', price: 500 }], ['gZ']);
      await planStaged(agentWith(['gA']));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'N500' } }).rows).toHaveLength(1);
      expect(grantsOf('N0')).toEqual(['gA', 'gY', 'gZ']);
      expect(grantsOf('N500')).toEqual(['gA', 'gY', 'gZ']);
    });

    it('a row a run creates from a file holds unknown beside the planning conversation\'s grants', async () => {
      seedStore();
      await planAndApply([{ target: 'NEW1', price: 1 }], agentWith(['gA']));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows).toHaveLength(1);
      expect(grantsOf('NEW1')).toEqual(['gA', 'unknown']);
    });

    it('CONTROL: a row a run creates, planned with no grant set, holds unknown — beside the source rows\' grants', async () => {
      seedStore();
      await planAndApply([{ target: 'NEW1', price: 1 }], agentWith(null));
      expect(grantsOf('NEW1')).toEqual(['unknown']);
      store.dropCollection('products', { kind: 'owner' });
      seedStore();
      await planFromCollection([{ target: 'NEW2', price: 2 }], ['gX'], agentWith(null));
      expect(grantsOf('NEW2')).toEqual(['gX', 'unknown']);
    });

    it('a row an undo deletes comes back with the stamp it held and unknown beside it, when that undo is undone', async () => {
      seedStore();
      // The row a run under gB creates; its undo deletes it, and the undo of that undo — planned
      // by the owner with no conversation — re-creates it.
      const runId = await planFromCollection([{ target: 'NEW1', price: 1 }], ['gB'], agentWith(['gB']));
      expect(grantsOf('NEW1')).toEqual(['gB']);
      const undo = await undoOf(runId);
      expect(undo.status).toBe('done');
      expect(store.sourceOfRow('products', 'sku', 'NEW1', { kind: 'owner' })).toBeNull();
      expect((await undoOf(undo.id)).status).toBe('done');
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows[0]).toMatchObject({ sku: 'NEW1', price: 1 });
      expect(grantsOf('NEW1')).toEqual(['gB', 'unknown']);
    });

    it('the atomic rollback re-creates a row its undo deleted with the stamp it held and unknown beside it', async () => {
      seedStore();
      const runId = await planFromCollection([{ target: 'NEW0', price: 0 }, { target: 'NEW1', price: 1 }], ['gB'], agentWith(['gB']), true);
      expect([grantsOf('NEW0'), grantsOf('NEW1')]).toEqual([['gB'], ['gB']]);
      // The undo deletes NEW1 first (reverse order), then fails on NEW0 and rolls back.
      const failing = (run: Parameters<typeof bulkWriterFor>[0]): TargetWriter | null => {
        const inner = bulkWriterFor(run, store);
        if (!inner) return null;
        return {
          read: (k, f) => inner.read(k, f),
          write: async (k, a, onSend, onRefused, grants) => {
            if (k === 'NEW0' && a.absent) throw new Error('boom');
            return inner.write(k, a, onSend, onRefused, grants);
          },
        };
      };
      expect((await undoOf(runId, failing)).status).toBe('aborted');
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows[0]).toMatchObject({ sku: 'NEW1', price: 1 });
      expect(grantsOf('NEW1')).toEqual(['gB', 'unknown']);
      expect(grantsOf('NEW0')).toEqual(['gB']);
    });

    it('a judged data-store plan records the stamp each existing row held', async () => {
      seedStore();
      store.putRowVerbatim('products', { sku: 'S1', price: 1, owner: 'subj-1' }, { grants: ['gB'], runId: null, writtenBy: null, untrusted: false }, { kind: 'owner' });
      writeFileSync(join(ws, 'j.csv'), 'target\nS1\nS2');
      const out = await bulkPlanTool.handler(
        { target_system: 'data_store', target_collection: 'products', source_file: 'j.csv', judge: { rule: 'Set a price.', schema: { price: { type: 'number' } } } }, agentWith(['gA']));
      const cells = engineDb.getDb().prepare('SELECT seq, before_grants AS b FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runIdOf(out));
      // S1's stamp is gB with the seed's unknown; S2 holds the seed's empty set, read as unknown.
      expect(cells).toEqual([{ seq: 0, b: '["gB","unknown"]' }, { seq: 1, b: null }]);
    });

    it('the undo of an update records the row\'s earlier stamp and the run\'s per target, and the store keeps their union', async () => {
      seedStore();
      store.putRowVerbatim('products', { sku: 'S1', price: 1, owner: 'subj-1' }, { grants: ['gB'], runId: null, writtenBy: null, untrusted: false }, { kind: 'owner' });
      expect(grantsOf('S1')).toEqual(['gB', 'unknown']);
      const runId = await planFromCollection([{ target: 'S1', price: 99 }], ['gA'], agentWith(['gA']));
      expect(grantsOf('S1')).toEqual(['gA', 'gB', 'unknown']);
      const undo = await undoOf(runId);
      expect(undo.status).toBe('done');
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'S1' } }).rows[0]).toMatchObject({ price: 1 });
      // The store's union keeps the run's grant beside the restored one (accepted over-attribution).
      expect(grantsOf('S1')).toEqual(['gA', 'gB', 'unknown']);
      const cells = engineDb.getDb().prepare('SELECT before_grants AS b, write_grants AS w FROM bulk_targets WHERE run_id = ?').get(undo.id);
      expect(cells).toEqual({ b: '["gA"]', w: '["gB","unknown"]' });
    });

    it('the undo writes its source\'s title, handle and both stamps each into its own column', async () => {
      seedStore();
      store.putRowVerbatim('products', { sku: 'S1', price: 1, owner: 'subj-1' }, { grants: ['gB'], runId: null, writtenBy: null, untrusted: false }, { kind: 'owner' });
      const runId = await planFromCollection([{ target: 'S1', price: 99 }], ['gA'], agentWith(['gA']));
      // Four different values, so a value written into a neighbouring column shows: all four are TEXT.
      engineDb.getDb().prepare("UPDATE bulk_targets SET target_title = 'title-of-S1', target_handle = 'handle-of-S1' WHERE run_id = ?").run(runId);
      const source = engineDb.getDb().prepare('SELECT target_title AS t, target_handle AS h, before_grants AS b, write_grants AS w FROM bulk_targets WHERE run_id = ?').get(runId);
      expect(source).toEqual({ t: 'title-of-S1', h: 'handle-of-S1', b: '["gB","unknown"]', w: null });
      const undo = await undoOf(runId);
      expect(undo.status).toBe('done');
      const cells = engineDb.getDb().prepare('SELECT target_title AS t, target_handle AS h, before_grants AS b, write_grants AS w FROM bulk_targets WHERE run_id = ?').get(undo.id);
      expect(cells).toEqual({ t: 'title-of-S1', h: 'handle-of-S1', b: '["gA"]', w: '["gB","unknown"]' });
    });
  });

  describe('the outside-content mark of a run\'s writes (_written_untrusted)', () => {
    const writerFor = (run: Parameters<typeof bulkWriterFor>[0]) => bulkWriterFor(run, store);
    /** An agent whose turn had read outside content (`untrusted`) or not. */
    const agentRead = (untrusted: boolean): IAgent => ({ ...agent(), sawExternalContentTool: untrusted } as unknown as IAgent);
    const markOf = (sku: string): boolean | undefined => store.sourceOfRow('products', 'sku', sku, { kind: 'owner' })?.untrusted;
    /** Add rows to the collection `staged` (made on first use), written with `untrusted`. */
    const stage = (rows: { target: string; price: number }[], untrusted: boolean): void => {
      if (!store.getCollectionInfo('staged', { kind: 'owner' })) {
        store.createCollection({ name: 'staged', scope, columns: [{ name: 'target', type: 'string' }, { name: 'price', type: 'number' }] }, { kind: 'owner' });
      }
      store.insertRecords({ collection: 'staged', records: rows, stamp: { grants: ['gS'], runId: null, writtenBy: null, untrusted } }, { kind: 'owner' });
    };
    const apply = async (out: string): Promise<string> => {
      const runId = runIdOf(out);
      approve(runId);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor })).status).toBe('done');
      return runId;
    };
    const planStaged = async (planner: IAgent): Promise<string> => apply(await bulkPlanTool.handler(
      { target_system: 'data_store', target_collection: 'products', source_collection: 'staged' }, planner));
    const undoOf = async (runId: string): Promise<string> => {
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      approve(undo.status.id);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor })).status).toBe('done');
      return undo.status.id;
    };

    it('a row a run creates by copying a marked source row is marked, planned in a clean turn', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], false);
      stage([{ target: 'NEW2', price: 2 }], true);
      await planStaged(agentRead(false));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows).toHaveLength(1);
      expect([markOf('NEW1'), markOf('NEW2')]).toEqual([true, true]);
    });

    it('CONTROL: a run copying only unmarked rows, planned in a clean turn, leaves its rows unmarked', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], false);
      await planStaged(agentRead(false));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows).toHaveLength(1);
      expect(markOf('NEW1')).toBe(false);
    });

    it('a run planned in a turn that read outside content marks the rows it updates, from an unmarked source', async () => {
      seedStore();
      store.putRowVerbatim('products', { sku: 'S1', price: 1, owner: 'subj-1' }, { grants: ['gB'], runId: null, writtenBy: null, untrusted: false }, { kind: 'owner' });
      expect(markOf('S1')).toBe(false);
      stage([{ target: 'S1', price: 99 }], false);
      await planStaged(agentRead(true));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'S1' } }).rows[0]).toMatchObject({ price: 99 });
      expect(markOf('S1')).toBe(true);
    });

    it('a run planned from a file marks its rows, planned in a clean turn', async () => {
      seedStore();
      writeFileSync(join(ws, 'p.json'), JSON.stringify([{ target: 'NEW1', price: 1 }]));
      await apply(await bulkPlanTool.handler(
        { target_system: 'data_store', target_collection: 'products', source_file: 'p.json' }, agentRead(false)));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows).toHaveLength(1);
      expect(markOf('NEW1')).toBe(true);
    });

    it('a marked source row past the first read chunk still marks the run', async () => {
      seedStore();
      // 500 unmarked rows (one chunk of `BULK_QUERY_PAGE`), and the 501st marked.
      stage(Array.from({ length: 500 }, (_, i) => ({ target: `N${String(i)}`, price: i })), false);
      stage([{ target: 'N500', price: 500 }], true);
      await planStaged(agentRead(false));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'N0' } }).rows).toHaveLength(1);
      expect(markOf('N0')).toBe(true);
    });

    it('the undo of an undo re-creates a marked row marked, and an undo of a clean run stays clean', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], true);
      const runId = await planStaged(agentRead(false));
      expect(markOf('NEW1')).toBe(true);
      const undo = await undoOf(runId);
      expect(store.sourceOfRow('products', 'sku', 'NEW1', { kind: 'owner' })).toBeNull();
      expect(ledger.getRunForApply(undo)!.plannerUntrusted).toBe(true);
      await undoOf(undo);
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows[0]).toMatchObject({ sku: 'NEW1', price: 1 });
      expect(markOf('NEW1')).toBe(true);

      store.dropCollection('products', { kind: 'owner' });
      store.dropCollection('staged', { kind: 'owner' });
      seedStore();
      stage([{ target: 'NEW2', price: 2 }], false);
      const clean = await planStaged(agentRead(false));
      expect(ledger.getRunForApply(await undoOf(clean))!.plannerUntrusted).toBe(false);
    });

    it('plans the undo of a run with no recorded mark (from before the mark existed) as marked', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], false);
      const runId = await planStaged(agentRead(false));
      expect(ledger.getRunForApply(runId)!.plannerUntrusted).toBe(false);
      // A run recorded before the column existed holds no mark at all, not a clean one.
      engineDb.getDb().prepare('UPDATE bulk_runs SET planner_untrusted = NULL WHERE id = ?').run(runId);
      expect(engineDb.getDb().prepare('SELECT planner_untrusted AS m FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ m: null });
      const undo = await undoOf(runId);
      expect(ledger.getRunForApply(undo)!.plannerUntrusted).toBe(true);
      // Stored as a set mark, not passed on empty.
      expect(engineDb.getDb().prepare('SELECT planner_untrusted AS m FROM bulk_runs WHERE id = ?').get(undo)).toEqual({ m: 1 });
    });

    it('a row a clean undo re-creates is marked, so a mark it held before its undo deleted it is not lost', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], false);
      const runId = await planStaged(agentRead(false));
      expect(markOf('NEW1')).toBe(false);
      // A turn that read outside content writes the row again with the same values: it is marked,
      // and the undo still finds the values it expects.
      store.putRowVerbatim('products', { sku: 'NEW1', price: 1, owner: null }, { grants: ['gO'], runId: null, writtenBy: null, untrusted: true }, { kind: 'owner' });
      expect(markOf('NEW1')).toBe(true);
      const undo = await undoOf(runId);
      expect(ledger.getRunForApply(undo)!.plannerUntrusted).toBe(false);
      expect(store.sourceOfRow('products', 'sku', 'NEW1', { kind: 'owner' })).toBeNull();
      await undoOf(undo);
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW1' } }).rows[0]).toMatchObject({ sku: 'NEW1', price: 1 });
      expect(markOf('NEW1')).toBe(true);

      // The undo cannot tell which rows were marked when it deleted them (the before-image does
      // not carry the mark), so it marks every row it re-creates — a clean one as well.
      stage([{ target: 'NEW2', price: 2 }], false);
      const clean = await planStaged(agentRead(false));
      expect(markOf('NEW2')).toBe(false);
      await undoOf(await undoOf(clean));
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'NEW2' } }).rows[0]).toMatchObject({ sku: 'NEW2', price: 2 });
      expect(markOf('NEW2')).toBe(true);
    });

    it('CONTROL: a clean undo of an update leaves an unmarked row unmarked', async () => {
      seedStore();
      store.putRowVerbatim('products', { sku: 'S1', price: 1, owner: 'subj-1' }, { grants: ['gB'], runId: null, writtenBy: null, untrusted: false }, { kind: 'owner' });
      stage([{ target: 'S1', price: 99 }], false);
      const runId = await planStaged(agentRead(false));
      await undoOf(runId);
      expect(store.queryRecords({ reader: { kind: 'owner' }, collection: 'products', filter: { sku: 'S1' } }).rows[0]).toMatchObject({ price: 1 });
      expect(markOf('S1')).toBe(false);
    });

    it('a run that does not record the mark, as one planned before the record, counts as marked', async () => {
      seedStore();
      stage([{ target: 'NEW1', price: 1 }], false);
      const out = await bulkPlanTool.handler(
        { target_system: 'data_store', target_collection: 'products', source_collection: 'staged' }, agentRead(false));
      const runId = runIdOf(out);
      expect(ledger.getRunForApply(runId)!.plannerUntrusted).toBe(false);
      engineDb.getDb().prepare('UPDATE bulk_runs SET planner_untrusted = NULL WHERE id = ?').run(runId);
      expect(ledger.getRunForApply(runId)!.plannerUntrusted).toBe(true);
      approve(runId);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor })).status).toBe('done');
      expect(markOf('NEW1')).toBe(true);
      // And a run recorded without saying is recorded as marked.
      expect(ledger.getRunForApply(recordMemoryRun(1).runId)!.plannerUntrusted).toBe(true);
    });
  });

  it('a data-store run whose collection is gone halts as unavailable', async () => {
    seedStore();
    writeFileSync(join(ws, 'p.json'), JSON.stringify([{ target: 'S1', price: 5 }]));
    const runId = runIdOf(await bulkPlanAnswer(
      { target_system: 'data_store', target_collection: 'products', source_file: 'p.json' }, agent()));
    approve(runId);
    store.dropCollection('products', { kind: 'owner' });
    const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, store) });
    expect(out.status).toBe('refused');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
  });

  it('tells a German owner of a run with no writer in German, lead and counts alike (ux U-105)', async () => {
    seedStore();
    writeFileSync(join(ws, 'p.json'), JSON.stringify([{ target: 'S1', price: 5 }]));
    const runId = runIdOf(await bulkPlanAnswer(
      { target_system: 'data_store', target_collection: 'products', source_file: 'p.json' }, agent()));
    approve(runId);
    const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => null, notices: BULK_NOTICES.de });
    expect(out.status).toBe('refused');
    expect(out.summary).toMatch(/^Zielsystem nicht erreichbar oder Fehler in lynox\. .* von 1 Zielen\.$/);
  });
});

// PRD §7(i): before-images reach no model context. Enumerated by CHANNEL — every place a
// bulk run produces text the model reads — rather than by grepping consumers: the tool
// results of bulk_plan/bulk_status (which a session stores as thread messages and a
// compaction parks for recall_tool_result), the bulk trigger as task_list shows it (its
// title and, after a failed run, its last result), and the worker's run record and
// notification. Content, target keys and after-states each carry their own marker.
describe('§7(i) before-images reach no model context', () => {
  const IN_BEFORE = 'ZXQ-BEFORE-IMAGE';
  const IN_AFTER = 'ZXQ-AFTER-STATE';
  const IN_KEY = 'zxq-key-name';

  it('none of the channels carries a target\'s content, key or after-state', async () => {
    mkdirSync(join(ws, 'pages'));
    const rows: { target: string; after: string }[] = [];
    for (let i = 0; i < 20; i++) {
      const name = `pages/${IN_KEY}-${String(i)}.md`;
      if (i < 15) writeFileSync(join(ws, name), `${IN_BEFORE} ${String(i)}\n`);
      rows.push({ target: name, after: `${IN_AFTER} ${String(i)}\n` });
    }
    // One row the plan refuses, so the `invalid (reason n)` part of the status renders.
    rows.push({ target: `pages/${IN_KEY}-bad.md`, after: 42 as unknown as string });
    const seen: string[] = [];
    writeFileSync(join(ws, 'src.json'), JSON.stringify(rows));
    const planned = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, agent());
    seen.push(planned);
    const runId = runIdOf(planned);
    approve(runId);

    // The worker path, with its run record and notification captured.
    const triggers = new TriggerStore(engineDb);
    const notify = vi.fn(async (msg: unknown) => { seen.push(JSON.stringify(msg)); });
    const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
      seen.push(result);
      triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
      triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
    });
    const engine = {
      getTaskManager: () => ({ getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
        claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers), recordTaskRun }),
      getToolContext: () => ({ containment: null }),
      getBulkLedger: () => ledger,
      getDataStore: () => store,
      getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p), getContentChats: (): string[] => [] }),
      getUserConfig: () => ({}),
      getEngineDb: () => null,
      getMandateEnds: () => null,
    } as unknown as Engine;
    // A conflict on one target, so the run's result carries more than a clean count.
    writeFileSync(join(ws, `pages/${IN_KEY}-0.md`), `changed by someone else ${IN_BEFORE}\n`);
    const loop = new WorkerLoop(engine, { hasChannels: () => true, notify } as unknown as NotificationRouter, 60_000);
    await loop.tick();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 25_000 });

    // A second run that FAILS at the worker (an expired approval), so task_list renders
    // the trigger's last result — the failed-run detail line is where a result shows.
    rmSync(join(ws, 'src.json'));
    writeFileSync(join(ws, 'src2.json'), JSON.stringify(rows.map((r) => ({ ...r, after: `${r.after}${IN_AFTER}-2` }))));
    const planned2 = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src2.json' }, agent());
    seen.push(planned2);
    const runId2 = runIdOf(planned2);
    approve(runId2, { now: Date.now() - 2 * 24 * 60 * 60_000 });
    recordTaskRun.mockClear();
    await loop.tick();
    await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 25_000 });
    expect(recordTaskRun.mock.calls[0]![2]).toBe('failed');

    // An undo planned, approved and run, so the undo run's rows are in the ledger too.
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    approve(undo.status.id);
    // The undo is the path that writes before-images BACK — its summary is a channel too.
    const undone = await runBulkEffect(undo.status.id, 'bulk_undo', effectDeps(workspaceWriter()));
    expect(undone.status).toBe('done');
    seen.push(undone.summary);

    // Both worker runs notified, the owner and every grant; the notification is a channel only if it was sent.
    expect(notify).toHaveBeenCalledTimes(4);

    const statuses = await bulkStatusTool.handler({}, agent());
    expect(statuses).toContain('after_not_text 1');
    seen.push(statuses);
    for (const id of [runId, runId2, undo.status.id]) seen.push(await bulkStatusTool.handler({ run_id: id }, agent()));

    // task_list as the model calls it, over the bulk triggers.
    const bulkTriggers = [runId, runId2, undo.status.id].map((id) => triggers.getById(`bulk-${id}`)!);
    const listAgent = {
      toolContext: { taskManager: { list: () => [], listTriggers: () => bulkTriggers } },
      activeScopes: [],
      principal: OWNER_PRINCIPAL,
    } as unknown as IAgent;
    const listed = await taskListTool.handler({}, listAgent);
    expect(listed).toContain(`Bulk run ${runId2}`);
    // The failed run's result is rendered — the line that could carry a leak.
    expect(listed).toContain('last run FAILED');
    seen.push(listed);

    // The same tool results after a compaction parked them, recalled by handle.
    const blobs = new ToolResultBlobStore();
    const messages = seen.slice(0, 4).map((content, i) => [
      { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: `tu-${String(i)}`, name: 'bulk_status', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: `tu-${String(i)}`, content }] },
    ]).flat();
    const handles = blobs.evictFrom(messages, 0);
    expect(handles.length).toBeGreaterThan(0);
    for (const h of handles) {
      seen.push(await recallToolResultTool.handler({ id: h.id }, { toolResultBlobStore: blobs } as unknown as IAgent));
    }

    // Positive control: the markers are really there — in the files and, decrypted, in
    // the ledger — so their absence below is not the absence of anything to leak.
    const preview = JSON.stringify(ledger.getPreview(runId));
    expect(preview).toContain(IN_BEFORE);
    expect(preview).toContain(IN_AFTER);
    expect(preview).toContain(IN_KEY);
    expect(readFileSync(join(ws, `pages/${IN_KEY}-0.md`), 'utf-8')).toContain(IN_BEFORE);

    expect(seen.length).toBeGreaterThan(10);
    for (const text of seen) {
      for (const mark of [IN_BEFORE, IN_AFTER, IN_KEY]) expect(text, text.slice(0, 200)).not.toContain(mark);
    }
  });
});

// PRD customer-granted-operator-access §3.9: a run a delegated session planned has a pair of rows
// around each call of its effect — one before anything is read or written, one when it ends.
describe('the trail of one call of a run', () => {
  function trail(opts: { beginThrows?: boolean } = {}): { trail: BulkRunTrail; events: string[] } {
    const events: string[] = [];
    return {
      events,
      trail: {
        begin: () => { if (opts.beginThrows) throw new Error('log down'); events.push('begin'); },
        end: (outcome, written, failed, planned) => { events.push(`end ${outcome} ${String(written)} ${String(failed)}${planned ? ' planned' : ''}`); },
      },
    };
  }
  /** A writer that logs each read and write into the same list as the trail. */
  function logging(inner: TargetWriter, events: string[]): TargetWriter {
    return {
      async read(key, fields) { events.push(`read ${key}`); return inner.read(key, fields); },
      async write(key, after, sent) { events.push(`write ${key}`); return inner.write(key, after, sent); },
    };
  }

  it('writes the row before the first read and the row after the last write, with the targets written', async () => {
    const { runId, initial } = recordMemoryRun(2);
    approve(runId);
    const t = trail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(logging(memory(initial).writer, t.events)), trailFor: () => t.trail });
    expect(out.status).toBe('done');
    expect(t.events).toEqual(['begin', 'read k000', 'write k000', 'read k001', 'write k001', 'end done 2 0']);
  });

  it('reads and writes nothing when the row before cannot be written, and halts the run saying so', async () => {
    const { runId, initial } = recordMemoryRun(2);
    approve(runId);
    const t = trail({ beginThrows: true });
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(logging(memory(initial).writer, t.events)), trailFor: () => t.trail });
    expect(out.status).toBe('halted');
    expect(t.events, 'no read, no write, and no row after a row that was never written').toEqual([]);
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.runUnrecorded);
  });

  it('writes the row after a halt too, with what was written and what failed', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    const t = trail();
    const { writer } = memory(initial, new Set(['k001', 'k002', 'k003']));
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => t.trail });
    expect(out.status).toBe('halted');
    // One target of four failed: more than 5 %, so the run halts there.
    expect(t.events).toEqual(['begin', 'end halted 1 1']);
  });

  it('writes the row after an error that ends the call, and lets the error through', async () => {
    const { runId, initial } = recordMemoryRun(2);
    approve(runId);
    const t = trail();
    let calls = 0;
    // The clock fails once the call is under way: the effect throws from inside its loop.
    const now = (): number => { calls++; if (calls > 3) throw new Error('clock'); return Date.now(); };
    await expect(runBulkEffect(runId, 'bulk_apply', { ...effectDeps(memory(initial).writer, now), trailFor: () => t.trail })).rejects.toThrow('clock');
    expect(t.events).toEqual(['begin', 'end error 0 0']);
  });

  it('writes no row for a call that is refused before it starts', async () => {
    const { runId } = recordMemoryRun(1);
    const t = trail();
    const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(memory({}).writer), trailFor: () => t.trail });
    expect(out.status).toBe('refused');
    expect(t.events).toEqual([]);
  });

  it('counts in the row after only what this call wrote, not what earlier calls of the run did', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId, { maxTargets: 1 });
    const { writer } = memory(initial);
    const first = trail();
    expect((await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => first.trail })).status).toBe('halted');
    expect(first.events, 'stopped at its approved maximum with no failed write: a planned halt').toEqual(['begin', 'end halted 1 0 planned']);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 3 }).ok).toBe(true);
    const second = trail();
    expect((await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(writer), trailFor: () => second.trail })).status).toBe('done');
    expect(second.events, 'its own pair, with the two it wrote').toEqual(['begin', 'end done 2 0']);
  });

  it('writes the row after and keeps the outcome when the ledger cannot be read for the counts', async () => {
    // The finally's read of the counts is the effect's last read of the run: count the reads of
    // a clean call first, then make exactly that one throw on a second, identical call.
    const countReads = async (throwAt: number | null): Promise<{ reads: number; out: Awaited<ReturnType<typeof runBulkEffect>>; t: ReturnType<typeof trail> }> => {
      const { runId, initial } = recordMemoryRun(1);
      approve(runId);
      let reads = 0;
      const proxied = new Proxy(ledger, {
        get(target, prop, receiver) {
          if (prop === 'getRunForApply') {
            return (id: string) => { reads++; if (reads === throwAt) throw new Error('database is locked'); return target.getRunForApply(id); };
          }
          const v: unknown = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      const t = trail();
      const out = await runBulkEffect(runId, 'bulk_apply', { ...effectDeps(memory(initial).writer), ledger: proxied, trailFor: () => t.trail });
      return { reads, out, t };
    };
    const clean = await countReads(null);
    expect(clean.t.events).toEqual(['begin', 'end done 1 0']);
    const failing = await countReads(clean.reads);
    expect(failing.out.status, 'a finished call stays finished').toBe('done');
    expect(failing.t.events, 'the row after is written, with the counts it could not read as unknown, not as zero').toEqual(['begin', 'end done null null']);
  });

  it('control: with no trail the same run writes as before', async () => {
    const { runId, initial } = recordMemoryRun(2);
    approve(runId);
    const out = await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial).writer));
    expect(out.status).toBe('done');
  });
});

describe('a local send whose write threw', () => {
  const sends = (runId: string) => engineDb.getDb()
    .prepare('SELECT seq, write_sent, unknown_sends FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId);

  it('is booked as answered: the outcome of a local writer is known', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial, new Set(['k001'])).writer));
    // The first written, the second threw and halts the pass (the limit of three targets is 0),
    // the third never sent to. The one that threw has no send left without an answer.
    expect(sends(runId)).toEqual([
      { seq: 0, write_sent: 1, unknown_sends: 1 }, { seq: 1, write_sent: 1, unknown_sends: 0 }, { seq: 2, write_sent: 0, unknown_sends: 0 },
    ]);
    expect(ledger.getStatus(runId)!.heads.failed).toBe(1);
  });

  it('keeps a send a loop that died left before it, when this pass fails before sending', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId);
    // A loop that died after its send: marked sent, never recorded.
    engineDb.getDb().prepare('UPDATE bulk_targets SET write_sent = 1, unknown_sends = 1 WHERE run_id = ?').run(runId);
    const inner = memory(initial).writer;
    const readFails: TargetWriter = { async read() { throw new Error(`read ${MARK}`); }, write: (k, a) => inner.write(k, a) };
    await runBulkEffect(runId, 'bulk_apply', effectDeps(readFails));
    expect(sends(runId)).toEqual([{ seq: 0, write_sent: 1, unknown_sends: 1 }]);
  });

  it('books only its own send as answered, and keeps the one a loop that died left', async () => {
    const { runId, initial } = recordMemoryRun(1);
    approve(runId);
    engineDb.getDb().prepare('UPDATE bulk_targets SET write_sent = 1, unknown_sends = 1 WHERE run_id = ?').run(runId);
    // This pass sends again (a local writer has no unclear-send check) and its write throws.
    const { writer, writes } = counting(memory(initial, new Set(['k000'])).writer);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(writer));
    expect(writes.get('k000'), 'this pass sent').toBe(1);
    expect(sends(runId)).toEqual([{ seq: 0, write_sent: 1, unknown_sends: 1 }]);
  });
});

describe('what a resume after a failure halt may still do', () => {
  /** A memory writer whose read fails for `readFail` (before anything is sent) and whose write
   *  fails for `fail`, or for `secret` on what it would send. */
  function failing(initial: Record<string, string>, f: { fail?: string[]; readFail?: string[]; secret?: string[] }): TargetWriter {
    const inner = memory(initial, new Set(f.fail ?? [])).writer;
    return {
      async read(key, fields) {
        if (f.readFail?.includes(key)) throw new Error(`read ${MARK}`);
        return inner.read(key, fields);
      },
      async write(key, after, onSend) {
        if (f.secret?.includes(key)) throw new BulkSecretError();
        return inner.write(key, after, onSend);
      },
    };
  }

  it('limit below the open targets: the next pass halts on the failure past the limit', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { fail: ['k010', 'k011', 'k012'] })));
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.failureLimit, s.resumeOpen]).toEqual([BULK_HALT_REASONS.consecutiveFailures, 5, 90]);
    expect(s.failureLimit).toBeLessThan(s.resumeOpen);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    const six = ['k020', 'k030', 'k040', 'k050', 'k060', 'k070'];
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { fail: six })))).status).toBe('halted');
    expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.failureRate, failed: 6 });
  });

  it('limit at least the open targets, three or more open: only three in a row stop the next pass', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { fail: ['k096', 'k097', 'k098'] })));
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.failureLimit, s.resumeOpen]).toEqual([BULK_HALT_REASONS.consecutiveFailures, 5, 4]);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    // All four fail: the share cannot be passed, three in a row still halt.
    await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { fail: ['k096', 'k097', 'k098', 'k099'] })));
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.consecutiveFailures);
  });

  it('fewer than three open: the next pass does not stop for its failures', async () => {
    const { runId, initial } = recordMemoryRun(100);
    approve(runId);
    // The secret target stays failed through the resume, so two are left open.
    await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { secret: ['k097'], fail: ['k098', 'k099'] })));
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.failureLimit, s.resumeOpen, s.resumeTries]).toEqual([BULK_HALT_REASONS.consecutiveFailures, 5, 2, 2]);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { fail: ['k098', 'k099'] })))).status).toBe('done');
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', haltReason: null, failed: 3, failedOnce: 3 });
  });

  it('under a cap, a pass fails more targets than it may send to: failures before the send spend no place', async () => {
    // A maximum of 1, and three reads fail in a row: nothing was sent, so the cap is not spent,
    // and the pass fails three targets — more than the one it may still send to.
    const { runId, initial } = recordMemoryRun(40);
    approve(runId, { maxTargets: 1 });
    await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { readFail: ['k000', 'k001', 'k002'] })));
    const s = ledger.getStatus(runId)!;
    expect([s.haltReason, s.failed, s.failureLimit, s.resumeOpen, s.resumeTries]).toEqual([BULK_HALT_REASONS.consecutiveFailures, 3, 2, 40, 1]);
    expect(s.failed).toBeGreaterThan(s.resumeTries);
  });

  it('under a cap, a target already sent to takes no place from it', async () => {
    const { runId, initial } = recordMemoryRun(40);
    approve(runId, { maxTargets: 3 });
    // The write is sent and fails: write_sent marks it, so a retry sends to no new target.
    await runBulkEffect(runId, 'bulk_apply', effectDeps(failing(initial, { fail: ['k001'] })));
    const s = ledger.getStatus(runId)!;
    // k000 and k002 written, k001 sent and failed: the cap of 3 is spent, and of the 38 open
    // only k001 may still be sent to.
    expect([s.haltReason, s.applied, s.resumeOpen, s.resumeTries]).toEqual([BULK_HALT_REASONS.maxTargets, 2, 38, 1]);
    // A local writer's failed send is known, so the next pass sends to k001 again.
    expect([s.sentUnknown, s.resumeSends]).toEqual([0, 1]);
    // The maximum the halt names, which writing on has to go above.
    expect(s.maxTargets).toBe(3);
  });
});

// ux Rest-P: every outcome a write is pushed with speaks a German owner's language, lead and
// counts together; the reason stored on the run stays English.
describe('a write told to a German owner', () => {
  const de = (writer: TargetWriter, now?: () => number) => ({ ...effectDeps(writer, now), notices: BULK_NOTICES.de });

  it('refuses a run that does not exist, and an effect that does not fit the run, in German', async () => {
    const { runId, initial } = recordMemoryRun(1);
    expect((await runBulkEffect('no-such-run', 'bulk_apply', de(memory(initial).writer))).summary).toBe('Diesen Massenlauf gibt es nicht.');
    expect((await runBulkEffect(runId, 'bulk_undo', de(memory(initial).writer))).summary).toBe('Der Auslöser passt nicht zu diesem Massenlauf.');
  });

  it('refuses a run not approved, and one halted, in German with German counts', async () => {
    const { runId, initial } = recordMemoryRun(3);
    expect((await runBulkEffect(runId, 'bulk_apply', de(memory(initial).writer))).summary)
      .toBe('Massenlauf nicht freigegeben; nichts geschrieben. 0 geschrieben, von 3 Zielen.');
    approve(runId);
    ledger.halt(runId, BULK_HALT_REASONS.timeBudget);
    expect((await runBulkEffect(runId, 'bulk_apply', de(memory(initial).writer))).summary)
      .toBe('Massenlauf angehalten; geschrieben wird erst nach dem Fortsetzen. 0 geschrieben, von 3 Zielen.');
  });

  it('halts a run changed after approval in German, and stores the reason in English', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = 0')
      .run(engineDb.enc(JSON.stringify('evil')), runId);
    const out = await runBulkEffect(runId, 'bulk_apply', de(memory(initial).writer));
    expect(out.summary).toBe('Der Lauf hat sich seit der Freigabe geändert. 0 geschrieben, von 3 Zielen.');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.checksum);
  });

  it('halts a run whose store\'s writes were switched off in German', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    vi.spyOn(ledger, 'isWriteSwitchedOff').mockReturnValue(true);
    const out = await runBulkEffect(runId, 'bulk_apply', de(memory(initial).writer));
    expect(out.summary).toBe('Schreiben in Shopify-Shops per Massenlauf ist auf dieser Instanz ausgeschaltet. Ist es wieder an, lässt sich der Lauf fortsetzen. 0 geschrieben, von 3 Zielen.');
    expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.shopifyWriteOff);
  });

  it('halts a run whose row before cannot be written in German', async () => {
    const { runId, initial } = recordMemoryRun(2);
    approve(runId);
    const unwritable: BulkRunTrail = { begin: () => { throw new Error('SQLITE_FULL'); }, end: () => { /* none */ } };
    const out = await runBulkEffect(runId, 'bulk_apply', { ...de(memory(initial).writer), trailFor: () => unwritable });
    expect(out.summary).toBe('Der Lauf liess sich nicht im Protokoll der Instanz festhalten; nichts gelesen, nichts geschrieben. 0 geschrieben, von 2 Zielen.');
  });

  it('tells each end of an atomic run in German: failed, out of time, stopped', async () => {
    const failed = recordMemoryRun(4, { atomic: true });
    approve(failed.runId);
    expect((await runBulkEffect(failed.runId, 'bulk_apply', de(memory(failed.initial, new Set(['k002'])).writer))).summary)
      .toMatch(/^Massenlauf \(ganz oder gar nicht\) abgebrochen und zurückgenommen\. 2 geschrieben, \S+ fehlgeschlagen, 2 zurückgenommen, von 4 Zielen\.$/);

    const timed = recordMemoryRun(4, { atomic: true });
    approve(timed.runId);
    const at = Date.now();
    const clock = (): number => ((ledger.getStatus(timed.runId)?.applied ?? 0) >= 2 ? at + 10 * 60 * 60_000 : at);
    expect((await runBulkEffect(timed.runId, 'bulk_apply', de(memory(timed.initial).writer, clock))).summary)
      .toMatch(/^Massenlauf \(ganz oder gar nicht\): Zeit abgelaufen, alles zurückgenommen\. /);

    const stopped = recordMemoryRun(4, { atomic: true });
    approve(stopped.runId);
    const inner = memory(stopped.initial).writer;
    const stopAfterOne: TargetWriter = { read: (k) => inner.read(k), write: async (k, a) => { const r = await inner.write(k, a); ledger.requestStop(stopped.runId); return r; } };
    const out = await runBulkEffect(stopped.runId, 'bulk_apply', de(stopAfterOne));
    expect(out.summary).toMatch(/^Massenlauf \(ganz oder gar nicht\) gestoppt und zurückgenommen\. /);
  });
});

describe('the head counts after a write', () => {
  const none = { deselected: 0, invalid: 0, noNewValue: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 0 };
  const sum = (h: Record<string, number>): number => Object.values(h).reduce((a, b) => a + b, 0);

  it('an atomic rollback: the written targets and the failed one are taken back, the rest not written, and the halt keeps the cause', async () => {
    const { runId, initial } = recordMemoryRun(10, { atomic: true });
    approve(runId);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial, new Set(['k006'])).writer))).status).toBe('aborted');
    const s = ledger.getStatus(runId)!;
    expect(s.heads).toEqual({ ...none, takenBack: 6, settled: 1, open: 3 });
    expect(sum(s.heads)).toBe(s.total);
    // The target counts with the ones taken back; why the run stopped is the halt's to say.
    expect(s.haltReason).toBe(BULK_HALT_REASONS.atomicRolledBack);
  });

  it('an atomic rollback settles a send a dead loop never recorded, apart from the written ones', async () => {
    const { runId, initial } = recordMemoryRun(4, { atomic: true });
    approve(runId);
    ledger.markSent(runId, 3);
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(memory({ ...initial, k003: 'w3' }, new Set(['k002'])).writer))).status).toBe('aborted');
    const s = ledger.getStatus(runId)!;
    expect(s.heads).toEqual({ ...none, takenBack: 2, settled: 2 });
    expect(s.undone).toBe(2);
  });

  it('a run with a target taken out, a conflict and a failure counts each once', async () => {
    const { runId, initial } = recordMemoryRun(5);
    expect(ledger.deselectTarget(runId, 0, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(memory({ ...initial, k002: 'someone else' }, new Set(['k004'])).writer));
    const s = ledger.getStatus(runId)!;
    expect(s.heads).toEqual({ ...none, deselected: 1, written: 2, conflict: 1, failed: 1 });
    expect(sum(s.heads)).toBe(s.total);
  });

  // A host that refuses a write because the target moved on since the run read it (a Shopify
  // metafield's digest or type) wrote nothing: the target is a conflict, never a failure that
  // counts toward the run's failure rules.
  it('a write the host refuses as stale counts as a conflict, and the run goes on', async () => {
    const { runId, initial } = recordMemoryRun(4);
    approve(runId);
    const inner = memory(initial).writer;
    const stale: TargetWriter = {
      read: (k, f) => inner.read(k, f),
      async write(key, after, onSend) {
        if (key === 'k001' || key === 'k002' || key === 'k003') throw new BulkWriteConflict();
        return inner.write(key, after, onSend);
      },
    };
    expect((await runBulkEffect(runId, 'bulk_apply', effectDeps(stale))).status).toBe('done');
    const s = ledger.getStatus(runId)!;
    // Three in a row would halt a run as failures; as conflicts they do not.
    expect(s.heads).toEqual({ ...none, written: 1, conflict: 3 });
    expect([s.haltReason, s.failed]).toEqual([null, 0]);
  });

  it('a target two loops raced on, written by one and found in conflict by the other, counts as written', async () => {
    const { runId, initial } = recordMemoryRun(3);
    approve(runId);
    await runBulkEffect(runId, 'bulk_apply', effectDeps(memory(initial).writer));
    // The losing loop's conflict lands after the write was recorded; the write is not undone by it.
    engineDb.getDb().prepare(`UPDATE bulk_targets SET error = 'conflict' WHERE run_id = ? AND seq = 1`).run(runId);
    const s = ledger.getStatus(runId)!;
    expect([s.applied, s.conflicts]).toEqual([3, 1]);
    expect(s.heads).toEqual({ ...none, written: 3 });
  });
});
