import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { TaskManager } from './task-manager.js';
import { BulkLedger, type PlannedTarget } from './bulk-ledger.js';
import { TriggerStore } from './trigger-store.js';
import { WorkerLoop } from './worker-loop.js';
import type { TargetWriter } from './bulk-apply.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';

/**
 * A bulk write's lease is short (four heartbeats), so a write whose engine process died mid-way is
 * taken over by another process within minutes instead of after the long lease. A loop that lost
 * the lease while it stood still sends nothing more: the send itself is fenced on the lease.
 * Two engine processes are two connections on one engine.db here, each with its own loop, task
 * manager and ledger; the external host is one shared writer.
 */

const HEARTBEAT = 30_000;
const TTL = 15 * 60_000;
const BULK_TTL = 4 * HEARTBEAT;

let dir: string;
const dbs: EngineDb[] = [];
const histories: RunHistory[] = [];
const loops: WorkerLoop[] = [];
const restores: Array<() => void> = [];

interface Process { engineDb: EngineDb; tm: TaskManager; ledger: BulkLedger; triggers: TriggerStore }

function process_(): Process {
  const engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  const history = new RunHistory(join(dir, 'history.db'));
  history.setVerbGraph(engineDb);
  dbs.push(engineDb);
  histories.push(history);
  return { engineDb, tm: new TaskManager(history), ledger: new BulkLedger(engineDb, null), triggers: new TriggerStore(engineDb) };
}

let a: Process;
let b: Process;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-lease-ttl-')));
  a = process_();
  b = process_();
});

afterEach(() => {
  for (const l of loops) l.stop();
  loops.length = 0;
  for (const r of restores.reverse()) r();
  restores.length = 0;
  for (const h of histories.splice(0)) h.close();
  for (const d of dbs.splice(0)) d.close();
  rmSync(dir, { recursive: true, force: true });
});

function approvedRun(n: number): { runId: string; tid: string; initial: Record<string, string> } {
  const initial: Record<string, string> = {};
  const targets: PlannedTarget[] = [];
  for (let i = 0; i < n; i++) {
    const key = `k${String(i).padStart(3, '0')}`;
    initial[key] = `v${String(i)}`;
    targets.push({ key, before: { absent: false, value: `v${String(i)}` }, after: `w${String(i)}` });
  }
  const s = a.ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets });
  const out = a.ledger.approve(s.id, { checksum: a.ledger.computeChecksum(s.id)! });
  if (!out.ok) throw new Error(out.reason);
  return { runId: s.id, tid: out.triggerId, initial };
}

/**
 * The external host. Each write reports its send through `onSend` right before the request
 * leaves; `sent` lists every request that left. The first write to `hangKey` stands still before
 * its send until `release()`: the loop that made it stands still (or its process died) there.
 */
function host(initial: Record<string, string>, hangKey: string | null): { writer: TargetWriter; sent: string[]; entered: Promise<void>; release: () => void } {
  const state = new Map(Object.entries(initial));
  const sent: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let entered!: () => void;
  const enteredP = new Promise<void>((r) => { entered = r; });
  let hung = false;
  const writer: TargetWriter = {
    reportsSend: true,
    async read(key) { return { absent: false, value: state.get(key)! }; },
    async write(key, after, onSend) {
      if (key === hangKey && !hung) {
        hung = true;
        entered();
        await gate;
      }
      onSend?.();
      sent.push(key);
      state.set(key, after.absent ? '' : after.value as string);
      return 'ok';
    },
  };
  return { writer, sent, entered: enteredP, release };
}

async function routeWriter(writer: TargetWriter): Promise<void> {
  const mod = await import('./bulk-apply.js');
  const spy = vi.spyOn(mod, 'bulkWriterFor').mockReturnValue(writer);
  restores.push(() => { spy.mockRestore(); });
}

function makeLoop(p: Process, lease?: { heartbeatMs: number; ttlMs: number; bulkTtlMs?: number }, backup?: () => Promise<unknown>): WorkerLoop {
  const engine = {
    getTaskManager: () => p.tm,
    getRunHistory: () => histories[0],
    getToolContext: () => ({ containment: null }),
    getBulkLedger: () => p.ledger,
    getBulkLedgerSwitchedOff: () => null,
    getDataStore: () => null,
    getUserConfig: () => ({}),
    getEngineDb: () => null,
    getMandateEnds: () => null,
    getPromptStore: () => null,
    getBackupManager: () => (backup ? { createBackup: backup, pruneBackups: () => {} } : null),
  } as unknown as Engine;
  const loop = new WorkerLoop(engine, { hasChannels: () => true, notify: vi.fn(async () => {}) } as unknown as NotificationRouter, 60_000, undefined, lease);
  loops.push(loop);
  return loop;
}

const leaseRow = (p: Process, tid: string) => p.engineDb.getDb().prepare('SELECT lease_holder, lease_until, lease_since, last_run_status FROM triggers WHERE id = ?')
  .get(tid) as { lease_holder: string | null; lease_until: string | null; lease_since: string | null; last_run_status: string | null };

function backupTrigger(p: Process, id: string): void {
  p.triggers.upsert({
    id, title: 'Backup', description: '', source: 'cron', effect: 'backup',
    conditionJson: JSON.stringify({ schedule_cron: '0 3 * * *', watch_config: null }),
    paramsJson: '{}', status: 'open', enabled: true, retryCount: 0, confirmedAt: '2026-01-01T00:00:00.000Z',
    nextRunAt: '2000-01-01T00:00:00.000Z',
  });
}

const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

describe('the run lease is as long as the effect needs', () => {
  it('a bulk write takes it for four heartbeats, a backup for the long lease', async () => {
    const { tid, initial } = approvedRun(2);
    const h = host(initial, 'k001');
    await routeWriter(h.writer);
    let backupStarted!: () => void;
    const backupRunning = new Promise<void>((r) => { backupStarted = r; });
    const backupGate = new Promise<void>(() => {});
    backupTrigger(a, 'bk');
    const loop = makeLoop(a, undefined, async () => { backupStarted(); await backupGate; return { success: true, path: '/tmp/none.db', duration_ms: 1 }; });
    await loop.tick();
    await h.entered;
    await backupRunning;
    const bulk = leaseRow(a, tid);
    expect(Date.parse(bulk.lease_until!) - Date.parse(bulk.lease_since!)).toBe(BULK_TTL);
    const backup = leaseRow(a, 'bk');
    expect(Date.parse(backup.lease_until!) - Date.parse(backup.lease_since!)).toBe(TTL);
    h.release();
  });

  it('apply and undo take the short lease; the read phase (preview, judge) and a backup the long one', () => {
    const store = a.triggers;
    const loop = makeLoop(a) as unknown as { takeLease(id: string, effect: string): string };
    const cases = [
      ['bulk_apply', BULK_TTL], ['bulk_undo', BULK_TTL], ['bulk_preview', TTL], ['bulk_judge', TTL],
    ] as const;
    for (const [effect, ttl] of cases) {
      const id = store.armBulkEffect({ runId: `run-${effect}`, effect, title: effect, nextRunAt: new Date().toISOString() });
      expect(loop.takeLease(id, effect)).toBe('claimed');
      const row = leaseRow(a, id);
      expect([effect, Date.parse(row.lease_until!) - Date.parse(row.lease_since!)]).toEqual([effect, ttl]);
    }
    backupTrigger(a, 'bk');
    expect(loop.takeLease('bk', 'backup')).toBe('claimed');
    const backup = leaseRow(a, 'bk');
    expect(Date.parse(backup.lease_until!) - Date.parse(backup.lease_since!)).toBe(TTL);
  });

  it('a bulk write renews it for its own lease, not the long one', async () => {
    const { tid, initial } = approvedRun(2);
    const h = host(initial, 'k001');
    await routeWriter(h.writer);
    const loop = makeLoop(a, { heartbeatMs: 50, ttlMs: TTL, bulkTtlMs: 10_000 });
    await loop.tick();
    await h.entered;
    const firstSince = leaseRow(a, tid).lease_since!;
    // A renewal moves the end, not the start: the end follows the renewal by the bulk lease.
    await vi.waitFor(() => expect(Date.parse(leaseRow(a, tid).lease_until!)).toBeGreaterThan(Date.parse(firstSince) + 10_000 + 40), { timeout: 5_000 });
    const renewedAt = Date.now();
    expect(Date.parse(leaseRow(a, tid).lease_until!)).toBeLessThanOrEqual(renewedAt + 10_000);
    h.release();
  });
});

describe('a bulk write whose process died is taken over after the short lease', () => {
  it('another process resumes it on its next tick and writes no target twice; the dead loop sends nothing after', async () => {
    const { runId, tid, initial } = approvedRun(3);
    const h = host(initial, 'k001');
    await routeWriter(h.writer);
    // The first process: renewals far apart, so once it stands still nothing renews its lease, as
    // after a kill. Its lease is short enough to lapse within the test.
    const dead = makeLoop(a, { heartbeatMs: 60_000, ttlMs: TTL, bulkTtlMs: 800 });
    await dead.tick();
    await h.entered;
    expect(h.sent).toEqual(['k000']);
    await sleep(900);
    // By the time the bulk lease lapsed, the dead loop's claim on its target is stale too
    // (`BULK_CLAIM_STALE_MS` is below the bulk lease): aged by hand here.
    a.engineDb.getDb().prepare('UPDATE bulk_targets SET claimed_at = ? WHERE run_id = ? AND seq = 1').run('2000-01-01T00:00:00.000Z', runId);

    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restores.push(() => { err.mockRestore(); });
    const next = makeLoop(b);
    await next.tick();
    await vi.waitFor(() => expect(leaseRow(b, tid).last_run_status).toBe('success'), { timeout: 10_000 });
    expect(b.ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 3 });
    expect(h.sent).toEqual(['k000', 'k001', 'k002']);

    // The first loop runs again: its send is fenced on the lease it lost and never leaves.
    h.release();
    await vi.waitFor(() => expect(err.mock.calls.some((c) => String(c[0]).includes('no longer holds its run lease'))).toBe(true), { timeout: 10_000 });
    expect(h.sent).toEqual(['k000', 'k001', 'k002']);
    expect(b.ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 3 });
  });

  it('a loop that stood still past its lease while its claim on the target held sends nothing: the lease is asked at the send', async () => {
    const { runId, tid, initial } = approvedRun(3);
    const h = host(initial, 'k001');
    await routeWriter(h.writer);
    const stalled = makeLoop(a, { heartbeatMs: 60_000, ttlMs: TTL, bulkTtlMs: 800 });
    await stalled.tick();
    await h.entered;
    await sleep(900);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restores.push(() => { err.mockRestore(); });
    // Another process takes the lease over; the stalled loop's claim on k001 is still fresh, so
    // the other loop leaves k001 alone and writes k002.
    const other = makeLoop(b);
    await other.tick();
    await vi.waitFor(() => expect(h.sent).toEqual(['k000', 'k002']), { timeout: 10_000 });
    await vi.waitFor(() => expect(leaseRow(b, tid).last_run_status).not.toBeNull(), { timeout: 10_000 });

    h.release();
    await vi.waitFor(() => expect(err.mock.calls.some((c) => String(c[0]).includes('no longer holds its run lease'))).toBe(true), { timeout: 10_000 });
    expect(h.sent).toEqual(['k000', 'k002']);
    expect(b.ledger.getStatus(runId)).toMatchObject({ applied: 2 });
  });

  it('a local writer that reports no send: the loop that stood still past its lease before the write writes nothing', async () => {
    const { runId, tid, initial } = approvedRun(3);
    const state = new Map(Object.entries(initial));
    const writes: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const enteredP = new Promise<void>((r) => { entered = r; });
    let hung = false;
    // The loop stands still in its read of k001, right before its write: the write itself
    // reports no send, so the lease is asked before it is called.
    await routeWriter({
      async read(key) {
        if (key === 'k001' && !hung) { hung = true; entered(); await gate; }
        return { absent: false, value: state.get(key)! };
      },
      async write(key, after) {
        writes.push(key);
        state.set(key, after.absent ? '' : after.value as string);
        return 'ok';
      },
    });
    const stalled = makeLoop(a, { heartbeatMs: 60_000, ttlMs: TTL, bulkTtlMs: 800 });
    await stalled.tick();
    await enteredP;
    await sleep(900);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    restores.push(() => { err.mockRestore(); });
    await makeLoop(b).tick();
    await vi.waitFor(() => expect(writes).toEqual(['k000', 'k002']), { timeout: 10_000 });
    await vi.waitFor(() => expect(leaseRow(b, tid).last_run_status).not.toBeNull(), { timeout: 10_000 });

    release();
    await vi.waitFor(() => expect(err.mock.calls.some((c) => String(c[0]).includes('no longer holds its run lease'))).toBe(true), { timeout: 10_000 });
    expect(writes).toEqual(['k000', 'k002']);
    expect(state.get('k001')).toBe('v1');
    expect(b.ledger.getStatus(runId)).toMatchObject({ applied: 2 });
  });
});

describe('already_running names when the lease of a run held elsewhere runs out', () => {
  it('a bulk write: within its short lease', async () => {
    const { tid, initial } = approvedRun(2);
    const h = host(initial, 'k001');
    await routeWriter(h.writer);
    await makeLoop(a).tick();
    await h.entered;
    const now = Date.now();
    const out = await makeLoop(b).runTriggerNow(tid);
    expect(out).toMatchObject({ ok: false, reason: 'already_running' });
    const until = Date.parse((out as { leaseUntil: string }).leaseUntil);
    expect(until).toBeGreaterThan(now);
    expect(until).toBeLessThanOrEqual(now + BULK_TTL);
    h.release();
  });

  it('a backup: within the long lease, past the short one', async () => {
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    backupTrigger(a, 'bk');
    await makeLoop(a, undefined, async () => { started(); await new Promise(() => {}); return null; }).tick();
    await running;
    const now = Date.now();
    const out = await makeLoop(b).runTriggerNow('bk');
    expect(out).toMatchObject({ ok: false, reason: 'already_running' });
    const until = Date.parse((out as { leaseUntil: string }).leaseUntil);
    expect(until).toBeGreaterThan(now + BULK_TTL);
    expect(until).toBeLessThanOrEqual(now + TTL);
  });
});
