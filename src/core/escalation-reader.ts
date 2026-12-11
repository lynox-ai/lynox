import type { TriggerRecord } from '../types/index.js';
import { isOwnerPrincipal, type RequestPrincipal } from './request-principal.js';

/** The record of a trigger's last wakeup: when, whether it reached the owner, why not, its chat. */
export type EscalationRecord = Pick<TriggerRecord, 'last_escalation_at' | 'last_escalation_outcome' | 'last_escalation_case' | 'last_escalation_chat'>;

/**
 * A trigger's last wakeup as `reader` may read it: the owner reads the record, anyone else nothing.
 * Whether a wakeup or a reminder reached the owner, and why not, tells about the owner's devices
 * and their push setup; a person the owner let in reading it would learn that, and could act on
 * none of it. The one place that decides: the trigger routes and the task tools both read the
 * record through it.
 */
export function escalationRecordFor(trigger: EscalationRecord, reader: RequestPrincipal | undefined): EscalationRecord | undefined {
  if (reader === undefined || !isOwnerPrincipal(reader)) return undefined;
  return {
    last_escalation_at: trigger.last_escalation_at,
    last_escalation_outcome: trigger.last_escalation_outcome,
    last_escalation_case: trigger.last_escalation_case,
    last_escalation_chat: trigger.last_escalation_chat,
  };
}
