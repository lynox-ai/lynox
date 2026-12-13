/**
 * The sinks only a store connection's erasure runs (`containment-erasure.ts`): its bulk runs and
 * what hangs on them in engine.db, the triggers that would run them, the audit rows of the
 * requests its chats' runs made, and the outliers the bulk ledger keeps in memory. A user's own
 * delete of one chat runs none of them (`connectionOnly`): it never erased these, and a bulk run
 * belongs to its connection, not to the chat that planned it.
 */
import type Database from 'better-sqlite3';
import type { ContainedSink, ContainedSinkCtx, ContainedSinkRegistry } from './contained-sinks.js';
import { bulkPreviewTriggerId } from './trigger-store.js';

/** The names of these sinks, in the order they are registered. */
export const STORE_ERASURE_SINKS = ['bulk-triggers', 'bulk-runs', 'audit-requests', 'bulk-outliers'] as const;

/** The stores these sinks reach. Each answers `null` when it is not open. */
export interface StoreErasureStores {
  /** engine.db's triggers, on the same connection the engine transaction runs on. */
  readonly triggers: () => { remove(id: string): boolean } | null;
  /** The bulk ledger, switched on or not: its outliers are held either way. */
  readonly bulkLedger: () => { forgetOutliers(runIds: readonly string[]): number } | null;
}

/** The trigger that writes a bulk run, and the one that previews it (`bulk-ledger.ts`). */
export function bulkTriggerIds(runId: string): readonly [string, string] {
  return [`bulk-${runId}`, bulkPreviewTriggerId(runId)];
}

/** How many ids one `IN (…)` takes. */
const CHUNK = 500;

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK));
  return out;
}

function deleteIn(tx: Database.Database, sql: (marks: string) => string, ids: readonly string[]): number {
  let n = 0;
  for (const part of chunks(ids)) n += tx.prepare(sql(part.map(() => '?').join(','))).run(...part).changes;
  return n;
}

export function registerStoreErasureSinks(registry: ContainedSinkRegistry, stores: StoreErasureStores): void {
  for (const sink of storeErasureSinks(stores)) registry.register(sink);
}

function storeErasureSinks(stores: StoreErasureStores): ContainedSink[] {
  return [
    {
      // The write and preview triggers of each bulk run: an armed one would run it again.
      // Removed through the trigger store, which takes the chats that wrote into a trigger with it;
      // its transaction nests in the engine transaction as a savepoint.
      name: 'bulk-triggers',
      reads: ['bulkRuns'],
      connectionOnly: true,
      target: { kind: 'tx', db: 'engine' },
      erase(ctx: ContainedSinkCtx): number {
        if (ctx.containerIds.bulkRuns.length === 0) return 0;
        const triggers = stores.triggers();
        if (triggers === null) throw new Error('the triggers are not open');
        let n = 0;
        for (const runId of ctx.containerIds.bulkRuns) for (const t of bulkTriggerIds(runId)) if (triggers.remove(t)) n++;
        return n;
      },
    },
    {
      // The runs themselves, not emptied as an idle run is (that keeps the row and writes the
      // markup values back): deleted, with their targets (cascade). The host probes they confirmed
      // have no key to the run and go by hand; a later run on the same host probes again. A run
      // planned from one of them, or superseding one, keeps its row and loses the link.
      name: 'bulk-runs',
      reads: ['bulkRuns'],
      connectionOnly: true,
      target: { kind: 'tx', db: 'engine' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        const ids = ctx.containerIds.bulkRuns;
        if (ids.length === 0) return 0;
        deleteIn(tx, (m) => `DELETE FROM bulk_host_probes WHERE run_id IN (${m})`, ids);
        return deleteIn(tx, (m) => `DELETE FROM bulk_runs WHERE id IN (${m})`, ids);
      },
    },
    {
      // The audit rows of what the connection's chats' runs requested, and of what its bulk runs
      // read and wrote (the bulk path records under the bulk run's id, `worker-loop.ts`
      // `bulkReadRecorder`, `bulkRunTrail`): their targets name the store's addresses. Rows of
      // other runs stay. Only a connection's erasure deletes them; a user's delete of one chat
      // leaves the audit trail as it is.
      name: 'audit-requests',
      reads: ['runs', 'bulkRuns'],
      connectionOnly: true,
      target: { kind: 'tx', db: 'engine' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        const ids = [...new Set([...ctx.containerIds.runs, ...ctx.containerIds.bulkRuns])];
        if (ids.length === 0) return 0;
        return deleteIn(tx, (m) => `DELETE FROM audit_log WHERE run_id IN (${m})`, ids);
      },
    },
    {
      // The outliers the ledger computed from a run's verdicts hold its hosts in clear, in memory.
      name: 'bulk-outliers',
      reads: ['bulkRuns'],
      connectionOnly: true,
      target: { kind: 'afterCommit' },
      afterCommit(ctx: ContainedSinkCtx): void {
        if (ctx.containerIds.bulkRuns.length === 0) return;
        stores.bulkLedger()?.forgetOutliers(ctx.containerIds.bulkRuns);
      },
    },
  ];
}
