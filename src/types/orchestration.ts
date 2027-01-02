import type { ModelTier, PersistentBudgetCheck } from '../types/index.js';

export interface Manifest {
  manifest_version: '1.0' | '1.1';
  name: string;
  triggered_by: string;
  context: Record<string, unknown>;
  agents: ManifestStep[];
  gate_points: string[];
  on_failure: 'stop' | 'continue' | 'notify';
  execution?: 'sequential' | 'parallel' | undefined;
}

export interface ManifestStep {
  id: string;
  agent: string;
  runtime: 'agent' | 'mock' | 'inline' | 'pipeline';
  task?: string | undefined;
  model?: string | undefined;
  role?: string | undefined;
  /** Declared tool set, carried from `InlinePipelineStep.tools` (F2/D2). Inline
   *  runtime only; agent-runtime steps take their tools from the AgentDef. */
  tools?: string[] | undefined;
  effort?: import('../types/index.js').EffortLevel | undefined;
  thinking?: import('../types/index.js').ThinkingHint | undefined;
  input_from?: string[] | undefined;
  conditions?: ManifestCondition[] | undefined;
  timeout_ms?: number | undefined;
  /**
   * Deterministic-replay pair carried from `InlinePipelineStep`. When present
   * (captured workflows), the inline runtime substitutes bound params into
   * `input_template` and instructs the step agent to execute exactly this tool
   * call rather than re-interpreting `task` prose. See `InlinePipelineStep`.
   */
  tool?: string | undefined;
  input_template?: Record<string, unknown> | undefined;
  output_schema?: Record<string, unknown> | undefined;
  tool_gates?: string[] | undefined;
  pipeline?: string | import('../types/index.js').InlinePipelineStep[] | undefined;
}

export type ConditionOperator = 'lt' | 'gt' | 'eq' | 'neq' | 'gte' | 'lte' | 'exists' | 'not_exists' | 'contains';

export interface ManifestCondition {
  path: string;         // dot-notation into step context
  operator: ConditionOperator;
  value?: unknown;
}

export interface AgentDef {
  name: string;
  version: string;
  defaultTier: ModelTier;
  systemPrompt: string;
  tools?: AgentTool[] | undefined;
}

export interface AgentTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  execute: (input: Record<string, unknown>) => Promise<unknown>;
}

export interface AgentOutput {
  stepId: string;
  result: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  skipped: boolean;
  skipReason?: string | undefined;
  error?: string | undefined;
  /** `error` is the reason the step's own agent reported (`StepReportedFailureError`): model text. */
  reportedFailure?: true | undefined;
  /** The step was a sub-run that stopped for its makers' access (`NestedRunEndedError`): the sub-run's
   *  stored error, which `error` quotes. That text is written for the person, so a result for the
   *  model shows the sentence written for it instead (`formatResult`). Set on a failed step's record. */
  endedForMakers?: string | undefined;
}

export interface RunState {
  runId: string;
  manifestName: string;
  startedAt: string;
  completedAt?: string | undefined;
  status: 'running' | 'completed' | 'failed' | 'rejected';
  globalContext: Record<string, unknown>;
  outputs: Map<string, AgentOutput>;
  error?: string | undefined;
  /** Set when a step's reported failure (`StepReportedFailureError`) became `error`: then `error`
   *  is model text, and a sink that may not carry it names the step instead
   *  (`reportedFailureNotice`). Holds the reason too, so a later write of `error` (an owner's stop)
   *  is not mistaken for it — read it through {@link reportedErrorStep}. */
  errorReportedBy?: { stepId: string; reason: string } | undefined;
  /** Why the run went on without the contract it was handed (a run under a grant it could not record). */
  grantNote?: string | undefined;
  /** Set once a step failed: whether every one that did was refused a page and reported nothing else
   *  (`failedOnlyOnRefusedReads`). Kept apart from the errors: a step can report this very sentence, and
   *  under `on_failure: stop` `outputs` holds no failed step and `error` only the first. */
  onlyRefusedReads?: boolean | undefined;
  /** A step failed because it did not make its recorded call (`StepReplayRefusedError`): trying the
   *  run again meets the same step, after the steps before it ran a second time. */
  replayRefused?: true | undefined;
  /** Every step that failed, as the run recorded it (`pipeline_step_results`): with its real duration
   *  and spend, and whether it reported the failure itself. Kept apart from `outputs`, which is what
   *  later steps read: under `on_failure: stop` a failed step never enters it, and under `continue`
   *  its entry there carries no spend. Read by the result the caller gets (`formatResult`). */
  failedSteps?: AgentOutput[] | undefined;
  /** Set when a spending limit stopped the run before a step ({@link LimitStop}): the run ends there,
   *  with the steps before it kept. Read it through {@link limitStopOf}, which holds it only while
   *  the run's `error` is still that stop. */
  limitStop?: LimitStop | undefined;
}

/** The spending limit a workflow run stopped at: the one per run (the session ceiling), the daily or
 *  the monthly budget. */
export type LimitStopKind = 'run' | 'daily' | 'monthly';

/**
 * A run a spending limit stopped before one of its steps, as numbers only, so every reader says it
 * in its own words and none reads the limit's English message. `stepsDone` counts the top-level
 * steps that finished with a result (a step skipped by its condition is not counted), `stepsTotal`
 * the top-level steps of the workflow, as the run view lists them.
 *
 * Held only for a clean stop: no step failed for another reason before it or beside it (under
 * `on_failure: continue`, or a sibling in a parallel phase). A run that also failed ends failed, with
 * its failed steps named, and only its error is the fixed sentence. `stepsDone` 0 then means no step
 * started at all: nothing of the run ran.
 *
 * A step that runs a nested workflow which met the limit inside counts as done once any of the nested
 * steps did, and what they spent counts in `spentUSD` ({@link NestedLimitStopError}): their work
 * happened, and a run read as not run would be started again and repeat it. What the steps of a
 * nested workflow that completed spent counts in `spentUSD` too.
 */
export interface LimitStop {
  readonly limit: LimitStopKind;
  /** The limit's amount. */
  readonly capUSD: number;
  readonly stepsDone: number;
  readonly stepsTotal: number;
  /** What the run's steps had cost when it stopped. */
  readonly spentUSD: number;
  /** For the per-run limit: what the runner estimated the next step would need. */
  readonly nextStepUSD?: number | undefined;
  /** For the daily or monthly budget: the spend against it (the day's or the month's). */
  readonly periodSpentUSD?: number | undefined;
  /** For the daily or monthly budget: the owner's own budget, set below the ceiling. */
  readonly own?: true | undefined;
}

/** The status a run a limit stopped is recorded with (`pipeline_runs.status`). */
export const LIMIT_STOPPED_RUN = 'limit_stopped';

/** The run's error for a run a limit stopped: a fixed sentence per limit, never the limit's own
 *  message, which named amounts rounded to cents (a stop at a few tenths of a cent read "$0.00"). */
export const LIMIT_STOP_ERRORS: Readonly<Record<LimitStopKind, string>> = Object.freeze({
  run: 'Stopped at the limit per run: the next step would have gone over it. The steps before it keep their results.',
  daily: 'Stopped at the daily budget: it was used up before the next step. The steps before it keep their results.',
  monthly: 'Stopped at the monthly budget: it was used up before the next step. The steps before it keep their results.',
});

/** The limit stop the run ended with, or undefined: none, or a later cause replaced it. */
export function limitStopOf(state: Pick<RunState, 'status' | 'error' | 'limitStop'>): LimitStop | undefined {
  const stop = state.limitStop;
  return stop !== undefined && state.status === 'failed' && state.error === LIMIT_STOP_ERRORS[stop.limit] ? stop : undefined;
}

export interface RunHooks {
  onRunStart?: (() => void) | undefined;
  onStepStart?: ((stepId: string, agentName: string) => void) | undefined;
  onStepComplete?: ((output: AgentOutput) => void) | undefined;
  onStepSkipped?: ((stepId: string, reason: string) => void) | undefined;
  onStepRetrySkipped?: ((stepId: string) => void) | undefined;
  onGateSubmit?: ((stepId: string, approvalId: string) => void) | undefined;
  onGateDecision?: ((stepId: string, decision: GateDecision) => void) | undefined;
  onRunComplete?: ((state: RunState) => void) | undefined;
  /** @deprecated Not called; `notify` runs as `continue`. */
  onStepNotify?: ((stepId: string, error: Error) => void) | undefined;
  onError?: ((stepId: string, error: Error) => void) | undefined;
  onPhaseStart?: ((phaseIndex: number, stepIds: string[]) => void) | undefined;
  onPhaseComplete?: ((phaseIndex: number) => void) | undefined;
}

export interface GateAdapter {
  submit(params: GateSubmitParams): Promise<string>;
  waitForDecision(approvalId: string): Promise<GateDecision>;
}

export interface GateSubmitParams {
  manifestName: string;
  stepId: string;
  agentName: string;
  context: Record<string, unknown>;
  runId: string;
}

export type GateDecision =
  | { status: 'approved' }
  | { status: 'rejected'; reason?: string | undefined }
  | { status: 'timeout' };

export class GateRejectedError extends Error {
  constructor(public readonly stepId: string, reason?: string | undefined) {
    super(`Gate rejected step "${stepId}"${reason ? `: ${reason}` : ''}`);
    this.name = 'GateRejectedError';
  }
}

/**
 * A step whose agent called its `fail_step` tool: it reported that it could not complete its task.
 * Thrown by the runner AFTER the step's cost is stamped, so it runs through the ordinary failure
 * path (`on_failure`). The message is the model's reason, already sanitised and capped
 * (`sanitizeFailStepReason`) — model text, so it is kept out of the escalation thread's body
 * (`reportedFailureNotice`) and never reaches a later step.
 */
export class StepReportedFailureError extends Error {
  constructor(public readonly stepId: string, public readonly reason: string) {
    super(reason);
    this.name = 'StepReportedFailureError';
  }
}

/** What a step's error says when the step was refused a page. Names neither the page nor its host. */
export const STEP_READ_REFUSED_ERROR = "This step did not read a page: that needed the owner's yes, and this run could not ask. Naming the address in the step does not change that.";

/**
 * A step of a run nobody watches that was refused a page (`isRefusedRead`): it would otherwise
 * complete on a source it never read. Thrown by the runner after the step's cost is stamped, like
 * {@link StepReportedFailureError}, and ahead of it: that reason is model text and can name the host.
 * `alsoReported`: the step's agent reported a failure as well, and the message says so without its reason.
 */
export class StepReadRefusedError extends Error {
  constructor(public readonly stepId: string, public readonly alsoReported = false) {
    super(alsoReported ? `${STEP_READ_REFUSED_ERROR} The step also reported a failure, which can be about this page or about something else.` : STEP_READ_REFUSED_ERROR);
    this.name = 'StepReadRefusedError';
  }
}

/** What a replaying step's error says to the owner when every call it tried was not the recorded
 *  one. The run view shows a step's error as written, so it speaks to the owner, not to the model
 *  (the model reads `REPLAY_CALL_MOVED_REFUSAL`, runtime-adapter.ts). */
export const REPLAY_CALL_MOVED_STEP_ERROR =
  'Not run: this step repeats one recorded call, and the call it was about to make was a different one. '
  + 'lynox did not send that call. To change this step, open Workflows and use Edit on this workflow.';

/** {@link REPLAY_CALL_MOVED_STEP_ERROR} for a recording that holds no call. */
export const REPLAY_NO_CALL_STEP_ERROR =
  'Not run: this step repeats a recorded call, and the recording holds no call. '
  + 'To change this step, open Workflows and use Edit on this workflow.';

/** {@link REPLAY_CALL_MOVED_STEP_ERROR} for a step that ended without making any call. */
export const REPLAY_CALL_NOT_MADE_STEP_ERROR =
  'Not done: this step repeats one recorded call and ended without making it. '
  + 'lynox did not send that call. To change this step, open Workflows and use Edit on this workflow.';

/** Why a replaying step did not make its one call: every call it tried was another one
 *  (`moved`), it tried none (`not-made`), or its recording holds no call (`no-call`). */
export type ReplayRefusal = 'moved' | 'not-made' | 'no-call';

/**
 * A replaying step that did not make its recorded call (`StepSpawnResult.replayRefused`): it would
 * otherwise stand as done, with the model's answer as its result. Thrown by the runner after the
 * step's cost is stamped, like {@link StepReportedFailureError}. The message is fixed, written for
 * the owner; nothing of the call or the model's text is in it.
 */
export class StepReplayRefusedError extends Error {
  constructor(public readonly stepId: string, public readonly refusal: ReplayRefusal) {
    super(refusal === 'no-call' ? REPLAY_NO_CALL_STEP_ERROR : refusal === 'not-made' ? REPLAY_CALL_NOT_MADE_STEP_ERROR : REPLAY_CALL_MOVED_STEP_ERROR);
    this.name = 'StepReplayRefusedError';
  }
}

/**
 * The daily or monthly AI budget was used up before a step started (`checkPersistentBudget`, read
 * by the runner before every step that runs a model). Thrown before the step spends anything; the
 * steps before it keep their results and their recorded spend. `check` is the refusal as the budget
 * module returned it, so a caller can tell which cap refused and what was spent against it.
 */
export class StepBudgetCapError extends Error {
  constructor(public readonly stepId: string, public readonly check: PersistentBudgetCheck) {
    super(check.reason ?? 'The daily or monthly AI budget is used up.');
    this.name = 'StepBudgetCapError';
  }
}

/**
 * The run's own per-run limit (the session ceiling, `checkSessionBudget`) would be exceeded by the
 * next step's estimate. Thrown by the runner before the step spends anything; the steps before it
 * keep their results and their recorded spend, as with {@link StepBudgetCapError}.
 */
export class StepRunLimitError extends Error {
  constructor(public readonly stepId: string, public readonly capUSD: number, public readonly estimateUSD: number) {
    super(LIMIT_STOP_ERRORS.run);
    this.name = 'StepRunLimitError';
  }
}

/**
 * A nested workflow's run met a spending limit inside the step that runs it (`spawnPipeline`):
 * the run that holds the step ends stopped at the same limit, as if it had met it itself. `stop` is
 * the nested run's own stop, as it settled: what its steps did and spent counts toward the holding
 * run's, so a nested step whose steps did work is never read as a run in which nothing ran.
 */
export class NestedLimitStopError extends Error {
  constructor(public readonly stepId: string, public readonly stop: LimitStop) {
    super(LIMIT_STOP_ERRORS[stop.limit]);
    this.name = 'NestedLimitStopError';
  }
}

/** Whether a step's error is one of the fixed sentences a limit stop records. */
export function isLimitStopError(error: string | undefined): boolean {
  return error !== undefined && (error === LIMIT_STOP_ERRORS.run || error === LIMIT_STOP_ERRORS.daily || error === LIMIT_STOP_ERRORS.monthly);
}

/** Whether pages its steps were refused are all a run failed on, as far as it can tell: no step failed
 *  for another reason or reported a failure as well, nor did the run itself fail (its budget, say). It
 *  chooses the words of the report, never whether there is one: what went wrong inside a step can stand
 *  in the model's text alone. */
export function failedOnlyOnRefusedReads(state: Pick<RunState, 'error' | 'onlyRefusedReads'>): boolean {
  return state.onlyRefusedReads === true && (state.error === undefined || state.error === STEP_READ_REFUSED_ERROR);
}

/**
 * The fixed sentence that stands for a reported failure wherever its model-written reason must not
 * go (a later step's input). Written by lynox alone. The escalation thread says it in the owner's
 * language (`WorkerNotices.stepReported`); the calling chat model reads
 * {@link reportedFailureForCaller}, which also says where the reason is (U-192).
 */
export function reportedFailureNotice(stepId: string): string {
  return `Step "${stepId}" reported that it could not complete its task.`;
}

/** What the chat model that ran the workflow reads for a reported failure: the fixed sentence and
 *  the tool that shows the reason, quoted (U-192 1b). */
export function reportedFailureForCaller(stepId: string): string {
  return `${reportedFailureNotice(stepId)} Its reason is not shown here; diagnose_workflow_run with this run's id shows it, quoted.`;
}

/** The step whose reported failure is the run's `error` right now, or undefined. */
export function reportedErrorStep(state: Pick<RunState, 'error' | 'errorReportedBy'>): string | undefined {
  const by = state.errorReportedBy;
  return by !== undefined && state.error === by.reason ? by.stepId : undefined;
}

export class GateExpiredError extends Error {
  constructor(public readonly stepId: string) {
    super(`Gate timed out for step "${stepId}"`);
    this.name = 'GateExpiredError';
  }
}

/** A step reached its gate point after the run had already ended (a sibling in the same phase
 *  failed under `on_failure: 'stop'`, or was rejected): the gate is not put to the owner, and the
 *  step's output is not used. */
export class GateSkippedError extends Error {
  constructor(public readonly stepId: string) {
    super(`Gate skipped for step "${stepId}": the run had already ended`);
    this.name = 'GateSkippedError';
  }
}
