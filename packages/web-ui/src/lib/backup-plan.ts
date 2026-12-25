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
