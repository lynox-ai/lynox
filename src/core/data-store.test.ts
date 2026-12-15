import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { DataStore } from './data-store.js';
import type { SubjectColumnBridge } from './subject-store.js';
import { SubjectStore, makeSubjectColumnBridge } from './subject-store.js';
import { EngineDb } from './engine-db.js';
import { channels } from './observability.js';
import type { MemoryScopeRef } from '../types/index.js';
import type { CollectionShape } from './crm-schema.js';
import { CRM_COLLECTIONS, createParamsOf } from './crm-schema.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';

const scope: MemoryScopeRef = { type: 'context', id: 'test-proj' };

/**
 * Every temp directory this file has created, so one hook can remove all of them.
 *
 * ⛔ WHY A REGISTRY AND NOT A SECOND `rmSync` AT EACH CALL SITE. `makeTmpDb`
 * returns a path INSIDE a fresh directory, and the teardown removed the FILE
 * (`rmSync(dbPath)`) — so the directory stayed, empty, once per test. Measured
 * 2026-10-06: 5400 empty `ds-test-*` directories in the shared `/tmp`, and a run
 * of this file alone adds 121. The second call site (the real-bridge case further
 * down) had no cleanup at all, which is where the 45 non-empty ones came from —
 * an `EngineDb` left open keeps its `-wal` and `-shm` beside the `.db`, 20 MB of
 * it.
 *
 * A registry answers the question that decides the shape — *would a fourth call
 * site written by someone who does not know about this fall in anyway?* — with
 * **no**: anything that goes through `makeTmpDb` is removed, having never heard
 * of the hook.
 *
 * ⚠ This is the FILE-LOCAL half. The cross-file half already exists:
 * `scripts/vitest-global-setup.ts` redirects `TMPDIR` to a per-run root and
 * removes it, so nothing here leaks into the shared `/tmp` any more. What this
 * change fixes is the number that root's teardown PRINTS — the comment there says
 * it is "meant to go DOWN as fixtures are fixed at the source", and this is that
 * source.
 */
const tmpDirs: string[] = [];

function makeTmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ds-test-'));
  tmpDirs.push(dir);
  return join(dir, 'test.db');
}

/**
 * Remove every directory `makeTmpDb` handed out, and forget them.
 *
 * `recursive` is load-bearing, not defensive: a directory that still holds
 * `test.db-wal` and `test.db-shm` is the normal state when a database was not
 * closed, and a non-recursive remove would leave exactly those behind. Measured —
 * 28 of the 45 leaked non-empty directories were that shape.
 *
 * Exported-shaped (a plain function the tests can call) rather than inlined in the
 * hook, because a teardown runs after the last test and no test can observe it.
 * As a function it can be witnessed, which is the difference between a cleanup
 * that is claimed and one that is tested.
 */
function removeTmpDirs(): void {
  // Splice rather than iterate-then-clear: the list must be empty afterwards even
  // if one `rmSync` throws, or a later run would try to remove it a second time.
  for (const dir of tmpDirs.splice(0, tmpDirs.length)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

// A findOrCreate-shaped bridge stub for the `subject`-column tests: `resolve`
// dedups by (kind, lowercased name), mints a stable id per identity, and records
// every call so tests can assert the kind was threaded through. `find` is the
// get-ONLY twin (no create), and `name` reverses id → the original name — the
// R1.5 query round-trip — all without touching engine.db.
function makeStubBridge(): { bridge: SubjectColumnBridge; calls: Array<{ name: string; kind: string }> } {
  const idByKey = new Map<string, string>();
  const nameById = new Map<string, string>();
  const sharedByKey = new Map<string, string[]>();
  const calls: Array<{ name: string; kind: string }> = [];
  let counter = 0;
  const keyOf = (name: string, kind: string): string => `${kind}::${name.toLowerCase()}`;
  const bridge: SubjectColumnBridge = {
    resolve(name, kind) {
      calls.push({ name, kind });
      const key = keyOf(name, kind);
      let id = idByKey.get(key);
      if (id === undefined) { counter += 1; id = `subj-${String(counter)}`; idByKey.set(key, id); nameById.set(id, name); }
      return id;
    },
    findAll(name, kind) {
      const shared = sharedByKey.get(keyOf(name, kind));
      if (shared) return shared;                       // a name several subjects carry
      const id = idByKey.get(keyOf(name, kind));
      return id === undefined ? [] : [id];
    },
    name(id) { return nameById.get(id) ?? null; },
  };
  /** Make `name` resolve to SEVERAL subjects, the way a shared alias does. */
  const shareName = (name: string, kind: string, ids: string[]): void => {
    sharedByKey.set(keyOf(name, kind), ids);
  };
  return { bridge, calls, shareName };
}

describe('DataStore', () => {
  let ds: DataStore;
  let dbPath: string;

  beforeEach(() => {
    dbPath = makeTmpDb();
    ds = new DataStore(dbPath);
  });

  afterEach(() => {
    // `close()` first, then the directory: an open handle keeps the `-wal` alive,
    // and `removeTmpDirs` takes the whole directory rather than the single file
    // `dbPath` names — which is what left 5400 empty directories behind.
    try { ds.close(); } catch { /* a test may have closed it already */ }
    removeTmpDirs();
  });

  /**
   * The directory the real-bridge case further down opens as its SECOND database,
   * recorded so the case after it can assert the hook removed it. A `let` across two
   * tests rather than an assertion inside one, because a teardown is what is being
   * witnessed and no test can observe its own.
   */
  let secondDirOfRealBridgeCase: string | null = null;

  // === Temp hygiene ===
  //
  // ⛔ The teardown used to remove the FILE `makeTmpDb` names, never the directory
  // it sits in, so every test left one empty directory behind: 121 per run of this
  // file, 5400 in the shared `/tmp` when it was measured. The registry fixes it at
  // the source; these cases are what makes that a mechanism rather than a claim.
  //
  // ⚠ The end-to-end number — `test temp root (removed): N entries left behind`,
  // printed by `scripts/vitest-global-setup.ts` — is deliberately NOT asserted
  // here: it is produced in a teardown no test can observe. It is a measurement for
  // the PR body; this is the test. Measured for this file: 121 before, **0** after.
  //
  // ⚠ And 0 rather than the 1 I predicted. The redirect's own comment warns that
  // the count includes Node's `node-compile-cache`, so I wrote down 1 as the honest
  // floor — for a single-file run it does not appear. The number is a floor that
  // depends on what else the run writes, not a constant, which is the second reason
  // it is not an assertion.

  describe('temp directories', () => {
    // ⚠ These cases call `removeTmpDirs()` in the middle of a test, which also removes
    // the directory `beforeEach` created for the live `ds` — the registry is per FILE,
    // not per test. Harmless because none of them touches `ds` afterwards, and on this
    // platform an open handle survives its directory; the hook then closes it. Named
    // rather than left to be discovered: a case added here that DOES use `ds` after
    // the cleanup would be reading a database whose directory is gone.
    it('⛔ removes the DIRECTORY, not just the database file', () => {
      const path = makeTmpDb();
      const dir = dirname(path);
      expect(existsSync(dir)).toBe(true);

      removeTmpDirs();

      // The old teardown left this directory in place, empty. Reverting the cleanup
      // to `rmSync(path)` makes exactly this assertion fail.
      expect(existsSync(dir)).toBe(false);
    });

    it('⛔ removes a NON-EMPTY directory — the state an unclosed database leaves', () => {
      // 28 of the 45 non-empty leaked directories had this shape: a `.db` plus a
      // `-wal` and a `-shm` that outlived an open handle. A non-recursive remove
      // would leave them, and the recursive flag would be untested.
      const path = makeTmpDb();
      const dir = dirname(path);
      writeFileSync(path, 'x');
      writeFileSync(`${path}-wal`, 'x');
      writeFileSync(`${path}-shm`, 'x');

      removeTmpDirs();

      expect(existsSync(dir)).toBe(false);
    });

    it('removes EVERY registered directory, not only the last', () => {
      // Two in one test is the real shape — the real-bridge case below opens a
      // second database — and a cleanup that only took the most recent would pass
      // both cases above.
      const dirs = [dirname(makeTmpDb()), dirname(makeTmpDb()), dirname(makeTmpDb())];
      expect(dirs.filter(existsSync)).toHaveLength(3);

      removeTmpDirs();

      expect(dirs.filter(existsSync)).toEqual([]);
    });

    it('tolerates a directory that is already gone', () => {
      // A state the surrounding code produces: a test that cleaned up after itself,
      // then the hook runs anyway. ⚠ This case does NOT witness that the registry is
      // emptied — `force: true` makes a repeat removal a no-op, so iterating without
      // clearing behaves identically here. That mutant survives, and it is equivalent
      // rather than uncovered; the `splice` stays because an unbounded list in a file
      // this size is waste, not because a test proves it. (No test count here on
      // purpose — this comment already said „124-test file" one commit after the file
      // had 127.)
      const dir = dirname(makeTmpDb());
      rmSync(dir, { recursive: true, force: true });

      expect(() => { removeTmpDirs(); }).not.toThrow();
      expect(() => { removeTmpDirs(); }).not.toThrow();
    });

    // ── The HOOK, not the function ──────────────────────────────────────────────
    //
    // ⛔ Every case above calls `removeTmpDirs()` itself, so they pass whether or not
    // `afterEach` does. Measured: deleting the call from the hook left all four green.
    // That is the same shape that cost two rounds yesterday — the function witnessed,
    // the WIRING not — so the pair below observes the hook instead of the helper: the
    // first test deliberately leaves a directory, the second asserts it is gone. Only
    // the hook can have removed it.
    //
    // Order matters and vitest gives it: tests in a file run sequentially unless
    // marked `concurrent`.
    let leftByPreviousTest: string | null = null;

    it('leaves a directory behind on purpose, for the next case to check', () => {
      leftByPreviousTest = dirname(makeTmpDb());
      expect(existsSync(leftByPreviousTest)).toBe(true);
    });

    it('⛔ the HOOK removed what the previous case left', () => {
      expect(leftByPreviousTest, 'the previous case did not run').not.toBeNull();
      expect(existsSync(leftByPreviousTest!)).toBe(false);
    });
  });

  // === Collection Creation ===

  describe('createCollection', () => {
    it('creates a collection with typed columns', () => {
      const info = ds.createCollection({
        name: 'kpis',
        scope,
        columns: [
          { name: 'campaign', type: 'string' },
          { name: 'clicks', type: 'number' },
          { name: 'date', type: 'date' },
        ],
      }, { kind: 'owner' });

      expect(info.name).toBe('kpis');
      expect(info.scopeType).toBe('context');
      expect(info.scopeId).toBe('test-proj');
      expect(info.columns).toHaveLength(3);
      expect(info.recordCount).toBe(0);
      expect(info.uniqueKey).toBeNull();
    });

    it('creates collection with unique key', () => {
      const info = ds.createCollection({
        name: 'daily_stats',
        scope,
        columns: [
          { name: 'campaign', type: 'string' },
          { name: 'date', type: 'date' },
          { name: 'clicks', type: 'number' },
        ],
        uniqueKey: ['campaign', 'date'],
      }, { kind: 'owner' });

      expect(info.uniqueKey).toEqual(['campaign', 'date']);
    });

    it('rejects invalid collection names', () => {
      expect(() => ds.createCollection({
        name: 'Invalid',
        scope,
        columns: [{ name: 'x', type: 'string' }],
      }, { kind: 'owner' })).toThrow('is not valid');
    });

    it('rejects reserved names', () => {
      expect(() => ds.createCollection({
        name: 'meta',
        scope,
        columns: [{ name: 'x', type: 'string' }],
      }, { kind: 'owner' })).toThrow('reserved');
    });

    it('rejects duplicate collection names', () => {
      ds.createCollection({ name: 'test', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      expect(() => ds.createCollection({
        name: 'test',
        scope,
        columns: [{ name: 'y', type: 'string' }],
      }, { kind: 'owner' })).toThrow('already exists');
    });

    it('rejects empty columns', () => {
      expect(() => ds.createCollection({
        name: 'empty',
        scope,
        columns: [],
      }, { kind: 'owner' })).toThrow('At least one column');
    });

    it('rejects invalid column names', () => {
      expect(() => ds.createCollection({
        name: 'test',
        scope,
        columns: [{ name: 'Invalid-Name', type: 'string' }],
      }, { kind: 'owner' })).toThrow('is not valid');
    });

    it('rejects reserved column names', () => {
      expect(() => ds.createCollection({
        name: 'test',
        scope,
        columns: [{ name: '_id', type: 'number' }],
      }, { kind: 'owner' })).toThrow(); // _id rejected by name regex (underscore prefix) or reserved check
    });

    it('rejects duplicate column names', () => {
      expect(() => ds.createCollection({
        name: 'test',
        scope,
        columns: [
          { name: 'x', type: 'string' },
          { name: 'x', type: 'number' },
        ],
      }, { kind: 'owner' })).toThrow('Duplicate column name');
    });

    it('rejects invalid column types', () => {
      expect(() => ds.createCollection({
        name: 'test',
        scope,
        columns: [{ name: 'x', type: 'invalid' as never }],
      }, { kind: 'owner' })).toThrow('is not supported');
    });

    it('rejects unique key referencing non-existent column', () => {
      expect(() => ds.createCollection({
        name: 'test',
        scope,
        columns: [{ name: 'x', type: 'string' }],
        uniqueKey: ['y'],
      }, { kind: 'owner' })).toThrow('not defined in the table');
    });

    it('supports all column types', () => {
      const info = ds.createCollection({
        name: 'all_types',
        scope,
        columns: [
          { name: 'str', type: 'string' },
          { name: 'num', type: 'number' },
          { name: 'dt', type: 'date' },
          { name: 'flag', type: 'boolean' },
          { name: 'data', type: 'json' },
        ],
      }, { kind: 'owner' });
      expect(info.columns).toHaveLength(5);
    });

    it('supports unique column constraint', () => {
      ds.createCollection({
        name: 'unique_col',
        scope,
        columns: [{ name: 'email', type: 'string', unique: true }],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'unique_col', records: [{ email: 'a@b.com' }], stamp: TEST_STAMP }, { kind: 'owner' });
      const result = ds.insertRecords({ collection: 'unique_col', records: [{ email: 'a@b.com' }], stamp: TEST_STAMP }, { kind: 'owner' });
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  // === Insert Records ===

  describe('insertRecords', () => {
    beforeEach(() => {
      ds.createCollection({
        name: 'ads',
        scope,
        columns: [
          { name: 'campaign', type: 'string' },
          { name: 'clicks', type: 'number' },
          { name: 'active', type: 'boolean' },
        ],
      }, { kind: 'owner' });
    });

    it('inserts records and updates count', () => {
      const result = ds.insertRecords({
        collection: 'ads',
        records: [
          { campaign: 'Brand', clicks: 100, active: true },
          { campaign: 'Search', clicks: 200, active: false },
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      expect(result.inserted).toBe(2);
      expect(result.updated).toBe(0);
      expect(result.errors).toHaveLength(0);

      const info = ds.getCollectionInfo('ads', { kind: 'owner' });
      expect(info?.recordCount).toBe(2);
    });

    it('counts upserts correctly when records carry unknown fields (no negative/under-count)', () => {
      ds.createCollection({
        name: 'up',
        scope,
        columns: [
          { name: 'email', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        uniqueKey: ['email'], // enables ON CONFLICT DO UPDATE (upsert)
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'up', records: [{ email: 'a@b.com', name: 'A' }], stamp: TEST_STAMP }, { kind: 'owner' });
      // Update the existing row + insert a new one; BOTH carry an unknown field,
      // which pushes a NON-fatal "unknown field ignored" warning into `errors`.
      const result = ds.insertRecords({
        collection: 'up',
        records: [
          { email: 'a@b.com', name: 'A2', bogus: 1 }, // update
          { email: 'c@d.com', name: 'C', bogus: 2 },  // insert
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.inserted).toBe(1);
      // Pre-fix `updated` used `records.length - errors.length`, so the two
      // warnings were counted as failures and `updated` went NEGATIVE (-1).
      expect(result.updated).toBe(1);
    });

    it('handles empty records', () => {
      const result = ds.insertRecords({ collection: 'ads', records: [], stamp: TEST_STAMP }, { kind: 'owner' });
      expect(result.inserted).toBe(0);
    });

    it('rejects non-existent collection', () => {
      expect(() => ds.insertRecords({
        collection: 'nonexistent',
        records: [{ x: 1 }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' })).toThrow('not found');
    });

    it('rejects batch exceeding limit', () => {
      const records = Array.from({ length: 1001 }, (_, i) => ({ campaign: `c${i}`, clicks: i, active: true }));
      expect(() => ds.insertRecords({ collection: 'ads', records, stamp: TEST_STAMP }, { kind: 'owner' })).toThrow('Maximum 1000');
    });

    it('coerces number values', () => {
      const result = ds.insertRecords({
        collection: 'ads',
        records: [{ campaign: 'Test', clicks: '42', active: true }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.inserted).toBe(1);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'ads' });
      expect(rows[0]!['clicks']).toBe(42);
    });

    it('coerces boolean values', () => {
      const result = ds.insertRecords({
        collection: 'ads',
        records: [{ campaign: 'Test', clicks: 0, active: 'true' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.inserted).toBe(1);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'ads' });
      expect(rows[0]!['active']).toBe(1);
    });

    it('warns about unknown fields', () => {
      const result = ds.insertRecords({
        collection: 'ads',
        records: [{ campaign: 'Test', clicks: 1, active: true, unknown_field: 'x' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.inserted).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('unknown field');
    });

    it('handles null values', () => {
      const result = ds.insertRecords({
        collection: 'ads',
        records: [{ campaign: 'Test' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.inserted).toBe(1);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'ads' });
      expect(rows[0]!['clicks']).toBeNull();
    });

    it('reports coercion errors per record', () => {
      const result = ds.insertRecords({
        collection: 'ads',
        records: [
          { campaign: 'Good', clicks: 10, active: true },
          { campaign: 'Bad', clicks: 'notanumber', active: true },
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      // The 'notanumber' will coerce to NaN for REAL type — but Number('notanumber') = NaN which fails
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  // === Upsert ===

  describe('upsert', () => {
    beforeEach(() => {
      ds.createCollection({
        name: 'metrics',
        scope,
        columns: [
          { name: 'date', type: 'date' },
          { name: 'campaign', type: 'string' },
          { name: 'spend', type: 'number' },
        ],
        uniqueKey: ['date', 'campaign'],
      }, { kind: 'owner' });
    });

    it('inserts new records', () => {
      const result = ds.insertRecords({
        collection: 'metrics',
        records: [{ date: '2026-01-01', campaign: 'Brand', spend: 100 }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.inserted).toBe(1);
      expect(result.updated).toBe(0);
    });

    it('updates existing records on conflict', () => {
      ds.insertRecords({
        collection: 'metrics',
        records: [{ date: '2026-01-01', campaign: 'Brand', spend: 100 }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const result = ds.insertRecords({
        collection: 'metrics',
        records: [{ date: '2026-01-01', campaign: 'Brand', spend: 150 }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      expect(result.updated).toBe(1);
      expect(result.inserted).toBe(0);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'metrics' });
      expect(rows).toHaveLength(1);
      expect(rows[0]!['spend']).toBe(150);
    });
  });

  // === Query ===

  describe('queryRecords', () => {
    beforeEach(() => {
      ds.createCollection({
        name: 'orders',
        scope,
        columns: [
          { name: 'customer', type: 'string' },
          { name: 'amount', type: 'number' },
          { name: 'status', type: 'string' },
          { name: 'region', type: 'string' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'orders',
        records: [
          { customer: 'Alice', amount: 100, status: 'paid', region: 'EU' },
          { customer: 'Bob', amount: 200, status: 'pending', region: 'US' },
          { customer: 'Charlie', amount: 50, status: 'paid', region: 'EU' },
          { customer: 'Diana', amount: 300, status: 'paid', region: 'US' },
          { customer: 'Eve', amount: 75, status: 'pending', region: 'EU' },
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
    });

    it('returns all records by default', () => {
      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'orders' });
      expect(total).toBe(5);
      expect(rows).toHaveLength(5);
    });

    it('filters by equality', () => {
      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { status: 'paid' },
      });
      expect(total).toBe(3);
      expect(rows).toHaveLength(3);
    });

    it('filters with $gt', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { amount: { $gt: 100 } },
      });
      expect(rows).toHaveLength(2);
    });

    it('filters with $gte and $lte', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { amount: { $gte: 75, $lte: 200 } },
      });
      expect(rows).toHaveLength(3);
    });

    it('filters with $in', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { customer: { $in: ['Alice', 'Bob'] } },
      });
      expect(rows).toHaveLength(2);
    });

    it('filters with $nin', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { customer: { $nin: ['Alice', 'Bob'] } },
      });
      expect(rows).toHaveLength(3);
    });

    it('filters with $like', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { customer: { $like: '%li%' } },
      });
      expect(rows).toHaveLength(2); // Alice, Charlie
    });

    it('filters with $is_null', () => {
      ds.insertRecords({
        collection: 'orders',
        records: [{ customer: 'Frank', amount: 0, status: 'draft' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { region: { $is_null: true } },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!['customer']).toBe('Frank');
    });

    it('filters with $or', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { $or: [{ status: 'pending' }, { amount: { $gt: 200 } }] },
      });
      expect(rows).toHaveLength(3); // Bob, Diana, Eve
    });

    it('filters with $neq', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { status: { $neq: 'paid' } },
      });
      expect(rows).toHaveLength(2);
    });

    it('sorts ascending', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        sort: [{ field: 'amount', order: 'asc' }],
      });
      expect(rows[0]!['customer']).toBe('Charlie');
      expect(rows[4]!['customer']).toBe('Diana');
    });

    it('sorts descending', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        sort: [{ field: 'amount', order: 'desc' }],
      });
      expect(rows[0]!['customer']).toBe('Diana');
    });

    it('respects limit and offset', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        sort: [{ field: 'amount', order: 'asc' }],
        limit: 2,
        offset: 1,
      });
      expect(rows).toHaveLength(2);
      expect(rows[0]!['customer']).toBe('Eve');
    });

    it('caps limit at 500', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        limit: 1000,
      });
      expect(rows).toHaveLength(5); // all fit within 500
    });

    it('rejects unknown column in filter', () => {
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { nonexistent: 'x' },
      })).toThrow('No column named');
    });

    it('rejects unknown column in sort', () => {
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        sort: [{ field: 'nonexistent', order: 'asc' }],
      })).toThrow('no such column');
    });

    it('rejects unknown operator', () => {
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'orders',
        filter: { amount: { $badop: 5 } },
      })).toThrow('is not recognized');
    });

    it('rejects non-existent collection', () => {
      expect(() => ds.queryRecords({ reader: { kind: 'owner' }, collection: 'nope' })).toThrow('not found');
    });
  });

  // === Aggregation ===

  describe('aggregation', () => {
    beforeEach(() => {
      ds.createCollection({
        name: 'sales',
        scope,
        columns: [
          { name: 'region', type: 'string' },
          { name: 'product', type: 'string' },
          { name: 'revenue', type: 'number' },
          { name: 'quantity', type: 'number' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'sales',
        records: [
          { region: 'EU', product: 'A', revenue: 100, quantity: 10 },
          { region: 'EU', product: 'B', revenue: 200, quantity: 5 },
          { region: 'US', product: 'A', revenue: 150, quantity: 8 },
          { region: 'US', product: 'B', revenue: 300, quantity: 12 },
          { region: 'EU', product: 'A', revenue: 50, quantity: 3 },
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
    });

    it('aggregates with sum', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          groupBy: ['region'],
          metrics: [{ field: 'revenue', fn: 'sum', alias: 'total_revenue' }],
        },
      });
      expect(rows).toHaveLength(2);
      const eu = rows.find(r => r['region'] === 'EU') as Record<string, unknown>;
      const us = rows.find(r => r['region'] === 'US') as Record<string, unknown>;
      expect(eu['total_revenue']).toBe(350);
      expect(us['total_revenue']).toBe(450);
    });

    it('aggregates with a filter but NO groupBy without throwing (single-row result)', () => {
      // Pre-fix this threw `RangeError: Too many parameter values` — the
      // non-grouped branch built the paramless `SELECT 1 as cnt` yet still bound
      // the filter's WHERE params to it.
      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        filter: { region: 'EU' },
        aggregate: {
          metrics: [{ field: 'revenue', fn: 'sum', alias: 'total' }],
        },
      });
      expect(rows).toHaveLength(1);
      expect((rows[0] as Record<string, unknown>)['total']).toBe(350); // EU: 100+200+50
      expect(total).toBe(1);
    });

    it('aggregates with avg', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          groupBy: ['region'],
          metrics: [{ field: 'quantity', fn: 'avg', alias: 'avg_qty' }],
        },
      });
      const eu = rows.find(r => r['region'] === 'EU') as Record<string, unknown>;
      expect(eu['avg_qty']).toBe(6);
    });

    it('aggregates with count', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          groupBy: ['region'],
          metrics: [{ field: '*', fn: 'count', alias: 'cnt' }],
        },
      });
      const eu = rows.find(r => r['region'] === 'EU') as Record<string, unknown>;
      expect(eu['cnt']).toBe(3);
    });

    it('aggregates with count_distinct', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          groupBy: ['region'],
          metrics: [{ field: 'product', fn: 'count_distinct', alias: 'unique_products' }],
        },
      });
      const eu = rows.find(r => r['region'] === 'EU') as Record<string, unknown>;
      expect(eu['unique_products']).toBe(2);
    });

    it('aggregates with min and max', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          metrics: [
            { field: 'revenue', fn: 'min', alias: 'min_rev' },
            { field: 'revenue', fn: 'max', alias: 'max_rev' },
          ],
        },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!['min_rev']).toBe(50);
      expect(rows[0]!['max_rev']).toBe(300);
    });

    it('aggregates with filter', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        filter: { region: 'EU' },
        aggregate: {
          groupBy: ['product'],
          metrics: [{ field: 'revenue', fn: 'sum', alias: 'total' }],
        },
      });
      expect(rows).toHaveLength(2);
    });

    it('sorts aggregated results', () => {
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          groupBy: ['region'],
          metrics: [{ field: 'revenue', fn: 'sum', alias: 'total' }],
        },
        sort: [{ field: 'total', order: 'desc' }],
      });
      expect(rows[0]!['region']).toBe('US');
    });

    it('rejects unknown aggregation function', () => {
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          metrics: [{ field: 'revenue', fn: 'unknown' as never }],
        },
      })).toThrow('is not supported');
    });

    it('rejects an alias that tries to break out of the quoted identifier (SQL injection)', () => {
      // A `"`-bearing alias is interpolated into `... as "${alias}"`. Without
      // validation it would close the identifier and inject arbitrary SELECT
      // structure. The builder must reject it before it reaches SQLite.
      const injection = 'x") AS y, (SELECT 1';
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: {
          metrics: [{ field: 'revenue', fn: 'sum', alias: injection }],
        },
      })).toThrow('is not valid');

      // The collection is intact — the injection never mutated the DB / schema.
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: { metrics: [{ field: '*', fn: 'count', alias: 'n' }] },
      });
      expect(rows[0]!['n']).toBe(5);
    });

    it('rejects an alias with a bare double-quote', () => {
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: { metrics: [{ field: 'revenue', fn: 'sum', alias: 'a"b' }] },
      })).toThrow('is not valid');
    });

    it('rejects a count on a non-existent field (closes the count-field validation gap)', () => {
      // `count` with a non-`*` field is still interpolated raw into `COUNT("...")`.
      // The old guard skipped field validation for every `count`, letting an
      // unknown/injected field through; only `COUNT(*)` may skip a real column.
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sales',
        aggregate: { metrics: [{ field: 'no_such_col', fn: 'count' }] },
      })).toThrow('no such column');
    });
  });

  // === Export walk ===

  describe('listRecordsForExport', () => {
    const ROWS = 1200;
    beforeEach(() => {
      ds.createCollection({ name: 'walked', scope, columns: [{ name: 'k', type: 'number' }, { name: 'v', type: 'string' }], uniqueKey: ['k'] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'walked', records: Array.from({ length: 1000 }, (_, i) => ({ k: i, v: 'a' })), stamp: TEST_STAMP }, { kind: 'owner' });
      ds.insertRecords({ collection: 'walked', records: Array.from({ length: ROWS - 1000 }, (_, i) => ({ k: 1000 + i, v: 'a' })), stamp: TEST_STAMP }, { kind: 'owner' });
    });

    const walk = (between?: () => void): number[] => {
      const seen: number[] = [];
      let afterId: number | undefined;
      for (;;) {
        const page = ds.listRecordsForExport({ reader: { kind: 'owner' }, collection: 'walked', afterId, limit: 500 });
        seen.push(...page.map(r => r['k'] as number));
        if (page.length < 500) return seen;
        afterId = page[page.length - 1]!['_id'] as number;
        between?.();
      }
    };

    it('reaches every row past the 500 that queryRecords stops at', () => {
      expect(ds.queryRecords({ reader: { kind: 'owner' }, collection: 'walked', limit: 10_000 }).rows, 'precondition: the listing caps').toHaveLength(500);
      const seen = walk();
      expect(seen).toHaveLength(ROWS);
      expect(new Set(seen).size).toBe(ROWS);
    });

    it('neither repeats nor skips a row when rows are updated or deleted mid-walk', () => {
      // Rows the walk has already passed are DELETED after each page. A walk keyed on
      // an offset, in any order, then steps over as many unseen rows as were deleted
      // behind it; a walk keyed on the last `_id` does not move. Rows on both sides
      // of the cursor are also updated (an upsert keeps `_id`), which must not move
      // or repeat them either.
      let round = 0;
      const seen = walk(() => {
        round++;
        ds.deleteRecords({ collection: 'walked', filter: { k: { $in: [3 * round, 3 * round + 1] } } }, { kind: 'owner' });
        ds.insertRecords({ collection: 'walked', records: [{ k: 400 + round, v: 'b' }, { k: ROWS - 10 * round, v: 'b' }], stamp: TEST_STAMP }, { kind: 'owner' });
      });
      expect(round, 'precondition: the walk was written between pages').toBeGreaterThan(0);
      expect(ds.queryRecords({ reader: { kind: 'owner' }, collection: 'walked' }).total, 'precondition: the deletes landed').toBe(ROWS - 2 * round);
      expect(seen).toHaveLength(ROWS);
      expect(new Set(seen).size).toBe(ROWS);
    });

    it('clamps a page to RECORD_EXPORT_PAGE_MAX, and at least one row', () => {
      expect(ds.listRecordsForExport({ reader: { kind: 'owner' }, collection: 'walked', limit: 10_000 })).toHaveLength(500);
      expect(ds.listRecordsForExport({ reader: { kind: 'owner' }, collection: 'walked', limit: 0 })).toHaveLength(1);
    });

    it('throws for a collection that does not exist, rather than reading it as empty', () => {
      expect(() => ds.listRecordsForExport({ reader: { kind: 'owner' }, collection: 'nope', limit: 10 })).toThrow(/not found/);
    });
  });

  // === Collection Info & Listing ===

  describe('deleteRecordsReturningIds (660a-2)', () => {
    const seed = (): Array<{ _id: number; status: string }> => {
      ds.createCollection({ name: 'leads', scope, columns: [{ name: 'status', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'leads', records: [{ status: 'open' }, { status: 'lost' }, { status: 'lost' }, { status: 'open' }], stamp: TEST_STAMP }, { kind: 'owner' });
      return ds.queryRecords({ reader: { kind: 'owner' }, collection: 'leads' }).rows as Array<{ _id: number; status: string }>;
    };

    it('names exactly the records it removed, and the count matches', () => {
      const before = seed();
      const lost = before.filter(r => r.status === 'lost').map(r => r._id).sort((a, b) => a - b);
      const res = ds.deleteRecordsReturningIds({ collection: 'leads', filter: { status: 'lost' } }, { kind: 'owner' });
      expect([...res.ids].sort((a, b) => a - b)).toEqual(lost);
      expect(res.deleted).toBe(2);
      const left = (ds.queryRecords({ reader: { kind: 'owner' }, collection: 'leads' }).rows as Array<{ _id: number }>).map(r => r._id);
      expect(left.some(id => lost.includes(id))).toBe(false);
      expect(left).toHaveLength(2);
      expect(ds.getCollectionInfo('leads', { kind: 'owner' })?.recordCount).toBe(2);
    });

    it('names nothing and keeps the count when nothing matches', () => {
      seed();
      expect(ds.deleteRecordsReturningIds({ collection: 'leads', filter: { status: 'won' } }, { kind: 'owner' })).toEqual({ deleted: 0, ids: [] });
      expect(ds.getCollectionInfo('leads', { kind: 'owner' })?.recordCount).toBe(4);
    });

    it('deleteRecords still answers with the count alone', () => {
      seed();
      expect(ds.deleteRecords({ collection: 'leads', filter: { status: 'open' } }, { kind: 'owner' })).toBe(2);
      expect(ds.getCollectionInfo('leads', { kind: 'owner' })?.recordCount).toBe(2);
    });
  });

  describe('listCollections / getCollectionInfo', () => {
    it('lists all collections', () => {
      ds.createCollection({ name: 'a', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      ds.createCollection({ name: 'b', scope, columns: [{ name: 'y', type: 'number' }] }, { kind: 'owner' });

      const list = ds.listCollections({ kind: 'owner' });
      expect(list).toHaveLength(2);
    });

    it('returns null for non-existent collection', () => {
      expect(ds.getCollectionInfo('nope', { kind: 'owner' })).toBeNull();
    });

    it('returns correct info', () => {
      ds.createCollection({
        name: 'info_test',
        scope,
        columns: [{ name: 'val', type: 'number' }],
        uniqueKey: ['val'],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'info_test', records: [{ val: 1 }, { val: 2 }], stamp: TEST_STAMP }, { kind: 'owner' });

      const info = ds.getCollectionInfo('info_test', { kind: 'owner' });
      expect(info?.recordCount).toBe(2);
      expect(info?.uniqueKey).toEqual(['val']);
    });
  });

  // === Schema Evolution ===

  describe('alterCollection', () => {
    it('adds columns to existing collection', () => {
      ds.createCollection({ name: 'evolve', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });

      const info = ds.alterCollection({
        collection: 'evolve',
        addColumns: [{ name: 'y', type: 'number' }],
      }, { kind: 'owner' });
      expect(info.columns).toHaveLength(2);
    });

    it('new columns have null for existing rows', () => {
      ds.createCollection({ name: 'evolve2', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'evolve2', records: [{ x: 'hello' }], stamp: TEST_STAMP }, { kind: 'owner' });
      ds.alterCollection({ collection: 'evolve2', addColumns: [{ name: 'y', type: 'number' }] }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'evolve2' });
      expect(rows[0]!['y']).toBeNull();
    });

    it('rejects duplicate column names', () => {
      ds.createCollection({ name: 'evolve3', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      expect(() => ds.alterCollection({
        collection: 'evolve3',
        addColumns: [{ name: 'x', type: 'number' }],
      }, { kind: 'owner' })).toThrow('already exists');
    });

    it('rejects non-existent collection', () => {
      expect(() => ds.alterCollection({
        collection: 'nope',
        addColumns: [{ name: 'x', type: 'string' }],
      }, { kind: 'owner' })).toThrow('not found');
    });
  });

  // === Drop Collection ===

  describe('dropCollection', () => {
    it('drops existing collection', () => {
      ds.createCollection({ name: 'drop_me', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      expect(ds.dropCollection('drop_me', { kind: 'owner' })).toBe(true);
      expect(ds.getCollectionInfo('drop_me', { kind: 'owner' })).toBeNull();
      expect(ds.listCollections({ kind: 'owner' })).toHaveLength(0);
    });

    it('returns false for non-existent collection', () => {
      expect(ds.dropCollection('nope', { kind: 'owner' })).toBe(false);
    });

    it('allows re-creating after drop', () => {
      ds.createCollection({ name: 'recreate', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      ds.dropCollection('recreate', { kind: 'owner' });
      const info = ds.createCollection({ name: 'recreate', scope, columns: [{ name: 'y', type: 'number' }] }, { kind: 'owner' });
      expect(info.columns[0]!.name).toBe('y');
    });
  });

  describe('dropEmptyCrmOverlaps', () => {
    const contactsNow: CollectionShape = {
      name: 'contacts', scope: { type: 'global' as const, id: '' },
      columns: [{ name: 'name', type: 'string' as const }, { name: 'email', type: 'string' as const }],
      uniqueKey: ['email'],
    };
    const interactionsNow: CollectionShape = {
      name: 'interactions', scope: { type: 'global' as const, id: '' },
      columns: [{ name: 'summary', type: 'string' as const }],
    };

    it('drops empty CRM-shaped collections and reports their names', () => {
      ds.createCollection({ name: 'contacts', scope, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
      ds.createCollection({ name: 'deals', scope, columns: [{ name: 'amount', type: 'number' }] }, { kind: 'owner' });
      ds.createCollection({ name: 'sales_data', scope, columns: [{ name: 'q', type: 'string' }] }, { kind: 'owner' });

      const dropped = ds.dropEmptyCrmOverlaps([]);
      expect(dropped.sort()).toEqual(['contacts', 'deals']);
      expect(ds.getCollectionInfo('contacts', { kind: 'owner' })).toBeNull();
      expect(ds.getCollectionInfo('deals', { kind: 'owner' })).toBeNull();
      // Non-CRM-shaped name must survive even when empty.
      expect(ds.getCollectionInfo('sales_data', { kind: 'owner' })).not.toBeNull();
    });

    it('preserves a CRM-shaped collection with data — the user may rely on it', () => {
      ds.createCollection({ name: 'contacts', scope, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'contacts', records: [{ email: 'alice@example.com' }], stamp: TEST_STAMP }, { kind: 'owner' });
      ds.dropEmptyCrmOverlaps([]);
      expect(ds.getCollectionInfo('contacts', { kind: 'owner' })).not.toBeNull();
    });

    it('returns empty array when nothing matches', () => {
      ds.createCollection({ name: 'monthly_kpis', scope, columns: [{ name: 'revenue', type: 'number' }] }, { kind: 'owner' });
      expect(ds.dropEmptyCrmOverlaps([])).toEqual([]);
    });

    it('keeps an empty collection in exactly a current shape, with and without a unique key', () => {
      ds.createCollection(contactsNow, { kind: 'owner' });
      ds.createCollection(interactionsNow, { kind: 'owner' });
      expect(ds.dropEmptyCrmOverlaps([contactsNow, interactionsNow])).toEqual([]);
      expect(ds.getCollectionInfo('contacts', { kind: 'owner' })).not.toBeNull();
      expect(ds.getCollectionInfo('interactions', { kind: 'owner' })).not.toBeNull();
    });

    it('drops an empty collection that differs from the current shape in one part only', () => {
      const variants: Array<[string, CollectionShape]> = [
        ['an older unique key', { ...contactsNow, uniqueKey: ['name'] }],
        ['no unique key', { ...contactsNow, uniqueKey: undefined }],
        ['other columns', { ...contactsNow, columns: [...contactsNow.columns, { name: 'phone', type: 'string' as const }] }],
        ['another scope type', { ...contactsNow, scope: { type: 'context' as const, id: '' } }],
        ['another scope id', { ...contactsNow, scope: { type: 'global' as const, id: 'p1' } }],
      ];
      for (const [what, stale] of variants) {
        ds.createCollection(stale, { kind: 'owner' });
        expect(ds.dropEmptyCrmOverlaps([contactsNow]), what).toEqual(['contacts']);
        expect(ds.getCollectionInfo('contacts', { kind: 'owner' }), what).toBeNull();
      }
    });

    it('pins the DDL createCollection emits for the CRM\'s shapes — a change here does not reach kept empty tables', () => {
      // A kept empty CRM collection keeps the DDL it was created with. If this snapshot
      // has to change, existing empty CRM tables will NOT get the new DDL from the boot
      // drop any more (crm-schema.ts): ship a migration for them with the change. The source
      // columns are the exception: the boot adds any that are missing (`ensureSourceColumns`).
      for (const shape of CRM_COLLECTIONS) ds.createCollection(createParamsOf(shape), { kind: 'owner' });
      const ddl = (ds['db'] as Database.Database)
        .prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name IN ('ds_contacts','ds_deals','ds_interactions') ORDER BY name")
        .all();
      expect(ddl).toEqual([
        { name: 'ds_contacts', sql: 'CREATE TABLE "ds_contacts" (_id INTEGER PRIMARY KEY AUTOINCREMENT, _created_at TEXT NOT NULL, _updated_at TEXT NOT NULL, _source_grants TEXT, _source_run_id TEXT, _written_by TEXT, _written_untrusted TEXT, _written_at TEXT, "name" TEXT, "email" TEXT, "phone" TEXT, "company" TEXT, "type" TEXT, "source" TEXT, "channel_id" TEXT, "language" TEXT, "notes" TEXT, "tags" TEXT)' },
        { name: 'ds_contacts__writer_unknown', sql: 'CREATE TRIGGER "ds_contacts__writer_unknown" AFTER UPDATE ON "ds_contacts" FOR EACH ROW WHEN NEW."_written_at" IS OLD."_written_at" AND NEW."_written_at" IS NOT NULL BEGIN UPDATE "ds_contacts" SET "_written_at" = NULL WHERE "_id" = NEW."_id"; END' },
        { name: 'ds_deals', sql: 'CREATE TABLE "ds_deals" (_id INTEGER PRIMARY KEY AUTOINCREMENT, _created_at TEXT NOT NULL, _updated_at TEXT NOT NULL, _source_grants TEXT, _source_run_id TEXT, _written_by TEXT, _written_untrusted TEXT, _written_at TEXT, "title" TEXT, "contact_name" TEXT, "value" REAL, "currency" TEXT, "stage" TEXT, "next_action" TEXT, "due_date" TEXT)' },
        { name: 'ds_deals__writer_unknown', sql: 'CREATE TRIGGER "ds_deals__writer_unknown" AFTER UPDATE ON "ds_deals" FOR EACH ROW WHEN NEW."_written_at" IS OLD."_written_at" AND NEW."_written_at" IS NOT NULL BEGIN UPDATE "ds_deals" SET "_written_at" = NULL WHERE "_id" = NEW."_id"; END' },
        { name: 'ds_interactions', sql: 'CREATE TABLE "ds_interactions" (_id INTEGER PRIMARY KEY AUTOINCREMENT, _created_at TEXT NOT NULL, _updated_at TEXT NOT NULL, _source_grants TEXT, _source_run_id TEXT, _written_by TEXT, _written_untrusted TEXT, _written_at TEXT, "contact_name" TEXT, "type" TEXT, "channel" TEXT, "summary" TEXT, "date" TEXT)' },
        { name: 'ds_interactions__writer_unknown', sql: 'CREATE TRIGGER "ds_interactions__writer_unknown" AFTER UPDATE ON "ds_interactions" FOR EACH ROW WHEN NEW."_written_at" IS OLD."_written_at" AND NEW."_written_at" IS NOT NULL BEGIN UPDATE "ds_interactions" SET "_written_at" = NULL WHERE "_id" = NEW."_id"; END' },
        { name: 'idx_contacts_ukey', sql: 'CREATE UNIQUE INDEX "idx_contacts_ukey" ON "ds_contacts" ("email")' },
        { name: 'idx_deals_ukey', sql: 'CREATE UNIQUE INDEX "idx_deals_ukey" ON "ds_deals" ("title", "contact_name")' },
      ]);
    });

    it('drops an empty collection whose current shape belongs to another name', () => {
      ds.createCollection({ ...contactsNow, name: 'people' }, { kind: 'owner' });
      expect(ds.dropEmptyCrmOverlaps([contactsNow])).toEqual(['people']);
    });
  });

  // === JSON columns ===

  describe('json columns', () => {
    it('stores and retrieves JSON objects', () => {
      ds.createCollection({
        name: 'json_test',
        scope,
        columns: [
          { name: 'name', type: 'string' },
          { name: 'metadata', type: 'json' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'json_test',
        records: [{ name: 'test', metadata: { tags: ['a', 'b'], score: 42 } }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'json_test' });
      const parsed = JSON.parse(rows[0]!['metadata'] as string);
      expect(parsed.tags).toEqual(['a', 'b']);
      expect(parsed.score).toBe(42);
    });
  });

  // === $and filter ===

  describe('$and filter', () => {
    it('combines conditions with AND', () => {
      ds.createCollection({
        name: 'and_test',
        scope,
        columns: [
          { name: 'a', type: 'number' },
          { name: 'b', type: 'string' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'and_test',
        records: [
          { a: 1, b: 'x' },
          { a: 2, b: 'x' },
          { a: 1, b: 'y' },
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'and_test',
        filter: { $and: [{ a: 1 }, { b: 'x' }] },
      });
      expect(rows).toHaveLength(1);
    });
  });

  // === Disk size limit ===

  describe('disk size limit', () => {
    it('throws when database exceeds 500MB', () => {
      ds.createCollection({
        name: 'size_test',
        scope,
        columns: [{ name: 'val', type: 'string' }],
      }, { kind: 'owner' });

      // Mock PRAGMA to return large values that simulate >500MB
      // page_count * page_size > 500MB
      const origPrepare = ds['db'].prepare.bind(ds['db']);
      const origFn = ds['db'].prepare;
      ds['db'].prepare = function (sql: string) {
        if (sql === 'PRAGMA page_count') {
          return { get: () => ({ page_count: 200_000 }) } as never;
        }
        if (sql === 'PRAGMA page_size') {
          return { get: () => ({ page_size: 4096 }) } as never;
        }
        return origPrepare(sql);
      } as typeof origFn;

      expect(() => ds.insertRecords({
        collection: 'size_test',
        records: [{ val: 'test' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' })).toThrow(/DataStore disk size.*exceeds limit/);

      // Restore
      ds['db'].prepare = origFn;
    });
  });

  // === System columns in filter ===

  describe('system columns', () => {
    it('filters by _id', () => {
      ds.createCollection({ name: 'sys_test', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'sys_test', records: [{ x: 'a' }, { x: 'b' }], stamp: TEST_STAMP }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'sys_test',
        filter: { _id: 1 },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!['x']).toBe('a');
    });
  });

  // === subject columns (Record-on-spine R1) ===

  describe('subject columns', () => {
    it('resolves a name to a subject_id and dedups the same name to one id', () => {
      const { bridge, calls } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'appointments',
        scope,
        columns: [
          { name: 'note', type: 'string' },
          { name: 'patient', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'appointments',
        records: [
          { note: 'first visit', patient: 'Anna Meier' },
          { note: 'follow-up', patient: 'Anna Meier' },
          { note: 'new patient', patient: 'Ben Roth' },
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments', sort: [{ field: '_id', order: 'asc' }] });
      expect(rows[0]!['patient']).toBe('subj-1');
      expect(rows[1]!['patient']).toBe('subj-1'); // same name → same subject
      expect(rows[2]!['patient']).toBe('subj-2');
      // Every resolve carried the column's declared kind.
      expect(calls.every(c => c.kind === 'person')).toBe(true);
    });

    it('stores null for an empty/missing subject value (unlinked row allowed)', () => {
      const { bridge, calls } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'tickets',
        scope,
        columns: [
          { name: 'title', type: 'string' },
          { name: 'client', type: 'subject', subjectKind: 'organization' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'tickets',
        records: [
          { title: 'unassigned', client: '' },
          { title: 'also unassigned' }, // omitted entirely
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'tickets', sort: [{ field: '_id', order: 'asc' }] });
      expect(rows[0]!['client']).toBeNull();
      expect(rows[1]!['client']).toBeNull();
      // Empty/omitted never reaches the resolver.
      expect(calls).toHaveLength(0);
    });

    it('degrades to storing the raw string when no resolver is injected (flag off)', () => {
      // No setSubjectBridge call — mirrors subject_graph_enabled === false.
      ds.createCollection({
        name: 'orders',
        scope,
        columns: [
          { name: 'sku', type: 'string' },
          { name: 'buyer', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'orders',
        records: [{ sku: 'A-1', buyer: 'Clara Vogt' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'orders' });
      // Raw name preserved — column still usable without the subject graph.
      expect(rows[0]!['buyer']).toBe('Clara Vogt');
    });

    it('supports adding a subject column via alterCollection', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'deliverables',
        scope,
        columns: [{ name: 'title', type: 'string' }],
      }, { kind: 'owner' });
      ds.alterCollection({
        collection: 'deliverables',
        addColumns: [{ name: 'client', type: 'subject', subjectKind: 'organization' }],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'deliverables',
        records: [{ title: 'Logo v1', client: 'Acme GmbH' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'deliverables' });
      expect(rows[0]!['client']).toBe('subj-1');
    });

    // The universality proof: one mechanism links rows in a CLINIC shape and an
    // AGENCY shape, with different subject kinds, through the same resolver.
    it('links subjects across unrelated domains via one mechanism', () => {
      const { bridge, calls } = makeStubBridge();
      ds.setSubjectBridge(bridge);

      // Clinic: an appointment links to a patient (person).
      ds.createCollection({
        name: 'clinic_appointments',
        scope,
        columns: [
          { name: 'when', type: 'date' },
          { name: 'patient', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'clinic_appointments',
        records: [{ when: '2026-07-10', patient: 'Anna Meier' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      // Agency: a deliverable links to a client company (organization).
      ds.createCollection({
        name: 'agency_deliverables',
        scope,
        columns: [
          { name: 'title', type: 'string' },
          { name: 'client', type: 'subject', subjectKind: 'organization' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'agency_deliverables',
        records: [{ title: 'Landing page', client: 'Acme GmbH' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const clinic = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'clinic_appointments' });
      const agency = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'agency_deliverables' });
      expect(typeof clinic.rows[0]!['patient']).toBe('string');
      expect(typeof agency.rows[0]!['client']).toBe('string');
      // Distinct identities (different kind AND name) → distinct ids.
      expect(clinic.rows[0]!['patient']).not.toBe(agency.rows[0]!['client']);
      // Both kinds flowed through the single resolver.
      expect(calls.map(c => c.kind).sort()).toEqual(['organization', 'person']);
    });

    it('stores null (not the raw name) when the resolver is present but returns null', () => {
      // A resolve FAILURE (distinct from flag-off) must keep the column id-pure —
      // never mix a raw name into a UUID column.
      ds.setSubjectBridge({ resolve: () => null, findAll: () => [], name: () => null });
      ds.createCollection({
        name: 'leads',
        scope,
        columns: [
          { name: 'label', type: 'string' },
          { name: 'contact', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'leads',
        records: [{ label: 'unresolvable', contact: 'Ghost Name' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'leads' });
      expect(rows[0]!['contact']).toBeNull();
    });

    it('treats a whitespace-only subject value as unlinked (null)', () => {
      const { bridge, calls } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'visits',
        scope,
        columns: [
          { name: 'day', type: 'string' },
          { name: 'patient', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'visits',
        records: [{ day: 'mon', patient: '   ' }],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'visits' });
      expect(rows[0]!['patient']).toBeNull();
      expect(calls).toHaveLength(0); // whitespace never reaches the resolver
    });

    it('resolves a subject column that is part of a unique_key (upsert path)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'subscriptions',
        scope,
        columns: [
          { name: 'client', type: 'subject', subjectKind: 'organization' },
          { name: 'plan', type: 'string' },
          { name: 'seats', type: 'number' },
        ],
        uniqueKey: ['client', 'plan'],
      }, { kind: 'owner' });
      // Two inserts with the SAME (resolved client, plan) → the ON CONFLICT path
      // must dedup on the resolved subject_id, updating rather than duplicating.
      ds.insertRecords({ collection: 'subscriptions', records: [{ client: 'Acme GmbH', plan: 'pro', seats: 5 }], stamp: TEST_STAMP }, { kind: 'owner' });
      const second = ds.insertRecords({ collection: 'subscriptions', records: [{ client: 'acme gmbh', plan: 'pro', seats: 9 }], stamp: TEST_STAMP }, { kind: 'owner' });

      expect(second.updated).toBe(1);
      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'subscriptions' });
      expect(rows).toHaveLength(1);
      expect(rows[0]!['client']).toBe('subj-1'); // both resolved to the one subject
      expect(rows[0]!['seats']).toBe(9); // upsert updated the row
    });
  });

  // ── R1.5: the subject-column QUERY round-trip ────────────────────
  // Insert BY NAME (R1) → filter BY NAME + display the NAME (R1.5), so a subject
  // column is usable end-to-end under the flag, never as raw UUIDs. Uses the same
  // makeStubBridge as the write tests, and the agent-facing `subjectsByName` path.
  describe('subject columns — name-facing query (R1.5)', () => {
    function seedAppointments(ds: DataStore): void {
      ds.createCollection({
        name: 'appointments',
        scope,
        columns: [
          { name: 'note', type: 'string' },
          { name: 'patient', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'appointments',
        records: [
          { note: 'first visit', patient: 'Anna Meier' },
          { note: 'new patient', patient: 'Ben Roth' },
          { note: 'follow-up', patient: 'anna meier' }, // case-variant → same subject
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });
    }

    it('filters by exact name and displays the name, not the UUID (full round-trip)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: 'Anna Meier' },
        subjectsByName: true,
        sort: [{ field: '_id', order: 'asc' }],
      });

      // Name resolved to the id → both Anna rows match (case-insensitive dedup).
      expect(total).toBe(2);
      // Result cells show the display NAME, not subj-1.
      expect(rows.every(r => r['patient'] === 'Anna Meier')).toBe(true);
    });

    it('without subjectsByName, filtering by name misses and cells stay raw ids', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      // Default path (programmatic): stored value is the id, so a name filter
      // matches nothing and the returned cell is the raw id.
      const byName = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments', filter: { patient: 'Anna Meier' } });
      expect(byName.total).toBe(0);
      const all = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments', sort: [{ field: '_id', order: 'asc' }] });
      expect(all.rows[0]!['patient']).toBe('subj-1');
    });

    it('filters by a name list ($in)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $in: ['Anna Meier', 'Ben Roth'] } },
        subjectsByName: true,
        sort: [{ field: '_id', order: 'asc' }],
      });
      expect(rows).toHaveLength(3); // 2 Anna + 1 Ben
      expect([...new Set(rows.map(r => r['patient']))].sort()).toEqual(['Anna Meier', 'Ben Roth']);
    });

    it('an unresolvable name matches no rows (not everything)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: 'Ghost Name' },
        subjectsByName: true,
      });
      expect(total).toBe(0);
      expect(rows).toHaveLength(0);
    });

    it('excludes a name via $neq', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $neq: 'Anna Meier' } },
        subjectsByName: true,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!['patient']).toBe('Ben Roth');
    });

    it('a SHARED name excludes every candidate under $neq', () => {
      // The defect this replaced: an unresolvable name became a sentinel id, and
      // "not equal to a thing that does not exist" matches EVERY row — the caller's
      // exclusion silently stopped excluding. Now the name resolves to the candidate
      // SET and the exclusion covers all of them.
      const { bridge, shareName } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);
      const anna = bridge.findAll('Anna Meier', 'person')[0]!;
      const ben = bridge.findAll('Ben Roth', 'person')[0]!;
      shareName('Meier', 'person', [anna, ben]);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $neq: 'Meier' } },
        subjectsByName: true,
      });
      expect(rows).toHaveLength(0);
    });

    it('a SHARED name matches any candidate under $eq, and does not fail an $or', () => {
      // The over-correction this replaced: refusing outright fired for the polarity
      // that was already correct, and inside an $or one shared name failed the whole
      // query — killing a legitimate sibling branch that used to return rows.
      const { bridge, shareName } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);
      const anna = bridge.findAll('Anna Meier', 'person')[0]!;
      const ben = bridge.findAll('Ben Roth', 'person')[0]!;
      shareName('Meier', 'person', [anna, ben]);

      const eq = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: 'Meier' },
        subjectsByName: true,
      });
      expect(eq.rows).toHaveLength(3);            // both patients' rows

      const or = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { $or: [{ patient: 'Meier' }, { note: 'nothing matches this' }] },
        subjectsByName: true,
      });
      expect(or.rows).toHaveLength(3);            // the shared branch still contributes
    });

    it('an insert under a shared name KEEPS the record, unlinked — it does not lose the row', () => {
      // The write bridge could resolve, bind-to-a-guess, or fail. Failing loudly costs
      // more than it looks: `insertRecords` catches per record, so a throw discards the
      // whole row including columns that have nothing to do with the subject. The
      // module's own policy is the right one — a resolve failure stores null — so the
      // record lands with an empty link and its other data intact.
      // Through the REAL bridge and a real SubjectStore, not the stub: this is the one
      // place the two halves meet, and a stub that mints on write would hide exactly the
      // disagreement being tested.
      const subjDir = makeTmpDb();
      // Recorded for the case right after this one, which asserts the hook removed it.
      // Without that pair, bypassing `makeTmpDb` here — an inline `mkdtempSync`, which
      // is what this call site did before — leaves its directory behind and no test in
      // this file notices. That bypass was the source of 28 leaked non-empty
      // directories, because an open `EngineDb` keeps `-wal`/`-shm` beside the `.db`.
      secondDirOfRealBridgeCase = dirname(subjDir);
      const subjDb = new EngineDb(subjDir, '');
      const subjects = new SubjectStore(subjDb);
      ds.setSubjectBridge(makeSubjectColumnBridge(subjects));
      subjects.findOrCreate({ kind: 'person', name: 'Anna Meier', aliases: ['Meier'] });
      subjects.findOrCreate({ kind: 'person', name: 'Bernd Meier', aliases: ['Meier'] });
      seedAppointments(ds);

      // The skip must also be COUNTED — the comment claims it is not silent, and without
      // this assertion deleting the publish leaves the whole suite green.
      const counted: Array<{ kind: string; candidateCount: number }> = [];
      const onAmbiguous = (msg: unknown): void => {
        counted.push(msg as { kind: string; candidateCount: number });
      };
      channels.subjectAmbiguous.subscribe(onAmbiguous);

      let res;
      try {
        res = ds.insertRecords({
          collection: 'appointments',
          records: [{ note: 'ambiguous patient', patient: 'Meier' }],
          stamp: TEST_STAMP,
        }, { kind: 'owner' });
      } finally {
        channels.subjectAmbiguous.unsubscribe(onAmbiguous);
      }
      expect(counted).toEqual([{ kind: 'person', candidateCount: 2 }]);
      expect(res.inserted).toBe(1);
      const row = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments' })
        .rows.find(r => r['note'] === 'ambiguous patient');
      expect(row).toBeDefined();
      expect(row!['note']).toBe('ambiguous patient');   // the unrelated column survived
      expect(row!['patient']).toBeNull();               // only the edge is missing
      // Closed here rather than in the hook: this is the only test that opens a
      // second database, and an open handle keeps its `-wal` and `-shm` alive.
      subjDb.close();
    });

    it('⛔ the hook also removed the SECOND directory that case opened', () => {
      // The pair that witnesses the second call site. It is the one that leaked
      // non-empty — a `.db` plus `-wal` plus `-shm` — so „the directory is gone" here
      // also covers the recursive remove on real files rather than on a fixture.
      expect(secondDirOfRealBridgeCase, 'the real-bridge case did not run').not.toBeNull();
      expect(existsSync(secondDirOfRealBridgeCase!)).toBe(false);
    });

    it('AND-joins a widened $eq with a sibling $in by INTERSECTING', () => {
      // Clauses in one operator object are AND-joined, so widening `$eq` into a set must
      // narrow against a sibling `$in`, not replace or union it. Nothing covered this:
      // replacing the intersect with a plain assignment passed the entire suite.
      const { bridge, shareName } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);
      const anna = bridge.findAll('Anna Meier', 'person')[0]!;
      const ben = bridge.findAll('Ben Roth', 'person')[0]!;
      shareName('Meier', 'person', [anna, ben]);

      // "is one of {anna,ben}" AND "is one of {ben}" ⇒ ben only ⇒ his single row.
      // BOTH key orders, because clause order must not change an AND — and because with
      // only the `$eq`-first order a plain "last write wins" implementation gives the same
      // answer by luck and the assertion proves nothing.
      for (const filter of [
        { patient: { $eq: 'Meier', $in: ['Ben Roth'] } },
        { patient: { $in: ['Ben Roth'], $eq: 'Meier' } },
      ]) {
        const both = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments', filter, subjectsByName: true });
        expect(both.rows, JSON.stringify(filter)).toHaveLength(1);
        expect(both.rows[0]!['patient']).toBe('Ben Roth');
      }
    });

    it('AND-joins a widened $neq with a sibling $nin by UNIONING', () => {
      // The negated polarity composes the other way: excluding {anna,ben} AND excluding
      // {ben} excludes all three. Same coverage gap as the intersect above.
      const { bridge, shareName } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);
      const anna = bridge.findAll('Anna Meier', 'person')[0]!;
      const ben = bridge.findAll('Ben Roth', 'person')[0]!;
      shareName('Meier', 'person', [anna, ben]);

      const out = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $neq: 'Meier', $nin: ['Ben Roth'] } },
        subjectsByName: true,
      });
      expect(out.rows).toHaveLength(0);
    });

    it('an EMPTY intersection returns zero rows instead of throwing', () => {
      // The widened set can end up disjoint from its sibling — a legitimate "nothing
      // satisfies both". Emitting an empty `$in` would hand the validator a malformed
      // filter and turn that answer into an error.
      const { bridge, shareName } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);
      const anna = bridge.findAll('Anna Meier', 'person')[0]!;
      const ben = bridge.findAll('Ben Roth', 'person')[0]!;
      shareName('Meier', 'person', [anna, ben]);

      const out = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $eq: 'Meier', $in: ['Nobody At All'] } },
        subjectsByName: true,
      });
      expect(out.rows).toHaveLength(0);
    });

    it('filters linked/unlinked rows via $is_null on a subject column', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'tickets',
        scope,
        columns: [
          { name: 'title', type: 'string' },
          { name: 'client', type: 'subject', subjectKind: 'organization' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'tickets',
        records: [
          { title: 'linked', client: 'Acme GmbH' },
          { title: 'unlinked' }, // no client → null
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const linked = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'tickets', filter: { client: { $is_null: false } }, subjectsByName: true });
      const unlinked = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'tickets', filter: { client: { $is_null: true } }, subjectsByName: true });
      expect(linked.rows.map(r => r['title'])).toEqual(['linked']);
      expect(unlinked.rows.map(r => r['title'])).toEqual(['unlinked']);
    });

    it('rejects $like and range operators on a subject column (identity, not text/range)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      expect(() => ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments', filter: { patient: { $like: 'An%' } }, subjectsByName: true }))
        .toThrow(/links to a subject/);
      expect(() => ds.queryRecords({ reader: { kind: 'owner' }, collection: 'appointments', filter: { patient: { $gt: 'A' } }, subjectsByName: true }))
        .toThrow(/links to a subject/);
    });

    it('shows the raw id when the subject name can no longer be resolved (stale)', () => {
      // resolve+find work, but name() is null → the subject was purged. The id is
      // shown (never dropped) rather than a blank or a crash.
      const bridge: SubjectColumnBridge = { resolve: () => 'subj-x', findAll: () => ['subj-x'], name: () => null };
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'orders',
        scope,
        columns: [{ name: 'buyer', type: 'subject', subjectKind: 'person' }],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'orders', records: [{ buyer: 'Anyone' }], stamp: TEST_STAMP }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'orders', subjectsByName: true });
      expect(rows[0]!['buyer']).toBe('subj-x');
    });

    it('flag off (no bridge): a subject column filters + displays by raw name', () => {
      // No setSubjectBridge — subject columns store raw names, so the name path is
      // a pure pass-through: filter by name hits the stored string, display is the
      // string. subjectsByName is a no-op without a bridge.
      ds.createCollection({
        name: 'orders',
        scope,
        columns: [{ name: 'buyer', type: 'subject', subjectKind: 'person' }],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'orders', records: [{ buyer: 'Clara Vogt' }, { buyer: 'Dan Ott' }], stamp: TEST_STAMP }, { kind: 'owner' });

      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' }, collection: 'orders', filter: { buyer: 'Clara Vogt' }, subjectsByName: true });
      expect(total).toBe(1);
      expect(rows[0]!['buyer']).toBe('Clara Vogt');
    });

    it('resolves a subject-column operand nested in $or', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { $or: [{ patient: 'Ben Roth' }, { note: 'first visit' }] },
        subjectsByName: true,
        sort: [{ field: '_id', order: 'asc' }],
      });
      // Ben's row (by resolved subject) + Anna's first-visit row (by note).
      expect(rows.map(r => r['note'])).toEqual(['first visit', 'new patient']);
    });

    it('resolves a subject-column operand nested in $and', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { $and: [{ patient: 'Anna Meier' }, { note: 'first visit' }] },
        subjectsByName: true,
      });
      // Only Anna's first-visit row satisfies BOTH the resolved subject and the note.
      expect(rows.map(r => r['note'])).toEqual(['first visit']);
    });

    it('excludes a name list via $nin', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $nin: ['Anna Meier'] } },
        subjectsByName: true,
      });
      // Both Anna rows excluded → only Ben remains.
      expect(rows.map(r => r['patient'])).toEqual(['Ben Roth']);
    });

    it('$in with a mix of resolvable and unresolvable names matches only the resolvable', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: { $in: ['Anna Meier', 'Ghost Name'] } },
        subjectsByName: true,
        sort: [{ field: '_id', order: 'asc' }],
      });
      // The unresolvable name resolves to a per-element sentinel (NOT match-all),
      // so only the two Anna rows come back.
      expect(rows).toHaveLength(2);
      expect(rows.every(r => r['patient'] === 'Anna Meier')).toBe(true);
    });

    it('aggregates with a subject name-filter (count of one subject) without grouping by it', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        filter: { patient: 'Anna Meier' },
        subjectsByName: true,
        aggregate: { metrics: [{ field: '*', fn: 'count', alias: 'n' }] },
      });
      // Filter resolves the name → id, then counts the two Anna rows.
      expect(rows[0]!['n']).toBe(2);
    });

    it('rejects sorting by a subject column (name is cross-DB, breaks the row limit)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        sort: [{ field: 'patient', order: 'asc' }],
        subjectsByName: true,
      })).toThrow(/sort by subject column/);
    });

    it('groups by a subject column and returns hydrated NAME keys (R2a fence-lift)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      const { rows, total } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        subjectsByName: true,
        aggregate: { groupBy: ['patient'], metrics: [{ field: '*', fn: 'count', alias: 'n' }] },
        sort: [{ field: 'n', order: 'desc' }], // sort by the metric alias, not the subject col
      });

      // Two subjects (Anna ×2, Ben ×1) → two groups, keyed by the display NAME, not a UUID.
      expect(total).toBe(2);
      const byName = new Map(rows.map(r => [r['patient'], r['n']]));
      expect(byName.get('Anna Meier')).toBe(2);
      expect(byName.get('Ben Roth')).toBe(1);
    });

    it('still rejects ordering the grouped subject column BY name (the fenced half)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      seedAppointments(ds);

      // Group-by is lifted, but sorting those groups by the subject name is the
      // cross-DB case that can't respect LIMIT/OFFSET → still fenced.
      expect(() => ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        subjectsByName: true,
        aggregate: { groupBy: ['patient'], metrics: [{ field: '*', fn: 'count', alias: 'n' }] },
        sort: [{ field: 'patient', order: 'asc' }],
      })).toThrow(/sort by subject column/);
    });
  });

  // === R2a enablers: subject-column index + occurred_at role ===
  describe('subject columns — R2a enablers (index + occurred_at)', () => {
    function indexNames(path: string, table: string): string[] {
      const db = new Database(path, { readonly: true });
      try {
        const rows = db.prepare(`PRAGMA index_list("${table}")`).all() as Array<{ name: string }>;
        return rows.map(r => r.name);
      } finally {
        db.close();
      }
    }

    it('creates a secondary index on each subject column at createCollection', () => {
      ds.createCollection({
        name: 'invoices',
        scope,
        columns: [
          { name: 'amount', type: 'number' },
          { name: 'client', type: 'subject', subjectKind: 'organization' },
          { name: 'vendor', type: 'subject', subjectKind: 'organization' },
        ],
      }, { kind: 'owner' });
      // Assert on the column suffix, not the exact prefix, so the test doesn't
      // couple to the collision-safe naming scheme (length-prefixed).
      const idx = indexNames(dbPath, 'ds_invoices');
      expect(idx.some(n => n.endsWith('_client_subj'))).toBe(true);
      expect(idx.some(n => n.endsWith('_vendor_subj'))).toBe(true);
    });

    it('indexes a subject column added later via alterCollection', () => {
      ds.createCollection({ name: 'leads', scope, columns: [{ name: 'title', type: 'string' }] }, { kind: 'owner' });
      expect(indexNames(dbPath, 'ds_leads').some(n => n.endsWith('_owner_subj'))).toBe(false);
      ds.alterCollection({ collection: 'leads', addColumns: [{ name: 'owner', type: 'subject', subjectKind: 'person' }] }, { kind: 'owner' });
      expect(indexNames(dbPath, 'ds_leads').some(n => n.endsWith('_owner_subj'))).toBe(true);
    });

    it('does not index a non-subject column', () => {
      ds.createCollection({ name: 'plain', scope, columns: [{ name: 'x', type: 'number' }] }, { kind: 'owner' });
      expect(indexNames(dbPath, 'ds_plain').some(n => n.endsWith('_subj'))).toBe(false);
    });

    it('two collections whose <name>_<col> concatenations coincide do not collide', () => {
      // SQLite index names are database-global. A bare `<coll>_<col>` join is
      // ambiguous: `crm_deals`+`owner` vs `crm`+`deals_owner` both flatten to
      // "crm_deals_owner". Both subject indexes must still create cleanly.
      ds.createCollection({
        name: 'crm_deals',
        scope,
        columns: [{ name: 'owner', type: 'subject', subjectKind: 'person' }],
      }, { kind: 'owner' });
      expect(() => ds.createCollection({
        name: 'crm',
        scope,
        columns: [{ name: 'deals_owner', type: 'subject', subjectKind: 'person' }],
      }, { kind: 'owner' })).not.toThrow();
      expect(indexNames(dbPath, 'ds_crm_deals').some(n => n.endsWith('_owner_subj'))).toBe(true);
      expect(indexNames(dbPath, 'ds_crm').some(n => n.endsWith('_deals_owner_subj'))).toBe(true);
    });

    it('persists an occurred_at role on a date column (round-trips through the schema)', () => {
      ds.createCollection({
        name: 'events',
        scope,
        columns: [
          { name: 'label', type: 'string' },
          { name: 'happened_on', type: 'date', role: 'occurred_at' },
        ],
      }, { kind: 'owner' });
      const info = ds.getCollectionInfo('events', { kind: 'owner' });
      expect(info?.columns.find(c => c.name === 'happened_on')?.role).toBe('occurred_at');
    });

    it('rejects occurred_at on a non-date column', () => {
      expect(() => ds.createCollection({
        name: 'bad_role',
        scope,
        columns: [{ name: 'when', type: 'string', role: 'occurred_at' }],
      }, { kind: 'owner' })).toThrow(/Only a "date" column/);
    });

    it('rejects a second occurred_at column at create', () => {
      expect(() => ds.createCollection({
        name: 'bad_two',
        scope,
        columns: [
          { name: 'a', type: 'date', role: 'occurred_at' },
          { name: 'b', type: 'date', role: 'occurred_at' },
        ],
      }, { kind: 'owner' })).toThrow(/at most one "occurred_at"/);
    });

    it('rejects adding a second occurred_at column via alterCollection', () => {
      ds.createCollection({
        name: 'evt_alter',
        scope,
        columns: [{ name: 'a', type: 'date', role: 'occurred_at' }],
      }, { kind: 'owner' });
      expect(() => ds.alterCollection({
        collection: 'evt_alter',
        addColumns: [{ name: 'b', type: 'date', role: 'occurred_at' }],
      }, { kind: 'owner' })).toThrow(/at most one "occurred_at"/);
    });

    it('persists a first occurred_at role added via alterCollection', () => {
      // The alter path re-serializes the merged schema; prove `role` survives that
      // write (the create path can't cover it — separate schema_json write).
      ds.createCollection({ name: 'evt_pos', scope, columns: [{ name: 'label', type: 'string' }] }, { kind: 'owner' });
      ds.alterCollection({
        collection: 'evt_pos',
        addColumns: [{ name: 'happened_on', type: 'date', role: 'occurred_at' }],
      }, { kind: 'owner' });
      const info = ds.getCollectionInfo('evt_pos', { kind: 'owner' });
      expect(info?.columns.find(c => c.name === 'happened_on')?.role).toBe('occurred_at');
    });

    it('hydrates only the subject key in a multi-column group-by (plain key passes through)', () => {
      const { bridge } = makeStubBridge();
      ds.setSubjectBridge(bridge);
      ds.createCollection({
        name: 'appointments',
        scope,
        columns: [
          { name: 'note', type: 'string' },
          { name: 'patient', type: 'subject', subjectKind: 'person' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({
        collection: 'appointments',
        records: [
          { note: 'first visit', patient: 'Anna Meier' },
          { note: 'new patient', patient: 'Ben Roth' },
          { note: 'follow-up', patient: 'anna meier' }, // case-variant → same subject
        ],
        stamp: TEST_STAMP,
      }, { kind: 'owner' });

      const { rows } = ds.queryRecords({ reader: { kind: 'owner' },
        collection: 'appointments',
        subjectsByName: true,
        aggregate: { groupBy: ['patient', 'note'], metrics: [{ field: '*', fn: 'count', alias: 'n' }] },
      });

      // 3 distinct (patient, note) groups: the subject key hydrates to the display
      // NAME (not subj-1), the plain `note` key stays the raw string.
      const keys = rows.map(r => `${String(r['patient'])}|${String(r['note'])}`).sort();
      expect(keys).toEqual(
        ['Anna Meier|first visit', 'Anna Meier|follow-up', 'Ben Roth|new patient'].sort(),
      );
    });
  });

  // === R2b: cross-collection subject footprint (getRecordsForSubject) ===
  describe('getRecordsForSubject — R2b subject footprint', () => {
    // No bridge wired (the default) → a `subject` column stores the raw string, so we
    // seed the subject_id directly and read it back by id. getRecordsForSubject is
    // id-keyed and bridge-agnostic (it queries the stored value), so this exercises
    // the real cross-collection gather + occurred_at projection without engine.db.
    const ACME = 'subj-acme';
    const OTHER = 'subj-other';

    it('gathers rows across collections, newest occurred_at first, with event-time provenance', () => {
      ds.createCollection({
        name: 'invoices', scope,
        columns: [
          { name: 'amount', type: 'number' },
          { name: 'client', type: 'subject', subjectKind: 'organization' },
          { name: 'invoice_date', type: 'date', role: 'occurred_at' },
        ],
      }, { kind: 'owner' });
      ds.createCollection({
        name: 'meetings', scope,
        columns: [
          { name: 'topic', type: 'string' },
          { name: 'org', type: 'subject', subjectKind: 'organization' },
          { name: 'met_on', type: 'date', role: 'occurred_at' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'invoices', records: [
        { amount: 100, client: ACME, invoice_date: '2026-01-10' },
        { amount: 200, client: ACME, invoice_date: '2026-03-15' },
        { amount: 999, client: OTHER, invoice_date: '2026-06-01' }, // different subject
      ], stamp: TEST_STAMP }, { kind: 'owner' });
      ds.insertRecords({ collection: 'meetings', records: [
        { topic: 'kickoff', org: ACME, met_on: '2026-02-20' },
      ], stamp: TEST_STAMP }, { kind: 'owner' });

      const { occurrences, truncated } = ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' } });
      expect(truncated).toBe(false);
      expect(occurrences.map(o => o.occurredAt)).toEqual(['2026-03-15', '2026-02-20', '2026-01-10']);
      expect(occurrences.map(o => o.collection)).toEqual(['invoices', 'meetings', 'invoices']);
      expect(occurrences.every(o => o.occurredAtIsEventTime)).toBe(true);
      expect(occurrences.some(o => o.row['amount'] === 999)).toBe(false); // OTHER excluded
      expect(occurrences[0]!.matchedColumns).toEqual(['client']);
    });

    it('falls back to _created_at when a collection declares no occurred_at (flagged not event-time)', () => {
      ds.createCollection({
        name: 'notes', scope,
        columns: [
          { name: 'body', type: 'string' },
          { name: 'about', type: 'subject', subjectKind: 'organization' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'notes', records: [{ body: 'hi', about: ACME }], stamp: TEST_STAMP }, { kind: 'owner' });
      const { occurrences } = ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' } });
      expect(occurrences).toHaveLength(1);
      expect(occurrences[0]!.occurredAtIsEventTime).toBe(false);
      // the fallback is the insert timestamp (an ISO string), never null/empty
      expect(typeof occurrences[0]!.occurredAt).toBe('string');
      expect(occurrences[0]!.occurredAt).not.toBe('');
    });

    it('folds a row linking the subject through two columns into ONE occurrence (both matched)', () => {
      ds.createCollection({
        name: 'transfers', scope,
        columns: [
          { name: 'sender', type: 'subject', subjectKind: 'organization' },
          { name: 'receiver', type: 'subject', subjectKind: 'organization' },
          { name: 'moved_on', type: 'date', role: 'occurred_at' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'transfers', records: [
        { sender: ACME, receiver: ACME, moved_on: '2026-05-05' },   // intra-org — one row
        { sender: ACME, receiver: OTHER, moved_on: '2026-04-04' },
      ], stamp: TEST_STAMP }, { kind: 'owner' });
      const { occurrences } = ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' } });
      expect(occurrences).toHaveLength(2); // NOT 3 — the both-columns row is one occurrence
      const both = occurrences.find(o => o.occurredAt === '2026-05-05')!;
      expect(both.matchedColumns.slice().sort()).toEqual(['receiver', 'sender']);
      const one = occurrences.find(o => o.occurredAt === '2026-04-04')!;
      expect(one.matchedColumns).toEqual(['sender']);
    });

    it('skips collections with no subject column and returns empty for an unknown subject', () => {
      ds.createCollection({ name: 'plain', scope, columns: [{ name: 'x', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'plain', records: [{ x: 'a' }], stamp: TEST_STAMP }, { kind: 'owner' });
      ds.createCollection({ name: 'linked', scope, columns: [
        { name: 'y', type: 'string' }, { name: 'who', type: 'subject', subjectKind: 'person' },
      ] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'linked', records: [{ y: 'b', who: ACME }], stamp: TEST_STAMP }, { kind: 'owner' });
      expect(ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' } }).occurrences).toHaveLength(1);
      expect(ds.getRecordsForSubject('subj-nobody', { reader: { kind: 'owner' } }).occurrences).toHaveLength(0);
    });

    it('caps at limit (newest kept) and reports truncated when more rows exist', () => {
      ds.createCollection({ name: 'events', scope, columns: [
        { name: 'seq', type: 'number' },
        { name: 'org', type: 'subject', subjectKind: 'organization' },
        { name: 'on_date', type: 'date', role: 'occurred_at' },
      ] }, { kind: 'owner' });
      ds.insertRecords({ collection: 'events', records: Array.from({ length: 5 }, (_, i) => ({
        seq: i, org: ACME, on_date: `2026-01-0${String(i + 1)}`,
      })), stamp: TEST_STAMP }, { kind: 'owner' });
      const { occurrences, truncated } = ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' }, limit: 3 });
      expect(occurrences).toHaveLength(3);
      expect(truncated).toBe(true);
      expect(occurrences.map(o => o.occurredAt)).toEqual(['2026-01-05', '2026-01-04', '2026-01-03']);
    });

    it('reports truncated when the SUM across collections exceeds limit (global cap, no single collection over)', () => {
      ds.createCollection({ name: 'ca', scope, columns: [
        { name: 'org', type: 'subject', subjectKind: 'organization' },
        { name: 'd', type: 'date', role: 'occurred_at' },
      ] }, { kind: 'owner' });
      ds.createCollection({ name: 'cb', scope, columns: [
        { name: 'org', type: 'subject', subjectKind: 'organization' },
        { name: 'd', type: 'date', role: 'occurred_at' },
      ] }, { kind: 'owner' });
      // 2 rows in each collection: neither alone exceeds limit 3, but 4 total does.
      ds.insertRecords({ collection: 'ca', records: [
        { org: ACME, d: '2026-01-01' }, { org: ACME, d: '2026-01-03' },
      ], stamp: TEST_STAMP }, { kind: 'owner' });
      ds.insertRecords({ collection: 'cb', records: [
        { org: ACME, d: '2026-01-02' }, { org: ACME, d: '2026-01-04' },
      ], stamp: TEST_STAMP }, { kind: 'owner' });
      const { occurrences, truncated } = ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' }, limit: 3 });
      expect(occurrences).toHaveLength(3);
      expect(truncated).toBe(true); // the `out.length > limit` branch, not per-collection
      expect(occurrences.map(o => o.occurredAt)).toEqual(['2026-01-04', '2026-01-03', '2026-01-02']);
    });

    it('re-times an empty/absent occurred_at value by _created_at (not treated as oldest by SQL or JS)', () => {
      ds.createCollection({
        name: 'dated', scope,
        columns: [
          { name: 'label', type: 'string' },
          { name: 'client', type: 'subject', subjectKind: 'organization' },
          { name: 'happened', type: 'date', role: 'occurred_at' },
        ],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'dated', records: [
        { label: 'real_old', client: ACME, happened: '2020-01-01' }, // the only true event time
        { label: 'empty', client: ACME, happened: '' },              // '' → fallback, NOT epoch-old
        { label: 'absent', client: ACME },                            // null → fallback
      ], stamp: TEST_STAMP }, { kind: 'owner' });
      const { occurrences } = ds.getRecordsForSubject(ACME, { reader: { kind: 'owner' } });
      expect(occurrences).toHaveLength(3);
      // the 2020 row is the genuine oldest → sorts LAST; empty/absent get the recent
      // insert timestamp (the SQL NULLIF + JS guard agree), so they are NOT below it.
      expect(occurrences[occurrences.length - 1]!.row['label']).toBe('real_old');
      const byLabel = new Map(occurrences.map(o => [String(o.row['label']), o]));
      expect(byLabel.get('real_old')!.occurredAtIsEventTime).toBe(true);
      expect(byLabel.get('empty')!.occurredAtIsEventTime).toBe(false);
      expect(byLabel.get('absent')!.occurredAtIsEventTime).toBe(false);
      expect(byLabel.get('empty')!.occurredAt).not.toBe('');
      expect(byLabel.get('empty')!.occurredAt).not.toBeNull();
    });
  });
});
