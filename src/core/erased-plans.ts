/**
 * The plans a store connection's erasure deletes, or whose runs carry the words of a workflow it
 * deletes, as the erasure records them before it deletes anything (`containment-erasure.ts`). A
 * run of such a plan may still be going when its plan goes, and what it queues afterwards names
 * the plan alone. So the queue refuses a mail that names one of them, filed or approved
 * (`ApprovalStore`), and the erasure removes every queued mail that names one, by this record and
 * by nothing read later, when the plan's row is gone.
 */
import type Database from 'better-sqlite3';

/** The step of an erasure's `sinks_json` whose `held` lists those plans. */
export const ERASED_PLANS = 'erased-plans';

/**
 * What a run of such a plan is recorded as when the worker refuses it at its start (`WorkerLoop`).
 * A fixed sentence with no word of the plan: its title and description are what the erasure
 * deletes, so nothing said of the refusal may carry them.
 */
export const ERASED_PLAN_RESULT = 'Not run: this plan is being deleted together with the data of a removed connection.';
/** The same refusal when the record could not be read: the plan may be one, so it does not run. */
export const ERASED_PLANS_UNREADABLE_RESULT = 'Not run: whether this plan is being deleted could not be checked right now.';

/**
 * The plans every erasure recorded (`ERASED_PLANS` in `containment_erasures.sinks_json`), the
 * released ones too: a plan id is never given again, so a plan once recorded stays refused. A row
 * whose record does not parse names none.
 */
export function erasedPlanIds(db: Database.Database): Set<string> {
  const ids = new Set<string>();
  const rows = db.prepare('SELECT sinks_json AS sinks FROM containment_erasures WHERE sinks_json IS NOT NULL').all() as Array<{ sinks: string }>;
  for (const r of rows) {
    let parsed: unknown;
    try { parsed = JSON.parse(r.sinks); } catch { continue; }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const step = (parsed as Record<string, unknown>)[ERASED_PLANS];
    if (typeof step !== 'object' || step === null) continue;
    const held = (step as { held?: unknown }).held;
    if (!Array.isArray(held)) continue;
    for (const id of held) if (typeof id === 'string' && id !== '') ids.add(id);
  }
  return ids;
}

/** Whether `triggerId` names a plan an erasure recorded ({@link erasedPlanIds}). */
export function planIsErased(db: Database.Database, triggerId: unknown): boolean {
  return typeof triggerId === 'string' && triggerId !== '' && erasedPlanIds(db).has(triggerId);
}
