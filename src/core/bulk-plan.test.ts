import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BULK_MAX_TARGET_BYTES, BULK_MAX_TARGETS, BULK_MAX_TOTAL_BYTES, BulkSourceError,
  parseCsv, parseSourceText, planDataStore, planWorkspace, readBulkImage, rowsToSource,
} from './bulk-plan.js';
import type { SourceRow, WorkspaceAccess } from './bulk-plan.js';
import { BULK_HALT_REASONS, BULK_MAX_PREVIEWED_RUNS, BulkLedger } from './bulk-ledger.js';
import type { PlannedTarget } from './bulk-ledger.js';
import { EngineDb } from './engine-db.js';
import { DataStore } from './data-store.js';
import type { MemoryScopeRef } from '../types/index.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';

/** Bounds, reasons and ledger behaviour of the bulk dry run, driven below the tool. */

const scope: MemoryScopeRef = { type: 'context', id: 'bulk-plan-test' };
let dir: string;

beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulkplan-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A workspace that exists only in memory: path = `/ws/<target>`, content from `files`. */
function fakeAccess(files: Record<string, string>): WorkspaceAccess {
  return {
    resolve: (t) => (t.startsWith('..') ? null : `/ws/${t}`),
    read: (p) => {
      const v = files[p.slice('/ws/'.length)];
      return v === undefined ? { absent: true } : { absent: false, value: v };
    },
  };
}

const reasons = (targets: PlannedTarget[]): (string | null)[] => targets.map((t) => ('invalid' in t ? t.invalid : null));

describe('source parsing', () => {
  it('stops a CSV at the target cap instead of parsing the whole source', () => {
    // The tail is malformed: a parser that read to the end and checked the quote first would
    // report it, one that stops at the cap never reaches it. Limit: a parser that read to
    // the end and checked the cap before the quote passes too — the memory it spent is not
    // observable from here.
    const csv = 'target,after\n' + 'a,b\n'.repeat(BULK_MAX_TARGETS + 1) + '"unterminated';
    expect(() => parseCsv(csv)).toThrow(`more than ${String(BULK_MAX_TARGETS)} targets`);
    expect(() => parseCsv('target,after\n' + 'a,b\n'.repeat(BULK_MAX_TARGETS))).not.toThrow();
  });

  it('does not count blank lines toward the cap', () => {
    const csv = 'target,after\n' + 'a,b\n\n\n'.repeat(BULK_MAX_TARGETS);
    expect(parseCsv(csv)).toHaveLength(BULK_MAX_TARGETS);
  });

  it('refuses a JSON array over the cap before inspecting its elements', () => {
    // Numbers, not objects: an element check that ran first would answer "array of objects".
    const json = JSON.stringify(Array.from({ length: BULK_MAX_TARGETS + 1 }, (_, i) => i));
    expect(() => parseSourceText(json, 'json')).toThrow(`more than ${String(BULK_MAX_TARGETS)} targets`);
  });

  it('refuses a source over the size cap', () => {
    expect(() => parseSourceText(' '.repeat(5 * 1024 * 1024 + 1), 'json')).toThrow('larger than 5 MB');
  });

  it('strips a byte-order mark from JSON as from CSV', () => {
    expect(parseSourceText('\uFEFF[{"target":"a","after":"b"}]', 'json')).toEqual([{ target: 'a', after: 'b' }]);
    expect(parseSourceText('\uFEFFtarget,after\na,b', 'csv')).toEqual([{ target: 'a', after: 'b' }]);
  });

  it('refuses a CSV header that names a column twice', () => {
    expect(() => parseCsv('target,price,price\na,1,2')).toThrow(BulkSourceError);
  });

  it('takes a number or boolean target as its text', () => {
    expect(rowsToSource([{ target: 12, after: {} }, { target: true, after: {} }]).map((r) => r.target)).toEqual(['12', 'true']);
  });
});

describe('planWorkspace bounds and reasons', () => {
  it('marks an after-state over the per-target cap too large', () => {
    const planned = planWorkspace([{ target: 'a', after: 'x'.repeat(BULK_MAX_TARGET_BYTES) }], fakeAccess({}));
    expect(reasons(planned)).toEqual(['target_too_large']);
  });

  it('refuses a plan whose after-states exceed the total cap', () => {
    const size = BULK_MAX_TARGET_BYTES - 16;
    const n = Math.ceil(BULK_MAX_TOTAL_BYTES / size) + 1;
    const source = Array.from({ length: n }, (_, i) => ({ target: `f${String(i)}`, after: 'y'.repeat(size) }));
    expect(() => planWorkspace(source, fakeAccess({}))).toThrow('in total');
  });

  it('counts before-images at their serialized size against the total cap', () => {
    // 40 existing files of 256 KB control characters: 10 MB on disk, ~60 MB as JSON. A
    // budget that counted raw bytes, or skipped before-images, would let this through.
    const body = '\u0001'.repeat(256 * 1024);
    const files: Record<string, string> = {};
    const source = Array.from({ length: 40 }, (_, i) => { files[`f${String(i)}`] = body; return { target: `f${String(i)}`, after: 'x' }; });
    expect(() => planWorkspace(source, fakeAccess(files))).toThrow('in total');
    expect(() => planWorkspace(source.slice(0, 4), fakeAccess(files))).not.toThrow();
  });

  it('counts target keys and images against ONE total cap', () => {
    // 20 MB of keys (invalid targets keep the source's text) plus ~18 MB of after-states:
    // each half alone is under 32 MB, so separate budgets would let this through.
    const keys = Array.from({ length: 20 }, (_, i) => ({ target: `../${'k'.repeat(1024 * 1024)}${String(i)}`, after: 'x' }));
    const images = Array.from({ length: 20 }, (_, i) => ({ target: `f${String(i)}`, after: 'y'.repeat(900 * 1024) }));
    expect(() => planWorkspace(keys, fakeAccess({}))).not.toThrow();
    expect(() => planWorkspace(images, fakeAccess({}))).not.toThrow();
    expect(() => planWorkspace([...keys, ...images], fakeAccess({}))).toThrow('in total');
  });

  it('marks a non-text after-state and an unreadable target by reason', () => {
    const access = fakeAccess({});
    const planned = planWorkspace([
      { target: 'obj', after: { not: 'text' } },
      { target: 'dir', after: 'x' },
    ], { ...access, read: (p) => { if (p.endsWith('dir')) throw new Error('EISDIR'); return access.read(p); } });
    expect(reasons(planned)).toEqual(['after_not_text', 'unreadable']);
  });

  it('refuses a plan that names the same invalid target twice', () => {
    expect(() => planWorkspace([{ target: '../x', after: 'a' }, { target: '../x', after: 'b' }], fakeAccess({})))
      .toThrow('same target more than once');
  });
});

describe('readBulkImage', () => {
  it('marks bytes that are not UTF-8 as not text rather than decoding them', () => {
    writeFileSync(join(dir, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    expect(readBulkImage(join(dir, 'latin1.txt'), 1024)).toBe('not_text');
  });

  it('keeps valid UTF-8 beyond ASCII, a byte-order mark and an empty file as text', () => {
    writeFileSync(join(dir, 'utf8.txt'), 'café ✓');
    writeFileSync(join(dir, 'bom.txt'), '\ufeffx');
    writeFileSync(join(dir, 'empty.txt'), '');
    expect(readBulkImage(join(dir, 'utf8.txt'), 1024)).toEqual({ absent: false, value: 'café ✓' });
    expect(readBulkImage(join(dir, 'bom.txt'), 1024)).toEqual({ absent: false, value: '\ufeffx' });
    expect(readBulkImage(join(dir, 'empty.txt'), 1024)).toEqual({ absent: false, value: '' });
  });

  it('refuses a directory', () => {
    mkdirSync(join(dir, 'd'));
    expect(() => readBulkImage(join(dir, 'd'), 1024)).toThrow('not a regular file');
  });

  it('does not block on a FIFO', () => {
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    expect(() => readBulkImage(fifo, 1024)).toThrow('not a regular file');
  });
});

/** No value holds a secret: the scanner a plan is given where a test is not about secrets. */
const noSecret = (): null => null;

describe('planDataStore', () => {
  let store: DataStore;
  beforeEach(() => { store = new DataStore(join(dir, 'ds.db')); });
  afterEach(() => { store.close(); });

  function products(n: number): void {
    store.createCollection({
      name: 'products', scope, uniqueKey: ['sku'],
      columns: [{ name: 'sku', type: 'string' }, { name: 'price', type: 'number' }],
    }, { kind: 'owner' });
    for (let i = 0; i < n; i += 100) {
      store.insertRecords({
        collection: 'products',
        records: Array.from({ length: Math.min(100, n - i) }, (_, j) => ({ sku: `S${String(i + j)}`, price: 1 })),
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
    }
  }

  it('finds before-images past the first lookup batch', () => {
    products(600);
    const source = Array.from({ length: 600 }, (_, i) => ({ target: `S${String(i)}`, after: { price: 2 } }));
    const last = planDataStore(source, store, 'products', noSecret, { kind: 'owner' })[599]!;
    expect(last).toMatchObject({ key: 'S599', before: { absent: false, value: { sku: 'S599', price: 1 } } });
  });

  it('refuses to null the key column, and a key the column cannot hold', () => {
    products(1);
    store.createCollection({ name: 'nums', scope, uniqueKey: ['n'], columns: [{ name: 'n', type: 'number' }] }, { kind: 'owner' });
    expect(reasons(planDataStore([
      { target: 'S0', after: { sku: null } },
      { target: 'S0x', after: { sku: 'other' } },
    ], store, 'products', noSecret, { kind: 'owner' }))).toEqual(['bad_key', 'bad_key']);
    expect(reasons(planDataStore([{ target: 'abc', after: {} }], store, 'nums', noSecret, { kind: 'owner' }))).toEqual(['bad_key']);
  });

  // Rows whose JSON is large but under the per-target cap: 128 KB of control characters, 786,432
  // bytes serialized each; a valid target counts its row twice (before and after).
  function bigRows(n: number): void {
    store.createCollection({
      name: 'big', scope, uniqueKey: ['sku'],
      columns: [{ name: 'sku', type: 'string' }, { name: 'note', type: 'string' }, { name: 'price', type: 'number' }],
    }, { kind: 'owner' });
    const note = '\u0001'.repeat(128 * 1024);
    for (let i = 0; i < n; i++) store.insertRecords({ collection: 'big', records: [{ sku: `B${String(i)}`, note, price: 1 }], stamp: TEST_STAMP }, { kind: 'owner' });
  }
  const refusedRows = (from: number, n: number): SourceRow[] => Array.from({ length: n }, (_, i) => ({ target: `B${String(from + i)}`, after: { price: 'abc' } }));
  const validRows = (from: number, n: number): SourceRow[] => Array.from({ length: n }, (_, i) => ({ target: `B${String(from + i)}`, after: { price: 2 } }));

  it('counts the rows a plan keeps for its refused targets against the total cap', () => {
    bigRows(48);
    expect(() => planDataStore(refusedRows(0, 48), store, 'big', noSecret, { kind: 'owner' })).toThrow('in total');
  });

  it('counts the values a plan keeps for its refused targets against the total cap', () => {
    // Small rows, so only the refused values can fill the total: 720,000 bytes each, under the per-target cap.
    products(48);
    const refusedValues = (n: number): SourceRow[] => Array.from({ length: n }, (_, i) => ({ target: `S${String(i)}`, after: { rabatt: 'v'.repeat(720_000) } }));
    expect(() => planDataStore(refusedValues(48), store, 'products', noSecret, { kind: 'owner' })).toThrow('in total');
    // Control: 40 of them stay under the total, each with its value kept.
    const under = planDataStore(refusedValues(40), store, 'products', noSecret, { kind: 'owner' });
    expect(reasons(under)).toEqual(Array(40).fill('unknown_column'));
    expect((under[39] as { rejected?: unknown }).rejected).toEqual({ field: 'rabatt', value: 'v'.repeat(720_000) });
  });

  it('counts refused and valid targets against one total, each half under it alone', () => {
    bigRows(32);
    expect(reasons(planDataStore(refusedRows(16, 16), store, 'big', noSecret, { kind: 'owner' }))).toEqual(Array(16).fill('bad_value'));
    expect(reasons(planDataStore(validRows(0, 16), store, 'big', noSecret, { kind: 'owner' }))).toEqual(Array(16).fill(null));
    expect(() => planDataStore([...validRows(0, 16), ...refusedRows(16, 16)], store, 'big', noSecret, { kind: 'owner' })).toThrow('in total');
  });

  it('keeps no row or refused value larger than one target may be, only the field', () => {
    store.createCollection({
      name: 'big', scope, uniqueKey: ['sku'],
      columns: [{ name: 'sku', type: 'string' }, { name: 'note', type: 'string' }, { name: 'price', type: 'number' }],
    }, { kind: 'owner' });
    store.insertRecords({ collection: 'big', records: [{ sku: 'L0', note: 'x'.repeat(BULK_MAX_TARGET_BYTES), price: 1 }, { sku: 'L1', note: 'small', price: 1 }, { sku: 'L2', note: 'small', price: 1 }], stamp: TEST_STAMP }, { kind: 'owner' });
    const [large, small, value] = planDataStore([
      { target: 'L0', after: { price: 'abc' } },
      { target: 'L1', after: { price: 'abc' } },
      { target: 'L2', after: { rabatt: 'y'.repeat(BULK_MAX_TARGET_BYTES) } },
    ], store, 'big', noSecret, { kind: 'owner' });
    expect(large).toMatchObject({ key: 'L0', invalid: 'bad_value', rejected: { field: 'price', value: 'abc' } });
    expect(large).not.toHaveProperty('before');
    // Control: a row under the cap is kept.
    expect(small).toMatchObject({ key: 'L1', before: { absent: false, value: { sku: 'L1', note: 'small', price: 1 } } });
    expect(value).toMatchObject({ key: 'L2', invalid: 'unknown_column' });
    expect((value as { rejected?: unknown }).rejected).toEqual({ field: 'rabatt' });
  });

  it('measures a refused value with its field, as stored, and keeps no field larger than one target may be', () => {
    products(3);
    // A column name from the source: together with a value under the cap alone, over it as stored.
    const half = Math.floor(BULK_MAX_TARGET_BYTES / 2);
    const [both, name, control] = planDataStore([
      { target: 'S0', after: { ['f'.repeat(half)]: 'v'.repeat(half) } },
      { target: 'S1', after: { ['g'.repeat(BULK_MAX_TARGET_BYTES)]: 1 } },
      { target: 'S2', after: { ['h'.repeat(half - 64)]: 'w'.repeat(half - 64) } },
    ], store, 'products', noSecret, { kind: 'owner' });
    expect((both as { rejected?: unknown }).rejected).toEqual({ field: 'f'.repeat(half) });
    expect(name).toMatchObject({ key: 'S1', invalid: 'unknown_column' });
    expect(name).not.toHaveProperty('rejected');
    // Control: a field and value that fit together are kept whole.
    expect((control as { rejected?: unknown }).rejected).toEqual({ field: 'h'.repeat(half - 64), value: 'w'.repeat(half - 64) });
  });

  it('reads an empty cell in a typed column as no value', () => {
    products(1);
    const [t] = planDataStore([{ target: 'S0', after: { price: '' } }], store, 'products', noSecret, { kind: 'owner' });
    expect(t).toMatchObject({ after: { sku: 'S0', price: null } });
  });

  it('counts target keys against the total cap', () => {
    // A number key the column cannot hold stays invalid with the source's text as its key,
    // so only the keys are charged: 40 keys of 1 MB. This shows the data-store planner
    // charges keys at all; that keys and images share ONE budget is shown on the
    // workspace planner above. (For a valid target the key is also inside its after-row,
    // so keys alone cannot be isolated here.)
    store.createCollection({ name: 'nums', scope, uniqueKey: ['n'], columns: [{ name: 'n', type: 'number' }] }, { kind: 'owner' });
    const source = Array.from({ length: 40 }, (_, i) => ({ target: `${'x'.repeat(1024 * 1024)}${String(i)}`, after: {} }));
    expect(() => planDataStore(source, store, 'nums', noSecret, { kind: 'owner' })).toThrow('in total');
  });

  function sortiment(): void {
    store.createCollection({
      name: 'sortiment', scope, uniqueKey: ['sku'],
      columns: [{ name: 'preis', type: 'number' }, { name: 'sku', type: 'string' }, { name: 'artikel', type: 'string' }],
    }, { kind: 'owner' });
    store.insertRecords({ collection: 'sortiment', records: [{ sku: 'B01', artikel: 'Apéro-Brot', preis: 4.5 }], stamp: TEST_STAMP }, { kind: 'owner' });
  }

  it('names a row by its first text column other than the key, read from the row it already has', () => {
    sortiment();
    const [kept, made, refused] = planDataStore([
      { target: 'B01', after: { preis: 4.8 } },
      { target: 'B02', after: { artikel: 'Zopf', preis: 7.2 } },
      { target: 'B01x', after: { preis: 'plus 0.30' } },
    ], store, 'sortiment', noSecret, { kind: 'owner' });
    expect(kept).toMatchObject({ key: 'B01', title: 'Apéro-Brot' });
    // A row the run would create has no name yet: only one it already holds is named.
    expect(made).not.toHaveProperty('title');
    expect(refused).not.toHaveProperty('title');
  });

  it('names a row by its first text column also where that holds an e-mail address, the same value its before-image shows', () => {
    store.createCollection({
      name: 'kunden', scope, uniqueKey: ['nr'],
      columns: [{ name: 'nr', type: 'string' }, { name: 'email', type: 'string' }, { name: 'name', type: 'string' }],
    }, { kind: 'owner' });
    store.insertRecords({ collection: 'kunden', records: [{ nr: 'K1', email: 'anna@example.com', name: 'Anna' }], stamp: TEST_STAMP }, { kind: 'owner' });
    const [t] = planDataStore([{ target: 'K1', after: { name: 'Anna B.' } }], store, 'kunden', noSecret, { kind: 'owner' });
    expect(t).toMatchObject({ title: 'anna@example.com', before: { absent: false, value: { email: 'anna@example.com' } } });
  });

  it('keeps a refused row as it stands, with the field and the value the plan could not write', () => {
    sortiment();
    // One plan names a target once: each refusal is its own plan.
    const [bad] = planDataStore([{ target: 'B01', after: { preis: 'plus 0.30' } }], store, 'sortiment', noSecret, { kind: 'owner' });
    const [unknown] = planDataStore([{ target: 'B01', after: { rabatt: 5 } }], store, 'sortiment', noSecret, { kind: 'owner' });
    expect(bad).toEqual({
      key: 'B01', invalid: 'bad_value', title: 'Apéro-Brot',
      before: { absent: false, value: { sku: 'B01', artikel: 'Apéro-Brot', preis: 4.5 } },
      rejected: { field: 'preis', value: 'plus 0.30' },
    });
    expect(unknown).toMatchObject({ invalid: 'unknown_column', rejected: { field: 'rabatt', value: 5 } });
  });

  it('keeps only the field of a refused value that holds a secret, and a harmless one whole', () => {
    sortiment();
    const flagged = (text: string): string | null => (text.includes('ghp_') ? 'github_token' : null);
    const [secret] = planDataStore([{ target: 'B01', after: { preis: 'ghp_0123456789abcdef' } }], store, 'sortiment', flagged, { kind: 'owner' });
    const [harmless] = planDataStore([{ target: 'B01', after: { preis: 'plus 0.30' } }], store, 'sortiment', flagged, { kind: 'owner' });
    expect(secret).toMatchObject({ invalid: 'bad_value', rejected: { field: 'preis' } });
    expect((secret as { rejected: object }).rejected).not.toHaveProperty('value');
    expect(harmless).toMatchObject({ rejected: { field: 'preis', value: 'plus 0.30' } });
  });

  it('keeps no field where the refusal has none: an after-state that is not an object', () => {
    sortiment();
    const [notObject] = planDataStore([{ target: 'B01', after: 'plus 0.30' }], store, 'sortiment', noSecret, { kind: 'owner' });
    expect(notObject).toMatchObject({ invalid: 'bad_value' });
    expect(notObject).not.toHaveProperty('rejected');
  });

  it('refuses a missing collection and a subject-keyed one', () => {
    store.createCollection({
      name: 'people', scope, uniqueKey: ['who'],
      columns: [{ name: 'who', type: 'subject', subjectKind: 'person' }],
    }, { kind: 'owner' });
    expect(() => planDataStore([{ target: 'a', after: {} }], store, 'nope', noSecret, { kind: 'owner' })).toThrow('does not exist');
    expect(() => planDataStore([{ target: 'a', after: {} }], store, 'people', noSecret, { kind: 'owner' })).toThrow('subject column');
  });
});

describe('BulkLedger', () => {
  let engineDb: EngineDb;
  let ledger: BulkLedger;
  beforeEach(() => { engineDb = new EngineDb(join(dir, 'engine.db'), 'key-one'); ledger = new BulkLedger(engineDb, null); });
  afterEach(() => { engineDb.close(); });

  const record = (targets: PlannedTarget[]): string =>
    ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, ownerWatching: true, targetSystem: 'workspace', scope: 'workspace', targets }).id;
  const one = (key: string, after = 'x'): PlannedTarget[] => [{ key, before: { absent: true }, after }];
  const hashOf = (id: string): string =>
    (engineDb.getDb().prepare('SELECT rule_hash FROM bulk_runs WHERE id = ?').get(id) as { rule_hash: string }).rule_hash;

  it('prunes only previews: an older run in another phase survives', () => {
    engineDb.getDb().prepare(
      "INSERT INTO bulk_runs (id, created_at, rule_hash, target_system, undo, phase) VALUES ('approved-1', '2000-01-01 00:00:00', 'h', 'workspace', 'restorable', 'approved')",
    ).run();
    for (let i = 0; i < BULK_MAX_PREVIEWED_RUNS + 2; i++) record(one(`p${String(i)}`));
    expect(ledger.getStatus('approved-1')?.phase).toBe('approved');
  });

  /** An applied source run, the cap filled with previews, and one more held in flight: eleven. */
  function overTheCap(): { src: string; previews: string[]; extra: string; count: () => number } {
    const src = record(one('u1'));
    ledger.approve(src, { checksum: ledger.computeChecksum(src)! });
    ledger.setPhase(src, ['approved'], 'writing');
    expect(ledger.claimTarget(src, 0)).toBe(true);
    ledger.recordApplied({ id: src, kind: 'apply', sourceRunId: null }, 0, 'ok');
    ledger.finish({ id: src, kind: 'apply', sourceRunId: null });
    const previews = Array.from({ length: BULK_MAX_PREVIEWED_RUNS }, (_, i) => record(one(`p${String(i)}`)));
    // One over the cap, as a plan in flight leaves it: held out of the set while the next is planned.
    engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'approved' WHERE id = ?").run(previews[0]);
    const extra = record(one('extra'));
    engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'previewed' WHERE id = ?").run(previews[0]);
    const count = (): number => (engineDb.getDb().prepare("SELECT COUNT(*) AS n FROM bulk_runs WHERE phase = 'previewed' AND kind = 'apply'").get() as { n: number }).n;
    expect(count()).toBe(BULK_MAX_PREVIEWED_RUNS + 1);
    return { src, previews, extra, count };
  }

  it('an undo the owner plans in the web UI keeps the newest previews up to the cap, as the owner\'s chat does', () => {
    const { src, previews, extra, count } = overTheCap();
    const out = ledger.planUndo(src, { ownerWatching: true });
    if (!out.ok) throw new Error(out.reason);
    expect(count()).toBe(BULK_MAX_PREVIEWED_RUNS);
    expect(ledger.getStatus(previews[0]!)).toBeNull();
    // The undo names the plan its planning dropped, for the owner's page.
    expect(out.dropped.map((d) => d.id)).toEqual([previews[0]]);
    expect(ledger.getStatus(extra)?.phase).toBe('previewed');
  });

  it('an undo planned with a token drops only runs already given up, and no preview', () => {
    const { src, previews, count } = overTheCap();
    expect(ledger.discardRun(previews[1]!)).toBe(true);
    const out = ledger.planUndo(src);
    if (!out.ok) throw new Error(out.reason);
    expect(ledger.getStatus(previews[1]!), 'the discarded run went').toBeNull();
    expect(out.dropped, 'a run the owner threw away goes unnamed: it was already gone for them').toEqual([]);
    expect(ledger.getStatus(previews[0]!)?.phase, 'the oldest preview stays').toBe('previewed');
    expect(count()).toBe(BULK_MAX_PREVIEWED_RUNS);
  });

  it('an undo planned with a token names a run another start replaced, which it drops', () => {
    const { src, previews, count } = overTheCap();
    engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ?").run(BULK_HALT_REASONS.superseded, previews[1]);
    const out = ledger.planUndo(src);
    if (!out.ok) throw new Error(out.reason);
    expect(ledger.getStatus(previews[1]!)).toBeNull();
    expect(out.dropped.map((d) => [d.id, d.replaced])).toEqual([[previews[1], true]]);
    expect(count()).toBe(BULK_MAX_PREVIEWED_RUNS);
  });

  it('an undo planned with a token, with nothing given up, drops no preview and leaves them over the cap', () => {
    const { src, previews, count } = overTheCap();
    const out = ledger.planUndo(src);
    if (!out.ok) throw new Error(out.reason);
    expect(count()).toBe(BULK_MAX_PREVIEWED_RUNS + 1);
    expect(out.dropped).toEqual([]);
    expect(ledger.getStatus(previews[0]!)?.phase).toBe('previewed');
  });

  it('never prunes an undo preview — the model\'s plans cannot drop the undo the owner is about to approve', () => {
    const applied = (key: string): string => {
      const id = record(one(key));
      ledger.approve(id, { checksum: ledger.computeChecksum(id)! });
      ledger.setPhase(id, ['approved'], 'writing');
      expect(ledger.claimTarget(id, 0)).toBe(true);
      ledger.recordApplied({ id, kind: 'apply', sourceRunId: null }, 0, 'ok');
      ledger.finish({ id, kind: 'apply', sourceRunId: null });
      return id;
    };
    const planUndo = (src: string): string => {
      const out = ledger.planUndo(src, { ownerWatching: true });
      if (!out.ok) throw new Error(out.reason);
      return out.status.id;
    };
    const firstUndo = planUndo(applied('s1'));
    const secondSource = applied('s2');
    // Enough plans to fill the cap twice over, then a second undo on top: the first
    // undo is now the oldest preview of all, which is what a kind-blind prune drops.
    for (let i = 0; i < 2 * BULK_MAX_PREVIEWED_RUNS; i++) record(one(`m${String(i)}`));
    const secondUndo = planUndo(secondSource);
    expect([ledger.getStatus(firstUndo)?.phase, ledger.getStatus(secondUndo)?.phase]).toEqual(['previewed', 'previewed']);
    const applyPreviews = engineDb.getDb().prepare(
      "SELECT COUNT(*) AS n FROM bulk_runs WHERE phase = 'previewed' AND kind = 'apply'",
    ).get() as { n: number };
    expect(applyPreviews.n).toBe(BULK_MAX_PREVIEWED_RUNS);
  });

  it('keeps only the newest unapproved previews, newest first', () => {
    const ids = Array.from({ length: BULK_MAX_PREVIEWED_RUNS + 2 }, (_, i) => record(one(`k${String(i)}`)));
    const listed = ledger.listRuns(50).map((r) => r.id);
    expect(listed).toEqual(ids.slice(-BULK_MAX_PREVIEWED_RUNS).reverse());
    expect(ledger.listRuns(3)).toHaveLength(3);
    const orphans = engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id NOT IN (SELECT id FROM bulk_runs)').get() as { n: number };
    expect(orphans.n).toBe(0);
  });

  it('pages the preview', () => {
    const id = record(Array.from({ length: 240 }, (_, i) => ({ key: `k${String(i).padStart(3, '0')}`, before: { absent: true }, after: 'x' })));
    const first = ledger.getPreview(id, { limit: 200 });
    const rest = ledger.getPreview(id, { offset: 200, limit: 200 });
    expect(first).toHaveLength(200);
    expect(rest.map((t) => t.seq)).toEqual(Array.from({ length: 40 }, (_, i) => 200 + i));
  });

  it('hashes the rule under the engine key: stable for one rule, not a plain digest', () => {
    const a = hashOf(record(one('alice@example.test')));
    const b = hashOf(record(one('alice@example.test')));
    expect(a).toBe(b);
    // Stable across a reopen with the same vault key — a key drawn fresh per handle would
    // pass the same-handle check above and fail here.
    engineDb.close();
    engineDb = new EngineDb(join(dir, 'engine.db'), 'key-one');
    ledger = new BulkLedger(engineDb, null);
    expect(hashOf(record(one('alice@example.test')))).toBe(a);
    const plain = createHash('sha256');
    for (const p of ['workspace', 'workspace', 'alice@example.test', '"x"']) plain.update(`${String(Buffer.byteLength(p))}:`).update(p);
    expect(a).not.toBe(plain.digest('hex'));

    // Not the AES key reused: the MAC runs under its own HKDF subkey.
    const aesKey = Buffer.from(hkdfSync('sha256', 'key-one', 'lynox-engine', 'lynox-engine-encryption', 32));
    const underAes = createHmac('sha256', aesKey);
    for (const p of ['workspace', 'workspace', 'alice@example.test', '"x"']) underAes.update(`${String(Buffer.byteLength(p))}:`).update(p);
    expect(a).not.toBe(underAes.digest('hex'));

    const other = new EngineDb(join(dir, 'engine2.db'), 'key-two');
    try {
      const c = new BulkLedger(other, null).recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'workspace', targets: one('alice@example.test') });
      const hc = (other.getDb().prepare('SELECT rule_hash FROM bulk_runs WHERE id = ?').get(c.id) as { rule_hash: string }).rule_hash;
      expect(hc).not.toBe(a);
    } finally {
      other.close();
    }
  });
});
