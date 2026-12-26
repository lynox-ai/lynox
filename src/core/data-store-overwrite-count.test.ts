/**
 * `DataStore.overwritesOf`: how many existing rows an insert would overwrite, read before anything
 * is written. It tells a writer the insert's write rule refuses nothing, creates no subject while
 * it counts, and matches a key SQLite holds equal under the column's affinity.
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
import { StampedReadRefused } from './stamp-read-rule.js';
import { SubjectStore, makeSubjectColumnBridge, type SubjectColumnBridge } from './subject-store.js';

const ACME = 'acme.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const COLS = [{ name: 'sku', type: 'string' as const }, { name: 'price', type: 'number' as const }];
const SCOPE = { type: 'context' as const, id: '' };
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const OWNER: StampAccess = { kind: 'owner' };

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let ds: DataStore;
let isolated = true;

beforeEach(() => {
  isolated = true;
  dir = mkdtempSync(join(tmpdir(), 'lynox-ds-overwrite-count-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  const containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  const flags = new Map([['shop-chat', 0], ['clean-chat', 0]]);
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
  ds.createCollection({ name: 'shop_report', scope: SCOPE, columns: COLS, uniqueKey: ['sku'] }, chat('shop-chat'));
  ds.insertRecords({ collection: 'shop_report', records: [{ sku: 's1', price: 2 }, { sku: 's2', price: 3 }], stamp: ROW }, chat('shop-chat'));
});
afterEach(() => {
  ds.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('overwritesOf tells nothing to a writer the insert refuses', () => {
  it('a writer the write rule refuses gets no count, and its insert is refused', () => {
    const records = [{ sku: 's1', price: 9 }, { sku: 'nope', price: 9 }];
    // The stamped table takes no write while isolation is off (`no_isolation`).
    isolated = false;
    expect(ds.overwritesOf({ collection: 'shop_report', records }, chat('shop-chat'))).toBeNull();
    let err: unknown;
    try { ds.insertRecords({ collection: 'shop_report', records, stamp: ROW }, chat('shop-chat')); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(StampedWriteRefused);
  });

  it('control: with isolation on, the same writer gets the count', () => {
    const records = [{ sku: 's1', price: 9 }, { sku: 'nope', price: 9 }];
    expect(ds.overwritesOf({ collection: 'shop_report', records }, chat('shop-chat'))).toEqual({ count: 1, keys: [['s1']], named: ['price'], emptied: [] });
  });

  it('a writer the write rule admits and the read rule refuses gets the read refusal, not a count', () => {
    // No stamp today gives that pair, so the read rule is made to refuse; the write rule stays real.
    const store = ds as unknown as { _admitRead: (name: string, reader: StampAccess) => void };
    store._admitRead = () => { throw new StampedReadRefused('unreadable', 'table'); };
    expect(() => ds.overwritesOf({ collection: 'shop_report', records: [{ sku: 's1', price: 9 }] }, chat('shop-chat'))).toThrow(StampedReadRefused);
  });
});

describe('overwritesOf only reads', () => {
  it('looks a subject key up and never creates one', () => {
    const created: string[] = [];
    const known = new Map([['Acme AG', 'subj-1']]);
    const bridge: SubjectColumnBridge = {
      resolve: (name) => { created.push(name); const id = known.get(name) ?? `subj-${name}`; known.set(name, id); return id; },
      findAll: (name) => (known.has(name) ? [known.get(name)!] : []),
      name: () => null,
    };
    ds.setSubjectBridge(bridge);
    ds.createCollection({ name: 'clients', scope: SCOPE, columns: [{ name: 'client', type: 'subject', subjectKind: 'organization' }, { name: 'tier', type: 'string' }], uniqueKey: ['client'] }, OWNER);
    ds.insertRecords({ collection: 'clients', records: [{ client: 'Acme AG', tier: 'a' }], stamp: ROW }, OWNER);
    created.length = 0;
    const found = ds.overwritesOf({ collection: 'clients', records: [{ client: 'Acme AG', tier: 'b' }, ...Array.from({ length: 50 }, (_, i) => ({ client: `New ${i}`, tier: 'b' }))] }, OWNER);
    expect(found?.count).toBe(1);
    expect(found?.keys).toEqual([['Acme AG']]);
    expect(created).toEqual([]);
  });

  it('a subject name more than one subject carries conflicts with no row', () => {
    ds.setSubjectBridge({ resolve: () => null, findAll: () => ['a', 'b'], name: () => null });
    ds.createCollection({ name: 'clients', scope: SCOPE, columns: [{ name: 'client', type: 'subject', subjectKind: 'organization' }], uniqueKey: ['client'] }, OWNER);
    expect(ds.overwritesOf({ collection: 'clients', records: [{ client: 'Shared' }] }, OWNER)?.count).toBe(0);
  });
});

describe('overwritesOf matches keys as SQLite holds them', () => {
  it('names the row of a text key given as a number', () => {
    ds.createCollection({ name: 'codes', scope: SCOPE, columns: [{ name: 'code', type: 'string' }, { name: 'v', type: 'number' }], uniqueKey: ['code'] }, OWNER);
    ds.insertRecords({ collection: 'codes', records: [{ code: '5', v: 1 }], stamp: ROW }, OWNER);
    expect(ds.overwritesOf({ collection: 'codes', records: [{ code: 5, v: 2 }] }, OWNER)).toEqual({ count: 1, keys: Array.of([5]), named: ['v'], emptied: [] });
  });

  it('counts two rows whose number key part is Infinity and -Infinity', () => {
    ds.createCollection({ name: 'grid', scope: SCOPE, columns: [{ name: 'x', type: 'number' }, { name: 'y', type: 'string' }, { name: 'v', type: 'number' }], uniqueKey: ['x', 'y'] }, OWNER);
    ds.insertRecords({ collection: 'grid', records: [{ x: Infinity, y: 'a', v: 1 }, { x: -Infinity, y: 'a', v: 1 }], stamp: ROW }, OWNER);
    expect(ds.overwritesOf({ collection: 'grid', records: [{ x: Infinity, y: 'a', v: 2 }, { x: -Infinity, y: 'a', v: 2 }] }, OWNER)?.count).toBe(2);
  });
});

describe('overwritesOf looks a subject key up as the insert resolves it', () => {
  it('counts a spelling the insert folds into an existing subject, and none for a kind it never folds', () => {
    const subjects = new SubjectStore(engineDb);
    ds.setSubjectBridge(makeSubjectColumnBridge(subjects));
    ds.createCollection({ name: 'clients', scope: SCOPE, columns: [{ name: 'who', type: 'subject', subjectKind: 'organization' }, { name: 'note', type: 'string' }], uniqueKey: ['who'] }, OWNER);
    ds.insertRecords({ collection: 'clients', records: [{ who: 'Acme AG', note: 'old' }], stamp: ROW }, OWNER);
    const before = subjects.listSubjects().length;
    expect(ds.overwritesOf({ collection: 'clients', records: [{ who: 'Acme AG.', note: 'new' }, { who: 'Acme  AG', note: 'new' }] }, OWNER)?.count).toBe(1);
    expect(subjects.listSubjects().length).toBe(before);
    // The insert folds both into the one row it counted.
    ds.insertRecords({ collection: 'clients', records: [{ who: 'Acme AG.', note: 'new' }], stamp: ROW }, OWNER);
    expect(ds.queryRecords({ collection: 'clients', reader: OWNER }).total).toBe(1);

    ds.createCollection({ name: 'projects', scope: SCOPE, columns: [{ name: 'what', type: 'subject', subjectKind: 'engagement' }, { name: 'note', type: 'string' }], uniqueKey: ['what'] }, OWNER);
    ds.insertRecords({ collection: 'projects', records: [{ what: 'Relaunch', note: 'old' }], stamp: ROW }, OWNER);
    expect(ds.overwritesOf({ collection: 'projects', records: [{ what: 'Relaunch', note: 'new' }] }, OWNER)?.count).toBe(0);
  });
});
