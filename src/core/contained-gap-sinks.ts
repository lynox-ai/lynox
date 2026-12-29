/**
 * Two sinks a store connection's erasure runs (`containment-erasure.ts`) for what its contained
 * chats left outside the chats themselves: the mails their runs queued for the owner's approval,
 * and the plans and workflows those chats made and only they wrote. A user's own delete of one
 * chat runs neither (`connectionOnly`): it never erased these, and a queued mail or a saved plan
 * is the owner's to keep while the store's data stays.
 */
import type Database from 'better-sqlite3';
import type { ContainedSink, ContainedSinkCtx, ContainedSinkIds, ContainedSinkRegistry } from './contained-sinks.js';
import { APPROVAL_CLAIM_STALE_MS } from './approval-store.js';
import type { ContentChatKind } from './content-chats.js';
import { erasedPlanIds, workflowIsErased } from './erased-plans.js';

/** The names of these sinks, in the order they are registered. */
export const CONTAINED_GAP_SINKS = ['approvals', 'contained-plans'] as const;

/** The stores these sinks reach, on the connection the engine transaction runs on. Each answers `null` when it is not open. */
export interface ContainedGapStores {
  readonly triggers: () => { remove(id: string): boolean } | null;
  /** Deletes the workflow with exactly this id, as the owner's delete does (`WorkflowStore.removeExact`). */
  readonly workflows: () => { removeExact(id: string): boolean } | null;
  /** The clock the in-flight check reads; the wall clock when absent. */
  readonly now?: (() => number) | undefined;
}

/** The plans and workflows a store connection's erasure deletes, and how many it keeps. */
export interface ContainedPlanRows {
  /** Made from a chat and written only by chats among the erased ones. */
  readonly only: ReadonlyArray<{ readonly kind: ContentChatKind; readonly id: string }>;
  /**
   * Kept although an erased chat wrote into them: another chat also wrote them, or none made
   * them (the owner's own, or one from before that was recorded), or they run a workflow that is
   * erased and take its chats. Their words stay, hidden from every reader but the owner.
   */
  readonly kept: number;
  /** The plans whose runs carry what an erased row said: the erased plans, and the plans that run an erased workflow. */
  readonly planIds: readonly string[];
}

/**
 * The plans (`trigger`) and workflows some chat among `threads` wrote (`content-chats.ts`). One is
 * erased when a chat made it (`created_from_chat`, engine.db v100) and every chat that wrote it
 * is among `threads`; any other is kept. A write from no chat records no chat, so the owner's own
 * plan a contained chat later edited is kept by its maker, not erased with the chat. Read whole:
 * the link table has no index by chat.
 */
export function containedPlanRows(db: Database.Database, threads: readonly string[]): ContainedPlanRows {
  if (threads.length === 0) return { only: [], kept: 0, planIds: [] };
  const ours = new Set(threads);
  const rows = db.prepare('SELECT kind, row_id AS id, thread_id AS thread FROM content_chats').all() as Array<{ kind: ContentChatKind; id: string; thread: string }>;
  // A kind holds no ':', so the key is the row's own.
  const byRow = new Map<string, { kind: ContentChatKind; id: string; ours: boolean; others: boolean }>();
  for (const r of rows) {
    const key = `${r.kind}:${r.id}`;
    const e = byRow.get(key) ?? { kind: r.kind, id: r.id, ours: false, others: false };
    if (ours.has(r.thread)) e.ours = true;
    else e.others = true;
    byRow.set(key, e);
  }
  const madeFromChat = (kind: ContentChatKind, id: string): boolean | null => {
    const row = db.prepare(`SELECT created_from_chat AS c FROM ${kind === 'trigger' ? 'triggers' : 'workflows'} WHERE id = ?`).get(id) as { c: number | null } | undefined;
    return row === undefined ? null : row.c === 1;
  };
  const only: Array<{ kind: ContentChatKind; id: string }> = [];
  const keptKeys = new Set<string>();
  for (const [key, e] of byRow) {
    if (!e.ours) continue;
    const made = madeFromChat(e.kind, e.id);
    // Links of a row that is gone (a workflow deleted while it had runs keeps them): nothing to erase or keep.
    if (made === null) continue;
    if (made && !e.others) only.push({ kind: e.kind, id: e.id });
    else keptKeys.add(key);
  }
  const erasedWorkflows = only.filter((r) => r.kind === 'workflow').map((r) => r.id);
  const erasedTriggers = new Set(only.filter((r) => r.kind === 'trigger').map((r) => r.id));
  const planIds = new Set(erasedTriggers);
  for (const wf of erasedWorkflows) {
    for (const p of db.prepare("SELECT id FROM triggers WHERE target_workflow_id = ? AND effect = 'run_workflow'").all(wf) as Array<{ id: string }>) {
      planIds.add(p.id);
      // It takes the workflow's chats and stays (`WorkflowStore._delete`): kept, unless erased itself.
      if (!erasedTriggers.has(p.id)) keptKeys.add(`trigger:${p.id}`);
    }
  }
  only.sort((a, b) => (a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.kind === 'workflow' ? -1 : 1));
  return { only, kept: keptKeys.size, planIds: [...planIds].sort() };
}

interface ApprovalRow {
  readonly id: string;
  readonly status: string;
  readonly claimed_at: string | null;
  readonly run: unknown;
  readonly root: unknown;
  readonly thread: unknown;
  readonly plan: unknown;
}

/**
 * The approval entries a run or a chat among `ids` filed, or the run of a plan an erasure recorded
 * before it deleted anything (`erasedPlanIds`): a plan it deletes, or one that runs a workflow it
 * deletes. That run's instruction is the erased row's words, and its thread is not contained, so
 * only the entry's plan names it. The record, not the plans still there, says which: a plan that
 * is gone is still named by it, and the queue refuses any later mail that names one. Only the
 * entry's origin names any of them (`Agent._fileApproval`), and it has no index: the table is read
 * whole. It stays small (an entry expires, and the sweep purges it 30 days on). An origin that does
 * not parse names none. `morePlans` adds plans no erasure recorded yet: a copy of the stores
 * leaves out the plans of chats that are only contained (`contained-copy.ts`); the live sink passes none.
 */
export function containedApprovals(
  db: Database.Database,
  ids: Pick<ContainedSinkIds, 'runs' | 'threads'>,
  morePlans: readonly string[] = [],
): Array<{ id: string; status: string; claimedAt: string | null }> {
  const plans = new Set([...erasedPlanIds(db), ...morePlans]);
  if (ids.runs.length === 0 && ids.threads.length === 0 && plans.size === 0) return [];
  const runs = new Set(ids.runs);
  const threads = new Set(ids.threads);
  const isIn = (v: unknown, set: ReadonlySet<string>): boolean => typeof v === 'string' && set.has(v);
  const field = (path: string): string => `CASE WHEN json_valid(origin_json) THEN json_extract(origin_json, '${path}') END`;
  const rows = db.prepare(`SELECT id, status, claimed_at,
      ${field('$.runId')} AS run, ${field('$.rootRunId')} AS root,
      ${field('$.threadId')} AS thread, ${field('$.triggerId')} AS plan
    FROM approval_entries`).all() as ApprovalRow[];
  return rows
    .filter((r) => isIn(r.run, runs) || isIn(r.root, runs) || isIn(r.thread, threads) || isIn(r.plan, plans))
    .map((r) => ({ id: r.id, status: r.status, claimedAt: r.claimed_at }));
}

/**
 * The entries among {@link containedApprovals} whose mail is being sent now: `executing`, claimed
 * less than {@link APPROVAL_CLAIM_STALE_MS} ago. The erasure waits for them, so a send that
 * happens keeps its outcome until the executor records it; past that time the sweep counts the
 * claim as lost anyway (`unknown`), and the erasure goes on.
 */
export function approvalsInFlight(db: Database.Database, ids: Pick<ContainedSinkIds, 'runs' | 'threads'>, now: number): string[] {
  return containedApprovals(db, ids)
    .filter((r) => r.status === 'executing' && Date.parse(r.claimedAt ?? '') + APPROVAL_CLAIM_STALE_MS > now)
    .map((r) => r.id)
    .sort();
}

/** How many ids one `IN (…)` takes. */
const CHUNK = 500;

export function registerContainedGapSinks(registry: ContainedSinkRegistry, stores: ContainedGapStores): void {
  for (const sink of containedGapSinks(stores)) registry.register(sink);
}

function containedGapSinks(stores: ContainedGapStores): ContainedSink[] {
  return [
    {
      // The mails the contained chats' runs queued (and the runs of the plans erased with them):
      // an entry's payload holds the recipients, the subject and the body, which can quote what
      // the run read from the store. Deleted in every state; the schema keeps an entry from being
      // blanked (`approval_entries_written_once`). The erasure waited for one being sent before the
      // stages began, and one claimed since then fails this step: the next attempt waits for it.
      name: 'approvals',
      reads: ['runs', 'threads'],
      connectionOnly: true,
      target: { kind: 'tx', db: 'engine' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        const now = stores.now?.() ?? Date.now();
        if (approvalsInFlight(tx, ctx.containerIds, now).length > 0) throw new Error('a queued mail is being sent');
        const ids = containedApprovals(tx, ctx.containerIds).map((r) => r.id);
        let n = 0;
        for (let i = 0; i < ids.length; i += CHUNK) {
          const part = ids.slice(i, i + CHUNK);
          n += tx.prepare(`DELETE FROM approval_entries WHERE id IN (${part.map(() => '?').join(',')})`).run(...part).changes;
        }
        return n;
      },
    },
    {
      // The plans and workflows a contained chat made and only contained chats wrote: their title,
      // steps and instruction can quote the store. Deleted as the owner's delete does it, so a
      // workflow's plans take its chats along and the link rows go with the row. Every other row an
      // erased chat wrote into stays (the erasure counts it as kept); its words stay hidden from
      // every reader but the owner, as a gone chat that wrote them hides them (`planChatUnreadable`).
      // The link rows never go on their own: that would show the words again. A trigger a run
      // holds now is deleted all the same; the run's later writes to it find no row, and the queue
      // refuses its mails. Only plans and workflows the erasure recorded before (`erasedPlanIds`,
      // `erased_workflows`) go: one found here that it did not record fails the step, and the next
      // attempt records it first.
      name: 'contained-plans',
      reads: ['threads'],
      connectionOnly: true,
      target: { kind: 'tx', db: 'engine' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        const { only, planIds } = containedPlanRows(tx, ctx.containerIds.threads);
        if (only.length === 0) return 0;
        const recorded = erasedPlanIds(tx);
        if (planIds.some((p) => !recorded.has(p))) throw new Error('a plan to erase was not recorded');
        // The same for its workflows (`erased_workflows`): no run of one may start or take a step
        // from the moment it is recorded until its row goes, so one found here that was not recorded
        // first fails the step too.
        if (only.some((r) => r.kind === 'workflow' && !workflowIsErased(tx, r.id))) throw new Error('a workflow to erase was not recorded');
        const triggers = stores.triggers();
        const workflows = stores.workflows();
        if (triggers === null || workflows === null) throw new Error('the plans are not open');
        let n = 0;
        for (const row of only) if (row.kind === 'workflow' && workflows.removeExact(row.id)) n++;
        for (const row of only) if (row.kind === 'trigger' && triggers.remove(row.id)) n++;
        return n;
      },
    },
  ];
}
