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
 * The chats include the question chats of the workflows they reached (such a chat's id is the
 * workflow run's), and what those reach in turn: the owner may have gone on talking there.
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
import { NO_CONTAINED_IDS, type ContainedSink, type ContainedSinkCtx, type ContainedSinkIds, type ContainedSinkRegistry } from './contained-sinks.js';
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
      target: { kind: 'tx', db: 'history' },
      erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
        if (ctx.containerIds.threads.length === 0) return 0;
        return blankRunHistoryRows(tx, { threadIds: ctx.containerIds.threads, deletedChat: true }).rows;
      },
    },
    {
      // The chats, question chats included ({@link threadErasureIds}). A question chat the caller
      // kept is not among them and stays. A workflow run reached that has no question chat yet
      // gets none deleted: marking its id deleted would refuse a question it asks later.
      name: 'threads',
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
      // A step of a workflow the chats started asks under the workflow run's id.
      name: 'prompts',
      target: { kind: 'afterCommit' },
      afterCommit(ctx: ContainedSinkCtx): void {
        const promptStore = stores.promptStore();
        if (promptStore === null) return;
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
}

export type ThreadErasureResult =
  /** Every sink ran; an `afterCommit` sink may still have failed (its outcome says so). */
  | { readonly ok: true; readonly sinks: readonly ContainedSinkOutcome[]; readonly ids: ContainedSinkIds }
  /**
   * Stopped at `stage`: nothing of that stage or later was erased, and every chat is still there.
   * `reach` is reading the ids or loading a sink. `failed` names the own sinks' parts; any other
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
}

export interface ThreadErasureOptions {
  /** Sinks a run already finished: not run again. */
  readonly done?: ReadonlySet<string> | undefined;
  /**
   * After each stage finished: the own sinks, the engine transaction, the history transaction.
   * Called with the ids as they are now (read again before the transactions).
   */
  readonly onStage?: ((stage: 'own' | 'engine' | 'history', sinks: readonly ContainedSinkOutcome[], ids: ContainedSinkIds) => void) | undefined;
}

/**
 * How many chats {@link threadErasureIds} takes, question chats included, before it refuses. The
 * depth of a chain is not bounded on its own: each round takes at least one new chat, so `chats`
 * bounds the rounds too, and a chain of a user's own question chats cannot refuse a delete before
 * it is that long.
 */
export const QUESTION_CHAT_REACH = { chats: 10_000 } as const;

/** The question chats reached go further than {@link QUESTION_CHAT_REACH}: nothing is erased. */
export class ErasureReachError extends Error {
  constructor(readonly reachedChats: number) {
    super(`the chats reach more question chats than an erasure follows (${reachedChats} chats)`);
    this.name = 'ErasureReachError';
  }
}

export interface QuestionChatReach {
  /** Whether a question chat reached is erased with the chats. One it refuses is added to `kept`. */
  readonly admit?: ((questionChatId: string) => boolean) | undefined;
  /** The question chats refused by `admit`: they stay, and are not followed. */
  readonly kept?: Set<string> | undefined;
  /** The bound; {@link QUESTION_CHAT_REACH} unless given. */
  readonly limit?: { readonly chats: number } | undefined;
}

/**
 * The ids a set of chats reaches, for {@link eraseThreads}: the chats, the runs and workflow
 * runs they made or reached in history.db, and the workflows executed. A workflow run reached
 * that has a chat of its own (its question chat, whose id is the run's) is one of the chats: its
 * own turns and what they reached are followed too, until nothing new is found. A cycle ends
 * there, since a chat is taken once. More chats than `limit` throws {@link ErasureReachError}
 * instead of erasing a part. A question chat the caller keeps (`admit` refused it) is left out of
 * the workflow runs too, so a question waiting in it is not withdrawn: the chat stays usable. The
 * content its workflow wrote stems from the deleted chat and is blanked with it.
 */
export function threadErasureIds(historyDb: Database.Database, threadIds: readonly string[], bulkRuns: readonly string[] = [], reach: QuestionChatReach = {}): ContainedSinkIds {
  const limit = reach.limit ?? QUESTION_CHAT_REACH;
  const threads = new Set(threadIds);
  const chatsAmong = historyDb.prepare('SELECT id FROM threads WHERE id IN (SELECT value FROM json_each(?))');
  for (;;) {
    const reached = reachedRunHistory(historyDb, [...threads]);
    const fresh = (chatsAmong.all(JSON.stringify(reached.pipelines)) as Array<{ id: string }>)
      .map((r) => r.id).filter((p) => !threads.has(p) && reach.kept?.has(p) !== true).sort();
    const admitted = fresh.filter((p) => {
      if (reach.admit === undefined || reach.admit(p)) return true;
      reach.kept?.add(p);
      return false;
    });
    if (admitted.length === 0) {
      const pipelines = reached.pipelines.filter((p) => reach.kept?.has(p) !== true);
      return { threads: [...threads].sort(), bulkRuns: [...bulkRuns], runs: reached.runs, pipelines, workflows: reached.workflows };
    }
    if (threads.size + admitted.length > limit.chats) throw new ErasureReachError(threads.size + admitted.length);
    for (const p of admitted) threads.add(p);
  }
}

/**
 * Run every registered sink for `ctx`, in the order own → engine → history → after the commits.
 * Each transaction runs all its sinks or none. `options.done` skips what a run finished before.
 * The chats are deleted in the last transaction, so a failure before it leaves them there to be
 * erased again, and every sink can run twice. When the ids read before the transactions hold more
 * than the first read (a workflow still going opened a question chat), the own sinks run again over
 * all of them, and nothing counts as done any more: every sink runs over the grown set. After
 * {@link GROWTH_PASSES} reads that still grew, the erasure stops at `reach` with every chat there.
 */
export async function eraseThreads(
  registry: ContainedSinkRegistry,
  dbs: { readonly history: Database.Database | null; readonly engine: Database.Database | null },
  input: ThreadErasureInput,
  options: ThreadErasureOptions = {},
): Promise<ThreadErasureResult> {
  const read = (): ContainedSinkIds => (typeof input.containerIds === 'function' ? input.containerIds() : input.containerIds);
  const done = options.done ?? new Set<string>();
  let sinks = registry.all().filter((s) => !done.has(s.name));
  const outcomes: ContainedSinkOutcome[] = [];
  let ctx: ContainedSinkCtx;
  try {
    ctx = { kind: input.kind, connectionId: input.connectionId, containerIds: unionIds(NO_CONTAINED_IDS, read()) };
    for (const s of sinks) await s.prepare?.();
  } catch (err: unknown) {
    return { ok: false, stage: 'reach', sinks: outcomes, failed: [], error: err, ids: NO_CONTAINED_IDS };
  }

  for (const s of sinks) {
    if (s.target.kind !== 'own') continue;
    try {
      outcomes.push({ name: s.name, state: 'done', count: await (s as Extract<ContainedSink, { target: { kind: 'own' } }>).erase(ctx) });
    } catch (err: unknown) {
      const failed = partsOf(err);
      outcomes.push({ name: s.name, state: 'failed', count: 0, failed });
    }
  }
  const ownFailed = outcomes.filter((o) => o.state === 'failed');
  if (ownFailed.length > 0) return { ok: false, stage: 'own', sinks: outcomes, failed: ownFailed.flatMap((o) => o.failed ?? []), ids: ctx.containerIds };
  for (let pass = 0; typeof input.containerIds === 'function'; pass += 1) {
    let next: ContainedSinkIds;
    try { next = unionIds(ctx.containerIds, read()); } catch (err: unknown) {
      return { ok: false, stage: 'reach', sinks: outcomes, failed: [], error: err, ids: ctx.containerIds };
    }
    const grew = !sameIds(next, ctx.containerIds);
    ctx = { ...ctx, containerIds: next };
    if (!grew) break;
    if (pass + 1 >= GROWTH_PASSES) {
      return { ok: false, stage: 'reach', sinks: outcomes, failed: [], error: new Error('the chats kept reaching more while they were erased'), ids: ctx.containerIds };
    }
    // Every sink runs over the grown set, a sink a run finished before included: each erases by id
    // and can run again.
    sinks = [...registry.all()];
    for (const s of sinks) await s.prepare?.();
    for (const s of sinks) {
      if (s.target.kind !== 'own') continue;
      let outcome: ContainedSinkOutcome;
      try {
        outcome = { name: s.name, state: 'done', count: await (s as Extract<ContainedSink, { target: { kind: 'own' } }>).erase(ctx) };
      } catch (err: unknown) {
        outcome = { name: s.name, state: 'failed', count: 0, failed: partsOf(err) };
      }
      const at = outcomes.findIndex((o) => o.name === s.name);
      if (at >= 0) outcomes[at] = outcome; else outcomes.push(outcome);
    }
    const failedAgain = outcomes.filter((o) => o.state === 'failed');
    if (failedAgain.length > 0) return { ok: false, stage: 'own', sinks: outcomes, failed: failedAgain.flatMap((o) => o.failed ?? []), ids: ctx.containerIds };
  }
  options.onStage?.('own', outcomes, ctx.containerIds);

  for (const db of ['engine', 'history'] as const) {
    const txSinks = sinks.filter((s): s is Extract<ContainedSink, { target: { kind: 'tx' } }> => s.target.kind === 'tx' && s.target.db === db);
    if (txSinks.length === 0) { options.onStage?.(db, outcomes, ctx.containerIds); continue; }
    const handle = dbs[db];
    if (handle === null) return { ok: false, stage: db, sinks: outcomes, failed: [], error: new Error(`${db}.db is not open`), ids: ctx.containerIds };
    try {
      const counts = handle.transaction(() => txSinks.map((s) => s.erase(ctx, handle)))();
      txSinks.forEach((s, i) => outcomes.push({ name: s.name, state: 'done', count: counts[i]! }));
    } catch (err: unknown) {
      return { ok: false, stage: db, sinks: outcomes, failed: [], error: err, ids: ctx.containerIds };
    }
    options.onStage?.(db, outcomes, ctx.containerIds);
  }

  for (const s of sinks) {
    if (s.afterCommit === undefined) continue;
    try {
      s.afterCommit(ctx);
      if (s.target.kind === 'afterCommit') outcomes.push({ name: s.name, state: 'done', count: 0 });
    } catch (err: unknown) {
      const failed = partsOf(err);
      const at = outcomes.findIndex((o) => o.name === s.name);
      const outcome: ContainedSinkOutcome = { name: s.name, state: 'failed', count: 0, failed };
      if (at >= 0) outcomes[at] = outcome; else outcomes.push(outcome);
    }
  }
  return { ok: true, sinks: outcomes, ids: ctx.containerIds };
}

/** How often {@link eraseThreads} reads the ids again while they still grow. */
export const GROWTH_PASSES = 3;

function sameIds(a: ContainedSinkIds, b: ContainedSinkIds): boolean {
  const same = (x: readonly string[], y: readonly string[]): boolean => x.length === y.length && x.every((v, i) => v === y[i]);
  return same(a.threads, b.threads) && same(a.bulkRuns, b.bulkRuns) && same(a.runs, b.runs) && same(a.pipelines, b.pipelines) && same(a.workflows, b.workflows);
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
