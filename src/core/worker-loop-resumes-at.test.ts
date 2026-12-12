import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { TriggerStore } from './trigger-store.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';

// A run whose process is gone stands still until its lease lapses (a bulk write's: two
// minutes); the owner's view says when it is picked up again. A run that is running must not read
// as standing still. A bulk write renews its lease for the short lease, any other run (the read
// phase of a bulk run included) for the long one, and the line is drawn from the lease of the
// trigger's own effect.

const TTL = 15 * 60_000;
const HEARTBEAT = 30_000;
const BULK_TTL = 4 * HEARTBEAT;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

function harness(effect: 'bulk_apply' | 'bulk_preview' | 'backup' = 'bulk_apply'): { loop: WorkerLoop; manager: TaskManager; triggerId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-resumes-at-'));
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  cleanups.push(() => { history.close(); engineDb.close(); rmSync(dir, { recursive: true, force: true }); });
  const manager = new TaskManager(history);
  const store = new TriggerStore(engineDb);
  let triggerId = 'bk';
  if (effect !== 'backup') {
    triggerId = store.armBulkEffect({ runId: 'run-1', effect, title: 'Bulk run', nextRunAt: new Date().toISOString() });
  } else {
    store.upsert({
      id: triggerId, title: 'Backup', description: '', source: 'cron', effect: 'backup',
      conditionJson: JSON.stringify({ schedule_cron: '0 3 * * *', watch_config: null }),
      paramsJson: '{}', status: 'open', enabled: true, retryCount: 0, confirmedAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: '2000-01-01T00:00:00.000Z',
    });
  }
  const engine = { getTaskManager: () => manager, getEngineDb: () => null, getMandateEnds: () => null } as unknown as Engine;
  const loop = new WorkerLoop(engine, {} as NotificationRouter, 60_000, undefined, { heartbeatMs: HEARTBEAT, ttlMs: TTL, bulkTtlMs: BULK_TTL });
  return { loop, manager, triggerId };
}

/** Another holder's lease, last renewed `ago` ms before `now`, for `ttl` (a bulk write's by default). */
function leaseByOther(manager: TaskManager, id: string, now: number, ago: number, ttl = BULK_TTL): string {
  const until = new Date(now - ago + ttl).toISOString();
  expect(manager.claimLease(id, 'a-process-that-is-gone', until, new Date(now - ago).toISOString())).not.toBe('held');
  return until;
}

describe('WorkerLoop.resumesAt', () => {
  it('names the end of a lease its holder stopped renewing', () => {
    const { loop, manager, triggerId } = harness();
    const now = Date.now();
    const until = leaseByOther(manager, triggerId, now, 3 * HEARTBEAT);
    expect(loop.resumesAt(triggerId, now)).toBe(until);
  });

  it('is null while the holder still renews it — another process is running the run', () => {
    const { loop, manager, triggerId } = harness();
    const now = Date.now();
    leaseByOther(manager, triggerId, now, HEARTBEAT);
    expect(loop.resumesAt(triggerId, now)).toBeNull();
  });

  it('draws the line at two missed renewals, not one and not three', () => {
    const now = Date.now();
    const below = harness();
    leaseByOther(below.manager, below.triggerId, now, 1.5 * HEARTBEAT);
    expect(below.loop.resumesAt(below.triggerId, now)).toBeNull();
    const above = harness();
    const until = leaseByOther(above.manager, above.triggerId, now, 2.5 * HEARTBEAT);
    expect(above.loop.resumesAt(above.triggerId, now)).toBe(until);
  });

  it('is null for a lease this loop holds — its run is running', async () => {
    const { loop, manager, triggerId } = harness();
    const now = Date.now();
    // Take the lease as this loop does, then let it go stale: still this loop's own run.
    const holder = (loop as unknown as { leaseHolder: string }).leaseHolder;
    expect(manager.claimLease(triggerId, holder, new Date(now - 3 * HEARTBEAT + BULK_TTL).toISOString(), new Date(now - 3 * HEARTBEAT).toISOString())).toBe('claimed');
    expect(loop.resumesAt(triggerId, now)).toBeNull();
  });

  it('is null for a free trigger, a lapsed lease and an unknown trigger', () => {
    const { loop, manager, triggerId } = harness();
    const now = Date.now();
    expect(loop.resumesAt(triggerId, now)).toBeNull();
    leaseByOther(manager, triggerId, now, BULK_TTL + 1_000);
    expect(loop.resumesAt(triggerId, now)).toBeNull();
    expect(loop.resumesAt('bulk-no-such-run', now)).toBeNull();
  });
});

describe('WorkerLoop.resumesAt draws the line from the lease of the trigger\'s effect', () => {
  it('a bulk write renewed just now reads as running, though a long lease would read it as standing still', () => {
    const { loop, manager, triggerId } = harness('bulk_apply');
    const now = Date.now();
    leaseByOther(manager, triggerId, now, 10_000);
    expect(loop.resumesAt(triggerId, now)).toBeNull();
  });

  it('a bulk write not renewed for three heartbeats reads as standing still', () => {
    const { loop, manager, triggerId } = harness('bulk_apply');
    const now = Date.now();
    const until = leaseByOther(manager, triggerId, now, 3 * HEARTBEAT);
    expect(loop.resumesAt(triggerId, now)).toBe(until);
  });

  it('a backup not renewed for three heartbeats reads as standing still under its long lease', () => {
    const { loop, manager, triggerId } = harness('backup');
    const now = Date.now();
    const until = leaseByOther(manager, triggerId, now, 3 * HEARTBEAT, TTL);
    expect(loop.resumesAt(triggerId, now)).toBe(until);
  });

  it('a preview (the read phase) not renewed for three heartbeats reads as standing still under the long lease', () => {
    const { loop, manager, triggerId } = harness('bulk_preview');
    const now = Date.now();
    const until = leaseByOther(manager, triggerId, now, 3 * HEARTBEAT, TTL);
    expect(loop.resumesAt(triggerId, now)).toBe(until);
  });

  it('a backup renewed just now reads as running', () => {
    const { loop, manager, triggerId } = harness('backup');
    const now = Date.now();
    leaseByOther(manager, triggerId, now, 10_000, TTL);
    expect(loop.resumesAt(triggerId, now)).toBeNull();
  });
});
