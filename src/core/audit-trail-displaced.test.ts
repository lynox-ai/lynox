import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { EngineDb } from './engine-db.js';
import { newCorrelationId } from './audit-log.js';
import { BulkLedger, BULK_HALT_REASONS, type BulkLease, type PlannedTarget } from './bulk-ledger.js';
import { runBulkEffect, type BulkRunTrail, type TargetWriter } from './bulk-apply.js';
import { TriggerStore } from './trigger-store.js';
import { buildTrail, trailSourceDeps, trailSources, type TrailRow, type TrailBulkRun } from './audit-trail-view.js';

/**
 * The owner's trail of a bulk run whose last window ended `displaced`: loop B opened a window and
 * lost the run's lease to loop A of another engine process, which wrote no window of its own.
 * Two loops over one engine.db, each over its own connection, as in bulk-stop-across-loops.test.ts.
 * The trail reads where the run stands from the real ledger, as it does after a `pending` window.
 */

let dir: string;
let engA: EngineDb;
let engB: EngineDb;
let ledA: BulkLedger;
let ledB: BulkLedger;
let trigA: TriggerStore;
let trigB: TriggerStore;

const FUTURE = (): string => new Date(Date.now() + 15 * 60_000).toISOString();
const NOW = (): string => new Date().toISOString();

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-trail-displaced-')));
  const path = join(dir, 'engine.db');
  engA = new EngineDb(path, 'test-vault-key');
  engB = new EngineDb(path, 'test-vault-key');
  ledA = new BulkLedger(engA, null);
  ledB = new BulkLedger(engB, null);
  trigA = new TriggerStore(engA);
  trigB = new TriggerStore(engB);
});

afterEach(() => {
  engA.close();
  engB.close();
  rmSync(dir, { recursive: true, force: true });
});

function approvedRun(n: number): { runId: string; initial: Record<string, string>; tid: string } {
  const initial: Record<string, string> = {};
  const targets: PlannedTarget[] = [];
  for (let i = 0; i < n; i++) {
    const key = `k${String(i).padStart(3, '0')}`;
    initial[key] = `v${String(i)}`;
    targets.push({ key, before: { absent: false, value: `v${String(i)}` }, after: `w${String(i)}` });
  }
  const s = ledA.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets });
  const out = ledA.approve(s.id, { checksum: ledA.computeChecksum(s.id)! });
  if (!out.ok) throw new Error(`approve refused: ${out.reason}`);
  return { runId: s.id, initial, tid: out.triggerId };
}

function memory(initial: Record<string, string>): TargetWriter {
  const state = new Map(Object.entries(initial));
  return {
    async read(key) {
      return state.has(key) ? { absent: false, value: state.get(key)! } : { absent: true };
    },
    async write(key, after) {
      if (after.absent) state.delete(key);
      else state.set(key, after.value as string);
      return 'ok';
    },
  };
}

/** The window rows a run's calls write, in the form `bulkRunTrail` (worker-loop.ts) gives them. */
function trailInto(rows: TrailRow[]): (run: { id: string; kind: string }) => BulkRunTrail {
  let id = 1;
  const row = (run: { id: string; kind: string }, c: string, phase: TrailRow['phase'], target: string): TrailRow => {
    const n = id++;
    return {
      id: n, ts: `2026-12-06T10:${String(n).padStart(2, '0')}:00.000Z`, actor_kind: 'mandate',
      actor_email: 'eva@kanzlei.example', actor_display: 'Eva Muster', mandate_id: 'TEST-GRANT-EVA',
      action: run.kind === 'undo' ? 'bulk:undo' : 'bulk:apply', phase, correlation_id: c, target, run_id: run.id, plan_run: null,
    };
  };
  return (run) => {
    const c = newCorrelationId();
    return {
      begin: () => { rows.push(row(run, c, 'attempt', 'store=files approved_by=owner')); },
      end: (outcome, written, failed) => {
        rows.push(row(run, c, outcome === 'done' ? 'done' : outcome === 'pending' ? 'returned' : 'failed',
          `store=files approved_by=owner outcome=${outcome} written=${String(written ?? 'unread')} failed=${String(failed ?? 'unread')}`));
      },
    };
  };
}

/** B takes the run's lease; A takes it over once B's lapsed. */
function bTakesLease(tid: string): BulkLease {
  expect(trigB.claimLease(tid, 'B', FUTURE(), NOW())).toBe('claimed');
  return { triggerId: tid, holder: 'B' };
}
function aTakesOver(tid: string): BulkLease {
  engA.getDb().prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), tid);
  expect(trigA.claimLease(tid, 'A', FUTURE(), NOW())).not.toBe('held');
  return { triggerId: tid, holder: 'A' };
}

/** B's ledger, with `atTakeover` run right before B's third read of the run: inside its window. */
function takenOverInWindow(tid: string, atTakeover: (leaseA: BulkLease) => void): BulkLedger {
  let reads = 0;
  return new Proxy(ledB, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        if (prop === 'getRunForApply' && ++reads === 3) atTakeover(aTakesOver(tid));
        return Reflect.apply(value as (...a: unknown[]) => unknown, receiver, args);
      };
    },
  });
}

/**
 * B writes a window of the run and loses its lease inside it; `atTakeover` is what A does then.
 * Returns the run's window rows, whose last one ended `displaced`.
 */
async function displacedWindow(atTakeover: (runId: string, leaseA: BulkLease) => void): Promise<{ runId: string; tid: string; rows: TrailRow[]; trail: (run: { id: string; kind: string }) => BulkRunTrail; writer: TargetWriter }> {
  const { runId, initial, tid } = approvedRun(3);
  const rows: TrailRow[] = [];
  const trail = trailInto(rows);
  const writer = memory(initial);
  const lease = bTakesLease(tid);
  const out = await runBulkEffect(runId, 'bulk_apply', {
    ledger: takenOverInWindow(tid, (leaseA) => atTakeover(runId, leaseA)), writerFor: () => writer, trailFor: trail, lease,
  });
  expect(out.status).toBe('displaced');
  expect(rows.map((r) => r.phase)).toEqual(['attempt', 'failed']);
  expect(rows[1]!.target).toContain('outcome=displaced');
  return { runId, tid, rows, trail, writer };
}

/** The trail's status of the run over `ledger`, as the owner's route builds its sources. */
function statusOver(rows: TrailRow[], ledger: BulkLedger | null): TrailBulkRun['status'] {
  const src = trailSources(trailSourceDeps({ historyDb: null, engineDb: null, worker: null, ledger, approvals: null }));
  return (buildTrail(rows, src)[0] as TrailBulkRun).status;
}

/** The same window with its end row reading `pending`, as a call that returned writes it. */
function asPending(rows: TrailRow[]): TrailRow[] {
  return rows.map((r) => (r.phase === 'attempt' ? r : { ...r, phase: 'returned' as const, target: r.target!.replace('outcome=displaced', 'outcome=pending') }));
}

describe('a bulk run whose last window ended displaced reads where the ledger has it', () => {
  it('reads halted when the loop that took over halted it before its writer, and ended once the owner took it back', async () => {
    const { runId, rows, writer } = await displacedWindow((id, leaseA) => {
      // A's check before the writer: the approval ran out while B's call hung. No window of A's.
      expect(ledA.halt(id, BULK_HALT_REASONS.expired, leaseA)).toBe(true);
    });
    expect(statusOver(rows, ledA)).toBe('halted');

    const undo = ledA.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    const approved = ledA.approve(undo.status.id, { checksum: ledA.computeChecksum(undo.status.id)! });
    if (!approved.ok) throw new Error(approved.reason);
    expect(trigA.claimLease(approved.triggerId, 'A', FUTURE(), NOW())).toBe('claimed');
    const undoRows: TrailRow[] = [];
    const undone = await runBulkEffect(undo.status.id, 'bulk_undo', {
      ledger: ledA, writerFor: () => writer, trailFor: trailInto(undoRows), lease: { triggerId: approved.triggerId, holder: 'A' },
    });
    expect(undone.status).toBe('done');
    expect(ledA.getStatus(runId)!.phase).toBe('undone');
    // The undo writes windows of its own run only: the source's last window is still B's.
    expect(undoRows.every((r) => r.run_id === undo.status.id)).toBe(true);
    expect(statusOver(rows, ledA)).toBe('ended');
  });

  it('reads ended when the loop that took over halted it on the owner\'s stop', async () => {
    const { rows } = await displacedWindow((id, leaseA) => {
      expect(ledA.halt(id, BULK_HALT_REASONS.stoppedByOwner, leaseA)).toBe(true);
    });
    expect(statusOver(rows, ledA)).toBe('ended');
  });

  it('reads running while the loop that took over has not written yet', async () => {
    const { rows } = await displacedWindow(() => { /* A holds the lease and has not run its call yet */ });
    expect(ledA.getStatus(rows[0]!.run_id!)!.phase).toBe('writing');
    expect(statusOver(rows, ledA)).toBe('running');
  });

  it('reads as after a pending window when the loop that took over dies before writing anything, and the next loop writes on', async () => {
    const { runId, tid, rows, trail, writer } = await displacedWindow(() => { /* A takes the lease, then its process ends */ });
    expect(statusOver(rows, ledA)).toBe(statusOver(asPending(rows), ledA));
    expect(statusOver(rows, ledA)).toBe('running');
    // A's lease lapses; the next tick takes it up and writes the run's next window to its end.
    engA.getDb().prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), tid);
    expect(trigA.claimLease(tid, 'C', FUTURE(), NOW())).not.toBe('held');
    const out = await runBulkEffect(runId, 'bulk_apply', { ledger: ledA, writerFor: () => writer, trailFor: trail, lease: { triggerId: tid, holder: 'C' } });
    expect(out.status).toBe('done');
    expect(statusOver(rows, ledA)).toBe('done');
  });

  it('reads interrupted when the run closed without a window saying how, or the ledger does not have it', async () => {
    const { rows } = await displacedWindow((id, leaseA) => {
      expect(ledA.setPhase(id, ['writing'], 'aborted', BULK_HALT_REASONS.consecutiveFailures, leaseA)).toBe(true);
    });
    expect(statusOver(rows, ledA)).toBe('interrupted');
    expect(statusOver(rows, null)).toBe('interrupted');
  });
});
