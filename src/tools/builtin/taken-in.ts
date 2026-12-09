import type { IAgent, PlannedPipeline } from '../../types/index.js';
import { describeTurnUntrusted, type UntrustedCause } from '../../core/untrusted-signals.js';

/**
 * What a turn had taken in, recorded on a trigger instruction or a saved workflow it creates or
 * rewrites. The instruction is the model's text, and it can carry what the conversation took in: a turn in a
 * thread someone the owner let in started, or one whose conversation read outside content
 * earlier (the latch, also after a compaction summarized the read away), counts as taken in from
 * the conversation, so it never counts as the owner's own instruction.
 */
export function instructionTakenIn(agent: IAgent, copiedFrom?: PlannedPipeline): UntrustedCause {
  const turnCause = describeTurnUntrusted(agent);
  const own = turnCause === 'none'
    && (agent.sendOrigin?.kind === 'helperThread' || agent.conversationLatch?.isSet() === true)
    ? 'conversation'
    : turnCause;
  // A copy of a workflow only this process holds has no stored source row to inherit from.
  return own === 'none' && copiedFrom ? (heldTakenIn(copiedFrom) ?? 'none') : own;
}

// What the chat that wrote a workflow had read, for a workflow only this process holds (planned
// with no run history to store it in). Keyed by the object, so it goes when the store drops it.
const held = new WeakMap<PlannedPipeline, UntrustedCause>();

/** Keep what the writing chat had read beside a workflow that lives only in memory. */
export function holdTakenIn(pipeline: PlannedPipeline, takenIn: UntrustedCause): void {
  if (takenIn !== 'none') held.set(pipeline, takenIn);
}

/** The mark kept beside a workflow only this process holds; undefined for every other one. */
export function heldTakenIn(pipeline: PlannedPipeline): UntrustedCause | undefined {
  return held.get(pipeline);
}
