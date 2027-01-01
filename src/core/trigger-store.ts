import type Database from 'better-sqlite3';
import { MANDATE_TAG_PREFIX, TRIGGER_AUTHOR_PREFIX, UNKNOWN_RUN_TAG, WORKFLOW_AUTHOR_PREFIX, isMandateTag, principalTag, type RequestPrincipal } from './request-principal.js';
import type { EngineDb } from './engine-db.js';
import type { RecordedRunOf, RunRefusedLines, TriggerRecord, TriggerSource, TriggerEffect, TriggerStatus, BulkTriggerEffect } from '../types/pipeline.js';
import { memberNotesColumn, refusedOfColumn, runOfColumn } from './member-connection-notes.js';
import type { DeliveryCase, DeliveryDetail, DeliverySummary } from './notification-router.js';
import { normalizeTier, type ModelTier } from '../types/index.js';
import { PLAN_PAUSE_SQL_FN, planPauseOn } from './plan-pause.js';
import { dropContentChats, markCreatedFromChat, readContentChats, recordContentChat, type WritingChats } from './content-chats.js';
import { recipientConfirmDigest, recipientsConfirmable, type RecipientConfirmOutcome } from './recipient-confirm.js';
import type { WebhookTopic, WebhookTriggerState } from './webhook-topics.js';

/**
 * The parked status, as a typed constant rather than a SQL literal, so the two
 * queries that partition the table on it (`getDue` excludes it, `getExpiredWaiting`
 * selects it) are bound to {@link TriggerStatus} at compile time: dropping `waiting`
 * from that union breaks this line rather than silently leaving two string literals
 * behind that no longer name a reachable state.
 */
const WAITING: TriggerStatus = 'waiting';

/**
 * A one-shot whose run its owner stopped (`TaskManager.recordTaskRun`). Ended like
 * `completed`: every query below that leaves out `completed` leaves it out too. A typed
 * constant for the same reason as {@link WAITING}.
 */
const STOPPED: TriggerStatus = 'stopped';

/**
 * What a run's end records in place of its own result, cause and member lines when a store
 * connection's erasure overlapped the run ({@link TriggerStore.erasureOverlaps}): what the run
 * read may have come from that store, and the erasure clears the run's fields only once (U-770).
 */
export const STORE_ERASED_RESULT = 'Not kept: a store connection was removed while this run was going on. Its result could contain data from that store, so it was deleted along with that data.';

/**
 * TriggerStore — the write/read layer over the engine.db `triggers` table
 * (Foundation Rework v2, verb layer). It relocates the legacy history.db
 * `triggers` row (mig v42, run-history.ts) — the agent-fired
 * cron/watch/pipeline/reminder/backup row — onto the purpose-built engine.db
 * `triggers` table with a real `source` / `condition_json` / `target_workflow_id`
 * shape and FK-able links (`target_workflow_id` → workflows(id);
 * `tasks.due_trigger_id` → triggers(id)).
 *
 * S3f write-cutover makes this the SOLE authority for triggers: every
 * insert/update/setEnabled/runResult/watchConfig/delete writes here directly
 * (legacy history.db `triggers` is dropped in mig v44), and every read — incl.
 * the WorkerLoop money-path {@link getDue} — comes from here. There is no legacy
 * fallback left (it no longer exists). The S3a-e history: this began as an
 * additive dual-write mirror (gated on a now-removed flag) with legacy
 * authoritative; S3d backfilled pre-flag rows; S3e cut reads over; S3f cut writes
 * over and dropped legacy.
 *
 * The engine.db `triggers` table is a REDESIGN, not a 1:1 of the legacy table —
 * so the write methods map the record fields onto the engine.db shape. Post
 * S3-behaviour-a the record carries the clean axes directly (source·effect 1:1);
 * the remaining renames are condition_json ← {schedule_cron, watch_config},
 * target_workflow_id ← pipeline_id, params_json ← pipeline_params.
 * {@link triggerRecordToRow} is the pure `TriggerRecord`→row mapping, kept as the
 * canonical documented form + its test coverage (the inverse of the read adapter
 * {@link triggerDbRowToRecord}); the live write methods build the row (via
 * {@link insert}/{@link upsert}) or patch columns directly from their params, so
 * nothing on the write path calls it after the S3f cutover.
 *
 * `condition_json` / `params_json` / `description` are stored PLAINTEXT — a
 * faithful relocation of the legacy plaintext columns. At-rest encryption of verb
 * free-text is a deliberate future hardening slice (shared with the S3a
 * workflow-defs), NOT smuggled into the relocation.
 */
export interface TriggerRow {
  id: string;
  title: string;
  description: string;
  /** What FIRES it (S3-behaviour-a clean axis): cron|watch|webhook|inbox_event|manual. */
  source: TriggerSource;
  /** What it DOES when fired: run_workflow|run_agent (mint a Run) | backup|notify
   *  (deterministic, no Run). The WorkerLoop dispatches on this. */
  effect: TriggerEffect;
  /** JSON `{schedule_cron, watch_config}` — both raw. */
  conditionJson: string;
  /** Candidate FK → workflows(id) (legacy `pipeline_id`). {@link TriggerStore.upsert}
   *  nulls it when no such workflow row exists (the FK is enforced), so a pre-flag
   *  orphan degrades to a null link instead of throwing. */
  targetWorkflowId?: string | null | undefined;
  paramsJson: string;
  scopeType?: string | null | undefined;
  scopeId?: string | null | undefined;
  status: string;
  enabled: boolean;
  nextRunAt?: string | null | undefined;
  lastRunAt?: string | null | undefined;
  lastRunResult?: string | null | undefined;
  lastRunStatus?: string | null | undefined;
  notificationChannel?: string | null | undefined;
  maxRetries?: number | null | undefined;
  retryCount: number;
  /** Human first-run-confirm for a `run_agent` trigger (the consent gate). null =
   *  not confirmed. Fail-closed: only an explicit human action supplies it. */
  confirmedAt?: string | null | undefined;
  /** The creating session's untrusted-content cause, or null when it had taken in none. */
  createdUntrusted?: string | null | undefined;
  /** Principal tag of the creator (request-principal.ts); set once, never overwritten. */
  createdBy?: string | null | undefined;
  /** Principal tag of whoever stamped `confirmedAt`; cleared with it. */
  confirmedBy?: string | null | undefined;
  /** Grant id of the mandate in `createdBy`; written only together with it. */
  createdMandateId?: string | null | undefined;
  /** Who wrote the title and description: `lynox` (the model, through a tool) or the principal
   *  tag of the person who entered them. null when nothing names a writer (`TriggerRecord.text_by`). */
  textBy?: string | null | undefined;
  /** Grant id of the mandate in `textBy`; written only together with it. */
  textMandateId?: string | null | undefined;
}

export interface StoredTrigger {
  id: string;
  title: string;
  description: string;
  source: string;
  effect: string;
  conditionJson: string;
  targetWorkflowId: string | null;
  paramsJson: string;
  status: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunResult: string | null;
  lastRunStatus: string | null;
  retryCount: number;
  createdAt: string;
  confirmedAt: string | null;
}

/**
 * Pure map of a {@link TriggerRecord} onto the engine.db `triggers` row shape.
 * `source`/`effect` are the clean typed axes carried through 1:1; `condition_json`
 * carries `schedule_cron` + the raw `watch_config`. `assignee` is dropped (constant
 * 'lynox' for fired rows). engine.db columns with no record source
 * (`source_connection_id`, `subject_id`) are left for S4; `last_run_id` and `last_agent_run_id` are
 * written by a run's end
 * ({@link TriggerStore.updateRunResult}), not by the mirror.
 * `targetWorkflowId` is the raw candidate; the FK-guard lives in {@link TriggerStore.upsert}.
 */
export function triggerRecordToRow(rec: TriggerRecord): TriggerRow {
  return {
    id: rec.id,
    title: rec.title,
    description: rec.description,
    source: rec.source,
    effect: rec.effect,
    conditionJson: JSON.stringify({
      schedule_cron: rec.schedule_cron ?? null,
      watch_config: rec.watch_config ?? null,
      ...(rec.bulk_run_id !== undefined ? { run_id: rec.bulk_run_id } : {}),
    }),
    targetWorkflowId: rec.pipeline_id ?? null,
    paramsJson: rec.pipeline_params ?? '{}',
    scopeType: rec.scope_type,
    scopeId: rec.scope_id,
    status: rec.status,
    // Legacy `enabled` is 0/1; absent = enabled (the legacy column defaults to 1).
    enabled: rec.enabled !== 0,
    nextRunAt: rec.next_run_at ?? null,
    lastRunAt: rec.last_run_at ?? null,
    lastRunResult: rec.last_run_result ?? null,
    lastRunStatus: rec.last_run_status ?? null,
    notificationChannel: rec.notification_channel ?? null,
    maxRetries: rec.max_retries ?? null,
    retryCount: rec.retry_count ?? 0,
    confirmedAt: rec.confirmed_at ?? null,
    createdUntrusted: rec.created_untrusted ?? null,
    createdBy: rec.created_by ?? null,
    confirmedBy: rec.confirmed_by ?? null,
    createdMandateId: rec.created_mandate_id ?? null,
    textBy: rec.text_by ?? null,
    textMandateId: rec.text_by_mandate_id ?? null,
  };
}

interface TriggerDbRow {
  id: string;
  title: string;
  description: string;
  source: string;
  effect: string;
  condition_json: string;
  target_workflow_id: string | null;
  params_json: string;
  status: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_result: string | null;
  last_run_status: string | null;
  retry_count: number;
  created_at: string;
  confirmed_at: string | null;
}

/**
 * The FULL engine.db `triggers` read shape (S3e read-cutover). Superset of
 * {@link TriggerDbRow}: adds the columns the S3b write-only reads didn't select
 * (`scope_type`/`scope_id`/`notification_channel`/`max_retries`/`updated_at`),
 * needed to reconstruct a legacy {@link TriggerRecord} faithfully.
 */
interface TriggerFullDbRow {
  id: string;
  title: string;
  description: string;
  source: string;
  effect: string;
  condition_json: string;
  target_workflow_id: string | null;
  params_json: string;
  scope_type: string | null;
  scope_id: string | null;
  status: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_result: string | null;
  last_run_status: string | null;
  last_run_cause: string | null;
  last_run_member_notes: string | null;
  last_run_id: string | null;
  last_agent_run_id: string | null;
  notification_channel: string | null;
  max_retries: number | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
  waiting_until: string | null;
  created_untrusted: string | null;
  created_by: string | null;
  edited_by: string | null;
  confirmed_by: string | null;
  created_mandate_id: string | null;
  mandate_editor: string | null;
  mandate_editor_id: string | null;
  mandate_edited_at: string | null;
  model_tier: string | null;
  last_escalation_at: string | null;
  last_escalation_outcome: string | null;
  last_escalation_case: string | null;
  last_escalation_thread_id: string | null;
  last_escalation_chat_kind: string | null;
  paused_at: number | null;
  paused_due_at: string | null;
  paused_for: string | null;
  covered_created_by: string | null;
  covered_created_id: string | null;
  covered_created_at: string | null;
  covered_edited_by: string | null;
  covered_edited_id: string | null;
  covered_edited_at: string | null;
  text_by: string | null;
  text_by_mandate_id: string | null;
}

/**
 * The new value of `consent_reminded_at` for a write that sets `confirmed_at` to `?NEW`
 * (a bound parameter or `NULL`): kept only when the row had no stamp and gets none, cleared
 * otherwise. See {@link TriggerStore.setConfirmedAt}.
 */
const KEEP_MARKER_IF_UNSTAMPED_SQL =
  "CASE WHEN COALESCE(?NEW, '') = '' AND COALESCE(confirmed_at, '') = '' THEN consent_reminded_at ELSE NULL END";

/** Drops the owner's takeover of the editor mark: written with every new mandate editor mark. */
export const CLEAR_EDITOR_COVER_SQL = 'covered_edited_by = NULL, covered_edited_id = NULL, covered_edited_at = NULL';

/**
 * Whether the trigger's `edited_by` is a run's tag (`isRunTag` in request-principal.ts), as SQL.
 * The prefixes are the code's own constants, compared exactly (not with LIKE), so the two cannot
 * read a tag differently.
 */
const EDITED_BY_RUN_SQL = `(substr(edited_by, 1, ${TRIGGER_AUTHOR_PREFIX.length}) = '${TRIGGER_AUTHOR_PREFIX}'`
  + ` OR substr(edited_by, 1, ${WORKFLOW_AUTHOR_PREFIX.length}) = '${WORKFLOW_AUTHOR_PREFIX}'`
  + ` OR edited_by = '${UNKNOWN_RUN_TAG}')`;

/** The full column list the S3e read methods SELECT (order matches TriggerFullDbRow). */
const TRIGGER_READ_COLS =
  `id, title, description, source, effect, condition_json, target_workflow_id, params_json,
   scope_type, scope_id, status, enabled, next_run_at, last_run_at, last_run_result,
   last_run_status, last_run_cause, notification_channel, max_retries, retry_count, created_at, updated_at,
   confirmed_at, waiting_until, created_untrusted, created_by, edited_by, confirmed_by,
   created_mandate_id, mandate_editor, mandate_editor_id, mandate_edited_at, model_tier, last_escalation_at,
   last_escalation_outcome, last_escalation_case, last_escalation_thread_id, last_escalation_chat_kind,
   paused_at, paused_due_at, paused_for,
   covered_created_by, covered_created_id, covered_created_at, covered_edited_by, covered_edited_id, covered_edited_at,
   last_run_member_notes, text_by, text_by_mandate_id, last_run_id, last_agent_run_id`;

/**
 * Pure INVERSE of {@link triggerRecordToRow}: map an engine.db `triggers` row onto
 * a {@link TriggerRecord}. Clean row-mapper (NOT a legacy reconstruction post
 * S3-behaviour-a): `source`/`effect` are the row's own typed axes carried 1:1;
 * `pipeline_id` ← `target_workflow_id`, `pipeline_params` ← `params_json` (record
 * field names reshaped in the S4 task-cutover).
 * - `schedule_cron` / `watch_config` are parsed back out of `condition_json`
 *   (guarded — a malformed blob leaves them unset, never throws).
 * - `assignee` is the constant `'lynox'` (every fired trigger is agent-owned;
 *   the forward map drops it — this synthesize is lossless, `trigger-store.ts`
 *   doc + `task-manager.ts` set it everywhere).
 * - `enabled` stays the raw 0/1 number (legacy `TriggerRecord.enabled` is 0/1).
 * Optional columns map `null → undefined` (the legacy cast types them
 * `string | undefined`; both mean "absent" and every consumer treats them so).
 */
/** The stored hosts of an owner's stamp (`confirmed_hosts`): host names only, none when unreadable. */
function parseConfirmedHosts(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const hosts = parsed.filter((h): h is string => typeof h === 'string' && h !== '');
    return hosts.length > 0 ? hosts : null;
  } catch { return null; }
}

/**
 * The stored lines of a last run, never a throw. A value that is there but yields no line (malformed,
 * empty, the mark) reads as the mark: whatever stood there, the result may hold lines, so anyone but
 * the owner reads the sentence (`lastRunResultFor`) and no owner's reading or repeat counts a line.
 * Two forms with no line read as no lines instead: a workflow run's end (`{"lines": [], "runOf": …}`),
 * which records whose workflow ran, and refused steps read whole (`{"lines": [], "owner": …}`). A run end stores its lines as an array (in the `lines`
 * key of its object, where it has one), each read as it was recorded, so a line that holds `\n• `
 * itself stays one line. The entry the v80 migration split off a result (`{"migrated": …}`) holds every
 * line after the first, joined as recorded: it alone is read as those lines, so a repeat compares
 * line by line, and read back joined it is the same text.
 */
function memberNotesOf(raw: string | null): { last_run_member_notes?: string[]; last_run_withheld?: true; last_run_refused?: RunRefusedLines; last_run_of?: RecordedRunOf; last_run_notes_migrated?: true } {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    const object = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
    // Whose workflow the run ran, kept by every object form (`memberNotesColumn`, `withheldColumn`).
    const runOf = object !== undefined ? runOfColumn(object) : undefined;
    const of = runOf !== undefined ? { last_run_of: runOf } : {};
    // The mark (`{"withheld": true}`, MEMBER_LINES_WITHHELD) is no line: it only says the result may
    // hold some, so no repeat and no owner's reading counts it as one.
    if (object !== undefined && (object as { withheld?: unknown }).withheld === true) return { last_run_withheld: true, ...of };
    // A run end's refused steps with its lines (`memberNotesColumn`), read only whole: any other
    // object reads as the mark below, as an engine from before reads this one.
    if (object !== undefined && 'owner' in object) {
      const form = refusedOfColumn(object);
      if (form === undefined) return { last_run_withheld: true, ...of };
      return { ...(form.lines.length > 0 ? { last_run_member_notes: form.lines } : {}), last_run_refused: form.refused, ...of };
    }
    // A run end's lines with whose workflow it ran (`{"lines": […], "runOf": …}`): no lines is none.
    if (object !== undefined && runOf !== undefined) {
      const recorded = (object as { lines?: unknown }).lines;
      if (!Array.isArray(recorded) || !recorded.every((l): l is string => typeof l === 'string')) return { last_run_withheld: true, ...of };
      return { ...(recorded.length > 0 ? { last_run_member_notes: recorded } : {}), ...of };
    }
    const migrated = object !== undefined ? (object as { migrated?: unknown }).migrated : undefined;
    const lines = typeof migrated === 'string' ? migrated.split('\n• ')
      : Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === 'string') : [];
    // v80's split is marked as such: its entry may hold text of the run's own (`task_list`).
    return lines.length > 0 ? { last_run_member_notes: lines, ...(typeof migrated === 'string' ? { last_run_notes_migrated: true as const } : {}) } : { last_run_withheld: true };
  } catch { return { last_run_withheld: true }; }
}

export function triggerDbRowToRecord(row: TriggerFullDbRow): TriggerRecord {
  let scheduleCron: string | undefined;
  let watchConfig: string | undefined;
  let bulkRunId: string | undefined;
  try {
    const cond = JSON.parse(row.condition_json) as { schedule_cron?: string | null; watch_config?: string | null; run_id?: unknown };
    scheduleCron = cond.schedule_cron ?? undefined;
    watchConfig = cond.watch_config ?? undefined;
    bulkRunId = typeof cond.run_id === 'string' ? cond.run_id : undefined;
  } catch { /* malformed condition_json → schedule_cron / watch_config stay unset */ }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status as TriggerRecord['status'],
    assignee: 'lynox',
    scope_type: row.scope_type ?? '',
    scope_id: row.scope_id ?? '',
    created_at: row.created_at,
    updated_at: row.updated_at,
    schedule_cron: scheduleCron,
    next_run_at: row.next_run_at ?? undefined,
    last_run_at: row.last_run_at ?? undefined,
    last_run_result: row.last_run_result ?? undefined,
    last_run_status: row.last_run_status ?? undefined,
    last_run_cause: row.last_run_cause ?? undefined,
    ...memberNotesOf(row.last_run_member_notes),
    last_run_id: row.last_run_id ?? undefined,
    last_agent_run_id: row.last_agent_run_id ?? undefined,
    waiting_until: row.waiting_until ?? undefined,
    source: row.source as TriggerSource,
    effect: row.effect as TriggerEffect,
    watch_config: watchConfig,
    max_retries: row.max_retries ?? undefined,
    retry_count: row.retry_count,
    notification_channel: row.notification_channel ?? undefined,
    pipeline_id: row.target_workflow_id ?? undefined,
    // The forward map collapses an absent pipeline_params to '{}' (params_json is
    // NOT NULL DEFAULT '{}'), but legacy returned NULL. Restore that: '{}' →
    // undefined, so the money-path `if (task.pipeline_params)` (worker-loop) stays
    // falsy → runSavedWorkflow's `requireAll = params !== undefined` stays false,
    // matching a legacy paramless trigger. A stored '{}' only ever means "no bound
    // params" (a real binding carries its keys; requireAll is a no-op with zero
    // required params), so this is behaviour-lossless. The byte-faithful root fix
    // (nullable params_json in the forward map) rides the S3f write-cutover.
    pipeline_params: row.params_json === '{}' ? undefined : row.params_json,
    enabled: row.enabled,
    confirmed_at: row.confirmed_at ?? undefined,
    created_untrusted: row.created_untrusted ?? undefined,
    created_by: row.created_by ?? undefined,
    edited_by: row.edited_by ?? undefined,
    confirmed_by: row.confirmed_by ?? undefined,
    created_mandate_id: row.created_mandate_id ?? undefined,
    mandate_editor: row.mandate_editor ?? undefined,
    mandate_editor_id: row.mandate_editor_id ?? undefined,
    mandate_edited_at: row.mandate_edited_at ?? undefined,
    // Read through `normalizeTier`, so a value no writer can produce reads as no choice.
    model_tier: normalizeTier(row.model_tier ?? undefined),
    ...(bulkRunId !== undefined ? { bulk_run_id: bulkRunId } : {}),
    ...escalationOf(row),
    // Read as stored, flag or not: a reader that shows a pause asks `planPauseOn()` itself.
    ...(row.paused_at !== null ? { paused_at: row.paused_at } : {}),
    ...(row.paused_due_at !== null ? { paused_due_at: row.paused_due_at } : {}),
    ...(row.paused_for !== null ? { paused_for: row.paused_for } : {}),
    ...(row.covered_created_by !== null ? { covered_created_by: row.covered_created_by } : {}),
    ...(row.covered_created_id !== null ? { covered_created_id: row.covered_created_id } : {}),
    ...(row.covered_created_at !== null ? { covered_created_at: row.covered_created_at } : {}),
    ...(row.covered_edited_by !== null ? { covered_edited_by: row.covered_edited_by } : {}),
    ...(row.covered_edited_id !== null ? { covered_edited_id: row.covered_edited_id } : {}),
    ...(row.covered_edited_at !== null ? { covered_edited_at: row.covered_edited_at } : {}),
    ...(row.text_by !== null ? { text_by: row.text_by } : {}),
    ...(row.text_by_mandate_id !== null ? { text_by_mandate_id: row.text_by_mandate_id } : {}),
  };
}

/** A value no writer produces reads as no record, so the surface never shows a guess. */
function escalationOf(row: TriggerFullDbRow): Pick<TriggerRecord, 'last_escalation_at' | 'last_escalation_outcome' | 'last_escalation_case' | 'last_escalation_chat'> {
  const outcome = row.last_escalation_outcome;
  if (row.last_escalation_at === null || !isEscalationOutcome(outcome)) return {};
  const escalationCase = outcome === 'not_delivered' && isDeliveryCase(row.last_escalation_case) ? row.last_escalation_case : undefined;
  const kind = row.last_escalation_chat_kind;
  const chat: TriggerRecord['last_escalation_chat'] = row.last_escalation_thread_id !== null && row.last_escalation_thread_id !== '' && (kind === 'question' || kind === 'alert')
    ? { threadId: row.last_escalation_thread_id, kind }
    : undefined;
  return {
    last_escalation_at: row.last_escalation_at,
    last_escalation_outcome: outcome,
    ...(escalationCase !== undefined ? { last_escalation_case: escalationCase } : {}),
    ...(chat !== undefined ? { last_escalation_chat: chat } : {}),
  };
}

function isDeliveryCase(v: string | null): v is DeliveryCase {
  return v === 'no_subscription' || v === 'send_failed';
}

/** What `last_escalation_outcome` may hold: an answer, or `unconfirmed` until one arrives. */
export type EscalationOutcome = DeliverySummary | 'unconfirmed';

function isEscalationOutcome(v: string | null): v is EscalationOutcome {
  return v === 'delivered' || v === 'not_delivered' || v === 'no_channel' || v === 'unconfirmed';
}

/**
 * Escape LIKE metacharacters so a `%`/`_` in an id cannot widen the prefix match.
 * Mirrors {@link WorkflowStore}'s `likePrefix` — the engine.db reads are written
 * correctly rather than replicating the legacy bare-`LIKE '${id}%'` footgun.
 */
function likePrefix(id: string): string {
  return `${id.replace(/[\\%_]/g, '\\$&')}%`;
}

/** The trigger id of a bulk run's preview effect — its own, beside `bulk-<id>` of the
 *  write effect, so the two are never one row (build plan B §6 Q6). */
export function bulkPreviewTriggerId(runId: string): string {
  return `bulk-preview-${runId}`;
}

/** LIKE pattern for a mandate tag, built from the one prefix request-principal.ts owns. */
const MANDATE_TAG_LIKE = `${MANDATE_TAG_PREFIX}%`;

/**
 * The terms of {@link ACCEPTS_SQL} that are not about consent: the owner's switch, the status, and
 * a plan's pause (`plan-pause.ts`), read only while the pause is switched on. Shared with the
 * consent reminder's query, which turns the consent terms round and keeps these. Binds two
 * parameters: {@link WAITING}, {@link STOPPED}.
 */
const UNHELD_SQL = `enabled != 0
         AND status != 'completed'
         AND status != ?
         AND status != ?
         AND (status != 'failed' OR json_extract(condition_json, '$.schedule_cron') IS NOT NULL)
         AND (paused_at IS NULL OR ${PLAN_PAUSE_SQL_FN}() = 0)`;

/**
 * Every term of {@link ARMED_SQL} except its time term: the owner's switch, the status, and
 * the consent of an unconfirmed agent, backup plan or mandate. The webhook receiver reads it as
 * "accepts a delivery" ({@link TriggerStore.findWebhookReceiver}), because a webhook trigger
 * never has a `next_run_at`. Binds the same three parameters as {@link ARMED_SQL}, in the same
 * order. A backup trigger runs only with the stamp of the Backups page's save
 * (`backup-schedule.ts`): nothing else writes one, and a row without it is not the owner's plan.
 */
const ACCEPTS_SQL = `${UNHELD_SQL}
         AND NOT (effect IN ('run_agent', 'backup') AND COALESCE(confirmed_at, '') = '')
         AND NOT (COALESCE(confirmed_at, '') = '' AND COALESCE(edited_by, created_by, '') LIKE ?)`;

/**
 * Every term of {@link TriggerStore.getDue} except the two about NOW — due yet, leased now:
 * a trigger that satisfies it is one `getDue` selects once its time comes and nobody holds it.
 * Shared, not copied, so the question "will this trigger still fire?"
 * ({@link TriggerStore.isLive}) cannot drift from what the tick actually selects. Binds three
 * parameters, in this order: {@link WAITING}, {@link STOPPED}, {@link MANDATE_TAG_LIKE}.
 */
const ARMED_SQL = `next_run_at IS NOT NULL
         AND ${ACCEPTS_SQL}`;

/**
 * A parked trigger whose run still holds the lease it asked under and has recorded no end since
 * that lease was taken: the run that asked is the only holder a waiting row can have (the due
 * query leaves a waiting row out, "Run now" refuses it, a takeover clears the lease with the
 * wait). A recorded end at the very moment the lease was taken counts as no end. Binds one
 * parameter: {@link WAITING}.
 */
const HELD_BY_ASKING_RUN_SQL = `status = ?
         AND lease_holder IS NOT NULL
         AND (last_run_at IS NULL OR last_run_at <= lease_since)`;

/**
 * {@link HELD_BY_ASKING_RUN_SQL} whose lease ran out without a renewal: the run that asked is
 * taken for lost, as any run whose lease lapsed unrecorded. Left out: triggers whose runs come
 * from events (`webhook`, `inbox_event`), and a plan that waits for the owner's stamp (the same
 * term as in {@link ACCEPTS_SQL}). Binds three parameters, in this order: {@link WAITING}, now,
 * {@link MANDATE_TAG_LIKE}.
 */
const LOST_WAIT_SQL = `${HELD_BY_ASKING_RUN_SQL}
         AND lease_until IS NOT NULL
         AND lease_until <= ?
         AND source NOT IN ('webhook', 'inbox_event')
         AND NOT (COALESCE(confirmed_at, '') = '' AND COALESCE(edited_by, created_by, '') LIKE ?)`;

/**
 * {@link HELD_BY_ASKING_RUN_SQL} whose lease still lives: the run that asked may be alive and end
 * its own wait, or have died within the lease's lifetime. Left out, as in {@link LOST_WAIT_SQL}:
 * triggers whose runs come from events (`webhook`, `inbox_event`). Binds two parameters, in this
 * order: {@link WAITING}, now.
 */
const ASKING_RUN_LEASE_LIVES_SQL = `${HELD_BY_ASKING_RUN_SQL}
         AND lease_until IS NOT NULL
         AND lease_until > ?
         AND source NOT IN ('webhook', 'inbox_event')`;

/** What a lost wait looked like when it was settled: read before anything in the row is written. */
export interface LostWait {
  /** When the lost run took its lease: the start of the run that asked. */
  readonly leaseSince: string;
  /** The row's next run as it stood. */
  readonly nextRunAt: string | null;
}

/** A second webhook trigger on the same connection and topic. */
export class WebhookTopicTakenError extends Error {
  constructor(readonly topic: WebhookTopic) {
    super(`This connection already has a webhook trigger for ${topic}. If the event should start another workflow, delete the existing trigger first.`);
    this.name = 'WebhookTopicTakenError';
  }
}

/** What the webhook receiver needs of the trigger a route token names. */
export interface WebhookReceiverRow {
  id: string;
  conditionJson: string;
  sourceConnectionId: string | null;
}

/** Handles `PLAN_PAUSE_SQL_FN` is registered on: registering again drops every prepared statement. */
const planPauseFnOn = new WeakSet<Database.Database>();

export class TriggerStore {
  private readonly db: Database.Database;

  constructor(engine: EngineDb) {
    this.db = engine.getDb();
    // Read by `UNHELD_SQL` on every call, so switching the pause changes the next query. Once per
    // handle: stores are built per operation, and one could be built under an open `.iterate()`.
    if (!planPauseFnOn.has(this.db)) {
      this.db.function(PLAN_PAUSE_SQL_FN, { deterministic: false }, () => (planPauseOn() ? 1 : 0));
      planPauseFnOn.add(this.db);
    }
  }

  /**
   * Upsert a trigger (INSERT-or-update by id). Uses `ON CONFLICT DO UPDATE` —
   * NOT `INSERT OR REPLACE` — so a re-projection (a) preserves `created_at` and
   * (b) does not delete+reinsert the row (which would trip the
   * `tasks.due_trigger_id` ON DELETE SET NULL on any child task). Columns the
   * mirror does not own (`source_connection_id`/`subject_id`, filled by S4/later; `last_run_id` and
   * `last_agent_run_id`, written by a run's end) are left untouched on conflict rather than clobbered.
   *
   * FK-guards `target_workflow_id`: engine.db enforces `foreign_keys = ON`, so a
   * candidate pointing at a not-yet-mirrored workflow (a pre-flag orphan) is
   * stored NULL instead of throwing — keeping the mirror non-fatal; the S3d
   * backfill re-links it in dependency order (workflows before triggers).
   *
   * `ts` (S3d backfill only) preserves the legacy timestamps; the live mirror
   * omits it → both columns resolve to `datetime('now')` via COALESCE, identical
   * to the prior behaviour. See {@link WorkflowStore.upsert} for the rationale.
   */
  upsert(row: TriggerRow, ts?: { createdAt?: string | undefined; updatedAt?: string | undefined }): void {
    const targetWorkflowId = this._resolveTargetWorkflowId(row.targetWorkflowId ?? null);
    this.db.prepare(`
      INSERT INTO triggers (
        id, title, description, source, effect, condition_json, target_workflow_id,
        params_json, scope_type, scope_id, status, enabled, next_run_at,
        last_run_at, last_run_result, last_run_status, notification_channel,
        max_retries, retry_count, confirmed_at, created_untrusted, created_by, confirmed_by,
        created_mandate_id, text_by, text_by_mandate_id, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        source = excluded.source,
        effect = excluded.effect,
        condition_json = excluded.condition_json,
        target_workflow_id = excluded.target_workflow_id,
        params_json = excluded.params_json,
        scope_type = excluded.scope_type,
        scope_id = excluded.scope_id,
        status = excluded.status,
        enabled = excluded.enabled,
        next_run_at = excluded.next_run_at,
        last_run_at = excluded.last_run_at,
        last_run_result = excluded.last_run_result,
        last_run_status = excluded.last_run_status,
        -- The stored cause explains the status and the address it was told for: a re-write that
        -- changes either clears it, so a cause is never older than its status or its watch.
        last_run_cause = CASE WHEN excluded.last_run_status IS triggers.last_run_status
          AND excluded.condition_json IS triggers.condition_json THEN triggers.last_run_cause ELSE NULL END,
        notification_channel = excluded.notification_channel,
        max_retries = excluded.max_retries,
        retry_count = excluded.retry_count,
        confirmed_at = excluded.confirmed_at,
        -- A re-write never carries the hosts an owner was shown: whatever stamp it writes, none.
        confirmed_hosts = NULL,
        -- One way: a re-write may record a creator's taint, never clear one already recorded,
        -- also not by writing the clean cause 'none' over it.
        created_untrusted = COALESCE(NULLIF(excluded.created_untrusted, 'none'), triggers.created_untrusted),
        -- The creator is set once: a re-write never replaces it. edited_by is not
        -- written here at all; only markEditedBy writes it.
        created_by = COALESCE(triggers.created_by, excluded.created_by),
        -- The creator's grant goes with the creator's tag, never on its own: a row whose tag
        -- is already set keeps its id, NULL included, so a later write by another mandate
        -- cannot lend its grant to the first one's tag. mandate_editor[_id] is not written
        -- here either.
        created_mandate_id = CASE WHEN triggers.created_by IS NULL THEN excluded.created_mandate_id
                                  ELSE triggers.created_mandate_id END,
        -- Who wrote the text changes only with a write that names a writer: a re-write without
        -- one (a re-armed bulk run, a backfill) keeps the writer already recorded.
        text_by = COALESCE(excluded.text_by, triggers.text_by),
        -- Its grant goes with it: kept with a kept writer, replaced with a new one.
        text_by_mandate_id = CASE WHEN excluded.text_by IS NULL THEN triggers.text_by_mandate_id
                                  ELSE excluded.text_by_mandate_id END,
        -- Who stamped goes with the stamp: no stamp, no stamper.
        confirmed_by = CASE WHEN COALESCE(excluded.confirmed_at, '') = '' THEN NULL
                            ELSE COALESCE(excluded.confirmed_by, triggers.confirmed_by) END,
        -- The reminder marker survives only an unstamped row staying unstamped (setConfirmedAt says why).
        consent_reminded_at = CASE WHEN COALESCE(excluded.confirmed_at, '') = '' AND COALESCE(triggers.confirmed_at, '') = ''
                                   THEN triggers.consent_reminded_at ELSE NULL END,
        updated_at = excluded.updated_at
    `).run(
      row.id,
      row.title,
      row.description,
      row.source,
      row.effect,
      row.conditionJson,
      targetWorkflowId,
      row.paramsJson,
      row.scopeType ?? null,
      row.scopeId ?? null,
      row.status,
      row.enabled ? 1 : 0,
      row.nextRunAt ?? null,
      row.lastRunAt ?? null,
      row.lastRunResult ?? null,
      row.lastRunStatus ?? null,
      row.notificationChannel ?? null,
      row.maxRetries ?? null,
      row.retryCount,
      row.confirmedAt ?? null,
      row.createdUntrusted ?? null,
      row.createdBy ?? null,
      row.confirmedAt ? (row.confirmedBy ?? null) : null,
      // An id without a mandate tag beside it names nobody.
      isMandateTag(row.createdBy) ? (row.createdMandateId ?? null) : null,
      row.textBy ?? null,
      isMandateTag(row.textBy) ? (row.textMandateId ?? null) : null,
      ts?.createdAt ?? null,
      ts?.updatedAt ?? null,
    );
  }

  /** Resolve `target_workflow_id` to a concrete `workflows.id` if the referenced
   *  workflow row exists (engine.db enforces the FK), else NULL — so a pre-flag
   *  orphan never throws (a FK-null then safe-skips in the worker-loop, no spend).
   *  Exact-preferring; a prefix (mirroring {@link WorkflowStore}'s short-id
   *  read/delete UX) is accepted ONLY when it is UNAMBIGUOUS. An ambiguous prefix
   *  must NOT bind the trigger to an arbitrary workflow — the money-path would then
   *  spend on the wrong one — so 0-or-many prefix matches resolve to NULL (→
   *  safe-skip) instead. Stores the ACTUAL matched id so the FK + the
   *  destructive-edit guard ({@link getByWorkflowId}, exact-match) stay consistent. */
  private _resolveTargetWorkflowId(candidate: string | null): string | null {
    if (candidate === null || candidate === '') return null;
    // Exact id wins outright (the common case: a system-generated full id) and is
    // a sargable PK lookup.
    const exact = this.db.prepare('SELECT id FROM workflows WHERE id = ? LIMIT 1')
      .get(candidate) as { id: string } | undefined;
    if (exact) return exact.id;
    // No exact row: accept a prefix ONLY if it matches exactly one workflow.
    // 0 or >1 matches → NULL (safe-skip) rather than an arbitrary wrong-spend.
    const hits = this.db.prepare("SELECT id FROM workflows WHERE id LIKE ? ESCAPE '\\' LIMIT 2")
      .all(likePrefix(candidate)) as Array<{ id: string }>;
    return hits.length === 1 ? hits[0]!.id : null;
  }

  /** Exact-id delete (mirrors legacy `deleteTrigger`, which is exact-id). The chats recorded for
   *  the trigger go in the same transaction: a later trigger under the same id starts without them. */
  remove(id: string): boolean {
    if (id === '') return false;
    return this.db.transaction(() => {
      dropContentChats(this.db, 'trigger', id);
      return this.db.prepare('DELETE FROM triggers WHERE id = ?').run(id).changes > 0;
    })();
  }

  /**
   * {@link remove}, but only while nobody holds the trigger's run lease (`now` as in
   * {@link claimLease}), in one immediate transaction with the read, so no run claims it in
   * between. `held`: a run holds it and the trigger stays; `absent`: there is none.
   */
  removeIdle(id: string, now: string): 'removed' | 'held' | 'absent' {
    if (id === '') return 'absent';
    return this.db.transaction((): 'removed' | 'held' | 'absent' => {
      const row = this.db.prepare('SELECT lease_until FROM triggers WHERE id = ?').get(id) as { lease_until: string | null } | undefined;
      if (!row) return 'absent';
      if (row.lease_until !== null && row.lease_until > now) return 'held';
      dropContentChats(this.db, 'trigger', id);
      this.db.prepare('DELETE FROM triggers WHERE id = ?').run(id);
      return 'removed';
    }).immediate();
  }

  /** The chats that wrote into the trigger with exactly this id (`content-chats.ts`). Throws what the read throws. */
  contentChats(id: string): string[] {
    return readContentChats(this.db, 'trigger', id);
  }

  /**
   * S3f write-cutover: INSERT a fresh trigger DIRECTLY into engine.db (legacy
   * history.db `triggers` is dropped in mig v44). Accepts the legacy-shaped params
   * of the old `run-history-persistence.insertTrigger` and maps them onto the
   * engine.db shape via {@link upsert} (a fresh id never conflicts, so the upsert
   * is a plain insert). Defaults reproduced explicitly: status 'open', `source`
   * 'manual' + `effect` 'run_agent' (a bare unclassified trigger), scope
   * 'project'/'', max_retries 0, retry_count 0, enabled 1, params_json '{}'. Callers
   * set `source`/`effect` from user intent. `assignee` is NOT stored (every trigger
   * is agent-owned — const 'lynox', which the read synthesizes).
   */
  insert(params: {
    id: string;
    title: string;
    description?: string | undefined;
    status?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    scheduleCron?: string | undefined;
    nextRunAt?: string | undefined;
    source?: TriggerSource | undefined;
    effect?: TriggerEffect | undefined;
    watchConfig?: string | undefined;
    maxRetries?: number | undefined;
    notificationChannel?: string | undefined;
    pipelineId?: string | undefined;
    pipelineParams?: string | undefined;
    /** Human first-run-confirm (the `run_agent` consent gate). Absent = unconfirmed
     *  — fail-closed. Only the human HTTP create route supplies it; the agent
     *  `task_create` tool never does, so an agent-scheduled `run_agent` trigger
     *  lands unconfirmed and is neither due nor dispatched until a human confirms. */
    confirmedAt?: string | undefined;
    /** The creating session's untrusted-content cause; absent when it had taken in none. */
    createdUntrusted?: string | undefined;
    /** Principal tag of the creating request; absent for the agent tool and the engine. */
    createdBy?: string | undefined;
    /** The grant id of the mandate in `createdBy`, from the same principal. */
    createdMandateId?: string | undefined;
    /** Principal tag of whoever supplied `confirmedAt` — only the owner does. */
    confirmedBy?: string | undefined;
    /** The chat the trigger is created from (`content-chats.ts`), recorded in the same
     *  transaction; absent for a create no chat makes. */
    contentChat?: WritingChats;
    /** Whether a chat makes the trigger (`madeFromChatOf`): marks it as made from a chat
     *  (`created_from_chat`). Absent for the owner's page and the engine. */
    madeFromChat?: boolean | undefined;
    /** Who wrote `title` and `description`: `lynox` or the entering person's principal tag.
     *  Absent when nothing wrote them (a workflow plan named by its workflow). */
    textBy?: string | undefined;
    /** The grant id of the mandate in `textBy`, from the same principal. */
    textMandateId?: string | undefined;
  }): void {
    this.db.transaction(() => {
      const existed = this.db.prepare('SELECT 1 FROM triggers WHERE id = ?').get(params.id) !== undefined;
      this._insertRow(params);
      recordContentChat(this.db, 'trigger', params.id, params.contentChat);
      markCreatedFromChat(this.db, 'trigger', params.id, existed, params.madeFromChat);
    })();
  }

  private _insertRow(params: Omit<Parameters<TriggerStore['insert']>[0], 'contentChat'>): void {
    this.upsert({
      id: params.id,
      title: params.title,
      description: params.description ?? '',
      source: params.source ?? 'manual',
      // The sole funnel (TaskManager.create → deriveSourceEffect) ALWAYS supplies
      // effect, so this default is an unreached backstop. It is a money-direction
      // value (run_agent) only because an unclassified bare trigger IS an agent run;
      // a backup/reminder always arrives with its explicit effect, never here.
      effect: params.effect ?? 'run_agent',
      conditionJson: JSON.stringify({
        schedule_cron: params.scheduleCron ?? null,
        watch_config: params.watchConfig ?? null,
      }),
      targetWorkflowId: params.pipelineId ?? null,
      paramsJson: params.pipelineParams ?? '{}',
      scopeType: params.scopeType ?? 'project',
      scopeId: params.scopeId ?? '',
      status: params.status ?? 'open',
      enabled: true,
      nextRunAt: params.nextRunAt ?? null,
      lastRunAt: null,
      lastRunResult: null,
      lastRunStatus: null,
      notificationChannel: params.notificationChannel ?? null,
      maxRetries: params.maxRetries ?? 0,
      retryCount: 0,
      confirmedAt: params.confirmedAt ?? null,
      createdUntrusted: params.createdUntrusted ?? null,
      createdBy: params.createdBy ?? null,
      createdMandateId: params.createdMandateId ?? null,
      confirmedBy: params.confirmedBy ?? null,
      textBy: params.textBy ?? null,
      textMandateId: params.textMandateId ?? null,
    });
  }

  /** Whether a chat made the trigger with exactly this id (`created_from_chat`, engine.db v100);
   *  undefined when there is no such row. */
  madeFromChat(id: string): boolean | undefined {
    const row = this.db.prepare('SELECT created_from_chat AS c FROM triggers WHERE id = ?').get(id) as { c: number | null } | undefined;
    return row === undefined ? undefined : row.c === 1;
  }

  /**
   * Arm the trigger that writes an approved bulk run (PRD bulk-changes-reversible §3.4):
   * effect `bulk_apply` or `bulk_undo` (or `bulk_preview`, which READS an external run's
   * targets, under its own id {@link bulkPreviewTriggerId}), `condition_json.run_id`, due at `nextRunAt`. One
   * trigger per run — id `bulk-<runId>` — so approving, resuming or re-approving re-arms
   * the same row instead of starting a second loop. The only path that CREATES a bulk
   * effect: {@link insert} takes its effect from `deriveSourceEffect`, which never
   * yields one, and {@link updateFields} cannot change `effect` or `run_id`.
   */
  armBulkEffect(params: { runId: string; effect: BulkTriggerEffect; title: string; nextRunAt: string }): string {
    // The read phase — a preview or a judge, never both in one run at once — runs under its own
    // id: `bulk-<runId>` is the id of the run's later write, which must not be overwritten.
    const id = params.effect === 'bulk_preview' || params.effect === 'bulk_judge' ? bulkPreviewTriggerId(params.runId) : `bulk-${params.runId}`;
    this.upsert({
      id,
      title: params.title,
      description: '',
      source: 'manual',
      effect: params.effect,
      conditionJson: JSON.stringify({ schedule_cron: null, watch_config: null, run_id: params.runId }),
      targetWorkflowId: null,
      paramsJson: '{}',
      scopeType: 'project',
      scopeId: '',
      status: 'open',
      enabled: true,
      nextRunAt: params.nextRunAt,
      lastRunAt: null,
      lastRunResult: null,
      lastRunStatus: null,
      notificationChannel: null,
      maxRetries: 0,
      retryCount: 0,
      confirmedAt: null,
    });
    return id;
  }

  /**
   * Insert a `webhook` trigger: the route token's hash, the verifier spec (and the mapping) in
   * `condition_json.webhook`, and for Shopify the connection whose shop it serves. Effect
   * `run_workflow`, no cron and no `next_run_at`: the tick never selects it, and only a
   * delivery the ledger records gives it work. One transaction, so a trigger is never
   * reachable under its token without its spec.
   */
  insertWebhook(params: {
    id: string;
    title: string;
    description?: string | undefined;
    pipelineId: string;
    spec: {
      verifier: 'shopify-hmac' | 'shared-token';
      sharedTokenHash?: string | undefined;
      mapping?: Readonly<Record<string, string>> | undefined;
      topic?: WebhookTopic | undefined;
      subscriptionId?: string | undefined;
    };
    routeTokenHash: string;
    sourceConnectionId?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    confirmedAt?: string | undefined;
    confirmedBy?: string | undefined;
    createdUntrusted?: string | undefined;
    createdBy?: string | undefined;
    createdMandateId?: string | undefined;
  }): void {
    // `upsert` stores an unknown workflow as NULL to keep a mirror going; a webhook trigger
    // without its workflow would record events nothing can run, so it is refused instead.
    const workflowId = this._resolveTargetWorkflowId(params.pipelineId);
    if (workflowId === null) throw new Error(`No saved workflow "${params.pipelineId}" to bind the webhook to.`);
    const webhook: Record<string, unknown> = { verifier: params.spec.verifier };
    if (params.spec.sharedTokenHash !== undefined) webhook['shared_token_hash'] = params.spec.sharedTokenHash;
    if (params.spec.mapping !== undefined) webhook['mapping'] = params.spec.mapping;
    if (params.spec.topic !== undefined) webhook['topic'] = params.spec.topic;
    if (params.spec.subscriptionId !== undefined) webhook['subscription_id'] = params.spec.subscriptionId;
    this.db.transaction(() => {
      // `upsert` would update a row that has this id already, and keep its creator: a new
      // trigger takes no row over.
      if (this.db.prepare('SELECT 1 FROM triggers WHERE id = ?').get(params.id) !== undefined) {
        throw new Error(`A trigger with id "${params.id}" exists already.`);
      }
      // One trigger per connection and topic, checked in the insert's transaction. Two
      // subscriptions on one topic get the same bytes, and a Shopify body is deduplicated for the
      // whole instance, so a second trigger would only ever see duplicates.
      if (params.spec.topic !== undefined && params.sourceConnectionId !== undefined && this.webhookTopicTaken(params.sourceConnectionId, params.spec.topic)) {
        throw new WebhookTopicTakenError(params.spec.topic);
      }
      this.upsert({
        id: params.id,
        title: params.title,
        description: params.description ?? '',
        source: 'webhook',
        effect: 'run_workflow',
        conditionJson: JSON.stringify({ schedule_cron: null, watch_config: null, webhook }),
        targetWorkflowId: workflowId,
        paramsJson: '{}',
        scopeType: params.scopeType ?? 'project',
        scopeId: params.scopeId ?? '',
        status: 'open',
        enabled: true,
        nextRunAt: null,
        lastRunAt: null,
        lastRunResult: null,
        lastRunStatus: null,
        notificationChannel: null,
        maxRetries: 0,
        retryCount: 0,
        confirmedAt: params.confirmedAt ?? null,
        createdUntrusted: params.createdUntrusted ?? null,
        createdBy: params.createdBy ?? null,
        createdMandateId: params.createdMandateId ?? null,
        confirmedBy: params.confirmedAt !== undefined ? (params.confirmedBy ?? null) : null,
      });
      this.db.prepare('UPDATE triggers SET route_token_hash = ?, source_connection_id = ? WHERE id = ?')
        .run(params.routeTokenHash, params.sourceConnectionId ?? null, params.id);
    })();
  }

  /** Whether a webhook trigger on `connectionId` already serves `topic`, in any state. */
  webhookTopicTaken(connectionId: string, topic: WebhookTopic): boolean {
    return this.db.prepare(
      `SELECT 1 FROM triggers WHERE source = 'webhook' AND source_connection_id = ?
       AND json_extract(condition_json, '$.webhook.topic') = ? LIMIT 1`,
    ).get(connectionId, topic) !== undefined;
  }

  /** The webhook triggers that serve `connectionId`, with their spec as stored. */
  webhookTriggersOf(connectionId: string): WebhookReceiverRow[] {
    const rows = this.db.prepare(
      `SELECT id, condition_json, source_connection_id FROM triggers
       WHERE source = 'webhook' AND source_connection_id = ? ORDER BY id`,
    ).all(connectionId) as Array<{ id: string; condition_json: string; source_connection_id: string | null }>;
    return rows.map((r) => ({ id: r.id, conditionJson: r.condition_json, sourceConnectionId: r.source_connection_id }));
  }

  /** Every webhook trigger with a subscription the instance created, whatever its state. */
  subscribedWebhookTriggers(): WebhookReceiverRow[] {
    const rows = this.db.prepare(
      `SELECT id, condition_json, source_connection_id FROM triggers
       WHERE source = 'webhook' AND json_extract(condition_json, '$.webhook.subscription_id') IS NOT NULL ORDER BY id`,
    ).all() as Array<{ id: string; condition_json: string; source_connection_id: string | null }>;
    return rows.map((r) => ({ id: r.id, conditionJson: r.condition_json, sourceConnectionId: r.source_connection_id }));
  }

  /** The webhook trigger `id` as the receiver reads it, in any state; `undefined` for any other row. */
  webhookTrigger(id: string): WebhookReceiverRow | undefined {
    const row = this.db.prepare(
      "SELECT id, condition_json, source_connection_id FROM triggers WHERE id = ? AND source = 'webhook'",
    ).get(id) as { id: string; condition_json: string; source_connection_id: string | null } | undefined;
    return row === undefined ? undefined : { id: row.id, conditionJson: row.condition_json, sourceConnectionId: row.source_connection_id };
  }

  /**
   * Set a webhook trigger's refusing state, only while it still names `subscriptionId`: a trigger
   * re-enabled in between holds another subscription, which this state is not about.
   */
  setWebhookState(id: string, state: WebhookTriggerState, subscriptionId: string): boolean {
    return this.db.prepare(
      `UPDATE triggers SET condition_json = json_set(condition_json, '$.webhook.state', ?), updated_at = datetime('now')
       WHERE id = ? AND source = 'webhook' AND json_extract(condition_json, '$.webhook.subscription_id') = ?`,
    ).run(state, id, subscriptionId).changes > 0;
  }

  /**
   * A webhook trigger opened again under a new route token and a new subscription: the token's
   * hash, the subscription id and the end of the refusing state in one statement, so no moment
   * exists in which the old token still opens the trigger or the new one opens it without its
   * subscription. Only from the state `removed_by_provider` and the subscription `previousId`
   * that state is about: a second re-enable that raced this one changes nothing.
   */
  replaceWebhookRoute(id: string, routeTokenHash: string, subscriptionId: string, previousId: string): boolean {
    return this.db.transaction(() => this.db.prepare(
      `UPDATE triggers SET route_token_hash = ?,
         condition_json = json_remove(json_set(condition_json, '$.webhook.subscription_id', ?), '$.webhook.state'),
         updated_at = datetime('now')
       WHERE id = ? AND source = 'webhook'
         AND json_extract(condition_json, '$.webhook.state') = 'removed_by_provider'
         AND json_extract(condition_json, '$.webhook.subscription_id') = ?`,
    ).run(routeTokenHash, subscriptionId, id, previousId).changes > 0)();
  }

  /** S3f write-cutover: flip the cron kill-switch DIRECTLY on engine.db, mirroring
   *  the legacy `setTriggerEnabled` (exact-id). Returns false if no row matched. */
  setEnabled(id: string, enabled: boolean): boolean {
    return this.db.prepare(
      "UPDATE triggers SET enabled = ?, updated_at = datetime('now') WHERE id = ?",
    ).run(enabled ? 1 : 0, id).changes > 0;
  }

  /** Stamp (or clear) the human first-run-confirm on a trigger — the consent
   *  surface's write. `confirmedAt` = an ISO timestamp to confirm a `run_agent`
   *  trigger for unattended execution, or null to un-confirm. Exact-id (same idiom
   *  as {@link setEnabled}); returns false if no row matched. */
  setConfirmedAt(id: string, confirmedAt: string | null, confirmedBy?: string | undefined, stampConnections?: string | undefined, confirmedHosts?: readonly string[] | undefined): boolean {
    // A named stamper takes the trigger over: it becomes the last party in `edited_by`,
    // which is what the mandate gate in {@link getDue} reads. Without it, a schedule a
    // mandate set up would be held again by the owner's own later rename, forever.
    // Except over a run's tag: a stamp agrees to the run, not to an instruction a run rewrote,
    // so that instruction still does not count as the owner's (`ownerInstructionCounts`). A run's
    // tag is no mandate, so the mandate gate reads it as the stamper's would.
    const by = confirmedAt === null ? null : (confirmedBy ?? null);
    return this.db.prepare(
      // The reminder marker survives only while a trigger stays unstamped throughout: a write
      // that stamps it, or that touches a stamp it had, clears the marker, so the next
      // unconfirmed phase is reminded once again. An edit to a trigger that was never stamped
      // keeps it, so rewriting a waiting trigger cannot make it announce itself again.
      // Asking for the OLD stamp too (SQLite reads the pre-update row on the right-hand side)
      // also covers a stamp written by a binary that predates the marker and left it set.
      // The connections the stamp lists go with this stamp and no other: a stamp written without
      // a list clears any earlier one. Every other write that moves the stamp leaves the column
      // as it is, and the list stops counting because it names the stamp it was written with
      // (`stampFromRow` in plan-stamp.ts).
      // The hosts the owner was shown go with this stamp alone, like the list: every write here
      // that passes none clears them, so only the confirm from the preview names any.
      `UPDATE triggers SET confirmed_at = ?, confirmed_by = ?, edited_by = CASE WHEN ? IS NULL OR ${EDITED_BY_RUN_SQL} THEN edited_by ELSE ? END, consent_reminded_at = ${KEEP_MARKER_IF_UNSTAMPED_SQL.replace('?NEW', '?')}, stamp_connections = ?, confirmed_hosts = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(confirmedAt, by, by, by, confirmedAt, confirmedAt === null ? null : (stampConnections ?? null),
      confirmedAt === null || confirmedHosts === undefined || confirmedHosts.length === 0 ? null : JSON.stringify([...confirmedHosts]), id).changes > 0;
  }

  /**
   * The stamp and the hosts the owner was shown with it, read in one row so the two cannot come
   * from different stamps. Kept out of {@link TRIGGER_READ_COLS}, like the connection list: the
   * hosts come from the plan's words, which a reader who may not see those words must not get
   * through any route that hands out a trigger. Hosts that cannot be read are none.
   */
  getConfirmedHosts(id: string): { confirmedAt: string | null; confirmedHosts: string[] | null } | undefined {
    const row = this.db.prepare('SELECT confirmed_at, confirmed_hosts FROM triggers WHERE id = ?').get(id) as
      { confirmed_at: string | null; confirmed_hosts: string | null } | undefined;
    if (row === undefined) return undefined;
    return { confirmedAt: row.confirmed_at, confirmedHosts: parseConfirmedHosts(row.confirmed_hosts) };
  }

  /**
   * The stamp a run of this trigger is held to and the connections it lists, read in one row so
   * the two cannot come from different stamps. Kept out of {@link TRIGGER_READ_COLS}: the list
   * names grants, and every route that hands out a trigger reads those columns.
   */
  getStampConnections(id: string): { confirmedAt: string | null; stampConnections: string | null } | undefined {
    const row = this.db.prepare('SELECT confirmed_at, stamp_connections FROM triggers WHERE id = ?').get(id) as
      { confirmed_at: string | null; stamp_connections: string | null } | undefined;
    return row === undefined ? undefined : { confirmedAt: row.confirmed_at, stampConnections: row.stamp_connections };
  }

  /**
   * Record that a request changed this trigger, and drop its stamp when that request
   * was not the owner's (PRD customer-granted-operator-access §3.12 point 3). Called
   * BEFORE the change it records: a crash between the two leaves a trigger that is
   * unstamped and unchanged — never one that is changed and still stamped. The engine's
   * own writes (status, next run, lease) do not come through here.
   *
   * A mandate's change is also kept as `mandate_editor[_id]`, the last mandate that changed
   * the trigger, which nothing but this method writes: the owner's stamp and the owner's own
   * edits leave it, so a plan a mandate shaped still names that mandate after the owner
   * renamed and stamped it. The id comes from the same principal as the tag, and
   * `mandate_edited_at` says when: the time a mandate's plan is compared against.
   *
   * A mandate's new mark also drops the owner's takeover of the old one (`covered_edited_*`), in
   * the same statement: the mark and its covered copy are compared whole, and a change by the same
   * mandate in the same second as the takeover would otherwise read as taken over.
   */
  markEditedBy(id: string, editor: RequestPrincipal, clearStamp: boolean): boolean {
    const editedBy = principalTag(editor);
    const mandate = editor.kind === 'mandate'
      ? `, mandate_editor = ?, mandate_editor_id = ?, mandate_edited_at = datetime('now'), ${CLEAR_EDITOR_COVER_SQL}`
      : '';
    const params: Array<string | null> = editor.kind === 'mandate' ? [editedBy, editedBy, editor.mandateId ?? null] : [editedBy];
    return this.db.prepare(
      clearStamp
        ? `UPDATE triggers SET edited_by = ?${mandate}, confirmed_at = NULL, confirmed_by = NULL, confirmed_hosts = NULL, consent_reminded_at = ${KEEP_MARKER_IF_UNSTAMPED_SQL.replace('?NEW', 'NULL')}, updated_at = datetime('now') WHERE id = ?`
        : `UPDATE triggers SET edited_by = ?${mandate}, updated_at = datetime('now') WHERE id = ?`,
    ).run(...params, id).changes > 0;
  }

  /**
   * The owner confirms the recipients of a trigger from before its creator was recorded
   * (`recipient-confirm.ts`): its creator becomes the owner, and nothing else changes. Read, checked
   * and written in one transaction, so a change between the check and the write cannot slip in:
   * the trigger must still be confirmable and its instruction must still be the one the owner was
   * shown (`expect`).
   */
  confirmOwnerCreator(id: string, expect: string): RecipientConfirmOutcome {
    return this.db.transaction((): RecipientConfirmOutcome => {
      const t = this.getById(id);
      if (t === undefined) return 'not_found';
      if (!recipientsConfirmable(t)) return 'not_confirmable';
      if (recipientConfirmDigest(t) !== expect) return 'changed';
      const changed = this.db.prepare(
        `UPDATE triggers SET created_by = ? WHERE id = ? AND COALESCE(created_by, '') = ''`,
      ).run(principalTag({ kind: 'owner' }), t.id).changes;
      return changed > 0 ? 'confirmed' : 'not_confirmable';
    })();
  }

  /**
   * A run's change of a trigger under the owner's principal (a trigger's or a workflow's run, any
   * session turn the owner did not write): `edited_by` takes the run's tag, so the trigger's
   * instruction no longer counts as the owner's (`ownerInstructionCounts`). The stamp stays: the
   * run acted for the owner, and the schedule keeps running as before.
   *
   * A trigger a mandate created or last changed keeps that mark: the hold that waits for the
   * owner's stamp reads `COALESCE(edited_by, created_by)`, and a run's tag in its place would
   * release it. Its instruction does not count as the owner's either way.
   */
  markEditedByRun(id: string, runTag: string): boolean {
    return this.db.prepare(
      `UPDATE triggers SET edited_by = ?, updated_at = datetime('now') WHERE id = ? AND COALESCE(edited_by, created_by, '') NOT LIKE ?`,
    ).run(runTag, id, MANDATE_TAG_LIKE).changes > 0;
  }

  /**
   * S3f write-cutover: partial field update DIRECTLY on engine.db, mirroring the
   * legacy `updateTrigger`. `title`/`description`/`status` map to columns;
   * `nextRunAt` → `next_run_at` (empty-string/null clears); `scheduleCron` →
   * `condition_json.$.schedule_cron` via `json_set` (empty-string/null clears to
   * JSON null, round-tripping to `undefined` on read). `assignee` has NO engine.db
   * column (const 'lynox') so it is not stored, but a lone assignee update still
   * counts as a touch so the `changes>0` return matches legacy. The optional
   * scope-guard is folded INTO the WHERE (atomic check-and-write, no TOCTOU window,
   * exactly as legacy). Returns false if nothing to set or no row matched.
   */
  updateFields(id: string, params: {
    title?: string | undefined;
    description?: string | undefined;
    status?: string | undefined;
    assignee?: string | undefined;
    nextRunAt?: string | null | undefined;
    scheduleCron?: string | null | undefined;
    /** Durable wait state (§0 E4a): the parked deadline. Empty-string/null clears
     *  it, mirroring `nextRunAt` — un-parking must be able to remove the deadline,
     *  not just move it, or a trigger that resumed early would still be swept. */
    waitingUntil?: string | null | undefined;
    /** The model tier the user chose for this trigger's runs; null clears the choice. */
    modelTier?: ModelTier | null | undefined;
    /** What the turn that edits the instruction had taken in (`describeTurnUntrusted`), or
     *  null/absent for a clean one. Read only with a title/description edit; it only ever adds. */
    editedUntrusted?: string | null | undefined;
    /** The chat the edit comes from (`content-chats.ts`). Recorded only with a title/description
     *  edit that changed the row, in the same transaction; absent for an edit no chat makes. */
    contentChat?: WritingChats;
    /** Who wrote the new title or description: `lynox` or the entering person's principal tag.
     *  Read only with a title/description edit, which always writes it. */
    textBy?: string | undefined;
    /** The grant id of the mandate in `textBy`; written with it, cleared when it names none. */
    textMandateId?: string | undefined;
  }, opts?: {
    scopeFilter?: Array<{ type: string; id: string }> | undefined;
    /** Only while this holder holds the trigger's run lease, checked in the same statement. */
    leaseHolder?: string | undefined;
  }): boolean {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (params.title !== undefined) { sets.push('title = ?'); values.push(params.title); }
    if (params.description !== undefined) { sets.push('description = ?'); values.push(params.description); }
    // Editing a trigger's INSTRUCTION (title/description) re-requires consent: an
    // edited instruction is a new instruction, so an injected edit can't repurpose
    // an already-confirmed `run_agent` trigger (mirrors update-workflow clearing the
    // workflow's confirmedAt on any step edit). For other effects it matters only on a
    // trigger a mandate last changed (the mandate gate in getDue). A schedule-only change doesn't alter WHAT runs,
    // so it does NOT clear consent. The watched ADDRESS would alter it — a watch run
    // builds its prompt from the page it fetches — but no path edits it: after creation
    // the only writer of `watch_config` is the run storing its own baseline (`last_hash`,
    // `last_summary`). A writer
    // that repoints a watch has to clear consent right here; `trigger-consent.test.ts`
    // pins the set of files that may name the setter, so a new one shows up red.
    if (params.title !== undefined || params.description !== undefined) {
      sets.push('confirmed_at = NULL', 'confirmed_by = NULL', 'confirmed_hosts = NULL', `consent_reminded_at = ${KEEP_MARKER_IF_UNSTAMPED_SQL.replace('?NEW', 'NULL')}`);
      // An instruction rewritten in a turn that had read outside content carries that mark, as
      // one created there does (task_create). Add-only: a clean edit leaves a mark standing, or
      // creating clean and editing later would shed it. The clean cause written out counts as a
      // clean edit, never as a value that replaces a mark.
      sets.push("created_untrusted = COALESCE(NULLIF(?, 'none'), created_untrusted)");
      values.push(params.editedUntrusted ?? null);
      // The new text has a new writer. One a caller does not name is unknown, and the writer of
      // the text it replaced would be a wrong answer, so it is cleared rather than kept. A write of
      // the same words counts as a new text too, on purpose: it moves the writer as it already
      // takes the stamp off (above), since nothing here tells a rewrite from a repeat.
      sets.push('text_by = ?', 'text_by_mandate_id = ?');
      values.push(params.textBy ?? null, isMandateTag(params.textBy) ? (params.textMandateId ?? null) : null);
    }
    if (params.status !== undefined) {
      sets.push('status = ?');
      values.push(params.status);
    }
    if (params.nextRunAt !== undefined) { sets.push('next_run_at = ?'); values.push(params.nextRunAt || null); }
    // `waiting_until` is assigned AT MOST ONCE, and that is not tidiness.
    //
    // A status write that is not `waiting` ENDS a wait as far as this row is
    // concerned, so the deadline has to go with it: `complete()`, `reopen()` and
    // `update()` write a status unconditionally and have no way to pass a
    // deadline, and without this they leave `waiting_until` set on a row that is
    // no longer parked. Nothing sweeps such a row — the sweep keys on the status —
    // so it is inert rather than dangerous, but the two columns disagree and
    // anything later keying on the deadline alone would read it as parked.
    //
    // An earlier version expressed that as a SECOND `waiting_until = NULL` in the
    // status branch, which produced `SET waiting_until = NULL, waiting_until = ?`
    // whenever a caller supplied both. SQLite applies the textually LAST clause,
    // so the clear lost — measured, not assumed. No caller combines them today, so
    // the invariant held by coincidence rather than by construction, which is the
    // kind of thing that stops being true when someone adds a caller.
    //
    // Which one wins when both are given: the clear. A deadline asked for
    // alongside a terminal status is a contradiction, and the safe reading of a
    // contradiction is the one that cannot leave a row looking parked.
    const clearsWait = params.status !== undefined && params.status !== WAITING;
    if (clearsWait || params.waitingUntil !== undefined) {
      sets.push('waiting_until = ?');
      values.push(clearsWait ? null : (params.waitingUntil || null));
    }
    if (params.scheduleCron !== undefined) {
      sets.push("condition_json = json_set(condition_json, '$.schedule_cron', ?)");
      values.push(params.scheduleCron || null);
    }
    // The tier changes which model runs the instruction and what a run costs, not what
    // it is told to do, so like a schedule change it leaves consent as it was. A
    // mandate's change is marked by the request route, as every mandate edit is.
    if (params.modelTier !== undefined) { sets.push('model_tier = ?'); values.push(params.modelTier); }
    // `assignee` has no engine.db column (const 'lynox' for every trigger) — a
    // legacy assignee update was a no-op-in-effect. Count it as a touch so the
    // changes>0 return still matches legacy when it is the only field.
    if (sets.length === 0 && params.assignee === undefined) return false;
    sets.push("updated_at = datetime('now')");
    const where: string[] = ['id = ?'];
    values.push(id);
    const scopes = opts?.scopeFilter;
    if (scopes && scopes.length > 0) {
      where.push(`(${scopes.map(() => '(scope_type = ? AND scope_id = ?)').join(' OR ')})`);
      for (const s of scopes) { values.push(s.type, s.id); }
    }
    if (opts?.leaseHolder !== undefined) {
      where.push('lease_holder = ?');
      values.push(opts.leaseHolder);
    }
    const writesWords = params.title !== undefined || params.description !== undefined;
    return this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE triggers SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`).run(...values).changes > 0;
      if (changed && writesWords) recordContentChat(this.db, 'trigger', id, params.contentChat);
      return changed;
    })();
  }

  /** S3f write-cutover: record a run result DIRECTLY on engine.db, mirroring the
   *  legacy `updateTriggerRunResult`. `nextRunAt` undefined leaves it unchanged;
   *  null clears it (a one-shot reaching a terminal state). Exact-id. */
  updateRunResult(id: string, update: {
    lastRunAt: string;
    lastRunResult: string;
    lastRunStatus: string;
    /** The cause of a failed run or one that never started (`RunCause`, as JSON), or null: written on every run end. */
    lastRunCause: string | null;
    /** The run's member-connection lines; none clears the last run's. */
    lastRunMemberNotes?: readonly string[] | undefined;
    /** The run's refused steps as its result holds them, stored with the lines; none clears the last run's. */
    lastRunRefused?: RunRefusedLines | undefined;
    /** Whose workflow the run ran, the owner's included (`RecordedRunOf`); none: it ran none. */
    lastRunOf?: RecordedRunOf | undefined;
    /** `last_run_id`, ONE meaning: the `pipeline_runs` id of a `run_workflow` trigger's run, the id
     *  `diagnose_workflow_run` reads. Never a `runs` id: a `run_agent` or watch run, and a run
     *  refused before it started, record none, which clears the last one. */
    lastRunId?: string | undefined;
    /** `last_agent_run_id`: the run history id (`runs.id`) of the model run a `run_agent` or watch
     *  trigger's run was. None (a workflow run, a run that never reached its model) clears it. */
    lastAgentRunId?: string | undefined;
    nextRunAt?: string | null | undefined;
    retryCount?: number | undefined;
  }): void {
    const notes = update.lastRunMemberNotes ?? [];
    const sets: string[] = ['last_run_at = ?', 'last_run_result = ?', 'last_run_status = ?', 'last_run_cause = ?', 'last_run_member_notes = ?', 'last_run_id = ?', 'last_agent_run_id = ?'];
    const values: unknown[] = [update.lastRunAt, update.lastRunResult, update.lastRunStatus, update.lastRunCause, memberNotesColumn(notes, update.lastRunRefused, update.lastRunOf), update.lastRunId ?? null, update.lastAgentRunId ?? null];
    if (update.nextRunAt !== undefined) { sets.push('next_run_at = ?'); values.push(update.nextRunAt); }
    if (update.retryCount !== undefined) { sets.push('retry_count = ?'); values.push(update.retryCount); }
    sets.push("updated_at = datetime('now')");
    values.push(id);
    this.db.prepare(`UPDATE triggers SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  /** S3f write-cutover: update a watch trigger's config DIRECTLY on engine.db
   *  (stored as `condition_json.$.watch_config`), mirroring the legacy
   *  `updateTriggerWatchConfig`. Exact-id. */
  updateWatchConfig(id: string, watchConfig: string, read?: string | null): void {
    // With `read`, the settings the run read (null: none): written only while the stored settings
    // are still exactly those. A run that read its settings before they changed (a store erasure
    // takes the shop out of them) does not write them back; a paused watch run by hand, whose
    // settings did not change, keeps its baseline. Without it, as before.
    if (read === undefined) {
      this.db.prepare(
        "UPDATE triggers SET condition_json = json_set(condition_json, '$.watch_config', ?), updated_at = datetime('now') WHERE id = ?",
      ).run(watchConfig, id);
      return;
    }
    this.db.prepare(
      `UPDATE triggers SET condition_json = json_set(condition_json, '$.watch_config', ?), updated_at = datetime('now')
       WHERE id = ? AND CASE WHEN json_valid(condition_json) THEN json_extract(condition_json, '$.watch_config') END IS ?`,
    ).run(watchConfig, id, read);
  }

  /** Read a single trigger by exact id (test-only helper). */
  get(id: string): StoredTrigger | undefined {
    const row = this.db.prepare(
      `SELECT id, title, description, source, effect, condition_json, target_workflow_id,
              params_json, status, enabled, next_run_at, last_run_at,
              last_run_result, last_run_status, retry_count, created_at, confirmed_at
       FROM triggers WHERE id = ?`,
    ).get(id) as TriggerDbRow | undefined;
    if (!row) return undefined;
    return this._map(row);
  }

  /** List triggers, most-recently-touched first (test-only in S3b). An
   *  `updated_at` index rides the S3d read-cutover, same follow-up as the S3a
   *  `idx_workflows_updated_at`. */
  list(limit = 100): StoredTrigger[] {
    const rows = this.db.prepare(
      `SELECT id, title, description, source, effect, condition_json, target_workflow_id,
              params_json, status, enabled, next_run_at, last_run_at,
              last_run_result, last_run_status, retry_count, created_at, confirmed_at
       FROM triggers ORDER BY updated_at DESC LIMIT ?`,
    ).all(limit) as TriggerDbRow[];
    return rows.map(r => this._map(r));
  }

  /**
   * S3e read-cutover (MONEY-PATH): triggers due to fire, as legacy
   * {@link TriggerRecord}s. SQL is the predicate of the legacy
   * `getDueTriggers` — `next_run_at <= now AND enabled != 0 AND status !=
   * 'completed' AND (status != 'failed' OR schedule_cron present)` — with the
   * engine's two later words left out as well: `waiting` (the WAIT GATE below) and
   * `stopped` ({@link STOPPED}, ended like `completed`), and
   * `schedule_cron` read out of `condition_json` via `json_extract`. The
   * `idx_triggers_enabled(enabled, next_run_at)` index supports it. `now` is a
   * param (default `new Date().toISOString()`, matching legacy) purely for test
   * determinism.
   *
   * CONSENT GATE (triggers-consent, engine.db v6): an unconfirmed `run_agent`
   * trigger is NOT due — `NOT (effect = 'run_agent' AND COALESCE(confirmed_at, '') = '')`.
   * An empty stamp counts as none, as it does in JS (`!confirmed_at`, e.g.
   * `mandateNeedsOwnerStamp`): the two sides must agree, and they agree on the closed side.
   * This is the PRIMARY enforcement of the human first-run-confirm on autonomous
   * agent triggers (the injection-amplification hole): an agent-created
   * `run_agent` trigger (which lands `confirmed_at = NULL`, fail-closed) is simply
   * never selected until a human confirms it — so `next_run_at` is preserved (no
   * disable / no run-result mangling) and confirming makes it due in place. The
   * WorkerLoop dispatch adds a defense-in-depth backstop. Held back this quietly, the
   * trigger would never be mentioned again; {@link getAwaitingConsentUnreminded} is the
   * other half, which the tick uses to tell the owner once that it came due. `run_workflow` keeps its
   * own {@link PlannedPipeline.confirmedAt} gate (in executePipeline);
   * `backup`/`notify` are deterministic → never gated here.
   *
   * WAIT GATE (durable wait state, §0 T3/A3): a PARKED trigger is not due. Its
   * `next_run_at` still points at the run that parked it, so without this clause
   * every tick would re-fire a trigger that is waiting for an answer — the
   * repeated-LLM-output failure. Added to the existing DENYLIST rather than
   * rewriting it as an allowlist: the `status != 'failed' OR schedule_cron` term
   * above is what keeps a failed cron trigger auto-recovering, and an allowlist of
   * the statuses we happen to remember would drop it (task-manager.test.ts covers
   * exactly that row). Bound as a parameter off {@link WAITING}, not written as a
   * SQL literal, so the query and the type cannot drift apart.
   *
   * MANDATE GATE (engine.db v20; PRD customer-granted-operator-access §3.12, §3.13): a
   * trigger that a mandate created or last changed is not due until the OWNER stamped
   * it — for EVERY effect, not only `run_agent`. A `run_workflow` schedule otherwise runs
   * on the stamp of the workflow it names, so a mandate could put an owner-stamped
   * workflow on its own cron with its own parameters and it would run unattended. The
   * owner's own triggers are unaffected: their creator and editor are `owner` or NULL.
   * What counts is the LAST party that changed the trigger or took it over: `edited_by`
   * when set, the creator otherwise. An owner's stamp takes the trigger over
   * ({@link setConfirmedAt} writes the stamper into `edited_by`), so once stamped, a later
   * change that clears the stamp without a mandate behind it (an owner's rename) does not
   * hold the schedule again — which it would if the creator counted forever.
   * The COALESCE is load-bearing: a NULL tag would make the LIKE NULL, the NOT of it NULL,
   * and the WHERE would then drop every untagged trigger — every trigger from before v20.
   * A denylist term like the two around it. The `mandate:` prefix is the tag form of
   * request-principal.ts and is bound as a parameter so the two cannot drift apart.
   *
   * LEASE GATE (engine.db v16): a trigger whose run holds a live lease is not due, in
   * this process or any other on the same file. A lapsed lease is due again, so the
   * caller's {@link claimLease} can find it and decide what the dead run means. Also
   * a denylist term, for the same reason as the wait gate.
   */
  getDue(now: string = new Date().toISOString()): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS}
       FROM triggers
       WHERE ${ARMED_SQL}
         AND next_run_at <= ?
         AND (lease_until IS NULL OR lease_until <= ?)
       ORDER BY next_run_at ASC`,
    ).all(WAITING, STOPPED, MANDATE_TAG_LIKE, now, now) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /**
   * Whether this trigger will still fire: {@link getDue} selects it once due and free
   * ({@link ARMED_SQL}), or a run of it holds a live lease now and so has not recorded its
   * result yet — what that run records decides whether it fires again. False for a trigger
   * that is gone. Not "due now": a trigger re-armed for later is live.
   */
  isLive(id: string, now: string = new Date().toISOString()): boolean {
    return this.db.prepare(
      `SELECT 1 FROM triggers WHERE id = ? AND ((${ARMED_SQL}) OR (lease_until IS NOT NULL AND lease_until > ?))`,
    ).get(id, WAITING, STOPPED, MANDATE_TAG_LIKE, now) !== undefined;
  }

  /**
   * The `webhook` trigger whose route token hashes to `routeTokenHash`, if it accepts a
   * delivery now ({@link ACCEPTS_SQL}): switched on, not stopped, completed or waiting, and not
   * a mandate's or an agent's trigger the owner has not confirmed. An exact match on the hash,
   * never a prefix. `undefined` for anything else, so every refusal looks alike to the caller.
   */
  findWebhookReceiver(routeTokenHash: string): WebhookReceiverRow | undefined {
    const row = this.db.prepare(
      `SELECT id, condition_json, source_connection_id FROM triggers
       WHERE route_token_hash = ? AND source = 'webhook' AND effect = 'run_workflow' AND ${ACCEPTS_SQL}`,
    ).get(routeTokenHash, WAITING, STOPPED, MANDATE_TAG_LIKE) as
      { id: string; condition_json: string; source_connection_id: string | null } | undefined;
    return row === undefined
      ? undefined
      : { id: row.id, conditionJson: row.condition_json, sourceConnectionId: row.source_connection_id };
  }

  /**
   * The `webhook` trigger `id`, if it accepts an event now — the receiver's test
   * ({@link findWebhookReceiver}) by id, which the drain repeats before it runs an event the
   * receiver recorded: the trigger may have been switched off, stopped or changed since.
   */
  findAcceptingWebhook(id: string): WebhookReceiverRow | undefined {
    const row = this.db.prepare(
      `SELECT id, condition_json, source_connection_id FROM triggers
       WHERE id = ? AND source = 'webhook' AND effect = 'run_workflow' AND ${ACCEPTS_SQL}`,
    ).get(id, WAITING, STOPPED, MANDATE_TAG_LIKE) as
      { id: string; condition_json: string; source_connection_id: string | null } | undefined;
    return row === undefined
      ? undefined
      : { id: row.id, conditionJson: row.condition_json, sourceConnectionId: row.source_connection_id };
  }

  /**
   * The `run_agent` triggers {@link getDue} holds back for consent and whose owner has not
   * been told yet — the input of the worker loop's reminder.
   *
   * The same predicate as `getDue` with its consent clause turned round: a trigger listed
   * here is one that would be running now if a human had confirmed it. The denylist terms
   * around it stay, so a paused, completed, stopped, parked or leased trigger is not "due" here
   * either. A trigger a mandate wrote is listed too when it is an unconfirmed `run_agent`;
   * the owner is the one who can stamp it, so telling the owner is right for both reasons
   * it waits.
   */
  getAwaitingConsentUnreminded(now: string = new Date().toISOString()): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS}
       FROM triggers
       WHERE next_run_at IS NOT NULL
         AND next_run_at <= ?
         AND ${UNHELD_SQL}
         AND effect = 'run_agent' AND COALESCE(confirmed_at, '') = ''
         AND consent_reminded_at IS NULL
         AND (lease_until IS NULL OR lease_until <= ?)
       ORDER BY next_run_at ASC`,
    ).all(now, WAITING, STOPPED, now) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /**
   * Mark that an escalation of this trigger has started: `last_escalation_at` becomes the
   * start, the outcome `unconfirmed` until the channels answer. Written BEFORE the wakeup is
   * sent, so a newer escalation that never gets an answer (a stalled push endpoint, a throw
   * before the send) cannot leave the previous outcome on screen as if it were current.
   * The case shows the latest escalation, the way `last_run_status` shows the latest run.
   *
   * A fresh start always lands: it is the newest escalation by construction, and making it
   * compare against the stored value would let a stored instant from a clock that was ahead
   * (before an NTP step, across a restart) refuse every new start until wall time catches up.
   * `onlyIfLater` is for a start RETRIED after its first write failed — by then a newer
   * escalation may have begun, and the retry must not take the record back to the older one.
   * `at` is an ISO-8601 instant from `toISOString`, which compares correctly as text.
   * False when the trigger is gone, or (`onlyIfLater`) when the recorded start is not older.
   */
  startEscalation(id: string, at: string = new Date().toISOString(), onlyIfLater = false, chat?: DeliveryDetail['chat']): boolean {
    // A new start forgets the previous escalation's case and chat; a question's chat is known
    // now, an alert's only once it is written (`recordEscalationOutcome`).
    const set = "last_escalation_at = ?, last_escalation_outcome = 'unconfirmed', last_escalation_case = NULL, last_escalation_thread_id = ?, last_escalation_chat_kind = ?";
    const threadId = chat?.threadId ?? null;
    const kind = chat?.kind ?? null;
    if (onlyIfLater) {
      return this.db.prepare(
        `UPDATE triggers SET ${set} WHERE id = ? AND (last_escalation_at IS NULL OR last_escalation_at < ?)`,
      ).run(at, threadId, kind, id, at).changes > 0;
    }
    return this.db.prepare(
      `UPDATE triggers SET ${set} WHERE id = ?`,
    ).run(at, threadId, kind, id).changes > 0;
  }

  /**
   * Record the answer for the escalation that started at `startedAt`. Conditional on that
   * start still being the latest, so an older escalation whose channels answer late cannot
   * overwrite a newer one. Both columns survive later edits of the trigger (the upsert leaves
   * them alone), because the record is about its last escalation, not its current shape.
   * False when the trigger is gone or a newer escalation has started.
   */
  recordEscalationOutcome(id: string, outcome: DeliverySummary, startedAt: string, detail?: DeliveryDetail): boolean {
    // The case belongs to `not_delivered` only. A chat named here (an alert's) replaces the one
    // the start wrote; none keeps it.
    const escalationCase = outcome === 'not_delivered' ? detail?.case ?? null : null;
    return this.db.prepare(
      `UPDATE triggers SET last_escalation_outcome = ?, last_escalation_case = ?,
         last_escalation_thread_id = COALESCE(?, last_escalation_thread_id),
         last_escalation_chat_kind = COALESCE(?, last_escalation_chat_kind)
       WHERE id = ? AND last_escalation_at = ?`,
    ).run(outcome, escalationCase, detail?.chat?.threadId ?? null, detail?.chat?.kind ?? null, id, startedAt).changes > 0;
  }

  /**
   * Claim the reminder for one trigger. True for exactly one caller per unconfirmed phase —
   * the stretch in which a trigger stays unstamped; edits inside it do not start a new one,
   * so rewriting a waiting trigger cannot make it announce itself again. The write is conditional on the marker still being empty and the trigger still being
   * unconfirmed, so two processes on the same file cannot both send it, and a trigger that
   * was confirmed in the meantime is not reminded about.
   */
  markConsentReminded(id: string, at: string = new Date().toISOString()): boolean {
    return this.db.prepare(
      "UPDATE triggers SET consent_reminded_at = ? WHERE id = ? AND consent_reminded_at IS NULL AND COALESCE(confirmed_at, '') = ''",
    ).run(at, id).changes > 0;
  }

  /**
   * End a wait exactly once — the only CONDITIONAL way out of `waiting`, and the
   * reason A6 needs no check in front of it.
   *
   * ⚠ Not the only way out, and an earlier version of this comment claimed it was.
   * `TaskManager.complete()` and `.update()` write a status unconditionally
   * through {@link updateFields}, which gates on nothing — so a human marking a
   * parked trigger `completed` takes it out of `waiting` without coming through
   * here. That path predates this wave (it could always end a RUNNING trigger the
   * same way) and it is left alone; what this wave adds is the deadline, and
   * `updateFields` now clears that alongside any non-`waiting` status so the two
   * columns cannot disagree. What such a bypass does NOT do is settle the pending
   * prompt — the run stays blocked until its own wait resolves.
   *
   * The `status = 'waiting'` in the WHERE is the whole mechanism. Two callers
   * race by construction: the run's own `finally`, which un-parks when its wait
   * settles, and the expiry sweep, which ends a trigger a dead process left
   * parked. Both may fire for the same row; the second one to arrive matches no
   * row and reports false. A read-then-write would have a window between the two
   * halves, and the two callers do not share a transaction — they may not even
   * share a process.
   *
   * `waiting_until` is cleared in the same statement rather than left behind: a
   * deadline outliving its status would make the row look parked to anything
   * that keys on the column alone.
   *
   * The target status excludes `waiting` at the type level, because "ending" a
   * wait into another wait is not a thing this method can mean.
   */
  endWait(id: string, to: Exclude<TriggerStatus, 'waiting'>): boolean {
    return this.db.prepare(
      "UPDATE triggers SET status = ?, waiting_until = NULL, updated_at = datetime('now') WHERE id = ? AND status = ?",
    ).run(to, id, WAITING).changes > 0;
  }

  /**
   * Take the run lease of a trigger before running it — the persistent half of the
   * double-start guard (the WorkerLoop's `activeTasks` map is the in-process half and
   * dies with the process). One immediate transaction, so two engine processes on the
   * same file cannot both win.
   *
   * `held`: a live lease belongs to someone else; do not run. `claimed`: nobody holds it,
   * or a lapsed lease belongs to a run whose occurrence is no longer the due one: a sweep
   * recorded it, or an answer re-armed its trigger (which runs the same question again,
   * by design of the durable wait), or the lost run was a manual one started before its
   * trigger's scheduled time — that scheduled occurrence then runs, and the lost manual
   * run is not reported; for a one-shot, that scheduled run repeats what the lost manual
   * run had already done (a manual run that finished would have completed the trigger).
   * `interrupted`: a lapsed
   * lease whose run never recorded a result — the occurrence it ran is still the due one,
   * so its holder died (or stopped renewing for longer than the lease) mid-run. The lease
   * is taken in every case but `held`; what an interrupted run means is the caller's call.
   */
  claimLease(id: string, holder: string, until: string, now: string): 'claimed' | 'interrupted' | 'held' | 'not_found' {
    return this.db.transaction((): 'claimed' | 'interrupted' | 'held' | 'not_found' => {
      const row = this.db.prepare('SELECT lease_holder, lease_until, lease_since, next_run_at FROM triggers WHERE id = ?')
        .get(id) as { lease_holder: string | null; lease_until: string | null; lease_since: string | null; next_run_at: string | null } | undefined;
      if (!row) return 'not_found';
      if (row.lease_until !== null && row.lease_until > now) return 'held';
      this.db.prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?').run(holder, until, now, id);
      const unsettled = row.lease_holder !== null && row.lease_since !== null
        && row.next_run_at !== null && row.next_run_at <= row.lease_since;
      return unsettled ? 'interrupted' : 'claimed';
    }).immediate();
  }

  /** When the current lease runs out, or null when nobody holds one. A live holder renews it
   *  every heartbeat, so this is the earliest a run can be started again, never a promise. */
  leaseUntil(id: string): string | null {
    const row = this.db.prepare('SELECT lease_until FROM triggers WHERE id = ?').get(id) as { lease_until: string | null } | undefined;
    return row?.lease_until ?? null;
  }

  /** Who holds the current lease and until when; null when the trigger is gone. */
  leaseOf(id: string): { holder: string | null; until: string | null } | null {
    const row = this.db.prepare('SELECT lease_holder, lease_until FROM triggers WHERE id = ?').get(id) as { lease_holder: string | null; lease_until: string | null } | undefined;
    return row ? { holder: row.lease_holder, until: row.lease_until } : null;
  }

  /** Extend a lease this holder still has. False when it was taken over meanwhile. */
  renewLease(id: string, holder: string, until: string): boolean {
    return this.db.prepare('UPDATE triggers SET lease_until = ? WHERE id = ? AND lease_holder = ?')
      .run(until, id, holder).changes > 0;
  }

  /**
   * Run `fn` only while `holder` holds the trigger's run lease, in one immediate transaction with
   * the check, so no other process can take the lease over in between. For a run's booking at its
   * end: a holder another process took the lease from books nothing.
   */
  underLease<T>(id: string, holder: string, fn: () => T): { held: true; value: T } | { held: false } {
    return this.db.transaction((): { held: true; value: T } | { held: false } => {
      const held = this.db.prepare('SELECT 1 FROM triggers WHERE id = ? AND lease_holder = ?').get(id, holder) !== undefined;
      return held ? { held: true, value: fn() } : { held: false };
    }).immediate();
  }

  /**
   * Whether a store connection's erasure overlapped a run that started at `since` (an ISO time
   * from the clock the erasure writes its own with): one is going on now, one ended failed and
   * was never released, or one was marked or released since the run started. Such a run may have
   * read the shop before the erasure cleared what engine.db says about it, and what it writes at
   * its end can say it again. A failed one counts however long ago it failed and at whichever
   * step: the row says neither when it failed nor whether a run read the shop before a step it
   * got past, so a run that overlapped it cannot be told from one that started later. That fails
   * closed while the erasure is not released. The record of a profile that could not be read
   * never marked anything and erased nothing, so it does not count. Without the erasure table (an
   * engine.db that never had one) nothing overlapped.
   */
  erasureOverlaps(since: string): boolean {
    const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'containment_erasures'").get();
    if (table === undefined) return false;
    return this.db.prepare(
      `SELECT 1 FROM containment_erasures
        WHERE (state = 'running' OR (state = 'failed' AND released_at IS NULL) OR marked_at > ? OR released_at > ?)
        AND NOT (state = 'failed' AND failed_step IS 'profile_unreadable') LIMIT 1`,
    ).get(since, since) !== undefined;
  }

  /**
   * {@link erasureOverlaps} for the run that holds the trigger's lease now, from the time it took
   * the lease (`lease_since`, which {@link claimLease} writes with the clock the worker runs on),
   * which is before the run reads anything. No lease, no run: nothing overlapped.
   */
  erasureOverlapsRun(id: string): boolean {
    const row = this.db.prepare('SELECT lease_since FROM triggers WHERE id = ?').get(id) as { lease_since: string | null } | undefined;
    return row !== undefined && row.lease_since !== null && this.erasureOverlaps(row.lease_since);
  }

  /**
   * Whether a notice of lynox's own about trigger `id` names the plan by a neutral name: while a
   * store erasure is not released, the plan's title can still name the shop (the erasure rewrites
   * kept plans' titles before it releases), and a run that overlapped one read its title before
   * that. Instance-wide, like {@link erasureOverlaps}: what a title names is not known once the
   * erasure has cleared its records. The record of a profile that could not be read does not count.
   */
  erasureWithholdsName(id: string): boolean {
    const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'containment_erasures'").get();
    if (table === undefined) return false;
    const unreleased = this.db.prepare(
      `SELECT 1 FROM containment_erasures WHERE released_at IS NULL
        AND NOT (state = 'failed' AND failed_step IS 'profile_unreadable') LIMIT 1`,
    ).get() !== undefined;
    return unreleased || this.erasureOverlapsRun(id);
  }

  /**
   * Run `fn` with {@link erasureOverlapsRun} for `id`, in one immediate transaction with the
   * check: an erasure another process marks while `fn` writes waits for the write, and then clears
   * what it wrote.
   */
  underRunErasureFence<T>(id: string, fn: (overlapped: boolean) => T): T {
    return this.db.transaction((): T => fn(this.erasureOverlapsRun(id))).immediate();
  }

  /** Drop the lease once the run has recorded its result. A lease another holder took is left alone. */
  releaseLease(id: string, holder: string): void {
    this.db.prepare('UPDATE triggers SET lease_holder = NULL, lease_until = NULL, lease_since = NULL WHERE id = ? AND lease_holder = ?')
      .run(id, holder);
  }

  /** Whether the trigger is parked under the lease of the run that asked, live or lapsed ({@link HELD_BY_ASKING_RUN_SQL}). */
  heldByAskingRun(id: string): boolean {
    return this.db.prepare(`SELECT 1 FROM triggers WHERE id = ? AND ${HELD_BY_ASKING_RUN_SQL}`).get(id, WAITING) !== undefined;
  }

  /** Whether the trigger is parked under a lease of the run that asked that still lives at `now` ({@link ASKING_RUN_LEASE_LIVES_SQL}). */
  askingRunLeaseLives(id: string, now: string = new Date().toISOString()): boolean {
    return this.db.prepare(`SELECT 1 FROM triggers WHERE id = ? AND ${ASKING_RUN_LEASE_LIVES_SQL}`).get(id, WAITING, now) !== undefined;
  }

  /** Every parked trigger whose asking run's lease ran out unrecorded by `now` ({@link LOST_WAIT_SQL}). */
  getLostWaiting(now: string = new Date().toISOString()): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS} FROM triggers WHERE ${LOST_WAIT_SQL} ORDER BY lease_until ASC`,
    ).all(WAITING, now, MANDATE_TAG_LIKE) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /** Whether one trigger is such a lost wait now ({@link getLostWaiting}). */
  isLostWait(id: string, now: string = new Date().toISOString()): boolean {
    return this.db.prepare(`SELECT 1 FROM triggers WHERE id = ? AND ${LOST_WAIT_SQL}`).get(id, WAITING, now, MANDATE_TAG_LIKE) !== undefined;
  }

  /**
   * Settle a lost wait ({@link getLostWaiting}) in one immediate transaction, without taking the
   * lease: the conditions are read again inside it, and when one no longer holds (another process
   * settled it, or the holder renewed) nothing is written. Otherwise, in this order: the lost
   * run's start and the row's next run are read before any write, the wait ends `open`, `book`
   * records the run's end with them, and the lease is cleared. A throw anywhere rolls all of it
   * back, so the row stays as it was and is found again. `book` must write engine.db only.
   */
  settleLostWait<T>(id: string, now: string, book: (lost: LostWait) => T): { settled: true; value: T } | { settled: false } {
    return this.db.transaction((): { settled: true; value: T } | { settled: false } => {
      const row = this.db.prepare(`SELECT lease_since, next_run_at FROM triggers WHERE id = ? AND ${LOST_WAIT_SQL}`)
        .get(id, WAITING, now, MANDATE_TAG_LIKE) as { lease_since: string | null; next_run_at: string | null } | undefined;
      if (row === undefined || row.lease_since === null) return { settled: false };
      const lost: LostWait = { leaseSince: row.lease_since, nextRunAt: row.next_run_at };
      if (!this.endWait(id, 'open')) return { settled: false };
      const value = book(lost);
      this.db.prepare('UPDATE triggers SET lease_holder = NULL, lease_until = NULL, lease_since = NULL WHERE id = ?').run(id);
      return { settled: true, value };
    }).immediate();
  }

  /**
   * Every PARKED trigger, regardless of deadline (§0 A10). The expiry sweep asks
   * "whose wait ran out"; this asks "who is waiting at all", because an ANSWER
   * can end a wait long before its deadline and the tick has to notice.
   *
   * Bounded by the number of simultaneously unanswered questions, which is what
   * makes a per-row prompt lookup by the caller affordable — the two tables are
   * in different SQLite files, so there is no join to do it in one query.
   */
  getWaiting(): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS} FROM triggers WHERE status = ? ORDER BY updated_at ASC`,
    ).all(WAITING) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /**
   * The other half of the partition {@link getDue} opens (§0 E5/A12): every PARKED
   * trigger whose wait has run out. After the wait gate above, `getDue` is blind to
   * a waiting trigger — so without this query no loop in the engine would ever see
   * one again and a parked trigger would wait forever. The caller is the WorkerLoop
   * tick, as a second query beside `getDueTriggers`.
   *
   * Deliberately NOT gated on `enabled` or on the `run_agent` consent gate, unlike
   * `getDue`. Both of those decide whether a trigger may START a run; this one only
   * decides whether a wait that already started may END. A trigger disabled (or
   * un-confirmed) while parked would otherwise stay `waiting` with no path out.
   *
   * ⚠ THAT IS ONLY SAFE WHILE THE CALLER ENDS A WAIT AND DOES NOT START A RUN. The
   * consent gate on `getDue` is the primary enforcement of the human first-run
   * confirm for `run_agent` — the injection-amplification hole. A caller that
   * dispatched off THIS query would route around it. The sweep's job is the
   * terminal write; anything that makes a trigger due again belongs on the path
   * that goes back through `getDue`, gate included.
   *
   * `waiting_until IS NOT NULL` is redundant against `<= ?` in SQLite (NULL never
   * compares true) and is kept as an explicit statement of the invariant: a row in
   * `waiting` without a deadline is a bug, and this query must not silently treat
   * it as expired.
   */
  getExpiredWaiting(now: string = new Date().toISOString()): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS}
       FROM triggers
       WHERE status = ?
         AND waiting_until IS NOT NULL
         AND waiting_until <= ?
       ORDER BY waiting_until ASC`,
    ).all(WAITING, now) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /**
   * S3e read-cutover: a single trigger by id (prefix-matched, escaped), as a
   * legacy {@link TriggerRecord}. Optional `scopeFilter` mirrors the legacy
   * `getTrigger` OR-of-scope-pairs guard. A miss returns undefined (degrades to
   * not-found — never a wrong row).
   */
  getById(id: string, opts?: { scopeFilter?: Array<{ type: string; id: string }> | undefined }): TriggerRecord | undefined {
    if (id === '') return undefined;
    const params: unknown[] = [id, likePrefix(id)];
    let scopeClause = '';
    const scopes = opts?.scopeFilter;
    if (scopes && scopes.length > 0) {
      scopeClause = ` AND (${scopes.map(() => '(scope_type = ? AND scope_id = ?)').join(' OR ')})`;
      for (const s of scopes) { params.push(s.type, s.id); }
    }
    // The exact row first: a longer id that starts with this one must not stand in for it.
    // An exact-id write (the schedule delete) checks the row this returns.
    const row = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS} FROM triggers WHERE (id = ? OR id LIKE ? ESCAPE '\\')${scopeClause} ORDER BY id = ? DESC LIMIT 1`,
    ).get(...params, id) as TriggerFullDbRow | undefined;
    return row ? triggerDbRowToRecord(row) : undefined;
  }

  /**
   * Whether a short id names more than one trigger: no row has it exactly, and at least two
   * start with it. `getById` answers such an id with whichever row SQLite returns first,
   * which is fine for a read and wrong for an action — a caller acting on it may act on a
   * task they did not mean. Same rule as `_resolveTargetWorkflowId`: exact wins, a prefix
   * only when it is unique.
   */
  isAmbiguousId(id: string): boolean {
    if (id === '') return false;
    if (this.db.prepare('SELECT 1 FROM triggers WHERE id = ? LIMIT 1').get(id) !== undefined) return false;
    const hits = this.db.prepare("SELECT id FROM triggers WHERE id LIKE ? ESCAPE '\\' LIMIT 2").all(likePrefix(id));
    return hits.length > 1;
  }

  /**
   * Filtered trigger list. Truthy-gated `scope_type`/`scope_id`/`status`/`taskType`
   * clauses, `ORDER BY next_run_at ASC NULLS LAST, created_at DESC`, `limit` default
   * 100. Post S3-behaviour-a the legacy conflated `task_type` no longer exists as a
   * column, so the `taskType` filter matches EITHER clean axis — a source value
   * (cron|watch|manual) OR an effect value (run_workflow|run_agent|backup|notify) —
   * so a caller can filter by whichever axis its value belongs to. (A stale legacy
   * value like 'pipeline'/'scheduled'/'reminder' matches neither, which is correct —
   * those values were split away.)
   */
  listFiltered(opts?: {
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    status?: string | undefined;
    taskType?: string | undefined;
    /** Only paused plans (`plan-pause.ts`); none while the pause is switched off. */
    paused?: boolean | undefined;
    limit?: number | undefined;
  }): TriggerRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.scopeType) { clauses.push('scope_type = ?'); params.push(opts.scopeType); }
    if (opts?.scopeId) { clauses.push('scope_id = ?'); params.push(opts.scopeId); }
    if (opts?.status) { clauses.push('status = ?'); params.push(opts.status); }
    if (opts?.taskType) { clauses.push('(source = ? OR effect = ?)'); params.push(opts.taskType, opts.taskType); }
    // In SQL, before the limit: filtered afterwards, a paused plan past the first rows would be missing.
    if (opts?.paused) clauses.push(`paused_at IS NOT NULL AND ${PLAN_PAUSE_SQL_FN}() = 1`);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(opts?.limit ?? 100);
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS} FROM triggers ${where}
       ORDER BY next_run_at ASC NULLS LAST, created_at DESC LIMIT ?`,
    ).all(...params) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /**
   * How many plans wait for the owner's takeover (`plan-pause.ts`): paused and not completed, so
   * the count matches what a takeover would accept. 0 while the pause is switched off.
   */
  countPausedOpen(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM triggers WHERE paused_at IS NOT NULL AND status != 'completed' AND ${PLAN_PAUSE_SQL_FN}() = 1`,
    ).get() as { n: number };
    return row.n;
  }

  /**
   * Every plan of a workflow that may still run: `target_workflow_id = ?`, not completed and not
   * stopped, switched off ones included (switched on again, they run without a new stamp). No limit:
   * the workflow's stamp counts whom their questions reach, and a plan left out is a person missed.
   */
  getPlansOfWorkflow(workflowId: string): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS} FROM triggers
       WHERE target_workflow_id = ? AND status != 'completed' AND status != ?
       ORDER BY created_at DESC`,
    ).all(workflowId, STOPPED) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  /**
   * S3e read-cutover: triggers actively referencing a workflow (legacy
   * `getTriggersByPipelineId` — the destructive-edit guard). `target_workflow_id =
   * ? AND enabled != 0 AND status != 'completed' AND status != 'stopped' ORDER BY
   * created_at DESC`. A stopped one-shot will not run again, so editing the workflow
   * does not change anything it would do.
   */
  getByWorkflowId(workflowId: string): TriggerRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TRIGGER_READ_COLS} FROM triggers
       WHERE target_workflow_id = ? AND enabled != 0 AND status != 'completed' AND status != ?
       ORDER BY created_at DESC`,
    ).all(workflowId, STOPPED) as TriggerFullDbRow[];
    return rows.map(triggerDbRowToRecord);
  }

  private _map(row: TriggerDbRow): StoredTrigger {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      source: row.source,
      effect: row.effect,
      conditionJson: row.condition_json,
      targetWorkflowId: row.target_workflow_id,
      paramsJson: row.params_json,
      status: row.status,
      enabled: row.enabled === 1,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunResult: row.last_run_result,
      lastRunStatus: row.last_run_status,
      retryCount: row.retry_count,
      createdAt: row.created_at,
      confirmedAt: row.confirmed_at,
    };
  }
}
