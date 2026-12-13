/**
 * The erasure of a store connection stops its bulk runs before it deletes them: a trigger nobody
 * holds is removed at once, a run whose trigger is held is asked to stop (or its preview halted)
 * and the run waits for the lease to go, bounded, without counting the wait as an attempt. A run
 * it stopped whose rollback did not complete is counted for the owner. Real engine.db (bulk
 * ledger, triggers, containment) and a real history.db.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { Containment, containRunFromRun } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { registerThreadContentSinks } from './thread-erasure.js';
import { bulkTriggerIds, registerStoreErasureSinks } from './store-erasure-sinks.js';
import { TriggerStore } from './trigger-store.js';
import { BULK_HALT_REASONS, BulkLedger } from './bulk-ledger.js';
import { erasureBulkLedger } from './store-erasure-bulk.js';
import {
  BULK_LEASE_WAIT_MS, BULK_STOP, ContainmentErasure, E6_MAX_ATTEMPTS, setContainmentErasureForTests, type ErasureBulkFence,
} from './containment-erasure.js';
import type { SecretStoreLike } from '../types/index.js';

const X = 'shop-acme';
const Y = 'shop-other';
const X_TOKEN = 'at-acme-1';
const xAccess = 'SHOP_ACME_ACCESS_TOKEN';
const T0 = Date.parse('2026-12-13T08:00:00.000Z');

function storeProfile(id: string, shop: string, written: readonly { name: string; fp: string }[] = []): ApiProfile {
  return {
    id, name: id, base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
    ...(written.length > 0 ? { oauth_grant: { written: [...written] } } : {}),
  } as ApiProfile;
}

let dir: string;
let engine: EngineDb;
let history: RunHistory;
let threads: ThreadStore;
let prompts: PromptStore;
let mirror: ContainmentMirror;
let containment: Containment;
let store: ApiStore;
let ledger: BulkLedger;
let vault: Map<string, string>;
let clock: number;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

function secrets(): SecretStoreLike {
  return {
    resolve: (k: string) => vault.get(k) ?? null,
    explainUnresolved: () => undefined,
    deleteSecret: (k: string) => vault.delete(k),
  } as unknown as SecretStoreLike;
}

function registry(): ContainedSinkRegistry {
  const r = new ContainedSinkRegistry();
  registerThreadContentSinks(r, {
    knowledgeLayer: () => ({ markThreadDeleted: () => 1 }),
    durableStore: async () => null,
    threadStore: () => threads,
    promptStore: () => prompts,
    env: { LYNOX_DEBUG_WIRE_SINK: join(dir, 'none'), LYNOX_DEBUG_WIRE_RAW_SINK: join(dir, 'none-raw') },
  });
  registerStoreErasureSinks(r, {
    triggers: () => new TriggerStore(engine),
    bulkLedger: () => ({ forgetOutliers: (ids: readonly string[]) => ids.length }),
  });
  return r;
}

function fence(): ErasureBulkFence {
  return { triggers: new TriggerStore(engine), ledger: erasureBulkLedger(ledger) };
}

function erasureWith(opts: { sinks?: ContainedSinkRegistry | null; bulk?: (() => ErasureBulkFence | null) } = {}): ContainmentErasure {
  const reg = opts.sinks === undefined ? registry() : opts.sinks;
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore: () => store, containment: () => containment, secretStore: () => secrets(),
    runs: () => null, waitBoundMs: 30, historyDb: () => history.getDb(), sinks: () => reg,
    bulk: opts.bulk ?? fence, now: () => new Date(clock),
  });
}

/** A bulk run contained for `connectionId` in `phase`, with its target and both triggers. */
function bulkRun(id: string, connectionId: string, phase: string): void {
  const db = engine.getDb();
  db.prepare("INSERT INTO bulk_runs (id, created_at, rule_hash, target_system, undo, phase) VALUES (?, '2026-12-01 00:00:00', 'h', 'external', 'restorable', ?)").run(id, phase);
  db.prepare("INSERT INTO bulk_targets (run_id, seq, target_key, change, before) VALUES (?, 1, 'products/1', 'update', 'before')").run(id);
  for (const tid of bulkTriggerIds(id)) db.prepare('INSERT INTO triggers (id, title) VALUES (?, ?)').run(tid, tid);
  containment.contain({ kind: 'bulk_run', id }, { kind: 'api', connectionId });
}

/** A loop holds the run's trigger (`which`) until `untilMs`. */
function hold(runId: string, untilMs: number, which: 0 | 1 = 0): void {
  engine.getDb().prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?')
    .run('worker-1', new Date(untilMs).toISOString(), new Date(clock).toISOString(), bulkTriggerIds(runId)[which]);
}

function letGo(runId: string): void {
  for (const t of bulkTriggerIds(runId)) engine.getDb().prepare('UPDATE triggers SET lease_holder = NULL, lease_until = NULL WHERE id = ?').run(t);
}

const count = (sql: string, ...args: unknown[]): number => (engine.getDb().prepare(sql).get(...args) as { n: number }).n;
const triggersOf = (runId: string): number => count(`SELECT COUNT(*) AS n FROM triggers WHERE id IN (?, ?)`, ...bulkTriggerIds(runId));
const runRows = (runId: string): number => count('SELECT COUNT(*) AS n FROM bulk_runs WHERE id = ?', runId);
const row = (id: string): { phase: string; state: string; attempts: number; released_at: string | null } =>
  engine.getDb().prepare('SELECT phase, state, attempts, released_at FROM containment_erasures WHERE id = ?').get(id) as never;

async function begin(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-bulk-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  containment = new Containment(engine.getDb(), mirror);
  ledger = new BulkLedger(engine, null);
  store = new ApiStore();
  store.setConnectionStore(new ConnectionStore(engine));
  expect(store.save(storeProfile(X, 'acme', [{ name: xAccess, fp: tokenFingerprint(X_TOKEN) }]))).toMatchObject({ ok: true });
  expect(store.save(storeProfile(Y, 'other'))).toMatchObject({ ok: true });
  vault = new Map([[xAccess, X_TOKEN], ['S_CID', 'cid'], ['S_CSECRET', 'csecret']]);
  clock = T0;
  restoreSwitch = setContainmentErasureForTests(true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderr.mockRestore();
  restoreSwitch();
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the bulk runs, stopped before they are deleted', () => {
  it('removes the triggers nobody holds when it stops what runs, before any sink, and leaves another store\'s', async () => {
    bulkRun('bulk-x', X, 'previewed');
    bulkRun('bulk-y', Y, 'previewed');
    // No sinks: the run stops at `enumerated`, so only the stop step can have removed them.
    const id = await begin(erasureWith({ sinks: null }));
    expect(row(id).phase).toBe('enumerated');
    expect(triggersOf('bulk-x')).toBe(0);
    expect(runRows('bulk-x')).toBe(1);
    expect(triggersOf('bulk-y')).toBe(2);
    expect(stderr.mock.calls.some((c) => String(c[0]).includes('waits at bulk'))).toBe(false);
  });

  it('asks a run that writes under a held lease to stop, deletes nothing while it holds it, and erases it once the lease goes', async () => {
    bulkRun('bulk-x', X, 'writing');
    hold('bulk-x', T0 + 2 * 60_000);
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ phase: 'aborting', state: 'running', attempts: 0, released_at: null });
    expect(ledger.isStopRequested('bulk-x')).toBe(true);
    expect(runRows('bulk-x')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ?', 'bulk-x')).toBe(1);
    // The idle preview trigger went at once; the held write trigger stays with its holder.
    expect(triggersOf('bulk-x')).toBe(1);
    expect(e.view(id)?.steps[BULK_STOP]).toEqual({ state: 'pending', count: 1 });
    expect(stderr.mock.calls.some((c) => String(c[0]).includes(`containment erasure ${id}: waits at bulk`))).toBe(true);

    letGo('bulk-x');
    clock += 60_000;
    await e.runOnce(id);
    expect(row(id)).toMatchObject({ phase: 'done', state: 'done' });
    expect(runRows('bulk-x')).toBe(0);
    expect(triggersOf('bulk-x')).toBe(0);
    expect(e.view(id)?.steps[BULK_STOP]).toEqual({ state: 'done', count: 1 });
    expect(e.view(id)?.bulkRunsNotRolledBack).toBe(0);
  });

  it('halts a preview that reads under a held lease, by the credential the mark now refuses', async () => {
    bulkRun('bulk-x', X, 'planned');
    hold('bulk-x', T0 + 15 * 60_000, 1);
    const id = await begin(erasureWith());
    expect(row(id).phase).toBe('aborting');
    expect(ledger.haltReasonOf('bulk-x')).toBe(BULK_HALT_REASONS.credential);
  });

  it('goes on at once past a lease that lapsed', async () => {
    bulkRun('bulk-x', X, 'writing');
    hold('bulk-x', T0 - 1);
    const id = await begin(erasureWith());
    expect(row(id)).toMatchObject({ phase: 'done', state: 'done' });
    expect(runRows('bulk-x')).toBe(0);
    expect(ledger.isStopRequested('bulk-x')).toBe(false);
  });

  it('does not count the wait as an attempt: a lease held through more sweeps than the attempts allow leaves the run running', async () => {
    bulkRun('bulk-x', X, 'writing');
    hold('bulk-x', T0 + BULK_LEASE_WAIT_MS * 2);
    const e = erasureWith();
    const id = await begin(e);
    for (let i = 0; i < E6_MAX_ATTEMPTS + 1; i++) {
      clock += 60_000;
      await e.runOnce(id);
    }
    expect(row(id)).toMatchObject({ phase: 'aborting', state: 'running', attempts: 0 });
    expect(runRows('bulk-x')).toBe(1);
  });

  it('past the wait from the mark, erases the run with its triggers even while a loop still holds the lease', async () => {
    bulkRun('bulk-x', X, 'writing');
    hold('bulk-x', T0 + BULK_LEASE_WAIT_MS * 2);
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id).phase).toBe('aborting');
    clock = T0 + BULK_LEASE_WAIT_MS;
    await e.runOnce(id);
    expect(row(id)).toMatchObject({ phase: 'done', state: 'done' });
    expect(runRows('bulk-x')).toBe(0);
    expect(triggersOf('bulk-x')).toBe(0);
  });

  it('counts for the owner a run it stopped whose rollback did not complete, and no other', async () => {
    bulkRun('bulk-x', X, 'writing');
    bulkRun('bulk-x2', X, 'writing');
    bulkRun('bulk-y', Y, 'writing');
    hold('bulk-x', T0 + 2 * 60_000);
    hold('bulk-x2', T0 + 2 * 60_000);
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id).phase).toBe('aborting');
    // The loops end the runs by the stop: one rolls back in full, one cannot (its attach is refused).
    const db = engine.getDb();
    db.prepare('UPDATE bulk_runs SET halt_reason = ? WHERE id = ?').run(BULK_HALT_REASONS.atomicStoppedRollbackIncomplete, 'bulk-x');
    db.prepare('UPDATE bulk_runs SET halt_reason = ? WHERE id = ?').run(BULK_HALT_REASONS.atomicStoppedRolledBack, 'bulk-x2');
    db.prepare('UPDATE bulk_runs SET halt_reason = ? WHERE id = ?').run(BULK_HALT_REASONS.atomicStoppedRollbackIncomplete, 'bulk-y');
    letGo('bulk-x');
    letGo('bulk-x2');
    await e.runOnce(id);
    expect(row(id).state).toBe('done');
    expect(e.view(id)?.bulkRunsNotRolledBack).toBe(1);
    expect(e.view(id)?.steps[BULK_STOP]).toEqual({ state: 'done', count: 2 });
  });

  it('refuses an undo of one of the runs planned while the mark holds', async () => {
    bulkRun('bulk-x', X, 'writing');
    hold('bulk-x', T0 + 2 * 60_000);
    const id = await begin(erasureWith());
    expect(row(id).phase).toBe('aborting');
    expect(() => containRunFromRun(engine.getDb(), 'bulk-x', 'undo-of-x')).toThrow(/being erased/);
    expect(count("SELECT COUNT(*) AS n FROM contained WHERE container_id = 'undo-of-x'")).toBe(0);
  });

  it('without the ledger still removes idle triggers and waits on a held one', async () => {
    bulkRun('bulk-x', X, 'writing');
    hold('bulk-x', T0 + 2 * 60_000);
    const id = await begin(erasureWith({ bulk: () => ({ triggers: new TriggerStore(engine), ledger: null }) }));
    expect(row(id).phase).toBe('aborting');
    expect(triggersOf('bulk-x')).toBe(1);
    expect(ledger.isStopRequested('bulk-x')).toBe(false);
  });
});

describe('a trigger removed only while nobody holds it', () => {
  it('answers held, removed and absent, and keeps a held trigger', () => {
    bulkRun('bulk-x', X, 'writing');
    const [write, preview] = bulkTriggerIds('bulk-x');
    hold('bulk-x', T0 + 60_000);
    const triggers = new TriggerStore(engine);
    const now = new Date(T0).toISOString();
    expect(triggers.removeIdle(write, now)).toBe('held');
    expect(triggers.removeIdle(preview, now)).toBe('removed');
    expect(triggers.removeIdle(preview, now)).toBe('absent');
    expect(triggers.removeIdle(write, new Date(T0 + 60_000).toISOString())).toBe('removed');
    expect(triggers.removeIdle('', now)).toBe('absent');
  });
});
