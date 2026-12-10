import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { TaskManager } from './task-manager.js';
import { BulkLedger, BULK_HALT_REASONS, type PlannedTarget } from './bulk-ledger.js';
import { TriggerStore } from './trigger-store.js';
import { normalizeJudgeRule, judgeTemplate } from './bulk-judge-rule.js';
import { WorkerLoop } from './worker-loop.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';

/**
 * A bulk run's read phase (its preview or its judge) under the trigger's run lease. A loop that
 * lost that lease to another engine process (a second connection on the same engine.db here)
 * and then finds its read waiting leaves the trigger as the other loop has it; one whose read
 * threw, halted from inside, or was stopped by its owner leaves the run unhalted. A loop that
 * still holds its lease re-arms and halts as before.
 * Real stores throughout: the run history, the task manager, the trigger store and the ledger;
 * only the read itself is stubbed, so the test decides when the lease goes and how the read ends.
 */

const read = vi.hoisted(() => ({
  /** Called inside the stubbed read, before it answers. */
  during: (): void => {},
  /** How the stubbed read ends. `halts`: it halts the run from inside, as the read's own halt
   *  does (a time budget here), through the write the worker gave it; a judge with targets to
   *  read hands that to its read of the targets. */
  ends: 'pending' as 'pending' | 'throws' | 'halts' | 'gone',
  retryAt: 0,
}));

interface StubDeps {
  ledger: { haltPreview(runId: string, reason: typeof BULK_HALT_REASONS.timeBudget): void };
  underLease?: ((write: () => void) => boolean) | undefined;
  readTargets?: (() => Promise<unknown>) | undefined;
}

function stubbedRead(runId: string, deps: StubDeps): Promise<unknown> {
  if (read.ends === 'halts' && deps.readTargets) return deps.readTargets();
  read.during();
  if (read.ends === 'throws') return Promise.reject(new Error('the store refused the read'));
  if (read.ends === 'gone') return Promise.resolve({ status: 'halted', gone: true, summary: 'stopped' });
  if (read.ends === 'halts') {
    const write = (): void => { deps.ledger.haltPreview(runId, BULK_HALT_REASONS.timeBudget); };
    if (!deps.underLease) write();
    else if (!deps.underLease(write)) return Promise.resolve({ status: 'halted', displaced: true, summary: 'stopped' });
    return Promise.resolve({ status: 'halted', summary: 'halted' });
  }
  return Promise.resolve({ status: 'pending', summary: 'waiting for the host', retryAt: read.retryAt });
}

vi.mock('./bulk-preview.js', async (orig) => ({ ...(await orig<typeof import('./bulk-preview.js')>()), runBulkPreview: vi.fn(stubbedRead) }));
vi.mock('./bulk-judge.js', async (orig) => ({ ...(await orig<typeof import('./bulk-judge.js')>()), runBulkJudge: vi.fn(stubbedRead) }));
// What reaches the error tracker, by message.
const tracked = vi.hoisted(() => ({ messages: [] as string[] }));
vi.mock('./error-reporting.js', async (orig) => ({
  ...(await orig<typeof import('./error-reporting.js')>()),
  captureError: vi.fn((err: unknown) => { tracked.messages.push(err instanceof Error ? err.message : String(err)); }),
}));

let dir: string;
let engineDb: EngineDb;
let other: EngineDb;
let history: RunHistory;
let tm: TaskManager;
let ledger: BulkLedger;
let triggers: TriggerStore;
let otherTriggers: TriggerStore;
const loops: WorkerLoop[] = [];
const restores: Array<() => void> = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-worker-bulk-read-lease-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  other = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  history = new RunHistory(join(dir, 'history.db'));
  history.setVerbGraph(engineDb);
  tm = new TaskManager(history);
  ledger = new BulkLedger(engineDb, null);
  triggers = new TriggerStore(engineDb);
  otherTriggers = new TriggerStore(other);
  read.during = () => {};
  tracked.messages.length = 0;
  read.ends = 'pending';
  read.retryAt = Date.parse('2030-01-01T00:00:00.000Z');
});

afterEach(() => {
  for (const l of loops) l.stop();
  loops.length = 0;
  for (const r of restores.reverse()) r();
  restores.length = 0;
  other.close();
  engineDb.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A planned run and its read trigger, due now. `external`: a run on a host, whose judge reads its
 *  targets first. */
function readRun(effect: 'bulk_preview' | 'bulk_judge', external = false): { runId: string; tid: string } {
  const targets: PlannedTarget[] = [{ key: 'k000', before: { absent: false, value: 'v0' }, after: 'w0' }];
  const s = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets });
  // `planned`, as a run stands while its read phase reads it: the only phase a halt applies to.
  engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'planned' WHERE id = ?").run(s.id);
  if (external) engineDb.getDb().prepare("UPDATE bulk_runs SET target_system = 'http:shop.example.com' WHERE id = ?").run(s.id);
  const tid = triggers.armBulkEffect({ runId: s.id, effect, title: `Bulk read ${s.id}`, nextRunAt: new Date(Date.now() - 1000).toISOString() });
  return { runId: s.id, tid };
}

/** Another engine process takes the trigger's lease over once it lapsed. */
function anotherProcessTakesOver(tid: string): void {
  other.getDb().prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), tid);
  expect(otherTriggers.claimLease(tid, 'other-process', new Date(Date.now() + 15 * 60_000).toISOString(), new Date().toISOString())).not.toBe('held');
}

function makeLoop(opts: { switchedOff?: boolean; byOperator?: boolean; language?: 'de' | 'en' } = {}): { loop: WorkerLoop; notify: ReturnType<typeof vi.fn> } {
  const notify = vi.fn(async () => {});
  const engine = {
    getTaskManager: () => tm,
    getRunHistory: () => history,
    getToolContext: () => ({ containment: null }),
    getBulkLedger: () => (opts.switchedOff === true ? null : ledger),
    getBulkLedgerSwitchedOff: () => (opts.switchedOff === true ? ledger : null),
    // Who turned bulk runs off, where the test says: a stand-in without it reads as the owner.
    ...(opts.byOperator === undefined ? {} : { bulkOffByOperator: () => opts.byOperator }),
    ...(opts.language === undefined ? {} : { config: { language: opts.language } }),
    getApiStore: () => null,
    getSecretStore: () => null,
    getAuditLog: () => null,
    getDataStore: () => null,
    getUserConfig: () => ({}),
    getEngineDb: () => null,
    getMandateEnds: () => null,
    getPromptStore: () => null,
    getBackupManager: () => null,
    getHooks: () => [],
    client: {},
  } as unknown as Engine;
  const loop = new WorkerLoop(engine, { hasChannels: () => true, notify } as unknown as NotificationRouter, 60_000);
  loops.push(loop);
  return { loop, notify };
}

const trig = (tid: string) => engineDb.getDb().prepare('SELECT status, next_run_at, last_run_status, last_run_result, lease_holder FROM triggers WHERE id = ?')
  .get(tid) as { status: string; next_run_at: string | null; last_run_status: string | null; last_run_result: string | null; lease_holder: string | null };

/** Runs one tick and waits until the loop has recorded the read's end (booked or refused). */
async function tickUntilRecorded(loop: WorkerLoop): Promise<void> {
  const record = vi.spyOn(tm, 'recordTaskRun');
  restores.push(() => { record.mockRestore(); });
  await loop.tick();
  await vi.waitFor(() => expect(record).toHaveBeenCalled(), { timeout: 10_000 });
}

/** What the tests read of the log: the lines written to stderr. */
type LogSpy = { mock: { calls: unknown[][] } };

const lostLease = (err: LogSpy): number =>
  err.mock.calls.filter((c) => String(c[0]).includes('no longer holds its run lease')).length;

/** Waits until the loop has said once that it lost its lease. */
async function untilLostLease(loop: WorkerLoop, err: LogSpy): Promise<void> {
  await loop.tick();
  await vi.waitFor(() => expect(lostLease(err)).toBeGreaterThan(0), { timeout: 10_000 });
}

function silenceLog(): LogSpy {
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  restores.push(() => { err.mockRestore(); });
  return err;
}

describe.each(['bulk_preview', 'bulk_judge'] as const)('a %s loop and its trigger\'s run lease', (effect) => {
  it('a read that waits after another process took the lease leaves the trigger as that process has it, and logs that once', async () => {
    const { tid } = readRun(effect);
    let taken: ReturnType<typeof trig> | undefined;
    read.during = () => { anotherProcessTakesOver(tid); taken = trig(tid); };
    const err = silenceLog();
    const { loop, notify } = makeLoop();
    await tickUntilRecorded(loop);
    expect(taken?.lease_holder).toBe('other-process');
    expect(trig(tid)).toEqual(taken);
    expect(notify).not.toHaveBeenCalled();
    expect(err.mock.calls.filter((c) => String(c[0]).includes('no longer holds its run lease'))).toHaveLength(1);
  });

  it('a read that waits under its own lease re-arms the trigger for the read\'s retry time, and logs no lost lease', async () => {
    const { tid } = readRun(effect);
    const err = silenceLog();
    const { loop } = makeLoop();
    await tickUntilRecorded(loop);
    expect(trig(tid)).toMatchObject({ status: 'open', next_run_at: '2030-01-01T00:00:00.000Z' });
    expect(err.mock.calls.filter((c) => String(c[0]).includes('no longer holds its run lease'))).toHaveLength(0);
  });

  it('a read that throws after another process took the lease leaves the run unhalted and tells no one', async () => {
    const { runId, tid } = readRun(effect);
    read.ends = 'throws';
    let taken: ReturnType<typeof trig> | undefined;
    read.during = () => { anotherProcessTakesOver(tid); taken = trig(tid); };
    const err = silenceLog();
    const { loop, notify } = makeLoop();
    await loop.tick();
    await vi.waitFor(() => expect(err.mock.calls.some((c) => String(c[0]).includes('no longer holds its run lease'))).toBe(true), { timeout: 10_000 });
    expect(ledger.getStatus(runId)?.haltReason).toBeNull();
    expect(trig(tid)).toEqual(taken);
    expect(notify).not.toHaveBeenCalled();
    expect(err.mock.calls.filter((c) => String(c[0]).includes('no longer holds its run lease'))).toHaveLength(1);
  });

  it('a read that throws under its own lease halts the run as unavailable', async () => {
    const { runId } = readRun(effect);
    read.ends = 'throws';
    silenceLog();
    const { loop } = makeLoop();
    await tickUntilRecorded(loop);
    expect(ledger.getStatus(runId)?.haltReason).toBe(BULK_HALT_REASONS.unavailable);
  });

  it('a read that halts the run from inside after another process took the lease leaves the run unhalted, books nothing and tells no one', async () => {
    const { runId, tid } = readRun(effect);
    read.ends = 'halts';
    let taken: ReturnType<typeof trig> | undefined;
    read.during = () => { anotherProcessTakesOver(tid); taken = trig(tid); };
    const err = silenceLog();
    const record = vi.spyOn(tm, 'recordTaskRun');
    restores.push(() => { record.mockRestore(); });
    const { loop, notify } = makeLoop();
    await untilLostLease(loop, err);
    expect(ledger.getStatus(runId)?.haltReason).toBeNull();
    expect(trig(tid)).toEqual(taken);
    expect(record).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(lostLease(err)).toBe(1);
  });

  it('a read that halts the run from inside under its own lease halts it', async () => {
    const { runId } = readRun(effect);
    read.ends = 'halts';
    const err = silenceLog();
    const { loop } = makeLoop();
    await tickUntilRecorded(loop);
    expect(ledger.getStatus(runId)?.haltReason).toBe(BULK_HALT_REASONS.timeBudget);
    expect(lostLease(err)).toBe(0);
  });

  it('a read its owner stops after another process took the lease still halts the run as stopped by its owner, and books nothing', async () => {
    // The owner's stop reaches the loop that took the run over only by this halt: a read phase has
    // no stop mark of its own in the ledger.
    const { runId, tid } = readRun(effect);
    const { loop, notify } = makeLoop();
    let taken: ReturnType<typeof trig> | undefined;
    read.during = () => { anotherProcessTakesOver(tid); taken = trig(tid); expect(loop.stopTask(tid).kind).toBe('requested'); };
    const err = silenceLog();
    await untilLostLease(loop, err);
    expect(ledger.getStatus(runId)?.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
    expect(trig(tid)).toEqual(taken);
    expect(notify).not.toHaveBeenCalled();
    expect(lostLease(err)).toBe(1);
  });

  it('a read its owner stops after the loop that took it over listed the run leaves it planned and listed', async () => {
    const { runId, tid } = readRun(effect);
    const { loop } = makeLoop();
    read.during = () => {
      anotherProcessTakesOver(tid);
      other.getDb().prepare('UPDATE bulk_runs SET halt_reason = ? WHERE id = ?').run(BULK_HALT_REASONS.listed, runId);
      expect(loop.stopTask(tid).kind).toBe('requested');
    };
    const err = silenceLog();
    await untilLostLease(loop, err);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.listed });
  });

  it('the loop that took the run over ends a run the owner stopped in the other process as stopped, and tells no one', async () => {
    // This loop holds the lease; the loop the owner stopped, in the other process, wrote the halt.
    const { runId, tid } = readRun(effect);
    read.ends = 'gone';
    read.during = () => { new BulkLedger(other, null).haltPreview(runId, BULK_HALT_REASONS.stoppedByOwner); };
    const err = silenceLog();
    const { loop, notify } = makeLoop();
    await tickUntilRecorded(loop);
    expect(trig(tid).last_run_status).toBe('stopped');
    expect(trig(tid).last_run_result).toBe(effect === 'bulk_preview' ? 'Bulk preview stopped on your instruction.' : 'Bulk judge stopped on your instruction.');
    expect(notify).not.toHaveBeenCalled();
    expect(lostLease(err)).toBe(0);
  });

  it('the loop that took the run over ends a run the other process halted because the lynox team turned bulk runs off as stopped, and tells no one', async () => {
    // The other process's loop wrote the team's halt and told the owner; this one tells nobody again.
    const { tid, runId } = readRun(effect);
    read.ends = 'gone';
    read.during = () => { new BulkLedger(other, null).haltPreview(runId, BULK_HALT_REASONS.bulkRunsOff); };
    const err = silenceLog();
    const { loop, notify } = makeLoop();
    await tickUntilRecorded(loop);
    expect(trig(tid).last_run_status).toBe('stopped');
    expect(trig(tid).last_run_result).toBe(effect === 'bulk_preview' ? 'Bulk preview stopped: bulk runs turned off by the lynox team.' : 'Bulk judge stopped: bulk runs turned off by the lynox team.');
    expect(notify).not.toHaveBeenCalled();
    expect(lostLease(err)).toBe(0);
  });

  it('a read that finds its run moved on after another process took the lease books nothing, tells no one and says so once', async () => {
    const { runId, tid } = readRun(effect);
    read.ends = 'gone';
    read.during = () => {
      anotherProcessTakesOver(tid);
      other.getDb().prepare("UPDATE bulk_runs SET phase = 'previewed' WHERE id = ?").run(runId);
    };
    const err = silenceLog();
    const { loop, notify } = makeLoop();
    await untilLostLease(loop, err);
    expect(notify).not.toHaveBeenCalled();
    expect(trig(tid).last_run_status).toBeNull();
    expect(lostLease(err)).toBe(1);
  });

  it('a read its owner stops under its own lease halts the run as stopped by its owner', async () => {
    const { runId, tid } = readRun(effect);
    const { loop } = makeLoop();
    read.during = () => { expect(loop.stopTask(tid).kind).toBe('requested'); };
    const err = silenceLog();
    await tickUntilRecorded(loop);
    expect(ledger.getStatus(runId)?.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
    expect(lostLease(err)).toBe(0);
  });
});

describe('a bulk judge reading its run\'s targets and the trigger\'s run lease', () => {
  it('a read of the targets that halts after another process took the lease leaves the run unhalted and tells no one', async () => {
    const { runId, tid } = readRun('bulk_judge', true);
    read.ends = 'halts';
    read.during = () => { anotherProcessTakesOver(tid); };
    const err = silenceLog();
    const { loop, notify } = makeLoop();
    await untilLostLease(loop, err);
    expect(ledger.getStatus(runId)?.haltReason).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    expect(lostLease(err)).toBe(1);
  });

  it('a read of the targets that halts under its own lease halts the run', async () => {
    const { runId } = readRun('bulk_judge', true);
    read.ends = 'halts';
    silenceLog();
    const { loop } = makeLoop();
    await tickUntilRecorded(loop);
    expect(ledger.getStatus(runId)?.haltReason).toBe(BULK_HALT_REASONS.timeBudget);
  });
});

/**
 * Bulk runs turned off by the lynox team, not the owner (a pool instance restarted without the
 * control plane's flag): the read's next tick halts the run with the team's reason, records its own
 * result, and tells the owner alone, with the way to get bulk runs back.
 */
describe('a preview whose tick fires while the lynox team has turned bulk runs off', () => {
  it('halts the run with the team\'s reason, records the result and tells only the owner, in English', async () => {
    const { runId, tid } = readRun('bulk_preview');
    const { loop, notify } = makeLoop({ switchedOff: true, byOperator: true });
    await tickUntilRecorded(loop);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.bulkRunsOff });
    expect([trig(tid).last_run_status, trig(tid).last_run_result]).toEqual(['stopped', 'Bulk preview stopped: bulk runs turned off by the lynox team.']);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls[0]![0]).toMatchObject({
      title: '⏹ Preview stopped',
      body: 'Bulk runs turned off by the lynox team. If they should work here again, write to support@lynox.ai.',
      audience: 'owner',
    });
  });

  it('tells the owner in German on a German instance', async () => {
    readRun('bulk_preview');
    const { loop, notify } = makeLoop({ switchedOff: true, byOperator: true, language: 'de' });
    await tickUntilRecorded(loop);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls[0]![0]).toMatchObject({
      title: '⏹ Vorschau gestoppt',
      body: 'Massenläufe vom lynox-Team ausgeschaltet. Sollen sie hier wieder laufen, schreib an support@lynox.ai.',
      audience: 'owner',
    });
  });

  it('the owner\'s own off stays the owner\'s stop, without a push', async () => {
    const { runId, tid } = readRun('bulk_preview');
    const { loop, notify } = makeLoop({ switchedOff: true, byOperator: false });
    await tickUntilRecorded(loop);
    expect(ledger.getStatus(runId)?.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
    expect(trig(tid).last_run_result).toBe('Bulk preview stopped on your instruction.');
    await new Promise((r) => setTimeout(r, 20));
    expect(notify).not.toHaveBeenCalled();
  });
});

/**
 * A halt is one UPDATE and can throw itself (SQLITE_BUSY). The owner still hears the handler's
 * fixed sentence, never the raw error, and a stop's failed halt reaches the tracker (the judge's
 * by class only); the run, left planned and unhalted once its trigger ended, is halted by its next status
 * read, internal as external, and can then be started again.
 */
describe.each(['bulk_preview', 'bulk_judge'] as const)('a %s loop whose halt throws', (effect) => {
  const RAW = 'SQLITE_BUSY: database is locked near raw-halt-text';
  const haltThrows = (): void => {
    const spy = vi.spyOn(ledger, 'haltPreview').mockImplementation(() => { throw new Error(RAW); });
    restores.push(() => { spy.mockRestore(); });
  };
  /** The halt's error as the tracker gets it: as it is from the preview, by class from the judge. */
  const trackedHalt = effect === 'bulk_preview' ? RAW : 'bulk_judge call failed: Error';
  const untilTracked = async (): Promise<void> => {
    await vi.waitFor(() => expect(tracked.messages).toContain(trackedHalt), { timeout: 5_000 });
    if (effect === 'bulk_judge') expect(tracked.messages.join('\n')).not.toContain('SQLITE_BUSY');
  };

  /** An internal run as this effect reads it: a judge's run carries a rule and is started with its hash and a cost cap. */
  function internalRun(): { runId: string; tid: string } {
    if (effect === 'bulk_preview') return readRun(effect);
    const rule = normalizeJudgeRule({ rule: 'Write a short title.', schema: { title: { type: 'string', maxLength: 40 } } });
    const s = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A', title: 'a' } }, after: judgeTemplate(rule) }], judge: rule,
    });
    const started = ledger.resumePreview(s.id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(s.id)!.hash, costCapUsd: 1 });
    if (!started.ok) throw new Error(started.reason);
    return { runId: s.id, tid: started.triggerId };
  }

  it('a read that throws, then its halt: an internal run is halted by its next status read and starts again as this effect', async () => {
    const { runId, tid } = internalRun();
    read.ends = 'throws';
    haltThrows();
    silenceLog();
    const { loop } = makeLoop();
    await tickUntilRecorded(loop);
    expect(trig(tid).last_run_result).not.toContain('SQLITE_BUSY');
    for (const r of restores.splice(0)) r();
    // The trigger ended with the read: nothing is left to move the run.
    expect(triggers.isLive(tid)).toBe(false);
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.unavailable });
    const again = effect === 'bulk_preview'
      ? ledger.resumePreview(runId)
      : ledger.resumePreview(runId, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(runId)!.hash, costCapUsd: 1 });
    expect(again.ok).toBe(true);
    expect(triggers.isLive(tid)).toBe(true);
    const armed = engineDb.getDb().prepare('SELECT effect FROM triggers WHERE id = ?').get(tid) as { effect: string };
    expect(armed.effect).toBe(effect);
  });

  it('the owner\'s stop, then its halt: the fixed sentence is recorded as stopped, the error is tracked, and the run is halted by its next status read', async () => {
    const { runId, tid } = readRun(effect);
    const { loop } = makeLoop();
    read.during = () => { expect(loop.stopTask(tid).kind).toBe('requested'); };
    haltThrows();
    silenceLog();
    await tickUntilRecorded(loop);
    expect([trig(tid).last_run_status, trig(tid).last_run_result]).toEqual(['stopped', effect === 'bulk_preview' ? 'Bulk preview stopped on your instruction.' : 'Bulk judge stopped on your instruction.']);
    await untilTracked();
    for (const r of restores.splice(0)) r();
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.unavailable });
  });

  it('the lynox team\'s off, then its halt: the team\'s sentence is recorded, the error is tracked, and the owner is still told', async () => {
    const { runId, tid } = readRun(effect);
    haltThrows();
    silenceLog();
    const { loop, notify } = makeLoop({ switchedOff: true, byOperator: true });
    await tickUntilRecorded(loop);
    expect([trig(tid).last_run_status, trig(tid).last_run_result]).toEqual(['stopped', effect === 'bulk_preview' ? 'Bulk preview stopped: bulk runs turned off by the lynox team.' : 'Bulk judge stopped: bulk runs turned off by the lynox team.']);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(notify.mock.calls[0]![0])).not.toContain('SQLITE_BUSY');
    await untilTracked();
    for (const r of restores.splice(0)) r();
    expect(ledger.getStatus(runId)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.unavailable });
  });
});
