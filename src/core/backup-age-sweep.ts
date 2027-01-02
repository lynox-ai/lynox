import { join } from 'node:path';
import { BACKUP_HOLD_WARN_MS, backupFailureDetail, type BackupManager } from './backup.js';
import { erasureMarkInFile } from './containment-erasure.js';
import { processErrorText } from './error-egress.js';
import { readSlot } from './export-slot.js';
import { restoreLockState } from './restore-lock.js';
import type { BackupRetentionState } from '../contract/http.js';

/**
 * Keeps local backups under the bound of an instance the hosting provisioned while the engine runs.
 * A start prunes too, but a backup that passes the bound between two starts would stay until the
 * next one, and the newest is never pruned: with no new version for a month it would outlive the
 * bound for good. So the newest is replaced by a fresh one shortly before the bound
 * (`BackupManager.refreshNewest`), and only a backup that is no longer the newest is removed. When
 * the fresh one fails, the newest stays, and `engine.backup_retention` on `/api/health` says
 * `stalled` for the control plane's operator.
 *
 * The open erasure of a store connection holds the fresh one back: it would carry the data on. Such
 * an erasure can stay open until the owner starts it again, so the bound wins: from
 * {@link BACKUP_HOLD_WARN_MS} before the newest reaches it the word says `stalled`, and at the bound
 * the newest goes too. From then on a fresh backup is owed, and the word stays `stalled` until a
 * whole one is there again, across restarts.
 */
export const BACKUP_AGE_SWEEP_MS = 60 * 60_000;

/** The first check after a start; an instance that restarts more often than hourly is checked too. */
export const BACKUP_AGE_FIRST_SWEEP_MS = 5 * 60_000;

/** Without a sweep that ran through for this long the health word is `stalled`, whatever kept it. */
export const BACKUP_AGE_STALL_MS = 3 * BACKUP_AGE_SWEEP_MS;

/**
 * `ok`: ran through. `failed`: a fresh backup was due and was not made, a backup past the bound is
 * still there, or one near it stays because a check could not run. `waited`: something else held the data.
 */
export type BackupAgeSweepOutcome = 'ok' | 'failed' | 'waited';

export interface BackupAgeSweepState {
  /** When a sweep last ran through, on the monotonic clock; the start's prune counts as one. */
  readonly cleanAt: number;
  /** Whether the last sweep failed. */
  readonly failed: boolean;
}

/**
 * Whether something replaces or empties the data now, in this process or in another one: a restore,
 * a migration import, an erasure. A backup taken then would hold a half replaced state, or carry
 * erased data past the erasure; a prune could remove the backup a restore reads.
 */
function replaced(dataDir: string): boolean {
  if (restoreLockState(dataDir) !== 'free') return true;
  try {
    return readSlot(dataDir)?.kind === 'erasure';
  } catch {
    return true; // a slot that cannot be read cannot be shown free
  }
}

/** One round. Never throws. */
export async function sweepBackupAge(
  manager: Pick<BackupManager, 'busy' | 'refreshNewest' | 'pruneBackups' | 'pastBound' | 'checksHeld' | 'removalHeld' | 'removePastBound' | 'lastGoesAt' | 'freshOwed'>,
  dataDir: string,
  log: (line: string) => void,
  /** Told the day the last backup goes, from five days before, so the owner can hear of it too. */
  onLastGoes?: (goesAt: Date) => void,
): Promise<BackupAgeSweepOutcome> {
  try {
    if (manager.busy || replaced(dataDir)) return 'waited';
    // Checked and started in one turn: a restore that begins from here on finds the manager busy. The
    // open erasure of one store connection holds back the copy, which would carry its data on, but
    // not the removal: such an erasure can stay open until the owner starts it again.
    const mark = (): 'open' | 'none' | 'unreadable' => erasureMarkInFile(join(dataDir, 'engine.db'));
    const refreshed = await manager.refreshNewest(() => !replaced(dataDir) && mark() === 'none');
    if (refreshed.status === 'failed') {
      log(`[lynox:backup] A fresh backup is due, and making it failed${backupFailureDetail(refreshed.error, 'unknown error')} — the newest stays, next attempt in an hour\n`);
    }
    // Read whether or not a copy was due: an open erasure counts from before the bound.
    const held = mark();
    // Asked again: a restore may have started while the backup ran.
    if (manager.busy || replaced(dataDir)) return refreshed.status === 'failed' ? 'failed' : 'waited';
    const at = new Date();
    // The retention the manager was built with: a changed setting applies from the next start.
    const pruned = manager.pruneBackups();
    if (pruned > 0) log(`[lynox] Removed ${String(pruned)} backup(s) older than the retention period\n`);
    if (refreshed.status === 'failed') return 'failed';
    if (held === 'unreadable' && refreshed.status === 'disturbed') {
      log('[lynox:backup] A fresh backup is due, and could not be made because engine.db cannot be read — the newest stays, next attempt in an hour\n');
      return 'failed';
    }
    if (held === 'open') {
      // Only a mark that was read: one that cannot be read leaves the last backup as the way back.
      // Read again just before: an erasure released since the first read removes nothing.
      const removed = mark() === 'open' ? manager.removePastBound(at) : 0;
      if (removed > 0) {
        log(`[lynox:backup] Removed ${String(removed)} backup(s) at their age limit without a fresh one: the open deletion of a store connection's data holds it back. A fresh one follows once the deletion has finished\n`);
        return 'failed';
      }
      const goes = manager.lastGoesAt();
      if (goes !== null && at.getTime() >= goes.getTime() - BACKUP_HOLD_WARN_MS) {
        log(`[lynox:backup] The last backup goes at its age limit on ${goes.toISOString().slice(0, 10)} without a fresh one: the open deletion of a store connection's data holds it back. Starting the failed deletion again ends this\n`);
        onLastGoes?.(goes);
        return 'failed';
      }
    }
    if (manager.freshOwed()) {
      log('[lynox:backup] No whole backup since the last ones went at their age limit — a fresh one is owed, next attempt in an hour\n');
      return 'failed';
    }
    if (refreshed.status === 'disturbed') return 'waited';
    const past = manager.pastBound(at);
    // A backup the prune keeps on purpose, because it or a newer one could not be checked or shown
    // usable, is counted past the bound too: the line then names that cause beside a removal that failed.
    const checks = manager.checksHeld(at);
    if (past > 0) {
      log(checks
        ? `[lynox:backup] ${String(past)} backup(s) past their age limit are still there: a removal failed, or a backup stays because it or a newer one could not be checked or shown usable, next attempt in an hour\n`
        : `[lynox:backup] ${String(past)} backup(s) past their age limit could not be removed, next attempt in an hour\n`);
      return 'failed';
    }
    if (checks) {
      log('[lynox:backup] A backup close to its age limit stays because it or a newer one could not be checked or shown usable, and stays while that holds, next attempt in an hour\n');
      return 'failed';
    }
    // A removal that would fail is asked from five days before the bound, not found at it.
    const stuck = manager.removalHeld(at);
    if (stuck > 0) {
      log(`[lynox:backup] ${String(stuck)} backup(s) close to their age limit cannot be removed: a folder is not writable for the engine, so they would stay past the limit, next attempt in an hour\n`);
      return 'failed';
    }
    return 'ok';
  } catch (err) {
    log(`[lynox:backup] The hourly backup age check failed (${processErrorText(err)}) — old backups may stay past their age limit\n`);
    return 'failed';
  }
}

/** The state after a round that ended at `now` (monotonic). */
export function afterBackupAgeSweep(state: BackupAgeSweepState, outcome: BackupAgeSweepOutcome, now: number): BackupAgeSweepState {
  if (outcome === 'ok') return { cleanAt: now, failed: false };
  // A round that waited says nothing new about an earlier one.
  return outcome === 'waited' ? state : { cleanAt: state.cleanAt, failed: true };
}

/** The `engine.backup_retention` word of the health body. */
export function backupRetentionState(state: BackupAgeSweepState, now: number): BackupRetentionState {
  return state.failed || now - state.cleanAt > BACKUP_AGE_STALL_MS ? 'stalled' : 'ok';
}
