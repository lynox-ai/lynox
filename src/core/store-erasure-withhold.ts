/**
 * What an export withholds of a source's data, and why. One predicate for every export route and
 * the owner's archive, so they cannot disagree about what goes out.
 *
 * Today's only reason is a store connection whose erasure has not finished: an open mark
 * (`containment_erasures` with kind 'api' and no `released_at`, whatever the erasure switch says,
 * as `Containment.erasing` reads it). Its data is exactly what that erasure takes: the chats
 * contained for the connection (and what they wrote into memory and the subjects their writes
 * created), and the tables and reports stamped with it. A stamp that cannot be read goes with
 * every erasure, so it is withheld while any mark is open.
 *
 * Fail-closed: marks that cannot be read withhold the data of every store connection, and a chat
 * whose containment cannot be read is withheld while any mark is open or the marks are unknown.
 *
 * The reason is carried in every answer (`WithholdReason`), so a further reason can be added to
 * the same union without a route having to tell two booleans apart.
 */
import type Database from 'better-sqlite3';
import type { ContainedConnection, Stamp } from './containment.js';
import { isProvisionedInstance } from './wire-capture.js';

// owner text: the note an export carries while a store connection's erasure has not finished.
export const STORE_ERASURE_EXPORT_NOTE = 'Data from a store connection whose erasure has not finished is left out of this export. Chats from that connection are listed without their content, and its tables and reports are missing.';

// owner text: added to the export's note when it left out the whole knowledge graph, because it could not read which of its entries come from a store connection.
export const STORE_ERASURE_GRAPH_UNREADABLE_NOTE = 'lynox could not read which entries of the knowledge graph come from a store connection, so it left out all of the graph\'s entities and relationships. Export again later to get them.';

// owner text: the note an export carries when it could not read which store connections are being erased.
export const STORE_ERASURE_UNREADABLE_EXPORT_NOTE = 'lynox could not read which store connections are being erased, so it left out the data of every store connection: chats from them are listed without their content, and their tables and reports are missing. Export again later to get what is not being erased.';

// owner text: a migration export refused while a store connection's erasure has not finished.
export const STORE_ERASURE_MIGRATION_REFUSAL = 'A store connection\'s erasure has not finished, and a migration export would carry its data to the new instance. Nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.';

// owner text: a chat's debug export refused while its store connection's erasure has not finished.
export const STORE_ERASURE_DEBUG_REFUSAL = 'This chat belongs to a store connection whose erasure has not finished, and a debug export would carry its content out. Nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.';

// owner text: a migration or debug export refused because it could not be read whether a store connection is being erased.
export function storeErasureUnreadableRefusal(provisioned: boolean = isProvisionedInstance()): string {
  const head = 'lynox could not read whether a store connection is being erased, so nothing was exported. Try again later.';
  return provisioned ? `${head} If it keeps failing, ask lynox support.` : head;
}

/** The error code of an export refused by {@link StoreErasureWithhold}. */
export const STORE_ERASURE_OPEN_CODE = 'store_erasure_open';

/** The error code of an export refused because the erasure marks could not be read ({@link storeErasureUnreadableRefusal}). */
export const STORE_ERASURE_UNREADABLE_CODE = 'store_erasure_unreadable';

// owner text: an export refused because a store connection's erasure was marked while it was written.
export const STORE_ERASURE_MARKED_DURING_EXPORT = 'The erasure of a store connection began during the export, so nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.';

/**
 * Why a source's data is withheld from an export:
 * - `store_erasure_open`: it belongs to a store connection whose erasure has not finished;
 * - `store_erasure_unreadable`: the marks, or whether the source belongs to such a connection,
 *   could not be read.
 */
export type WithholdReason = 'store_erasure_open' | 'store_erasure_unreadable';

/** The store connections with an open erasure mark, by id; `unknown` when the marks could not be read. */
export interface OpenStoreErasures {
  readonly connections: ReadonlySet<string>;
  readonly unknown: boolean;
}

export const NO_OPEN_STORE_ERASURES: OpenStoreErasures = { connections: new Set(), unknown: false };
export const UNKNOWN_OPEN_STORE_ERASURES: OpenStoreErasures = { connections: new Set(), unknown: true };

/**
 * The open marks engine.db holds. `db` null means there is no engine.db to read, so no mark; a
 * caller whose engine.db is on disk but not open passes {@link UNKNOWN_OPEN_STORE_ERASURES}
 * instead. A read that throws answers `unknown`.
 */
export function readOpenStoreErasures(db: Pick<Database.Database, 'prepare'> | null): OpenStoreErasures {
  if (db === null) return NO_OPEN_STORE_ERASURES;
  try {
    const rows = db.prepare("SELECT DISTINCT connection_id AS id FROM containment_erasures WHERE kind = 'api' AND released_at IS NULL")
      .all() as Array<{ id: unknown }>;
    return { connections: new Set(rows.map((r) => String(r.id))), unknown: false };
  } catch {
    return UNKNOWN_OPEN_STORE_ERASURES;
  }
}

/**
 * The ids of every store erasure row, released or not; `null` when they could not be read. Read
 * before {@link readOpenStoreErasures} at the start of an export, so a mark written between the two
 * reads counts as new at the end.
 */
export function readStoreErasureIds(db: Pick<Database.Database, 'prepare'> | null): ReadonlySet<string> | null {
  if (db === null) return new Set();
  try {
    const rows = db.prepare("SELECT id FROM containment_erasures WHERE kind = 'api'").all() as Array<{ id: unknown }>;
    return new Set(rows.map((r) => String(r.id)));
  } catch {
    return null;
  }
}

/** The erasure marks as an export read them: the open ones and the ids of all rows. */
export interface StoreErasureMarks {
  readonly open: OpenStoreErasures;
  readonly ids: ReadonlySet<string> | null;
}

/**
 * Whether an erasure began while an export was read, so the export may carry data it removes: a
 * mark that opened or became unreadable, or a row that was not there at the start, released or
 * not (an erasure that finished during the export removed data the export had already read).
 * With the ids unreadable at the start, only marks read as unknown then (everything withheld)
 * count as covered.
 */
export function storeErasureMarkedSince(before: StoreErasureMarks, after: StoreErasureMarks): boolean {
  if (after.open.unknown && !before.open.unknown) return true;
  if ([...after.open.connections].some((id) => !before.open.connections.has(id))) return true;
  if (before.ids === null) return !before.open.unknown;
  if (after.ids === null) return true;
  for (const id of after.ids) if (!before.ids.has(id)) return true;
  return false;
}

/** Whether any mark is open, or the marks could not be read. */
export function anyStoreErasureOpen(open: OpenStoreErasures): boolean {
  return open.unknown || open.connections.size > 0;
}

/** The note an export carries for what it withheld. */
export function storeErasureExportNote(open: OpenStoreErasures): string {
  return open.unknown ? STORE_ERASURE_UNREADABLE_EXPORT_NOTE : STORE_ERASURE_EXPORT_NOTE;
}

/** What the predicate reads of containment: the `Containment` of the engine, or a test's stand-in. */
export interface WithholdContainment {
  containedThreadsFor(connection: ContainedConnection | null): string[];
  threadStates(threadIds: readonly string[]): { contained: Set<string>; unknown: Set<string> };
}

/** The predicate "withhold this source's data from an export", bound to one read of the marks. */
export interface StoreErasureWithhold {
  readonly open: OpenStoreErasures;
  /** Whether anything can be withheld: a mark is open, or the marks could not be read. */
  readonly active: boolean;
  /** The chats of `threadIds` that are withheld, each with its reason. */
  threads(threadIds: readonly string[]): Map<string, WithholdReason>;
  /**
   * Whether what a chat wrote (a knowledge entry, a remembered text, a subject it created) is
   * withheld, by the chat's id: deleted chats count, as the erasure takes their writes too.
   */
  sourceThread(threadId: string | null | undefined): WithholdReason | null;
  /** The chats whose writes are withheld, or `all` when they could not be read (then every write that names a chat is). */
  readonly sourceThreads: ReadonlySet<string> | 'all';
  /** Whether a table or report with this stamp is withheld. */
  stamp(stamp: Stamp | 'unreadable' | 'corrupt' | null): WithholdReason | null;
}

const stampNames = (stamp: Stamp, open: OpenStoreErasures): boolean =>
  stamp.some((c) => c.kind === 'api' && open.connections.has(c.connectionId));

/**
 * The predicate over `open`. `containment` null (no store) cannot tell which chats are contained:
 * while anything can be withheld, every chat it cannot clear is withheld as unreadable.
 */
export function storeErasureWithhold(open: OpenStoreErasures, containment: WithholdContainment | null): StoreErasureWithhold {
  const active = anyStoreErasureOpen(open);
  const overall: WithholdReason = open.unknown ? 'store_erasure_unreadable' : 'store_erasure_open';
  let sourceThreads: ReadonlySet<string> | 'all' = new Set();
  if (active) {
    try {
      if (containment === null) throw new Error('no containment store');
      const ids = new Set<string>();
      if (open.unknown) {
        for (const t of containment.containedThreadsFor(null)) ids.add(t);
      } else {
        for (const c of open.connections) for (const t of containment.containedThreadsFor({ kind: 'api', connectionId: c })) ids.add(t);
      }
      sourceThreads = ids;
    } catch {
      sourceThreads = 'all';
    }
  }
  const known = sourceThreads;
  return {
    open,
    active,
    sourceThreads,
    threads(threadIds) {
      const out = new Map<string, WithholdReason>();
      if (!active || threadIds.length === 0) return out;
      let states: { contained: Set<string>; unknown: Set<string> };
      try {
        if (containment === null) throw new Error('no containment store');
        states = containment.threadStates(threadIds);
      } catch {
        states = { contained: new Set(), unknown: new Set(threadIds) };
      }
      for (const id of threadIds) {
        if (known !== 'all' && known.has(id)) out.set(id, overall);
        else if (states.unknown.has(id)) out.set(id, 'store_erasure_unreadable');
        // Contained, but the chats of the open connections could not be read, or the marks are
        // unknown: any contained chat may be one of them.
        else if (states.contained.has(id) && (known === 'all' || open.unknown)) out.set(id, 'store_erasure_unreadable');
      }
      return out;
    },
    sourceThread(threadId) {
      if (!active || threadId === null || threadId === undefined) return null;
      if (known === 'all') return 'store_erasure_unreadable';
      return known.has(threadId) ? overall : null;
    },
    stamp(stamp) {
      if (!active || stamp === null || stamp === 'corrupt') return null;
      if (stamp === 'unreadable' || open.unknown) return overall;
      return stampNames(stamp, open) ? 'store_erasure_open' : null;
    },
  };
}

/**
 * The subjects the chats in `threadIds` created, as the erasure reads them: recorded as theirs
 * (`subject_mints`), or linked by a remembered text they wrote (`memory_subjects`, which the
 * erasure records as theirs before the text goes). `all`: those of every chat. Throws when
 * engine.db cannot be read.
 */
export function subjectsOfThreads(db: Pick<Database.Database, 'prepare'>, threadIds: ReadonlySet<string> | 'all'): Set<string> {
  if (threadIds === 'all') {
    const rows = db.prepare(`
      SELECT subject_id AS id FROM subject_mints
      UNION
      SELECT ms.subject_id AS id FROM memory_subjects ms JOIN memories m ON m.id = ms.memory_id WHERE m.source_thread_id IS NOT NULL
    `).all() as Array<{ id: unknown }>;
    return new Set(rows.map((r) => String(r.id)));
  }
  if (threadIds.size === 0) return new Set();
  const ids = JSON.stringify([...threadIds]);
  const rows = db.prepare(`
    SELECT subject_id AS id FROM subject_mints WHERE thread_id IN (SELECT value FROM json_each(?))
    UNION
    SELECT ms.subject_id AS id FROM memory_subjects ms JOIN memories m ON m.id = ms.memory_id
    WHERE m.source_thread_id IN (SELECT value FROM json_each(?))
  `).all(ids, ids) as Array<{ id: unknown }>;
  return new Set(rows.map((r) => String(r.id)));
}

/**
 * The legacy entities the erasure deletes with the chats' memories, as `purgeThreadMemoriesOn`
 * selects them (agent-memory-db.ts:441-450): mentioned by a memory one of `threadIds` wrote and by
 * no other memory. `all`: as if every memory that names a chat went. Throws when agent-memory.db
 * cannot be read.
 */
export function orphanedLegacyEntities(db: Pick<Database.Database, 'prepare'>, threadIds: ReadonlySet<string> | 'all'): Set<string> {
  if (threadIds !== 'all' && threadIds.size === 0) return new Set();
  const memSub = threadIds === 'all'
    ? "SELECT id FROM memories WHERE source_thread_id IS NOT NULL AND source_thread_id != ''"
    : 'SELECT id FROM memories WHERE source_thread_id IN (SELECT value FROM json_each(@ids))';
  const rows = db.prepare(`
    SELECT DISTINCT m.entity_id AS id FROM mentions m
    WHERE m.memory_id IN (${memSub})
    AND NOT EXISTS (SELECT 1 FROM mentions m2 WHERE m2.entity_id = m.entity_id AND m2.memory_id NOT IN (${memSub}))
  `).all(threadIds === 'all' ? {} : { ids: JSON.stringify([...threadIds]) }) as Array<{ id: unknown }>;
  return new Set(rows.map((r) => String(r.id)));
}

type Row = Record<string, unknown>;

/** Which writes are withheld: by the chat that wrote them, the subject they are about, and the legacy entity they name. */
export interface HeldWrites {
  thread(id: unknown): boolean;
  subject(id: unknown): boolean;
  /** A legacy entity the erasure deletes with the chats' memories ({@link orphanedLegacyEntities}). */
  entity(id: unknown): boolean;
}

const rowsOf = (half: unknown, key: string): Row[] => {
  if (half === null || typeof half !== 'object') return [];
  const v = (half as Row)[key];
  return Array.isArray(v) ? (v as Row[]) : [];
};

/**
 * The export's remembered texts (`readMemoryTextsForExport`'s two halves) without what `held`
 * withholds: a text written in a withheld chat, with its mentions, links and replacements, and
 * every row about a withheld subject. Returns the block, the ids of the texts left out and how
 * many there were.
 */
export function withholdMemoryTexts(block: Record<string, unknown>, held: HeldWrites): { block: Record<string, unknown>; memoryIds: Set<string>; memories: number } {
  const dropped = new Set<string>();
  const out: Record<string, unknown> = { ...block };
  const legacy = block['agent-memory.db'];
  if (legacy !== null && typeof legacy === 'object') {
    const memories = rowsOf(legacy, 'memories').filter((m) => {
      if (!held.thread(m['source_thread_id'])) return true;
      dropped.add(String(m['id']));
      return false;
    });
    const gone = (v: unknown): boolean => dropped.has(String(v));
    // As `purgeThreadMemoriesOn` (agent-memory-db.ts:440-469): the memories, their mentions,
    // relations and replacements, and the entities only they mention with those entities'
    // cooccurrences and relations.
    out['agent-memory.db'] = {
      ...(legacy as Row),
      memories,
      // The mentions of a held entity go too. With the held entities read, they are all by dropped
      // memories ({@link orphanedLegacyEntities}) and go with them anyway; when they could not be
      // read (every entity held), this keeps a kept memory's mention from naming an entity left out.
      mentions: rowsOf(legacy, 'mentions').filter((r) => !gone(r['memory_id']) && !held.entity(r['entity_id'])),
      supersedes: rowsOf(legacy, 'supersedes').filter((r) => !gone(r['new_memory_id']) && !gone(r['old_memory_id'])),
      relations: rowsOf(legacy, 'relations').filter((r) => !gone(r['source_memory_id']) && !gone(r['origin_memory_id'])
        && !held.entity(r['from_entity_id']) && !held.entity(r['to_entity_id'])),
      entities: rowsOf(legacy, 'entities').filter((r) => !held.entity(r['id'])),
      cooccurrences: rowsOf(legacy, 'cooccurrences').filter((r) => !held.entity(r['entity_a_id']) && !held.entity(r['entity_b_id'])),
    };
  }
  const engine = block['engine.db'];
  if (engine !== null && typeof engine === 'object') {
    const memories = rowsOf(engine, 'memories').filter((m) => {
      if (!held.thread(m['source_thread_id'])) return true;
      dropped.add(String(m['id']));
      return false;
    });
    const gone = (v: unknown): boolean => dropped.has(String(v));
    out['engine.db'] = {
      ...(engine as Row),
      memories,
      memory_subjects: rowsOf(engine, 'memory_subjects').filter((r) => !gone(r['memory_id']) && !held.subject(r['subject_id'])),
      relationships: rowsOf(engine, 'relationships').filter((r) => !gone(r['source_memory_id']) && !gone(r['origin_memory_id'])
        && !held.subject(r['from_subject_id']) && !held.subject(r['to_subject_id'])),
      supersedes: rowsOf(engine, 'supersedes').filter((r) => !gone(r['new_memory_id']) && !gone(r['old_memory_id'])),
      subject_cooccurrences: rowsOf(engine, 'subject_cooccurrences').filter((r) => !held.subject(r['subject_a_id']) && !held.subject(r['subject_b_id'])),
      subject_mints: rowsOf(engine, 'subject_mints').filter((r) => !held.thread(r['thread_id']) && !held.subject(r['subject_id'])),
    };
  }
  return { block: out, memoryIds: dropped, memories: dropped.size };
}
