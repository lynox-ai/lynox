/**
 * One lock for everything that replaces the data dir in place: a backup restore
 * (`BackupManager.restoreBackup`) and a migration import (`MigrationImporter.restore`).
 *
 * A second taker is refused at once, never queued: it would replace files the first one is
 * replacing, and the first one's restart would cut it off. A taker that succeeded keeps the lock
 * until the process exits, since its caller ends the process right after so the engine opens the
 * replaced files; in that window nothing may start a replacement of its own. A taker that failed
 * releases it.
 *
 * Scope: ONE process. Process memory, so a second engine process on the same data dir is
 * not covered, and neither is a library user that runs `BackupManager` (exported from the package)
 * in a process of its own. A restore started from any other process (a command-line restore, should
 * one ever be added) must solve the lock anew, across processes, for example with a lock file in
 * the data dir.
 */

/** Who holds the lock. */
export type RestoreLockHolder = 'restore' | 'import';

/** The text of a replacement refused because a restore is running. */
export const RESTORE_RUNNING = 'A restore is already running, so this one was not started. Wait for the running restore: when it succeeds, the instance restarts. ' +
  'If the instance does not restart, the running restore did not succeed, and you can start a restore again.';

/** The text of a replacement refused because a migration import is running. */
export const IMPORT_RUNNING = 'A migration import is already running, so this one was not started. Wait for the running import: when it ends, the instance restarts. ' +
  'If the instance does not restart, the running import did not end, and you can start again.';

/**
 * Kept on `globalThis` under a registered symbol rather than in a module variable: a second copy of
 * this module in the same process (two bundles, or a test runner that loads modules afresh) shares
 * the one lock instead of holding a lock of its own.
 */
const SLOT = Symbol.for('lynox.restore-lock');
type Slot = { holder: RestoreLockHolder | null };
const slot: Slot = ((globalThis as Record<symbol, unknown>)[SLOT] as Slot | undefined) ?? { holder: null };
(globalThis as Record<symbol, unknown>)[SLOT] = slot;

/** The refusal text for a taker that finds the lock held by `by`. */
export function restoreLockRefusal(by: RestoreLockHolder): string {
  return by === 'restore' ? RESTORE_RUNNING : IMPORT_RUNNING;
}

/**
 * Take the lock for `who`. Returns null when taken, or who holds it when refused; never waits.
 * Synchronous, so nothing runs between the check and the take.
 */
export function takeRestoreLock(who: RestoreLockHolder): RestoreLockHolder | null {
  if (slot.holder !== null) return slot.holder;
  slot.holder = who;
  return null;
}

/** Release the lock, if `who` holds it. */
export function releaseRestoreLock(who: RestoreLockHolder): void {
  if (slot.holder === who) slot.holder = null;
}

/** Who holds the lock now, or null. */
export function restoreLockHolder(): RestoreLockHolder | null {
  return slot.holder;
}

/**
 * TEST ONLY: free the lock. A successful restore or import holds it until the process exits, which a
 * test worker running several cases does not do.
 */
export function _resetRestoreLockForTests(): void {
  slot.holder = null;
}
