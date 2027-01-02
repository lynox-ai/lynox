import { randomUUID } from 'node:crypto';
import { WORKFLOW_STOPPED_ERROR, WORKFLOW_CALLER_ENDED_ERROR, WORKFLOW_QUESTION_UNANSWERED_ERROR, WORKFLOW_QUESTION_NOT_ASKED_ERROR, WORKFLOW_QUESTION_THREAD_DELETED_ERROR, workflowBoundError } from './workflow-stop.js';
import { pinnedModelOfConfig } from '../core/profile-pair.js';
import { isProvisionedInstance } from '../core/wire-capture.js';
import { join } from 'node:path';
import type { ModelTier, LynoxUserConfig, ToolEntry, CapabilityContract, WorkflowLimits, SecretStoreLike, ChangesetWriter } from '../types/index.js';
import { grantIdOf } from '../types/capability-contract.js';
import { getActiveProvider } from '../core/llm-client.js';
import { resolveRunModel, effectiveTierModelId } from '../core/tier-resolver.js';
import { calculateCost } from '../core/pricing.js';
import { checkSessionBudget, adjustSessionCost, checkPersistentBudget, budgetNoteRef, SessionCeilingError } from '../core/session-budget.js';
import type { SessionCounters } from '../types/agent.js';
import type { IMemory } from '../types/memory.js';
import { loadAgentDef } from './agent-registry.js';
import { buildStepContext, contextForEventRun, resolveTaskTemplate, resolveInputTemplate } from './context.js';
import { runStepsIssue } from './template-refs.js';
import { shouldRunStep, buildConditionContext } from './conditions.js';
import { spawnViaAgent, spawnMock, spawnInline, spawnPipeline, stepSpendOnThrow, undeclaredInlineStepTier, headlessStepModelOverride, resolveStepSlotCreds, type SubAgentPromptHandles, type StepToolRecorder, type RunTaint, type ChatOrigin, type StepSpawnResult } from './runtime-adapter.js';
import { computePhases } from './graph.js';
import { currentRunGroup, openRunGroup } from '../core/run-group.js';
import type { Manifest, RunState, RunHooks, GateAdapter, AgentOutput, ManifestStep } from '../types/orchestration.js';
import { GateRejectedError, GateExpiredError, GateSkippedError, NestedLimitStopError, StepBudgetCapError, StepReadRefusedError, StepReportedFailureError, StepReplayRefusedError, StepRunLimitError, isLimitStopError, LIMIT_STOP_ERRORS, LIMIT_STOPPED_RUN, limitStopOf, type LimitStop, type LimitStopKind } from '../types/orchestration.js';
import type { RunHistory } from '../core/run-history.js';
import { PromptBudget, promptBudgetLimit } from './prompt-budget.js';
import { DEFAULT_RESULT_BYTES, truncateResult } from './result-truncate.js';
import { maxStepsFor, parallelStepCapFor, PRE_APPROVE_REMOVED } from './validate.js';
import { NestedRunEndedError, WORKFLOW_ENDED_MID_RUN_ERROR, WORKFLOW_END_CHECK_FAILED_ERROR, WORKFLOW_ERASED_CHECK_FAILED_ERROR, WORKFLOW_ERASED_MID_RUN_ERROR, authorRefusal, erasedSource, heldSource, isAuthorStop, sourceRefusal, type RunSource } from './run-source.js';
import { childFilingContext } from '../core/approval-filing.js';
import { OWNER_PRINCIPAL } from '../core/request-principal.js';

export { loadManifestFile, validateManifest } from './validate.js';

export interface RunManifestOptions {
  /** What the run executes, and so whose access it depends on (`run-source.ts`). Required, with
   *  no default, so every caller decides; `runManifest` refuses a source that may not run. */
  source: RunSource;
  agentsDir?: string | undefined;
  /** The run's id, minted by the caller instead of here. A route that holds a claim on
   *  this run has to know the id BEFORE the run starts — the claim is taken first, and a
   *  run that throws before answering leaves nothing to look the id up by. Absent: minted
   *  below, which is every other caller. */
  runId?: string | undefined;
  gateAdapter?: GateAdapter | undefined;
  hooks?: RunHooks | undefined;
  mockResponses?: Map<string, string> | undefined;
  parentTools?: ToolEntry[] | undefined;
  parentToolContext?: import('../types/index.js').ToolContext | undefined;
  /**
   * The calling session's memory scopes. Inline steps run the parent's task and memory tools,
   * which filter by `agent.activeScopes`, so each step agent inherits these. Absent for headless
   * runs, which have no calling session.
   */
  parentActiveScopes?: import('../types/index.js').MemoryScopeRef[] | undefined;
  /**
   * Who started the run. Every step agent is built for it, so a mandate's step runs under
   * the mandate's lock — its tool list is the parent's filtered one already, and the
   * principal is what also refuses the protected secrets and stamps the step's writes
   * (PRD customer-granted-operator-access D1, §3.13 E5). Absent = the owner: this is the
   * public `runManifest` API, and its one default. Every engine entrypoint goes through
   * `buildRunCtx`, which requires it.
   */
  principal?: import('../core/request-principal.js').RequestPrincipal | undefined;
  cachedOutputs?: Map<string, AgentOutput> | undefined;
  depth?: number | undefined;
  runHistory?: RunHistory | undefined;
  parentRunId?: string | undefined;
  /**
   * 2a: the saved-workflow id this run executes (undefined for ad-hoc/inline
   * runs). Threaded here so the orchestrator's start-INSERT stamps the run→
   * workflow linkage (Slice-C2 "Fix in chat" / diagnose) — previously the
   * tool-layer `persistPipelineRun` carried it, but the pipeline_runs writer
   * now lives in `runManifest`.
   */
  workflowId?: string | undefined;
  autonomy?: import('../types/index.js').AutonomyLevel | undefined;
  /**
   * Parent session's prompt callbacks. When provided, sub-agents in this run
   * inherit the ability to call ask_user / ask_secret; their prompts are
   * tagged with the originating step's id + task. Omit for autonomous runs.
   */
  parentPrompt?: SubAgentPromptHandles | undefined;
  /**
   * The workflow name to put on this run's prompts, when it is not
   * `manifest.name`. Exists for SYNTHETIC manifests: `spawnPipeline` builds a
   * sub-manifest called `<stepId>-sub`, which is a machine id the user has never
   * seen — naming it in a confirmation dialog is worse than naming the workflow
   * they actually started. Omit and `manifest.name` is used.
   */
  originWorkflowName?: string | undefined;
  /**
   * Per-run prompt budget. When omitted, a fresh PromptBudget is created from
   * the parent's existing budget (sub-pipelines inherit) or from the user
   * config / default. Pipelines without parentPrompt skip budgeting entirely.
   */
  promptBudget?: PromptBudget | undefined;
  /**
   * IANA timezone for the human user. Forwarded to each pipeline sub-agent so
   * times the agent surfaces (e.g. `task_create run_at`) reference the user's
   * wallclock instead of UTC. Read by the pipeline tool from
   * `parentAgent.userTimezone`.
   */
  userTimezone?: string | undefined;
  /**
   * Parent Session's counters object. When the pipeline tool is invoked
   * from a chat turn, this points at the Session's `_sessionCounters` so
   * step costs roll into the same per-Session budget the parent agent +
   * spawned sub-agents share. Optional for headless callers (worker-loop
   * scheduled runs, ad-hoc validate-and-run paths) — they pass their own
   * fresh counters object so cost still has somewhere to land.
   */
  parentSessionCounters?: SessionCounters | undefined;
  /**
   * Parent agent's memory backend. Threaded into `spawnInline` /
   * `spawnPipeline` so the constructed sub-agent's `agent.memory` is
   * non-null and the memory_* tool handlers can actually read/write. PR
   * #548 added the tools to the inline allowlist but left this wiring
   * absent — workflows silently degraded with "Memory is not configured
   * for this agent." until 2026-05-23 live verification caught it.
   *
   * Optional: omitted by headless callers (worker-loop runs without a
   * parent agent context, ad-hoc validate-and-run paths) and by sub-
   * pipelines whose parent run had no memory configured to begin with.
   */
  parentMemory?: IMemory | null | undefined;
  /**
   * Capability contract authorising this run's headless outbound writes.
   * RESERVED SEAM (Slice A1): threaded `runManifest` → spawners → `new Agent`
   * → carried beside `autonomy` at the `isDangerous` enforcement
   * point, but A1 attaches no enforcement logic — `undefined`/`null` = the safe
   * autonomous-deny default (PRD §4.2 S7). Slice B fills the shape + enforces.
   */
  capabilityContract?: CapabilityContract | undefined;
  /**
   * Set only beside a reviewed grant: confirms that a `{{params…}}` value in a step's task is
   * exactly the value the person accepted, so it goes in without the untrusted-data boundary
   * (`resolveTaskTemplate`). Threaded into nested pipelines, where it confirms the same way —
   * a value that changed on the way is not confirmed and keeps the boundary.
   */
  isAcceptedParam?: ((path: string, value: unknown) => boolean) | undefined;
  /**
   * Keep the run's params out of what a step agent reads (its `context`), while the step's task
   * and captured call still resolve from them, and fence every earlier step's output it reads.
   * Set for a run a webhook event started: its params are a third party's values, and a step
   * should meet them only where its task names them, fenced as untrusted;
   * an earlier step's output can carry them on. A step that needs a value its task does
   * not name no longer has it: nothing makes that step fail, so its agent may go on without it.
   * The workflow has to name the value in the task.
   */
  paramsKeptFromSteps?: boolean | undefined;
  /**
   * How a run under an accepted grant was started (`startedVia` of its origin, which
   * `runGuardedSavedWorkflow` hands to `runSavedWorkflow`), written to
   * `pipeline_runs.started_via` beside the contract's grant (`workflow_grant_id`). Top-level only: a nested
   * pipeline writes `nested:<parent run id>` instead. Ignored when the run carries no grant.
   */
  startedVia?: string | undefined;
  /**
   * Sees every tool call a top-level step's own agent makes, whether or not a
   * RunHistory records it. The saved-workflow run report reads refused and
   * possibly-landed writes from it. Not threaded into nested pipelines.
   */
  observeToolCall?: StepToolRecorder | undefined;
  /**
   * Per-workflow DoS bounds enforced *inside* this run, between steps (PRD §4.2
   * S3). Set only by the headless saved-workflow path (`runSavedWorkflow`), with
   * conservative defaults applied there; sub-pipelines + in-session runs omit it
   * (undefined = no run-level bound, only the existing per-step/session guards).
   */
  limits?: WorkflowLimits | undefined;
  /**
   * Parent agent's SecretStore, threaded into each step sub-agent's
   * `new Agent({ secretStore })` so a workflow step's tools resolve `secret:NAME`
   * refs against the vault AND the fail-loud unresolved-secret guard (agent.ts)
   * fires. Set by the in-session `run_workflow` tool from `agent.secretStore`
   * (mirrors how `spawn_agent` threads `parentAgent.secretStore`). Absent for
   * non-`run_workflow` entries (headless saved-workflow, ad-hoc tests) →
   * unchanged pre-fix behaviour (the step agent's `secretStore` stays undefined).
   */
  secretStore?: SecretStoreLike | undefined;
  /**
   * Run-level untrusted-content accumulator (see {@link RunTaint} in
   * runtime-adapter.ts). Created per run by the pipeline entrypoints — seeded
   * from the calling agent in-session, clean for headless runs — and MUTATED by
   * the real step spawners (inline / named-agent; `spawnMock` never touches
   * it): an armed accumulator arms each step agent's sticky
   * latch before send, and each finished step folds what it saw back in. This
   * is the cross-STEP counterpart of spawn.ts's parent↔child taint seed; a
   * nested sub-pipeline shares the same object so taint crosses nesting levels.
   * Absent (ad-hoc tests, legacy callers) = pre-fix behaviour: steps start clean.
   */
  runTaint?: RunTaint | undefined;
  /**
   * The scope whose abort may reach this run's step agents — a session's, or a run's own.
   *
   * ⚠ Absent for the library Run button and the HTTP re-target, which have no calling
   * agent to source it from. The worker loop's SCHEDULED pipeline has no session either;
   * it builds a scope of its own per run, which the owner's stop aborts (see
   * `stopSignal`). A process-wide set is not the fallback: it is what let a stop in one
   * thread abort another thread's agents.
   *
   * ⚠ An earlier version said "headless or worker-driven". Half wrong: a worker path that
   * runs an agent turn has a session with a scope, and so does the interactive
   * `run_workflow`. For a while neither supplied it, which made the whole step half dead
   * code. See `AbortScope`.
   */
  abortScope?: import('../types/config.js').AbortScope | undefined;
  /**
   * Aborted when the run's OWNER stopped it — and for nothing else: the caller aborts it
   * only for an explicit stop, never for a shutdown or a deadline. Read before each step, and
   * by a step that fails while it is aborted, which ends the run rather than carrying on
   * under `on_failure: 'continue'` — also when that step was the last one. It does not interrupt a step by itself:
   * ending the step agents in flight is `abortScope`'s job, so a caller passes both.
   */
  stopSignal?: AbortSignal | undefined;
  /**
   * Aborted when the run that started this one ended, whatever ended it (a chat's stop, its time
   * limit, the timeout of the step that ran it). Read where `stopSignal` is read, after it, so an
   * owner's stop keeps its own cause; the run then starts no further step and ends with
   * {@link WORKFLOW_CALLER_ENDED_ERROR}. Set by the in-session path, which has no owner-only stop,
   * and by the worker's scheduled run for a run that no longer holds its lease (with `endError`).
   */
  endSignal?: AbortSignal | undefined;
  /** What the run ends with when `endSignal` ends it, in place of {@link WORKFLOW_CALLER_ENDED_ERROR}. */
  endError?: string | undefined;
  /**
   * The question channel's state, for a scheduled run whose steps may ask its owner (PRD 3b-2
   * §4.5, G5): a question that went unanswered halts the run, after the owner's stop, and the
   * time spent waiting for answers does not count against the wall clock. Absent for every run
   * that cannot ask.
   */
  questionWait?: import('../core/workflow-questions.js').WorkflowQuestionWait | undefined;
  /**
   * The question channel of the run that holds this nested one (`spawnPipeline`), read only by
   * the check before a step: a question of that run that went unanswered, or was withdrawn with
   * its deleted chat, starts no further sub-step either. Not `questionWait`: this run asks nothing
   * and keeps its own wall clock, and the check on a run that asks stays on that field.
   */
  heldQuestionWait?: import('../core/workflow-questions.js').WorkflowQuestionWait | undefined;
  /**
   * The chat the run was started from, for private mode: every step agent of the run, nested
   * pipelines included, gets its thread as `originThreadId` and reads its private mode live
   * (see {@link ChatOrigin}). Absent for a run no chat started — scheduled, headless, the Run
   * button — whose steps then behave as before.
   */
  chatOrigin?: ChatOrigin | undefined;
  /**
   * The review of the chat run that started this one, as the writer view its own tools get
   * (`IAgent.changeset`): every step agent of the run, nested pipelines included, saves and
   * records its writes in it, and refuses a move under it. Absent for a run no chat started,
   * or a chat without a review — whose steps then behave as before.
   */
  parentChangeset?: ChangesetWriter | undefined;
}

/**
 * The options a run carries once it has started: the public default of `principal` (absent = the
 * owner) is resolved once, where the run is entered (`runManifest`), so no step inside it can read
 * an absent one and fall back somewhere else (register 1173). Every step spawner is handed this
 * principal, and the census (`principal-sites.test.ts`) checks by type that it is never undefined.
 */
export type StartedRunOptions = RunManifestOptions & { principal: import('../core/request-principal.js').RequestPrincipal };

/**
 * Inputs to {@link buildRunCtx}. `autonomy` is a **required key** (value may be
 * `undefined`) so every call site must consciously decide the run's permission
 * posture — the headless saved-workflow path passes `'autonomous'`, in-session
 * callers inherit the parent agent's autonomy. This is the structural guard
 * against the C1 drift class (a `runManifest` call that silently omits autonomy
 * → a headless step with no approver → silent `DANGEROUS_BASH` denial).
 */
export interface RunCtxInput {
  /** See `RunManifestOptions.source`. */
  source: RunSource;
  autonomy: import('../types/index.js').AutonomyLevel | undefined;
  parentTools?: ToolEntry[] | undefined;
  parentToolContext?: import('../types/index.js').ToolContext | undefined;
  parentActiveScopes?: import('../types/index.js').MemoryScopeRef[] | undefined;
  /** See `RunManifestOptions.principal`. Required here, unlike there: every entrypoint of the
   *  engine names whom its run is for, the owner included (1055). */
  principal: import('../core/request-principal.js').RequestPrincipal;
  parentMemory?: IMemory | null | undefined;
  userTimezone?: string | undefined;
  parentPrompt?: SubAgentPromptHandles | undefined;
  parentSessionCounters?: SessionCounters | undefined;
  runHistory?: RunHistory | undefined;
  runId?: string | undefined;
  hooks?: RunHooks | undefined;
  capabilityContract?: CapabilityContract | undefined;
  isAcceptedParam?: ((path: string, value: unknown) => boolean) | undefined;
  paramsKeptFromSteps?: boolean | undefined;
  startedVia?: string | undefined;
  observeToolCall?: StepToolRecorder | undefined;
  limits?: WorkflowLimits | undefined;
  secretStore?: SecretStoreLike | undefined;
  workflowId?: string | undefined;
  runTaint?: RunTaint | undefined;
  /**
   * The scope whose abort may reach this run's step agents — a session's, or a run's own.
   *
   * ⚠ Absent for the library Run button and the HTTP re-target, which have no calling
   * agent to source it from. The worker loop's SCHEDULED pipeline has no session either;
   * it builds a scope of its own per run, which the owner's stop aborts (see
   * `stopSignal`). A process-wide set is not the fallback: it is what let a stop in one
   * thread abort another thread's agents.
   *
   * ⚠ An earlier version said "headless or worker-driven". Half wrong: a worker path that
   * runs an agent turn has a session with a scope, and so does the interactive
   * `run_workflow`. For a while neither supplied it, which made the whole step half dead
   * code. See `AbortScope`.
   */
  abortScope?: import('../types/config.js').AbortScope | undefined;
  /**
   * Aborted when the run's OWNER stopped it — and for nothing else: the caller aborts it
   * only for an explicit stop, never for a shutdown or a deadline. Read before each step, and
   * by a step that fails while it is aborted, which ends the run rather than carrying on
   * under `on_failure: 'continue'` — also when that step was the last one. It does not interrupt a step by itself:
   * ending the step agents in flight is `abortScope`'s job, so a caller passes both.
   */
  stopSignal?: AbortSignal | undefined;
  /**
   * Aborted when the run that started this one ended, whatever ended it (a chat's stop, its time
   * limit, the timeout of the step that ran it). Read where `stopSignal` is read, after it, so an
   * owner's stop keeps its own cause; the run then starts no further step and ends with
   * {@link WORKFLOW_CALLER_ENDED_ERROR}. Set by the in-session path, which has no owner-only stop.
   */
  endSignal?: AbortSignal | undefined;
  /** See `RunManifestOptions.endError`. */
  endError?: string | undefined;
  /** See `RunManifestOptions.questionWait`. */
  questionWait?: import('../core/workflow-questions.js').WorkflowQuestionWait | undefined;
  /** See `RunManifestOptions.chatOrigin`. */
  chatOrigin?: ChatOrigin | undefined;
  /** See `RunManifestOptions.parentChangeset`. */
  parentChangeset?: ChangesetWriter | undefined;
}

/**
 * Build a *complete* {@link RunManifestOptions} for a pipeline run — the single
 * chokepoint every entrypoint routes through (`executeInlineSteps`,
 * `executePipelineById`, `runSavedWorkflow`, the retry path). Owning the object
 * construction here means no call site can drop a field (the `parentTools` /
 * `parentToolContext` / `userTimezone` drift class): every key is emitted
 * explicitly, and `autonomy` is required on the input. A contract test asserts
 * each entrypoint passes its options through this builder.
 *
 * Billing-agnostic by design: it shapes options only and fires no credit hook —
 * the in-Session path already bills via `Session.run` and the headless path via
 * `runGuardedSavedWorkflow`, so adding a wrapper here would double-bill
 * (prd-review A3).
 */
export function buildRunCtx(input: RunCtxInput): StartedRunOptions {
  return {
    source: input.source,
    autonomy: input.autonomy,
    parentTools: input.parentTools,
    parentToolContext: input.parentToolContext,
    parentActiveScopes: input.parentActiveScopes,
    principal: input.principal,
    parentMemory: input.parentMemory ?? null,
    userTimezone: input.userTimezone,
    parentPrompt: input.parentPrompt,
    parentSessionCounters: input.parentSessionCounters,
    runHistory: input.runHistory,
    runId: input.runId,
    hooks: input.hooks,
    capabilityContract: input.capabilityContract,
    isAcceptedParam: input.isAcceptedParam,
    paramsKeptFromSteps: input.paramsKeptFromSteps,
    startedVia: input.startedVia,
    observeToolCall: input.observeToolCall,
    limits: input.limits,
    secretStore: input.secretStore,
    workflowId: input.workflowId,
    runTaint: input.runTaint,
    abortScope: input.abortScope,
    stopSignal: input.stopSignal,
    endSignal: input.endSignal,
    endError: input.endError,
    questionWait: input.questionWait,
    chatOrigin: input.chatOrigin,
    parentChangeset: input.parentChangeset,
  };
}

/** Whether the owner stopped the run; if so, end it as stopped. */
function stoppedByOwner(options: RunManifestOptions, state: RunState): boolean {
  if (options.stopSignal?.aborted !== true) return false;
  // A run that already ended on a cause of its own keeps it: a sibling step that failed or
  // was rejected in the same phase is the run's outcome, and reading it as the stop would
  // drop the escalation and the retry it is owed. The stop still ends the run.
  if (state.status !== 'running') return true;
  state.status = 'failed';
  state.error = WORKFLOW_STOPPED_ERROR;
  state.completedAt = new Date().toISOString();
  return true;
}

/** Whether the run that started this one ended; if so, end this one with that cause. */
function endedWithCaller(options: RunManifestOptions, state: RunState): boolean {
  if (options.endSignal?.aborted !== true) return false;
  if (state.status !== 'running') return true;
  state.status = 'failed';
  state.error = options.endError ?? WORKFLOW_CALLER_ENDED_ERROR;
  state.completedAt = new Date().toISOString();
  return true;
}

/**
 * Whether the run lacks an answer it asked for — a question that went unanswered until its TTL
 * ran out, one that could not be put to the owner, or one withdrawn with its deleted thread; if so, end the run with that cause (PRD
 * 3b-2 §4.5). Checked after `stoppedByOwner`: a stop wins. A run that already
 * ended on a cause of its own keeps it, as with the stop.
 */
function questionUnanswered(options: RunManifestOptions, state: RunState): boolean {
  // A nested run reads the channel of the run that holds it (`heldQuestionWait`).
  const wait = options.questionWait ?? options.heldQuestionWait;
  if (wait?.unanswered !== true) return false;
  if (state.status !== 'running') return true;
  state.status = 'failed';
  const because = wait.unansweredBecause;
  state.error = because === 'not_asked' ? WORKFLOW_QUESTION_NOT_ASKED_ERROR
    : because === 'thread_deleted' ? WORKFLOW_QUESTION_THREAD_DELETED_ERROR
    : WORKFLOW_QUESTION_UNANSWERED_ERROR;
  state.completedAt = new Date().toISOString();
  return true;
}

/**
 * Per-workflow DoS guard (PRD §4.2 S3). Returns an abort reason, or null when
 * within bounds / unbounded. Primary guard is wall-clock — it terminates a
 * non-terminating run without capping legitimate (research) spend. `iterations`
 * = steps executed so far (a backstop above MAX_STEPS); `maxSpendUsd` is the
 * opt-in tighter per-run cap on top of the tenant-level `checkPersistentBudget`.
 *
 * **Granularity (no silent cap):** the guard is evaluated at STEP/PHASE
 * boundaries (before each sequential step, before each parallel phase), so it
 * bounds the common shape — a linear captured workflow runs one step per phase,
 * so the wall-clock/spend/step bound is re-checked before every step. It does
 * NOT interrupt work already in flight: a single long-running step, or a single
 * *wide* parallel phase (independent steps with no `input_from`, all launched
 * together), is bounded instead by that step's own `timeout_ms`, the agent's
 * per-spawn iteration cap, and the per-step `checkSessionBudget` — not by this
 * guard. Exported for direct unit testing of each bound.
 */
export function workflowBoundExceeded(
  limits: WorkflowLimits | undefined,
  startMs: number,
  iterations: number,
  stepCounters: SessionCounters,
): string | null {
  if (!limits) return null;
  if (limits.maxIterations !== undefined && iterations >= limits.maxIterations) {
    return workflowBoundError('step', String(limits.maxIterations));
  }
  if (limits.maxWallClockMs !== undefined && Date.now() - startMs > limits.maxWallClockMs) {
    return workflowBoundError('wall-clock', `${Math.round(limits.maxWallClockMs / 1000)}s`);
  }
  if (limits.maxSpendUsd !== undefined && stepCounters.costUSD > limits.maxSpendUsd) {
    return workflowBoundError('spend', `$${limits.maxSpendUsd.toFixed(2)}`);
  }
  return null;
}

const MAX_PIPELINE_DEPTH = 3;

function getExecutionMode(m: Manifest): 'sequential' | 'parallel' {
  if (m.manifest_version === '1.0') return 'sequential';
  return m.execution ?? 'parallel';
}

/**
 * Refuse a manifest whose approval gates this run cannot enforce.
 *
 * A declared gate reads as "this needs approval", so a gate that is silently not applied is the
 * dangerous failure: the step runs as if nobody had asked for one. Three cases, all checked
 * before the first step:
 *  - a `gate_points` entry that names no step in the manifest, which can never match;
 *  - no `gateAdapter` on this run: nothing can ask anyone, so `gate_points` and `tool_gates`
 *    would both be skipped;
 *  - `tool_gates` on a step whose runtime does not apply them. Only the `agent` runtime wraps
 *    tools with the adapter; `inline` and `pipeline` steps build their tools without it, so
 *    an adapter on the run does not help them.
 *
 * The adapter and runtime cases are refused at run time rather than in `validateManifest`
 * because the declaration itself is valid: a caller that passes an adapter gets gates on the
 * paths that apply them. Manifests built
 * inside this package (`buildManifest`, the nested pipeline manifest) declare neither field.
 */
function assertGatesEnforceable(manifest: Manifest, hasGateAdapter: boolean): void {
  const name = manifest.name ?? '(unnamed)';
  const gatePoints = manifest.gate_points ?? [];
  // A gate point is matched against step ids by exact string, so a typo is a gate that never
  // fires: the same silent skip as a missing adapter, with the adapter present.
  const stepIds = new Set(manifest.agents.map((s) => s.id));
  const unknown = gatePoints.filter((id) => !stepIds.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `Manifest "${name}" declares gate_points for step ids that do not exist (${unknown.join(', ')}), ` +
      `so those gates would never fire. Steps in this manifest: ${[...stepIds].join(', ')}. ` +
      `Correct the ids or remove them from gate_points.`,
    );
  }
  if (!hasGateAdapter) {
    if (gatePoints.length > 0) {
      throw new Error(
        `Manifest "${name}" declares gate_points (${gatePoints.join(', ')}) but this run has no gateAdapter, ` +
        `so no approval could be asked for and the gates would be skipped. ` +
        `Pass a gateAdapter to runManifest, or remove gate_points.`,
      );
    }
  }
  for (const step of manifest.agents) {
    const toolGates = step.tool_gates ?? [];
    if (toolGates.length === 0) continue;
    if (step.runtime !== 'agent') {
      throw new Error(
        `Step "${step.id}" in manifest "${name}" declares tool_gates (${toolGates.join(', ')}) on the ` +
        `"${step.runtime}" runtime, which does not apply them, so those tools would run without approval. ` +
        `Use runtime "agent" for gated tools, or remove tool_gates from this step.`,
      );
    }
    if (!hasGateAdapter) {
      throw new Error(
        `Step "${step.id}" in manifest "${name}" declares tool_gates (${toolGates.join(', ')}) but this run ` +
        `has no gateAdapter, so those tools would run without approval. ` +
        `Pass a gateAdapter to runManifest, or remove tool_gates from this step.`,
      );
    }
  }
}

/**
 * Refuse `tool_gates` naming a tool the step's agent definition does not define.
 *
 * The `agent` runtime gates a tool by wrapping it in the list built from the definition, so a
 * name that matches nothing there is a declared approval that never applies: a typo, or a tool
 * the step gets from elsewhere. The provider-side `web_search` is one; the Agent can add it
 * itself (see `builtinTools` in `core/agent.ts`), outside that list, so it cannot be wrapped.
 *
 * Checked before the run starts, with the other gate checks, because the definitions do not
 * depend on any step's output: refusing at the step would come after earlier steps had acted.
 * Skipped when `mockResponses` is set, since every step then goes to `spawnMock` and no tool runs.
 */
async function assertToolGatesWrappable(manifest: Manifest, agentsDir: string): Promise<void> {
  for (const step of manifest.agents) {
    const gated = step.tool_gates ?? [];
    if (step.runtime !== 'agent' || gated.length === 0) continue;
    const agentDef = await loadAgentDef(step.agent, agentsDir);
    const defined = new Set((agentDef.tools ?? []).map((t) => t.name));
    const ungatable = gated.filter((name) => !defined.has(name));
    if (ungatable.length > 0) {
      throw new Error(
        `Step "${step.id}" declares tool_gates for ${ungatable.join(', ')}, which agent "${agentDef.name}" ` +
        `does not define, so no approval could be applied to them. Gate only tools listed in the agent ` +
        `definition.`,
      );
    }
  }
}

/**
 * Runs a manifest. Inside a run (a workflow started from chat, a nested pipeline) it reports in
 * that run's group. Started outside any run (a schedule, a trigger, the HTTP run route) it is a
 * run of its own and opens a group named by its run id, so its steps' spend and its own report
 * (`saved-workflow-runner.ts`, keyed by the same id) share one.
 */
export function runManifest(
  manifest: Manifest,
  config: LynoxUserConfig,
  options: RunManifestOptions,
): Promise<RunState> {
  // Before anything of the run exists: a run that may not start leaves no row and runs no step.
  // A caller outside the type system (a cast, a test) that names no source is refused the same way,
  // and so is a source whose check throws (the store of mandate ends is read synchronously): as a
  // rejection, never a throw out of this non-async function.
  let refused: string | undefined;
  try {
    refused = (options as Partial<RunManifestOptions> | undefined)?.source === undefined
      ? 'A run must say what it runs, so it did not run.'
      : sourceRefusal(options.source, options.depth ?? 0);
  } catch (err: unknown) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  if (refused !== undefined) return Promise.reject(new Error(refused));
  // The public API's default, resolved once for the whole run (see `StartedRunOptions`). The
  // step spawners resolve their own the same way (`spawnInline` and `spawnPipeline` are public API).
  const started: StartedRunOptions = { ...options, principal: options.principal ?? OWNER_PRINCIPAL };
  if (currentRunGroup() !== null) return runManifestInGroup(manifest, config, started);
  const runId = started.runId ?? randomUUID();
  return openRunGroup(runId, () => runManifestInGroup(manifest, config, { ...started, runId }));
}

async function runManifestInGroup(
  manifest: Manifest,
  config: LynoxUserConfig,
  options: StartedRunOptions,
): Promise<RunState> {
  const depth = options.depth ?? 0;
  if (depth > MAX_PIPELINE_DEPTH) {
    throw new Error(`Pipeline nesting exceeds max depth (${MAX_PIPELINE_DEPTH})`);
  }
  // A run that asks its owner in a question chat (`questionWait`, whose chat takes the run's id)
  // is a top-level run no chat started: deleting a chat erases what it reached by its origin and
  // by its parent runs, and would reach the question chat too, leaving the owner's chat behind
  // with everything said there blanked. So the two never meet in one run.
  if (options.questionWait !== undefined && (options.chatOrigin !== undefined || options.parentRunId !== undefined || depth > 0)) {
    throw new Error('runManifest: a run that asks its owner must be a top-level run that no chat started.');
  }

  if (!Array.isArray(manifest.agents) || manifest.agents.length === 0) {
    throw new Error(
      `Manifest "${manifest.name ?? '(unnamed)'}" has no agents — refusing to run. ` +
      `Pass it through validateManifest() before runManifest() to surface schema errors.`,
    );
  }

  // A manifest that skipped validateManifest() is refused here for the same reason the
  // schema refuses it: ignoring the field would run the step without what it asked for.
  const preApproving = manifest.agents.find(step => (step as { pre_approve?: unknown }).pre_approve !== undefined);
  if (preApproving) {
    throw new Error(`Invalid manifest: agents.${preApproving.id}.pre_approve: ${PRE_APPROVE_REMOVED}`);
  }

  // A nested run's steps are a `runtime: 'pipeline'` step's `pipeline` list, which no saved workflow
  // holds. That list has the same step limit as a workflow's own list: the tools that start a run
  // check that one, and nothing else bounds the list a pipeline step carries.
  const nested = depth > 0;
  const stepLimit = maxStepsFor(config);
  if (nested && manifest.agents.length > stepLimit) {
    throw new Error(`Invalid manifest: a nested pipeline has ${String(manifest.agents.length)} steps, more than the limit of ${String(stepLimit)}.`);
  }

  // Every manifest that runs, a nested pipeline's and a direct caller's included: a step id the
  // context already uses, or a reference no run resolves (`template-refs.ts`).
  // A caller outside the type system may leave `context` out, as the run's own spread allows.
  // The context checked is the one the run builds below (`globalContext`), `_manifestName` included:
  // a step with that id would replace the workflow's name for every step that reads it.
  const runContext: Record<string, unknown> = { ...(manifest.context as Record<string, unknown> | undefined), _manifestName: manifest.name };
  const stepsIssue = runStepsIssue(manifest.agents, runContext, nested ? 'pipeline' : 'agents', { saved: !nested });
  if (stepsIssue !== null) throw new Error(`Invalid manifest: ${nested ? 'in a nested pipeline, ' : ''}${stepsIssue}`);

  assertGatesEnforceable(manifest, options.gateAdapter !== undefined);
  const agentsDir = options.agentsDir ?? config.agents_dir ?? join(process.cwd(), 'agents');
  if (options.mockResponses === undefined) await assertToolGatesWrappable(manifest, agentsDir);

  // Per-run prompt budget. Allocated only at the top-level run (depth === 0)
  // so sub-pipelines share the parent's cap; autonomous runs (no parent
  // prompt callbacks) skip budgeting entirely.
  let parentPrompt = options.parentPrompt;
  if (parentPrompt && !parentPrompt.promptBudget && depth === 0) {
    const limit = promptBudgetLimit(config.pipeline_prompt_budget);
    const budget = options.promptBudget ?? new PromptBudget(limit);
    parentPrompt = { ...parentPrompt, promptBudget: budget };
  }
  // Name the workflow on every prompt its steps raise. Unlike the budget this
  // is set at EVERY depth and overwrites a parent's: a step belongs to the
  // manifest that declares it, so a REAL nested workflow names itself rather
  // than the outer one, which would point the user at a step list that does not
  // contain the step asking.
  //
  // `originWorkflowName` is the exception, and it exists because that rule has a
  // blind spot: `spawnPipeline` wraps a composed step in a manifest called
  // `<stepId>-sub`, and preferring THAT swaps a name the user started for one
  // they have never seen. The caller that knows the manifest is synthetic says so.
  //
  // An empty name is dropped rather than carried. `validateManifest` requires
  // min(1), but `runManifest` does not itself validate, and a stored `''` would
  // travel all the way to the renderer as a workflow that asked and cannot be
  // named — which is the one thing the origin line must never say.
  if (parentPrompt) {
    const originName = options.originWorkflowName ?? manifest.name;
    parentPrompt = originName
      ? { ...parentPrompt, workflowName: originName }
      : { ...parentPrompt, workflowName: undefined };
  }

  // Session counters for this pipeline run. When invoked from a chat
  // turn the pipeline tool threads the parent Session's counters; for
  // headless callers (worker-loop scheduled pipelines, ad-hoc test
  // harnesses) we allocate a fresh object so cost still has somewhere
  // to land. Either way `checkSessionBudget` + `adjustSessionCost`
  // operate on a real per-run counter rather than the deleted module
  // global.
  const stepCounters: SessionCounters = options.parentSessionCounters ?? {
    httpRequests: 0,
    writeBytes: 0,
    costUSD: 0,
  };
  // The rows this run overwrites in data tables, one tally for all its steps: each step agent
  // has counters of its own (its cost is booked here), but this one object reaches all of them.
  // From a chat turn it is that run's own.
  stepCounters.dataStoreOverwrites ??= { count: 0 };

  // A caller that holds a claim on this run passes the id in; it cannot wait for one
  // minted here, because the claim is taken before the run and a run that throws before
  // answering returns no id at all.
  //
  // ⚠ Validated, because `runManifest` is a PUBLISHED export of this package, so this
  // option is public surface and the two failure modes are both silent:
  //  · `??` is nullish, so `{ runId: '' }` would run under the empty-string id rather
  //    than minting one — the same trap this repo has already paid for elsewhere.
  //  · a DUPLICATE id makes the start-INSERT below hit the `pipeline_runs` primary key,
  //    where it is swallowed as fire-and-forget; the finalize UPDATE then rewrites the
  //    OTHER run's row, which afterwards reads as "that workflow's completed run failed
  //    and cost nothing". Minting the id here made that state unreachable; accepting one
  //    from a caller is what makes it reachable, so the check belongs with the option.
  // Refused before `onRunStart` fires, so a rejected run never stamps a claim.
  if (options.runId !== undefined) {
    if (typeof options.runId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.runId)) {
      throw new Error('runManifest: `runId` must be a UUID when supplied.');
    }
    if (options.runHistory?.getPipelineRun(options.runId) !== undefined) {
      throw new Error(`runManifest: a run with id "${options.runId}" already exists — a supplied runId must be unused.`);
    }
  }
  const runId = options.runId ?? randomUUID();
  // The run a step's filing names as its root: the top-level run, kept by nested ones.
  if (parentPrompt?.approvalFiling !== undefined && parentPrompt.approvalFiling.rootRunId === undefined) {
    parentPrompt = { ...parentPrompt, approvalFiling: childFilingContext(parentPrompt.approvalFiling, runId) };
  }

  const state: RunState = {
    runId,
    manifestName: manifest.name,
    startedAt: new Date().toISOString(),
    status: 'running',
    globalContext: runContext,
    outputs: new Map(),
  };

  // Pre-populate cached outputs for retry
  if (options.cachedOutputs) {
    for (const [id, output] of options.cachedOutputs) {
      state.outputs.set(id, output);
    }
  }

  // ⚠ NOT wrapped in a try/catch, and that asymmetry against the guarded history writes
  // below is deliberate. The route's hook stamps its run claim as having spent something;
  // if a throw here were swallowed the run would proceed and spend while the claim still
  // read "nothing spent", so the request's own cleanup would release a paid claim and the
  // retry would pay twice. Failing the run before it spends is the safe direction. The
  // neighbouring comment at the start-INSERT says a history failure must never break the
  // run — that applies to the RECORD of a run, not to a gate that precedes it.
  options.hooks?.onRunStart?.();

  // 2a durable run-record: the orchestrator is the SINGLE canonical writer of
  // the pipeline_runs row (invariant I1). A start-INSERT here makes an in-flight
  // run visible ('running'); the finalize-UPDATE in the `finally` below closes
  // it out — and runs even on a thrown error, so a caught catastrophic failure
  // never leaves the row stuck at 'running'. A hard process death (SIGKILL /
  // container stop) skips the finally, leaving a 'running' row that the boot
  // sweep (B4) relabels 'interrupted' on the next start (and which the cost
  // aggregate already ignores — it filters to terminal rows, B6).
  // Every run at ANY depth writes its row (B5): a nested sub-pipeline stamps its
  // parent's runId (parent_run_id), so the top-level per-manifest views — the run
  // list, the cost aggregate and the step stats, all filtered to parent_run_id IS
  // NULL — keep it out while it stays reachable by id (invariant I6). The write is
  // fire-and-forget: a history failure must never break or mask the run.
  //
  // ⚠ EXCEPT for a run under an accepted grant (workflow grant attribution). Its row is the only record of which
  // grant it ran under, and a run under a grant that nothing records cannot be attributed
  // afterwards. So: a contract AND (no RunHistory OR the INSERT threw) ⇒ this run goes on
  // WITHOUT the contract and without `isAcceptedParam`, i.e. under the default refusal of
  // unattended writes, and says why (`state.grantNote`). A nested pipeline names the same
  // grant (it inherits the contract) and records itself as `nested:<parent run id>`.
  //
  // ⚠ And EXCEPT for a run started from a chat on a provisioned instance. The row names that
  // chat (`origin_thread_id`), and a reader of the run in another chat contains itself from it
  // (`containment.ts › containThreadFrom`); a run whose row is missing could carry a contained
  // chat's data to a reader that never learns where it came from. Only a provisioned instance
  // can attach a store connection, so elsewhere the write stays fire-and-forget.
  const rh = options.runHistory;
  const grantId = grantIdOf(options.capabilityContract);
  const originThreadId = options.chatOrigin?.threadId;
  let grantRecorded = false;
  let insertFailed = false;
  if (rh !== undefined) {
    try {
      rh.insertPipelineRun({
        id: runId,
        manifestName: manifest.name,
        status: 'running',
        manifestJson: JSON.stringify(manifest),
        ...(options.workflowId !== undefined ? { workflowId: options.workflowId } : {}),
        ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
        ...(grantId !== undefined ? {
          grantId,
          startedVia: options.parentRunId !== undefined ? `nested:${options.parentRunId}` : options.startedVia,
        } : {}),
        ...(originThreadId !== undefined && originThreadId !== '' ? { originThreadId } : {}),
        ...(options.chatOrigin?.runId !== undefined ? { startedByRunId: options.chatOrigin.runId } : {}),
      });
      grantRecorded = true;
    } catch { insertFailed = true; /* fire-and-forget — but see the two checks below */ }
  }
  if (insertFailed && originThreadId !== undefined && originThreadId !== '' && isProvisionedInstance()) {
    throw new Error('This workflow run was not started: its record, which names the chat it runs for, could not be written. Try again later.');
  }
  // A contract that names no accepted grant is dropped too: nothing could say which grant the
  // run ran under. No caller hands one over today (`decideRunGrant` always names it), but this
  // function is exported, and a copy of the contract through JSON loses the symbol silently.
  const dropGrant = options.capabilityContract !== undefined && (grantId === undefined || !grantRecorded);
  if (dropGrant) {
    state.grantNote = grantId === undefined
      ? 'Ran without its write grant: the contract names no accepted grant.'
      : 'Ran without its write grant: the run could not be recorded, and a run under a grant must be.';
  }

  // 2a/B3 durable step-record: each step writes its pipeline_step_results row
  // AS-COMPLETED (result='' deferred) into this accumulator; the finally below
  // fills the result-text by rowid once the run terminates. Present whenever the
  // run row is (any depth with RunHistory), so a nested run's step rows attach to
  // its own parent run row — never an orphan (B5 lifted the old depth-0 gate).
  const stepRows: StepRowAccumulator | undefined = rh !== undefined ? [] : undefined;

  // Effective options carry the (possibly-augmented) parentPrompt so
  // executeStep / spawners pick up the per-run budget without mutating the
  // caller's options.
  const withPrompt: StartedRunOptions = parentPrompt === options.parentPrompt
    ? options
    : { ...options, parentPrompt };
  const effectiveOptions: StartedRunOptions = dropGrant
    ? { ...withPrompt, capabilityContract: undefined, isAcceptedParam: undefined }
    : withPrompt;

  const mode = getExecutionMode(manifest);
  try {
    if (mode === 'parallel') {
      await runParallel(manifest, state, config, agentsDir, effectiveOptions, stepCounters, stepRows);
    } else {
      await runSequential(manifest, state, config, agentsDir, effectiveOptions, stepCounters, stepRows);
    }

    if (state.status === 'running') {
      state.status = 'completed';
      state.completedAt = new Date().toISOString();
    }
    settleLimitStop(state);
    options.hooks?.onRunComplete?.(state);
    return state;
  } catch (err) {
    settleLimitStop(state);
    // A thrown (catastrophic) error must not leave the record at 'running':
    // settle the in-memory state to 'failed' so the finalize records a terminal
    // row. Re-throw — recording must never swallow the caller's error.
    if (state.status === 'running') {
      state.status = 'failed';
      state.error = state.error ?? (err instanceof Error ? err.message : String(err));
      state.completedAt = new Date().toISOString();
    }
    throw err;
  } finally {
    if (rh !== undefined) {
      try {
        // Totals + step_count derive from the RECORDED step rows, never from
        // state.outputs: a stop-failed or GATE-REJECTED step gets a row but never
        // enters outputs (the catch halts first), so summing outputs would
        // under-count both the steps and the real spend — and leave the run row
        // disagreeing with its own /:id/steps list. `stepRows` is present exactly
        // when `rh` is (same gate), so this is the same set the rows were written from.
        const rows = stepRows ?? [];
        rh.updatePipelineRun(runId, {
          // A run a spending limit stopped is recorded as that end, not as failed: the steps before
          // it did their work, and the run view shows it as its own state (`LIMIT_STOPPED_RUN`).
          status: limitStopOf(state) !== undefined ? LIMIT_STOPPED_RUN : state.status,
          totalDurationMs: rows.reduce((s, o) => s + o.durationMs, 0),
          totalCostUsd: rows.reduce((s, o) => s + o.costUsd, 0),
          totalTokensIn: rows.reduce((s, o) => s + o.tokensIn, 0),
          totalTokensOut: rows.reduce((s, o) => s + o.tokensOut, 0),
          stepCount: rows.length,
          error: state.error,
        });
      } catch { /* fire-and-forget */ }

      // 2a/B3: NOW persist the deferred step result-texts (each row was inserted
      // result='' as-completed). This runs only on run termination (completed /
      // failed) — a hard crash skips the finally, so a crashed run's step rows
      // keep result='' on disk (invariant I4, the structural 2b fence). Filled
      // by rowid, never by (run_id, step_id), so for_each's N-per-step survives.
      if (stepRows !== undefined) {
        const limit = config.pipeline_step_result_limit ?? DEFAULT_RESULT_BYTES;
        for (const { rowId, result } of stepRows) {
          if (result === '') continue; // skipped / failed steps carry no result
          try { rh.updatePipelineStepResultText(rowId, truncateResult(result, limit)); } catch { /* fire-and-forget */ }
        }
      }
    }
  }
}

/**
 * Retry a manifest: re-execute failed/skipped steps, skip completed ones.
 */
export async function retryManifest(
  manifest: Manifest,
  previousState: RunState,
  config: LynoxUserConfig,
  options: RunManifestOptions,
): Promise<RunState> {
  const cachedOutputs = new Map<string, AgentOutput>();
  for (const [id, output] of previousState.outputs) {
    // Cache only successfully completed steps (not skipped, no error)
    if (!output.skipped && !output.error) {
      cachedOutputs.set(id, output);
    }
  }

  return runManifest(manifest, config, {
    ...options,
    cachedOutputs,
  });
}

/**
 * Before each step (1100), read where the owner's stop is: a saved workflow whose maker's access
 * has ended since the run started ends here, before its next step, as `sourceRefusal` refuses it
 * at the start. A worker's plan run is also stopped by its sweep (`stopEndedStarters`); this is the
 * same end for a run nothing else watches — the library's Run, a chat's `run_workflow` — and the
 * worker records it as that sweep's stop. A sub-run (`runtime: 'pipeline'`) reads the saved
 * workflow that holds it, so its own steps stop too, not only the outer ones (1184). A check that
 * throws ends the run too, with an error of its own that does not say an access ended. A run that
 * already ended on a cause of its own keeps it, as with the stop. True when the run must halt.
 */
export function stopForEndedAuthor(options: RunManifestOptions, state: RunState): boolean {
  const saved = heldSource(options.source);
  if (saved === undefined) return false;
  // First whether a store connection's erasure deletes the workflow: then it stops for that, with
  // its own sentence, whatever its makers' access says.
  const erased = erasedSource(saved);
  let error: string | undefined = erased === 'erased' ? WORKFLOW_ERASED_MID_RUN_ERROR : erased === 'unread' ? WORKFLOW_ERASED_CHECK_FAILED_ERROR : undefined;
  if (error === undefined) {
    try {
      error = authorRefusal(saved) !== undefined ? WORKFLOW_ENDED_MID_RUN_ERROR : undefined;
    } catch {
      error = WORKFLOW_END_CHECK_FAILED_ERROR;
    }
  }
  if (error === undefined) return false;
  if (state.status !== 'running') return true;
  state.status = 'failed';
  state.error = error;
  state.completedAt = new Date().toISOString();
  return true;
}

// --- Sequential execution (v1.0 behavior, zero behavior change) ---

async function runSequential(
  manifest: Manifest,
  state: RunState,
  config: LynoxUserConfig,
  agentsDir: string,
  options: StartedRunOptions,
  stepCounters: SessionCounters,
  stepRows: StepRowAccumulator | undefined,
): Promise<void> {
  const startMs = Date.parse(state.startedAt);
  let iterations = 0;
  for (const step of manifest.agents) {
    // The time the run spent waiting for its owner's answers is left out (G5 (a)): the
    // question's TTL bounds the wait, and only one clock may.
    const exceeded = workflowBoundExceeded(options.limits, startMs + (options.questionWait?.pausedMs() ?? 0), iterations, stepCounters);
    if (exceeded) {
      state.status = 'failed';
      state.error = exceeded;
      state.completedAt = new Date().toISOString();
      return;
    }
    const result = await executeStep(step, manifest, state, config, agentsDir, options, stepCounters, stepRows);
    iterations++;
    if (result === 'halt') return;
  }
}

// --- Parallel phase-based execution (v1.1) ---

/**
 * Run `fn` over `items` with at most `concurrency` in flight at once, returning
 * `PromiseSettledResult`s in INPUT order — a drop-in for
 * `Promise.allSettled(items.map(fn))` that bounds simultaneous execution.
 *
 * This is the backpressure seam for `runParallel`: a phase with N steps and
 * `limits.maxParallelSteps = K` launches at most K step agents at a time.
 *
 * Mirrors `Promise.allSettled` semantics exactly: every item runs to
 * completion (no fast-fail), rejections land as `{status:'rejected'}`, and the
 * caller evaluates halts AFTER the full set settles — so the siblings already
 * started when a step fails or a gate halts still finish + record. Which of the
 * items still waiting start at all is `fn`'s decision (runParallel's pool).
 */
async function mapAllSettledWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor++; // microtask-safe handout: JS is single-threaded,
      // so read+inc happens atomically between awaits — no two workers take the
      // same index.
      if (index >= items.length) return;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]!, index) };
      } catch (err) {
        results[index] = { status: 'rejected', reason: err };
      }
    }
  }
  const pool = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: pool }, () => worker()));
  return results;
}

/**
 * The runs a step ended under `on_failure: 'stop'`, or at a gate that was rejected or expired under
 * any `on_failure` — read by runParallel's pool, which then starts none of the steps it still
 * holds. A latch, not `state.status`: a sibling's gate rejection that settles later overwrites the
 * status with 'rejected', and the held steps would start after all. Only the stop branch and the
 * gate branch of executeStep's catch add to it. The other ways a run ends need no
 * entry, because executeStep's halt block reads them again for every step: the owner's stop and
 * the caller's end from their signals, an unanswered question from its wait, and the makers'
 * access by checking it anew. A sub-run that ended for that access is held by the cause it wrote,
 * or, when a sibling's rejection was written first, only by that fresh check.
 */
const stoppedOnFailure = new WeakSet<RunState>();

/**
 * The runs whose cause an owner's rejection at a gate may still replace: a step's own failure under
 * `on_failure: 'stop'` or a gate's expiry, neither of them a decision, as executeStep's catch wrote
 * them. A rejection is a decision on consent, and readers of the run's status act on it. The mark
 * goes once a cause that must stand is in force: the rejection that replaced it, and a sub-run's
 * end for its makers' access (an ended access or a failed check of it) that a step's run reports
 * after the run ended. A stop, a caller's end and an unanswered question stay in force through
 * their signals, which the catch reads before a rejection; bounds are checked between phases.
 */
const replaceableCause = new WeakSet<RunState>();

async function runParallel(
  manifest: Manifest,
  state: RunState,
  config: LynoxUserConfig,
  agentsDir: string,
  options: StartedRunOptions,
  stepCounters: SessionCounters,
  stepRows: StepRowAccumulator | undefined,
): Promise<void> {
  const { phases } = computePhases(manifest.agents);
  const stepsById = new Map(manifest.agents.map(s => [s.id, s]));

  const startMs = Date.parse(state.startedAt);
  let iterations = 0;
  for (const phase of phases) {
    // The time the run spent waiting for its owner's answers is left out (G5 (a)): the
    // question's TTL bounds the wait, and only one clock may.
    const exceeded = workflowBoundExceeded(options.limits, startMs + (options.questionWait?.pausedMs() ?? 0), iterations, stepCounters);
    if (exceeded) {
      state.status = 'failed';
      state.error = exceeded;
      state.completedAt = new Date().toISOString();
      return;
    }
    iterations += phase.stepIds.length;
    options.hooks?.onPhaseStart?.(phase.phaseIndex, phase.stepIds);

    const runStep = (stepId: string): Promise<StepResult> => {
      const step = stepsById.get(stepId)!;
      return executeStep(step, manifest, state, config, agentsDir, options, stepCounters, stepRows);
    };
    // UNSET = unbounded: every step of the phase launches at once (the existing
    // v1.1 behaviour — the limit-less parallel test pins it). SET → bound
    // simultaneous execution via a worker pool.
    //
    // The normalization matters. This used to read `cap !== undefined && cap > 0`,
    // which lumped a MALFORMED value in with an absent one: `0`, `-1` and `NaN`
    // all failed `> 0` and fell through to the unbounded branch. A caller who
    // asks for a bound and supplies nonsense would then get FULL fan-out — the
    // one outcome a limiter must never produce. `parallelStepCapFor` maps a
    // present-but-malformed value to the tightest bound (1) instead.
    const cap = parallelStepCapFor(options.limits?.maxParallelSteps, 1);
    // Under `on_failure: 'stop'` a failed step ends the run, and under any `on_failure` so does a gate
    // that was rejected or expired, so the pool starts none of the steps
    // it still HOLDS — the ones past the first `cap`, which wait for a free worker. Each of them
    // could write or send after the owner said to stop on failure, or after the owner said no
    // at a gate (or nobody answered it). The first `cap` start
    // together, as every step of an uncapped phase does, and finish: whether one of them starts
    // must not depend on whether a sibling happened to fail before its first await. Read when a
    // worker takes the step and before executeStep, so a held step does nothing at all. A step
    // the retry already has an output for is not held back: it runs nothing, and its row keeps
    // the retry's count and cost the same whatever the timing.
    const held = new Set(cap !== undefined ? phase.stepIds.slice(cap) : []);
    const runPooled = (stepId: string): Promise<StepResult> =>
      held.has(stepId) && stoppedOnFailure.has(state) && options.cachedOutputs?.has(stepId) !== true
        ? Promise.resolve('halt')
        : runStep(stepId);
    const settled = cap !== undefined
      ? await mapAllSettledWithConcurrency(phase.stepIds, cap, runPooled)
      : await Promise.allSettled(phase.stepIds.map(runStep));

    options.hooks?.onPhaseComplete?.(phase.phaseIndex);

    // Check for halts (gate rejections or on_failure=stop errors)
    let shouldHalt = false;
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value === 'halt') {
        shouldHalt = true;
      }
      if (s.status === 'rejected') {
        // Unexpected — executeStep catches all errors internally
        shouldHalt = true;
      }
    }
    if (shouldHalt) return;
  }
}

// --- Single step execution (shared by both paths) ---

type StepResult = 'ok' | 'halt';

/**
 * 2a/B3 accumulator: the pipeline_step_results rowid each step wrote AS-COMPLETED
 * paired with the step's result-text, held IN MEMORY until run-finalize persists
 * it. The row was inserted with result='' (invariant I4 — the structural 2b
 * fence: a crash before finalize leaves result='' on disk, so the partial
 * result-text is never persisted). Present for any run with a RunHistory,
 * matching the pipeline_runs row — a nested run's step rows attach to its own
 * parent run row (B5), so they never orphan.
 */
type StepRowAccumulator = Array<{
  rowId: number | bigint;
  result: string;
  /** The step's recorded spend. The run's finalize sums THESE (not state.outputs)
   *  so the run row and the /:id/steps list can never disagree: a stop-failed or
   *  gate-rejected step gets a row but never enters state.outputs, which would
   *  otherwise make the run under-count both its step_count and its real cost. */
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
}>;

/**
 * Insert one pipeline_step_results row as-completed (result='' deferred) and
 * record its rowid + result-text for the finalize fill. Best-effort: the
 * durable record must never break or mask the run.
 */
function recordStepRow(
  runHistory: RunHistory,
  runId: string,
  step: ManifestStep,
  output: AgentOutput,
  acc: StepRowAccumulator,
  /** The band the step was RESOLVED to and charged at (`resolveRunModel().tier`).
   *  Undefined only where no model was ever resolved — a retry-cached step (its
   *  original row already carries the truth) and a condition-skipped one, neither
   *  of which ran. Those keep the declaration-based fallback below. */
  resolvedTier?: ModelTier | undefined,
): void {
  const status = output.skipped ? 'skipped' : output.error ? 'failed' : 'completed';
  try {
    const rowId = runHistory.insertPipelineStepResult({
      pipelineRunId: runId,
      stepId: step.id,
      status,
      result: '', // I4: deferred — filled by id at run-finalize, never mid-run
      error: output.error,
      durationMs: output.durationMs,
      tokensIn: output.tokensIn,
      tokensOut: output.tokensOut,
      costUsd: output.costUsd,
      // F1: record the tier the step actually RAN on. This row feeds
      // getAvgStepCostByModelTier — a wrong tier here poisons the per-tier cost
      // estimate the plan preview shows, which is the number a user APPROVES in
      // the plan_task consent dialog (plan-task.ts). Also read by pipeline.ts and
      // process.ts for the same estimate.
      //
      // `resolvedTier` is preferred because `step.model` is the DECLARATION, and
      // under the headless deep-consent clamp the two differ by construction: an
      // autonomous run rewrites a `deep` request to `balanced` BEFORE resolution,
      // so the step runs and is billed at balanced while the declaration still
      // says deep. Stamping the declaration filed balanced-priced rows in the deep
      // bucket and dragged the deep average down — measured 2026-08-18 on a live
      // headless run, where a `deep` step cost $0.0002643 (minimax-m3, the
      // balanced slot) against $0.0011938 had it truly run deep, a factor of 4.5.
      // Agent/mock runtimes with no resolution keep the legacy fallback (their
      // tier lives in the AgentDef, which this record cannot see).
      modelTier: resolvedTier ?? step.model ?? (step.runtime === 'inline' ? undeclaredInlineStepTier(step) : 'balanced'),
    });
    acc.push({
      rowId, result: output.result,
      costUsd: output.costUsd, tokensIn: output.tokensIn,
      tokensOut: output.tokensOut, durationMs: output.durationMs,
    });
  } catch { /* best-effort */ }
}

async function executeStep(
  step: ManifestStep,
  manifest: Manifest,
  state: RunState,
  config: LynoxUserConfig,
  agentsDir: string,
  options: StartedRunOptions,
  stepCounters: SessionCounters,
  stepRows: StepRowAccumulator | undefined,
): Promise<StepResult> {
  // Check cached outputs for retry (skip already-completed steps)
  if (options.cachedOutputs?.has(step.id)) {
    const cached = options.cachedOutputs.get(step.id)!;
    state.outputs.set(step.id, cached);
    if (stepRows && options.runHistory) recordStepRow(options.runHistory, state.runId, step, cached, stepRows);
    options.hooks?.onStepRetrySkipped?.(step.id);
    return 'ok';
  }

  // The owner's stop is read HERE, before each step — the one place every path reaches: the
  // next sequential step, the first step of the next phase, and a step of a wide phase the
  // pool hands out after the stop (the scope can only abort agents that already exist).
  if (stoppedByOwner(options, state)) return 'halt';
  if (endedWithCaller(options, state)) return 'halt';
  if (questionUnanswered(options, state)) return 'halt';
  // A run already ended for its makers' access — by a sibling's sub-run, or by a check that threw
  // once — starts no further step, even when reading the access again would now let it: the
  // pool of a capped phase hands out every step it holds. Only that cause is read here: a
  // sibling's failure leaves the steps of its phase to finish, as the parallel contract says (under
  // `on_failure: 'stop'`, and after a gate was rejected or expired under any `on_failure`, the pool
  // of a capped phase starts none it still holds: runParallel).
  if (state.status !== 'running' && isAuthorStop(state.error)) return 'halt';
  if (stopForEndedAuthor(options, state)) return 'halt';

  const stepStart = new Date().toISOString();
  // A2: the step's `pipeline_step` run id (declared before the try so the catch
  // can finalize it as failed). Undefined when RunHistory isn't wired.
  let stepRunId: string | undefined;
  // Hoisted before the try so BOTH finalizers (success + catch) can stamp them:
  // `toolSeq` = the count of tool calls recorded for this step (becomes
  // `tool_call_count`); `stepModelId` = the resolved concrete model the step ran
  // on (becomes `model_id`, '' for mock/pipeline steps that resolve no model).
  let toolSeq = 0;
  let stepModelId = '';
  // The resolved BAND for the same step, hoisted alongside `stepModelId` and for
  // the same reason: both finalizers (success + catch) must stamp what RAN, and
  // the catch is the only place a gate-rejected step gets recorded at all.
  let stepModelTier: ModelTier | undefined;
  // Also hoisted: a step's real spend. A GATE-REJECTED step has already RUN and
  // cost money (the gate check happens AFTER the step completes) — but it throws
  // before `state.outputs.set`, so the catch is the only place that can record
  // what it actually cost. Left at 0 when the step throws before executing.
  let costUsd = 0;
  let stepTokensIn = 0;
  let stepTokensOut = 0;
  let stepDurationMs = 0;

  try {
    const stepContext = buildStepContext(state.globalContext, step, state.outputs, config.pipeline_context_limit);
    // What the step agent reads; the templates below still resolve from `stepContext`.
    const agentContext = options.paramsKeptFromSteps === true ? contextForEventRun(stepContext, step) : stepContext;

    // Use buildConditionContext for condition evaluation (includes ALL completed outputs)
    const condContext = buildConditionContext(state.globalContext, state.outputs);

    if (!shouldRunStep(condContext, step.conditions)) {
      const skipped = makeSkipped(step.id, 'conditions not met');
      state.outputs.set(step.id, skipped);
      if (stepRows && options.runHistory) recordStepRow(options.runHistory, state.runId, step, skipped, stepRows);
      options.hooks?.onStepSkipped?.(step.id, 'conditions not met');
      return 'ok';
    }

    options.hooks?.onStepStart?.(step.id, step.agent);

    // A2 observability: record this step as a `pipeline_step` run — the
    // live-progress row (status running→completed/failed, polled by the UI via
    // `spawn_parent_id = pipelineRunId`) AND the run id this step's tool calls
    // attach to (`run_tool_calls.run_id`). Best-effort: a history failure never
    // breaks the run. `session_id = state.runId` (the pipeline run id, NOT a
    // chat session) isolates these from `getSessionToolCalls`; the row is
    // excluded from every spend/stats/usage aggregate (see run-history.ts).
    // cost/tokens/status are finalized at step end (success + catch).
    if (options.runHistory) {
      try {
        stepRunId = options.runHistory.insertRun({
          sessionId: state.runId,
          taskText: step.task ?? step.id,
          modelTier: step.model ?? '',
          modelId: '',
          runType: 'pipeline_step',
          spawnParentId: state.runId,
          spawnDepth: (options.depth ?? 0) + 1,
        });
      } catch { stepRunId = undefined; }
    }
    const persist = (stepRunId && options.runHistory) ? options.runHistory : undefined;
    const observe = options.observeToolCall;
    const recordToolCall: StepToolRecorder | undefined = (persist || observe)
      ? (call) => {
          if (persist) {
            try {
              persist.insertToolCall({
                runId: stepRunId!,
                toolName: call.toolName,
                inputJson: call.inputJson,
                outputJson: call.outputJson,
                durationMs: call.durationMs,
                sequenceOrder: toolSeq++,
                connectionId: call.connection?.id,
                connectionCreatedAt: call.connection?.createdAt ?? undefined,
                grantId: call.connection?.grantId ?? undefined,
                toolUseId: call.toolUseId,
                isError: call.isError,
                contract: call.contract,
                lift: call.grant,
                filed: call.filed,
                apiCost: call.apiCost,
              });
            } catch { /* best-effort: observability must never break the run */ }
          }
          if (observe) {
            try { observe(call); } catch { /* an observer never breaks the run */ }
          }
        }
      : undefined;

    let r: StepSpawnResult;

    if (options.mockResponses !== undefined || step.runtime === 'mock') {
      r = await spawnMock(step, options.mockResponses ?? new Map());
    } else if (step.runtime === 'pipeline') {
      const nested = await spawnPipeline(step, stepContext, config, options.parentTools ?? [], options.depth ?? 0, options.parentPrompt, options.userTimezone, stepCounters, options.parentMemory ?? null, options.autonomy, options.capabilityContract, options.runHistory, options.secretStore, state.runId, options.runTaint, options.parentActiveScopes, options.abortScope, options.isAcceptedParam, options.principal, options.parentToolContext, options.chatOrigin, options.parentChangeset, options.source, { stopSignal: options.stopSignal, endSignal: options.endSignal, endError: options.endError, heldQuestionWait: options.questionWait ?? options.heldQuestionWait });
      r = nested;
      costUsd = 0; // Cost comes from sub-pipeline steps (tracked individually)
      // …and counts toward this run's stop if a limit stops it later.
      noteNestedSpend(state, step.id, false, nested.spentUSD);
    } else if (step.runtime === 'inline') {
      if (!options.parentTools) {
        throw new Error(`Step "${step.id}" uses inline runtime but no parentTools provided`);
      }
      // Resolve task + captured-call templates before execution. The prose task
      // resolves `{{params.*}}` with the untrusted-data boundary; the captured
      // `input_template` resolves the same params into the literal call the step
      // agent replays (no boundary — those are tool arguments, not prose).
      const resolvedTask = step.task ? resolveTaskTemplate(step.task, stepContext, options.isAcceptedParam, options.paramsKeptFromSteps === true) : step.task;
      const resolvedInputTemplate = step.input_template
        ? resolveInputTemplate(step.input_template, stepContext)
        : step.input_template;
      const resolvedStep =
        (resolvedTask !== step.task || resolvedInputTemplate !== step.input_template)
          ? { ...step, task: resolvedTask, input_template: resolvedInputTemplate }
          : step;
      // Check session budget before spawning step agent — same undeclared-tier
      // default as the spawn (F1), so the budget prices the model that runs.
      const stepModel = resolveModelForCost(step, undeclaredInlineStepTier(step), config, options.autonomy);
      stepModelId = stepModel; // A2: stamp the resolved model on the step run at finalize
      stepModelTier = resolveTierForCost(step, undeclaredInlineStepTier(step), config, options.autonomy); // …and its band

      const stepEstimate = calculateCost(stepModel, { input_tokens: 40_000, output_tokens: 16_000 });
      stopAtRunLimit(step.id, stepCounters, stepEstimate);
      stopAtPersistentCap(step.id);
      r = await spawnInline(resolvedStep, agentContext, config, options.parentTools, options.autonomy, options.parentToolContext, options.parentPrompt, options.userTimezone, options.parentMemory ?? null, options.capabilityContract, stepRunId, recordToolCall, options.secretStore, options.runTaint, options.parentActiveScopes, options.abortScope, options.principal, options.chatOrigin, options.parentChangeset, stepCounters.dataStoreOverwrites);
      costUsd = calculateCost(stepModel, { input_tokens: r.tokensIn, output_tokens: r.tokensOut });
      adjustSessionCost(stepCounters, costUsd - stepEstimate); // correct estimate to actual
    } else {
      const agentDef = await loadAgentDef(step.agent, agentsDir);
      // Check session budget before spawning step agent
      const stepModel = resolveModelForCost(step, agentDef.defaultTier, config, options.autonomy);
      stepModelId = stepModel; // A2: stamp the resolved model on the step run at finalize
      stepModelTier = resolveTierForCost(step, agentDef.defaultTier, config, options.autonomy); // …and its band

      const stepEstimate = calculateCost(stepModel, { input_tokens: 40_000, output_tokens: 16_000 });
      stopAtRunLimit(step.id, stepCounters, stepEstimate);
      stopAtPersistentCap(step.id);
      r = await spawnViaAgent(step, agentDef, agentContext, config, options.gateAdapter, state.runId, options.autonomy, options.parentPrompt, options.userTimezone, options.capabilityContract, stepRunId, recordToolCall, options.secretStore, options.runTaint, options.abortScope, options.principal, options.parentToolContext, options.chatOrigin, options.parentChangeset, stepCounters.dataStoreOverwrites);
      costUsd = calculateCost(stepModel, { input_tokens: r.tokensIn, output_tokens: r.tokensOut });
      adjustSessionCost(stepCounters, costUsd - stepEstimate); // correct estimate to actual
    }

    // The step has RUN — stamp its real spend on the hoisted vars so the catch
    // below can still record it if the gate rejects (which happens next).
    stepTokensIn = r.tokensIn;
    stepTokensOut = r.tokensOut;
    stepDurationMs = r.durationMs;

    // The step went on without a page it was refused: it failed, whatever its agent answered. Ahead
    // of the agent's own report, whose words can name the page.
    if (r.readRefused === true) throw new StepReadRefusedError(step.id, r.reportedFailure !== undefined);

    // A replaying step that did not make its recorded call failed, whatever its agent answered;
    // its error is a fixed sentence for the owner (`StepReplayRefusedError`). Thrown here, after
    // its spend is stamped, so the step's row and the run's cost carry what it used.
    if (r.replayRefused !== undefined) throw new StepReplayRefusedError(step.id, r.replayRefused);

    // The step's agent reported that it could not complete its task (`fail_step`). Thrown here,
    // after its spend is stamped like a gate rejection's, so the catch records what it cost and
    // `on_failure` decides what follows — as for any step that failed.
    if (r.reportedFailure !== undefined) throw new StepReportedFailureError(step.id, r.reportedFailure);

    // Gate point check after step completes (real and mock paths)
    if (manifest.gate_points.includes(step.id) && options.gateAdapter) {
      // A sibling in the same phase already ended the run (failed under `stop`, or rejected):
      // nothing after this phase starts, so the owner is not asked to approve an output no step
      // will use. The catch records what the step cost and leaves the run's cause as it is.
      if (state.status !== 'running') throw new GateSkippedError(step.id);
      const gateContext = {
        ...buildStepContext(state.globalContext, step, state.outputs, config.pipeline_context_limit),
        [step.id]: { result: r.result, costUsd },
      };
      const approvalId = await options.gateAdapter.submit({
        manifestName: manifest.name,
        stepId: step.id,
        agentName: step.agent,
        context: gateContext,
        runId: state.runId,
      });
      options.hooks?.onGateSubmit?.(step.id, approvalId);
      const decision = await options.gateAdapter.waitForDecision(approvalId);
      options.hooks?.onGateDecision?.(step.id, decision);
      if (decision.status === 'rejected') throw new GateRejectedError(step.id, decision.reason);
      if (decision.status === 'timeout') throw new GateExpiredError(step.id);
    }

    const output: AgentOutput = {
      stepId: step.id,
      result: r.result,
      startedAt: stepStart,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      costUsd,
      skipped: false,
    };
    state.outputs.set(step.id, output);
    options.hooks?.onStepComplete?.(output);
    // A2: finalize the step's progress row — status completed + real per-step
    // cost/tokens/duration (queryable in the run-detail view; still excluded
    // from spend aggregates).
    if (stepRunId && options.runHistory) {
      try {
        options.runHistory.updateRun(stepRunId, {
          status: 'completed',
          costUsd,
          tokensIn: r.tokensIn,
          tokensOut: r.tokensOut,
          durationMs: r.durationMs,
          toolCallCount: toolSeq,
          modelId: stepModelId,
        });
      } catch { /* best-effort */ }
    }
    // 2a/B3: durable pipeline_step_results row, written as-completed with its
    // result-text DEFERRED to run-finalize (invariant I4).
    if (stepRows && options.runHistory) recordStepRow(options.runHistory, state.runId, step, output, stepRows, stepModelTier);
    return 'ok';

  } catch (err: unknown) {
    // A spawn that threw after its model spent (a timeout, the owner's stop, a provider error)
    // marks the error with what it had spent — the turns that answered, plus the upper bound of a
    // call cut off mid-stream — so the step's row and the booking in the `finally` carry it like
    // any other step's.
    if (costUsd === 0 && stepModelId !== '') {
      const spent = stepSpendOnThrow(err);
      if (spent !== undefined) {
        stepTokensIn = spent.tokensIn;
        stepTokensOut = spent.tokensOut;
        costUsd = calculateCost(stepModelId, { input_tokens: spent.tokensIn, output_tokens: spent.tokensOut }) + spent.stoppedCallUsd;
      }
    }
    const error = err instanceof Error ? err : new Error(String(err));
    // A spending limit that stopped the run before this step: the step's record says so in lynox's
    // fixed sentence, never in the limit's own message (`limitKindOf`).
    const limitKind = limitKindOf(err);
    const recordedError = limitKind !== undefined ? LIMIT_STOP_ERRORS[limitKind] : error.message;
    options.hooks?.onError?.(step.id, error);
    state.onlyRefusedReads = state.onlyRefusedReads !== false && error instanceof StepReadRefusedError && !error.alsoReported;
    if (error instanceof StepReplayRefusedError) state.replayRefused = true;
    // A2: finalize the step's progress row as failed (errorText is encrypted at
    // rest like response_text). The error also surfaces via state.error/outputs.
    if (stepRunId && options.runHistory) {
      try {
        options.runHistory.updateRun(stepRunId, {
          status: 'failed', errorText: recordedError, toolCallCount: toolSeq, modelId: stepModelId,
          // Real spend of a step that RAN and was then rejected/failed (0 if it
          // threw before executing) — kept in sync with the step row below.
          costUsd, tokensIn: stepTokensIn, tokensOut: stepTokensOut, durationMs: stepDurationMs,
        });
      } catch { /* best-effort */ }
    }
    // 2a/B3: record the failed step in pipeline_step_results too (result=''), so
    // it shows in the /:id/steps list even under on_failure='stop', which halts
    // WITHOUT adding the step to state.outputs (the batch writer's blind spot).
    // Covers every caught mode (stop/continue/gate) exactly once here —
    // carrying its REAL cost, which a gate-rejected step has already incurred.
    const failedRecord: AgentOutput = {
      stepId: step.id, result: '', startedAt: stepStart, completedAt: new Date().toISOString(),
      durationMs: stepDurationMs, tokensIn: stepTokensIn, tokensOut: stepTokensOut, costUsd,
      skipped: false, error: recordedError,
      ...(err instanceof StepReportedFailureError ? { reportedFailure: true as const } : {}),
      ...(err instanceof NestedRunEndedError ? { endedForMakers: err.runError } : {}),
    };
    // The same record, with or without a run history, for the result the caller reads
    // (`formatResult`): under stop the step never enters `outputs`, and under continue its entry
    // there carries no spend, yet it ran and was paid for.
    (state.failedSteps ??= []).push(failedRecord);
    // What a nested workflow a limit stopped inside this step did and spent counts toward the run's
    // stop whichever way the run ends from here (a sibling's stop, the owner's stop, the caller's
    // end), so a run whose nested steps did work is never read as not run and started again.
    if (err instanceof NestedLimitStopError) noteNestedSpend(state, step.id, err.stop.stepsDone > 0, err.stop.spentUSD);
    if (stepRows && options.runHistory) {
      recordStepRow(options.runHistory, state.runId, step, failedRecord, stepRows, stepModelTier);
    }

    // A step that failed while the owner's stop is out ended because of it (its agent was
    // aborted) or ends the run anyway: a stopped run does not carry on to the next step.
    if (stoppedByOwner(options, state)) return 'halt';
    if (endedWithCaller(options, state)) return 'halt';
    if (questionUnanswered(options, state)) return 'halt';
    // …and so does a sub-run that stopped for its makers' access: the run that holds it ends with
    // that cause as the sub-run read it, whatever `on_failure` says. Only that error: a step that
    // failed on its own keeps its outcome, and the next step's check reads the access again.
    if (err instanceof NestedRunEndedError) {
      if (state.status === 'running') {
        state.status = 'failed';
        state.error = err.runError;
        state.completedAt = new Date().toISOString();
      }
      // A sub-run's end is in force from now on, whatever cause the run named first.
      replaceableCause.delete(state);
      return 'halt';
    }
    // A sibling in the same phase already ended the run for its makers' access: the two branches
    // below that would write the run's own cause leave it. This step's failure or rejection may
    // follow from the same end, and only that cause tells the worker to stop the plan and the model
    // not to start it again (review r2). Under `continue` (and `notify`, which runs as
    // `continue`) nothing overwrites it, so the step's failure is still recorded there (review r3).
    const overwritesCause = err instanceof GateRejectedError || err instanceof GateExpiredError || manifest.on_failure === 'stop';
    if (overwritesCause && state.status !== 'running' && isAuthorStop(state.error)) return 'halt';

    // The run had already ended when this step reached its gate: its row is recorded above, and
    // the run keeps the cause it ended with.
    if (err instanceof GateSkippedError) return 'halt';

    // Siblings of a phase run to the end, so several of them can end badly; the run names one
    // cause, and a later one does not overwrite it. The one exception is the owner's rejection at
    // a gate: it replaces a cause that is no decision (a step's own failure, a gate's expiry),
    // since a run that names that cause would hide the decision — a nested run would not halt its
    // caller, the model would put the declined gate to the owner again, the escalation would not
    // name it. It replaces nothing while a stop, a caller's end, an unanswered question or a
    // sub-run's end for its makers' access is in force (whichever came first), and never another
    // rejection.
    if (err instanceof GateRejectedError || err instanceof GateExpiredError) {
      // The owner's no (or a gate nobody answered) ends the run whatever `on_failure` says, so the
      // pool of a capped phase starts none of the steps it still holds, as under a stop.
      stoppedOnFailure.add(state);
      const outranks = err instanceof GateRejectedError && state.status !== 'running' && replaceableCause.has(state);
      if (state.status === 'running' || outranks) {
        if (err instanceof GateExpiredError) replaceableCause.add(state);
        else replaceableCause.delete(state);
        state.status = 'rejected';
        state.error = error.message;
        state.errorReportedBy = undefined;
        state.completedAt = new Date().toISOString();
      }
      return 'halt';
    }

    // The daily or monthly budget is used up, or the next step would go over the limit per run: no
    // later step could start either, so the run ends here whatever `on_failure` says, with the steps
    // before it kept. It carries the stop as numbers (`LimitStop`), so its readers word it from
    // those and never from the limit's message; a budget whose spend could not be checked is no
    // limit reached and keeps its message.
    // A nested workflow that met a limit inside this step stops the run at the same limit
    // (`NestedLimitStopError`, noted with the step's record above).
    if (err instanceof StepBudgetCapError || err instanceof StepRunLimitError || err instanceof NestedLimitStopError) {
      stoppedOnFailure.add(state);
      if (state.status === 'running') {
        replaceableCause.add(state);
        state.status = 'failed';
        const stop = limitStopFor(err, manifest, state);
        state.limitStop = stop;
        state.error = stop !== undefined ? LIMIT_STOP_ERRORS[stop.limit] : error.message;
        state.errorReportedBy = undefined;
        state.completedAt = new Date().toISOString();
      }
      return 'halt';
    }

    const reported = err instanceof StepReportedFailureError;
    if (manifest.on_failure === 'stop') {
      stoppedOnFailure.add(state);
      if (state.status === 'running') {
        replaceableCause.add(state);
        state.status = 'failed';
        state.error = error.message;
        state.errorReportedBy = reported ? { stepId: step.id, reason: error.message } : undefined;
        state.completedAt = new Date().toISOString();
      }
      return 'halt';
    }

    // Record error in output, continue to next step
    state.outputs.set(step.id, {
      stepId: step.id,
      result: '',
      startedAt: stepStart,
      completedAt: new Date().toISOString(),
      durationMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      skipped: false,
      error: error.message,
      ...(reported ? { reportedFailure: true as const } : {}),
    });

    // `notify` runs as `continue`: older workflows still carry the value, and it reports nothing
    // beyond what `continue` records.
    return 'ok';
  } finally {
    // What the step spent counts against the daily and monthly limits from here, on every way it
    // ends: done, failed, rejected at its gate, timed out or stopped (the spawn marks a thrown
    // error with what it had spent, read in the catch). Its `pipeline_step` row is left out of
    // every aggregate, so this is the one place its spend is counted, and the check before the
    // next step reads it. A step that threw before its model answered spent nothing (0); a nested
    // workflow's step books its own, so its caller's step stamps 0 here. Not booked: a step whose
    // process ends while it runs.
    if (costUsd > 0 && options.runHistory) {
      try {
        options.runHistory.recordStepSpend({ runId: state.runId, modelId: stepModelId, tokensIn: stepTokensIn, tokensOut: stepTokensOut, costUsd });
      } catch {
        // Best-effort, like every history write of the run, but not silent: this spend now
        // misses the daily and monthly limits.
        process.stderr.write(`[lynox:workflow] a step's spend could not be booked against the daily and monthly limits (run ${state.runId})\n`);
      }
    }
  }
}

/**
 * Throw a {@link StepRunLimitError} when the next step's estimate would take the run over its limit
 * per run (`checkSessionBudget`, which reserves the estimate when it passes). Any other refusal of
 * the check (a non-finite estimate) is thrown as it came.
 */
function stopAtRunLimit(stepId: string, counters: SessionCounters, estimateUSD: number): void {
  try {
    checkSessionBudget(counters, estimateUSD);
  } catch (err: unknown) {
    if (err instanceof SessionCeilingError) throw new StepRunLimitError(stepId, err.capUSD, err.estimateUSD);
    throw err;
  }
}

/**
 * The steps of a run that ran a nested workflow, by step id: what the nested steps spent, and, for
 * one a limit stopped inside, whether any of them did work. The step's own record carries no spend
 * (the nested run books its own), so the run's stop reads both from here (`stepsDoneOf`,
 * `runSpentOf`). A nested workflow that completed counts as done through its output (`ran` false).
 */
const nestedSpend = new WeakMap<RunState, Map<string, { readonly ran: boolean; readonly spentUSD: number }>>();

function noteNestedSpend(state: RunState, stepId: string, ran: boolean, spentUSD: number): void {
  let byStep = nestedSpend.get(state);
  if (byStep === undefined) { byStep = new Map(); nestedSpend.set(state, byStep); }
  byStep.set(stepId, { ran, spentUSD });
}

/** What a run's steps have cost, nested workflows' steps included: read by `spawnPipeline` for
 *  the step that ran the nested run. */
export function nestedRunSpentUSD(state: RunState): number {
  return runSpentOf(state);
}

/** Which limit a step's error stopped the run at, or undefined: no limit, or a budget whose spend
 *  could not be checked. */
function limitKindOf(err: unknown): LimitStopKind | undefined {
  if (err instanceof StepRunLimitError) return 'run';
  if (err instanceof StepBudgetCapError) {
    const ref = budgetNoteRef(err.check);
    return ref.cap === 'unknown' ? undefined : ref.cap;
  }
  return undefined;
}

/** Top-level steps that finished with a result, as {@link LimitStop} counts them, and each step
 *  whose nested workflow a limit stopped after one of its steps did work. */
function stepsDoneOf(state: RunState): number {
  let done = 0;
  for (const o of state.outputs.values()) if (!o.skipped && (o.error === undefined || o.error === '')) done++;
  for (const n of nestedSpend.get(state)?.values() ?? []) if (n.ran) done++;
  return done;
}

/** What the run's steps have cost so far: what finished and what failed, each once, and what the
 *  steps of their nested workflows spent. */
function runSpentOf(state: RunState): number {
  let spent = 0;
  const failed = new Map((state.failedSteps ?? []).map((r) => [r.stepId, r.costUsd] as const));
  for (const [id, o] of state.outputs) spent += failed.get(id) ?? o.costUsd;
  for (const [id, cost] of failed) if (!state.outputs.has(id)) spent += cost;
  for (const n of nestedSpend.get(state)?.values() ?? []) spent += n.spentUSD;
  return spent;
}

/** The stop a limit error ends the run with, or undefined for an error that is no limit reached. */
function limitStopFor(err: StepBudgetCapError | StepRunLimitError | NestedLimitStopError, manifest: Manifest, state: RunState): LimitStop | undefined {
  const base = { stepsDone: stepsDoneOf(state), stepsTotal: manifest.agents.length, spentUSD: runSpentOf(state) };
  // The nested run's limit, with its amount and what it read against it; the counts are this run's.
  if (err instanceof NestedLimitStopError) return { ...err.stop, ...base };
  if (err instanceof StepRunLimitError) return { limit: 'run', capUSD: err.capUSD, ...base, nextStepUSD: err.estimateUSD };
  const ref = budgetNoteRef(err.check);
  if (ref.cap === 'unknown' || ref.limitUSD === undefined) return undefined;
  return { limit: ref.cap, capUSD: ref.limitUSD, ...base, periodSpentUSD: ref.spentUSD ?? 0, ...(ref.own === true ? { own: true as const } : {}) };
}

/**
 * Whether a step of the run failed for something other than a limit: before the stop under
 * `on_failure: continue`, or a sibling in the stop's parallel phase.
 */
function failedOtherwise(state: RunState): boolean {
  for (const r of state.failedSteps ?? []) if (!isLimitStopError(r.error)) return true;
  for (const o of state.outputs.values()) if (!o.skipped && o.error !== undefined && o.error !== '' && !isLimitStopError(o.error)) return true;
  return false;
}

/**
 * The stop as the run ended: a parallel phase's siblings run on after it, so the steps that
 * finished and what they cost are read once the run is over. A run that also failed for something
 * else, or that spent on no step it finished, is no clean stop: it ends failed, as any failed run,
 * with the limit's fixed sentence as its error (`LimitStop`).
 */
function settleLimitStop(state: RunState): void {
  if (state.limitStop === undefined) return;
  const stepsDone = stepsDoneOf(state);
  const spentUSD = runSpentOf(state);
  if (failedOtherwise(state) || (stepsDone === 0 && spentUSD > 0)) {
    state.limitStop = undefined;
    return;
  }
  state.limitStop = { ...state.limitStop, stepsDone, spentUSD };
}

/**
 * Throw when the daily or monthly AI budget no longer allows a step that runs a model. Read before
 * every such step, after the steps before it booked their spend, so it sees this run's spend and
 * every other run's. The step that is already running when the budget runs out is not stopped:
 * its own cost guard bounds it.
 */
function stopAtPersistentCap(stepId: string): void {
  const check = checkPersistentBudget();
  if (!check.allowed) throw new StepBudgetCapError(stepId, check);
}

function makeSkipped(stepId: string, reason: string): AgentOutput {
  const now = new Date().toISOString();
  return {
    stepId, result: '', startedAt: now, completedAt: now,
    durationMs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0,
    skipped: true, skipReason: reason,
  };
}

/** Exported ONLY so a test can pin that the budget precheck + step-row stamp
 * price the model the run actually uses — including the headless deep-consent
 * rewrite. A ledger that names a different tier than the run is exactly the
 * announce≠run gap the shared-resolution work closed; no compiler check ties
 * this wiring, so a test has to. */
export function resolveModelForCost(step: ManifestStep, defaultTier: ModelTier, config: LynoxUserConfig, autonomy?: import('../types/index.js').AutonomyLevel | undefined): string {
  // Price the step against the SAME model the runtime-adapter ran it on — gate +
  // clamp + the ACTIVE provider — not an Anthropic-only tier map. A Mistral tenant
  // was previously billed at Claude prices (and a clamped deep step at deep prices).
  // The headless deep-consent override is applied here too, so the budget precheck
  // and the step-row stamp name the CLAMPED model, not the refused/announced deep
  // one (the run itself runs the clamped tier — the ledger must not disagree).
  //
  // That property was only half true until 2026-08-17, and the comment above
  // asserted it anyway. `resolveRunModel`'s tier branch answers with the BASE
  // provider's model for the tier — but under HYBRID routing the tier's slot is
  // what executes, and the two are different models at very different prices.
  // A tenant on the `efficient` preset ran Fireworks (minimax-m3, $0.30/$1.20)
  // and was priced at the base provider's balanced model (sonnet-5, $3/$15) —
  // a ~10x over-debit against their included budget, so they hit cost ceilings
  // they had not actually reached. Pre-existing, but this release made presets
  // CP-pinnable, which is what turns it from a corner case into the norm.
  //
  // A PINNED raw id is exempt: that id is the model that runs, so it is already
  // the right thing to charge. Only a tier has to be mapped through the active
  // routing — hence the `pinned` flag rather than re-deriving the branch here.
  const resolved = resolveStepRunModel(step, defaultTier, config, autonomy);
  // A config overlay from a profiled caller pins the step to the profile's model,
  // exactly where the runtime-adapter does: whenever the tier has no cross-provider
  // slot of its own (core/profile-pair.ts). Then that model is what runs and what
  // the ledger must name.
  const profilePinned = pinnedModelOfConfig(config);
  if (profilePinned && !resolveStepSlotCreds(config, resolved.tier).crossProviderSlot) return profilePinned;
  return resolved.pinned ? resolved.modelId : effectiveTierModelId(resolved.tier, getActiveProvider());
}

/**
 * The BAND {@link resolveModelForCost} priced the step at, for the durable step
 * row. Both read {@link resolveStepRunModel} with the same inputs, so they cannot
 * disagree — the resolution is pure config math, so calling it twice costs
 * nothing and keeps each function answering exactly one question.
 *
 * Split out on 2026-08-18: `recordStepRow` had no resolved value to stamp and
 * fell back to `step.model`, the DECLARED tier. Under the headless clamp those
 * differ by construction, and the row fed a cost average shown in a consent
 * dialog. See the note at the `modelTier` assignment.
 */
export function resolveTierForCost(
  step: ManifestStep,
  defaultTier: ModelTier,
  config: LynoxUserConfig,
  autonomy?: import('../types/index.js').AutonomyLevel | undefined,
): ModelTier {
  return resolveStepRunModel(step, defaultTier, config, autonomy).tier;
}

/**
 * The one resolution both the PRICE and the recorded TIER read from, so they can
 * never name different bands for the same step. Split out of
 * {@link resolveModelForCost} on 2026-08-18: that function returned only the model
 * id, so `recordStepRow` had nothing to stamp and fell back to `step.model` — the
 * DECLARED tier. Under the headless clamp those differ by construction: a step
 * declaring `deep` runs on `balanced`, and the row said `deep`.
 *
 * Deriving the tier from the resolved MODEL ID instead would reintroduce the bug
 * with the opposite sign. Under a hybrid tier_set a slot holds whatever model the
 * set names, and the registry tier of that model need not equal the slot it fills:
 * in the `balanced` preset the balanced slot holds `glm-5p2`, which the registry
 * bands as `deep`. `resolveRunModel().tier` is the band that was actually charged
 * and clamped against `max_tier`; the model id is one mapping further downstream.
 */
function resolveStepRunModel(
  step: ManifestStep,
  defaultTier: ModelTier,
  config: LynoxUserConfig,
  autonomy?: import('../types/index.js').AutonomyLevel | undefined,
): ReturnType<typeof resolveRunModel> {
  return resolveRunModel({
    requested: headlessStepModelOverride(step.model, defaultTier, autonomy),
    defaultTier,
    accountTier: config.account_tier,
    maxTier: config.max_tier,
    blockedModelIds: config.blocked_model_ids,
    provider: getActiveProvider(),
  });
}
