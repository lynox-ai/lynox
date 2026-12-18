/**
 * What a write by name answers a writer without a chat (a task, a workflow step without one, a
 * helper): one answer for a table that is not there and one that is stamped, so no write tells it
 * which stamped names there are; creating under a taken name answers alike whether the table is
 * stamped or not. The owner and a chat keep the plain answers.
 *
 * And the erasure of a connection: a stamp record whose collection row is gone goes with its table
 * when it names that connection, and stays, with its table, when it names another.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { DataStore, type RowStamp } from './data-store.js';
import { StampedWriteRefused } from './stamp-write-rule.js';

const ACME = 'acme.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const COLS = [{ name: 'sku', type: 'string' as const }, { name: 'price', type: 'number' as const }];
const SCOPE = { type: 'context' as const, id: '' };
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const OWNER: StampAccess = { kind: 'owner' };
const HEADLESS: StampAccess = { kind: 'headless' };

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let containment: Containment;
let ds: DataStore;
let flags: Map<string, number>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-ds-write-answer-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  flags = new Map([['shop-chat', 0], ['clean-chat', 0]]);
  ds = new DataStore(join(dir, 'datastore.db'));
  ds.setStampGate({
    containment: () => containment,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
    }),
    isolated: () => true,
  });
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  ds.createCollection({ name: 'clean_list', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, OWNER);
  ds.insertRecords({ collection: 'clean_list', records: [{ sku: 'c1', price: 1 }], stamp: ROW }, OWNER);
  ds.createCollection({ name: 'shop_report', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, chat('shop-chat'));
  ds.insertRecords({ collection: 'shop_report', records: [{ sku: 's1', price: 2 }], stamp: ROW }, chat('shop-chat'));
});
afterEach(() => {
  ds.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const raw = (): Database.Database => (ds as unknown as { db: Database.Database }).db;
/** What a write answers, refused or not, so two answers can be compared whole. */
const outcome = (fn: () => unknown): string => {
  try { return JSON.stringify({ ok: fn() ?? null }); } catch (err: unknown) {
    return JSON.stringify({ refused: err instanceof StampedWriteRefused ? err.refusal : 'other', text: err instanceof Error ? err.message : '' });
  }
};
/** The stamped table as it was set up: its one row, and its stamp. */
const untouched = (): void => {
  expect(ds.queryRecords({ collection: 'shop_report', reader: OWNER }).rows.map((r) => r['sku'])).toEqual(['s1']);
  expect(ds.getCollectionInfo('shop_report', OWNER)?.columns.map((c) => c.name)).toEqual(['sku', 'price']);
  expect(ds.stampOf('shop_report')).not.toBeNull();
};

/** Every write by name to a table that may be there. */
const WRITES: ReadonlyArray<readonly [string, (name: string, writer: StampAccess) => unknown]> = [
  ['insertRecords', (n, w) => ds.insertRecords({ collection: n, records: [{ sku: 'h1', price: 9 }], stamp: ROW }, w)],
  ['putRowVerbatim', (n, w) => ds.putRowVerbatim(n, { sku: 'h1', price: 9 }, ROW, w)],
  ['alterCollection', (n, w) => ds.alterCollection({ collection: n, addColumns: [{ name: 'note', type: 'string' }] }, w)],
  ['deleteRecordsReturningIds', (n, w) => ds.deleteRecordsReturningIds({ collection: n, filter: { sku: 's1' } }, w)],
  ['dropCollection', (n, w) => ds.dropCollection(n, w)],
];

describe('a write by name from a writer without a chat', () => {
  it.each(WRITES)('%s: a stamped table is answered exactly as one that is not there, and nothing is written', (_name, write) => {
    const stamped = outcome(() => write('shop_report', HEADLESS));
    expect(stamped).toBe(outcome(() => write('no_such_table', HEADLESS)));
    expect(JSON.parse(stamped)).toMatchObject({ refused: 'hidden' });
    expect(stamped).not.toMatch(/shop_report|no_such_table|acme|shop-x/);
    untouched();
  });

  it.each(WRITES)('%s: a table whose stamp cannot be read is answered the same', (_name, write) => {
    raw().prepare('UPDATE collection_stamps SET stamp_json = ? WHERE collection = ?').run('{not json', 'shop_report');
    expect(ds.stampOf('shop_report')).toBe('unreadable');
    expect(outcome(() => write('shop_report', HEADLESS))).toBe(outcome(() => write('no_such_table', HEADLESS)));
    expect(ds.queryRecords({ collection: 'shop_report', reader: OWNER }).rows.map((r) => r['sku'])).toEqual(['s1']);
  });

  it.each(WRITES)('%s: a clean table is written as before', (_name, write) => {
    expect(JSON.parse(outcome(() => write('clean_list', HEADLESS)))).toHaveProperty('ok');
  });

  it.each(WRITES)('%s: the owner and a chat still get the plain answer for a table that is not there', (name, write) => {
    const expected = name === 'dropCollection'
      ? JSON.stringify({ ok: false })
      : JSON.stringify({ refused: 'other', text: 'Collection "no_such_table" not found.' });
    for (const writer of [OWNER, chat('clean-chat')]) expect(outcome(() => write('no_such_table', writer))).toBe(expected);
  });
});

describe('creating a table from a writer without a chat', () => {
  const create = (name: string, writer: StampAccess) => () =>
    ds.createCollection({ name, scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, writer);

  it('answers a stamped name exactly as a clean name that is taken, without saying it exists', () => {
    const stamped = outcome(create('shop_report', HEADLESS));
    expect(stamped).toBe(outcome(create('clean_list', HEADLESS)));
    expect(JSON.parse(stamped)).toMatchObject({ refused: 'name_taken' });
    expect(stamped).not.toMatch(/exists|shop_report|acme|shop-x/);
    untouched();
  });

  it('creates under a free name as before', () => {
    expect(JSON.parse(outcome(create('fresh_list', HEADLESS)))).toHaveProperty('ok');
    expect(ds.stampOf('fresh_list')).toBeNull();
  });

  it('counts only the tables it can list against the table limit, so a stamped one does not show through it', () => {
    // 99 clean tables and the stamped one: 100 in all, 99 the writer without a chat can list.
    for (let i = 0; i < 98; i++) ds.createCollection({ name: `filler_${i}`, scope: SCOPE, columns: COLS }, OWNER);
    expect(ds.listCollections(HEADLESS)).toHaveLength(99);
    for (const writer of [OWNER, chat('clean-chat')]) {
      expect(outcome(create('one_more', writer))).toMatch(/Maximum of 100 tables reached/);
    }
    expect(JSON.parse(outcome(create('one_more', HEADLESS)))).toHaveProperty('ok');
    // Now 100 it can list: the limit holds for it as for anyone.
    expect(outcome(create('one_too_many', HEADLESS))).toMatch(/Maximum of 100 tables reached/);
  });

  it('does not count a table whose stamp cannot be read either, as the list does not show it', () => {
    raw().prepare('UPDATE collection_stamps SET stamp_json = ? WHERE collection = ?').run('{not json', 'shop_report');
    expect(ds.stampOf('shop_report')).toBe('unreadable');
    for (let i = 0; i < 98; i++) ds.createCollection({ name: `filler_${i}`, scope: SCOPE, columns: COLS }, OWNER);
    expect(ds.listCollections(HEADLESS)).toHaveLength(99);
    expect(outcome(create('one_more', OWNER))).toMatch(/Maximum of 100 tables reached/);
    expect(JSON.parse(outcome(create('one_more', HEADLESS)))).toHaveProperty('ok');
  });

  it('still tells the owner and a chat that the name exists', () => {
    for (const writer of [OWNER, chat('clean-chat')]) {
      expect(outcome(create('clean_list', writer))).toBe(JSON.stringify({ refused: 'other', text: 'A table named "clean_list" already exists.' }));
    }
  });
});

describe('the erasure of a connection and a stamp record without its collection row', () => {
  /** A table with a stamp record but no collection row, as a file written before the foreign key held. */
  const orphan = (name: string, connectionId: string): void => {
    const db = raw();
    db.pragma('foreign_keys = OFF');
    db.exec(`CREATE TABLE "ds_${name}" (_id INTEGER PRIMARY KEY, sku TEXT)`);
    db.prepare(`INSERT INTO "ds_${name}" (sku) VALUES ('o1')`).run();
    db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)')
      .run(name, JSON.stringify([{ kind: 'api', connectionId, host: ACME }]));
    db.pragma('foreign_keys = ON');
  };
  const tables = (): string[] => (raw().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ds\\_%' ESCAPE '\\' AND name != 'ds_collections' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  const records = (): string[] => (raw().prepare('SELECT collection FROM collection_stamps ORDER BY collection').all() as Array<{ collection: string }>).map((r) => r.collection);

  it('takes the record and its table when it names the erased connection', () => {
    orphan('lost_x', 'shop-x');
    expect(ds.dropStampedFor(X)).toBe(2);
    expect(tables()).toEqual(['ds_clean_list']);
    expect(records()).toEqual([]);
  });

  it('holds its name: no table is made under it, and the answer is the one for a taken name', () => {
    orphan('lost_y', 'shop-y');
    const create = (writer: StampAccess) => () => ds.createCollection({ name: 'lost_y', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, writer);
    expect(outcome(create(HEADLESS))).toBe(outcome(() => ds.createCollection({ name: 'clean_list', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, HEADLESS)));
    expect(outcome(create(OWNER))).toBe(JSON.stringify({ refused: 'other', text: 'A table named "lost_y" already exists.' }));
    expect(outcome(create(chat('shop-chat')))).toBe(JSON.stringify({ refused: 'other', text: 'A table named "lost_y" already exists.' }));
    expect(ds.getCollectionInfo('lost_y', OWNER)).toBeNull();
    expect(records()).toEqual(['lost_y', 'shop_report']);
  });

  it('keeps the record, and with it the stamp of its table, when it names another connection', () => {
    orphan('lost_y', 'shop-y');
    expect(ds.dropStampedFor(X)).toBe(1);
    expect(tables()).toEqual(['ds_clean_list', 'ds_lost_y']);
    expect(records()).toEqual(['lost_y']);
    expect(ds.stampOf('lost_y')).toEqual([{ kind: 'api', connectionId: 'shop-y', host: ACME }]);
    // The other connection's erasure then takes both.
    expect(ds.dropStampedFor({ kind: 'api', connectionId: 'shop-y' })).toBe(1);
    expect(tables()).toEqual(['ds_clean_list']);
    expect(records()).toEqual([]);
  });
});
