/**
 * The places that hold what a contained chat or run produced, and how each one is emptied.
 *
 * Erasing a store connection's data (`containment-erasure.ts`) and deleting one chat
 * (`thread-erasure.ts`) both walk this registry, so a store added later is reached by both
 * once it is registered here. A sink erases by the ids in its context; it never reads or
 * writes `contained` or the history.db copy of it: those rows stay as the ids-only record that
 * the containers were contained.
 *
 * Where a sink runs:
 * - `tx` sinks run inside one transaction per database (engine.db, then history.db), so a
 *   failure leaves that database as it was;
 * - `own` sinks run before those, on the store's own handle: the running instance's
 *   connection, never a second one opened on the same file;
 * - `afterCommit` runs after both transactions, for what is not in a database (files,
 *   process memory) and for what must only happen once the rows are gone.
 * Every step is idempotent: a run that stopped part way is run again from its record, and a
 * sink is skipped there only when it already ran over every id it reads (`reads`).
 */
import type Database from 'better-sqlite3';

/** The ids a sink erases by. Nothing else of the containers is handed over. */
export interface ContainedSinkIds {
  /** The chats. */
  readonly threads: readonly string[];
  readonly bulkRuns: readonly string[];
  /** Every run the chats made or reached (spawned, batched, a workflow's steps). */
  readonly runs: readonly string[];
  /** The workflow runs the chats started or reached. */
  readonly pipelines: readonly string[];
  /** The workflows those runs executed (a run's id is its own; this is the workflow's). */
  readonly workflows: readonly string[];
}

export interface ContainedSinkCtx {
  /** The connection's kind (`api` for a store connection); `chat` when one chat is deleted by its user. */
  readonly kind: string;
  /**
   * The connection whose data goes, or `null` when one chat is deleted by its user. A sink
   * whose rows are stamped by connection erases nothing for `null` and answers 0: that is not
   * a failure.
   */
  readonly connectionId: string | null;
  readonly containerIds: ContainedSinkIds;
  /**
   * Names, in the erasure's own record, what the sink of that name left for the owner to check,
   * joined with what it named before. Written on the connection the sink's transaction runs on, so
   * a sink calls it inside that transaction: the names are recorded with the change that leaves
   * them, and a process that ends before the erasure records the sink's outcome still has them.
   * Absent where nothing records them (the user's delete of one chat).
   */
  readonly recordKept?: ((sink: string, ids: readonly string[]) => void) | undefined;
}

interface SinkBase {
  /** Unique within a registry; the key of the sink's state in an erasure's record. */
  readonly name: string;
  /**
   * The id lists the sink erases by, and only those. An erasure that finds one of them grown since
   * the sink ran runs it again; a list left out here would be skipped when it grows.
   */
  readonly reads: readonly (keyof ContainedSinkIds)[];
  /**
   * Runs only in a connection's erasure, never for one chat its user deletes (`connectionId`
   * `null`): what it erases belongs to the connection's containers (its bulk runs), or is a record
   * a user's delete of a chat leaves as it was.
   */
  readonly connectionOnly?: true | undefined;
  /** Called once before anything is erased; may load what `afterCommit` needs without awaiting later. */
  prepare?(): Promise<void>;
}

/** Erases inside the transaction it is handed; must not await. */
export interface ContainedTxSink extends SinkBase {
  readonly target: { readonly kind: 'tx'; readonly db: 'history' | 'engine' };
  /** Returns how many rows it erased or blanked. */
  erase(ctx: ContainedSinkCtx, tx: Database.Database): number;
}

/** Erases in its own store, before the transactions. */
export interface ContainedOwnSink extends SinkBase {
  readonly target: { readonly kind: 'own'; readonly store: string };
  erase(ctx: ContainedSinkCtx): number | Promise<number>;
}

/**
 * A store that only needs a step after the commit (files, process memory). Runs after both
 * transactions committed; idempotent. Only this kind has a step after the commit, so its state
 * is its own and never stands behind a transaction's.
 */
export interface ContainedAfterCommitSink extends SinkBase {
  readonly target: { readonly kind: 'afterCommit' };
  /** May say what it erased, and what it had to leave by id, for the caller's answer. */
  afterCommit(ctx: ContainedSinkCtx): void | ContainedSinkReport;
}

/** What an `afterCommit` step answers when it has more to say than that it ran. */
export interface ContainedSinkReport {
  readonly count: number;
  /** What it left in place that the owner has to look at, by id. */
  readonly kept?: readonly string[] | undefined;
}

export type ContainedSink = ContainedTxSink | ContainedOwnSink | ContainedAfterCommitSink;

/** Where a sink runs. */
export type ContainedSinkTarget = ContainedSink['target'];

/** The sinks one engine erases through, in the order they were registered. */
export class ContainedSinkRegistry {
  private readonly sinks: ContainedSink[] = [];

  /** Throws when a sink of that name is registered already. */
  register(sink: ContainedSink): void {
    if (this.sinks.some((s) => s.name === sink.name)) throw new Error(`contained sink "${sink.name}" is registered already`);
    this.sinks.push(sink);
  }

  all(): readonly ContainedSink[] {
    return [...this.sinks];
  }

  names(): readonly string[] {
    return this.sinks.map((s) => s.name);
  }
}

/**
 * The step that reaps the subjects a store connection's contained chats created
 * (`contained-knowledge-sink.ts`); its `kept` names the ones the erasure left for the owner.
 * Here, so the erasure's record reads it without loading the sink.
 */
export const CONTAINED_SUBJECTS_SINK = 'contained-subjects';

/** No ids at all: what a sink is handed for a context it has nothing to do in. */
export const NO_CONTAINED_IDS: ContainedSinkIds = Object.freeze({ threads: [], bulkRuns: [], runs: [], pipelines: [], workflows: [] });
