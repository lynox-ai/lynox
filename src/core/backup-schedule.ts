/**
 * The backup plan an owner sets on the Backups page: off, daily or weekly. The plan is the one
 * trigger with effect `backup`; there is no second copy in the config. The page's save is the only
 * path that writes such a trigger ({@link TaskManager.setBackupPlan}), and its save is the owner's
 * confirmation: the trigger carries `confirmed_at` from that save, and every other path that could
 * edit, confirm, pause or delete it refuses (`TriggerLockedError`). A backup trigger without that
 * stamp does not run (`ACCEPTS_SQL` in trigger-store.ts).
 *
 * The times are UTC, like every cron here (`nextOccurrence`).
 */

export type BackupPlan = 'off' | 'daily' | 'weekly';

/** The cron of each plan that runs. Fixed: the page offers no free cron, so a plan cannot fill the
 *  disk with backups every minute. */
export const BACKUP_PLAN_CRON: Readonly<Record<Exclude<BackupPlan, 'off'>, string>> = Object.freeze({
  daily: '0 3 * * *',
  weekly: '0 3 * * 0',
});

export function isBackupPlan(value: unknown): value is BackupPlan {
  return value === 'off' || value === 'daily' || value === 'weekly';
}

/** The plan a backup trigger's cron stands for, or undefined for a cron no plan writes. */
export function planOfCron(cron: string | null | undefined): Exclude<BackupPlan, 'off'> | undefined {
  if (cron === BACKUP_PLAN_CRON.daily) return 'daily';
  if (cron === BACKUP_PLAN_CRON.weekly) return 'weekly';
  return undefined;
}

/** What the Backups page shows. `confirmed` is false only for a backup trigger that no save of
 *  the page wrote; it does not run, and the page offers to save a plan over it. */
export interface BackupPlanState {
  readonly plan: BackupPlan;
  readonly confirmed: boolean;
  readonly nextRunAt: string | null;
}

/** Thrown when the plan is set on an instance the hosting provider runs: its backups are the
 *  provider's, and a second schedule would only fill the disk. */
export class BackupPlanManagedError extends Error {
  constructor() {
    super('Backups on this instance are made by the hosting provider. A backup plan cannot be set here.');
    this.name = 'BackupPlanManagedError';
  }
}
