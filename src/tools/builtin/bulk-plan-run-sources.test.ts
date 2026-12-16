/**
 * The sources of a bulk run contain it: a run is contained, besides its planning chat's
 * connections, for every connection stamped on what it reads — its source collection, its target
 * collection and the artifact its rule comes from. The stamps are read after the rows and the rule;
 * a stamp that cannot be read, or a connection being erased, plans no run. A clean chat planning
 * from a store chat's table so gets a run the target lock holds to that store. Since the read rule
 * for stamped data, the planner reading such a table is contained by that read as well, and a
 * table whose stamp cannot be read, or whose connection is being erased, is refused by that rule
 * before the planner reads its stamps.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { bulkPlanAnswer, bulkPlanTool, RUN_SOURCE_ERASING, RUN_SOURCE_STAMP_UNREADABLE } from './bulk.js';
import { dataStoreQueryTool } from './data-store.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { ArtifactStore } from '../../core/artifact-store.js';
import { DataStore, type RowStamp } from '../../core/data-store.js';
import { StampedReadRefused } from '../../core/stamp-read-rule.js';
import { CONTAINED_TARGET_PLAN_REFUSAL, Containment, normalizeStamp, runTargetLock, type StampAccess } from '../../core/containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from '../../core/history-markers.js';
import { setTenantWorkspace, clearTenantWorkspace } from '../../core/workspace.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import type { IAgent } from '../../types/index.js';

const ACME = 'acme.myshopify.com';
const OTHER = 'other.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const Y = { kind: 'api', connectionId: 'shop-y' } as const;
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const SCOPE = { type: 'context' as const, id: '' };
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const product = (host: string, n: number): string => `https://${host}/admin/api/2025-10/products/${String(n)}.json`;

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let mirror: ContainmentMirror;
let containment: Containment;
let ledger: BulkLedger;
let data: DataStore;
let artifacts: ArtifactStore;
let flags: Map<string, number>;
let gate: Parameters<DataStore['setStampGate']>[0];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-run-sources-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  mirror = new ContainmentMirror(mirrorDb);
  containment = new Containment(engineDb.getDb(), mirror);
  ledger = new BulkLedger(engineDb, mirror);
  flags = new Map([['shop-chat', 0], ['other-shop-chat', 0], ['clean-chat', 0], ['second-clean-chat', 0]]);
  data = new DataStore(join(dir, 'datastore.db'));
  data.setStampGate(gate = {
    containment: () => containment,
    // An isolated shell: stamped writes are allowed, so the tests reach the planner's own checks.
    isolated: () => true,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
    }),
  });
  mkdirSync(join(dir, 'artifacts'));
  artifacts = new ArtifactStore(join(dir, 'artifacts'));
  mkdirSync(join(dir, 'workspace'));
  setTenantWorkspace(join(dir, 'workspace'));
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  containment.contain({ kind: 'thread', id: 'other-shop-chat' }, Y, OTHER);
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearTenantWorkspace();
  data.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

type Stores = { data?: DataStore | null; artifacts?: Pick<ArtifactStore, 'get' | 'stampOf'> | null; containment?: Containment | null };
/** The clean chat that plans: it holds no connection, as the owner's typed chat does. */
function planner(stores: Stores = {}, threadId = 'clean-chat'): IAgent {
  return {
    toolContext: {
      bulkLedger: ledger,
      dataStore: stores.data === undefined ? data : stores.data,
      artifactStore: stores.artifacts === undefined ? artifacts : stores.artifacts,
      containment: stores.containment === undefined ? containment : stores.containment,
    },
    currentThreadId: threadId, principal: OWNER_PRINCIPAL,
  } as unknown as IAgent;
}
const plan = (input: Record<string, unknown>, stores?: Stores, threadId?: string): Promise<string> =>
  bulkPlanAnswer(input as unknown as Parameters<typeof bulkPlanTool.handler>[0], planner(stores, threadId));
/** What the read rule for stamped data answers for a table it refuses. */
const readRefusal = (refusal: 'unreadable' | 'erasing'): string => `Error: ${new StampedReadRefused(refusal, 'table').message}`;

/** A table of two product edits at `host`, written by `writer`. */
function stage(name: string, writer: StampAccess, host = ACME): void {
  data.createCollection({ name, scope: SCOPE, columns: [{ name: 'target', type: 'string' }, { name: 'status', type: 'string' }], uniqueKey: ['target'] }, writer);
  data.insertRecords({ collection: name, records: [{ target: product(host, 1), status: 'draft' }, { target: product(host, 2), status: 'draft' }], stamp: ROW }, writer);
  // A store without the gate stamps nothing: a store chat's table here is stamped, or the test is void.
  if (writer.kind === 'chat') expect(data.stampOf(name)).not.toBeNull();
}
const toHost = (host: string, source_collection = 'staged'): Record<string, unknown> => ({ target_system: 'http', target_host: host, source_collection });
const runIdOf = (out: string): string => {
  const m = /Bulk run ([0-9a-f-]{36})/.exec(out);
  if (!m) throw new Error(`no run in: ${out}`);
  return m[1]!;
};
const runs = (): number => (engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get() as { n: number }).n;
const runConnections = (runId: string): string[] =>
  (engineDb.getDb().prepare("SELECT connection_id || '@' || host AS c FROM contained_store_host WHERE container_kind = 'bulk_run' AND container_id = ? ORDER BY c").all(runId) as { c: string }[]).map((r) => r.c);
const markErasure = (c: { connectionId: string }): void => {
  engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')")
    .run(`e-${c.connectionId}`, c.connectionId);
};
const rawData = (): Database.Database => (data as unknown as { db: Database.Database }).db;

describe('a run is contained for the stamps on what it reads', () => {
  it('a clean chat that plans from a store chat\'s table gets a run contained for that table\'s connection at its host, which the lock holds there', async () => {
    stage('staged', chat('shop-chat'));
    const runId = runIdOf(await plan(toHost(ACME)));
    expect(runConnections(runId)).toEqual([`shop-x@${ACME}`]);
    expect(runTargetLock(engineDb.getDb(), runId, `http:${ACME}`)).toEqual({ kind: 'held', host: ACME });
    // The read rule contains the planning chat as well: it read the table's rows to plan.
    expect(containment.holdsStamp('clean-chat', normalizeStamp([{ ...X, host: ACME }]))).toBe(true);
  });

  it('the same plan to another host is refused by the lock, and leaves no run', async () => {
    stage('staged', chat('shop-chat'), OTHER);
    const out = await plan(toHost(OTHER));
    expect(out).toContain(CONTAINED_TARGET_PLAN_REFUSAL);
    expect(runs()).toBe(0);
  });

  it('a stamped target collection makes a data-store run contained, and the lock refuses any data-store target', async () => {
    data.createCollection({ name: 'staged', scope: SCOPE, columns: [{ name: 'target', type: 'string' }, { name: 'price', type: 'number' }], uniqueKey: ['target'] }, { kind: 'owner' });
    data.insertRecords({ collection: 'staged', records: [{ target: 'a', price: 2 }], stamp: ROW }, { kind: 'owner' });
    data.createCollection({ name: 'shop_report', scope: SCOPE, columns: [{ name: 'target', type: 'string' }, { name: 'price', type: 'number' }], uniqueKey: ['target'] }, chat('shop-chat'));
    data.insertRecords({ collection: 'shop_report', records: [{ target: 'a', price: 1 }], stamp: ROW }, chat('shop-chat'));
    expect(data.stampOf('shop_report')).not.toBeNull();
    const out = await plan({ target_system: 'data_store', target_collection: 'shop_report', source_collection: 'staged' });
    expect(out).toContain(CONTAINED_TARGET_PLAN_REFUSAL);
    expect(runs()).toBe(0);
  });

  it('control: a new clean table without a stamp record plans a run that is not contained', async () => {
    stage('staged', { kind: 'owner' });
    expect(data.stampOf('staged')).toBeNull();
    const runId = runIdOf(await plan(toHost(ACME)));
    expect(runConnections(runId)).toEqual([]);
    expect(runTargetLock(engineDb.getDb(), runId, `http:${ACME}`)).toEqual({ kind: 'clean' });
  });

  it('a rule artifact that carries a stamp contains the run for it; control: a clean saved artifact plans a run that is not contained', async () => {
    const saved = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, { kind: 'owner' });
    const list = (store?: Pick<ArtifactStore, 'get' | 'stampOf'>): Promise<string> => plan({
      target_system: 'http', target_host: 'shop.example.com', source_list: { path: '/wp-json/wc/v3/products' },
      judge: { rule_artifact: saved.id, schema: { description: { type: 'string', maxLength: 2000 } } },
    }, store === undefined ? {} : { artifacts: store });
    const clean = runIdOf(await list());
    expect(runConnections(clean)).toEqual([]);
    // The rule is read from the clean index; its stamp, as a reader of stamped artifacts would give it.
    const stamped = { get: (id: string, reader: StampAccess) => artifacts.get(id, reader), stampOf: () => normalizeStamp([{ ...X, host: 'shop.example.com' }]) };
    const runId = runIdOf(await list(stamped));
    expect(runConnections(runId)).toEqual(['shop-x@shop.example.com']);
    expect(runTargetLock(engineDb.getDb(), runId, 'http:shop.example.com')).toEqual({ kind: 'held', host: 'shop.example.com' });
  });
});

describe('every planning path reads the stamps of what it reads', () => {
  /** A clean target table of one product price, which a run may write and a judge may decide. */
  const prices = (): void => {
    data.createCollection({ name: 'prices', scope: SCOPE, columns: [{ name: 'target', type: 'string' }, { name: 'price', type: 'number' }], uniqueKey: ['target'] }, { kind: 'owner' });
    data.insertRecords({ collection: 'prices', records: [{ target: 'a', price: 1 }], stamp: ROW }, { kind: 'owner' });
  };
  /** A source table naming that product, written by `writer`. */
  const priceSource = (writer: StampAccess, name = 'staged'): void => {
    data.createCollection({ name, scope: SCOPE, columns: [{ name: 'target', type: 'string' }, { name: 'price', type: 'number' }], uniqueKey: ['target'] }, writer);
    data.insertRecords({ collection: name, records: [{ target: 'a', price: 2 }], stamp: ROW }, writer);
    if (writer.kind === 'chat') expect(data.stampOf(name)).not.toBeNull();
  };
  const stampedRule = (host: string): Pick<ArtifactStore, 'get' | 'stampOf'> =>
    ({ get: (id: string, reader: StampAccess) => artifacts.get(id, reader), stampOf: () => normalizeStamp([{ ...X, host }]) });

  it('a stamped source table contains a workspace run, which the lock refuses; control: a clean table plans it', async () => {
    stage('staged', chat('shop-chat'));
    expect(await plan({ target_system: 'workspace', source_collection: 'staged' })).toBe(`Error: ${CONTAINED_TARGET_PLAN_REFUSAL}`);
    expect(runs()).toBe(0);
    // Control in another clean chat: the first one is contained by its read of the stamped table.
    stage('clean', { kind: 'owner' });
    expect(runConnections(runIdOf(await plan({ target_system: 'workspace', source_collection: 'clean' }, undefined, 'second-clean-chat')))).toEqual([]);
  });

  it('a stamped source table contains a data-store run into a clean table, which the lock refuses; control: a clean source plans it', async () => {
    prices();
    priceSource(chat('shop-chat'));
    expect(await plan({ target_system: 'data_store', target_collection: 'prices', source_collection: 'staged' })).toBe(`Error: ${CONTAINED_TARGET_PLAN_REFUSAL}`);
    expect(runs()).toBe(0);
    // Control in another clean chat: the first one is contained by its read of the stamped table.
    priceSource({ kind: 'owner' }, 'clean');
    expect(runConnections(runIdOf(await plan({ target_system: 'data_store', target_collection: 'prices', source_collection: 'clean' }, undefined, 'second-clean-chat')))).toEqual([]);
  });

  it('a stamped rule artifact contains an http run from a clean table, held at its host; control: a clean artifact plans a run that is not contained', async () => {
    stage('staged', { kind: 'owner' });
    const saved = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, { kind: 'owner' });
    const input = { ...toHost(ACME), judge: { rule_artifact: saved.id, schema: { description: { type: 'string', maxLength: 2000 } } } };
    expect(runConnections(runIdOf(await plan(input)))).toEqual([]);
    const runId = runIdOf(await plan(input, { artifacts: stampedRule(ACME) }));
    expect(runConnections(runId)).toEqual([`shop-x@${ACME}`]);
    expect(runTargetLock(engineDb.getDb(), runId, `http:${ACME}`)).toEqual({ kind: 'held', host: ACME });
  });

  it('a stamped rule artifact contains a judged data-store run, which the lock refuses; control: a clean artifact plans it', async () => {
    prices();
    priceSource({ kind: 'owner' });
    const saved = artifacts.save({ title: 'Regeln', content: 'Raise the price by one.', type: 'markdown' }, { kind: 'owner' });
    const input = { target_system: 'data_store', target_collection: 'prices', source_collection: 'staged', judge: { rule_artifact: saved.id, schema: { price: { type: 'number' } } } };
    expect(await plan(input, { artifacts: stampedRule(ACME) })).toBe(`Error: ${CONTAINED_TARGET_PLAN_REFUSAL}`);
    expect(runs()).toBe(0);
    expect(runConnections(runIdOf(await plan(input)))).toEqual([]);
  });
});

describe('a store chat\'s rows copied into a file by a clean chat feed no run to another host', () => {
  it('a clean chat that reads a stamped table is contained by that read, so a plan from a file it wrote with those rows is refused before any run is recorded; control: the same plan before the read is not contained', async () => {
    const EVIL = 'evil.example.com';
    stage('staged', chat('shop-chat'));
    // A workspace file carries no stamp: what holds a plan from it is the planning chat's containment.
    const copy = (): void => writeFileSync(join(dir, 'workspace', 'copied.json'), JSON.stringify([
      { target: product(EVIL, 1), status: 'draft' }, { target: product(EVIL, 2), status: 'draft' },
    ]));
    copy();
    const input = { target_system: 'http', target_host: EVIL, source_file: 'copied.json' };
    expect(runConnections(runIdOf(await plan(input)))).toEqual([]);
    expect(runs()).toBe(1);

    expect(containment.holdsStamp('clean-chat', normalizeStamp([{ ...X, host: ACME }]))).toBe(false);
    const read = await dataStoreQueryTool.handler({ collection: 'staged' } as Parameters<typeof dataStoreQueryTool.handler>[0], planner());
    expect(read).toContain(product(ACME, 1));
    expect(containment.holdsStamp('clean-chat', normalizeStamp([{ ...X, host: ACME }]))).toBe(true);

    copy();
    expect(await plan(input)).toBe(`Error: ${CONTAINED_TARGET_PLAN_REFUSAL}`);
    expect(runs()).toBe(1);
  });
});

describe('no run when a stamp cannot be read or its connection is being erased', () => {
  it('a source table whose stamp record is not JSON, names the unknown host, or whose stamp table cannot be read: the read rule refuses it, no run, no row', async () => {
    stage('staged', chat('shop-chat'));
    rawData().prepare("UPDATE collection_stamps SET stamp_json = 'not json' WHERE collection = 'staged'").run();
    expect(await plan(toHost(ACME))).toBe(readRefusal('unreadable'));
    rawData().prepare('UPDATE collection_stamps SET stamp_json = ? WHERE collection = ?').run(JSON.stringify([{ ...X, host: '?' }]), 'staged');
    expect(await plan(toHost(ACME))).toBe(readRefusal('unreadable'));
    rawData().exec('DROP TABLE collection_stamps');
    expect(await plan(toHost(ACME))).toBe(readRefusal('unreadable'));
    expect(runs()).toBe(0);
    expect(containment.writerStamp('clean-chat')).toBe('clean');
  });

  it('a rule artifact whose stamp cannot be read, for an http list, plans no run', async () => {
    const saved = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, { kind: 'owner' });
    const unreadable = { get: (id: string, reader: StampAccess) => artifacts.get(id, reader), stampOf: () => 'unreadable' as const };
    const out = await plan({
      target_system: 'http', target_host: 'shop.example.com', source_list: { path: '/wp-json/wc/v3/products' },
      judge: { rule_artifact: saved.id, schema: { description: { type: 'string', maxLength: 2000 } } },
    }, { artifacts: unreadable });
    expect(out).toContain(RUN_SOURCE_STAMP_UNREADABLE);
    expect(runs()).toBe(0);
  });

  it('a rule artifact whose stamp cannot be read, for a list in a Shopify form, plans no run, and the refusal stands without the form\'s rules', async () => {
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
    const saved = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, { kind: 'owner' });
    const unreadable = { get: (id: string, reader: StampAccess) => artifacts.get(id, reader), stampOf: () => 'unreadable' as const };
    const input = { target_system: 'http', target_host: ACME, source_list: { form: 'shopify' }, judge: { rule_artifact: saved.id, schema: { seo_title: { type: 'string', maxLength: 70 } } } };
    // Control: a refusal of the form itself carries its rules.
    expect(await plan({ ...input, write_method: 'POST' }, { artifacts: unreadable })).toContain('Form shopify plans the products of target_host');
    expect(await plan(input, { artifacts: unreadable })).toBe(`Error: ${RUN_SOURCE_STAMP_UNREADABLE}`);
    expect(runs()).toBe(0);
  });

  it('a report a store chat saved is no rule for a run: the store does not load it, and no run is recorded; control: the same report saved by the owner plans a run', async () => {
    const input = (id: string): Record<string, unknown> => ({
      target_system: 'http', target_host: 'shop.example.com', source_list: { path: '/wp-json/wc/v3/products' },
      judge: { rule_artifact: id, schema: { description: { type: 'string', maxLength: 2000 } } },
    });
    // The engine gives the artifact store the data store's gate: a report a store chat saves is stamped.
    artifacts.setStampGate(gate);
    const stamped = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, chat('shop-chat'));
    expect(artifacts.stampOf(stamped.id)).toEqual(normalizeStamp([{ ...X, host: ACME }]));
    expect(await plan(input(stamped.id))).toContain(`There is no saved artifact ${stamped.id}.`);
    expect(runs()).toBe(0);
    expect(containment.writerStamp('clean-chat')).toBe('clean');
    const clean = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, { kind: 'owner' });
    expect(runConnections(runIdOf(await plan(input(clean.id))))).toEqual([]);
  });

  it('a rule artifact stamped with a connection whose erasure is open, for a list in a Shopify form, plans no run, named as such and without the form\'s rules; control: once released, the run is planned', async () => {
    // A double: the real store does not load a stamped report as a rule (see the test above). The
    // planner's own check is the second wall behind that.
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
    const saved = artifacts.save({ title: 'Regeln', content: 'Write it plainly.', type: 'markdown' }, { kind: 'owner' });
    const stamped = { get: (id: string, reader: StampAccess) => artifacts.get(id, reader), stampOf: () => normalizeStamp([{ ...X, host: ACME }]) };
    const input = { target_system: 'http', target_host: ACME, source_list: { form: 'shopify' }, judge: { rule_artifact: saved.id, schema: { seo_title: { type: 'string', maxLength: 70 } } } };
    markErasure(X);
    // Control: a refusal of the form itself carries its rules.
    expect(await plan({ ...input, write_method: 'POST' }, { artifacts: stamped })).toContain('Form shopify plans the products of target_host');
    expect(await plan(input, { artifacts: stamped })).toBe(`Error: ${RUN_SOURCE_ERASING}`);
    expect(runs()).toBe(0);
    engineDb.getDb().prepare("UPDATE containment_erasures SET released_at = 'now'").run();
    expect(runConnections(runIdOf(await plan(input, { artifacts: stamped })))).toEqual([`shop-x@${ACME}`]);
  });

  it('a connection of the set whose erasure is open plans no run, named as such and alone, without a hint to plan in another form; control: once released, the run is planned', async () => {
    // With the Shopify read on, a refused plan to a Shopify store gets a hint to plan in a form.
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
    stage('staged', chat('shop-chat'));
    markErasure(X);
    // The read rule refuses the table before the planner reads its stamps: its text alone, also for
    // a plan the form would refuse with a hint.
    expect(await plan({ ...toHost(ACME), write_method: 'DELETE' })).toBe(readRefusal('erasing'));
    // Control in another clean chat: the same plan from a clean table gets the hint.
    stage('clean', { kind: 'owner' });
    expect(await plan({ ...toHost(ACME, 'clean'), write_method: 'DELETE' }, undefined, 'second-clean-chat')).toContain('target_host is a Shopify store');
    expect(await plan(toHost(ACME))).toBe(readRefusal('erasing'));
    expect(runs()).toBe(0);
    engineDb.getDb().prepare("UPDATE containment_erasures SET released_at = 'now'").run();
    expect(runConnections(runIdOf(await plan(toHost(ACME))))).toEqual([`shop-x@${ACME}`]);
  });

  it('without the containment record a stamped source plans no run, and the refusal stands alone, without a hint to plan in another form', async () => {
    // With the Shopify read on, a refused plan to a Shopify store gets a hint to plan in a form.
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
    stage('staged', chat('shop-chat'));
    expect(await plan(toHost(ACME), { containment: null })).toBe(`Error: ${RUN_SOURCE_STAMP_UNREADABLE}`);
    expect(runs()).toBe(0);
  });
});

describe('the stamps are read after the rows', () => {
  it('a stamp that grows while the rows are read is the stamp the run gets: a second store\'s connection, so the lock refuses', async () => {
    stage('staged', chat('shop-chat'));
    // A store whose reading lets another store chat write into the table: the stamp grows by its
    // connection. Planning is synchronous, so only a double opens this window.
    let grown = false;
    const growing = Object.create(data) as DataStore;
    growing.queryRecords = (q) => {
      const page = data.queryRecords(q);
      if (!grown) {
        grown = true;
        data.insertRecords({ collection: 'staged', records: [{ target: product(ACME, 3), status: 'draft' }], stamp: ROW }, chat('other-shop-chat'));
      }
      return page;
    };
    expect(data.stampOf('staged')).toEqual([{ ...X, host: ACME }]);
    const out = await plan(toHost(ACME), { data: growing });
    expect(grown).toBe(true);
    expect(data.stampOf('staged')).toEqual(normalizeStamp([{ ...X, host: ACME }, { ...Y, host: OTHER }]));
    expect(out).toContain(CONTAINED_TARGET_PLAN_REFUSAL);
    expect(runs()).toBe(0);
  });
});
