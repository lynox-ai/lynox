import type { PlannedPipeline } from '../types/pipeline.js';
import type { TriggerRecord } from '../types/index.js';
import { containedThreads, type Containment } from './containment.js';
import { isOwnerPrincipal, ownedBy, type RequestPrincipal } from './request-principal.js';

/** What the rule reads of a plan: what it runs. A todo has neither, and a plan without a workflow is never judged. */
export interface PlanEffect {
  readonly effect?: TriggerRecord['effect'] | string | null | undefined;
  readonly pipeline_id?: string | null | undefined;
}

/** The reads of the run history the rule needs: a workflow's definition and the chats its runs started from. */
export interface PlanOriginReads {
  getWorkflowExact(id: string): PlannedPipeline | undefined;
  getWorkflowOriginChats(workflowId: string): string[];
  getPipelineRunOrigins(ids: readonly string[]): Map<string, string>;
}

/**
 * Whether a reader may not read the words of `trigger` (its title, its workflow's name, its
 * instruction). A plan on a workflow that is not saved carries the words of the chats its workflow
 * ran from, so where one of those chats is one the reader may not read (`unreadable` names them),
 * the words stay from that reader. A saved workflow is the tenant's: its plan reads whole. Only a
 * plan that runs a workflow is judged. Fail-closed: no history, or a read that fails, hides the
 * words. `known.workflow` is the definition the caller already read.
 *
 * The one rule for every place that hands a plan's words to someone other than the owner: the
 * trigger routes (GET /api/triggers and the routes that write a plan) and the worker loop's pushes
 * to the people with access.
 */
export function planChatUnreadable(
  trigger: PlanEffect,
  history: PlanOriginReads | null | undefined,
  unreadable: (chatIds: readonly string[]) => ReadonlySet<string>,
  known?: { workflow: PlannedPipeline | undefined },
): boolean {
  if (trigger.effect !== 'run_workflow' || !trigger.pipeline_id) return false;
  try {
    if (!history) return true;
    const workflow = known !== undefined ? known.workflow : history.getWorkflowExact(trigger.pipeline_id);
    if (workflow?.template === true) return false;
    return unreadable(history.getWorkflowOriginChats(trigger.pipeline_id)).size > 0;
  } catch {
    return true;
  }
}

/** What a session reads a plan's chats with: its run history, its containment and its threads. */
export interface ReaderReads {
  readonly history: PlanOriginReads | null | undefined;
  readonly containment: Containment | null;
  readonly threads: { getThread(id: string): { readonly created_by?: string | null | undefined } | null | undefined } | null | undefined;
}

/**
 * Whether `reader` may not read the words of `trigger`, by {@link planChatUnreadable} with the chats
 * {@link chatsReaderCannotRead} names for them. The owner reads every plan.
 */
export function planHiddenFromReader(reader: RequestPrincipal, reads: ReaderReads, trigger: PlanEffect): boolean {
  if (isOwnerPrincipal(reader)) return false;
  return planChatUnreadable(trigger, reads.history, (ids) => chatsReaderCannotRead(reader, reads.history, reads.containment, reads.threads, ids));
}

/** What a reader who may not read a workflow run's chat is told in place of the run. */
export const RUN_NOT_SHARED_REFUSAL = 'Not shown: this run comes from a chat that is not shared with you. The owner of this instance can read it.';

/** What a session reads a workflow run's chats with: {@link ReaderReads}, and the workflows above a run. */
export interface RunReaderReads extends ReaderReads {
  readonly history: (PlanOriginReads & {
    /** The workflows above each run, up to the one that started it (`RunHistory.getPipelineRunWorkflows`). */
    getPipelineRunWorkflows(ids: readonly string[]): Map<string, readonly string[] | null>;
  }) | null | undefined;
}

/**
 * Whether `reader` may not read workflow run `runId`: the chat it started from is one they may not
 * read (contained and not theirs), or a workflow above it ran from one (`planHiddenFromReader`), by
 * the rule `GET /api/workflows/:id` refuses such a run by. A run a step of another run started is
 * judged by every workflow above it, up to the run that started them all; a run whose top cannot
 * be found counts as one they may not read. The owner reads every run. A read that fails, or no
 * run history, counts as one they may not read. Checked before a run is shown, and before a
 * reading chat is contained for it: a chat is contained only for a run its reader may read.
 */
export function runUnreadableFor(reader: RequestPrincipal, reads: RunReaderReads, runId: string): boolean {
  if (isOwnerPrincipal(reader)) return false;
  try {
    if (!reads.history) return true;
    if (chatsReaderCannotRead(reader, reads.history, reads.containment, reads.threads, [runId]).size > 0) return true;
    const workflowIds = reads.history.getPipelineRunWorkflows([runId]).get(runId);
    if (workflowIds === undefined) return false;
    if (workflowIds === null) return true;
    return workflowIds.some((id) => planHiddenFromReader(reader, reads, { effect: 'run_workflow', pipeline_id: id }));
  } catch {
    return true;
  }
}

/**
 * The chats of `threadIds` that not every person with access may read: every contained one, since
 * a push to all of them cannot tell one grant from another. An id that names a workflow run stands
 * for the chat that started it; an empty id cannot be checked and counts as one (fail-closed).
 */
export function chatsNotEveryGrantReads(
  history: Pick<PlanOriginReads, 'getPipelineRunOrigins'>,
  containment: Containment | null,
  threadIds: readonly string[],
): Set<string> {
  if (threadIds.length === 0) return new Set();
  const ids = [...new Set(threadIds)];
  const chatOf = history.getPipelineRunOrigins(ids);
  const chats = [...new Set(ids.map((id) => chatOf.get(id) ?? id))];
  const contained = containedThreads(containment, chats);
  return new Set(ids.filter((id) => id === '' || contained.has(chatOf.get(id) ?? id)));
}

/**
 * The chats of `threadIds` `reader` may not read: contained and not theirs. Empty for the owner.
 * An id that names a workflow run stands for the chat that started it; an empty id cannot be
 * checked and counts as one (fail-closed). The rule GET /api/workflows leaves runs out by, and the
 * one a push to one named person with access is judged by.
 */
export function chatsReaderCannotRead(
  reader: RequestPrincipal,
  history: Pick<PlanOriginReads, 'getPipelineRunOrigins'> | null | undefined,
  containment: Containment | null,
  threads: { getThread(id: string): { readonly created_by?: string | null | undefined } | null | undefined } | null | undefined,
  threadIds: readonly string[],
): Set<string> {
  if (isOwnerPrincipal(reader) || threadIds.length === 0) return new Set();
  const ids = [...new Set(threadIds)];
  const chatOf = history?.getPipelineRunOrigins(ids) ?? new Map<string, string>();
  const chats = [...new Set(ids.map((id) => chatOf.get(id) ?? id))];
  const contained = containedThreads(containment, chats);
  const unreadable = new Set([...contained].filter((id) => !ownedBy(threads?.getThread(id) ?? undefined, reader)));
  return new Set(ids.filter((id) => id === '' || unreadable.has(chatOf.get(id) ?? id)));
}
