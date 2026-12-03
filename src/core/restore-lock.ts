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
 *
 * Library callers: `BackupManager` is exported from the package entry (`src/index.ts`). A caller
 * that does not end its process after a successful `restoreBackup` keeps the lock held: every later
 * restore and import in that process is refused for the rest of its life.
 */

/** Who holds the lock. */
export type RestoreLockHolder = 'restore' | 'import';

/** A restore refused because a restore is running. */
export const RESTORE_RUNNING = 'A restore is already running, so this one was not started. Wait for the running restore: when it succeeds, the instance restarts. ' +
  'If the instance does not restart, the running restore did not succeed, and you can start a restore again.';

/** A restore refused because a migration import is running. */
export const RESTORE_REFUSED_FOR_IMPORT = 'A migration import is running, so this restore was not started. When the import is done, the instance restarts, whether the import succeeded or not. ' +
  'After the restart, you can start the restore again.';

/** A migration import refused because another import is running. */
export const IMPORT_RUNNING = 'A migration import is already running, so this import was not started. When the running import is done, the instance restarts, whether it succeeded or not. ' +
  'After the restart, you can start the import again.';

/** A migration import refused because a restore is running. */
export const IMPORT_REFUSED_FOR_RESTORE = 'A restore is running, so this import was not started. Wait for the restore: when it succeeds, the instance restarts. ' +
  'If the instance does not restart, the restore did not succeed. Either way, you can then start the import again.';

/**
 * Kept on `globalThis` under a registered symbol rather than in a module variable: a second copy of
 * this module in the same process (two bundles, or a test runner that loads modules afresh) shares
 * the one lock instead of holding a lock of its own.
 */
const SLOT = Symbol.for('lynox.restore-lock');
type Slot = { holder: RestoreLockHolder | null };
const slot: Slot = ((globalThis as Record<symbol, unknown>)[SLOT] as Slot | undefined) ?? { holder: null };
(globalThis as Record<symbol, unknown>)[SLOT] = slot;

/** The refusal text for `taker`, which found the lock held by `holder`. */
export function restoreLockRefusal(holder: RestoreLockHolder, taker: RestoreLockHolder): string {
  if (taker === 'restore') return holder === 'restore' ? RESTORE_RUNNING : RESTORE_REFUSED_FOR_IMPORT;
  return holder === 'import' ? IMPORT_RUNNING : IMPORT_REFUSED_FOR_RESTORE;
}

/** The result code of a refusal because `holder` holds the lock. */
export function restoreLockCode(holder: RestoreLockHolder): 'restore_in_progress' | 'import_in_progress' {
  return holder === 'restore' ? 'restore_in_progress' : 'import_in_progress';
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
