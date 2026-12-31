/**
 * Whether the data dir holds stamped data, what a chat read through a store connection, and the
 * refusals that follow from it on an instance whose shell does not run apart from lynox.
 *
 * Stamped data is kept only where the shell is isolated (`StampGate.isolated`). An instance can
 * still hold some without isolation: the isolation was turned off after the data was written. While
 * it is there, the shell stays off and the file tools do not reach the databases that hold it or
 * their copies; a backup or an import that would bring stamped data onto such an instance is refused.
 *
 * Asked on demand, never remembered: once the owner erases the store connection's data, the next
 * call finds nothing and the shell runs again without a restart.
 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import Database from 'better-sqlite3';
import { getLynoxDir } from './config.js';
import { fold, realOf } from './stamped-paths.js';
import { billingTierSet } from './sidecar-refusals.js';

/** Whether anything is at the path, a link included. An error other than "not there" counts as there. */
export function presentAt(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** The tables of the data store that say a stamped collection is, or was, in the file. */
const STAMP_TABLES = ['collection_stamps', 'stamp_scrub_owed'] as const;

/**
 * Whether a table of this name has a row. No table of the name: false. Throws when the name is
 * taken by anything other than a plain table (a view, a virtual table, an index), so a crafted file
 * is not read through another module's code and a caller that fails closed counts it as holding data.
 */
function tableHasRow(db: Database.Database, table: string): boolean {
  const rows = db.prepare('SELECT type, sql FROM sqlite_master WHERE lower(name) = lower(?)').all(table) as Array<{ type: unknown; sql: unknown }>;
  if (rows.length === 0) return false;
  for (const row of rows) {
    if (row.type !== 'table' || typeof row.sql !== 'string' || !/^\s*CREATE\s+TABLE\b/i.test(row.sql)) {
      throw new Error(`${table} is not a plain table`);
    }
  }
  return db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() !== undefined;
}

/**
 * Whether an open data store database has a stamp record or a drop of stamped collections whose
 * freed pages are not yet wiped. A database without these tables holds none. Throws when it
 * cannot tell; every caller counts that as holding stamped data.
 */
export function stampedDataInDb(db: Database.Database): boolean {
  return STAMP_TABLES.some((table) => tableHasRow(db, table));
}

/** Whether an open engine database holds a keyword card; every card carries a stamp. Throws as {@link stampedDataInDb}. */
export function stampedCardsInDb(db: Database.Database): boolean {
  return tableHasRow(db, 'keyword_cards');
}

/** The databases that can hold stamped data, and how each is asked. */
export const STAMP_HOLDING_DBS = {
  'datastore.db': stampedDataInDb,
  'engine.db': stampedCardsInDb,
} as const satisfies Record<string, (db: Database.Database) => boolean>;
export type StampHoldingDb = keyof typeof STAMP_HOLDING_DBS;

/**
 * Whether the database file at `path` holds stamped data as `store` keeps it, or cannot be read to
 * tell. Opened read-only and closed again. A store in WAL mode is read with its `-wal`, so rows a
 * writer committed and not yet checkpointed count; when no connection has the file open, SQLite may
 * leave a `-shm` beside it, which the next writer takes over.
 */
function stampedAt(path: string, store: StampHoldingDb): boolean {
  if (!presentAt(path)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    return STAMP_HOLDING_DBS[store](db);
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/**
 * Whether the data store's database may hold stamped collections: it is there and has a stamp
 * record, or a drop of stamped collections not yet wiped, or it cannot be read to tell.
 */
export function stampsMayBeOnDisk(dbPath: string): boolean {
  return stampedAt(dbPath, 'datastore.db');
}

/**
 * Whether a database given as its bytes (a backup entry, a bundle image) holds stamped data as
 * `store` keeps it. Read in memory, nothing written to disk. Bytes SQLite cannot read count as
 * holding it, so a refusal built on this fails closed.
 */
export function stampedDataInDbBytes(bytes: Buffer, store: StampHoldingDb = 'datastore.db'): boolean {
  // A copy, so the caller's bytes stay as they were, and wiped after: it may be the plaintext of an
  // encrypted backup. A file in WAL mode (header bytes 18 and 19 set to 2) cannot be opened from
  // memory, so the copy is marked as a rollback-journal file; the pages are the same.
  const copy = Buffer.from(bytes);
  let db: Database.Database | null = null;
  try {
    if (copy.length >= 20 && copy[18] === 2 && copy[19] === 2) {
      copy[18] = 1;
      copy[19] = 1;
    }
    db = new Database(copy);
    // The schema of these bytes is not ours: nothing in it may run code it names.
    db.pragma('trusted_schema = OFF');
    return STAMP_HOLDING_DBS[store](db);
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
    copy.fill(0);
  }
}

/**
 * How much stamped data the live data dir holds, as a restore would lose it: the collections with
 * a stamp record in `datastore.db` (whether the stamp reads or not) and the keyword cards in
 * `engine.db`. Each database opened read-only, as {@link stampedAt} does, and closed again; one
 * that is not there holds none. Null when either cannot be read to tell.
 */
export function liveStampedCounts(dataDir: string = getLynoxDir()): { tables: number; cards: number } | null {
  const count = (path: string, table: string, sql: string): number | null => {
    if (!presentAt(path)) return 0;
    let db: Database.Database | null = null;
    try {
      db = new Database(path, { readonly: true, fileMustExist: true });
      db.pragma('trusted_schema = OFF');
      // A table of the name that is not a plain table throws, and the count is not known.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE lower(name) = lower(?)").get(table) === undefined) return 0;
      tableHasRow(db, table);
      const row = db.prepare(sql).get() as { n?: unknown } | undefined;
      return typeof row?.n === 'number' && Number.isSafeInteger(row.n) && row.n >= 0 ? row.n : null;
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* best-effort */ }
    }
  };
  const tables = count(join(dataDir, 'datastore.db'), 'collection_stamps', 'SELECT COUNT(DISTINCT collection) AS n FROM collection_stamps');
  const cards = count(join(dataDir, 'engine.db'), 'keyword_cards', 'SELECT COUNT(*) AS n FROM keyword_cards');
  return tables === null || cards === null ? null : { tables, cards };
}

/**
 * Whether the stamped report directory holds a report, or cannot be read to tell. What the store
 * keeps after the erasure of every report does not count: its index as an empty list and an empty
 * `versions/`. Any other entry counts, a leftover a write did not finish too.
 */
function stampedReportsAt(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (name === 'index.json' && lstatSync(path).isFile()) {
        const index: unknown = JSON.parse(readFileSync(path, 'utf-8'));
        if (Array.isArray(index) && index.length === 0) continue;
        return true;
      }
      if (name === 'versions' && lstatSync(path).isDirectory() && readdirSync(path).length === 0) continue;
    } catch {
      return true;
    }
    return true;
  }
  return false;
}

/**
 * Whether the data dir holds stamped data, or cannot be read to tell: stamped tables in
 * `datastore.db`, stamped reports in `artifacts-contained/`, keyword cards in `engine.db`. Asked
 * per call (by every shell command without isolation): two read-only opens and a directory read.
 */
export function stampedDataOnDisk(dataDir: string = getLynoxDir()): boolean {
  return stampedAt(join(dataDir, 'datastore.db'), 'datastore.db')
    || stampedReportsAt(join(dataDir, 'artifacts-contained'))
    || stampedAt(join(dataDir, 'engine.db'), 'engine.db');
}

/**
 * The directories of the data dir that hold copies of its databases: backups, the copy a backup
 * check makes, and an export while it is made (`data-dir-inventory.ts`).
 */
export const DB_COPY_DIRS = ['backups', 'backup-check', 'export-staging'] as const;

/** The path's segments below the data dir, folded; null when it is not the data dir or below it. */
function segmentsInDataDir(path: string): string[] | null {
  const dataDir = getLynoxDir();
  const p = fold(resolve(path));
  for (const dir of new Set([resolve(dataDir), realOf(dataDir)].map(fold))) {
    const rel = relative(dir, p);
    if (rel === '') return [];
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    return rel.split(sep);
  }
  return null;
}

/**
 * Whether a path in the data dir is a database that can hold stamped data, or a copy of one: a
 * name that starts with `datastore.db` or `engine.db` (the file, its `-wal`, `-shm` and `-journal`,
 * a staged or snapshot copy), at the data dir's root or at any depth in a directory of copies
 * ({@link DB_COPY_DIRS}) or in the scratch directory of an import's re-encryption (`.rekey-*`).
 * Elsewhere, in the workspace say, such a name is a file of the user's. The data dir as configured
 * and resolved through links, the path as given (made absolute, never looked up on disk), letter
 * case folded as `isStampedPath` folds it. The caller passes the path as written, as resolved and as
 * the tool will open it.
 */
export function isStampHoldingDbPath(path: string): boolean {
  if (path === '') return false;
  const segments = segmentsInDataDir(path);
  if (segments === null || segments.length === 0) return false;
  const top = segments[0]!;
  const inCopies = segments.length === 1 || (DB_COPY_DIRS as readonly string[]).includes(top) || top.startsWith('.rekey-');
  if (!inCopies) return false;
  const name = segments[segments.length - 1]!;
  return Object.keys(STAMP_HOLDING_DBS).some((db) => name.startsWith(db));
}

/**
 * Whether a directory reaches such a database. With `below` (a walk through it): the data dir, a
 * directory above it, or a directory of copies or below one. Without (files moved into it): the data
 * dir itself or a directory of copies or below one. The directory as given, never looked up on disk;
 * the caller passes its resolved form too.
 */
export function reachesStampHoldingDb(dir: string, below: boolean): boolean {
  if (dir === '') return false;
  const segments = segmentsInDataDir(dir);
  if (segments !== null) return segments.length === 0 || (DB_COPY_DIRS as readonly string[]).includes(segments[0]!);
  if (!below) return false;
  const a = fold(resolve(dir));
  const prefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const dataDir = getLynoxDir();
  return [resolve(dataDir), realOf(dataDir)].map(fold).some((t) => t.startsWith(prefix));
}

/** The shell's refusal on a managed instance, where lynox support sets the isolation. */
export const SHELL_STAMPED_REFUSAL_MANAGED = "bash: not run. This instance holds data a chat read through a store connection, and its shell does not run apart from lynox, so the shell stays off while that data is here. Nothing was run. Tell the user in one sentence that the shell works again once lynox support has either set the shell to run apart from lynox again or erased that store connection's data, and that they can ask lynox support for either.";

/** The shell's refusal on an instance the owner runs. */
export const SHELL_STAMPED_REFUSAL_SELF_HOST = "bash: not run. This instance holds data a chat read through a store connection, and its shell does not run apart from lynox, so the shell stays off while that data is here. Nothing was run. Tell the user in one sentence that the shell works again once this instance's shell is set to run apart from lynox.";

/** The shell's refusal for this instance: managed by the tier being set, as the sidecar refusals decide. */
export function shellStampedRefusal(): string {
  return billingTierSet() ? SHELL_STAMPED_REFUSAL_MANAGED : SHELL_STAMPED_REFUSAL_SELF_HOST;
}

/** A backup restore or a migration import that would bring stamped data onto this instance. */
export const RESTORE_STAMPED_REFUSAL = "Not restored: this backup holds data a chat read through a store connection, and this instance's shell does not run apart from lynox. Nothing was changed. Restore it on an instance whose shell runs apart from lynox.";
