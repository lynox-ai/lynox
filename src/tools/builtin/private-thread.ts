import type { IAgent } from '../../types/index.js';
import type { StampAccess } from '../../core/containment.js';
import type { ToolContext } from '../../core/tool-context.js';
import { currentRunOfPlan, noteRunReadChats, runReadChats, runReadMadeFromChat } from '../../core/plan-run-context.js';
import { planMadeFromChat, planReaderChats, type PlanEffect } from '../../core/plan-chat-words.js';

/**
 * The chat a memory write belongs to: the agent's own thread, or for a workflow step or a
 * `spawn_agent` child — which have no `currentThreadId` — the chat it runs for. The memory and
 * knowledge tools and the end-of-turn capture stamp this as the source thread of the entries
 * they create, so that switching the chat to private, which removes what is stored under its
 * id, reaches them.
 */
export function chatThreadOf(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId'>): string | undefined {
  return agent.currentThreadId ?? agent.originThreadId;
}

/**
 * Whether a chat makes the plan or workflow an agent creates: the agent has a chat of its own
 * ({@link chatThreadOf}), or within the run of a plan, the plan itself was made from a chat, or the
 * workflow that plan runs was (`planMadeFromChat`). Such a run writes for its plan and carries the
 * plan's chats only along ({@link sourceChatsOf}): a row it creates has the plan's maker, so the
 * owner's plan a chat only edited makes the owner's rows, and a plan a chat made makes the chat's.
 * Either way, words a chat made that the run was given whole ({@link notePlanWordsRead},
 * {@link noteWorkflowWordsRead}, {@link noteRunWordsRead}; for a saved workflow run outside a plan,
 * that workflow's own, `runCarryingWorkflowWords`) make the chat a maker too: the row carries them.
 * Marks the row as made from a chat (`created_from_chat`), which a store connection's erasure reads
 * (`contained-gap-sinks.ts`). Throws when the running plan cannot be read, as {@link sourceChatsOf}
 * does.
 */
export function madeFromChatOf(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'>): boolean {
  const madeRead = runReadMadeFromChat();
  const running = currentRunOfPlan();
  if (running === undefined) {
    const own = chatThreadOf(agent);
    return (own !== undefined && own !== '') || madeRead;
  }
  const history = agent.toolContext.runHistory;
  const trigger = history?.getTrigger(running);
  if (!history || trigger === undefined) throw new Error('the plan this run belongs to cannot be read, so what it creates cannot be judged');
  return planMadeFromChat(trigger, history) || madeRead;
}

/**
 * Who writes, for the rule on stamped tables and reports (`stamp-write-rule.ts`): the chat the
 * agent runs for ({@link chatThreadOf}), or no chat at all.
 */
export function stampWriterOf(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId'>): StampAccess {
  const threadId = chatThreadOf(agent);
  return threadId === undefined || threadId === '' ? { kind: 'headless' } : { kind: 'chat', threadId };
}

/**
 * The chats a plan or workflow an agent writes comes from (`content-chats.ts`): its chat
 * ({@link chatThreadOf}), and within the run of a plan (`currentRunOfPlan`) every chat whose reader
 * decides whether that plan shows its words (`planReaderChats`). The run's own thread is not the
 * plan's chat, and a workflow step has none, so without them a plan the run writes would be judged
 * by the run alone and show a person with access what the plan it came from hides from them. For a
 * plan on a saved workflow those are the chats that wrote the workflow, not the ones it ran from.
 * The same holds for every other plan or workflow whose words the run was given whole
 * (`noteRunReadChats`, {@link notePlanWordsRead}, {@link noteWorkflowWordsRead}): their chats are
 * recorded too, also in a saved workflow run outside a plan, which is given its own workflow's words
 * whole (`runCarryingWorkflowWords`).
 * Throws when the running plan or its chats cannot be read, so the write is refused rather than
 * recorded without them.
 */
export function sourceChatsOf(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'>): string[] {
  const own = chatThreadOf(agent);
  const chats = [...(own !== undefined && own !== '' ? [own] : []), ...runReadChats()];
  const plan = currentRunOfPlan();
  if (plan === undefined) return [...new Set(chats)];
  const history = agent.toolContext.runHistory;
  const trigger = history?.getTrigger(plan);
  if (!history || trigger === undefined) throw new Error('the plan this run belongs to cannot be read, so what it writes cannot be judged');
  return [...new Set([...chats, ...planReaderChats(trigger, history)])];
}

/** What the notes below read the run history from: an agent's tool context, or a runner's own. */
export interface WordsReader {
  readonly toolContext: Pick<ToolContext, 'runHistory'>;
}

/**
 * Within the run of a plan, notes that the run is given the words of plan `plan` whole: the chats
 * whose reader decides whether those words show (`planReaderChats`) go with what the run writes
 * after that ({@link sourceChatsOf}), so a plan it writes from them hides from every reader `plan`
 * hides from; and where a chat made the plan or its workflow (`planMadeFromChat`), what the run
 * creates after that is marked as made from a chat ({@link madeFromChatOf}). Outside a plan's run
 * (or a saved workflow's, `runCarryingWorkflowWords`) it does nothing. Throws when those chats or
 * that maker cannot be read, so the words are not given rather than given unnoted.
 * `listed`: the plan is one line of a listing the run asked for (`task_list`), not a plan it
 * reads on purpose. Its chats are noted, so what the run writes still hides as the plan does, but
 * no mark: a listing names plans whether or not the run uses them, and a mark would hand what the
 * owner's plan creates from its own instruction to the store erasure of a chat whose plan was only
 * listed. The task overview holds to the same rule (`Session.briefingPlanWords`).
 */
export function notePlanWordsRead(agent: WordsReader, plan: PlanEffect, listed = false): void {
  noteRunReadChats(() => {
    const history = agent.toolContext.runHistory;
    if (!history) throw new Error('the plans this run reads cannot be judged, so their words are not given');
    return { chats: planReaderChats(plan, history), madeFromChat: !listed && planMadeFromChat(plan, history) };
  });
}

/**
 * {@link notePlanWordsRead} for a workflow whose words the run is given whole, by id: an export of
 * it, a change to it that quotes it, or a run of it. Its chats are the ones that decide whether its
 * words show (`planReaderChats`): those that wrote it and, for one that is not saved, those it ran
 * from. Throws as that does.
 */
export function noteWorkflowWordsRead(agent: WordsReader, workflowId: string): void {
  notePlanWordsRead(agent, { effect: 'run_workflow', pipeline_id: workflowId });
}

/** What a tool answers where the chats of a workflow it would give whole cannot be noted. */
export const WORKFLOW_WORDS_UNNOTED = 'Error: the chats this workflow comes from cannot be read, so its words are not given in this run.';

/**
 * {@link notePlanWordsRead} for a workflow run whose record the run is given: its steps' errors and
 * the name of its workflow. Its chats are the ones that decide whether a person with access reads it
 * (`runUnreadableFor`): the chat it was started from, and the chats of every workflow above it
 * (`planReaderChats`). Where a chat made one of those workflows (`planMadeFromChat`), what the run
 * creates after that is marked as made from a chat ({@link madeFromChatOf}). Throws when those cannot
 * be read, a run whose workflows cannot be found included, so the record is not given rather than
 * given unnoted.
 */
export function noteRunWordsRead(agent: WordsReader, runId: string): void {
  noteRunReadChats(() => {
    const history = agent.toolContext.runHistory;
    if (!history) throw new Error('the run this run reads cannot be judged, so its words are not given');
    const workflows = history.getPipelineRunWorkflows([runId]).get(runId);
    if (workflows === null) throw new Error('the workflows of the run this run reads cannot be found, so its words are not given');
    const origin = history.getPipelineRunOrigins([runId]).get(runId);
    const above = (workflows ?? []).map((id) => ({ effect: 'run_workflow', pipeline_id: id }) as const);
    return {
      chats: [...(origin !== undefined ? [origin] : []), ...above.flatMap((w) => planReaderChats(w, history))],
      madeFromChat: above.some((w) => planMadeFromChat(w, history)),
    };
  });
}

/** What `diagnose_workflow_run` answers where the chats of the run it would show cannot be noted. */
export const RUN_WORDS_UNNOTED = 'Error: the chats this workflow run comes from cannot be read, so its record is not given in this run.';

/**
 * The answer a memory-writing tool gives in a private chat, or `null` when the chat is not
 * private.
 *
 * In private mode the end-of-turn capture already stood down; the tools did not, so a
 * `remember` the model chose on its own — or one the user asked for — went into memory from
 * a chat the user had marked private. The way to remember something from such a chat is to
 * turn private mode off, and the user is the one who decides that, so that is what the answer
 * tells the model.
 *
 * Read from the thread store, not from the agent's `skipMemoryExtraction`: that flag is also
 * set by the global `memory_extraction: false` setting, which switches off automatic capture
 * and was never a promise that an explicit `remember` is refused.
 *
 * `remember`, `memory_block_edit`, `memory_store` and `memory_update` call this. Removing or retiring an entry,
 * and promoting one that is already stored, carry nothing from this chat.
 *
 * A sub-agent has no `currentThreadId`; it is checked against the chat it was spawned from.
 *
 * Every caller asks `containedRefusal` (`core/containment.ts`) first: a chat that read data
 * through a store connection refuses the same writes, read from the containment record, with
 * the opposite polarity — a record that cannot be read refuses.
 */
export function privateThreadRefusal(agent: IAgent): string | null {
  const threadId = chatThreadOf(agent);
  if (!threadId) return null;
  const thread = agent.toolContext.threadStore?.getThread(threadId);
  if (thread?.skip_extraction !== 1) return null;
  return 'Not stored: this chat is in private mode. '
    + 'If the user wants this remembered, they can turn private mode off for this chat first.';
}
