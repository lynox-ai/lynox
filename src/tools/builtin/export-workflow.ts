import type { ToolEntry } from '../../types/index.js';
import { getPipeline } from './pipeline.js';
import { WORKFLOW_WORDS_NOT_SHARED_REFUSAL, workflowHiddenFromReader } from '../../core/plan-chat-words.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { noteWorkflowWordsRead, WORKFLOW_WORDS_UNNOTED } from './private-thread.js';
import { toPortableWorkflow, buildFence, LYNOX_WORKFLOW_INFO_STRING } from '../../core/workflow-portable.js';
import { getErrorMessage } from '../../core/utils.js';
import { escapeHiddenInJson, stripHidden } from '../../core/hidden-text.js';

// The share-format constants (info-string + dynamic fence builder) live in core
// alongside the envelope + import validator so producer and parser can never drift.

interface ExportWorkflowInput {
  workflow_id?: string | undefined;
}

/**
 * `export_workflow` (Move 1, PRD §4) — turn a SAVED workflow into a portable,
 * copy-pasteable share block. Reads the stored definition, strips tenant-local
 * runtime + consent state via {@link toPortableWorkflow}, and returns a fenced
 * ```lynox-workflow``` block the user can paste into another lynox instance
 * (which re-mints the id, re-binds hosts/secrets, and re-consents on import).
 *
 * There is NO bespoke export/share UI — sharing is a chat capability (the agent
 * has the workflow loaded as context and emits the block). The block is the
 * artifact; the user copies it.
 *
 * Attack-surface note (S8): this is an always-on agent tool, but a low-surface
 * one — it reads the caller's OWN saved workflow and emits a block into the
 * caller's OWN chat. It performs no network egress, is not destructive, and (via
 * `toPortableWorkflow`) never resolves a `secret:NAME` ref to its value, so a
 * prompt-injected call can at worst surface a definition the tenant already owns,
 * with secrets as refs. Hence no consent gate (read-only own-data).
 */
export const exportWorkflowTool: ToolEntry<ExportWorkflowInput> = {
  definition: {
    name: 'export_workflow',
    description:
      'Export a saved workflow as a portable share block. Returns a ```lynox-workflow``` ' +
      'block the user can copy and import into another lynox instance. API connections and ' +
      'secrets travel as references (never values) and are re-bound on import.',
    input_schema: {
      type: 'object' as const,
      properties: {
        workflow_id: { type: 'string', description: 'Saved workflow id to export.' },
      },
      required: ['workflow_id'],
    },
  },
  handler: async (input: ExportWorkflowInput, agent): Promise<string> => {
    const runHistory = agent.toolContext.runHistory;
    if (!runHistory) {
      return 'Error: Run history is not available — exporting a saved workflow requires persistence.';
    }
    if (!input.workflow_id) return 'Error: workflow_id is required.';

    const planned = getPipeline(input.workflow_id, runHistory, agent.principal);
    if (!planned) {
      return `Error: Workflow "${input.workflow_id}" not found.`;
    }
    // A person with access does not export a workflow written in a chat they may not read: the
    // export is its words (`workflowHiddenFromReader`). Before anything of it is returned.
    if (workflowHiddenFromReader(agent.principal ?? OWNER_PRINCIPAL, { history: runHistory, containment: agent.toolContext.containment ?? null, threads: agent.toolContext.threadStore }, planned.id)) {
      return `Error: ${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`;
    }
    // Only SAVED workflows (templates) are shareable. A one-shot plan_task
    // pipeline is a transient run, not a reusable playbook worth porting.
    if (planned.template !== true) {
      return `Error: "${planned.id}" is a one-shot run, not a saved workflow, so it cannot be exported. Save it as a workflow first.`;
    }
    // Within the run of a plan, what the run writes from this export carries the chats that hide it.
    // Noted once nothing but the export can follow: the refusal above quotes the id and says it
    // is not saved, never its words, so a refused call leaves what the run writes after it as
    // readable as before.
    try { noteWorkflowWordsRead(agent, planned.id); } catch { return WORKFLOW_WORDS_UNNOTED; }

    let block: string;
    try {
      const portable = toPortableWorkflow(planned);
      // A character that renders as nothing is written as its escape: the same JSON to the instance
      // that imports it, and visible to the model that reads it here (`hidden-text.ts`).
      block = escapeHiddenInJson(JSON.stringify(portable, null, 2));
    } catch (err: unknown) {
      return `Error: Could not serialize the workflow for export: ${getErrorMessage(err)}`;
    }

    const fence = buildFence(block);
    return (
      `✓ Exported "${stripHidden(planned.name)}" as a portable workflow. Copy the block below and paste it ` +
      `into another lynox instance to import it — its API connections and secrets are re-bound ` +
      `there, so nothing sensitive travels with it.\n\n` +
      `${fence}${LYNOX_WORKFLOW_INFO_STRING}\n${block}\n${fence}`
    );
  },
};
