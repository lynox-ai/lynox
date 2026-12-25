import type { EngineDb } from './engine-db.js';
import type { Containment } from './containment.js';

/**
 * The shop chat a clean planner chat was opened from (`planner_origin`, engine.db v102).
 *
 * The server writes the row once, when the planner's first run names that chat and its checks pass
 * (the chat is contained, the person may read it, the planner is new). A bulk run planned in the
 * planner (`bulk_runs.created_by`, or `planning_thread_id` for a sub-agent's or a workflow step's run)
 * is shown in that chat through this row; no id the client or the
 * model sends afterwards changes it (the table refuses an update, and a second write is ignored).
 */
export function recordPlannerOrigin(db: EngineDb, plannerThreadId: string, originThreadId: string, now: Date = new Date()): boolean {
  if (plannerThreadId === '' || originThreadId === '' || plannerThreadId === originThreadId) return false;
  const r = db.getDb()
    .prepare('INSERT OR IGNORE INTO planner_origin (thread_id, origin_thread_id, created_at) VALUES (?, ?, ?)')
    .run(plannerThreadId, originThreadId, now.toISOString());
  return r.changes === 1;
}

/** The chat a planner was recorded as opened from, or `null`. */
export function plannerOriginOf(db: EngineDb, plannerThreadId: string): string | null {
  const row = db.getDb()
    .prepare('SELECT origin_thread_id FROM planner_origin WHERE thread_id = ?')
    .get(plannerThreadId) as { origin_thread_id: string } | undefined;
  return row?.origin_thread_id ?? null;
}

/**
 * Whether a run was planned in a planner chat opened from a shop chat: only what the person wrote
 * or copied went into that chat, and a copy can hold text from orders or customers. The notice
 * before its approval says so in its own words. A record that cannot be read counts as such a
 * planner, so the notice is shown rather than left out.
 */
export function plannedFromShopChat(db: EngineDb | null, planningThreadId: string | null): boolean {
  if (planningThreadId === null || planningThreadId === '') return false;
  if (db === null) return true;
  try { return plannerOriginOf(db, planningThreadId) !== null; } catch { return true; }
}

/**
 * Whether the values a run writes can come from shop data, so that the notice before its approval
 * says they become public, may hold text from orders or customers, and stay after disconnecting.
 * Two ways: the run was planned in a chat that read shop data, or the run itself is contained
 * because what it reads (its source rows, its target collection, its rule) carries a shop's stamp,
 * planned in a clean chat or in none. An unreadable containment store counts as shop data: the
 * notice is shown rather than left out.
 */
export function valuesFromShopData(containment: Pick<Containment, 'isContained'> | null, planningThreadId: string | null, runId: string): boolean {
  if (containment === null) return true;
  const threadId = planningThreadId === null || planningThreadId === '' ? undefined : planningThreadId;
  try { return containment.isContained({ threadId, bulkRunId: runId }); } catch { return true; }
}
