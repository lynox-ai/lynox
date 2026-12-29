import { findHiddenChar, hiddenCharRefusal } from '../../core/hidden-text.js';
import { randomUUID } from 'node:crypto';
import { pinnedModelOf } from '../../core/profile-pair.js';
import type { ToolEntry, IAgent, InlinePipelineStep, PlannedPipeline, ModelTier, ThinkingHint, EffortLevel } from '../../types/index.js';
import { estimatePipelineCost, planDAG } from '../../core/dag-planner.js';
import { debitInRunHelperCost } from '../../core/metered-request.js';
import { recordSessionCost } from '../../core/session-budget.js';
import { storePipeline, getPipeline } from './pipeline.js';
import { inferPipelineMode } from '../../orchestrator/human-in-the-loop.js';
import { assertPlannedPipelineIsValid } from '../../orchestrator/validate.js';
import { turnIsLocked } from '../../core/mandate-tool-lock.js';
import type { PromptText } from '../../types/index.js';
import { pv, joinPrompts, promptFrame } from '../../core/prompt-value.js';
import { PLAN_NOT_ANSWERED } from './ask-user.js';
import { consentMeta, consentOptions, decideConsent } from '../../core/consent-ask.js';
import { PLAN_DIALOG, type DialogLanguage } from '../dialog-text.js';
import { ifReturned, withInstanceWrite } from '../../core/instance-trail.js';
import { currentCallSignal } from '../../core/call-connection.js';
import { RESERVED_STEP_IDS, STEP_ID_MAX } from '../../orchestrator/step-id.js';
import { madeFromChatOf, sourceChatsOf } from './private-thread.js';
import { holdTakenIn, instructionTakenIn } from './taken-in.js';

// Config accessed via agent.toolContext.userConfig

type PhaseAssignee = 'agent' | 'user';

interface PlanPhase {
  name: string;
  steps: string[];
  model?: ModelTier | undefined;
  /** Declared tool set for this phase's step (F2/D2) — the generator names what
   *  the task needs; bash is granted only when declared. */
  tools?: string[] | undefined;
  thinking?: ThinkingHint | undefined;
  effort?: EffortLevel | undefined;
  verification?: string | undefined;
  depends_on?: string[] | undefined;
  assignee?: PhaseAssignee | undefined;
}

interface PlanContext {
  summary: string;
  findings?: string[] | undefined;
}

interface PlanTaskInput {
  summary: string;
  /** Phased plan — the primary input format */
  phases?: PlanPhase[] | undefined;
  /** Exploration context — what was discovered before planning */
  context?: PlanContext | undefined;
  /** Legacy flat steps — still supported for simple plans */
  steps?: string[] | undefined;
}

// --- Slug + pipeline conversion ---

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    || 'step';
}

/** Truncate a slug at the last word boundary (hyphen) within maxLen */
function truncateSlug(slug: string, maxLen: number): string {
  if (slug.length <= maxLen) return slug;
  const cut = slug.lastIndexOf('-', maxLen);
  return cut > 10 ? slug.slice(0, cut) : slug.slice(0, maxLen);
}

/** Convert agent-assigned plan phases to pipeline steps with dependency graph */
export function phasesToPipelineSteps(phases: PlanPhase[]): InlinePipelineStep[] {
  // Build per-index ID mapping (supports duplicate phase names)
  // A reserved id (`step-id.ts`) counts as taken: a phase named "Params" becomes `params-2`.
  const usedIds = new Set<string>(RESERVED_STEP_IDS);
  const ids: string[] = [];

  for (const phase of phases) {
    // A step id has a limited shape (`step-id.ts`); the slug has its characters, and it is cut at a
    // word boundary to the length, the suffix that keeps it unique included.
    const base = slugify(phase.name);
    let id = truncateSlug(base, STEP_ID_MAX);
    if (usedIds.has(id)) {
      let counter = 2;
      const suffixed = (n: number): string => `${truncateSlug(base, STEP_ID_MAX - `-${n}`.length)}-${n}`;
      while (usedIds.has(suffixed(counter))) counter++;
      id = suffixed(counter);
    }
    usedIds.add(id);
    ids.push(id);
  }

  // Build name→id lookup (first occurrence wins for depends_on resolution)
  const nameToId = new Map<string, string>();
  for (let i = 0; i < phases.length; i++) {
    const name = phases[i]!.name;
    if (!nameToId.has(name)) {
      nameToId.set(name, ids[i]!);
    }
  }

  // Only convert agent phases — user phases are handled via ask_user/task_create
  return phases
    .filter(phase => (phase.assignee ?? 'agent') === 'agent')
    .map(phase => {
      const idx = phases.indexOf(phase);
      const id = ids[idx]!;

      // Build task from steps + verification
      const taskLines = phase.steps.map((s, i) => `${i + 1}. ${s}`);
      if (phase.verification) {
        taskLines.push(`\nAfter completing, verify: ${phase.verification}`);
      }

      // Resolve depends_on names to step IDs
      let input_from: string[] | undefined;
      if (phase.depends_on && phase.depends_on.length > 0) {
        input_from = phase.depends_on
          .map(dep => nameToId.get(dep))
          .filter((resolved): resolved is string => resolved !== undefined);
        if (input_from.length === 0) input_from = undefined;
      }

      return { id, task: taskLines.join('\n'), input_from, model: phase.model, tools: phase.tools, thinking: phase.thinking, effort: phase.effort };
    });
}

// --- Business-friendly presentation ---

/**
 * Build the confirmation the user approves.
 *
 * This prompt mixes two kinds of text: what the model wrote (summary, findings,
 * step names) and what the system computed (the cost estimate from
 * `estimatePipelineCost` over the run history, and who has to act). The cost
 * line is the only number here the model did not choose, which is what made it
 * worth forging.
 *
 * `pv` is what makes that impossible rather than merely awkward: every
 * interpolation below is a VALUE, and the renderer puts values in text nodes,
 * so model text cannot produce a heading, a quote, a code fence or a line that
 * reads like a system statement — however many newlines it contains.
 *
 * The `> ` prefixes stay, and they are NOT merely decorative — this prompt has
 * two audiences. The web UI gets the segments and is safe on its own. The CLI
 * gets the FLATTENED string and renders no markdown, so there the quote marks
 * are the only thing telling the two kinds of text apart. `quoteLines` puts the
 * prefix in the FRAME and each line in its own value, which satisfies both: the
 * flat form is quoted line by line, and every line is still a text node in the
 * renderer. Neither mechanism covers both surfaces alone.
 */
/**
 * Quote a model-written value line by line — prefix in the frame, each line its
 * own value. A value spanning lines would otherwise be quoted only on its first
 * one in the flattened form, which is exactly what the CLI shows.
 */
function quoteLines(value: string, indent = ''): PromptText[] {
  return value
    .split(/\r\n|[\r\n\u2028\u2029]/)
    // The indent is this code's own text (a list mark), so frame: as a value it stood in a box of its own.
    .map((line) => (line === '' ? pv`>` : pv`${promptFrame(`> ${indent}`)}${line}`));
}
function formatPresentation(input: PlanTaskInput, estimatedCostUsd: number | undefined, language: DialogLanguage): PromptText {
  const said = PLAN_DIALOG[language];
  const quoted: PromptText[] = [];

  if (input.context) {
    quoted.push(...quoteLines(input.context.summary));
    for (const f of input.context.findings ?? []) {
      quoted.push(...quoteLines(f, '  - '));
    }
    quoted.push(pv`>`);
  }

  quoted.push(...quoteLines(input.summary));
  quoted.push(pv`>`);

  const userStepNumbers: number[] = [];
  if (input.phases && input.phases.length > 0) {
    for (let p = 0; p < input.phases.length; p++) {
      const phase = input.phases[p]!;
      const isUser = phase.assignee === 'user';
      if (isUser) userStepNumbers.push(p + 1);
      const marker = isUser ? said.inputNeeded : '';
      quoted.push(...quoteLines(`${String(p + 1)}. ${phase.name}${marker}`));
    }
  } else if (input.steps && input.steps.length > 0) {
    for (let i = 0; i < input.steps.length; i++) {
      quoted.push(...quoteLines(`${String(i + 1)}. ${input.steps[i] ?? ''}`));
    }
  }

  // System text, kept out of the quote so a reader can see the difference. The
  // blank line before it also keeps CommonMark's lazy continuation from folding
  // these lines INTO the blockquote — measured, not assumed.
  const parts = [joinPrompts(quoted, '\n'), pv``];

  if (userStepNumbers.length > 0) {
    parts.push(said.inputAt(userStepNumbers.join(', ')));
  }
  if (estimatedCostUsd !== undefined && estimatedCostUsd > 0.01) {
    parts.push(said.cost(estimatedCostUsd.toFixed(2)));
  }
  parts.push(pv``, said.proceed);

  return joinPrompts(parts, '\n');
}

// --- Pipeline bridge ---

/**
 * Convert approved phases to a stored pipeline, return workflow_id.
 *
 * Every workflow runs through the orchestrator (`runManifest`) — there is one
 * execution path (D9).
 */
function convertToPipeline(summary: string, phases: PlanPhase[], by: IAgent, historicalAvg?: Record<string, number>): { id: string; durable: boolean } {
  const pipelineSteps = phasesToPipelineSteps(phases);
  if (pipelineSteps.length === 0) return { id: '', durable: false };

  const pipelineId = randomUUID();
  const costEstimate = estimatePipelineCost(pipelineSteps, historicalAvg);

  const planned: PlannedPipeline = {
    id: pipelineId,
    name: truncateSlug(slugify(summary), 50) || `plan-${pipelineId.slice(0, 8)}`,
    goal: summary,
    steps: pipelineSteps,
    reasoning: 'Converted from user-approved plan',
    estimatedCost: costEstimate.totalCostUsd,
    createdAt: new Date().toISOString(),
    executed: false,
    template: false,
    mode: inferPipelineMode(pipelineSteps),
    // plan_task plans carry no capture parameters; the field exists so a saved
    // template can be re-targeted (populated only on the capture/promote path).
    parameters: [],
  };

  // Save-time gate. plan_task is the canonical save path for pipelines today;
  // future Workflows-editor save endpoints should call this gate too.
  assertPlannedPipelineIsValid(planned, turnIsLocked(by.principal));

  // Persist to pipeline_runs FIRST, then the in-memory store. plan_task is
  // decoupled from run (D4) — the returned workflow_id must survive an engine
  // restart or LRU eviction before run_workflow / a scheduled task_create
  // resolves it; storePipeline alone is volatile (max 10 entries, lost on
  // restart). The durable insert runs the fail-closed contract validator and
  // throws on a bad contract, so the volatile store is only populated once the
  // durable write succeeded (no cache holding a workflow the DB rejected).
  const runHistory = by.toolContext.runHistory;
  const author = by.principal;
  return withInstanceWrite(by, { site: 'plan_task#create', kind: 'create', store: 'workflows', target: () => [['workflow', pipelineId]], main: ['pipeline'] }, (w) => {
    // Without a run history only this process holds the workflow: no step, no proven write.
    // The chat it is planned in wrote its words (`content-chats.ts`).
    if (runHistory) w.run('pipeline', () => runHistory.insertPlannedPipeline(planned, author, undefined, sourceChatsOf(by), instructionTakenIn(by), madeFromChatOf(by)), ifReturned);
    w.created('pipeline', pipelineId);
    storePipeline(pipelineId, planned);
    if (!runHistory) holdTakenIn(planned, instructionTakenIn(by));
    return { id: pipelineId, durable: runHistory !== undefined && runHistory !== null };
  });
}

// --- Tool definition ---

export const planTaskTool: ToolEntry<PlanTaskInput> = {
  definition: {
    name: 'plan_task',
    description:
      'Present a plan before executing complex, multi-step tasks. Use after understanding the problem. ' +
      'Steer small or quick work to direct execution — plan_task is for substantial work only. ' +
      'Provide phases for structured plans, or just a summary to auto-generate a plan. ' +
      'plan_task NEVER executes — on approval it converts the plan to a stored workflow and ' +
      'returns { approved: true, workflow_id }. Call run_workflow with that workflow_id to run it.',
    input_schema: {
      type: 'object' as const,
      properties: {
        summary: { type: 'string', description: 'What will be done, in plain language' },
        context: {
          type: 'object',
          description: 'What was discovered before planning',
          properties: {
            summary: { type: 'string', description: 'Brief summary of findings' },
            findings: {
              type: 'array',
              items: { type: 'string' },
              description: 'Key discoveries',
            },
          },
          required: ['summary'],
        },
        phases: {
          type: 'array',
          description: 'Steps of the plan. Independent steps run in parallel. User steps pause for input.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Step name in plain language' },
              steps: {
                type: 'array',
                items: { type: 'string' },
                description: 'What happens in this step',
              },
              model: {
                type: 'string',
                enum: ['deep', 'balanced', 'fast'],
                description: 'Capability tier. Omitted = fast. Use balanced for analysis/writing, deep only for complex reasoning. Provider-agnostic.',
              },
              tools: {
                type: 'array',
                items: { type: 'string' },
                description: 'Exact tool names this step needs, from your own toolset (inline-safe subset — an invalid name fails at save with the grantable list). Declare the minimum; bash needs per-call user approval.',
              },
              thinking: {
                type: 'string',
                enum: ['adaptive', 'enabled', 'disabled'],
                description: 'Thinking mode for this step. Omit for adaptive (default).',
              },
              effort: {
                type: 'string',
                enum: ['low', 'medium', 'high', 'xhigh', 'max'],
                description: 'Effort level for this step. Omit for medium (default).',
              },
              verification: {
                type: 'string',
                description: 'How to confirm this step succeeded (internal, not shown to user)',
              },
              depends_on: {
                type: 'array',
                items: { type: 'string' },
                description: 'Step names this depends on. Omit for independent steps.',
              },
              assignee: {
                type: 'string',
                enum: ['agent', 'user'],
                description: '"agent" (default) = automated. "user" = needs human input.',
              },
            },
            required: ['name', 'steps', 'tools'],
          },
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Simple step list for small plans (use phases for complex plans)',
        },
      },
      required: ['summary'],
    },
  },
  handler: async (input: PlanTaskInput, agent: IAgent): Promise<string> => {
    // Refused before the owner is asked: the save would refuse it after an approval anyway
    // (`insertPlannedPipeline`), and the character does not show in what the owner approves.
    const hidden = findHiddenChar({ summary: input.summary, phases: input.phases, steps: input.steps });
    if (hidden) return `Error: ${hiddenCharRefusal('plan', hidden)}`;
    let phases = input.phases ?? [];
    let hasPhases = phases.length > 0;
    const hasSteps = (input.steps ?? []).length > 0;

    // Auto-plan fallback: no phases AND no steps → use planDAG()
    // H-011: prefer fresh getProviderConfig() snapshot over stale userConfig.
    // userConfig is captured at engine init and goes stale after a runtime
    // provider-switch (reloadUserConfig); the snapshot accessor reflects the
    // post-switch state. Tolerate legacy mocks without getProviderConfig via
    // typeof-check + fall back to userConfig. Pattern recidivism of #568/#570/#571.
    const planConfig = agent.toolContext.userConfig;
    const planProv = typeof (agent as { getProviderConfig?: unknown }).getProviderConfig === 'function'
      ? (agent as { getProviderConfig: () => import('../../types/agent.js').ProviderConfigSnapshot }).getProviderConfig()
      : null;
    const planApiKey = planProv?.apiKey ?? planConfig.api_key;
    if (!hasPhases && !hasSteps && planApiKey) {
      const plan = await planDAG(input.summary, {
        // A profiled caller's endpoint serves only its profile model (core/profile-pair.ts).
        model: pinnedModelOf(planProv),
        apiKey: planApiKey,
        apiBaseURL: planProv?.apiBaseURL ?? planConfig.api_base_url,
        provider: planProv?.provider ?? planConfig.provider,
        openaiModelId: planProv?.openaiModelId ?? planConfig.openai_model_id,
        maxSteps: 10,
        projectContext: input.context?.summary,
        // The DAG planning call spent the pool key on a separate stream inside
        // this (already gated) tool run — account it to the local session cap +
        // the tenant balance. No-op on self-host / BYOK. Booked from the reply,
        // not the plan: a reply that yields no plan was paid for too.
        onSpend: (costUsd) => {
          // Charged to this run's cost ceiling too, like the agent's own helper calls.
          agent.chargeExternalCost?.(costUsd);
          debitInRunHelperCost(agent.toolContext.meteredHost, agent.sessionCounters, costUsd, 'fast');
        },
        // A planning call aborted at its timeout or by the stop returned no reply to book. Its upper bound
        // goes to the session cap only — never to the tenant balance (aborted-call.ts).
        onAbortedSpend: (cost) => {
          // And to this run's ceiling, as a bound it counts but does not bill.
          agent.chargeExternalCapOnlyCost?.(cost.upperBoundUsd);
          recordSessionCost(agent.sessionCounters, cost.upperBoundUsd);
        },
        // A stop of the run ends the planning call (plan_task has no tool time limit: it is
        // exempt, it waits for the user). It throws then, so the call ends as stopped and does
        // not go on to ask about a plan nobody made.
        signal: currentCallSignal(),
      });
      if (plan && plan.steps.length > 0) {
        // Carry the planner's declared tier + tools through — this mapping used
        // to drop `model`, so planDAG's per-step tier choice (its prompt REQUIRES
        // one) never reached the pipeline and every auto-planned step ran on the
        // undeclared default.
        phases = plan.steps.map(s => ({
          name: s.id,
          steps: [s.task],
          model: s.model,
          tools: s.tools,
          depends_on: s.input_from?.length ? s.input_from : undefined,
        }));
        hasPhases = true;
      }
    }

    const userPhaseNames = phases.filter(p => p.assignee === 'user').map(p => p.name);
    const historicalAvg = agent.toolContext.runHistory?.getAvgStepCostByModelTier(30);

    // Pre-compute cost estimate for phased plans
    let estimatedCostUsd: number | undefined;
    if (hasPhases) {
      const previewSteps = phasesToPipelineSteps(phases);
      if (previewSteps.length > 0) {
        estimatedCostUsd = estimatePipelineCost(previewSteps, historicalAvg).totalCostUsd;
      }
    }

    /**
     * Finalize an approved phased plan (D4 — decoupled). `plan_task` NEVER
     * executes: the phases are already converted to a stored `PlannedPipeline`
     * by `convertToPipeline`; this just shapes the return JSON. The agent
     * follows up with `run_workflow(workflow_id)` to actually run it.
     *
     * `includeEstimatedCost` is true only for the non-interactive path to
     * preserve the existing return-JSON contract.
     */
    const finalizeApprovedPlan = (
      converted: { id: string; durable: boolean },
      includeEstimatedCost: boolean,
    ): string => {
      const workflowId = converted.id;
      const planned = workflowId ? getPipeline(workflowId, undefined, agent.principal) : undefined;
      const userSteps = userPhaseNames.length > 0 ? userPhaseNames : undefined;

      return JSON.stringify({
        approved: true,
        workflow_id: workflowId || undefined,
        steps: planned?.steps.map(s => ({ id: s.id, task: s.task })),
        user_steps: userSteps,
        ...(includeEstimatedCost ? { estimated_cost_usd: estimatedCostUsd } : {}),
        // Without a run history only this process holds the workflow: say so rather than let the
        // id read as saved.
        ...(workflowId && !converted.durable ? { saved: false, note: 'This workflow is held in memory for this session only and is not saved: it can be dropped when more plans are made, and it is gone after a restart.' } : {}),
      });
    };

    // Auto-approve in non-interactive context
    if (!agent.promptUser) {
      if (hasPhases) {
        return finalizeApprovedPlan(convertToPipeline(input.summary, phases, agent, historicalAvg), true);
      }
      return JSON.stringify({ approved: true });
    }

    const presentation = formatPresentation(input, estimatedCostUsd, agent.dialogLanguage ?? 'en');
    const answer = await agent.promptUser(presentation, consentOptions('plan'), consentMeta('plan'));
    // Only the `proceed` key runs the plan. Text typed instead is the change the person asks for,
    // passed on as such; no word in it — "yes", "ja", the label — approves anything.
    const consent = decideConsent('plan', answer);

    if (consent === 'proceed') {
      if (hasPhases) {
        return finalizeApprovedPlan(convertToPipeline(input.summary, phases, agent, historicalAvg), false);
      }
      return JSON.stringify({ approved: true });
    }
    if (consent === 'cancel') {
      return JSON.stringify({ approved: false, feedback: 'User canceled the plan.' });
    }
    if (consent === 'dismissed') return JSON.stringify({ approved: false, feedback: PLAN_NOT_ANSWERED });
    const feedback = consent === 'adjust'
      ? 'User wants adjustments. Ask what to change.'
      : `The plan was not approved. Instead of answering with a button, the user wrote: ${answer}`;
    return JSON.stringify({ approved: false, feedback });
  },
};
