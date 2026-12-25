/**
 * Erasing the content of chats: one path for the user's own delete of a chat and for the erasure
 * of a store connection's data (`containment-erasure.ts`).
 *
 * The order is the same for both: the `own` sinks first (what was learned in the chats is marked
 * as coming from a deleted chat), then one transaction in engine.db, then one in history.db, which
 * deletes the chats, then what follows the commit (questions withdrawn, workflow outputs forgotten,
 * debug captures unlinked). A failure before the history transaction committed leaves every chat
 * there, so the user's delete can be asked again and runs every step again; the erasure run keeps
 * each sink's state in its record and resumes from there.
 *
 * A question chat (the chat a scheduled workflow asks its owner in, `workflow-questions.ts`) is
 * not reached from another chat: such a workflow is never started from one, and `runManifest`
 * refuses a run that would be both (`questionWait` with a chat origin or a parent run). Deleting
 * a chat leaves every question chat as it is.
 *
 * Neither caller touches `contained` or its history.db copy: a chat that was contained stays
 * recorded as contained, ids only, after its content is gone.
 */
import type Database from 'better-sqlite3';
import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getLynoxDir } from './config.js';
import { processErrorText } from './error-egress.js';
import { blankRunHistoryRows, reachedRunHistory } from './connection-erasure.js';
import {
  NO_CONTAINED_IDS, type ContainedAfterCommitSink, type ContainedOwnSink, type ContainedSink, type ContainedSinkCtx,
  type ContainedSinkIds, type ContainedSinkRegistry, type ContainedTxSink,
} from './contained-sinks.js';
import { rawWireSinkDir, wireSinkDir } from './wire-capture.js';

/** A sink that failed in parts; `parts` name each part that did, for the caller's answer. */
export class ContainedSinkError extends Error {
  constructor(readonly parts: readonly string[]) {
    super(parts.join('; '));
    this.name = 'ContainedSinkError';
  }
}

/** The stores the built-in sinks erase in. Each getter answers `null` when its store is not open. */
export interface ThreadContentStores {
  readonly knowledgeLayer: () => { markThreadDeleted(threadId: string): number } | null;
  /** May throw: the durable store is on disk but could not be opened, so its entries cannot be reached. */
  readonly durableStore: () => Promise<{ markThreadDeleted(threadId: string): number } | null>;
  readonly threadStore: () => { deleteThread(id: string): void; getThread(id: string): unknown | undefined } | null;
  readonly promptStore: () => { withdrawForDeletedThread(sessionId: string, includeParked?: boolean): number } | null;
  /** The environment the debug capture directories are read from. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** What {@link durableStoreForRemoval} reads of the engine. */
export interface DurableStoreSource {
  getKnowledgeStore(): import('./knowledge-store.js').KnowledgeStore | null;
  getEngineDb(): import('./engine-db.js').EngineDb | null;
  getSubjectStore(): import('./subject-store.js').SubjectStore | null;
  getSecretStore(): import('./secret-store.js').SecretStore | null;
  getThreadStore(): import('./thread-store.js').ThreadStore | null;
  getDataStore(): import('./data-store.js').DataStore | null;
}

/**
 * The durable store a removal has to reach: the open one, or one opened on engine.db while
 * durable memory is off (entries seeded while it was on are still there). Null only when there
 * is no engine.db file, so nothing to reach. Throws when engine.db is on disk but did not open
 * at boot: the entries are still in it, and a removal that skipped them would answer as done.
 */
export async function durableStoreForRemoval(engine: DurableStoreSource): Promise<import('./knowledge-store.js').KnowledgeStore | null> {
  const open = engine.getKnowledgeStore();
  if (open) return open;
  const engineDb = engine.getEngineDb();
  if (!engineDb) {
    if (existsSync(join(getLynoxDir(), 'engine.db'))) throw new Error('engine.db did not open at boot, so its entries could not be reached');
    return null;
  }
  const { SubjectStore, makeSubjectExternalRefs } = await import('./subject-store.js');
  const { KnowledgeStore } = await import('./knowledge-store.js');
  const store = new KnowledgeStore(engineDb, engine.getSubjectStore() ?? new SubjectStore(engineDb), engine.getSecretStore() ?? null);
  // The same two questions the engine's own store asks before private mode removes a subject the
  // chat created (does a thread or a table row still link it?), or the removal leaves it.
  store.setSubjectRefs(makeSubjectExternalRefs(engine.getThreadStore(), engine.getDataStore()));
  return store;
}

/** The names of the built-in sinks, in the order they are registered. */
export const THREAD_CONTENT_SINKS = [
  'memory-source', 'run-content', 'threads', 'wire-snapshots', 'prompts', 'pipeline-memory', 'wire-sink-files',
] as const;

/** Register the sinks every chat's content is erased through. */
export function registerThreadContentSinks(registry: ContainedSinkRegistry, stores: ThreadContentStores): void {
  for (const sink of threadContentSinks(stores)) registry.register(sink);
}

function threadContentSinks(stores: ThreadContentStores): ContainedSink[] {
  let forgetStates: ((threadId: string, workflowIds: readonly string[]) => number) | null = null;
  return [
    {
      // What was learned in the chats stays; its source is marked as a deleted chat instead of
      // pointing at a transcript that is gone. Each store is marked on its own; a failure in
      // either fails the sink, and running it again marks what is left (a marked row keeps its
      // stamp). Also while durable memory is off: entries seeded while it was on are still held.
      // The stores' own error text goes back to the owner as the route answered it before (a
      // lock, an I/O error, an engine.db that did not open: no chat content is in it).
      name: 'memory-source',
      reads: ['threads'],
      target: { kind: 'own', store: 'knowledge' },
      async erase(ctx: ContainedSinkCtx): Promise<number> {
        const failed: string[] = [];
        let marked = 0;
        const layer = stores.knowledgeLayer();
        if (layer) {
          try { for (const t of ctx.containerIds.threads) marked += layer.markThreadDeleted(t); } catch (err: unknown) {
            failed.push(`memories: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        try {
          const durable = await stores.durableStore();
          if (durable) for (const t of ctx.containerIds.threads) marked += durable.markThreadDeleted(t);
        } catch (err: unknown) {
          failed.push(`durable knowledge: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (failed.length > 0) throw new ContainedSinkError(failed);
        return marked;
      },
    },
    {
      // The runs stay as rows, because they are the cost ledger, but their content goes: prompts,
      // answers, tool inputs and outputs, step results, the questions asked, and what the runs
      // they spawned and the workflows they started wrote. What a run still going writes later is
      // blanked as it lands (`deleted-chat-guard.ts`).
      name: 'run-content',
      reads: ['threads'],
      target: { kind: 'tx', db: 'history' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        if (ctx.containerIds.threads.length === 0) return 0;
        return blankRunHistoryRows(tx, { threadIds: ctx.containerIds.threads, deletedChat: true }).rows;
      },
    },
    {
      // The chats.
      name: 'threads',
      reads: ['threads'],
      target: { kind: 'tx', db: 'history' },
      erase(ctx: ContainedSinkCtx): number {
        const threadStore = stores.threadStore();
        if (threadStore === null) throw new Error('the chat store is not open');
        let deleted = 0;
        // A chat its user deleted already is still marked deleted again: that is a no-op.
        for (const t of ctx.containerIds.threads) {
          if (threadStore.getThread(t) !== undefined) deleted += 1;
          threadStore.deleteThread(t);
        }
        return deleted;
      },
    },
    {
      // What the debug capture stored of the requests those runs sent.
      name: 'wire-snapshots',
      reads: ['runs'],
      target: { kind: 'tx', db: 'history' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        const del = tx.prepare('DELETE FROM wire_snapshots WHERE run_id = ?');
        let removed = 0;
        for (const r of ctx.containerIds.runs) removed += del.run(r).changes;
        return removed;
      },
    },
    {
      // A run still waiting on a question in these chats could only be answered there. Its
      // question is withdrawn, so the run ends with that reason instead of waiting out the TTL.
      // A step of a workflow the chats started asks under the workflow run's id. A question
      // store that did not open fails the step: its questions are still there, and the step
      // stays owed until it opens.
      name: 'prompts',
      reads: ['threads', 'pipelines'],
      target: { kind: 'afterCommit' },
      afterCommit(ctx: ContainedSinkCtx): void {
        const promptStore = stores.promptStore();
        if (promptStore === null) throw new ContainedSinkError(['the question store is not open']);
        const failed: string[] = [];
        for (const session of new Set([...ctx.containerIds.threads, ...ctx.containerIds.pipelines])) {
          try { promptStore.withdrawForDeletedThread(session, true); } catch (err: unknown) {
            failed.push(`${session.slice(0, 8)}: ${processErrorText(err)}`);
          }
        }
        if (failed.length > 0) throw new ContainedSinkError(failed);
      },
    },
    {
      // A retry reads a workflow's step outputs from memory, not from history.db: those go too.
      name: 'pipeline-memory',
      reads: ['threads', 'workflows'],
      target: { kind: 'afterCommit' },
      // Loaded before anything is erased, so nothing after the commit awaits.
      async prepare(): Promise<void> {
        if (forgetStates === null) forgetStates = (await import('../tools/builtin/pipeline.js')).forgetExecutedStatesOfChat;
      },
      afterCommit(ctx: ContainedSinkCtx): void {
        if (forgetStates === null) throw new Error('the workflow module was not loaded');
        for (const t of ctx.containerIds.threads) forgetStates(t, ctx.containerIds.workflows);
      },
    },
    {
      // The debug capture's files of those runs, when it was on (`wire-capture.ts`).
      name: 'wire-sink-files',
      reads: ['runs'],
      target: { kind: 'afterCommit' },
      afterCommit(ctx: ContainedSinkCtx): void {
        if (ctx.containerIds.runs.length === 0) return;
        const env = stores.env ?? process.env;
        const failed: string[] = [];
        for (const [dir, prefix] of [[wireSinkDir(env), 'wire'], [rawWireSinkDir(env), 'raw']] as const) {
          let names: string[];
          try {
            // A directory that is a link is not read: the capture refuses to write into one, too.
            if (!lstatSync(dir).isDirectory()) continue;
            names = readdirSync(dir);
          } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
            failed.push(`${prefix}: ${processErrorText(err)}`);
            continue;
          }
          const runs = new Set(ctx.containerIds.runs.map((r) => `${prefix}-${(r || 'norun').replace(/[^A-Za-z0-9_-]/g, '_')}-t`));
          for (const name of names) {
            const at = name.lastIndexOf('-t');
            if (at < 0 || !runs.has(name.slice(0, at + 2))) continue;
            try { unlinkSync(join(dir, name)); } catch (err: unknown) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(`${prefix}: ${processErrorText(err)}`);
            }
          }
        }
        if (failed.length > 0) throw new ContainedSinkError(failed);
      },
    },
  ];
}

/** What became of one sink in one erasure. */
export interface ContainedSinkOutcome {
  readonly name: string;
  readonly state: 'done' | 'failed';
  readonly count: number;
  /** The failure's parts, for the caller's own answer or log. */
  readonly failed?: readonly string[] | undefined;
  /** What a sink that is `done` ran over: the lists it reads, as they were. */
  readonly covered?: SinkCoverage | undefined;
  /** What a sink that is `done` left in place for the owner to look at, by id (`ContainedSinkReport.kept`). */
  readonly kept?: readonly string[] | undefined;
}

/** The ids a sink ran over, by list. */
export type SinkCoverage = Partial<Record<keyof ContainedSinkIds, readonly string[]>>;

export type ThreadErasureResult =
  /** Every sink ran; an `afterCommit` sink may still have failed (its outcome says so). */
  | { readonly ok: true; readonly sinks: readonly ContainedSinkOutcome[]; readonly ids: ContainedSinkIds }
  /**
   * Stopped at `stage`: nothing of that stage or later was erased, and every chat is still there.
   * `reach` is reading the ids or loading a sink. Before the own sinks it stops with nothing
   * touched; the second read comes after them, so a `reach` from it may follow memories already
   * marked as from a deleted chat (running again marks nothing twice). `failed` names the own sinks' parts; any other
   * failure is handed back as `error`, for the caller to reduce before it writes it anywhere.
   */
  | { readonly ok: false; readonly stage: 'reach' | 'own' | 'history' | 'engine'; readonly sinks: readonly ContainedSinkOutcome[]; readonly failed: readonly string[]; readonly error?: unknown; readonly ids: ContainedSinkIds };

/**
 * What to erase. `containerIds` as a function is read twice: once for the own sinks, and again
 * right before the transactions with no await in between, so a run a chat started while the own
 * sinks were awaited is reached by the transactions too. The two reads are joined: the set only
 * grows.
 */
export interface ThreadErasureInput {
  readonly kind: string;
  readonly connectionId: string | null;
  readonly containerIds: ContainedSinkIds | (() => ContainedSinkIds);
  /** Handed to the sinks as {@link ContainedSinkCtx.recordKept}. */
  readonly recordKept?: ContainedSinkCtx['recordKept'];
}

export interface ThreadErasureOptions {
  /** What each sink ran over in an attempt before; one that covers today's ids is not run again. */
  readonly covered?: Readonly<Record<string, SinkCoverage>> | undefined;
  /**
   * After each stage finished: the own sinks, the engine transaction, the history transaction.
   * Called with the ids as they are now (read again before the transactions).
   */
  readonly onStage?: ((stage: 'own' | 'engine' | 'history', sinks: readonly ContainedSinkOutcome[], ids: ContainedSinkIds) => void) | undefined;
  /**
   * Inside the history transaction, after its sinks: `afterCommit` names the sinks that run after
   * the commit. A throw rolls the transaction back like a sink's. Runs only when the history
   * transaction runs.
   */
  readonly inHistoryTx?: ((tx: Database.Database, ids: ContainedSinkIds, afterCommit: readonly string[]) => void) | undefined;
}

/**
 * The ids a set of chats reaches, for {@link eraseThreads}: the chats, the runs and workflow
 * runs they made or reached in history.db, and the workflows executed.
 */
export function threadErasureIds(historyDb: Database.Database, threadIds: readonly string[], bulkRuns: readonly string[] = []): ContainedSinkIds {
  const reached = reachedRunHistory(historyDb, threadIds);
  return unionIds(NO_CONTAINED_IDS, { threads: [...threadIds], bulkRuns: [...bulkRuns], runs: reached.runs, pipelines: reached.pipelines, workflows: reached.workflows });
}

/** The part of `ids` a sink reads. */
export function coverageOf(sink: Pick<ContainedSink, 'reads'>, ids: ContainedSinkIds): SinkCoverage {
  const out: SinkCoverage = {};
  for (const k of sink.reads) out[k] = ids[k];
  return out;
}

/** Whether a sink that ran over `covered` has seen every id of `ids` it reads. */
export function covers(sink: Pick<ContainedSink, 'reads'>, covered: SinkCoverage | undefined, ids: ContainedSinkIds): boolean {
  if (covered === undefined) return false;
  return sink.reads.every((k) => {
    const seen = new Set(covered[k] ?? []);
    return ids[k].every((v) => seen.has(v));
  });
}

/**
 * Run every registered sink for `ctx`, in the order own → engine → history → after the commits.
 * Each transaction runs all its sinks or none. The chats are deleted in the last transaction, so a
 * failure before it leaves them there to be erased again, and every sink can run again: each
 * erases by id. Every sink is prepared first, before anything is erased.
 *
 * `options.covered` holds what a sink ran over in an attempt before: it is skipped when that
 * covers every id it reads now, and runs again over all of them when not (a workflow of the chat
 * still going reached more runs). The ids are read twice, the second time right before the
 * transactions with no await in between; the own sinks run on the first read, so when the chats
 * themselves differ in the second the erasure stops at `reach` with every chat there.
 */
export async function eraseThreads(
  registry: ContainedSinkRegistry,
  dbs: { readonly history: Database.Database | null; readonly engine: Database.Database | null },
  input: ThreadErasureInput,
  options: ThreadErasureOptions = {},
): Promise<ThreadErasureResult> {
  const read = (): ContainedSinkIds => unionIds(NO_CONTAINED_IDS, typeof input.containerIds === 'function' ? input.containerIds() : input.containerIds);
  const all = registry.all();
  const outcomes: ContainedSinkOutcome[] = [];
  const due = (s: ContainedSink, ids: ContainedSinkIds): boolean =>
    (s.connectionOnly !== true || input.connectionId !== null) && !covers(s, options.covered?.[s.name], ids);
  let ctx: ContainedSinkCtx;
  try {
    ctx = {
      kind: input.kind, connectionId: input.connectionId, containerIds: read(),
      ...(input.recordKept !== undefined ? { recordKept: input.recordKept } : {}),
    };
    for (const s of all) await s.prepare?.();
  } catch (err: unknown) {
    return { ok: false, stage: 'reach', sinks: outcomes, failed: [], error: err, ids: NO_CONTAINED_IDS };
  }

  for (const s of all) {
    if (s.target.kind !== 'own' || !due(s, ctx.containerIds)) continue;
    const ran = ctx.containerIds;
    try {
      outcomes.push({ name: s.name, state: 'done', count: await (s as ContainedOwnSink).erase(ctx), covered: coverageOf(s, ran) });
    } catch (err: unknown) {
      outcomes.push({ name: s.name, state: 'failed', count: 0, failed: partsOf(err) });
    }
  }
  const ownFailed = outcomes.filter((o) => o.state === 'failed');
  if (ownFailed.length > 0) return { ok: false, stage: 'own', sinks: outcomes, failed: ownFailed.flatMap((o) => o.failed ?? []), ids: ctx.containerIds };
  if (typeof input.containerIds === 'function') {
    let next: ContainedSinkIds;
    try { next = unionIds(ctx.containerIds, read()); } catch (err: unknown) {
      return { ok: false, stage: 'reach', sinks: outcomes, failed: [], error: err, ids: ctx.containerIds };
    }
    // The chats are what the caller named; they do not grow between two reads. If they did, the
    // own sinks never saw the new ones, and nothing is deleted.
    if (next.threads.length !== ctx.containerIds.threads.length) {
      return { ok: false, stage: 'reach', sinks: outcomes, failed: [], error: new Error('the chats changed while they were erased'), ids: next };
    }
    ctx = { ...ctx, containerIds: next };
  }
  options.onStage?.('own', outcomes, ctx.containerIds);

  for (const db of ['engine', 'history'] as const) {
    const txSinks = all.filter((s): s is ContainedTxSink => s.target.kind === 'tx' && s.target.db === db && due(s, ctx.containerIds));
    if (txSinks.length === 0) { options.onStage?.(db, outcomes, ctx.containerIds); continue; }
    const handle = dbs[db];
    if (handle === null) return { ok: false, stage: db, sinks: outcomes, failed: [], error: new Error(`${db}.db is not open`), ids: ctx.containerIds };
    const afterCommitDue = all.filter((s) => s.target.kind === 'afterCommit' && due(s, ctx.containerIds)).map((s) => s.name);
    try {
      const counts = handle.transaction(() => {
        const n = txSinks.map((s) => s.erase(ctx, handle));
        if (db === 'history') options.inHistoryTx?.(handle, ctx.containerIds, afterCommitDue);
        return n;
      })();
      txSinks.forEach((s, i) => outcomes.push({ name: s.name, state: 'done', count: counts[i]!, covered: coverageOf(s, ctx.containerIds) }));
    } catch (err: unknown) {
      return { ok: false, stage: db, sinks: outcomes, failed: [], error: err, ids: ctx.containerIds };
    }
    options.onStage?.(db, outcomes, ctx.containerIds);
  }

  for (const s of all) {
    if (s.target.kind !== 'afterCommit' || !due(s, ctx.containerIds)) continue;
    try {
      const report = (s as ContainedAfterCommitSink).afterCommit(ctx);
      outcomes.push({
        name: s.name, state: 'done', count: report?.count ?? 0, covered: coverageOf(s, ctx.containerIds),
        ...(report?.kept !== undefined ? { kept: report.kept } : {}),
      });
    } catch (err: unknown) {
      outcomes.push({ name: s.name, state: 'failed', count: 0, failed: partsOf(err) });
    }
  }
  return { ok: true, sinks: outcomes, ids: ctx.containerIds };
}

/**
 * A deleted chat's cleanup after the commit, recorded in history.db (`deleted_threads.cleanup_json`,
 * v81): the user's own delete answers once the chat is gone, so a step after the commit that
 * failed (or never ran, the process ended first) is run again from this record by
 * {@link retryChatCleanups}. The record holds the steps' names and the ids they run over.
 */
interface ChatCleanupRecord {
  readonly sinks: readonly string[];
  readonly ids: ContainedSinkIds;
}

function writeChatCleanup(db: Database.Database, threadId: string, sinks: readonly string[], ids: ContainedSinkIds): void {
  const json = sinks.length === 0 ? null : JSON.stringify({ sinks, ids } satisfies ChatCleanupRecord);
  db.prepare('UPDATE deleted_threads SET cleanup_json = ? WHERE id = ?').run(json, threadId);
}

/** For {@link ThreadErasureOptions.inHistoryTx}: records every step after the commit as owed, in the transaction that deletes the chat. */
export function recordChatCleanup(threadId: string): NonNullable<ThreadErasureOptions['inHistoryTx']> {
  return (tx, ids, afterCommit) => writeChatCleanup(tx, threadId, afterCommit, ids);
}

/** After the steps ran: keeps only the ones that failed, or clears the record. */
export function settleChatCleanup(historyDb: Database.Database, threadId: string, result: Extract<ThreadErasureResult, { ok: true }>): void {
  writeChatCleanup(historyDb, threadId, result.sinks.filter((o) => o.state === 'failed').map((o) => o.name), result.ids);
}

/** How many deleted chats one pass of {@link retryChatCleanups} takes up. */
export const CHAT_CLEANUP_BATCH = 100;

/** The history databases a pass is going on now. */
const retrying = new WeakSet<Database.Database>();
/** Per history database, the last chat id a pass took up: the next pass goes on after it. */
const retryCursor = new WeakMap<Database.Database, string>();

/**
 * Run again what deleted chats' cleanups still owe, from their records. Each step runs over the
 * ids the record holds and erases by id, so running one twice changes nothing. A step that fails
 * again stays in the record for the next pass; a record that cannot be read is left as it is and
 * logged. Each pass takes up to {@link CHAT_CLEANUP_BATCH} records after the last one the pass
 * before took, and starts over from the first when it reaches the end, so records that keep
 * failing do not hold back the ones after them. One pass at a time per history database; a pass
 * already going answers `null`.
 */
export async function retryChatCleanups(
  registry: ContainedSinkRegistry,
  historyDb: Database.Database,
): Promise<{ readonly chats: number; readonly cleared: number } | null> {
  if (retrying.has(historyDb)) return null;
  retrying.add(historyDb);
  try {
    const after = retryCursor.get(historyDb) ?? '';
    const rows = historyDb.prepare('SELECT id, cleanup_json FROM deleted_threads WHERE cleanup_json IS NOT NULL AND id > ? ORDER BY id LIMIT ?')
      .all(after, CHAT_CLEANUP_BATCH) as { id: string; cleanup_json: string }[];
    if (rows.length < CHAT_CLEANUP_BATCH) retryCursor.delete(historyDb);
    else retryCursor.set(historyDb, rows[rows.length - 1]!.id);
    let cleared = 0;
    for (const row of rows) {
      let record: ChatCleanupRecord;
      try {
        record = parseChatCleanup(row.cleanup_json);
      } catch {
        process.stderr.write(`[lynox:thread-delete] the cleanup record of deleted thread ${row.id.slice(0, 8)} could not be read\n`);
        continue;
      }
      const ctx: ContainedSinkCtx = { kind: 'chat', connectionId: null, containerIds: record.ids };
      const failed: string[] = [];
      for (const name of record.sinks) {
        const sink = registry.all().find((s) => s.name === name);
        // A step this version no longer has owes nothing.
        if (sink === undefined || sink.target.kind !== 'afterCommit') continue;
        try {
          await sink.prepare?.();
          (sink as ContainedAfterCommitSink).afterCommit(ctx);
        } catch (err: unknown) {
          failed.push(name);
          process.stderr.write(`[lynox:thread-delete] ${name} of deleted thread ${row.id.slice(0, 8)} failed again: ${partsOf(err).join('; ')}\n`);
        }
      }
      try {
        writeChatCleanup(historyDb, row.id, failed, record.ids);
        if (failed.length === 0) cleared += 1;
      } catch (err: unknown) {
        process.stderr.write(`[lynox:thread-delete] the cleanup record of deleted thread ${row.id.slice(0, 8)} could not be written: ${processErrorText(err)}\n`);
      }
    }
    return { chats: rows.length, cleared };
  } finally {
    retrying.delete(historyDb);
  }
}

function parseChatCleanup(json: string): ChatCleanupRecord {
  const v = JSON.parse(json) as { sinks?: unknown; ids?: unknown };
  if (!Array.isArray(v.sinks) || !v.sinks.every((s) => typeof s === 'string')) throw new Error('sinks');
  const ids = (v.ids ?? {}) as Record<string, unknown>;
  const list = (k: keyof ContainedSinkIds): string[] => {
    const x = ids[k];
    if (!Array.isArray(x) || !x.every((s) => typeof s === 'string')) throw new Error(k);
    return x as string[];
  };
  return { sinks: v.sinks as string[], ids: { threads: list('threads'), bulkRuns: list('bulkRuns'), runs: list('runs'), pipelines: list('pipelines'), workflows: list('workflows') } };
}

/** Two id sets joined, each list sorted. */
export function unionIds(a: ContainedSinkIds, b: ContainedSinkIds): ContainedSinkIds {
  const u = (x: readonly string[], y: readonly string[]): string[] => [...new Set([...x, ...y])].sort();
  return { threads: u(a.threads, b.threads), bulkRuns: u(a.bulkRuns, b.bulkRuns), runs: u(a.runs, b.runs), pipelines: u(a.pipelines, b.pipelines), workflows: u(a.workflows, b.workflows) };
}

function partsOf(err: unknown): string[] {
  if (err instanceof ContainedSinkError) return [...err.parts];
  return [processErrorText(err)];
}
