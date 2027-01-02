import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { TaskManager } from './task-manager.js';
import type { TaskStatus } from '../types/pipeline.js';
import { dropDeletedChatGuardDdl } from './deleted-chat-guard.js';

/**
 * The durable substrate for a parked trigger (PRD-DURABLE-WAIT-STATE §0, wave 1):
 * the two columns, the widened status type, and the two queries that PARTITION the
 * `triggers` table on it. Nothing parks a trigger yet — the park and the sweep
 * wiring land in the following slices. What is provable here is that a parked row
 * is representable, is invisible to the loop that would re-fire it, and is visible
 * to exactly the query built to end its wait.
 *
 * `waiting` is written the way the park will write it: `history.updateTrigger`,
 * which reaches `TriggerStore.updateFields` and does NOT validate. That is
 * deliberate and is itself asserted below — `TaskManager.update` still rejects the
 * value, so the parked state can never be set by a caller (agent tool, HTTP route).
 */
describe('durable wait state — the substrate (§0 E1a/E4/T3/E5)', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  const histories: RunHistory[] = [];

  function make(): { history: RunHistory; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-wait-'));
    tmpDirs.push(dir);
    const history = new RunHistory(join(dir, 'history.db'));
    histories.push(history);
    const engine = new EngineDb(join(dir, 'engine.db'));
    engines.push(engine);
    history.setVerbGraph(engine);
    return { history, engine };
  }

  /** A confirmed, enabled, due `run_agent` trigger — the shape that IS due. */
  function seedTrigger(history: RunHistory, id: string, nextRunAt: string): void {
    history.insertTrigger({
      id, title: 'Daily report', source: 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * *', nextRunAt, confirmedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  const PAST = '2026-01-01T00:00:00.000Z';
  const NOW = '2026-06-01T00:00:00.000Z';
  const FUTURE = '2026-12-01T00:00:00.000Z';

  afterEach(() => {
    for (const h of histories) { try { h.close(); } catch { /* already closed */ } }
    histories.length = 0;
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  // ── E4: the two columns, one per database ────────────────────────────────

  it('engine.db carries triggers.waiting_until (E4a, migration v12)', () => {
    const { engine } = make();
    const cols = engine.getDb().prepare('PRAGMA table_info(triggers)').all() as { name: string }[];
    expect(cols.map(c => c.name)).toContain('waiting_until');
  });

  it('history.db carries pending_prompts.trigger_id (E4b, migration v53)', () => {
    const { history } = make();
    const cols = history.getDb().prepare('PRAGMA table_info(pending_prompts)').all() as { name: string }[];
    expect(cols.map(c => c.name)).toContain('trigger_id');
  });

  it('adds both columns to a database created before this wave', () => {
    // A pre-existing pair does not get the columns from the CREATE — it gets them
    // from the ladder, on the first open that runs the new migration. A migration
    // appended to the WRONG ladder (there are two tables named `triggers`, in two
    // files and two databases) passes every query test above and fails only here.
    //
    // Constructed directly rather than through `Engine.init()`, which is both the
    // house pattern for a migration test (engine-db.test.ts) and cheaper: the
    // ladder runs in the store constructor, so a boot would exercise the same code
    // one heavy Engine later. `durable-wait-boot.test.ts` carries the boot claim.
    const dir = mkdtempSync(join(tmpdir(), 'lynox-wait-upg-'));
    tmpDirs.push(dir);
    const before = new EngineDb(join(dir, 'engine.db'));
    const beforeHistory = new RunHistory(join(dir, 'history.db'));
    // v13 (bulk-run ledger) sits on top of v12, so the rewind undoes it too — otherwise the
    // replay re-creates its tables over the ones still there.
    before.getDb().exec("ALTER TABLE keyword_cards DROP COLUMN candidates_json; ALTER TABLE keyword_cards DROP COLUMN rounds_json; ALTER TABLE keyword_cards DROP COLUMN fanout_json; DROP INDEX IF EXISTS idx_bulk_runs_planning_thread; ALTER TABLE bulk_runs DROP COLUMN planning_thread_id; DROP INDEX IF EXISTS idx_bulk_runs_created_by; DROP TABLE IF EXISTS planner_origin; ALTER TABLE bulk_runs DROP COLUMN target_collection_id; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; ALTER TABLE bulk_targets DROP COLUMN target_handle; ALTER TABLE triggers DROP COLUMN confirmed_hosts; ALTER TABLE triggers DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_untrusted; ALTER TABLE bulk_targets DROP COLUMN unsourced_ack; ALTER TABLE bulk_targets DROP COLUMN source_numbers; ALTER TABLE bulk_runs DROP COLUMN metafield_types; ALTER TABLE bulk_runs DROP COLUMN purged_at; ALTER TABLE bulk_runs DROP COLUMN list_form; ALTER TABLE bulk_runs DROP COLUMN started_at; ALTER TABLE bulk_targets DROP COLUMN markup_key_hmac; ALTER TABLE bulk_targets DROP COLUMN markup_values; ALTER TABLE bulk_host_probes DROP COLUMN target_measured; ALTER TABLE audit_log DROP COLUMN target_named; ALTER TABLE triggers DROP COLUMN text_by_mandate_id; ALTER TABLE bulk_targets DROP COLUMN seen_at; ALTER TABLE bulk_runs DROP COLUMN first_approved_max; ALTER TABLE bulk_runs DROP COLUMN seen_confirmed_at; ALTER TABLE triggers DROP COLUMN text_by; ALTER TABLE bulk_runs DROP COLUMN markup_rule_version; ALTER TABLE bulk_runs DROP COLUMN stop_requested_at; ALTER TABLE bulk_runs DROP COLUMN planner_untrusted; ALTER TABLE bulk_runs DROP COLUMN planner_grants; ALTER TABLE bulk_targets DROP COLUMN before_grants; ALTER TABLE bulk_targets DROP COLUMN write_grants; ALTER TABLE triggers DROP COLUMN last_run_member_notes; ALTER TABLE bulk_runs DROP COLUMN phase_before_undo; DROP INDEX IF EXISTS idx_bulk_runs_superseded; ALTER TABLE bulk_runs DROP COLUMN superseded_by; ALTER TABLE triggers DROP COLUMN last_escalation_chat_kind; ALTER TABLE triggers DROP COLUMN last_escalation_thread_id; ALTER TABLE triggers DROP COLUMN last_escalation_case; ALTER TABLE bulk_targets DROP COLUMN refusal_detail; ALTER TABLE bulk_targets DROP COLUMN target_title; DROP INDEX IF EXISTS idx_rel_origin_memory; ALTER TABLE relationships DROP COLUMN origin_memory_id; ALTER TABLE triggers DROP COLUMN last_run_cause; DELETE FROM schema_version WHERE version >= 12; DROP INDEX IF EXISTS idx_audit_log_poll_fold; DROP INDEX IF EXISTS idx_audit_log_ts; ALTER TABLE audit_log DROP COLUMN poll_last; ALTER TABLE audit_log DROP COLUMN poll_count; ALTER TABLE bulk_targets DROP COLUMN link_domain; ALTER TABLE bulk_targets DROP COLUMN context_secret_field; ALTER TABLE bulk_targets DROP COLUMN context; ALTER TABLE bulk_targets DROP COLUMN host_rewrote; ALTER TABLE bulk_targets DROP COLUMN shop_added_markup; ALTER TABLE bulk_targets DROP COLUMN deselected_at; ALTER TABLE triggers DROP COLUMN paused_db_at; ALTER TABLE triggers DROP COLUMN covered_created_by; ALTER TABLE triggers DROP COLUMN covered_created_id; ALTER TABLE triggers DROP COLUMN covered_created_at; ALTER TABLE triggers DROP COLUMN covered_edited_by; ALTER TABLE triggers DROP COLUMN covered_edited_id; ALTER TABLE triggers DROP COLUMN covered_edited_at; ALTER TABLE triggers DROP COLUMN covered_at; ALTER TABLE workflows DROP COLUMN covered_created_by; ALTER TABLE workflows DROP COLUMN covered_created_id; ALTER TABLE workflows DROP COLUMN covered_created_at; ALTER TABLE workflows DROP COLUMN covered_edited_by; ALTER TABLE workflows DROP COLUMN covered_edited_id; ALTER TABLE workflows DROP COLUMN covered_edited_at; ALTER TABLE workflows DROP COLUMN covered_at; ALTER TABLE bulk_runs DROP COLUMN start_domains; ALTER TABLE triggers DROP COLUMN paused_at; ALTER TABLE triggers DROP COLUMN paused_due_at; ALTER TABLE triggers DROP COLUMN paused_for; ALTER TABLE triggers DROP COLUMN pause_noticed_at; DROP INDEX IF EXISTS idx_audit_log_plan_run; ALTER TABLE audit_log DROP COLUMN trail_form; ALTER TABLE audit_log DROP COLUMN plan_run; ALTER TABLE bulk_targets DROP COLUMN unknown_sends; ALTER TABLE bulk_runs DROP COLUMN list_last_id; ALTER TABLE triggers DROP COLUMN stamp_connections; DROP TABLE connection_records; DROP INDEX IF EXISTS idx_connections_trail_id; ALTER TABLE connections DROP COLUMN trail_id; ALTER TABLE connections DROP COLUMN first_grant_id; DROP TABLE approval_entries; DROP INDEX idx_triggers_route_token; ALTER TABLE triggers DROP COLUMN route_token_hash; DROP TABLE inbound_events; ALTER TABLE triggers DROP COLUMN created_mandate_id; ALTER TABLE triggers DROP COLUMN mandate_editor; ALTER TABLE triggers DROP COLUMN mandate_editor_id; ALTER TABLE triggers DROP COLUMN mandate_edited_at; ALTER TABLE workflows DROP COLUMN created_by; ALTER TABLE workflows DROP COLUMN created_mandate_id; ALTER TABLE workflows DROP COLUMN mandate_editor; ALTER TABLE workflows DROP COLUMN mandate_editor_id; ALTER TABLE workflows DROP COLUMN mandate_edited_at; ALTER TABLE bulk_runs DROP COLUMN unsent_tracked; ALTER TABLE bulk_targets DROP COLUMN found_unsent; ALTER TABLE audit_log DROP COLUMN recorded_at; DROP TABLE bulk_targets; DROP TABLE bulk_runs; DROP TABLE bulk_host_probes; ALTER TABLE triggers DROP COLUMN waiting_until; ALTER TABLE triggers DROP COLUMN lease_until; ALTER TABLE triggers DROP COLUMN lease_holder; ALTER TABLE triggers DROP COLUMN lease_since; ALTER TABLE triggers DROP COLUMN created_untrusted; ALTER TABLE triggers DROP COLUMN created_by; ALTER TABLE triggers DROP COLUMN edited_by; ALTER TABLE triggers DROP COLUMN confirmed_by; ALTER TABLE triggers DROP COLUMN model_tier; ALTER TABLE triggers DROP COLUMN consent_reminded_at; ALTER TABLE triggers DROP COLUMN last_escalation_at; ALTER TABLE triggers DROP COLUMN last_escalation_outcome; ALTER TABLE tasks DROP COLUMN created_by; ALTER TABLE knowledge_entries DROP COLUMN source_thread_deleted_at;");
    // v54 (connection stamp) sits on top of v53, so the rewind undoes it too.
    beforeHistory.getDb().exec(dropDeletedChatGuardDdl()); beforeHistory.getDb().exec("ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 53; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; DROP INDEX IF EXISTS idx_run_tool_calls_connection_grant; ALTER TABLE run_tool_calls DROP COLUMN tool_use_id; ALTER TABLE run_tool_calls DROP COLUMN grant_id; ALTER TABLE pending_prompts DROP COLUMN trigger_id; ALTER TABLE threads DROP COLUMN created_by; ALTER TABLE pending_prompts DROP COLUMN created_by; ALTER TABLE pending_prompts DROP COLUMN hand_run; ALTER TABLE active_runs DROP COLUMN created_by; ALTER TABLE run_tool_calls DROP COLUMN connection_id; ALTER TABLE run_tool_calls DROP COLUMN connection_created_at; ALTER TABLE tasks DROP COLUMN created_by; ALTER TABLE pending_prompts DROP COLUMN closed_reason; ALTER TABLE pending_prompts DROP COLUMN mandate_id; ALTER TABLE pipeline_runs DROP COLUMN workflow_grant_id; ALTER TABLE pipeline_runs DROP COLUMN started_via; ALTER TABLE pipeline_runs DROP COLUMN origin_thread_id; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;");
    const cols = (db: import('better-sqlite3').Database, table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
    expect(cols(before.getDb(), 'triggers')).not.toContain('waiting_until');          // the rewind took
    expect(cols(beforeHistory.getDb(), 'pending_prompts')).not.toContain('trigger_id'); // both halves
    before.close();
    beforeHistory.close();

    const after = new EngineDb(join(dir, 'engine.db'));
    engines.push(after);
    const afterHistory = new RunHistory(join(dir, 'history.db'));
    histories.push(afterHistory);
    expect(cols(after.getDb(), 'triggers')).toContain('waiting_until');
    expect(cols(afterHistory.getDb(), 'pending_prompts')).toContain('trigger_id');
  });

  it('the pointer is on the PROMPT side only — triggers gains no prompt column (E4b)', () => {
    // The direction is the decision, not an implementation detail: a second pointer
    // on the trigger side would re-open the cross-file lookup this design avoids.
    const { engine } = make();
    const cols = (engine.getDb().prepare('PRAGMA table_info(triggers)').all() as { name: string }[])
      .map(c => c.name);
    expect(cols).not.toContain('prompt_id');
    expect(cols).not.toContain('pending_prompt_id');
  });

  // ── T3 / A3 / A4: a parked trigger is not due ────────────────────────────

  it('A3 — getDue does not select a parked trigger', () => {
    const { history } = make();
    seedTrigger(history, 'due-1', PAST);
    seedTrigger(history, 'parked-1', PAST);
    expect(history.getDueTriggers().map(t => t.id).sort()).toEqual(['due-1', 'parked-1']);

    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: FUTURE });

    expect(history.getDueTriggers().map(t => t.id)).toEqual(['due-1']);
  });

  it('A4 — moving run_at into the past does not make a parked trigger due', () => {
    // The second entry point onto the same exclusion: `task_update run_at` is how a
    // user (or an injected instruction) would otherwise force a parked trigger to
    // fire while its question is still open.
    const { history } = make();
    seedTrigger(history, 'parked-1', FUTURE);
    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: FUTURE });

    history.updateTrigger('parked-1', { nextRunAt: PAST });

    expect(history.getDueTriggers()).toEqual([]);
  });

  it('A3 — the exclusion does not disturb the failed-cron auto-recovery it sits beside', () => {
    // getDue is a DENYLIST and must stay one. A failed trigger WITH a cron schedule
    // is still due (that is how a cron trigger recovers itself); rewriting the
    // clause as an allowlist of remembered statuses would silently drop it.
    const { history } = make();
    seedTrigger(history, 'failed-cron', PAST);
    history.updateTrigger('failed-cron', { status: 'failed' });

    expect(history.getDueTriggers().map(t => t.id)).toEqual(['failed-cron']);
  });

  // ── E5 / A12: the other half of the partition ────────────────────────────

  it('A12 — getExpiredWaiting selects a parked trigger whose wait has run out', () => {
    const { history } = make();
    seedTrigger(history, 'parked-1', PAST);
    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: PAST });

    expect(history.getExpiredWaitingTriggers(NOW).map(t => t.id)).toEqual(['parked-1']);
  });

  it('A12 — a parked trigger whose wait has NOT run out is left alone', () => {
    const { history } = make();
    seedTrigger(history, 'parked-1', PAST);
    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: FUTURE });

    expect(history.getExpiredWaitingTriggers(NOW)).toEqual([]);
  });

  it('A12 — a deadline of exactly `now` counts as run out, not as still waiting', () => {
    // The boundary is `<=`, and one tick either way is the difference between a
    // trigger that ends on time and one that waits a whole cadence longer. Every
    // other case here is strictly past, so `<=` → `<` would survive them all.
    const { history } = make();
    seedTrigger(history, 'parked-1', PAST);
    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: NOW });

    expect(history.getExpiredWaitingTriggers(NOW).map(t => t.id)).toEqual(['parked-1']);
  });

  it('A12 — the sweep returns the longest-waiting trigger first', () => {
    // The ORDER BY is a fairness property: a caller that processes a slice of the
    // result must not starve the trigger that has been waiting longest. Two rows
    // are needed for any ordering assertion to be able to fail — and they are
    // INSERTED IN THE OPPOSITE ORDER on purpose. Seeded oldest-first, an unordered
    // scan returns them in rowid order, which is already the expected answer: the
    // test then passes with the ORDER BY deleted entirely and only catches a
    // REVERSED one. Inserting newest-first makes insertion order and expected
    // order disagree, so both mutants fail.
    const { history } = make();
    seedTrigger(history, 'newer', PAST);
    seedTrigger(history, 'older', PAST);
    history.updateTrigger('newer', { status: 'waiting', waitingUntil: '2026-03-01T00:00:00.000Z' });
    history.updateTrigger('older', { status: 'waiting', waitingUntil: '2026-02-01T00:00:00.000Z' });

    expect(history.getExpiredWaitingTriggers(NOW).map(t => t.id)).toEqual(['older', 'newer']);
  });

  it('the two queries PARTITION a parked trigger — it is in exactly one, always', () => {
    // The invariant the pair exists for. getDue going blind to `waiting` is only
    // safe because something else sees it; if both queries ever miss the same row
    // the trigger waits forever, and that is invisible from either query alone.
    const { history } = make();
    seedTrigger(history, 't1', PAST);

    const inExactlyOne = (now: string): boolean => {
      const due = history.getDueTriggers().some(t => t.id === 't1');
      const swept = history.getExpiredWaitingTriggers(now).some(t => t.id === 't1');
      return due !== swept;
    };

    expect(inExactlyOne(NOW)).toBe(true);                       // open + due
    history.updateTrigger('t1', { status: 'waiting', waitingUntil: PAST });
    expect(inExactlyOne(NOW)).toBe(true);                       // parked + expired
    history.updateTrigger('t1', { waitingUntil: FUTURE });
    expect(history.getDueTriggers().some(t => t.id === 't1')).toBe(false);
    expect(history.getExpiredWaitingTriggers(NOW)).toEqual([]); // parked + still waiting
  });

  it('a parked row with no deadline is NOT swept — the invariant is not silently repaired', () => {
    const { history } = make();
    seedTrigger(history, 'parked-1', PAST);
    history.updateTrigger('parked-1', { status: 'waiting' });

    expect(history.getTrigger('parked-1')?.waiting_until).toBeUndefined();
    expect(history.getExpiredWaitingTriggers(NOW)).toEqual([]);
  });

  it('the sweep is not gated on enabled or on the run_agent consent gate', () => {
    // Both gates decide whether a trigger may START a run. This query decides only
    // whether a wait that already started may END — a trigger disabled or
    // un-confirmed while parked would otherwise have no path out of `waiting`.
    const { history, engine } = make();
    seedTrigger(history, 'parked-1', PAST);
    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: PAST });
    history.setTriggerEnabled('parked-1', false);
    engine.getDb().prepare('UPDATE triggers SET confirmed_at = NULL WHERE id = ?').run('parked-1');

    expect(history.getDueTriggers()).toEqual([]);
    expect(history.getExpiredWaitingTriggers(NOW).map(t => t.id)).toEqual(['parked-1']);
  });

  // ── E4a / G2: the write path, and the one that stays closed ──────────────

  it('A8/G2 — waiting_until round-trips through history.updateTrigger → getTrigger', () => {
    const { history } = make();
    seedTrigger(history, 'parked-1', PAST);

    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: FUTURE });

    const back = history.getTrigger('parked-1');
    expect(back?.status).toBe('waiting');
    expect(back?.waiting_until).toBe(FUTURE);
  });

  it('un-parking CLEARS the deadline rather than only moving it', () => {
    const { history } = make();
    seedTrigger(history, 'parked-1', PAST);
    history.updateTrigger('parked-1', { status: 'waiting', waitingUntil: PAST });

    history.updateTrigger('parked-1', { status: 'open', waitingUntil: null });

    expect(history.getTrigger('parked-1')?.waiting_until).toBeUndefined();
    expect(history.getExpiredWaitingTriggers(NOW)).toEqual([]);
    expect(history.getDueTriggers().map(t => t.id)).toEqual(['parked-1']);
  });

  it('a trigger that LEFT `waiting` is not swept, even with its deadline still set', () => {
    // Defence in depth for the pair above: the status is what says "parked", the
    // deadline only says when. A sweep keyed on the deadline alone would end a run
    // that had already resumed — and the clearing test above cannot see that,
    // because it clears both at once.
    const { history, engine } = make();
    seedTrigger(history, 't1', PAST);
    history.updateTrigger('t1', { status: 'waiting', waitingUntil: PAST });
    // Leave the deadline behind deliberately — the shape a half-finished un-park has.
    engine.getDb().prepare("UPDATE triggers SET status = 'open' WHERE id = ?").run('t1');

    expect(history.getTrigger('t1')?.waiting_until).toBe(PAST);
    expect(history.getExpiredWaitingTriggers(NOW)).toEqual([]);
  });

  it('G1 — TaskManager.update still rejects `waiting`, for a trigger AND for a TODO', () => {
    // The engine-only property. `waiting` is reachable on the engine's own write
    // path and NOWHERE else: the tool/HTTP surface goes through TaskManager.update,
    // which validates against VALID_STATUSES. The cast is what an untyped caller
    // (the HTTP route's own cast, tools/builtin/task.ts) effectively does.
    const { history } = make();
    const tm = new TaskManager(history);
    seedTrigger(history, 'parked-1', PAST);
    const todo = tm.create({ title: 'buy milk', assignee: 'user' });

    expect(() => tm.update('parked-1', { status: 'waiting' as TaskStatus }))
      .toThrow('Invalid status: waiting');
    expect(() => tm.update(todo.id, { status: 'waiting' as TaskStatus }))
      .toThrow('Invalid status: waiting');
  });
});
