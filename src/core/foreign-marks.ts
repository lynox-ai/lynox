import type { TriggerRecord } from '../types/pipeline.js';
import { MANDATE_TAG_PREFIX, isOwnerPrincipal, principalTag, type RequestPrincipal } from './request-principal.js';

/** The marks on a trigger that name who set it up or changed it, each with the grant id stored beside it. */
const TRIGGER_MARKS = [
  ['created_by', 'created_mandate_id'],
  ['edited_by', null],
  ['mandate_editor', 'mandate_editor_id'],
  ['covered_created_by', 'covered_created_id'],
  ['covered_edited_by', 'covered_edited_id'],
  // Who wrote the title and description (`lynox`, `owner` or a mandate's tag): another mandate's
  // tag is hidden like the others, and the grant id beside it leaves with it.
  ['text_by', 'text_by_mandate_id'],
] as const satisfies readonly (readonly [keyof TriggerRecord, keyof TriggerRecord | null])[];

/**
 * Whether a stored mark is the reader's own: exactly the tag the reader's requests are stamped
 * with (`principalTag`), nothing normalized. A reader with no tag of its own owns no mark.
 * Masking ({@link withoutForeignMarks}) and naming (`markGrantIn` in `approval-view.ts`) both
 * read a mark by this, so a change to the rule reaches both.
 */
export function isOwnMark(tag: unknown, ownTag: string | null): boolean {
  return ownTag !== null && tag === ownTag;
}

/**
 * A trigger's columns as a mandate may read them. A mark that names another mandate says only
 * that a mandate set it, never which one: the tag keeps its prefix, so the view still tells a
 * helper's schedule from the owner's (`awaitsOwnerStamp`), and the grant id beside it leaves.
 * A schedule another mandate set up or last changed keeps its values to itself
 * (`pipeline_params`): they may be that mandate's choice. Its own schedule a mandate reads with
 * its values, whoever changed it since. The owner's marks and the mandate's own stay as stored.
 * A takeover's covered marks name a mandate the schedule no longer belongs to, so they hide
 * whose they were and leave the values. A to-do's own `created_by` is always the reader's own or
 * the owner's (a mandate changes only its own to-do), so it passes as it is.
 */
export function withoutForeignMarks<T extends object>(stored: T, principal: RequestPrincipal): T {
  if (isOwnerPrincipal(principal)) return stored;
  const own = principal.kind === 'mandate' ? principalTag(principal) : null;
  const isForeign = (tag: unknown): boolean => typeof tag === 'string' && tag.startsWith(MANDATE_TAG_PREFIX) && !isOwnMark(tag, own);
  const out: Record<string, unknown> = { ...(stored as Record<string, unknown>) };
  let foreignSchedule = false;
  for (const [tagKey, idKey] of TRIGGER_MARKS) {
    if (!isForeign(out[tagKey])) continue;
    out[tagKey] = MANDATE_TAG_PREFIX;
    if (idKey !== null) delete out[idKey];
    if (tagKey === 'created_by' || tagKey === 'edited_by' || tagKey === 'mandate_editor') foreignSchedule = true;
  }
  if (foreignSchedule && !isOwnMark((stored as Partial<TriggerRecord>).created_by, own)) delete out['pipeline_params'];
  return out as T;
}

/** Who set up a saved workflow and who last changed it, as the run history records it. */
export interface WorkflowAuthorship {
  readonly createdBy?: string | null | undefined;
  readonly mandateEditor?: string | null | undefined;
}

/**
 * A workflow's record as `principal` may read it, by the rule a trigger's marks are read by
 * ({@link withoutForeignMarks}): another mandate's tag says only that a mandate made it, never
 * which one. The owner and the mandate the tag names read it as stored. A workflow with no
 * record stays without one.
 */
export function workflowAuthorshipFor(a: WorkflowAuthorship | undefined, principal: RequestPrincipal): WorkflowAuthorship | undefined {
  if (a === undefined) return undefined;
  const shown = withoutForeignMarks({ created_by: a.createdBy, mandate_editor: a.mandateEditor }, principal);
  return { createdBy: shown.created_by, mandateEditor: shown.mandate_editor };
}
