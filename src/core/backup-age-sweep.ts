import { join } from 'node:path';
import { backupFailureDetail, type BackupManager } from './backup.js';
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
 */
export const BACKUP_AGE_SWEEP_MS = 60 * 60_000;

/** The first check after a start; an instance that restarts more often than hourly is checked too. */
export const BACKUP_AGE_FIRST_SWEEP_MS = 5 * 60_000;

/** Without a sweep that ran through for this long the health word is `stalled`, whatever kept it. */
export const BACKUP_AGE_STALL_MS = 3 * BACKUP_AGE_SWEEP_MS;

/**
 * How long the health word must have said that an open store erasure holds back the fresh backup
 * before the last backup goes at the bound without one: the operator hears of it first.
 */
export const BACKUP_BLOCKED_NOTICE_MS = 3 * BACKUP_AGE_SWEEP_MS;

/** `ok`: ran through. `failed`: a fresh backup was due and failed, or a backup past the bound is still there. `blocked`: the open erasure of a store connection holds back the fresh backup that is due. `waited`: something else held the data. */
export type BackupAgeSweepOutcome = 'ok' | 'failed' | 'blocked' | 'waited';

export interface BackupAgeSweepState {
  /** When a sweep last ran through, on the monotonic clock; the start's prune counts as one. */
  readonly cleanAt: number;
  /** Whether the last sweep failed or was blocked. */
  readonly failed: boolean;
  /** Since when sweeps were blocked, on the same clock; null when the last one was not. */
  readonly blockedSince: number | null;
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
  manager: Pick<BackupManager, 'busy' | 'refreshNewest' | 'pruneBackups' | 'pastBound' | 'removePastBound'>,
  dataDir: string,
  /** How long sweeps have been blocked before this one, in ms. */
  blockedFor: number,
  log: (line: string) => void,
): Promise<BackupAgeSweepOutcome> {
  try {
    if (manager.busy || replaced(dataDir)) return 'waited';
    // Checked and started in one turn: an erasure or a restore that begins from here on finds the
    // manager busy. The open erasure of one store connection holds back the copy, which would carry its data on,
    // but not the removal: such an erasure can stay open until the owner starts it again.
    const mark = (): 'open' | 'none' | 'unreadable' => erasureMarkInFile(join(dataDir, 'engine.db'));
    const refreshed = await manager.refreshNewest(() => !replaced(dataDir) && mark() === 'none');
    if (refreshed.status === 'failed') {
      log(`[lynox:backup] The newest backup is about to pass its age limit and a fresh one failed${backupFailureDetail(refreshed.error, 'unknown error')} — the newest stays, next attempt in an hour\n`);
    }
    // Only a mark that was read counts as an erasure: a file that cannot be read is a failure, and
    // the last backup is then the way back.
    const held = refreshed.status === 'disturbed' ? mark() : 'none';
    // Asked again: a restore may have started while the backup ran.
    if (manager.busy || replaced(dataDir)) return refreshed.status === 'failed' ? 'failed' : 'waited';
    const at = new Date();
    // The retention the manager was built with: a changed setting applies from the next start.
    const pruned = manager.pruneBackups();
    if (pruned > 0) log(`[lynox] Removed ${String(pruned)} backup(s) older than the retention period\n`);
    if (refreshed.status === 'failed') return 'failed';
    if (held === 'unreadable') {
      log('[lynox:backup] A fresh backup is due and could not be made: engine.db cannot be read — the newest stays, next attempt in an hour\n');
      return 'failed';
    }
    if (held === 'open') {
      // The bound goes before having a backup, but not before the operator could hear of it.
      const removed = blockedFor >= BACKUP_BLOCKED_NOTICE_MS ? manager.removePastBound(at) : 0;
      log(removed > 0
        ? `[lynox:backup] Removed ${String(removed)} backup(s) at their age limit without a fresh one: the open deletion of a store connection's data holds it back. A fresh one follows once the deletion has finished\n`
        : '[lynox:backup] A fresh backup is due, and the open deletion of a store connection\'s data holds it back — the newest backup goes at its age limit all the same\n');
      return 'blocked';
    }
    if (refreshed.status === 'disturbed') return 'waited';
    const past = manager.pastBound(at);
    if (past > 0) {
      log(`[lynox:backup] ${String(past)} backup(s) past their age limit could not be removed, next attempt in an hour\n`);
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
  if (outcome === 'ok') return { cleanAt: now, failed: false, blockedSince: null };
  // A round that waited says nothing new about an earlier one.
  if (outcome === 'waited') return state;
  return { cleanAt: state.cleanAt, failed: true, blockedSince: outcome === 'blocked' ? state.blockedSince ?? now : null };
}

/** The `engine.backup_retention` word of the health body. */
export function backupRetentionState(state: BackupAgeSweepState, now: number): BackupRetentionState {
  return state.failed || now - state.cleanAt > BACKUP_AGE_STALL_MS ? 'stalled' : 'ok';
}
