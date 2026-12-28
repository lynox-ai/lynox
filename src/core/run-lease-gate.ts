import { AsyncLocalStorage } from 'node:async_hooks';
import { registerRunScope } from './detached-context.js';

/**
 * Whether the scheduled run whose async context this is still holds its run lease, asked right
 * before each tool call (`Agent`). The worker loop sets it for the run's whole frame, so it is
 * asked in the run's own agent, in the agents it spawns and in the agents of its workflow steps.
 * The worker decides what a lost lease means for the run; here only whether the call may go.
 */
export type RunLeaseGate = () => boolean;

const gateStorage = new AsyncLocalStorage<RunLeaseGate>();
registerRunScope(gateStorage);

/** Run `fn` with `gate` asked before each tool call in it. */
export function runWithLeaseGate<T>(gate: RunLeaseGate, fn: () => T): T {
  return gateStorage.run(gate, fn);
}

/**
 * True outside a scheduled run. Inside one, what its gate says; a gate that throws reads as
 * false, so a call is not made when it cannot be told that the lease is still the run's.
 */
export function runLeaseHeld(): boolean {
  const gate = gateStorage.getStore();
  if (gate === undefined) return true;
  try {
    return gate();
  } catch {
    return false;
  }
}

/**
 * The tool result of a call the gate did not let go. The model reads it. A model run is stopped
 * with it; any other run goes on, and every further call of it is refused the same way.
 */
export const RUN_LEASE_LOST_RESULT = 'Not run: this scheduled run could not confirm it still holds its run lease, so it makes no further tool call.';

/**
 * The recorded end of a workflow run stopped because it no longer held its lease, or could not
 * tell: the owner reads it with the failure, when this process still tells the end.
 */
export const WORKFLOW_LEASE_LOST_RESULT = 'The workflow stopped before its next step: lynox could not confirm that this was the only run of this plan. Steps already finished are not undone.';
