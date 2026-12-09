import type { IAgent } from '../../types/index.js';
import { describeTurnUntrusted, type UntrustedCause } from '../../core/untrusted-signals.js';

/**
 * What a turn had taken in, recorded on a trigger instruction or a saved workflow it creates or
 * rewrites. The instruction is the model's text, and it can carry what the conversation took in: a turn in a
 * thread someone the owner let in started, or one whose conversation read outside content
 * earlier (the latch, also after a compaction summarized the read away), counts as taken in from
 * the conversation, so it never counts as the owner's own instruction.
 */
export function instructionTakenIn(agent: IAgent): UntrustedCause {
  const turnCause = describeTurnUntrusted(agent);
  return turnCause === 'none'
    && (agent.sendOrigin?.kind === 'helperThread' || agent.conversationLatch?.isSet() === true)
    ? 'conversation'
    : turnCause;
}
