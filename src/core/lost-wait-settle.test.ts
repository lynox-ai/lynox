import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop, stopsOnLostLease, type ActiveTask } from './worker-loop.js';
import { WORKER_NOTICES } from './worker-notices.js';
import { RunAbortedError } from './agent.js';
import { runLeaseHeld } from './run-lease-gate.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { PromptStore } from './prompt-store.js';
import { MandateEnds } from './mandate-ends.js';
import { AuditLog } from './audit-log.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { nextOccurrence } from './cron-parser.js';
import { PLAN_ENDED_RESULT, setPlanPauseForTests } from './plan-pause.js';
import type { Engine } from './engine.js';
import type { Session } from './session.js';
import type { NotificationMessage, NotificationRouter } from './notification-router.js';

/**
 * A scheduled run that asked a question and lost its process does not start again from the top
 * when the answer comes. Once its lease ran out unrenewed it is recorded `interrupted` once, with
 * no retry; its question is closed and an answer detached; an occurrence of its own that came due
 * since it started runs once, without the answer.
 *
 * Two real worker loops on the same database files stand for two engine processes, each with its
 * own handles, over a real TaskManager, run history and prompt store; only the agent session is a
 * stub. A process that "died" is a loop whose run asked and is never woken again: the prompt
 * store's poll is the only way an answer given through another handle reaches a waiting run, and
 * that poll is a faked interval here, advanced only where a test says so.
 */

const H = 3600_000;
const CRON = '0 * * * *';
const PAST = '2026-01-05T09:00:00.000Z';
const ANSWER = 'Last week.';
const DISMISSED = '__dismissed__';
const INTERRUPTED = WORKER_NOTICES.en.interrupted;

const dirs: string[] = [];
const loops: WorkerLoop[] = [];
const closers: Array<() => void> = [];
let restorePause: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(async () => {
  // Every loop stops, and what its runs do on the way out lands, before any file is closed.
  for (const loop of loops.splice(0)) loop.stop();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  for (const c of closers.splice(0).reverse()) c();
  vi.useRealTimers();
  vi.restoreAllMocks();
  restorePause?.();
  restorePause = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Script = (text: string) => Promise<string>;

interface Proc {
  loop: WorkerLoop;
  history: RunHistory;
  tm: TaskManager;
  db: ReturnType<EngineDb['getDb']>;
  prompts: PromptStore;
  /** The text of every agent turn this process started, in order. */
  turns: string[];
  /** What each question of this process's runs was answered with, in order. */
  answers: string[];
  /** Whether a run of this process finished its turn. */
  finished: number;
  notify: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  /** What the run's turn does; replaced by a test. */
  script: Script;
  ask: (question: string) => Promise<string>;
}

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-lost-wait-'));
  dirs.push(dir);
  return dir;
}

/** One engine process on the files in `dir`. Its runs ask one question unless told otherwise. */
function boot(dir: string, heartbeatMs = 60_000): Proc {
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const tm = new TaskManager(history);
  const prompts = new PromptStore(history.getDb());
  const ends = new MandateEnds(engineDb.getDb());
  const audit = new AuditLog(engineDb.getDb());
  const abort = vi.fn();
  const session = {
    sessionId: `thread-${dirs.length}-${Math.random().toString(36).slice(2, 8)}`, _recreateAgent: vi.fn(), getAgent: () => null, getLastRunStop: () => null,
    promptUser: undefined as ((q: string) => Promise<string>) | undefined,
    abort,
    run: vi.fn(async (text: string) => {
      const out = await p.script(text);
      p.finished += 1;
      return out;
    }),
  };
  const threadStore = { getThread: () => undefined, isDeleted: () => false };
  const engine = {
    getTaskManager: () => tm,
    getToolContext: () => ({ containment: null }),
    createSession: () => session as unknown as Session,
    getPromptStore: () => prompts,
    getRunHistory: () => history,
    getThreadStore: () => threadStore,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: () => null,
    escalationReporter: () => () => {},
    getEngineDb: () => engineDb,
    getMandateEnds: () => ends,
    getAuditLog: () => audit,
  } as unknown as Engine;
  const notify = vi.fn(async (_m: NotificationMessage) => []);
  const router = { hasChannels: () => true, notify } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000, 300_000, { heartbeatMs, ttlMs: 15 * 60_000 });
  loops.push(loop);
  const p: Proc = {
    loop, history, tm, db: engineDb.getDb(), prompts, turns: [], answers: [], finished: 0, notify, abort,
    ask: (question) => session.promptUser!(question),
    script: async (text) => {
      p.turns.push(text);
      p.answers.push(await p.ask('Which week?'));
      return 'done';
    },
  };
  return p;
}

/** A turn that does its work and asks nothing. */
const plain = (p: Proc): Script => async (text) => { p.turns.push(text); return 'done'; };

/** The owner's stamped agent plan: an hourly cron, or a one-shot. Due now unless told otherwise. */
function plan(p: Proc, over: { once?: boolean; maxRetries?: number; nextRunAt?: string } = {}): void {
  p.history.insertTrigger({
    id: 'p', title: 'Hourly report', source: over.once === true ? 'manual' : 'cron', effect: 'run_agent',
    ...(over.once === true ? {} : { scheduleCron: CRON }),
    nextRunAt: over.nextRunAt ?? PAST,
    ...(over.maxRetries !== undefined ? { maxRetries: over.maxRetries } : {}),
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner',
  });
}

interface Row {
  status: string; next_run_at: string | null; last_run_status: string | null; last_run_result: string | null;
  retry_count: number | null; lease_holder: string | null; lease_until: string | null; lease_since: string | null;
}
function row(p: Proc): Row {
  return p.db.prepare('SELECT status, next_run_at, last_run_status, last_run_result, retry_count, lease_holder, lease_until, lease_since FROM triggers WHERE id = ?').get('p') as Row;
}

/** The trigger's newest question, whatever became of it. */
function question(p: Proc): { id: string; status: string; closed_reason: string | null; trigger_id: string | null } {
  return p.history.getDb().prepare('SELECT id, status, closed_reason, trigger_id FROM pending_prompts ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as never;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond(), what).toBe(true);
}

async function tick(p: Proc): Promise<void> {
  await p.loop.tick();
  await settle();
}

/** `p`'s tick starts the due run, which asks and parks: from here it is never woken unless a test advances the poll. */
async function askAndPark(p: Proc): Promise<void> {
  await p.loop.tick();
  await until(() => row(p).status === 'waiting' && question(p)?.status === 'pending', 'the run asked and parked');
}

/** The lease runs out without a renewal; `since` moves the lost run's start back. */
function lapse(p: Proc, since?: number): void {
  p.db.prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), 'p');
  if (since !== undefined) p.db.prepare('UPDATE triggers SET lease_since = ? WHERE id = ?').run(new Date(since).toISOString(), 'p');
}

/** The pushes with a title that starts with `mark`. */
const pushes = (p: Proc, mark: string): NotificationMessage[] => p.notify.mock.calls.map(([m]) => m as NotificationMessage).filter((m) => m.title.startsWith(mark));
const told = (p: Proc): NotificationMessage[] => pushes(p, '⚠').filter((m) => m.body === INTERRUPTED);

/** Wake the waits of every process: the prompt store's poll. */
async function poll(): Promise<void> {
  await vi.advanceTimersByTimeAsync(30_000);
  await settle();
}

describe('a run that asked and lost its process', () => {
  it('a cron: nothing happens while its lease lives; after it ran out the run is recorded interrupted and told once, the answer detached, and the occurrence due since its start runs once without it', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL), 'answered through the other process').toBe(true);
    await tick(b);
    await tick(b);
    expect(row(b).status, 'while the lease lives, the row stays parked').toBe('waiting');
    expect(b.prompts.getAnsweredForTrigger('p'), 'and the answer stays attached').toBeDefined();
    expect(b.turns, 'nothing ran').toEqual([]);
    lapse(a, Date.now() - 2 * H);
    await tick(b);
    const lost = row(b);
    expect(lost.last_run_status, 'recorded interrupted').toBe('interrupted');
    expect(lost.lease_holder, 'its lease cleared').toBeNull();
    expect(told(b), 'told once').toHaveLength(1);
    expect(b.prompts.getAnsweredForTrigger('p'), 'the answer detached').toBeUndefined();
    expect(Date.parse(lost.next_run_at!), 'the occurrence since its start is due').toBeLessThanOrEqual(Date.now());
    await tick(b);
    await tick(b);
    expect(b.turns, 'that occurrence ran once').toHaveLength(1);
    expect(b.turns[0], 'without the answer').not.toContain(ANSWER);
    expect(a.turns, 'what came before the question ran once').toHaveLength(1);
    expect(told(b), 'and was told no second time').toHaveLength(1);
  });

  it('a lost run tells its owner it was interrupted and every mandate only that it ended, nothing else', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a, { once: true });
    await askAndPark(a);
    lapse(a);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    const sent = b.notify.mock.calls.map(([m]) => m as NotificationMessage);
    expect(sent.map((m) => [m.audience, m.body]), 'one push each, by audience, and no other').toEqual([
      ['owner', INTERRUPTED],
      ['all_mandates', WORKER_NOTICES.en.runEndForMandates('interrupted')],
    ]);
    expect(sent.every((m) => m.taskId === 'p'), 'both of this run').toBe(true);
  });

  it('a lost run a store erasure overlapped is booked as erased and told to nobody', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a);
    // An erasure that overlaps the run holding the lease, read as the real check reads it: from
    // the lease's start, so it says no once the lease is cleared.
    const leaseSince = (): unknown => (b.db.prepare('SELECT lease_since FROM triggers WHERE id = ?').get('p') as { lease_since: string | null }).lease_since;
    vi.spyOn(b.history, 'erasureOverlapsRun').mockImplementation(() => leaseSince() !== null);
    await tick(b);
    expect(row(b).last_run_status, 'recorded interrupted').toBe('interrupted');
    expect(row(b).lease_holder, 'its lease cleared').toBeNull();
    expect(b.notify.mock.calls, 'no push, to anyone').toEqual([]);
  });

  it('a cron without an answer: its question is closed as a lost run of a schedule', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    expect(question(b)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_scheduled' });
  });

  it('a one-shot with retries is recorded interrupted, is not retried and is never due again; its question is closed as a lost one-shot', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a, { once: true, maxRetries: 3 });
    await askAndPark(a);
    lapse(a);
    await tick(b);
    const ended = row(b);
    expect([ended.last_run_status, ended.status, ended.next_run_at, ended.retry_count ?? 0]).toEqual(['interrupted', 'failed', null, 0]);
    expect(question(b)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_one_shot' });
    await tick(b);
    await tick(b);
    expect(b.turns, 'never run again on its own').toEqual([]);
  });

  it('"Run now" on that ended one-shot starts it and runs it', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a, { once: true });
    await askAndPark(a);
    lapse(a);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    expect(await b.loop.runTriggerNow('p')).toEqual({ ok: true });
    await settle();
    expect(b.turns, 'it ran').toHaveLength(1);
    expect(row(b).last_run_status).toBe('success');
  });

  it('a run by hand before the plan\'s own time: that time is kept, and the plan stays due for it', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    const later = new Date(Date.now() + H).toISOString();
    plan(a, { once: true, nextRunAt: later });
    expect(await a.loop.runTriggerNow('p')).toEqual({ ok: true });
    await until(() => row(a).status === 'waiting', 'the hand run asked and parked');
    lapse(a, Date.now() - 2 * H);
    await tick(b);
    const kept = row(b);
    expect(kept.last_run_status).toBe('interrupted');
    expect(kept.next_run_at, 'its own time kept').toBe(later);
    expect(kept.status, 'open, so the time still runs it').toBe('open');
  });

  it('a live run in another process takes the answer itself: the other loop neither re-arms nor records it, and the run records once', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    const aRecords = vi.spyOn(a.tm, 'recordTaskRun');
    const bRecords = vi.spyOn(b.tm, 'recordTaskRun');
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    await tick(b);
    await tick(b);
    expect(row(b).status, 'not re-armed').toBe('waiting');
    expect(b.turns, 'not run there').toEqual([]);
    await poll();
    await until(() => a.finished === 1, 'the live run finished');
    expect(a.answers, 'with the answer').toEqual([ANSWER]);
    expect(row(a).last_run_status).toBe('success');
    expect(aRecords, 'recorded once').toHaveBeenCalledTimes(1);
    expect(bRecords, 'and never by the other loop').not.toHaveBeenCalled();
    expect(told(b)).toEqual([]);
  });

  it('a live run of the same loop: the re-arm leaves it, and the run takes the answer from its own wait', async () => {
    const dir = newDir();
    const a = boot(dir);
    const other = boot(dir);
    plan(a);
    await askAndPark(a);
    expect(other.prompts.answerUser(question(other).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    const before = row(a).next_run_at;
    await a.loop.tick();
    expect(row(a).status, 'the re-arm left it parked').toBe('waiting');
    expect(row(a).next_run_at, 'and did not make it due').toBe(before);
    await poll();
    await until(() => a.finished === 1, 'the run finished');
    expect(a.answers).toEqual([ANSWER]);
    expect(a.turns, 'in the same run').toHaveLength(1);
  });

  it('a run that recorded its end at shutdown and released its lease: the answer re-arms it and the next run takes it', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    a.loop.stop();
    await until(() => row(a).lease_holder === null && row(a).last_run_status === 'failed', 'the shutdown recorded the run and released its lease');
    expect(row(a).status, 'the question kept for the next process').toBe('waiting');
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    await tick(b);
    await tick(b);
    expect(b.turns, 'the next run ran').toHaveLength(1);
    expect(b.turns[0], 'with the answer').toContain(ANSWER);
    expect(row(b).last_run_status).not.toBe('interrupted');
  });

  it('a run that recorded its end but left a lapsed lease: the answer re-arms it as before, and it is not recorded interrupted', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    a.loop.stop();
    await until(() => row(a).lease_holder === null && row(a).last_run_status === 'failed', 'recorded and released');
    // The lease is left behind as a release that failed leaves it: older than the recorded end.
    a.db.prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?')
      .run('gone', new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - H).toISOString(), 'p');
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    await tick(b);
    await tick(b);
    expect(b.turns).toHaveLength(1);
    expect(b.turns[0]).toContain(ANSWER);
    expect(row(b).last_run_status).not.toBe('interrupted');
  });

  it('an end recorded at the very moment the lease was taken counts as unrecorded: the run is recorded interrupted', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a);
    a.db.prepare('UPDATE triggers SET last_run_at = lease_since WHERE id = ?').run('p');
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    await tick(b);
    expect(b.turns.join(''), 'the answer was not taken').not.toContain(ANSWER);
  });

  it('a recording that throws rolls the whole settle back; the next tick records it once, scheduled from the lost run\'s start', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    const since = Date.now() - 2 * H;
    lapse(a, since);
    const leaseSince = row(a).lease_since!;
    vi.spyOn(b.tm, 'recordTaskRun').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    await tick(b);
    const rolledBack = row(b);
    expect(rolledBack.status, 'still parked').toBe('waiting');
    expect(rolledBack.last_run_status, 'nothing recorded').toBeNull();
    expect(rolledBack.lease_since, 'the lease as it was').toBe(leaseSince);
    expect(question(b).status, 'the question still open').toBe('pending');
    expect(told(b), 'nothing told').toEqual([]);
    await tick(b);
    const settled = row(b);
    expect(settled.last_run_status).toBe('interrupted');
    expect(settled.next_run_at, 'counted from the lost run\'s start').toBe(nextOccurrence(CRON, new Date(leaseSince)).toISOString());
    expect(told(b), 'told once').toHaveLength(1);
  });

  it('a wait whose deadline passed too ends interrupted with no retry, not failed', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a, { once: true, maxRetries: 3 });
    await askAndPark(a);
    lapse(a);
    a.db.prepare('UPDATE triggers SET waiting_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), 'p');
    await tick(b);
    const ended = row(b);
    expect([ended.last_run_status, ended.next_run_at, ended.retry_count ?? 0]).toEqual(['interrupted', null, 0]);
    await tick(b);
    expect(b.turns).toEqual([]);
  });

  it('two loops on the same files record it once and tell it once', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    const c = boot(dir);
    b.script = plain(b);
    c.script = plain(c);
    plan(a);
    await askAndPark(a);
    lapse(a);
    const bRecords = vi.spyOn(b.tm, 'recordTaskRun');
    const cRecords = vi.spyOn(c.tm, 'recordTaskRun');
    await Promise.all([b.loop.tick(), c.loop.tick()]);
    await settle();
    expect(row(b).last_run_status).toBe('interrupted');
    expect(bRecords.mock.calls.length + cRecords.mock.calls.length, 'one recording').toBe(1);
    expect(told(b).length + told(c).length, 'one notice').toBe(1);
  });

  it('a holder that renews between the selection and the transaction keeps its run: nothing is recorded and its question stays open', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    plan(a);
    await askAndPark(a);
    lapse(a);
    const now = new Date().toISOString();
    expect(b.tm.getLostWaiting(now).map((t) => t.id), 'selected').toEqual(['p']);
    a.db.prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() + 15 * 60_000).toISOString(), 'p');
    const book = vi.fn();
    expect(b.tm.settleLostWait('p', now, book)).toEqual({ settled: false });
    expect(book, 'nothing recorded').not.toHaveBeenCalled();
    expect(row(b).status).toBe('waiting');
    expect(question(b).status, 'its question stays open').toBe('pending');
  });
});

describe('what the lost-wait sweep leaves as it is', () => {
  /** A parked row whose asking run's lease lapsed, written directly: what a dead process leaves. */
  function deadAsking(p: Proc, over: { createdBy?: string; confirmed?: boolean; source?: string; handRun?: boolean } = {}): void {
    p.history.insertTrigger({
      id: 'p', title: 'Hourly report', source: 'cron', effect: 'run_agent', scheduleCron: CRON, nextRunAt: PAST,
      ...(over.confirmed === false ? {} : { confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner' }),
      createdBy: over.createdBy ?? 'owner',
      ...(over.createdBy?.startsWith('mandate:') === true ? { createdMandateId: 'g-eva' } : {}),
    });
    if (over.source !== undefined) p.db.prepare('UPDATE triggers SET source = ? WHERE id = ?').run(over.source, 'p');
    const asked = p.prompts.insertAskUser('thread-dead', 'Which week?', undefined, undefined, undefined, undefined, 'p',
      { principal: OWNER_PRINCIPAL, ...(over.handRun === true ? { handRun: true } : {}) });
    p.history.updateTrigger('p', { status: 'waiting', waitingUntil: p.prompts.getById(asked)!.expires_at });
    p.db.prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?')
      .run('dead', new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - H).toISOString(), 'p');
  }

  it('the control: such a row is recorded interrupted', async () => {
    const b = boot(newDir());
    b.script = plain(b);
    deadAsking(b);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
  });

  it('a plan waiting for the owner\'s stamp is not selected, and stays parked with its question open', async () => {
    const b = boot(newDir());
    deadAsking(b, { createdBy: 'mandate:eva@x.ch', confirmed: false });
    expect(b.tm.getLostWaiting()).toEqual([]);
    await tick(b);
    expect(row(b).status).toBe('waiting');
    expect(row(b).last_run_status).toBeNull();
    expect(question(b).status).toBe('pending');
  });

  it('a plan whose latest question a test run by hand asked is skipped, and stays parked with its question open', async () => {
    const b = boot(newDir());
    deadAsking(b, { handRun: true });
    expect(b.tm.getLostWaiting().map((t) => t.id), 'selected by the store').toEqual(['p']);
    await tick(b);
    expect(row(b).status).toBe('waiting');
    expect(row(b).last_run_status).toBeNull();
    expect(question(b).status).toBe('pending');
  });

  it('an answered question a test run by hand asked is re-armed as before, though the lease it was asked under lives', async () => {
    const b = boot(newDir());
    b.script = plain(b);
    deadAsking(b, { handRun: true });
    b.db.prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() + 10 * 60_000).toISOString(), 'p');
    expect(b.tm.heldByAskingRun('p'), 'held by the run that asked').toBe(true);
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    await b.loop.tick();
    expect(row(b).status, 'its wait ended by the answer').not.toBe('waiting');
  });

  it('a trigger whose runs come from events (a webhook, an inbox event) is not selected', () => {
    for (const source of ['webhook', 'inbox_event']) {
      const b = boot(newDir());
      deadAsking(b, { source });
      expect(b.tm.getLostWaiting(), source).toEqual([]);
      expect(b.tm.isLostWait('p'), source).toBe(false);
    }
  });

  it('a watch, which never parks, is never selected: its lapsed run is the dispatch\'s, as any lost run is', () => {
    const b = boot(newDir());
    b.history.insertTrigger({ id: 'p', title: 'Page watch', source: 'watch', effect: 'run_agent', watchConfig: '{"url":"https://example.com","interval_minutes":60}', nextRunAt: PAST, confirmedAt: '2026-01-01T00:00:00.000Z', createdBy: 'owner' });
    b.db.prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?')
      .run('dead', new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - H).toISOString(), 'p');
    expect(b.tm.getLostWaiting()).toEqual([]);
  });

  it('"Run now" on a plan whose question a test run by hand asked is still refused as awaiting its answer, and changes nothing', async () => {
    const b = boot(newDir());
    deadAsking(b, { handRun: true });
    expect(await b.loop.runTriggerNow('p')).toEqual({ ok: false, reason: 'awaiting_answer' });
    expect(row(b).status).toBe('waiting');
    expect(row(b).last_run_status).toBeNull();
  });

  it('the dispatch leaves the question of a run another process holds', async () => {
    const b = boot(newDir());
    b.script = plain(b);
    plan(b);
    // The last run was recorded interrupted, and the row is due again.
    b.db.prepare("UPDATE triggers SET last_run_status = 'interrupted', last_run_at = ? WHERE id = ?").run(new Date(Date.now() - 2 * H).toISOString(), 'p');
    // After this tick read the due rows, another process takes the lease, starts the run and asks.
    vi.spyOn(b.tm, 'getLostWaiting').mockImplementationOnce(() => {
      b.db.prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?')
        .run('other', new Date(Date.now() + 15 * 60_000).toISOString(), new Date().toISOString(), 'p');
      b.prompts.insertAskUser('thread-other', 'Which week?', undefined, undefined, undefined, undefined, 'p', { principal: OWNER_PRINCIPAL });
      return [];
    });
    await tick(b);
    expect(b.turns, 'not run here').toEqual([]);
    expect(question(b).status, 'its question stays open').toBe('pending');
  });
});

describe('"Run now" on a run lost while it asked', () => {
  it('records it first, closes its question, and starts a run by hand without the answer', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a);
    expect(await b.loop.runTriggerNow('p')).toEqual({ ok: true });
    await settle();
    expect(told(b), 'the lost run told').toHaveLength(1);
    expect(question(b)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_scheduled' });
    expect(b.turns, 'the run by hand ran').toHaveLength(1);
    expect(row(b).last_run_status).toBe('success');
  });

  it('with an answer given: the run by hand does not take it, and the answer is detached', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    lapse(a);
    expect(await b.loop.runTriggerNow('p')).toEqual({ ok: true });
    await settle();
    expect(b.turns).toHaveLength(1);
    expect(b.turns[0]).not.toContain(ANSWER);
    expect(b.prompts.getAnsweredForTrigger('p')).toBeUndefined();
  });
});

describe('when closing the question fails after the commit', () => {
  it('the run is still recorded and the failure logged, and the next dispatch closes the question before its run starts', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a, Date.now() - 2 * H);
    vi.spyOn(b.prompts, 'expirePendingForTrigger').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    const log = vi.spyOn(process.stderr, 'write');
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    expect(question(b).status, 'left open').toBe('pending');
    expect(log.mock.calls.some(([line]) => String(line).includes('closing the question of the lost run of p failed')), 'logged').toBe(true);
    await tick(b);
    expect(question(b)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_scheduled' });
    expect(b.turns, 'then the due run ran').toHaveLength(1);
  });

  it('an answer that came in meanwhile is detached by the next dispatch and not taken', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a, Date.now() - 2 * H);
    vi.spyOn(b.prompts, 'expirePendingForTrigger').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL), 'answered after the commit').toBe(true);
    await tick(b);
    expect(b.turns).toHaveLength(1);
    expect(b.turns[0], 'not taken').not.toContain(ANSWER);
    expect(b.prompts.getAnsweredForTrigger('p'), 'detached').toBeUndefined();
  });
});

describe('a paused plan whose asking run was lost', () => {
  it('is recorded stopped with its time kept, its question closed as paused, and no interrupted notice is sent', async () => {
    restorePause = setPlanPauseForTests(true);
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    a.db.prepare('UPDATE triggers SET paused_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), 'p');
    const before = row(a).next_run_at;
    lapse(a, Date.now() - 2 * H);
    await tick(b);
    const paused = row(b);
    expect(paused.last_run_status).toBe('stopped');
    expect(paused.last_run_result).toBe(PLAN_ENDED_RESULT);
    expect(paused.next_run_at, 'its time kept').toBe(before);
    expect(paused.lease_holder).toBeNull();
    expect(question(b)).toMatchObject({ status: 'expired', closed_reason: 'plan_paused' });
    expect(told(b), 'no interrupted notice').toEqual([]);
  });
});

describe('a run taken for lost while it waited (it still lives)', () => {
  it('books nothing when it ends and tells nothing: no failure push, no retry', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a, { once: true, maxRetries: 3 });
    await askAndPark(a);
    lapse(a);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    await poll();
    await until(() => a.finished === 1, 'the run went on and ended');
    expect(a.answers, 'its wait ended unanswered').toEqual([DISMISSED]);
    const after = row(a);
    expect([after.last_run_status, after.last_run_result, after.retry_count ?? 0, after.next_run_at]).toEqual(['interrupted', INTERRUPTED, 0, null]);
    expect(pushes(a, '✗'), 'no failure push').toEqual([]);
  });

  it('ending in an error, it books nothing and tells nothing either', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    a.script = async (text) => {
      a.turns.push(text);
      a.answers.push(await a.ask('Which week?'));
      throw new Error('provider down');
    };
    plan(a, { once: true, maxRetries: 3 });
    await askAndPark(a);
    lapse(a);
    await tick(b);
    await poll();
    await until(() => a.answers.length === 1, 'the run went on');
    await settle();
    const after = row(a);
    expect([after.last_run_status, after.retry_count ?? 0]).toEqual(['interrupted', 0]);
    expect(pushes(a, '✗'), 'no failure push').toEqual([]);
  });

  it('asking again, it does not park: the new question is closed as a lost run, nobody is asked, and the run is aborted', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    a.script = async (text) => {
      a.turns.push(text);
      a.answers.push(await a.ask('Which week?'));
      a.answers.push(await a.ask('Which day?'));
      return 'done';
    };
    plan(a);
    await askAndPark(a);
    lapse(a);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    await poll();
    await until(() => a.finished === 1, 'the run ended');
    expect(a.answers).toEqual([DISMISSED, DISMISSED]);
    expect(question(a)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_scheduled' });
    expect(pushes(a, '❓'), 'only the first question was pushed').toHaveLength(1);
    expect(row(a).status, 'not parked again').not.toBe('waiting');
    expect(a.abort, 'aborted').toHaveBeenCalled();
    expect(row(a).last_run_status).toBe('interrupted');
    expect(pushes(a, '✗')).toEqual([]);
  });

  it('leaves the wait of the run that came after it standing', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    plan(a);
    await askAndPark(a);
    lapse(a, Date.now() - 2 * H);
    await tick(b);
    expect(row(b).last_run_status).toBe('interrupted');
    await b.loop.tick();
    await until(() => row(b).status === 'waiting' && question(b).status === 'pending', 'the next run asked and parked');
    const holder = row(b).lease_holder;
    expect(holder).not.toBeNull();
    await poll();
    await until(() => a.finished === 1, 'the lost run went on and ended');
    expect(row(b).status, 'the next run\'s wait stands').toBe('waiting');
    expect(row(b).lease_holder).toBe(holder);
    expect(question(b).status).toBe('pending');
  });
});

describe('a run whose park finds its lease gone', () => {
  it('on its first park: it books no failed end, asks nobody, closes its question as a lost run and is aborted', async () => {
    const dir = newDir();
    const a = boot(dir);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    a.script = async (text) => {
      a.turns.push(text);
      await gate;
      a.answers.push(await a.ask('Which week?'));
      return 'done';
    };
    plan(a);
    await a.loop.tick();
    await until(() => a.turns.length === 1, 'the run started');
    a.db.prepare('UPDATE triggers SET lease_holder = ?, lease_until = ? WHERE id = ?').run('other', new Date(Date.now() + 15 * 60_000).toISOString(), 'p');
    open();
    await until(() => a.finished === 1, 'the run ended');
    await settle();
    expect(a.answers).toEqual([DISMISSED]);
    expect(row(a).last_run_status, 'no end booked').toBeNull();
    expect(row(a).status, 'not parked').not.toBe('waiting');
    expect(question(a)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_scheduled' });
    expect(pushes(a, '❓'), 'nobody asked').toEqual([]);
    expect(pushes(a, '✗'), 'no failure push').toEqual([]);
    expect(a.abort).toHaveBeenCalled();
    expect(row(a).lease_holder, 'the other holder keeps its lease').toBe('other');
  });

  it('a schedule deleted before its run asks: the question is asked as before, with no lost-run reason', async () => {
    const dir = newDir();
    const a = boot(dir);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    a.script = async (text) => {
      a.turns.push(text);
      await gate;
      a.answers.push(await a.ask('Which week?'));
      return 'done';
    };
    plan(a);
    await a.loop.tick();
    await until(() => a.turns.length === 1, 'the run started');
    a.db.prepare('DELETE FROM triggers WHERE id = ?').run('p');
    open();
    await until(() => question(a)?.status === 'pending', 'the question was asked');
    expect(question(a).closed_reason).toBeNull();
    expect(pushes(a, '❓'), 'and pushed').toHaveLength(1);
    expect(a.abort).not.toHaveBeenCalled();
  });
});

describe('a wait whose deadline passes while the lease of the run that asked lives', () => {
  /** The question's deadline and the row's wait both run out now, as one number (the park reads one off the other). */
  function deadlinePasses(p: Proc): void {
    const past = new Date(Date.now() - 1000).toISOString();
    p.history.getDb().prepare('UPDATE pending_prompts SET expires_at = ? WHERE id = ?').run(past, question(p).id);
    p.db.prepare('UPDATE triggers SET waiting_until = ? WHERE id = ?').run(past, 'p');
  }

  it('a wait whose deadline passes while the lease of the run that asked still lives is left by the expiry sweep, and recorded interrupted without retry once the lease runs out, its answer detached', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a, { once: true, maxRetries: 3 });
    await askAndPark(a);
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    deadlinePasses(a);
    expect(b.tm.getExpiredWaitingTriggers().map((t) => t.id), 'the deadline passed').toEqual(['p']);
    await tick(b);
    await tick(b);
    const left = row(b);
    expect(left.status, 'left by the expiry sweep: still waiting').toBe('waiting');
    expect([left.last_run_status, left.retry_count ?? 0], 'nothing recorded, no retry').toEqual([null, 0]);
    expect(b.prompts.getAnsweredForTrigger('p'), 'the answer still attached while the lease lives').toBeDefined();
    expect(b.turns, 'nothing ran').toEqual([]);
    lapse(a);
    await tick(b);
    const ended = row(b);
    expect([ended.last_run_status, ended.next_run_at, ended.retry_count ?? 0], 'recorded interrupted, never due again, no retry').toEqual(['interrupted', null, 0]);
    expect(ended.lease_holder, 'its lease cleared').toBeNull();
    expect(b.prompts.getAnsweredForTrigger('p'), 'the answer detached').toBeUndefined();
    await tick(b);
    await tick(b);
    expect(b.turns, 'not started again').toEqual([]);
    expect(a.turns, 'the run that asked ran once').toHaveLength(1);
    expect(row(b).retry_count ?? 0, 'and no retry was booked later').toBe(0);
  });

  it('a live holder whose deadline passed closes its own question and records its end under its lease; the other loop\'s sweeps do not touch it', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    // Shortened, so that a renewal shows as a later time.
    const leaseBefore = new Date(Date.now() + 60_000).toISOString();
    a.db.prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(leaseBefore, 'p');
    await poll();
    await poll();
    expect(Date.parse(row(a).lease_until!), 'the holder renewed its lease').toBeGreaterThan(Date.parse(leaseBefore));
    expect(question(a).status, 'its question still open').toBe('pending');
    const aRecords = vi.spyOn(a.tm, 'recordTaskRun');
    const bRecords = vi.spyOn(b.tm, 'recordTaskRun');
    const bExpires = vi.spyOn(b.prompts, 'expirePendingForTrigger');
    deadlinePasses(a);
    await tick(b);
    await tick(b);
    expect(row(b).status, 'the other loop left the row waiting').toBe('waiting');
    expect(question(b).status, 'and the question open').toBe('pending');
    expect(bExpires, 'its expiry sweep closed nothing').not.toHaveBeenCalled();
    await poll();
    await until(() => a.finished === 1, 'the holder\'s run finished');
    expect(question(a), 'the holder\'s own wait closed its question at the deadline').toMatchObject({ status: 'expired', closed_reason: 'timed_out' });
    expect(a.answers, 'with no answer').not.toContain(ANSWER);
    expect(a.abort, 'and went on: not stopped as a lost run').not.toHaveBeenCalled();
    expect(aRecords, 'the holder recorded its end once').toHaveBeenCalledTimes(1);
    expect(row(a).last_run_status, 'as the failure it was, as before').toBe('failed');
    expect(aRecords.mock.calls[0]![3], 'under its lease').toMatchObject({ leaseHolder: expect.any(String) });
    const ended = row(a);
    expect([ended.status === 'waiting', ended.lease_holder], 'its wait ended and its lease released').toEqual([false, null]);
    await tick(b);
    await tick(b);
    expect(bRecords, 'the other loop recorded nothing').not.toHaveBeenCalled();
    expect(bExpires, 'and closed nothing').not.toHaveBeenCalled();
    expect(told(b)).toEqual([]);
  });
});

describe('the follow-ups', () => {
  it('Run now on a lost wait whose settling pauses its plan is refused as paused and starts nothing', async () => {
    restorePause = setPlanPauseForTests(true);
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    lapse(a);
    // The plan is paused while the lost run is settled (its access ended meanwhile).
    const realSettle = b.tm.settleLostWait.bind(b.tm);
    vi.spyOn(b.tm, 'settleLostWait').mockImplementation((id, now, book) => {
      b.db.prepare('UPDATE triggers SET paused_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), id);
      return realSettle(id, now, book);
    });
    expect(await b.loop.runTriggerNow('p'), 'refused as paused').toEqual({ ok: false, reason: 'paused' });
    await settle();
    expect(row(b).last_run_status, 'the lost run was recorded').toBe('interrupted');
    expect(b.turns, 'and nothing started').toEqual([]);
    await tick(b);
    expect(b.turns, 'not on the next tick either').toEqual([]);
  });

  it('a live run of this loop is not re-armed by its answer even where the store cannot say who holds the lease, and takes the answer itself', async () => {
    const dir = newDir();
    const a = boot(dir);
    const other = boot(dir);
    plan(a);
    await askAndPark(a);
    const held = vi.spyOn(a.tm, 'heldByAskingRun').mockReturnValue(false);
    expect(other.prompts.answerUser(question(other).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    const before = row(a).next_run_at;
    await a.loop.tick();
    expect(row(a).status, 'not re-armed: still parked').toBe('waiting');
    expect(row(a).next_run_at, 'and not made due').toBe(before);
    expect(held, 'left before the lease is asked').not.toHaveBeenCalled();
    await poll();
    await until(() => a.finished === 1, 'the run finished');
    expect(a.answers, 'it took the answer itself').toEqual([ANSWER]);
    expect(a.turns, 'in the same run').toHaveLength(1);
  });

  it('a live run whose question was closed as lost stops instead of carrying on, and tells nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    expect(entry, 'the run is live in its loop').toBeDefined();
    lapse(a);
    await tick(b);
    expect(question(b)).toMatchObject({ status: 'expired', closed_reason: 'run_lost_scheduled' });
    const recorded = row(b);
    expect(recorded.last_run_status).toBe('interrupted');
    const aRecords = vi.spyOn(a.tm, 'recordTaskRun');
    const aPushes = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(entry!.controller.signal.aborted, 'its run was aborted').toBe(true);
    expect(a.abort, 'and its session').toHaveBeenCalled();
    expect(a.answers, 'unanswered').toEqual([DISMISSED]);
    const after = row(a);
    expect([after.last_run_status, after.last_run_result, after.next_run_at], 'no second end recorded').toEqual([recorded.last_run_status, recorded.last_run_result, recorded.next_run_at]);
    expect(aRecords.mock.results.every((r) => r.value === false), 'nothing booked by the stopped run').toBe(true);
    expect(a.notify.mock.calls.length, 'and no push').toBe(aPushes);
  });
  it('a live run taken for lost between its answer and the end of its wait stops instead of taking the answer, and tells nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    expect(entry, 'the run is live in its loop').toBeDefined();
    // The order is forced: the answer lands, then the other loop takes the run for lost and
    // commits, and only then does the run's own wait read its question again.
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    lapse(a);
    await tick(b);
    expect(question(b).status, 'the answer stands on the row').toBe('answered');
    const recorded = row(b);
    expect(recorded.last_run_status, 'recorded where it was taken for lost').toBe('interrupted');
    const aRecords = vi.spyOn(a.tm, 'recordTaskRun');
    const aPushes = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(a.answers, 'the answer was not taken').toEqual([DISMISSED]);
    expect(entry!.controller.signal.aborted, 'its run was aborted').toBe(true);
    expect(entry!.displaced, 'as displaced').toBe(true);
    const after = row(a);
    expect([after.last_run_status, after.last_run_result, after.next_run_at], 'no second end recorded').toEqual([recorded.last_run_status, recorded.last_run_result, recorded.next_run_at]);
    expect(aRecords.mock.results.every((r) => r.value === false), 'nothing booked by the stopped run').toBe(true);
    expect(a.notify.mock.calls.length, 'and no push').toBe(aPushes);
  });
  it('a run that could not park and lost its lease to another holder does not take its answer either, and tells nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    // The question's row cannot be read back at the park, so the run waits without parking.
    const read = a.prompts.getById.bind(a.prompts);
    let parkRead = true;
    vi.spyOn(a.prompts, 'getById').mockImplementation((id) => {
      if (parkRead) { parkRead = false; return undefined; }
      return read(id);
    });
    await a.loop.tick();
    await until(() => question(a)?.status === 'pending', 'the run asked');
    expect(row(a).status, 'not parked').not.toBe('waiting');
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    expect(entry?.leaseFenced, 'never fenced by a park').not.toBe(true);
    expect(a.prompts.answerUser(question(a).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    a.db.prepare('UPDATE triggers SET lease_holder = ? WHERE id = ?').run('another-process', 'p');
    const records = vi.spyOn(a.tm, 'recordTaskRun');
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(a.answers, 'the answer was not taken').toEqual([DISMISSED]);
    expect(entry!.controller.signal.aborted, 'its run was aborted').toBe(true);
    expect(entry!.displaced, 'as displaced').toBe(true);
    expect(records.mock.results.every((r) => r.value === false), 'nothing booked by the stopped run').toBe(true);
    expect(row(a).last_run_status, 'no end on the row').toBeNull();
    expect(a.notify.mock.calls.length, 'and no push').toBe(pushed);
  });
  it('a run that takes its answer after its lease ran out holds the lease on: a tick of another process right after it takes nothing for lost', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    // The lease ran out and nobody took the run over yet: the run still holds it by name.
    lapse(a);
    // The other process ticks in the gap between the run taking its answer and un-parking:
    // inside the detach of its question, which comes first. Its sweep runs to its commit
    // before the tick's first await, so the order is forced.
    const detach = a.prompts.releaseTrigger.bind(a.prompts);
    let otherTick: Promise<void> | undefined;
    vi.spyOn(a.prompts, 'releaseTrigger').mockImplementation((id) => {
      otherTick ??= b.loop.tick();
      return detach(id);
    });
    const bRecords = vi.spyOn(b.tm, 'recordTaskRun');
    await poll();
    expect(otherTick, 'the other process ticked in the gap').toBeDefined();
    await otherTick;
    await until(() => a.finished === 1, 'the run finished');
    await settle();
    expect(a.answers, 'it took the answer').toEqual([ANSWER]);
    expect(bRecords, 'the other process recorded nothing').not.toHaveBeenCalled();
    expect(told(b), 'and told nothing').toEqual([]);
    expect(row(a).last_run_status, 'the run recorded its own end').toBe('success');
  });
  it('a run whose lease renewal fails when its answer comes does not take the answer, books its own end once as failed, and tells it as failed, not as unanswered', async () => {
    const { noteMemberConnection } = await import('./member-connection-notes.js');
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    // A run that met a member's connection is told to every grant by the fixed sentence of how it ended.
    a.script = async (text) => {
      a.turns.push(text);
      noteMemberConnection('Connection not used: setup@example.org set up this connection with their own login, so lynox does not use it for you.');
      a.answers.push(await a.ask('Which week?'));
      return 'done';
    };
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    expect(a.prompts.answerUser(question(a).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const records = vi.spyOn(a.tm, 'recordTaskRun');
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(a.answers, 'the answer was not taken').toEqual([DISMISSED]);
    expect(entry!.controller.signal.aborted, 'its run was aborted').toBe(true);
    expect(entry!.displaced, 'not displaced: the lease was still its own').not.toBe(true);
    expect(records, 'its end booked once').toHaveBeenCalledTimes(1);
    expect(row(a).last_run_status, 'as failed').toBe('failed');
    const told = a.notify.mock.calls.slice(pushed).map(([m]) => m as NotificationMessage);
    expect(told.map((m) => [m.audience, m.title]), 'told once to the owner and once to every grant').toEqual([
      ['owner', '\u2717 Hourly report'],
      ['all_mandates', '\u2717 Hourly report'],
    ]);
    expect(told[1]!.body, 'every grant reads that it failed').toBe(WORKER_NOTICES.en.memberEndForMandates('failed'));
    const unanswered = [WORKER_NOTICES.en.memberEndForMandates('unanswered'), WORKER_NOTICES.de.memberEndForMandates('unanswered')];
    expect(told.some((m) => unanswered.some((u) => m.body.includes(u))), 'nobody reads that the question went unanswered').toBe(false);
  });
  it('a run that could not park, whose lease renewal fails while another process holds its lease, books nothing and tells nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    // The question's row cannot be read back at the park, so the run waits without parking and unfenced.
    const read = a.prompts.getById.bind(a.prompts);
    let parkRead = true;
    vi.spyOn(a.prompts, 'getById').mockImplementation((id) => {
      if (parkRead) { parkRead = false; return undefined; }
      return read(id);
    });
    await a.loop.tick();
    await until(() => question(a)?.status === 'pending', 'the run asked');
    expect(row(a).status, 'not parked').not.toBe('waiting');
    expect(a.prompts.answerUser(question(a).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    a.db.prepare('UPDATE triggers SET lease_holder = ? WHERE id = ?').run('another-process', 'p');
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(a.answers, 'the answer was not taken').toEqual([DISMISSED]);
    expect(row(a).last_run_status, 'no end booked over the other holder').toBeNull();
    expect(a.notify.mock.calls.length, 'and no push').toBe(pushed);
  });
  // A real session aborted mid-turn does not return a result: it throws `RunAbortedError`, and the
  // run ends through the error path. The same promise holds there.
  const throwingOnAbort = (p: Proc): Script => async (text) => {
    p.turns.push(text);
    p.answers.push(await p.ask('Which week?'));
    throw new RunAbortedError();
  };

  it('a run whose lease renewal fails when its answer comes and whose session throws on the abort books its own end once as failed, told as failed, never as unanswered', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    a.script = throwingOnAbort(a);
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    expect(a.prompts.answerUser(question(a).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const records = vi.spyOn(a.tm, 'recordTaskRun');
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => records.mock.calls.length > 0, 'the run\'s end was booked');
    await settle();
    expect(a.answers, 'the answer was not taken').toEqual([DISMISSED]);
    expect(a.finished, 'its turn threw, it returned no result').toBe(0);
    expect(entry!.displaced, 'not displaced: the lease was still its own').not.toBe(true);
    expect(records, 'its end booked once').toHaveBeenCalledTimes(1);
    expect(row(a).last_run_status, 'as failed').toBe('failed');
    const told = a.notify.mock.calls.slice(pushed).map(([m]) => m as NotificationMessage);
    expect(told.map((m) => [m.audience, m.title]), 'told once, to the owner, as failed').toEqual([['owner', '\u2717 Hourly report']]);
    expect(told[0]!.body, 'with the failed sentence').toBe(WORKER_NOTICES.en.failed(new RunAbortedError().message));
    const unanswered = [WORKER_NOTICES.en.memberEndForMandates('unanswered'), WORKER_NOTICES.de.memberEndForMandates('unanswered')];
    expect(told.some((m) => unanswered.some((u) => m.body.includes(u))), 'nobody reads that the question went unanswered').toBe(false);
  });

  it('a run that could not park, whose lease renewal fails while another process holds its lease and whose session throws on the abort, books nothing and tells nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    a.script = throwingOnAbort(a);
    const read = a.prompts.getById.bind(a.prompts);
    let parkRead = true;
    vi.spyOn(a.prompts, 'getById').mockImplementation((id) => {
      if (parkRead) { parkRead = false; return undefined; }
      return read(id);
    });
    await a.loop.tick();
    await until(() => question(a)?.status === 'pending', 'the run asked');
    expect(row(a).status, 'not parked').not.toBe('waiting');
    expect(a.prompts.answerUser(question(a).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    a.db.prepare('UPDATE triggers SET lease_holder = ? WHERE id = ?').run('another-process', 'p');
    const records = vi.spyOn(a.tm, 'recordTaskRun');
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => a.answers.length === 1, 'the run\'s wait ended');
    await settle();
    expect(a.answers, 'the answer was not taken').toEqual([DISMISSED]);
    expect(records, 'its end was offered once, under the lease').toHaveBeenCalledTimes(1);
    expect(records.mock.calls[0]![3], 'fenced on its own holder').toEqual(expect.objectContaining({ leaseHolder: expect.any(String) }));
    expect(row(a).last_run_status, 'no end booked over the other holder').toBeNull();
    expect(a.notify.mock.calls.length, 'and no push').toBe(pushed);
  });
  // A plan deleted while its run waits has no lease left to renew: the run takes the answer and
  // goes on as it did before the renewal (`#keepLease` undefined), it is not taken for lost.
  it('a run whose plan was deleted while it waited takes the answer that comes after, as before', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    expect(a.prompts.answerUser(question(a).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    expect(a.tm.deleteSchedule('p'), 'the plan is deleted').toBe(true);
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(a.answers, 'the answer was taken').toEqual([ANSWER]);
    expect(entry!.controller.signal.aborted, 'its run was not aborted').toBe(false);
    expect(a.tm.getTrigger('p'), 'nothing brought the plan back').toBeUndefined();
    expect(a.notify.mock.calls.length, 'a deleted plan\'s end is not pushed').toBe(pushed);
  });
});

describe('the re-arm and the end of a wait, one condition each', () => {
  it('the re-arm leaves a row its asking run still holds when the latest question cannot be read', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await askAndPark(a);
    expect(b.prompts.answerUser(question(b).id, ANSWER, OWNER_PRINCIPAL)).toBe(true);
    const before = row(b).next_run_at;
    vi.spyOn(b.prompts, 'getLatestForTrigger').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const ended = vi.spyOn(b.tm, 'endWait');
    await tick(b);
    expect(row(b).status, 'still parked').toBe('waiting');
    expect(row(b).next_run_at, 'not made due').toBe(before);
    expect(ended, 'its wait not ended').not.toHaveBeenCalled();
    expect(b.turns, 'nothing ran').toEqual([]);
  });

  it('a live run whose lease was cleared ends as displaced when its question times out: aborted, nothing booked, nothing pushed', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    a.db.prepare('UPDATE triggers SET lease_holder = NULL, lease_until = NULL, lease_since = NULL WHERE id = ?').run('p');
    a.history.getDb().prepare('UPDATE pending_prompts SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), question(a).id);
    const records = vi.spyOn(a.tm, 'recordTaskRun');
    const pushed = a.notify.mock.calls.length;
    await poll();
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(question(a), 'its question timed out, pending until then').toMatchObject({ status: 'expired', closed_reason: 'timed_out' });
    expect(entry!.controller.signal.aborted, 'aborted').toBe(true);
    expect(entry!.displaced, 'as displaced').toBe(true);
    expect(records.mock.results.every((r) => r.value === false), 'nothing booked').toBe(true);
    expect(row(a).last_run_status, 'no end on the row').toBeNull();
    expect(a.notify.mock.calls.length, 'nothing pushed').toBe(pushed);
  });

  it('a live run whose question was closed as lost ends as displaced though it still holds its lease', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    await askAndPark(a);
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    const holder = a.tm.leaseOf('p')?.holder;
    expect(holder, 'the run holds its lease').toEqual(expect.any(String));
    expect(a.prompts.expirePrompt(question(a).id, 'run_lost_scheduled')).toBe(true);
    await until(() => a.finished === 1, 'the run\'s turn returned');
    await settle();
    expect(entry!.controller.signal.aborted, 'aborted').toBe(true);
    expect(entry!.displaced, 'as displaced').toBe(true);
    expect(a.abort, 'its session too').toHaveBeenCalled();
  });
});

describe('a run that does not ask and loses its lease while it runs', () => {
  // The first process stalls past its lease while its run works without asking; the second takes the
  // run for lost. When the first process's heartbeat comes round again it finds the lease gone, and
  // the run takes no further step: a real session throws at its next turn or tool call once aborted.
  it('takes no further step after another process took it for lost, books nothing over that record and tells nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    const steps: string[] = [];
    let release!: () => void;
    const stalled = new Promise<void>((r) => { release = r; });
    a.script = async (text) => {
      a.turns.push(text);
      steps.push('first');
      await stalled;
      if (a.abort.mock.calls.length > 0) throw new RunAbortedError();
      steps.push('second');
      return 'done';
    };
    await a.loop.tick();
    await until(() => steps.length === 1, 'the run took its first step');
    const entry = (a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.get('p');
    lapse(a, Date.now() - 2 * H);
    await tick(b);
    expect(row(b).last_run_status, 'the other process took it for lost').toBe('interrupted');
    const pushedByA = a.notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(entry!.controller.signal.aborted, 'its heartbeat stopped the run').toBe(true);
    release();
    await until(() => !(a.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks.has('p'), 'the run ended');
    await settle();
    expect(steps, 'no step after the lease was gone').toEqual(['first']);
    expect(row(b).last_run_status, 'the other process\'s record stands').toBe('interrupted');
    expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
  });
  /** Captures the loop's own stderr lines while `body` runs. */
  async function withWorkerLines(body: (lines: string[]) => Promise<void>): Promise<void> {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === 'string' && chunk.includes('[lynox:worker]')) { lines.push(chunk); return true; }
      return (realWrite as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
    try { await body(lines); } finally { spy.mockRestore(); }
  }
  const lossLines = (lines: string[]): string[] => lines.filter((l) => l.includes('lost its run lease') || l.includes('was taken for lost while it waited'));
  const active = (p: Proc): Map<string, ActiveTask> => (p.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks;

  it('a parked run whose wait finds its lease taken first ends there; the heartbeat that comes round before the run is over says nothing more', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    let release!: () => void;
    const after = new Promise<void>((r) => { release = r; });
    a.script = async (text) => {
      a.turns.push(text);
      a.answers.push(await a.ask('Which week?'));
      await after;
      return 'done';
    };
    await withWorkerLines(async (lines) => {
      await askAndPark(a);
      lapse(a, Date.now() - 2 * H);
      await tick(b);
      const pushedByA = a.notify.mock.calls.length;
      await poll();
      expect(a.answers, 'its wait found the loss and ended').toEqual([DISMISSED]);
      expect(active(a).has('p'), 'the run is not over yet').toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      await settle();
      release();
      await until(() => !active(a).has('p'), 'the run ended');
      expect(lossLines(lines), 'one line for the one loss, the wait\'s').toEqual([expect.stringContaining('was taken for lost while it waited')]);
      expect(row(b).last_run_status, 'the other process\'s record stands').toBe('interrupted');
      expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
    });
  });

  it('a parked run whose heartbeat finds its lease taken first is stopped there; its wait, ended by that stop, says nothing more', async () => {
    const dir = newDir();
    // The heartbeat comes round before the wait's poll does.
    const a = boot(dir, 10_000);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    await withWorkerLines(async (lines) => {
      await askAndPark(a);
      lapse(a, Date.now() - 2 * H);
      await tick(b);
      const pushedByA = a.notify.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      await until(() => !active(a).has('p'), 'the run ended');
      await settle();
      expect(lossLines(lines), 'one line for the one loss, the heartbeat\'s').toEqual([expect.stringContaining('the run stops here')]);
      expect(a.answers, 'its wait ended without an answer').toEqual([DISMISSED]);
      expect(row(b).last_run_status, 'the other process\'s record stands').toBe('interrupted');
      expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
    });
  });

  // A model run and a workflow run stop (a workflow by its own stop, `workflow-lost-lease.test.ts`); a
  // watch writes and tells after its analysis without reading the booking.
  it('stops a model run and a workflow run only: not a watch, nor any other effect', () => {
    expect(stopsOnLostLease({ effect: 'run_agent', source: 'cron' })).toBe(true);
    expect(stopsOnLostLease({ effect: 'run_agent', source: 'manual' })).toBe(true);
    expect(stopsOnLostLease({ effect: 'run_agent', source: 'watch' })).toBe(false);
    expect(stopsOnLostLease({ effect: 'run_workflow', source: 'cron' })).toBe(true);
    for (const effect of ['backup', 'notify', 'bulk_apply', 'bulk_undo', 'bulk_preview', 'bulk_judge'] as const) {
      expect(stopsOnLostLease({ effect, source: 'cron' }), effect).toBe(false);
    }
  });
});

describe('a tool call of a run whose lease may have gone', () => {
  // The run's script stands in for its agent: right before each tool call the agent asks the gate
  // (`runLeaseHeld`), and makes the call only if it lets the call go.
  const active = (p: Proc): Map<string, ActiveTask> => (p.loop as unknown as { activeTasks: Map<string, ActiveTask> }).activeTasks;
  function stepper(p: Proc): { calls: boolean[]; next: () => void; waiting: () => number } {
    const calls: boolean[] = [];
    const gates: Array<() => void> = [];
    let waiting = 0;
    p.script = async (text) => {
      p.turns.push(text);
      for (let i = 0; i < 2; i++) {
        waiting += 1;
        await new Promise<void>((r) => { gates.push(r); });
        const go = runLeaseHeld();
        calls.push(go);
        if (!go || p.abort.mock.calls.length > 0) throw new RunAbortedError();
      }
      return 'done';
    };
    return { calls, next: () => { gates.shift()?.(); }, waiting: () => waiting };
  }

  it('within the lease this loop renewed, a tool call reads and writes nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = stepper(a);
    await a.loop.tick();
    await until(() => s.waiting() === 1, 'the run reached its first call');
    await vi.advanceTimersByTimeAsync(60_000);
    const renew = vi.spyOn(a.tm, 'renewLease');
    const read = vi.spyOn(a.tm, 'getTrigger');
    s.next();
    await until(() => s.calls.length === 1, 'the call asked the gate');
    expect(s.calls, 'the call goes').toEqual([true]);
    expect(renew, 'no renewal written').not.toHaveBeenCalled();
    expect(read, 'nothing read').not.toHaveBeenCalled();
  });

  it('after a stall past its lease, the next call renews the lease first and goes when nobody took the run', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = stepper(a);
    await a.loop.tick();
    await until(() => s.waiting() === 1, 'the run reached its first call');
    const entry = active(a).get('p')!;
    lapse(a);
    entry.leaseUntil = Date.now() - 1;
    const renew = vi.spyOn(a.tm, 'renewLease');
    s.next();
    await until(() => s.calls.length === 1, 'the call asked the gate');
    expect(s.calls, 'the call goes').toEqual([true]);
    expect(renew, 'one renewal, under its own lease').toHaveBeenCalledTimes(1);
    expect(entry.leaseUntil!, 'the lease is known alive again').toBeGreaterThan(Date.now());
    expect(entry.controller.signal.aborted).toBe(false);
  });

  it('after a stall past its lease another process took the run for lost before the heartbeat came: the next call is not made, nothing is booked over that record and nothing told', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    const s = stepper(a);
    await a.loop.tick();
    await until(() => s.waiting() === 1, 'the run reached its first call');
    s.next();
    await until(() => s.calls.length === 1 && s.waiting() === 2, 'its first call went and it reached the second');
    const entry = active(a).get('p')!;
    // The stall: the lease ran out, and the heartbeat has not come round since.
    lapse(a, Date.now() - 2 * H);
    entry.leaseUntil = Date.now() - 1;
    await tick(b);
    expect(row(b).last_run_status, 'the other process took it for lost').toBe('interrupted');
    const pushedByA = a.notify.mock.calls.length;
    s.next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(s.calls, 'its second call was not let go').toEqual([true, false]);
    expect(entry.controller.signal.aborted, 'and the run was stopped').toBe(true);
    expect(row(b).last_run_status, 'the other process\'s record stands').toBe('interrupted');
    expect(a.notify.mock.calls.length, 'and the stalled run told nothing').toBe(pushedByA);
  });

  it('a renewal that throws at a call: the call is not made, and the run, which may still hold its lease, books and tells its end as failed', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = stepper(a);
    await a.loop.tick();
    await until(() => s.waiting() === 1, 'the run reached its first call');
    const entry = active(a).get('p')!;
    entry.leaseUntil = Date.now() - 1;
    vi.spyOn(a.tm, 'renewLease').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const pushed = a.notify.mock.calls.length;
    s.next();
    await until(() => !active(a).has('p'), 'the run ended');
    await settle();
    expect(s.calls, 'the call was not let go').toEqual([false]);
    expect(entry.displaced, 'not displaced: the lease may still be its own').not.toBe(true);
    expect(row(a).last_run_status, 'its own end, booked under its lease').toBe('failed');
    expect(a.notify.mock.calls.slice(pushed).map(([m]) => (m as NotificationMessage).title), 'told as failed').toEqual(['\u2717 Hourly report']);
  });

  // A script that asks the gate at each of the steps it is handed, and keeps asking whatever the
  // gate says or the run's abort: what the gate answers is all the test reads.
  function asker(p: Proc): { answers: boolean[]; ask: () => void; asked: () => number; finish: () => void } {
    const answers: boolean[] = [];
    const steps: Array<() => void> = [];
    let waiting = 0;
    let finish: () => void = () => {};
    p.script = async (text) => {
      p.turns.push(text);
      const done = new Promise<void>((r) => { finish = r; });
      for (;;) {
        waiting += 1;
        const go = await Promise.race([new Promise<boolean>((r) => { steps.push(() => r(true)); }), done.then(() => false)]);
        if (!go) return 'done';
        answers.push(runLeaseHeld());
      }
    };
    return { answers, ask: () => { steps.shift()?.(); }, asked: () => waiting, finish: () => { finish(); } };
  }

  it('once the gate refused a call, every later call of the run is refused, though the lease could be renewed again', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = asker(a);
    await a.loop.tick();
    await until(() => s.asked() === 1, 'the run reached its first call');
    const entry = active(a).get('p')!;
    entry.leaseUntil = Date.now() - 1;
    const renew = vi.spyOn(a.tm, 'renewLease').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    s.ask();
    await until(() => s.answers.length === 1 && s.asked() === 2, 'the first call asked');
    s.ask();
    await until(() => s.answers.length === 2, 'the second call asked');
    expect(s.answers).toEqual([false, false]);
    expect(renew, 'not asked again').toHaveBeenCalledTimes(1);
    s.finish();
    await until(() => !active(a).has('p'), 'the run ended');
  });

  it('the first refusal says so once in the log, naming the run; later refusals add nothing', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = asker(a);
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === 'string' && chunk.includes('[lynox:worker]')) { lines.push(chunk); return true; }
      return (realWrite as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
    try {
      await a.loop.tick();
      await until(() => s.asked() === 1, 'the run reached its first call');
      active(a).get('p')!.leaseUntil = Date.now() - 1;
      vi.spyOn(a.tm, 'renewLease').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
      for (let i = 1; i <= 3; i++) {
        s.ask();
        await until(() => s.answers.length === i, `call ${i} asked`);
      }
      s.finish();
      await until(() => !active(a).has('p'), 'the run ended');
    } finally { spy.mockRestore(); }
    expect(s.answers).toEqual([false, false, false]);
    const refusals = lines.filter((l) => l.includes('the call is not made'));
    expect(refusals, 'one line for the run').toHaveLength(1);
    expect(refusals[0], 'naming it').toContain('Hourly report');
  });

  it('a model run refused at a call for a lost lease is not said lost again when its heartbeat comes', async () => {
    const dir = newDir();
    const a = boot(dir);
    const b = boot(dir);
    b.script = plain(b);
    plan(a);
    const s = asker(a);
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === 'string' && chunk.includes('[lynox:worker]')) { lines.push(chunk); return true; }
      return (realWrite as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
    try {
      await a.loop.tick();
      await until(() => s.asked() === 1, 'the run reached its first call');
      lapse(a, Date.now() - 2 * H);
      active(a).get('p')!.leaseUntil = Date.now() - 1;
      await tick(b);
      expect(row(b).last_run_status, 'the other process took it for lost').toBe('interrupted');
      s.ask();
      await until(() => s.answers.length === 1, 'the call asked');
      // The run is held open past its heartbeat, which finds the lease taken too.
      await vi.advanceTimersByTimeAsync(60_000);
      s.finish();
      await until(() => !active(a).has('p'), 'the run ended');
    } finally { spy.mockRestore(); }
    expect(s.answers).toEqual([false]);
    expect(lines.filter((l) => l.includes('the call is not made')), 'said once, at the call').toHaveLength(1);
    expect(lines.filter((l) => l.includes('lost its run lease')), 'not again by the heartbeat').toHaveLength(0);
  });

  it('the lease is renewed before a call once its end is nearer than the clock margin', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = asker(a);
    await a.loop.tick();
    await until(() => s.asked() === 1, 'the run reached its first call');
    const entry = active(a).get('p')!;
    entry.leaseUntil = Date.now() + 1_000;
    const renew = vi.spyOn(a.tm, 'renewLease');
    s.ask();
    await until(() => s.answers.length === 1, 'the call asked');
    expect(s.answers).toEqual([true]);
    expect(renew).toHaveBeenCalledTimes(1);
    s.finish();
    await until(() => !active(a).has('p'), 'the run ended');
  });

  it('a call made in the run\'s context after its frame ended is refused, though the lease\'s old end has not come', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    let release: () => void = () => {};
    let late: Promise<boolean> | undefined;
    a.script = async (text) => {
      a.turns.push(text);
      // A promise the run leaves behind: its callback runs in the run's async context, later.
      late = new Promise<void>((r) => { release = r; }).then(() => runLeaseHeld());
      // The lease known alive well past the run's end, so only the frame's close can refuse it.
      active(a).get('p')!.leaseUntil = Date.now() + 60_000;
      return 'done';
    };
    await a.loop.tick();
    await until(() => late !== undefined && !active(a).has('p'), 'the run ended');
    await settle();
    release();
    expect(await late!).toBe(false);
  });

  it('a plan deleted while its run goes on: the gate asks the store once and then lets its calls go without asking', async () => {
    const dir = newDir();
    const a = boot(dir);
    plan(a);
    const s = asker(a);
    await a.loop.tick();
    await until(() => s.asked() === 1, 'the run reached its first call');
    const entry = active(a).get('p')!;
    entry.leaseUntil = Date.now() - 1;
    a.history.deleteTrigger('p');
    const renew = vi.spyOn(a.tm, 'renewLease');
    s.ask();
    await until(() => s.answers.length === 1 && s.asked() === 2, 'the first call asked');
    s.ask();
    await until(() => s.answers.length === 2, 'the second call asked');
    expect(s.answers).toEqual([true, true]);
    expect(renew, 'asked once').toHaveBeenCalledTimes(1);
    s.finish();
    await until(() => !active(a).has('p'), 'the run ended');
  });
});
