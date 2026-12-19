import type { PlannedPipeline } from '../types/pipeline.js';
import type { TriggerRecord } from '../types/index.js';
import { containedThreads, type Containment } from './containment.js';
import { isOwnerPrincipal, ownedBy, type RequestPrincipal } from './request-principal.js';
import type { ContentChatKind } from './content-chats.js';

/** What the rule reads of a plan: its id and what it runs. */
export interface PlanEffect {
  /** The plan's own id, for the chats that wrote it. Absent where a workflow is judged, not a plan. */
  readonly id?: string | undefined;
  readonly effect?: TriggerRecord['effect'] | string | null | undefined;
  readonly pipeline_id?: string | null | undefined;
}

/** The reads of the run history the rule needs: a workflow's definition, the chats its runs
 *  started from, and the chats that wrote a plan or a workflow (`content-chats.ts`). */
export interface PlanOriginReads {
  getWorkflowExact(id: string): PlannedPipeline | undefined;
  getWorkflowOriginChats(workflowId: string): string[];
  getPipelineRunOrigins(ids: readonly string[]): Map<string, string>;
  getContentChats(kind: ContentChatKind, rowId: string): string[];
}

/**
 * How a reader reads chats. `unreadable` names the chats of a list the reader may not read (the
 * rule a run's origin is judged by). `gone` names those no chat stands under any more (deleted,
 * or never one): a chat that wrote a plan's words and is gone cannot be checked, so it counts as
 * one the reader may not read. Only the chats that wrote the words are judged by `gone`; a run's
 * origin chat keeps the rule it had.
 */
export interface PlanChatReader {
  unreadable(chatIds: readonly string[]): ReadonlySet<string>;
  gone(chatIds: readonly string[]): ReadonlySet<string>;
}

/**
 * What a caller already read for {@link planChatUnreadable}. `workflow`: the plan's workflow
 * definition. `originChats`: the chats the runs of each workflow were started from, read for a
 * whole list at once (`getWorkflowsOriginChats`); a workflow it has no entry for is read on its own.
 */
export interface PlanKnown {
  workflow: PlannedPipeline | undefined;
  originChats?: ReadonlyMap<string, readonly string[]>;
}

/**
 * Whether a reader may not read the words of `trigger` (its title, its workflow's name, its
 * instruction). A plan carries the words of the chats that wrote it (`content-chats.ts`), and a
 * plan on a workflow carries those of the chats that wrote the workflow and of the chats its
 * workflow ran from. Where one of those chats is one the reader may not read (`reader.unreadable`),
 * or a chat that wrote the words is gone (`reader.gone`), the words stay from that reader. A saved
 * workflow is judged by the chats that wrote it, as a plan is, not by the chats its runs started
 * from: those are anyone's who may run it. Every plan is judged, whatever it does. Fail-closed: no history, or a read that fails, hides the words.
 * A plan from before the chats that wrote it were recorded is judged by its workflow alone: by the
 * chats that wrote that and, for one that is not saved, by those it ran from. A saved workflow with
 * no writing chat recorded hides from no one.
 * `known` is what the caller already read (`PlanKnown`).
 *
 * The one rule for every place that hands a plan's words to someone other than the owner: the
 * trigger routes (GET /api/triggers and the routes that write a plan) and the worker loop's pushes
 * to the people with access.
 */
export function planChatUnreadable(
  trigger: PlanEffect,
  history: PlanOriginReads | null | undefined,
  reader: PlanChatReader,
  known?: PlanKnown,
): boolean {
  try {
    if (!history) return true;
    const wrote = trigger.id !== undefined ? [...history.getContentChats('trigger', trigger.id)] : [];
    const ran: string[] = [];
    if (trigger.effect === 'run_workflow' && trigger.pipeline_id) {
      const workflow = known !== undefined ? known.workflow : history.getWorkflowExact(trigger.pipeline_id);
      wrote.push(...history.getContentChats('workflow', trigger.pipeline_id));
      if (workflow?.template !== true) {
        ran.push(...(known?.originChats?.get(trigger.pipeline_id) ?? history.getWorkflowOriginChats(trigger.pipeline_id)));
      }
    }
    if (wrote.length > 0) {
      const chats = [...new Set(wrote)];
      if (reader.gone(chats).size > 0 || reader.unreadable(chats).size > 0) return true;
    }
    return ran.length > 0 && reader.unreadable([...new Set(ran)]).size > 0;
  } catch {
    return true;
  }
}

/**
 * Every chat whose reader decides whether plan `trigger` shows its words ({@link planChatUnreadable}):
 * the chats that wrote it, and for a plan that runs a workflow, the chats that wrote the workflow and,
 * for one that is not saved, those its runs started from. A plan or workflow the run of `trigger`
 * writes records them as chats that wrote it (`sourceChatsOf`), so what it writes hides from every
 * reader `trigger` hides from. Throws what a read throws.
 */
export function planReaderChats(trigger: PlanEffect, history: PlanOriginReads): string[] {
  const chats = trigger.id !== undefined ? [...history.getContentChats('trigger', trigger.id)] : [];
  if (trigger.effect === 'run_workflow' && trigger.pipeline_id) {
    chats.push(...history.getContentChats('workflow', trigger.pipeline_id));
    if (history.getWorkflowExact(trigger.pipeline_id)?.template !== true) chats.push(...history.getWorkflowOriginChats(trigger.pipeline_id));
  }
  return [...new Set(chats)];
}

/** The reads {@link planMadeFromChat} needs: whether a chat made a plan, or a workflow (`created_from_chat`). */
export interface PlanMakerReads {
  triggerMadeFromChat(id: string): boolean | undefined;
  workflowMadeFromChat(id: string): boolean | undefined;
}

/**
 * Whether a chat made the words of plan `trigger` ({@link planReaderChats} names the chats that
 * decide who reads them): the plan itself, or for a plan that runs a workflow, that workflow. What a
 * run given those words creates is then marked as made from a chat (`madeFromChatOf`), so a store
 * connection's erasure that removes those chats removes it too (`containedPlanRows`).
 * Throws when the plan has an id and its row cannot be read, so the words are not given rather than
 * given unmarked. A workflow whose row is gone makes no mark: deleted while it had runs, it keeps
 * its chats (they still go along, {@link planReaderChats}) but no row the erasure could reach, and
 * the plans that ran it took its chats on themselves when it was deleted. Throws what a read throws.
 */
export function planMadeFromChat(trigger: PlanEffect, history: PlanMakerReads): boolean {
  if (trigger.id !== undefined) {
    const made = history.triggerMadeFromChat(trigger.id);
    if (made === undefined) throw new Error('the plan whose words are read cannot be read, so who made them cannot be judged');
    if (made) return true;
  }
  return trigger.effect === 'run_workflow' && typeof trigger.pipeline_id === 'string' && trigger.pipeline_id !== ''
    && history.workflowMadeFromChat(trigger.pipeline_id) === true;
}

/** What a session reads a plan's chats with: its run history, its containment and its threads. */
export interface ReaderReads {
  readonly history: PlanOriginReads | null | undefined;
  readonly containment: Containment | null;
  readonly threads: { getThread(id: string): { readonly created_by?: string | null | undefined } | null | undefined } | null | undefined;
}

/**
 * Whether `reader` may not read the words of `trigger`, by {@link planChatUnreadable} with the chats
 * {@link chatsReaderCannotRead} names for them and the chats {@link chatsGone} names as gone. The
 * owner reads every plan.
 */
export function planHiddenFromReader(reader: RequestPrincipal, reads: ReaderReads, trigger: PlanEffect): boolean {
  if (isOwnerPrincipal(reader)) return false;
  return planChatUnreadable(trigger, reads.history, {
    unreadable: (ids) => chatsReaderCannotRead(reader, reads.history, reads.containment, reads.threads, ids),
    gone: (ids) => chatsGone(reads.threads, ids),
  });
}

/** What `run_workflow` answers a person with access for a workflow from a chat not shared with them. */
export const WORKFLOW_NOT_SHARED_REFUSAL = 'Not run: this workflow comes from a chat that is not shared with you. The owner of this instance can run it.';

/** What a person with access is told for a workflow from a chat not shared with them, where it would be shown, exported or changed. */
export const WORKFLOW_WORDS_NOT_SHARED_REFUSAL = 'Not shown: this workflow comes from a chat that is not shared with you, so its steps cannot be read, exported or changed here. The owner of this instance can.';

/**
 * Whether `reader` may not read the words of workflow `workflowId` (its name, steps, parameters):
 * the rule a plan on it is hidden by ({@link planHiddenFromReader}). A saved workflow is judged by
 * the chats that wrote it. The owner reads every workflow. Fail-closed: a read that fails hides it.
 */
export function workflowHiddenFromReader(reader: RequestPrincipal, reads: ReaderReads, workflowId: string): boolean {
  if (isOwnerPrincipal(reader)) return false;
  try {
    return planHiddenFromReader(reader, reads, { effect: 'run_workflow', pipeline_id: workflowId });
  } catch {
    return true;
  }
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
 * read (contained and not theirs), or a workflow above it ran from one, was written in one, or a
 * chat that wrote it is gone (`planHiddenFromReader`), by
 * the rule `GET /api/workflows/:id` refuses such a run by. A run a step of another run started is
 * judged by every workflow above it, up to the run that started them all; a run whose top cannot
 * be found, or whose id the lookup cannot carry (a lone surrogate), counts as one they may not
 * read. The owner reads every run. A read that fails, or no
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
 * The chats of `chatIds` no chat stands under: deleted, or never one. Every one of them when
 * there is no thread store to ask, or the read fails (fail-closed).
 */
export function chatsGone(
  threads: { getThread(id: string): unknown } | null | undefined,
  chatIds: readonly string[],
): Set<string> {
  if (!threads) return new Set(chatIds);
  try {
    return new Set(chatIds.filter((id) => id === '' || (threads.getThread(id) ?? null) === null));
  } catch {
    return new Set(chatIds);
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
