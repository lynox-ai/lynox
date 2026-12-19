import type { ToolEntry, InlinePipelineStep, PlannedPipeline } from '../../types/index.js';
import { applyModifications, quotedId, type StepModification } from '../../orchestrator/workflow-edit.js';
import { WORKFLOW_WORDS_NOT_SHARED_REFUSAL, workflowHiddenFromReader } from '../../core/plan-chat-words.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { isReservedStepId, isStepIdShape, OUTSIDE_SHAPE, reservedStepIdsInWords, runStepIds, STEP_ID_MAX } from '../../orchestrator/step-id.js';
import { getPipeline, forgetPipeline, buildManifest } from './pipeline.js';
import { inferPipelineMode, isSchedulableWorkflow } from '../../orchestrator/human-in-the-loop.js';
import { MAX_STEPS, validateManifest } from '../../orchestrator/validate.js';
import { validateContractAgainstSteps } from '../../orchestrator/contract-validation.js';
import { getErrorMessage } from '../../core/utils.js';
import { findHiddenChar, findHiddenInName } from '../../core/hidden-text.js';
import { ifReturned, withInstanceWrite } from '../../core/instance-trail.js';
import { madeFromChatOf, noteWorkflowWordsRead, sourceChatsOf, WORKFLOW_WORDS_UNNOTED } from './private-thread.js';
import { heldTakenIn, instructionTakenIn } from './taken-in.js';

interface UpdateWorkflowInput {
  workflow_id?: string | undefined;
  modifications?: StepModification[] | undefined;
  goal?: string | undefined;
  confirm?: boolean | undefined;
}

/**
 * `update_workflow_steps` (Slice C, §4.6) — the real backend write-path for
 * editing a SAVED workflow's steps. The agent uses this when the user opens an
 * "💬 Bearbeiten" chat and asks for a change ("add a step that emails the
 * summary", "drop step 3"); there is no bespoke step-editor form. It applies the
 * edits to a deep copy, re-validates (step count, unique ids, capability
 * contract), re-infers the interaction mode, persists, and evicts the cache.
 *
 * Marked `destructive: data` so it WARNS in a live chat (the user is editing a
 * persistent playbook) and is BLOCKED autonomously — a headless workflow run can
 * never rewrite itself or another saved workflow.
 *
 * The destructive-edit guard (U5): if the workflow is currently scheduled,
 * editing changes its next run, so the tool refuses without `confirm:true` and
 * the agent surfaces that to the user. A contract-governed edit additionally
 * resets the first-run-confirm (the human consented to the OLD steps).
 */
export const updateWorkflowTool: ToolEntry<UpdateWorkflowInput> = {
  undo: 'restorable',
  secretRefs: 'verbatim',
  definition: {
    name: 'update_workflow_steps',
    description:
      'Edit + save a stored workflow\'s steps. Re-validates and re-infers whether it can still run ' +
      'unattended. Scheduled workflow → needs confirm:true.',
    input_schema: {
      type: 'object' as const,
      properties: {
        workflow_id: { type: 'string', description: 'Saved workflow id.' },
        modifications: {
          type: 'array',
          description: 'Ordered step edits.',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['remove', 'update_task', 'add_step', 'rename_step', 'set_input_from'] },
              step_id: { type: 'string', description: 'Target step id or "#2" (position); new id for add_step.' },
              value: { type: 'string', description: 'New task text, or new id for rename_step.' },
              input_from: { type: 'array', items: { type: 'string' }, description: 'Step ids it reads (add_step; set_input_from replaces the list).' },
              after: { type: 'string', description: 'add_step: insert after this step id (default: append).' },
            },
            required: ['action', 'step_id'],
          },
        },
        goal: { type: 'string' },
        confirm: { type: 'boolean', description: 'Proceed when the workflow is scheduled.' },
      },
      required: ['workflow_id'],
    },
  },
  destructive: { mode: 'data' },
  handler: async (input: UpdateWorkflowInput, agent): Promise<string> => {
    const runHistory = agent.toolContext.runHistory;
    if (!runHistory) {
      return 'Error: Run history is not available — editing a saved workflow requires persistence.';
    }
    if (!input.workflow_id) return 'Error: workflow_id is required.';
    const modifications = input.modifications ?? [];
    if (modifications.length === 0 && input.goal === undefined) {
      return 'Error: At least one modification, or a new goal, is required.';
    }
    if (input.goal !== undefined && (typeof input.goal !== 'string' || input.goal.trim() === '')) return 'Error: "goal" must be non-empty text.';

    const planned = getPipeline(input.workflow_id, runHistory, agent.principal);
    if (!planned) {
      return `Error: Workflow "${input.workflow_id}" not found.`;
    }
    // A person with access does not change a workflow written in a chat they may not read: what this
    // call returns quotes its name, step ids and tasks (`workflowHiddenFromReader`). Before anything.
    if (workflowHiddenFromReader(agent.principal ?? OWNER_PRINCIPAL, { history: runHistory, containment: agent.toolContext.containment ?? null, threads: agent.toolContext.threadStore }, planned.id)) {
      return `Error: ${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`;
    }
    // What the chat had read before this call (or, when it is 'none', the mark held beside a
    // workflow only this process holds). The save below records this, not the mark the next line
    // sets from the workflow's own row: a workflow saved before the mark existed would otherwise be
    // marked by its first edit, and its runs would change with it.
    const takenIn = instructionTakenIn(agent, planned);
    // What this call returns quotes the stored workflow (its name, step ids and tasks). Whether that
    // is foreign depends on the workflow: one whose stored text may have come from outside marks
    // the chat now, before anything of it is returned. That includes refusals that quote nothing
    // of it, which errs on the safe side. One only this process holds is foreign when the chat
    // that planned it had read something.
    if (heldTakenIn(planned) !== undefined || runHistory.workflowReadsForeign(planned.id)) agent.noteUntrustedData?.();
    // Only SAVED workflows (templates) are editable. A one-shot plan_task
    // pipeline is a transient run, not a reusable playbook.
    if (planned.template !== true) {
      return `Error: "${planned.id}" is a one-shot run, not a saved workflow, so it cannot be edited. Save it as a workflow first.`;
    }

    // Destructive-edit guard (U5): editing a scheduled workflow changes what its
    // next run does — require explicit confirmation the agent relays to the user.
    const activeTriggers = runHistory.getTriggersByPipelineId(planned.id);
    if (activeTriggers.length > 0 && input.confirm !== true) {
      const cronCount = activeTriggers.filter(t => t.schedule_cron).length;
      const confirmResetNote = planned.confirmedAt
        ? ' The edit also resets its first-run-confirm — the schedule pauses until it is re-confirmed.'
        : '';
      return (
        `⚠️ This workflow is scheduled (${activeTriggers.length} active task${activeTriggers.length === 1 ? '' : 's'}` +
        `${cronCount > 0 ? `, ${cronCount} on a cron` : ''}) — editing its steps changes what the next run does. ` +
        `Confirm with the user, then call update_workflow_steps again with "confirm": true.${confirmResetNote}`
      );
    }
    // From here on what this call returns can quote the workflow (step ids in a refused edit, the
    // change itself), so within the run of a plan its chats go with what the run writes after this
    // (`sourceChatsOf`). The two refusals above quote its id and say
    // a state of it (not saved; scheduled, how often, whether it was confirmed), never its words, so
    // they note nothing.
    try { noteWorkflowWordsRead(agent, planned.id); } catch { return WORKFLOW_WORDS_UNNOTED; }

    // Apply edits to a deep copy — discarded on any validation error below. The
    // copy clones each step's `input_from` array too (not just the step object),
    // so applyModifications can never mutate an array that aliases the cached
    // `planned` (which would corrupt the in-memory pipelineStore even on abort).
    const steps: InlinePipelineStep[] = planned.steps.map(s => ({
      ...s,
      ...(s.input_from ? { input_from: [...s.input_from] } : {}),
    }));
    const notes: string[] = [];
    const modErr = applyModifications(steps, modifications, notes);
    if (modErr) return modErr;

    if (steps.length === 0) {
      return 'Error: The edit would remove every step. A workflow needs at least one step.';
    }
    if (steps.length > MAX_STEPS) {
      return `Error: The edit exceeds the maximum of ${MAX_STEPS} steps (got ${steps.length}).`;
    }
    // Re-infer the interaction mode: adding an ask_user step flips an autonomous
    // (cron-eligible) workflow to interactive, which can no longer run headless.
    // Text stored before the save refused characters that render as nothing: the save below would
    // refuse it again, so name the way out for each place instead of the save's general sentence.
    // What this tool cannot change comes first; the rest goes in one answer, so one call fixes all.
    if (findHiddenChar(planned.name) !== null) {
      return 'Error: The workflow\'s name was saved with a character that does not show, which a save now refuses. Nothing was saved. Ask the user to rename the workflow in the library, then edit it again.';
    }
    if (findHiddenChar((planned as { parameters?: unknown }).parameters) !== null) {
      return 'Error: One of the workflow\'s parameters was saved with a character that does not show, which a save now refuses. Nothing was saved, and this tool cannot change parameters: tell the user the workflow has to be saved anew.';
    }
    if (input.goal !== undefined && findHiddenChar(input.goal) !== null) {
      return 'Error: The new goal contains a character that renders as nothing. Nothing was saved. Type the goal again in your own words.';
    }
    const goal = input.goal ?? planned.goal;
    const fixes: string[] = [];
    const named = new Set<number>();
    let outsideShape = false;
    let reservedId = false;
    const shapeFix = new Map<number, string>();
    let hiddenText = false;
    steps.forEach((s, i) => {
      // An id with a character that does not show is outside the shape too: named by its position alone.
      if (findHiddenInName(s.id, 'id') !== null) { named.add(i); hiddenText = true; fixes.push(`rename_step for step #${i + 1} ${OUTSIDE_SHAPE}: step_id "#${i + 1}", value a new id of 1 to ${STEP_ID_MAX} characters (a-z, 0-9, _ or -), for example fetch_orders; the steps that read it follow`); }
      // An id stored before step ids had a shape (`step-id.ts`): named by its position, never its text.
      else if (!isStepIdShape(s.id)) { named.add(i); outsideShape = true; shapeFix.set(i, `rename_step for step #${i + 1} ${OUTSIDE_SHAPE}: step_id "#${i + 1}", value a new id of 1 to ${STEP_ID_MAX} characters (a-z, 0-9, _ or -), for example fetch_orders; the steps that read it follow`); fixes.push(shapeFix.get(i)!); }
      // An id a run already uses for something else (`RESERVED_STEP_IDS`), stored before a save refused it:
      // no run starts while it is there (`runManifest`), so the rename is the way out.
      else if (isReservedStepId(s.id)) { named.add(i); reservedId = true; shapeFix.set(i, `rename_step for step #${i + 1} (a reserved id): step_id "#${i + 1}", value a new id of 1 to ${STEP_ID_MAX} characters (a-z, 0-9, _ or -), other than ${reservedStepIdsInWords()}, for example fetch_orders; the steps that read it follow`); fixes.push(shapeFix.get(i)!); }
      if (findHiddenChar(s.task) !== null) { named.add(i); hiddenText = true; fixes.push(`update_task for step #${i + 1}: step_id "#${i + 1}", value its task typed again in your own words`); }
    });
    // A step stored with the id `#<n>` is what `#<n>` names (`stepIndex`): each one that takes a
    // position named above is renamed first, once, so that the position means the step again.
    const clears = [...named].flatMap((i) => {
      const j = steps.findIndex((s, k) => k !== i && s.id === `#${i + 1}`);
      return j === -1 ? [] : [`first, rename_step for step #${j + 1}, stored with the id "#${i + 1}": step_id "#${i + 1}", value a new id you type`];
    });
    // A step renamed first above is not named a second time for its shape.
    for (const [i, fix] of shapeFix) {
      if (clears.some(c => c.startsWith(`first, rename_step for step #${i + 1},`))) fixes.splice(fixes.indexOf(fix), 1);
    }
    fixes.unshift(...clears);
    if (findHiddenChar(goal) !== null) { hiddenText = true; fixes.push('a new "goal", written in your own words'); }
    if (fixes.length > 0) {
      const why = [
        ...(hiddenText ? ['text saved with a character that does not show'] : []),
        ...(outsideShape ? [`a step id saved before step ids were limited to 1 to ${String(STEP_ID_MAX)} characters (lowercase a-z, digits 0-9, _ or -)`] : []),
        ...(reservedId ? ['a step id a run already uses for something else ("params", "__proto__" or "constructor")'] : []),
      ].join(', and ');
      return `Error: This workflow holds ${why}, which a save now refuses. Nothing was saved. Call again with this call's modifications and, after them:\n${fixes.map(f => `- ${f}`).join('\n')}`;
    }

    const seen = new Set<string>();
    for (const s of steps) {
      // An id the edit kept may be stored text from before the save refused hidden characters.
      if (seen.has(s.id)) return `Error: Duplicate step id ${quotedId(s.id)} after the edit.`;
      seen.add(s.id);
    }

    // After the stored text above: these refusals quote ids, so every id here is in the shape.
    // Graph parity with every RUN path: validate the edited steps as a manifest
    // (zod shape + dependency-graph check — no dangling input_from, no cycle)
    // BEFORE persisting, so a structurally broken edit is rejected here at save
    // rather than deferred to a failed cron run. The run-volatile path validates
    // the same way (executePipelineById → buildManifest → validateManifest).
    // Every id is in the shape here, but a stored `input_from` entry outside it that names no step
    // is not: the check sees it as `unknown-step-<j>`, so its refusal does not quote it.
    try {
      validateManifest(buildManifest(planned.name, runStepIds(steps), planned.on_failure ?? 'stop'));
    } catch (err: unknown) {
      return `Error: The edit produces an invalid workflow: ${getErrorMessage(err)}`;
    }

    const newMode = inferPipelineMode(steps);
    const updated: PlannedPipeline = { ...planned, goal, steps, mode: newMode };

    // Re-validate the capability contract against the edited steps: an edit that
    // routes a new {{params.x}} the contract doesn't constrain into a tool call
    // reopens the S1 re-target vector → reject before persisting.
    const contractErr = validateContractAgainstSteps(updated);
    if (contractErr) return contractErr;

    // Any step edit invalidates the human's first-run consent (given against the
    // OLD steps), so clear `confirmedAt` whenever it was set. The load-bearing
    // enforcement is the AUTONOMOUS/scheduled worker-loop gate (`worker-loop.ts`
    // refuses to fire a workflow whose `confirmedAt` is unset); the interactive
    // `run_workflow` path is NOT confirmedAt-gated — it runs with a live approver
    // and prompts per dangerous action. Clearing here forces re-confirmation before
    // the next scheduled run. A no-op for an unconfirmed workflow.
    const wasConfirmed = planned.confirmedAt !== undefined;
    if (wasConfirmed) {
      updated.confirmedAt = undefined;
    }
    // The grant rests on the same confirm, so it cannot outlive it. A minted
    // contract describes the steps it was derived from; once those change it
    // describes nothing, and a grant with no confirm behind it is exactly the
    // pair this codebase must not hold. It fails CLOSED either way — a pinned
    // grant can never be broader than what it pinned, so a stale one denies the
    // edited step's write — but "denies for the wrong reason" is still a state
    // nobody should have to reason about.
    if (updated.capabilityContract !== undefined) {
      updated.capabilityContract = undefined;
    }
    // Its stamp goes with it. A stale stamp would fail its checksum anyway; dropping it
    // keeps "is there an accepted grant?" answerable without recomputing anything.
    if (updated.reviewedGrant !== undefined) {
      updated.reviewedGrant = undefined;
    }

    // Persist (INSERT OR REPLACE, same id) — insertPlannedPipeline re-runs the
    // fail-closed contract validation at the chokepoint as a backstop — then
    // evict the in-memory cache so the next getPipeline re-reads the edited row.
    try {
      const workflowId = planned.id;
      withInstanceWrite(agent, { site: 'update_workflow_steps#change', kind: 'change', store: 'workflows', target: () => [['workflow', workflowId]], main: ['pipeline'] }, (w) => {
        // The chat the steps are rewritten in wrote its words too (`content-chats.ts`).
        w.run('pipeline', () => runHistory.insertPlannedPipeline(updated, agent.principal, undefined, sourceChatsOf(agent), takenIn, madeFromChatOf(agent)), ifReturned);
      });
    } catch (err: unknown) {
      return `Error: Could not save the edited workflow: ${getErrorMessage(err)}`;
    }
    forgetPipeline(planned.id);

    // What a schedule can still do with it (PRD 3b-2 §4.3): a workflow whose only question tool
    // is ask_user still runs on one, and asks its owner; any other interactive one cannot.
    // Read off the schedulability, not only the mode: an interactive workflow that gains an
    // ask_secret step stays interactive, and loses its schedule all the same.
    const nowSchedulable = isSchedulableWorkflow({ mode: newMode, steps });
    const lostSchedule = ' ⚠️ It may now ask for more than an answer (ask_secret / ask_human) and can no longer run on a cron/schedule.';
    const scheduleNote = nowSchedulable
      ? ' It asks its owner through ask_user, so a schedule still runs it and waits for the answers.'
      : lostSchedule;
    const modeNote = newMode !== planned.mode
      ? ` Mode changed ${planned.mode} → ${newMode}.${newMode === 'interactive' ? scheduleNote : ''}`
      : (isSchedulableWorkflow(planned) && !nowSchedulable ? lostSchedule : '');
    // No re-confirm advice for a workflow no schedule can run: confirming would not help it.
    const confirmNote = wasConfirmed && nowSchedulable
      ? ' Its first-run-confirm was reset — re-confirm before the next scheduled run.'
      : '';
    const stepList = steps.map((s, i) => `${i + 1}. ${s.id}: ${s.task}`).join('\n');
    const goalNote = input.goal !== undefined ? ' Its goal was replaced.' : '';
    return `✓ Updated workflow "${planned.name}" (${steps.length} step${steps.length === 1 ? '' : 's'}).${goalNote}${modeNote}${confirmNote}${notes.length > 0 ? `\n${notes.join('\n')}` : ''}\n\n${stepList}`;
  },
};
