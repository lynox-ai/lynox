import type { ModelTier } from '../types/index.js';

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
  /** The error of every step that failed, in order. `outputs` holds none of them under
   *  `on_failure: stop`, and `error` only the first: a step beside it can have failed for another reason. */
  stepFailures?: string[] | undefined;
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
 * `alsoReported`: the step's agent reported a failure as well, for the page or for something else.
 */
export class StepReadRefusedError extends Error {
  constructor(public readonly stepId: string, public readonly alsoReported = false) {
    super(STEP_READ_REFUSED_ERROR);
    this.name = 'StepReadRefusedError';
  }
}

/** Stands in `stepFailures` for a failure a step reported beside the page it was refused, whose reason
 *  is model text. */
export const STEP_ALSO_REPORTED_FAILURE = 'The step also reported a failure.';

/** Whether pages its steps were refused are all a run failed on: no step failed for another reason,
 *  nor the run itself (its budget, say). A report is silent only when the refused page is the only
 *  thing that went wrong: anything else, or anything the code cannot tell, is told. A step that also
 *  reported a failure is such a case, since its reason cannot be read here. */
export function failedOnlyOnRefusedReads(state: Pick<RunState, 'error' | 'stepFailures'>): boolean {
  const failures = state.stepFailures ?? [];
  return failures.length > 0 && failures.every((e) => e === STEP_READ_REFUSED_ERROR)
    && (state.error === undefined || state.error === STEP_READ_REFUSED_ERROR);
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
