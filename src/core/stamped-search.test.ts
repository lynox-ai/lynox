/**
 * The owner's search over stamped data (`stamped-search.ts`): it finds an identifier in stamped
 * reports and stamped tables, lists nothing clean, matches whole words only, refuses a term too
 * short to mean anything, and counts what it could not read. Every name here is invented.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { ArtifactStore } from './artifact-store.js';
import { DataStore, type RowStamp } from './data-store.js';
import { STAMPED_SEARCH_RECORD_CAP, searchStamped, type StampedSearchResult } from './stamped-search.js';

const X = { kind: 'api', connectionId: 'shop-x' } as const;
const ACME = 'acme.myshopify.com';
const OWNER: StampAccess = { kind: 'owner' };
const SHOP: StampAccess = { kind: 'chat', threadId: 'shop-chat' };
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const COLS = [{ name: 'customer', type: 'string' as const }, { name: 'email', type: 'string' as const }, { name: 'order_no', type: 'number' as const }];
const NAME = 'Wilma Trostberg';
const EMAIL = 'wilma@trostberg.invalid';

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let artifacts: ArtifactStore;
let ds: DataStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-stamped-search-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  const containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  const flags = new Map([['shop-chat', 0]]);
  const gate = {
    containment: () => containment,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: () => true as never,
    }),
    isolated: () => true,
  };
  artifacts = new ArtifactStore(join(dir, 'artifacts'));
  artifacts.setStampGate(gate);
  ds = new DataStore(join(dir, 'datastore.db'));
  ds.setStampGate(gate);
});
afterEach(() => {
  ds.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const table = (name: string, writer: StampAccess, rows: Array<Record<string, unknown>>): void => {
  ds.createCollection({ name, scope: { type: 'context', id: '' }, columns: COLS }, writer);
  ds.insertRecords({ collection: name, records: rows, stamp: ROW }, writer);
};
const report = (writer: StampAccess, title: string, content: string): string =>
  artifacts.save({ title, content, type: 'markdown' }, writer).id;
const search = (term: string): StampedSearchResult => {
  const r = searchStamped({ artifacts, datastore: ds }, term);
  if ('refused' in r) throw new Error(`refused: ${r.refused}`);
  return r;
};

describe('the owner\'s search over stamped data', () => {
  it('finds a name and an e-mail address in a stamped table and a stamped report, and lists none of the clean ones that hold them too', () => {
    table('shop_orders', SHOP, [{ customer: 'Otto Brenner', email: 'otto@brenner.invalid', order_no: 1001 }, { customer: NAME, email: EMAIL, order_no: 1002 }]);
    table('owner_notes', OWNER, [{ customer: NAME, email: EMAIL, order_no: 1002 }]);
    const stamped = report(SHOP, 'Returns this week', `# Returns\n\n- ${NAME} (${EMAIL}), order 1002`);
    report(OWNER, 'My notes', `Call ${NAME} back, ${EMAIL}`);
    // The positive control: the stamped entries are there and are found.
    expect(ds.stampOf('shop_orders')).not.toBeNull();
    expect(artifacts.stampOf(stamped)).not.toBeNull();
    for (const term of [NAME, EMAIL]) {
      const r = search(term);
      expect(r.reports).toEqual([{ id: stamped, title: 'Returns this week' }]);
      expect(r.tables).toEqual([{ name: 'shop_orders', recordIds: [2], truncated: false }]);
      expect(r.complete).toBe(true);
      expect(r.unreadable).toEqual({ reports: 0, tables: 0 });
    }
  });

  it('finds an order number in a numeric field', () => {
    table('shop_orders', SHOP, [{ customer: 'Otto Brenner', email: 'otto@brenner.invalid', order_no: 1001 }, { customer: NAME, email: EMAIL, order_no: 1002 }]);
    expect(search('1002').tables).toEqual([{ name: 'shop_orders', recordIds: [2], truncated: false }]);
  });

  it('matches whole words only, case and width aside', () => {
    table('shop_orders', SHOP, [{ customer: NAME, email: EMAIL, order_no: 1002 }]);
    report(SHOP, 'Returns', `${NAME} returned a parcel`);
    const part = search('Trost');
    expect(part.tables).toEqual([]);
    expect(part.reports).toEqual([]);
    expect(search('wilma trostberg').tables.map((t) => t.name)).toEqual(['shop_orders']);
  });

  it('does not match a column name alone', () => {
    table('shop_orders', SHOP, [{ customer: 'Otto Brenner', email: 'otto@brenner.invalid', order_no: 1001 }]);
    expect(search('customer').tables).toEqual([]);
  });

  it('refuses a term shorter than three characters after trimming', () => {
    expect(searchStamped({ artifacts, datastore: ds }, '  ab  ')).toEqual({ refused: 'term_too_short' });
    expect(searchStamped({ artifacts, datastore: ds }, '')).toEqual({ refused: 'term_too_short' });
  });

  it('counts a stamped table it could not read and says the answer is not complete', () => {
    table('shop_orders', SHOP, [{ customer: NAME, email: EMAIL, order_no: 1002 }]);
    table('shop_more', SHOP, [{ customer: NAME, email: EMAIL, order_no: 1003 }]);
    const real = ds.listRecordsForExport.bind(ds);
    vi.spyOn(ds, 'listRecordsForExport').mockImplementation((p) => {
      if (p.collection === 'shop_more') throw new Error('disk I/O error');
      return real(p);
    });
    const r = search(NAME);
    expect(r.tables.map((t) => t.name)).toEqual(['shop_orders']);
    expect(r.unreadable).toEqual({ reports: 0, tables: 1 });
    expect(r.complete).toBe(false);
  });

  it('counts a stamped report it could not read, and a file without an entry', () => {
    report(SHOP, 'Returns', `${NAME} returned a parcel`);
    report(SHOP, 'Other', `${NAME} again`);
    vi.spyOn(artifacts, 'getStamped').mockReturnValue(null);
    writeFileSync(join(dir, 'artifacts-contained', 'feed1234.html'), `${NAME}`);
    const r = search(NAME);
    expect(r.reports).toEqual([]);
    expect(r.unreadable.reports).toBe(3);
    expect(r.complete).toBe(false);
  });

  it('counts an unreadable stamped index', () => {
    report(SHOP, 'Returns', `${NAME} returned a parcel`);
    writeFileSync(join(dir, 'artifacts-contained', 'index.json'), '{ not json');
    artifacts = new ArtifactStore(join(dir, 'artifacts'));
    const r = search(NAME);
    expect(r.unreadable.reports).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('names at most the cap of records per table and says it stopped', () => {
    const rows = Array.from({ length: STAMPED_SEARCH_RECORD_CAP + 5 }, (_, i) => ({ customer: NAME, email: EMAIL, order_no: i }));
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: COLS }, SHOP);
    for (let i = 0; i < rows.length; i += 500) ds.insertRecords({ collection: 'shop_orders', records: rows.slice(i, i + 500), stamp: ROW }, SHOP);
    const [t] = search(NAME).tables;
    expect(t!.recordIds).toHaveLength(STAMPED_SEARCH_RECORD_CAP);
    expect(t!.truncated).toBe(true);
  });
});
