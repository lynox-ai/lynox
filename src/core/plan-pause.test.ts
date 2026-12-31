import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { BulkTriggerLockedError, TaskManager } from './task-manager.js';
import { MandateEnds } from './mandate-ends.js';
import { TriggerStore } from './trigger-store.js';
import { ADVANCE_WARNING_S, PAUSE_NOTICE_BODY_MAX, PAUSE_NOTICE_TITLE_MAX, advanceWarning, claimAdvanceWarnings, deliveredWarning, markWarningsDelivered, pauseNotice, pauseNoticeCovers, pausePlanNow, type PausedFor } from './plan-pause.js';
import {
  claimPauseNotices, pauseEndedPlans, pausedDoneModelText, pausedDoneReaderOf, pausedDoneUpdateRefusal, pausedDoneWorkflow, pausedForOf, planEndedMembers, rowPlanMembers, setPlanPauseForTests,
  writePause, PLAN_PAUSE_DEFAULT, type PausePlanRow,
} from './plan-pause.js';
import { foreignWorkflowScheduleRefusalKind } from './plan-stamp.js';
import type { RequestPrincipal } from './request-principal.js';
import type { NewPlanRefusalKind } from './workflow-stamp.js';

/**
 * The plan pause (`plan-pause.ts`) on a real engine.db: the store's terms, the sweep, the login
 * listener and the owner's notice. Every case runs with the pause switched on unless it says
 * otherwise; the switch itself is pinned in `plan-pause-lock.test.ts`.
 */

const H = 3600;
const NOW = 1_800_000_000;
/** In the past of the real clock, which `getDue` reads. */
const DUE = '2026-01-15T09:00:00.000Z';

const dirs: string[] = [];
const closers: Array<() => void> = [];
let restore: () => void = () => undefined;

beforeEach(() => { restore = setPlanPauseForTests(true); });
afterEach(() => {
  restore();
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Box {
  history: RunHistory;
  engineDb: EngineDb;
  manager: TaskManager;
  ends: MandateEnds;
  db: ReturnType<EngineDb['getDb']>;
}

function box(dir = mkdtempSync(join(tmpdir(), 'lynox-pause-'))): Box {
  if (!dirs.includes(dir)) dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  return { history, engineDb, manager: new TaskManager(history), ends: new MandateEnds(engineDb.getDb()), db: engineDb.getDb() };
}

const tag = (email: string): string => `mandate:${email}`;

/** A stamped cron plan a mandate created, due at DUE. */
function plan(b: Box, id: string, over: {
  by?: string; grant?: string | null; effect?: 'run_agent' | 'run_workflow' | 'notify'; stamped?: boolean;
  workflow?: string; editor?: { email: string; grant: string | null };
} = {}): string {
  b.history.insertTrigger({
    id, title: `Plan ${id}`, source: 'cron', effect: over.effect ?? 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: DUE,
    ...(over.stamped === false ? {} : { confirmedAt: '2027-01-01T00:00:00.000Z', confirmedBy: 'owner' }),
    ...(over.by !== undefined ? { createdBy: tag(over.by), ...(over.grant !== null ? { createdMandateId: over.grant ?? `g-${over.by}` } : {}) } : {}),
    ...(over.workflow !== undefined ? { pipelineId: over.workflow } : {}),
  });
  if (over.editor !== undefined) {
    b.db.prepare("UPDATE triggers SET mandate_editor = ?, mandate_editor_id = ?, mandate_edited_at = datetime('now') WHERE id = ?")
      .run(tag(over.editor.email), over.editor.grant, id);
  }
  return id;
}

function workflow(b: Box, id: string, by?: { email: string; grant: string | null }): string {
  b.db.prepare("INSERT INTO workflows (id, name, definition_json, created_by, created_mandate_id) VALUES (?, 'W', '{}', ?, ?)")
    .run(id, by ? tag(by.email) : null, by?.grant ?? null);
  return id;
}

/** Writes a mandate's end the way a login does: `ends_at` at `endsAt`, signed at `issuedAt`. */
function login(b: Box, email: string, endsAt: number, issuedAt: number, grant = `g-${email}`): void {
  b.ends.record({ kind: 'mandate', email, mandateId: grant, mandateExp: endsAt }, issuedAt);
}

function col(b: Box, id: string): { paused_at: number | null; paused_due_at: string | null; paused_for: string | null; pause_noticed_at: number | null; next_run_at: string | null; status: string } {
  return b.db.prepare('SELECT paused_at, paused_due_at, paused_for, pause_noticed_at, next_run_at, status FROM triggers WHERE id = ?').get(id) as never;
}

const sweep = (b: Box, nowS = NOW, extra: Partial<Parameters<typeof pauseEndedPlans>[0]> = {}): ReturnType<typeof pauseEndedPlans> =>
  pauseEndedPlans({ db: b.db, endOf: (id) => b.ends.endRow(id), nowS, ...extra });

describe('the SQL function the store reads the switch through', () => {
  it('is registered once per handle, so a store built under an open iterate does not throw', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    plan(b, 'b', { by: 'h@x.ch' });
    new TriggerStore(b.engineDb);
    const seen: string[] = [];
    for (const row of b.db.prepare('SELECT id FROM triggers ORDER BY id').iterate() as Iterable<{ id: string }>) {
      // Registering a function again while a statement runs is refused by better-sqlite3.
      expect(() => new TriggerStore(b.engineDb)).not.toThrow();
      seen.push(row.id);
    }
    expect(seen).toEqual(['a', 'b']);
  });
});

describe('the switch', () => {
  it('is on by default (641c-2: the takeover is in the view), and off it pauses nothing and reads no pause', () => {
    expect(PLAN_PAUSE_DEFAULT).toBe(true);
    restore();
    restore = setPlanPauseForTests(false);
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual([]);
    expect(col(b, 'p').paused_at).toBeNull();
    // A pause written in an on-period is not read while the switch is off: the plan is due as on main.
    b.db.prepare('UPDATE triggers SET paused_at = 1 WHERE id = ?').run('p');
    expect(b.manager.getDueTriggers().map((t) => t.id)).toEqual(['p']);
    expect(claimPauseNotices(b.db, NOW)).toEqual([]);
  });
});

describe('ACCEPTS leaves a paused plan out', () => {
  it('getDue does not list it, a webhook finds no receiver, and the consent reminder does not see it', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    plan(b, 'unstamped-agent', { stamped: false });
    expect(b.manager.getDueTriggers().map((t) => t.id)).toEqual(['p']);
    expect(b.manager.getAwaitingConsentUnreminded().map((t) => t.id)).toEqual(['unstamped-agent']);
    b.db.prepare('UPDATE triggers SET paused_at = ? WHERE id IN (?, ?)').run(NOW, 'p', 'unstamped-agent');
    expect(b.manager.getDueTriggers()).toEqual([]);
    expect(b.manager.getAwaitingConsentUnreminded()).toEqual([]);
    expect(b.engineDb.getDb().prepare('SELECT lease_until FROM triggers WHERE id = ?').get('p')).toEqual({ lease_until: null });
  });

  it('a webhook delivery to a paused plan finds no receiver', () => {
    const b = box();
    workflow(b, 'wf');
    b.history.insertWebhookTrigger({
      id: 'hook', title: 'Hook', pipelineId: 'wf', routeTokenHash: 'h1', spec: { verifier: 'shopify-hmac' },
      confirmedAt: '2027-01-01T00:00:00.000Z', confirmedBy: 'owner',
    });
    const store = (b.history as unknown as { _requireTriggerStore(): { findWebhookReceiver(h: string): unknown } })._requireTriggerStore();
    expect(store.findWebhookReceiver('h1')).toBeDefined();
    b.db.prepare('UPDATE triggers SET paused_at = ? WHERE id = ?').run(NOW, 'hook');
    expect(store.findWebhookReceiver('h1')).toBeUndefined();
  });
});

describe('who pauses: a member whose end is proven', () => {
  it('a member with a grant and an ended row pauses the plan, with who ended and why', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual(['p']);
    const c = col(b, 'p');
    expect(c.paused_at).toBe(NOW);
    expect(c.paused_due_at).toBe(DUE);
    expect(c.pause_noticed_at).toBeNull();
    expect(pausedForOf(c.paused_for).entries).toEqual([
      // No warning was delivered for this end, so the entry says so (641c-2b). It carries the
      // pause's time: a takeover after it covers the roles it recorded (plan-takeover.ts).
      { mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: NOW - H, roles: ['created'], closedPrompt: false, warned: false, recordedAt: NOW },
    ]);
  });

  it('a revoke reads as revoked', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW + H, NOW - H);
    b.ends.revoke('g-h@x.ch', NOW - 10);
    sweep(b);
    expect(pausedForOf(col(b, 'p').paused_for).entries[0]!.reason).toBe('revoked');
  });

  it('an unproven end pauses nothing: a member without a grant id, or without a row', () => {
    const b = box();
    plan(b, 'no-grant', { by: 'a@x.ch', grant: null });
    plan(b, 'no-row', { by: 'b@x.ch' });
    login(b, 'a@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual([]);
    expect(col(b, 'no-grant').paused_at).toBeNull();
    expect(col(b, 'no-row').paused_at).toBeNull();
  });

  it('a live member pauses nothing', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW + H, NOW - H);
    expect(sweep(b).paused).toEqual([]);
  });

  it('a creator with no editor is the member, as the gate reads it', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    const row = b.db.prepare('SELECT * FROM triggers WHERE id = ?').get('p') as PausePlanRow;
    const m = rowPlanMembers(row, () => undefined);
    expect(m.members).toEqual([{ kind: 'mandate', email: 'h@x.ch', mandateId: 'g-h@x.ch' }]);
    expect(planEndedMembers(m.members, (id) => b.ends.endRow(id), NOW)).toHaveLength(1);
  });

  it('an editor replaces the creator as the member, as the gate reads it (one member per side)', () => {
    const b = box();
    plan(b, 'p', { by: 'creator@x.ch', editor: { email: 'editor@x.ch', grant: 'g-editor@x.ch' } });
    login(b, 'creator@x.ch', NOW - H, NOW - 2 * H);
    login(b, 'editor@x.ch', NOW + H, NOW - H);
    expect(sweep(b).paused).toEqual([]);
    login(b, 'editor@x.ch', NOW - 1, NOW - 30);
    expect(sweep(b).paused).toEqual(['p']);
    expect(pausedForOf(col(b, 'p').paused_for).entries.map((e) => [e.email, e.roles])).toEqual([['editor@x.ch', ['edited']]]);
  });

  it('an owner plan without a stamp on a workflow a mandate wrote pauses: the predicate is the consent terms, not the stamp', () => {
    const b = box();
    workflow(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    plan(b, 'owner-wf', { effect: 'run_workflow', workflow: 'wf', stamped: false });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual(['owner-wf']);
    expect(pausedForOf(col(b, 'owner-wf').paused_for).entries[0]!.roles).toEqual(['workflow-created']);
  });

  it("a mandate's unstamped proposal is left out: it does not run anyway", () => {
    const b = box();
    plan(b, 'proposal', { by: 'h@x.ch', stamped: false, effect: 'notify' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual([]);
  });

  it('a completed plan is not paused', () => {
    const b = box();
    plan(b, 'done', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET status = 'completed' WHERE id = 'done'").run();
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual([]);
    expect(col(b, 'done').paused_at).toBeNull();
  });

  it('a workflow whose authorship cannot be read is skipped with a line on stderr, not paused, and the others go on', () => {
    const b = box();
    workflow(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    plan(b, 'via-wf', { effect: 'run_workflow', workflow: 'wf' });
    plan(b, 'own', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    // The workflow's authorship read fails; the sweep's own query over triggers does not.
    b.db.exec('ALTER TABLE workflows RENAME COLUMN mandate_edited_at TO gone');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(sweep(b)).toEqual({ paused: ['own'], skipped: ['via-wf'] });
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('plan via-wf: who set up its workflow could not be read');
    expect(col(b, 'via-wf').paused_at).toBeNull();
  });

  it('a second ended member is added to who ended, not skipped', () => {
    const b = box();
    workflow(b, 'wf', { email: 'w@x.ch', grant: 'g-w@x.ch' });
    plan(b, 'p', { by: 't@x.ch', effect: 'run_workflow', workflow: 'wf' });
    login(b, 't@x.ch', NOW - H, NOW - 2 * H);
    login(b, 'w@x.ch', NOW + H, NOW - 2 * H);
    sweep(b);
    const first = col(b, 'p');
    login(b, 'w@x.ch', NOW + 10, NOW - H);
    sweep(b, NOW + 20);
    const second = col(b, 'p');
    expect(second.paused_at).toBe(first.paused_at);
    expect(pausedForOf(second.paused_for).entries.map((e) => e.email)).toEqual(['t@x.ch', 'w@x.ch']);
  });

  it('a record of who ended that cannot be read is written again, and the pause holds', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET paused_at = 5, paused_for = '{not json' WHERE id = 'p'").run();
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    writePause(b.db, 'p', [{ mandateId: 'g', email: 'h@x.ch', reason: 'expired', endsAt: 1, roles: ['created'], closedPrompt: false }], NOW);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('plan p');
    expect(col(b, 'p').paused_at).toBe(5);
    expect(pausedForOf(col(b, 'p').paused_for).entries).toHaveLength(1);
  });

  it('a writer that is not the pause leaves paused_* as they were', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    sweep(b);
    const before = col(b, 'p');
    b.manager.recordTaskRun('p', 'done', 'success');
    b.manager.recordTaskRun('p', 'nope', 'failed');
    b.manager.setEnabled('p', false);
    b.manager.setEnabled('p', true);
    const after = col(b, 'p');
    expect([after.paused_at, after.paused_for, after.paused_due_at]).toEqual([before.paused_at, before.paused_for, before.paused_due_at]);
  });

  it('a failed run of a paused plan with retries left does not read as retrying', () => {
    const b = box();
    b.history.insertTrigger({ id: 'once', title: 'Once', source: 'cron', effect: 'notify', nextRunAt: DUE, maxRetries: 3, createdBy: tag('h@x.ch'), createdMandateId: 'g-h@x.ch', confirmedAt: '2027-01-01T00:00:00.000Z' });
    expect(b.manager.recordTaskRun('once', 'x', 'failed')).toBe(true);
    b.db.prepare('UPDATE triggers SET paused_at = 1 WHERE id = ?').run('once');
    expect(b.manager.recordTaskRun('once', 'x', 'failed')).toBe(false);
  });

  it('keepSchedule records the run and leaves status, next run and retries alone', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    const before = col(b, 'p');
    expect(b.manager.recordTaskRun('p', 'gate', 'stopped', { keepSchedule: true })).toBe(false);
    const after = b.db.prepare('SELECT status, next_run_at, last_run_status, last_run_result FROM triggers WHERE id = ?').get('p');
    expect(after).toEqual({ status: before.status, next_run_at: before.next_run_at, last_run_status: 'stopped', last_run_result: 'gate' });
  });
});

describe('a bulk run never waits for a takeover', () => {
  it('carries no helper mark, takes none, and neither the sweep, the login nor the gate pauses it', () => {
    const b = box();
    const id = new TriggerStore(b.engineDb).armBulkEffect({ runId: 'r1', effect: 'bulk_apply', title: 'Bulk run r1', nextRunAt: DUE });
    // Beside it, a plan the same helper created: the box pauses that one, so the bulk run's state is not the box's.
    plan(b, 'p', { by: 'h@x.ch' });
    const marks = (): unknown => b.db.prepare('SELECT created_by, created_mandate_id, edited_by, mandate_editor, mandate_editor_id, target_workflow_id FROM triggers WHERE id = ?').get(id);
    const none = { created_by: null, created_mandate_id: null, edited_by: null, mandate_editor: null, mandate_editor_id: null, target_workflow_id: null };
    expect(marks()).toEqual(none);
    const helper = { kind: 'mandate' as const, email: 'h@x.ch', mandateId: 'g-h@x.ch' };
    expect(() => b.manager.markEditedBy(id, helper, true)).toThrow(BulkTriggerLockedError);
    expect(() => b.manager.markEditedByRun(id, tag('h@x.ch'))).toThrow(BulkTriggerLockedError);
    // Refused before the write: the row still carries no mark.
    expect(marks()).toEqual(none);
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(sweep(b).paused).toEqual(['p']);
    expect(sweep(b, NOW, { onlyMandate: 'g-h@x.ch', onlyMandateEmail: 'h@x.ch' }).paused).not.toContain(id);
    expect(pausePlanNow(b.db, id, (m) => b.ends.endRow(m), false, NOW)).toBeUndefined();
    expect(col(b, id).paused_at).toBeNull();
  });
});

describe('the sweep, one plan at a time', () => {
  it('a plan whose write fails is said on stderr with its id, and the others are paused', () => {
    const b = box();
    plan(b, 'bad', { by: 'h@x.ch' });
    plan(b, 'good', { by: 'h@x.ch' });
    b.db.exec("CREATE TRIGGER boom BEFORE UPDATE OF paused_at ON triggers WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = sweep(b);
    expect(r).toEqual({ paused: ['good'], skipped: ['bad'] });
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('plan bad');
    expect(col(b, 'bad').paused_at).toBeNull();
    expect(col(b, 'bad').paused_for).toBeNull();
  });

  it('closes the open question of every paused plan, and tries again while it stays open', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    const closeQuestion = vi.fn().mockImplementationOnce(() => { throw new Error('locked'); });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    sweep(b, NOW, { closeQuestion });
    expect(col(b, 'p').paused_at).toBe(NOW);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('closing its question');
    sweep(b, NOW + 300, { closeQuestion });
    expect(closeQuestion.mock.calls).toEqual([['p'], ['p']]);
  });
});

describe('the login that extends an ended grant', () => {
  function listen(b: Box): void {
    b.ends.onExtendAfterEnd((mandateId, before, nowS, email) => {
      pauseEndedPlans({ db: b.db, endOf: (id) => (id === mandateId ? before : undefined), onlyMandate: mandateId, onlyMandateEmail: email, nowS });
    });
  }

  it('pauses the plan before the extension commits, so it stays paused once the mandate is live again', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const b = box();
    listen(b);
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    expect(col(b, 'p').paused_at).toBeNull();
    login(b, 'h@x.ch', NOW + 30 * 24 * H, NOW - 10);
    expect(b.ends.isLive('g-h@x.ch')).toBe(true);
    const c = col(b, 'p');
    expect(c.paused_at).toBe(NOW);
    // `endsAt` is the end that had passed, from the row read before the upsert.
    expect(pausedForOf(c.paused_for).entries[0]!.endsAt).toBe(NOW - H);
    expect(b.manager.getDueTriggers()).toEqual([]);
    vi.useRealTimers();
  });

  it('does nothing for a login that changes nothing, or before the end', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const b = box();
    listen(b);
    // The listener's own contract: it hears only an extension of an end that had passed.
    const heard: string[] = [];
    b.ends.onExtendAfterEnd((mandateId) => { heard.push(mandateId); });
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW + H, NOW - 2 * H);
    login(b, 'h@x.ch', NOW + 2 * H, NOW - H);
    expect(col(b, 'p').paused_at).toBeNull();
    expect(heard).toEqual([]);
    // The same listener hears the extension once the end has passed.
    vi.setSystemTime((NOW + 3 * H) * 1000);
    login(b, 'h@x.ch', NOW + 30 * H, NOW + 3 * H - 10);
    expect(heard).toEqual(['g-h@x.ch']);
    vi.useRealTimers();
  });

  it('a plan whose write fails fails the login: nothing commits, and the next login after the cause is gone pauses both', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const b = box();
    listen(b);
    plan(b, 'bad', { by: 'h@x.ch' });
    plan(b, 'good', { by: 'h@x.ch' });
    b.db.exec("CREATE TRIGGER boom BEFORE UPDATE OF paused_at ON triggers WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    // After this login commits the end is no longer proven, so no sweep could pause 'bad' later.
    expect(() => login(b, 'h@x.ch', NOW + H, NOW - 10)).toThrow('plan bad: pausing it failed, the login is refused');
    expect(b.ends.isLive('g-h@x.ch')).toBe(false);
    expect(b.ends.endOf('g-h@x.ch')).toBe(NOW - H);
    expect(col(b, 'good').paused_at).toBeNull();
    expect(col(b, 'bad').paused_at).toBeNull();
    b.db.exec('DROP TRIGGER boom');
    login(b, 'h@x.ch', NOW + H, NOW - 10);
    expect(b.ends.isLive('g-h@x.ch')).toBe(true);
    expect(col(b, 'good').paused_at).toBe(NOW);
    expect(col(b, 'bad').paused_at).toBe(NOW);
    vi.useRealTimers();
  });

  it('a plan whose workflow cannot be read does not refuse the login: the login goes through, and every such plan pauses for the mandate of the login, also one it has only through the workflow, and stays paused once the read works again', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const b = box();
    listen(b);
    workflow(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    plan(b, 'via-wf', { effect: 'run_workflow', workflow: 'wf' });
    plan(b, 'own-on-wf', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'wf' });
    plan(b, 'own', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    b.db.exec('ALTER TABLE workflows RENAME COLUMN mandate_edited_at TO gone');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    login(b, 'h@x.ch', NOW + H, NOW - 10);
    const lines = err.mock.calls.map((c) => String(c[0]));
    err.mockRestore();
    b.db.exec('ALTER TABLE workflows RENAME COLUMN gone TO mandate_edited_at');
    expect(b.ends.endOf('g-h@x.ch')).toBe(NOW + H);
    expect(col(b, 'own').paused_at).toBe(NOW);
    expect(col(b, 'own-on-wf').paused_at).toBe(NOW);
    // Fail-closed: the gate refusing it held only while the read failed; now the read works again.
    expect(col(b, 'via-wf').paused_at).toBe(NOW);
    expect(JSON.parse(String(col(b, 'via-wf').paused_for)).map((e: { mandateId: string; email: string; roles: string[] }) => [e.mandateId, e.email, e.roles])).toEqual([['g-h@x.ch', 'h@x.ch', []]]);
    expect(lines.filter((l) => l.includes('who set up its workflow could not be read, paused for the mandate of this login')).map((l) => l.slice(0, 22)))
      .toEqual(['[lynox] plan via-wf: w', '[lynox] plan own-on-wf']);
    vi.useRealTimers();
  });

  it('a login that names no address cannot pause such a plan, so it is refused rather than let through', () => {
    const b = box();
    workflow(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    plan(b, 'via-wf', { effect: 'run_workflow', workflow: 'wf' });
    b.db.exec('ALTER TABLE workflows RENAME COLUMN mandate_edited_at TO gone');
    const before = { ends_at: NOW - H, revoked_at: null };
    expect(() => pauseEndedPlans({ db: b.db, endOf: (id) => (id === 'g-h@x.ch' ? before : undefined), onlyMandate: 'g-h@x.ch', nowS: NOW }))
      .toThrow('the login names no address to pause it for');
    expect(col(b, 'via-wf').paused_at).toBeNull();
  });

  it('a failure of the transaction itself fails the login, records nothing, and the next login after the cause is gone succeeds', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    login(b, 'h@x.ch', NOW - H, NOW - 2 * H);
    const stop = b.ends.onExtendAfterEnd(() => { throw new Error('disk I/O error'); });
    expect(() => login(b, 'h@x.ch', NOW + H, NOW - 10)).toThrow('disk I/O error');
    // Nothing committed: the end is the old one, and the in-process cache did not take the login.
    expect(b.ends.endOf('g-h@x.ch')).toBe(NOW - H);
    stop();
    listen(b);
    login(b, 'h@x.ch', NOW + H, NOW - 10);
    expect(b.ends.endOf('g-h@x.ch')).toBe(NOW + H);
    expect(col(b, 'p').paused_at).toBe(NOW);
    vi.useRealTimers();
  });
});

describe("the owner's notice", () => {
  function paused(b: Box, id: string, email: string, reason: 'expired' | 'revoked' = 'expired'): void {
    plan(b, id, { by: email });
    writePause(b.db, id, [{ mandateId: `g-${email}`, email, reason, endsAt: NOW - H, roles: ['created'], closedPrompt: false }], NOW);
  }

  it('one notice per mandate with its count, claimed once', () => {
    const b = box();
    paused(b, 'a', 'h@x.ch');
    paused(b, 'b', 'h@x.ch');
    const first = claimPauseNotices(b.db, NOW);
    expect(first).toHaveLength(1);
    expect(first[0]!.title).toContain('2 plans are paused');
    expect(first[0]!.body).toContain('2 plans in which they created or changed something are paused');
    expect(claimPauseNotices(b.db, NOW + 60)).toEqual([]);
  });

  it('two processes on one file send it once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-pause-two-'));
    const a = box(dir);
    const c = box(dir);
    paused(a, 'p', 'h@x.ch');
    expect([...claimPauseNotices(a.db, NOW), ...claimPauseNotices(c.db, NOW)]).toHaveLength(1);
  });

  it('a second pause of the same plan is told again', () => {
    const b = box();
    paused(b, 'p', 'h@x.ch');
    expect(claimPauseNotices(b.db, NOW)).toHaveLength(1);
    b.db.prepare('UPDATE triggers SET paused_at = NULL WHERE id = ?').run('p');
    writePause(b.db, 'p', [], NOW + 10);
    expect(claimPauseNotices(b.db, NOW + 20)).toHaveLength(1);
  });

  it('a plan completed after its pause is not told and not counted', () => {
    const b = box();
    paused(b, 'p', 'h@x.ch');
    b.manager.complete('p');
    expect(claimPauseNotices(b.db, NOW)).toEqual([]);
  });

  it('a member that ends after the plan was told about is not told again (one notice per plan)', () => {
    const b = box();
    paused(b, 'p', 'first@x.ch');
    expect(claimPauseNotices(b.db, NOW)).toHaveLength(1);
    writePause(b.db, 'p', [{ mandateId: 'g-second', email: 'second@x.ch', reason: 'expired', endsAt: NOW, roles: ['edited'], closedPrompt: false }], NOW + 10);
    expect(pausedForOf(col(b, 'p').paused_for).entries).toHaveLength(2);
    expect(claimPauseNotices(b.db, NOW + 20)).toEqual([]);
  });

  it('one mandate with one end is one notice, as before the grouping by end', () => {
    const b = box();
    paused(b, 'a', 'h@x.ch');
    paused(b, 'c', 'h@x.ch');
    paused(b, 'd', 'h@x.ch');
    const notices = claimPauseNotices(b.db, NOW);
    expect(notices.map((n) => n.title)).toEqual(['⏸ 3 plans are paused']);
  });

  it('one mandate with two ends is two notices, each with its own date and count, and none is lost', () => {
    const b = box();
    const at = (id: string, endsAt: number): void => {
      plan(b, id, { by: 'h@x.ch' });
      writePause(b.db, id, [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt, roles: ['created'], closedPrompt: false }], NOW);
    };
    at('a', Date.UTC(2026, 9, 31) / 1000);
    at('c', Date.UTC(2026, 10, 30) / 1000);
    at('d', Date.UTC(2026, 10, 30) / 1000);
    const bodies = claimPauseNotices(b.db, NOW).map((n) => n.body).sort();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatch(/^h@x\.ch had access until 2026-10-31\. A plan /);
    expect(bodies[1]).toMatch(/^h@x\.ch had access until 2026-11-30\. 2 plans /);
  });

  it('the sentence about a warning follows the entries of the group: all, some or none warned', () => {
    const b = box();
    const at = (id: string, email: string, warned: boolean): void => {
      plan(b, id, { by: email });
      writePause(b.db, id, [{ mandateId: `g-${email}`, email, reason: 'expired', endsAt: NOW - H, roles: ['created'], closedPrompt: false, warned }], NOW);
    };
    at('a1', 'all@x.ch', true);
    at('a2', 'all@x.ch', true);
    at('s1', 'some@x.ch', true);
    at('s2', 'some@x.ch', false);
    at('n1', 'none@x.ch', false);
    at('n2', 'none@x.ch', false);
    const byName = Object.fromEntries(claimPauseNotices(b.db, NOW).map((n) => [n.body.split(' ')[0]!, n.body]));
    expect(byName['all@x.ch']).not.toContain('advance notice');
    expect(byName['some@x.ch']!.endsWith(' Not all had advance notice.')).toBe(true);
    expect(byName['none@x.ch']!.endsWith(' There was no advance notice.')).toBe(true);
  });

  it('an expiry and a revoke of one mandate at one end are two notices: the expiry still says it had no warning', () => {
    const b = box();
    const at = (id: string, reason: 'expired' | 'revoked'): void => {
      plan(b, id, { by: 'h@x.ch' });
      writePause(b.db, id, [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason, endsAt: NOW - H, roles: ['created'], closedPrompt: false, warned: false }], NOW);
    };
    // The revoke first, so a group by mandate and end alone would take its wording.
    at('r', 'revoked');
    at('e', 'expired');
    const bodies = claimPauseNotices(b.db, NOW).map((n) => n.body).sort();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.endsWith(' There was no advance notice.')).toBe(true);
    expect(bodies[1]!.startsWith("h@x.ch's access was revoked.")).toBe(true);
  });

  it('says a revoke as a revoke, and one plan in the singular', () => {
    const b = box();
    paused(b, 'p', 'h@x.ch', 'revoked');
    const [n] = claimPauseNotices(b.db, NOW);
    expect(n!.title).toBe('⏸ A plan is paused');
    expect(n!.body.startsWith("h@x.ch's access was revoked.")).toBe(true);
  });

  const ended = (email: string, reason: 'expired' | 'revoked'): PausedFor =>
    ({ mandateId: 'g', email, reason, endsAt: Date.UTC(2026, 9, 31) / 1000, roles: ['created'], closedPrompt: false });
  const EXTENDED = 'even if the access has since been extended.';
  const NO_ADVANCE = 'There was no advance notice.';

  it('the four wordings, exactly', () => {
    expect([1, 3].map((c) => pauseNotice(ended('h@x.ch', 'expired'), c, 'none').body)).toEqual([
      'h@x.ch had access until 2026-10-31. A plan in which they created or changed something is paused. It runs again only once you take it over, even if the access has since been extended. There was no advance notice.',
      'h@x.ch had access until 2026-10-31. 3 plans in which they created or changed something are paused. The plans run again only once you take them over, even if the access has since been extended. There was no advance notice.',
    ]);
    expect([1, 3].map((c) => pauseNotice(ended('h@x.ch', 'revoked'), c, 'none').body)).toEqual([
      "h@x.ch's access was revoked. A plan in which they created or changed something is paused. It runs again only once you take it over.",
      "h@x.ch's access was revoked. 3 plans in which they created or changed something are paused. The plans run again only once you take them over.",
    ]);
  });

  it('an expiry says whether its plans were warned, per entry; a revocation never does', () => {
    // The sentence follows the delivered warnings, not a switch (legal, POS-069 Nachtrag 5).
    for (const count of [1, 3]) {
      expect(pauseNotice(ended('h@x.ch', 'expired'), count, 'none').body.endsWith(NO_ADVANCE)).toBe(true);
      expect(pauseNotice(ended('h@x.ch', 'expired'), count, 'all').body.endsWith(EXTENDED)).toBe(true);
      for (const warned of ['all', 'some', 'none'] as const) {
        expect(pauseNotice(ended('h@x.ch', 'revoked'), count, warned).body).not.toContain('advance notice');
      }
    }
    expect(pauseNotice(ended('h@x.ch', 'expired'), 3, 'some').body.endsWith(' Not all had advance notice.')).toBe(true);
  });

  it('a tap on the notice opens the paused plans, for either reason', () => {
    for (const reason of ['expired', 'revoked'] as const) {
      expect(pauseNotice(ended('h@x.ch', reason), 2, 'none').data).toEqual({ pausedPlans: '1' });
    }
  });

  it('goes to the owner\'s devices only: it names a helper and how their access ended', () => {
    for (const reason of ['expired', 'revoked'] as const) {
      for (const count of [1, 3]) expect(pauseNotice(ended('h@x.ch', reason), count, 'none').audience).toBe('owner');
    }
  });

  it('a long name gives way with "…", and no sentence is cut', () => {
    const long = `${'a'.repeat(70)}@example.invalid`;
    for (const reason of ['expired', 'revoked'] as const) {
      for (const count of [1, 12, 1234]) {
        const body = pauseNotice(ended(long, reason), count, 'none').body;
        expect(body.length, `${reason} ${String(count)}`).toBeLessThanOrEqual(PAUSE_NOTICE_BODY_MAX);
        // Cut only where the full name does not fit, and then to the bound exactly.
        if (body.startsWith(long)) expect(body).not.toContain('…');
        else expect([body.length, /^a+…/.test(body)]).toEqual([PAUSE_NOTICE_BODY_MAX, true]);
        expect(body.endsWith(reason === 'expired' ? NO_ADVANCE : 'take it over.') || body.endsWith('take them over.')).toBe(true);
        if (reason === 'expired') expect(body).toContain(EXTENDED);
      }
    }
    // The expiry with a long name is the case that is cut.
    expect(pauseNotice(ended(long, 'expired'), 12, 'none').body).toMatch(/^a+… had access until/);
    // A name that fits is not touched. The sentence that no warning came leaves an expiry of 2–99
    // plans 24 characters of name: 24 fit, 25 give way.
    const fits = pauseNotice(ended(`${'b'.repeat(19)}@x.ch`, 'expired'), 12, 'none').body;
    expect(fits).toContain(`${'b'.repeat(19)}@x.ch had access until`);
    expect(fits).not.toContain('…');
    expect(pauseNotice(ended(`${'b'.repeat(20)}@x.ch`, 'expired'), 12, 'none').body).toContain('…');
    // A mixed group leaves 25 (ux U-065), and with every plan warned there is no sentence to make room for.
    expect(pauseNotice(ended(`${'b'.repeat(20)}@x.ch`, 'expired'), 12, 'some').body).not.toContain('…');
    expect(pauseNotice(ended(`${'b'.repeat(21)}@x.ch`, 'expired'), 12, 'some').body).toContain('…');
    expect(pauseNotice(ended(`${'b'.repeat(48)}@x.ch`, 'expired'), 12, 'all').body).not.toContain('…');
    expect(pauseNotice(ended(`${'b'.repeat(49)}@x.ch`, 'expired'), 12, 'all').body).toContain('…');
  });
});

describe('whether the pause notice tells a webhook event the pause ended', () => {
  /** The event ended at this instant (`updated_at`); the notice times are whole seconds around it. */
  const ENDED_S = NOW;
  function setup(): { b: Box; t: string; ev: string } {
    const b = box();
    // The query joins on the trigger's id only; the kind of plan does not enter it.
    const t = plan(b, 'p-hook');
    const ev = 'ev-1';
    b.db.prepare(
      `INSERT INTO inbound_events (id, trigger_id, dedup_key, received_at, state, reason, values_json, headers_json, updated_at)
       VALUES (?, ?, 'k-1', ?, 'failed', 'x', NULL, '{}', ?)`,
    ).run(ev, t, new Date((ENDED_S - 10) * 1000).toISOString(), new Date(ENDED_S * 1000 + 400).toISOString());
    b.db.prepare('UPDATE triggers SET paused_at = ? WHERE id = ?').run(ENDED_S - 5, t);
    return { b, t, ev };
  }
  const noticed = (b: Box, t: string, at: number | null): void => { b.db.prepare('UPDATE triggers SET pause_noticed_at = ? WHERE id = ?').run(at, t); };

  it('covers it while the notice is still to be claimed', () => {
    const { b, t, ev } = setup();
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(true);
  });

  it('covers it when the notice was claimed after the event ended, or in the same second', () => {
    const { b, t, ev } = setup();
    noticed(b, t, ENDED_S + 1);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(true);
    noticed(b, t, ENDED_S);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(true);
  });

  it('does not cover it when the notice was claimed before the event ended', () => {
    const { b, t, ev } = setup();
    noticed(b, t, ENDED_S - 1);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(false);
  });

  it('does not cover it for a completed plan, a plan not paused, or with the switch off', () => {
    const { b, t, ev } = setup();
    b.db.prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(t);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(false);
    b.db.prepare("UPDATE triggers SET status = 'open', paused_at = NULL WHERE id = ?").run(t);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(false);
    b.db.prepare('UPDATE triggers SET paused_at = ? WHERE id = ?').run(ENDED_S - 5, t);
    expect(pauseNoticeCovers(b.db, t, ev), 'control: paused and open again').toBe(true);
    restore();
    restore = setPlanPauseForTests(false);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(false);
  });

  it('covers it once the notice was claimed after the event ended, whatever became of the plan since', () => {
    const { b, t, ev } = setup();
    noticed(b, t, ENDED_S + 1);
    b.db.prepare("UPDATE triggers SET status = 'completed', paused_at = NULL WHERE id = ?").run(t);
    restore();
    restore = setPlanPauseForTests(false);
    expect(pauseNoticeCovers(b.db, t, ev)).toBe(true);
    noticed(b, t, ENDED_S - 1);
    expect(pauseNoticeCovers(b.db, t, ev), 'control: claimed before the end').toBe(false);
  });

  it('reads only the event of that trigger', () => {
    const { b, t, ev } = setup();
    const other = plan(b, 'p-other');
    b.db.prepare(
      `INSERT INTO inbound_events (id, trigger_id, dedup_key, received_at, state, reason, values_json, headers_json, updated_at)
       VALUES ('ev-2', ?, 'k-2', ?, 'failed', 'x', NULL, '{}', ?)`,
    ).run(other, new Date((ENDED_S - 10) * 1000).toISOString(), new Date(ENDED_S * 1000).toISOString());
    expect(pauseNoticeCovers(b.db, t, ev), 'control: its own event').toBe(true);
    expect(pauseNoticeCovers(b.db, t, 'ev-2')).toBe(false);
  });
});

describe("the owner's advance warning (641c-2b)", () => {
  /** A mandate whose end is `endsAt`, as its login wrote it. */
  const ending = (b: Box, endsAt: number, email = 'h@x.ch'): void => { login(b, email, endsAt, NOW - 2 * H); };
  const warnedRows = (b: Box): Array<{ trigger_id: string; delivered_at: number | null }> =>
    b.db.prepare('SELECT trigger_id, delivered_at FROM plan_advance_warnings ORDER BY trigger_id').all() as never;
  /** A one-off a mandate created, run once at `at`. */
  const oneOff = (b: Box, id: string, at: string, status?: string): void => {
    b.history.insertTrigger({
      id, title: `Plan ${id}`, source: 'manual', effect: 'run_agent', nextRunAt: at,
      confirmedAt: '2027-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: tag('h@x.ch'), createdMandateId: 'g-h@x.ch',
    });
    if (status !== undefined) b.db.prepare('UPDATE triggers SET status = ? WHERE id = ?').run(status, id);
  };
  const iso = (s: number): string => new Date(s * 1000).toISOString();

  it('names no person a person erasure took the address of: no warning goes out for them', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET created_by = 'mandate:~g1' WHERE id = 'p'").run();
    ending(b, NOW + ADVANCE_WARNING_S);
    expect(claimAdvanceWarnings(b.db, NOW)).toEqual([]);
  });

  it('goes out once the end is less than a day away, not before, not once it has passed, never for a revoke', () => {
    expect(ADVANCE_WARNING_S).toBe(24 * 60 * 60);
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ending(b, NOW + ADVANCE_WARNING_S);
    expect(claimAdvanceWarnings(b.db, NOW - 1)).toEqual([]);
    expect(claimAdvanceWarnings(b.db, NOW)).toHaveLength(1);

    const passed = box();
    plan(passed, 'p', { by: 'h@x.ch' });
    ending(passed, NOW);
    expect(claimAdvanceWarnings(passed.db, NOW)).toEqual([]);

    const revoked = box();
    plan(revoked, 'p', { by: 'h@x.ch' });
    ending(revoked, NOW + H);
    revoked.ends.revoke('g-h@x.ch', NOW - H);
    expect(claimAdvanceWarnings(revoked.db, NOW)).toEqual([]);
  });

  it('the plans there at the first sweep are one warning per mandate and end, with their count, and it goes once', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    plan(b, 'c', { by: 'h@x.ch' });
    plan(b, 'o', { by: 'other@x.ch' });
    ending(b, NOW + H);
    ending(b, NOW + 2 * H, 'other@x.ch');
    const first = claimAdvanceWarnings(b.db, NOW);
    expect(first.map((w) => [w.message.title, w.keys.length]).sort()).toEqual([['A plan will pause soon', 1], ['Plans will pause soon', 2]]);
    expect(first.find((w) => w.keys.length === 2)!.message.body).toContain('Then 2 plans in which they created');
    expect(claimAdvanceWarnings(b.db, NOW + 60)).toEqual([]);
    expect(warnedRows(b).map((r) => r.trigger_id)).toEqual(['a', 'c', 'o']);
  });

  it('a sweep with nothing new to claim writes nothing: no claiming statement is even prepared', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ending(b, NOW + H);
    expect(claimAdvanceWarnings(b.db, NOW)).toHaveLength(1);
    const prepared: string[] = [];
    const prepare = b.db.prepare.bind(b.db);
    vi.spyOn(b.db, 'prepare').mockImplementation(((sql: string) => { prepared.push(sql); return prepare(sql); }) as typeof b.db.prepare);
    expect(claimAdvanceWarnings(b.db, NOW + 60)).toEqual([]);
    expect(prepared.filter((q) => q.startsWith('INSERT'))).toEqual([]);
  });

  it('a plan that joins after the warning gets its own, as one more plan; those named before are not named again', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    ending(b, NOW + H);
    const [first] = claimAdvanceWarnings(b.db, NOW);
    markWarningsDelivered(b.db, first!.keys, NOW + 1);
    plan(b, 'late', { by: 'h@x.ch' });
    const [w, ...rest] = claimAdvanceWarnings(b.db, NOW + 60);
    expect(rest).toEqual([]);
    expect(w!.keys.map((k) => k.triggerId)).toEqual(['late']);
    expect(w!.message.title).toBe('A plan will pause soon');
    expect(w!.message.body).toContain('Then one more plan in which they created');
  });

  it('a plan that joins after a warning no channel accepted is not "one more": the owner may have had none', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    ending(b, NOW + H);
    expect(claimAdvanceWarnings(b.db, NOW)).toHaveLength(1);
    plan(b, 'late', { by: 'h@x.ch' });
    const [w] = claimAdvanceWarnings(b.db, NOW + 60);
    expect(w!.keys.map((k) => k.triggerId)).toEqual(['late']);
    expect(w!.message.body).toContain('Then a plan in which they created');
  });

  it('an extension (a later end) warns again once that end is less than a day away', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    plan(b, 'c', { by: 'h@x.ch' });
    ending(b, NOW + H);
    expect(claimAdvanceWarnings(b.db, NOW)).toHaveLength(1);
    login(b, 'h@x.ch', NOW + 30 * H, NOW);
    expect(claimAdvanceWarnings(b.db, NOW + 60)).toEqual([]);
    const again = claimAdvanceWarnings(b.db, NOW + 6 * H);
    expect(again.map((w) => w.keys.length)).toEqual([2]);
    // A new end, so not "one more": the earlier warning was of another end.
    expect(again[0]!.message.body).toContain('Then 2 plans');
  });

  it('counts the plans the end would pause: through the workflow too, without completed, paused, disabled or unconsented ones, nor a one-off done by then', () => {
    const b = box();
    const end = NOW + H;
    ending(b, end);
    plan(b, 'cron', { by: 'h@x.ch' });
    workflow(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    plan(b, 'via-wf', { effect: 'run_workflow', workflow: 'wf' });
    plan(b, 'done', { by: 'h@x.ch' });
    b.manager.complete('done');
    plan(b, 'paused', { by: 'h@x.ch' });
    b.db.prepare('UPDATE triggers SET paused_at = 1 WHERE id = ?').run('paused');
    plan(b, 'off', { by: 'h@x.ch' });
    b.db.prepare('UPDATE triggers SET enabled = 0 WHERE id = ?').run('off');
    plan(b, 'proposal', { by: 'h@x.ch', stamped: false });
    plan(b, 'failed-cron', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET status = 'failed' WHERE id = ?").run('failed-cron');
    oneOff(b, 'once-before', iso(end - 60));
    oneOff(b, 'once-after', iso(end + 60));
    oneOff(b, 'once-failed', iso(end + 60), 'failed');
    const [w] = claimAdvanceWarnings(b.db, NOW);
    expect(w!.keys.map((k) => k.triggerId).sort()).toEqual(['cron', 'failed-cron', 'once-after', 'via-wf']);
    expect(w!.message.body).toContain('Then 4 plans');
  });

  it('a plan whose workflow cannot be read is skipped with one line on stderr per process, and the others are warned', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    workflow(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    plan(b, 'via-wf', { effect: 'run_workflow', workflow: 'wf' });
    ending(b, NOW + H);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const prepare = b.db.prepare.bind(b.db);
    vi.spyOn(b.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('FROM workflows WHERE id')) throw new Error('disk I/O error');
      return prepare(sql);
    }) as typeof b.db.prepare);
    const [w] = claimAdvanceWarnings(b.db, NOW);
    expect(w!.keys.map((k) => k.triggerId)).toEqual(['a']);
    claimAdvanceWarnings(b.db, NOW + 60);
    expect(err.mock.calls.filter(([l]) => String(l).includes('plan via-wf'))).toHaveLength(1);
  });

  it('the three wordings, exactly, to the owner only, with no tap target', () => {
    const end = Date.UTC(2026, 10, 12, 9) / 1000;
    expect([advanceWarning('h@x.ch', end, 3, false), advanceWarning('h@x.ch', end, 1, false), advanceWarning('h@x.ch', end, 1, true)]
      .map((m) => [m.title, m.body, m.audience, m.data])).toEqual([
      ['Plans will pause soon', 'h@x.ch has access until 2026-11-12. Then 3 plans in which they created or changed something will pause, even if you extended the access, unless they sign in once before then. Once paused, you can take them over.', 'owner', undefined],
      ['A plan will pause soon', 'h@x.ch has access until 2026-11-12. Then a plan in which they created or changed something will pause, even if you extended the access, unless they sign in once before then. Once paused, you can take it over.', 'owner', undefined],
      ['A plan will pause soon', 'h@x.ch has access until 2026-11-12. Then one more plan in which they created or changed something will pause, even if you extended the access, unless they sign in once before then. Once paused, you can take it over.', 'owner', undefined],
    ]);
  });

  it('every wording fits a push with a 30-character name and 99 plans, and a longer name gives way to the bound', () => {
    const end = Date.UTC(2026, 10, 12, 9) / 1000;
    const name = `${'n'.repeat(25)}@x.ch`;
    for (const [count, more] of [[99, false], [1, false], [1, true]] as const) {
      const body = advanceWarning(name, end, count, more).body;
      expect(body.length, `${String(count)} ${String(more)}`).toBeLessThanOrEqual(PAUSE_NOTICE_BODY_MAX);
      expect(body.startsWith(name)).toBe(true);
      const long = advanceWarning(`${'a'.repeat(70)}@example.invalid`, end, count, more).body;
      expect([long.length, /^a+… has access until/.test(long)]).toEqual([PAUSE_NOTICE_BODY_MAX, true]);
    }
  });

  it('a pause says warned only for a plan whose warning of that end was delivered, on every way of pausing', () => {
    const b = box();
    for (const id of ['delivered', 'claimed', 'gate']) plan(b, id, { by: 'h@x.ch' });
    ending(b, NOW + H);
    const [w] = claimAdvanceWarnings(b.db, NOW);
    markWarningsDelivered(b.db, w!.keys.filter((k) => k.triggerId !== 'claimed'), NOW + 1);
    const after = NOW + 2 * H;
    expect(pausePlanNow(b.db, 'gate', (id) => b.ends.endRow(id), false, after)).toBe(true);
    sweep(b, after);
    const warned = (id: string): boolean | undefined => pausedForOf(col(b, id).paused_for).entries[0]?.warned;
    expect([warned('delivered'), warned('claimed'), warned('gate')]).toEqual([true, false, true]);
  });

  it('a delivered warning of an earlier end does not make a pause at a later end warned', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ending(b, NOW + H);
    const [w] = claimAdvanceWarnings(b.db, NOW);
    markWarningsDelivered(b.db, w!.keys, NOW);
    login(b, 'h@x.ch', NOW + 2 * H, NOW + 1);
    expect(deliveredWarning(b.db, 'p')('g-h@x.ch', NOW + H)).toBe(true);
    expect(deliveredWarning(b.db, 'p')('g-h@x.ch', NOW + 2 * H)).toBe(false);
    sweep(b, NOW + 3 * H);
    expect(pausedForOf(col(b, 'p').paused_for).entries[0]?.warned).toBe(false);
  });

  it('a warning a channel accepted only once the end had passed is not advance notice', () => {
    const b = box();
    for (const id of ['before', 'at', 'after']) plan(b, id, { by: 'h@x.ch' });
    ending(b, NOW + H);
    const [w] = claimAdvanceWarnings(b.db, NOW);
    const key = (id: string) => w!.keys.filter((k) => k.triggerId === id);
    markWarningsDelivered(b.db, key('before'), NOW + H - 1);
    markWarningsDelivered(b.db, key('at'), NOW + H);
    markWarningsDelivered(b.db, key('after'), NOW + H + 30);
    sweep(b, NOW + 2 * H);
    const warned = (id: string): boolean | undefined => pausedForOf(col(b, id).paused_for).entries[0]?.warned;
    expect([warned('before'), warned('at'), warned('after')]).toEqual([true, false, false]);
  });

  it('marks only the rows it is given, and keeps the first delivery time', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    plan(b, 'c', { by: 'h@x.ch' });
    ending(b, NOW + H);
    const [w] = claimAdvanceWarnings(b.db, NOW);
    markWarningsDelivered(b.db, w!.keys.filter((k) => k.triggerId === 'a'), NOW + 5);
    markWarningsDelivered(b.db, w!.keys, NOW + 9);
    expect(warnedRows(b)).toEqual([{ trigger_id: 'a', delivered_at: NOW + 5 }, { trigger_id: 'c', delivered_at: NOW + 9 }]);
  });

  it('with the switch off nothing is claimed', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ending(b, NOW + H);
    restore();
    restore = setPlanPauseForTests(false);
    expect(claimAdvanceWarnings(b.db, NOW)).toEqual([]);
    expect(warnedRows(b)).toEqual([]);
  });

  it("a plan's rows go with the plan, and the owner's erasure empties the table", () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    plan(b, 'c', { by: 'h@x.ch' });
    ending(b, NOW + H);
    claimAdvanceWarnings(b.db, NOW);
    b.db.prepare('DELETE FROM triggers WHERE id = ?').run('a');
    expect(warnedRows(b).map((r) => r.trigger_id)).toEqual(['c']);
    b.engineDb.deleteAllData();
    expect(warnedRows(b)).toEqual([]);
  });
});

describe('the advance warning under a forced race', () => {
  /** Runs `between` after A has read what it would claim and before its claiming transaction. */
  function raced(a: Box, between: () => void): ReturnType<Box['engineDb']['getDb']> {
    return new Proxy(a.db, {
      get(target, key, receiver) {
        if (key !== 'prepare') return Reflect.get(target, key, receiver) as unknown;
        return (sql: string) => {
          if (sql.startsWith('INSERT OR IGNORE INTO plan_advance_warnings')) between();
          return target.prepare(sql);
        };
      },
    });
  }
  function two(): { a: Box; c: Box } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-warn-race-'));
    const a = box(dir);
    const c = box(dir);
    plan(a, 'p', { by: 'h@x.ch' });
    plan(a, 'q', { by: 'h@x.ch' });
    login(a, 'h@x.ch', NOW + H, NOW - 2 * H);
    return { a, c };
  }

  it('a second process that claims in between leaves the first one warning of nothing: one warning in all', () => {
    const { a, c } = two();
    let fromC: ReturnType<typeof claimAdvanceWarnings> = [];
    const fromA = claimAdvanceWarnings(raced(a, () => { fromC = claimAdvanceWarnings(c.db, NOW); }), NOW);
    expect(fromC.map((w) => w.keys.length)).toEqual([2]);
    expect(fromA).toEqual([]);
  });

  it('a plan paused in between, or an end a login moved in between, is not warned of', () => {
    const { a, c } = two();
    const fromA = claimAdvanceWarnings(raced(a, () => {
      c.db.prepare('UPDATE triggers SET paused_at = 1 WHERE id = ?').run('p');
    }), NOW);
    expect(fromA.map((w) => w.keys.map((k) => k.triggerId))).toEqual([['q']]);

    const moved = two();
    const none = claimAdvanceWarnings(raced(moved.a, () => {
      login(moved.c, 'h@x.ch', NOW + 40 * H, NOW);
    }), NOW);
    expect(none).toEqual([]);

    const revoked = two();
    expect(claimAdvanceWarnings(raced(revoked.a, () => { revoked.c.ends.revoke('g-h@x.ch', NOW); }), NOW)).toEqual([]);
    // Disabled, completed or stopped in between: the claim reads the plan again and leaves it out.
    for (const change of ["UPDATE triggers SET enabled = 0 WHERE id = 'p'", "UPDATE triggers SET status = 'completed' WHERE id = 'p'", "UPDATE triggers SET status = 'stopped' WHERE id = 'p'"]) {
      const t = two();
      const w = claimAdvanceWarnings(raced(t.a, () => { t.c.db.prepare(change).run(); }), NOW);
      expect(w.map((x) => x.keys.map((k) => k.triggerId)), change).toEqual([['q']]);
    }
  });
});

describe('the advance warning\'s claiming transaction', () => {
  it('holds the write lock from its first read: a second process cannot write until the claims are in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-warn-lock-'));
    const a = box(dir);
    const c = box(dir);
    plan(a, 'p', { by: 'h@x.ch' });
    plan(a, 'q', { by: 'h@x.ch' });
    login(a, 'h@x.ch', NOW + H, NOW - 2 * H);
    c.db.pragma('busy_timeout = 0');
    let refused: string | undefined = 'not tried';
    const reread = 'SELECT paused_at, status, enabled, source, next_run_at FROM triggers WHERE id = ?';
    const raced = new Proxy(a.db, {
      get(target, key, receiver) {
        if (key !== 'prepare') return Reflect.get(target, key, receiver) as unknown;
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (sql !== reread) return stmt;
          return new Proxy(stmt, {
            get(s, k, r) {
              if (k !== 'get') return Reflect.get(s, k, r) as unknown;
              return (...args: unknown[]) => {
                // Inside the claim's transaction, at its first read: C tries to write.
                if (refused === 'not tried') {
                  try {
                    c.db.prepare("UPDATE triggers SET title = 'x' WHERE id = 'q'").run();
                    refused = undefined;
                  } catch (err: unknown) {
                    refused = (err as { code?: string }).code;
                  }
                }
                return (s.get as (...a: unknown[]) => unknown).apply(s, args);
              };
            },
          });
        };
      },
    });
    const w = claimAdvanceWarnings(raced, NOW);
    expect(refused).toBe('SQLITE_BUSY');
    expect(w.map((x) => x.keys.length)).toEqual([2]);
  });
});

describe('the migration', () => {
  it('v57 adds the four pause columns, NULL on every existing row', () => {
    const b = box();
    expect((b.db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(114);
    const cols = (b.db.prepare('PRAGMA table_info(triggers)').all() as Array<{ name: string; dflt_value: unknown }>)
      .filter((c) => c.name.startsWith('pause'));
    // `paused_db_at` is v60's (the takeover's clock), not v57's.
    expect(cols.map((c) => [c.name, c.dflt_value])).toEqual([
      ['paused_at', null], ['paused_due_at', null], ['paused_for', null], ['pause_noticed_at', null], ['paused_db_at', null],
    ]);
  });
});

describe('the notice under a forced race', () => {
  it('a second process that claims between the first one\'s read and its claim leaves the first one sending nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-pause-race-'));
    const a = box(dir);
    const c = box(dir);
    plan(a, 'p', { by: 'h@x.ch' });
    writePause(a.db, 'p', [{ mandateId: 'g', email: 'h@x.ch', reason: 'expired', endsAt: NOW - H, roles: ['created'], closedPrompt: false }], NOW);
    let fromC: ReturnType<typeof claimPauseNotices> = [];
    // A has read the pending rows; before its claim is prepared, C claims and sends.
    const raced = new Proxy(a.db, {
      get(target, key, receiver) {
        if (key !== 'prepare') return Reflect.get(target, key, receiver) as unknown;
        return (sql: string) => {
          if (sql.startsWith('UPDATE triggers SET pause_noticed_at')) fromC = claimPauseNotices(c.db, NOW);
          return target.prepare(sql);
        };
      },
    });
    const fromA = claimPauseNotices(raced, NOW);
    expect(fromC).toHaveLength(1);
    expect(fromA).toEqual([]);
  });
});

describe('the briefing', () => {
  it('says a paused plan is paused, not when it runs next', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    b.db.prepare('UPDATE triggers SET paused_at = 1 WHERE id = ?').run('p');
    const text = b.manager.getBriefingSummary();
    expect(text).toContain('paused until the owner takes it over');
    expect(text).not.toContain(`next run ${DUE}`);
  });
});

describe('the German pause notice and advance warning (ux, legal 2026-11-01)', () => {
  const ended = (email: string, reason: 'expired' | 'revoked'): PausedFor =>
    ({ mandateId: 'g', email, reason, endsAt: Date.UTC(2026, 9, 31) / 1000, roles: ['created'], closedPrompt: false });
  const end = Date.UTC(2026, 10, 12, 9) / 1000;
  // Both clauses of the warning, which no shortening may drop (legal).
  const EXTENDED_DE = 'auch wenn du den Zugang verlängert hast';
  const SIGN_IN_DE = 'es sei denn, die Person meldet sich vorher einmal an';

  it('the four pause wordings and their titles, exactly', () => {
    expect([1, 3].map((c) => { const m = pauseNotice(ended('h@x.ch', 'expired'), c, 'none', 'de'); return [m.title, m.body]; })).toEqual([
      ['⏸ Plan pausiert: Zugang von h@x.ch', 'Eingetragenes Ende: 31.10.2026. Ein Plan, in dem die Person etwas angelegt oder geändert hat, ist pausiert. Er läuft erst nach deiner Übernahme wieder, auch wenn der Zugang verlängert wurde. Eine Vorwarnung gab es nicht.'],
      ['⏸ 3 Pläne pausiert: Zugang von h@x.ch', 'Eingetragenes Ende: 31.10.2026. 3 Pläne, in denen die Person etwas angelegt oder geändert hat, sind pausiert. Sie laufen erst nach deiner Übernahme wieder, auch wenn der Zugang verlängert wurde. Eine Vorwarnung gab es nicht.'],
    ]);
    expect([1, 3].map((c) => pauseNotice(ended('h@x.ch', 'revoked'), c, 'none', 'de').body)).toEqual([
      'Der Zugang wurde widerrufen. Ein Plan, in dem über diesen Zugang etwas angelegt oder geändert wurde, ist pausiert. Er läuft erst wieder, wenn du ihn übernimmst.',
      'Der Zugang wurde widerrufen. 3 Pläne, in denen über diesen Zugang etwas angelegt oder geändert wurde, sind pausiert. Sie laufen erst wieder, wenn du sie übernimmst.',
    ]);
  });

  it('an expiry says whether its plans were warned; a revocation never does', () => {
    expect(pauseNotice(ended('h@x.ch', 'expired'), 3, 'some', 'de').body.endsWith(' Nicht alle hatten eine Vorwarnung.')).toBe(true);
    expect(pauseNotice(ended('h@x.ch', 'expired'), 3, 'all', 'de').body.endsWith('auch wenn der Zugang verlängert wurde.')).toBe(true);
    for (const warned of ['all', 'some', 'none'] as const) expect(pauseNotice(ended('h@x.ch', 'revoked'), 3, warned, 'de').body).not.toContain('Vorwarnung');
  });

  it('the three warning wordings and their titles, exactly, to the owner only', () => {
    expect([advanceWarning('h@x.ch', end, 3, false, 'de'), advanceWarning('h@x.ch', end, 1, false, 'de'), advanceWarning('h@x.ch', end, 1, true, 'de')]
      .map((m) => [m.title, m.body, m.audience])).toEqual([
      ['3 Pläne pausieren bald: Zugang von h@x.ch', 'Zugang bis 12.11.2026. Dann pausieren 3 Pläne, in denen die Person etwas angelegt oder geändert hat, auch wenn du den Zugang verlängert hast, es sei denn, die Person meldet sich vorher einmal an. Pausieren sie, kannst du sie übernehmen.', 'owner'],
      ['Plan pausiert bald: Zugang von h@x.ch', 'Zugang bis 12.11.2026. Dann pausiert ein Plan, in dem die Person etwas angelegt oder geändert hat, auch wenn du den Zugang verlängert hast, es sei denn, die Person meldet sich vorher einmal an. Pausiert er, kannst du ihn übernehmen.', 'owner'],
      ['Plan pausiert bald: Zugang von h@x.ch', 'Zugang bis 12.11.2026. Dann pausiert noch ein Plan, in dem die Person etwas angelegt oder geändert hat, auch wenn du den Zugang verlängert hast, es sei denn, die Person meldet sich vorher einmal an. Pausiert er, kannst du ihn übernehmen.', 'owner'],
    ]);
  });

  it('every body fits a push with 999 plans and keeps both clauses; a long name gives way in the title, with "…"', () => {
    const long = `${'a'.repeat(70)}@example.invalid`;
    const bodies = [
      ...(['expired', 'revoked'] as const).flatMap((r) => (['all', 'some', 'none'] as const).flatMap((w) => [1, 999].map((c) => pauseNotice(ended(long, r), c, w, 'de').body))),
      ...([[999, false], [1, false], [1, true]] as const).map(([c, more]) => advanceWarning(long, end, c, more, 'de').body),
    ];
    for (const b of bodies) expect(b.length, b).toBeLessThanOrEqual(PAUSE_NOTICE_BODY_MAX);
    for (const [c, more] of [[999, false], [1, false], [1, true]] as const) {
      const b = advanceWarning(long, end, c, more, 'de').body;
      expect([b.includes(EXTENDED_DE), b.includes(SIGN_IN_DE)]).toEqual([true, true]);
    }
    const titles = [pauseNotice(ended(long, 'expired'), 999, 'none', 'de').title, pauseNotice(ended(long, 'revoked'), 1, 'none', 'de').title, advanceWarning(long, end, 999, false, 'de').title, advanceWarning(long, end, 1, true, 'de').title];
    for (const t of titles) expect([t.length, t.endsWith('…'), t.includes('Zugang von aaa')], t).toEqual([PAUSE_NOTICE_TITLE_MAX, true, true]);
  });

  it('claiming in German says it in German; without a language it stays English', () => {
    const b = box();
    plan(b, 'a', { by: 'h@x.ch' });
    writePause(b.db, 'a', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: NOW - H, roles: ['created'], closedPrompt: false }], NOW);
    expect(claimPauseNotices(b.db, NOW, 'de').map((m) => m.title)).toEqual(['⏸ Plan pausiert: Zugang von h@x.ch']);
    const c = box();
    plan(c, 'a', { by: 'h@x.ch' });
    writePause(c.db, 'a', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: NOW - H, roles: ['created'], closedPrompt: false }], NOW);
    expect(claimPauseNotices(c.db, NOW).map((m) => m.title)).toEqual(['⏸ A plan is paused']);
  });
});

describe('whether a completed, paused plan needs its workflow taken over first (U-275 N6)', () => {
  // A workflow as saved: its definition names it, as `definitionExact` reads it.
  const named = (b: Box, id: string, by?: { email: string; grant: string | null }, name = 'Monatsbericht'): string => {
    workflow(b, id, by);
    b.db.prepare('UPDATE workflows SET definition_json = ? WHERE id = ?').run(JSON.stringify({ id, name, steps: [] }), id);
    return id;
  };
  const NOW_S = Math.floor(Date.now() / 1000);
  const ended = (b: Box, email: string): void => login(b, email, NOW_S - H, NOW_S - 2 * H);
  const live = (b: Box, email: string): void => login(b, email, NOW_S + H, NOW_S - H);
  const entry = (email: string): PausedFor => ({ mandateId: `g-${email}`, email, reason: 'expired', endsAt: NOW_S - H, roles: ['created'], closedPrompt: false });
  // A completed workflow plan whose pause names `pausedBy`.
  const donePlan = (b: Box, id: string, wf: string, pausedBy = 'h@x.ch'): ReturnType<RunHistory['getTrigger']> => {
    plan(b, id, { effect: 'run_workflow', workflow: wf });
    writePause(b.db, id, [entry(pausedBy)]);
    b.db.prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(id);
    return b.history.getTrigger(id);
  };
  const reader = (b: Box): ReturnType<typeof pausedDoneReaderOf> => pausedDoneReaderOf(b.history, b.ends);

  it('names the workflow when the mark a run reads has ended now, creator or editor, with or without a grant id', () => {
    const b = box();
    ended(b, 'h@x.ch');
    named(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    expect(pausedDoneWorkflow(donePlan(b, 'p', 'wf')!, reader(b))).toEqual({ kind: 'workflow', workflowId: 'wf', name: 'Monatsbericht' });
    // The editor's mark is the one a run reads: created by a live member, last changed by h.
    live(b, 'o@x.ch');
    named(b, 'wf-ed', { email: 'o@x.ch', grant: 'g-o@x.ch' });
    b.db.prepare("UPDATE workflows SET mandate_editor = ?, mandate_editor_id = ?, mandate_edited_at = datetime('now') WHERE id = 'wf-ed'").run(tag('h@x.ch'), 'g-h@x.ch');
    expect(pausedDoneWorkflow(donePlan(b, 'p-ed', 'wf-ed')!, reader(b)).kind).toBe('workflow');
    // A mark without a grant id counts as ended, as at the run.
    named(b, 'wf-nogrant', { email: 'n@x.ch', grant: null });
    expect(pausedDoneWorkflow(donePlan(b, 'p-ng', 'wf-nogrant')!, reader(b)).kind).toBe('workflow');
    // A definition that cannot be read still needs the takeover; it is named by no name.
    workflow(b, 'wf-unread', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    b.db.prepare("UPDATE workflows SET definition_json = 'not json' WHERE id = 'wf-unread'").run();
    expect(pausedDoneWorkflow(donePlan(b, 'p-unread', 'wf-unread')!, reader(b))).toEqual({ kind: 'workflow', workflowId: 'wf-unread', name: null });
  });

  it('reads the mark now, not the frozen pause: a member who ended after it counts, one renewed since does not', () => {
    const b = box();
    // Paused for a, its workflow by w, whose access ended only later.
    ended(b, 'a@x.ch');
    ended(b, 'w@x.ch');
    named(b, 'wf-w', { email: 'w@x.ch', grant: 'g-w@x.ch' });
    expect(pausedDoneWorkflow(donePlan(b, 'later', 'wf-w', 'a@x.ch')!, reader(b)).kind).toBe('workflow');
    // Paused for r, who logged in again with a later end since: the workflow takeover would answer
    // that r is live, and a new plan would run.
    ended(b, 'r@x.ch');
    named(b, 'wf-r', { email: 'r@x.ch', grant: 'g-r@x.ch' });
    const renewed = donePlan(b, 'renewed', 'wf-r', 'r@x.ch')!;
    expect(pausedDoneWorkflow(renewed, reader(b)).kind, 'control: ended, it names the workflow').toBe('workflow');
    live(b, 'r@x.ch');
    expect(pausedDoneWorkflow(renewed, reader(b))).toEqual({ kind: 'none' });
  });

  it('says none once the owner took the workflow over, for a live member\'s workflow, the owner\'s, and an agent plan', () => {
    const b = box();
    ended(b, 'h@x.ch');
    named(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    const taken = donePlan(b, 'taken', 'wf')!;
    expect(pausedDoneWorkflow(taken, reader(b)).kind, 'control: before the takeover').toBe('workflow');
    b.db.prepare('UPDATE workflows SET covered_created_by = created_by, covered_created_id = created_mandate_id, covered_created_at = created_at WHERE id = ?').run('wf');
    expect(pausedDoneWorkflow(taken, reader(b))).toEqual({ kind: 'none' });
    // Its member is live: a new plan on it would run.
    live(b, 'o@x.ch');
    named(b, 'wf-o', { email: 'o@x.ch', grant: 'g-o@x.ch' });
    expect(b.ends.isLive('g-o@x.ch'), 'the member is live').toBe(true);
    expect(pausedDoneWorkflow(donePlan(b, 'other', 'wf-o')!, reader(b))).toEqual({ kind: 'none' });
    named(b, 'wf-own');
    expect(pausedDoneWorkflow(donePlan(b, 'own', 'wf-own')!, reader(b))).toEqual({ kind: 'none' });
    expect(pausedDoneWorkflow({ effect: 'run_agent' }, reader(b))).toEqual({ kind: 'none' });
  });

  it('says unknown when its marks or the access ends cannot be read, or there is nothing to read them with; none once its workflow is deleted', () => {
    const b = box();
    ended(b, 'h@x.ch');
    named(b, 'wf', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    const t = donePlan(b, 'p', 'wf')!;
    // A deleted workflow takes the plan's link with it (ON DELETE SET NULL): no workflow to take over.
    named(b, 'wf-del', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    donePlan(b, 'gone', 'wf-del');
    b.db.prepare("DELETE FROM workflows WHERE id = 'wf-del'").run();
    expect(pausedDoneWorkflow(b.history.getTrigger('gone')!, reader(b))).toEqual({ kind: 'none' });
    // Marks that are not there while the link stands (a read between the two) are not known.
    expect(pausedDoneWorkflow(t, null)).toEqual({ kind: 'unknown' });
    expect(pausedDoneReaderOf(b.history, null), 'no store of access ends: no reader').toBeNull();
    expect(pausedDoneReaderOf(null, b.ends)).toBeNull();
    const base = reader(b)!;
    expect(pausedDoneWorkflow(t, { ...base, getWorkflowAuthorship: () => { throw new Error('locked'); } })).toEqual({ kind: 'unknown' });
    expect(pausedDoneWorkflow(t, { ...base, getWorkflowAuthorship: () => undefined })).toEqual({ kind: 'unknown' });
    expect(pausedDoneWorkflow(t, { ...base, isLive: () => { throw new Error('locked'); } })).toEqual({ kind: 'unknown' });
    // The name is read after the decision: a definition read that fails keeps the case.
    expect(pausedDoneWorkflow(t, { ...base, getWorkflowExact: () => { throw new Error('locked'); } })).toEqual({ kind: 'workflow', workflowId: 'wf', name: null });
  });

  it('asks what the workflow is after an ended mark and after the refusals of a person with access, keeps it where the marks cannot be read, and leaves the case where it cannot be read itself (U-522)', () => {
    const b = box();
    ended(b, 'h@x.ch');
    named(b, 'wf-end', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    live(b, 'o@x.ch');
    named(b, 'wf-live', { email: 'o@x.ch', grant: 'g-o@x.ch' });
    named(b, 'wf-own');
    const refusing = (kind: NewPlanRefusalKind | null): NonNullable<ReturnType<typeof pausedDoneReaderOf>> => pausedDoneReaderOf(b.history, b.ends, undefined, () => kind, true)!;
    // A mark that has ended comes first: the owner takes the workflow over before anything else.
    expect(pausedDoneWorkflow(donePlan(b, 'p-end', 'wf-end')!, refusing('asks_more')).kind).toBe('workflow');
    // Then a person with access's own refusal of another person's workflow.
    const helper = pausedDoneReaderOf(b.history, b.ends, () => 'foreign', () => 'asks_more', false);
    expect(pausedDoneWorkflow(donePlan(b, 'p-live', 'wf-live')!, helper)).toEqual({ kind: 'foreign', workflowId: 'wf-live', name: 'Monatsbericht' });
    // Then what the workflow is, named, with who reads it.
    const own = donePlan(b, 'p-own', 'wf-own')!;
    expect(pausedDoneWorkflow(own, refusing('not_saved'))).toEqual({ kind: 'not_saved', workflowId: 'wf-own', name: 'Monatsbericht', owner: true });
    expect(pausedDoneWorkflow(own, pausedDoneReaderOf(b.history, b.ends, () => null, () => 'asks_more', false))).toEqual({ kind: 'asks_more', workflowId: 'wf-own', name: 'Monatsbericht', owner: false });
    // Marks that cannot be read: what the workflow is still decides.
    const unread = { ...refusing('awaits_stamp'), getWorkflowAuthorship: (): never => { throw new Error('locked'); } };
    expect(pausedDoneWorkflow(own, unread).kind).toBe('awaits_stamp');
    // A refusal that cannot be read leaves the case as it was: none where nothing is to be taken over,
    // unknown where the marks are not there to read.
    const broken = pausedDoneReaderOf(b.history, b.ends, undefined, () => { throw new Error('locked'); }, true)!;
    expect(pausedDoneWorkflow(own, broken)).toEqual({ kind: 'none' });
    expect(pausedDoneWorkflow(own, { ...broken, getWorkflowAuthorship: () => undefined })).toEqual({ kind: 'unknown' });
    // CONTROL: no refusal, the new plan.
    expect(pausedDoneWorkflow(own, refusing(null))).toEqual({ kind: 'none' });
  });
});

describe('a completed, paused plan as a person with access reads it, whose new plan on its workflow would be refused (U-489)', () => {
  const NOW_S = Math.floor(Date.now() / 1000);
  const live = (b: Box, email: string): void => login(b, email, NOW_S + H, NOW_S - H);
  const ended = (b: Box, email: string): void => login(b, email, NOW_S - H, NOW_S - 2 * H);
  const named = (b: Box, id: string, by?: { email: string; grant: string | null }): string => {
    workflow(b, id, by);
    b.db.prepare('UPDATE workflows SET definition_json = ? WHERE id = ?').run(JSON.stringify({ id, name: 'Monatsbericht', steps: [] }), id);
    return id;
  };
  const donePlan = (b: Box, id: string, wf: string): ReturnType<RunHistory['getTrigger']> => {
    plan(b, id, { effect: 'run_workflow', workflow: wf });
    writePause(b.db, id, [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: NOW_S - H, roles: ['created'], closedPrompt: false }]);
    b.db.prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(id);
    return b.history.getTrigger(id);
  };
  const ANNA = { kind: 'mandate', email: 'anna@x.ch', mandateId: 'g-anna@x.ch' } as RequestPrincipal;
  // The reader as the routes and the tool build it for a person with access: the rule `task_create` refuses by.
  const asAnna = (b: Box): ReturnType<typeof pausedDoneReaderOf> =>
    pausedDoneReaderOf(b.history, b.ends, (id) => foreignWorkflowScheduleRefusalKind(ANNA, id, b.history));

  it('a workflow another live person set up is `foreign` to her, named; the owner reads none there', () => {
    const b = box();
    live(b, 'anna@x.ch');
    live(b, 'otto@x.ch');
    named(b, 'wf-o', { email: 'otto@x.ch', grant: 'g-otto@x.ch' });
    const t = donePlan(b, 'p', 'wf-o')!;
    expect(pausedDoneWorkflow(t, asAnna(b))).toEqual({ kind: 'foreign', workflowId: 'wf-o', name: 'Monatsbericht' });
    // CONTROL: the owner may plan on it, so the owner reads none.
    expect(pausedDoneWorkflow(t, pausedDoneReaderOf(b.history, b.ends))).toEqual({ kind: 'none' });
  });

  it('on her own workflow or the owner\'s she reads none: a new plan is her way', () => {
    const b = box();
    live(b, 'anna@x.ch');
    named(b, 'wf-a', { email: 'anna@x.ch', grant: 'g-anna@x.ch' });
    named(b, 'wf-own');
    expect(pausedDoneWorkflow(donePlan(b, 'own-a', 'wf-a')!, asAnna(b))).toEqual({ kind: 'none' });
    expect(pausedDoneWorkflow(donePlan(b, 'own-o', 'wf-own')!, asAnna(b))).toEqual({ kind: 'none' });
  });

  it('an ended mark keeps its case for her: the owner takes the workflow over first', () => {
    const b = box();
    live(b, 'anna@x.ch');
    ended(b, 'h@x.ch');
    named(b, 'wf-h', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    expect(pausedDoneWorkflow(donePlan(b, 'p', 'wf-h')!, asAnna(b))).toEqual({ kind: 'workflow', workflowId: 'wf-h', name: 'Monatsbericht' });
  });

  it('marks that cannot be read are `unreadable` to her, where the owner reads unknown', () => {
    const b = box();
    live(b, 'anna@x.ch');
    live(b, 'otto@x.ch');
    named(b, 'wf-o', { email: 'otto@x.ch', grant: 'g-otto@x.ch' });
    const t = donePlan(b, 'p', 'wf-o')!;
    // The store answers no marks: the reader and the rule `task_create` refuses by both read it.
    const spy = vi.spyOn(b.history, 'getWorkflowAuthorship').mockReturnValue(undefined);
    try {
      expect(foreignWorkflowScheduleRefusalKind(ANNA, 'wf-o', b.history), 'the rule refuses her').toBe('unreadable');
      expect(pausedDoneWorkflow(t, asAnna(b))).toEqual({ kind: 'unreadable', workflowId: 'wf-o', name: 'Monatsbericht' });
      expect(pausedDoneWorkflow(t, pausedDoneReaderOf(b.history, b.ends)), 'control: the owner').toEqual({ kind: 'unknown' });
    } finally {
      spy.mockRestore();
    }
    // A rule that throws refuses, as `task_create` would not let it through.
    expect(pausedDoneWorkflow(t, { ...asAnna(b)!, scheduleRefusal: () => { throw new Error('locked'); } })).toEqual({ kind: 'unreadable', workflowId: 'wf-o', name: 'Monatsbericht' });
  });

  it('a store of access ends that cannot be read leaves her case unknown, not foreign: an ended mark would need the takeover first', () => {
    const b = box();
    live(b, 'anna@x.ch');
    ended(b, 'h@x.ch');
    named(b, 'wf-h', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    const t = donePlan(b, 'p', 'wf-h')!;
    expect(pausedDoneWorkflow(t, asAnna(b))!.kind, 'control: readable, the takeover first').toBe('workflow');
    expect(pausedDoneWorkflow(t, { ...asAnna(b)!, isLive: () => { throw new Error('locked'); } })).toEqual({ kind: 'unknown' });
  });

  it('a workflow from a chat she may not read stays refused to her before its marks: an ended mark, or ends that cannot be read, do not send her to a takeover and a new plan', () => {
    const b = box();
    live(b, 'anna@x.ch');
    ended(b, 'h@x.ch');
    named(b, 'wf-h', { email: 'h@x.ch', grant: 'g-h@x.ch' });
    const t = donePlan(b, 'p', 'wf-h')!;
    const hidden = { ...asAnna(b)!, scheduleRefusal: () => 'chat_unreadable' as const };
    expect(pausedDoneWorkflow(t, hidden)).toEqual({ kind: 'chat_unreadable', workflowId: 'wf-h', name: null });
    expect(pausedDoneWorkflow(t, { ...hidden, isLive: () => { throw new Error('locked'); } })).toEqual({ kind: 'chat_unreadable', workflowId: 'wf-h', name: null });
    expect(pausedDoneModelText(pausedDoneWorkflow(t, hidden))).not.toContain('new plan.');
    // Control: the same plan with the chat readable keeps the takeover first.
    expect(pausedDoneWorkflow(t, asAnna(b))!.kind).toBe('workflow');
  });

  it('the model and task_update read her way word for word, never with the workflow\'s name', () => {
    const foreign = { kind: 'foreign', workflowId: 'wf', name: 'Monatsbericht' } as const;
    const unreadable = { kind: 'unreadable', workflowId: 'wf', name: 'Monatsbericht' } as const;
    expect(pausedDoneModelText(foreign)).toBe("completed, and paused because the helper's access ended. It cannot be taken over or run again. Its workflow was set up or last changed by another person with delegated access, so a new plan on it cannot be scheduled for this user; if it should run again, tell them to ask the owner to set up a new plan, or offer to write a new workflow of their own for this task.");
    expect(pausedDoneUpdateRefusal(foreign)).toBe("Error: this plan is completed, and paused because the helper's access ended. It cannot be changed, taken over or run again. Its workflow was set up or last changed by another person with delegated access, so a new plan on it cannot be scheduled for this user; if it should run again, tell them to ask the owner to set up a new plan, or offer to write a new workflow of their own for this task.");
    expect(pausedDoneModelText(unreadable)).toBe("completed, and paused because the helper's access ended. It cannot be taken over or run again. lynox could not read who set up its workflow, so only the owner may schedule a new plan on it; if it should run again, tell them to ask the owner, or offer to write a new workflow of their own for this task.");
    expect(pausedDoneUpdateRefusal(unreadable)).toBe("Error: this plan is completed, and paused because the helper's access ended. It cannot be changed, taken over or run again. lynox could not read who set up its workflow, so only the owner may schedule a new plan on it; if it should run again, tell them to ask the owner, or offer to write a new workflow of their own for this task.");
    // CONTROL: the case without a refusal keeps "offer to set up a new plan".
    expect(pausedDoneModelText({ kind: 'none' })).toBe("completed, and paused because the helper's access ended. It cannot be taken over or run again; if it should run again, offer to set up a new plan.");
  });
});
