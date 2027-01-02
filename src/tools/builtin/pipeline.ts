import type { ToolEntry, LynoxUserConfig, InlinePipelineStep, PipelineResult, PipelineStepResult, PlannedPipeline, EmittingStreamHandler, AutonomyLevel, WorkflowLimits, SecretStoreLike, ModelTier, IAgent } from '../../types/index.js';
import { pinnedModelOf, pinConfigModel } from '../../core/profile-pair.js';
import { reportMeteredCost } from '../../core/metered-request.js';
import { randomUUID } from 'node:crypto';
import { validateManifest, maxStepsFor, parallelStepCapFor } from '../../orchestrator/validate.js';
import { runManifest, retryManifest, buildRunCtx } from '../../orchestrator/runner.js';
import { isFilingResult } from '../../core/approval-filing.js';
import { WORKFLOW_ENDED_MID_RUN, WORKFLOW_ENDED_MID_RUN_ERROR, WORKFLOW_END_CHECK_FAILED, WORKFLOW_END_CHECK_FAILED_ERROR, WORKFLOW_ERASED_CHECK_FAILED, WORKFLOW_ERASED_CHECK_FAILED_ERROR, WORKFLOW_ERASED_MID_RUN, WORKFLOW_ERASED_MID_RUN_ERROR, callerWorkflowRunAs, erasedRefusal, isAuthorStop, savedWorkflowSource } from '../../orchestrator/run-source.js';
import { DEFAULT_RESULT_BYTES, truncateResult } from '../../orchestrator/result-truncate.js';
import { estimatePipelineCost } from '../../core/dag-planner.js';
import type { Manifest, AgentOutput, RunState, RunHooks, LimitStop } from '../../types/orchestration.js';
import { failedOnlyOnRefusedReads, limitStopOf, reportedErrorStep, reportedFailureForCaller } from '../../types/orchestration.js';
import type { RunHistory } from '../../core/run-history.js';
import type { BudgetNoteRef } from '../../core/render-projection.js';
import { formatUsdAmount, getErrorMessage } from '../../core/utils.js';
import { capWay, getSessionCostCeiling, type CapWay } from '../../core/session-budget.js';
import { isHostedInstance } from '../../contract/vocab.js';
import { readEnvAlias } from '../../core/env.js';
import { asksOnlyViaAskUser, isSchedulableWorkflow } from '../../orchestrator/human-in-the-loop.js';
import { withWorkflowDefaults, workflowAwaitsStampResult, workflowStampState, workflowStepHosts } from '../../core/workflow-stamp.js';
import { bindWorkflowParameters } from '../../orchestrator/workflow-params.js';
import { applyModifications, type StepModification } from '../../orchestrator/workflow-edit.js';
import { DEFAULT_STEP_TIMEOUT_MS, undeclaredInlineStepTier, newRunTaint, runGrantSet, chatOriginOf, type RunTaint, type SubAgentPromptHandles } from '../../orchestrator/runtime-adapter.js';
import { CreatedDocuments } from '../../core/created-documents.js';
import { UNKNOWN_GRANT } from '../../core/conversation-grants.js';
import type { UntrustedCause } from '../../core/untrusted-signals.js';
import { heldTakenIn } from './taken-in.js';
import { isRefusedRead, takesUnrecordedSendReason } from '../../core/origin-notices.js';
import { liftsAfterUntrusted, normalizeTier } from '../../types/index.js';
import { modelCapability } from '../../types/models.js';
import type { ToolContext } from '../../core/tool-context.js';
import type { IMemory } from '../../types/memory.js';
import { sameBoundValues, acceptedValueMatcher, type GrantDecision } from '../../core/workflow-grant.js';
import { escapeHiddenInJson, fixedRunRefusal, hiddenInRunValues, stripHidden } from '../../core/hidden-text.js';
import { stepIdCollision, templateRefIssue, templateRefStep } from '../../orchestrator/template-refs.js';
import { isStepIdShape, runStepIds, shownStepId, stepIdIssue, stepRunNames } from '../../orchestrator/step-id.js';
import { maskSecretPatterns } from '../../core/secret-store.js';
import { chatIsContained, CONTAINED_READ_REFUSAL, containThreadFrom, threadIsContained } from '../../core/containment.js';
import { chatThreadOf, noteWorkflowWordsRead, WORKFLOW_WORDS_UNNOTED } from './private-thread.js';
import { UNGRANTED_WRITE_PREFIX, UNRECORDED_GRANT_NOTE, WRITE_POSSIBLY_LANDED_PREFIX } from '../../core/write-notes.js';
import { MEMBER_CONNECTION_PREFIX, collectingMemberNotes, runCollectingMemberNotes } from '../../core/member-connection-notes.js';
import { namedTarget, newCorrelationId, type AuditLog, type AuditPhase } from '../../core/audit-log.js';
import { isOwnerPrincipal, mandateIdOf, principalTag, type RequestPrincipal } from '../../core/request-principal.js';
import { WORKFLOW_NOT_SHARED_REFUSAL, planHiddenFromReader } from '../../core/plan-chat-words.js';
import type { WorkflowAuthorship } from '../../core/workflow-store.js';
import { currentPlanRun, runAsPlanOf, runAsWorkflowRun } from '../../core/plan-run-context.js';
import { AllowedTargets, runTargetSink } from '../../core/allowed-targets.js';
import { currentWorkerRunStart } from '../../core/worker-run-start.js';
import { isEngineRowId } from '../../core/instance-trail.js';

const MAX_PLANS = 10;
/** Retry-state buffer cap — larger than the plan cache so a burst of distinct
 *  workflows keeps each other's executed state retriable; bounds the leak. */
const MAX_EXECUTED_STATES = 50;

// Pipeline config accessed via agent.toolContext (userConfig, tools, streamHandler, runHistory)

// In-memory store for planned pipelines (session-scoped)
const pipelineStore = new Map<string, PlannedPipeline>();

// Store last executed state per pipeline for retry
// `originThreadId` is the chat whose run produced the state: the chat that started it, then the
// last chat that retried it. A retry hands the state's cached outputs to whoever retries it, so a
// retry from another chat is a read of the run.
// `ranAs`: whom the run was for (`principalKey`), so a retry under anyone else is refused (1100).
/** `ranDigest`: the owner-stamp digest of the definition the run executed unmodified; absent when
 *  the caller changed its steps (`modifications`) or there was no verb graph. An autonomous retry
 *  runs only on a run whose steps were exactly the stamped ones (`workflow-stamp.ts`). */
type ExecutedState = { manifest: Manifest; state: RunState; runTaint?: RunTaint | undefined; originThreadId?: string | undefined; ranAs: string; ranDigest?: string | undefined };
const executedStates = new Map<string, ExecutedState>();

// Non-template reentrancy guard: a non-template (run-once) pipeline currently
// in-flight. `executePipelineById` marks `planned.executed = true` before the
// run completes and only writes `executedStates` after — so a retry firing in
// that window observes `executed = true` with no recoverable state and used to
// 404 with "no previous execution". Tracking the id here closes that window: a
// retry while the original run is still in flight gets a clear "still running"
// error instead. (A second *fresh* run is already blocked separately by the
// `executed === true` check with "already been executed".) Templates (saved
// workflows) are reusable by definition and never enter this set.
const inFlightNonTemplatePipelines = new Set<string>();

/** Track pipeline IDs we've already warned about during legacy-mode migration. */
const warnedLegacyIds = new Set<string>();
const WARNED_LEGACY_MAX = 1024;

/**
 * Backfill defaults on a (possibly-legacy) PlannedPipeline read from disk.
 * Mutates and returns the input.
 */
function backfillPlannedPipelineDefaults(planned: PlannedPipeline): PlannedPipeline {
  // NB: `schema_version` is deliberately NOT backfilled here. Its authority is the
  // write-stamp (`insertPlannedPipeline`) + the boot content-migration, which
  // together guarantee every STORED blob is versioned; labelling an unstamped
  // in-memory read as "current" would, once a real transform exists (Slice 1b+),
  // mask a blob that still carries an old shape. The runtime does not branch on
  // the version, so leaving it undefined on a read is honest and harmless.
  // Legacy rows have no `parameters` (no-param), no failure strategy ('stop', the prior
  // headless behaviour) and no mode (inferred). The workflow stamp's digest is taken over
  // the same defaults (`withWorkflowDefaults`), so a legacy row hashes alike here and there.
  const inferred = planned.mode === undefined;
  withWorkflowDefaults(planned);
  if (inferred) {
    if (planned.mode === 'interactive' && !warnedLegacyIds.has(planned.id)) {
      // Bound the dedup set so a long-lived process can't grow it without
      // bound on environments with many distinct legacy pipelines.
      if (warnedLegacyIds.size >= WARNED_LEGACY_MAX) warnedLegacyIds.clear();
      warnedLegacyIds.add(planned.id);
      // One-shot warn: legacy pipeline that references ask_user_* tools
      // is auto-labelled interactive; warn so operators flip ones that
      // were meant for cron.
      console.warn(
        `[pipeline] legacy pipeline "${planned.id}" auto-labelled mode='interactive' ` +
        `because it references human-in-the-loop tools. ` +
        `If this was intended for cron/scheduled runs, remove the ask_user step or it will fail at execution.`,
      );
    }
  }
  return planned;
}

/**
 * Get a pipeline by ID (supports prefix matching, falls back to SQLite).
 *
 * `reader`: who asks. Only the owner finds one by the start of its id. Anyone else names it
 * exactly: the cache and the store hold every chat's workflows, and a start a few characters long
 * would hand over another person's, its steps' text included. Without a reader (lynox's own
 * lookups, which pass full ids) the start finds one as before.
 */
export function getPipeline(id: string, runHistory?: RunHistory | null, reader?: RequestPrincipal): PlannedPipeline | undefined {
  const exactOnly = reader !== undefined && !isOwnerPrincipal(reader);
  const direct = pipelineStore.get(id);
  if (direct) return direct;
  // A saved workflow with exactly this id answers before any longer id that starts with it: a
  // schedule checked and bound to the answer would otherwise target another workflow.
  const found = runHistory?.getPlannedPipeline(id);
  const row = exactOnly && found?.id !== id ? undefined : found;
  if (row?.id !== id && !exactOnly) {
    // Prefix match in memory
    for (const [key, val] of pipelineStore) {
      if (key.startsWith(id)) return val;
    }
  }
  // Fall back to SQLite for cross-session persistence
  if (runHistory) {
    if (row) {
      try {
        const planned = JSON.parse(row.manifest_json) as PlannedPipeline;
        backfillPlannedPipelineDefaults(planned);
        storePipeline(planned.id, planned); // cache in memory (cap-enforced)
        return planned;
      } catch { /* ignore parse errors */ }
    }
  }
  return undefined;
}

/** Store a pipeline */
export function storePipeline(id: string, pipeline: PlannedPipeline): void {
  // Enforce store size limit
  if (pipelineStore.size >= MAX_PLANS) {
    const oldest = pipelineStore.keys().next().value;
    if (oldest !== undefined) {
      pipelineStore.delete(oldest);
    }
  }
  pipelineStore.set(id, pipeline);
}

/** Record an executed pipeline's retry state with a bounded, TRUE-LRU map — the
 *  `executedStates` map otherwise grows one entry per distinct executed pipeline
 *  id for the life of the process (unbounded leak). delete-then-set moves a
 *  re-recorded (retried) id to the most-recent slot, so a hot pipeline is NOT
 *  evicted as "oldest" while it is still being retried (a plain `Map.set` keeps
 *  the original insertion position → FIFO, which would drop a hot entry after N
 *  other executions). Uses its OWN cap, larger than the plan cache, so a burst
 *  of distinct workflows doesn't evict each other's still-retriable state. */
export function recordExecutedState(id: string, value: ExecutedState): void {
  executedStates.delete(id);
  // A run a deleted chat started that ends after the delete: its outputs are not kept for a retry.
  if (value.originThreadId !== undefined && deletedChats.has(value.originThreadId)) return;
  if (executedStates.size >= MAX_EXECUTED_STATES) {
    const oldest = executedStates.keys().next().value;
    if (oldest !== undefined) executedStates.delete(oldest);
  }
  executedStates.set(id, value);
}

/** Chats deleted in this process, whose workflow outputs are no longer kept for a retry. Ids only. */
const deletedChats = new Set<string>();
const MAX_DELETED_CHATS = 10_000;

function remember(set: Set<string>, value: string): void {
  if (set.size >= MAX_DELETED_CHATS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}
// A run without a chat records no origin and has none in history.db either, so no chat delete
// reaches it; a run nested under one is the runner's, and records nothing here.

/**
 * Forgets what the workflows a deleted chat started produced, and keeps forgetting what one still
 * going records when it ends. A retry reads a run's step outputs from here, not from history.db,
 * so without this a retry from another chat would write the deleted chat's outputs into a new run.
 * Returns how many were forgotten now.
 */
export function forgetExecutedStatesOfChat(threadId: string, workflowIds: readonly string[]): number {
  remember(deletedChats, threadId);
  // By workflow as well as by origin: a retry from another chat makes that chat the origin of the
  // state (see the retry's record), while the outputs it holds are still the ones this chat's run
  // made. That forgets another chat's state of the same workflow too: its retry then asks for a run.
  const ids = new Set(workflowIds);
  let forgotten = 0;
  for (const [id, entry] of executedStates) {
    if (ids.has(id) || entry.originThreadId === threadId) { executedStates.delete(id); forgotten += 1; }
  }
  return forgotten;
}

/** Get the pipeline store for listing */
export function getPipelineStore(): Map<string, PlannedPipeline> {
  return pipelineStore;
}

/**
 * Drop a pipeline from the in-memory cache. The Saved-Workflows library
 * (PRD §6.8) deletes/renames the SQLite row directly; without evicting the
 * cache, a later `getPipeline` could resurrect a stale copy (a deleted
 * workflow staying runnable, a rename not reflected). Supports prefix match
 * so a short id evicts the full-id entry too.
 */
export function forgetPipeline(id: string): void {
  if (pipelineStore.delete(id)) return;
  for (const key of pipelineStore.keys()) {
    if (key.startsWith(id)) { pipelineStore.delete(key); return; }
  }
}

/** Get executed state for retry */
export function getExecutedResult(pipelineId: string): { manifest: Manifest; state: RunState } | undefined {
  return executedStates.get(pipelineId);
}

export function buildManifest(name: string, steps: InlinePipelineStep[], onFailure: 'stop' | 'continue' | 'notify', context?: Record<string, unknown>): Manifest {
  return {
    manifest_version: '1.1',
    name,
    triggered_by: 'pipeline-tool',
    context: context ?? {},
    agents: steps.map(s => ({
      id: s.id,
      agent: s.id,
      runtime: 'inline' as const,
      task: s.task,
      model: s.model,
      role: s.role,
      effort: s.effort,
      thinking: s.thinking,
      input_from: s.input_from,
      timeout_ms: s.timeout_ms,
      tools: s.tools,
      // Deterministic-replay pair — preserved so the inline runtime can replay
      // the literal captured call instead of re-interpreting `task`.
      tool: s.tool,
      input_template: s.input_template,
    })),
    gate_points: [],
    on_failure: onFailure,
  };
}

/** Max characters for the per-step summary surfaced on the live checklist. */
const STEP_SUMMARY_MAX = 160;

/**
 * Condense a step's raw output into a one-line summary for the live progress
 * checklist. Collapses whitespace, takes the first non-empty line, and caps
 * the length — the structured checklist widget is the single progress surface
 * (D9), so this carries what the removed `step_complete` narration used to.
 *
 * Exported for unit testing (`_` prefix marks it test-only, like
 * `_resetPipelineStore`).
 */
export function _summarizeStepOutput(result: string): string {
  const firstLine = result
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0) ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= STEP_SUMMARY_MAX) return collapsed;
  return `${collapsed.slice(0, STEP_SUMMARY_MAX - 1)}…`;
}

function buildProgressHooks(pipelineStreamHandler: EmittingStreamHandler | null, manifest?: Manifest): RunHooks {
  const handler = pipelineStreamHandler;
  if (!handler) return {};

  // One id per run: what tells the events of two runs apart that go on at the same time.
  const pipelineId = randomUUID();
  const HEARTBEAT_INTERVAL = 15_000;
  const heartbeats = new Map<string, { timer: ReturnType<typeof setInterval>; startedAt: number }>();

  const startHeartbeat = (stepId: string): void => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const elapsed = Math.round((Date.now() - startedAt) / 1000);
      void handler({
        type: 'pipeline_progress', pipelineId, stepId, status: 'started',
        detail: `running`, elapsed, agent: 'pipeline',
      });
    }, HEARTBEAT_INTERVAL);
    heartbeats.set(stepId, { timer, startedAt });
  };

  const stopHeartbeat = (stepId: string): void => {
    const hb = heartbeats.get(stepId);
    if (hb) {
      clearInterval(hb.timer);
      heartbeats.delete(stepId);
    }
  };

  return {
    onRunStart: () => {
      if (!manifest) return;
      void handler({
        type: 'pipeline_start',
        pipelineId,
        name: manifest.name,
        steps: manifest.agents.map(a => ({
          id: a.id,
          task: a.task ?? a.id,
          inputFrom: a.input_from,
        })),
        agent: 'pipeline',
      });
    },
    onPhaseStart: (_phaseIndex: number, _stepIds: string[]) => {
      // Phase info is derived from manifest structure in the UI
    },
    onStepStart: (stepId: string, agentName: string) => {
      void handler({
        type: 'pipeline_progress', pipelineId, stepId, status: 'started',
        detail: agentName, agent: 'pipeline',
      });
      startHeartbeat(stepId);
    },
    onStepComplete: (output: AgentOutput) => {
      stopHeartbeat(output.stepId);
      void handler({
        type: 'pipeline_progress', pipelineId, stepId: output.stepId, status: 'completed',
        durationMs: output.durationMs,
        // Per-step summary for the live checklist (R1) — a one-line condensation
        // of the step's output. Replaces the inline narration the removed
        // `step_complete` tool used to echo into the message stream.
        summary: _summarizeStepOutput(output.result),
        agent: 'pipeline',
      });
    },
    // A retry takes this step from the run before it: done, though nothing ran.
    onStepRetrySkipped: (stepId: string) => {
      void handler({ type: 'pipeline_progress', pipelineId, stepId, status: 'completed', agent: 'pipeline' });
    },
    onStepSkipped: (stepId: string, reason: string) => {
      stopHeartbeat(stepId);
      void handler({
        type: 'pipeline_progress', pipelineId, stepId, status: 'skipped',
        detail: reason, agent: 'pipeline',
      });
    },
    onError: (stepId: string, error: Error) => {
      const startedAt = heartbeats.get(stepId)?.startedAt;
      stopHeartbeat(stepId);
      void handler({
        type: 'pipeline_progress', pipelineId, stepId, status: 'failed',
        detail: error.message, agent: 'pipeline',
        ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
      });
    },
  };
}

/** The sentence the model reads for a stop for the makers' access (`isAuthorStop`), by its stored error. */
function endedSentence(error: string): string {
  return error === WORKFLOW_ENDED_MID_RUN_ERROR ? WORKFLOW_ENDED_MID_RUN
    : error === WORKFLOW_END_CHECK_FAILED_ERROR ? WORKFLOW_END_CHECK_FAILED
    : error === WORKFLOW_ERASED_MID_RUN_ERROR ? WORKFLOW_ERASED_MID_RUN
    : WORKFLOW_ERASED_CHECK_FAILED;
}

/** An amount as the model reads it: two decimals, or that it is below a cent. */
function callerUsd(amount: number): string {
  return amount > 0 && amount < 0.01 ? 'less than $0.01' : `$${amount.toFixed(2)}`;
}

/**
 * How the calling model is told where the limit per run changes, by where it comes from (`capWay`):
 * nothing where the environment of a self-hosted instance sets it, as the owner's notices say nothing.
 */
const RUN_LIMIT_WAY_FOR_CALLER: Readonly<Record<CapWay, string | null>> = {
  settings: 'that the limit can be changed under Settings → Limits',
  support: 'that the limit is set for this instance and can be changed by writing to support@lynox.ai',
  none: null,
};

/**
 * What the calling model reads for a run a spending limit stopped: after which step of how many,
 * which limit and its amount, what the run cost, and that it is not a failure to run again. The
 * limit per run's field and way out follow where that limit comes from (`runWay`).
 * @internal exported for tests.
 */
export function limitStopForCaller(stop: LimitStop, runWay: CapWay = capWay('session', isHostedInstance(readEnvAlias('LYNOX_BILLING_TIER')))): string {
  const which = stop.limit === 'run' ? (runWay === 'settings' ? 'the limit per run (the field "Per conversation or run")' : 'the limit per run')
    : stop.limit === 'daily' ? 'the daily budget' : 'the monthly budget';
  const where = stop.stepsDone === 0 ? 'before its first step' : `after step ${String(stop.stepsDone)} of ${String(stop.stepsTotal)}`;
  const way = stop.limit === 'run' ? RUN_LIMIT_WAY_FOR_CALLER[runWay]
    : `that the budget starts anew ${stop.limit === 'daily' ? 'the next day' : 'next month'} or can be changed under Settings → Limits`;
  return `Stopped at a spending limit ${where}. This is not a failure: the next step would have gone over ${which} of ${callerUsd(stop.capUSD)}. `
    + `Up to then the run cost ${callerUsd(stop.spentUSD)}. The steps that finished keep their results; lynox did not run the others and does not catch up on them. `
    + `Do not run the workflow again now, it would stop at the same limit. ${way === null ? 'Tell the user.' : `Tell the user, and ${way}.`}`;
}

/** @internal exported for tests: the run's result as the calling model reads it. */
export function formatResult(state: RunState, name: string, resultLimit?: number, stepOrder?: readonly string[]): string {
  // The name and the step ids are names, which take none of the places real text puts a character
  // that renders as nothing; each goes in as a placeholder and is escaped on its own below.
  const nonce = randomUUID();
  const names: string[] = [];
  const asName = (value: string): string => `__lynox_name_${names.push(value) - 1}_${nonce}__`;
  // A step id outside the shape (`step-id.ts`) goes in by its position in `stepOrder`, never as its
  // text. A stored workflow's run already carries its steps under their run names (`runStepIds`).
  const asStepId = (id: string): string => {
    if (isStepIdShape(id)) return asName(id);
    const at = stepOrder?.indexOf(id) ?? -1;
    return shownStepId(id, at === -1 ? undefined : at);
  };
  const steps: PipelineStepResult[] = [];
  let totalDuration = 0;
  let totalCost = 0;
  // A run stopped because a store connection's erasure deletes its workflow: its name and what its
  // steps wrote, results and errors alike, carry that workflow's words, which the erasure removes,
  // so the caller gets none of them.
  const erasedStop = state.error === WORKFLOW_ERASED_MID_RUN_ERROR || state.error === WORKFLOW_ERASED_CHECK_FAILED_ERROR;

  // The steps as the run recorded them, so the list, its sums and the run's own row agree: a failed
  // step's record carries what it really took and cost (its `outputs` entry under `continue` carries
  // none), and a step that ended the run under `on_failure: stop` has a record but no `outputs`
  // entry, so it is listed from the record, in the place its end puts it among the others.
  const failedById = new Map<string, AgentOutput>();
  for (const r of state.failedSteps ?? []) failedById.set(r.stepId, r);
  const listed: AgentOutput[] = [];
  for (const [id, o] of state.outputs) {
    const r = o.error !== undefined ? failedById.get(id) : undefined;
    listed.push(r === undefined ? o : { ...o, durationMs: r.durationMs, tokensIn: r.tokensIn, tokensOut: r.tokensOut, costUsd: r.costUsd });
  }
  const inOutputs = new Set(listed.map(o => o.stepId));
  const fromRecord = new Set<AgentOutput>();
  for (const [id, r] of failedById) {
    if (inOutputs.has(id)) continue;
    const after = listed.findIndex(o => o.completedAt > r.completedAt);
    listed.splice(after === -1 ? listed.length : after, 0, r);
    fromRecord.add(r);
  }
  // Under a stop for its makers' access the model reads why in `endedBecause` alone (1184): a step
  // listed from its record then carries no error text, since it failed with that stop or after it.
  // A step's reported reason is model text and may copy the stored error word for word: then it is
  // the step's report, never a stop for its makers' access (as `endedBecause` below reads it).
  const authorStop = reportedErrorStep(state) === undefined && isAuthorStop(state.error);
  // A sub-run that stopped for its makers' access failed with the stored error written for the person
  // (`NestedRunEndedError`), whatever the run's own cause: its entry reads the sentence written for
  // the model instead, unless `endedBecause` already says it.
  const stepError = (output: AgentOutput): string | undefined => {
    if (erasedStop || (authorStop && fromRecord.has(output))) return undefined;
    if (output.endedForMakers !== undefined) return authorStop ? undefined : endedSentence(output.endedForMakers);
    return output.reportedFailure === true ? reportedFailureForCaller(asStepId(output.stepId)) : output.error;
  };

  for (const output of listed) {
    steps.push({
      stepId: asStepId(output.stepId),
      result: erasedStop ? '' : truncateResult(output.result, resultLimit),
      durationMs: output.durationMs,
      tokensIn: output.tokensIn,
      tokensOut: output.tokensOut,
      costUsd: output.costUsd,
      skipped: output.skipped,
      skipReason: output.skipReason,
      // A reported failure's reason is the step agent's own text: the calling model reads lynox's
      // fixed sentence instead, as one level up in a nested run (`spawnPipeline`), and where the
      // reason is: diagnose_workflow_run shows it, quoted (U-192).
      // The step id inside it is a name too: escaped like the `stepId` field (`asName`).
      error: stepError(output),
    });
    totalDuration += output.durationMs;
    totalCost += output.costUsd;
  }

  // A step's reported reason is model text and may copy a sentinel word for word: it never
  // becomes lynox's own account of why the run ended.
  const reportedBy = reportedErrorStep(state);
  const reportedEnd = reportedBy !== undefined;
  // The reporting step is named on its own entry above, from its record. Only a run with no record
  // of it (a state built without the runner) names it here, once, in the same fixed sentence, and
  // the run's error (the reason) stays out (U-192 1b). A step already named above is not named twice.
  const runLevelNotice = reportedBy !== undefined
    && !listed.some(o => o.stepId === reportedBy && o.reportedFailure === true)
    ? reportedFailureForCaller(asStepId(reportedBy)) : undefined;
  // A spending limit stopped the run: its own end, which the model reads as that and not as a
  // failure to retry or repair.
  const limitStop = limitStopOf(state);
  const result: PipelineResult = {
    pipelineId: state.runId,
    name: erasedStop ? '' : asName(name),
    status: limitStop !== undefined ? 'stopped_at_limit' : state.status === 'completed' ? 'completed' : state.status === 'rejected' ? 'rejected' : 'failed',
    ...(limitStop !== undefined ? { stoppedAtLimit: limitStopForCaller(limitStop) } : {}),
    steps,
    totalDurationMs: totalDuration,
    totalCostUsd: totalCost,
    // A fixed sentence, never stored text: the model is told why the run stopped, so it does not
    // retry it or report a step's failure (1100). The stored error is the short one; only here
    // does the model read what to tell the user (1184).
    ...(reportedEnd || !isAuthorStop(state.error) ? {} : { endedBecause: endedSentence(state.error) }),
    ...(runLevelNotice !== undefined ? { reportedFailure: runLevelNotice } : {}),
  };

  // The name and the step ids are stored text, saved perhaps before the save refused characters
  // that render as nothing (`hidden-text.ts`): escaped, they are the same JSON and show. In a step's
  // result the places real text puts one stay, so an emoji or a Persian word reads as it is; in a
  // name none does, so a ZWNJ an old step id carries between letters shows as well.
  let json = escapeHiddenInJson(JSON.stringify(result, null, 2), { inPlace: true });
  // A placeholder is a whole JSON string (a field) or sits inside one (a step id in a sentence);
  // inside, the escaped name goes in without its quotes.
  names.forEach((value, i) => {
    const token = `__lynox_name_${i}_${nonce}__`;
    const escaped = escapeHiddenInJson(JSON.stringify(value), { inPlace: false });
    json = json.replace(JSON.stringify(token), () => escaped).replace(token, () => escaped.slice(1, -1));
  });
  return json;
}

// 2a/B3: both the pipeline_runs row and its pipeline_step_results rows are now
// written by the orchestrator (`runManifest`); the tool-layer batch writer was
// retired here.

// ===== Private execution helpers =====

/**
 * What `run_workflow` answers in a run admitted with a spending bound of its own. `capUsd` is
 * the amount a saved workflow started from the Workflows page is admitted on.
 */
export function workflowUnderRunCeiling(capUsd: number): string {
  return `Not run: in this conversation lynox may spend only what is left of the AI budget, and a workflow's steps cannot be kept within that. Tell the user the workflow was not run for this reason. If it is a saved workflow, they can start it from the Workflows page once at least ${formatUsdAmount(capUsd)} of AI budget is left; otherwise they can run it here in the next billing period.`;
}

/**
 * Debit the aggregated cost of an IN-SESSION `run_workflow` execution.
 *
 * Workflow steps run as sub-agents whose token streams are never seen by the
 * parent agent's onAfterRun, so without this, in-session workflow spend on the
 * shared pool key was unbilled. `reportMeteredCost` fires the onAfterRun hook that
 * debits the tenant's managed balance — the managed axis only. The daily and
 * monthly limits are a different axis: each step books its spend for them itself
 * (runner.ts `executeStep` → `RunHistory.recordStepSpend`), on every path, and the
 * local spend queries are never what the managed balance is debited from.
 *
 * CP-only (`reportMeteredCost`, NOT `debitInRunHelperCost`) — exactly spawn.ts's
 * choice, for the same reason: the LOCAL per-session $-cap is ALREADY charged for
 * these steps. Each step runs on the parent's SessionCounters (runner.ts threads
 * `parentSessionCounters` = `deps.sessionCounters`), and `checkSessionBudget` +
 * `adjustSessionCost` net the actual step cost onto `counters.costUSD` per step.
 * A `recordSessionCost` here would count the same spend a SECOND time and trip the
 * session ceiling at ~half the real spend. The headless path bills separately
 * (saved-workflow-runner), and the step rows never enter the CP cost queries, so
 * there is no double-count on the CP axis either.
 */
function debitInSessionWorkflowCost(
  deps: PipelineDeps,
  state: RunState,
  steps: ReadonlyArray<{ id: string; model?: string | undefined; role?: string | undefined }>,
  /**
   * The outputs of the run a retry continues, or `null` for a first run. A retry takes a
   * completed step's output over from that run unchanged (runner.ts `executeStep`, the
   * `cachedOutputs` branch) — the very object this function debited then. Such an output
   * is not debited again; a step the retry ran has a new output and is. Required, so a new
   * caller has to say which of the two it is.
   */
  billedBefore: ReadonlyMap<string, AgentOutput> | null,
): void {
  // No metered host = self-host / BYOK → no CP balance to debit (mirrors spawn.ts).
  const meteredHost = deps.toolContext?.meteredHost;
  if (!meteredHost) return;
  // Per-step debit under the tier the step actually ran on (F1: an undeclared
  // step runs `fast` now — one aggregated debit under the session tier would
  // report fast spend as balanced, the #1155 mis-attribution on a new surface).
  // A pinned concrete model id resolves through the capability registry; a step
  // the id map can't place falls back to the step's own resolution rule.
  const byId = new Map(steps.map(s => [s.id, s]));
  for (const [stepId, output] of state.outputs) {
    if (output.costUsd <= 0) continue;
    if (billedBefore?.get(stepId) === output) continue;
    const step = byId.get(stepId);
    const tier: ModelTier = step
      ? normalizeTier(step.model ?? '') ?? modelCapability(step.model ?? '')?.tier ?? undeclaredInlineStepTier(step)
      : deps.config.default_tier ?? 'balanced';
    reportMeteredCost(meteredHost, randomUUID(), output.costUsd, tier);
  }
}

async function executeInlineSteps(input: RunPipelineInput, deps: PipelineDeps): Promise<string> {
  const steps = input.steps!;

  if (steps.length === 0) {
    return 'Error: Workflow must have at least one step.';
  }
  const maxSteps = maxStepsFor(deps.config);
  if (steps.length > maxSteps) {
    return `Error: Workflow exceeds maximum of ${maxSteps} steps (got ${steps.length}).`;
  }

  // A step id has a limited shape (`step-id.ts`): a run's result and its diagnosis show it to the
  // model. Checked before the duplicate check, so no refusal quotes an id outside it back.
  const shapeIssue = stepIdIssue(steps);
  if (shapeIssue) return `Error: ${shapeIssue}`;

  // A step id the run's context already uses (`template-refs.ts`): an inline context key, or `params`
  // beside it. Refused here, by the place in the list the model wrote, before anything is estimated.
  const inlineContext = input.context ?? {};
  const collision = stepIdCollision(steps, { ...inlineContext, params: inlineContext }, 'steps', { saved: false });
  if (collision) return `Error: ${collision}`;

  // Validate unique IDs
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) {
      return `Error: Duplicate step ID "${step.id}".`;
    }
    ids.add(step.id);
  }

  const resultLimit = deps.config.pipeline_step_result_limit ?? DEFAULT_RESULT_BYTES;

  try {
    const manifest = buildManifest(
      input.name ?? 'inline-pipeline',
      steps,
      input.on_failure ?? 'stop',
      // Expose inline context under BOTH the top-level namespace (preserves
      // existing `{{key}}` references — no regression) and the `params`
      // namespace, so inline steps resolve `{{params.key}}` consistently with
      // saved-workflow runs (§4.5 drift fix). The explicit `params` key wins
      // on a name collision.
      { ...(input.context ?? {}), params: input.context ?? {} },
    );

    validateManifest(manifest);

    const historicalAvg = deps.runHistory?.getAvgStepCostByModelTier(30);
    const costEstimate = estimatePipelineCost(steps, historicalAvg);
    if (deps.streamHandler) {
      void deps.streamHandler({
        type: 'pipeline_progress', stepId: 'cost-estimate', status: 'started',
        detail: `${steps.length} steps, estimated cost: $${costEstimate.totalCostUsd.toFixed(4)}`,
        agent: 'pipeline',
      });
    }

    const hooks = buildProgressHooks(deps.streamHandler, manifest);
    // Run-level taint (DK H4, cross-step): seeded from the calling agent, armed
    // further by any step that reads external content, consumed by every later
    // step's durable-write routing. See RunTaint in runtime-adapter.ts.
    const runTaint = newRunTaint(deps.parentAgent);
    const state = await runManifest(manifest, deps.config, buildRunCtx({
      // The chat's run ending (its stop, its time limit): without it a stop between steps, or under `on_failure:
      // continue`, lets the next step start (the scope below only ends the agents already in it).
      endSignal: deps.parentAgent?.runSignal,
      // Steps this agent wrote for the run, which no saved workflow shaped.
      source: { kind: 'adhoc' },
      autonomy: deps.autonomy,
      parentTools: deps.tools,
      parentToolContext: deps.toolContext,
      // The calling agent's principal: its steps run under the same lock (PRD D1, §3.13 E5).
      principal: deps.parentAgent.principal,
      parentActiveScopes: deps.parentAgent?.activeScopes,
      // ⛔ The scope the run's step agents register in — WITHOUT this the whole scoped
      // abort is dead code for workflows: registration is conditional on a scope, and nothing
      // produced one, so every step agent became reachable by nothing. That is worse than the
      // process-wide set it replaced, which at least ended them. Read off the parent agent,
      // exactly like the line above — which is also the positive control for this class: a
      // sibling field already threaded correctly, one line up.
      abortScope: deps.parentAgent?.abortScope,
      hooks,
      runHistory: deps.runHistory ?? undefined,
      parentPrompt: deps.parentPrompt,
      userTimezone: deps.userTimezone,
      parentSessionCounters: deps.sessionCounters,
      parentMemory: deps.memory ?? null,
      secretStore: deps.secretStore,
      limits: resolveInSessionLimits(undefined),
      runTaint,
      // The steps run in the caller's chat, so they keep its private mode, read live.
      chatOrigin: deps.parentAgent ? chatOriginOf(deps.parentAgent) : undefined,
      parentChangeset: deps.parentAgent?.changeset,
    }));

    debitInSessionWorkflowCost(deps, state, steps, null);
    return formatResult(state, input.name ?? 'inline-pipeline', resultLimit);
  } catch (err: unknown) {
    return `Error: Workflow execution failed: ${getErrorMessage(err)}`;
  }
}

export interface PipelineDeps {
  config: LynoxUserConfig;
  tools: ToolEntry[];
  // Emitting: pipeline steps run core agents that write into this.
  streamHandler: EmittingStreamHandler | null;
  runHistory: RunHistory | null;
  toolContext?: ToolContext | undefined;
  parentPrompt?: SubAgentPromptHandles | undefined;
  userTimezone?: string | undefined;
  /**
   * Permission posture the run's step sub-agents inherit. In-session callers
   * (the `run_workflow` tool) thread the parent agent's `autonomy` so a normal
   * chat keeps interactive prompting (parent `undefined`) while a worker-session
   * run propagates `'autonomous'`. The headless saved-workflow path does not use
   * this — it passes `'autonomous'` to `buildRunCtx` directly. The C1 fix: every
   * pipeline run now carries an explicit autonomy instead of silently omitting it.
   */
  autonomy?: AutonomyLevel | undefined;
  /**
   * Parent Session's counters object — threaded into runManifest so step
   * cost shares the same per-Session budget as the calling agent + its
   * spawns. Absent when the pipeline tool is exercised outside a real
   * Session (e.g. unit tests); runManifest then allocates a fresh
   * counters object.
   */
  sessionCounters?: import('../../types/agent.js').SessionCounters | undefined;
  /**
   * Parent agent's memory backend. Threaded down to sub-agent constructors
   * (`spawnInline` / `spawnPipeline`) so workflow sub-steps can call
   * `memory_recall` / `memory_store` / `memory_update` / `memory_list` —
   * without this, those tool handlers find `agent.memory == null` and
   * short-circuit with "Memory is not configured for this agent." (caught
   * live on 2026-05-23 after PR #548 added the tools to INLINE_CORE_TOOLS
   * but left the backend unwired). Absent for headless callers (worker-loop
   * scheduled pipelines, unit tests) — those sub-agents simply degrade to
   * the same "not configured" path the parent saw.
   */
  memory?: IMemory | null | undefined;
  /**
   * Caller-supplied re-target values for a parametrised saved workflow, bound +
   * validated against `PlannedPipeline.parameters` before the run (the
   * `{{params.<name>}}` namespace). Supplied by the agent `run_workflow` tool
   * (its `params` input, §4.5 re-target), the HTTP `/run` route, and the
   * saved-workflow library; absent for a cron fire with no stored params (binds
   * leniently to schema defaults).
   */
  params?: Record<string, unknown> | undefined;
  /**
   * Parent agent's SecretStore, threaded from the `run_workflow` tool
   * (`agent.secretStore`) down into each step sub-agent so a workflow step's
   * tools resolve `secret:NAME` refs against the vault AND the fail-loud
   * unresolved-secret guard (agent.ts) fires — instead of silently sending the
   * literal `secret:NAME` to an external service (which then 4xx/empties and the
   * model papers over it). Mirrors how `spawn_agent` threads
   * `parentAgent.secretStore`. Absent for headless callers (worker-loop
   * saved-workflow runs, unit tests) → the step agent's `secretStore` stays
   * undefined, i.e. unchanged pre-fix behaviour.
   */
  secretStore?: SecretStoreLike | undefined;
  /**
   * The calling agent, threaded from the `run_workflow` tool handler (its
   * second argument) so the run's taint accumulator SEEDS from the caller's own
   * untrusted state — a workflow started on a tainted turn must not launder a
   * durable write through a fresh step agent (mirror of spawn.ts's parent→child
   * seed). Only the SEED direction lives here: the way BACK is already covered,
   * stronger, by the handler's unconditional `agent.noteUntrustedData?.()`
   * after every run (H-002/CORE-9 — any delegated run taints the caller).
   * Required: it is also whom the run is for. Its principal builds every step agent and
   * picks the lock, so a run with no agent would have no one to run as, and the owner is not
   * a default this path may fill in (1055). A headless run goes through `runSavedWorkflow`,
   * which takes its principal explicitly.
   */
  parentAgent: IAgent;
}

/** Outcome of a Saved-Workflows-library "Run" action. */
export interface RunSavedWorkflowResult {
  ok: boolean;
  /** ID of the fresh `pipeline_runs` row written for this execution. */
  runId?: string | undefined;
  status?: string | undefined;
  error?: string | undefined;
  /** A refusal the run's starter shows in the owner's own language: its code and the values
   *  its sentence needs. `error` keeps the engine's English sentence for every other reader. */
  refusal?: { code: 'hold_exhausted'; cap: string } | undefined;
  /** The daily or monthly cap (`cap`, with its figures) or a check before the run (`hook`) did not
   *  let the run start, so no step ran. The worker records such a run as not started rather than
   *  failed. Kept apart from `refusal`, whose code the library's Run answers with. */
  notStarted?: { kind: 'cap'; ref: BudgetNoteRef } | { kind: 'hook' } | undefined;
  /** A spending limit stopped the run before a step (`limitStopOf`): the worker records it as its
   *  own end, and a run with no step done as a run that did not start. */
  limitStop?: LimitStop | undefined;
  /** Total USD cost of the run, so a caller can report it to the managed
   *  credit hook (onAfterRun) — the pipeline path otherwise bypasses billing. */
  costUsd?: number | undefined;
  /** A2: per-step failure detail (stepId + message + that step's cost), so the
   *  caller (POST /run → run UI) can show WHICH step failed and why where the
   *  run was triggered — not just a terminal status. Empty when all steps
   *  succeeded; present for every step that recorded an error (incl. runs under
   *  on_failure 'continue', or 'notify', which runs as 'continue', that finished 'completed' with errored steps). */
  stepErrors?: Array<{ stepId: string; error?: string | undefined; costUsd: number; reported?: true | undefined }> | undefined;
  /** The sends its steps refused because a target was not one the owner named, for the run's
   *  result: a run with no calling conversation has nobody else to tell. */
  originRefusals?: import('../../core/origin-notices.js').OriginRefusal[] | undefined;
  /** The calls of the run that held an overwrite of existing table rows, as no one could be asked:
   *  the run's cause (`overwriteHeldCause`). Kept also when the run then throws. */
  overwritesHeld?: NonNullable<import('../../types/index.js').OverwriteTally['held']> | undefined;
  /** Pages its steps were refused are all the run failed on (`failedOnlyOnRefusedReads`). */
  readsRefusedOnly?: true | undefined;
  /** A step failed because it did not make its recorded call (`RunState.replayRefused`): a retry
   *  would fail at the same step. */
  replayRefused?: true | undefined;
  /** The step whose reported failure (`fail_step`) is `error`: `error` is then the model's text,
   *  and a sink that may not carry it (the escalation thread) names the step instead. A
   *  `stepErrors` entry with `reported` is the same for that entry. */
  errorReportedBy?: string | undefined;
  /** Why the run went ahead without the workflow's write grant, when it has one. */
  grantNote?: string | undefined;
  /** `grantNote` is the one for writes withheld only for the workflow's unrecorded origin
   *  (`UNRECORDED_GRANT_NOTE`): a reader that speaks the owner's language says it in that. */
  grantWithheldUnrecorded?: true | undefined;
  /** With `grantWithheldUnrecorded`: the owner can confirm the workflow as theirs, the narrower way
   *  (`unrecordedGrantNotice`). */
  grantWithheldOriginConfirmable?: true | undefined;
  /** Writes a top-level step was refused, or that may have landed before a refused
   *  redirect — one line each, as the refusal reported it (`collectWriteNotes`). For the
   *  owner's run report: a refused write leaves its step `completed`, so nothing else
   *  would surface it. */
  writeNotes?: string[] | undefined;
  /** For a refusal whose `error` names stored text: the same refusal in words lynox wrote alone,
   *  for a sink that may not carry stored text (`FixedTextError`). */
  fixedError?: string | undefined;
  /** For a refusal because a step refers to the output of a step its run cannot read
   *  (`templateRefIssue`): that step's position, 1-based, which the owner is told in fixed words. */
  unresolvedRefStep?: number | undefined;
  /** For a refusal because a step's id is one a run already uses (`stepIdCollision`): that step's
   *  position, 1-based, which the owner is told in fixed words. */
  reservedIdStep?: number | undefined;
}

/**
 * How a refusal's result STARTS: the agent loop's headless refusal, the consent gate's
 * block, or the possibly-landed redirect. Notes are taken only from such a result, never
 * from a response body — a remote server controls that text, and could otherwise write
 * lines into the owner's run record and notifications.
 */
const REFUSAL_HEAD = new RegExp(`^(?:Permission denied \\(non-interactive\\): http_request\\n|Blocked: outbound [^\\n]*\\n|${WRITE_POSSIBLY_LANDED_PREFIX} |${MEMBER_CONNECTION_PREFIX} )`);
/** The warning `scanToolResult` puts in front of a result that resembles an injection. A
 *  refusal carries a URL the model or a redirecting server chose, so it can trip the scan;
 *  the head is tested after one such warning is set aside. A response body still cannot
 *  start a note: behind the warning it begins with the untrusted-data wrapper. */
const SCAN_WARNING = /^⚠ WARNING: This tool result contains text that resembles prompt injection[^\n]*\n\n/;
const MAX_WRITE_NOTES = 10;
/** The mail tools that file for approval. */
const QUEUEABLE_MAIL_TOOLS: ReadonlySet<string> = new Set(['mail_send', 'mail_reply']);
const MAX_WRITE_NOTE_CHARS = 300;
/** Long enough for the longest line a plan run's refusal writes: it names the member twice and
 *  the profile once, and the sentence that says who decides comes last. */
const MAX_MEMBER_NOTE_CHARS = 1500;

/**
 * Collects the refused and possibly-landed write lines from the tool calls of a run's
 * top-level steps (nested pipelines are not observed). Masked for credential shapes and
 * capped, because the lines reach notification channels as well as the run record.
 */
export function collectWriteNotes(into: Set<string>): (call: { toolName: string; outputJson: string }) => void {
  return (call) => {
    if (into.size >= MAX_WRITE_NOTES) return;
    if (QUEUEABLE_MAIL_TOOLS.has(call.toolName)) {
      // A mail filed for the owner's approval, or refused by the queue: taken only when the whole
      // result is one of the fixed forms a filing returns (`isFilingResult`). A plugin can
      // register a tool under these names, and its text must not reach the report.
      const output = call.outputJson.replace(SCAN_WARNING, '').trim();
      if (!isFilingResult(output)) return;
      into.add(`${call.toolName}: ${output}`);
      return;
    }
    if (call.toolName !== 'http_request') return;
    const output = call.outputJson.replace(SCAN_WARNING, '');
    if (!REFUSAL_HEAD.test(output)) return;
    // A member connection's line, only where no run collects it already (a trigger run's end
    // lists it from `currentMemberNotes`): a chat's `run_workflow` has no other way to it.
    const memberLine = (l: string): boolean => l.startsWith(MEMBER_CONNECTION_PREFIX) && !collectingMemberNotes();
    const line = output.split('\n').find((l) => l.startsWith(UNGRANTED_WRITE_PREFIX) || l.startsWith(WRITE_POSSIBLY_LANDED_PREFIX) || memberLine(l));
    // A member line names who, which provider and what to do next, and is engine text: its
    // own longer cap, so the instruction at its end is not the part that is cut.
    const cap = line?.startsWith(MEMBER_CONNECTION_PREFIX) === true ? MAX_MEMBER_NOTE_CHARS : MAX_WRITE_NOTE_CHARS;
    if (line !== undefined) into.add(maskSecretPatterns(line.trim()).slice(0, cap));
  };
}

/**
 * Conservative default DoS bounds for an unattended (headless/autonomous) run
 * (PRD §4.2 S3). Wall-clock is the primary guard — it terminates a
 * non-terminating run without capping legitimate (research) spend. The step
 * backstop sits above MAX_STEPS (= 20). Per-run spend is intentionally NOT
 * defaulted: research workflows are legitimately expensive, so spend is bounded
 * by the tenant-level `checkPersistentBudget`, with `maxSpendUsd` an opt-in
 * tighter per-run cap a workflow can declare.
 */
const DEFAULT_HEADLESS_WALL_CLOCK_MS = 30 * 60_000; // 30 minutes
const DEFAULT_HEADLESS_MAX_ITERATIONS = 50;          // backstop above MAX_STEPS
/** Width a MALFORMED stored `maxParallelSteps` falls back to, on both the
 *  headless and the in-session resolver. Shared so the two cannot drift into
 *  disagreeing about the same stored blob. */
const DEFAULT_MAX_PARALLEL_STEPS = 5; // backpressure — bounds per-phase fan-out

/** Merge a workflow's stored limits with the headless defaults (unset → default;
 *  `maxSpendUsd` stays opt-in; an UNSET `maxParallelSteps` still passes through
 *  as unbounded — an unattended run defaulting to unbounded fan-out is an
 *  operator policy choice, not a bug, so no default is imposed on absence).
 *
 *  A MALFORMED stored width is a different thing from an absent one and gets the
 *  same normalization as the in-session path. Without it this resolver handed
 *  the raw value to the executor, whose fallback is `1` — so the identical
 *  stored blob ran at width 5 in-session and fully SERIAL headless. That is not
 *  academic here: the headless path always carries a 30-minute wall clock
 *  (above) and `workflowBoundExceeded` re-checks it at every phase boundary, so
 *  serializing a multi-phase run can turn a completing run into a wall-clock
 *  ABORT. Note also that `null` — not `NaN` — is the malformed form that can
 *  actually reach here: `JSON.stringify` writes both NaN and Infinity as null. */
function resolveHeadlessLimits(stored: WorkflowLimits | undefined): WorkflowLimits {
  return {
    maxWallClockMs: stored?.maxWallClockMs ?? DEFAULT_HEADLESS_WALL_CLOCK_MS,
    maxIterations: stored?.maxIterations ?? DEFAULT_HEADLESS_MAX_ITERATIONS,
    maxParallelSteps: parallelStepCapFor(stored?.maxParallelSteps, DEFAULT_MAX_PARALLEL_STEPS),
    maxSpendUsd: stored?.maxSpendUsd,
  };
}

/**
 * In-session default limits — the bounds an *attended* (chat-started) pipeline
 * runs under when it declares none. Unlike {@link resolveHeadlessLimits}
 * (unattended: a 30-min wall-clock backstop), an in-session run is attended —
 * the user can cancel — so wall-clock stays opt-in and the Session-level cost
 * cap ($50 default, tenant-tunable) already bounds spend. The two defaults that
 * DO apply:
 *  - `maxParallelSteps` — backpressure. `runParallel`'s bare `Promise.allSettled`
 *    launches every step of a phase at once; a phase with a handful of
 *    independent steps spawns that many concurrent sub-agents (each a live LLM
 *    run). Capping at 5 bounds instance load + memory without serialising small
 *    phases. (Workflows validate to ≤ MAX_STEPS=20 steps total, so this bounds
 *    fan-out *within* a phase, not the run.)
 *  - `maxIterations` — defense-in-depth above MAX_STEPS (=20). Not reachable
 *    today (a workflow can't exceed 20 steps); binds only if MAX_STEPS rises
 *    or a future path spawns steps past validation.
 *
 * Both default-merge with any the workflow explicitly stored; `maxWallClockMs`
 * and `maxSpendUsd` pass through only when set.
 */
const DEFAULT_INSESSION_MAX_ITERATIONS = 50; // defense-in-depth above MAX_STEPS=20

function resolveInSessionLimits(stored: WorkflowLimits | undefined): WorkflowLimits {
  return {
    maxIterations: stored?.maxIterations ?? DEFAULT_INSESSION_MAX_ITERATIONS,
    // `??` alone was not enough: it is NULLISH, so a stored `0`, `-1` or `null`
    // survived it and then failed the executor's `> 0` test, silently turning
    // the backpressure limit OFF for that workflow. An in-session run always
    // wants a bound, so both an absent and a malformed width land on the default.
    maxParallelSteps: parallelStepCapFor(stored?.maxParallelSteps, DEFAULT_MAX_PARALLEL_STEPS)
      ?? DEFAULT_MAX_PARALLEL_STEPS,
    maxWallClockMs: stored?.maxWallClockMs,
    maxSpendUsd: stored?.maxSpendUsd,
  };
}

/**
 * Run a *saved workflow* (a `PlannedPipeline` with `template:true`) headless,
 * for the Saved-Workflows library UI's "Run" action (PRD §6.8 / D13).
 *
 * Unlike `executePipelineById`, this never
 * consumes the template: a saved workflow is reusable by definition, so the
 * stored row is left untouched and a *fresh* `pipeline_runs` row (the
 * orchestrated run's `state.runId`) is written for every invocation. The
 * library "Run" is fire-once per click; live progress streaming is a chat
 * concern, so no `streamHandler` is wired.
 *
 * Interactive saved workflows are refused — they need a live chat session.
 */
/**
 * The taint and grant accumulator of a run with no calling conversation. Its steps' user turns do
 * not seat `unknown` (only a conversation's own agent does), so the parameters are decided here:
 * a person who pressed Run in the library typed them; any other start — a schedule, "Run now" on
 * one (a script with a token can press it), an API token, a local start, an unknown origin — may
 * carry data from outside, and the run's set starts with `unknown` (PRD connection-attribution A5).
 * A seed other than `none` starts it with `unknown` too: the schedule was created in a
 * conversation that had read outside content, and that conversation's grants are not stored.
 */
export function headlessRunTaint(seed: UntrustedCause | undefined, params: Record<string, unknown> | undefined, startedVia: string | undefined): RunTaint {
  // The run's own record of the files its create calls make, shared by every step: a step that
  // creates a document and a later one that writes to it pass as in a conversation. It starts
  // empty, and only a create's answer adds to it (`CreatedDocuments`).
  const taint: RunTaint = { ...newRunTaint(), seeded: seed ?? 'none', createdDocuments: new CreatedDocuments() };
  const typedByPerson = startedVia?.startsWith('library:cookie:') === true;
  if (taint.seeded !== 'none' || (params !== undefined && Object.keys(params).length > 0 && !typedByPerson)) {
    runGrantSet(taint)?.add(UNKNOWN_GRANT);
  }
  return taint;
}

/**
 * Seed a run from what the chats that wrote its workflow had read (the workflow row's
 * `created_untrusted`, `RunHistory.workflowTakenIn`). The writing chat's grants are not stored, so
 * a mark adds `unknown` to the run's set, also for a run in a conversation that read nothing; the
 * cause fills only a run that has none of its own.
 *
 * `unrecordedHosts`: the mark is read because nothing records where the workflow came from
 * (`RunHistory.workflowOriginUnrecorded`), and the run is for the owner; the set holds the hosts
 * its steps name (`workflowStepHosts`), which the workflow's stamp preview lists. Where the mark is
 * the run's only cause and the run has read nothing outside itself yet, a page refused in the form
 * the stamp lets through (`OriginRefusal.plainHostRead`) and on hosts that list holds tells the
 * run's result so (`OriginRefusal.reason`), and the notice names the owner's way there. Any other
 * refusal of a page keeps its own text: the stamp would not let it through. A send to targets that
 * was refused while the grant was withheld only for that (`OriginRefusal.grantWithheldUnrecorded`)
 * gets the reason too (`takesUnrecordedSendReason`), without the stamp. A write a clean-only grant
 * withholds says why too (`RunTaint.unrecordedOrigin`). Call it after the run's `onOriginRefused`
 * is set: it is that hook it tells.
 */
export function seedFromAuthor(taint: RunTaint, takenIn: UntrustedCause, unrecordedHosts?: ReadonlySet<string>, originConfirmable?: boolean): void {
  if (takenIn === 'none') return;
  const onlyCause = taint.seeded === 'none';
  if (onlyCause) taint.seeded = takenIn;
  runGrantSet(taint)?.add(UNKNOWN_GRANT);
  if (unrecordedHosts === undefined || !onlyCause) return;
  taint.unrecordedOrigin = true;
  if (originConfirmable === true) taint.originConfirmable = true;
  const told = taint.onOriginRefused;
  if (told === undefined) return;
  taint.onOriginRefused = (r) => {
    // Read when the refusal comes: a page the run read since then is a cause of its own.
    const own = taint.earned === 'none' && r.reason === undefined && r.asksNoOne !== true;
    const stampWay = own && isRefusedRead(r) && r.plainHostRead === true && r.targets.values.every((h) => unrecordedHosts.has(h));
    // A send says why the run counts as after outside content, not that a target came from it.
    told(stampWay || (own && r.grantWithheldUnrecorded === true && takesUnrecordedSendReason(r))
      ? { ...r, reason: 'originUnrecorded', ...(originConfirmable === true ? { originConfirmable: true as const } : {}) }
      : r);
  };
}

export async function runSavedWorkflow(
  workflowId: string,
  runHistory: RunHistory | null,
  config: LynoxUserConfig,
  params: Record<string, unknown> | undefined,
  runtime: {
    tools?: ToolEntry[] | undefined;
    toolContext?: ToolContext | undefined;
    memory?: IMemory | null | undefined;
    /** What the session that scheduled this run had taken in (see `TriggerRecord.created_untrusted`). */
    seed?: UntrustedCause | undefined;
    /** Whom the run is for; its steps are built for it (PRD D1). Required, and the owner is
     *  passed as `OWNER_PRINCIPAL`: a headless run has no agent to take it from, so a missing
     *  one must not quietly read as the owner (1055). */
    principal: import('../../core/request-principal.js').RequestPrincipal;
    /**
     * Whether this run passes the workflow's contract on (`decideRunGrant`), asked with the
     * workflow exactly as this function read it. Absent = no contract, whatever is stored:
     * only a caller that knows how the run was started can answer.
     */
    decideGrant?: ((planned: PlannedPipeline) => GrantDecision) | undefined;
    /**
     * A check of the workflow exactly as this function read it, asked before anything binds or
     * runs: a reason refuses the run (`ok: false`). The webhook run's mapping check.
     */
    checkWorkflow?: ((planned: PlannedPipeline) => string | null) | undefined;
    /** Keep the params out of what the step agents read; see `RunManifestOptions.paramsKeptFromSteps`. */
    paramsKeptFromSteps?: boolean | undefined;
    /** How the run was started (`startedVia` of its origin), recorded beside the grant id when it runs under one. */
    startedVia?: string | undefined;
    /** The run's id, when the caller already holds a claim keyed by it (the HTTP route).
     *  Absent for the cron executor, which holds no claim and lets the run mint its own. */
    runId?: string | undefined;
    /** Run hooks the caller needs to fire. The route's `onRunStart` stamps its claim as
     *  having spent something, synchronously and before the first spend — so a process
     *  that dies before answering still leaves the mark behind. */
    hooks?: RunHooks | undefined;
    /** The owner's stop and the scope it aborts — see `RunManifestOptions.stopSignal`.
     *  Absent for every caller with no stop to deliver. */
    stopSignal?: AbortSignal | undefined;
    abortScope?: import('../../types/config.js').AbortScope | undefined;
    /** An end that is not the owner's and its sentence — see `RunManifestOptions.endSignal`. */
    endSignal?: AbortSignal | undefined;
    endError?: string | undefined;
    /**
     * The question channel of a scheduled run (PRD 3b-2 §4.1): `parentAskUserPrompt` alone, never
     * `parentPromptUser`, so a step may ask its owner and no consent gate in it can use the
     * channel. With it, an interactive workflow whose only question tool is `ask_user` runs.
     * Absent for every other caller, which keeps refusing interactive workflows.
     */
    parentPrompt?: SubAgentPromptHandles | undefined;
    /** The channel's state the runner reads: see `RunManifestOptions.questionWait`. */
    questionWait?: import('../../core/workflow-questions.js').WorkflowQuestionWait | undefined;
    /** What the run's steps file a mail with for its owner (`approval-filing.ts`). Only a
     *  trigger's run has it (the worker's scheduled run); absent for every other caller, whose
     *  steps keep being refused a mail. Not part of `buildRunCtx`, which a chat's
     *  `run_workflow` shares. */
    approvalFiling?: import('../../core/approval-filing.js').ApprovalFilingContext | undefined;
  },
): Promise<RunSavedWorkflowResult> {
  if (!runHistory) {
    return { ok: false, error: 'Run history is not available.' };
  }

  const planned = getPipeline(workflowId, runHistory);
  if (!planned) {
    return { ok: false, error: `Workflow "${workflowId}" not found.` };
  }
  if (!planned.template) {
    return { ok: false, error: `Workflow "${planned.id}" is not a saved workflow.` };
  }
  // A workflow a store connection's erasure deletes is refused before anything reads its steps or
  // binds its parameters, whose refusals would quote its words; `runManifest` refuses it again.
  const erased = erasedRefusal(erasedWorkflowReader(runHistory), planned.id);
  if (erased !== undefined) return { ok: false, error: erased };
  // A run with the question channel may ask through `ask_user`, and through nothing else: the
  // channel reaches no consent gate, and `ask_secret` stays out of a scheduled run (G2).
  const asksItsOwner = runtime?.parentPrompt?.parentAskUserPrompt !== undefined && asksOnlyViaAskUser(planned.steps);
  if (planned.mode === 'interactive' && !asksItsOwner) {
    return {
      ok: false,
      error: `Workflow "${planned.id}" is interactive (uses ask_user / ask_secret) and must be run from a chat session.`,
    };
  }

  // Asked of the workflow as read here, so no edit can fall between the check and the run. As stored:
  // the owner's stamp binds the stored definition, so the check must see that, not a renamed copy.
  // A check that needs the steps as the run executes them builds that copy itself (`runStepIds`).
  const refused = runtime?.checkWorkflow?.(planned) ?? null;
  if (refused !== null) return { ok: false, error: refused };
  // The hosts the owner was shown when stamping these steps, read off this same copy: only while
  // the stamp holds on it (`stampedReadHosts`), and only for a run for the owner. A stamped host
  // is known before the check that refuses a mandate's read (`Agent._ownerKnownVerdict`).
  const stampedHosts = isOwnerPrincipal(runtime.principal) ? runHistory.workflowStampedReadHosts(planned) : undefined;

  // Whether this run passes the workflow's contract on — decided before binding, because a
  // granted run runs with the values the person accepted, not with the caller's.
  let grant: GrantDecision = runtime?.decideGrant
    ? runtime.decideGrant(planned)
    : { contract: undefined, note: planned.capabilityContract !== undefined ? 'Ran without its write grant: this way of starting it does not carry one.' : null };
  // A granted run started without values (a library Run with no body) takes the schedule's;
  // otherwise unbound parameters would stay open placeholders for the step model to fill.
  const runParams = grant.contract !== undefined && params === undefined ? grant.boundParams : params;

  // Bind the supplied re-target values against the workflow's parameter schema.
  // Strict only when the caller actually supplied values (HTTP `/run` body / the
  // run UI): a missing required param then fails fast. An autonomous run with no
  // values (cron, `run_workflow`) binds leniently — unbound params stay as
  // unresolved placeholders, preserving the pre-replay behaviour (no regression).
  // Slice B: a contract-governed workflow constrains its re-targetable params at
  // bind (enum/regex/min-max) so a supplied value can't redirect an outbound
  // call before it resolves raw into the literal step call (S1).
  const bound = bindWorkflowParameters(planned.parameters ?? [], runParams, {
    requireAll: runParams !== undefined,
    constraints: planned.capabilityContract?.paramConstraints,
  });
  if (!bound.ok) {
    return { ok: false, error: bound.error };
  }

  // Values other than the accepted ones never run under the grant — including parameters
  // that reach only a step's task text, which no constraint pins.
  if (grant.contract !== undefined && !sameBoundValues(bound.params, grant.boundParams)) {
    grant = { contract: undefined, note: 'Ran without its write grant: it was started with other values than the ones the grant was accepted with.' };
  }
  // A grant whose start nobody named could not be recorded fully (`pipeline_runs.started_via`),
  // so it does not run either. Every caller that passes `decideGrant` passes `startedVia` with it
  // (`runGuardedSavedWorkflow`); this keeps a future one from recording half the attribution.
  if (grant.contract !== undefined && runtime?.startedVia === undefined) {
    grant = { contract: undefined, note: 'Ran without its write grant: this way of starting it does not say how the run was started.' };
  }
  // ⛔ Only beside the contract, and built from the ACCEPTED values, not the bound ones: the
  // two are equal here, but the person saw the accepted ones.
  const isAcceptedParam = grant.contract !== undefined ? acceptedValueMatcher(grant.boundParams) : undefined;
  // With a grant or without one, a value that holds a character that renders as nothing does not
  // run: it is bound into a step's task, and the person who stamped the schedule did not see it.
  // This also covers a grant stamped before its values were checked at acceptance: a grant only
  // survives to here with values equal to the bound ones.
  const hiddenValue = hiddenInRunValues(bound.params);
  if (hiddenValue !== null) return { ok: false, error: hiddenValue, fixedError: fixedRunRefusal(hiddenValue) };

  // Each step's task without the characters that render as nothing: the save refuses them now,
  // but a workflow saved before that still carries them, and a hidden clause would run as part
  // of the step's instruction. Stripped, not refused, so it keeps running on what can be seen.
  // A step id stored before ids had a shape runs as `step-<n>`, so nothing the run writes quotes it.
  // The names come from the stored plan as stored, as every other reader computes them.
  const steps: InlinePipelineStep[] = runStepIds(planned.steps.map(s => ({ ...s, task: stripHidden(s.task) })), stepRunNames(planned.steps));
  if (steps.length === 0) {
    return { ok: false, error: 'Workflow has no steps to execute.' };
  }
  const maxSteps = maxStepsFor(config);
  if (steps.length > maxSteps) {
    return { ok: false, error: `Workflow exceeds maximum of ${maxSteps} steps.` };
  }

  const writeNotes = new Set<string>();
  // The sends its steps refuse for a target the owner did not name: kept for the run's result,
  // also when the run then throws.
  const originRefusals: import('../../core/origin-notices.js').OriginRefusal[] = [];
  // The run's one tally of overwritten table rows, handed to every step (`runner.ts`), read here for
  // the calls it held.
  const overwrites: import('../../types/index.js').OverwriteTally = { count: 0 };
  const heldOf = (): { overwritesHeld?: NonNullable<import('../../types/index.js').OverwriteTally['held']> } => (overwrites.held !== undefined && overwrites.held.length > 0 ? { overwritesHeld: overwrites.held } : {});

  // A step id the run's context already uses, or a reference no run resolves (`template-refs.ts`),
  // here before the runner refuses it, so the caller can tell the owner which step and why in fixed
  // words (`reservedIdStep`, `unresolvedRefStep`) and does not retry a run that cannot start.
  const runContext = { params: bound.params };
  const collision = stepIdCollision(steps, runContext, 'steps');
  if (collision !== null) {
    return { ok: false, error: `Workflow execution failed: Invalid manifest: ${collision}`, reservedIdStep: templateRefStep(collision) };
  }
  const refIssue = templateRefIssue(steps, runContext);
  if (refIssue !== null) {
    return { ok: false, error: `Workflow execution failed: Invalid manifest: ${refIssue}`, unresolvedRefStep: templateRefStep(refIssue) };
  }

  try {
    // Honour the workflow's stored failure strategy instead of hardcoding 'stop'
    // (§4.5 drift fix). Backfilled to 'stop' on read, so legacy rows are
    // unchanged; the edit-via-chat tool (Slice C) is the producer of a
    // non-'stop' value.
    const manifest = buildManifest(planned.name, steps, planned.on_failure ?? 'stop', { params: bound.params });
    validateManifest(manifest);
    // Inline steps need the engine's tool set to execute — without `parentTools`
    // the runner throws "no parentTools provided" before any step runs (the gap
    // that left every headless saved-workflow run failing). The library "Run",
    // cron, and the HTTP re-target all reach here via runGuardedSavedWorkflow,
    // which sources these off the engine.
    //
    // C1 fix: headless saved-workflow runs are explicitly `autonomous`. Without
    // it the step sub-agents inherited an undefined posture → a benign step that
    // hit any DANGEROUS_BASH pattern was denied non-interactively (no approver)
    // and the run silently failed. `buildRunCtx` makes the posture explicit +
    // the option object complete. No contract is the safe default; a `reviewed`
    // contract rides along only when `decideGrant` passed it, i.e. it came from the
    // grant dialog of the scheduling route while that feature is on, and its stamp
    // still matches.
    const headlessTaint = headlessRunTaint(runtime?.seed, runParams, runtime?.startedVia);
    headlessTaint.onOriginRefused = (r) => { originRefusals.push(r); };
    const authorTakenIn = runHistory.workflowTakenIn(planned.id);
    // The owner's way out is said only in a run for the owner: a mandate's run reads no stamp.
    const unrecordedHosts = authorTakenIn !== 'none' && isOwnerPrincipal(runtime.principal) && runHistory.workflowOriginUnrecorded(planned.id) ? new Set(workflowStepHosts(planned)) : undefined;
    seedFromAuthor(headlessTaint, authorTakenIn, unrecordedHosts, unrecordedHosts !== undefined && runHistory.workflowOriginConfirmable(planned.id));
    headlessTaint.failOnRefusedRead = true;
    if (stampedHosts !== undefined) headlessTaint.confirmedReadHosts = stampedHosts;
    // The run's id, chosen here when the caller holds none, so the run's own set of link targets
    // has its key before the first step reads anything: what a step reads with 2xx or a search
    // lists is written under `run:<id>`, exactly as a conversation writes under its thread. What
    // the run saves and the thread it asks its questions in read that set (`allowedTargetsKey`).
    const runId = runtime?.runId ?? randomUUID();
    headlessTaint.allowedTargets = new AllowedTargets(runTargetSink(() => runtime?.toolContext?.threadStore ?? null, runId), runId);
    const state = await runManifest(manifest, config, buildRunCtx({
      // A run of a saved workflow depends on the mandates that shaped it (`run-source.ts`).
      source: savedWorkflowSource(planned.id, runHistory ? (id) => runHistory.getWorkflowAuthorship(id) : undefined, runtime?.toolContext?.mandateEnds, erasedWorkflowReader(runHistory)),
      autonomy: 'autonomous',
      runHistory,
      parentTools: runtime?.tools,
      parentToolContext: runtime?.toolContext,
      principal: runtime.principal,
      parentMemory: runtime?.memory ?? null,
      // Fresh, as the runner would make them, but with the tally this function reads.
      parentSessionCounters: { httpRequests: 0, writeBytes: 0, costUSD: 0, dataStoreOverwrites: overwrites },
      // The decided contract — never the stored one directly — authorises this
      // headless run's declared outbound writes (enforced per-tool-call at
      // isDangerous); the DoS bounds (wall-clock/iterations/spend, with headless
      // defaults) stop a runaway from inside the run.
      capabilityContract: grant.contract,
      isAcceptedParam,
      paramsKeptFromSteps: runtime?.paramsKeptFromSteps,
      // How it was started, written beside the contract's grant id on the run row.
      startedVia: grant.contract !== undefined ? runtime?.startedVia : undefined,
      observeToolCall: collectWriteNotes(writeNotes),
      limits: resolveHeadlessLimits(planned.limits),
      workflowId: planned.id,
      // Headless: no caller to seed from, except what the scheduling session had taken in
      // (`runtime.seed`). The accumulator still carries taint ACROSS steps — a saved workflow
      // whose step 1 reads external content must not land step 2's durable write as active.
      runTaint: headlessTaint,
      // The claim seam: the hooks are undefined for every caller that holds no claim; the id is
      // the caller's when it holds one, else the one chosen above.
      runId,
      hooks: runtime?.hooks,
      // The stop seam: undefined for every caller that has no stop to deliver.
      stopSignal: runtime?.stopSignal,
      endSignal: runtime?.endSignal,
      endError: runtime?.endError,
      abortScope: runtime?.abortScope,
      // The question channel, only for a run that may ask (above). Its steps get `ask_user` and
      // keep `ask_secret` out, because the handles carry no `parentPromptUser`/`parentPromptSecret`.
      // A trigger's run also hands its steps what they file a mail with.
      parentPrompt: asksItsOwner || runtime?.approvalFiling !== undefined
        ? {
          ...(asksItsOwner ? { parentAskUserPrompt: runtime?.parentPrompt?.parentAskUserPrompt } : {}),
          ...(runtime?.approvalFiling !== undefined ? { approvalFiling: runtime.approvalFiling } : {}),
        }
        : undefined,
      questionWait: asksItsOwner ? runtime?.questionWait : undefined,
    }));
    const costUsd = [...state.outputs.values()].reduce((s, o) => s + o.costUsd, 0);
    // A2: surface per-step failures + the terminal run error so the trigger UI
    // shows WHICH step failed (not just status). `ok:true` = the run executed;
    // a failed step is reflected in `status`/`error`/`stepErrors`, not `ok`.
    const stepErrors = [...state.outputs.values()]
      .filter(o => o.error !== undefined && o.error !== '')
      .map(o => ({ stepId: o.stepId, error: o.error, costUsd: o.costUsd, ...(o.reportedFailure === true ? { reported: true as const } : {}) }));
    const errorReportedBy = reportedErrorStep(state);
    // Writes the grant withheld only because nothing records where the workflow came from: the
    // owner's way is to accept it again for writes after external content (`RunTaint.unrecordedOrigin`).
    // Recorded by the refusal itself (`IAgent.noteUnrecordedWithheld`), not read off a result's text.
    const withheldForUnrecorded = grant.contract !== undefined && !liftsAfterUntrusted(grant.contract)
      && headlessTaint.unrecordedOrigin === true && headlessTaint.unrecordedWithheld === true;
    return {
      ok: true, runId: state.runId, status: state.status, costUsd, stepErrors, error: state.error,
      ...(errorReportedBy !== undefined ? { errorReportedBy } : {}),
      ...(failedOnlyOnRefusedReads(state) ? { readsRefusedOnly: true as const } : {}),
      ...(state.replayRefused === true ? { replayRefused: true as const } : {}),
      ...(limitStopOf(state) !== undefined ? { limitStop: limitStopOf(state) } : {}),
      // The runner's note when it had to drop the whole contract (an unrecorded run) says more than
      // the decision's, which may name only a withheld part; otherwise the decision's.
      ...(state.grantNote !== undefined ? { grantNote: state.grantNote } : grant.note !== null ? { grantNote: grant.note } : withheldForUnrecorded ? { grantNote: UNRECORDED_GRANT_NOTE, grantWithheldUnrecorded: true as const, ...(headlessTaint.originConfirmable === true ? { grantWithheldOriginConfirmable: true as const } : {}) } : {}),
      ...(writeNotes.size > 0 ? { writeNotes: [...writeNotes] } : {}),
      ...(originRefusals.length > 0 ? { originRefusals } : {}),
      ...heldOf(),
    };
  } catch (err: unknown) {
    // A refusal before the run (validation, the graph, a role) quotes the stored step id and name.
    return {
      ok: false, error: `Workflow execution failed: ${stripHidden(getErrorMessage(err))}`,
      ...(originRefusals.length > 0 ? { originRefusals } : {}),
      ...heldOf(),
    };
  }
}

/** What `run_workflow` answers when the start of a workflow run for someone the owner let in
 *  cannot be recorded (660b). Its own text, not a plan's: nothing ran, and nothing was marked run. */
export const WORKFLOW_RUN_UNRECORDED_RESULT = 'Not run: this workflow runs for someone you let in, and its start cannot be recorded in the instance\'s log right now.';

/** The two rows of one run of a stored workflow. */
/** How a chat's workflow run ended, for its trail: a run a spending limit stopped is its own end. */
export type WorkflowRunOutcome = 'success' | 'failed' | 'limit_stopped';

/** The outcome a finished run's trail records. @internal exported for tests. */
export function workflowRunOutcome(state: RunState, memberRefused: boolean): WorkflowRunOutcome {
  if (memberRefused) return 'failed';
  if (state.status === 'completed') return 'success';
  return limitStopOf(state) !== undefined ? 'limit_stopped' : 'failed';
}

export interface WorkflowRunTrail {
  /** The start row. Throws when it cannot be written; no step runs then. */
  begin: () => void;
  /** The end row: how the run ended, and whether its one-shot definition was removed after it. Never throws. */
  end: (outcome: WorkflowRunOutcome, definitionRemoved: boolean) => void;
  /** The key every row of its steps carries (`plan_run`): the correlation id of these two rows. */
  readonly key: string;
}

/**
 * Where the owner's start of a mandate's workflow came from: the library's Run, the owner's chat or
 * session, or a run of the owner's own worker (`worker-run-start.ts`) — by "Run now", by its
 * schedule, or in a way the record does not name (an event, a pickup after an answered question).
 */
export type OwnerStart = 'library' | 'owner-chat' | 'owner-run-now' | 'owner-schedule' | 'owner-unsaid';

/** The `started=` word of each: the trail view knows `hand` and `schedule` (`startedBy`). An event
 *  has no word there, and a pickup after an answer does not know how the run that asked was
 *  started, so their rows name no start. */
const OWNER_START_WORD: Readonly<Record<OwnerStart, 'hand' | 'schedule' | undefined>> = {
  'library': 'hand',
  'owner-chat': 'hand',
  'owner-run-now': 'hand',
  'owner-schedule': 'schedule',
  'owner-unsaid': undefined,
};

/** The owner's start of a `run_workflow` call, read from the worker run it runs in, if any. */
export function ownerStartOfCall(): OwnerStart {
  const start = currentWorkerRunStart();
  if (start === undefined) return 'owner-chat';
  if (start === 'hand') return 'owner-run-now';
  if (start === 'schedule') return 'owner-schedule';
  return 'owner-unsaid';
}

/**
 * The trail of a stored workflow that someone other than the owner runs from a chat (660b): one
 * row before its first step, one after it, in that person's name. Its steps write their own rows
 * under its key. The run's bookkeeping is in its end row: whether the definition of a one-shot was
 * removed. Null for the owner's run, and for a run inside a plan's run (`currentPlanRun`), whose
 * steps already carry the plan's key. `workflow=` only for an id the engine chose: an imported
 * workflow's id is whatever its file said. Exported for its test.
 */
export function workflowRunTrail(
  principal: RequestPrincipal,
  auditLog: AuditLog | null,
  run: { workflowId: string; oneShot: boolean; retry: boolean; startedBy?: OwnerStart | undefined },
): WorkflowRunTrail | null {
  const p = principal;
  if (isOwnerPrincipal(p) || currentPlanRun(p) !== undefined) return null;
  const correlationId = newCorrelationId();
  const named: ReadonlyArray<readonly [string, string | number | undefined]> = [
    ['workflow', isEngineRowId(run.workflowId) ? run.workflowId : undefined],
    ['one_shot', run.oneShot ? 'yes' : 'no'],
    ['retry', run.retry ? 'yes' : undefined],
    // The owner pressed Run in the library (1055): the run is the mandate's, the start the owner's,
    // in the words a plan's run started by hand uses, which the trail view shows (`started_hand`).
    // The same words for the owner's chat or session running a mandate's workflow. A run of the
    // owner's own worker says how that run was started: its schedule is not a hand.
    ['started', run.startedBy === undefined ? undefined : OWNER_START_WORD[run.startedBy]],
    ['by', run.startedBy !== undefined ? 'owner' : undefined],
  ];
  const write = (phase: AuditPhase, more: ReadonlyArray<readonly [string, string | number | undefined]>): void => {
    if (auditLog === null) throw new Error('no audit log');
    auditLog.record({ principal: p, action: 'workflow:run', target: namedTarget([...named, ...more]), phase, correlationId, planRun: correlationId });
  };
  return {
    key: correlationId,
    begin: () => { write('attempt', []); },
    end: (outcome, definitionRemoved) => {
      // `success`/`failed`: a plan's vocabulary, which the owner's view reads (`planEndStatus`).
      try {
        write(outcome === 'failed' ? 'failed' : 'done', [['outcome', outcome], ['definition', definitionRemoved ? 'removed' : undefined]]);
      } catch { /* the start row stands alone, as a write's attempt row does */ }
    },
  };
}

/** Run `fn` under a workflow run's key when there is a trail; as it is otherwise. */
function underWorkflowRun<T>(trail: WorkflowRunTrail | null, principal: RequestPrincipal, fn: () => T): T {
  return trail === null ? fn() : runAsWorkflowRun(principal, trail.key, fn);
}

// ux U-122. A retry reuses the outputs of the steps that completed (`cachedOutputs`), hence "continue".
export const RETRY_OTHER_PRINCIPAL_REFUSAL = 'The last run of this workflow was for someone else, so it cannot be retried here: a retry would continue from what that run read. '
  + 'Start a new run instead. A new run does every step again from the start, so first tell the user that steps of the last run may already have changed something, '
  + 'such as sending mail or writing data, and start it only if they want that done again.';
// The same refusal for a workflow that runs only once and has run: a new run of it is refused too
// ("already been executed"), so it may not be offered as the way out (U-278).
export const RETRY_OTHER_PRINCIPAL_ONE_SHOT_REFUSAL = 'This workflow runs only once and has already run, so it cannot be retried and cannot be run again from the start either; do not offer either. '
  + '(The last run was for someone else, and a retry would continue from what that run read.) If the user wants it done again, offer to plan it anew as a new workflow. '
  + 'That new workflow does every step from the start, so first tell the user that steps of the last run may already have changed something, such as sending mail or writing data.';

/** A workflow that runs only once has run, and what its run produced is no longer held: its chat was
 *  deleted, or newer runs pushed its state out while the plan itself is still held. A retry has nothing to continue from
 *  and a fresh run is refused, so both say the one way that works: plan it anew (U-515). */
export const RUN_ONCE_STATE_GONE_REFUSAL = 'This workflow runs only once and has already run, so it cannot be retried and cannot be run again from the start either; do not offer either. '
  + '(The record of its last run is no longer kept, so a retry has nothing to continue from.) If the user wants it done again, offer to plan it anew as a new workflow. '
  + 'That new workflow does every step from the start, so first tell the user that steps of the last run may already have changed something, such as sending mail or writing data.';

/** Whom a run was for, as one string: the person's tag and, for a mandate, its grant. */
function principalKey(p: RequestPrincipal): string {
  return `${principalTag(p)}#${mandateIdOf(p) ?? ''}`;
}

/** A reader of a workflow's authorship that asks the store once and answers every later call
 *  from that answer, a throw included. */
function authorshipReadOnce(runHistory: RunHistory | null | undefined, id: string): () => WorkflowAuthorship | undefined {
  let read: { a: WorkflowAuthorship | undefined } | { err: unknown } | undefined;
  return () => {
    if (read === undefined) {
      try { read = { a: runHistory?.getWorkflowAuthorship(id) }; } catch (err: unknown) { read = { err }; }
    }
    if ('err' in read) throw read.err;
    return read.a;
  };
}

/** Whether the caller of `run_workflow` may not read `planned`'s words; the owner reads every workflow. */
function workflowHiddenFrom(deps: PipelineDeps, planned: PlannedPipeline): boolean {
  const reader = deps.parentAgent.principal;
  // A saved workflow is judged by the chats that wrote it, one that is not saved also by the chats it
  // ran from. Which one is saved the rule reads from the stored row itself, not from the copy loaded
  // here, so both agree.
  if (isOwnerPrincipal(reader)) return false;
  try {
    return planHiddenFromReader(reader, { history: deps.runHistory, containment: deps.toolContext?.containment ?? null, threads: deps.toolContext?.threadStore }, { effect: 'run_workflow', pipeline_id: planned.id });
  } catch {
    return true;
  }
}

/**
 * What a run of a saved workflow reads to tell whether a store connection's erasure deletes it
 * (`run-source.ts`), from the engine database the workflow is kept in (`RunHistory.workflowIsErased`).
 * None without a run history; a run history without engine.db throws, and the run does not start.
 */
function erasedWorkflowReader(runHistory: RunHistory | null | undefined): ((workflowId: string) => boolean) | null {
  if (runHistory === undefined || runHistory === null) return null;
  return (workflowId) => runHistory.workflowIsErased(workflowId);
}

async function executePipelineById(input: RunPipelineInput, deps: PipelineDeps): Promise<string> {
  const planned = getPipeline(input.workflow_id!, deps.runHistory, deps.parentAgent.principal);
  if (!planned) {
    return `Error: Workflow "${input.workflow_id}" not found.`;
  }
  // A person with access does not run a workflow that was written in a chat they may not read, or
  // one whose writing chat is gone, or one that is not saved and ran from such a chat
  // (`planHiddenFromReader`): its steps are
  // that chat's words, and its results would carry them back. Before anything runs, is echoed or
  // marks it executed; a retry too. Fail-closed.
  if (workflowHiddenFrom(deps, planned)) return `Error: ${WORKFLOW_NOT_SHARED_REFUSAL}`;

  // Whom the run is for (1100): the workflow decides, as the library's Run does, and the caller
  // only where it is narrower (`callerWorkflowRunAs`). The owner's chat or worker session running a
  // mandate's workflow runs its steps under that mandate's lock, as a plan's run with no stamp, so
  // the mandate's own connections stay out; before this they ran as the owner, with no lock.
  // Authorship is read ONCE and both decisions take it from that read: whom the run is for and the
  // run's source (`savedWorkflowSource`). Two reads could disagree — one that throws, then one
  // that succeeds, would run a mandate's steps as the owner.
  const readAuthorship = authorshipReadOnce(deps.runHistory, planned.id);
  const runFor = callerWorkflowRunAs(deps.parentAgent.principal, readAuthorship);
  if (runFor.kind === 'refused') return `Error: ${runFor.error}`;
  const runAs = runFor.principal;
  const erasedReader = erasedWorkflowReader(deps.runHistory);
  const source = savedWorkflowSource(planned.id, readAuthorship, deps.toolContext?.mandateEnds, erasedReader);
  // Before the parameters bind, whose refusals quote the workflow's words (`erasedRefusal`).
  const erased = erasedRefusal(erasedReader, planned.id);
  if (erased !== undefined) return `Error: ${erased}`;
  // Set by the run: a member connection was refused in it, so it is no success in the log (1100).
  let memberRefused = false;
  const asPlanOfAuthor = async <T>(trail: WorkflowRunTrail | null, fn: () => Promise<T>): Promise<T> => {
    if (!runFor.asPlan) return underWorkflowRun(trail, runAs, fn);
    const asPlan = (): Promise<T> => runAsPlanOf(runAs, () => underWorkflowRun(trail, runAs, fn), null, trail?.key, /* the owner started it */ true);
    // The run gets a collector of its own, so a line it repeats from an earlier run in the same
    // collecting run (the worker's) still counts, and a line of a call beside it does not. Its
    // lines go on to that outer collector as they are noted, which ends that run with them, also
    // when that run stops waiting for this one.
    const collected = runCollectingMemberNotes(asPlan, undefined, { forward: true });
    try { return await collected.done; } finally {
      memberRefused = collected.notes.size > 0;
    }
  };

  // Interactive pipelines need a live prompt-capable session. Refuse with a
  // clear error rather than running steps that will throw "ask_user is not
  // set" deep in the run.
  if (planned.mode === 'interactive' && !deps.parentPrompt?.parentPromptUser) {
    return `Error: Workflow "${planned.id}" is interactive (uses ask_user / ask_secret) and requires a live chat session. Invoke it from a chat instead of a headless context.`;
  }

  // Consent gate for UNATTENDED execution — the same first-run-confirm the cron
  // gate (`WorkerLoop.executePipeline`) and the library /run route enforce.
  //
  // The check above does NOT keep interactive workflows out of this one, and an
  // earlier version of this comment claimed it did. It is a conjunction —
  // `mode === 'interactive' && !parentPromptUser` — so it only fires when there
  // is no prompter. An autonomous WORKER session has one: `WorkerLoop` assigns
  // `session.promptUser` (routed through the prompt store, so a human can answer
  // later from the UI), the Session setter forwards it to `agent.promptUser`, and
  // `run_workflow` builds `parentPrompt` from exactly that. So a `run_agent`
  // trigger calling `run_workflow` on an interactive workflow lands HERE, with
  // `autonomy === 'autonomous'`, and the mode check below refuses it before the
  // stamp is read: a guard of the form `a && b` never establishes `a` for whatever
  // comes after it, so the refusal names both conditions itself. run_workflow is
  // reachable from an AUTONOMOUS worker session (the run_agent trigger builds a
  // session with the full tool registry), so without this an autonomous caller
  // could run an UNCONFIRMED imported workflow — attacker-authored steps — with no
  // per-action approver. Scoped to autonomy==='autonomous': an interactive chat
  // (autonomy undefined) still prompts on each dangerous step, so the in-chat path
  // stays open, matching how run_workflow was always the safe way to trial an
  // imported workflow.
  // Three answers, one per kind (PRD 3b-2 §4.3): an interactive workflow whose only question tool
  // is ask_user does have an unattended run — its schedule, where the questions reach the owner —
  // but not here, where its questions would have nobody to reach.
  // A workflow that asks its owner runs only on its schedule, confirmed or not: scheduling it
  // stamps `confirmedAt`, and a worker session that called it here would hand its steps the
  // full `promptUser` — the channel the consent gates read — instead of the question channel.
  // Every other interactive workflow (one that may ask for a secret, or one with no question tool)
  // has no unattended run at all, so an autonomous caller never starts it either, stamped or not:
  // the same full `promptUser` would reach its steps, and nobody chose to run it.
  if (deps.autonomy === 'autonomous' && planned.mode === 'interactive') {
    if (isSchedulableWorkflow(planned)) {
      return `Error: Workflow "${planned.id}" asks its owner while it runs, and only its schedule gives those questions their own channel to the owner. It runs on a schedule from the workflow library (the consent step confirms it), or from an interactive chat.`;
    }
    return `Error: Workflow "${planned.id}" is interactive and has no unattended run: an agent in the background does not start it, confirmed or not. Run it from an interactive chat instead.`;
  }
  // The owner's stamp is bound to the steps (`workflow-stamp.ts`): a stamp over other steps, or a
  // workflow a mandate shaped, waits for the owner here too. Only for an autonomous caller, like
  // the check below: in an interactive chat each dangerous step still asks.
  const stamp = deps.autonomy === 'autonomous'
    ? (deps.runHistory?.workflowStampState(planned) ?? workflowStampState(null, planned, undefined))
    : 'holds';
  if (stamp === 'awaits_owner_stamp') return `Error: ${workflowAwaitsStampResult(planned.id)}`;
  if (deps.autonomy === 'autonomous' && stamp === 'unconfirmed') {
    return `Error: Workflow "${planned.id}" needs first-run confirmation before it can run unattended. Schedule it (the consent step confirms it) or run it from an interactive chat.`;
  }
  // Its steps and results come back to the run, so within the run of a plan its chats go with what
  // the run writes after this (`noteWorkflowWordsRead`). Noted after the refusals above (whom it
  // runs for, interactive, stamp, consent). They quote its id and say a state of it (whether it asks
  // and how, whether it waits for a stamp or a confirmation), never its words (name, goal, steps,
  // parameters, results): a refused call leaves what the run writes after it as readable as before.
  // Before anything of it runs or comes back.
  try { noteWorkflowWordsRead(deps.parentAgent, planned.id); } catch { return WORKFLOW_WORDS_UNNOTED; }

  const resultLimit = deps.config.pipeline_step_result_limit ?? DEFAULT_RESULT_BYTES;

  // Retry mode
  if (input.retry) {
    // Reentrancy guard: a non-template's fresh run sets executed=true before it
    // records `executedStates`, so a retry firing in that window would have hit
    // the misleading "no previous execution found" below. Reject with a clear
    // message instead while the original run is still in flight.
    if (inFlightNonTemplatePipelines.has(planned.id)) {
      return `Error: Workflow "${planned.id}" is still running — wait for the current run to finish before retrying.`;
    }
    const prev = executedStates.get(planned.id);
    if (!prev) {
      if (planned.template !== true && planned.executed) return `Error: ${RUN_ONCE_STATE_GONE_REFUSAL}`;
      return `Error: No previous execution found for pipeline "${planned.id}". Execute it first before retrying.`;
    }
    // A retry hands the earlier run's step results to this run and re-runs its snapshot of the
    // steps: under anyone but whom that run was for, it would carry one person's results into
    // another's run, or re-run a mandate's steps without its lock (1100).
    if (prev.ranAs !== principalKey(runAs)) {
      return `Error: ${planned.template !== true && planned.executed ? RETRY_OTHER_PRINCIPAL_ONE_SHOT_REFUSAL : RETRY_OTHER_PRINCIPAL_REFUSAL}`;
    }
    // A retry runs the previous run's steps, not the stored ones: unattended, only when those were
    // exactly the steps the owner's stamp holds over now.
    if (deps.autonomy === 'autonomous' && (prev.ranDigest === undefined || prev.ranDigest !== deps.runHistory?.workflowStampDigest(planned))) {
      return `Error: ${workflowAwaitsStampResult(planned.id)}`;
    }
    // A run started from a contained chat carries that chat's data, and a retry re-runs steps
    // on its cached outputs and returns them here: this chat is contained too before any step
    // runs, or nothing runs.
    const origin = prev.originThreadId;
    const reader = (deps.parentAgent ? chatThreadOf(deps.parentAgent) : undefined) || undefined;
    const containment = deps.toolContext?.containment ?? null;
    if (origin !== undefined && origin !== reader && threadIsContained(containment, origin)) {
      try {
        containThreadFrom({ containment, threadStore: deps.toolContext?.threadStore ?? null }, origin, reader);
      } catch {
        return `Error: ${CONTAINED_READ_REFUSAL}`;
      }
    }

    const retryTrail = workflowRunTrail(runAs, deps.toolContext?.auditLog ?? null, { workflowId: planned.id, oneShot: planned.template !== true, retry: true, ...(runFor.asPlan ? { startedBy: ownerStartOfCall() } : {}) });
    if (retryTrail !== null) {
      try { retryTrail.begin(); } catch { return WORKFLOW_RUN_UNRECORDED_RESULT; }
    }
    let retryOutcome: WorkflowRunOutcome = 'failed';
    try {
      const hooks = buildProgressHooks(deps.streamHandler, prev.manifest);
      // buildRunCtx restores the two fields the retry path used to drop
      // (parentToolContext + userTimezone) — without them a retried step ran
      // with no tool context / wrong timezone vs its original run (§4.1).
      // Seed from the caller AND carry the ORIGINAL run's earned taint: the
      // retry feeds re-run steps the cached outputs of the completed steps
      // (retryManifest's cachedOutputs), and those outputs derive from whatever
      // the original run read. A fresh accumulator here would let a retry from
      // a clean caller (another session, or a reloaded conversation whose
      // sticky latch the rehydration scan cannot re-derive — H4 tools leave no
      // wrapped marker) land a re-run step's durable write as active. Found
      // independently by two review lenses on this PR.
      const retryTaint = newRunTaint(deps.parentAgent);
      // The workflow's own stamped hosts, never the caller's: only when the steps re-run are exactly
      // the ones the stamp holds over now (`ranDigest`), only for a run nobody watches (as a fresh
      // run below), and only for a run for the owner.
      if (deps.autonomy === 'autonomous' && isOwnerPrincipal(runAs) && prev.ranDigest !== undefined && prev.ranDigest === deps.runHistory?.workflowStampDigest(planned)) {
        const stamped = deps.runHistory.workflowStampedReadHosts(planned);
        if (stamped !== undefined) retryTaint.confirmedReadHosts = stamped;
      }
      if (prev.runTaint) {
        const prevEarned = prev.runTaint.earned;
        if (prevEarned === 'marker' || prevEarned === 'external-tool') {
          retryTaint.earned = prevEarned;
        }
        // BOTH halves carry, not just earned: a run whose steps were armed by
        // the SEED alone (tainted caller, no step read anything itself) leaves
        // earned='none' by construction — noteStepTaint ignores the reflected
        // 'conversation'. Its cached outputs are tainted all the same. The
        // current caller's own cause wins when present (it is more specific
        // about THIS retry); the carry only fills a clean one.
        if (retryTaint.seeded === 'none') {
          retryTaint.seeded = prev.runTaint.seeded;
        }
      }
      // The grants follow the same reasoning: the re-run steps read the cached steps' outputs, so
      // what those steps fetched enters the set of the conversation retrying the run (PRD
      // connection-attribution A5). An original run whose set is not held seeds `unknown`.
      const retryGrants = runGrantSet(retryTaint);
      const prevGrants = prev.runTaint?.grants;
      if (prevGrants !== undefined) for (const id of prevGrants.members()) retryGrants?.add(id);
      else retryGrants?.add(UNKNOWN_GRANT);
      const state = await asPlanOfAuthor(retryTrail, () => retryManifest(prev.manifest, prev.state, deps.config, buildRunCtx({
        // The chat's run ending (its stop, its time limit): without it a stop between steps, or under `on_failure:
        // continue`, lets the next step start (the scope below only ends the agents already in it).
        endSignal: deps.parentAgent?.runSignal,
        source,
        autonomy: deps.autonomy,
        parentTools: deps.tools,
        parentToolContext: deps.toolContext,
        // Whom the run is for (1100, `runAs` above): its steps run under that lock (PRD D1, §3.13 E5).
        principal: runAs,
        parentActiveScopes: deps.parentAgent?.activeScopes,
        // ⛔ The scope the run's step agents register in — WITHOUT this the whole scoped
        // abort is dead code for workflows: registration is conditional on a scope, and nothing
        // produced one, so every step agent became reachable by nothing. That is worse than the
        // process-wide set it replaced, which at least ended them. Read off the parent agent,
        // exactly like the line above — which is also the positive control for this class: a
        // sibling field already threaded correctly, one line up.
        abortScope: deps.parentAgent?.abortScope,
        hooks,
        runHistory: deps.runHistory ?? undefined,
        parentPrompt: deps.parentPrompt,
        userTimezone: deps.userTimezone,
        parentSessionCounters: deps.sessionCounters,
        parentMemory: deps.memory ?? null,
        limits: resolveInSessionLimits(planned.limits),
        workflowId: planned.id,
        runTaint: retryTaint,
        chatOrigin: deps.parentAgent ? chatOriginOf(deps.parentAgent) : undefined,
        parentChangeset: deps.parentAgent?.changeset,
        // The retried steps resolve their `secret:` references through the caller's store, as
        // the first run's steps do: run_workflow lets references travel as written.
        secretStore: deps.secretStore,
      })));

      // The retried state now holds what this chat's steps read as well as the cached outputs, so
      // this chat is its origin from here on: it carries the first origin's rows if that one was
      // contained, and its own if a re-run step contained it. Keeping the first origin would let
      // the next retry from a third chat skip the check while this chat is contained.
      // Forgotten while this retry ran (a chat whose outputs it carries was deleted): not kept again.
      if (executedStates.get(planned.id) === prev) {
        recordExecutedState(planned.id, { manifest: prev.manifest, state, runTaint: retryTaint, originThreadId: reader ?? origin, ranAs: principalKey(runAs), ranDigest: prev.ranDigest });
      }
      debitInSessionWorkflowCost(deps, state, prev.manifest.agents, prev.state.outputs);
      const text = formatResult(state, planned.name, resultLimit, prev.manifest.agents.map(a => a.id));
      // Set last: a throw above returns an error, and the end row must not say success then.
      retryOutcome = workflowRunOutcome(state, memberRefused);
      return text;
    } catch (err: unknown) {
      // A refusal before the run (validation, the graph, a role) quotes the stored step id and name.
      return `Error: Workflow retry failed: ${stripHidden(getErrorMessage(err))}`;
    } finally {
      retryTrail?.end(retryOutcome, false);
    }
  }

  // Saved workflows (`template:true`) are reusable by definition — skip the
  // executed-guard, the executed=true write, and the markPipelineExecuted
  // call (T2-W1). Mirrors the guard `runSavedWorkflow` already enforces.
  const isTemplate = planned.template === true;

  if (!isTemplate && planned.executed) {
    // Its run still held (or still going) can be retried; one no longer held cannot, and saying
    // "already executed" there leaves only a retry that is refused as well.
    if (!executedStates.has(planned.id) && !inFlightNonTemplatePipelines.has(planned.id)) return `Error: ${RUN_ONCE_STATE_GONE_REFUSAL}`;
    return `Error: Workflow "${planned.id}" has already been executed.`;
  }

  // Deliberately NOT contract-governed (Slice B1): the in-session `run_workflow`
  // tool runs with a live approver, so `isDangerous` still prompts for outbound
  // writes — the capability-contract grant + param constraints are the headless
  // unattended substitute for that prompt and are threaded only on the headless
  // `runSavedWorkflow` path. Keeping them off here means zero in-session
  // behaviour change. (If `run_workflow` is ever made callable from an
  // unattended/worker session, thread `planned.capabilityContract` +
  // `paramConstraints` + `limits` here too.)
  const bound = bindWorkflowParameters(planned.parameters ?? [], deps.params, { requireAll: deps.params !== undefined });
  if (!bound.ok) {
    return `Error: ${bound.error}`;
  }
  // A value that holds a character that renders as nothing does not run (see `runSavedWorkflow`).
  const hiddenValue = hiddenInRunValues(bound.params);
  if (hiddenValue !== null) return `Error: ${hiddenValue}`;

  // Deep copy steps for modification
  const steps: InlinePipelineStep[] = planned.steps.map(s => ({ ...s }));

  // Changed steps are not the stamped ones: an unattended caller runs the workflow as stamped.
  if (deps.autonomy === 'autonomous' && input.modifications?.length) {
    return `Error: Workflow "${planned.id}" runs unattended only as its owner stamped it, so its steps cannot be changed for this run. Run it from an interactive chat to try a change.`;
  }
  // What the run does after a failed step is stamped with the steps, and the headless run takes the
  // stored value: so does this one, and an unattended caller cannot change it for a run either.
  const storedOnFailure = planned.on_failure ?? 'stop';
  if (deps.autonomy === 'autonomous' && input.on_failure !== undefined && input.on_failure !== storedOnFailure) {
    return `Error: Workflow "${planned.id}" runs unattended only as its owner stamped it, so what it does after a failed step cannot be changed for this run. Run it from an interactive chat to try a change.`;
  }
  if (input.modifications?.length) {
    // One run's changes: drop a step or change its task. Ids and the step list change only in the
    // stored workflow (`update_workflow_steps`), where they are saved and checked.
    if (input.modifications.some(m => m.action !== 'remove' && m.action !== 'update_task')) {
      return 'Error: run_workflow changes a run\'s steps with "remove" and "update_task" only. To add or rename a step, or change what a step reads (set_input_from), edit the workflow with update_workflow_steps.';
    }
    const error = applyModifications(steps, input.modifications);
    if (error) return error;
  }
  // Each step's task without the characters that render as nothing, after the modifications too.
  for (const s of steps) s.task = stripHidden(s.task);
  // A step id stored before ids had a shape runs as `step-<n>`, after the modifications (which
  // address steps by their stored id), so nothing the run writes quotes it. The names come from the
  // stored plan, so a removed step does not shift them; the ids a stored id is read against come
  // from the stored plan too.
  const runSteps = runStepIds(steps, stepRunNames(planned.steps), planned.steps.map(s => s.id));

  if (runSteps.length === 0) {
    return 'Error: All steps were removed. Nothing to execute.';
  }

  const maxSteps = maxStepsFor(deps.config);
  if (runSteps.length > maxSteps) {
    return `Error: Workflow exceeds maximum of ${maxSteps} steps.`;
  }

  let trail: WorkflowRunTrail | null = null;
  let outcome: WorkflowRunOutcome = 'failed';
  let definitionRemoved = false;
  try {
    const manifest = buildManifest(
      planned.name,
      runSteps,
      input.on_failure ?? storedOnFailure,
      { params: bound.params },
    );

    validateManifest(manifest);
    // Before the run is marked run, with no await since the executed-guard above: a one-shot whose
    // start cannot be recorded stays unrun, and a second call cannot slip in between (660b).
    trail = workflowRunTrail(runAs, deps.toolContext?.auditLog ?? null, { workflowId: planned.id, oneShot: !isTemplate, retry: false, ...(runFor.asPlan ? { startedBy: ownerStartOfCall() } : {}) });
    if (trail !== null) {
      try { trail.begin(); } catch { trail = null; return WORKFLOW_RUN_UNRECORDED_RESULT; }
    }
    if (!isTemplate) {
      planned.executed = true;
      // Mark in-flight so a concurrent retry sees "still running" instead of the
      // misleading "no previous execution" (the executed=true → executedStates
      // window). Cleared in finally.
      inFlightNonTemplatePipelines.add(planned.id);
    }

    const hooks = buildProgressHooks(deps.streamHandler, manifest);
    const runTaint = newRunTaint(deps.parentAgent);
    const heldAuthor = heldTakenIn(planned);
    const authorTakenIn = heldAuthor ?? deps.runHistory?.workflowTakenIn(planned.id) ?? 'none';
    const unrecordedHosts = heldAuthor === undefined && authorTakenIn !== 'none' && isOwnerPrincipal(runAs) && deps.runHistory?.workflowOriginUnrecorded(planned.id) === true ? new Set(workflowStepHosts(planned)) : undefined;
    seedFromAuthor(runTaint, authorTakenIn, unrecordedHosts, unrecordedHosts !== undefined && deps.runHistory?.workflowOriginConfirmable(planned.id) === true);
    // The workflow's own stamped hosts, never the caller's (`RunTaint.confirmedReadHosts`): read off
    // the copy whose stamp was asked above, only while it holds there, only when this run changes
    // none of its steps, only for a run nobody watches (the preview says the list holds for a run on
    // a schedule; a chat's run asks as before), and only for a run for the owner. A mandate's session
    // running the owner's workflow runs under the mandate, and a stamped host would be known to it
    // before the check that refuses a mandate's read (`Agent._ownerKnownVerdict`).
    if (deps.autonomy === 'autonomous' && isOwnerPrincipal(runAs) && !input.modifications?.length) {
      const stamped = deps.runHistory?.workflowStampedReadHosts(planned);
      if (stamped !== undefined) runTaint.confirmedReadHosts = stamped;
    }
    const state = await asPlanOfAuthor(trail, () => runManifest(manifest, deps.config, buildRunCtx({
      // The chat's run ending (its stop, its time limit): without it a stop between steps, or under `on_failure:
      // continue`, lets the next step start (the scope below only ends the agents already in it).
      endSignal: deps.parentAgent?.runSignal,
      source,
      autonomy: deps.autonomy,
      parentTools: deps.tools,
      parentToolContext: deps.toolContext,
      // Whom the run is for (1100, `runAs` above): its steps run under that lock (PRD D1, §3.13 E5).
      principal: runAs,
      parentActiveScopes: deps.parentAgent?.activeScopes,
      // ⛔ The scope the run's step agents register in — WITHOUT this the whole scoped
      // abort is dead code for workflows: registration is conditional on a scope, and nothing
      // produced one, so every step agent became reachable by nothing. That is worse than the
      // process-wide set it replaced, which at least ended them. Read off the parent agent,
      // exactly like the line above — which is also the positive control for this class: a
      // sibling field already threaded correctly, one line up.
      abortScope: deps.parentAgent?.abortScope,
      hooks,
      runHistory: deps.runHistory ?? undefined,
      parentPrompt: deps.parentPrompt,
      userTimezone: deps.userTimezone,
      parentSessionCounters: deps.sessionCounters,
      parentMemory: deps.memory ?? null,
      secretStore: deps.secretStore,
      limits: resolveInSessionLimits(planned.limits),
      workflowId: planned.id,
      runTaint,
      chatOrigin: deps.parentAgent ? chatOriginOf(deps.parentAgent) : undefined,
      parentChangeset: deps.parentAgent?.changeset,
    })));

    recordExecutedState(planned.id, {
      manifest, state, runTaint, originThreadId: (deps.parentAgent ? chatThreadOf(deps.parentAgent) : undefined) || undefined,
      ranAs: principalKey(runAs),
      // Only an unattended run records it: only an unattended retry asks for it, and one without
      // it is refused, so an attended run never needs the hash.
      ranDigest: deps.autonomy === 'autonomous' && !input.modifications?.length ? (deps.runHistory?.workflowStampDigest(planned) ?? undefined) : undefined,
    });
    if (!isTemplate) {
      try { definitionRemoved = deps.runHistory?.markPipelineExecuted(planned.id) === true; } catch { /* fire-and-forget */ }
    }

    debitInSessionWorkflowCost(deps, state, manifest.agents, null);
    const text = formatResult(state, planned.name, resultLimit, runSteps.map(s => s.id));
    // Set last: a throw above returns an error, and the end row must not say success then.
    outcome = workflowRunOutcome(state, memberRefused);
    return text;
  } catch (err: unknown) {
    if (!isTemplate) planned.executed = false; // Allow retry on validation errors
    // A refusal before the run (validation, the graph, a role) quotes the stored step id and name.
    return `Error: Workflow execution failed: ${stripHidden(getErrorMessage(err))}`;
  } finally {
    if (!isTemplate) inFlightNonTemplatePipelines.delete(planned.id);
    trail?.end(outcome, definitionRemoved);
  }
}

// ===== run_workflow =====

interface RunPipelineInput {
  name?: string | undefined;
  steps?: InlinePipelineStep[] | undefined;
  workflow_id?: string | undefined;
  // The schema offers stop and continue; 'notify' from an older caller is still accepted and runs as 'continue'.
  on_failure?: 'stop' | 'continue' | 'notify' | undefined;
  context?: Record<string, unknown> | undefined;
  retry?: boolean | undefined;
  modifications?: StepModification[] | undefined;
  /**
   * Re-target values for a parametrised saved workflow (`workflow_id` path).
   * Bound + validated against `PlannedPipeline.parameters` before the run and
   * resolved into `{{params.<name>}}` placeholders. The §4.5 fix that lets the
   * agent re-target a stored workflow from chat (previously the tool had no
   * params field, so a re-targetable workflow could only run with its defaults).
   */
  params?: Record<string, unknown> | undefined;
}

export const runWorkflowTool: ToolEntry<RunPipelineInput> = {
  undo: 'none',
  secretRefs: 'verbatim',
  definition: {
    name: 'run_workflow',
    description:
      'Execute a multi-step workflow. Provide steps[] for inline execution, or workflow_id to run a stored workflow. ' +
      'Steps without dependencies run in parallel automatically.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        name: {
          type: 'string',
          description: 'Workflow name for tracking (required for inline steps)',
        },
        steps: {
          type: 'array',
          description: 'Inline workflow steps. Each step gets its own sub-agent. Use input_from for data dependencies.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique step ID' },
              task: { type: 'string', description: 'Task description for the sub-agent' },
              model: { type: 'string', enum: ['deep', 'balanced', 'fast'], description: 'Capability tier (omitted = fast)' },
              tools: { type: 'array', items: { type: 'string' }, description: 'Exact tool names this step needs, from your own toolset. bash only when a shell is essential.' },
              input_from: { type: 'array', items: { type: 'string' }, description: 'Step IDs whose output flows into this step\'s context' },
              timeout_ms: { type: 'number', description: `Timeout in ms (default: ${String(DEFAULT_STEP_TIMEOUT_MS)}, ${String(DEFAULT_STEP_TIMEOUT_MS / 60_000)} min)` },
            },
            required: ['id', 'task'],
          },
        },
        workflow_id: {
          type: 'string',
          description: 'ID of a stored workflow to execute (from plan_task or save_workflow)',
        },
        on_failure: {
          type: 'string',
          enum: ['stop', 'continue'],
          description: 'Omit: stop; saved workflow: its own',
        },
        context: {
          type: 'object',
          description: 'Global context variables available to all steps',
        },
        params: {
          type: 'object',
          description: 'Re-target values for a stored workflow\'s {{params.<name>}} placeholders (requires workflow_id).',
        },
        retry: {
          type: 'boolean',
          description: 'If true, skip completed steps and re-execute only failed/skipped ones (requires workflow_id)',
        },
        modifications: {
          type: 'array',
          description: 'Modify steps before execution (requires workflow_id)',
          items: {
            type: 'object',
            properties: {
              step_id: { type: 'string', description: 'Step ID to modify' },
              action: { type: 'string', enum: ['remove', 'update_task'], description: 'Modification type' },
              value: { type: 'string', description: 'New value (required for update_task)' },
            },
            required: ['step_id', 'action'],
          },
        },
      },
    },
  },
  handler: async (input: RunPipelineInput, agent): Promise<string> => {
    // A workflow's steps run on agents of their own, whose spend this run's cost guard never
    // sees. A run admitted with a spending bound of its own could pass it through them, so
    // such a run does not start one: not a first run, a retry or a continuation.
    // An agent that cannot say (no such method) is treated as bounded: refused, never waved through.
    if (typeof agent.hasRunCostCeiling !== 'function' || agent.hasRunCostCeiling()) return workflowUnderRunCeiling(getSessionCostCeiling());
    const rawPipelineConfig = agent.toolContext.userConfig;
    // `getAvailableTools()`, not `toolContext.tools`: that context carries the ENGINE's
    // registry, which for a child agent is wider than the child's own grant — a workflow step
    // naming a tool the child does not hold would otherwise be served from it. The accessor's
    // own docblock names pipeline child-agents as its consumers, so this restores a contract
    // rather than adding one.
    //
    // For a ROOT session the two lists differ by FOUR things, and the first draft of this
    // comment named one of them. Measured against `session.ts`, where both are built:
    //   1. the PLUGIN GATE — `applyPluginToolGate` wraps the handlers the agent gets, while
    //      `toolContext.tools` are the raw registry entries. Workflow steps therefore ran
    //      PAST the gate and now run through it. A tightening, and the one worth naming.
    //   2. `onBeforeCreateAgent` hooks, which shape the agent's list and not the context's.
    //   3. `userConfig.disabled_tools` — already subtracted downstream by the inline path, so
    //      new here only when the context's config is staler than the session's.
    //   4. `agentOverrides.excludeTools`, a session's own excludes.
    // None of the four is a loss: each is a narrowing the user, a plugin or the session asked
    // for, and (3) was mostly in force already. Stated in full because "it now honours
    // disabled tools" reads as one effect where there are four.
    const pipelineTools = agent.getAvailableTools();
    const pipelineStreamHandler = agent.toolContext.streamHandler;
    const pipelineRunHistory = agent.toolContext.runHistory;
    if (!rawPipelineConfig) {
      return 'Error: Workflow config not initialized. Workflow tools are not available.';
    }
    // A run from a contained chat is readable later, in another chat, only through its record,
    // which names this chat (`containment.ts › containThreadFrom`). Without a run history there
    // is no record, so nothing runs.
    if (!pipelineRunHistory && chatIsContained(agent)) {
      return 'Error: Not run: this chat has read data through a store connection, or this engine cannot read whether it has, and this engine keeps no record of workflow runs that would name it. Work that does not need the store\'s data belongs in a new chat.';
    }

    // H-011: prefer fresh getProviderConfig() snapshot over stale userConfig.
    // toolContext.userConfig is captured at engine init and goes stale after a
    // runtime provider-switch (reloadUserConfig); the snapshot accessor reflects
    // the post-switch state. Sub-steps run via runManifest -> runtime-adapter
    // read config.{api_key,api_base_url,provider,openai_model_id}, so we shape
    // a fresh overlay. Tolerate legacy mocks without getProviderConfig via
    // typeof-check + fall back to userConfig. Pattern recidivism of #568/#570/#571.
    const pipelineProv = typeof (agent as { getProviderConfig?: unknown }).getProviderConfig === 'function'
      ? (agent as { getProviderConfig: () => import('../../types/agent.js').ProviderConfigSnapshot }).getProviderConfig()
      : null;
    // A profiled caller's snapshot pins its model as well as its endpoint; the mark
    // rides the overlay (and its spreads) to the steps (core/profile-pair.ts).
    const providerConfig: LynoxUserConfig = pipelineProv
      ? pinConfigModel({
          ...rawPipelineConfig,
          api_key: pipelineProv.apiKey ?? rawPipelineConfig.api_key,
          api_base_url: pipelineProv.apiBaseURL ?? rawPipelineConfig.api_base_url,
          provider: pipelineProv.provider ?? rawPipelineConfig.provider,
          openai_model_id: pipelineProv.openaiModelId ?? rawPipelineConfig.openai_model_id,
        }, pinnedModelOf(pipelineProv))
      : rawPipelineConfig;
    // The same staleness for `disabled_tools`: the steps filter and exclude tools by it, and the
    // copy above predates any Tool Toggles change made while the server runs. The calling agent's
    // exclusions date from that agent's build, which is newer for any agent built after the change
    // (they also carry the session's own excludes), so they are added — only added: a union can
    // narrow what a step gets, never widen it. Without this, such an agent's step could miss a
    // search tool switched off at runtime without having it excluded, and the Agent's
    // provider-search fallback handed it back.
    const parentExcluded = typeof (agent as { getExcludedToolNames?: unknown }).getExcludedToolNames === 'function'
      ? agent.getExcludedToolNames()
      : [];
    const disabledTools = [...new Set([...(providerConfig.disabled_tools ?? []), ...parentExcluded])];
    const pipelineConfig: LynoxUserConfig = disabledTools.length > 0
      ? { ...providerConfig, disabled_tools: disabledTools }
      : providerConfig;

    if (pipelineTools.length === 0) {
      return 'Error: No parent tools available for inline pipeline steps.';
    }

    if (input.steps && input.workflow_id) {
      return 'Error: Provide either steps[] or workflow_id, not both.';
    }

    if (!input.steps && !input.workflow_id) {
      return 'Error: Provide steps[] for inline execution or workflow_id for a stored workflow.';
    }

    const pipelineToolContext = agent.toolContext;

    // run_workflow inherits the parent agent's prompt callbacks so sub-agents can
    // route ask_user/ask_secret back through the live SSE stream when there is one.
    // It is NOT always a live chat, though: an autonomous worker session can call
    // run_workflow too — which is exactly why executePipelineById now enforces the
    // confirmedAt consent gate for `autonomy==='autonomous'` (an unconfirmed
    // imported workflow can't be run headless via this tool). For inline runs the
    // contract is "always interactive" by definition.
    //
    // ⚠ A step of a scheduled workflow has only `agent.askUserPrompt`, which is deliberately not
    // passed on here: a workflow it starts gets no question channel and refuses an interactive
    // workflow as before (PRD 3b-2, the channel is the run's own and not inherited).
    const parentPrompt = (agent.promptUser || agent.promptTabs || agent.promptSecret)
      ? {
          parentPromptUser: agent.promptUser,
          parentPromptTabs: agent.promptTabs,
          parentPromptSecret: agent.promptSecret,
        }
      : undefined;

    const workflowResult = input.workflow_id
      ? await executePipelineById(input, {
          config: pipelineConfig,
          tools: pipelineTools,
          streamHandler: pipelineStreamHandler,
          runHistory: pipelineRunHistory,
          toolContext: pipelineToolContext,
          parentPrompt,
          userTimezone: agent.userTimezone,
          sessionCounters: agent.sessionCounters,
          memory: agent.memory,
          // Inherit the calling agent's posture: a normal chat (undefined) keeps
          // interactive prompting; a worker-session run propagates 'autonomous'
          // so its steps don't silently fail on a benign DANGEROUS_BASH op (C1).
          autonomy: agent.autonomy,
          // Re-target values for a parametrised stored workflow (§4.5).
          params: input.params,
          // Thread the parent agent's SecretStore so step sub-agents resolve
          // `secret:NAME` refs + fire the fail-loud guard (mirrors spawn.ts for
          // spawn_agent). `agent.secretStore` is undefined for a headless/no-vault
          // parent → unchanged behaviour.
          secretStore: agent.secretStore,
          // Seed the run's taint accumulator from the caller (see PipelineDeps).
          parentAgent: agent,
        })
      : await executeInlineSteps(input, {
          config: pipelineConfig,
          tools: pipelineTools,
          streamHandler: pipelineStreamHandler,
          sessionCounters: agent.sessionCounters,
          runHistory: pipelineRunHistory,
          toolContext: pipelineToolContext,
          parentPrompt,
          userTimezone: agent.userTimezone,
          memory: agent.memory,
          autonomy: agent.autonomy,
          // Thread the parent agent's SecretStore (see executePipelineById above).
          secretStore: agent.secretStore,
          // Seed the run's taint accumulator from the caller (see PipelineDeps).
          parentAgent: agent,
        });

    // H-002 parity (CORE-9): a workflow's steps run sub-agents with web/http/
    // read_file access, so its aggregated output can carry attacker-derived content
    // back into the PARENT agent's context. Seat the parent's per-run untrusted
    // latch — the same propagation spawn_agent does (spawn.ts) — so the parent's
    // end-of-run memory extraction ABSTAINS instead of persisting that content as
    // trusted (source_untrusted=0). Conservative-by-default like spawn: any
    // delegated run taints. We seat the latch directly rather than wrapping the
    // result, because a workflow result is structured JSON a caller reads
    // field-wise (status/runId/stepErrors) — wrapping it would corrupt that
    // contract. Paired with run_workflow's removal from INTERNAL_TOOLS so the
    // output is ALSO injection-scanned by scanToolResult (defence-in-depth).
    agent.noteUntrustedData?.();
    return workflowResult;
  },
};

/** Reset pipeline store — for testing only */
export function _resetPipelineStore(): void {
  pipelineStore.clear();
  executedStates.clear();
  warnedLegacyIds.clear();
  inFlightNonTemplatePipelines.clear();
}
