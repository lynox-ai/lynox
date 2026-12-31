/**
 * The erasure of a store connection closes the shop's address in every container that held it
 * before it releases its mark: the chats and the bulk runs it erased keep the connection at the
 * erased host alone, so the address does not outlive the shop's data. A scrub that cannot run
 * keeps the mark set until a later attempt gets through. Real engine.db and history.db.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { Containment, STORE_HOST_ERASED, type ScrubRunStopper, type ScrubStoreHostResult } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { registerThreadContentSinks } from './thread-erasure.js';
import { registerStoreErasureSinks } from './store-erasure-sinks.js';
import { TriggerStore } from './trigger-store.js';
import { ContainmentErasure, E6_MAX_ATTEMPTS, setContainmentErasureForTests, type ContainmentErasureDeps } from './containment-erasure.js';
import type { SecretStoreLike } from '../types/index.js';

const X = 'shop-acme';
const Y = 'shop-other';
const X_HOST = 'acme.myshopify.com';
const Y_HOST = 'other.myshopify.com';
const xAccess = 'SHOP_ACME_ACCESS_TOKEN';

/** No chat run is live in any thread. */
const NO_RUNS: ScrubRunStopper = { activeIn: () => [], abortThreads: () => [], isActive: () => false };
/** A chat run that the abort does not end. */
const STUCK_RUN: ScrubRunStopper = { activeIn: (ids) => [...ids], abortThreads: () => ['run-stuck'], isActive: () => true };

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
let vault: Map<string, string>;
let vaultDeletes: boolean;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

function secrets(): SecretStoreLike {
  return {
    resolve: (k: string) => vault.get(k) ?? null,
    explainUnresolved: () => undefined,
    ...(vaultDeletes ? { deleteSecret: (k: string) => vault.delete(k) } : {}),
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
  registerStoreErasureSinks(r, { triggers: () => new TriggerStore(engine), bulkLedger: () => ({ forgetOutliers: (ids: readonly string[]) => ids.length }) });
  return r;
}

function erasureWith(scrubber: ContainmentErasureDeps['containment'] = () => containment): ContainmentErasure {
  const reg = registry();
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore: () => store, containment: scrubber, secretStore: () => secrets(),
    runs: () => null, waitBoundMs: 30, historyDb: () => history.getDb(), sinks: () => reg,
  });
}

/** A chat and a bulk run contained for `connectionId` at `host`. */
function containedWork(t: string, connectionId: string, bulkRun: string, host: string): void {
  threads.createThread(t, { title: t });
  containment.contain({ kind: 'thread', id: t }, { kind: 'api', connectionId }, host);
  engine.getDb().prepare("INSERT INTO bulk_runs (id, created_at, rule_hash, target_system, undo, phase) VALUES (?, '2026-12-01 00:00:00', 'h', 'external', 'restorable', 'previewed')").run(bulkRun);
  containment.contain({ kind: 'bulk_run', id: bulkRun }, { kind: 'api', connectionId }, host);
}

type HostRow = { container_kind: string; container_id: string; host: string };
const hostsOf = (connectionId: string): HostRow[] =>
  engine.getDb().prepare("SELECT container_kind, container_id, host FROM contained_store_host WHERE kind = 'api' AND connection_id = ? ORDER BY container_kind, container_id, host").all(connectionId) as HostRow[];
const count = (sql: string, ...args: unknown[]): number => (engine.getDb().prepare(sql).get(...args) as { n: number }).n;
const row = (id: string): { phase: string; state: string; failed_step: string | null; attempts: number; released_at: string | null } =>
  engine.getDb().prepare('SELECT phase, state, failed_step, attempts, released_at FROM containment_erasures WHERE id = ?').get(id) as never;

/** X's containment, with its scrub answered by `scrub` instead. */
function scrubbingWith(scrub: () => Promise<ScrubStoreHostResult>): Pick<Containment, 'namesConnection' | 'scrubStoreHost'> {
  return { namesConnection: (c) => containment.namesConnection(c), scrubStoreHost: scrub };
}

async function begin(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

const ERASED_ONLY: HostRow[] = [
  { container_kind: 'bulk_run', container_id: 'bulk-x', host: STORE_HOST_ERASED },
  { container_kind: 'thread', container_id: 't-x', host: STORE_HOST_ERASED },
];
const REAL_HOSTS: HostRow[] = [
  { container_kind: 'bulk_run', container_id: 'bulk-x', host: X_HOST },
  { container_kind: 'thread', container_id: 't-x', host: X_HOST },
];
const Y_HOSTS: HostRow[] = [
  { container_kind: 'bulk_run', container_id: 'bulk-y', host: Y_HOST },
  { container_kind: 'thread', container_id: 't-y', host: Y_HOST },
];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-host-scrub-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  containment = new Containment(engine.getDb(), mirror, () => NO_RUNS);
  store = new ApiStore();
  store.setConnectionStore(new ConnectionStore(engine));
  // The cleanup's directory, absent here: the erasure's files step finds it empty.
  store.configureFlatFilePass({ apisDir: join(dir, 'apis'), dataDir: dir, startState: 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
  expect(store.save(storeProfile(X, 'acme', [{ name: xAccess, fp: tokenFingerprint('at-acme-1') }]))).toMatchObject({ ok: true });
  expect(store.save(storeProfile(Y, 'other'))).toMatchObject({ ok: true });
  vault = new Map([[xAccess, 'at-acme-1'], ['S_CID', 'cid'], ['S_CSECRET', 'csecret']]);
  vaultDeletes = true;
  restoreSwitch = setContainmentErasureForTests(true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  containedWork('t-x', X, 'bulk-x', X_HOST);
  containedWork('t-y', Y, 'bulk-y', Y_HOST);
});

afterEach(() => {
  stderr.mockRestore();
  restoreSwitch();
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a completed erasure leaves no real host of the connection behind', () => {
  it('closes the chat and the deleted bulk run at the erased host alone, releases the mark, and leaves the other connection\'s hosts as they were', async () => {
    expect(hostsOf(X)).toEqual(REAL_HOSTS);
    const id = await begin(erasureWith());
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(row(id).released_at).not.toBeNull();
    // The bulk run's own row went with the sinks; its host row is an orphan that holds only `!`.
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-x'")).toBe(0);
    // Every host row of the connection, over the whole table: the erased host and nothing else.
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
    expect(count("SELECT COUNT(*) AS n FROM contained_store_host WHERE kind = 'api' AND connection_id = ? AND host <> ?", X, STORE_HOST_ERASED)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM contained_store_host WHERE host = ?', X_HOST)).toBe(0);
    // The other connection's: untouched.
    expect(hostsOf(Y)).toEqual(Y_HOSTS);
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'bulk-y'")).toBe(1);
  });

  it('scrubs before the profile goes: a run that stops at the vault already holds only the erased host and keeps its mark', async () => {
    vaultDeletes = false;
    const id = await begin(erasureWith());
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', released_at: null });
    expect(store.storedProfile(X)).toBeUndefined();
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
    expect(hostsOf(Y)).toEqual(Y_HOSTS);
  });
});

describe('a scrub that cannot run keeps the mark until a later attempt gets through', () => {
  it('no containment: stops at the host step with the mark kept and the profile in place; the next attempt with it scrubs and releases', async () => {
    let present = false;
    const e = erasureWith(() => (present ? containment : null));
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'history_done', attempts: 1, released_at: null });
    expect(store.storedProfile(X)).toBeDefined();
    expect(hostsOf(X)).toEqual(REAL_HOSTS);
    present = true;
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(row(id).released_at).not.toBeNull();
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
    expect(hostsOf(Y)).toEqual(Y_HOSTS);
  });

  it('a scrub answering a live run every attempt: failed at the host step after the last attempt, the mark kept and the real host still there; a retry once it scrubs finishes', async () => {
    let answer: (() => Promise<ScrubStoreHostResult>) | null = () => Promise.resolve({ scrubbed: false, reason: 'agent_running' });
    const e = erasureWith(() => (answer !== null ? scrubbingWith(answer) : containment));
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', attempts: 1, released_at: null });
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'host', attempts: E6_MAX_ATTEMPTS, released_at: null });
    expect(hostsOf(X)).toEqual(REAL_HOSTS);
    expect(store.storedProfile(X)).toBeDefined();
    expect(e.begin(X)).toEqual({ kind: 'existing', id });
    answer = null;
    expect(e.retry(id)).toBe('started');
    await e.runOnce(id);
    expect(row(id)).toMatchObject({ state: 'done', failed_step: null });
    expect(row(id).released_at).not.toBeNull();
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
  });

  it('a chat run the forced abort does not end: the scrub throws, the run stops at the host step with the mark kept; once the run is gone the next attempt scrubs and releases', async () => {
    let runs: ScrubRunStopper = STUCK_RUN;
    containment = new Containment(engine.getDb(), mirror, () => runs);
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'history_done', attempts: 1, released_at: null });
    expect(hostsOf(X)).toEqual(REAL_HOSTS);
    expect(stderr.mock.calls.some(([s]) => String(s).includes('the host step stopped'))).toBe(true);
    runs = NO_RUNS;
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(row(id).released_at).not.toBeNull();
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
  });
});

describe('a run resumed past the sinks still scrubs before it releases', () => {
  it('a row left at profile_removed with the real host still there: the resumed run scrubs it, then purges the vault and releases', async () => {
    // A first attempt whose scrub wrote nothing (it reports done) and whose vault step stops: the
    // row stands past the profile with the real host rows in place, as a run resumed after a crash
    // between the steps would find it.
    vaultDeletes = false;
    const first = erasureWith(() => scrubbingWith(() => Promise.resolve({ scrubbed: true, containers: 0 })));
    const id = await begin(first);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', released_at: null });
    expect(hostsOf(X)).toEqual(REAL_HOSTS);
    vaultDeletes = true;
    const resumed = erasureWith();
    await resumed.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(row(id).released_at).not.toBeNull();
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
    expect(hostsOf(Y)).toEqual(Y_HOSTS);
  });
});

describe('the host step without a run stopper, and after a release that did not reach done', () => {
  it('without a run stopper, closes the chat and the run at the erased host alone all the same, and releases the mark', async () => {
    const unwatched = new Containment(engine.getDb(), mirror, () => null);
    const id = await begin(erasureWith(() => unwatched));
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
    expect(row(id).state).toBe('done');
    expect(row(id).released_at).not.toBeNull();
    expect(hostsOf(Y)).toEqual(Y_HOSTS);
  });

  it('a run that stopped between its release and its done ends done on the next attempt without asking the scrub again', async () => {
    const id = await begin(erasureWith());
    expect(row(id).state).toBe('done');
    // A crash after the release's transaction and before `done`: released, still running.
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'running', done_at = NULL, phase = 'released', phase_no = 8 WHERE id = ?").run(id);
    let asked = 0;
    const resumed = erasureWith(() => scrubbingWith(async () => { asked++; throw new Error('the scrub runs only under an open mark'); }));
    await resumed.resumeOpen();
    expect(asked).toBe(0);
    expect(row(id).state).toBe('done');
    expect(row(id).phase).toBe('done');
    expect(row(id).failed_step).toBeNull();
    expect(hostsOf(X)).toEqual(ERASED_ONLY);
  });
});
