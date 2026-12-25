/**
 * The backup plan on the Backups page: off, daily or weekly (`GET`/`PUT /api/backups/schedule`).
 * The engine keeps it as one trigger that only this page's save writes; the save is the owner's
 * confirmation, so the page asks once more before it sends a change.
 */

export type BackupPlan = 'off' | 'daily' | 'weekly';

export const BACKUP_PLANS: readonly BackupPlan[] = ['off', 'daily', 'weekly'];

/** What the page can show from the engine's answer: nothing (no answer it understands, so no
 *  control), a hosted instance (no plan, the provider makes the backups), or the plan. */
export type BackupPlanView =
	| { readonly kind: 'none' }
	| { readonly kind: 'managed' }
	| { readonly kind: 'plan'; readonly plan: BackupPlan; readonly nextRunAt: string | null;
	    /** False for a backup trigger no save of this page wrote: it does not run, and the page
	     *  offers to replace or remove it. */
	    readonly confirmed: boolean };

function isPlan(value: unknown): value is BackupPlan {
	return value === 'off' || value === 'daily' || value === 'weekly';
}

/** Reads the engine's answer. Anything it does not recognise shows no control: a control drawn
 *  from a guess would let a save replace a plan the page never read. */
export function readBackupPlan(body: unknown): BackupPlanView {
	if (body === null || typeof body !== 'object') return { kind: 'none' };
	const b = body as { managed?: unknown; plan?: unknown; nextRunAt?: unknown; confirmed?: unknown };
	if (b.managed === true) return { kind: 'managed' };
	if (b.managed !== false || !isPlan(b.plan)) return { kind: 'none' };
	return { kind: 'plan', plan: b.plan, nextRunAt: typeof b.nextRunAt === 'string' ? b.nextRunAt : null, confirmed: b.confirmed !== false };
}

/** The label of each plan. */
export function planLabelKey(plan: BackupPlan): string {
	return `backups.plan_${plan}`;
}

/** The sentence the page asks with before it saves `plan`. */
export function planConfirmKey(plan: BackupPlan): string {
	return `backups.plan_confirm_${plan}`;
}

/** The engine's schedule for each plan (`BACKUP_PLAN_CRON` in the engine's backup-schedule.ts):
 *  03:00 UTC, every day or on Sunday. */
const PLAN_UTC_HOUR = 3;
const PLAN_UTC_WEEKDAY = 0;

/** The next run of `plan` after `now`, as the engine's cron would take it. */
export function nextPlanRun(plan: 'daily' | 'weekly', now: Date): Date {
	const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), PLAN_UTC_HOUR));
	if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
	if (plan === 'weekly') next.setUTCDate(next.getUTCDate() + ((PLAN_UTC_WEEKDAY - next.getUTCDay() + 7) % 7));
	return next;
}

/** The time and weekday the question names, in the browser's own time zone: 03:00 UTC is neither
 *  night nor Sunday everywhere, so the sentence says when that is where the owner is. */
export function planConfirmVars(plan: 'daily' | 'weekly', now: Date, locale: string, timeZone?: string): { time: string; weekday: string } {
	const at = nextPlanRun(plan, now);
	const zone = timeZone === undefined ? {} : { timeZone };
	return {
		time: at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', ...zone }),
		weekday: at.toLocaleDateString(locale, { weekday: 'long', ...zone }),
	};
}

/** The cron of the plan a backup trigger holds, read back to the plan; anything else is not a plan. */
export function planOfBackupCron(cron: string | null | undefined): 'daily' | 'weekly' | undefined {
	if (cron === '0 3 * * *') return 'daily';
	if (cron === '0 3 * * 0') return 'weekly';
	return undefined;
}
