/**
 * The owner's search over stamped data (`stamped-search.ts`): it finds an identifier in stamped
 * reports and stamped tables, lists nothing clean, matches whole words only, refuses a term too
 * short to mean anything, and counts what it could not read. Every name here is invented.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const onDisk = () => ({ stampedDir: join(dir, 'artifacts-contained'), datastoreDb: join(dir, 'datastore.db') });
const deps = () => ({ artifacts, datastore: ds, onDisk: onDisk() });
const search = (term: string, opts: { rowBudget?: number } = {}): StampedSearchResult => {
  const r = searchStamped(deps(), term, opts);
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
      expect(r.tables).toEqual([{ name: 'shop_orders', nameMatches: false, recordIds: [2], truncated: false, unread: false }]);
      expect(r.complete).toBe(true);
      expect(r.unreadable).toEqual({ reports: 0, tables: 0 });
    }
  });

  it('finds an order number in a numeric field', () => {
    table('shop_orders', SHOP, [{ customer: 'Otto Brenner', email: 'otto@brenner.invalid', order_no: 1001 }, { customer: NAME, email: EMAIL, order_no: 1002 }]);
    expect(search('1002').tables).toEqual([{ name: 'shop_orders', nameMatches: false, recordIds: [2], truncated: false, unread: false }]);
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
    expect(searchStamped(deps(), '  ab  ')).toEqual({ refused: 'term_too_short' });
    expect(searchStamped(deps(), '')).toEqual({ refused: 'term_too_short' });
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

  it('finds a report whose prior version alone holds the name', () => {
    const id = report(SHOP, 'Returns', `${NAME} returned a parcel`);
    artifacts.save({ id, title: 'Returns', content: 'A parcel came back', type: 'markdown' }, SHOP);
    const r = search(NAME);
    expect(r.reports).toEqual([{ id, title: 'Returns' }]);
    expect(r.complete).toBe(true);
  });

  it('counts a prior version it cannot read, with the report\'s id', () => {
    const id = report(SHOP, 'Returns', 'A parcel came back');
    const versions = join(dir, 'artifacts-contained', 'versions');
    mkdirSync(versions, { recursive: true });
    symlinkSync(join(dir, 'engine.db'), join(versions, `${id}.v1.html`));
    const r = search(NAME);
    expect(r.unreadable.reports).toBe(1);
    expect(r.unreadableReportIds).toEqual([id]);
    expect(r.complete).toBe(false);
  });

  it('finds a report by its description', () => {
    const id = artifacts.save({ title: 'Returns', description: `Return of ${NAME}`, content: 'A parcel came back', type: 'markdown' }, SHOP).id;
    expect(search(NAME).reports).toEqual([{ id, title: 'Returns' }]);
  });

  it('finds a stamped table by its name, not by a column name', () => {
    table('returns_10023', SHOP, [{ customer: 'Otto Brenner', email: 'otto@brenner.invalid', order_no: 1 }]);
    expect(search('10023').tables).toEqual([{ name: 'returns_10023', nameMatches: true, recordIds: [], truncated: false, unread: false }]);
    expect(search('email').tables).toEqual([]);
  });

  it('finds a name that stands only in a json key', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '{"Jürg Müller":3}' }], stamp: ROW }, SHOP);
    expect(search('Jürg Müller').tables.map((t) => [t.name, t.recordIds])).toEqual([['shop_notes', [1]]]);
  });

  it('finds a json value written with escapes by the text it stands for, and still by its stored text', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: '{"who":"J\\u00fcrg M\\u00fcller"}' },
      { payload: '{"who":"Otto Brenner"}' },
      { payload: '{"ref":"u00fcller"}' },
    ], stamp: ROW }, SHOP);
    const decoded = search('Müller');
    expect(decoded.tables.map((t) => [t.name, t.recordIds])).toEqual([['shop_notes', [1]]]);
    expect(decoded.complete).toBe(true);
    // The stored text is matched too: the escape as written finds the first row and the third.
    expect(search('u00fcller').tables.map((t) => t.recordIds)).toEqual([[1, 3]]);
  });

  it('decodes escapes only in a json column: the same text in a text column is matched as it stands', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'note', type: 'string' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ note: '{"who":"J\\u00fcrg M\\u00fcller"}' }], stamp: ROW }, SHOP);
    const decoded = search('Müller');
    expect(decoded.tables).toEqual([]);
    expect(decoded.complete).toBe(true);
    expect(search('u00fcller').tables.map((t) => t.recordIds)).toEqual(Array.of([1]));
  });

  it('finds a json key written with escapes by the text it stands for', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: '{"M\\u00fcller":"Kunde"}' },
      { payload: '{"Otto":"Kunde"}' },
    ], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.tables.map((t) => [t.name, t.recordIds])).toEqual([['shop_notes', [1]]]);
    expect(r.complete).toBe(true);
  });

  it('counts a json cell whose key stands twice as not read, the earlier value lost to parsing', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '{"who":"Otto \\u00e9","why":"x"}' }], stamp: ROW }, SHOP);
    expect(search('Müller').complete).toBe(true);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '{"who":"M\\u00fcller","who":"Otto"}' }], stamp: ROW }, SHOP);
    const r = search('Müller');
    // Listed, so the owner can tell which table it is, with no record named.
    expect(r.tables).toEqual([{ name: 'shop_notes', nameMatches: false, recordIds: [], truncated: false, unread: true }]);
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('counts a json cell as not read where a key stands twice and the earlier value is a number', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: '{"order":1.002e3,"note":"x"}' }], stamp: ROW }, SHOP);
    expect(search('1003').complete).toBe(true);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: '{"order":1.002e3,"order":"x"}' }], stamp: ROW }, SHOP);
    const r = search('1002');
    // The first row is found by the number's value; the second lost it to parsing.
    expect(r.tables.map((t) => t.recordIds)).toEqual(Array.of([1]));
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('counts a key that stands twice in json kept in a string as not read, on that level too', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: JSON.stringify({ v: '{"who":"Otto","why":"x"}' }) }], stamp: ROW }, SHOP);
    expect(search('Müller').complete).toBe(true);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: JSON.stringify({ v: '{"who":"M\\u00fcller","who":"x"}' }) }], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('finds a number in a json cell written with an exponent by its value', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: '{"order":1.002e3}' }], stamp: ROW }, SHOP);
    const r = search('1002');
    expect(r.tables.map((t) => t.recordIds)).toEqual(Array.of([1]));
    expect(r.complete).toBe(true);
    expect(search('1003').tables).toEqual([]);
  });

  it('reads quoted markup and a path in a json value as text, complete, and finds an escaped name in the same form', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: '{"t":"<a href=\\"/x\\">C:\\\\Daten</a>"}' },
      { payload: '{"t":"5\\" Rohr"}' },
      { payload: '{"p":"C:\\\\Users"}' },
    ], stamp: ROW }, SHOP);
    const clean = search('Müller');
    expect(clean.tables).toEqual([]);
    expect(clean.complete).toBe(true);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '{"t":"<a href=\\"/x\\">M\\u00fcller</a>"}' }], stamp: ROW }, SHOP);
    const found = search('Müller');
    expect(found.tables.map((t) => t.recordIds)).toEqual(Array.of([4]));
    expect(found.complete).toBe(true);
  });

  it('finds a json value escaped twice, a unicode escape or a line break before the name, and a name in a json string kept in a string', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: '{"who":"M\\\\u00fcller"}' },
      { payload: '{"note":"Kunde:\\\\nM\\u00fcller"}' },
      { payload: '{"v":"\\"M\\\\u00fcller\\""}' },
      { payload: '{"who":"Otto"}' },
    ], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.tables.map((t) => [t.recordIds, t.unread])).toEqual([[[1, 2, 3], false]]);
    expect(r.complete).toBe(true);
  });

  it('lists a table with json in the middle of a value that does not decode as not read', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: JSON.stringify({ v: 'Notiz: {"who":"M\\u00fcller"}' }) }], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.tables.map((t) => [t.name, t.unread])).toEqual([['shop_notes', true]]);
    expect(r.complete).toBe(false);
  });

  it('lists a table as not read where a string with a backslash in it does not decode, as json in the middle of a text does', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: JSON.stringify({ v: 'Notiz: {"note":"Kunde:\\nMüller"}' }) },
    ], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.tables.map((t) => [t.name, t.recordIds, t.unread])).toEqual([['shop_notes', [], true]]);
    expect(r.complete).toBe(false);
  });

  it('reads a string whose backslash decodes, and json that does not parse for a term that is no number, as complete', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: JSON.stringify({ v: 'Kunde:\\nOtto' }) },
      { payload: JSON.stringify({ v: '{"order":1.002e3,}' }) },
    ], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.tables).toEqual([]);
    expect(r.complete).toBe(true);
  });

  it('lists a table as not read for a numeric term where json kept in a string does not parse', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: JSON.stringify({ meta: '{"order":1.002e3,}' }) }], stamp: ROW }, SHOP);
    const r = search('1002');
    expect(r.tables.map((t) => [t.name, t.unread])).toEqual([['shop_orders', true]]);
    expect(r.complete).toBe(false);
  });

  it('counts a string with a digit in a json cell as not read for a numeric term, json in the middle of a text too', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: JSON.stringify({ v: 'Notiz: {"order":1.002e3}' }) }], stamp: ROW }, SHOP);
    const r = search('1002');
    expect(r.tables.map((t) => [t.name, t.recordIds, t.unread])).toEqual([['shop_orders', [], true]]);
    expect(r.complete).toBe(false);
  });

  it('reads a string without a digit as complete for a numeric term, though it starts like json or holds an escape', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: JSON.stringify({ t: '[Info] Rückruf', p: 'C:\\Daten', n: 7 }) }], stamp: ROW }, SHOP);
    for (const term of ['1002', 'Müller']) {
      const r = search(term);
      expect(r.tables).toEqual([]);
      expect(r.complete).toBe(true);
    }
  });

  it('finds a numeric term in a string that holds it as it shows, with no table counted as not read', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: JSON.stringify({ t: 'Bestellung 1002' }) }], stamp: ROW }, SHOP);
    const r = search('1002');
    expect(r.tables).toEqual([{ name: 'shop_orders', nameMatches: false, recordIds: [1], truncated: false, unread: false }]);
    expect(r.complete).toBe(true);
  });

  it('compares a decimal term by value only where it is exact and has no leading zero', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [
      { payload: '{"price":1002.5}' },
      { payload: '{"order":123}' },
      { payload: '{"order":9007199254740992}' },
    ], stamp: ROW }, SHOP);
    expect(search('1002.50').tables.map((t) => t.recordIds)).toEqual(Array.of([1]));
    expect(search('1002.51').tables).toEqual([]);
    expect(search('00123').tables).toEqual([]);
    expect(search('9007199254740993').tables).toEqual([]);
  });

  it('finds a number by its value in a json cell that does not parse and has no backslash', () => {
    ds.createCollection({ name: 'shop_orders', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_orders', records: [{ payload: '{"order":1.002e3,}' }], stamp: ROW }, SHOP);
    const r = search('1002');
    expect(r.tables.map((t) => t.recordIds)).toEqual(Array.of([1]));
    expect(r.complete).toBe(true);
    expect(search('1003').tables).toEqual([]);
  });

  it('counts a json cell too long to parse as not read, and reads a json cell that does not parse and has no backslash', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: 'not json at all, 7 parcels' }], stamp: ROW }, SHOP);
    expect(search('1002').complete).toBe(true);
    expect(search('Müller').complete).toBe(true);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: JSON.stringify({ a: 'x'.repeat(256 * 1024), b: 'Otto \u00e9' }).replace('é', '\\u00e9') }], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  /** A json text whose one value is `inner`, wrapped `levels` times into a string of a json text. */
  const wrapped = (inner: string, levels: number): string => {
    let text = inner;
    for (let i = 0; i < levels; i++) text = JSON.stringify({ v: text });
    return text;
  };

  it('finds an escaped value in json kept in strings down to the depth it decodes, and counts a deeper one as not read', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    const inner = '{"who":"M\\u00fcller"}';
    ds.insertRecords({ collection: 'shop_notes', records: [
      { payload: wrapped(inner, 3) },
      { payload: wrapped(inner, 4) },
      { payload: '{"who":"M\\u00fcller"}' },
    ], stamp: ROW }, SHOP);
    const r = search('Müller');
    // Four levels in is past the depth: the table is listed with what was found, and not complete.
    expect(r.tables.map((t) => [t.name, t.recordIds])).toEqual([['shop_notes', [1, 3]]]);
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('lists a table with json kept in strings past the depth as not read, though nothing in it was found', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: wrapped('{"who":"Otto"}', 3) }], stamp: ROW }, SHOP);
    expect(search('Müller').complete).toBe(true);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: wrapped('{"who":"Otto"}', 5) }], stamp: ROW }, SHOP);
    const r = search('Müller');
    expect(r.tables).toEqual([{ name: 'shop_notes', nameMatches: false, recordIds: [], truncated: false, unread: true }]);
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('counts a table as not read where an escape stands in a literal without its closing quote, in one that does not decode, or outside every literal, between two literals too', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '{"who":"Otto \\u00e9"}' }], stamp: ROW }, SHOP);
    expect(search('Müller').complete).toBe(true);
    for (const payload of [
      '{"note":"Kunde M\\u00fcller',
      '{"who":"M\\u00fcller\\q"}',
      '{"who":M\\u00fcller}',
      '{"who":M\\u00fcller,"note":"Otto"}',
    ]) {
      const name = `shop_notes_${ds.listCollections(OWNER).length}`;
      ds.createCollection({ name, scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
      ds.insertRecords({ collection: name, records: [{ payload }], stamp: ROW }, SHOP);
      const r = search('Müller');
      expect([payload, r.unreadable.tables, r.complete]).toEqual([payload, 1, false]);
      ds.dropCollection(name, SHOP);
    }
  });

  it('reads a json cell with a literal that never closes in time linear in its length', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '{"who":"Otto"}' }], stamp: ROW }, SHOP);
    search('Müller');
    // One quote and fifty thousand escaped quotes after it, about 100 KB: a scan that tries each
    // quote as a start and backtracks takes seconds here.
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: '"' + '\\"'.repeat(50_000) }], stamp: ROW }, SHOP);
    const started = performance.now();
    const r = search('Müller');
    expect(performance.now() - started).toBeLessThan(2000);
    expect(r.unreadable.tables).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('charges a json cell with an escape to the budget by its length, and one without none', () => {
    ds.createCollection({ name: 'shop_notes', scope: { type: 'context', id: '' }, columns: [{ name: 'payload', type: 'json' }] }, SHOP);
    const long = 'x'.repeat(5000);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: JSON.stringify({ a: long, b: 'Otto' }) }], stamp: ROW }, SHOP);
    expect(search('Müller', { rowBudget: 2 }).budget_exhausted).toBe(false);
    ds.insertRecords({ collection: 'shop_notes', records: [{ payload: `{"a":"${long}","b":"Otto\\u00e9"}` }], stamp: ROW }, SHOP);
    // Two rows and five units for the second one's five thousand characters: past a budget of six.
    expect(search('Müller', { rowBudget: 7 }).budget_exhausted).toBe(false);
    const r = search('Müller', { rowBudget: 6 });
    expect(r.budget_exhausted).toBe(true);
    expect(r.complete).toBe(false);
  });

  it('counts a staged file in the stamped directory and in its versions folder, without an id', () => {
    report(SHOP, 'Returns', 'A parcel came back');
    const stamped = join(dir, 'artifacts-contained');
    writeFileSync(join(stamped, `.lynox-stage-${'a'.repeat(24)}`), `# ${NAME}`);
    const clean = search(NAME);
    expect(clean.unreadable.reports).toBe(1);
    expect(clean.unreadableReportIds).toEqual([]);
    expect(clean.complete).toBe(false);
    mkdirSync(join(stamped, 'versions'), { recursive: true });
    writeFileSync(join(stamped, 'versions', `.lynox-stage-${'b'.repeat(24)}`), `# ${NAME}`);
    expect(search(NAME).unreadable.reports).toBe(2);
  });

  it('counts a folder under a report\'s name the index does not hold, in the directory and in its versions folder', () => {
    const indexed = report(SHOP, 'Returns', 'A parcel came back');
    const stamped = join(dir, 'artifacts-contained');
    expect(search(NAME).complete).toBe(true);
    mkdirSync(join(stamped, 'feed1234.html'));
    writeFileSync(join(stamped, 'feed1234.html', 'note.html'), `# ${NAME}`);
    const one = search(NAME);
    expect(one.unreadable.reports).toBe(1);
    expect(one.complete).toBe(false);
    mkdirSync(join(stamped, 'versions', 'beef5678.v1.html'), { recursive: true });
    expect(search(NAME).unreadable.reports).toBe(2);
    // A folder under a version name of an id the index holds is that report's unread version,
    // counted once with its id, not again as a leftover.
    mkdirSync(join(stamped, 'versions', `${indexed}.v9.html`));
    const three = search(NAME);
    expect(three.unreadable.reports).toBe(3);
    expect(three.unreadableReportIds).toEqual([indexed]);
  });

  it('counts an entry without a title as not read, with its id, and goes on searching', () => {
    const untitled = report(SHOP, 'Returns', `${NAME} returned a parcel`);
    const other = report(SHOP, 'Other', `${NAME} again`);
    const indexPath = join(dir, 'artifacts-contained', 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf-8')) as Array<Record<string, unknown>>;
    writeFileSync(indexPath, JSON.stringify(index.map((e) => (e['id'] === untitled ? { ...e, title: null } : e))));
    artifacts = new ArtifactStore(join(dir, 'artifacts'));
    const r = search(NAME);
    expect(r.reports.map((x) => x.id).sort()).toEqual([untitled, other].sort());
    expect(r.reports.find((x) => x.id === untitled)!.title).toBe('');
    expect(r.unreadable.reports).toBe(1);
    expect(r.unreadableReportIds).toEqual([untitled]);
    expect(r.complete).toBe(false);
  });

  it('counts an entry whose description is there and not a string as not read, with its id', () => {
    const odd = artifacts.save({ title: 'Returns', description: 'later a number', content: `${NAME} returned a parcel`, type: 'markdown' }, SHOP).id;
    report(SHOP, 'Other', 'A parcel came back');
    expect(search(NAME).complete).toBe(true);
    const indexPath = join(dir, 'artifacts-contained', 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf-8')) as Array<Record<string, unknown>>;
    writeFileSync(indexPath, JSON.stringify(index.map((e) => (e['id'] === odd ? { ...e, description: 10023 } : e))));
    artifacts = new ArtifactStore(join(dir, 'artifacts'));
    const r = search(NAME);
    expect(r.reports.map((x) => x.id)).toEqual([odd]);
    expect(r.unreadableReportIds).toEqual([odd]);
    expect(r.unreadable.reports).toBe(1);
    expect(r.complete).toBe(false);
  });

  it('counts a store that is not open while its data is on disk, and still searches the other', () => {
    table('shop_orders', SHOP, [{ customer: NAME, email: EMAIL, order_no: 1002 }]);
    report(SHOP, 'Returns', `${NAME} returned a parcel`);
    const noArtifacts = searchStamped({ artifacts: null, datastore: ds, onDisk: onDisk() }, NAME);
    if ('refused' in noArtifacts) throw new Error('refused');
    expect(noArtifacts.unreadable).toEqual({ reports: 1, tables: 0 });
    expect(noArtifacts.tables.map((t) => t.name)).toEqual(['shop_orders']);
    expect(noArtifacts.complete).toBe(false);
    const noData = searchStamped({ artifacts, datastore: null, onDisk: onDisk() }, NAME);
    if ('refused' in noData) throw new Error('refused');
    expect(noData.unreadable).toEqual({ reports: 0, tables: 1 });
    expect(noData.reports).toHaveLength(1);
    expect(noData.complete).toBe(false);
  });

  it('counts nothing for a store that is not open when nothing of it is on disk', () => {
    const r = searchStamped({ artifacts: null, datastore: null, onDisk: { stampedDir: join(dir, 'none'), datastoreDb: join(dir, 'none.db') } }, NAME);
    if ('refused' in r) throw new Error('refused');
    expect(r.complete).toBe(true);
  });

  it('reads a stamped directory made after the store was opened', () => {
    const early = new ArtifactStore(join(dir, 'artifacts'));
    const id = report(SHOP, 'Returns', `${NAME} returned a parcel`);
    const r = searchStamped({ artifacts: early, datastore: ds, onDisk: onDisk() }, NAME);
    if ('refused' in r) throw new Error('refused');
    expect(r.reports.map((x) => x.id)).toEqual([id]);
  });

  it('stops at its row budget and says it is not complete', () => {
    table('shop_orders', SHOP, [{ customer: NAME, email: EMAIL, order_no: 1 }, { customer: NAME, email: EMAIL, order_no: 2 }, { customer: NAME, email: EMAIL, order_no: 3 }]);
    const r = search(NAME, { rowBudget: 2 });
    expect(r.budget_exhausted).toBe(true);
    expect(r.complete).toBe(false);
    expect(r.tables[0]!.recordIds).toEqual([1, 2]);
    const all = search(NAME);
    expect(all.budget_exhausted).toBe(false);
    expect(all.complete).toBe(true);
  });
});
