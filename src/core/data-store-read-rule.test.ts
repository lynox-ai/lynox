/**
 * The read rule for stamped tables in the DataStore (`stamp-read-rule.ts`): the owner reads any
 * table; a chat that reads a stamped table by its name is contained for the stamp first, and is
 * refused when that fails; a reader without a chat reads clean tables only; a list, and a read
 * across every table, leaves a stamped table out for everyone but the owner and a chat holding its
 * stamp, and contains nobody; a table whose stamp cannot be read is read by the owner alone.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import ts from 'typescript';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { DataStore, type RowStamp } from './data-store.js';
import { StampedReadRefused, type StampedReadRefusal } from './stamp-read-rule.js';
import { StampedWriteRefused } from './stamp-write-rule.js';
import { dataStoreWriter } from './bulk-apply.js';
import { CRM } from './crm.js';
import { OwnerKnownTargets } from './owner-known-targets.js';

const ACME = 'acme.myshopify.com';
const OTHER = 'other.myshopify.com';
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
let isolated: boolean;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-ds-read-rule-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  isolated = true;
  flags = new Map([['shop-chat', 0], ['clean-chat', 0], ['wrong-host-chat', 0]]);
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
  // A clean table and one the contained chat wrote, each with one row.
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
const refusal = (fn: () => unknown): StampedReadRefusal | 'none' | 'other' => {
  try { fn(); return 'none'; } catch (err: unknown) { return err instanceof StampedReadRefused ? err.refusal : 'other'; }
};
/** What a read answers, refused or not, so two answers can be compared whole. */
const outcome = (fn: () => unknown): string => {
  try { return JSON.stringify({ ok: fn() ?? null }); } catch (err: unknown) {
    return JSON.stringify({ refused: err instanceof StampedReadRefused ? err.refusal : 'other', text: err instanceof Error ? err.message : '' });
  }
};
const markErasure = (c: { connectionId: string }): void => {
  engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')")
    .run(`e-${c.connectionId}`, c.connectionId);
};
const contained = (threadId: string): boolean => containment.holdsStamp(threadId, [{ ...X, host: ACME }]);

/** Every read by name, each with a reader. */
const READS: ReadonlyArray<readonly [string, (name: string, reader: StampAccess) => unknown]> = [
  ['queryRecords', (n, r) => ds.queryRecords({ collection: n, reader: r })],
  ['queryRecords (aggregate)', (n, r) => ds.queryRecords({ collection: n, reader: r, aggregate: { metrics: [{ field: 'price', fn: 'sum' }] } })],
  ['getCollectionInfo', (n, r) => ds.getCollectionInfo(n, r)],
  ['listRecordsForExport', (n, r) => ds.listRecordsForExport({ collection: n, limit: 10, reader: r })],
  ['sourceOfRow', (n, r) => ds.sourceOfRow(n, 'sku', 's1', r)],
  ['sourceGrantsOfIds', (n, r) => ds.sourceGrantsOfIds(n, [1], r)],
  ['sourceUntrustedOfIds', (n, r) => ds.sourceUntrustedOfIds(n, [1], r)],
  ['sourceGrantsByKey', (n, r) => ds.sourceGrantsByKey(n, 'sku', ['s1'], r)],
  ['holdsValue', (n, r) => ds.holdsValue(n, 'sku', 's1', r)],
];

describe('a read by name of a clean table', () => {
  it.each(READS)('%s: every reader reads it, and no chat is contained by it', (_name, read) => {
    for (const reader of [OWNER, HEADLESS, chat('clean-chat')]) expect(refusal(() => read('clean_list', reader))).toBe('none');
    expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
    expect(flags.get('clean-chat')).toBe(0);
  });
});

describe('a read by name of a stamped table', () => {
  it.each(READS)('%s: the owner reads it', (_name, read) => {
    expect(refusal(() => read('shop_report', OWNER))).toBe('none');
  });

  it.each(READS)('%s: a reader without a chat is answered exactly as for a table that is not there', (_name, read) => {
    const stamped = outcome(() => read('shop_report', HEADLESS));
    expect(stamped).toBe(outcome(() => read('no_such_table', HEADLESS)));
    expect(stamped).not.toMatch(/shop_report|acme|shop-x/);
  });

  it.each(READS)('%s: the owner and a chat still get the plain answer for a table that is not there', (_name, read) => {
    const plain: Readonly<Record<string, string>> = {
      getCollectionInfo: JSON.stringify({ ok: null }),
      sourceOfRow: JSON.stringify({ ok: null }),
      holdsValue: JSON.stringify({ ok: false }),
    };
    const expected = plain[_name] ?? JSON.stringify({ refused: 'other', text: 'Collection "no_such_table" not found.' });
    for (const reader of [OWNER, chat('clean-chat')]) expect(outcome(() => read('no_such_table', reader))).toBe(expected);
  });

  it.each(READS)('%s: a clean chat is contained for the stamp first, and private, then reads it', (_name, read) => {
    expect(contained('clean-chat')).toBe(false);
    expect(refusal(() => read('shop_report', chat('clean-chat')))).toBe('none');
    expect(contained('clean-chat')).toBe(true);
    expect(flags.get('clean-chat')).toBe(1);
  });

  it.each(READS)('%s: the chat that holds the stamp reads it as it is', (_name, read) => {
    expect(refusal(() => read('shop_report', chat('shop-chat')))).toBe('none');
  });

  it.each(READS)('%s: a chat bound to the same connection at another host reads it, and then attaches at neither host', (_name, read) => {
    containment.contain({ kind: 'thread', id: 'wrong-host-chat' }, X, OTHER);
    expect(containment.attachRefusal({ kind: 'thread', id: 'wrong-host-chat' }, X, OTHER)).toBeNull();
    expect(refusal(() => read('shop_report', chat('wrong-host-chat')))).toBe('none');
    // Two real hosts for one connection: the chat is in conflict, and every attach is refused.
    expect(containment.attachRefusal({ kind: 'thread', id: 'wrong-host-chat' }, X, OTHER)).not.toBeNull();
    expect(containment.attachRefusal({ kind: 'thread', id: 'wrong-host-chat' }, X, ACME)).not.toBeNull();
  });

  it.each(READS)('%s: no chat reads it while its connection is being erased; the owner still does', (_name, read) => {
    markErasure(X);
    expect(refusal(() => read('shop_report', chat('clean-chat')))).toBe('erasing');
    expect(refusal(() => read('shop_report', chat('shop-chat')))).toBe('erasing');
    expect(contained('clean-chat')).toBe(false);
    expect(refusal(() => read('shop_report', OWNER))).toBe('none');
  });

  it('queryRecords returns the rows only after the chat is contained', () => {
    const { rows } = ds.queryRecords({ collection: 'shop_report', reader: chat('clean-chat') });
    expect(rows.map((r) => r['sku'])).toEqual(['s1']);
    expect(contained('clean-chat')).toBe(true);
  });

  it('a refusal says that nothing was shown, and names no connection, host or host marker', () => {
    const textOf = (fn: () => unknown): string => {
      try { fn(); } catch (err: unknown) { if (err instanceof StampedReadRefused) return err.message; }
      throw new Error('not refused by the read rule');
    };
    const texts = [textOf(() => ds.queryRecords({ collection: 'shop_report', reader: HEADLESS }))];
    markErasure(X);
    texts.push(textOf(() => ds.queryRecords({ collection: 'shop_report', reader: chat('clean-chat') })));
    for (const text of texts) {
      expect(text).toMatch(/Nothing was shown/);
      expect(text).not.toMatch(/shop-x|acme|myshopify|'\?'|'!'/);
    }
    // Every refusal's own text, also those this table does not reach.
    const all: readonly StampedReadRefusal[] = ['unreadable', 'hidden', 'not_stampable', 'erasing', 'no_isolation', 'corrupt_stamp'];
    for (const r of all) expect(new StampedReadRefused(r, 'table').message).toMatch(/Nothing was shown\./);
  });
});

describe('a table whose stamp cannot be read', () => {
  beforeEach(() => {
    raw().prepare('UPDATE collection_stamps SET stamp_json = ? WHERE collection = ?').run('{not json', 'shop_report');
    expect(ds.stampOf('shop_report')).toBe('unreadable');
  });

  it.each(READS)('%s: the owner reads it; every other reader is refused and no chat is contained', (_name, read) => {
    expect(refusal(() => read('shop_report', OWNER))).toBe('none');
    expect(outcome(() => read('shop_report', HEADLESS))).toBe(outcome(() => read('no_such_table', HEADLESS)));
    expect(refusal(() => read('shop_report', chat('clean-chat')))).toBe('unreadable');
    expect(refusal(() => read('shop_report', chat('shop-chat')))).toBe('unreadable');
    expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
  });

  it('is in the owner\'s list alone', () => {
    expect(ds.listCollections(OWNER).map((c) => c.name).sort()).toEqual(['clean_list', 'shop_report']);
    for (const reader of [HEADLESS, chat('clean-chat'), chat('shop-chat')]) {
      expect(ds.listCollections(reader).map((c) => c.name)).toEqual(['clean_list']);
    }
  });
});

describe('an instance whose shell is not isolated', () => {
  // Stamped data that got here anyway: written while isolated, then the sidecar was switched off.
  beforeEach(() => { isolated = false; });

  it.each(READS)('%s: the owner reads it; no chat does, and none is contained', (_name, read) => {
    expect(refusal(() => read('shop_report', OWNER))).toBe('none');
    expect(refusal(() => read('shop_report', chat('clean-chat')))).toBe('no_isolation');
    expect(refusal(() => read('shop_report', chat('shop-chat')))).toBe('no_isolation');
    expect(outcome(() => read('shop_report', HEADLESS))).toBe(outcome(() => read('no_such_table', HEADLESS)));
    expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
  });

  it.each(READS)('%s: a clean table is read as before', (_name, read) => {
    for (const reader of [OWNER, HEADLESS, chat('clean-chat')]) expect(refusal(() => read('clean_list', reader))).toBe('none');
  });

  it('lists the stamped table to the owner alone, the chat holding its stamp included', () => {
    expect(ds.listCollections(OWNER).map((c) => c.name).sort()).toEqual(['clean_list', 'shop_report']);
    expect(ds.listCollections(chat('shop-chat')).map((c) => c.name)).toEqual(['clean_list']);
  });
});

describe('a list of the tables', () => {
  it('shows a stamped table to the owner and to a chat holding its stamp, and to nobody else', () => {
    expect(ds.listCollections(OWNER).map((c) => c.name).sort()).toEqual(['clean_list', 'shop_report']);
    expect(ds.listCollections(chat('shop-chat')).map((c) => c.name).sort()).toEqual(['clean_list', 'shop_report']);
    expect(ds.listCollections(chat('clean-chat')).map((c) => c.name)).toEqual(['clean_list']);
    expect(ds.listCollections(HEADLESS).map((c) => c.name)).toEqual(['clean_list']);
  });

  it('contains nobody', () => {
    ds.listCollections(chat('clean-chat'));
    expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
    expect(flags.get('clean-chat')).toBe(0);
  });

  it('hides a stamped table from the chat holding its stamp while its connection is being erased', () => {
    markErasure(X);
    expect(ds.listCollections(chat('shop-chat')).map((c) => c.name)).toEqual(['clean_list']);
    expect(ds.listCollections(OWNER).map((c) => c.name).sort()).toEqual(['clean_list', 'shop_report']);
  });

  it('shows a table once a chat read it by name', () => {
    ds.queryRecords({ collection: 'shop_report', reader: chat('clean-chat') });
    expect(ds.listCollections(chat('clean-chat')).map((c) => c.name).sort()).toEqual(['clean_list', 'shop_report']);
  });
});

describe('a read across every table (getRecordsForSubject)', () => {
  beforeEach(() => {
    const cols = [{ name: 'sku', type: 'string' as const }, { name: 'who', type: 'subject' as const }];
    ds.createCollection({ name: 'clean_people', scope: SCOPE, columns: cols, uniqueKey: ['sku'] }, OWNER);
    ds.insertRecords({ collection: 'clean_people', records: [{ sku: 'p1', who: 'subj-1' }], stamp: ROW }, OWNER);
    // A contained chat creates no subject column, so the table is written clean and given the
    // stamp of shop_report afterwards, as a store would hold it.
    ds.createCollection({ name: 'shop_people', scope: SCOPE, columns: cols, uniqueKey: ['sku'] }, OWNER);
    ds.insertRecords({ collection: 'shop_people', records: [{ sku: 'p2', who: 'subj-1' }], stamp: ROW }, OWNER);
    raw().prepare('INSERT INTO collection_stamps (collection, stamp_json) SELECT ?, stamp_json FROM collection_stamps WHERE collection = ?')
      .run('shop_people', 'shop_report');
    expect(ds.stampOf('shop_people')).toEqual(ds.stampOf('shop_report'));
  });
  const collectionsOf = (reader: StampAccess): string[] =>
    ds.getRecordsForSubject('subj-1', { reader }).occurrences.map((o) => o.collection).sort();

  it('leaves a stamped table out for everyone but the owner and a chat holding its stamp, and contains nobody', () => {
    expect(collectionsOf(OWNER)).toEqual(['clean_people', 'shop_people']);
    expect(collectionsOf(chat('shop-chat'))).toEqual(['clean_people', 'shop_people']);
    expect(collectionsOf(chat('clean-chat'))).toEqual(['clean_people']);
    expect(collectionsOf(HEADLESS)).toEqual(['clean_people']);
    expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
  });

  it.each([['a stamp row', 'stamped'], ['an unreadable stamp row', 'unreadable']] as const)(
    'gives the rows of a CRM-named table with %s to the owner alone', (_label, kind) => {
      // A user's own table under a CRM name, in a damaged or restored datastore.
      const cols = [{ name: 'sku', type: 'string' as const }, { name: 'who', type: 'subject' as const }];
      ds.createCollection({ name: 'people', scope: SCOPE, columns: cols, uniqueKey: ['sku'] }, OWNER);
      ds.insertRecords({ collection: 'people', records: [{ sku: 'p3', who: 'subj-1' }], stamp: ROW }, OWNER);
      if (kind === 'stamped') {
        raw().prepare('INSERT INTO collection_stamps (collection, stamp_json) SELECT ?, stamp_json FROM collection_stamps WHERE collection = ?').run('people', 'shop_report');
      } else {
        raw().prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('people', '{not json');
      }
      expect(ds.readStampOf('people')).toBe('corrupt');
      expect(collectionsOf(OWNER)).toContain('people');
      for (const reader of [HEADLESS, chat('clean-chat'), chat('shop-chat')]) expect(collectionsOf(reader)).not.toContain('people');
    });
});

describe('the read rule\'s own steps', () => {
  it.each(READS)('%s: a chat that cannot be contained is refused in the rule\'s own sentence', (_name, read) => {
    ds.setStampGate({ containment: () => containment, threadStore: () => null, isolated: () => true });
    let err: unknown;
    try { read('shop_report', chat('clean-chat')); } catch (e: unknown) { err = e; }
    expect(err).toBeInstanceOf(StampedReadRefused);
    expect((err as StampedReadRefused).refusal).toBe('not_stampable');
    expect((err as Error).message).toMatch(/^This table holds data read through a store connection, and this chat could not be marked/);
  });

  it.each(READS)('%s: a chat is refused in the rule\'s own sentence when there is no containment store', (_name, read) => {
    ds.setStampGate({ containment: () => null, threadStore: () => null, isolated: () => true });
    expect(refusal(() => read('shop_report', chat('clean-chat')))).toBe('not_stampable');
    expect(refusal(() => read('clean_list', chat('clean-chat')))).toBe('none');
  });

  it.each(READS)('%s: reads the stamp and the rows in one transaction', (_name, read) => {
    const seen: boolean[] = [];
    const real = ds.stampOf.bind(ds);
    const spy = vi.spyOn(ds, 'stampOf').mockImplementation((n: string) => { seen.push(raw().inTransaction); return real(n); });
    // Every statement that reads the table's rows is prepared inside the same transaction too.
    const rowReads: boolean[] = [];
    const realPrepare = raw().prepare.bind(raw());
    const prep = vi.spyOn(raw(), 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('"ds_clean_list"')) rowReads.push(raw().inTransaction);
      return realPrepare(sql);
    });
    try { read('clean_list', OWNER); } finally { spy.mockRestore(); prep.mockRestore(); }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    if (_name !== 'getCollectionInfo') expect(rowReads.length).toBeGreaterThan(0);
    expect(rowReads.every(Boolean)).toBe(true);
  });

  // One answer for a CRM table carrying a stamp row (`corrupt`), read the same way on every path
  // of the house. Such a row comes only from a damaged or restored datastore.
  describe.each([
    ['no stamp row', null],
    ['a stamp row', JSON.stringify([{ ...X, host: ACME }])],
    ['an unreadable stamp row', '{not json'],
  ] as const)('a CRM contacts table with %s', (_label, stampJson) => {
    const corrupt = stampJson !== null;
    beforeEach(() => {
      new CRM(ds).upsertContact({ name: 'Ida', email: 'ida@example.invalid' }, ROW);
      if (stampJson !== null) raw().prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('contacts', stampJson);
    });

    it('is classified once', () => {
      expect(ds.readStampOf('contacts')).toBe(corrupt ? 'corrupt' : null);
    });

    it('lets a CRM start on it, and lists it as there to every reader', () => {
      expect(() => new CRM(ds).ensureSchema()).not.toThrow();
      for (const reader of [OWNER, HEADLESS, chat('clean-chat')]) expect(ds.listCollections(reader).map((c) => c.name)).toContain('contacts');
      for (const reader of [OWNER, HEADLESS, chat('clean-chat')]) expect(ds.getCollectionInfo('contacts', reader)?.name).toBe('contacts');
    });

    it('refuses the CRM\'s reads openly, never as a missing table', () => {
      const crm = new CRM(ds);
      if (!corrupt) { expect(crm.findContact({ email: 'ida@example.invalid' })).not.toBeNull(); return; }
      for (const read of [() => crm.findContact({ email: 'ida@example.invalid' }), () => crm.contactOrigin('ida@example.invalid'), () => crm.listForExport('contacts', { limit: 10 })]) {
        expect(refusal(read)).toBe('corrupt_stamp');
      }
      expect(refusal(() => ds.sourceOfRow('contacts', 'email', 'ida@example.invalid', HEADLESS))).toBe('corrupt_stamp');
      expect(refusal(() => ds.queryRecords({ collection: 'contacts', reader: chat('clean-chat') }))).toBe('corrupt_stamp');
      expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
    });

    it('makes the origin lookup fail visibly, not find nothing', () => {
      const crm = new CRM(ds);
      const targets = OwnerKnownTargets.of({ contactOrigin: (e: string) => crm.contactOrigin(e) });
      expect(targets.known({ kind: 'mail', value: 'ida@example.invalid' })).toBe(corrupt ? 'unreadable' : 'foreign');
    });

    it('refuses every write but the owner\'s, in the rule\'s own words', () => {
      const writeRefusal = (fn: () => unknown): string => {
        try { fn(); return 'none'; } catch (err: unknown) { return err instanceof StampedWriteRefused ? err.refusal : `other: ${(err as Error).message}`; }
      };
      const writes: ReadonlyArray<readonly [string, (w: StampAccess) => unknown]> = [
        ['insertRecords', (w) => ds.insertRecords({ collection: 'contacts', records: [{ name: 'Max', email: 'max@example.invalid' }], stamp: ROW }, w)],
        ['putRowVerbatim', (w) => ds.putRowVerbatim('contacts', { name: 'Max', email: 'max@example.invalid' }, ROW, w)],
        ['alterCollection', (w) => ds.alterCollection({ collection: 'contacts', addColumns: [{ name: 'note', type: 'string' }] }, w)],
        ['deleteRecords', (w) => ds.deleteRecords({ collection: 'contacts', filter: { email: 'ida@example.invalid' } }, w)],
        ['deleteRecordsReturningIds', (w) => ds.deleteRecordsReturningIds({ collection: 'contacts', filter: { email: 'ida@example.invalid' } }, w)],
        ['dropCollection', (w) => ds.dropCollection('contacts', w)],
        ['CRM upsertContact', () => new CRM(ds).upsertContact({ name: 'Max', email: 'max@example.invalid' }, ROW)],
      ];
      for (const [, write] of writes) {
        for (const writer of [HEADLESS, chat('clean-chat'), chat('shop-chat')]) {
          const got = writeRefusal(() => write(writer));
          if (corrupt) expect(got).toBe('corrupt_stamp');
          else expect(got).not.toBe('corrupt_stamp');
        }
      }
      expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
      if (corrupt) expect(writeRefusal(() => ds.deleteRecords({ collection: 'contacts', filter: { email: 'nobody@example.invalid' } }, OWNER))).not.toBe('corrupt_stamp');
    });

    it('is read by the owner', () => {
      expect(refusal(() => ds.queryRecords({ collection: 'contacts', reader: OWNER }))).toBe('none');
    });
  });

  it('gives a bulk run no writer for a stamped table, as for a table that is gone, and one for a clean table', () => {
    expect(dataStoreWriter(ds, 'shop_report', false, false)).toBeNull();
    expect(dataStoreWriter(ds, 'no_such_table', false, false)).toBeNull();
    expect(dataStoreWriter(ds, 'clean_list', false, false)).not.toBeNull();
  });
});

describe('the DataStore source', () => {
  // Every public method that reads a `ds_*` table or the list of tables goes through the read rule:
  // by name (`_admitRead`), as a list (`listShows`) or across tables (`spanShows`). A new read that does neither fails here.
  it('puts every public read of a table behind the read rule', () => {
    const path = new URL('./data-store.ts', import.meta.url);
    const file = ts.createSourceFile('data-store.ts', readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const cls = file.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === 'DataStore');
    expect(cls).toBeDefined();
    const WRITES = /^(createCollection|insertRecords|updateRecords|deleteRecords|dropCollection|alterCollection|putRowVerbatim|close|setStampGate|setSubjectBridge)$/;
    // Reads of the store's own upkeep, whose answer reaches no reader: each with why.
    const UPKEEP: Readonly<Record<string, string>> = {
      dropStampedFor: 'the erasure of a connection drops the tables stamped with it',
      eraseStampedCollection: 'the owner\'s erasure drops one stamped table; it reads no field of it',
      collectionIdOf: 'a table\'s id for the instance trail, no field of it',
      ensureCollectionIds: 'boot: gives every table an id',
      ensureSourceColumns: 'boot: adds the columns the store writes itself',
      hasRecordsForSubject: 'the orphan-subject reap: whether a subject may be deleted, never shown',
      repointSubjectId: 'a subject merge rewrites ids in place',
      repointRecordState: 'a subject merge checks a row it rewrites',
      deleteRecordsReturningIds: 'a write: the delete rule decides it',
      dropEmptyCrmOverlaps: 'boot: drops empty tables the CRM replaces',
    };
    const ungated: string[] = [];
    const gatedNames: string[] = [];
    const early: string[] = [];
    for (const m of cls!.members) {
      if (!ts.isMethodDeclaration(m) || !m.body || !m.name || !ts.isIdentifier(m.name)) continue;
      const name = m.name.text;
      const mods = ts.getModifiers(m) ?? [];
      if (mods.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword) || name.startsWith('_')) continue;
      if (WRITES.test(name) || name in UPKEEP) continue;
      const body = m.body.getText(file);
      const readsTable = /"ds_\$\{|FROM "\$\{tableName\}"|FROM ds_collections|_getCollectionMeta\(/.test(body);
      if (!readsTable) continue;
      // Calls, not text: a mention in a comment gates nothing.
      const calls: ts.CallExpression[] = [];
      const visit = (n: ts.Node): void => { if (ts.isCallExpression(n)) calls.push(n); ts.forEachChild(n, visit); };
      visit(m.body);
      const callee = (c: ts.CallExpression): string => c.expression.getText(file);
      const admit = calls.find((c) => callee(c) === 'this._admitRead');
      if (admit === undefined && !calls.some((c) => callee(c) === 'listShows' || callee(c) === 'spanShows')) { ungated.push(name); continue; }
      gatedNames.push(name);
      if (admit === undefined) continue;
      // Before the rule admits a read by name, only the checks of the name may run: nothing that
      // reads a row (the enclosing transaction aside, which holds the rule itself).
      const BEFORE_ADMIT = new Set(['this.db.transaction', 'this._getCollectionMeta', 'this._notFound', 'this._hiddenFrom', 'this.readStampOf',
        'COLLECTION_NAME_RE.test', 'VALID_COLUMN_NAME_RE.test', 'RESERVED_NAMES.has', 'Math.min', 'Math.max']);
      for (const c of calls) {
        if (c.getStart(file) >= admit.getStart(file) || (c.getStart(file) < admit.getStart(file) && c.getEnd() > admit.getEnd())) continue;
        if (!BEFORE_ADMIT.has(callee(c))) early.push(`${name}: ${callee(c)}`);
      }
    }
    expect(ungated).toEqual([]);
    expect(early).toEqual([]);
    expect(gatedNames.sort()).toEqual([
      'getCollectionInfo', 'getRecordsForSubject', 'holdsValue', 'listCollections', 'listRecordsForExport',
      'overwritesOf', 'queryRecords', 'sourceGrantsByKey', 'sourceGrantsOfIds', 'sourceOfRow', 'sourceUntrustedOfIds',
    ]);
  });
});
