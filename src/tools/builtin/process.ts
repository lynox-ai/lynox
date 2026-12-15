import type { ToolEntry, IAgent, ProcessRecord, InlinePipelineStep, PlannedPipeline, ProviderConfigSnapshot } from '../../types/index.js';
import { pinnedModelOf } from '../../core/profile-pair.js';
import { captureProcess, processCaptureStopped } from '../../core/process-capture.js';
import { currentCallSignal } from '../../core/call-connection.js';
import { estimatePipelineCost } from '../../core/dag-planner.js';
import { storePipeline, getPipeline } from './pipeline.js';
import { getErrorMessage, logErrorChain } from '../../core/utils.js';
import { randomUUID } from 'node:crypto';
import { inferPipelineMode } from '../../orchestrator/human-in-the-loop.js';
import { assertPlannedPipelineIsValid } from '../../orchestrator/validate.js';
import { turnIsLocked } from '../../core/mandate-tool-lock.js';
import { INLINE_NAMED_ONLY_TOOLS } from '../../orchestrator/runtime-adapter.js';
import { ifReturned, withInstanceWrite } from '../../core/instance-trail.js';
import { runStepIds } from '../../orchestrator/step-id.js';
import { isShownParamName } from '../../orchestrator/workflow-params.js';
import { extractionFailureForModel } from '../../core/extraction-failure.js';
import { madeFromChatOf, sourceChatsOf } from './private-thread.js';
import { chatsGone, chatsReaderCannotRead, planChatUnreadable } from '../../core/plan-chat-words.js';
import { containedThreadStates } from '../../core/containment.js';
import { OWNER_PRINCIPAL, isOwnerPrincipal } from '../../core/request-principal.js';
import { instructionTakenIn } from './taken-in.js';

/** save_workflow's answer when the session analysis names a parameter outside the allowed form. */
export const SESSION_PARAM_NAME_REFUSAL =
  'Error: The analysis of this session named a parameter in a form lynox does not accept ' +
  '(1 to 40 characters: ASCII letters, digits, _ or -). No workflow was saved. ' +
  'Call save_workflow once more to analyse the session again; if it is refused again, plan the steps ' +
  'yourself with plan_task and save that plan with save_workflow and its workflow_id. ' +
  'A workflow saved that way takes no parameters; tell the user so.';

/**
 * save_workflow's answer when the session analysis fails. It names the error class and the HTTP
 * status (`extractionFailureForModel`), so the user and the run history keep the cause, and never
 * the provider's message: an endpoint may echo what it was sent, the session's tool calls included.
 */
export function sessionAnalysisFailed(err: unknown): string {
  return `Error: The analysis of this session failed: ${extractionFailureForModel(err)}. No workflow was saved. ` +
    'Call save_workflow once more to retry; if it fails again, tell the user that lynox could not analyse ' +
    'the session and name the cause in brackets, and offer to plan the steps with plan_task instead ' +
    '(a workflow saved that way takes no parameters).';
}

/**
 * Reads save_workflow's own answer for a call that saved nothing, so the run history records it as
 * a failed call and not as a saved workflow. The reason is a fixed phrase per kind of answer and
 * never text from the answer: a refusal can carry a workflow id the model passed, a thrown error's
 * message, or a cause the provider reported. A saved or already reusable workflow is answered in
 * JSON and reads as done.
 */
export function saveWorkflowFailure(answer: string): string | null {
  if (answer === SESSION_PARAM_NAME_REFUSAL) return 'not saved: a parameter name outside the accepted form';
  if (answer.startsWith('Error: The analysis of this session failed:')) return 'not saved: the session analysis failed';
  if (answer.startsWith('No tool calls found in this session.') || answer.startsWith('No actionable steps were found in this session.')) {
    return 'not saved: nothing in this session to save';
  }
  if (answer.startsWith('Error')) return 'not saved: an error stopped the save';
  return null;
}

// Dependencies accessed via agent.toolContext (runHistory, userConfig)

// === save_workflow ===
//
// One atomic call that replaces the former capture_process -> promote_process
// two-step dance. Two sources (PRD D6):
//   - implicit "this session" — captures the work just done in this session
//     and immediately promotes it to a reusable PlannedPipeline template;
//   - an existing `workflow_id` — takes a `plan_task` pipeline and flips it
//     into a reusable template.
// Returns a `workflow_id` either way.

interface SaveWorkflowInput {
  name: string;
  description?: string | undefined;
  /**
   * Optional. When given, promote an existing plan_task pipeline to a
   * reusable template. When omitted, capture + promote the current session.
   */
  workflow_id?: string | undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalise captured parameter placeholders into the `{{params.<name>}}`
 * namespace. Capture (Haiku) reliably emits BARE `{{<param_name>}}` placeholders
 * matching the identified parameters (verified online — see
 * tests/online/workflow-replay-eval); this deterministic rewrite re-homes them
 * under `params.*` so they resolve against the bound run-context namespace
 * (`resolveTaskTemplate` / `resolveInputTemplate`), independent of whatever
 * namespace the model happened to choose. Walks string leaves of any value.
 *
 * The `{{`…`}}` anchoring makes the replace exact: a param `month` never
 * matches inside `{{report_month}}`, and an already-namespaced
 * `{{params.month}}` is left untouched (no double-prefixing).
 */
function namespaceParamPlaceholders(value: unknown, paramNames: string[]): unknown {
  if (paramNames.length === 0) return value;
  if (typeof value === 'string') {
    let s = value;
    for (const name of paramNames) {
      const re = new RegExp(`\\{\\{\\s*${escapeRegExp(name)}\\s*\\}\\}`, 'g');
      s = s.replace(re, `{{params.${name}}}`);
    }
    return s;
  }
  if (Array.isArray(value)) {
    return value.map(v => namespaceParamPlaceholders(v, paramNames));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = namespaceParamPlaceholders(v, paramNames);
    }
    return out;
  }
  return value;
}

/**
 * Convert a captured ProcessRecord into runnable pipeline steps. Each step
 * carries its literal captured tool name + input object (`tool` /
 * `input_template`) so the runner can replay the exact call instead of having
 * an agent re-interpret prose — the deterministic-replay seam. The captured
 * `{{<param>}}` placeholders are normalised into the `{{params.<name>}}`
 * namespace (both in the prose task and the `input_template`) so the same
 * namespace resolves in both at run time against the bound params
 * (`resolveTaskTemplate` / `resolveInputTemplate`), keeping the workflow
 * re-targetable.
 *
 * Exported for unit testing — a pure ProcessRecord → InlinePipelineStep[] transform.
 */
export function processToSteps(record: ProcessRecord): InlinePipelineStep[] {
  const validOrders = new Set(record.steps.map(s => s.order));
  const paramNames = record.parameters.map(p => p.name);
  return record.steps.map(step => {
    // Re-home the captured bare placeholders into the params namespace.
    const inputTemplate = namespaceParamPlaceholders(step.inputTemplate, paramNames) as Record<string, unknown>;

    const paramHints = record.parameters
      .filter(p => {
        const templateStr = JSON.stringify(inputTemplate);
        return templateStr.includes(`{{params.${p.name}}}`);
      })
      .map(p => `{{params.${p.name}}}`)
      .join(', ');

    // Normalise any placeholder the model left in the prose description too,
    // then append the explicit hint list for the prose-fallback path.
    const description = namespaceParamPlaceholders(step.description, paramNames) as string;
    const task = paramHints
      ? `${description}\n\nParameters: ${paramHints}`
      : description;

    // `dependsOn` holds step `order` values — the same space the `step-<order>`
    // IDs below use. Keep only deps that resolve to a real step so a stale
    // order can never leave a dangling `input_from` reference.
    const input_from = step.dependsOn?.length
      ? step.dependsOn.filter(order => validOrders.has(order)).map(order => `step-${order}`)
      : undefined;

    // A named-only tool is never replayed (`INLINE_NAMED_ONLY_TOOLS`), so its captured call is
    // kept as the prose task alone. A captured step carries no role, so this is how it ran
    // before replay was refused: the replay fell back to the task without the tool.
    if (INLINE_NAMED_ONLY_TOOLS.has(step.tool)) {
      return {
        id: `step-${step.order}`,
        task,
        input_from: input_from?.length ? input_from : undefined,
      };
    }

    return {
      id: `step-${step.order}`,
      task,
      tool: step.tool,
      input_template: inputTemplate,
      input_from: input_from?.length ? input_from : undefined,
    };
  });
}

/** What `save_workflow` answers a reader who may not read the chats the workflow ran from. */
export const PROMOTE_NOT_SHARED_REFUSAL = 'Error: this workflow comes from a chat that is not shared with you, so it cannot be saved as a reusable workflow. If it should be saved, ask the owner of this instance: they can read that chat and save it from there.';

/** What `save_workflow` answers for a workflow that ran in a contained chat: judged by where it ran, not by what it holds. */
// "Private mode" is the word the chat itself shows.
export const PROMOTE_CONTAINED_REFUSAL = 'Error: this workflow ran in a chat in private mode, so lynox keeps it out of the reusable workflows, which everyone with access can read. To keep it, set it up again in a new chat that is not in private mode, and save it there.';

/** What `save_workflow` answers where lynox cannot read whether a chat the workflow ran in was contained. */
export const PROMOTE_CONTAINED_UNKNOWN_REFUSAL = 'Error: lynox cannot check right now whether the chat this workflow ran in read data that must stay in that chat, so it treats it as if it had, and the workflow cannot be saved as a reusable workflow. This affects all chats right now and is a fault of this instance; a new chat does not help. Try again later.';

/**
 * Why `existing`, a workflow that is not saved, may not become a saved one for `agent`'s reader,
 * or null. The copy carries every chat that hides the source ({@link promoteExistingWorkflow}'s `sourceHides`); still,
 * a person with access who may not read the source does not save it:
 *  - a person with access who may not read one of those chats is refused, by the rule the trigger
 *    routes and the worker follow; a read that fails refuses (fail-closed);
 *  - a workflow that ran in a contained chat is refused for anyone, the owner too: a contained
 *    chat cannot save a workflow (`CONTAINED_TOOLS`), and a save from another chat would lift that.
 */
function promoteRefusal(existing: PlannedPipeline, agent: IAgent): string | null {
  const tc = agent.toolContext;
  const history = tc.runHistory;
  const reader = agent.principal ?? OWNER_PRINCIPAL;
  if (!isOwnerPrincipal(reader) && planChatUnreadable({ effect: 'run_workflow', pipeline_id: existing.id }, history, {
    unreadable: (chats) => chatsReaderCannotRead(reader, history, tc.containment, tc.threadStore, chats),
    gone: (chats) => chatsGone(tc.threadStore, chats),
  }, { workflow: existing })) {
    return PROMOTE_NOT_SHARED_REFUSAL;
  }
  // A chat whose state cannot be read counts as contained (enforcement), and is told apart: a new
  // chat does not help then (U-546).
  try {
    const origins = history?.getWorkflowOriginChats(existing.id) ?? [];
    const states = containedThreadStates(tc.containment, origins);
    if (states.contained.size > 0) return PROMOTE_CONTAINED_REFUSAL;
    return states.unknown.size > 0 ? PROMOTE_CONTAINED_UNKNOWN_REFUSAL : null;
  } catch {
    return PROMOTE_CONTAINED_UNKNOWN_REFUSAL;
  }
}

/**
 * Source A — promote an existing plan_task pipeline to a reusable template.
 * Atomic: flips `template` on a fresh copy and stores it; no partial state.
 */
function promoteExistingWorkflow(input: SaveWorkflowInput, agent: IAgent): string {
  const runHistory = agent.toolContext.runHistory;
  if (!runHistory) {
    return 'Error: Workflow save not available. Run history is not initialized.';
  }
  const existing = getPipeline(input.workflow_id!, runHistory, agent.principal);
  if (!existing) {
    return `Error: Workflow "${input.workflow_id}" not found. Pass a workflow_id returned by plan_task, or omit it to save this session's work.`;
  }

  if (existing.template) {
    // The stored name is left out: it can be text a prior turn brought in from outside, and the
    // caller already holds the id it passed.
    return JSON.stringify({
      workflow_id: existing.id,
      steps: existing.steps.length,
      already_reusable: true,
      next: `Workflow "${existing.id}" is already a reusable template. Call run_workflow with this workflow_id to run it.`,
    }, null, 2);
  }

  const refusal = promoteRefusal(existing, agent);
  if (refusal !== null) return refusal;

  // Store a reusable copy under a new id — keeps the original plan intact.
  const reusableId = randomUUID();
  const reusable: PlannedPipeline = {
    ...existing,
    id: reusableId,
    name: input.name,
    goal: input.description || existing.goal,
    template: true,
    executed: false,
    createdAt: new Date().toISOString(),
    // NOT first-run-confirmed here, and that is the point: this function is a
    // TOOL, so the caller is the model. Stamping at save time let a model write
    // its own permission to run unattended — the seam behind the worker-loop
    // cron gate and the library Run gate — without a person in the loop. An
    // imported workflow was already left unconfirmed for the same reason; the
    // only difference was who authored the steps, and that is not what the stamp
    // means. Consent is given where a human acts: scheduling an AUTONOMOUS
    // workflow through `POST /api/tasks` stamps it. An interactive one has no
    // stamping route and needs none — it only ever runs from a chat, where a
    // person answers each step.
    // Written explicitly rather than left to the spread above: `existing` is a
    // plan_task row and cannot carry a stamp today, so the spread happens to be
    // safe — but "safe because of what the source cannot contain" is a property
    // of the caller, not of this function, and it is the kind that a later change
    // to the source silently revokes.
    confirmedAt: undefined,
    // A plan_task pipeline carries no capture parameters; preserve any the
    // source already had (legacy rows backfill to []).
    parameters: existing.parameters ?? [],
    // A step id stored before ids had a shape (an old plan_task cut a phase name only to 60
    // characters) is saved as `step-<n>`, its references with it: the save takes no other id, and
    // the model cannot choose ids here.
    steps: runStepIds(existing.steps),
  };

  // Save-time gate — same as plan_task.
  assertPlannedPipelineIsValid(reusable, turnIsLocked(agent.principal));
  // Commit the durable engine.db workflow definition FIRST — it runs the
  // fail-closed contract validator and throws on a bad contract, so the volatile
  // in-memory store is only populated once the durable write succeeded (no
  // cache holding a workflow the DB rejected). storePipeline alone is volatile
  // (LRU, lost on restart); the engine.db workflows row is what the Saved
  // Workflows library reads.
  // The copy holds the source's steps, so it carries the source's mandate mark too.
  const sourceId = existing.id;
  // Read before the write: a read that fails refuses the save rather than store the copy without them.
  const sourceHides = [...runHistory.getContentChats('workflow', sourceId), ...runHistory.getWorkflowOriginChats(sourceId)];
  return withInstanceWrite(agent, { site: 'save_workflow#copy', kind: 'create', store: 'workflows', target: () => [['workflow', reusableId], ['from', sourceId]], main: ['pipeline'] }, (w) => {
    // The copy holds the source's words, so it records every chat that hides the source as one that
    // wrote it (`content-chats.ts`): the chats that wrote the source and those its runs started from
    // (a source is never saved here, and one that is not saved is judged by both,
    // `planChatUnreadable`), and the chat it is saved from. Otherwise saving would show a person with
    // access what the source hides from them.
    w.run('pipeline', () => runHistory.insertPlannedPipeline(reusable, agent.principal, existing.id, [...sourceChatsOf(agent), ...sourceHides], instructionTakenIn(agent, existing), madeFromChatOf(agent)), ifReturned);
    w.created('pipeline', reusableId);
    storePipeline(reusableId, reusable);

    return JSON.stringify({
      workflow_id: reusableId,
      name: reusable.name,
      steps: reusable.steps.length,
      source: 'workflow_id',
      next: `Call run_workflow with workflow_id "${reusableId}" to run this workflow. It is saved and reusable.`,
    }, null, 2);
  });
}

/**
 * Source B — capture this session's finished work and promote it in one go.
 * Atomic: the internal ProcessRecord is written only after the Haiku
 * extraction succeeds, and the PlannedPipeline only after that — an
 * extraction failure leaves no partial state and is safe to retry.
 */
async function saveSessionWorkflow(input: SaveWorkflowInput, agent: IAgent): Promise<string> {
  const runHistory = agent.toolContext.runHistory;
  const config = agent.toolContext.userConfig;
  if (!runHistory || !config) {
    return 'Error: Workflow capture not available. Run history is not initialized.';
  }

  const runId = agent.currentRunId;
  if (!runId) {
    return 'Error: No active run. save_workflow can only capture work during a session.';
  }

  // Provider config: prefer the live agent snapshot over loadConfig() so a
  // UI provider-switch on managed-tier isn't masked by stale config.json
  // (same gap PR #568 closed for sub-agent spawn). Defensive typeof-check
  // tolerates IAgent mocks/older test helpers that don't implement
  // getProviderConfig — falls back to userConfig in that path.
  const parentProv: ProviderConfigSnapshot | null =
    typeof (agent as { getProviderConfig?: unknown }).getProviderConfig === 'function'
      ? (agent as { getProviderConfig: () => ProviderConfigSnapshot }).getProviderConfig()
      : null;

  const apiKey = parentProv?.apiKey ?? config.api_key;
  if (!apiKey) {
    return 'Error: API key not configured. Required for workflow analysis.';
  }
  const provider = parentProv?.provider ?? config.provider;
  const apiBaseURL = parentProv?.apiBaseURL ?? config.api_base_url;
  const openaiModelId = parentProv?.openaiModelId ?? config.openai_model_id;
  const openaiAuth = parentProv?.openaiAuth;

  // A conversation spans many runs (one per turn); `agent.currentRunId` is the
  // run executing save_workflow itself, which holds no prior workflow tool
  // calls. Resolve the owning session and gather its full tool-call history so
  // the capture sees the actual work the user just did. Prefer the thread id;
  // fall back to the run's session_id; fall back to single-run scope if neither
  // resolves (an empty-string session_id, the column default, is unresolved).
  const sessionId = agent.currentThreadId
    || runHistory.getRun(runId)?.session_id
    || undefined;
  const toolCalls = sessionId
    ? runHistory.getSessionToolCalls(sessionId)
    : runHistory.getRunToolCalls(runId);
  if (toolCalls.length === 0) {
    return 'No tool calls found in this session. Nothing to save as a workflow.';
  }

  // --- Phase 1: Haiku extraction (the only failure-prone, retryable step) ---
  let record: ProcessRecord;
  try {
    record = await captureProcess(runId, input.name, toolCalls, {
      apiKey,
      apiBaseURL,
      provider,
      openaiModelId,
      openaiAuth,
      // A profiled caller's endpoint serves only its profile model (core/profile-pair.ts).
      modelId: pinnedModelOf(parentProv),
      description: input.description,
      // Account the annotation's pool-key spend to the local session cap +
      // the tenant balance (no-op on self-host / BYOK).
      meteredHost: agent.toolContext.meteredHost,
      chargeRun: (usd: number) => { agent.chargeExternalCost?.(usd); },
      sessionCounters: agent.sessionCounters,
      // A stop of the run, or the tool's time limit, ends the extraction call.
      signal: currentCallSignal(),
    });
  } catch (err) {
    // A stopped call is not a failure to retry: the engine reports the stop.
    if (currentCallSignal()?.aborted === true) throw processCaptureStopped();
    logErrorChain('save_workflow:extract', err);
    // Nothing has been persisted yet — safe to retry.
    return sessionAnalysisFailed(err);
  }

  // Stopped after the reply arrived: nothing is saved. Everything from here to the last write
  // is synchronous, so no stop can land between this check and the writes.
  if (currentCallSignal()?.aborted === true) throw processCaptureStopped();

  // The parameter names come from the analysis, which read the session's tool calls, outside
  // content included, and the result below returns them. A name outside the form a refusal may
  // quote (`isShownParamName`) refuses the whole capture: dropping only that name would leave a
  // step's `{{name}}` in its task as raw text, the name included, since only listed names move
  // under `params.` and an unknown one passes the save as a possible context key. Nothing is
  // stored yet, and the name is not quoted.
  if (!record.parameters.every((p) => isShownParamName(p.name))) {
    return SESSION_PARAM_NAME_REFUSAL;
  }

  // --- Phase 2: build the reusable pipeline from the extracted steps ---
  const pipelineSteps = processToSteps(record);
  if (pipelineSteps.length === 0) {
    // No partial state written yet — bail before touching storage.
    return 'No actionable steps were found in this session. Nothing to save as a workflow.';
  }

  try {
    const pipelineId = randomUUID();
    const historicalAvg = runHistory.getAvgStepCostByModelTier(30);
    const costEstimate = estimatePipelineCost(pipelineSteps, historicalAvg);

    const planned: PlannedPipeline = {
      id: pipelineId,
      name: record.name,
      goal: record.description || record.name,
      steps: pipelineSteps,
      reasoning: `Saved from session ${runId}`,
      estimatedCost: costEstimate.totalCostUsd,
      createdAt: new Date().toISOString(),
      executed: false,
      template: true, // Saved workflows are always reusable templates.
      // Not confirmed here either — same reason as above: the model calls this,
      // so a stamp here is a permission the model wrote itself.
      // Captured sessions don't carry ask_user/ask_secret today; infer the
      // interaction mode by step inspection so the contract stays honest.
      mode: inferPipelineMode(pipelineSteps),
      // The re-target schema travels with the template (binding/validation/UI
      // form all read it) — lifted from the capture's identified parameters.
      parameters: record.parameters,
    };

    // Save-time gate — same as plan_task.
    assertPlannedPipelineIsValid(planned, turnIsLocked(agent.principal));

    // Commit the durable engine.db workflow definition FIRST — it runs
    // the fail-closed contract validator and throws on a bad contract, so the
    // volatile in-memory store is only populated after the durable write
    // succeeded. Then the ProcessRecord for lineage/audit (D11 — internal,
    // never agent-facing), written last.
    // A failure of that last write is not a failed save: the workflow is stored and runs.
    // Answering "not saved" there sent the model to save the same workflow again, and a second
    // copy was stored. Only `insertProcess` is caught; an error from any write before it,
    // `storePipeline` included, still answers "not saved".
    return withInstanceWrite(agent, { site: 'save_workflow#session', kind: 'create', store: 'workflows', target: () => [['workflow', pipelineId]], main: ['pipeline'] }, (w) => {
      w.run('pipeline', () => runHistory.insertPlannedPipeline(planned, agent.principal, undefined, sourceChatsOf(agent), instructionTakenIn(agent), madeFromChatOf(agent)), ifReturned);
      w.created('pipeline', pipelineId);
      storePipeline(pipelineId, planned);
      record.promotedToPipelineId = pipelineId;
      // This catch takes every error from `insertProcess`, so a check added inside it later
      // would fail here without stopping the save: only the logs and `lineage=lost` on a mandate's
      // trail row would show it.
      try {
        runHistory.insertProcess(record);
      } catch (err) {
        logErrorChain('save_workflow:lineage', err);
        console.warn(`[lynox:workflow] workflow ${pipelineId} saved without its capture record (${lineageFailureClass(err)})`);
        w.counts([['lineage', 'lost']]);
      }

      const paramNames = record.parameters.map(p => p.name);
      return JSON.stringify({
        workflow_id: pipelineId,
        name: record.name,
        steps: pipelineSteps.length,
        parameters: paramNames,
        estimated_cost: `$${costEstimate.totalCostUsd.toFixed(4)}`,
        source: 'session',
        next: `Call run_workflow with workflow_id "${pipelineId}" to run this workflow. It is saved and reusable.`,
      }, null, 2);
    });
  } catch (err) {
    logErrorChain('save_workflow:promote', err);
    return `Error: Could not save the workflow (${getErrorMessage(err)}). No workflow was saved.`;
  }
}

/** The error classes a lineage write is known to throw; any other is named `Error`. */
const LINEAGE_FAILURE_CLASSES: ReadonlySet<string> = new Set(['SqliteError', 'TypeError', 'RangeError']);

/**
 * The class of a lineage write's failure, for the warning line: a name from a fixed list, never
 * the message, and never a class name the list does not hold (a class can be named by any code).
 */
export function lineageFailureClass(err: unknown): string {
  let name = '';
  try { name = err instanceof Error ? String(err.constructor?.name ?? '') : ''; } catch { /* a getter that throws names nothing */ }
  return LINEAGE_FAILURE_CLASSES.has(name) ? name : 'Error';
}

export const saveWorkflowTool: ToolEntry<SaveWorkflowInput> = {
  undo: 'restorable',
  definition: {
    name: 'save_workflow',
    description:
      'Save a multi-step procedure as a reusable workflow in one call. ' +
      'Omit workflow_id to save the work you just completed in this session ' +
      '(the actual tool steps are analysed automatically). Pass workflow_id ' +
      'to turn an existing plan_task plan into a reusable workflow. ' +
      'Returns a workflow_id.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Name for this workflow (e.g., "Monthly Ad Report")' },
        description: { type: 'string', description: 'Brief description of what this workflow does' },
        workflow_id: {
          type: 'string',
          description: 'Optional. An existing plan_task workflow_id to make reusable. Omit to save this session\'s work.',
        },
      },
      required: ['name'],
    },
  },
  handler: async (input: SaveWorkflowInput, agent: IAgent): Promise<string> => {
    try {
      if (input.workflow_id) {
        return promoteExistingWorkflow(input, agent);
      }
      return await saveSessionWorkflow(input, agent);
    } catch (err) {
      // A stopped call goes to the engine as thrown, which reports the stop.
      if (currentCallSignal()?.aborted === true) throw err;
      logErrorChain('save_workflow', err);
      return `Error saving workflow: ${getErrorMessage(err)}`;
    }
  },
  failureOf: saveWorkflowFailure,
};
