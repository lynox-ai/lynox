/**
 * What the contained sinks erase, left out of a copy of the stores: every new backup and every
 * migration bundle carries nothing of a contained chat or bulk run that the erasure of its store
 * connection (`containment-erasure.ts`, through the sinks in `contained-sinks.ts`) would delete.
 * What stays are the ids-only records that the containers were contained (`contained` in engine.db,
 * `contained_threads` in history.db) and the erasures' own records (`containment_erasures`): a
 * restore still knows which containers are contained.
 *
 * ONE PASS, AFTER THE LAST COPY. A backup and a bundle copy the stores file by file, at slightly
 * different times. The pass runs once, after every file is copied and before anything is hashed,
 * sealed or sent. It reads the containers from the LIVE stores at that moment: contained records
 * only grow, so the set covers every copy, also one taken before a chat was contained. The runs,
 * workflow runs and workflows the chats reached are read from the copy of history.db and from the
 * live one, joined: a run the live file has lost since the copy (retention) is still found in the
 * copy. Any read that fails throws, and the caller fails the copy instead of keeping it whole.
 *
 * THE STRICTER FORM. Where a sink only marks or rewrites live (the source of what a chat taught,
 * questions withdrawn), the copy deletes, where a delete is possible; where it is not (a run is a
 * row of the cost ledger that other tables point at), the copy gets the live rewrite.
 * {@link CONTAINED_COPY_TABLE} records the form per sink, and a test holds it to the engine's
 * registry. Where a sink's own function takes a database handle, it is called on the copy rather
 * than mirrored in SQL here.
 *
 * Works on copies only, never on a live file: the live stores are opened read-only. Each copy is
 * opened as `stamped-copy.ts` opens one (the schema is not trusted, rollback journal, secure
 * delete) and rebuilt with `VACUUM` when anything went, so the freed pages are not in the file. A
 * journal file left beside a copy fails the pass. Error texts name tables and steps, never a value.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { purgeThreadMemoriesOn } from './agent-memory-db.js';
import { containedApprovals, containedPlanRows, registerContainedGapSinks } from './contained-gap-sinks.js';
import { ContainedSinkRegistry, NO_CONTAINED_IDS, type ContainedSinkCtx, type ContainedSinkIds, type ContainedTxSink } from './contained-sinks.js';
import { containersOfAllConnections, type ErasureContainers } from './containment-erasure.js';
import { COLLECTION_NAME_RE, RESERVED_NAMES } from './data-store.js';
import { DATA_DIR_INVENTORY, type DataDirEntry } from './data-dir-inventory.js';
import { engineTextCodec, type EngineDb, type EngineTextCodec } from './engine-db.js';
import { ContainmentMirror } from './history-markers.js';
import { KnowledgeStore } from './knowledge-store.js';
import { MemoryGraphStore } from './memory-graph-store.js';
import { setJournalBytes } from './stamped-copy.js';
import { presentAt } from './stamped-presence.js';
import { registerStoreErasureSinks } from './store-erasure-sinks.js';
import { isMergeLedgerFileName } from './subject-merge-runner.js';
import { makeSubjectExternalRefs, SubjectStore, type RecordProbe, type ThreadAnchorProbe } from './subject-store.js';
import { registerThreadContentSinks, threadErasureIds, unionIds } from './thread-erasure.js';
import { keywordCardsSink } from './keyword-cards.js';
import { PromptStore } from './prompt-store.js';
import { readStamp } from './containment.js';
import { ThreadStore } from './thread-store.js';
import { TriggerStore } from './trigger-store.js';
import { WorkflowStore, type WorkflowRunReads } from './workflow-store.js';
import { reachedRunHistory } from './connection-erasure.js';

/** How a copy treats what one sink erases live. */
export type ContainedCopyMode =
  /** Deleted from the copy. */
  | 'delete'
  /** Rewritten in the copy as the sink rewrites it live; a delete is not possible there. */
  | 'rewrite'
  /** Already left out of every copy by the strip of stamped data (`stamped-copy.ts`). */
  | 'covered-by-stamped-strip'
  /** The sink erases process memory only: a copy of the files holds nothing of it. */
  | 'memory-only'
  /** The sink erases files a backup and a bundle do not carry (`data-dir-inventory.ts`). */
  | 'excluded-by-inventory'
  /**
   * The sink erases files a backup and a bundle do not carry, and rows about those files in a
   * store a copy holds: the files stay out by the inventory, the rows are deleted from the copy.
   */
  | 'excluded-by-inventory-and-delete';

/** Whether a mode leaves files to the inventory, so the entry must name its rows. */
function leavesFilesToInventory(mode: ContainedCopyMode): boolean {
  return mode === 'excluded-by-inventory' || mode === 'excluded-by-inventory-and-delete';
}

export interface ContainedCopyEntry {
  readonly mode: ContainedCopyMode;
  /** What the copy does, or why it needs nothing. */
  readonly how: string;
  /** For `excluded-by-inventory` and `excluded-by-inventory-and-delete`: the inventory rows that hold the files the sink erases. */
  readonly inventory?: readonly string[] | undefined;
}

/**
 * Every contained sink the engine registers, with what a copy does about it. Keyed by sink name;
 * `contained-copy.test.ts` holds the keys to the engine's registry.
 */
export const CONTAINED_COPY_TABLE: Readonly<Record<string, ContainedCopyEntry>> = {
  'memory-source': { mode: 'delete', how: 'live marks the memories and the durable entries of the chats as from a deleted chat; the copy deletes them as contained-knowledge does' },
  'run-content': { mode: 'rewrite', how: 'blankRunHistoryRows on the copy of history.db: a run is a row of the cost ledger that other tables point at, so its content is blanked, not the row deleted' },
  threads: { mode: 'delete', how: 'the sink, with a ThreadStore on the copy of history.db: the chats, their messages (cascade), their link targets' },
  'wire-snapshots': { mode: 'delete', how: 'the sink on the copy of history.db' },
  prompts: { mode: 'delete', how: 'live withdraws the questions of the chats and workflow runs; the copy deletes their rows in pending_prompts' },
  'pipeline-memory': { mode: 'memory-only', how: 'the step outputs a retry reads are held in process memory' },
  'wire-sink-files': { mode: 'excluded-by-inventory', how: 'the debug capture files', inventory: ['wire-sink', 'wire-sink-raw'] },
  'bulk-triggers': { mode: 'delete', how: 'the sink, with a TriggerStore on the copy of engine.db' },
  'bulk-runs': { mode: 'delete', how: 'the sink on the copy of engine.db: the runs, their host probes, their targets (cascade)' },
  'audit-requests': { mode: 'delete', how: 'the sink on the copy of engine.db' },
  'bulk-outliers': { mode: 'memory-only', how: 'the bulk ledger holds the outliers in process memory' },
  approvals: { mode: 'delete', how: 'containedApprovals on the copy of engine.db, with the plans containedPlanRows finds there (also those no erasure recorded yet), then the entries deleted in every state' },
  'contained-plans': { mode: 'delete', how: 'containedPlanRows on the copy of engine.db: the workflows deleted through a WorkflowStore on the copy, then the plans the chats made and the plans that run a deleted workflow through a TriggerStore on the copy' },
  'contained-knowledge': { mode: 'delete', how: 'KnowledgeStore.deleteByThreads on the copy of engine.db, then per chat the legacy memories (purgeThreadMemoriesOn on the copy of agent-memory.db) and their engine.db copies (MemoryGraphStore.purgeMemories)' },
  'contained-subjects': { mode: 'delete', how: 'the merge records in sweeps/ that name a subject the chats created are left out, then KnowledgeStore.reapThreadMints on the copy of engine.db, asked against the copies of history.db and datastore.db' },
  'datastore-stamped': { mode: 'covered-by-stamped-strip', how: 'every stamped collection is left out of the copy of datastore.db' },
  'artifacts-stamped': {
    mode: 'excluded-by-inventory-and-delete',
    how: 'the stamped reports are files in artifacts-contained; in the copy of history.db every note of which run saved a report (artifact_run_refs) is deleted unless the copy carries that report clean (the copy of artifacts/ in a backup, the artifacts a bundle carries) and the live stamped directory does not hold its id (unreadable: no note kept), with or without contained containers',
    inventory: ['artifacts-contained'],
  },
  'keyword-cards': { mode: 'covered-by-stamped-strip', how: 'every keyword card is left out of the copy of engine.db' },
};

/**
 * What does not hold between `sinks` (the names the engine registers) and `table`: a sink without
 * an entry, an entry for no sink, an entry that leaves files to the inventory without naming its rows, or one
 * that names a row that is not in the inventory or that a backup or a migration carries. Empty
 * when they agree.
 */
export function containedCopyGaps(
  sinks: readonly string[],
  table: Readonly<Record<string, ContainedCopyEntry>> = CONTAINED_COPY_TABLE,
  inventory: readonly DataDirEntry[] = DATA_DIR_INVENTORY,
): string[] {
  const gaps: string[] = [];
  for (const s of sinks) if (table[s] === undefined) gaps.push(`sink ${s} has no entry`);
  for (const [name, entry] of Object.entries(table)) {
    if (!sinks.includes(name)) gaps.push(`entry ${name} names no sink`);
    if (entry.how.trim() === '') gaps.push(`entry ${name} does not say how`);
    if (!leavesFilesToInventory(entry.mode)) continue;
    if (entry.inventory === undefined || entry.inventory.length === 0) {
      gaps.push(`entry ${name} names no inventory row`);
      continue;
    }
    for (const row of entry.inventory) {
      const at = inventory.find((e) => e.name === row);
      if (at === undefined) gaps.push(`entry ${name}: inventory row ${row} is not in the inventory`);
      else if (at.backup !== false || at.migrate !== false) gaps.push(`entry ${name}: inventory row ${row} is carried by a backup or a migration`);
    }
  }
  return gaps;
}

/** What one pass left out of the copies: counts only. */
export interface ContainedLeftOut {
  /** Contained chats the copies held. */
  threads: number;
  /** Contained bulk runs the copies held. */
  bulk_runs: number;
  /** Rows deleted or blanked across the copies. */
  rows: number;
  /** Merge records left out of the copy of sweeps/. */
  files: number;
}

export const NO_CONTAINED_LEFT_OUT: Readonly<ContainedLeftOut> = Object.freeze({ threads: 0, bulk_runs: 0, rows: 0, files: 0 });

/**
 * The counts a manifest's `coverage.contained_left_out` holds, or null when it holds none or
 * not that shape. As `stampedLeftOutOf`: a reader shows them only from a verified manifest.
 */
export function containedLeftOutOf(coverage: unknown): ContainedLeftOut | null {
  if (typeof coverage !== 'object' || coverage === null) return null;
  const value = (coverage as { contained_left_out?: unknown }).contained_left_out;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { threads, bulk_runs: bulkRuns, rows, files } = value as { threads?: unknown; bulk_runs?: unknown; rows?: unknown; files?: unknown };
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!count(threads) || !count(bulkRuns) || !count(rows) || !count(files)) return null;
  const left: ContainedLeftOut = { threads, bulk_runs: bulkRuns, rows, files };
  return containedLeftOutAny(left) ? left : null;
}

/** Whether a pass left anything out. */
export function containedLeftOutAny(left: ContainedLeftOut): boolean {
  return left.threads + left.bulk_runs + left.rows + left.files > 0;
}

/** The merge records of a copy of `sweeps/`, as the copy holds them: files in a folder, or the bundle's map. */
export interface CopyLedgers {
  /** The names of the records, merge records or not. */
  names(): readonly string[];
  /** The record's text. Throws when it cannot be read. */
  read(name: string): string;
  /** Leaves the record out of the copy. */
  remove(name: string): void;
}

/** The records of a copied `sweeps/` folder. A record that cannot be read, or is not a plain file, throws. */
export function ledgersInDir(dir: string): CopyLedgers {
  return {
    names: () => (existsSync(dir) ? readdirSync(dir) : []),
    read: (name) => {
      const path = join(dir, name);
      if (!lstatSync(path).isFile()) throw new Error('A merge record in the copy of sweeps/ is not a plain file.');
      return readFileSync(path, 'utf8');
    },
    remove: (name) => { unlinkSync(join(dir, name)); },
  };
}

/** The records a bundle carries, by name. */
export function ledgersInMap(files: Record<string, string>): CopyLedgers {
  return {
    names: () => Object.keys(files),
    read: (name) => {
      const text = files[name];
      if (text === undefined) throw new Error('A merge record of the bundle is gone.');
      return text;
    },
    remove: (name) => { delete files[name]; },
  };
}

/** The copies one pass works on; a store that was not copied is absent. */
export interface ContainedCopies {
  readonly engine?: string | null | undefined;
  readonly history?: string | null | undefined;
  readonly agentMemory?: string | null | undefined;
  /** Read only, to ask whether a table row still links a subject. */
  readonly datastore?: string | null | undefined;
  readonly sweeps?: CopyLedgers | null | undefined;
  /**
   * The ids of the clean reports the copy carries: for a backup the reports in its copy of
   * `artifacts/` ({@link reportIdsInDir}), for a bundle the artifacts it carries. Every other
   * report's note goes from the copy of history.db.
   */
  readonly carriedReports: readonly string[];
}

/** The live stores the containers are read from, by path. Opened read-only. */
export interface ContainedLive {
  readonly engine: string;
  readonly history: string;
  /** The vault key the live engine.db is encrypted with (`LYNOX_VAULT_KEY`); null or empty: none. */
  readonly vaultKey: string | null;
  /** The live directory of stamped reports (`stampedArtifactsDir`), read for the ids it holds. */
  readonly stampedArtifacts: string;
}

/** A report's file and a version's file in a directory of reports, as `ArtifactRoot.strayIds` names them. */
const REPORT_FILE = /^([a-f0-9-]{8})\.html$/;
const VERSION_FILE = /^([a-f0-9-]{8})\.v\d+\.html$/;

/**
 * The report ids one directory of reports holds: the entries of its index and every report and
 * version file in it, and whether its index read. Each path is read with `lstat`: absent is absent,
 * and a folder, an index or a `versions/` folder that is not of its kind (a link included) throws.
 * An index that does not parse or is not a list is read as the store reads it (`loadIndex`): no
 * entries, the files still count, and `indexRead` is false. An entry without an id names no report.
 */
function readReportDir(dir: string): { ids: string[]; indexRead: boolean } {
  const kindOf = (path: string): 'absent' | 'file' | 'dir' | 'other' => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st === undefined) return 'absent';
    return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
  };
  const top = kindOf(dir);
  if (top === 'absent') return { ids: [], indexRead: true };
  if (top !== 'dir') throw new Error('A directory of reports is not a directory.');
  const ids = new Set<string>();
  let indexRead = true;
  const indexPath = join(dir, 'index.json');
  const index = kindOf(indexPath);
  if (index !== 'absent') {
    if (index !== 'file') throw new Error('The index of a directory of reports is not a plain file.');
    let entries: unknown = null;
    try {
      entries = JSON.parse(readFileSync(indexPath, 'utf8'));
    } catch {
      entries = null;
    }
    if (Array.isArray(entries)) {
      for (const e of entries as unknown[]) {
        const id = typeof e === 'object' && e !== null && !Array.isArray(e) ? (e as { id?: unknown }).id : undefined;
        if (typeof id === 'string' && id !== '') ids.add(id);
      }
    } else {
      indexRead = false;
    }
  }
  for (const [sub, pattern] of [['', REPORT_FILE], ['versions', VERSION_FILE]] as const) {
    const at = join(dir, sub);
    if (sub !== '') {
      const kind = kindOf(at);
      if (kind === 'absent') continue;
      if (kind !== 'dir') throw new Error('The versions of a directory of reports are not a directory.');
    }
    for (const name of readdirSync(at)) {
      const m = pattern.exec(name);
      if (m?.[1] !== undefined) ids.add(m[1]);
    }
  }
  return { ids: [...ids], indexRead };
}

/**
 * The ids of the reports a copy of `artifacts/` carries ({@link readReportDir}). None when the
 * folder is not there. An index that does not read counts no entries and does not throw: an entry
 * without a file carries no text, and its note going only deletes. A path of the wrong kind throws.
 */
export function reportIdsInDir(dir: string): string[] {
  return readReportDir(dir).ids;
}

/**
 * The ids of every live stamped report ({@link readReportDir} on the live stamped directory), or
 * `'unreadable'` when its index does not read or any of it cannot be read: which ids are stamped
 * cannot be told then, and the caller keeps no note at all. No ids when the directory is not there.
 */
export function liveStampedReportIds(dir: string): string[] | 'unreadable' {
  try {
    const read = readReportDir(dir);
    return read.indexRead ? read.ids : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * The reports whose notes a copy keeps: the ones it carries clean, minus every id the live stamped
 * directory holds. A file or an index entry in `artifacts/` under a stamped id (the store itself
 * never takes such a file in as clean) keeps no note of the stamped report. With the stamped ids
 * unreadable no note is kept.
 */
export function notesKeptFor(carried: readonly string[], stamped: readonly string[] | 'unreadable'): string[] {
  if (stamped === 'unreadable') return [];
  const out = new Set(stamped);
  return carried.filter((id) => !out.has(id));
}

/**
 * Deletes from a copy of history.db every note of which run saved a report (`artifact_run_refs`)
 * whose report is not in `kept` ({@link notesKeptFor}): a stamped report's note goes, whether or
 * not the live stamped index still names it, and so does a note of a deleted report. Returns how
 * many went.
 */
function dropUncarriedReportNotes(history: OpenCopy, kept: readonly string[]): number {
  if (!hasTable(history.db, 'artifact_run_refs')) return 0;
  const n = history.db.prepare('DELETE FROM artifact_run_refs WHERE artifact_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(kept)).changes;
  if (n > 0) history.changed = true;
  return n;
}

/** Whether `db` holds a plain table of this name. Throws when the name is taken by anything else. */
function hasTable(db: Database.Database, table: string): boolean {
  const rows = db.prepare('SELECT type FROM sqlite_master WHERE lower(name) = lower(?)').all(table) as Array<{ type: unknown }>;
  if (rows.length === 0) return false;
  if (rows.some((r) => r.type !== 'table')) throw new Error(`${table} is not a plain table.`);
  return true;
}

function openLive(path: string): Database.Database | null {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true, fileMustExist: true });
  db.pragma('trusted_schema = OFF');
  db.pragma('busy_timeout = 5000');
  return db;
}

/** A list of strings in a stored record, or a throw: a record that does not read is not read as empty. */
function idList(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new Error(`${what} in containment_erasures does not read.`);
  return value as string[];
}

/** What the erasures' records name: the containers they cover and the ids they derived. */
function erasureRecords(db: Database.Database, openOnly = false): { containers: ErasureContainers; derived: ContainedSinkIds } {
  if (!hasTable(db, 'containment_erasures')) return { containers: { threads: [], bulkRuns: [] }, derived: NO_CONTAINED_IDS };
  const threads = new Set<string>();
  const bulkRuns = new Set<string>();
  let derived: ContainedSinkIds = NO_CONTAINED_IDS;
  // `openOnly`: the store connections' erasures that have not finished, as `readOpenStoreErasures` reads the marks.
  const sql = `SELECT containers_json, derived_json FROM containment_erasures${openOnly ? " WHERE kind = 'api' AND released_at IS NULL" : ''}`;
  for (const r of db.prepare(sql).all() as Array<{ containers_json: unknown; derived_json: unknown }>) {
    if (typeof r.containers_json !== 'string' || typeof r.derived_json !== 'string') throw new Error('containment_erasures does not read.');
    const parse = (text: string): Record<string, unknown> => {
      let value: unknown;
      try { value = JSON.parse(text); } catch { throw new Error('containment_erasures does not read.'); }
      // A list is an object too, and every field of it reads as absent: not a record.
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('containment_erasures does not read.');
      return value as Record<string, unknown>;
    };
    const c = parse(r.containers_json);
    const d = parse(r.derived_json);
    for (const t of idList(c['threads'], 'containers')) threads.add(t);
    for (const b of idList(c['bulkRuns'], 'containers')) bulkRuns.add(b);
    derived = unionIds(derived, {
      threads: idList(d['threads'], 'derived'), bulkRuns: idList(d['bulkRuns'], 'derived'), runs: idList(d['runs'], 'derived'),
      pipelines: idList(d['pipelines'], 'derived'), workflows: idList(d['workflows'], 'derived'),
    });
  }
  return { containers: { threads: [...threads], bulkRuns: [...bulkRuns] }, derived };
}

/**
 * Every contained container one engine.db and one history.db record, whether or not its erasure
 * ran, with the ids the erasures derived. Either handle may be null (the store is not there).
 */
function containedIn(engine: Database.Database | null, history: Database.Database | null): ContainedSinkIds {
  const mirror = history !== null && hasTable(history, 'contained_threads') ? new ContainmentMirror(history) : null;
  let found: ErasureContainers = { threads: [], bulkRuns: [] };
  if (engine !== null && hasTable(engine, 'contained')) {
    found = containersOfAllConnections(engine, mirror);
  } else if (mirror !== null) {
    found = { threads: [...new Set(mirror.allRows().map((r) => r.threadId))], bulkRuns: [] };
  }
  let ids = unionIds(NO_CONTAINED_IDS, { ...NO_CONTAINED_IDS, threads: found.threads, bulkRuns: found.bulkRuns });
  if (engine !== null) {
    const records = erasureRecords(engine);
    ids = unionIds(ids, { ...records.derived, threads: [...records.derived.threads, ...records.containers.threads], bulkRuns: [...records.derived.bulkRuns, ...records.containers.bulkRuns] });
  }
  return ids;
}

/** The runs, workflow runs and workflows the chats reached in one history.db. */
function reachedIn(history: Database.Database | null, threads: readonly string[]): ContainedSinkIds {
  if (history === null || threads.length === 0) return NO_CONTAINED_IDS;
  const reached = reachedRunHistory(history, threads);
  return { ...NO_CONTAINED_IDS, runs: [...reached.runs], pipelines: [...reached.pipelines], workflows: [...reached.workflows] };
}

/**
 * The containers and what they reached, read from the live stores: every container either record
 * names, the ids the erasures derived, and what the chats reached in the live history.db. Throws
 * when a store that is there cannot be read.
 */
export function containedIdsLive(live: ContainedLive): ContainedSinkIds {
  const engine = openLive(live.engine);
  try {
    const history = openLive(live.history);
    try {
      const ids = containedIn(engine, history);
      return unionIds(ids, reachedIn(history, ids.threads));
    } finally {
      history?.close();
    }
  } finally {
    engine?.close();
  }
}

/** A copy opened for the pass, and whether anything in it changed. */
interface OpenCopy {
  readonly path: string;
  readonly db: Database.Database;
  readonly wasWal: boolean;
  changed: boolean;
}

function openCopy(path: string): OpenCopy {
  const wasWal = setJournalBytes(path, 1);
  const db = new Database(path, { fileMustExist: true });
  try {
    // The copy's schema is not trusted to run code it names.
    db.pragma('trusted_schema = OFF');
    db.pragma('journal_mode = DELETE');
    db.pragma('secure_delete = ON');
    // The cascades the live stores rely on (a bulk run's targets, a chat's messages).
    db.pragma('foreign_keys = ON');
  } catch (err) {
    db.close();
    throw err;
  }
  return { path, db, wasWal, changed: false };
}

/** Rebuilds a copy that changed, closes it, checks no journal file is beside it and sets its journal mode back. */
function closeCopy(copy: OpenCopy, failed: boolean): void {
  try {
    if (!failed && copy.changed) copy.db.exec('VACUUM');
  } finally {
    copy.db.close();
  }
  if (failed) return;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (presentAt(`${copy.path}${suffix}`)) throw new Error(`A ${suffix.slice(1)} file was left beside a copy the contained strip changed.`);
  }
  if (copy.wasWal) setJournalBytes(copy.path, 2);
}

/** The members of `EngineDb` a store on a copy may use: the handle and the text codec. */
const COPY_ENGINE_MEMBERS = ['getDb', 'enc', 'dec', 'tryDec', 'decStrict'] as const;

/**
 * The few members of `EngineDb` the stores below read on a copy: the handle and the text codec of
 * the live engine.db (`engineTextCodec`, the same key derivation and functions). The copy is
 * byte-equal to the live file, so the live key reads it. A text that is encrypted and cannot be
 * decrypted (no key, a wrong key, damaged) throws, and the pass with it: a seeded line in the
 * `profile` block that cannot be read cannot be found and taken out, and a copy is not kept with
 * it.
 *
 * The stores take an `EngineDb`, so the object is one by type only. Any other member a store
 * reads, a method or a getter, throws with its name instead of reading as undefined, and the pass
 * with it: a getter such as `hashIsKeyed` would otherwise read as false and change what a store
 * does without a sign. `contained-copy.test.ts` runs every store on the copy with the full seed.
 * @internal exported for that test.
 */
export function copyEngine(db: Database.Database, codec: EngineTextCodec): EngineDb {
  const dec = (text: string): string => {
    if (!text) return text;
    const r = codec.decStrict(text);
    if (!r.ok) throw new Error('Stored text in the copy of engine.db cannot be decrypted with the vault key.');
    return r.text;
  };
  const members: Pick<EngineDb, (typeof COPY_ENGINE_MEMBERS)[number]> = {
    getDb: () => db, enc: (text) => codec.enc(text), dec, tryDec: dec, decStrict: (text) => codec.decStrict(text),
  };
  const allowed: ReadonlySet<PropertyKey> = new Set(COPY_ENGINE_MEMBERS);
  return new Proxy(members, {
    get(target, key) {
      if (allowed.has(key)) return (target as Record<PropertyKey, unknown>)[key];
      // A symbol is the runtime's own question (inspection, iteration), never a store's member.
      if (typeof key === 'symbol') return undefined;
      throw new Error(`A store on the copy of engine.db read EngineDb.${key}, which the copy does not provide.`);
    },
  }) as unknown as EngineDb;
}

/** Whether a row of a copy of datastore.db links the subject, read as `DataStore.hasRecordsForSubject` reads it. */
function recordProbeOn(db: Database.Database | null, dropped?: (collection: string) => boolean): RecordProbe {
  return {
    hasRecordsForSubject(subjectId: string): boolean {
      if (db === null || !hasTable(db, 'ds_collections')) return false;
      for (const c of db.prepare('SELECT name, schema_json FROM ds_collections').all() as Array<{ name: unknown; schema_json: unknown }>) {
        if (typeof c.name !== 'string' || !COLLECTION_NAME_RE.test(c.name) || RESERVED_NAMES.has(c.name) || typeof c.schema_json !== 'string') {
          throw new Error('ds_collections in the copy does not read.');
        }
        if (dropped?.(c.name) === true) continue;
        const columns = JSON.parse(c.schema_json) as Array<{ name?: unknown; type?: unknown }>;
        const subjectCols = columns.filter((col) => col.type === 'subject').map((col) => col.name);
        if (subjectCols.length === 0) continue;
        if (!subjectCols.every((n): n is string => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) throw new Error('ds_collections in the copy does not read.');
        const sql = `SELECT 1 FROM "ds_${c.name}" WHERE ${subjectCols.map((n) => `"${n}" = ?`).join(' OR ')} LIMIT 1`;
        if (db.prepare(sql).get(...subjectCols.map(() => subjectId)) !== undefined) return true;
      }
      return false;
    },
  };
}

/** The sinks whose own functions take a handle, registered with stores on the copies. */
function copySinks(history: Database.Database | null, engine: Database.Database | null, codec: EngineTextCodec): Map<string, ContainedTxSink> {
  const registry = new ContainedSinkRegistry();
  const triggers = (): TriggerStore | null => (engine === null ? null : new TriggerStore(copyEngine(engine, codec)));
  registerThreadContentSinks(registry, {
    knowledgeLayer: () => null,
    durableStore: () => Promise.resolve(null),
    threadStore: () => (history === null ? null : new ThreadStore(history)),
    promptStore: () => null,
  });
  registerStoreErasureSinks(registry, { triggers, bulkLedger: () => null });
  registerContainedGapSinks(registry, { triggers, workflows: () => null });
  const out = new Map<string, ContainedTxSink>();
  for (const s of registry.all()) if (s.target.kind === 'tx') out.set(s.name, s as ContainedTxSink);
  return out;
}

function sinkOf(sinks: Map<string, ContainedTxSink>, name: string): ContainedTxSink {
  const s = sinks.get(name);
  if (s === undefined) throw new Error(`The contained sink ${name} is not registered.`);
  return s;
}

/** How many ids one `IN (…)` takes. */
const CHUNK = 500;

function deleteIn(db: Database.Database, sql: (marks: string) => string, ids: readonly string[]): number {
  let n = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    n += db.prepare(sql(part.map(() => '?').join(','))).run(...part).changes;
  }
  return n;
}

/**
 * Leaves what the contained sinks erase out of `copies`, by the containers read from `live` now
 * and what they reached in the copy of history.db and in the live one. Call it once, after the
 * last file is copied and before any copy is hashed, sealed or read for sending. Returns what was
 * left out. Throws on any error; the caller then fails the copy.
 */
export function stripContainedFromCopies(copies: ContainedCopies, live: ContainedLive): ContainedLeftOut {
  const liveIds = containedIdsLive(live);
  const opened: OpenCopy[] = [];
  let failed = true;
  try {
    const open = (path: string | null | undefined): OpenCopy | null => {
      if (path === null || path === undefined || !existsSync(path)) return null;
      const c = openCopy(path);
      opened.push(c);
      return c;
    };
    const history = open(copies.history);
    const engine = open(copies.engine);
    // Read first in the copies too: a record the copy holds that the live file no longer does is
    // still a container (the set is a superset, never a subset).
    const containers = unionIds(liveIds, containedIn(engine?.db ?? null, history?.db ?? null));
    // The notes of reports the copy does not carry, contained containers or not: a stamped report
    // is never carried, and its note holds its run and the hash of its text.
    const notes = history !== null ? dropUncarriedReportNotes(history, notesKeptFor(copies.carriedReports, liveStampedReportIds(live.stampedArtifacts))) : 0;
    if (containers.threads.length === 0 && containers.bulkRuns.length === 0) {
      failed = false;
      return { ...NO_CONTAINED_LEFT_OUT, rows: notes };
    }
    const agentMemory = open(copies.agentMemory);
    const datastore = open(copies.datastore);
    const ids = unionIds(containers, reachedIn(history?.db ?? null, containers.threads));
    const left = strip(ids, history, engine, agentMemory, datastore, copies.sweeps ?? null, engineTextCodec(live.vaultKey));
    left.rows += notes;
    failed = false;
    return left;
  } finally {
    // Every copy is closed; the first error is the one that is thrown.
    let firstError: unknown = null;
    for (const c of opened.reverse()) {
      try { closeCopy(c, failed); } catch (err) { if (firstError === null) firstError = err; }
    }
    if (firstError !== null && !failed) throw firstError;
  }
}

/**
 * The exact form of {@link strip}, for an export taken while a store connection's erasure has not
 * finished: what that erasure removes, and nothing it keeps. Where the copy form deletes what a
 * sink only marks or withdraws live, this form does what the sink does live.
 */
export interface ExactErasureForm {
  /** The store connections (`api`) whose erasure has not finished; `unknown`: the marks could not be read. */
  readonly connections: readonly string[] | 'unknown';
  /**
   * Whether the erasure purges the legacy memories of the chats: the contained-knowledge sink
   * does only through a running knowledge layer (`contained-knowledge-sink.ts`, `layer !== null`).
   */
  readonly legacy: boolean;
  /** Tables the erasure drops (`DataStore.dropStampedFor`): their rows no longer hold a subject when the subjects are reaped. */
  readonly tableDropped: (collection: string) => boolean;
  /** The reports the erasure removes (`ArtifactStore.eraseStampedFor`): their notes go first. */
  readonly reports: readonly string[];
  /**
   * Where the live chats are read from to ask whether a subject anchors one, when there is no copy
   * of history.db: `deleted` names the chats once the erasure deleted them (they anchor nothing
   * then), null before.
   */
  readonly anchors?: ((deleted: readonly string[] | null) => ThreadAnchorProbe) | undefined;
  /**
   * Where the tables are read from to ask whether a subject is linked, when there is no copy of
   * datastore.db: `afterTables` once the erasure dropped its tables.
   */
  readonly records?: ((afterTables: boolean) => RecordProbe) | undefined;
}

/** What {@link strip} took, for the export's count: entries and remembered texts, and subjects. */
interface StripTally {
  knowledge: number;
  subjects: number;
}

function strip(ids: ContainedSinkIds, history: OpenCopy | null, engine: OpenCopy | null, agentMemory: OpenCopy | null, datastore: OpenCopy | null, sweeps: CopyLedgers | null, codec: EngineTextCodec, exact: ExactErasureForm | null = null, tally: StripTally = { knowledge: 0, subjects: 0 }): ContainedLeftOut {
  const left: ContainedLeftOut = { ...NO_CONTAINED_LEFT_OUT };
  const ctx: ContainedSinkCtx = { kind: 'copy', connectionId: null, containerIds: ids };
  const sinks = copySinks(history?.db ?? null, engine?.db ?? null, codec);
  // Rebuilt whatever the counts say: a rewrite in place (an entry handed to another source's
  // wording, a run blanked) counts no row, and its old bytes must not stay in a free page.
  for (const c of [history, engine, agentMemory]) if (c !== null) c.changed = true;
  const count = (_copy: OpenCopy, n: number): void => {
    left.rows += n;
  };
  // The subjects' oracle, as the sinks build it (`makeSubjectExternalRefs`): the chats and the
  // tables. Live, the reap inside the memory purge runs in the own stage, before the tables are
  // dropped and the chats deleted; the reap of the chats' subjects runs after both. The exact form
  // asks each as of its stage.
  const recordsAt = (afterTables: boolean): RecordProbe => exact?.records?.(afterTables)
    ?? recordProbeOn(datastore?.db ?? null, afterTables ? exact?.tableDropped : undefined);
  const anchorsAt = (afterChats: boolean): ThreadAnchorProbe => exact?.anchors?.(afterChats ? ids.threads : null)
    ?? (history !== null ? new ThreadStore(history.db) : { listBySubjectId: (): readonly unknown[] => [] });

  // engine.db, before the chats go: what they taught and the memories they wrote.
  let knowledge: KnowledgeStore | null = null;
  if (engine !== null) {
    const db = engine.db;
    const ce = copyEngine(db, codec);
    left.bulk_runs = hasTable(db, 'bulk_runs') ? countIn(db, 'bulk_runs', 'id', ids.bulkRuns) : 0;
    for (const name of ['bulk-triggers', 'bulk-runs', 'audit-requests']) count(engine, sinkOf(sinks, name).erase(ctx, db));
    // The plans the chats made, and the plans that run a workflow they made: read before the
    // entries, whose plan can name one no erasure has recorded yet.
    const plans = containedPlanRows(db, ids.threads);
    const planIds = new Set([...plans.only.filter((r) => r.kind === 'trigger').map((r) => r.id), ...plans.planIds]);
    // The entries in every state: no mail is sent from a copy.
    count(engine, deleteIn(db, (m) => `DELETE FROM approval_entries WHERE id IN (${m})`, containedApprovals(db, ids, [...planIds]).map((r) => r.id)));
    const workflows = new WorkflowStore(ce);
    const triggers = new TriggerStore(ce);
    const reads = workflowRunReadsOn(history?.db ?? null);
    for (const r of plans.only) if (r.kind === 'workflow' && workflows.removeExact(r.id, reads)) count(engine, 1);
    for (const p of planIds) if (triggers.remove(p)) count(engine, 1);
    // The keyword cards the chats proposed or that are stamped with the connection, by the sink
    // itself (`keyword-cards.ts`, `keywordCardsSink`); the copy form leaves every card out
    // (`covered-by-stamped-strip`). Marks that cannot be read: every stamped card.
    if (exact !== null && hasTable(db, 'keyword_cards')) {
      if (exact.connections === 'unknown') count(engine, dropAllStampedCards(db, ids.threads));
      else for (const c of exact.connections) count(engine, keywordCardsSink.erase({ kind: 'api', connectionId: c, containerIds: ids }, db));
    }
    knowledge = new KnowledgeStore(ce, new SubjectStore(ce), null, { readOnly: true });
    const removed = knowledge.deleteByThreads(ids.threads).removed;
    tally.knowledge += removed;
    count(engine, removed);
  }
  if (agentMemory !== null && (exact === null || exact.legacy)) {
    const graph = engine !== null ? new MemoryGraphStore(copyEngine(engine.db, codec)) : null;
    // Live, the knowledge layer reaps the subjects of a purged memory that nothing else holds
    // (`KnowledgeLayer._reapOrphanSubjects`, installed on its graph store); the exact form does
    // the same on the copy, asked while the chats are still there, as live.
    if (exact !== null && graph !== null && engine !== null) {
      const subjects = new SubjectStore(copyEngine(engine.db, codec));
      graph.setOrphanSubjectReaper((candidates) => {
        const refs = makeSubjectExternalRefs(anchorsAt(false), recordsAt(false));
        if (refs === null) return [];
        const reaped = subjects.reapOrphans(candidates, refs);
        tally.subjects += reaped.length;
        return reaped;
      });
    }
    for (const t of ids.threads) {
      const memoryIds = (agentMemory.db.prepare('SELECT id FROM memories WHERE source_thread_id = ?').all(t) as Array<{ id: string }>).map((r) => r.id);
      if (memoryIds.length === 0) continue;
      if (engine !== null && knowledge !== null && graph !== null) {
        knowledge.recordLinkedMints(t, memoryIds);
        count(engine, graph.purgeMemories(memoryIds));
      }
      const purged = purgeThreadMemoriesOn(agentMemory.db, t);
      tally.knowledge += purged;
      count(agentMemory, purged);
    }
  }

  // history.db: the runs' content, the debug captures, the questions, then the chats.
  if (history !== null) {
    const db = history.db;
    left.threads = hasTable(db, 'threads') ? countIn(db, 'threads', 'id', ids.threads) : 0;
    count(history, sinkOf(sinks, 'run-content').erase(ctx, db));
    count(history, sinkOf(sinks, 'wire-snapshots').erase(ctx, db));
    const sessions = [...new Set([...ids.threads, ...ids.pipelines])];
    if (exact !== null) {
      // Live, the questions are withdrawn, not deleted (`thread-erasure.ts`, the prompts sink):
      // the same call on the copy.
      if (hasTable(db, 'pending_prompts')) {
        const prompts = new PromptStore(db);
        for (const s of sessions) count(history, prompts.withdrawForDeletedThread(s, true));
      }
      // The notes of which run saved a report the erasure removes go before it
      // (`stamped-sinks.ts`, artifacts-stamped, `RunHistory.forgetArtifactRuns`).
      if (hasTable(db, 'artifact_run_refs')) count(history, deleteIn(db, (m) => `DELETE FROM artifact_run_refs WHERE artifact_id IN (${m})`, exact.reports));
    } else if (hasTable(db, 'pending_prompts')) {
      count(history, deleteIn(db, (m) => `DELETE FROM pending_prompts WHERE session_id IN (${m})`, sessions));
    }
    count(history, sinkOf(sinks, 'threads').erase(ctx, db));
  }

  // engine.db, once the chats are gone: the merge records, then the subjects the chats created.
  if (engine !== null && knowledge !== null) {
    const minted = knowledge.threadMintIds(ids.threads);
    if (minted.length > 0) {
      if (sweeps !== null) left.files += removeLedgers(sweeps, minted);
      const refs = makeSubjectExternalRefs(anchorsAt(true), recordsAt(true));
      if (refs === null) throw new Error('The subjects in the copy cannot be checked.');
      const { reaped } = knowledge.reapThreadMints(ids.threads, refs);
      tally.subjects += reaped.length;
      count(engine, reaped.length);
    }
    // The records of which chat created which subject go with the chats.
    count(engine, deleteIn(engine.db, (m) => `DELETE FROM subject_mints WHERE thread_id IN (${m})`, ids.threads));
  }
  return left;
}

/** Marks that cannot be read: every keyword card with a stamp, and every card one of `threads` proposed. */
function dropAllStampedCards(db: Database.Database, threads: readonly string[]): number {
  const mine = new Set(threads);
  const ids = (db.prepare('SELECT id, thread_id, stamp_json FROM keyword_cards').all() as Array<{ id: string; thread_id: unknown; stamp_json: unknown }>)
    .filter((r) => {
      if (typeof r.thread_id === 'string' && mine.has(r.thread_id)) return true;
      let stamp: ReturnType<typeof readStamp>;
      try { stamp = readStamp(JSON.parse(String(r.stamp_json))); } catch { stamp = 'unreadable'; }
      return stamp === 'unreadable' || stamp.length > 0;
    })
    .map((r) => r.id);
  return deleteIn(db, (m) => `DELETE FROM keyword_cards WHERE id IN (${m})`, ids);
}

/** The copies {@link eraseExactlyOnCopies} changes, by path; each must be a copy, never a live file. */
export interface ExactErasureCopies {
  readonly engine: string | null;
  readonly history: string | null;
  readonly agentMemory: string | null;
}

/** What {@link eraseExactlyOnCopies} took. */
export interface ExactErasureResult {
  /** What the erasure reaches: the chats, list jobs, runs, workflow runs and workflows. */
  readonly ids: ContainedSinkIds;
  /** Of those chats, the ones the copy of history.db held: an export lists them without their content. */
  readonly threads: readonly string[];
  readonly knowledge: number;
  readonly subjects: number;
  /** The merge records in sweeps/ the erasure removes, by file name. */
  readonly ledgers: readonly string[];
}

/**
 * Applies to copies of the stores what the store connections' erasures that have not finished
 * remove, through the same functions their sinks call, so an export read from the copies holds
 * what those erasures keep and nothing they remove. `threads` and `bulkRuns` are the containers
 * (the open erasures' own records are joined in from `liveEngine`); the runs, workflow runs and
 * workflows they reach are read as the erasure reads them (`threadErasureIds`). Throws when a
 * copy cannot be changed or a read fails; the caller then withholds more, never less.
 */
export function eraseExactlyOnCopies(
  copies: ExactErasureCopies,
  containers: ErasureContainers,
  form: ExactErasureForm,
  opts: { readonly codec: EngineTextCodec; readonly liveEngine: string | null; readonly sweepsDir?: string | null | undefined },
): ExactErasureResult {
  const opened: OpenCopy[] = [];
  let failed = true;
  try {
    const open = (path: string | null): OpenCopy | null => {
      if (path === null || !existsSync(path)) return null;
      const c = openCopy(path);
      opened.push(c);
      return c;
    };
    const history = open(copies.history);
    const engine = open(copies.engine);
    const agentMemory = open(copies.agentMemory);
    let base: ContainedSinkIds = { ...NO_CONTAINED_IDS, threads: containers.threads, bulkRuns: containers.bulkRuns };
    const live = opts.liveEngine === null ? null : openLive(opts.liveEngine);
    try {
      if (live !== null) {
        const records = erasureRecords(live, true);
        base = unionIds(base, { ...records.derived, threads: [...records.derived.threads, ...records.containers.threads], bulkRuns: [...records.derived.bulkRuns, ...records.containers.bulkRuns] });
      }
    } finally {
      live?.close();
    }
    const ids = history === null ? base : unionIds(base, threadErasureIds(history.db, base.threads, base.bulkRuns));
    const ledgers: string[] = [];
    const sweeps = opts.sweepsDir === undefined || opts.sweepsDir === null ? null : ledgersNamedIn(opts.sweepsDir, ledgers);
    const present = history === null || !hasTable(history.db, 'threads') ? [] : ids.threads.filter((t) => history.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(t) !== undefined);
    const tally: StripTally = { knowledge: 0, subjects: 0 };
    if (ids.threads.length > 0 || ids.bulkRuns.length > 0) strip(ids, history, engine, agentMemory, null, sweeps, opts.codec, form, tally);
    failed = false;
    return { ids, threads: present, knowledge: tally.knowledge, subjects: tally.subjects, ledgers };
  } finally {
    let firstError: unknown = null;
    for (const c of opened.reverse()) {
      try { closeCopy(c, failed); } catch (err) { if (firstError === null) firstError = err; }
    }
    if (firstError !== null && !failed) throw firstError;
  }
}

/** The merge records of a live sweeps/ folder, read only: one the strip takes is named in `taken`, never removed. */
function ledgersNamedIn(dir: string, taken: string[]): CopyLedgers {
  const live = ledgersInDir(dir);
  return { names: () => live.names(), read: (name) => live.read(name), remove: (name) => { taken.push(name); } };
}

/**
 * The tables of the live datastore.db, read only, to ask whether a subject is linked, with the
 * tables `dropped` left out. The caller closes it.
 */
export function liveRecordProbe(path: string, dropped: (collection: string) => boolean): { probe: (afterTables: boolean) => RecordProbe; close: () => void } {
  const db = openLive(path);
  return { probe: (afterTables) => recordProbeOn(db, afterTables ? dropped : undefined), close: () => db?.close() };
}

/**
 * What a workflow's delete reads of the run history (`RunHistory.workflowRunReads`), read from the
 * copy of history.db with the statements `RunHistory.hasWorkflowRuns` and
 * `getWorkflowOriginChats` run. Without a copy of history.db every workflow counts as having runs,
 * so its chat links stay: they only hide words, never show them.
 */
function workflowRunReadsOn(history: Database.Database | null): WorkflowRunReads {
  if (history === null) return { originChats: () => [], hasRuns: () => true };
  return {
    originChats: (workflowId) => (history.prepare("SELECT DISTINCT origin_thread_id AS id FROM pipeline_runs WHERE workflow_id = ? AND origin_thread_id IS NOT NULL AND origin_thread_id != ''")
      .all(workflowId) as Array<{ id: string }>).map((r) => r.id),
    hasRuns: (workflowId) => history.prepare('SELECT 1 FROM pipeline_runs WHERE workflow_id = ? LIMIT 1').get(workflowId) !== undefined,
  };
}

/** How many rows of `table` have `column` among `ids`. */
function countIn(db: Database.Database, table: string, column: string, ids: readonly string[]): number {
  let n = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" IN (${part.map(() => '?').join(',')})`).get(...part) as { n: number };
    n += row.n;
  }
  return n;
}

/**
 * Leaves out of the copy every merge record that names one of `subjectIds` anywhere in it, read as
 * text as the sink reads it, so one that does not parse is still found. A record that cannot be read
 * throws. Returns how many went.
 */
function removeLedgers(ledgers: CopyLedgers, subjectIds: readonly string[]): number {
  const quoted = subjectIds.map((id) => JSON.stringify(id));
  let removed = 0;
  for (const name of ledgers.names()) {
    if (!isMergeLedgerFileName(name)) continue;
    const text = ledgers.read(name);
    if (!quoted.some((q) => text.includes(q))) continue;
    ledgers.remove(name);
    removed++;
  }
  return removed;
}
