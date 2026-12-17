/**
 * The erasure of a store connection clears what engine.db still says about the shop outside the
 * containers, after the profile and its removal record and before the release: the grants' host
 * snapshots, the record's label, the shop's destinations in the vault bindings, bulk runs on its
 * host that were never sent, its host on kept plans and workflow grants, and the deliveries that
 * name it. A neighbouring shop keeps all of its own. Real engine.db and history.db.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { GrantLedger } from './grant-ledger.js';
import { Containment, type ScrubRunStopper } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { registerThreadContentSinks } from './thread-erasure.js';
import { registerStoreErasureSinks } from './store-erasure-sinks.js';
import { TriggerStore } from './trigger-store.js';
import { setErasureOnDeleteForTests } from './connection-erasure.js';
import { erasedStoreHosts } from './store-host-remains.js';
import { ContainmentErasure, E6_MAX_ATTEMPTS, setContainmentErasureForTests, type ErasureBulkFence } from './containment-erasure.js';
import type { SecretStoreLike } from '../types/index.js';

const X = 'shop-acme';
const Y = 'shop-other';
const X_HOST = 'acme.myshopify.com';
const Y_HOST = 'other.myshopify.com';
const xAccess = 'SHOP_ACME_ACCESS_TOKEN';

const NO_RUNS: ScrubRunStopper = { activeIn: () => [], abortThreads: () => [], isActive: () => false };

function storeProfile(id: string, shop: string, written: readonly { name: string; fp: string }[] = []): ApiProfile {
  return {
    id, name: `${shop} store`, base_url: `https://${shop}.myshopify.com`, description: 'store',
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
let restoreSwitch: () => void;
let restoreRecord: () => void;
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
  registerStoreErasureSinks(r, { triggers: () => new TriggerStore(engine), bulkLedger: () => ({ forgetOutliers: (ids: readonly string[]) => ids.length }) });
  return r;
}

function erasureWith(bulk: (() => ErasureBulkFence | null) | undefined = undefined, now?: () => Date): ContainmentErasure {
  const reg = registry();
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore: () => store, containment: () => containment, secretStore: () => secrets(),
    runs: () => null, waitBoundMs: 30, historyDb: () => history.getDb(), sinks: () => reg,
    ...(bulk !== undefined ? { bulk } : {}), ...(now !== undefined ? { now } : {}),
  });
}

async function begin(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

const db = (): ReturnType<EngineDb['getDb']> => engine.getDb();
const all = <T>(sql: string, ...args: unknown[]): T[] => db().prepare(sql).all(...args) as T[];
const count = (sql: string, ...args: unknown[]): number => (db().prepare(sql).get(...args) as { n: number }).n;
const row = (id: string): { phase: string; state: string; failed_step: string | null; attempts: number; released_at: string | null } =>
  db().prepare('SELECT phase, state, failed_step, attempts, released_at FROM containment_erasures WHERE id = ?').get(id) as never;
const grantsOf = (connectionId: string): string[] =>
  all<{ grant_id: string }>("SELECT grant_id FROM connection_grants WHERE connection_id = ? AND kind = 'api'", connectionId).map((r) => r.grant_id);
const grantHostsOf = (connectionId: string): string[] =>
  all<{ hosts_json: string }>(`SELECT hosts_json FROM connection_grant_hosts WHERE grant_id IN (SELECT grant_id FROM connection_grants WHERE connection_id = ? AND kind = 'api') ORDER BY id`, connectionId).map((r) => r.hosts_json);
const binding = (name: string): string[] | undefined => {
  const r = db().prepare('SELECT endpoints FROM vault_name_bindings WHERE name = ?').get(name) as { endpoints: string } | undefined;
  return r === undefined ? undefined : JSON.parse(r.endpoints) as string[];
};

/** The columns a–g name, each swept whole for the erased shop's host. */
const SWEEPS: ReadonlyArray<{ table: string; columns: readonly string[] }> = [
  { table: 'connection_grant_hosts', columns: ['hosts_json'] },
  { table: 'connection_records', columns: ['label'] },
  { table: 'vault_name_bindings', columns: ['endpoints'] },
  { table: 'bulk_runs', columns: ['target_system'] },
  { table: 'bulk_host_probes', columns: ['host'] },
  { table: 'audit_log', columns: ['target'] },
  { table: 'triggers', columns: ['confirmed_hosts', 'last_run_result', 'last_run_member_notes'] },
  { table: 'workflow_grants', columns: ['contract_json'] },
  { table: 'inbound_events', columns: ['headers_json', 'values_json'] },
];

/** Whether `text` names `host` as a whole host: not `x<host>`, `sub.<host>` or `<host>.elsewhere`. */
function namesWholeHost(text: string, host: string): boolean {
  const h = host.replace(/\./g, '\\.');
  return new RegExp(`(?<![a-z0-9.-])${h}(?!\\.?[a-z0-9-])`, 'i').test(text);
}

/** How many rows each swept column group holds that name `host` as a whole host. */
function sweep(host: string): number[] {
  return SWEEPS.map(({ table, columns }) => {
    const rows = all<Record<string, unknown>>(`SELECT ${columns.join(', ')} FROM ${table}`);
    return rows.filter((r) => columns.some((c) => typeof r[c] === 'string' && namesWholeHost(r[c], host))).length;
  });
}

/** For both connections and the neighbours, a row in every place a–g. */
function seedPlaces(): void {
  const d = db();
  const bind = d.prepare("INSERT INTO vault_name_bindings (name, endpoints, origin, bound_at) VALUES (?, ?, 'confirmed', '2026-12-01T00:00:00.000Z')");
  bind.run('S_CID', JSON.stringify([`https://${X_HOST}`, `https://${X_HOST}/admin/oauth/access_token`, `https://${Y_HOST}`, `https://${Y_HOST}/admin/oauth/access_token`]));
  bind.run('ACME_ONLY', JSON.stringify([`https://${X_HOST}`, `https://${X_HOST}/admin/oauth/access_token`]));
  bind.run('OTHER_ONLY', JSON.stringify([`https://${Y_HOST}`]));
  bind.run('NEIGHBOURS', JSON.stringify(['https://acme2.myshopify.com', 'https://xacme.myshopify.com', 'https://acme.myshopify.com.evil.example']));

  const run = d.prepare("INSERT INTO bulk_runs (id, created_at, rule_hash, target_system, undo, phase) VALUES (?, '2026-12-01 00:00:00', 'h', ?, 'restorable', 'planned')");
  run.run('plan-x', `http:${X_HOST}`);
  run.run('plan-x-loud', 'http:ACME.myshopify.com.');
  run.run('plan-acme2', 'http:acme2.myshopify.com');
  run.run('plan-xacme', 'http:xacme.myshopify.com');
  run.run('plan-y', `http:${Y_HOST}`);
  const target = d.prepare("INSERT INTO bulk_targets (run_id, seq, target_key, change) VALUES (?, 1, ?, 'update')");
  for (const r of ['plan-x', 'plan-y', 'plan-acme2']) target.run(r, `${r}-product`);
  const probe = d.prepare("INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, 'PUT', 'products', ?, '2026-12-01T00:00:00.000Z')");
  probe.run(X_HOST, 'plan-x');
  probe.run(Y_HOST, 'plan-y');
  probe.run('acme2.myshopify.com', 'plan-acme2');
  const audit = d.prepare("INSERT INTO audit_log (ts, actor_kind, action, target, phase, correlation_id, run_id) VALUES ('2026-12-01T00:00:00.000Z', 'agent', 'bulk:plan', ?, 'ok', 'c', ?)");
  audit.run(`https://${X_HOST}/admin/api/products.json`, 'plan-x');
  audit.run(`https://${Y_HOST}/admin/api/products.json`, 'plan-y');
  const trigger = d.prepare('INSERT INTO triggers (id, title, confirmed_hosts, last_run_result, last_run_member_notes) VALUES (?, ?, ?, ?, ?)');
  for (const r of ['plan-x', 'plan-x-loud', 'plan-acme2', 'plan-y']) {
    trigger.run(`bulk-${r}`, `write ${r}`, null, null, null);
    trigger.run(`bulk-preview-${r}`, `preview ${r}`, null, null, null);
  }
  trigger.run('keep-x', 'nightly prices', JSON.stringify([X_HOST, 'api.example.com']), `Updated 3 products on ${X_HOST}.`, JSON.stringify([`checked https://${X_HOST}/admin`]));
  trigger.run('keep-x-only', 'stock check', JSON.stringify(['ACME.myshopify.com']), 'All good.', null);
  trigger.run('keep-y', 'other nightly', JSON.stringify([Y_HOST]), `Updated 2 products on ${Y_HOST}.`, null);
  trigger.run('keep-neighbour', 'neighbour', JSON.stringify(['acme2.myshopify.com']), 'Ran on acme2.myshopify.com and xacme.myshopify.com.', null);

  const grant = d.prepare("INSERT INTO workflow_grants (id, workflow_id, contract_json, accepted_by, name, accepted_at, checksum, binding, trigger_id, cron, bound_params_json, after_untrusted) VALUES (?, ?, ?, 'owner', NULL, '2026-12-01T00:00:00.000Z', ?, 'keyed', 't', '0 3 * * *', '{}', 0)");
  const contract = (hosts: string[]): string => JSON.stringify({ version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['PUT'], hostPatterns: hosts, pathPatterns: ['/admin/*'], paramConstraints: {} });
  grant.run('wg-x-only', 'wf-1', contract([X_HOST]), 'c1');
  grant.run('wg-x-mixed', 'wf-2', contract(['ACME.myshopify.com.', 'api.example.com']), 'c2');
  grant.run('wg-y', 'wf-3', contract([Y_HOST]), 'c3');
  grant.run('wg-glob', 'wf-4', contract(['*.myshopify.com', 'acme2.myshopify.com']), 'c4');

  const event = d.prepare("INSERT INTO inbound_events (id, trigger_id, dedup_key, received_at, state, reason, run_id, values_json, headers_json, updated_at) VALUES (?, 'wh', ?, '2026-12-01T00:00:00.000Z', ?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')");
  const headers = (shop: string): string => JSON.stringify({ 'x-shopify-topic': 'orders/create', 'x-shopify-shop-domain': shop, 'x-shopify-webhook-id': 'w' });
  event.run('ev-x-done', 'k-x-done', 'done', null, 'run-1', null, headers(X_HOST));
  event.run('ev-x-waiting', 'k-x-waiting', 'received', null, null, JSON.stringify({ values: { order: `#1001 at ${X_HOST}` } }), headers(X_HOST));
  event.run('ev-x-failed', 'k-x-failed', 'failed', 'run failed', 'run-2', JSON.stringify({ values: { order: '#1002' } }), headers('Acme.myshopify.com'));
  event.run('ev-y', 'k-y', 'received', null, null, JSON.stringify({ values: { order: '#2001' } }), headers(Y_HOST));
  event.run('ev-acme2', 'k-acme2', 'done', null, 'run-3', null, headers('acme2.myshopify.com'));
}

type Snapshot = Record<string, unknown[]>;
/** Every row of Y and the neighbours in the places a–g, to compare before and after. */
function othersSnapshot(): Snapshot {
  return {
    grantHosts: grantHostsOf(Y),
    records: all("SELECT id, label FROM connection_records WHERE connection_id = ? ORDER BY id", Y),
    bindings: all("SELECT * FROM vault_name_bindings WHERE name IN ('OTHER_ONLY', 'NEIGHBOURS') ORDER BY name"),
    runs: all("SELECT * FROM bulk_runs WHERE id IN ('plan-acme2', 'plan-xacme', 'plan-y') ORDER BY id"),
    targets: all("SELECT * FROM bulk_targets WHERE run_id IN ('plan-acme2', 'plan-y') ORDER BY run_id"),
    probes: all("SELECT * FROM bulk_host_probes WHERE run_id IN ('plan-acme2', 'plan-y') ORDER BY host"),
    audit: all("SELECT * FROM audit_log WHERE run_id = 'plan-y'"),
    triggers: all("SELECT id, title, confirmed_hosts, last_run_result, last_run_member_notes FROM triggers WHERE id IN ('keep-y', 'keep-neighbour', 'bulk-plan-y', 'bulk-preview-plan-y', 'bulk-plan-acme2', 'bulk-preview-plan-acme2') ORDER BY id"),
    workflowGrants: all("SELECT * FROM workflow_grants WHERE id IN ('wg-y', 'wg-glob') ORDER BY id"),
    events: all("SELECT * FROM inbound_events WHERE id IN ('ev-y', 'ev-acme2') ORDER BY id"),
  };
}

let before: Snapshot;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-remains-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  containment = new Containment(engine.getDb(), mirror, () => NO_RUNS);
  store = new ApiStore();
  store.setConnectionStore(new ConnectionStore(engine));
  // As the engine wires it: every save mints a grant and records its hosts.
  store.setGrantLedger(new GrantLedger(engine.getDb()));
  expect(store.save(storeProfile(X, 'acme', [{ name: xAccess, fp: tokenFingerprint('at-acme-1') }]))).toMatchObject({ ok: true });
  expect(store.save(storeProfile(Y, 'other'))).toMatchObject({ ok: true });
  vault = new Map([[xAccess, 'at-acme-1'], ['S_CID', 'cid'], ['S_CSECRET', 'csecret']]);
  restoreSwitch = setContainmentErasureForTests(true);
  restoreRecord = setErasureOnDeleteForTests(true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  threads.createThread('t-x', { title: 't-x' });
  containment.contain({ kind: 'thread', id: 't-x' }, { kind: 'api', connectionId: X }, X_HOST);
  // Y's own removal record, from an earlier removal under its id: its label is Y's, not X's.
  db().prepare("INSERT INTO connection_records (kind, connection_id, label, covered_grants_json, ended_grants_json, history_state, created_at, deadline) VALUES ('erasure', ?, 'other store', '[]', '[]', 'not reached', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')").run(Y);
  seedPlaces();
  // The fixture holds what each test asserts away: X's host in every place, Y's as well.
  expect(grantHostsOf(X)).toEqual([JSON.stringify([X_HOST])]);
  expect(grantHostsOf(Y)).toEqual([JSON.stringify([Y_HOST])]);
  for (const n of sweep(X_HOST).slice(2)) expect(n).toBeGreaterThan(0);
  before = othersSnapshot();
});

afterEach(() => {
  stderr.mockRestore();
  restoreRecord();
  restoreSwitch();
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

async function eraseX(): Promise<string> {
  const id = await begin(erasureWith());
  expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
  expect(row(id).released_at).not.toBeNull();
  expect(store.storedProfile(X)).toBeUndefined();
  return id;
}

describe('a completed erasure leaves the shop\'s host in none of the places engine.db kept it', () => {
  it('(a) the grants\' host snapshots survive erasure → gone, the grant rows stay, the other connection\'s stay', async () => {
    const grants = grantsOf(X);
    expect(grants.length).toBeGreaterThan(0);
    await eraseX();
    expect(grantHostsOf(X)).toEqual([]);
    expect(count(`SELECT COUNT(*) AS n FROM connection_grant_hosts WHERE grant_id IN (${grants.map(() => '?').join(',')})`, ...grants)).toBe(0);
    expect(grantsOf(X)).toEqual(grants);
    expect(count('SELECT COUNT(*) AS n FROM connection_grant_hosts WHERE hosts_json LIKE ?', `%${X_HOST}%`)).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(b) the removal record\'s label survives erasure → gone, the record and its ended grants stay', async () => {
    await eraseX();
    const records = all<{ label: string | null; ended_grants_json: string; kind: string }>('SELECT label, ended_grants_json, kind FROM connection_records WHERE connection_id = ?', X);
    expect(records).toHaveLength(1);
    expect(records[0]!.kind).toBe('erasure');
    expect(records[0]!.label).toBeNull();
    expect(JSON.parse(records[0]!.ended_grants_json)).toEqual(expect.arrayContaining(grantsOf(X)));
    expect(count("SELECT COUNT(*) AS n FROM connection_records WHERE label LIKE '%acme%'")).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(c) the shop\'s destinations in the vault bindings survive erasure → gone, each name keeps its others, a name left with none is unbound', async () => {
    await eraseX();
    expect(binding('S_CID')).toEqual([`https://${Y_HOST}`, `https://${Y_HOST}/admin/oauth/access_token`]);
    expect(binding('ACME_ONLY')).toBeUndefined();
    expect(binding('OTHER_ONLY')).toEqual([`https://${Y_HOST}`]);
    expect(binding('NEIGHBOURS')).toEqual(['https://acme2.myshopify.com', 'https://xacme.myshopify.com', 'https://acme.myshopify.com.evil.example']);
    expect(count('SELECT COUNT(*) AS n FROM vault_name_bindings WHERE endpoints LIKE ?', `%//${X_HOST}"%`)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM vault_name_bindings WHERE endpoints LIKE ?', `%//${X_HOST}/%`)).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(d) a bulk run on the shop\'s host that was never sent survives erasure → gone with its targets, probes, triggers and audit rows; runs on any other host stay', async () => {
    await eraseX();
    expect(all<{ id: string }>('SELECT id FROM bulk_runs ORDER BY id').map((r) => r.id)).toEqual(['plan-acme2', 'plan-xacme', 'plan-y']);
    expect(count("SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = 'plan-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM bulk_host_probes WHERE run_id IN ('plan-x', 'plan-x-loud') OR host = ?", X_HOST)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id IN ('bulk-plan-x', 'bulk-preview-plan-x', 'bulk-plan-x-loud', 'bulk-preview-plan-x-loud')")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE run_id = 'plan-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE lower(target_system) LIKE 'http:acme.myshopify.com%'")).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(e) the shop\'s host on a kept plan\'s stamp and in its last run\'s text survives erasure → gone; the plan stays, other hosts stay', async () => {
    await eraseX();
    const kept = all<{ id: string; confirmed_hosts: string | null; last_run_result: string | null; last_run_member_notes: string | null; title: string }>(
      "SELECT id, title, confirmed_hosts, last_run_result, last_run_member_notes FROM triggers WHERE id IN ('keep-x', 'keep-x-only') ORDER BY id");
    expect(kept).toEqual([
      { id: 'keep-x', title: 'nightly prices', confirmed_hosts: JSON.stringify(['api.example.com']), last_run_result: null, last_run_member_notes: null },
      { id: 'keep-x-only', title: 'stock check', confirmed_hosts: null, last_run_result: 'All good.', last_run_member_notes: null },
    ]);
    expect(new TriggerStore(engine).getConfirmedHosts('keep-x-only')).toMatchObject({ confirmedHosts: null });
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE lower(confirmed_hosts) LIKE '%\"acme.myshopify.com%'")).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(f) the shop\'s host in an accepted workflow grant survives erasure → gone; a grant left with no host goes, so its runs are refused, not widened', async () => {
    await eraseX();
    expect(count("SELECT COUNT(*) AS n FROM workflow_grants WHERE id = 'wg-x-only'")).toBe(0);
    const mixed = JSON.parse((db().prepare("SELECT contract_json FROM workflow_grants WHERE id = 'wg-x-mixed'").get() as { contract_json: string }).contract_json) as Record<string, unknown>;
    expect(mixed).toEqual({ version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['PUT'], hostPatterns: ['api.example.com'], pathPatterns: ['/admin/*'], paramConstraints: {} });
    expect(db().prepare("SELECT checksum, trigger_id, workflow_id FROM workflow_grants WHERE id = 'wg-x-mixed'").get()).toEqual({ checksum: 'c2', trigger_id: 't', workflow_id: 'wf-2' });
    expect(count("SELECT COUNT(*) AS n FROM workflow_grants WHERE lower(contract_json) LIKE '%\"acme.myshopify.com%'")).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(g) a delivery naming the shop survives erasure → gone from its headers and values; its row and dedup key stay, one still waiting is dropped', async () => {
    await eraseX();
    const events = all<{ id: string; dedup_key: string; state: string; headers_json: string; values_json: string | null; reported_at: string | null }>(
      "SELECT id, dedup_key, state, headers_json, values_json, reported_at FROM inbound_events WHERE id LIKE 'ev-x-%' ORDER BY id");
    expect(events.map(({ id, dedup_key, state, headers_json, values_json }) => ({ id, dedup_key, state, headers_json, values_json }))).toEqual([
      { id: 'ev-x-done', dedup_key: 'k-x-done', state: 'done', headers_json: '{}', values_json: null },
      { id: 'ev-x-failed', dedup_key: 'k-x-failed', state: 'failed', headers_json: '{}', values_json: null },
      { id: 'ev-x-waiting', dedup_key: 'k-x-waiting', state: 'dropped', headers_json: '{}', values_json: null },
    ]);
    // The dropped one has nothing left to report.
    expect(events.find((e) => e.id === 'ev-x-waiting')!.reported_at).not.toBeNull();
    expect(othersSnapshot()).toEqual(before);
  });

  it('every swept column a–g: no row names the erased host, the other shop keeps every row it had', async () => {
    const yBefore = sweep(Y_HOST);
    await eraseX();
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
    expect(sweep(Y_HOST)).toEqual(yBefore);
    expect(othersSnapshot()).toEqual(before);
  });
});

describe('the order: the record the profile\'s removal writes still reads the grants\' host snapshots', () => {
  it('when the removal record is written, X\'s host snapshots are there; once the run is done they are gone', async () => {
    const grants = grantsOf(X);
    db().exec(`CREATE TEMP TABLE seen_hosts (n INTEGER);
      CREATE TEMP TRIGGER record_sees_hosts AFTER INSERT ON main.connection_records WHEN NEW.connection_id = '${X}'
      BEGIN INSERT INTO seen_hosts (n) SELECT COUNT(*) FROM main.connection_grant_hosts WHERE grant_id IN (SELECT grant_id FROM main.connection_grants WHERE connection_id = NEW.connection_id AND kind = 'api'); END;`);
    await eraseX();
    expect(all<{ n: number }>('SELECT n FROM seen_hosts')).toEqual([{ n: grants.length }]);
    expect(grantHostsOf(X)).toEqual([]);
  });

  it('a host another stored profile still reaches is not the erased shop\'s alone and is left out; only exact store hosts count', () => {
    const xProfile = store.storedProfile(X)!;
    expect(erasedStoreHosts(db(), X, xProfile, store.knownProfiles())).toEqual([X_HOST]);
    // Without the profile, the grants' snapshots still say it.
    expect(erasedStoreHosts(db(), X, undefined, [])).toEqual([X_HOST]);
    // A profile the store refuses to hold beside X (one connection per shop), handed in as stored.
    const twin = storeProfile('shop-acme-2', 'acme');
    expect(erasedStoreHosts(db(), X, xProfile, [...store.knownProfiles(), twin])).toEqual([]);
    // A snapshot host that is no store host is not cleared anywhere.
    db().prepare('INSERT INTO connection_grant_hosts (grant_id, hosts_json) VALUES (?, ?)').run(grantsOf(X)[0], JSON.stringify(['api.example.com', 'shop.acme.myshopify.com', X_HOST]));
    expect(erasedStoreHosts(db(), X, undefined, [])).toEqual([X_HOST]);
  });
});

describe('a step that cannot run keeps the mark until a later attempt gets through', () => {
  it('a failing write: the run stops at the step with the mark set and nothing of it written; a retry completes and clears every place', async () => {
    db().exec(`CREATE TEMP TRIGGER fail_remains BEFORE DELETE ON main.connection_grant_hosts BEGIN SELECT RAISE(ABORT, 'not now'); END;`);
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 1, released_at: null });
    expect(store.storedProfile(X)).toBeUndefined();
    // One transaction: nothing of the step landed, so the host is still where it was.
    expect(grantHostsOf(X)).toEqual([JSON.stringify([X_HOST])]);
    expect(binding('ACME_ONLY')).toBeDefined();
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'plan-x'")).toBe(1);
    expect(stderr.mock.calls.some(([s]) => String(s).includes('the remains step stopped'))).toBe(true);
    // Every attempt fails at the same step: the row ends failed there, its mark still set.
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'remains', released_at: null });
    db().exec('DROP TRIGGER temp.fail_remains;');
    expect(e.retry(id)).toBe('started');
    await e.runOnce(id);
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done', failed_step: null });
    expect(row(id).released_at).not.toBeNull();
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
    expect(othersSnapshot()).toEqual(before);
  });

  it('a bulk run never sent whose trigger a loop holds: asked to stop and waited for with the mark set, then deleted once it lets go', async () => {
    db().prepare("UPDATE triggers SET lease_until = '2999-01-01T00:00:00.000Z' WHERE id = 'bulk-plan-x'").run();
    const stopped: string[] = [];
    const fence = (): ErasureBulkFence => ({ triggers: new TriggerStore(engine), ledger: { stop: (r) => { stopped.push(r); }, leftWrites: () => false } });
    const e = erasureWith(fence);
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', released_at: null, attempts: 0 });
    expect(stopped).toEqual(['plan-x']);
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'plan-x'")).toBe(1);
    db().prepare("UPDATE triggers SET lease_until = NULL WHERE id = 'bulk-plan-x'").run();
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id IN ('plan-x', 'plan-x-loud')")).toBe(0);
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
  });

  it('a run resumed after the step and before the release clears nothing twice and ends done', async () => {
    const id = await eraseX();
    // A crash after the step and the vault and before the release: the mark still set.
    db().prepare("UPDATE containment_erasures SET state = 'running', done_at = NULL, phase = 'vault_purged', phase_no = 7, released_at = NULL WHERE id = ?").run(id);
    const left = all('SELECT * FROM vault_name_bindings ORDER BY name');
    await erasureWith().resumeOpen();
    expect(all('SELECT * FROM vault_name_bindings ORDER BY name')).toEqual(left);
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
    expect(othersSnapshot()).toEqual(before);
  });
});
