import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { validateGraph } from './graph.js';
import type { Manifest } from '../types/orchestration.js';
import type { InlinePipelineStep, PipelineMode, PlannedPipeline } from '../types/index.js';
import { findAutonomousViolations } from './human-in-the-loop.js';
import { INLINE_CORE_TOOLS, INLINE_NAMED_ONLY_TOOLS } from './runtime-adapter.js';
import { templateRefIssue } from './template-refs.js';

/**
 * Default policy ceiling on workflow steps. The run-path enforcement points in
 * `pipeline.ts` read this via {@link maxStepsFor}, which lets a config override
 * (`max_workflow_steps`) raise it for a tenant that runs large bulk workflows
 * (e.g. a 2000-contact triage needing >20 batch steps).
 *
 * Lives here (the lower-level validation module) so the manifest schema and the
 * imperative checks in `pipeline.ts` share one constant without an import cycle.
 */
export const MAX_STEPS = 20;

/**
 * Absolute schema-level sanity ceiling. The `.max()` on the manifest schema
 * guards against pathological/accidental manifests (a generated workflow with
 * thousands of steps) regardless of config. The *policy* cap (config-overridable,
 * default {@link MAX_STEPS}) is enforced imperatively where a run sees the
 * resolved config: in `pipeline.ts` for a workflow's own list, and in `runner.ts`
 * for each nested pipeline list.
 */
export const ABSOLUTE_MAX_STEPS = 1000;

/**
 * Resolve the per-run step cap from config, defaulting to {@link MAX_STEPS}.
 * Structural on the config so this low-level module need not depend on the full
 * LynoxUserConfig type. Used by the run-path enforcement in `pipeline.ts`.
 */
export function maxStepsFor(config?: { max_workflow_steps?: number | undefined } | undefined): number {
  const requested = config?.max_workflow_steps;
  // Graceful: a malformed value (0, negative, NaN, non-finite) falls back to the
  // default rather than rejecting every workflow (0) or silently disabling the
  // cap (NaN -> comparisons always false). Clamped to the absolute ceiling.
  if (requested === undefined || !Number.isFinite(requested) || requested < 1) {
    return MAX_STEPS;
  }
  return Math.min(Math.trunc(requested), ABSOLUTE_MAX_STEPS);
}

/**
 * Normalize a `WorkflowLimits.maxParallelSteps` request into either a positive
 * integer bound or `undefined` (= unbounded).
 *
 * ABSENT means unbounded: that is the documented v1.1 phase behaviour, and the
 * limit-less parallel test pins it. A value that IS present, however, is a
 * request for a bound — so a malformed one (0, negative, NaN, Infinity, a
 * fraction below 1) must never resolve to "no bound at all". That is the
 * fail-open shape {@link maxStepsFor} already avoids one screen above, and it
 * is worth avoiding twice: a limiter that silently disables itself on a bad
 * value is more dangerous than no limiter, because callers believe it is there.
 *
 * Malformed input therefore falls back to `fallback`, which each call site
 * picks for its own layer: the resolvers pass the default width, the executor
 * passes `1` (the tightest bound — a caller who asked for a limit and supplied
 * nonsense gets the safe direction, never full fan-out).
 *
 * `Infinity` is NOT malformed. It is the idiomatic JS way to say "no limit",
 * and the pre-clamp executor honoured it exactly (`Math.min(Infinity, N)` = N =
 * full fan-out). Folding it into the malformed branch would hand the caller who
 * asked MOST explicitly for no bound the TIGHTEST one — the safe-direction rule
 * pointing exactly backwards. `-Infinity` is nonsense, not a sentinel, and
 * still takes the fallback.
 */
export function parallelStepCapFor(
  requested: number | undefined,
  fallback: number,
): number | undefined {
  if (requested === undefined) return undefined;
  if (requested === Infinity) return undefined;
  if (!Number.isFinite(requested) || requested < 1) return fallback;
  return Math.trunc(requested);
}

const ConditionOperators = ['lt', 'gt', 'eq', 'neq', 'gte', 'lte', 'exists', 'not_exists', 'contains'] as const;

const ManifestConditionSchema = z.object({
  path: z.string().min(1),
  operator: z.enum(ConditionOperators),
  value: z.unknown().optional(),
});

/** Why a manifest step carrying `pre_approve` is refused. */
export const PRE_APPROVE_REMOVED =
  'pre_approve is no longer supported, and a manifest cannot pre-approve tool calls. '
  + 'Remove the field. A call the guard warns about is asked about when someone is watching, '
  + 'and refused in an unattended run.';

const ManifestStepSchema = z.object({
  id: z.string().min(1),
  agent: z.string().min(1),
  runtime: z.enum(['agent', 'mock', 'inline', 'pipeline']),
  task: z.string().optional(),
  model: z.string().optional(),
  // Declared tool set (F2/D2) — schema'd so validation preserves it; zod
  // strips unknown keys, and loadManifestFile USES the validated result.
  tools: z.array(z.string()).optional(),
  // Deterministic-replay pair — schema'd so validation preserves (not strips)
  // the literal captured call carried on a promoted step.
  tool: z.string().optional(),
  input_template: z.record(z.string(), z.unknown()).optional(),
  input_from: z.array(z.string()).optional(),
  conditions: z.array(ManifestConditionSchema).optional(),
  timeout_ms: z.number().positive().optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  tool_gates: z.array(z.string()).optional(),
  // Refused rather than stripped: dropping it silently would run a manifest that relied on it
  // with every warned call asked about or refused, and nothing would say why.
  pre_approve: z.undefined({ error: PRE_APPROVE_REMOVED }).optional(),
  pipeline: z.union([z.string(), z.array(z.object({
    id: z.string().min(1),
    task: z.string().min(1),
    model: z.string().optional(),
    tools: z.array(z.string()).optional(),
    input_from: z.array(z.string()).optional(),
    conditions: z.array(ManifestConditionSchema).optional(),
    timeout_ms: z.number().positive().optional(),
  }))]).optional(),
});

const ManifestSchema_1_0 = z.object({
  manifest_version: z.literal('1.0'),
  name: z.string().min(1),
  triggered_by: z.string(),
  context: z.record(z.string(), z.unknown()).default({}),
  agents: z.array(ManifestStepSchema).min(1).max(ABSOLUTE_MAX_STEPS),
  gate_points: z.array(z.string()).default([]),
  on_failure: z.enum(['stop', 'continue', 'notify']).default('stop'),
});

const ManifestSchema_1_1 = z.object({
  manifest_version: z.literal('1.1'),
  name: z.string().min(1),
  triggered_by: z.string(),
  context: z.record(z.string(), z.unknown()).default({}),
  agents: z.array(ManifestStepSchema).min(1).max(ABSOLUTE_MAX_STEPS),
  gate_points: z.array(z.string()).default([]),
  on_failure: z.enum(['stop', 'continue', 'notify']).default('stop'),
  execution: z.enum(['sequential', 'parallel']).default('parallel'),
});

const ManifestSchema = z.discriminatedUnion('manifest_version', [
  ManifestSchema_1_0,
  ManifestSchema_1_1,
]);

export function validateManifest(raw: unknown): Manifest {
  const result = ManifestSchema.safeParse(raw);
  if (!result.success) {
    const msg = result.error.issues.map(e => `${e.path.map(String).join('.')}: ${e.message}`).join('; ');
    throw new Error(`Invalid manifest: ${msg}`);
  }
  const manifest = result.data as Manifest;

  // Inline runtime requires task field
  for (const step of manifest.agents) {
    if (step.runtime === 'inline' && !step.task) {
      throw new Error(`Invalid manifest: agents.${step.id}: "task" is required when runtime is "inline"`);
    }
    if (step.runtime === 'pipeline' && !step.pipeline) {
      throw new Error(`Invalid manifest: agents.${step.id}: "pipeline" is required when runtime is "pipeline"`);
    }
    // F2/D2: a typo'd declared tool on an inline step must fail HERE, not
    // degrade to a silent "Tool not available" at dispatch — this is the gate
    // for YAML manifests and raw run_workflow steps, the same one
    // assertPlannedPipelineIsValid applies to stored plans.
    if (step.runtime === 'inline') {
      const issue = declaredToolIssue(step);
      if (issue) throw new Error(`Invalid manifest: ${issue}`);
    }
    if (step.runtime === 'pipeline' && Array.isArray(step.pipeline)) {
      for (const nested of step.pipeline) {
        const issue = declaredToolIssue(nested);
        if (issue) throw new Error(`Invalid manifest: ${issue}`);
      }
    }
  }

  // v1.1: validate dependency graph
  if (manifest.manifest_version === '1.1') {
    validateGraph(manifest.agents);
  }

  // A `{{<id>.result}}` no run resolves would stay as raw text in the step's task: refused before the
  // run, against the context this run brings (`template-refs.ts`).
  const refIssue = templateRefIssue(manifest.agents, manifest.context);
  if (refIssue) throw new Error(`Invalid manifest: ${refIssue}`);

  return manifest;
}

export function loadManifestFile(filePath: string): Manifest {
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
  return validateManifest(raw);
}

/**
 * Error thrown when a pipeline marked autonomous references human-in-the-loop
 * tools. Carries the per-step issues so the caller can surface a precise
 * error message in API responses / save dialogs.
 */
export class AutonomousPipelineViolation extends Error {
  constructor(public readonly issues: ReadonlyArray<{ stepId: string; tool: string; message: string }>) {
    super(
      issues.length === 1
        ? issues[0]!.message
        : `Pipeline marked autonomous but ${issues.length} steps reference human-in-the-loop tools:\n` +
          issues.map(i => `  - ${i.message}`).join('\n'),
    );
    this.name = 'AutonomousPipelineViolation';
  }
}

/**
 * Save-time gate: throw AutonomousPipelineViolation if `mode === 'autonomous'`
 * and any step references ask_user / ask_secret / ask_human. Interactive
 * pipelines are unrestricted.
 *
 * Called by plan_task, save_workflow and the future Workflows editor save
 * endpoint. Not at scheduling time: whether a schedule may run a workflow is
 * `isSchedulableWorkflow` (human-in-the-loop.ts), asked by every planning
 * surface and again by the worker when the schedule fires.
 */
export function assertPipelineModeIsValid(steps: InlinePipelineStep[], mode: PipelineMode, locked = false): void {
  if (mode === 'interactive') return;
  const issues = findAutonomousViolations(steps, locked);
  if (issues.length > 0) throw new AutonomousPipelineViolation(issues);
}

/**
 * A tool name as a save refusal may quote it: a name of ASCII letters, digits, `_` and `-` (at most
 * 64, as a provider takes it). Any other is counted, never quoted: a stored step's declared tools
 * are text, and one written before this check may hold a sentence a prior turn brought in.
 */
const TOOL_NAME_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

function unknownToolsInWords(unknown: readonly string[]): string {
  const shown = unknown.filter((n) => TOOL_NAME_SHAPE.test(n));
  const hidden = unknown.length - shown.length;
  if (hidden === 0) return `unknown tool(s): ${shown.join(', ')}`;
  if (shown.length === 0) {
    return hidden === 1 ? '1 unknown tool (lynox does not show its name)' : `${String(hidden)} unknown tools (lynox does not show their names)`;
  }
  return `${String(unknown.length)} unknown tools: ${shown.join(', ')}, and ${String(hidden)} whose name${hidden === 1 ? '' : 's'} lynox does not show`;
}

/**
 * Save-time gate (F2/D2): a declared tool name that is not in the inline pool
 * is a generator bug — fail LOUD at save, not silently at dispatch ("Tool not
 * available" mid-run is how four unexplainable approval dialogs reached a
 * customer). Steps that declare nothing pass (legacy manifests keep working
 * and get the bash-less default pool at run time). An empty declared array is
 * valid — it means "no tools". A captured replay step's `tool` is deliberately
 * NOT pool-checked here: captured workflows legitimately carry non-pool tools,
 * and the runtime already degrades an ungranted replay to the prose task (the
 * allowlist stays the boundary — see the replay gate in runtime-adapter). What
 * IS rejected is a declaration that contradicts its own replay tool: both
 * fields present but `tool` outside `tools` is a generator bug, new data only.
 * The one exception to "not checked": a named-only tool as the replay tool is
 * refused whether or not the step declares tools, as it is at run time.
 */
function declaredToolIssue(step: { id: string; tools?: string[] | undefined; tool?: string | undefined }): string | undefined {
  if (step.tool !== undefined && INLINE_NAMED_ONLY_TOOLS.has(step.tool)) {
    return `Step "${step.id}" replays "${step.tool}", which a step may call but not replay. ` +
      `Drop \`tool\` and \`input_template\` from this step and name "${step.tool}" in its tools.`;
  }
  if (!step.tools) return undefined;
  const unknown = step.tools.filter(name => !INLINE_CORE_TOOLS.has(name) && !INLINE_NAMED_ONLY_TOOLS.has(name));
  if (unknown.length > 0) {
    return `Step "${step.id}" declares ${unknownToolsInWords(unknown)}. ` +
      `Declarable tools: ${[...INLINE_CORE_TOOLS, ...INLINE_NAMED_ONLY_TOOLS].join(', ')}.`;
  }
  if (step.tool !== undefined && !step.tools.includes(step.tool)) {
    // The declared tools are all known names here; the replayed one is the step's own text.
    const declared = step.tools.join(', ') || 'none';
    return TOOL_NAME_SHAPE.test(step.tool)
      ? `Step "${step.id}" replays tool "${step.tool}" but its declared tools (${declared}) exclude it.`
      : `Step "${step.id}" replays a tool (lynox does not show its name) that its declared tools (${declared}) do not include.`;
  }
  return undefined;
}

export function assertDeclaredToolsAreValid(steps: InlinePipelineStep[]): void {
  for (const step of steps) {
    const issue = declaredToolIssue(step);
    if (issue) throw new Error(issue);
  }
}

/**
 * Convenience overload that takes a stored PlannedPipeline. `locked`: the save runs in a locked
 * turn (`turnIsLocked`), which reads its own text for a step on `ask_secret`.
 */
export function assertPlannedPipelineIsValid(planned: PlannedPipeline, locked = false): void {
  assertPipelineModeIsValid(planned.steps, planned.mode, locked);
  assertDeclaredToolsAreValid(planned.steps);
}
