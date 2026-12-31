/**
 * A data-store run writes the table it was planned on, and no other. A table removed and created
 * again under the same name, before a pass or during one, halts the run before a row of the new
 * table is read: the new table may hold a store chat's data (its stamp), and a clean run's ledger
 * would then carry rows such a chat read. The run keeps the table's id from its planning; each pass
 * compares id and stamp, and every read and write compares the id.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { bulkPlanAnswer, bulkPlanTool, bulkStatusTool, formatStatus } from '../tools/builtin/bulk.js';
import { BULK_NOTICES, bulkHaltForModel, bulkHaltOwnerOnly } from './bulk-notices.js';
import { StampedReadRefused } from './stamp-read-rule.js';
import { BulkWriterHalt, bulkWriterFor, dataStoreJudgeColumns, dataStoreWriter, runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { BULK_HALT_REASONS, BulkLedger } from './bulk-ledger.js';
import { EngineDb } from './engine-db.js';
import { DataStore, type RowStamp } from './data-store.js';
import { Containment, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { setTenantWorkspace, clearTenantWorkspace } from './workspace.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import type { IAgent } from '../types/index.js';

const ACME = 'acme.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const SCOPE = { type: 'context' as const, id: '' };
const OWNER: StampAccess = { kind: 'owner' };
const SHOP_CHAT: StampAccess = { kind: 'chat', threadId: 'shop-chat' };

let dir: string;
let ws: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let containment: Containment;
let ledger: BulkLedger;
let store: DataStore;
let flags: Map<string, number>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-target-collection-')));
  ws = join(dir, 'workspace');
  mkdirSync(ws);
  setTenantWorkspace(ws);
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  const mirror = new ContainmentMirror(mirrorDb);
  containment = new Containment(engineDb.getDb(), mirror);
  ledger = new BulkLedger(engineDb, mirror);
  flags = new Map([['shop-chat', 0], ['clean-chat', 0]]);
  store = new DataStore(join(dir, 'datastore.db'));
  store.setStampGate({
    containment: () => containment,
    // An isolated shell: stamped writes are allowed, so the tests reach the run's own checks.
    isolated: () => true,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
    }),
  });
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
});
afterEach(() => {
  clearTenantWorkspace();
  store.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The table `products` (sku, price) with three rows, created by `writer`. */
function seed(writer: StampAccess = OWNER, price = 1): void {
  store.createCollection({ name: 'products', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }, { name: 'price', type: 'number' }], uniqueKey: ['sku'] }, writer);
  store.insertRecords({ collection: 'products', records: [{ sku: 'A', price }, { sku: 'B', price }, { sku: 'C', price }], stamp: ROW }, writer);
  // A store without the gate stamps nothing: a store chat's table here is stamped, or the test is void.
  if (writer.kind === 'chat') expect(store.stampOf('products')).not.toBeNull();
}
/** The same table removed and created again by `writer`, its rows at price 99. */
function recreate(writer: StampAccess): void {
  expect(store.dropCollection('products', OWNER)).toBe(true);
  seed(writer, 99);
}

const planner = (): IAgent => ({ toolContext: { bulkLedger: ledger, dataStore: store }, currentThreadId: 'clean-chat', principal: OWNER_PRINCIPAL }) as unknown as IAgent;
/** A clean run that sets the price of A, B and C to `price`, approved. */
async function planned(price = 2): Promise<string> {
  writeFileSync(join(ws, 'prices.json'), JSON.stringify([{ target: 'A', price }, { target: 'B', price }, { target: 'C', price }]));
  const out = await bulkPlanAnswer({ target_system: 'data_store', target_collection: 'products', source_file: 'prices.json' } as Parameters<typeof bulkPlanTool.handler>[0], planner());
  const m = /Bulk run ([0-9a-f-]{36})/.exec(out);
  if (!m) throw new Error(`no run in: ${out}`);
  const runId = m[1]!;
  ledger.markSeen(runId, [0, 1, 2]);
  const ok = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! });
  if (!ok.ok) throw new Error(`approve refused: ${ok.reason}`);
  return runId;
}
const apply = (runId: string, writerFor: (run: Parameters<typeof bulkWriterFor>[0]) => TargetWriter | null = (run) => bulkWriterFor(run, store)) =>
  runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor });
const haltOf = (runId: string): string | null => ledger.getRunForApply(runId)!.haltReason;
const prices = (): unknown[] => store.queryRecords({ collection: 'products', limit: 10, reader: { kind: 'owner' } }).rows.map((r) => r['price']).sort();

describe('a data-store run halts on a table it may not write to', () => {
  it('keeps the table\'s id and the chat it was planned for apart, each in its own column', () => {
    // A run a sub-agent planned: no chat of its own, only the one it ran for.
    const runId = ledger.recordDryRun({
      createdBy: undefined, planningThread: 'planner-chat', principal: OWNER_PRINCIPAL,
      targetSystem: 'data_store', scope: 'products', targetCollection: 'products', targetCollectionId: 'collection-7',
      targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
    }).id;
    const row = engineDb.getDb().prepare('SELECT created_by, target_collection, target_collection_id, planning_thread_id FROM bulk_runs WHERE id = ?').get(runId);
    expect(row).toEqual({ created_by: null, target_collection: 'products', target_collection_id: 'collection-7', planning_thread_id: 'planner-chat' });
    expect(ledger.getRunForApply(runId)!.targetCollectionId).toBe('collection-7');
    expect(ledger.plannedIn(runId)).toBe('planner-chat');
  });

  it('the plan keeps the table\'s id, and an undo keeps its source\'s', async () => {
    seed();
    const runId = await planned();
    const id = store.collectionIdOf('products');
    expect(id).toMatch(/./);
    expect(ledger.getRunForApply(runId)!.targetCollectionId).toBe(id);
    expect((await apply(runId)).status).toBe('done');
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.getRunForApply(undo.status.id)!.targetCollectionId).toBe(id);
  });

  it('a table a store chat removed and created again halts the run before a row of it is read; control: on its own table the run writes', async () => {
    seed();
    const control = await planned();
    expect((await apply(control)).status).toBe('done');
    expect(prices()).toEqual([2, 2, 2]);

    const runId = await planned(3);
    recreate(SHOP_CHAT);
    expect(store.stampOf('products')).not.toBeNull();
    const reads = vi.spyOn(store, 'queryRecords');
    const out = await apply(runId);
    expect(out.status).toBe('refused');
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(prices()).toEqual([99, 99, 99]);
  });

  it('a table created again clean, under another id, halts the run as well', async () => {
    seed();
    const runId = await planned();
    recreate(OWNER);
    expect(store.stampOf('products')).toBeNull();
    expect((await apply(runId)).status).toBe('refused');
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    expect(prices()).toEqual([99, 99, 99]);
  });

  it('a table whose stamp cannot be read halts the run; control: a new run on the table once its stamp reads clean writes', async () => {
    seed();
    const runId = await planned();
    const raw = (store as unknown as { db: Database.Database }).db;
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('products', 'not json');
    expect(store.stampOf('products')).toBe('unreadable');
    expect((await apply(runId)).status).toBe('refused');
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    raw.prepare('DELETE FROM collection_stamps WHERE collection = ?').run('products');
    const control = await planned();
    expect((await apply(control)).status).toBe('done');
  });

  it('a table removed and created again during a pass halts the run before the next read, and the new table gets no row of it', async () => {
    seed();
    const runId = await planned();
    let calls = 0;
    let readsAfter = 0;
    let queriesAtRecreate = -1;
    const query = vi.spyOn(store, 'queryRecords');
    const writerFor = (run: Parameters<typeof bulkWriterFor>[0]): TargetWriter | null => {
      const inner = bulkWriterFor(run, store)!;
      return {
        ...inner,
        async read(key, fields) {
          if (calls > 0) readsAfter++;
          return inner.read(key, fields);
        },
        async write(key, after, onSend, onRefused, grants) {
          const out = await inner.write(key, after, onSend, onRefused, grants);
          // After the first target is written, a store chat's table takes the name.
          if (++calls === 1) {
            recreate(SHOP_CHAT);
            queriesAtRecreate = query.mock.calls.length;
          }
          return out;
        },
      };
    };
    const out = await apply(runId, writerFor);
    // The next target's read was asked for, and it queried nothing of the new table.
    expect(calls).toBe(1);
    expect(readsAfter).toBeGreaterThan(0);
    expect(query.mock.calls.length).toBe(queriesAtRecreate);
    query.mockRestore();
    expect(out.status).not.toBe('done');
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    expect(prices()).toEqual([99, 99, 99]);
  });

  it('a writer refuses a write, not only a read, into a table created again; control: into its own table it writes', async () => {
    seed();
    const writer = dataStoreWriter(store, 'products', false, false, store.collectionIdOf('products')!)!;
    expect(await writer.write('A', { absent: false, value: { sku: 'A', price: 5 } })).toBe('updated');
    recreate(OWNER);
    await expect(writer.write('B', { absent: false, value: { sku: 'B', price: 5 } })).rejects.toBeInstanceOf(BulkWriterHalt);
    expect(prices()).toEqual([99, 99, 99]);
  });

  it.each([
    ['clean, so the query returns the new table\'s row', OWNER],
    ['by a store chat, so the read rule refuses the query', SHOP_CHAT],
  ] as const)('a read that finds the table created again under it, after its check, %s, halts and uses nothing of it; control: the same read on its own table returns the row', async (_how, by) => {
    seed();
    const writer = dataStoreWriter(store, 'products', false, false, store.collectionIdOf('products')!)!;
    expect(await writer.read('A', null)).toEqual({ absent: false, value: { sku: 'A', price: 1 } });
    // Another process on the same file creates the table again between the check and the query.
    const real = store.queryRecords.bind(store);
    let got: unknown = 'not queried';
    const query = vi.spyOn(store, 'queryRecords').mockImplementation((q) => {
      query.mockRestore();
      recreate(by);
      try {
        const out = real(q);
        got = out.rows;
        return out;
      } catch (err: unknown) {
        got = err;
        throw err;
      }
    });
    const halt = await writer.read('A', null).then(() => null, (e: unknown) => e);
    expect(halt).toBeInstanceOf(BulkWriterHalt);
    expect((halt as BulkWriterHalt).reason).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    if (by === OWNER) expect(got).toEqual([expect.objectContaining({ sku: 'A', price: 99 })]);
    else expect(got).toBeInstanceOf(StampedReadRefused);
  });

  it('a table that gets a stamp during a pass keeps its id and halts the run at the next read as one it may not write to; control: before that the read returns the row', async () => {
    seed();
    const writer = dataStoreWriter(store, 'products', false, false, store.collectionIdOf('products')!)!;
    expect(await writer.read('A', null)).toEqual({ absent: false, value: { sku: 'A', price: 1 } });
    const id = store.collectionIdOf('products');
    // A store chat cannot write into a clean table (the write rule): the stamp comes from another
    // process on the same file, or a restored one.
    store.createCollection({ name: 'shop_copy', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }], uniqueKey: ['sku'] }, SHOP_CHAT);
    const raw = (store as unknown as { db: Database.Database }).db;
    const stampJson = (raw.prepare('SELECT stamp_json FROM collection_stamps WHERE collection = ?').get('shop_copy') as { stamp_json: string }).stamp_json;
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('products', stampJson);
    expect(store.collectionIdOf('products')).toBe(id);
    expect(store.stampOf('products')).not.toBeNull();
    const halt = await writer.read('A', null).then(() => null, (e: unknown) => e);
    expect((halt as BulkWriterHalt).reason).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    await expect(writer.write('A', { absent: false, value: { sku: 'A', price: 5 } })).rejects.toBeInstanceOf(BulkWriterHalt);
  });

  it('a table whose id cannot be read halts the run as unavailable, which it may go on from, not as created again; control: with the id readable it writes', async () => {
    seed();
    const runId = await planned();
    const ids = vi.spyOn(store, 'collectionIdOf').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    expect((await apply(runId)).status).toBe('refused');
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.unavailable);
    // The same during a pass: a writer whose id read fails halts as unavailable.
    ids.mockRestore();
    const writer = dataStoreWriter(store, 'products', false, false, store.collectionIdOf('products')!)!;
    const again = vi.spyOn(store, 'collectionIdOf').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const halt = await writer.read('A', null).then(() => null, (e: unknown) => e);
    again.mockRestore();
    expect((halt as BulkWriterHalt).reason).toBe(BULK_HALT_REASONS.unavailable);
    // With the id readable again, the halted run itself goes on and writes.
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    expect((await apply(runId)).status).toBe('done');
    expect(prices()).toEqual([2, 2, 2]);
  });

  it('the judge reads no column of a table created again: it halts as created again; gone it halts as unavailable; control: its own table\'s columns', () => {
    seed();
    const id = store.collectionIdOf('products')!;
    expect(dataStoreJudgeColumns(store, 'products', id)).toMatchObject({ keyCol: 'sku' });
    expect(dataStoreJudgeColumns(store, 'products', null)).toMatchObject({ keyCol: 'sku' });
    recreate(OWNER);
    expect(dataStoreJudgeColumns(store, 'products', id)).toBe('changed');
    // A run without a kept id takes the table's id now; a store chat's stamp still halts it.
    expect(dataStoreJudgeColumns(store, 'products', null)).toMatchObject({ keyCol: 'sku' });
    recreate(SHOP_CHAT);
    expect(dataStoreJudgeColumns(store, 'products', null)).toBe('changed');
    expect(store.dropCollection('products', OWNER)).toBe(true);
    expect(dataStoreJudgeColumns(store, 'products', id)).toBeNull();
  });

  it('the judge drops columns it read from a table created again under it, after its check; control: the same read on its own table keeps them', () => {
    seed();
    const id = store.collectionIdOf('products')!;
    // The check reads the stamp last; another process creates the table again right after it, so
    // the columns that follow are the new table's.
    const real = store.stampOf.bind(store);
    let once = true;
    const stamp = vi.spyOn(store, 'stampOf').mockImplementation((name) => {
      const out = real(name);
      if (once) { once = false; recreate(SHOP_CHAT); }
      return out;
    });
    expect(dataStoreJudgeColumns(store, 'products', id)).toBe('changed');
    expect(once).toBe(false);
    stamp.mockRestore();
    recreate(OWNER);
    expect(dataStoreJudgeColumns(store, 'products', store.collectionIdOf('products')!)).toMatchObject({ keyCol: 'sku' });
  });

  it('the judge reads a table created again under it without a key as changed, not unavailable; control: a read that fails on its own table is unavailable', () => {
    seed();
    const id = store.collectionIdOf('products')!;
    // Created again right after the check, by a store chat and without the single-column key the
    // judge needs: the columns read fails, and what it met is another table.
    const real = store.stampOf.bind(store);
    let once = true;
    const stamp = vi.spyOn(store, 'stampOf').mockImplementation((name) => {
      const out = real(name);
      if (once) {
        once = false;
        expect(store.dropCollection('products', OWNER)).toBe(true);
        store.createCollection({ name: 'products', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }, { name: 'price', type: 'number' }] }, SHOP_CHAT);
      }
      return out;
    });
    expect(dataStoreJudgeColumns(store, 'products', id)).toBe('changed');
    expect(once).toBe(false);
    stamp.mockRestore();
    expect(store.dropCollection('products', OWNER)).toBe(true);
    store.createCollection({ name: 'products', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }, { name: 'price', type: 'number' }] }, OWNER);
    expect(dataStoreJudgeColumns(store, 'products', store.collectionIdOf('products')!)).toBeNull();
  });

  it('a table that already held a store chat\'s data when the run was planned halts it under the same id, and the reason names that cause too; control: the owner\'s table writes', async () => {
    // A clean chat can no longer plan on such a table (the read rule contains it, the lock refuses
    // the plan): this is a run planned before that rule, on a table that already held the stamp.
    seed();
    const id = store.collectionIdOf('products')!;
    const runId = await planned(4);
    store.createCollection({ name: 'shop_copy', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }], uniqueKey: ['sku'] }, SHOP_CHAT);
    const raw = (store as unknown as { db: Database.Database }).db;
    const stampJson = (raw.prepare('SELECT stamp_json FROM collection_stamps WHERE collection = ?').get('shop_copy') as { stamp_json: string }).stamp_json;
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('products', stampJson);
    expect(store.stampOf('products')).toEqual(store.stampOf('shop_copy'));
    expect(ledger.getRunForApply(runId)!.targetCollectionId).toBe(id);
    expect((await apply(runId)).status).toBe('refused');
    expect(store.collectionIdOf('products')).toBe(id);
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    expect(BULK_HALT_REASONS.targetCollectionChanged).toContain('removed and created again since the run was planned, or it holds data a store chat read');
    // A chat's model lists the run, one by id or all, and reads that it cannot go on, never why:
    // the reason would tell a chat that does not see the table that a store chat's data is in it.
    for (const input of [{ run_id: runId }, {}]) {
      const said = await bulkStatusTool.handler(input, planner());
      expect(said).toContain('Halted: the user sees on its run page, outside this chat, why the run stopped and what it takes to go on.');
      expect(said).not.toContain('continue');
      expect(said).not.toContain('store chat');
      expect(said).not.toContain(BULK_HALT_REASONS.targetCollectionChanged);
    }
    expect(prices()).toEqual([1, 1, 1]);
    recreate(OWNER);
    const control = await planned(5);
    expect((await apply(control)).status).toBe('done');
    expect(prices()).toEqual([5, 5, 5]);
  });

  it('bulk_status names every owner-only halt in its fixed line and no part of its cause, for every stored reason; any other reason as stored', async () => {
    seed();
    const status = ledger.getStatus(await planned())!;
    for (const reason of Object.values(BULK_HALT_REASONS)) {
      const said = formatStatus({ ...status, haltReason: reason });
      const line = bulkHaltForModel(reason, 'status', 'en');
      if (!bulkHaltOwnerOnly().has(reason)) {
        expect(line, reason).toBeNull();
        // `listed` has its own line; every other reason is shown as stored.
        if (reason !== BULK_HALT_REASONS.listed) expect(said, reason).toContain(`Halted: ${reason}.`);
        continue;
      }
      expect(said, reason).toContain(line!);
      const sentences = (['de', 'en'] as const).flatMap((lang) => BULK_NOTICES[lang].halted('apply', reason).split(/(?<=\.) /));
      for (const part of [reason, ...sentences].filter((p) => !line!.includes(p))) expect(said, `${reason} | ${part}`).not.toContain(part);
    }
  });

  it('the judge finds a stamped table under its planned id as changed although the read rule hides it from the run; control: another error in its column read on a clean table is unavailable, not changed', () => {
    seed(SHOP_CHAT);
    const id = store.collectionIdOf('products')!;
    // The run reads without a chat: the read rule answers it about a stamped table as if it were not there.
    expect(store.getCollectionInfo('products', { kind: 'headless' })).toBeNull();
    expect(dataStoreJudgeColumns(store, 'products', id)).toBe('changed');
    recreate(OWNER);
    const clean = store.collectionIdOf('products')!;
    const info = vi.spyOn(store, 'getCollectionInfo').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
    expect(dataStoreJudgeColumns(store, 'products', clean)).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    info.mockRestore();
    expect(dataStoreJudgeColumns(store, 'products', clean)).toMatchObject({ keyCol: 'sku' });
  });

  it('a run planned before the id was kept takes the id its table holds when the pass starts: a store chat\'s table halts it; control: its own table writes', async () => {
    seed();
    const legacy = async (price: number): Promise<string> => {
      const runId = await planned(price);
      engineDb.getDb().prepare('UPDATE bulk_runs SET target_collection_id = NULL WHERE id = ?').run(runId);
      expect(ledger.getRunForApply(runId)!.targetCollectionId).toBeNull();
      return runId;
    };
    const control = await legacy(2);
    expect((await apply(control)).status).toBe('done');
    const runId = await legacy(3);
    recreate(SHOP_CHAT);
    expect((await apply(runId)).status).toBe('refused');
    expect(haltOf(runId)).toBe(BULK_HALT_REASONS.targetCollectionChanged);
    expect(prices()).toEqual([99, 99, 99]);
  });
});
