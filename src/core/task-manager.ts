import { randomUUID } from 'node:crypto';
import type { UntrustedCause } from './untrusted-signals.js';
import type { RunHistory } from './run-history.js';
import type { LostWait } from './trigger-store.js';
import type { TaskRecord, TriggerRecord, TriggerStatus, TriggerSource, TriggerEffect, TaskStatus, TaskPriority, MemoryScopeRef, PipelineMode, ModelTier } from '../types/index.js';
import type { DeliveryDetail, DeliverySummary } from './notification-router.js';
import type { BulkTriggerEffect, RunRefusedLines } from '../types/pipeline.js';
import { isValidCron, nextOccurrence } from './cron-parser.js';
import { readEnvAlias } from './env.js';
import { isProvisionedInstance } from './wire-capture.js';
import { BACKUP_PLAN_CRON, BackupPlanManagedError, planOfCron, type BackupPlan, type BackupPlanState } from './backup-schedule.js';
import { cpSuppliesLLMKey } from '../contract/vocab.js';
import { compose, renderFence } from '../core/data-boundary.js';
import { assertHostPolicy, type HostPolicyContext } from './network-guard.js';
import { isHandRunOf } from './hand-run-door.js';
import type { WritingChats } from './content-chats.js';
import { OWNER_PRINCIPAL, isMandateTag, isOwnerPrincipal, mandateIdOf, ownedBy, principalTag, type RequestPrincipal } from './request-principal.js';
import { isWebhookTopic, MAPPING_MAX_ENTRIES, mintRouteToken, parseWebhookSpec, WEBHOOK_TOPICS, type WebhookTopic, type WebhookVerifierKind } from './webhook-verifiers.js';

/** What a webhook trigger is created from. */
export interface WebhookTriggerParams {
  title: string;
  description?: string | undefined;
  pipelineId: string;
  verifier: WebhookVerifierKind;
  /** `shopify-hmac`: the Shopify connection whose shop the trigger serves. */
  connectionId?: string | undefined;
  mapping?: Readonly<Record<string, string>> | undefined;
  /** `shopify-hmac`: the topic of the subscription the instance creates for it. */
  topic?: WebhookTopic | undefined;
  scopeType?: string | undefined;
  scopeId?: string | undefined;
  confirmedAt?: string | undefined;
  confirmedBy?: string | undefined;
  createdUntrusted?: string | undefined;
  createdBy?: string | undefined;
  createdMandateId?: string | undefined;
}
import { encodeStamp } from './plan-stamp.js';
import type { StampEntry } from './plan-run-context.js';
import { PAUSED_MODEL_TEXT, isPaused } from './plan-pause.js';
import { STORE_ERASED_RESULT } from './trigger-store.js';
import { LYNOX_END_SENTENCES } from './worker-notices.js';
import { stripHidden } from './hidden-text.js';
import { runOfAtEnd } from './other-run-text.js';
import { EngineLessRefused } from './engine-less-refusal.js';
import { watchPolicyWordsEn, type WatchPolicyReason } from './watch-policy-reason.js';
import { parseWatchFetchCause, type WatchFetchCause } from './watch-fetch-cause.js';
import { parseLimitStopRunCause, parseNotRunNext, parseStoredNotRunCause, type LimitStopRunCause, type NotRunRunCause } from './not-run-cause.js';
import { parseReadRefusedReason, type ReadRefusedReason } from './read-refused-cause.js';
import { parseOverwriteHeldReason, type OverwriteHeldReason } from './overwrite-held-cause.js';


/**
 * The start of the title the engine gave a workflow scheduled without one, before it stored the
 * workflow's name alone: such plans still carry it. Read only by {@link titleIsWorkflowName}.
 */
export const SCHEDULED_TITLE_PREFIX = 'Scheduled: ';

/**
 * Whether a plan's title is the name of the workflow it runs: as the engine titles a workflow
 * scheduled without a title (the name alone, or, on plans from before, the prefix and the name).
 * The view then puts its own words in front of the name in the reader's language. A title that
 * starts with the prefix but goes on with anything else is not the name, and stays whole.
 */
export function titleIsWorkflowName(title: string, workflowName: string): boolean {
  if (workflowName === '') return false;
  return title === workflowName || title === `${SCHEDULED_TITLE_PREFIX}${workflowName}`;
}

/**
 * Derive the clean trigger axes {@link TriggerSource} (what FIRES it) +
 * {@link TriggerEffect} (what it DOES) from the create-path intent. This is the
 * WRITE-side twin of the engine.db v3 migration remap — the two MUST agree so a
 * trigger created post-slice matches the same trigger migrated from a legacy
 * `task_type` row. Keep them in lockstep if either changes.
 *
 * - effect: `backup`→backup, `reminder`→notify, a bound workflow OR `task_type`
 *   'pipeline'→run_workflow, everything else→run_agent (a bare autonomous turn). The
 *   `taskType==='pipeline'` half MATCHES the v3 migration's `source='pipeline'` clause
 *   (`engine-db.ts`) — without it a legacy `pipeline` row with a null `pipeline_id`
 *   would derive run_agent (an autonomous money run) where the migration derives the
 *   safe run_workflow (which no-op-skips a null target). Latent (producers always set
 *   `pipeline_id`), but kept in lockstep so the twin genuinely agrees.
 * - source: backup/reminder are cron-scheduled built-ins → cron; else a cron
 *   schedule → cron, a watch config → watch, otherwise manual (an immediately-fired
 *   or directly-invoked trigger). Precedence (schedule_cron before watch_config)
 *   MATCHES the migration's condition-derived CASE so the two never disagree.
 */
/** Exhaustive over {@link BulkTriggerEffect}: a new bulk effect has to be listed here
 *  before it compiles, so it cannot slip past {@link BulkTriggerLockedError}. */
const BULK_EFFECTS: Record<BulkTriggerEffect, true> = { bulk_apply: true, bulk_undo: true, bulk_preview: true, bulk_judge: true };

/** Thrown when a task path would edit, confirm, pause or delete a trigger that only its own
 *  surface writes (a bulk run's, or the backup plan's). The HTTP routes answer it with 409. */
export class TriggerLockedError extends Error {}

/** Thrown when a task path would edit a bulk run's trigger. That trigger is armed,
 *  re-armed and ended only by the bulk run's own approval and effect; a status or
 *  schedule set from a task tool would stall an approved run or re-fire a finished one. */
export class BulkTriggerLockedError extends TriggerLockedError {
  constructor() {
    super('This trigger belongs to a bulk run. It is started, resumed and ended only through the bulk run itself, not through task tools.');
    this.name = 'BulkTriggerLockedError';
  }
}

/** Thrown when a task path would touch the backup plan's trigger. Only a save on the Backups
 *  page writes it, and that save is the owner's confirmation (`backup-schedule.ts`); a schedule,
 *  stamp or pause set anywhere else would run backups the owner never confirmed. */
export class BackupTriggerLockedError extends TriggerLockedError {
  constructor() {
    super('This trigger is the backup plan. It is managed on the Backups page, not through task tools.');
    this.name = 'BackupTriggerLockedError';
  }
}

/** Thrown when a model tier is set on a trigger whose runs have no model to choose:
 *  only a `run_agent` trigger (a standard run or a watch analysis) starts an agent
 *  session; a workflow runs its own steps, and backup and notify run no model. */
export class TriggerTierUnsupportedError extends Error {
  constructor(effect: string) {
    super(`A model tier applies only to agent tasks and watches; this trigger's runs (${effect}) do not use it.`);
    this.name = 'TriggerTierUnsupportedError';
  }
}

/** Thrown when a due date is not in the form YYYY-MM-DD, on create and on update alike. */
export class InvalidDueDateError extends Error {
  constructor(value: string) {
    super(`Invalid due_date format: ${value}. Use YYYY-MM-DD.`);
    this.name = 'InvalidDueDateError';
  }
}

/** Thrown when a mandate acts on a to-do it did not create (PRD customer-granted-operator-access
 *  §3.12 points 1 and 3, §3.13 N10b: a mandate reaches only what it set up). */
export class ForeignTodoError extends Error {
  constructor(what: string) {
    super(`Only the owner of this instance, or the person who created it, can ${what} this to-do.`);
    this.name = 'ForeignTodoError';
  }
}

/** Thrown when a mandate deletes its own to-do while subtasks the owner added hang under it:
 *  deleting the to-do would delete them too. Says what can be done, since there is no way to
 *  detach a subtask: the owner deletes those subtasks or the to-do, and the mandate can ask. */
export class TodoHasForeignSubtasksError extends Error {
  constructor() {
    super('This to-do was not deleted: it has subtasks the owner of this instance added, and deleting it would delete them too. The owner can delete those subtasks, or this to-do; ask the owner.');
    this.name = 'TodoHasForeignSubtasksError';
  }
}

/** A to-do the request may act on: every one for the owner (and for the engine, which passes
 *  no principal), only its own for a mandate. Checked on the row the write resolved. */
function refuseForeignTodo(task: TaskRecord, by: RequestPrincipal | undefined, what: string): void {
  if (by !== undefined && !ownedBy(task, by)) throw new ForeignTodoError(what);
}

/** Refuses a trigger that only its own surface writes: a bulk run's, or the backup plan's. */
function refuseBulkTrigger(trigger: TriggerRecord): void {
  if (Object.hasOwn(BULK_EFFECTS, trigger.effect)) throw new BulkTriggerLockedError();
  if (trigger.effect === 'backup') throw new BackupTriggerLockedError();
}

/** The `task_update` fields a scheduled plan can change, by the names the tool takes. A test
 *  holds this to the tool's schema, so a field added there fails until it is named here or listed
 *  as a to-do's. The refusal below names them, so the model is told what it can do instead. A
 *  plan started by a webhook takes no run time or schedule (`WebhookTriggerScheduleError`). */
export const PLAN_UPDATE_FIELDS: readonly string[] = ['title', 'description', 'status', 'assignee', 'run_at', 'schedule'];
const WEBHOOK_PLAN_UPDATE_FIELDS: readonly string[] = PLAN_UPDATE_FIELDS.filter((f) => f !== 'run_at' && f !== 'schedule');

/**
 * A change of a trigger that names only fields a trigger does not carry (a priority, a due date,
 * tags: those are a to-do's). Nothing would be written, so it is refused rather than answered
 * as a missing row.
 */
export class TriggerFieldsNotCarriedError extends Error {
  /** What the model reads: the refusal plus what it can do instead, in the tool's field names
   *  (U-284). An API client reads only `message`: its field names are not the tool's. */
  readonly forModel: string;
  constructor(readonly fields: readonly string[], webhook = false) {
    super(fields.length > 0
      ? `This is a scheduled plan, not a to-do: it has no ${fields.join(', ')}. Nothing was changed.`
      : 'This change names no field of a scheduled plan. Nothing was changed.');
    const can = `A scheduled plan can change ${(webhook ? WEBHOOK_PLAN_UPDATE_FIELDS : PLAN_UPDATE_FIELDS).join(', ')}.`;
    this.forModel = fields.length > 0
      ? `${this.message} ${can} Tell the user that ${fields.join(', ')} ${fields.length === 1 ? 'belongs' : 'belong'} to to-dos rather than trying again.`
      : `${this.message} ${can}`;
    this.name = 'TriggerFieldsNotCarriedError';
  }
}

/**
 * Called by `update` and `complete` with the trigger they are about to write, after every check
 * they make and before the write. A request marks its change here (`markEditedBy`), so a change
 * the manager refuses leaves no mark and takes no stamp off.
 */
export type BeforeTriggerWrite = (trigger: TriggerRecord) => void;

/** A schedule on a `webhook` trigger: it would make the trigger due without an event. */
export class WebhookTriggerScheduleError extends Error {
  constructor() {
    super('A webhook trigger runs when its provider sends an event, so it takes no schedule or run time.');
    this.name = 'WebhookTriggerScheduleError';
  }
}

/** A webhook trigger on a workflow that needs a person along the way: no person is there when an event comes. */
export class WebhookPipelineNeedsPersonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookPipelineNeedsPersonError';
  }
}

export function deriveSourceEffect(intent: {
  taskType?: string | undefined;
  scheduleCron?: string | undefined;
  watchConfig?: string | undefined;
  pipelineId?: string | undefined;
}): { source: TriggerSource; effect: TriggerEffect } {
  const effect: TriggerEffect =
    intent.taskType === 'backup' ? 'backup'
    : intent.taskType === 'reminder' ? 'notify'
    : (intent.pipelineId || intent.taskType === 'pipeline') ? 'run_workflow'
    : 'run_agent';
  const source: TriggerSource =
    (intent.taskType === 'backup' || intent.taskType === 'reminder') ? 'cron'
    : intent.scheduleCron ? 'cron'
    : intent.watchConfig ? 'watch'
    : 'manual';
  return { source, effect };
}

/**
 * Optional injection point: returns the PipelineMode for a saved pipeline ID,
 * or null if unknown. Keeps task-manager free of a direct import on
 * tools/builtin/pipeline.ts (which would create a cycle through orchestrator).
 *
 * Engine wires this at startup; tests / headless CLI can leave it unset.
 */
type PipelineModeLookup = (pipelineId: string) => PipelineSchedule | null | undefined;

/** A saved pipeline's mode, and whether a schedule may run it (`isSchedulableWorkflow`). */
export interface PipelineSchedule {
  mode: PipelineMode;
  schedulable: boolean;
}
let pipelineModeLookup: PipelineModeLookup | undefined;

/** Wire the pipeline-mode lookup. Called by Engine bootstrap. */
export function setPipelineModeLookup(fn: PipelineModeLookup | undefined): void {
  pipelineModeLookup = fn;
}

export interface TaskCreateParams {
  title: string;
  description?: string | undefined;
  priority?: TaskPriority | undefined;
  assignee?: string | undefined;
  scopeType?: string | undefined;
  scopeId?: string | undefined;
  dueDate?: string | undefined;
  tags?: string[] | undefined;
  parentTaskId?: string | undefined;
  scheduleCron?: string | undefined;
  nextRunAt?: string | undefined;
  taskType?: string | undefined;
  watchConfig?: string | undefined;
  maxRetries?: number | undefined;
  notificationChannel?: string | undefined;
  pipelineId?: string | undefined;
  /** Slice B2: JSON-stringified bound param values for a scheduled workflow run. */
  pipelineParams?: string | undefined;
  /** Triggers-consent: human first-run-confirm timestamp for a `run_agent` trigger.
   *  Supplied ONLY by an explicit human create action (the HTTP `POST /api/tasks`
   *  route stamps it); the agent `task_create` tool never passes it, so an
   *  agent-scheduled autonomous trigger lands unconfirmed (fail-closed) and neither
   *  becomes due nor dispatches until a human confirms it. Ignored for non-run_agent
   *  effects (they aren't gated on it). */
  confirmedAt?: string | undefined;
  /** The creating session's untrusted-content cause, 'none' when it had taken in none; absent
   *  where the creator records no answer, which reads as 'none'. A workflow run the trigger
   *  starts is seeded from it. */
  createdUntrusted?: string | undefined;
  /** Principal tag of the creating request (request-principal.ts): `owner` or
   *  `mandate:<address>`. The HTTP create route always supplies it, the `task_create` tool for
   *  a mandate; the engine leaves it absent. A trigger a mandate created is due only once the
   *  owner stamped it. A to-do records it only for a mandate (the owner's stays NULL), and a
   *  mandate's subtask hangs only under a to-do of its own. */
  createdBy?: string | undefined;
  /** The grant id of the mandate in `createdBy` (`mandateIdOf` of the same principal). A
   *  trigger keeps it as `created_mandate_id`; a to-do does not record it. */
  createdMandateId?: string | undefined;
  /** Principal tag of whoever supplied `confirmedAt` — only ever the owner. */
  confirmedBy?: string | undefined;
  /** The chats the create comes from (`sourceChatsOf`): a trigger records them as chats that wrote
   *  its words (`content-chats.ts`). Only the `task_create` tool passes it; a to-do ignores it. */
  contentChat?: WritingChats;
  /** Whether a chat makes it (`madeFromChatOf`); a trigger is then marked as made from a chat. */
  madeFromChat?: boolean | undefined;
  /** Who wrote `title` and `description`: `lynox` when the model wrote them through a tool, the
   *  entering person's principal tag over HTTP. A trigger keeps it as `text_by`; absent when
   *  nothing wrote them (a workflow plan named by its workflow). A to-do does not record it. */
  textBy?: string | undefined;
  /** The grant id of the mandate in `textBy` (`mandateIdOf` of the same principal). A trigger
   *  keeps it as `text_by_mandate_id`; a to-do does not record it. */
  textMandateId?: string | undefined;
}

export interface TaskUpdateParams {
  title?: string | undefined;
  description?: string | undefined;
  status?: TaskStatus | undefined;
  priority?: TaskPriority | undefined;
  assignee?: string | undefined;
  dueDate?: string | undefined;
  tags?: string[] | undefined;
  /** Reschedule a one-shot task. ISO 8601. Empty string clears the
   *  schedule (un-schedule without deleting). Mutually exclusive with
   *  scheduleCron. */
  nextRunAt?: string | undefined;
  /** Reschedule a recurring task. Standard cron or shorthand (e.g. '30m').
   *  Empty string clears the schedule. Mutually exclusive with nextRunAt. */
  scheduleCron?: string | undefined;
  /** The model tier a trigger's runs ask for: `fast`, `balanced` or `deep`. Empty
   *  string or null clears the choice. Only a `run_agent` trigger takes one (see
   *  {@link TriggerTierUnsupportedError}); a TODO has no runs, so it ignores this. */
  modelTier?: ModelTier | '' | null | undefined;
  /** What the editing turn had taken in (`describeTurnUntrusted`). On a trigger whose title or
   *  description this changes, anything but `none` is recorded as its mark; it never clears one. */
  untrusted?: UntrustedCause | undefined;
  /** The chats the edit comes from (`sourceChatsOf`). On a trigger whose title or description this
   *  changes, they are recorded as chats that wrote its words (`content-chats.ts`). */
  contentChat?: WritingChats;
  /** Who wrote the new `title` or `description` (see {@link TaskCreateParams.textBy}). Read only
   *  with a title or description change on a trigger; a change without it leaves the writer
   *  unknown. */
  textBy?: string | undefined;
}

/** Whether a trigger with this effect starts an agent session, the only kind of run a
 *  model tier reaches: a standard run or a watch analysis. */
export function triggerTakesModelTier(effect: string): boolean {
  return effect === 'run_agent';
}

/**
 * The tier a run of a trigger is held to: its stored `model_tier`, except on a managed
 * pool tier, where a tenant cannot choose one and background runs keep the operator's
 * worker routing. Read at run time, not only at the write: a tier can also arrive with
 * an imported engine.db or from before a plan change.
 */
export function admittedTriggerTier(tier: ModelTier | undefined): ModelTier | undefined {
  if (!tier) return undefined;
  return cpSuppliesLLMKey(readEnvAlias('LYNOX_BILLING_TIER')) ? undefined : tier;
}

/** Whether `value` is something {@link TaskUpdateParams.modelTier} accepts. Only the
 *  current tier names: the legacy aliases are read, never written. */
export function isTriggerModelTierUpdate(value: unknown): value is ModelTier | '' | null {
  return value === null || value === '' || value === 'fast' || value === 'balanced' || value === 'deep';
}

export interface WeekSummary {
  overdue: TaskRecord[];
  dueToday: TaskRecord[];
  dueThisWeek: TaskRecord[];
  inProgress: TaskRecord[];
}

const VALID_STATUSES = new Set<string>(['open', 'in_progress', 'completed', 'failed']);
const VALID_PRIORITIES = new Set<string>(['low', 'medium', 'high', 'urgent']);

/**
 * Whether {@link TaskManager.create} makes these params an AGENT-TRIGGER (→ `triggers`
 * table, fired by the WorkerLoop) rather than a USER-TODO (→ `tasks` table, never fired):
 * a row is a trigger if it carries ANY firing/agent attribute. Mirrors the migration-v42
 * predicate. `assignee: 'lynox'` alone counts, because create gives such a row a run time
 * of now. Exported so a caller can tell before the write which of the two it asks for.
 */
export function createsTrigger(params: Pick<TaskCreateParams, 'assignee' | 'nextRunAt' | 'scheduleCron' | 'watchConfig' | 'pipelineId' | 'taskType'>): boolean {
  return params.assignee === 'lynox'
    || Boolean(params.nextRunAt)
    || Boolean(params.scheduleCron)
    || Boolean(params.watchConfig)
    || Boolean(params.pipelineId)
    || Boolean(params.taskType && params.taskType !== 'manual');
}

export class TaskManager {
  constructor(private history: RunHistory) {}

  /** Set by an engine that started without engine.db: see {@link refuseTaskChangesWithoutStore}. */
  private changesRefused = false;

  /**
   * Called by an engine that started without engine.db. A to-do is then written to history.db
   * only. With the subject graph on, the next boot with engine.db reads its to-dos from engine.db,
   * and the copy that would put the change there runs once per engine.db; with it off, the change
   * is read, but missing from engine.db once the graph is switched on. So a change from here on is
   * refused with a plain reason (`EngineLessRefused`) instead, whichever the flag. Triggers
   * refuse on their own: their store is engine.db. A manager never told this writes as before.
   */
  refuseTaskChangesWithoutStore(): void {
    this.changesRefused = true;
  }

  /** Throws the refusal when this manager refuses to-do changes; before anything is written. */
  private refuseIfEngineLess(): void {
    if (this.changesRefused) throw new EngineLessRefused('task');
  }

  /**
   * Look up a USER-TODO by id (or id-prefix, for UX convenience). The optional
   * `scopeFilter` folds the ownership check into the same SQL read used by
   * the mutation path, so a sub-agent in scope A can never resolve a task
   * in scope B via short-prefix guess. Single-user installs leave it
   * undefined and skip the check.
   */
  getTask(id: string, scopeFilter?: Array<{ type: string; id: string }> | undefined): TaskRecord | undefined {
    return this.history.getTask(id, scopeFilter ? { scopeFilter } : undefined);
  }

  /** Look up an AGENT-TRIGGER by id (or id-prefix). Same scope guard as getTask. */
  getTrigger(id: string, scopeFilter?: Array<{ type: string; id: string }> | undefined): TriggerRecord | undefined {
    return this.history.getTrigger(id, scopeFilter ? { scopeFilter } : undefined);
  }

  create(params: TaskCreateParams): TaskRecord | TriggerRecord {
    if (!createsTrigger(params)) this.refuseIfEngineLess();
    const id = randomUUID().slice(0, 8);

    if (params.parentTaskId) {
      const parent = this.history.getTask(params.parentTaskId);
      if (!parent) {
        throw new Error(`Parent task not found: ${params.parentTaskId}`);
      }
      // A mandate hangs a subtask only under a to-do of its own: a subtask under the owner's
      // would tie a row of the mandate's into the owner's, and completing or deleting it
      // reaches its subtasks.
      if (isMandateTag(params.createdBy) && parent.created_by !== params.createdBy) {
        throw new ForeignTodoError('add a subtask to');
      }
    }

    if (params.priority && !VALID_PRIORITIES.has(params.priority)) {
      throw new Error(`Invalid priority: ${params.priority}`);
    }

    if (params.dueDate && !/^\d{4}-\d{2}-\d{2}/.test(params.dueDate)) {
      throw new InvalidDueDateError(params.dueDate);
    }

    // Auto-trigger: if assigned to lynox with no explicit schedule/watch,
    // set nextRunAt = now so WorkerLoop picks it up immediately.
    let resolvedNextRunAt = params.nextRunAt;
    let resolvedTaskType = params.taskType;
    if (params.assignee === 'lynox' && !params.scheduleCron && !params.watchConfig && !params.nextRunAt) {
      resolvedNextRunAt = new Date().toISOString();
      resolvedTaskType = resolvedTaskType ?? 'manual';
    }

    const willBeTrigger = createsTrigger(params);

    if (willBeTrigger) {
      // Reject any pipeline destined for background execution (cron, explicit
      // nextRunAt, or lynox auto-trigger above) that a schedule may not run.
      // All three paths detach execution from the calling session and end up at
      // WorkerLoop, where only `ask_user` has somewhere to go: the run's own
      // question channel to the owner (PRD 3b-2 §4.3). When the lookup is
      // unwired (tests / headless CLI) the WorkerLoop hard gate is the backstop.
      const willRunInBackground = Boolean(params.scheduleCron) || Boolean(resolvedNextRunAt);
      if (willRunInBackground && params.pipelineId && pipelineModeLookup) {
        const found = pipelineModeLookup(params.pipelineId);
        if (found && !found.schedulable) {
          throw new Error(
            `Cannot schedule pipeline "${params.pipelineId}": mode is '${found.mode}', and only an 'autonomous' pipeline, or an interactive one whose only question tool is ask_user, runs via WorkerLoop (cron / nextRunAt / assignee=lynox). ` +
            `Remove its ask_secret / ask_human steps or invoke the pipeline manually from a chat session.`,
          );
        }
      }

      // Derive the clean source/effect axes from the create-path intent (mirrors
      // the engine.db v3 migration remap — see {@link deriveSourceEffect}).
      const { source, effect } = deriveSourceEffect({
        taskType: resolvedTaskType,
        scheduleCron: params.scheduleCron,
        watchConfig: params.watchConfig,
        pipelineId: params.pipelineId,
      });

      this.history.insertTrigger({
        id,
        title: params.title,
        description: params.description,
        assignee: params.assignee ?? 'lynox',
        scopeType: params.scopeType ?? 'context',
        scopeId: params.scopeId ?? '',
        scheduleCron: params.scheduleCron,
        nextRunAt: resolvedNextRunAt,
        source,
        effect,
        watchConfig: params.watchConfig,
        maxRetries: params.maxRetries,
        notificationChannel: params.notificationChannel,
        pipelineId: params.pipelineId,
        pipelineParams: params.pipelineParams,
        confirmedAt: params.confirmedAt,
        createdUntrusted: params.createdUntrusted,
        createdBy: params.createdBy,
        createdMandateId: params.createdMandateId,
        confirmedBy: params.confirmedAt ? params.confirmedBy : undefined,
        contentChat: params.contentChat,
        madeFromChat: params.madeFromChat,
        textBy: params.textBy,
        textMandateId: params.textMandateId,
      });

      return this.history.getTrigger(id)!;
    }

    this.history.insertTask({
      id,
      title: params.title,
      description: params.description,
      priority: params.priority ?? 'medium',
      assignee: params.assignee,
      scopeType: params.scopeType ?? 'context',
      scopeId: params.scopeId ?? '',
      dueDate: params.dueDate ? params.dueDate.slice(0, 10) : undefined,
      tags: params.tags ? JSON.stringify(params.tags) : undefined,
      parentTaskId: params.parentTaskId,
      ...(isMandateTag(params.createdBy) || params.createdBy === principalTag(OWNER_PRINCIPAL) ? { createdBy: params.createdBy } : {}),
    });

    return this.history.getTask(id)!;
  }

  /**
   * Create a `webhook` trigger: a provider's verified event starts the workflow `pipelineId`
   * (PRD inbound-webhooks §4). The route token, and for `shared-token` the token the provider
   * sends, are returned once and kept only as their hashes. It takes no schedule: its
   * `next_run_at` stays empty, so only a recorded delivery gives it work.
   *
   * The mapping is set here and nowhere else: no update path writes `condition_json.webhook`,
   * so a run cannot choose which of a third party's fields become its parameters.
   */
  createWebhookTrigger(params: WebhookTriggerParams & {
    /**
     * The route token, when the caller minted it before the insert: the instance subscribes
     * first, under this token, and inserts only once the subscription exists.
     */
    route?: { token: string; hash: string } | undefined;
    /** The provider's id of the subscription made under {@link route}. */
    subscriptionId?: string | undefined;
  }): { trigger: TriggerRecord; routeToken: string; sharedToken?: string | undefined } {
    const prepared = this.prepareWebhookTrigger(params);
    const shared = params.verifier === 'shared-token' ? mintRouteToken() : undefined;
    const spec = {
      ...prepared,
      ...(shared !== undefined ? { sharedTokenHash: shared.hash } : {}),
      ...(params.subscriptionId !== undefined ? { subscriptionId: params.subscriptionId } : {}),
    };
    const id = randomUUID().slice(0, 8);
    const route = params.route ?? mintRouteToken();
    this.history.insertWebhookTrigger({
      id,
      title: params.title,
      description: params.description,
      pipelineId: params.pipelineId,
      spec,
      routeTokenHash: route.hash,
      sourceConnectionId: params.verifier === 'shopify-hmac' ? params.connectionId : undefined,
      scopeType: params.scopeType ?? 'context',
      scopeId: params.scopeId ?? '',
      confirmedAt: params.confirmedAt,
      confirmedBy: params.confirmedAt !== undefined ? params.confirmedBy : undefined,
      createdUntrusted: params.createdUntrusted,
      createdBy: params.createdBy,
      createdMandateId: params.createdMandateId,
    });
    return { trigger: this.history.getTrigger(id)!, routeToken: route.token, ...(shared !== undefined ? { sharedToken: shared.token } : {}) };
  }

  /**
   * Every check {@link createWebhookTrigger} makes before it writes, and the spec it would store
   * (without a shared token's hash, which only the create mints). Throws as the create does, so a
   * caller that subscribes at the provider first learns of a refusal before anything is sent.
   */
  prepareWebhookTrigger(params: WebhookTriggerParams): { verifier: WebhookVerifierKind; mapping?: Readonly<Record<string, string>>; topic?: WebhookTopic } {
    if (params.verifier === 'shopify-hmac' && (params.connectionId === undefined || params.connectionId === '')) {
      throw new Error('A Shopify webhook trigger needs the connection of the shop it serves.');
    }
    if (params.verifier === 'shared-token' && params.connectionId !== undefined) {
      throw new Error('A shared-token webhook trigger serves no connection; leave the connection out.');
    }
    if (pipelineModeLookup) {
      const found = pipelineModeLookup(params.pipelineId);
      if (found && !found.schedulable) {
        throw new WebhookPipelineNeedsPersonError(
          `Cannot bind pipeline "${params.pipelineId}" to a webhook: mode is '${found.mode}', and only an 'autonomous' pipeline, or an interactive one whose only question tool is ask_user, runs without a person.`,
        );
      }
    }
    if (params.topic !== undefined && params.verifier !== 'shopify-hmac') {
      throw new Error('Only a Shopify webhook trigger subscribes to a topic.');
    }
    if (params.topic !== undefined && !isWebhookTopic(params.topic)) {
      throw new Error(`Unknown webhook topic. Allowed: ${WEBHOOK_TOPICS.join(', ')}.`);
    }
    // Read the way the receiver reads it, and stored as read: a spec the receiver would not
    // accept is refused here, and what is kept is exactly what it will apply. A shared token's
    // hash is checked with a stand-in of its shape; the real one is minted by the create.
    const read = parseWebhookSpec(JSON.stringify({ webhook: {
      verifier: params.verifier,
      shared_token_hash: params.verifier === 'shared-token' ? '0'.repeat(64) : undefined,
      mapping: params.mapping,
      topic: params.topic,
    } }));
    if (read === null) {
      throw new Error(`Invalid webhook mapping: at most ${String(MAPPING_MAX_ENTRIES)} entries, each a parameter name and a JSON pointer such as "/customer/email".`);
    }
    return {
      verifier: read.verifier,
      ...(read.mapping !== undefined ? { mapping: read.mapping } : {}),
      ...(read.topic !== undefined ? { topic: read.topic } : {}),
    };
  }

  /** @param by The request's principal, when a request completes it: a mandate completes only
   *  a to-do of its own, and only its own subtasks with it. Absent for the engine.
   *  @param beforeTriggerWrite See {@link BeforeTriggerWrite}; not called for a to-do. */
  complete(id: string, scopeFilter?: Array<{ type: string; id: string }> | undefined, by?: RequestPrincipal, beforeTriggerWrite?: BeforeTriggerWrite): TaskRecord | TriggerRecord | undefined {
    const scopeOpts = scopeFilter && scopeFilter.length > 0 ? { scopeFilter } : undefined;

    // An AGENT-TRIGGER has no subtask cascade — just flip its status. Carry
    // the scope guard into the UPDATE (same as the task branch) so a concurrent
    // re-scope between getTrigger() and updateTrigger() can't let the write
    // land on a now-out-of-scope row.
    const trigger = this.history.getTrigger(id, scopeOpts);
    if (trigger) {
      refuseBulkTrigger(trigger);
      beforeTriggerWrite?.(trigger);
      const ok = this.history.updateTrigger(trigger.id, { status: 'completed' }, scopeOpts);
      if (!ok) return undefined;
      return this.history.getTrigger(trigger.id, scopeOpts);
    }

    const task = this.history.getTask(id, scopeOpts);
    if (!task) return undefined;
    this.refuseIfEngineLess();
    refuseForeignTodo(task, by, 'complete');

    const now = new Date().toISOString();
    // Carry the scope guard into the UPDATE so a concurrent re-scope
    // between getTask() above and updateTask() below cannot let the write
    // land on a now-out-of-scope row.
    const ok = this.history.updateTask(task.id, { status: 'completed', completedAt: now }, scopeOpts);
    if (!ok) return undefined;

    // Subtasks inherit the parent's scope at creation time, so the same
    // filter applies. If a subtask was re-scoped out from under the parent
    // its update silently no-ops, which is the desired safe failure.
    const subtasks = this.history.getTasks({ parentTaskId: task.id });
    for (const sub of subtasks) {
      // A mandate's completion takes along only the subtasks it created; the owner's stay open.
      if (sub.status !== 'completed' && (by === undefined || ownedBy(sub, by))) {
        this.history.updateTask(sub.id, { status: 'completed', completedAt: now }, scopeOpts);
      }
    }

    return this.history.getTask(task.id, scopeOpts);
  }

  /**
   * Deletes the to-do with exactly this id, as `DELETE /api/tasks/:id` does; `deleteTask`
   * takes its direct subtasks along. Returns false when there is no such to-do (the caller
   * tries the triggers next). A mandate deletes only a to-do of its own, and only while every
   * task under it, at any depth, is its own too: those the owner added are not the mandate's
   * to delete, and one further down holds the delete back as much. Checked on rows read from
   * the table the delete removes from. The owner's and the engine's delete (no principal) is
   * the legacy one, unchanged and without that read: it also clears the mirror of an id whose
   * legacy row is gone.
   */
  deleteTodo(id: string, by?: RequestPrincipal): boolean {
    this.refuseIfEngineLess();
    if (by === undefined || isOwnerPrincipal(by)) return this.history.deleteTask(id);
    const { task, descendants } = this.history.getTaskDeleteSet(id);
    if (task === undefined) return false;
    refuseForeignTodo(task, by, 'delete');
    if (descendants.some((sub) => !ownedBy(sub, by))) throw new TodoHasForeignSubtasksError();
    return this.history.deleteTask(id);
  }

  reopen(id: string, scopeFilter?: Array<{ type: string; id: string }> | undefined): TaskRecord | TriggerRecord | undefined {
    const scopeOpts = scopeFilter && scopeFilter.length > 0 ? { scopeFilter } : undefined;

    // Resolve + write under the same scope filter so a sub-agent in scope A
    // can't reopen a trigger/task in scope B via short-prefix guess, and so
    // the write can't land on a row re-scoped out from under the read.
    const trigger = this.history.getTrigger(id, scopeOpts);
    if (trigger) {
      refuseBulkTrigger(trigger);
      this.history.updateTrigger(trigger.id, { status: 'open' }, scopeOpts);
      return this.history.getTrigger(trigger.id, scopeOpts);
    }

    const task = this.history.getTask(id, scopeOpts);
    if (!task) return undefined;
    this.refuseIfEngineLess();

    this.history.updateTask(task.id, { status: 'open', completedAt: '' }, scopeOpts);
    return this.history.getTask(task.id, scopeOpts);
  }

  /** @param by The request's principal, when a request changes it: a mandate changes only a
   *  to-do of its own. Absent for the engine.
   *  @param beforeTriggerWrite See {@link BeforeTriggerWrite}; not called for a to-do. */
  update(id: string, params: TaskUpdateParams, scopeFilter?: Array<{ type: string; id: string }> | undefined, by?: RequestPrincipal, beforeTriggerWrite?: BeforeTriggerWrite): TaskRecord | TriggerRecord | undefined {
    const scopeOpts = scopeFilter && scopeFilter.length > 0 ? { scopeFilter } : undefined;

    if (params.status && !VALID_STATUSES.has(params.status)) {
      throw new Error(`Invalid status: ${params.status}`);
    }
    if (params.priority && !VALID_PRIORITIES.has(params.priority)) {
      throw new Error(`Invalid priority: ${params.priority}`);
    }

    // Errors here surface to the LLM through the tool layer where the
    // field names are `run_at` / `schedule`, so the messages reference
    // those (not the camelCase param names) — otherwise the agent gets
    // an unactionable hint pointing at internal naming.
    if (params.nextRunAt !== undefined && params.scheduleCron !== undefined
        && params.nextRunAt !== '' && params.scheduleCron !== '') {
      throw new Error('run_at and schedule are mutually exclusive — pass only one (or "" to clear).');
    }
    // Date.parse is the same loose validator task_create uses, so the
    // create + update paths share their error surface. Tightening to a
    // strict ISO regex is a cross-cutting follow-up.
    if (params.nextRunAt && Number.isNaN(Date.parse(params.nextRunAt))) {
      throw new Error(`Invalid run_at: ${params.nextRunAt}. Use ISO 8601 datetime.`);
    }
    if (params.scheduleCron && !isValidCron(params.scheduleCron)) {
      throw new Error(`Invalid schedule: ${params.scheduleCron}. Use cron (e.g. '0 9 * * *') or shorthand ('30m', '1h', '1d').`);
    }
    if (params.modelTier !== undefined && !isTriggerModelTierUpdate(params.modelTier)) {
      throw new Error('Invalid model_tier: use fast, balanced or deep, or an empty value to clear it.');
    }

    // AGENT-TRIGGER path: schedule fields live here (the `triggers` table). The
    // schedule normalization is part of the trigger update — a TODO has no
    // next_run_at / schedule_cron columns.
    const trigger = this.history.getTrigger(id, scopeOpts);
    if (trigger) {
      refuseBulkTrigger(trigger);
      // Its `next_run_at` stays empty, so only a recorded delivery gives it work (PRD §4.4 [R2-3]).
      if (trigger.source === 'webhook' && (params.nextRunAt !== undefined || params.scheduleCron !== undefined)) {
        throw new WebhookTriggerScheduleError();
      }
      const triggerUpdate: {
        title?: string | undefined;
        description?: string | undefined;
        status?: string | undefined;
        assignee?: string | undefined;
        nextRunAt?: string | null | undefined;
        scheduleCron?: string | null | undefined;
        modelTier?: ModelTier | null | undefined;
        editedUntrusted?: string | null | undefined;
        contentChat?: WritingChats;
        textBy?: string | undefined;
        textMandateId?: string | undefined;
      } = {};
      if (params.title !== undefined) triggerUpdate.title = params.title;
      if (params.contentChat !== undefined) triggerUpdate.contentChat = params.contentChat;
      if (params.untrusted !== undefined && params.untrusted !== 'none') triggerUpdate.editedUntrusted = params.untrusted;
      if (params.modelTier !== undefined) {
        // Clearing is allowed on any trigger; setting only where a run would read it.
        if (params.modelTier && !triggerTakesModelTier(trigger.effect)) throw new TriggerTierUnsupportedError(trigger.effect);
        triggerUpdate.modelTier = params.modelTier || null;
      }
      if (params.description !== undefined) triggerUpdate.description = params.description;
      if (params.status !== undefined) triggerUpdate.status = params.status;
      if (params.assignee !== undefined) triggerUpdate.assignee = params.assignee;
      // The writer goes with the text only: a change that leaves both alone keeps the one recorded.
      if ((params.title !== undefined || params.description !== undefined) && params.textBy !== undefined) {
        triggerUpdate.textBy = params.textBy;
        // The writer's grant comes from the request's own principal, never from the parameters:
        // only the principal that is the writer names it.
        const grant = by !== undefined && principalTag(by) === params.textBy ? mandateIdOf(by) : undefined;
        if (grant !== undefined) triggerUpdate.textMandateId = grant;
      }

      // Schedule fields move as a pair: both nextRunAt and scheduleCron
      // are kept consistent so the worker-loop ("next_run_at <= now") and
      // the recurring re-fire path (recordTaskRun → nextOccurrence) never
      // disagree on a trigger's intent. Empty-string clears wipe BOTH so an
      // agent typing "cancel the schedule" can't leave a stale value
      // behind; setting one positive clears the other (a one-shot drops
      // any prior cron, a new cron drops any prior one-shot run_at).
      if (params.nextRunAt !== undefined) {
        // Normalise positive values to ISO so SQLite's lexicographic
        // `next_run_at <= now` comparison stays monotonic.
        triggerUpdate.nextRunAt = params.nextRunAt ? new Date(params.nextRunAt).toISOString() : '';
        if (params.scheduleCron === undefined) {
          triggerUpdate.scheduleCron = '';
        }
      }
      if (params.scheduleCron !== undefined) {
        triggerUpdate.scheduleCron = params.scheduleCron;
        if (params.nextRunAt === undefined) {
          // Positive cron → recompute the next fire from it.
          // Empty cron → clear next_run_at too (full un-schedule).
          triggerUpdate.nextRunAt = params.scheduleCron
            ? nextOccurrence(params.scheduleCron).toISOString()
            : '';
        }
      }

      // Only these reach a column (`trigger-store.ts` › `updateFields`; an assignee counts as a
      // touch there). Without one the write would set nothing and its `false` would read as
      // a missing row.
      const { title, description, status, assignee, nextRunAt, scheduleCron, modelTier } = triggerUpdate;
      if ([title, description, status, assignee, nextRunAt, scheduleCron, modelTier].every((v) => v === undefined)) {
        const named = ([['priority', params.priority], ['due date', params.dueDate], ['tags', params.tags]] as const)
          .filter(([, v]) => v !== undefined).map(([name]) => name);
        throw new TriggerFieldsNotCarriedError(named, trigger.source === 'webhook');
      }

      beforeTriggerWrite?.(trigger);
      const ok = this.history.updateTrigger(trigger.id, triggerUpdate, scopeOpts);
      if (!ok) return undefined;
      return this.history.getTrigger(trigger.id, scopeOpts);
    }

    const task = this.history.getTask(id, scopeOpts);
    if (!task) return undefined;
    this.refuseIfEngineLess();
    refuseForeignTodo(task, by, 'change');

    const updateParams: {
      title?: string | undefined;
      description?: string | undefined;
      status?: string | undefined;
      priority?: string | undefined;
      assignee?: string | undefined;
      dueDate?: string | undefined;
      tags?: string | undefined;
      completedAt?: string | undefined;
    } = {};

    if (params.title !== undefined) updateParams.title = params.title;
    if (params.description !== undefined) updateParams.description = params.description;
    if (params.status !== undefined) updateParams.status = params.status;
    if (params.priority !== undefined) updateParams.priority = params.priority;
    if (params.assignee !== undefined) updateParams.assignee = params.assignee;
    if (params.dueDate && !/^\d{4}-\d{2}-\d{2}/.test(params.dueDate)) {
      throw new InvalidDueDateError(params.dueDate);
    }
    if (params.dueDate !== undefined) updateParams.dueDate = params.dueDate ? params.dueDate.slice(0, 10) : '';
    if (params.tags !== undefined) updateParams.tags = params.tags ? JSON.stringify(params.tags) : '';

    if (params.status === 'completed' && task.status !== 'completed') {
      updateParams.completedAt = new Date().toISOString();
    } else if (params.status && params.status !== 'completed' && task.status === 'completed') {
      updateParams.completedAt = '';
    }

    const ok = this.history.updateTask(task.id, updateParams, scopeOpts);
    if (!ok) return undefined;
    return this.history.getTask(task.id, scopeOpts);
  }

  list(opts?: { status?: TaskStatus | undefined; scope?: MemoryScopeRef | undefined; assignee?: string | undefined }): TaskRecord[] {
    return this.history.getTasks({
      status: opts?.status,
      assignee: opts?.assignee,
      scopeType: opts?.scope?.type,
      scopeId: opts?.scope?.id,
    });
  }

  /** List AGENT-TRIGGERs (the WorkerLoop-fired rows: cron/watch/pipeline/etc). */
  listTriggers(opts?: { status?: TriggerStatus | undefined; scope?: MemoryScopeRef | undefined; taskType?: string | undefined; paused?: boolean | undefined }): TriggerRecord[] {
    return this.history.getTriggers({
      status: opts?.status,
      taskType: opts?.taskType,
      paused: opts?.paused,
      scopeType: opts?.scope?.type,
      scopeId: opts?.scope?.id,
    });
  }

  /** The AGENT-TRIGGER rows lynox fires — surfaced in the briefing as "your
   *  tasks". Post-split these all live in the `triggers` table (every trigger
   *  is assignee=lynox), so no assignee filter is needed; just exclude terminal
   *  states. */
  getAssignedToLynox(scopes?: MemoryScopeRef[]): TriggerRecord[] {
    // Exclude terminal states. `failed` is terminal for one-shot triggers
    // (no retries remaining) — same as `completed`, it must not count
    // as active work or get re-surfaced in the briefing. `stopped` is a one-shot
    // its owner stopped: proposing it as work would undo the owner's stop.
    const isActive = (t: TriggerRecord) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'stopped';
    if (scopes && scopes.length > 0) {
      const all: TriggerRecord[] = [];
      for (const scope of scopes) {
        const triggers = this.history.getTriggers({ scopeType: scope.type, scopeId: scope.id });
        for (const t of triggers) {
          if (!all.some(existing => existing.id === t.id)) all.push(t);
        }
      }
      return all.filter(isActive);
    }
    return this.history.getTriggers().filter(isActive);
  }

  getWeekSummary(scopes?: MemoryScopeRef[]): WeekSummary {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const endOfWeek = new Date(now);
    endOfWeek.setDate(endOfWeek.getDate() + (7 - endOfWeek.getDay()));
    const weekEnd = endOfWeek.toISOString().slice(0, 10);

    const scopeArr = scopes?.map(s => ({ type: s.type, id: s.id }));

    const overdue = this.history.getOverdueTasks(scopeArr);
    const todayTasks = this.history.getTasksDueInRange(today, today, scopeArr);
    const weekTasks = this.history.getTasksDueInRange(today, weekEnd, scopeArr)
      .filter(t => t.due_date !== today); // exclude today's tasks

    // In progress across all scopes
    const inProgressOpts: { status?: string; scopeType?: string; scopeId?: string } = { status: 'in_progress' };
    // If we have scopes, get all in_progress for those scopes
    let inProgress: TaskRecord[];
    if (scopeArr && scopeArr.length > 0) {
      inProgress = [];
      for (const scope of scopeArr) {
        const tasks = this.history.getTasks({ status: 'in_progress', scopeType: scope.type, scopeId: scope.id });
        for (const t of tasks) {
          if (!inProgress.some(existing => existing.id === t.id)) {
            inProgress.push(t);
          }
        }
      }
    } else {
      inProgress = this.history.getTasks(inProgressOpts);
    }

    return { overdue, dueToday: todayTasks, dueThisWeek: weekTasks, inProgress };
  }

  /**
   * The first-turn task overview. `titleOf` names a plan for the session's reader: a plan whose
   * words that reader may not read is named by the notice its caller gives instead of its title
   * (`Engine.getTaskBriefing`). Absent, every plan is named by its title, as the owner reads it.
   */
  getBriefingSummary(scopes?: MemoryScopeRef[], titleOf?: (t: TriggerRecord) => string): string {
    const summary = this.getWeekSummary(scopes);
    const lynoxTasks = this.getAssignedToLynox(scopes);
    const parts: string[] = [];

    const total = summary.overdue.length + summary.dueToday.length + summary.dueThisWeek.length + summary.inProgress.length + lynoxTasks.length;
    if (total === 0) return '';

    const counts: string[] = [];
    if (summary.dueToday.length > 0) counts.push(`${summary.dueToday.length} due today`);
    if (summary.overdue.length > 0) counts.push(`${summary.overdue.length} overdue`);
    if (summary.inProgress.length > 0) counts.push(`${summary.inProgress.length} in progress`);
    if (summary.dueThisWeek.length > 0) counts.push(`${summary.dueThisWeek.length} due this week`);
    if (lynoxTasks.length > 0) counts.push(`${lynoxTasks.length} assigned to you`);
    parts.push(counts.join(', ') + '.');

    // Every session reads this, the unattended run of a plan too, and a plan's text may have been
    // written by someone else: without the characters that render as nothing (`hidden-text.ts`).
    // The model's write tools refuse them, but a plan saved before, or through another path, carries them.
    for (const t of summary.overdue) {
      const scope = t.scope_type === 'context' ? '' : ` (${t.scope_type}:${stripHidden(t.scope_id)})`;
      const assignee = t.assignee ? ` [${stripHidden(t.assignee)}]` : '';
      parts.push(`Overdue: "${stripHidden(t.title)}"${scope}, due ${stripHidden(t.due_date ?? '')}, ${t.priority.toUpperCase()}${assignee}`);
    }

    // Highlight tasks assigned to lynox that aren't already shown as overdue
    const overdueIds = new Set(summary.overdue.map(t => t.id));
    const pendingLynox = lynoxTasks.filter(t => !overdueIds.has(t.id));
    if (pendingLynox.length > 0) {
      parts.push('Your tasks (assigned to lynox) — propose working on these:');
      for (const t of pendingLynox) {
        // These are AGENT-TRIGGERs — no `due_date` column; surface the next
        // scheduled fire instead when present.
        // A paused plan says so instead of a next run that will not come (`plan-pause.ts`).
        const next = isPaused(t) ? `, ${PAUSED_MODEL_TEXT}` : t.next_run_at ? `, next run ${t.next_run_at}` : '';
        parts.push(`  - "${stripHidden(titleOf ? titleOf(t) : t.title)}" [${t.status}]${next}`);
      }
    }

    return compose([renderFence('task_overview', parts.join('\n'))]);
  }

  getOverdueCount(scopes?: MemoryScopeRef[]): number {
    const scopeArr = scopes?.map(s => ({ type: s.type, id: s.id }));
    return this.history.getOverdueTasks(scopeArr).length;
  }

  getUpcomingDeadlines(scopes?: MemoryScopeRef[], days = 7): TaskRecord[] {
    const now = new Date();
    const start = now.toISOString().slice(0, 10);
    const end = new Date(now.getTime() + days * 86400000).toISOString().slice(0, 10);
    const scopeArr = scopes?.map(s => ({ type: s.type, id: s.id }));
    return this.history.getTasksDueInRange(start, end, scopeArr);
  }

  // ---------------------------------------------------------------------------
  // Scheduling CRUD
  // ---------------------------------------------------------------------------

  /** Create a scheduled recurring AGENT-TRIGGER → source='cron', effect='run_agent', assignee='lynox', computes next_run_at. */
  createScheduled(params: TaskCreateParams & {
    scheduleCron: string;
    maxRetries?: number | undefined;
    notificationChannel?: string | undefined;
  }): TriggerRecord {
    if (!isValidCron(params.scheduleCron)) {
      throw new Error(`Invalid cron expression: ${params.scheduleCron}`);
    }

    const nextRun = nextOccurrence(params.scheduleCron);

    // assignee='lynox' + schedule → always lands in the `triggers` table.
    return this.create({
      ...params,
      assignee: 'lynox',
      taskType: 'scheduled',
      scheduleCron: params.scheduleCron,
      nextRunAt: nextRun.toISOString(),
      maxRetries: params.maxRetries,
      notificationChannel: params.notificationChannel,
    }) as TriggerRecord;
  }

  /** Create a workflow AGENT-TRIGGER → effect='run_workflow' (source cron if scheduled, else manual), assignee='lynox'. Optionally recurring via scheduleCron. */
  createPipelineTask(params: TaskCreateParams & {
    pipelineId: string;
    scheduleCron?: string | undefined;
    maxRetries?: number | undefined;
  }): TriggerRecord {
    if (params.scheduleCron) {
      if (!isValidCron(params.scheduleCron)) {
        throw new Error(`Invalid cron expression: ${params.scheduleCron}`);
      }
      const nextRun = nextOccurrence(params.scheduleCron);
      return this.create({
        ...params,
        assignee: 'lynox',
        taskType: 'pipeline',
        pipelineId: params.pipelineId,
        scheduleCron: params.scheduleCron,
        nextRunAt: nextRun.toISOString(),
        maxRetries: params.maxRetries,
      }) as TriggerRecord;
    }

    return this.create({
      ...params,
      assignee: 'lynox',
      taskType: 'pipeline',
      pipelineId: params.pipelineId,
      maxRetries: params.maxRetries,
    }) as TriggerRecord;
  }

  /** Delete a schedule by its exact id. A bulk run's trigger is refused: deleting it would
   *  leave the run without the effect that reads, writes or ends it. Returns false if no
   *  trigger has this id. */
  deleteSchedule(id: string): boolean {
    const trigger = this.history.getTrigger(id);
    if (trigger?.id === id) refuseBulkTrigger(trigger);
    return this.history.deleteTrigger(id);
  }

  /** The backup triggers, the latest save first: by the stamp, which carries milliseconds (two
   *  saves in one second still order), then by creation for rows without one. Read by effect
   *  alone: a row the old `source = 'backup'` migrated still carries the effect. */
  #backupTriggers(): TriggerRecord[] {
    return this.history.getTriggers({ taskType: 'backup' })
      .filter((t) => t.effect === 'backup')
      .sort((a, b) => (b.confirmed_at ?? '').localeCompare(a.confirmed_at ?? '') || b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  }

  /** The backup plan the Backups page shows (`backup-schedule.ts`). */
  getBackupPlan(): BackupPlanState {
    const [trigger] = this.#backupTriggers();
    if (trigger === undefined) return { plan: 'off', confirmed: true, nextRunAt: null };
    const plan = planOfCron(trigger.schedule_cron);
    const confirmed = (trigger.confirmed_at ?? '') !== '' && plan !== undefined;
    // A row no save wrote shows as off: the page offers a plan, and saving one replaces it.
    return { plan: confirmed ? plan : 'off', confirmed, nextRunAt: confirmed ? (trigger.next_run_at ?? null) : null };
  }

  /** The one writer of the backup plan, called by the Backups page's save, which is the owner's
   *  confirmation: the new trigger is stamped with it, and every backup trigger that was there
   *  before is removed. The new one is written first, so a crash in between leaves two, which the
   *  start keeps to one ({@link reconcileBackupPlan}), never none that the owner did not choose.
   *  Refused on an instance the hosting provider runs. */
  setBackupPlan(plan: BackupPlan, now: Date = new Date()): BackupPlanState {
    if (isProvisionedInstance()) throw new BackupPlanManagedError();
    const before = this.#backupTriggers();
    if (plan !== 'off') {
      const cron = BACKUP_PLAN_CRON[plan];
      const owner = principalTag(OWNER_PRINCIPAL);
      this.history.insertTrigger({
        id: randomUUID().slice(0, 8),
        title: plan === 'daily' ? 'Daily backup' : 'Weekly backup',
        assignee: 'lynox',
        scheduleCron: cron,
        nextRunAt: nextOccurrence(cron, now).toISOString(),
        source: 'cron',
        effect: 'backup',
        confirmedAt: now.toISOString(),
        confirmedBy: owner,
        createdBy: owner,
      });
    }
    for (const t of before) this.history.deleteTrigger(t.id);
    return this.getBackupPlan();
  }

  /** At start: at most one backup trigger. Keeps the newest one a save confirmed and removes the
   *  others; an unconfirmed one is kept only when no confirmed one exists (it does not run, and
   *  the page shows the plan as off). Writes nothing on an instance the hosting provider runs. */
  reconcileBackupPlan(): void {
    if (isProvisionedInstance()) return;
    const all = this.#backupTriggers();
    const keep = all.find((t) => (t.confirmed_at ?? '') !== '' && planOfCron(t.schedule_cron) !== undefined) ?? all[0];
    for (const t of all) if (t !== keep) this.history.deleteTrigger(t.id);
  }

  /** Slice B2: cron kill-switch — disable/enable a scheduled trigger without
   *  deleting it (so its schedule + stored params survive). Returns false if no
   *  trigger matched. */
  setEnabled(id: string, enabled: boolean): boolean {
    const trigger = this.history.getTrigger(id);
    if (!trigger) return false;
    refuseBulkTrigger(trigger);
    // Write the row that was checked, like the four methods above.
    return this.history.setTriggerEnabled(trigger.id, enabled);
  }

  /** Triggers-consent: a human confirms an agent-scheduled `run_agent` trigger for
   *  unattended execution — stamps `confirmed_at` so the trigger becomes due + is
   *  dispatched (an unconfirmed `run_agent` trigger is neither). The human-consent
   *  analog of the workflow first-run-confirm ({@link RunHistory.setWorkflowConfirmedAt}),
   *  reached only from the user-scoped HTTP confirm route. The optional `scopeFilter`
   *  is applied to the RESOLVE read (getTrigger → scope-filtered getById), so a caller
   *  that passes scopes cannot confirm a trigger outside them; the write is exact-id on
   *  the resolved id (same idiom as {@link setEnabled} + the workflow confirm — the
   *  confirm surfaces are human-HTTP-only, not agent-tool mutation paths). Returns the
   *  updated trigger, or undefined if not found / out of scope. */
  confirmTrigger(
    id: string,
    scopeFilter?: Array<{ type: string; id: string }> | undefined,
    confirmedBy?: string | undefined,
    /** The connections this stamp lists, and the workflow confirmation they were listed with
     *  (`plan-stamp.ts`); without it the stamp lists none. */
    connections?: { readonly wf: string | null; readonly entries: readonly StampEntry[] } | undefined,
    /** The hosts the owner's preview showed with this stamp (`stampHostsFor`); without them the
     *  stamp names none. */
    hosts?: readonly string[] | undefined,
  ): TriggerRecord | undefined {
    const scopeOpts = scopeFilter && scopeFilter.length > 0 ? { scopeFilter } : undefined;
    const trigger = this.history.getTrigger(id, scopeOpts);
    if (!trigger) return undefined;
    refuseBulkTrigger(trigger);
    const at = new Date().toISOString();
    const listed = connections !== undefined && connections.entries.length > 0 ? encodeStamp(at, connections.wf, connections.entries) : undefined;
    this.history.setTriggerConfirmedAt(trigger.id, at, confirmedBy, listed, hosts);
    return this.history.getTrigger(trigger.id, scopeOpts);
  }

  /** Record that a request is about to change a trigger, and drop its stamp when that
   *  request is not the owner's (PRD customer-granted-operator-access §3.12 point 3).
   *  Resolves the id like the other write methods; returns false if no trigger matched
   *  (the caller then lets its own write report the 404). A TODO is not a trigger and has
   *  no stamp, so it is left alone. */
  markEditedBy(id: string, editor: RequestPrincipal, clearStamp: boolean): boolean {
    const trigger = this.history.getTrigger(id);
    if (!trigger) return false;
    // Before the mark, not after: the write that follows refuses a bulk trigger, and a
    // refused attempt must not leave a mark that would hold the owner's approved run.
    refuseBulkTrigger(trigger);
    return this.history.markTriggerEditedBy(trigger.id, editor, clearStamp);
  }

  /** A run's change of a trigger under the owner's principal: see `TriggerStore.markEditedByRun`. */
  markEditedByRun(id: string, runTag: string): boolean {
    const trigger = this.history.getTrigger(id);
    if (!trigger) return false;
    refuseBulkTrigger(trigger);
    return this.history.markTriggerEditedByRun(trigger.id, runTag);
  }

  /** Create a watch/monitor AGENT-TRIGGER → source='watch', effect='run_agent', assignee='lynox', computes next_run_at from interval. */
  createWatch(params: TaskCreateParams & {
    watchUrl: string;
    watchIntervalMinutes?: number | undefined;
    watchSelector?: string | undefined;
    notificationChannel?: string | undefined;
  }): TriggerRecord {
    // Floor at 1 minute (the worker tick granularity) so a direct caller can't
    // create a sub-tick watch that bypasses the tool layer's stricter 5-minute
    // product floor. A sub-minute interval can't fire faster than the tick anyway.
    const intervalMinutes = Math.max(1, params.watchIntervalMinutes ?? 60);

    const watchConfig = JSON.stringify({
      url: params.watchUrl,
      interval_minutes: intervalMinutes,
      selector: params.watchSelector ?? null,
    });

    return this.create({
      ...params,
      assignee: 'lynox',
      taskType: 'watch',
      watchConfig,
      nextRunAt: new Date(Date.now() + intervalMinutes * 60_000).toISOString(),
      notificationChannel: params.notificationChannel,
    }) as TriggerRecord;
  }

  /** Get AGENT-TRIGGERs due for execution (next_run_at <= now, not completed). */
  getDueTriggers(): TriggerRecord[] {
    return this.history.getDueTriggers();
  }

  /** Get PARKED triggers whose wait has run out (§0 E5/A12) — the WorkerLoop
   *  tick's second query. `getDueTriggers` above cannot return these; after the
   *  wait gate in `getDue` no other query in the dispatch path sees them. */
  getExpiredWaitingTriggers(now?: string): TriggerRecord[] {
    return this.history.getExpiredWaitingTriggers(now);
  }

  /** Unconfirmed `run_agent` triggers that came due and whose owner was not told yet —
   *  the tick's consent-reminder pass. `getDueTriggers` above holds them back. */
  getAwaitingConsentUnreminded(now?: string): TriggerRecord[] {
    return this.history.getAwaitingConsentUnreminded(now);
  }

  /** Claim a trigger's consent reminder; true for exactly one caller per unconfirmed phase. */
  markConsentReminded(id: string): boolean {
    return this.history.markConsentReminded(id);
  }

  /** Mark that an escalation of a trigger started; its outcome reads `unconfirmed` until recorded. */
  startEscalation(id: string, at: string, onlyIfLater = false, chat?: DeliveryDetail['chat']): boolean {
    return this.history.startEscalation(id, at, onlyIfLater, chat);
  }

  /** Record whether the escalation that started at `startedAt` reached anyone. */
  recordEscalationOutcome(id: string, outcome: DeliverySummary, startedAt: string, detail?: DeliveryDetail): boolean {
    return this.history.recordEscalationOutcome(id, outcome, startedAt, detail);
  }

  /** Every parked trigger, deadline or not (§0 A10) — the tick's re-arm pass. */
  getWaitingTriggers(): TriggerRecord[] {
    return this.history.getWaitingTriggers();
  }

  /** End a parked trigger's wait, exactly once (§0 A6). */
  endWait(id: string, to: Exclude<TriggerStatus, 'waiting'>): boolean {
    return this.history.endTriggerWait(id, to);
  }

  /** Take a trigger's run lease before running it (engine.db v16). */
  claimLease(id: string, holder: string, until: string, now: string): 'claimed' | 'interrupted' | 'held' | 'not_found' {
    return this.history.claimTriggerLease(id, holder, until, now);
  }

  /** When a trigger's run lease runs out, or null when it is free — the earliest a run can start again. */
  leaseUntil(id: string): string | null {
    return this.history.triggerLeaseUntil(id);
  }

  /** Who holds a trigger's run lease and until when; null when the trigger is gone. */
  leaseOf(id: string): { holder: string | null; until: string | null } | null {
    return this.history.triggerLease(id);
  }

  /** Extend this holder's lease; false when another holder took it over. */
  renewLease(id: string, holder: string, until: string): boolean {
    return this.history.renewTriggerLease(id, holder, until);
  }

  /** Drop this holder's lease after the run recorded its result. */
  releaseLease(id: string, holder: string): void {
    this.history.releaseTriggerLease(id, holder);
  }

  /** Whether a parked trigger is held under the lease of the run that asked, live or lapsed. */
  heldByAskingRun(id: string): boolean {
    return this.history.triggerHeldByAskingRun(id);
  }

  /** Whether a parked trigger is held under a lease of the run that asked that still lives at `now`. */
  askingRunLeaseLives(id: string, now?: string): boolean {
    return this.history.triggerAskingRunLeaseLives(id, now);
  }

  /** Parked triggers whose asking run's lease ran out without a recorded end: the run is lost. */
  getLostWaiting(now?: string): TriggerRecord[] {
    return this.history.getLostWaitingTriggers(now);
  }

  /** Whether one trigger is such a lost wait now. */
  isLostWait(id: string, now?: string): boolean {
    return this.history.isLostTriggerWait(id, now);
  }

  /** Settle a lost wait in one transaction: the wait ends, `book` records the run, the lease is cleared. */
  settleLostWait<T>(id: string, now: string, book: (lost: LostWait) => T): { settled: true; value: T } | { settled: false } {
    return this.history.settleLostTriggerWait(id, now, book);
  }

  /** Update the watch_config JSON for a watch trigger (e.g. to store last_hash). */
  updateWatchConfig(id: string, config: Record<string, unknown>, read?: string | null): void {
    this.history.updateTriggerWatchConfig(id, JSON.stringify(config), read);
  }

  /** Record the result of a worker trigger execution. Updates last_run_at, result, status, and optionally next_run_at for recurring triggers. */
  /**
   * Record the outcome of a run against its trigger.
   *
   * ⭐ `'stopped'` is a deliberate halt — by the owner, or because what the run depended
   * on ended (chat deleted, mandate ended) — and it is NOT a kind of failure —
   * which matters twice over:
   *   · **It must not retry.** The branch below sends `failed` and `timeout` into a
   *     backoff re-fire. A stop recorded as `failed` would therefore restart exactly
   *     the run its owner just stopped, which is worse than not having a stop at all.
   *   · **It must not falsify a RECURRING trigger's status.** The cron branch below
   *     derives `status` from the latest run so a silently-failing schedule surfaces;
   *     a stop is not a failing schedule, and writing `failed` there would mark a
   *     healthy cron broken because one run was halted. So a stop withholds the status
   *     THERE, exactly as a parked trigger does and for the same reason: `last_run_at`,
   *     the result and `next_run_at` describe the run that happened and are true
   *     either way.
   *
   * ⛔ A ONE-SHOT is the opposite case, and withholding there shipped a third state
   * that is neither: `status` stayed `open` while `next_run_at` was cleared, so the row
   * was never due again and never closed — and `task_list` reads exactly that pair as a
   * schedule the model should repair, which is the behaviour its own docstring records
   * (three invented replacement configs). So a stopped one-shot is written `stopped`
   * ({@link TriggerStatus}): ended like `completed` — never due again, not active work,
   * left out of every query that `completed` is left out of — without the borrowed
   * claim that its work was done. It was `completed` until the word existed. One
   * exception: a row the owner already completed while the run was going stays
   * `completed`.
   * `last_run_status = 'stopped'` still carries the outcome of the run itself.
   *
   * No migration: the live `triggers` table (engine.db, through `TriggerStore`) has no
   * `CHECK` on `status` — `engine-db.ts` says so; the `CHECK` quoted in older notes
   * belongs to the LEGACY table in the history.db ladder — and `'waiting'` already
   * lives in that column. The cost of the word is its readers, and each reader that
   * excludes `completed` excludes `stopped` too.
   *
   * `'halted'` is a run that stopped where its approval told it to — a bulk run at its
   * approved maximum, with no failed write in that pass. It is scheduled like a stop (no
   * retry, a cron keeps its status) for the same reason: the run did what was asked and
   * waits for the owner, and the owner's resume re-arms the trigger. A halted ONE-SHOT is
   * written `completed`, not `stopped`: nobody stopped it, it reached the end it was
   * approved for. Recorded as `failed`, it was a failure the owner learned to read past,
   * right next to the real ones.
   *
   * `'interrupted'` is a run the engine lost mid-way and did not resume. It IS a run
   * that did not finish, so it is scheduled exactly like `failed` (the same retry, the same
   * `failed` status); the word only keeps it apart from a tool or provider failure.
   *
   * `'not_run'` is a run that never started: the instance's spending cap, or a check before
   * the run, did not let it begin. Nothing went wrong in it and nothing of it happened, so it
   * is neither `failed` (no retry, a cron keeps its status) nor `success`. A cron or a watch
   * goes on to its next time as after any run: the time it missed is missed, and its notice
   * says so. A ONE-SHOT keeps its schedule, as `keepSchedule` does, and is due again at
   * `opts.retryAt` when the caller names one (when the cap opens): due at once, the same cause
   * would stop it again at every tick.
   *
   * `'limit_stopped'` is a workflow run a spending limit stopped after at least one of its steps:
   * the steps before it did their work, the rest did not run. Not a failure, so no retry — the
   * same occurrence would meet the same limit — and a cron keeps its status; a cron or a watch
   * goes on to its next time, and a ONE-SHOT is written `completed`, as after a halt.
   */
  /**
   * @param opts.noRetry No retry for this run, whatever the trigger's retries say: a run a
   *   non-owner started by hand (PRD customer-granted-operator-access §3.12 point 6, "once
   *   per request"). A retry carries no request, so it would run as the schedule's run, not
   *   the request's.
   * @param opts.keepSchedule Record the run and leave the schedule as it is: no status, no next
   *   run, no retry. For a run the plan's pause ended (`plan-pause.ts`): a paused plan keeps
   *   its due time for when it is taken over, and is not in `getDue` meanwhile. And for a
   *   one-shot whose workflow waits for the owner's stamp, switched off with its time kept
   *   (`worker-loop.ts`), so switching it on again makes it due.
   * @param opts.retryAt For a one-shot recorded `not_run`: when it is due again. Ignored for any
   *   other status, a schedule kept for another reason, a cron and a watch.
   * @param opts.scheduleFrom The time a cron's next occurrence and a watch's next interval are
   *   counted from, instead of now: for a run recorded long after it started (a lost run whose
   *   question waited), so an occurrence that came due since it started runs once. A one-shot
   *   and a schedule kept for another reason ignore it.
   * @param opts.endOneShot For a one-shot recorded `not_run` that is not to run again by itself:
   *   it is set `completed` and leaves the due list, as a run of it would; `retryAt` is then
   *   ignored. Ignored itself with a schedule kept for another reason, for a trigger still waiting
   *   for an answer, and for one the owner stopped while its run was going.
   * @returns Whether this scheduled a retry of the run. The caller reports a failure only
   *   when it did not, so this is the one place that decides — a second copy of the retry
   *   conditions drifted from it (a cron or watch with retries set was never retried here,
   *   and its failures were reported nowhere).
   */
  recordTaskRun(
    id: string, result: string, status: 'success' | 'failed' | 'timeout' | 'stopped' | 'halted' | 'interrupted' | 'not_run' | 'limit_stopped',
    opts?: { noRetry?: boolean | undefined; keepSchedule?: boolean | undefined; retryAt?: string | undefined; endOneShot?: boolean | undefined; cause?: RunCause | undefined; memberNotes?: readonly string[] | undefined; refused?: RunRefusedLines | undefined; runId?: string | undefined; agentRunId?: string | undefined; scheduleFrom?: string | undefined; leaseHolder?: string | undefined; onLeaseLost?: (() => void) | undefined },
  ): boolean {
    // A run a store connection's erasure overlapped (`TriggerStore.erasureOverlapsRun`, from the
    // start of the run that holds the trigger's lease) books STORE_ERASED_RESULT, without its cause
    // or member lines: what it read may have come from that store, and the erasure clears the
    // trigger's fields once. Checked in one transaction with the write, so an erasure that clears
    // them before this write is seen, and one that clears them after it clears what it wrote.
    // lynox's own sentences for a run's end carry nothing the run read, and other paths compare
    // the stored result with them (a plan's takeover, the once-only notice of an ended plan), so
    // they are booked as they are; the run's cause, member lines and refused steps go either way.
    return this.history.underRunErasureFence(id, (overlapped) => {
      if (!overlapped) return this.#bookTaskRun(id, result, status, opts);
      const { cause: _cause, memberNotes: _notes, refused: _refused, ...rest } = opts ?? {};
      return this.#bookTaskRun(id, LYNOX_END_SENTENCES.has(result) ? result : STORE_ERASED_RESULT, status, rest);
    });
  }

  #bookTaskRun(
    id: string, result: string, status: 'success' | 'failed' | 'timeout' | 'stopped' | 'halted' | 'interrupted' | 'not_run' | 'limit_stopped',
    opts?: { noRetry?: boolean | undefined; keepSchedule?: boolean | undefined; retryAt?: string | undefined; endOneShot?: boolean | undefined; cause?: RunCause | undefined; memberNotes?: readonly string[] | undefined; refused?: RunRefusedLines | undefined; runId?: string | undefined; agentRunId?: string | undefined; scheduleFrom?: string | undefined; leaseHolder?: string | undefined; onLeaseLost?: (() => void) | undefined },
  ): boolean {
    // @param opts.leaseHolder Book the run only while this holder holds the trigger's run lease,
    //   in one transaction with the check: for a bulk run, whose loop another engine process may
    //   have taken over. Nothing is booked, and no retry scheduled, when it does not.
    // @param opts.onLeaseLost Called when nothing was booked because the holder no longer holds
    //   the lease, read in the same transaction: `false` alone also means "no retry", so a caller
    //   that tells the owner about the run tells the two apart here.
    const holder = opts?.leaseHolder;
    if (holder !== undefined) {
      const booked = this.history.underTriggerLease(id, holder, () => this.#recordTaskRun(id, result, status, opts));
      if (!booked.held) opts?.onLeaseLost?.();
      return booked.held && booked.value;
    }
    return this.#recordTaskRun(id, result, status, opts);
  }

  #recordTaskRun(id: string, result: string, status: 'success' | 'failed' | 'timeout' | 'stopped' | 'halted' | 'interrupted' | 'not_run' | 'limit_stopped', opts?: { noRetry?: boolean | undefined; keepSchedule?: boolean | undefined; retryAt?: string | undefined; endOneShot?: boolean | undefined; cause?: RunCause | undefined; memberNotes?: readonly string[] | undefined; refused?: RunRefusedLines | undefined; runId?: string | undefined; agentRunId?: string | undefined; scheduleFrom?: string | undefined }): boolean {
    // Written with the status on every run end, cleared when this run has none: a cause is never
    // older than the status it explains.
    const lastRunCause = opts?.cause === undefined ? null : JSON.stringify(opts.cause);
    const task = this.history.getTrigger(id);
    // The schedule was deleted while this run was in flight: deleting removes the row and
    // leaves the run going, so there is nothing left to record the run against.
    if (!task) return false;

    // §0 T1/A5: a PARKED trigger's status is not this method's to write. Three of
    // the five branches below set `status`, and each would end a wait that is
    // still open — the run asked a question, the answer has not arrived, and the
    // trigger must stay `waiting` until something ends the wait deliberately
    // (the run's own un-park, or the expiry sweep). Only the STATUS is withheld:
    // `last_run_at`, the result and `next_run_at` are still recorded, because
    // those describe the run that happened and are true either way.
    //
    // This comparison is also the compile-time consumer §0 G3 names: it is a
    // TS2367 error unless `waiting` is a member of TriggerStatus, so narrowing
    // that union breaks the build here rather than silently disarming the guard.
    // A stop withholds the status for the reason given above; a parked trigger
    // withholds it because its wait is still open. Two causes, one mechanism.
    // A run that never started says nothing about the schedule either (`'not_run'` above).
    // Nor does a run a spending limit stopped (`'limit_stopped'`): the steps before the limit did
    // their work and nothing broke, so a cron keeps its status as after a run that never started.
    const mayWriteStatus = task.status !== 'waiting' && status !== 'stopped' && status !== 'halted' && status !== 'not_run' && status !== 'limit_stopped';
    // A one-shot that did not start keeps its time and stays due; a cron or a watch moves on below.
    const oneShotNotRun = status === 'not_run' && !task.schedule_cron && !task.watch_config;

    // A test run by hand (hand-run-door.ts; decided at dispatch and carried by the run)
    // records what happened and leaves the schedule exactly as it was: no status, no next
    // run, no retry. A one-shot recorded `completed` or `failed` would never fire after the
    // owner stamps it. (The wait sweep, outside any run, decides on the row and records a
    // proposal's expired test question through the same scope.)
    // A webhook trigger is the same case for another reason: its work comes from the events its
    // provider sends, one ledger row each. It has no cron, so
    // the branches below would read it as a one-shot and set it `completed` or `failed` — and a
    // trigger in either state accepts no further delivery.
    const scheduleKept = isHandRunOf(task.id) || task.source === 'webhook' || opts?.keepSchedule === true;
    // Whose workflow this run ran, read now and kept with its end: a reader after the workflow is
    // deleted, loses its record or is taken over still withholds its text (`otherRunOf`).
    const lastRunOf = runOfAtEnd(task, (wf) => this.history.getWorkflowAuthorship(wf));
    // A one-shot that did not start and is not to start again by itself (`opts.endOneShot`): done,
    // and out of the due list. Not a trigger still waiting for an answer: its wait is not ended here.
    // Nor one the owner stopped while its run was going: its status stays as the owner left it.
    const ends = !scheduleKept && oneShotNotRun && opts?.endOneShot === true && task.status !== 'waiting' && task.status !== 'stopped';
    if (scheduleKept || oneShotNotRun) {
      this.history.updateTriggerRunResult(id, {
        lastRunAt: new Date().toISOString(),
        lastRunResult: result.length > MAX_RUN_RESULT_CHARS ? result.slice(0, MAX_RUN_RESULT_CHARS) : result,
        lastRunStatus: status,
        lastRunCause,
        lastRunMemberNotes: opts?.memberNotes,
        lastRunRefused: opts?.refused,
        lastRunOf,
        lastRunId: opts?.runId,
        lastAgentRunId: opts?.agentRunId,
        nextRunAt: !scheduleKept && oneShotNotRun ? (ends ? null : opts?.retryAt) : undefined,
        retryCount: undefined,
      });
      if (ends && task.status !== 'completed') this.history.updateTrigger(id, { status: 'completed' });
      return false;
    }

    const now = new Date();
    // Where the next run is counted from: now, or the start of a run recorded late (`scheduleFrom`).
    const from = opts?.scheduleFrom !== undefined && Number.isFinite(Date.parse(opts.scheduleFrom)) ? new Date(opts.scheduleFrom) : now;
    const truncatedResult = result.length > MAX_RUN_RESULT_CHARS
      ? result.slice(0, MAX_RUN_RESULT_CHARS)
      : result;

    // Determine next_run_at based on trigger type.
    // `undefined` = leave column unchanged. `null` = explicitly clear
    // the column (one-shot trigger reached a terminal state and must NOT
    // be re-selected by getDueTriggers the next tick).
    let nextRunAt: string | null | undefined;
    let retryCount: number | undefined;
    let retrying = false;

    if (task.schedule_cron) {
      // Recurring cron trigger — always compute next run
      nextRunAt = nextOccurrence(task.schedule_cron, from).toISOString();
      // Reset retry count on success
      if (status === 'success') retryCount = 0;
      // Surface the latest run outcome in `status` so silently-failing
      // cron triggers show up in the UI instead of staying 'open' forever.
      // This is derived state, NOT terminal: the cron schedule (not
      // status) keeps determining re-runs, and a subsequent successful
      // run flips status back to 'open' (auto-recovery on next success).
      // The `getDueTriggers` SELECT was widened so cron rows stay in the
      // worker queue even when status='failed' — see
      // run-history-persistence.ts `getDueTriggers`.
      // Guard: don't resurrect a cron that was manually marked
      // 'completed' mid-tick (narrow race between complete() and the
      // finishing tick), nor a one-shot that was `stopped` and later
      // given a schedule — a run of it must not reopen it.
      if (mayWriteStatus && task.status !== 'completed' && task.status !== 'stopped') {
        this.history.updateTrigger(id, { status: status === 'success' ? 'open' : 'failed' });
      }
    } else if (task.watch_config) {
      // Watch trigger — compute next run from interval
      const config = JSON.parse(task.watch_config) as { interval_minutes: number };
      nextRunAt = new Date(from.getTime() + config.interval_minutes * 60_000).toISOString();
      // Reset retry count on success
      if (status === 'success') retryCount = 0;
    } else if (
      (status === 'failed' || status === 'timeout' || status === 'interrupted')
      && task.max_retries
      && (task.retry_count ?? 0) < task.max_retries
      && opts?.noRetry !== true
    ) {
      // Retry with exponential backoff if retries remaining
      retryCount = (task.retry_count ?? 0) + 1;
      retrying = true;
      const backoffMs = Math.min(60_000 * Math.pow(2, retryCount - 1), 30 * 60_000); // 1m, 2m, 4m... cap 30m
      nextRunAt = new Date(now.getTime() + backoffMs).toISOString();
    } else if (status === 'success') {
      // One-shot background trigger — mark as completed on success
      if (mayWriteStatus) this.history.updateTrigger(id, { status: 'completed' });
    } else {
      // One-shot trigger that failed permanently (no max_retries, or
      // retries exhausted). Without this branch `next_run_at` would
      // stay set and `getDueTriggers` would re-select the trigger every
      // worker tick → runaway autonomous LLM spend. Mark it `failed`
      // and clear `next_run_at` so the worker leaves it alone, while
      // last_run_status preserves the actual outcome ('failed' vs
      // 'timeout') for the UI.
      if (mayWriteStatus) {
        this.history.updateTrigger(id, { status: 'failed' });
      } else if ((status === 'stopped' || status === 'halted' || status === 'limit_stopped') && task.status !== 'waiting' && task.status !== 'completed') {
        // Terminal, for the reason in the docstring: this row has no next run and
        // nothing will give it one, so leaving it `open` is a lie the model acts on.
        //
        // ⚠ The `waiting` carve-out is DEFENSIVE rather than live on the stop path: a
        // stop's controller abort makes the run's own `finally` un-park the trigger
        // before it unwinds to here, so this branch sees `waiting` only when that
        // un-park failed and swallowed its error. It is kept because the unit that
        // constructs the state directly is cheap and the failure it guards is silent.
        //
        // `completed` is left as it is: an owner who completed the trigger while its run
        // was going said it is done, and the stop that followed does not undo that.
        // (A permanent FAILURE after complete() still writes `failed` above; only a
        // stop is guarded here.)
        this.history.updateTrigger(id, { status: status === 'stopped' ? 'stopped' : 'completed' });
      }
      // `next_run_at` is cleared regardless: a parked trigger must not become due
      // again on the strength of a run that ended without its answer. What ends
      // its wait is the sweep, not this.
      nextRunAt = null;
    }

    this.history.updateTriggerRunResult(id, {
      lastRunAt: now.toISOString(),
      lastRunResult: truncatedResult,
      lastRunStatus: status,
      lastRunCause,
      lastRunMemberNotes: opts?.memberNotes,
      lastRunRefused: opts?.refused,
      lastRunOf,
      lastRunId: opts?.runId,
      lastAgentRunId: opts?.agentRunId,
      nextRunAt,
      retryCount,
    });
    // A retry is only real where the worker will pick it up: `getDue` leaves out a row
    // completed, stopped, disabled, parked or marked failed while the run went on. A
    // parked row that is answered later runs again, but as the resume of its question,
    // not as this retry. The confirmation gates in `getDue` are not repeated here: a row
    // that loses its confirmation mid-run still reads as retrying.
    // A paused plan is not in `getDue` either, so a retry of it would not run.
    return retrying && task.status !== 'completed' && task.status !== 'stopped'
      && task.status !== 'waiting' && task.status !== 'failed' && task.enabled !== 0 && !isPaused(task);
  }
}

const MAX_RUN_RESULT_CHARS = 10_000;

/**
 * Why a trigger's last run failed or never started, as a cause lynox knows: stored with the run
 * (`last_run_cause`) and never read from its result, which can carry a model's reply or a page's
 * text. Its only strings are the hosts of `read_refused`, each checked for a host's form, and the
 * tables of `overwrite_held`, each checked for a table name's form.
 */
export type RunCause = { kind: 'watch_fetch'; cause: WatchFetchCause } | NotRunRunCause | ReadRefusedReason | OverwriteHeldReason | LimitStopRunCause;

/**
 * Why a trigger's run does not do its work, for the Triggers view (`blocked_reason` in
 * `GET /api/triggers`): a cause, never text, which the view says in its own language. Two
 * meanings in one field: why the next run is held now (a watch the network policy refuses,
 * read at load), or why the last run failed (a stored {@link RunCause}). The first wins. A refused
 * page reaches anyone but the owner without its hosts, its count and whether lynox would ask.
 */
export type BlockedReason = { kind: 'watch_allow_list'; host: string } | { kind: 'watch_deny_all' } | { kind: 'watch_https' } | RunCause
  | { kind: 'read_refused'; only?: true };

/** The run status each kind of stored cause explains; after any other it is not shown. */
const CAUSE_SHOWN_AFTER: Readonly<Record<RunCause['kind'], string>> = { watch_fetch: 'failed', not_run: 'not_run', read_refused: 'failed', overwrite_held: 'failed', limit_stop: 'limit_stopped' };

/**
 * The stored cause of a trigger's last run, or null: none stored, the last run ended in another
 * status than the cause explains, or the column holds anything but a cause lynox writes
 * (`parseWatchFetchCause`, `parseStoredNotRunCause`, `parseReadRefusedReason`, `parseOverwriteHeldReason`).
 */
export function storedRunCause(trigger: { readonly last_run_status?: string | undefined; readonly last_run_cause?: string | undefined }): RunCause | null {
  if (trigger.last_run_cause === undefined) return null;
  let value: unknown;
  try { value = JSON.parse(trigger.last_run_cause); } catch { return null; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v['kind'] === 'watch_fetch') {
    if (trigger.last_run_status !== CAUSE_SHOWN_AFTER.watch_fetch || Object.keys(v).length !== 2 || !Object.hasOwn(v, 'cause')) return null;
    const cause = parseWatchFetchCause(v['cause']);
    return cause === null ? null : { kind: 'watch_fetch', cause };
  }
  if (v['kind'] === 'not_run') {
    // `next` only for a one-shot, and not in a row stored before it existed.
    const withNext = Object.hasOwn(v, 'next');
    if (trigger.last_run_status !== CAUSE_SHOWN_AFTER.not_run || Object.keys(v).length !== (withNext ? 5 : 4) || typeof v['managed'] !== 'boolean' || typeof v['selfHosted'] !== 'boolean') return null;
    // A self-hosted instance has no control plane, so none supplies its model key.
    if (v['managed'] && v['selfHosted']) return null;
    const cause = parseStoredNotRunCause(v['cause']);
    const next = withNext ? parseNotRunNext(v['next']) : undefined;
    if (cause === null || next === null) return null;
    // Support only on an instance lynox hosts, no way out only on a self-hosted one: both come from the same tier.
    if (cause.kind === 'run_limit' && ((cause.way === 'support' && v['selfHosted']) || (cause.way === 'none' && !v['selfHosted']))) return null;
    return { kind: 'not_run', cause, managed: v['managed'], selfHosted: v['selfHosted'], ...(next === undefined ? {} : { next }) };
  }
  if (v['kind'] === 'read_refused') {
    return trigger.last_run_status === CAUSE_SHOWN_AFTER.read_refused ? parseReadRefusedReason(v) : null;
  }
  if (v['kind'] === 'overwrite_held') {
    return trigger.last_run_status === CAUSE_SHOWN_AFTER.overwrite_held ? parseOverwriteHeldReason(v) : null;
  }
  if (v['kind'] === 'limit_stop') {
    return trigger.last_run_status === CAUSE_SHOWN_AFTER.limit_stop ? parseLimitStopRunCause(v) : null;
  }
  return null;
}

const DENY_ALL_REFUSAL = 'Blocked: network access denied for this tool (network_policy=deny-all)';
const ALLOW_LIST_REFUSAL_START = 'Blocked: hostname "';
const ALLOW_LIST_REFUSAL_END = '" not in network allow-list';
const HTTPS_REFUSAL_START = 'Blocked: HTTP not allowed';

/**
 * Why `network_policy` keeps a watch from reading `url`, or null when it may. A watch is a
 * credential-free read, so it gets the `discovery` surface, as every other such read: under
 * `allow-list` a host outside the list is refused, under `deny-all` every host, under `guarded`
 * and `allow-all` it passes. Asked at creation and before every poll, so a watch the policy forbids
 * is neither created nor read, and one created before the policy changed stops being read.
 * The reason is told by the whole refusal, never by a word in it, since a host name can carry one.
 */
export function watchPolicyRefusal(url: string, ctx: HostPolicyContext | undefined): { why: string; wayOut: string; reason: WatchPolicyReason; alsoHttps?: true; shown: BlockedReason | null; privateAddress?: true } | null {
  const refused = (reason: WatchPolicyReason, shown: BlockedReason | null, extra: { alsoHttps?: true; privateAddress?: true } = {}) =>
    ({ ...watchPolicyWordsEn(reason, extra.alsoHttps === true), reason, ...(extra.alsoHttps ? { alsoHttps: true as const } : {}), shown, ...(extra.privateAddress ? { privateAddress: true as const } : {}) });
  try {
    assertHostPolicy(url, { surface: 'discovery' }, ctx);
    return null;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('Blocked: unsupported protocol') || err instanceof TypeError) return refused({ kind: 'protocol' }, null);
    // enforce_https is checked first; when the policy would refuse the https address too, that
    // reason is the one to tell, since switching to https alone would not help, and the way out
    // names both steps.
    if (message.startsWith(HTTPS_REFUSAL_START) && /^http:/i.test(url)) {
      const deeper = watchPolicyRefusal(`https:${url.slice('http:'.length)}`, ctx);
      if (deeper !== null && deeper.shown !== null) return refused(deeper.reason, deeper.shown, { alsoHttps: true });
      // Refused at https for a reason the view has no kind for (a private address, a policy this
      // code does not know): that reason, told as is.
      if (deeper !== null) return deeper;
    }
    if (message === DENY_ALL_REFUSAL) return refused({ kind: 'deny_all' }, { kind: 'watch_deny_all' });
    if (message.startsWith(ALLOW_LIST_REFUSAL_START) && message.endsWith(ALLOW_LIST_REFUSAL_END)) {
      // The host as the allow-list compared it (an IPv6 literal without its brackets), so an
      // operator who copies it adds the entry that matches.
      const host = message.slice(ALLOW_LIST_REFUSAL_START.length, -ALLOW_LIST_REFUSAL_END.length);
      return refused({ kind: 'allow_list', host }, { kind: 'watch_allow_list', host });
    }
    if (message.startsWith(HTTPS_REFUSAL_START)) return refused({ kind: 'https' }, { kind: 'watch_https' });
    // A private address literal (the host check resolves no name): the poll tells it as lynox's
    // own sentence, as a fetch refused for the same reason (`watch-fetch-cause.ts`).
    const privateAddress = message.startsWith('Blocked: private IP address "');
    return refused({ kind: 'other', detail: message.replace(/^Blocked:\s*/, '') }, null, privateAddress ? { privateAddress: true } : {});
  }
}

/**
 * What the Triggers view says about a watch the policy keeps from its page, from the policy as it
 * is now (the poll asks the same): null for a trigger that is no watch, a watch whose page is read,
 * or one refused for a reason only the poll knows.
 */
export function watchRefusedNow(trigger: Pick<TriggerRecord, 'source' | 'watch_config'>, ctx: HostPolicyContext | undefined): BlockedReason | null {
  if (trigger.source !== 'watch' || typeof trigger.watch_config !== 'string') return null;
  let url: unknown;
  try { url = (JSON.parse(trigger.watch_config) as { url?: unknown }).url; } catch { return null; }
  if (typeof url !== 'string' || url === '') return null;
  return watchPolicyRefusal(url, ctx)?.shown ?? null;
}

/** After "its address" or "watch_url": why an address a server may run as a write is not watched (`readAddressWrites`). */
export const WATCH_OVERRIDE_REFUSAL = 'carries a method override (such as `_method=DELETE`) or a GraphQL mutation, which a server may run as a write instead of showing a page.';
