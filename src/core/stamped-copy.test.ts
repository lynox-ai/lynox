/**
 * Stamped data left out of a copy of a store (`stamped-copy.ts`): every stamped collection with its
 * records, the stamp records and the scrub debt in a copy of `datastore.db`, every keyword card in
 * a copy of `engine.db`; clean data stays, no byte of what went is in the file, no journal file is
 * left beside it, and the live file is not touched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DataStore, type RowStamp } from './data-store.js';
import { EngineDb } from './engine-db.js';
import { snapshotSqlite } from './sqlite-snapshot.js';
import { liveStampedCounts, stampedCardsInDb, stampedDataInDb } from './stamped-presence.js';
import { stampedLeftOutOf, stripStampedFromCopy } from './stamped-copy.js';
import { BackupManager, backupOnVersionChange } from './backup.js';
import { decryptBuffer, deriveBackupKey } from './backup-crypto.js';
import { MigrationExporter } from './migration-export.js';
import { decryptChunk } from './migration-crypto.js';
import { _resetWorkspaceAccess } from './workspace-access.js';

const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const OWNER = { kind: 'owner' } as const;
const SCOPE = { type: 'context' as const, id: '' };
const COLS = [{ name: 'sku', type: 'string' as const }, { name: 'note', type: 'string' as const }];
const STAMPED_VALUE = 'STAMPED-VALUE-7f3a';
const CARD_VALUE = 'CARD-VALUE-91c2';
const CLEAN_VALUE = 'CLEAN-VALUE-1';
const STAMP = JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }]);

let dir = '';
let savedDataDir: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-stamped-copy-'));
  savedDataDir = process.env['LYNOX_DATA_DIR'];
  _resetWorkspaceAccess();
});
afterEach(() => {
  if (savedDataDir === undefined) delete process.env['LYNOX_DATA_DIR']; else process.env['LYNOX_DATA_DIR'] = savedDataDir;
  _resetWorkspaceAccess();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A data store at `path` with a clean collection, a collection stamped with a connection and one
 * whose stamp does not read, each holding a record, and a scrub still owed. Built through the real
 * DataStore; the stamps are written as the store writes them, into its own tables.
 */
function stampedDatastore(path: string): void {
  const ds = new DataStore(path);
  try {
    for (const name of ['clean_notes', 'stamped_orders', 'stamped_unreadable']) {
      ds.createCollection({ name, scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, OWNER);
      const note = name === 'clean_notes' ? CLEAN_VALUE : `${STAMPED_VALUE}-${name}`;
      ds.insertRecords({ collection: name, records: [{ sku: 'a', note }], stamp: ROW }, OWNER);
    }
    const db = (ds as unknown as { db: Database.Database }).db;
    db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('stamped_orders', STAMP);
    db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('stamped_unreadable', 'not a stamp');
    db.prepare('INSERT INTO stamp_scrub_owed (id) VALUES (1)').run();
  } finally {
    ds.close();
  }
}

/** An engine database at `path` with one keyword card holding a distinctive value. */
function engineWithCard(path: string): void {
  const engine = new EngineDb(path, '');
  try {
    engine.getDb().prepare(`INSERT INTO keyword_cards (id, thread_id, stamp_json, state, accepted_json, not_in_catalog_json, created_at)
      VALUES ('card-1', 'shop-chat', ?, 'proposed', ?, '[]', '2026-12-26T00:00:00.000Z')`).run(STAMP, JSON.stringify([CARD_VALUE]));
  } finally {
    engine.close();
  }
}

const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const tableNames = (db: Database.Database): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);

describe('stripStampedFromCopy on a copy of datastore.db', () => {
  it('drops every stamped collection with its records, the stamp records and the debt; keeps the clean one', () => {
    const live = join(dir, 'datastore.db');
    stampedDatastore(live);
    const copy = join(dir, 'copy', 'datastore.db');
    mkdirSync(join(dir, 'copy'));
    snapshotSqlite(live, copy);
    expect(readFileSync(copy).includes(STAMPED_VALUE)).toBe(true);
    const liveBefore = sha(live);
    const modeBefore = [...readFileSync(copy).subarray(18, 20)];

    expect(stripStampedFromCopy(copy, 'datastore.db')).toEqual({ tables: 2, cards: 0 });
    expect([...readFileSync(copy).subarray(18, 20)]).toEqual(modeBefore);

    expect(readFileSync(copy).includes(STAMPED_VALUE)).toBe(false);
    for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(`${copy}${suffix}`)).toBe(false);
    expect(sha(live)).toBe(liveBefore);
    const db = new Database(copy, { readonly: true });
    try {
      expect(stampedDataInDb(db)).toBe(false);
      // Rebuilt: no page freed by the drop is left in the file.
      expect(db.pragma('freelist_count', { simple: true })).toBe(0);
      const names = tableNames(db);
      expect(names).toContain('ds_clean_notes');
      expect(names).not.toContain('ds_stamped_orders');
      expect(names).not.toContain('ds_stamped_unreadable');
      expect((db.prepare('SELECT name FROM ds_collections ORDER BY name').all() as Array<{ name: string }>).map((r) => r.name)).toEqual(['clean_notes']);
      expect((db.prepare('SELECT note FROM ds_clean_notes').get() as { note: string }).note).toBe(CLEAN_VALUE);
    } finally {
      db.close();
    }
    // The copy still opens as a data store, which sets WAL mode again on its own.
    const reopened = new DataStore(copy);
    reopened.close();
  });

  it('strips a copy whose header says WAL without a -wal or -shm beside it, and leaves it in WAL mode', () => {
    const live = join(dir, 'datastore.db');
    stampedDatastore(live);
    const db = new Database(live);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    const copy = join(dir, 'wal-copy.db');
    writeFileSync(copy, readFileSync(live));
    expect([...readFileSync(copy).subarray(18, 20)]).toEqual([2, 2]);
    expect(stripStampedFromCopy(copy, 'datastore.db')).toEqual({ tables: 2, cards: 0 });
    expect([...readFileSync(copy).subarray(18, 20)]).toEqual([2, 2]);
    expect(readFileSync(copy).includes(STAMPED_VALUE)).toBe(false);
    for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(`${copy}${suffix}`)).toBe(false);
  });

  it('leaves a copy without stamped data as it is and reports nothing', () => {
    const live = join(dir, 'datastore.db');
    const ds = new DataStore(live);
    ds.createCollection({ name: 'clean_notes', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, OWNER);
    ds.insertRecords({ collection: 'clean_notes', records: [{ sku: 'a', note: CLEAN_VALUE }], stamp: ROW }, OWNER);
    ds.close();
    const copy = join(dir, 'copy.db');
    snapshotSqlite(live, copy);
    expect(stripStampedFromCopy(copy, 'datastore.db')).toEqual({ tables: 0, cards: 0 });
    expect(readFileSync(copy).includes(CLEAN_VALUE)).toBe(true);
  });

  it.each([
    ['a view under collection_stamps', "CREATE TABLE ds_collections (name TEXT); CREATE VIEW collection_stamps AS SELECT 'x' AS collection;"],
    ['a stamp record that names an invalid collection', "CREATE TABLE ds_collections (name TEXT); CREATE TABLE collection_stamps (collection TEXT, stamp_json TEXT); INSERT INTO collection_stamps VALUES ('Bad\"; DROP', '[]');"],
    ['stamp records of another shape', "CREATE TABLE collection_stamps (name TEXT, stamp_json TEXT); INSERT INTO collection_stamps VALUES ('orders', '[]');"],
  ])('throws for %s, so the caller does not keep the copy', (_what, sql) => {
    const copy = join(dir, 'crafted.db');
    const db = new Database(copy);
    db.exec(sql);
    db.close();
    expect(() => stripStampedFromCopy(copy, 'datastore.db')).toThrow();
  });

  it('names no table in its error: a collection table that is not a plain table', () => {
    const copy = join(dir, 'crafted-view.db');
    const db = new Database(copy);
    db.exec("CREATE TABLE ds_collections (name TEXT); CREATE TABLE collection_stamps (collection TEXT, stamp_json TEXT); INSERT INTO collection_stamps VALUES ('chat_chosen_name', '[]'); CREATE VIEW ds_chat_chosen_name AS SELECT 1 AS x;");
    db.close();
    let message = '';
    try { stripStampedFromCopy(copy, 'datastore.db'); } catch (err: unknown) { message = (err as Error).message; }
    expect(message).toBe('A table the strip reads in the copy is not a plain table.');
    expect(message).not.toContain('chat_chosen_name');
  });

  it('fails before any drop when a stamp record names a reserved collection name', () => {
    const live = join(dir, 'datastore.db');
    stampedDatastore(live);
    const copy = join(dir, 'reserved.db');
    snapshotSqlite(live, copy);
    const db = new Database(copy);
    // A stamp record without its collection row, as a crafted file can hold it.
    db.pragma('foreign_keys = OFF');
    // Inserted after the valid records: a drop that ran per name would have taken them first.
    db.prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('collections', '[]')").run();
    db.close();
    expect(() => stripStampedFromCopy(copy, 'datastore.db')).toThrow('collection_stamps in the copy names a collection that is not valid.');
    const after = new Database(copy, { readonly: true });
    try {
      const names = tableNames(after);
      expect(names).toContain('ds_collections');
      expect(names).toContain('ds_stamped_orders');
    } finally {
      after.close();
    }
  });

  it('empties the stamp records even where no collection row takes them with it', () => {
    const live = join(dir, 'datastore.db');
    stampedDatastore(live);
    const copy = join(dir, 'orphan.db');
    snapshotSqlite(live, copy);
    const db = new Database(copy);
    // A stamp record without its collection row: dropping collection rows cannot cascade to it.
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('orphan_orders', '[]')").run();
    db.close();
    stripStampedFromCopy(copy, 'datastore.db');
    const after = new Database(copy, { readonly: true });
    try {
      expect((after.prepare('SELECT COUNT(*) AS n FROM collection_stamps').get() as { n: number }).n).toBe(0);
    } finally {
      after.close();
    }
  });

  it('throws for a file that is not a SQLite database', () => {
    const copy = join(dir, 'garbage.db');
    writeFileSync(copy, Buffer.alloc(200, 7));
    expect(() => stripStampedFromCopy(copy, 'datastore.db')).toThrow('not a SQLite database');
  });
});

describe('stripStampedFromCopy on a copy of engine.db', () => {
  it('deletes every keyword card, and no byte of one stays in the copy', () => {
    const live = join(dir, 'engine.db');
    engineWithCard(live);
    const copy = join(dir, 'engine-copy.db');
    snapshotSqlite(live, copy);
    expect(readFileSync(copy).includes(CARD_VALUE)).toBe(true);

    expect(stripStampedFromCopy(copy, 'engine.db')).toEqual({ tables: 0, cards: 1 });

    expect(readFileSync(copy).includes(CARD_VALUE)).toBe(false);
    for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(`${copy}${suffix}`)).toBe(false);
    const db = new Database(copy, { readonly: true });
    try {
      expect(stampedCardsInDb(db)).toBe(false);
      expect(db.pragma('freelist_count', { simple: true })).toBe(0);
      expect(tableNames(db)).toContain('keyword_cards');
    } finally {
      db.close();
    }
  });

  it('throws when keyword_cards is not a plain table', () => {
    const copy = join(dir, 'crafted-engine.db');
    const db = new Database(copy);
    db.exec("CREATE VIEW keyword_cards AS SELECT 'c1' AS id;");
    db.close();
    expect(() => stripStampedFromCopy(copy, 'engine.db')).toThrow('not a plain table');
  });
});

describe('liveStampedCounts: what a restore would take away', () => {
  it('counts every stamped collection, readable or not, and every keyword card; none without the files', () => {
    expect(liveStampedCounts(dir)).toEqual({ tables: 0, cards: 0 });
    stampedDatastore(join(dir, 'datastore.db'));
    engineWithCard(join(dir, 'engine.db'));
    expect(liveStampedCounts(dir)).toEqual({ tables: 2, cards: 1 });
  });

  it('does not know the count of a store it cannot read to tell', () => {
    const db = new Database(join(dir, 'datastore.db'));
    db.exec("CREATE VIEW collection_stamps AS SELECT 'x' AS collection;");
    db.close();
    expect(liveStampedCounts(dir)).toBeNull();
  });
});

describe('stampedLeftOutOf', () => {
  it.each([
    [{ stamped_left_out: { tables: 2, cards: 1 } }, { tables: 2, cards: 1 }],
    [{ stamped_left_out: { tables: 0, cards: 3 } }, { tables: 0, cards: 3 }],
    [{ stamped_left_out: { tables: 0, cards: 0 } }, null],
    [{ stamped_left_out: { tables: -1, cards: 2 } }, null],
    [{ stamped_left_out: { tables: 1.5, cards: 0 } }, null],
    [{ stamped_left_out: { tables: '1', cards: 0 } }, null],
    [{ workspace: 'omitted-sidecar' }, null],
    [undefined, null],
  ])('reads %j as %j', (coverage, expected) => {
    expect(stampedLeftOutOf(coverage)).toEqual(expected);
  });
});

/** A source data dir with a memory note, a data store and, unless told otherwise, an engine database. */
function sourceDir(opts: { stamped: boolean }): string {
  const src = join(dir, 'src');
  mkdirSync(join(src, 'memory'), { recursive: true });
  writeFileSync(join(src, 'memory', 'note.md'), 'from the source');
  if (opts.stamped) {
    stampedDatastore(join(src, 'datastore.db'));
    engineWithCard(join(src, 'engine.db'));
  } else {
    const ds = new DataStore(join(src, 'datastore.db'));
    ds.createCollection({ name: 'clean_notes', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, OWNER);
    ds.insertRecords({ collection: 'clean_notes', records: [{ sku: 'a', note: CLEAN_VALUE }], stamp: ROW }, OWNER);
    ds.close();
    new EngineDb(join(src, 'engine.db'), '').close();
  }
  process.env['LYNOX_DATA_DIR'] = src;
  return src;
}

describe('a backup leaves stamped data out', () => {
  it.each([['a plain', null], ['an encrypted', 'a-vault-key-for-the-stamped-copy-test']] as const)('%s backup holds no stamped collection, card or byte of them, keeps clean data and records the counts', async (_kind, key) => {
    const src = sourceDir({ stamped: true });
    const backupDir = join(dir, 'backups');
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: key !== null }, key).createBackup();
    expect(result.success).toBe(true);
    expect(result.manifest.coverage).toEqual({ stamped_left_out: { tables: 2, cards: 1 } });
    expect(result.stamped_left_out).toEqual({ tables: 2, cards: 1 });
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf-8')) as { coverage?: unknown };
    expect(manifest.coverage).toEqual({ stamped_left_out: { tables: 2, cards: 1 } });

    const plain = (name: string): Buffer => {
      const raw = readFileSync(join(result.path, name));
      return key === null ? raw : decryptBuffer(raw, deriveBackupKey(key), name);
    };
    const store = plain('datastore.db');
    const engine = plain('engine.db');
    expect(store.includes(STAMPED_VALUE)).toBe(false);
    expect(store.includes(CLEAN_VALUE)).toBe(true);
    expect(engine.includes(CARD_VALUE)).toBe(false);
    const db = new Database(store);
    try {
      expect(stampedDataInDb(db)).toBe(false);
      expect(tableNames(db)).toContain('ds_clean_notes');
    } finally {
      db.close();
    }
    const edb = new Database(engine);
    try {
      expect(stampedCardsInDb(edb)).toBe(false);
    } finally {
      edb.close();
    }
    // The live file still holds it: the backup works on its copies only.
    const live = new Database(join(src, 'datastore.db'), { readonly: true });
    try { expect(stampedDataInDb(live)).toBe(true); } finally { live.close(); }
  });

  it('records no counts for a data dir without stamped data', async () => {
    const src = sourceDir({ stamped: false });
    const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    expect(result.manifest.coverage).toBeUndefined();
    expect(result.stamped_left_out).toBeUndefined();
    expect(readFileSync(join(result.path, 'datastore.db')).includes(CLEAN_VALUE)).toBe(true);
  });

  it('fails, and keeps no backup, when the copy cannot be stripped', async () => {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'memory'), { recursive: true });
    writeFileSync(join(src, 'memory', 'note.md'), 'from the source');
    const db = new Database(join(src, 'datastore.db'));
    db.exec("CREATE TABLE ds_collections (name TEXT); CREATE VIEW collection_stamps AS SELECT 'orders' AS collection;");
    db.close();
    process.env['LYNOX_DATA_DIR'] = src;
    const backupDir = join(dir, 'backups');
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(false);
    expect(result.error).toContain('not a plain table');
    expect(readdirSync(backupDir)).toEqual([]);
  });

  /** Sets the mtime of a folder and everything under it `hoursAgo` back. */
  const ageTree = (path: string, hoursAgo: number): void => {
    const when = (Date.now() - hoursAgo * 3_600_000) / 1000;
    for (const name of readdirSync(path, { recursive: true }) as string[]) utimesSync(join(path, name), when, when);
    utimesSync(path, when, when);
  };

  it('removes the temp a backup that stopped long ago left behind, and nothing else in the folder', async () => {
    const src = sourceDir({ stamped: false });
    const backupDir = join(dir, 'backups');
    const stale = join(backupDir, '2026-01-02T03040506Z.tmp');
    mkdirSync(join(stale, 'memory'), { recursive: true });
    writeFileSync(join(stale, 'datastore.db'), 'a full copy');
    writeFileSync(join(stale, 'datastore.db-journal'), 'a journal');
    writeFileSync(join(stale, 'memory', 'a.md'), 'a note');
    ageTree(stale, 25);
    const other = join(backupDir, 'notes.tmp');
    mkdirSync(other);
    ageTree(other, 25);
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(readdirSync(backupDir).filter((n) => n.endsWith('.tmp'))).toEqual(['notes.tmp']);
  });

  it('leaves a temp alone that another backup may still be writing: one written to just now, also deep inside an old folder', async () => {
    const src = sourceDir({ stamped: false });
    const backupDir = join(dir, 'backups');
    const fresh = join(backupDir, '2026-01-02T03040506Z.tmp');
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(fresh, 'datastore.db'), 'a copy being written');
    const deep = join(backupDir, '2026-01-02T03040507Z.tmp');
    mkdirSync(join(deep, 'memory'), { recursive: true });
    writeFileSync(join(deep, 'memory', 'a.md'), 'a note');
    ageTree(deep, 25);
    // The copy goes on: one file deep inside is written to now, the folders keep their old mtime.
    writeFileSync(join(deep, 'memory', 'b.md'), 'written now');
    const old = (Date.now() - 25 * 3_600_000) / 1000;
    utimesSync(join(deep, 'memory'), old, old);
    utimesSync(deep, old, old);
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    expect(existsSync(join(fresh, 'datastore.db'))).toBe(true);
    expect(existsSync(join(deep, 'memory', 'b.md'))).toBe(true);
  });

  it('carries the counts of the restored backup into the restore result', async () => {
    const src = sourceDir({ stamped: true });
    const backupDir = join(dir, 'backups');
    const key = 'a-vault-key-for-the-stamped-copy-test';
    const created = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, key).createBackup();
    expect(created.success).toBe(true);
    const target = join(dir, 'target');
    mkdirSync(join(target, 'memory'), { recursive: true });
    writeFileSync(join(target, 'config.json'), '{}');
    process.env['LYNOX_DATA_DIR'] = target;
    _resetWorkspaceAccess();
    const restored = await new BackupManager(target, { backupDir, retentionDays: 30, encrypt: false }, key).restoreBackup(created.path);
    expect(restored.success).toBe(true);
    expect(restored.stamped_left_out).toEqual({ tables: 2, cards: 1 });
  });

  it('does not carry the counts of a backup whose origin is not verified', async () => {
    const src = sourceDir({ stamped: true });
    const backupDir = join(dir, 'backups');
    const created = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, 'a-vault-key-for-the-stamped-copy-test').createBackup();
    expect(created.success).toBe(true);
    const target = join(dir, 'target');
    mkdirSync(join(target, 'memory'), { recursive: true });
    writeFileSync(join(target, 'config.json'), '{}');
    process.env['LYNOX_DATA_DIR'] = target;
    _resetWorkspaceAccess();
    // Another vault key: the manifest's MAC does not match, so its `coverage` is not shown.
    const restored = await new BackupManager(target, { backupDir, retentionDays: 30, encrypt: false }, 'another-vault-key-for-the-stamped-copy').restoreBackup(created.path, { allowUnverified: true });
    expect(restored.success).toBe(true);
    expect(restored.provenance ?? 'mismatch').not.toBe('verified');
    expect(restored.stamped_left_out).toBeUndefined();
  });
});

describe('the backup at a version change', () => {
  it('keeps the recorded version when the backup fails, so the next start tries again; records it once one succeeds', async () => {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'memory'), { recursive: true });
    const broken = new Database(join(src, 'datastore.db'));
    broken.exec("CREATE TABLE ds_collections (name TEXT); CREATE VIEW collection_stamps AS SELECT 'orders' AS collection;");
    broken.close();
    process.env['LYNOX_DATA_DIR'] = src;
    const versionFile = join(src, '.last_version');
    writeFileSync(versionFile, '2.1.0');
    const manager = new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null);
    const lines: string[] = [];
    await backupOnVersionChange(manager, versionFile, '2.2.0', (line) => { lines.push(line); });
    expect(readFileSync(versionFile, 'utf-8')).toBe('2.1.0');
    expect(lines.some((l) => l.includes('Pre-update backup failed'))).toBe(true);
    await backupOnVersionChange(manager, versionFile, '2.2.0', () => {});
    expect(readFileSync(versionFile, 'utf-8')).toBe('2.1.0');

    rmSync(join(src, 'datastore.db'));
    await backupOnVersionChange(manager, versionFile, '2.2.0', () => {});
    expect(readFileSync(versionFile, 'utf-8')).toBe('2.2.0');
  });
});

describe('a migration bundle leaves stamped data out', () => {
  const KEY = Buffer.alloc(32, 9);

  /** The plaintext of the bundle's image of `store`, its parts joined. */
  function imageOf(result: ReturnType<MigrationExporter['export']>, store: string): Buffer {
    const parts = result.manifest.chunks
      .filter((c) => c.name === store || c.name.startsWith(`${store}:part`))
      .sort((a, b) => a.seq - b.seq)
      .map((c) => decryptChunk(result.chunks.find((e) => e.seq === c.seq)!, KEY, result.manifest.manifestHash));
    expect(parts.length).toBeGreaterThan(0);
    return Buffer.concat(parts);
  }

  it('sends images without the stamped collections, cards or their bytes, and reports the counts', () => {
    const src = sourceDir({ stamped: true });
    const result = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-stamped-copy' }).export(KEY);
    expect(result.stampedLeftOut).toEqual({ tables: 2, cards: 1 });
    const store = imageOf(result, 'datastore.db');
    expect(store.includes(STAMPED_VALUE)).toBe(false);
    expect(store.includes(CLEAN_VALUE)).toBe(true);
    expect(imageOf(result, 'engine.db').includes(CARD_VALUE)).toBe(false);
    const db = new Database(store);
    try { expect(stampedDataInDb(db)).toBe(false); } finally { db.close(); }
    expect(readdirSync(src).filter((n) => n.includes('migration-tmp'))).toEqual([]);
  });

  it('reports no counts without stamped data', () => {
    const src = sourceDir({ stamped: false });
    const result = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-stamped-copy' }).export(KEY);
    expect(result.stampedLeftOut).toBeUndefined();
  });

  it('stops the export when the copy cannot be stripped, and leaves no snapshot behind', () => {
    const src = join(dir, 'src');
    mkdirSync(src, { recursive: true });
    const db = new Database(join(src, 'datastore.db'));
    db.exec("CREATE TABLE ds_collections (name TEXT); CREATE VIEW collection_stamps AS SELECT 'orders' AS collection;");
    db.close();
    process.env['LYNOX_DATA_DIR'] = src;
    expect(() => new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-stamped-copy' }).export(KEY)).toThrow('not a plain table');
    expect(readdirSync(src).filter((n) => n.includes('migration-tmp'))).toEqual([]);
  });
});
