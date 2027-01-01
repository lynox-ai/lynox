/**
 * The erasure of a store connection's contained data, from the sinks to the end: the bulk runs
 * and what hangs on them in engine.db, the profile removed with its record, its tokens out of the
 * vault, the mark released. A run that keeps stopping short ends `failed` with the step named and
 * its mark set, until the owner retries it. Real engine.db (connections, bulk ledger tables,
 * triggers, audit rows) and a real history.db.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** A rename the file system refuses, at one exact path: the cleanup's rename into its quarantine name. */
const fsFault = vi.hoisted(() => ({ renameFrom: null as string | null }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const renameSync = ((...args: Parameters<typeof real.renameSync>) => {
    if (fsFault.renameFrom !== null && String(args[0]) === fsFault.renameFrom) throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
    real.renameSync(...args);
  }) as typeof real.renameSync;
  return { ...real, default: { ...real, renameSync }, renameSync };
});
import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { Containment, type ScrubRunStopper } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { ContainedSinkRegistry, type ContainedSink } from './contained-sinks.js';
import { eraseThreads, registerThreadContentSinks, threadErasureIds } from './thread-erasure.js';
import { STORE_ERASURE_SINKS, bulkTriggerIds, registerStoreErasureSinks } from './store-erasure-sinks.js';
import { TriggerStore } from './trigger-store.js';
import { ContainmentErasure, E6_MAX_ATTEMPTS, FLAT_FILES, setContainmentErasureForTests, storeErasureFilesStatus, sweepFlatFiles, type ErasureApiStore } from './containment-erasure.js';
import type { SecretStoreLike } from '../types/index.js';

const NO_LIVE_RUNS: ScrubRunStopper = { activeIn: () => [], abortThreads: () => [], isActive: () => false };

const X = 'shop-acme';
const Y = 'shop-other';
const X_TOKEN = 'at-acme-1';
const CONTENT = 'store-content-77a1';
const BULK_CONTENT = 'bulk-before-3c9e';

function storeProfile(id: string, shop: string, written: readonly { name: string; fp: string }[] = [], client: readonly [string, string] = ['S_CID', 'S_CSECRET']): ApiProfile {
  return {
    id, name: id, base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: client[0], client_secret_key: client[1] } },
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
let vault: Map<string, string>;
let vaultDeletes: boolean;
let forgotten: string[];
let failing: boolean;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

const xAccess = 'SHOP_ACME_ACCESS_TOKEN';

function secrets(): SecretStoreLike {
  const s = {
    resolve: (k: string) => vault.get(k) ?? null,
    explainUnresolved: () => undefined,
    ...(vaultDeletes ? { deleteSecret: (k: string) => vault.delete(k) } : {}),
  };
  return s as unknown as SecretStoreLike;
}

/** A history.db sink that throws every time: the history transaction never commits. */
const historyStuck: ContainedSink = {
  name: 'history-stuck', reads: ['threads'], target: { kind: 'tx', db: 'history' },
  erase: () => { throw new Error('history busy'); },
};

/** A sink that throws while `failing` holds. */
const flaky: ContainedSink = {
  name: 'flaky-files', reads: ['threads'], target: { kind: 'afterCommit' },
  afterCommit: () => { if (failing) throw new Error('disk gone'); },
};

function registry(extra: readonly ContainedSink[] = []): ContainedSinkRegistry {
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
    bulkLedger: () => ({ forgetOutliers: (ids: readonly string[]) => { forgotten.push(...ids); return ids.length; } }),
  });
  for (const s of extra) r.register(s);
  return r;
}

function erasureWith(reg: ContainedSinkRegistry = registry(), apiStore: () => ErasureApiStore | null = () => store, onFailed?: (id: string) => void): ContainmentErasure {
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore, containment: () => containment, secretStore: () => secrets(),
    runs: () => null, waitBoundMs: 30, historyDb: () => history.getDb(), sinks: () => reg, onFailed,
  });
}

/** A chat contained for `connectionId`, with a run, and a bulk run contained for it, its target, probe and triggers. */
function containedWork(t: string, connectionId: string, bulkRun: string): { run: string } {
  threads.createThread(t, { title: t });
  containment.contain({ kind: 'thread', id: t }, { kind: 'api', connectionId }, 'acme.myshopify.com');
  const run = history.insertRun({ sessionId: t, taskText: `${CONTENT}-${t}`, modelTier: 'sonnet', modelId: 'm' });
  const db = engine.getDb();
  db.prepare("INSERT INTO bulk_runs (id, created_at, rule_hash, target_system, undo, phase) VALUES (?, '2026-12-01 00:00:00', 'h', 'external', 'restorable', 'previewed')").run(bulkRun);
  db.prepare("INSERT INTO bulk_targets (run_id, seq, target_key, change, before) VALUES (?, 1, 'products/1', 'update', ?)").run(bulkRun, `${BULK_CONTENT}-${bulkRun}`);
  db.prepare("INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, 'PUT', 'products', ?, '2026-12-01')").run(`${bulkRun}.example`, bulkRun);
  for (const tid of bulkTriggerIds(bulkRun)) db.prepare('INSERT INTO triggers (id, title) VALUES (?, ?)').run(tid, tid);
  containment.contain({ kind: 'bulk_run', id: bulkRun }, { kind: 'api', connectionId }, 'acme.myshopify.com');
  db.prepare("INSERT INTO audit_log (ts, actor_kind, action, target, phase, correlation_id, run_id) VALUES ('2026-12-01', 'owner', 'http:get', ?, 'done', 'c', ?)").run(`GET https://${t}.myshopify.com/x`, run);
  // The bulk path's own trail: recorded under the bulk run's id, not a chat run's.
  db.prepare("INSERT INTO audit_log (ts, actor_kind, action, target, phase, correlation_id, run_id) VALUES ('2026-12-01', 'mandate', 'bulk:read', ?, 'done', 'c', ?)").run(`GET https://${bulkRun}.example/products`, bulkRun);
  return { run };
}

const count = (sql: string, ...args: unknown[]): number => (engine.getDb().prepare(sql).get(...args) as { n: number }).n;
const openMarks = (): number => count('SELECT COUNT(*) AS n FROM containment_erasures WHERE released_at IS NULL');
const row = (id: string): { phase: string; state: string; failed_step: string | null; attempts: number; profile_snapshot: string | null; released_at: string | null } =>
  engine.getDb().prepare('SELECT phase, state, failed_step, attempts, profile_snapshot, released_at FROM containment_erasures WHERE id = ?').get(id) as never;

/** The store, with X's profile read back as `reshape` makes it: a stored row is not checked against its type. */
function storeReading(reshape: (p: ApiProfile) => unknown): ErasureApiStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'storedProfile') {
        return (cid: string) => {
          const p = target.storedProfile(cid);
          return p !== undefined && cid === X ? reshape(p) as ApiProfile : p;
        };
      }
      const v: unknown = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

async function begin(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-finish-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  // No chat run is live, so the erasure's host step closes the connection's hosts before the release.
  containment = new Containment(engine.getDb(), mirror, () => NO_LIVE_RUNS);
  store = new ApiStore();
  store.setConnectionStore(new ConnectionStore(engine));
  // The cleanup's directory, absent here: the erasure's files step finds it empty.
  store.configureFlatFilePass({ apisDir: join(dir, 'apis'), dataDir: dir, startState: 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
  expect(store.save(storeProfile(X, 'acme', [{ name: xAccess, fp: tokenFingerprint(X_TOKEN) }]))).toMatchObject({ ok: true });
  expect(store.save(storeProfile(Y, 'other'))).toMatchObject({ ok: true });
  vault = new Map([[xAccess, X_TOKEN], ['S_CID', 'cid'], ['S_CSECRET', 'csecret']]);
  vaultDeletes = true;
  forgotten = [];
  failing = false;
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

describe('a store connection\'s erasure runs to the end', () => {
  it('deletes X\'s bulk runs with their targets, probes and triggers, and the audit rows of its chat and bulk runs; Y\'s stay', async () => {
    const x = containedWork('t-x', X, 'bulk-x');
    const y = containedWork('t-y', Y, 'bulk-y');
    const id = await begin(erasureWith());
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = 'bulk-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM bulk_host_probes WHERE run_id = 'bulk-x'")).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM triggers WHERE id IN (?, ?)', ...bulkTriggerIds('bulk-x'))).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM audit_log WHERE run_id = ?', x.run)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE run_id = 'bulk-x'")).toBe(0);
    expect(forgotten).toEqual(['bulk-x']);
    // Y's: every row as it was.
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-y'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = 'bulk-y'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM bulk_host_probes WHERE run_id = 'bulk-y'")).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM triggers WHERE id IN (?, ?)', ...bulkTriggerIds('bulk-y'))).toBe(2);
    expect(count('SELECT COUNT(*) AS n FROM audit_log WHERE run_id = ?', y.run)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE run_id = 'bulk-y'")).toBe(1);
    // The contained rows stay as the ids-only record, X's bulk run's too.
    expect(count("SELECT COUNT(*) AS n FROM contained WHERE container_kind = 'bulk_run' AND container_id = 'bulk-x'")).toBe(1);
  });

  it('removes the profile with its record, takes its token out of the vault, keeps the owner\'s own credentials and releases the mark', async () => {
    containedWork('t-x', X, 'bulk-x');
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done', profile_snapshot: null });
    expect(row(id).released_at).not.toBeNull();
    expect(openMarks()).toBe(0);
    expect(store.storedProfile(X)).toBeUndefined();
    expect(store.storedProfile(Y)).toBeDefined();
    expect(count("SELECT COUNT(*) AS n FROM connection_records WHERE connection_id = ?", X)).toBe(1);
    expect(vault.has(xAccess)).toBe(false);
    // Y names the same client credentials: they stay, and are not named as the owner's to remove.
    expect(vault.get('S_CSECRET')).toBe('csecret');
    const view = e.view(id)!;
    expect(view).toMatchObject({ state: 'done', failedStep: null, containers: { threads: 1, bulkRuns: 1 } });
    expect(view.keptInVault).toEqual([]);
    expect(view.blockingInVault).toEqual([]);
    expect(view.steps['vault']).toEqual({ state: 'done', count: 1 });
    for (const name of STORE_ERASURE_SINKS) expect(view.steps[name]?.state, name).toBe('done');
    // The owner's view carries ids, counts and states: no content, no store address.
    expect(JSON.stringify(view)).not.toMatch(new RegExp(`acme\\.myshopify|${CONTENT}|csecret|${X_TOKEN}`));
  });

  it('a profile whose delete would now leave a token behind ends failed at once, with profile, token and mark in place', async () => {
    containedWork('t-x', X, 'bulk-x');
    let asked = 0;
    // The first question is `begin`'s; an unreadable entry appears before step (5) asks again.
    const refusing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'deleteRefusal') return (...args: Parameters<ApiStore['deleteRefusal']>) => (++asked > 1 ? 'held by an unreadable entry' : target.deleteRefusal(...args));
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const id = await begin(erasureWith(registry(), () => refusing));
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'profile', attempts: 0 });
    expect(store.storedProfile(X)).toBeDefined();
    expect(vault.get(xAccess)).toBe(X_TOKEN);
    expect(openMarks()).toBe(1);
  });

  it('tells the owner once when a run ends failed, again when a retry ends failed, and not while it runs on', async () => {
    containedWork('t-x', X, 'bulk-x');
    const refusing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'deleteRefusal') return () => 'held by an unreadable entry';
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const told: string[] = [];
    // begin asks the store before the mark; the run asks the refusing one at step (5).
    let asked: ErasureApiStore = store;
    const e = erasureWith(registry(), () => asked, (id) => told.push(id));
    const begun = e.begin(X);
    if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
    asked = refusing;
    await e.runOnce(begun.id);
    expect(row(begun.id)).toMatchObject({ state: 'failed', failed_step: 'profile' });
    expect(told).toEqual([begun.id]);
    expect(e.failedOpen()).toBe(true);
    expect(e.failedFor(X)).toBe(true);
    expect(e.retryFor(X)).toBe('started');
    await e.runOnce(begun.id);
    expect(told).toEqual([begun.id, begun.id]);
    // A listener that throws does not stop the run: nothing after it reads as a run that stopped.
    const throwing = erasureWith(registry(), () => refusing, () => { throw new Error('push'); });
    expect(throwing.retryFor(X)).toBe('started');
    stderr.mockClear();
    await throwing.runOnce(begun.id);
    expect(row(begun.id)).toMatchObject({ state: 'failed', failed_step: 'profile' });
    expect(stderr.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('the run stopped'))).toEqual([]);
  });

  it('tells the owner when the last counted attempt ends a run failed', async () => {
    containedWork('t-x', X, 'bulk-x');
    const told: string[] = [];
    let asked: ErasureApiStore | null = store;
    const e = erasureWith(registry(), () => asked, (id) => told.push(id));
    const begun = e.begin(X);
    if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
    // Without a profile store step (5) stops short; one attempt before the bound, the next one ends it.
    asked = null;
    await e.runOnce(begun.id);
    engine.getDb().prepare("UPDATE containment_erasures SET attempts = ?, state = 'running', failed_step = NULL WHERE id = ?").run(E6_MAX_ATTEMPTS - 1, begun.id);
    told.length = 0;
    await e.runOnce(begun.id);
    expect(row(begun.id)).toMatchObject({ state: 'failed', attempts: E6_MAX_ATTEMPTS });
    expect(told).toEqual([begun.id]);
  });

  for (const [label, reshape] of [
    ['an auth that is null', (p: ApiProfile) => ({ ...p, auth: null })],
    ['an oauth block that is null', (p: ApiProfile) => ({ ...p, auth: { ...p.auth, oauth: null } })],
  ] as const) {
    it(`a stored profile with ${label} is erased all the same: profile removed, its recorded token purged, done`, async () => {
      containedWork('t-x', X, 'bulk-x');
      const e = erasureWith(registry(), () => storeReading(reshape));
      const id = await begin(e);
      expect(row(id)).toMatchObject({ state: 'done', failed_step: null, profile_snapshot: null });
      expect(store.storedProfile(X)).toBeUndefined();
      expect(vault.has(xAccess)).toBe(false);
      expect(openMarks()).toBe(0);
    });
  }

  it('names the client credentials only this connection used as the owner\'s to remove, and keeps them', async () => {
    expect(store.save(storeProfile(X, 'acme', [{ name: xAccess, fp: tokenFingerprint(X_TOKEN) }], ['X_CID', 'X_CSECRET']))).toMatchObject({ ok: true });
    vault.set('X_CID', 'xcid');
    vault.set('X_CSECRET', 'xsecret');
    containedWork('t-x', X, 'bulk-x');
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id).state).toBe('done');
    expect(e.view(id)!.keptInVault).toEqual(['X_CID', 'X_CSECRET']);
    expect(vault.get('X_CSECRET')).toBe('xsecret');
    expect(vault.has(xAccess)).toBe(false);
  });

  it('a bulk run of another store that a run of X superseded stays: the erasure follows no link out of X\'s runs', async () => {
    containedWork('t-x', X, 'bulk-x');
    containedWork('t-y', Y, 'bulk-y');
    // The instance holds one judged run at a time, across stores: starting X's ended Y's.
    engine.getDb().prepare("UPDATE bulk_runs SET phase = 'aborted', superseded_by = 'bulk-x' WHERE id = 'bulk-y'").run();
    const id = await begin(erasureWith());
    expect(row(id).state).toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-y' AND superseded_by IS NULL")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = 'bulk-y'")).toBe(1);
  });

  it('a run resumed after the profile went purges its tokens from the snapshot it took', async () => {
    containedWork('t-x', X, 'bulk-x');
    // The grant names the store it was bound to; the snapshot must not keep that.
    const e = erasureWith(registry(), () => storeReading((p) => ({
      ...p,
      oauth_grant: {
        ...p.oauth_grant, bound_shop_host: 'acme.myshopify.com', store_binding: 'shopify:acme.myshopify.com',
        account: { label: 'Acme Store Owner', source: 'store-origin' },
      },
    })));
    let crashed = false;
    e.seams.onPhase = (_id, phase) => {
      if (phase === 'profile_removed' && !crashed) { crashed = true; throw new Error('process ended'); }
    };
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed' });
    // Only what the vault step reads: no address, no endpoints, no description, and not the
    // preset parameters that name the store.
    expect(Object.keys(JSON.parse(row(id).profile_snapshot!) as object).sort()).toEqual(['auth', 'id', 'oauth_grant']);
    expect(row(id).profile_snapshot).not.toMatch(/preset_params|token_url|myshopify|"shop"|bound_shop_host|store_binding|"account"|Acme Store Owner/);
    expect((JSON.parse(row(id).profile_snapshot!) as { oauth_grant: object }).oauth_grant).toEqual({ written: [{ name: xAccess, fp: tokenFingerprint(X_TOKEN) }] });
    expect(store.storedProfile(X)).toBeUndefined();
    expect(vault.get(xAccess)).toBe(X_TOKEN);
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', profile_snapshot: null });
    expect(vault.has(xAccess)).toBe(false);
  });
});

describe('what was erased is gone from the files, not only from the queries', () => {
  it('neither engine.db nor history.db nor their write-ahead logs hold X\'s content after done; Y\'s is still there', async () => {
    containedWork('t-x', X, 'bulk-x');
    containedWork('t-y', Y, 'bulk-y');
    const id = await begin(erasureWith());
    expect(row(id).state).toBe('done');
    const bytes = (f: string): string => (existsSync(f) ? readFileSync(f).toString('latin1') : '');
    const engineFiles = bytes(join(dir, 'engine.db')) + bytes(join(dir, 'engine.db-wal'));
    expect(engineFiles).not.toContain(`${BULK_CONTENT}-bulk-x`);
    expect(engineFiles).not.toContain('bulk-x.example');
    expect(engineFiles).not.toContain('t-x.myshopify.com');
    expect(engineFiles).toContain(`${BULK_CONTENT}-bulk-y`);
    expect(engineFiles).toContain('t-y.myshopify.com');
    const historyFiles = bytes(join(dir, 'history.db')) + bytes(join(dir, 'history.db-wal'));
    expect(historyFiles).not.toContain(`${CONTENT}-t-x`);
    expect(historyFiles).toContain(`${CONTENT}-t-y`);
    expect(bytes(join(dir, 'engine.db-wal'))).toBe('');
    expect(bytes(join(dir, 'history.db-wal'))).toBe('');
  });
});

describe('a run that stops after engine.db\'s contents went folds its log', () => {
  it('a history transaction that keeps failing: engine.db\'s write-ahead log holds none of X\'s deleted bulk content', async () => {
    containedWork('t-x', X, 'bulk-x');
    const e = erasureWith(registry([historyStuck]));
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'engine_done', attempts: 1 });
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-x'")).toBe(0);
    const bytes = (f: string): string => (existsSync(f) ? readFileSync(f).toString('latin1') : '');
    expect(bytes(join(dir, 'engine.db-wal'))).toBe('');
    expect(bytes(join(dir, 'engine.db'))).not.toContain(`${BULK_CONTENT}-bulk-x`);
  });
});

describe('a run that keeps stopping short ends failed, and the owner retries it', () => {
  it('a sink failing every attempt: failed with its name after the last attempt, the mark kept; a retry once it works finishes', async () => {
    containedWork('t-x', X, 'bulk-x');
    failing = true;
    const e = erasureWith(registry([flaky]));
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', attempts: 1 });
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'flaky-files', attempts: E6_MAX_ATTEMPTS });
    expect(openMarks()).toBe(1);
    // A failed run is left alone by the sweep, and its connection stays fenced.
    await e.resumeOpen();
    expect(row(id).attempts).toBe(E6_MAX_ATTEMPTS);
    expect(store.storedProfile(X)).toBeDefined();
    expect(e.begin(X)).toEqual({ kind: 'existing', id });
    failing = false;
    expect(e.retry(id)).toBe('started');
    await e.runOnce(id);
    expect(row(id)).toMatchObject({ state: 'done', failed_step: null });
    expect(openMarks()).toBe(0);
  });

  it('a vault that cannot delete: failed at the vault with the profile gone and the mark kept', async () => {
    containedWork('t-x', X, 'bulk-x');
    vaultDeletes = false;
    const e = erasureWith();
    const id = await begin(e);
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'vault', phase: 'profile_removed' });
    expect(store.storedProfile(X)).toBeUndefined();
    expect(vault.get(xAccess)).toBe(X_TOKEN);
    expect(openMarks()).toBe(1);
    // The contents are gone already, and so are their old pages in the logs: a run stopped short folds them.
    const wal = (f: string): string => (existsSync(f) ? readFileSync(f).toString('latin1') : '');
    expect(wal(join(dir, 'engine.db-wal'))).toBe('');
    expect(wal(join(dir, 'history.db-wal'))).toBe('');
    vaultDeletes = true;
    expect(e.retry(id)).toBe('started');
    await e.runOnce(id);
    expect(row(id).state).toBe('done');
    expect(vault.has(xAccess)).toBe(false);
  });

  it('a token written under the connection\'s slot after its exchange is not the snapshot\'s to take: the run stays at the vault', async () => {
    containedWork('t-x', X, 'bulk-x');
    // A later connect wrote a new value under the slot; its fingerprint is not the recorded one.
    vault.set(xAccess, 'at-acme-late');
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 1 });
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'vault' });
    expect(vault.get(xAccess)).toBe('at-acme-late');
    expect(openMarks()).toBe(1);
    // The owner reads which name holds it, to remove it before a retry.
    expect(e.view(id)!.blockingInVault).toEqual([xAccess]);
  });

  it('a step that throws is logged by its name, counts as an attempt of that step, and ends failed after the last one', async () => {
    containedWork('t-x', X, 'bulk-x');
    let throwing = true;
    const throwingStore = new Proxy(store, {
      get(target, prop, receiver) {
        // `begin` reads the profile before the mark; the throw comes at step (5).
        if (prop === 'storedProfile') return (cid: string) => { if (throwing && cid === X && row0 !== undefined) throw new Error('store gone'); return target.storedProfile(cid); };
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    let row0: string | undefined;
    const e = erasureWith(registry(), () => throwingStore);
    const begun = e.begin(X);
    if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
    row0 = begun.id;
    await e.runOnce(row0);
    expect(row(row0)).toMatchObject({ state: 'running', attempts: 1 });
    // The cause is in the log, by its name only.
    expect(stderr.mock.calls.some(([line]) => String(line).includes(`containment erasure ${row0}: the run stopped (Error)`))).toBe(true);
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(row0)).toMatchObject({ state: 'failed', failed_step: 'profile', attempts: E6_MAX_ATTEMPTS });
    throwing = false;
    expect(e.retry(row0)).toBe('started');
    await e.runOnce(row0);
    expect(row(row0).state).toBe('done');
  });

  it('retry answers for a run it cannot retry', async () => {
    containedWork('t-x', X, 'bulk-x');
    const e = erasureWith();
    expect(e.retry('no-such-run')).toBe('not_found');
    const id = await begin(e);
    expect(e.retry(id)).toBe('not_failed');
    expect(e.view('no-such-run')).toBeUndefined();
  });
});

describe('a user\'s delete of one chat runs none of these sinks', () => {
  it('leaves the bulk runs and audit rows, and needs no engine.db', async () => {
    const x = containedWork('t-x', X, 'bulk-x');
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), ['t-x'], ['bulk-x']),
    });
    expect(result.ok).toBe(true);
    for (const name of STORE_ERASURE_SINKS) expect(result.sinks.some((o) => o.name === name), name).toBe(false);
    expect(threads.getThread('t-x')).toBeUndefined();
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-x'")).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM audit_log WHERE run_id = ?', x.run)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE run_id = 'bulk-x'")).toBe(1);
    expect(forgotten).toEqual([]);
  });
});

/**
 * The `files` step: the profile files from before engine.db may hold the erased connection's
 * profile, so the run is not done while the profile directory holds an entry; it goes on by itself
 * once the directory is empty.
 */
describe('a store connection\'s erasure and the profile files from before engine.db', () => {
  const apis = (): string => join(dir, 'apis');
  /** The store's cleanup pass, wired as the boot wires it, with the import recorded done. */
  const wirePass = (): void => {
    new ConnectionStore(engine).setFlatImportState('done', new Date());
    store.configureFlatFilePass({ apisDir: apis(), dataDir: dir, startState: 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
  };
  /** A file in apis/ holding a profile with the id `id`. */
  const plant = (id: string, file = `${id}.json`): string => {
    mkdirSync(apis(), { recursive: true });
    const path = join(apis(), file);
    writeFileSync(path, JSON.stringify({ ...storeProfile(id, 'acme'), id }));
    return path;
  };
  const sink = (id: string): { state: string; count: number; code?: string | null } | undefined =>
    (JSON.parse((engine.getDb().prepare('SELECT sinks_json FROM containment_erasures WHERE id = ?').get(id) as { sinks_json: string }).sinks_json) as Record<string, { state: string; count: number; code?: string | null }>)[FLAT_FILES];
  /** One erasure sweep's first part, as the engine runs it. */
  const sweep = (e: ContainmentErasure): void => { sweepFlatFiles(store, e); };
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  // Claims that the connection's data is gone, in either language.
  const CLAIMS = /\b(erased|deleted|wiped|purged|destroyed|gelöscht|entfernt|vernichtet|getilgt)\b/i;

  afterEach(() => {
    fsFault.renameFrom = null;
  });

  it('a file of the removed id that cannot be deleted holds the run: pending at files with the count and the code, failed at files after the last attempt; once it can go, one sweep deletes it and the run is done', async () => {
    wirePass();
    containedWork('t-x', X, 'bulk-x');
    const path = plant(X, 'old.json');
    // The file system refuses the rename: the pass cannot delete.
    fsFault.renameFrom = path;
    const told: string[] = [];
    const e = erasureWith(registry(), () => store, (failedId) => told.push(failedId));
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'vault_purged' });
    expect(sink(id)).toEqual({ state: 'pending', count: 1, code: 'EACCES' });
    expect(openMarks()).toBe(1);
    for (let i = 0; i < E6_MAX_ATTEMPTS; i++) await e.runOnce(id);
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'files' });
    // Told too: the sweep starts it again only once the directory is empty, which may need the owner.
    expect(told).toEqual([id]);

    fsFault.renameFrom = null;
    sweep(e);
    await settle();
    expect(existsSync(path)).toBe(false);
    expect(row(id)).toMatchObject({ state: 'done', failed_step: null });
    expect(row(id).released_at).not.toBeNull();
    expect(sink(id)).toEqual({ state: 'done', count: 0, code: null });
  });

  it('a store never told its profile directory holds the run at files: no evidence the directory is empty', async () => {
    containedWork('t-x', X, 'bulk-x');
    const bare = new ApiStore();
    bare.setConnectionStore(new ConnectionStore(engine));
    // The run's store, with the cleanup pass of a store that was never configured.
    const unconfigured = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'flatFilesPass') return () => bare.flatFilesPass();
        const v: unknown = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const id = await begin(erasureWith(undefined, () => unconfigured));
    expect(row(id)).toMatchObject({ state: 'running', phase: 'vault_purged' });
    expect(sink(id)).toEqual({ state: 'pending', count: 0, code: 'no_store' });
  });

  it('a file of an unknown id holds the run until the owner discards it; then the run goes on', async () => {
    wirePass();
    containedWork('t-x', X, 'bulk-x');
    plant('someone-else');
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running' });
    expect(sink(id)).toEqual({ state: 'pending', count: 1, code: 'unrecognised' });
    for (let i = 0; i < E6_MAX_ATTEMPTS; i++) await e.runOnce(id);
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'files' });
    sweep(e);
    await settle();
    expect(row(id).state).toBe('failed');

    expect(store.discardFlatFiles(1)).toEqual({ kind: 'done', removed: 1 });
    sweep(e);
    await settle();
    expect(row(id)).toMatchObject({ state: 'done' });
  });

  it('once the directory is empty, only the run failed at files goes on; one failed at another step stays failed', async () => {
    wirePass();
    containedWork('t-x', X, 'bulk-x');
    plant('someone-else');
    const e = erasureWith();
    const id = await begin(e);
    for (let i = 0; i < E6_MAX_ATTEMPTS; i++) await e.runOnce(id);
    expect(row(id).failed_step).toBe('files');
    // A second run, failed at the vault.
    const db = engine.getDb();
    db.exec(`CREATE TEMP TABLE other_run AS SELECT * FROM containment_erasures WHERE id = '${id}'`);
    db.exec("UPDATE other_run SET id = 'other', connection_id = 'gone', failed_step = 'vault', sinks_json = '{}'");
    db.exec('INSERT INTO containment_erasures SELECT * FROM other_run; DROP TABLE other_run');
    rmSync(apis(), { recursive: true, force: true });
    sweep(e);
    await settle();
    expect(row(id).state).toBe('done');
    expect(row('other')).toMatchObject({ state: 'failed', failed_step: 'vault' });
  });

  it('a pass that meets an error without a file-system code ends the attempt pending at files with a code, and after the last attempt failed at files; the sweep resumes it once the directory is empty', async () => {
    wirePass();
    containedWork('t-x', X, 'bulk-x');
    plant(Y, 'copy.json');
    const live = vi.spyOn(ConnectionStore.prototype, 'isApiLive').mockImplementation(() => { throw new Error('read failed'); });
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'vault_purged' });
    expect(sink(id)).toEqual({ state: 'pending', count: 0, code: 'error' });
    for (let i = 0; i < E6_MAX_ATTEMPTS; i++) await e.runOnce(id);
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'files' });
    live.mockRestore();
    rmSync(apis(), { recursive: true, force: true });
    sweep(e);
    await settle();
    expect(row(id).state).toBe('done');
  });

  it('while the files hold the run, no text the owner or the agent reads claims the data is erased, and the run does not read done', async () => {
    wirePass();
    containedWork('t-x', X, 'bulk-x');
    plant('someone-else');
    const e = erasureWith();
    const id = await begin(e);
    const view = e.view(id)!;
    expect(view.state).not.toBe('done');
    expect(view.filesStepText).not.toBeNull();
    for (const provisioned of [true, false]) {
      const { storeErasureFilesText } = await import('./containment-erasure.js');
      expect(storeErasureFilesText(1, provisioned)).not.toMatch(CLAIMS);
    }
    expect(view.filesStepText).not.toMatch(CLAIMS);
    const { flatFilesLeftNotice, flatLeftLine } = await import('./api-store.js');
    const left = store.flatFilesLeft()!;
    expect(flatFilesLeftNotice(left)).not.toMatch(CLAIMS);
    for (const entry of left.entries) expect(flatLeftLine(entry)).not.toMatch(CLAIMS);
    expect(JSON.stringify(view)).not.toMatch(CLAIMS);
    expect(readdirSync(apis())).toEqual(['someone-else.json']);
  });

  it('the status for the control plane counts the run held at files, from its mark day, and the run still open', async () => {
    wirePass();
    containedWork('t-x', X, 'bulk-x');
    plant('someone-else');
    const id = await begin(erasureWith());
    const status = storeErasureFilesStatus(engine.getDb());
    expect(status).toMatchObject({ held: true, runs: 1, open_runs: 1, left_count: 1, left_code: 'unrecognised' });
    expect(status.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(row(id).state).toBe('running');
  });
});
