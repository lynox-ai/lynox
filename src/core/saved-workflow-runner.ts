import type { RunHooks } from '../types/orchestration.js';
import type { AbortScope } from '../types/config.js';
import { randomUUID } from 'node:crypto';
import { lockedTierSlots, LockedSlotError } from './config.js';
import type { UntrustedCause } from './untrusted-signals.js';

import type { Engine, RunContext } from './engine.js';
import { checkPersistentBudget, budgetRefusal, budgetNoteRef, getSessionCostCeiling } from './session-budget.js';
import { formatUsdAmount } from './utils.js';
import { fireAdmissionHooks, RunAdmissionRefusedError, type CombinedAdmission } from './run-admission.js';
import { noticeLanguage, RUN_BLOCKED_PREFIX } from './notice-language.js';
import { toolLockFor } from './mandate-tool-lock.js';
import type { RequestPrincipal } from './request-principal.js';
import { runSavedWorkflow, type RunSavedWorkflowResult } from '../tools/builtin/pipeline.js';
import { noteWorkflowWordsRead } from '../tools/builtin/private-thread.js';
import { runCarryingWorkflowWords } from './plan-run-context.js';
import { decideRunGrant, startedVia, type GrantDecision, type GrantRunOrigin } from './workflow-grant.js';
import { workflowStampRefusal } from './workflow-stamp.js';
import { grantIdOf } from '../types/capability-contract.js';
import { issueWorkflowBrand } from '../tools/contract-proof.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import type { SubAgentPromptHandles } from '../orchestrator/runtime-adapter.js';
import type { ApprovalFilingContext } from './approval-filing.js';
import type { WorkflowQuestionWait } from './workflow-questions.js';

/**
 * Why a saved workflow was not started when the balance cannot cover the most one workflow
 * run may spend, while the control plane asks the engine to admit runs only within the
 * balance — and what the owner can do about it. `capUsd` is the amount the run is admitted on.
 */
export function workflowHoldRefusal(capUsd: number): string {
  return `This workflow was not started: what is left of your AI budget is less than the ${formatUsdAmount(capUsd)} a workflow run may spend at most. Start it again after buying a credit pack or in your next billing period, or once a running task has finished.`;
}

/** Why a saved workflow was not started when the chats it comes from, or whether a chat made it, cannot be read. */
export const WORKFLOW_RUN_WORDS_UNNOTED = 'This workflow was not started: lynox could not read where it was made, so it cannot check what its steps would write. None of its steps ran. Start it again later.';

/**
 * `decideRunGrant` bound to this engine's schedules, keyed hash and grant records, and the one
 * place a workflow's contract is branded as accepted (`contract-proof.ts`). The brand is put here,
 * not in `decideRunGrant`: that function checks what its caller hands it, and only this binding
 * reads the records it checks against from the engine itself. The branded contract is the one
 * object the run is handed, so the brand reaches each step's agent with it.
 */
export function grantDecider(engine: Engine, origin: GrantRunOrigin): (planned: PlannedPipeline) => GrantDecision {
  return (planned) => {
    if (planned.capabilityContract === undefined) return { contract: undefined, note: null };
    const decision = decideRunGrant(
      planned,
      origin,
      (id) => {
        const t = engine.getTaskManager()?.getTrigger(id);
        return t === undefined ? undefined : { workflowId: t.pipeline_id ?? null, cron: t.schedule_cron ?? null, paramsJson: t.pipeline_params ?? null };
      },
      engine.getEngineDb(),
      (grantId) => engine.getRunHistory()?.readWorkflowGrant(grantId) ?? { state: 'unavailable', grantId },
    );
    const grantId = grantIdOf(decision.contract);
    return decision.contract === undefined || grantId === undefined ? decision : { ...decision, contract: issueWorkflowBrand(decision.contract, grantId) };
  };
}

/**
 * Run a saved / scheduled workflow through the SAME budget + managed-credit
 * lifecycle that `Session.run()` applies to an interactive turn:
 *
 *   1. `checkPersistentBudget()` — the daily/monthly cap.
 *   2. `onBeforeRun` hooks — the managed credit gate (deny when a tenant's AI
 *      budget is exhausted, or fail-closed when the control plane is stale).
 *   3. the run.
 *   4. `onAfterRun` hooks — report the run's cost so it is debited from the
 *      tenant's control-plane balance.
 *
 * `runSavedWorkflow()` on its own (the Saved-Workflows "Run" button and the
 * WorkerLoop's scheduled-pipeline executor) called `runManifest()` directly and
 * therefore skipped all three: a managed tenant could run uncapped, unbilled LLM
 * spend on lynox's wallet, indefinitely, even with an exhausted budget. This
 * wrapper closes that path. The managed hook keys billing off
 * `LYNOX_MANAGED_INSTANCE_ID` (the container == the tenant), so no tenant id has
 * to be threaded through the RunContext here.
 */
/**
 * S6 tenant-isolation invariant: one container serves exactly one tenant. The
 * headless runner sources `toolContext`/`dataStore`/`memory` off the single
 * engine and keys billing off `LYNOX_MANAGED_INSTANCE_ID` (the container ==
 * the tenant), so a process that ever served a SECOND, distinct tenant would
 * silently execute one tenant's workflow with another's resources/credit. We
 * record the first tenant identity this process serves and fail closed if a
 * different one reaches the runner — a tripwire that a future per-container
 * multiplexing can't slip past silently. Stateful by design (process-scoped).
 */
let _processTenantId: string | null = null;
export function assertSingleTenantContext(tenantId: string): void {
  if (_processTenantId === null) {
    _processTenantId = tenantId;
    return;
  }
  if (_processTenantId !== tenantId) {
    throw new Error(
      `Tenant-isolation invariant violated (S6): this process is bound to tenant "${_processTenantId}" ` +
      `but a saved-workflow run was requested for tenant "${tenantId}". One container serves exactly one tenant.`,
    );
  }
}
/** Test-only: clear the recorded process tenant between cases. */
export function _resetTenantInvariantForTests(): void {
  _processTenantId = null;
}

export async function runGuardedSavedWorkflow(
  engine: Engine,
  workflowId: string,
  params: Record<string, unknown> | undefined,
  opts: {
    seed?: UntrustedCause | undefined;
    /** How the run was started. Absent = the run passes no contract on, whatever is stored. */
    origin?: GrantRunOrigin | undefined;
    /** The run's id, when the caller already holds a claim keyed by it. The claim is taken
     *  BEFORE this wrapper runs, so the id cannot be minted inside the run. */
    runId?: string | undefined;
    /** Run hooks the caller needs fired. The route's `onRunStart` stamps its claim as having
     *  spent something — it has to reach `runManifest`, and nothing on this path passed hooks
     *  through before. Without that seam the stamp never happens and every claim reads as
     *  "nothing spent", which releases a claim after a paid crash. */
    hooks?: RunHooks | undefined;
    /** Whom the run is for. A mandate's steps get only the tools its lock allows (PRD
     *  customer-granted-operator-access D1, §3.13 E4). Required: the owner is passed as
     *  `OWNER_PRINCIPAL`, so a caller that forgets it fails to compile instead of running a
     *  mandate's work as the owner (1055). */
    principal: RequestPrincipal;
    /** The owner's stop, and the scope whose agents it ends (the worker's scheduled run).
     *  See `RunManifestOptions.stopSignal`. */
    stopSignal?: AbortSignal | undefined;
    abortScope?: AbortScope | undefined;
    /** An end that is not the owner's, and the sentence the run ends with on it (the worker's
     *  scheduled run, for a lease it no longer holds). See `RunManifestOptions.endSignal`. */
    endSignal?: AbortSignal | undefined;
    endError?: string | undefined;
    /** The question channel of a scheduled run and the state the runner reads off it (PRD 3b-2
     *  §4.1). See `runSavedWorkflow`. */
    parentPrompt?: SubAgentPromptHandles | undefined;
    questionWait?: WorkflowQuestionWait | undefined;
    /** What the run's steps file a mail with for its owner. See `runSavedWorkflow`. */
    approvalFiling?: ApprovalFilingContext | undefined;
    /** A check of the workflow as the runner reads it; a reason refuses the run. See `runSavedWorkflow`. */
    checkWorkflow?: ((planned: PlannedPipeline) => string | null) | undefined;
  },
): Promise<RunSavedWorkflowResult> {
  // 0. Nothing runs while a saved tier holds a model this engine does not know: its steps would
  // carry that tier's work to a provider not chosen for it (`assertNoLockedSlot`). The worker gates
  // before it gets here; a run started over HTTP has no session that would.
  const locked = lockedTierSlots();
  if (locked.length > 0) return { ok: false, error: new LockedSlotError(locked).message };
  // 1. Persistent daily/monthly cap — same gate Session.run() checks first.
  const budgetCheck = checkPersistentBudget();
  if (!budgetCheck.allowed) {
    // Read by a person, in the instance's language, as a chat's refusal is.
    return { ok: false, error: budgetRefusal(budgetCheck, noticeLanguage(engine.config.language)), notStarted: { kind: 'cap', ref: budgetNoteRef(budgetCheck) } };
  }

  const config = engine.getUserConfig();
  const context = engine.getContext();

  // S6: refuse to start if a second, distinct tenant context reaches this
  // process (fail closed rather than run the wrong tenant's workflow). Key on
  // the ENGINE CONTEXT id — that is the per-engine tenant identity (it carries
  // toolContext/dataStore/memory) and is exactly what a future per-container
  // multiplexing would vary. We deliberately do NOT key on
  // LYNOX_MANAGED_INSTANCE_ID first: it is process-global and immutable, so it
  // would read the SAME value for two multiplexed tenants and the tripwire could
  // never fire in the very mode it guards. `context.id` is always non-empty
  // post-start (resolveContext), so a normal single-tenant process records one
  // stable id and never trips; the env var / 'default' are unreachable backstops.
  const tenantId = context?.id ?? process.env['LYNOX_MANAGED_INSTANCE_ID'] ?? 'default';
  try {
    assertSingleTenantContext(tenantId);
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const runContext: RunContext = {
    runId: randomUUID(),
    contextId: context?.id ?? '',
    modelTier: config.default_tier ?? 'balanced',
    durationMs: 0,
    source: context?.source ?? 'cli',
  };

  // 2. onBeforeRun credit gate — a hook throwing means "blocked" (managed
  //    budget exhausted / CP fail-closed). Mirror Session.run: abort the run.
  //    A workflow's spend is not bounded per run here, only per step by the session
  //    ceiling, so it is admitted on that ceiling: a hook that admits only within the
  //    balance refuses it unless that much is free, and holds it until the run ends.
  let admission: CombinedAdmission;
  const capUsd = getSessionCostCeiling();
  try {
    admission = await fireAdmissionHooks(engine.getHooks(), runContext.runId, {
      ...runContext,
      maxCostCents: capUsd * 100,
    });
  } catch (err: unknown) {
    if (err instanceof RunAdmissionRefusedError) {
      return { ok: false, error: `Run blocked: ${workflowHoldRefusal(capUsd)}`, refusal: { code: 'hold_exhausted', cap: formatUsdAmount(capUsd) } };
    }
    const reason = err instanceof Error ? err.message : String(err);
    // The hook words its reason in the instance's language; the prefix follows it.
    return { ok: false, error: `${RUN_BLOCKED_PREFIX[noticeLanguage(engine.config.language)]}${reason}`, notStarted: { kind: 'hook' } };
  }
  try {
    // Its steps are the workflow's words: outside a plan's run, what they write records the chats
    // that wrote the workflow and, where a chat made it, is marked as the chat's, as a step of a plan
    // that runs it would be (`runCarryingWorkflowWords`). Without that, the library's Run of a
    // workflow a chat made writes plans and workflows that no chat wrote and no chat made, and a
    // store connection's erasure of that chat never reaches them. A run whose words cannot be noted
    // does not start.
    return await runCarryingWorkflowWords(
      () => { noteWorkflowWordsRead({ toolContext: { runHistory: engine.getRunHistory() } }, workflowId); },
      () => runAdmittedWorkflow(engine, workflowId, params, opts, config, runContext),
      () => Promise.resolve<RunSavedWorkflowResult>({ ok: false, error: WORKFLOW_RUN_WORDS_UNNOTED }),
    );
  } finally {
    admission.release();
  }
}

async function runAdmittedWorkflow(
  engine: Engine,
  workflowId: string,
  params: Record<string, unknown> | undefined,
  opts: Parameters<typeof runGuardedSavedWorkflow>[3],
  config: ReturnType<Engine['getUserConfig']>,
  runContext: RunContext,
): Promise<RunSavedWorkflowResult> {

  // 3. Run the workflow. Pass the engine's tool set + tool-context + memory so
  //    inline steps can actually execute headless — the runner needs
  //    `parentTools` or it throws before running a step.
  //
  //    This stays the engine's set, and that is a decision rather than an oversight: there is
  //    no parent AGENT here, so there is no grant this run could exceed. A scheduled run has
  //    no session — bounding it would take tools from a cron run that nothing promised to
  //    withhold. The set a role protects is "a child of a session", not "everything that is
  //    not a root".
  //
  //    ⚠ Precisely "no parent grant", and deliberately not the wider "nothing applies here":
  //    the first draft of this comment said the latter, which would read as a check that had
  //    been considered and ruled out. What else this path does or does not receive is tracked
  //    outside this repo rather than described here.
  //
  //    A run a MANDATE started by hand is the exception the paragraph above leaves room for:
  //    there is still no parent agent, but there is a principal, and its lock is a grant this
  //    run must not exceed. Its steps get the engine's set narrowed to that lock, and the
  //    step agents are built from this list, so they cannot reach what it leaves out.
  const toolContext = engine.getToolContext();
  const lock = toolLockFor(opts.principal);
  const tools = lock === null ? toolContext.tools : toolContext.tools.filter(t => lock.has(t.definition.name));
  const result = await runSavedWorkflow(workflowId, engine.getRunHistory(), config, params, {
    tools,
    toolContext,
    memory: engine.getMemory(),
    seed: opts?.seed,
    // Two independent additions to one runtime object, and the library's Run button is the
    // one caller that passes BOTH: the grant decider says what the run may do, the claim
    // seam says which run it is. A rebase that kept either alone would leave the other
    // silently absent — the grant would fall back to "no contract", or the stamp would never
    // fire and a paid claim would be released.
    ...(opts?.origin !== undefined ? { decideGrant: grantDecider(engine, opts.origin), startedVia: startedVia(opts.origin) } : {}),
    runId: opts?.runId,
    hooks: opts?.hooks,
    // And the step agents are built for that principal, so its lock also refuses them the
    // protected secrets and its writes carry its name.
    principal: opts.principal,
    stopSignal: opts?.stopSignal,
    endSignal: opts?.endSignal,
    endError: opts?.endError,
    abortScope: opts?.abortScope,
    parentPrompt: opts?.parentPrompt,
    questionWait: opts?.questionWait,
    approvalFiling: opts?.approvalFiling,
    // The owner's stamp, asked of the copy the runner reads and runs, after every await of this
    // path (the credit hook above): an edit while it waited cannot run on the stamp of the steps
    // before it. Every caller's gate asked earlier; this one is the one that decides.
    checkWorkflow: (planned: PlannedPipeline) => workflowStampRefusal(engine, planned) ?? opts?.checkWorkflow?.(planned) ?? null,
    // A webhook run's params are a third party's values: its step agents meet them only where a
    // task names them, fenced.
    paramsKeptFromSteps: opts?.origin?.kind === 'webhook',
  });

  // 4. onAfterRun cost report — debit the tenant's balance for the spend.
  //    Hook errors are non-fatal (mirror Session.run). Skip zero-cost runs.
  const costUsd = result.costUsd ?? 0;
  if (costUsd > 0) {
    for (const hook of engine.getHooks()) {
      if (hook.onAfterRun) {
        try {
          hook.onAfterRun(result.runId ?? runContext.runId, costUsd, runContext);
        } catch { /* non-fatal — billing flush retries on the next run */ }
      }
    }
  }

  return result;
}
