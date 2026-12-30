/**
 * "Confirm origin": the owner's way to make a workflow saved before its origin was recorded count
 * as their own, so its runs start as a cleanly saved workflow's do.
 *
 * A workflow whose `created_untrusted` is NULL was saved before the mark existed, or by a write
 * that knows no chat; a run reads it as after outside content (`WorkflowStore.takenIn`), and no
 * save brings it back. Only such a row can be confirmed ({@link originConfirmable}): no mark at
 * all (a mark that says outside content stays), no mandate ever had a hand in it, and no one but
 * the owner created it. Confirming stores 'none' as its mark and nothing else. The owner confirms
 * the workflow they were shown ({@link originConfirmDigest}): a workflow changed since gets nothing.
 */
import { createHash } from 'node:crypto';
import { OWNER_PRINCIPAL, principalTag } from './request-principal.js';

/** The columns of a workflow row the check reads. */
export interface ConfirmableWorkflow {
  readonly created_untrusted: string | null;
  readonly created_by: string | null;
  readonly created_mandate_id: string | null;
  readonly mandate_editor: string | null;
  readonly mandate_editor_id: string | null;
  readonly covered_created_by: string | null;
  readonly covered_edited_by: string | null;
}

/** The columns of a workflow row whose content the owner confirms. */
export interface ConfirmedWorkflow {
  readonly name: string;
  readonly description: string | null;
  readonly definition_json: string;
}

/** What a confirmation did. */
export type OriginConfirmOutcome = 'confirmed' | 'not_found' | 'not_confirmable' | 'changed';

const empty = (v: string | null | undefined): boolean => v === undefined || v === null || v === '';

/** Whether the owner can confirm this workflow's origin. */
export function originConfirmable(w: ConfirmableWorkflow): boolean {
  return w.created_untrusted === null
    && (empty(w.created_by) || w.created_by === principalTag(OWNER_PRINCIPAL))
    && empty(w.created_mandate_id)
    && empty(w.mandate_editor)
    && empty(w.mandate_editor_id)
    && empty(w.covered_created_by)
    && empty(w.covered_edited_by);
}

/** The digest of the workflow the owner is shown, sent back with the confirmation. */
export function originConfirmDigest(w: ConfirmedWorkflow): string {
  return createHash('sha256').update(JSON.stringify([w.name, w.description ?? '', w.definition_json])).digest('hex');
}
