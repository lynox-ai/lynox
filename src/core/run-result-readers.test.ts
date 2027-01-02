import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { taskListTool, taskUpdateTool } from '../tools/builtin/task.js';
import type { IAgent, RunRefusedLines } from '../types/index.js';
import { createToolContext } from './tool-context.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { MEMBER_LINES_WITHHELD, lastRunResultFor, memberNotesRepeat, runEndShownAs, withMemberNotes } from './member-connection-notes.js';
import { WORKER_NOTICES, endForMandates, type MemberEnd } from './worker-notices.js';
import { grantRunNotice, originRunNotice, type OriginRefusal } from './origin-notices.js';
import { noticeLanguage } from './notice-language.js';
import { loadConfig } from './config.js';
import { triggerForRoute, rowForRoute } from '../server/http-api.js';
import { triggerDbRowToRecord } from './trigger-store.js';
import { clearStoreHostRemains } from './store-host-remains.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';

/**
 * A run's end with member-connection lines, as each reader reads it. The lines name another
 * member, their provider and profile; the result is the model's reply, which the refusal it read
 * tells to name them too. The owner reads both; anyone else reads a fixed sentence instead.
 */

const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-1' };
const LINE = 'The plan "Weekly" did not use Shopify (profile shop-jo). jo@kanzlei.example set it up with their own login.';
const REPLY = 'I could not reach Shopify: jo@kanzlei.example set up profile shop-jo with their own login.';

describe("a run's end with member lines, by reader", () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  const agent = (principal: RequestPrincipal): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.auditLog = testAuditLog().log;
    return { name: 't', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal } as IAgent;
  };
  const seed = (id: string): void => {
    history.insertTrigger({ id, title: `Plan ${id}`, source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z' });
  };
  const stored = (id: string): { last_run_result: string | null; last_run_member_notes: string | null } =>
    engine.getDb().prepare('SELECT last_run_result, last_run_member_notes FROM triggers WHERE id = ?').get(id) as { last_run_result: string | null; last_run_member_notes: string | null };
  const forMandatesHere = (end: MemberEnd = 'ended'): string => WORKER_NOTICES[noticeLanguage(loadConfig().language)].memberEndForMandates(end);
  const forMandatesTool = (end: MemberEnd = 'ended'): string => WORKER_NOTICES[noticeLanguage(undefined)].memberEndForMandates(end);
  // For a result with only the mark: the sentence that claims no refused connection.
  const markedHere = (end: MemberEnd = 'ended'): string => WORKER_NOTICES[noticeLanguage(loadConfig().language)].runEndForMandates(end);
  const markedTool = (end: MemberEnd = 'ended'): string => WORKER_NOTICES[noticeLanguage(undefined)].runEndForMandates(end);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-run-result-readers-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores the lines apart from the result, and a later end without lines clears them', () => {
    seed('a');
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [LINE] });
    expect(stored('a')).toEqual({ last_run_result: REPLY, last_run_member_notes: JSON.stringify([LINE]) });
    expect(history.getTrigger('a')?.last_run_member_notes).toEqual([LINE]);
    tm.recordTaskRun('a', 'All done.', 'success');
    expect(stored('a')).toEqual({ last_run_result: 'All done.', last_run_member_notes: null });
    expect(history.getTrigger('a')?.last_run_member_notes).toBeUndefined();
  });

  it('a run that keeps its schedule (a hand run, a webhook, a pause) also clears the lines of the run before', () => {
    seed('a');
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [LINE], keepSchedule: true });
    expect(stored('a')).toEqual({ last_run_result: REPLY, last_run_member_notes: JSON.stringify([LINE]) });
    tm.recordTaskRun('a', 'All done.', 'success', { keepSchedule: true });
    expect(stored('a')).toEqual({ last_run_result: 'All done.', last_run_member_notes: null });
  });

  it('the migrations split only a halted result with its lines and mark every other end that may hold some: the owner reads each as before, a mandate the sentence', () => {
    // A database from before: the column and its version taken back out, and those after it, a result with its lines under it.
    const path = join(dir, 'old.db');
    new EngineDb(path, '').close();
    const raw = new Database(path);
    const legacy = `${REPLY}\n• ${LINE}\n• Another line.`;
    raw.exec('ALTER TABLE keyword_cards DROP COLUMN candidates_json; ALTER TABLE keyword_cards DROP COLUMN rounds_json; ALTER TABLE keyword_cards DROP COLUMN fanout_json; DROP INDEX IF EXISTS idx_bulk_runs_planning_thread; ALTER TABLE bulk_runs DROP COLUMN planning_thread_id; DROP INDEX IF EXISTS idx_bulk_runs_created_by; DROP TABLE IF EXISTS planner_origin; ALTER TABLE bulk_runs DROP COLUMN target_collection_id; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; ALTER TABLE bulk_targets DROP COLUMN target_handle; ALTER TABLE triggers DROP COLUMN confirmed_hosts; ALTER TABLE triggers DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_untrusted; ALTER TABLE bulk_targets DROP COLUMN unsourced_ack; ALTER TABLE bulk_targets DROP COLUMN source_numbers; ALTER TABLE bulk_runs DROP COLUMN metafield_types; ALTER TABLE bulk_runs DROP COLUMN purged_at; ALTER TABLE bulk_runs DROP COLUMN list_form; ALTER TABLE bulk_runs DROP COLUMN started_at; ALTER TABLE bulk_targets DROP COLUMN markup_key_hmac; ALTER TABLE bulk_targets DROP COLUMN markup_values; ALTER TABLE bulk_host_probes DROP COLUMN target_measured; ALTER TABLE audit_log DROP COLUMN target_named; ALTER TABLE triggers DROP COLUMN text_by_mandate_id; ALTER TABLE bulk_targets DROP COLUMN seen_at; ALTER TABLE bulk_runs DROP COLUMN first_approved_max; ALTER TABLE bulk_runs DROP COLUMN seen_confirmed_at; ALTER TABLE triggers DROP COLUMN text_by; ALTER TABLE bulk_runs DROP COLUMN markup_rule_version; ALTER TABLE bulk_runs DROP COLUMN stop_requested_at; ALTER TABLE bulk_runs DROP COLUMN planner_untrusted; ALTER TABLE bulk_runs DROP COLUMN planner_grants; ALTER TABLE bulk_targets DROP COLUMN before_grants; ALTER TABLE bulk_targets DROP COLUMN write_grants; ALTER TABLE triggers DROP COLUMN last_run_member_notes; DELETE FROM schema_version WHERE version >= 80;');
    raw.prepare("INSERT INTO triggers (id, title, source, effect, last_run_result, last_run_status) VALUES ('old', 'Old', 'cron', 'run_agent', ?, 'halted')").run(legacy);
    const listed = 'Done:\n• first item\n• second item';
    const failedWithList = `Found:\n• one\n• ${LINE}`;
    const insert = raw.prepare('INSERT INTO triggers (id, title, source, effect, last_run_result, last_run_status) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('plain', 'Plain', 'cron', 'run_agent', 'All done.', 'success');
    insert.run('listed', 'Listed', 'cron', 'run_agent', listed, 'success');
    insert.run('failed', 'Failed', 'cron', 'run_agent', failedWithList, 'failed');
    insert.run('headless', 'Headless', 'cron', 'run_agent', `\n• ${LINE}`, 'halted');
    insert.run('none', 'None', 'cron', 'run_agent', null, null);
    insert.run('unstated', 'Unstated', 'cron', 'run_agent', `${REPLY}\n• ${LINE}`, null);
    // A failed workflow puts its grant and write notes under its result in the same form; a bulk
    // run's halt sentence can list items so. Neither is split.
    const grantNote = 'Pipeline failed\n• This run had no write grant: the plan was not stamped.';
    insert.run('workflow', 'Workflow', 'cron', 'run_workflow', grantNote, 'failed');
    const bulkHalt = 'The run halted.\n• 2 of 5 targets written.';
    insert.run('bulk-r1', 'Bulk', 'bulk', 'bulk_apply', bulkHalt, 'halted');
    raw.close();
    const migrated = new EngineDb(path, '');
    const rows = migrated.getDb().prepare('SELECT id, last_run_result, last_run_member_notes FROM triggers ORDER BY id').all();
    migrated.close();
    // v112's mark on a result v80 left as it was (`MEMBER_LINES_WITHHELD`).
    const mark = MEMBER_LINES_WITHHELD;
    expect(rows).toEqual([
      // A bulk run's trigger keeps its result as it is, marked.
      { id: 'bulk-r1', last_run_result: bulkHalt, last_run_member_notes: mark },
      // Only a halted result is split: a failed one keeps its list, member lines too, marked.
      { id: 'failed', last_run_result: failedWithList, last_run_member_notes: mark },
      { id: 'headless', last_run_result: '', last_run_member_notes: JSON.stringify({ migrated: LINE }) },
      // A success never carries lines: its own list stays where it is.
      { id: 'listed', last_run_result: listed, last_run_member_notes: null },
      { id: 'none', last_run_result: null, last_run_member_notes: null },
      { id: 'old', last_run_result: REPLY, last_run_member_notes: JSON.stringify({ migrated: `${LINE}\n• Another line.` }) },
      { id: 'plain', last_run_result: 'All done.', last_run_member_notes: null },
      // No status says halted: left as it is, marked.
      { id: 'unstated', last_run_result: `${REPLY}\n• ${LINE}`, last_run_member_notes: mark },
      { id: 'workflow', last_run_result: grantNote, last_run_member_notes: mark },
    ]);
    // Read back as the routes read it: the owner the text as it was stored, a mandate the sentence.
    const reopened = new EngineDb(path, '');
    try {
      const read = (id: string): Record<string, unknown> => {
        const row = reopened.getDb().prepare(`SELECT * FROM triggers WHERE id = ?`).get(id) as Parameters<typeof triggerDbRowToRecord>[0];
        return triggerForRoute(triggerDbRowToRecord(row), OWNER_PRINCIPAL) as Record<string, unknown>;
      };
      const readAsMandate = (id: string): Record<string, unknown> => {
        const row = reopened.getDb().prepare(`SELECT * FROM triggers WHERE id = ?`).get(id) as Parameters<typeof triggerDbRowToRecord>[0];
        return triggerForRoute(triggerDbRowToRecord(row), MANDATE) as Record<string, unknown>;
      };
      expect(read('old')['last_run_result']).toBe(legacy);
      // The entry is read as its lines, so the first run after the upgrade that halts on them again is a repeat.
      const oldRow = reopened.getDb().prepare('SELECT * FROM triggers WHERE id = ?').get('old') as Parameters<typeof triggerDbRowToRecord>[0];
      expect(triggerDbRowToRecord(oldRow).last_run_member_notes).toEqual([LINE, 'Another line.']);
      expect(memberNotesRepeat(triggerDbRowToRecord(oldRow), [LINE, 'Another line.'])).toBe(true);
      expect(read('failed')['last_run_result']).toBe(failedWithList);
      expect(read('headless')['last_run_result']).toBe(`\n• ${LINE}`);
      expect(read('listed')['last_run_result']).toBe(listed);
      for (const id of ['old', 'headless']) expect(readAsMandate(id)['last_run_result']).toBe(forMandatesHere());
      expect(readAsMandate('listed')['last_run_result']).toBe(listed);
      // Marked, not split: the owner reads each as stored, a mandate the sentence, until the
      // trigger's next run end. A failed workflow's grant note is the price: the mandate reads the
      // sentence for it too.
      for (const id of ['unstated', 'workflow', 'bulk-r1']) {
        const stored = rows.find((r) => (r as { id: string }).id === id) as { last_run_result: string };
        expect(read(id)['last_run_result']).toBe(stored.last_run_result);
      }
      expect(readAsMandate('failed')['last_run_result']).toBe(markedHere('failed'));
      expect(readAsMandate('unstated')['last_run_result']).toBe(markedHere('ended'));
      expect(readAsMandate('workflow')['last_run_result']).toBe(markedHere('failed'));
      expect(readAsMandate('bulk-r1')['last_run_result']).toBe(markedHere('ended'));
    } finally { reopened.close(); }
  });

  it('a repeat is read off the stored lines', () => {
    seed('a');
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [LINE] });
    const row = history.getTrigger('a')!;
    expect(memberNotesRepeat(row, [LINE])).toBe(true);
    expect(memberNotesRepeat(row, ['another line'])).toBe(false);
  });

  it('a line a run end stores is read back whole, also one that holds the separator, so its repeat is one', () => {
    seed('a');
    // A plan or profile label the owner chose can hold what the lines are joined with.
    const labelled = 'Connection not used: CRM (profile "a\n• b") was connected by eva@kanzlei.example.';
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [labelled] });
    expect(stored('a')).toEqual({ last_run_result: REPLY, last_run_member_notes: JSON.stringify([labelled]) });
    const row = history.getTrigger('a')!;
    expect(row.last_run_member_notes).toEqual([labelled]);
    expect(memberNotesRepeat(row, [labelled])).toBe(true);
  });

  it('lastRunResultFor: the owner reads result and lines, anyone else the sentence; without lines both read the result', () => {
    const row = { last_run_result: REPLY, last_run_member_notes: [LINE] };
    expect(lastRunResultFor(row, true, 'S')).toBe(`${REPLY}\n• ${LINE}`);
    expect(lastRunResultFor(row, false, 'S')).toBe('S');
    expect(lastRunResultFor({ last_run_result: REPLY }, false, 'S')).toBe(REPLY);
    expect(lastRunResultFor({ last_run_result: REPLY }, true, 'S')).toBe(REPLY);
  });

  it('the trigger routes: the owner reads the lines under the result, a mandate the sentence, neither the column', () => {
    seed('a');
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [LINE] });
    const row = history.getTrigger('a')!;
    const owner = triggerForRoute(row, OWNER_PRINCIPAL) as Record<string, unknown>;
    expect(owner['last_run_result']).toBe(`${REPLY}\n• ${LINE}`);
    expect(owner).not.toHaveProperty('last_run_member_notes');
    const mandate = triggerForRoute(row, MANDATE) as Record<string, unknown>;
    expect(mandate['last_run_result']).toBe(forMandatesHere());
    expect(JSON.stringify(mandate)).not.toContain('jo@kanzlei.example');
    expect(JSON.stringify(mandate)).not.toContain('shop-jo');
    expect(mandate).not.toHaveProperty('last_run_member_notes');
    // The task routes answer a trigger through the same shaping.
    expect((rowForRoute(row, MANDATE) as Record<string, unknown>)['last_run_result']).toBe(forMandatesHere());
    expect((rowForRoute(row, OWNER_PRINCIPAL) as Record<string, unknown>)['last_run_result']).toBe(`${REPLY}\n• ${LINE}`);
  });

  it('a mandate reads why the last run ended, as its stored status tells it, on the trigger routes and in task_list', async () => {
    for (const [id, status] of [['s', 'stopped'], ['f', 'failed'], ['h', 'halted'], ['t', 'timeout'], ['i', 'interrupted']] as const) {
      seed(id);
      tm.recordTaskRun(id, REPLY, status, { memberNotes: [LINE] });
    }
    const read = (id: string): unknown => (triggerForRoute(history.getTrigger(id)!, MANDATE) as Record<string, unknown>)['last_run_result'];
    expect(['s', 'f', 'h', 't', 'i'].map(read)).toEqual([forMandatesHere('stopped'), forMandatesHere('failed'), forMandatesHere('ended'), forMandatesHere('timeout'), forMandatesHere('interrupted')]);
    const listed = await taskListTool.handler({}, agent(MANDATE));
    for (const end of ['stopped', 'failed', 'ended', 'timeout', 'interrupted'] as const) expect(listed).toContain(forMandatesTool(end));
    // A halt reads neutrally, never as finished: the list cannot tell a finish with a note from a real halt.
    expect(listed).not.toContain(forMandatesTool('finished'));
  });

  it('task_list: the owner reads the lines, a mandate the sentence and neither the name nor the profile', async () => {
    seed('a');
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [LINE] });
    const owner = await taskListTool.handler({}, agent(OWNER_PRINCIPAL));
    expect(owner).toContain(`• ${LINE}`);
    const mandate = await taskListTool.handler({}, agent(MANDATE));
    expect(mandate).toContain('Plan a');
    expect(mandate).toContain(forMandatesTool());
    expect(mandate).not.toContain('jo@kanzlei.example');
    expect(mandate).not.toContain('shop-jo');
  });

  it('task_update, also as completion: a mandate reads the sentence on the row it acted on, the owner the lines', async () => {
    seed('a');
    seed('b');
    tm.recordTaskRun('a', REPLY, 'halted', { memberNotes: [LINE] });
    tm.recordTaskRun('b', REPLY, 'halted', { memberNotes: [LINE] });
    const updated = await taskUpdateTool.handler({ task_id: 'a', title: 'Renamed' }, agent(MANDATE));
    expect(updated).toContain(forMandatesTool());
    expect(updated).not.toContain('jo@kanzlei.example');
    const completed = await taskUpdateTool.handler({ task_id: 'b', status: 'completed' }, agent(MANDATE));
    expect(completed).toContain(forMandatesTool());
    expect(completed).not.toContain('jo@kanzlei.example');
    expect(completed).not.toContain('shop-jo');
    const byOwner = await taskUpdateTool.handler({ task_id: 'a', title: 'Renamed again' }, agent(OWNER_PRINCIPAL));
    expect(byOwner).toContain(`• ${LINE}`);
  });
  it('v112 marks, by end, only a result v80 left that may hold lines; the owner reads it as stored, a mandate the sentence; a second start changes nothing', () => {
    // A v111 database: the current schema with the versions from v112 on taken back out, results as a
    // run end stored them before the lines had their own column. Only what a migration cannot run over
    // again is undone: v114's four bulk_targets columns are dropped (its ADD COLUMN would fail), v113's
    // table and index stay (its CREATE is IF NOT EXISTS).
    const path = join(dir, 'v111.db');
    new EngineDb(path, '').close();
    const raw = new Database(path);
    raw.exec('DELETE FROM schema_version WHERE version >= 112; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n;');
    const withLines = `${REPLY}\n• ${LINE}`;
    const insert = raw.prepare('INSERT INTO triggers (id, title, source, effect, last_run_result, last_run_status, last_run_member_notes) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const status of ['failed', 'timeout', 'stopped', 'interrupted']) insert.run(status, status, 'cron', 'run_agent', withLines, status, null);
    insert.run('unstated', 'unstated', 'cron', 'run_agent', withLines, null, null);
    insert.run('bulk-halted', 'bulk', 'bulk', 'bulk_apply', withLines, 'halted', null);
    // Left alone: a success (lines turned it into a halt), a result without the separator, an empty
    // or absent result, and a row whose column v80 or a run end wrote.
    insert.run('success', 'success', 'cron', 'run_agent', 'Done:\n• first\n• second', 'success', null);
    insert.run('plain-failed', 'plain', 'cron', 'run_agent', 'It failed.', 'failed', null);
    insert.run('empty', 'empty', 'cron', 'run_agent', '', 'failed', null);
    insert.run('none', 'none', 'cron', 'run_agent', null, 'failed', null);
    insert.run('split', 'split', 'cron', 'run_agent', REPLY, 'halted', JSON.stringify([LINE]));
    // Lines already apart, under a result with a list of its own in the same form: still left alone.
    insert.run('split-listed', 'split listed', 'cron', 'run_agent', 'Found:\n• one\n• two', 'halted', JSON.stringify([LINE]));
    raw.close();
    const columns = (): Array<{ id: string; last_run_result: string | null; last_run_member_notes: string | null }> => {
      const e = new EngineDb(path, '');
      try {
        return e.getDb().prepare('SELECT id, last_run_result, last_run_member_notes FROM triggers ORDER BY id').all() as Array<{ id: string; last_run_result: string | null; last_run_member_notes: string | null }>;
      } finally { e.close(); }
    };
    const first = columns();
    const marked = first.filter((r) => r.last_run_member_notes === MEMBER_LINES_WITHHELD).map((r) => r.id);
    expect(marked).toEqual(['bulk-halted', 'failed', 'interrupted', 'stopped', 'timeout', 'unstated']);
    // Every result stays byte for byte as it was stored; only the column moves.
    expect(first.find((r) => r.id === 'failed')?.last_run_result).toBe(withLines);
    expect(first.find((r) => r.id === 'split')?.last_run_member_notes).toBe(JSON.stringify([LINE]));
    expect(first.find((r) => r.id === 'split-listed')?.last_run_member_notes).toBe(JSON.stringify([LINE]));
    for (const id of ['success', 'plain-failed', 'empty', 'none']) expect(first.find((r) => r.id === id)?.last_run_member_notes).toBeNull();
    // One per end, counted as the migration left them.
    const e = new EngineDb(path, '');
    try {
      const perEnd = e.getDb().prepare('SELECT COALESCE(last_run_status, \'-\') AS s, COUNT(*) AS n FROM triggers WHERE last_run_member_notes = ? GROUP BY s ORDER BY s').all(MEMBER_LINES_WITHHELD);
      expect(perEnd).toEqual([
        { s: '-', n: 1 }, { s: 'failed', n: 1 }, { s: 'halted', n: 1 }, { s: 'interrupted', n: 1 }, { s: 'stopped', n: 1 }, { s: 'timeout', n: 1 },
      ]);
      const record = (id: string): ReturnType<typeof triggerDbRowToRecord> => triggerDbRowToRecord(e.getDb().prepare('SELECT * FROM triggers WHERE id = ?').get(id) as Parameters<typeof triggerDbRowToRecord>[0]);
      for (const [id, end] of [['failed', 'failed'], ['timeout', 'timeout'], ['stopped', 'stopped'], ['interrupted', 'interrupted'], ['unstated', 'ended'], ['bulk-halted', 'ended']] as const) {
        expect((triggerForRoute(record(id), OWNER_PRINCIPAL) as Record<string, unknown>)['last_run_result']).toBe(withLines);
        const mandate = triggerForRoute(record(id), MANDATE) as Record<string, unknown>;
        expect(mandate['last_run_result']).toBe(markedHere(end));
        // The mark says no connection was refused: the result may hold a list of its own.
        expect(mandate['last_run_result']).not.toBe(forMandatesHere(end));
        expect(JSON.stringify(mandate)).not.toContain('jo@kanzlei.example');
      }
      // A result left alone reads as it is, for a mandate too.
      expect((triggerForRoute(record('plain-failed'), MANDATE) as Record<string, unknown>)['last_run_result']).toBe('It failed.');
      expect((e.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(117);
    } finally { e.close(); }
    // A second start finds the version and changes nothing.
    expect(columns()).toEqual(first);
  });

  it('the mark is no line: the owner reads the result as stored with nothing added, a mandate the sentence, and no reader gets the mark itself', async () => {
    seed('a');
    const withLines = `${REPLY}\n• ${LINE}`;
    tm.recordTaskRun('a', withLines, 'failed');
    engine.getDb().prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(MEMBER_LINES_WITHHELD, 'a');
    const row = history.getTrigger('a')!;
    expect(row.last_run_member_notes).toBeUndefined();
    expect(row.last_run_withheld).toBe(true);
    // No repeat: the mark holds no line to compare.
    expect(memberNotesRepeat({ ...row, last_run_status: 'halted' }, [LINE])).toBe(false);
    const owner = triggerForRoute(row, OWNER_PRINCIPAL) as Record<string, unknown>;
    expect(owner['last_run_result']).toBe(withLines);
    expect(owner).not.toHaveProperty('last_run_withheld');
    expect(owner).not.toHaveProperty('last_run_member_notes');
    expect(JSON.stringify(owner)).not.toContain('withheld');
    const mandate = triggerForRoute(row, MANDATE) as Record<string, unknown>;
    expect(mandate['last_run_result']).toBe(markedHere('failed'));
    expect(mandate).not.toHaveProperty('last_run_withheld');
    expect(JSON.stringify(mandate)).not.toContain('jo@kanzlei.example');
    expect((rowForRoute(row, MANDATE) as Record<string, unknown>)['last_run_result']).toBe(markedHere('failed'));
    expect((rowForRoute(row, OWNER_PRINCIPAL) as Record<string, unknown>)['last_run_result']).toBe(withLines);
    const listedByOwner = await taskListTool.handler({}, agent(OWNER_PRINCIPAL));
    expect(listedByOwner).toContain(REPLY);
    expect(listedByOwner).not.toContain('withheld');
    const listedByMandate = await taskListTool.handler({}, agent(MANDATE));
    expect(listedByMandate).toContain(markedTool('failed'));
    expect(listedByMandate).not.toContain('jo@kanzlei.example');
    expect(listedByMandate).not.toContain('shop-jo');
    expect(lastRunResultFor({ last_run_result: REPLY, last_run_withheld: true }, true, 'S')).toBe(REPLY);
    expect(lastRunResultFor({ last_run_result: REPLY, last_run_withheld: true }, false, 'S')).toBe('S');
  });

  it('a column that is there but yields no line reads as the mark: a mandate the sentence, the owner the result as stored', () => {
    const withLines = `${REPLY}\n• ${LINE}`;
    // The refused steps' form read only whole: any part missing or of another type is the mark.
    const malformed = ['{"owner":1,"lines":[],"named":null,"hidden":null}', '{"owner":"x","named":null,"hidden":null}', '{"owner":"x","lines":[1],"named":null,"hidden":null}',
      '{"owner":"x","lines":[],"named":5,"hidden":null}', '{"owner":"x","lines":[],"named":null}', '{"owner":"x","lines":[],"named":null,"hidden":null,"read":1}', '{"owner":"","lines":[],"named":null,"hidden":null}',
      '{"owner":"x","lines":[],"named":null,"hidden":null,"forMandate":""}', '{"owner":"x","lines":[],"named":null,"hidden":null,"forMandate":5}'];
    for (const [i, raw] of ['not json', '[]', '{}', '[1]', '{"withheld":1}', '{"migrated":1}', ...malformed].entries()) {
      const id = `odd-${i}`;
      seed(id);
      tm.recordTaskRun(id, withLines, 'failed');
      engine.getDb().prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(raw, id);
      const row = history.getTrigger(id)!;
      expect(row.last_run_withheld, raw).toBe(true);
      expect(row.last_run_member_notes, raw).toBeUndefined();
      expect(row.last_run_refused, raw).toBeUndefined();
      expect((triggerForRoute(row, MANDATE) as Record<string, unknown>)['last_run_result'], raw).toBe(markedHere('failed'));
      expect((triggerForRoute(row, OWNER_PRINCIPAL) as Record<string, unknown>)['last_run_result'], raw).toBe(withLines);
    }
  });

  it('the next run end writes the column anew: the mark goes, and a mandate reads that run\'s result', () => {
    seed('a');
    tm.recordTaskRun('a', `${REPLY}\n• ${LINE}`, 'failed');
    engine.getDb().prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(MEMBER_LINES_WITHHELD, 'a');
    tm.recordTaskRun('a', 'All done.', 'success');
    expect(stored('a')).toEqual({ last_run_result: 'All done.', last_run_member_notes: null });
    expect((triggerForRoute(history.getTrigger('a')!, MANDATE) as Record<string, unknown>)['last_run_result']).toBe('All done.');
  });

  it('a store erasure that takes the lines leaves the mark where the result stays, so a mandate still reads the sentence; with the result gone, nothing is left', () => {
    const host = 'acme.myshopify.com';
    const named = `Connection not used: Shopify (https://${host}) was connected by jo@kanzlei.example with their own login.`;
    seed('kept');
    seed('gone');
    tm.recordTaskRun('kept', REPLY, 'halted', { memberNotes: [named] });
    tm.recordTaskRun('gone', `${REPLY} on ${host}`, 'halted', { memberNotes: [named] });
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(stored('kept')).toEqual({ last_run_result: REPLY, last_run_member_notes: MEMBER_LINES_WITHHELD });
    expect(stored('gone')).toEqual({ last_run_result: null, last_run_member_notes: null });
    expect(MEMBER_LINES_WITHHELD).not.toContain(host);
    const kept = history.getTrigger('kept')!;
    expect((triggerForRoute(kept, MANDATE) as Record<string, unknown>)['last_run_result']).toBe(markedHere());
    expect((triggerForRoute(kept, OWNER_PRINCIPAL) as Record<string, unknown>)['last_run_result']).toBe(REPLY);
    // A second pass finds nothing: the mark names no host.
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(stored('kept')).toEqual({ last_run_result: REPLY, last_run_member_notes: MEMBER_LINES_WITHHELD });
    // A marked result that names the shop goes, and the mark with it: nothing is left to withhold.
    seed('marked');
    tm.recordTaskRun('marked', `${REPLY} on ${host}\n• ${LINE}`, 'failed');
    engine.getDb().prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(MEMBER_LINES_WITHHELD, 'marked');
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(stored('marked')).toEqual({ last_run_result: null, last_run_member_notes: null });
    expect((triggerForRoute(history.getTrigger('marked')!, MANDATE) as Record<string, unknown>)['last_run_result']).toBeUndefined();
  });

  /** A trigger running a workflow a person with access made: its run's end records whose it ran (`runOf`). */
  const seedForeignWorkflow = (id: string): void => {
    history.insertPlannedPipeline({ id: `wf-${id}`, name: 'Export', goal: '', steps: [{ id: 'export', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-11-01T00:00:00.000Z', template: true }, MANDATE);
    history.insertTrigger({ id, title: `Plan ${id}`, source: 'cron', effect: 'run_workflow', pipelineId: `wf-${id}`, scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z' });
  };

  it('whose workflow a run ran rides with its lines: read back, repeated, and an end without lines reads as none', () => {
    seedForeignWorkflow('w');
    tm.recordTaskRun('w', REPLY, 'halted', { memberNotes: [LINE] });
    const raw: unknown = JSON.parse(stored('w').last_run_member_notes!);
    // Every engine from before reads the lines from `migrated`, as it reads a v80 entry: a release
    // without the mark would read any other object as no line, and anyone but the owner the result.
    expect(raw).toEqual({ lines: [LINE], migrated: LINE, runOf: 'workflow' });
    for (const key of ['withheld', 'owner']) expect(raw).not.toHaveProperty(key);
    const row = history.getTrigger('w')!;
    expect(row.last_run_member_notes).toEqual([LINE]);
    expect(row.last_run_of).toBe('workflow');
    expect(row.last_run_withheld).toBeUndefined();
    expect(memberNotesRepeat(row, [LINE])).toBe(true);
    expect(endForMandates(WORKER_NOTICES.en, row)).toBe(endForMandates(WORKER_NOTICES.en, { last_run_status: 'halted', last_run_member_notes: [LINE] }));
    tm.recordTaskRun('w', 'Failed.', 'failed');
    expect(JSON.parse(stored('w').last_run_member_notes!)).toEqual({ lines: [], runOf: 'workflow' });
    const plain = history.getTrigger('w')!;
    expect(plain.last_run_member_notes).toBeUndefined();
    expect(plain.last_run_withheld).toBeUndefined();
    expect(plain.last_run_of).toBe('workflow');
    expect((triggerForRoute(plain, MANDATE) as Record<string, unknown>)['last_run_result']).toBe('Failed.');
    expect(triggerForRoute(plain, OWNER_PRINCIPAL)).not.toHaveProperty('last_run_of');
  });

  it('every object form keeps whose workflow the run ran; an unknown value reads as unreadable; v80\'s split is marked as such', () => {
    seed('f');
    tm.recordTaskRun('f', REPLY, 'failed');
    const read = (raw: string) => {
      engine.getDb().prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(raw, 'f');
      return history.getTrigger('f')!;
    };
    const refused = read('{"owner":"x","lines":[],"named":null,"hidden":null,"runOf":"workflow"}');
    expect(refused.last_run_refused).toBeDefined();
    expect(refused.last_run_of).toBe('workflow');
    const mark = read('{"withheld":true,"runOf":"workflow"}');
    expect(mark.last_run_withheld).toBe(true);
    expect(mark.last_run_of).toBe('workflow');
    const broken = read('{"lines":[1],"runOf":"workflow"}');
    expect(broken.last_run_withheld).toBe(true);
    expect(broken.last_run_of).toBe('workflow');
    expect(read('{"lines":[],"runOf":"someone"}').last_run_of).toBe('unreadable');
    // The owner's only from the exact value: no near match counts as theirs.
    const own = read(`{"lines":[${JSON.stringify(LINE)}],"runOf":"owner"}`);
    expect(own.last_run_of).toBe('owner');
    expect(own.last_run_member_notes).toEqual([LINE]);
    expect(own.last_run_withheld).toBeUndefined();
    for (const near of ['"Owner"', '"owner "', 'true', '["owner"]']) expect(read(`{"lines":[],"runOf":${near}}`).last_run_of, near).toBe('unreadable');
    expect(read(JSON.stringify([LINE])).last_run_of).toBeUndefined();
    const migrated = read(JSON.stringify({ migrated: `${LINE}\n• more` }));
    expect(migrated.last_run_member_notes).toEqual([LINE, 'more']);
    expect(migrated.last_run_notes_migrated).toBe(true);
    expect(read(JSON.stringify([LINE])).last_run_notes_migrated).toBeUndefined();
  });

  it('a store erasure keeps whose workflow the run ran in every value it writes back', () => {
    const host = 'acme.myshopify.com';
    const named = `Connection not used: Shopify (https://${host}) was connected by jo@kanzlei.example with their own login.`;
    seedForeignWorkflow('kept');
    seedForeignWorkflow('gone');
    tm.recordTaskRun('kept', REPLY, 'halted', { memberNotes: [named] });
    tm.recordTaskRun('gone', `${REPLY} on ${host}`, 'halted', { memberNotes: [named] });
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(JSON.parse(stored('kept').last_run_member_notes!)).toEqual({ withheld: true, runOf: 'workflow' });
    expect(JSON.parse(stored('gone').last_run_member_notes!)).toEqual({ lines: [], runOf: 'workflow' });
    const kept = history.getTrigger('kept')!;
    expect(kept.last_run_withheld).toBe(true);
    expect(kept.last_run_of).toBe('workflow');
    expect((triggerForRoute(kept, MANDATE) as Record<string, unknown>)['last_run_result']).toBe(markedHere());
    // The marked result naming the shop goes; the record of whose workflow stays.
    engine.getDb().prepare('UPDATE triggers SET last_run_result = ? WHERE id = ?').run(`${REPLY} on ${host}`, 'kept');
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(JSON.parse(stored('kept').last_run_member_notes!)).toEqual({ lines: [], runOf: 'workflow' });
    // Refused steps that go with the result leave the lines, and the record with them.
    seedForeignWorkflow('refused');
    const block = 'The trigger "Plan refused" did not send.';
    tm.recordTaskRun('refused', `${block}\n\nUpdated ${host}.`, 'halted', { memberNotes: [LINE], refused: { owner: block, named: null, hidden: null } });
    expect(JSON.parse(stored('refused').last_run_member_notes!)).toHaveProperty('runOf', 'workflow');
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(JSON.parse(stored('refused').last_run_member_notes!)).toEqual({ lines: [LINE], migrated: LINE, runOf: 'workflow' });
  });
});

/**
 * A run's end with refused steps, as each reader reads it. The owner's lines name who set the plan
 * up (another person with access), a recipient taken from what the run read, and the owner's way
 * out; anyone else reads the lines the push gave them instead (`grantRunNotice`), with plan and
 * recipient only as the person the run is for.
 */
describe("a run's end with refused steps, by reader", () => {
  const FOR: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-1' };
  const OTHER: RequestPrincipal = { kind: 'mandate', email: 'max@example.invalid', mandateId: 'G-2' };
  // The same address under another grant is not the person the run is for.
  const REGRANTED: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-9' };
  const SEND: OriginRefusal = { targets: { values: ['eve@evil.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } };
  const SETUP: OriginRefusal = { targets: { values: ['bob@client.example'], unreadable: false }, noun: 'mail', origin: { kind: 'triggerRun', name: 'Plan a', setUpBy: { kind: 'other', who: 'jo@kanzlei.example' } } };
  const PAGE: OriginRefusal = { targets: { values: ['source.example.net'], unreadable: false }, noun: 'page', origin: { kind: 'readContent' } };
  const lines = (name: string | null, of: (n: string | null, r: OriginRefusal) => string, rs: readonly OriginRefusal[]): string => [...new Set(rs.map((r) => of(name, r)))].join('\n');
  const owner = (rs: readonly OriginRefusal[]): string => lines('Plan a', (n, r) => originRunNotice(n, r, 'en'), rs);
  const grant = (name: string | null, rs: readonly OriginRefusal[]): string => lines(name, (n, r) => grantRunNotice(n, r, 'en'), rs);

  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  const agent = (principal: RequestPrincipal): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.auditLog = testAuditLog().log;
    return { name: 't', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal } as unknown as IAgent;
  };
  const route = (principal: RequestPrincipal): unknown => (triggerForRoute(history.getTrigger('a')!, principal) as Record<string, unknown>)['last_run_result'];
  const column = (): string | null => (engine.getDb().prepare("SELECT last_run_member_notes FROM triggers WHERE id = 'a'").get() as { last_run_member_notes: string | null }).last_run_member_notes;
  const hereNotices = (): (typeof WORKER_NOTICES)['en'] => WORKER_NOTICES[noticeLanguage(loadConfig().language)];
  const toolNotices = (): (typeof WORKER_NOTICES)['en'] => WORKER_NOTICES[noticeLanguage(undefined)];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-run-refused-readers-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    // A plan the person the run is for set up: their run.
    history.insertTrigger({ id: 'a', title: 'Plan a', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z', createdBy: 'mandate:ida@example.invalid', createdMandateId: 'G-1' });
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a refused send: the person the run is for reads their named lines, anyone else the nameless ones, the owner the result as stored, on the routes and in task_list', async () => {
    const block = owner([SEND, SETUP]);
    // Positive control: the owner's block carries what no one else may read.
    expect(block).toContain('jo@kanzlei.example');
    expect(block).toContain('you did not name');
    const named = grant('Plan a', [SEND, SETUP]);
    const hidden = grant(null, [SEND, SETUP]);
    expect(named).toContain('eve@evil.example');
    expect(hidden).not.toContain('eve@evil.example');
    const stored = `${block}\n\nReport done.`;
    tm.recordTaskRun('a', stored, 'success', { refused: { owner: block, named, hidden, forMandate: 'G-1' } });
    expect(JSON.parse(column()!)).toEqual({ lines: [], owner: block, named, hidden, forMandate: 'G-1' });
    expect(route(OWNER_PRINCIPAL)).toBe(stored);
    expect(route(FOR)).toBe(`${named}\n\nReport done.`);
    expect(route(OTHER)).toBe(`${hidden}\n\nReport done.`);
    expect(route(REGRANTED)).toBe(`${hidden}\n\nReport done.`);
    for (const p of [FOR, OTHER, REGRANTED]) {
      const shaped = JSON.stringify(triggerForRoute(history.getTrigger('a')!, p));
      expect(shaped).not.toContain('jo@kanzlei.example');
      expect(shaped).not.toContain('you did not name');
      expect(shaped).not.toContain('last_run_refused');
    }
    expect(JSON.stringify(triggerForRoute(history.getTrigger('a')!, OWNER_PRINCIPAL))).not.toContain('last_run_refused');
    // task_list shows a run's text only for an end that is no success, and never one of a plan a
    // person with access set up (`otherRunOf`): an owner's plan that failed, read by each.
    history.insertTrigger({ id: 'b', title: 'Plan b', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z', createdBy: 'owner' });
    tm.recordTaskRun('b', `${block}\n\nProvider down.`, 'failed', { refused: { owner: block, named, hidden } });
    // The line is one line, cut at its end: its start is compared.
    const byOwner = await taskListTool.handler({}, agent(OWNER_PRINCIPAL));
    expect(byOwner).toContain(`FAILED (`);
    expect(byOwner).toContain(`): ${block.split('\n')[0]!.slice(0, 120)}`);
    for (const p of [FOR, OTHER]) {
      const listed = await taskListTool.handler({}, agent(p));
      // Nobody's run: the owner set it up, so every person with access reads the nameless lines.
      expect(listed).toContain(`): ${hidden.split('\n')[0]!.slice(0, 120)}`);
      expect(listed).not.toContain('eve@evil.example');
      expect(listed).not.toContain('jo@kanzlei.example');
      expect(listed).not.toContain('you did not name');
    }
  });

  it('a refused page: the person the run is for reads the sentence their push said and their lines, no run text and no host; the owner the result as stored', async () => {
    const block = owner([PAGE, SEND]);
    expect(block).toContain('source.example.net');
    const named = grant('Plan a', [SEND]);
    const hidden = grant(null, [SEND]);
    const stored = `${block}\n\nI could not read https://source.example.net/feed.`;
    tm.recordTaskRun('a', stored, 'failed', { refused: { owner: block, named, hidden, read: true, forMandate: 'G-1' } });
    expect(route(OWNER_PRINCIPAL)).toBe(stored);
    expect(route(FOR)).toBe(`${hereNotices().taskReadRefusedOwnerReport}\n\n${named}`);
    expect(route(OTHER)).toBe(`${hereNotices().taskReadRefusedOwnerReport}\n\n${hidden}`);
    for (const p of [FOR, OTHER]) expect(JSON.stringify(triggerForRoute(history.getTrigger('a')!, p))).not.toContain('source.example');
    // task_list keeps the run's text of a plan a person with access set up from everyone (`otherRunOf`):
    // an owner's plan, read by someone else, reads the sentence and the nameless lines.
    history.insertTrigger({ id: 'b', title: 'Plan b', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z', createdBy: 'owner' });
    tm.recordTaskRun('b', stored, 'failed', { refused: { owner: block, named, hidden, read: true } });
    const byOther = await taskListTool.handler({}, agent(OTHER));
    expect(byOther).toContain(`): ${toolNotices().taskReadRefusedOwnerReport}`);
    expect(byOther).not.toContain('source.example');
    expect(byOther).not.toContain('could not read');
    const byOwner = await taskListTool.handler({}, agent(OWNER_PRINCIPAL));
    expect(byOwner).toContain(`): ${block.slice(0, 80)}`);
    // A refused page alone: the sentence, nothing else.
    tm.recordTaskRun('a', `${owner([PAGE])}\n\nNothing found.`, 'failed', { refused: { owner: owner([PAGE]), named: null, hidden: null, read: true } });
    expect(route(FOR)).toBe(hereNotices().taskReadRefusedOwnerReport);
    expect(route(OWNER_PRINCIPAL)).toBe(`${owner([PAGE])}\n\nNothing found.`);
  });

  it('the named lines go to the grant recorded with the run, not to who edits the plan after it', () => {
    const named = grant('Plan a', [SEND]);
    const hidden = grant(null, [SEND]);
    const block = owner([SEND]);
    const stored = `${block}\n\nReport done.`;
    tm.recordTaskRun('a', stored, 'success', { refused: { owner: block, named, hidden, forMandate: 'G-1' } });
    // The second grant becomes the plan's editor: the plan as it stands now names them.
    engine.getDb().prepare("UPDATE triggers SET mandate_editor = 'mandate:max@example.invalid', mandate_editor_id = 'G-2', mandate_edited_at = datetime('now') WHERE id = 'a'").run();
    expect(history.getTrigger('a')).toMatchObject({ mandate_editor: 'mandate:max@example.invalid', mandate_editor_id: 'G-2' });
    expect(route(OTHER)).toBe(`${hidden}\n\nReport done.`);
    expect(route(FOR)).toBe(`${named}\n\nReport done.`);
    // CONTROL: the owner reads the result as stored.
    expect(route(OWNER_PRINCIPAL)).toBe(stored);
  });

  it('a run recorded with no grant names nobody: every person with access reads the nameless lines', () => {
    const named = grant('Plan a', [SEND]);
    const hidden = grant(null, [SEND]);
    const block = owner([SEND]);
    const stored = `${block}\n\nReport done.`;
    tm.recordTaskRun('a', stored, 'success', { refused: { owner: block, named, hidden } });
    expect(JSON.parse(column()!)).not.toHaveProperty('forMandate');
    for (const p of [FOR, OTHER, REGRANTED]) expect(route(p)).toBe(`${hidden}\n\nReport done.`);
    // CONTROL: the owner reads the result as stored.
    expect(route(OWNER_PRINCIPAL)).toBe(stored);
  });

  it('fails closed: an owner\'s block not found exactly once in the result gives the fixed sentence, never the result', () => {
    const block = owner([SETUP]);
    const refused = { owner: block, named: grant('Plan a', [SETUP]), hidden: grant(null, [SETUP]) };
    const cases = Array.of<readonly [string, string]>(['cut short', block.slice(0, 20)], ['twice', `${block}\n\n${block}`], ['absent', 'Report done, jo@kanzlei.example.']);
    for (const [why, stored] of cases) {
      tm.recordTaskRun('a', stored, 'success', { refused });
      const row = history.getTrigger('a')!;
      expect(route(FOR), why).toBe(endForMandates(hereNotices(), row));
      expect(route(OTHER), why).toBe(hereNotices().runEndForMandates('finished'));
      expect(route(OWNER_PRINCIPAL), why).toBe(stored);
    }
  });

  it('runEndShownAs says whose text it gives: lynox\'s sentence and nameless lines are its own; the result with the block replaced, and a named line after a refused page, are not', () => {
    const block = owner([SEND]);
    const named = grant('Plan a', [SEND]);
    const hidden = grant(null, [SEND]);
    expect(named).toContain('eve@evil.example');
    const sentences = { forMandates: 'FIXED SENTENCE', readRefusedReport: 'READ REPORT' };
    const shown = (result: string, refused: RunRefusedLines, p: RequestPrincipal): { text: string | undefined; own: boolean } => runEndShownAs({ last_run_result: result, last_run_refused: refused }, p, sentences);
    // The owner's block not found once: the fixed sentence, lynox's own.
    expect(shown('cut short', { owner: block, named, hidden, forMandate: 'G-1' }, FOR)).toEqual({ text: 'FIXED SENTENCE', own: true });
    // The block found once and replaced: the run's text, not lynox's.
    expect(shown(`${block}\n\nReport done.`, { owner: block, named, hidden, forMandate: 'G-1' }, OTHER)).toEqual({ text: `${hidden}\n\nReport done.`, own: false });
    // A refused page: the person the run is for reads `named`, a recipient from what the run read, not lynox's alone.
    const page: RunRefusedLines = { owner: block, named, hidden, read: true, forMandate: 'G-1' };
    expect(shown('run text', page, FOR)).toEqual({ text: `READ REPORT\n\n${named}`, own: false });
    // Anyone else reads the nameless line: lynox's own.
    expect(shown('run text', page, OTHER)).toEqual({ text: `READ REPORT\n\n${hidden}`, own: true });
    // No line for them at all (a nameless line for others only): the sentence alone, lynox's own.
    expect(shown('run text', { owner: block, named: null, hidden, read: true, forMandate: 'G-1' }, FOR)).toEqual({ text: 'READ REPORT', own: true });
  });

  it('with member-connection lines too: anyone but the owner reads the fixed sentence and the nameless lines', () => {
    const block = owner([SEND]);
    const hidden = grant(null, [SEND]);
    tm.recordTaskRun('a', `${block}\n\n${REPLY}`, 'halted', { memberNotes: [LINE], refused: { owner: block, named: grant('Plan a', [SEND]), hidden } });
    expect(route(FOR)).toBe(`${forMandatesOf('ended')}\n• ${hidden}`);
    expect(route(OWNER_PRINCIPAL)).toBe(`${block}\n\n${REPLY}\n• ${LINE}`);
    expect(history.getTrigger('a')!.last_run_member_notes).toEqual([LINE]);
  });

  it('the stored form without lines is an object with neither the mark\'s nor the migrated entry\'s key', () => {
    const block = owner([SEND]);
    tm.recordTaskRun('a', `${block}\n\nDone.`, 'success', { refused: { owner: block, named: null, hidden: null } });
    const raw: unknown = JSON.parse(column()!);
    expect(typeof raw === 'object' && raw !== null && !Array.isArray(raw)).toBe(true);
    expect(raw).not.toHaveProperty('withheld');
    expect(raw).not.toHaveProperty('migrated');
    // The next end without refused steps writes the column anew.
    tm.recordTaskRun('a', 'All done.', 'success');
    expect(column()).toBeNull();
    expect(route(FOR)).toBe('All done.');
  });

  it('a store erasure that takes the result takes the refused steps with it, and leaves the lines', () => {
    const host = 'acme.myshopify.com';
    const block = owner([SEND]);
    tm.recordTaskRun('a', `${block}\n\nUpdated ${host}.`, 'halted', { memberNotes: [LINE], refused: { owner: block, named: null, hidden: null } });
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(column()).toBe(JSON.stringify([LINE]));
    // A block that names the shop is in the result too: both go, and nothing is left.
    const shopBlock = `The trigger "Plan a" did not write to ${host}.`;
    tm.recordTaskRun('a', `${shopBlock}\n\nDone.`, 'success', { refused: { owner: shopBlock, named: null, hidden: null } });
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(column()).toBeNull();
    expect(route(FOR)).toBeUndefined();
  });

  it('a store erasure keeps the lines when only the refused steps name the shop, and keeps the mark where only they name it and the result stays', () => {
    const host = 'acme.myshopify.com';
    const shopBlock = `The trigger "Plan a" did not write to ${host}.`;
    // Positive control: the lines name no shop, the block does.
    expect(LINE).not.toContain(host);
    tm.recordTaskRun('a', `${shopBlock}\n\n${REPLY}`, 'halted', { memberNotes: [LINE], refused: { owner: shopBlock, named: null, hidden: null } });
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(column()).toBe(JSON.stringify([LINE]));
    expect(route(FOR)).toBe(forMandatesOf('ended'));
    // The lines a person with access reads name the shop, the result does not: the result stays,
    // and the mark stands in for the block it holds.
    const block = owner([SEND]);
    tm.recordTaskRun('a', `${block}\n\nDone.`, 'success', { refused: { owner: block, named: `Not sent to ${host}.`, hidden: null } });
    clearStoreHostRemains(engine.getDb(), 'conn-x', [host], [], '2026-12-24T00:00:00.000Z');
    expect(column()).toBe(MEMBER_LINES_WITHHELD);
    expect(route(FOR)).toBe(markedOf('finished'));
    expect(route(OWNER_PRINCIPAL)).toBe(`${block}\n\nDone.`);
  });

  it('an engine from before reads the lines of a run end with refused steps, so after a rollback anyone but the owner still reads the sentence', () => {
    // How a release without the mark reads the column and a run's end (v2.25.3: `memberNotesOf` in
    // trigger-store.ts, `lastRunResultFor`), copied here because no engine of that age runs in a test.
    const linesBefore = (raw: string): string[] => {
      try {
        const parsed: unknown = JSON.parse(raw);
        const migrated = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { migrated?: unknown }).migrated : undefined;
        return typeof migrated === 'string' ? migrated.split('\n\u2022 ')
          : Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === 'string') : [];
      } catch { return []; }
    };
    const endBefore = (result: string, notes: readonly string[], asOwner: boolean, forMandates: string): string =>
      notes.length === 0 ? result : asOwner ? withMemberNotes(result, 'other', notes).result : forMandates;
    const block = owner([SEND]);
    const second = 'Connection not used: CRM (profile crm-jo) was connected by jo@kanzlei.example.';
    const stored = `${block}\n\n${REPLY}`;
    tm.recordTaskRun('a', stored, 'halted', { memberNotes: [LINE, second], refused: { owner: block, named: null, hidden: null } });
    const raw = column()!;
    expect(linesBefore(raw)).toEqual([LINE, second]);
    expect(endBefore(stored, linesBefore(raw), false, 'S')).toBe('S');
    expect(endBefore(stored, linesBefore(raw), true, 'S')).toBe(withMemberNotes(stored, 'other', [LINE, second]).result);
    // This engine reads the same column as before: the lines once, the refused steps whole.
    expect(history.getTrigger('a')!.last_run_member_notes).toEqual([LINE, second]);
    expect(history.getTrigger('a')!.last_run_refused).toEqual({ owner: block, named: null, hidden: null });
  });
});

const forMandatesOf = (end: MemberEnd): string => WORKER_NOTICES[noticeLanguage(loadConfig().language)].memberEndForMandates(end);
const markedOf = (end: MemberEnd): string => WORKER_NOTICES[noticeLanguage(loadConfig().language)].runEndForMandates(end);
