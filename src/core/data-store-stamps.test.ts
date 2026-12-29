/**
 * The rule on stamped tables in the DataStore: a table a chat contained for a store connection
 * writes carries the connections it was written under, in the same transaction as the write; a
 * contained chat writes only into stamped tables; any other chat is contained for a table's stamp
 * before a write answers it; a writer without a chat writes clean tables only; and the erasure of
 * a connection drops every table stamped with it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import ts from 'typescript';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment, normalizeStamp, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { DataStore, StampedWriteRefused, type RowStamp, type StampedWriteRefusal } from './data-store.js';
import { datastoreStampedSink } from './stamped-sinks.js';
import { ContainedSinkRegistry, NO_CONTAINED_IDS } from './contained-sinks.js';
import { eraseThreads } from './thread-erasure.js';
import { stampWriterOf } from '../tools/builtin/private-thread.js';

const ACME = 'acme.myshopify.com';
const OTHER = 'other.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const Y = { kind: 'api', connectionId: 'shop-y' } as const;
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const COLS = [{ name: 'sku', type: 'string' as const }, { name: 'price', type: 'number' as const }];
const SCOPE = { type: 'context' as const, id: '' };
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const OWNER: StampAccess = { kind: 'owner' };
const HEADLESS: StampAccess = { kind: 'headless' };

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let mirror: ContainmentMirror;
let containment: Containment;
let ds: DataStore;
let flags: Map<string, number>;
/** Whether the instance's shell runs apart from the engine; stamped data is kept only then. */
let isolated = true;

beforeEach(() => {
  isolated = true;
  dir = mkdtempSync(join(tmpdir(), 'lynox-ds-stamps-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  mirror = new ContainmentMirror(mirrorDb);
  containment = new Containment(engineDb.getDb(), mirror);
  flags = new Map([['shop-chat', 0], ['other-shop-chat', 0], ['clean-chat', 0], ['old-chat', 0]]);
  ds = new DataStore(join(dir, 'datastore.db'));
  ds.setStampGate({
    containment: () => containment,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
    }),
    isolated: () => isolated,
  });
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  containment.contain({ kind: 'thread', id: 'other-shop-chat' }, Y, OTHER);
});
afterEach(() => {
  vi.unstubAllEnvs();
  ds.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const raw = (): Database.Database => (ds as unknown as { db: Database.Database }).db;
const stampRows = (): Array<{ collection: string; stamp_json: string }> =>
  raw().prepare('SELECT collection, stamp_json FROM collection_stamps ORDER BY collection').all() as Array<{ collection: string; stamp_json: string }>;
const create = (name: string, writer: StampAccess, columns = COLS): void => { ds.createCollection({ name, scope: SCOPE, columns, uniqueKey: ['sku'] }, writer); };
const insert = (name: string, writer: StampAccess, sku = 'a'): { inserted: number; updated: number } =>
  ds.insertRecords({ collection: name, records: [{ sku, price: 1 }], stamp: ROW }, writer);
const refusal = (fn: () => unknown): StampedWriteRefusal | 'none' | 'other' => {
  try { fn(); return 'none'; } catch (err: unknown) { return err instanceof StampedWriteRefused ? err.refusal : 'other'; }
};
const markErasure = (c: { connectionId: string }): void => {
  engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')")
    .run(`e-${c.connectionId}`, c.connectionId);
};
const count = (name: string): number => (raw().prepare(`SELECT COUNT(*) AS n FROM "ds_${name}"`).get() as { n: number }).n;

// Stamped data is kept only where the shell runs apart from the engine: a shell in the engine's own
// container reaches every file of the data dir. Writes that would leave a stamp are refused there,
// clean writes are not, and the owner can still remove what an instance kept before.
describe('an instance whose shell is not isolated', () => {
  it('keeps no stamped table: a contained chat creates none, and nothing is written', () => {
    isolated = false;
    expect(refusal(() => create('shop_report', chat('shop-chat')))).toBe('no_isolation');
    expect(ds.listCollections().map((c) => c.name)).not.toContain('shop_report');
    expect(stampRows()).toEqual([]);
  });

  it('leaves clean writes as they were', () => {
    isolated = false;
    create('owner_kpis', OWNER);
    expect(insert('owner_kpis', chat('clean-chat'))).toMatchObject({ inserted: 1 });
    expect(ds.stampOf('owner_kpis')).toBeNull();
  });

  it('adds to no stamped table it kept before, the owner\'s write included, lets no chat remove from it, and lets the owner drop it', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    isolated = false;
    expect(refusal(() => insert('shop_report', chat('shop-chat'), 'b'))).toBe('no_isolation');
    expect(refusal(() => insert('shop_report', OWNER, 'b'))).toBe('no_isolation');
    expect(count('shop_report')).toBe(1);
    // A chat's removal answers its filter with what is there: refused, and nothing is removed.
    expect(refusal(() => ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, chat('shop-chat')))).toBe('no_isolation');
    expect(refusal(() => ds.dropCollection('shop_report', chat('shop-chat')))).toBe('no_isolation');
    expect(count('shop_report')).toBe(1);
    expect(ds.dropCollection('shop_report', OWNER)).toBe(true);
    expect(stampRows()).toEqual([]);
  });
});

describe('a contained chat', () => {
  it('stamps the table it creates with its connections and their hosts, in datastore.db', () => {
    create('shop_report', chat('shop-chat'));
    expect(ds.stampOf('shop_report')).toEqual([{ ...X, host: ACME }]);
    expect(stampRows()).toHaveLength(1);
  });

  it('writes into its own stamped table, and its connections join the stamp when another contained chat writes', () => {
    create('shop_report', chat('shop-chat'));
    expect(insert('shop_report', chat('shop-chat'))).toMatchObject({ inserted: 1 });
    insert('shop_report', chat('other-shop-chat'), 'b');
    expect(ds.stampOf('shop_report')).toEqual(normalizeStamp([{ ...X, host: ACME }, { ...Y, host: OTHER }]));
    // Writing answered it with what is in the table, so it reads it: contained for X as well.
    expect(containment.holdsStamp('other-shop-chat', normalizeStamp([{ ...X, host: ACME }]))).toBe(true);
    expect(flags.get('other-shop-chat')).toBe(1);
  });

  it('writes nothing into a clean table: no insert, no delete, no drop, no new column, and the table stays clean', () => {
    create('owner_kpis', chat('clean-chat'));
    insert('owner_kpis', OWNER);
    expect(refusal(() => insert('owner_kpis', chat('shop-chat'), 'b'))).toBe('clean_target');
    expect(refusal(() => ds.deleteRecords({ collection: 'owner_kpis', filter: { sku: 'a' } }, chat('shop-chat')))).toBe('clean_target');
    expect(refusal(() => ds.dropCollection('owner_kpis', chat('shop-chat')))).toBe('clean_target');
    expect(refusal(() => ds.alterCollection({ collection: 'owner_kpis', addColumns: [{ name: 'note', type: 'string' }] }, chat('shop-chat')))).toBe('clean_target');
    expect(refusal(() => ds.putRowVerbatim('owner_kpis', { sku: 'a', price: 2 }, ROW, chat('shop-chat')))).toBe('clean_target');
    expect(count('owner_kpis')).toBe(1);
    expect(ds.stampOf('owner_kpis')).toBeNull();
    expect(ds.getCollectionInfo('owner_kpis', { kind: 'owner' })?.columns.map((c) => c.name)).toEqual(['sku', 'price']);
  });

  it('creates no table under a CRM name and no subject column', () => {
    for (const name of ['contacts', 'companies', 'people', 'deals', 'interactions']) {
      expect(refusal(() => create(name, chat('shop-chat'))), name).toBe('shared_name');
    }
    expect(refusal(() => create('linked', chat('shop-chat'), [{ name: 'sku', type: 'string' }, { name: 'who', type: 'subject', subjectKind: 'person' } as never]))).toBe('subject_column');
    expect(ds.listCollections({ kind: 'owner' })).toEqual([]);
    expect(stampRows()).toEqual([]);
  });

  it('adds no subject column to a stamped table, whoever writes', () => {
    create('shop_report', chat('shop-chat'));
    const subject = [{ name: 'who', type: 'subject' as const, subjectKind: 'person' as const }];
    expect(refusal(() => ds.alterCollection({ collection: 'shop_report', addColumns: subject }, chat('shop-chat')))).toBe('subject_column');
    expect(refusal(() => ds.alterCollection({ collection: 'shop_report', addColumns: subject }, OWNER))).toBe('subject_column');
  });

  it('writes nothing when one of its connections has the unknown host, not even a clean table', () => {
    engineDb.getDb().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'old-chat', 'api', 'shop-x', datetime('now'))").run();
    expect(refusal(() => create('old_report', chat('old-chat')))).toBe('host_unknown');
    create('owner_kpis', OWNER);
    expect(refusal(() => insert('owner_kpis', chat('old-chat')))).toBe('host_unknown');
    expect(ds.listCollections({ kind: 'owner' }).map((c) => c.name)).toEqual(['owner_kpis']);
  });

  it('writes nothing stamped with a connection that is being erased', () => {
    create('shop_report', chat('shop-chat'));
    markErasure(X);
    expect(refusal(() => insert('shop_report', chat('shop-chat')))).toBe('erasing');
    expect(refusal(() => create('shop_report_2', chat('shop-chat')))).toBe('erasing');
    expect(count('shop_report')).toBe(0);
    expect(ds.getCollectionInfo('shop_report_2', { kind: 'owner' })).toBeNull();
  });
});

describe('a chat that is not contained for a stamped table', () => {
  it('is contained for its stamp and made private before the write answers it', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    expect(containment.writerStamp('clean-chat')).toBe('clean');
    const r = insert('shop_report', chat('clean-chat'));
    expect(r).toEqual({ inserted: 0, updated: 1, errors: [] });
    expect(containment.writerStamp('clean-chat')).toEqual([{ ...X, host: ACME }]);
    expect(flags.get('clean-chat')).toBe(1);
  });

  it('is contained before a delete counts and before a drop', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    expect(ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, chat('clean-chat'))).toBe(1);
    expect(containment.writerStamp('clean-chat')).toEqual([{ ...X, host: ACME }]);
    create('shop_report_2', chat('shop-chat'));
    flags.set('drop-chat', 0);
    expect(ds.dropCollection('shop_report_2', chat('drop-chat'))).toBe(true);
    expect(containment.writerStamp('drop-chat')).toEqual([{ ...X, host: ACME }]);
  });

  it('is refused, with nothing written, when it cannot be contained', () => {
    create('shop_report', chat('shop-chat'));
    // A thread the thread store does not know: the private flag cannot be set.
    expect(() => insert('shop_report', chat('ghost-chat'))).toThrow(/private flag/);
    expect(count('shop_report')).toBe(0);
    markErasure(X);
    expect(refusal(() => insert('shop_report', chat('clean-chat')))).toBe('erasing');
    expect(containment.writerStamp('clean-chat')).toBe('clean');
  });

  it('gets no count from a stamped table before it is contained: the limit error comes after', () => {
    create('shop_report', chat('shop-chat'));
    expect(() => ds.insertRecords({ collection: 'shop_report', records: Array.from({ length: 1001 }, (_, i) => ({ sku: String(i) })), stamp: ROW }, chat('clean-chat'))).toThrow(/Maximum 1000/);
    // The batch limit names no count of the table; the check that does runs after the stamp.
    expect(containment.writerStamp('clean-chat')).toBe('clean');
    raw().prepare("UPDATE ds_collections SET record_count = 100000 WHERE name = 'shop_report'").run();
    expect(() => insert('shop_report', chat('clean-chat'))).toThrow(/current: 100000/);
    expect(containment.writerStamp('clean-chat')).toEqual([{ ...X, host: ACME }]);
  });
});

describe('a provisioned instance booted without containment', () => {
  it('refuses every chat write to a table, as its dispatch holds every chat; the owner and a run without a chat write as before', () => {
    create('kpis', OWNER);
    insert('kpis', OWNER);
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-1');
    ds.setStampGate({ containment: () => null, threadStore: () => null, isolated: () => true });
    for (const who of ['shop-chat', 'clean-chat']) {
      expect(refusal(() => create(`t_${who.replace('-', '_')}`, chat(who)))).toBe('unreadable');
      expect(refusal(() => insert('kpis', chat(who), 'b'))).toBe('unreadable');
      expect(refusal(() => ds.deleteRecords({ collection: 'kpis', filter: { sku: 'a' } }, chat(who)))).toBe('unreadable');
      expect(refusal(() => ds.dropCollection('kpis', chat(who)))).toBe('unreadable');
    }
    expect(count('kpis')).toBe(1);
    insert('kpis', OWNER, 'c');
    insert('kpis', HEADLESS, 'd');
    create('owner_table', OWNER);
    expect(count('kpis')).toBe(3);
    expect(ds.stampOf('kpis')).toBeNull();
  });
});

describe('a writer without a chat', () => {
  it('writes clean tables, and nothing stamped', () => {
    create('kpis', HEADLESS);
    insert('kpis', HEADLESS);
    expect(ds.stampOf('kpis')).toBeNull();
    create('shop_report', chat('shop-chat'));
    // Answered as a table that is not there (`data-store-write-answer.test.ts`).
    expect(refusal(() => insert('shop_report', HEADLESS))).toBe('hidden');
    expect(refusal(() => ds.putRowVerbatim('shop_report', { sku: 'a', price: 2 }, ROW, HEADLESS))).toBe('hidden');
    expect(refusal(() => ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, HEADLESS))).toBe('hidden');
    expect(refusal(() => ds.dropCollection('shop_report', HEADLESS))).toBe('hidden');
    expect(ds.getCollectionInfo('shop_report', { kind: 'owner' })).not.toBeNull();
  });

  it('is what a tool run without a chat writes as', () => {
    expect(stampWriterOf({ currentThreadId: undefined, originThreadId: undefined } as never)).toEqual(HEADLESS);
    expect(stampWriterOf({ currentThreadId: 't1', originThreadId: undefined } as never)).toEqual(chat('t1'));
    expect(stampWriterOf({ currentThreadId: undefined, originThreadId: 'origin' } as never)).toEqual(chat('origin'));
  });
});

describe('the owner', () => {
  it('writes stamped and clean tables, and the stamp stays as it is', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', OWNER);
    expect(ds.stampOf('shop_report')).toEqual([{ ...X, host: ACME }]);
    create('owner_kpis', OWNER);
    insert('owner_kpis', OWNER);
    expect(ds.stampOf('owner_kpis')).toBeNull();
    expect(ds.dropCollection('shop_report', OWNER)).toBe(true);
    expect(stampRows()).toEqual([]);
  });

  it('deletes from and drops a table whose stamp cannot be read, so the erasure of everything reaches it', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'), 'b');
    raw().prepare("UPDATE collection_stamps SET stamp_json = 'not json' WHERE collection = 'shop_report'").run();
    expect(ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, OWNER)).toBe(1);
    expect(ds.stampOf('shop_report')).toBe('unreadable');
    expect(ds.dropCollection('shop_report', OWNER)).toBe(true);
    expect(ds.getCollectionInfo('shop_report', { kind: 'owner' })).toBeNull();
    expect(stampRows()).toEqual([]);
  });

  it('is the only one who deletes there: a chat or a writer without one is refused', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    raw().prepare("UPDATE collection_stamps SET stamp_json = 'not json' WHERE collection = 'shop_report'").run();
    for (const w of [chat('shop-chat'), chat('clean-chat')]) {
      expect(refusal(() => ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, w))).toBe('unreadable');
      expect(refusal(() => ds.dropCollection('shop_report', w))).toBe('unreadable');
    }
    // A writer without a chat is answered as for a table that is not there.
    expect(refusal(() => ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, HEADLESS))).toBe('hidden');
    expect(refusal(() => ds.dropCollection('shop_report', HEADLESS))).toBe('hidden');
    expect(count('shop_report')).toBe(1);
  });
});

describe('the stamp record', () => {
  it('is written in the same transaction as the table: when it cannot be written, there is no table', () => {
    raw().exec('ALTER TABLE collection_stamps RENAME TO collection_stamps_gone');
    expect(() => create('shop_report', chat('shop-chat'))).toThrow();
    raw().exec('ALTER TABLE collection_stamps_gone RENAME TO collection_stamps');
    expect(ds.getCollectionInfo('shop_report', { kind: 'owner' })).toBeNull();
    expect(raw().prepare("SELECT name FROM sqlite_master WHERE name = 'ds_shop_report'").get()).toBeUndefined();
  });

  it('is written in the same transaction as the insert that grows it: when it cannot be, no row lands', () => {
    create('shop_report', chat('shop-chat'));
    raw().exec("CREATE TRIGGER no_stamp_update BEFORE UPDATE ON collection_stamps BEGIN SELECT RAISE(ABORT, 'stamp update refused'); END");
    expect(() => insert('shop_report', chat('other-shop-chat'))).toThrow(/stamp update refused/);
    expect(count('shop_report')).toBe(0);
    expect(ds.stampOf('shop_report')).toEqual([{ ...X, host: ACME }]);
  });

  it('refuses a write when the stamp changed between the check and the write', () => {
    create('shop_report', chat('shop-chat'));
    const before = ds.stampOf('shop_report');
    const orig = ds.stampOf.bind(ds);
    let calls = 0;
    (ds as unknown as { stampOf: typeof ds.stampOf }).stampOf = (n: string) => (++calls >= 3 ? normalizeStamp([{ ...Y, host: OTHER }]) : orig(n));
    expect(refusal(() => insert('shop_report', chat('shop-chat')))).toBe('changed');
    (ds as unknown as { stampOf: typeof ds.stampOf }).stampOf = orig;
    expect(count('shop_report')).toBe(0);
    expect(ds.stampOf('shop_report')).toEqual(before);
  });

  it('reads unreadable for a broken value, and no one adds to such a table, the owner included', () => {
    create('shop_report', chat('shop-chat'));
    for (const bad of ['not json', '[]', '[{"kind":"api","connectionId":"shop-x","host":"?"}]', '[{"kind":"api","connectionId":"shop-x"}]']) {
      raw().prepare("UPDATE collection_stamps SET stamp_json = ? WHERE collection = 'shop_report'").run(bad);
      expect(ds.stampOf('shop_report'), bad).toBe('unreadable');
      expect(refusal(() => insert('shop_report', chat('shop-chat'))), bad).toBe('unreadable');
      expect(refusal(() => insert('shop_report', OWNER)), bad).toBe('unreadable');
    }
  });

  it('is gone with its table, and a clean table has none', () => {
    create('kpis', chat('clean-chat'));
    expect(stampRows()).toEqual([]);
    create('shop_report', chat('shop-chat'));
    ds.dropCollection('shop_report', chat('shop-chat'));
    expect(stampRows()).toEqual([]);
  });

  it('keeps a stamped table out of the boot drop of empty CRM-shaped tables', () => {
    create('contacts', OWNER);
    raw().prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('contacts', ?)").run(JSON.stringify([{ ...X, host: ACME }]));
    expect(ds.dropEmptyCrmOverlaps([])).toEqual([]);
    expect(ds.getCollectionInfo('contacts', { kind: 'owner' })).not.toBeNull();
  });
});

describe('the erasure of a store connection', () => {
  const registry = (): ContainedSinkRegistry => {
    const r = new ContainedSinkRegistry();
    r.register(datastoreStampedSink(() => ds, () => join(dir, 'datastore.db')));
    return r;
  };
  const erase = (connectionId: string | null) => eraseThreads(registry(), { history: null, engine: null }, { kind: connectionId === null ? 'chat' : 'api', connectionId, containerIds: { ...NO_CONTAINED_IDS, threads: ['shop-chat'] } });

  it('drops every table stamped with the connection, at any host, and keeps the others', async () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    // Before the next write contains the other shop's chat for this shop as well.
    create('other_report', chat('other-shop-chat'));
    create('both_shops', chat('shop-chat'));
    insert('both_shops', chat('other-shop-chat'));
    create('owner_kpis', OWNER);
    raw().prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('owner_kpis', 'broken')").run();
    create('clean_kpis', OWNER);
    const res = await erase('shop-x');
    expect(res.ok).toBe(true);
    expect(res.sinks).toEqual([expect.objectContaining({ name: 'datastore-stamped', state: 'done', count: 3 })]);
    expect(ds.listCollections({ kind: 'owner' }).map((c) => c.name).sort()).toEqual(['clean_kpis', 'other_report']);
    expect(raw().prepare("SELECT name FROM sqlite_master WHERE name IN ('ds_shop_report', 'ds_both_shops', 'ds_owner_kpis')").all()).toEqual([]);
    expect(stampRows().map((r) => r.collection)).toEqual(['other_report']);
    // Run again: nothing left to drop.
    expect((await erase('shop-x')).sinks[0]).toMatchObject({ state: 'done', count: 0 });
  });

  it('erases nothing when one chat is deleted by its user', async () => {
    create('shop_report', chat('shop-chat'));
    const res = await erase(null);
    expect(res.ok).toBe(true);
    expect(res.sinks).toEqual([]);
    expect(ds.getCollectionInfo('shop_report', { kind: 'owner' })).not.toBeNull();
  });

  const eraseClosed = (dbPath: string) => {
    const r = new ContainedSinkRegistry();
    r.register(datastoreStampedSink(() => null, () => dbPath));
    return eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
  };

  it('fails while the data store is not open and its database holds a stamped table, so the erasure runs again', async () => {
    create('shop_report', chat('shop-chat'));
    expect((await eraseClosed(join(dir, 'datastore.db'))).ok).toBe(false);
  });

  it('fails while the data store is not open and its database cannot be read', async () => {
    writeFileSync(join(dir, 'broken.db'), 'not a database');
    expect((await eraseClosed(join(dir, 'broken.db'))).ok).toBe(false);
  });

  it('fails while a scrub after a drop is owed, and goes on once a later scrub went through', async () => {
    const path = join(dir, 'datastore.db');
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    // A reader holding a snapshot blocks the checkpoint after the drop: the drop is committed, the
    // scrub of the freed pages is not.
    const reader = new Database(path, { readonly: true });
    reader.prepare('BEGIN').run();
    reader.prepare('SELECT count(*) FROM ds_collections').get();
    // Fail at once rather than wait out the store's busy timeout.
    raw().pragma('busy_timeout = 0');
    expect(() => ds.dropStampedFor(X)).toThrow();
    reader.prepare('COMMIT').run();
    reader.close();
    expect(ds.getCollectionInfo('shop_report', OWNER)).toBeNull();
    ds.close();
    // The store does not open again for the next run: no stamp record is left, but the scrub is owed.
    expect((await eraseClosed(path)).ok).toBe(false);
    // The store opens again: its run scrubs, and the owed row goes.
    ds = new DataStore(path);
    const r = new ContainedSinkRegistry();
    r.register(datastoreStampedSink(() => ds, () => path));
    expect((await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS })).ok).toBe(true);
    // Ordinary writes after it leave a WAL and free pages behind; the erasure still converges.
    create('clean_kpis', OWNER);
    insert('clean_kpis', OWNER);
    ds.dropCollection('clean_kpis', OWNER);
    create('clean_kpis', OWNER);
    insert('clean_kpis', OWNER);
    ds.close();
    expect((await eraseClosed(path)).sinks[0]).toMatchObject({ name: 'datastore-stamped', state: 'done', count: 0 });
    ds = new DataStore(path);
  });

  it('fails after a chat dropped its own stamped table while the data store is not open, until a scrub went through', async () => {
    const path = join(dir, 'datastore.db');
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    expect(ds.dropCollection('shop_report', chat('shop-chat'))).toBe(true);
    // No stamp record is left, but the dropped rows may still sit in freed pages.
    expect(raw().prepare('SELECT count(*) AS n FROM collection_stamps').get()).toEqual({ n: 0 });
    ds.close();
    expect((await eraseClosed(path)).ok).toBe(false);
    ds = new DataStore(path);
    const r = new ContainedSinkRegistry();
    r.register(datastoreStampedSink(() => ds, () => path));
    expect((await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS })).ok).toBe(true);
    ds.close();
    expect((await eraseClosed(path)).sinks[0]).toMatchObject({ name: 'datastore-stamped', state: 'done', count: 0 });
    ds = new DataStore(path);
  });

  it('drops nothing when the owed scrub cannot be recorded: the record is written with the drops', async () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    raw().exec('DROP TABLE stamp_scrub_owed');
    try {
      expect(() => ds.dropStampedFor(X)).toThrow(/stamp_scrub_owed/);
    } finally {
      raw().exec('CREATE TABLE IF NOT EXISTS stamp_scrub_owed (id INTEGER PRIMARY KEY CHECK (id = 1))');
    }
    expect(ds.getCollectionInfo('shop_report', OWNER)).not.toBeNull();
    expect(raw().prepare('SELECT count(*) AS n FROM ds_shop_report').get()).toEqual({ n: 1 });
    expect(raw().prepare('SELECT count(*) AS n FROM collection_stamps WHERE collection = ?').get('shop_report')).toEqual({ n: 1 });
  });

  it('records no owed scrub when a drop throws: the drops and the record go back together', async () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    create('shop_kpis', chat('shop-chat'));
    insert('shop_kpis', chat('shop-chat'));
    const store = ds as unknown as { _dropTable: (name: string) => void };
    const orig = store._dropTable.bind(ds);
    let calls = 0;
    store._dropTable = (name: string) => { if (++calls === 2) throw new Error('drop failed'); orig(name); };
    try {
      expect(() => ds.dropStampedFor(X)).toThrow(/drop failed/);
    } finally {
      store._dropTable = orig;
    }
    expect(raw().prepare('SELECT count(*) AS n FROM stamp_scrub_owed').get()).toEqual({ n: 0 });
    expect(ds.getCollectionInfo('shop_report', OWNER)).not.toBeNull();
    expect(ds.getCollectionInfo('shop_kpis', OWNER)).not.toBeNull();
  });

  it('goes on while the data store is not open and nothing stamped can be on disk', async () => {
    // No database at all.
    expect((await eraseClosed(join(dir, 'none.db'))).sinks[0]).toMatchObject({ name: 'datastore-stamped', state: 'done', count: 0 });
    // A database with clean tables only.
    create('clean_kpis', OWNER);
    expect((await eraseClosed(join(dir, 'datastore.db'))).sinks[0]).toMatchObject({ state: 'done', count: 0 });
    // A database without the stamp table.
    const old = new Database(join(dir, 'old.db'));
    old.exec('CREATE TABLE ds_collections (name TEXT)');
    old.close();
    expect((await eraseClosed(join(dir, 'old.db'))).sinks[0]).toMatchObject({ state: 'done', count: 0 });
  });
});

describe('a delete', () => {
  it('joins the deleting chat\'s connections to the stamp: what is left depends on its filter', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, chat('other-shop-chat'));
    expect(ds.stampOf('shop_report')).toEqual(normalizeStamp([{ ...X, host: ACME }, { ...Y, host: OTHER }]));
  });

  it('writes the stamp and deletes in one transaction: when the delete fails, the stamp is not grown', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    raw().exec("CREATE TRIGGER no_delete BEFORE DELETE ON ds_shop_report BEGIN SELECT RAISE(ABORT, 'delete refused'); END");
    expect(() => ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, chat('other-shop-chat'))).toThrow(/delete refused/);
    expect(ds.stampOf('shop_report')).toEqual([{ ...X, host: ACME }]);
    expect(count('shop_report')).toBe(1);
  });

  it('refuses a delete when the stamp changed between the check and the delete', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    const orig = ds.stampOf.bind(ds);
    let calls = 0;
    (ds as unknown as { stampOf: typeof ds.stampOf }).stampOf = (n: string) => (++calls >= 3 ? normalizeStamp([{ ...Y, host: OTHER }]) : orig(n));
    expect(refusal(() => ds.deleteRecords({ collection: 'shop_report', filter: { sku: 'a' } }, chat('shop-chat')))).toBe('changed');
    (ds as unknown as { stampOf: typeof ds.stampOf }).stampOf = orig;
    expect(count('shop_report')).toBe(1);
  });

  it('is named by the store method that removes, never by its caller: only drop and delete pass it', () => {
    // Every call of the rule in src/, read with the compiler: which function it sits in, and
    // what its operation argument can be. An operation passed through from a parameter would
    // let a caller name it, so only the private helper forwards one.
    const root = join(__dirname, '..');
    const files = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'));
    const deletes: string[] = [];
    const callers = new Set<string>();
    const passedThrough: string[] = [];
    for (const rel of files) {
      const text = readFileSync(join(root, rel), 'utf-8');
      if (!text.includes('stampAfterWrite')) continue;
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const enclosing = (n: ts.Node): string => {
        for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
          if ((ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name) return p.name.getText(sf);
        }
        return '?';
      };
      const literals = (e: ts.Expression): string[] | null => {
        if (ts.isStringLiteralLike(e)) return [e.text];
        if (ts.isConditionalExpression(e)) {
          const a = literals(e.whenTrue); const b = literals(e.whenFalse);
          return a && b ? [...a, ...b] : null;
        }
        if (ts.isParenthesizedExpression(e)) return literals(e.expression);
        return null;
      };
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : ts.isIdentifier(n.expression) ? n.expression.text : '';
          if (callee === 'stampAfterWrite' || callee === '_stampAfterWrite') {
            const where = `${rel.replace(/\\/g, '/')}#${enclosing(n)}`;
            callers.add(`${callee}@${where}`);
            const op = n.arguments.at(-1);
            const ops = op ? literals(op) : null;
            if (ops === null) passedThrough.push(where);
            else if (ops.includes('delete')) deletes.push(where);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(deletes.sort()).toEqual(['core/data-store.ts#deleteRecordsReturningIds', 'core/data-store.ts#dropCollection']);
    expect(passedThrough).toEqual(['core/data-store.ts#_stampAfterWrite']);
    expect([...callers].filter((c) => c.startsWith('stampAfterWrite@')).sort())
      // A report's delete by a chat is held to the write rule ('write'), not passed as a delete.
      .toEqual(['stampAfterWrite@core/artifact-store.ts#delete', 'stampAfterWrite@core/artifact-store.ts#restore', 'stampAfterWrite@core/artifact-store.ts#save', 'stampAfterWrite@core/data-store.ts#_stampAfterWrite']);
    // The helper that forwards an operation is private: no caller outside the store names one.
    const ds = ts.createSourceFile('d.ts', readFileSync(join(root, 'core/data-store.ts'), 'utf-8'), ts.ScriptTarget.Latest, true);
    let helperPrivate = false;
    const find = (n: ts.Node): void => {
      if (ts.isMethodDeclaration(n) && n.name.getText(ds) === '_stampAfterWrite') {
        helperPrivate = (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.PrivateKeyword);
      }
      ts.forEachChild(n, find);
    };
    find(ds);
    expect(helperPrivate).toBe(true);
  });
});

describe('the owner\'s erasure of one stamped table', () => {
  const owed = (): unknown => raw().prepare('SELECT count(*) AS n FROM stamp_scrub_owed').get();
  const tableThere = (name: string): boolean => raw().prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(`ds_${name}`) !== undefined;

  it('drops the table and its stamp, leaves no owed scrub, and keeps every other table', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    create('shop_kpis', chat('shop-chat'));
    insert('shop_kpis', chat('shop-chat'));
    create('clean_kpis', OWNER);
    expect(ds.eraseStampedCollection('shop_report')).toBe('erased');
    expect(tableThere('shop_report')).toBe(false);
    expect(ds.getCollectionInfo('shop_report', OWNER)).toBeNull();
    expect(stampRows().map((r) => r.collection)).toEqual(['shop_kpis']);
    expect(owed()).toEqual({ n: 0 });
    expect(ds.listCollections(OWNER).map((c) => c.name).sort()).toEqual(['clean_kpis', 'shop_kpis']);
    expect(ds.eraseStampedCollection('shop_report')).toBe('not_found');
  });

  it('drops a table whose stamp cannot be read', () => {
    create('owner_kpis', OWNER);
    raw().prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('owner_kpis', 'broken')").run();
    expect(ds.stampOf('owner_kpis')).toBe('unreadable');
    expect(ds.eraseStampedCollection('owner_kpis')).toBe('erased');
    expect(tableThere('owner_kpis')).toBe(false);
    expect(stampRows()).toEqual([]);
  });

  it('never drops a clean table, nor a CRM table carrying a stamp record', () => {
    create('clean_kpis', OWNER);
    insert('clean_kpis', OWNER);
    expect(ds.eraseStampedCollection('clean_kpis')).toBe('not_found');
    expect(raw().prepare('SELECT count(*) AS n FROM ds_clean_kpis').get()).toEqual({ n: 1 });
    create('contacts', OWNER);
    raw().prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('contacts', ?)").run(JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: ACME }]));
    expect(ds.eraseStampedCollection('contacts')).toBe('not_found');
    expect(tableThere('contacts')).toBe(true);
    expect(ds.eraseStampedCollection('no_such_table')).toBe('not_found');
    expect(ds.eraseStampedCollection('Not A Name')).toBe('not_found');
  });

  it('drops nothing when the owed scrub cannot be recorded', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    raw().exec('DROP TABLE stamp_scrub_owed');
    try {
      expect(() => ds.eraseStampedCollection('shop_report')).toThrow(/stamp_scrub_owed/);
    } finally {
      raw().exec('CREATE TABLE IF NOT EXISTS stamp_scrub_owed (id INTEGER PRIMARY KEY CHECK (id = 1))');
    }
    expect(tableThere('shop_report')).toBe(true);
    expect(stampRows().map((r) => r.collection)).toEqual(['shop_report']);
  });
});

describe('the owner\'s erasure of one stamped table, when the scrub after it fails', () => {
  const owed = (): unknown => raw().prepare('SELECT count(*) AS n FROM stamp_scrub_owed').get();
  const tableThere = (name: string): boolean => raw().prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(`ds_${name}`) !== undefined;

  it('counts the table as erased with the scrub owed, and the next call makes the owed scrub first', () => {
    create('shop_report', chat('shop-chat'));
    insert('shop_report', chat('shop-chat'));
    const scrub = vi.spyOn(ds, 'scrubFreedPages').mockImplementationOnce(() => { throw new Error('checkpoint blocked'); });
    expect(ds.eraseStampedCollection('shop_report')).toBe('erased_scrub_owed');
    expect(tableThere('shop_report')).toBe(false);
    expect(stampRows()).toEqual([]);
    expect(owed()).toEqual({ n: 1 });
    // The next call, for a name that is not there any more, catches the scrub up.
    scrub.mockClear();
    expect(ds.eraseStampedCollection('shop_report')).toBe('not_found');
    expect(scrub).toHaveBeenCalledTimes(1);
    expect(owed()).toEqual({ n: 0 });
  });

  it('makes no scrub when none is owed and the name is not there', () => {
    const scrub = vi.spyOn(ds, 'scrubFreedPages');
    expect(ds.eraseStampedCollection('no_such_table')).toBe('not_found');
    expect(scrub).not.toHaveBeenCalled();
  });
});

