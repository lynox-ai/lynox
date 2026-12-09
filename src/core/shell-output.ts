import { shellIsolation } from './shell-isolation.js';

/**
 * Whether a shell command's own output stays out of the conversation's mark of outside content
 * (`Agent.conversationSawForeign`): only where the shell runs in the sidecar, whose later batches
 * get a narrowed egress set once the conversation took in anything (`batchStartedTainted`).
 * Anywhere else nothing bounds what the shell fetched, so its output counts as outside content.
 * A mode that cannot be read counts as not bounded.
 */
export function shellOutputBounded(): boolean {
  try { return shellIsolation().kind === 'sidecar'; } catch { return false; }
}
