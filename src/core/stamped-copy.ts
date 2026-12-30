/**
 * Stamped data left out of a copy of a store: what a chat wrote after reading through a store
 * connection (stamped collections in `datastore.db`, keyword cards in `engine.db`). A backup and a
 * migration bundle copy these databases whole; once the owner removes the store connection, its
 * erasure reaches only the live files, so a copy that carried the data would outlive it. New
 * backups and bundles therefore carry none of it, whatever connection it came from.
 *
 * Works on the copy only, never on the live file: the caller passes the path of a snapshot it has
 * just made (`snapshotSqlite`). Any error throws, and the caller fails instead of keeping the full
 * copy. Error texts name tables, never a value from them.
 */
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { COLLECTION_NAME_RE, RESERVED_NAMES } from './data-store.js';
import { presentAt } from './stamped-presence.js';

/** What was left out of one copy: stamped collections (tables) and keyword cards (cards). */
export interface StampedLeftOut {
  tables: number;
  cards: number;
}

/**
 * The counts a manifest's `coverage` records under `stamped_left_out`, or null when it records
 * none or something of another shape. A manifest is read from disk, so its shape is checked here.
 */
export function stampedLeftOutOf(coverage: unknown): StampedLeftOut | null {
  if (typeof coverage !== 'object' || coverage === null) return null;
  const value = (coverage as { stamped_left_out?: unknown }).stamped_left_out;
  if (typeof value !== 'object' || value === null) return null;
  const { tables, cards } = value as { tables?: unknown; cards?: unknown };
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!count(tables) || !count(cards) || tables + cards === 0) return null;
  return { tables, cards };
}

/** The stores that can hold stamped data, as the copies are named. */
export type StampedCopyStore = 'datastore.db' | 'engine.db';

const SQLITE_MAGIC = 'SQLite format 3\u0000';

/**
 * Sets the journal mode bytes of the copy's header (18 and 19: 1 rollback journal, 2 WAL) and
 * returns whether they said WAL before. A snapshot holds all its pages in the main file, so the
 * bytes change no content: marked as a rollback-journal file, SQLite makes no `-wal` and `-shm`
 * beside the copy when it is opened; marked back afterwards, the copy is in the mode it was taken
 * in. Throws for a file that is not a SQLite database.
 */
export function setJournalBytes(path: string, mode: 1 | 2): boolean {
  const fd = openSync(path, 'r+');
  try {
    const header = Buffer.alloc(100);
    const read = readSync(fd, header, 0, 100, 0);
    if (read < 100 || header.toString('latin1', 0, 16) !== SQLITE_MAGIC) {
      throw new Error('The copy is not a SQLite database.');
    }
    const wasWal = header[18] === 2 && header[19] === 2;
    if (header[18] !== mode || header[19] !== mode) writeSync(fd, Buffer.from([mode, mode]), 0, 2, 18);
    return wasWal;
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a plain table of this name is in the copy. Throws when the name is taken by anything
 * else (a view, a virtual table, an index), as `stamped-presence.ts` does: what lynox keeps under
 * these names is a plain table, and a copy that says otherwise is not stripped by guesswork.
 */
function plainTable(db: Database.Database, table: string): boolean {
  const rows = db.prepare('SELECT type, sql FROM sqlite_master WHERE lower(name) = lower(?)').all(table) as Array<{ type: unknown; sql: unknown }>;
  if (rows.length === 0) return false;
  for (const row of rows) {
    if (row.type !== 'table' || typeof row.sql !== 'string' || !/^\s*CREATE\s+TABLE\b/i.test(row.sql)) {
      // A fixed text: a collection's table name was chosen in a chat.
      throw new Error('A table the strip reads in the copy is not a plain table.');
    }
  }
  return true;
}

function rowCount(db: Database.Database, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: unknown } | undefined;
  if (typeof row?.n !== 'number') throw new Error('A table the strip reads in the copy could not be counted.');
  return row.n;
}

/**
 * Drops every collection with a stamp record, whatever connection it names and whether the stamp
 * reads at all, with its row in `ds_collections`; then empties `collection_stamps` and
 * `stamp_scrub_owed`. One transaction. Returns how many collections were in the copy and whether
 * anything was removed.
 */
function stripDatastore(db: Database.Database): { tables: number; removed: boolean } {
  const hasStamps = plainTable(db, 'collection_stamps');
  const hasDebt = plainTable(db, 'stamp_scrub_owed');
  const hasCollections = plainTable(db, 'ds_collections');
  const stampRows = hasStamps ? rowCount(db, 'collection_stamps') : 0;
  const debtRows = hasDebt ? rowCount(db, 'stamp_scrub_owed') : 0;
  if (stampRows === 0 && debtRows === 0) return { tables: 0, removed: false };

  const raw = stampRows === 0 ? [] : (db.prepare('SELECT collection FROM collection_stamps').all() as Array<{ collection: unknown }>).map((r) => r.collection);
  // Every name is checked before the first drop. It is interpolated below: only a name the data
  // store could have created passes, as `createCollection` checks it.
  const names = new Set<string>();
  for (const name of raw) {
    if (typeof name !== 'string' || !COLLECTION_NAME_RE.test(name) || RESERVED_NAMES.has(name)) {
      throw new Error('collection_stamps in the copy names a collection that is not valid.');
    }
    names.add(name);
  }
  let tables = 0;
  db.transaction(() => {
    for (const name of names) {
      const table = `ds_${name}`;
      const hadTable = plainTable(db, table);
      if (hadTable) db.exec(`DROP TABLE "${table}"`);
      const hadRow = hasCollections && db.prepare('DELETE FROM ds_collections WHERE name = ?').run(name).changes > 0;
      if (hadTable || hadRow) tables++;
    }
    if (hasStamps) db.exec('DELETE FROM collection_stamps');
    if (hasDebt) db.exec('DELETE FROM stamp_scrub_owed');
  })();
  return { tables, removed: true };
}

/** Deletes every keyword card; each carries a stamp. Returns how many there were. */
function stripEngine(db: Database.Database): number {
  if (!plainTable(db, 'keyword_cards')) return 0;
  const cards = rowCount(db, 'keyword_cards');
  if (cards > 0) db.exec('DELETE FROM keyword_cards');
  return cards;
}

/**
 * Leaves the stamped data out of the copy of `store` at `copyPath` and returns what went. When
 * anything was removed, the copy is rebuilt with one `VACUUM`, so the freed pages that held it are
 * not in the file. The copy keeps the journal mode it was taken in. Throws on any error, and when
 * a journal file is left beside the copy.
 */
export function stripStampedFromCopy(copyPath: string, store: StampedCopyStore): StampedLeftOut {
  const wasWal = setJournalBytes(copyPath, 1);
  const db = new Database(copyPath, { fileMustExist: true });
  let out: StampedLeftOut;
  try {
    // The copy's schema is not trusted to run code it names.
    db.pragma('trusted_schema = OFF');
    db.pragma('journal_mode = DELETE');
    db.pragma('secure_delete = ON');
    let removed: boolean;
    if (store === 'datastore.db') {
      const result = stripDatastore(db);
      out = { tables: result.tables, cards: 0 };
      removed = result.removed;
    } else {
      const cards = stripEngine(db);
      out = { tables: 0, cards };
      removed = cards > 0;
    }
    if (removed) db.exec('VACUUM');
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (presentAt(`${copyPath}${suffix}`)) throw new Error(`A ${suffix.slice(1)} file was left beside the copy of ${store}.`);
  }
  if (wasWal) setJournalBytes(copyPath, 2);
  return out;
}
