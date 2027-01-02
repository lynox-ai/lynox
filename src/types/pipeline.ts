// === Pipeline ===

import type { ModelTier, ThinkingHint, EffortLevel } from './models.js';
import type { CapabilityContract, ReviewedGrantStamp } from './capability-contract.js';

/**
 * Per-workflow resource bounds for unattended (headless/autonomous) runs — the
 * DoS guard the entry-only `checkPersistentBudget` can't provide (PRD §4.2 S3).
 * Enforced *inside* the run, between steps, by `runManifest`. Stored on the
 * `PlannedPipeline` JSON blob; headless runs apply conservative defaults when a
 * field is unset (`resolveHeadlessLimits`). The primary guard is wall-clock —
 * it terminates a non-terminating run without capping legitimate spend (research
 * workflows are legitimately expensive; spend is bounded by the tenant-level
 * `checkPersistentBudget`, with `maxSpendUsd` an opt-in tighter per-run cap).
 */
export interface WorkflowLimits {
  /** Abort once this much wall-clock elapsed (checked between steps). */
  maxWallClockMs?: number | undefined;
  /** Abort once this many steps have executed (backstop above MAX_STEPS). */
  maxIterations?: number | undefined;
  /** Abort once cumulative run cost exceeds this (opt-in; unset = no per-run cap). */
  maxSpendUsd?: number | undefined;
  /**
   * Max steps of one parallel phase running *concurrently* (backpressure).
   *
   * UNSET (or `Infinity`, the explicit "no limit" sentinel) = unbounded — every
   * step of a phase launches at once (the existing v1.1 behaviour). A MALFORMED
   * value (`0`, negative, `NaN`, `null`) is NOT a way to say unbounded: it is
   * normalized to a real bound by `parallelStepCapFor`, because a limiter that
   * silently disables itself on a bad value is worse than no limiter. This
   * doc-comment used to say "unset (or non-positive) = unbounded", which
   * documented the fail-open as the contract.
   *
   * When set, `runParallel` launches at
   * most this many steps per phase, starting the next as each completes. The
   * phase barrier is preserved: a phase still fully settles before the next
   * begins. Backpressure against unbounded per-phase fan-out: a phase of N
   * independent steps would otherwise launch N concurrent sub-agents (each a
   * live LLM run) — capping bounds instance load + memory. (Workflows validate
   * to ≤ MAX_STEPS=20 steps total; this bounds fan-out *within* a phase.)
   *
   * Distinct from the `workflowBoundExceeded` fields above — those bound
   * spend / iterations / wall-clock *between* steps; this bounds *simultaneous*
   * execution *within* a phase, so it is read directly in `runParallel`, not
   * by `workflowBoundExceeded`.
   */
  maxParallelSteps?: number | undefined;
}

export interface InlinePipelineStep {
  id: string;
  task: string;
  model?: ModelTier | undefined;
  /** Thinking mode hint for this step. Capability-checked at spawn time (e.g. Haiku ignores 'adaptive'). */
  thinking?: ThinkingHint | undefined;
  /** Effort level for this step. */
  effort?: EffortLevel | undefined;
  /** Role for agent specialization. Used by YAML manifests — not exposed to LLM. */
  role?: string | undefined;
  /**
   * Tools this step declared it needs (F2, PRD-COST-CONTROLS-V2 D2). The
   * generator declares the set; the inline runtime grants ONLY these (drawn
   * from the inline-safe pool — a declaration can narrow the pool or opt into
   * `bash`, never widen past it). Absent (legacy manifests) = the pool minus
   * `bash`: bash is never granted silently.
   */
  tools?: string[] | undefined;
  input_from?: string[] | undefined;
  timeout_ms?: number | undefined;
  /**
   * Deterministic-replay pair (captured workflows only). When a step was
   * promoted from a captured tool call, `tool` is the literal tool name and
   * `input_template` the literal input object (with `{{params.<name>}}`
   * placeholders for re-targetable values). At run time the runner substitutes
   * the bound params into `input_template` and instructs the step agent to
   * execute exactly that call — replacing prose re-interpretation with a literal
   * replay. Absent on hand-authored/plan_task steps, which run as prose tasks.
   */
  tool?: string | undefined;
  input_template?: Record<string, unknown> | undefined;
}

export interface PipelineStepResult {
  stepId: string;
  result: string;
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  skipped: boolean;
  skipReason?: string | undefined;
  error?: string | undefined;
}

export interface PipelineResult {
  pipelineId: string;
  name: string;
  /** `stopped_at_limit`: a spending limit stopped the run before a step; not a failure. */
  status: 'completed' | 'failed' | 'rejected' | 'stopped_at_limit';
  /** For `stopped_at_limit`: lynox's own sentence of where it stopped, at which limit and what it cost. */
  stoppedAtLimit?: string | undefined;
  steps: PipelineStepResult[];
  totalDurationMs: number;
  totalCostUsd: number;
  /** Why the run ended before its next step, in lynox's own words, when it was not a step's
   *  failure: today only that an access the workflow depends on ended during the run (1100). */
  endedBecause?: string | undefined;
  /** When a step's reported failure ended the run (`on_failure: stop`, where the step has no entry
   *  in `steps`): lynox's fixed sentence naming that step and where its reason is shown. The reason
   *  itself is the step agent's text and never goes here (U-192 1b). */
  reportedFailure?: string | undefined;
}

/**
 * Pipeline interaction mode.
 * - 'interactive' allows human-in-the-loop tools (ask_user, ask_secret) and
 *   only runs from a live chat session.
 * - 'autonomous' bans those tools at save time and is the only mode the
 *   scheduler / WorkerLoop will run on a cron / API trigger.
 */
export type PipelineMode = 'interactive' | 'autonomous';

export interface PlannedPipeline {
  id: string;
  name: string;
  goal: string;
  steps: InlinePipelineStep[];
  reasoning: string;
  estimatedCost: number;
  createdAt: string;
  executed: boolean;
  /** Template pipelines can be re-executed (for scheduling) */
  template: boolean;
  /**
   * Interaction contract.
   * - 'interactive' = sub-agents may call ask_user / ask_secret; requires a live chat session.
   * - 'autonomous' = no human-in-the-loop tools; eligible for cron / WorkerLoop.
   * Defaulted on read for legacy entries (see `tools/builtin/pipeline.ts#getPipeline`).
   */
  mode: PipelineMode;
  /**
   * Failure strategy of a stored workflow: `'stop'` halts at the first failed
   * step, `'continue'` runs the rest. `'notify'`, which older workflows may
   * carry, runs as `'continue'`. Round-trips for free (the whole pipeline is
   * JSON-stringified by `insertPlannedPipeline`) and is backfilled to `'stop'`
   * on read for legacy rows. It is part of the owner stamp. Headless runs
   * (`runSavedWorkflow`) use it, and so does `run_workflow` with a
   * `workflow_id` when the call gives no `on_failure`; an unattended caller
   * cannot run it with a different value, while a chat may change it for one
   * run. A producer that sets a non-`'stop'` value
   * (the edit-via-chat tool) lands in Slice C; the consumer is wired here so the
   * headless path stops hardcoding `'stop'`.
   */
  on_failure?: 'stop' | 'continue' | 'notify' | undefined;
  /**
   * Re-target schema for the saved workflow — the parameters a caller supplies
   * at run time (`{{params.<name>}}` placeholders resolve against these). Lifted
   * here from the capture's `ProcessRecord.parameters` so a saved template
   * carries its own re-target contract (binding, validation, the run UI form all
   * read it). Round-trips for free — `insertPlannedPipeline` JSON-stringifies the
   * whole pipeline — and is backfilled to `[]` on read for legacy rows
   * (`tools/builtin/pipeline.ts#backfillPlannedPipelineDefaults`).
   */
  parameters: ProcessParameter[];
  /**
   * Capability contract authorising this workflow's headless outbound writes
   * (PRD §4.2). Absent = the safe autonomous-deny default (no outbound writes
   * headless). Stored on this blob (PRD §8.1) so save→confirm→run is one seam;
   * enforced per-tool-call at `isDangerous`. Round-trips for free
   * (`insertPlannedPipeline` JSON-stringifies the whole pipeline); absent on
   * legacy rows. Validated at save by `validateContractAgainstSteps` (every
   * re-targetable param that flows into a tool call must be constrained).
   */
  capabilityContract?: CapabilityContract | undefined;
  /**
   * The acceptance of a `reviewed` contract: who, when, a checksum over what was shown,
   * and the schedule it was given for. Written together with the contract and
   * `confirmedAt` by the grant branch of the scheduling route, in one write. A run
   * passes the contract on only when this is present and its checksum still matches
   * (`decideRunGrant`); `confirmedAt` alone never lifts anything.
   */
  reviewedGrant?: ReviewedGrantStamp | undefined;
  /**
   * First-run-confirm timestamp (PRD §4.2 S2): a human scheduled this workflow, so the
   * WorkerLoop may run it unattended at all. It does not authorise a write — that takes
   * a `reviewed` contract with its stamp (`reviewedGrant`). Also written by the v0→v1
   * content migration for every template, which is why it can never stand in for a
   * stamp.
   */
  confirmedAt?: string | undefined;
  /**
   * Per-workflow DoS bounds for unattended runs (PRD §4.2 S3). Absent fields
   * fall back to conservative headless defaults at run time
   * (`resolveHeadlessLimits`). Round-trips on the blob.
   */
  limits?: WorkflowLimits | undefined;
  /**
   * Content-model schema version of THIS stored definition blob (Move 1, PRD
   * §4.1). Orthogonal to the engine.db DDL `schema_version` TABLE — this versions
   * the JSON CONTENT shape, not the table structure. Optional on the in-memory
   * type because legacy blobs predate it, but AUTHORITATIVE at storage: stamped
   * `CURRENT_PIPELINE_SCHEMA_VERSION` on every native write
   * (`insertPlannedPipeline`) and guaranteed present on every stored row by the
   * boot content-migration (`WorkflowStore.migrateContentSchema`). Backfilled on
   * read for any blob still somehow unstamped. The version-negotiation import
   * validator (Slice 3) refuses a blob whose version is newer-than-known.
   */
  schema_version?: number | undefined;
}

// === Process Capture ===

export type ProcessParameterSource = 'user_input' | 'relative_date' | 'context';

export interface ProcessParameter {
  name: string;
  description: string;
  type: 'string' | 'number' | 'date';
  defaultValue?: unknown;
  source: ProcessParameterSource;
}

export interface ProcessStep {
  order: number;
  tool: string;
  description: string;
  inputTemplate: Record<string, unknown>;
  dependsOn?: number[] | undefined;
}

export interface ProcessRecord {
  id: string;
  name: string;
  description: string;
  sourceRunId: string;
  steps: ProcessStep[];
  parameters: ProcessParameter[];
  createdAt: string;
  promotedToPipelineId?: string | undefined;
}

// === Task Management ===

export type TaskStatus = 'open' | 'in_progress' | 'completed' | 'failed';

/** A TRIGGER's status. The four {@link TaskStatus} values plus two the engine writes:
 *  `waiting` — the parked state of a trigger whose run asked a question and is
 *  waiting for the answer — and `stopped` — a
 *  ONE-SHOT whose run was stopped before it finished (`TaskManager.recordTaskRun`):
 *  by its owner, or because what the run depended on ended (the chat holding its
 *  question was deleted, the mandate that started it ended). `stopped` is
 *  ended like `completed` (never due, not active work) without saying the work was
 *  done; a stopped CRON run keeps its status and its schedule.
 *
 *  Both are ENGINE-ONLY and the widening is deliberately confined to this type. They
 *  are NOT in `VALID_STATUSES` (task-manager.ts), NOT in the `task_update` enum, and
 *  NOT values any caller may pass to `TaskManager.update` — that still rejects them
 *  as invalid statuses, which is the intended contract. `task_list` offers both as
 *  filters. They are written on the engine's own path (`history.updateTrigger` →
 *  `TriggerStore.updateFields`) and read back by the store's queries.
 *
 *  Widening {@link TaskStatus} itself would have widened {@link TaskRecord.status}
 *  along with it — the USER-TODO, which has neither state and must not gain one. */
export type TriggerStatus = TaskStatus | 'waiting' | 'stopped';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';

/** A USER-TODO — project-management work lynox tracks FOR the user (the
 *  "perceive/track" side of the agent loop). Lives in the `tasks` table; NEVER
 *  fired by the WorkerLoop. Split out from the agent-trigger rows in migration
 *  v42 ("Triggers fire workflows; Tasks track user work"). */
export interface TaskRecord {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: string | null;      // 'user', a team-member name, or null
  scope_type: string;
  scope_id: string;
  due_date: string | null;
  tags: string | null;           // JSON array
  parent_task_id: string | null; // one-level subtasks
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  /** Who created it, as a `principalTag`; null (or absent, from an older row) is the owner. */
  created_by?: string | null | undefined;
}

/** What FIRES a trigger (the condition provider) — the clean `source` axis
 *  (Foundation Rework v2, S3-behaviour-a). `webhook`/`inbox_event` are RESERVED,
 *  UNWIRED until P3 wires the receivers. */
export type TriggerSource = 'cron' | 'watch' | 'webhook' | 'inbox_event' | 'manual';

/** What a trigger DOES when it fires — the clean `effect` axis. `run_workflow` /
 *  `run_agent` mint a money-spending Run (→ managed gate/debit); `backup` /
 *  `notify` are deterministic side-effects that mint NO Run. This axis IS the
 *  money-vs-deterministic boundary, made legible in the schema — with one stated
 *  exception: an effect spends money only if it mints a Run, OR gates and debits every
 *  model call it makes one by one. `bulk_judge` is that exception (PRD bulk-loop §3.1):
 *  it calls a model once per target of a bulk run, each call behind its own
 *  `fireBeforeRunGate` and booked by its own `reportMeteredCost`, and mints no Run. `backup`/`notify`
 *  are BUILT-IN effects (fixed capabilities, not user-formable) — distinct in kind
 *  from the user-formable `run_*`, but co-located here as the single dispatch axis.
 *  `bulk_apply` / `bulk_undo` are deterministic too: they write an APPROVED bulk run's
 *  targets (PRD bulk-changes-reversible §3.4/§3.5) and mint no Run. Only the bulk
 *  approval route creates them — `deriveSourceEffect` never yields them, so no
 *  model-settable input (`task_type`, a workflow binding, `task_create`) reaches them.
 *  `bulk_preview` reads an external run's targets and mints no Run either; only the
 *  owner starting or resuming the read arms it. `bulk_judge` reads a judged run's targets
 *  and records a model's verdict per target into its ledger; only the owner's start of a
 *  judged run arms it, never `deriveSourceEffect`. */
export type TriggerEffect = 'run_workflow' | 'run_agent' | 'backup' | 'notify' | 'bulk_apply' | 'bulk_undo' | 'bulk_preview' | 'bulk_judge';
/** The bulk-run effects. `bulk_preview` reads an external run's targets into its ledger
 *  (build plan B §3) and writes nothing to them; only the owner's start or resume of the
 *  read arms it. `bulk_judge` reads and judges, and writes nothing to a target either. */
export type BulkTriggerEffect = Extract<TriggerEffect, 'bulk_apply' | 'bulk_undo' | 'bulk_preview' | 'bulk_judge'>;
/** The bulk effects that write targets. */
export type BulkWriteEffect = Exclude<BulkTriggerEffect, 'bulk_preview' | 'bulk_judge'>;

/** An AGENT-TRIGGER — a rule the WorkerLoop fires to DO work for the user (the
 *  "act" side of the agent loop). Lives in the `triggers` table. Split from
 *  user-TODOs in migration v42. S3-behaviour-a de-conflated the legacy `task_type`
 *  into the two orthogonal typed axes {@link TriggerSource} (what fires it) +
 *  {@link TriggerEffect} (what it does); the WorkerLoop dispatches on `effect`. The
 *  remaining legacy-shaped fields (`schedule_cron`/`watch_config` flattened from
 *  condition_json, `pipeline_id`←target_workflow_id, `assignee`) are TriggerRecord
 *  consumer-projection fields reshaped in the S4 task-cutover — the STORED primitive
 *  (source·effect·condition·target) is already clean. */
/**
 * Whose workflow a trigger's last run ran, recorded at its end (`last_run_member_notes`, as `runOf`):
 * `owner`, one whose maker read as the owner then; `workflow`, one someone with access set up or last
 * changed; `unreadable`, one whose maker could not be read then (gone, no record, a read that failed).
 * None recorded: a run that ran no workflow, or one that ended before this was recorded.
 */
export type RecordedRunOf = 'owner' | 'workflow' | 'unreadable';

/**
 * A run's refused steps, stored with its end (`last_run_member_notes`, as an object). `owner`: the
 * exact block of the owner's lines the run's result holds (`originRunNotice`), which name who set the
 * plan up, a target from what the run read and the owner's way out. `named`, `hidden`: the lines a
 * person with access reads in its place (`grantRunNotice`), with the plan and the target for the
 * person the run is for, without both for anyone else; null: none. `read`: the run was refused a
 * page, and the push to the person it is for left its text out (`taskReadRefusedOwnerReport`).
 * `forMandate`: the grant the run was for, as its push went (`questionMandate`), recorded at the run's
 * end: only that grant reads `named`, whoever edits the plan later; absent: nobody does.
 */
export interface RunRefusedLines {
  readonly owner: string;
  readonly named: string | null;
  readonly hidden: string | null;
  readonly read?: true | undefined;
  readonly forMandate?: string | undefined;
}

export interface TriggerRecord {
  id: string;
  title: string;
  description: string;
  status: TriggerStatus;
  assignee: string | null;      // 'lynox' for fired rows (kept for parity)
  scope_type: string;
  scope_id: string;
  created_at: string;
  updated_at: string;
  /** What fires it — the clean source axis (was the conflated `task_type`). */
  source: TriggerSource;
  /** What it does when fired — the dispatch axis; run_* spend, backup/notify don't. */
  effect: TriggerEffect;
  schedule_cron?: string | undefined;
  next_run_at?: string | undefined;
  last_run_at?: string | undefined;
  last_run_result?: string | undefined;
  last_run_status?: string | undefined;
  /** Why the last run failed, as a stored cause (`RunCause` JSON); read only through `storedRunCause`. */
  last_run_cause?: string | undefined;
  /** The member-connection lines of the last run, apart from its result; absent: none. Only
   *  the owner reads them, and only through `lastRunResultFor`, which no reader of the trigger skips.
   *  The run's own record in the run history is a separate store and not covered by this. */
  last_run_member_notes?: string[] | undefined;
  /** Set where the last run's result may still hold member-connection lines that were never stored
   *  apart: a result from before the lines had their own column, or one whose lines a store erasure
   *  removed. Read like lines by `lastRunResultFor` (anyone but the owner reads the fixed sentence),
   *  but never shown: the owner reads the result as stored. The next run end clears it. */
  last_run_withheld?: true | undefined;
  /** The last run's refused steps as its result holds them (`RunRefusedLines`), stored beside its
   *  member-connection lines; absent: none. Read only through `runEndFor`, never shown. */
  last_run_refused?: RunRefusedLines | undefined;
  /** Whose workflow the last run ran, as its end recorded it (`RecordedRunOf`); absent: no workflow,
   *  or a run ended before it was recorded. Read only by `otherRunOf`, never shown. */
  last_run_of?: RecordedRunOf | undefined;
  /** The lines are the v80 split of an older result (`{"migrated": …}`), not lines a run end wrote. */
  last_run_notes_migrated?: true | undefined;
  /** The `pipeline_runs` id of the last run a `run_workflow` trigger started; absent for every
   *  other effect and a run refused before it started. Leaves the engine only as `last_run_link`,
   *  for a reader who may read that run (`GET /api/triggers`). */
  last_run_id?: string | undefined;
  /** The run history id (`runs.id`) of the model run a `run_agent` or watch trigger's last run was;
   *  absent for every other run. Leaves the engine only as `last_run_link`, for a reader who may
   *  read that run (`GET /api/triggers`). */
  last_agent_run_id?: string | undefined;
  /** When a parked trigger stops waiting (ISO-8601). Set only while `status` is
   *  `waiting`; undefined otherwise. Written by the park, read by the expiry
   *  sweep — see {@link TriggerStatus}. */
  waiting_until?: string | undefined;
  watch_config?: string | undefined;
  max_retries?: number | undefined;
  retry_count?: number | undefined;
  notification_channel?: string | undefined;
  pipeline_id?: string | undefined;
  /** Slice B2: bound param VALUES (JSON object) passed to a scheduled workflow
   *  run — the cron path can't prompt, so the schedule stores them. */
  pipeline_params?: string | undefined;
  /** What the session that created this trigger had taken in: its untrusted-content cause,
   *  or undefined when it had taken in nothing. A run the trigger starts is seeded from it. */
  created_untrusted?: string | undefined;
  /** The model tier the user chose for this trigger's runs, or undefined for no choice.
   *  Only a `run_agent` trigger takes one (a standard run and a watch analysis); a
   *  workflow, backup or notify trigger refuses it. A choice is held to the same
   *  `max_tier` ceiling and blocklist as any tier request, and replaces the background
   *  model and `worker_profile` for that trigger's runs. On a managed pool tier a stored
   *  tier is not applied (`admittedTriggerTier`). */
  model_tier?: ModelTier | undefined;
  /** Slice B2: cron kill-switch (SQLite 0/1). 1 = fires on schedule, 0 = the
   *  worker skips it. Absent = enabled (the column defaults to 1). */
  enabled?: number | undefined;
  /** Human first-run-confirm timestamp for an autonomous agent trigger (the
   *  `run_agent` consent gate — SEC leg of the Triggers primitive). Set once by a
   *  human via the confirm surface; absent = NOT confirmed. A `run_agent` trigger
   *  with no `confirmed_at` is excluded from `getDueTriggers` and refused at
   *  dispatch (never mints an autonomous Run) — the asymmetry that closes the
   *  agent-scheduled injection-amplification hole (`run_workflow` has its own
   *  {@link PlannedPipeline.confirmedAt}; `backup`/`notify` are deterministic and
   *  exempt). Fail-closed: a trigger created by anything other than an explicit
   *  human action lands unconfirmed. */
  confirmed_at?: string | undefined;
  /** Who created this trigger from a request — `owner` or `mandate:<address>`
   *  (request-principal.ts). Absent for rows from before v20 and for triggers the agent
   *  tool or the engine created. Never changes after creation. */
  created_by?: string | undefined;
  /** Who last changed this trigger from a request. A mandate's change clears the stamp. */
  edited_by?: string | undefined;
  /** Who stamped `confirmed_at`. Only the owner stamps. */
  confirmed_by?: string | undefined;
  /** Who wrote this trigger's own text (its title and description), set only where that text is
   *  written: `lynox` when the model wrote it through a tool, the writer's principal tag (`owner`,
   *  `mandate:<address>`) when a person entered it over the API. Absent for rows from before
   *  engine.db v86 and wherever no text was written (a workflow plan named by its workflow).
   *  Unlike {@link created_by} and {@link edited_by}, it says who formulated the text, not who
   *  asked; a stamp, an enable or a takeover leaves it as it is. Not part of the stamp digest. */
  text_by?: string | undefined;
  /** The grant id of the mandate in {@link text_by}, written only together with it. Absent when
   *  `text_by` names no mandate. */
  text_by_mandate_id?: string | undefined;
  /** The grant id of the mandate in {@link created_by}, set with it and never after. Absent
   *  for the owner's triggers and for a mandate's from before engine.db v44: such a mandate
   *  cannot be told live, so it counts as ended. */
  created_mandate_id?: string | undefined;
  /** The last MANDATE that changed this trigger, and its grant id. Unlike {@link edited_by},
   *  neither the owner's stamp nor the owner's edit replaces it. */
  mandate_editor?: string | undefined;
  mandate_editor_id?: string | undefined;
  /** When {@link mandate_editor} last changed it (engine.db v45); absent for a change from
   *  before that version. */
  mandate_edited_at?: string | undefined;
  /** When the last escalation of this trigger started. Set together with
   *  {@link last_escalation_outcome}; absent when it never escalated. */
  last_escalation_at?: string | undefined;
  /** Whether that escalation reached anyone: `delivered` (a channel handed it on),
   *  `not_delivered` (channels were there, none delivered), `no_channel` (none registered),
   *  `unconfirmed` (started, no answer from the channels yet — or none will come). */
  last_escalation_outcome?: 'delivered' | 'not_delivered' | 'no_channel' | 'unconfirmed' | undefined;
  /** Why a `not_delivered` escalation reached nobody: no live push subscription of the owner's
   *  (`no_subscription`), or a send that was tried and did not get through (`send_failed`).
   *  Absent for any other outcome, and for an escalation recorded before this was kept or while
   *  an escalation still went to every device (then its push could reach only someone else's
   *  device, and whether the owner had one is not known). */
  last_escalation_case?: 'no_subscription' | 'send_failed' | undefined;
  /** The chat where that escalation's question (`question`: the run's own chat) or alert
   *  (`alert`: the escalation's chat) stands. Absent for an alert that had none (no thread store,
   *  a mandate's thread) and for an escalation recorded before this was kept. A route names it
   *  only while that chat exists. */
  last_escalation_chat?: { threadId: string; kind: 'question' | 'alert' } | undefined;
  /** The bulk run a `bulk_apply` / `bulk_undo` trigger writes (or a `bulk_preview`
   *  trigger reads), from `condition_json.run_id`. Set only by the bulk approval route
   *  and, for a preview, the external bulk plan. */
  bulk_run_id?: string | undefined;
  /** When the plan was paused because a mandate it depends on provably ended (unix seconds,
   *  `plan-pause.ts`); absent when it is not paused. Only the takeover clears it. */
  paused_at?: number | undefined;
  /** The `next_run_at` the plan had when it was paused, for display. */
  paused_due_at?: string | undefined;
  /** The mandate marks the owner took over (`plan-takeover.ts`), as they stood: creator and last
   *  mandate editor, each as tag, grant id and time. Absent when nothing was taken over. */
  covered_created_by?: string | undefined;
  covered_created_id?: string | undefined;
  covered_created_at?: string | undefined;
  covered_edited_by?: string | undefined;
  covered_edited_id?: string | undefined;
  covered_edited_at?: string | undefined;
  /** Who ended, as stored: a JSON list read by `pausedForOf` (`plan-pause.ts`). */
  paused_for?: string | undefined;
}
