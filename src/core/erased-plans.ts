/**
 * The plans a store connection's erasure deletes, or whose runs carry the words of a workflow it
 * deletes, as the erasure records them before it deletes anything (`containment-erasure.ts`). A
 * run of such a plan may still be going when its plan goes, and what it queues afterwards names
 * the plan alone. So the queue refuses a mail that names one of them, filed or approved
 * (`ApprovalStore`), and the erasure removes every queued mail that names one, by this record and
 * by nothing read later, when the plan's row is gone. The record is a table of its own
 * (`erased_plans`), apart from the erasure's progress (`sinks_json`): a progress record that does
 * not read costs a step run again, never a plan let through.
 */
import type Database from 'better-sqlite3';

/** The step of an erasure's `sinks_json` that counts those plans; the plans are in `erased_plans`. */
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
 * Records `planIds` as plans erasure `erasureId` deletes (`erased_plans`). The record only grows:
 * a plan it holds is never released, and a plan id is never given again.
 */
export function recordErasedPlanIds(db: Database.Database, erasureId: string, planIds: readonly string[]): void {
  const insert = db.prepare('INSERT OR IGNORE INTO erased_plans (erasure_id, plan_id) VALUES (?, ?)');
  for (const planId of planIds) if (planId !== '') insert.run(erasureId, planId);
}

/** The plans erasure `erasureId` recorded, sorted. */
export function plansOfErasure(db: Database.Database, erasureId: string): string[] {
  return (db.prepare('SELECT plan_id FROM erased_plans WHERE erasure_id = ? ORDER BY plan_id').all(erasureId) as Array<{ plan_id: string }>).map((r) => r.plan_id);
}

/**
 * The plans every erasure recorded, the released ones too. What an erasure reads to delete more:
 * the queued mails that name one, the plans it may delete. An erasure whose plans are unknown
 * (`erased_plans_unknown`) adds none here; the gates hold every plan back for it
 * ({@link planIsErased}).
 */
export function erasedPlanIds(db: Database.Database): Set<string> {
  return new Set((db.prepare('SELECT DISTINCT plan_id FROM erased_plans').all() as Array<{ plan_id: string }>).map((r) => r.plan_id));
}

/** What {@link planIsErased} throws while an erasure's plans are unknown. Names that erasure, no plan. */
const UNREADABLE_RECORD = 'an erasure record of the plans it deletes does not read';

/**
 * Whether `triggerId` names a plan an erasure recorded: the gates' question (the queue's filing,
 * approval and claim; every start of a plan by the worker). Throws while it is not recorded and an
 * erasure's plans are unknown (`erased_plans_unknown`, from a record that did not read when the
 * plans moved into their own table): the plan may be one, so the gate holds it back, and a plan
 * that is due stays due until the mark is cleared. The mark is cleared by hand only, once the
 * erasure's plans are in `erased_plans`: a row of `erased_plans_unknown` deleted before that lets
 * them through.
 */
export function planIsErased(db: Database.Database, triggerId: unknown): boolean {
  if (typeof triggerId !== 'string' || triggerId === '') return false;
  if (db.prepare('SELECT 1 FROM erased_plans WHERE plan_id = ? LIMIT 1').get(triggerId) !== undefined) return true;
  const unknown = db.prepare('SELECT erasure_id FROM erased_plans_unknown ORDER BY erasure_id LIMIT 1').get() as { erasure_id: string } | undefined;
  if (unknown !== undefined) throw new Error(`${UNREADABLE_RECORD} (erasure ${unknown.erasure_id})`);
  return false;
}

/**
 * Records `workflowIds` as saved workflows erasure `erasureId` deletes (`erased_workflows`), in the
 * transaction that records its plans. Like the plans, the record only grows.
 */
export function recordErasedWorkflowIds(db: Database.Database, erasureId: string, workflowIds: readonly string[]): void {
  const insert = db.prepare('INSERT OR IGNORE INTO erased_workflows (erasure_id, workflow_id) VALUES (?, ?)');
  for (const workflowId of workflowIds) if (workflowId !== '') insert.run(erasureId, workflowId);
}

/** The saved workflows erasure `erasureId` recorded, sorted. */
export function workflowsOfErasure(db: Database.Database, erasureId: string): string[] {
  return (db.prepare('SELECT workflow_id FROM erased_workflows WHERE erasure_id = ? ORDER BY workflow_id').all(erasureId) as Array<{ workflow_id: string }>).map((r) => r.workflow_id);
}

/**
 * Whether `workflowId` names a saved workflow an erasure recorded: what a run of it reads at its
 * start and before each step (`run-source.ts`). Throws when the record cannot be read; the run then
 * does not start, or stops before its next step. The plans' mark of unknown plans
 * (`erased_plans_unknown`) holds no workflow back: a plan that runs one is held by the plan gate.
 */
export function workflowIsErased(db: Database.Database, workflowId: string): boolean {
  if (workflowId === '') return false;
  return db.prepare('SELECT 1 FROM erased_workflows WHERE workflow_id = ? LIMIT 1').get(workflowId) !== undefined;
}
