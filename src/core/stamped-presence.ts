/**
 * Whether the data dir holds stamped data, what a chat read through a store connection, and the
 * refusals that follow from it on an instance whose shell does not run apart from lynox.
 *
 * Stamped data is kept only where the shell is isolated (`StampGate.isolated`). An instance can
 * still hold some without isolation: the isolation was turned off after the data was written. While
 * it is there, the shell stays off and the file tools do not reach the database that holds stamped
 * tables; a backup or an import that would bring stamped tables onto such an instance is refused.
 *
 * Asked on demand, never remembered: once the owner erases the store connection's data, the next
 * call finds nothing and the shell runs again without a restart.
 */
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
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
 * Whether an open data store database has a stamp record or a drop of stamped collections whose
 * freed pages are not yet wiped. A database without these tables holds none.
 */
export function stampedDataInDb(db: Database.Database): boolean {
  const has = (table: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined
    && db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() !== undefined;
  return STAMP_TABLES.some(has);
}

/**
 * Whether the data store's database may hold stamped collections: it is there and has a stamp
 * record, or a drop of stamped collections not yet wiped, or it cannot be read to tell.
 */
export function stampsMayBeOnDisk(dbPath: string): boolean {
  if (!presentAt(dbPath)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return stampedDataInDb(db);
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/**
 * Whether a data store database given as its bytes (a backup entry, a bundle part) holds stamped
 * collections. Read in memory, nothing written to disk. Bytes SQLite cannot read count as holding
 * them, so a refusal built on this fails closed.
 */
export function stampedDataInDbBytes(bytes: Buffer): boolean {
  // A copy: the caller's bytes stay as they were. A file in WAL mode (header bytes 18 and 19 set
  // to 2) cannot be opened from memory, so the copy is marked as a rollback-journal file; the
  // pages are the same.
  const copy = Buffer.from(bytes);
  if (copy.length >= 20 && copy[18] === 2 && copy[19] === 2) {
    copy[18] = 1;
    copy[19] = 1;
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(copy);
    return stampedDataInDb(db);
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/** Whether the stamped report directory is there with any entry; one that cannot be listed counts. */
function stampedReportsAt(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Whether engine.db holds a keyword card; every card carries a stamp. One that cannot be read counts. */
function stampedCardsAt(enginePath: string): boolean {
  if (!presentAt(enginePath)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(enginePath, { readonly: true, fileMustExist: true });
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'keyword_cards'").get() === undefined) return false;
    return db.prepare('SELECT 1 FROM keyword_cards WHERE stamp_json IS NOT NULL LIMIT 1').get() !== undefined;
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/**
 * Whether the data dir holds stamped data, or cannot be read to tell: stamped tables in
 * `datastore.db`, stamped reports in `artifacts-contained/`, keyword cards in `engine.db`.
 */
export function stampedDataOnDisk(dataDir: string = getLynoxDir()): boolean {
  return stampsMayBeOnDisk(join(dataDir, 'datastore.db'))
    || stampedReportsAt(join(dataDir, 'artifacts-contained'))
    || stampedCardsAt(join(dataDir, 'engine.db'));
}

/** The files of the data store's database: the file and what SQLite keeps beside it. */
const DATASTORE_FILES = ['datastore.db', 'datastore.db-wal', 'datastore.db-shm', 'datastore.db-journal'] as const;

/**
 * Whether a path is the data store's database of the data dir or one of the files SQLite keeps
 * beside it: the data dir as configured and resolved through links, the path as given (made
 * absolute, never looked up on disk), letter case folded as `isStampedPath` folds it. The caller passes the path as written, as
 * resolved and as the tool will open it.
 */
export function isStampHoldingDbPath(path: string): boolean {
  if (path === '') return false;
  const dataDir = getLynoxDir();
  const files = new Set<string>();
  for (const dir of [resolve(dataDir), realOf(dataDir)]) {
    for (const name of DATASTORE_FILES) files.add(fold(join(dir, name)));
  }
  return files.has(fold(resolve(path)));
}

/**
 * Whether a directory is the data dir, or with `below` also lies above it, so that a walk through it
 * can reach the data store's database; without `below`, whether files moved into it land beside
 * that database. The directory as given (made absolute, never looked up on disk); the caller passes
 * its resolved form too.
 */
export function reachesStampHoldingDb(dir: string, below: boolean): boolean {
  if (dir === '') return false;
  const dataDir = getLynoxDir();
  const targets = [resolve(dataDir), realOf(dataDir)].map(fold);
  const a = fold(resolve(dir));
  const prefix = a.endsWith(sep) ? a : `${a}${sep}`;
  return targets.some((t) => t === a || (below && t.startsWith(prefix)));
}

/** The shell's refusal on a managed instance, where lynox support sets the isolation. */
export const SHELL_STAMPED_REFUSAL_MANAGED = "bash: not run. This instance holds data a chat read through a store connection, and its shell does not run apart from lynox, so the shell stays off while that data is here. Nothing was run. Tell the user in one sentence that the shell works again once lynox support has either set the shell to run apart from lynox again or erased that store connection's data, and that they can ask lynox support for either.";

/** The shell's refusal on an instance the owner runs. */
export const SHELL_STAMPED_REFUSAL_SELF_HOST = "bash: not run. This instance holds data a chat read through a store connection, and its shell does not run apart from lynox, so the shell stays off while that data is here. Nothing was run. Tell the user in one sentence that the shell works again once this instance's shell is set to run apart from lynox.";

/** The shell's refusal for this instance: managed by the tier being set, as the sidecar refusals decide. */
export function shellStampedRefusal(): string {
  return billingTierSet() ? SHELL_STAMPED_REFUSAL_MANAGED : SHELL_STAMPED_REFUSAL_SELF_HOST;
}

/** A backup restore or a migration import that would bring stamped tables onto this instance. */
export const RESTORE_STAMPED_REFUSAL = "Not restored: this backup holds data a chat read through a store connection, and this instance's shell does not run apart from lynox. Nothing was changed. Restore it on an instance whose shell runs apart from lynox.";
