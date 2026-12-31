/**
 * The erasure of a store connection clears what engine.db still says about the shop outside the
 * containers, after the profile and its removal record and before the release: the grants' host
 * snapshots, the record's label, the shop's destinations in the vault bindings, the bulk runs on
 * exactly its host that no container record holds, its host on kept plans, on workflows' contracts
 * and their schedules' values, the grant records that name it, and the deliveries that name it. A
 * neighbouring shop keeps all of its own. Real engine.db and history.db.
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
import { STORE_ERASED_RESULT, TriggerStore } from './trigger-store.js';
import { TaskManager } from './task-manager.js';
import { LYNOX_END_SENTENCES, WAIT_EXPIRED_RESULT } from './worker-notices.js';
import { setErasureOnDeleteForTests } from './connection-erasure.js';
import { ERASED_STORE_TEXT, erasedStoreHosts } from './store-host-remains.js';
import { BULK_LEASE_WAIT_MS, ContainmentErasure, E6_MAX_ATTEMPTS, REMAINS_WAIT, setContainmentErasureForTests, type ErasureApiStore, type ErasureBulkFence } from './containment-erasure.js';
import { ERASED_DESTINATION, VaultNameBindings } from './vault-name-bindings.js';
import { decideRunGrant, grantChecksum, type GrantDecision } from './workflow-grant.js';
import { WorkflowStore } from './workflow-store.js';
import { contractGrants } from '../tools/permission-guard.js';
import type { SecretStoreLike } from '../types/index.js';
import type { CapabilityContract, ReviewedGrantStamp } from '../types/capability-contract.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import { acceptedWorkflowContract } from '../../tests/helpers/contract-brands.js';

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

function erasureWith(bulk: (() => ErasureBulkFence | null) | undefined = undefined, now?: () => Date, apiStore: () => ErasureApiStore | null = () => store): ContainmentErasure {
  const reg = registry();
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore, containment: () => containment, secretStore: () => secrets(),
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
  { table: 'audit_log', columns: ['target', 'action', 'actor_display', 'request_id'] },
  { table: 'triggers', columns: ['confirmed_hosts', 'last_run_result', 'last_run_member_notes', 'params_json', 'title', 'description', 'condition_json', 'last_run_cause'] },
  { table: 'workflow_grants', columns: ['contract_json', 'bound_params_json'] },
  { table: 'inbound_events', columns: ['headers_json', 'values_json', 'reason'] },
  // A workflow's contract only: its steps are the owner's text and are not swept.
  { table: 'workflows', columns: ["json_extract(definition_json, '$.capabilityContract')"] },
];

const CRON = '0 3 * * *';
const ACCEPTED_AT = '2026-12-01T00:00:00.000Z';
const reviewed = (hosts: string[]): CapabilityContract => ({
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET', 'PUT'], hostPatterns: hosts, pathPatterns: ['/admin/*'], paramConstraints: {},
} as CapabilityContract);

/**
 * A saved workflow with an accepted grant, as the acceptance writes it: the contract and stamp on
 * the workflow, its schedule with the bound values, and the record of the acceptance with the
 * checksum over all of it.
 */
function acceptedWorkflow(id: string, hosts: string[], params: Record<string, unknown>): void {
  const base = {
    id, name: id, goal: 'g', steps: [{ id: 's1', task: 'update stock' }], reasoning: 'r', estimatedCost: 0,
    createdAt: ACCEPTED_AT, executed: false, template: true, mode: 'autonomous', parameters: [],
  } as unknown as PlannedPipeline;
  const contract = reviewed(hosts);
  const { checksum, binding } = grantChecksum(engine, { contract, steps: base.steps, mode: base.mode, parameters: [], boundParams: params, cron: CRON, afterUntrusted: false });
  const stamp: ReviewedGrantStamp = { by: 'local', at: ACCEPTED_AT, checksum, binding, triggerId: `sched-${id}`, afterUntrusted: false, grantId: `rec-${id}` };
  const d = db();
  d.prepare('INSERT INTO workflows (id, name, definition_json) VALUES (?, ?, ?)').run(id, id, JSON.stringify({ ...base, capabilityContract: contract, reviewedGrant: stamp, confirmedAt: ACCEPTED_AT }));
  d.prepare('INSERT INTO triggers (id, title, source, target_workflow_id, params_json) VALUES (?, ?, \'cron\', ?, ?)').run(`sched-${id}`, `schedule ${id}`, id, JSON.stringify(params));
  d.prepare(`INSERT INTO workflow_grants (id, workflow_id, contract_json, accepted_by, name, accepted_at, checksum, binding, trigger_id, cron, bound_params_json, after_untrusted)
    VALUES (?, ?, ?, 'local', NULL, ?, ?, ?, ?, ?, ?, 0)`).run(`rec-${id}`, id, JSON.stringify(contract), ACCEPTED_AT, checksum, binding, `sched-${id}`, CRON, JSON.stringify(params));
}

/** Whether a scheduled run of workflow `id` is handed its grant, decided over what engine.db holds now. */
function decide(id: string): GrantDecision {
  const planned = JSON.parse((db().prepare('SELECT definition_json FROM workflows WHERE id = ?').get(id) as { definition_json: string }).definition_json) as PlannedPipeline;
  const trigger = db().prepare('SELECT target_workflow_id, params_json FROM triggers WHERE id = ?').get(`sched-${id}`) as { target_workflow_id: string | null; params_json: string } | undefined;
  const workflows = new WorkflowStore(engine);
  return decideRunGrant(
    planned,
    { kind: 'schedule', triggerId: `sched-${id}` },
    (t) => (t === `sched-${id}` && trigger !== undefined ? { workflowId: trigger.target_workflow_id, cron: CRON, paramsJson: trigger.params_json } : undefined),
    engine,
    (grantId) => {
      const grant = workflows.getGrant(grantId);
      return grant === undefined ? { state: 'missing', grantId } : { state: 'found', grant };
    },
  );
}

/** The contract workflow `id` holds now. */
const contractOf = (id: string): CapabilityContract =>
  (JSON.parse((db().prepare('SELECT definition_json FROM workflows WHERE id = ?').get(id) as { definition_json: string }).definition_json) as PlannedPipeline).capabilityContract!;

/**
 * Whether `text` names `host` as a whole host: not `x<host>`, `sub.<host>` or `<host>.elsewhere`.
 * Not before a `%` either (`<host>%2Eelsewhere` is another host); an encoded mention is read by
 * the callers that decode first.
 */
function namesWholeHost(text: string, host: string): boolean {
  const h = host.replace(/\./g, '\\.');
  return new RegExp(`(?<![a-z0-9.-])${h}(?!\\.?[a-z0-9-]|%)`, 'i').test(text.normalize('NFKC'));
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

  // Kept plans that name the shop in their own text and settings, a webhook trigger that serves X,
  // and their neighbours that do not.
  const plan = d.prepare('INSERT INTO triggers (id, title, description, source, condition_json, source_connection_id, last_run_cause) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const watch = (cfg: Record<string, unknown>): string => JSON.stringify({ schedule_cron: null, watch_config: JSON.stringify(cfg) });
  plan.run('plan-text-x', `Prices on ${X_HOST}`, `Every night compare prices on https://${X_HOST}/admin with ACME.myshopify.com. and report.`, 'cron',
    JSON.stringify({ schedule_cron: '0 2 * * *', watch_config: null }), null, JSON.stringify({ kind: 'http', url: `https://${X_HOST}/admin/products.json` }));
  plan.run('plan-watch-x', 'Watch the sale page', 'tell me what changed', 'watch',
    watch({ url: `https://${X_HOST}/pages/sale`, interval_minutes: 60, selector: null, last_hash: 'h1', last_summary: 'Sale: 20% off sofas' }), null, null);
  plan.run('plan-watch-encoded', 'Watch a page', '', 'watch',
    watch({ url: 'https://example.org/r', interval_minutes: 60, selector: `a[href="https%3A%2F%2F${X_HOST}%2Fcart"]` }), null, null);
  plan.run('plan-hook-x', 'New orders', '', 'webhook',
    JSON.stringify({ schedule_cron: null, watch_config: null, webhook: { verifier: 'shopify-hmac', mapping: { [X_HOST]: '$.a', shop: `${X_HOST}`, order: '$.id' } } }), X, null);
  // A Shopify webhook trigger of X whose own settings do not name the shop.
  plan.run('plan-hook-x-plain', 'Paid orders', '', 'webhook',
    JSON.stringify({ schedule_cron: null, watch_config: null, webhook: { verifier: 'shopify-hmac', mapping: { order: '$.id' } } }), X, null);
  // A watch on another page whose baseline names the shop after a line break, and a watch on the
  // shop in fullwidth letters.
  plan.run('plan-watch-summary', 'Watch a list', '', 'watch',
    watch({ url: 'https://example.org/list', interval_minutes: 60, selector: null, last_hash: 'h3', last_summary: `Changes:\n${X_HOST} now lists 3 sofas` }), null, null);
  plan.run('plan-watch-wide', 'Watch a wide page', '', 'watch',
    watch({ url: 'https://\uff41\uff43\uff4d\uff45.myshopify.com/p', interval_minutes: 60, selector: null, last_hash: 'h4', last_summary: 'x' }), null, null);
  // The owner's stamp on the plan that names the shop.
  d.prepare("UPDATE triggers SET confirmed_at = '2026-12-01T00:00:00.000Z', confirmed_by = 'owner', stamp_connections = '{}', text_by = 'owner', text_by_mandate_id = 'g-1', consent_reminded_at = '2026-11-30T00:00:00.000Z' WHERE id = 'plan-text-x'").run();
  // A webhook trigger from elsewhere whose mapping spells the shop with a JSON escape in its own text.
  plan.run('plan-hook-escaped', 'Notes', '', 'webhook',
    JSON.stringify({ schedule_cron: null, watch_config: null, webhook: { verifier: 'shared-token', mapping: { note: '\\u0061cme.myshopify.com', order: '$.id' } } }), null, null);
  plan.run('plan-text-y', `Prices on ${Y_HOST}`, `compare https://${Y_HOST}/admin and acme2.myshopify.com`, 'cron',
    JSON.stringify({ schedule_cron: '0 2 * * *', watch_config: null }), null, JSON.stringify({ kind: 'http', url: `https://${Y_HOST}/x` }));
  plan.run('plan-watch-y', 'Watch the other page', '', 'watch',
    watch({ url: `https://${Y_HOST}/pages/sale`, interval_minutes: 60, selector: null, last_hash: 'h2', last_summary: 'Sale' }), null, null);
  plan.run('plan-hook-y', 'Other orders', '', 'webhook',
    JSON.stringify({ schedule_cron: null, watch_config: null, webhook: { verifier: 'shopify-hmac', mapping: { order: '$.id' } } }), Y, null);
  // Audit rows of a run no erasure deletes: the shop as a host, in an address, in another spelling
  // with a final full stop, percent-encoded, and outside the target; beside them the other shop
  // and the neighbours.
  const keptAudit = d.prepare("INSERT INTO audit_log (ts, actor_kind, actor_display, action, target, phase, correlation_id, run_id, request_id) VALUES ('2026-12-02T00:00:00.000Z', 'agent', ?, ?, ?, 'ok', 'k', ?, ?)");
  keptAudit.run(null, 'http:read', X_HOST, 'run-kept', null);
  keptAudit.run(null, 'http:read', `GET https://${X_HOST}/admin/api/orders.json?status=any`, 'run-kept', null);
  keptAudit.run(null, 'http:read', 'GET https://ACME.MyShopify.com./admin', 'run-kept', null);
  keptAudit.run(null, 'http:read', 'GET https://example.org/r', 'run-kept', `https%3A%2F%2F${X_HOST}%2Fcart`);
  keptAudit.run(`owner via ${X_HOST}`, 'http:read', 'GET https://example.org/s', 'run-kept', null);
  keptAudit.run(null, 'http:read', `GET https://${Y_HOST}/admin`, 'run-kept-y', null);
  keptAudit.run(null, 'http:read', 'GET https://acme2.myshopify.com/admin and xacme.myshopify.com', 'run-kept-y', null);
  keptAudit.run(null, 'http:read', `GET https://example.org/r?next=https%3A%2F%2F${X_HOST}%2Fcart&note=20%`, 'run-kept', null);
  keptAudit.run(null, 'http:read', JSON.stringify({ note: `x\n${X_HOST}` }), 'run-kept', null);
  keptAudit.run(null, 'http:read', 'GET https://\uff41\uff43\uff4d\uff45.myshopify.com/admin', 'run-kept', null);
  keptAudit.run(null, 'http:read', 'GET https://acme.myshopify.com.evil.example/a and https://acme.myshopify.com%2Eevil.example/b', 'run-kept-y', null);
  keptAudit.run(null, 'http:read', 'GET https://acme%C2%AD.myshopify.com/admin', 'run-kept', null);
  keptAudit.run(null, 'http:read', 'GET https://acme.myshopify.com\uff05\uff12\uff25evil.example/c', 'run-kept-y', null);
  keptAudit.run(null, 'http:read', 'GET https://example.org/t', 'run-kept', null);

  const grant = d.prepare("INSERT INTO workflow_grants (id, workflow_id, contract_json, accepted_by, name, accepted_at, checksum, binding, trigger_id, cron, bound_params_json, after_untrusted) VALUES (?, ?, ?, 'owner', NULL, '2026-12-01T00:00:00.000Z', ?, 'keyed', 't', '0 3 * * *', '{}', 0)");
  const contract = (hosts: string[]): string => JSON.stringify({ version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['PUT'], hostPatterns: hosts, pathPatterns: ['/admin/*'], paramConstraints: {} });
  grant.run('wg-x-only', 'wf-1', contract([X_HOST]), 'c1');
  grant.run('wg-x-mixed', 'wf-2', contract(['ACME.myshopify.com.', 'api.example.com']), 'c2');
  grant.run('wg-y', 'wf-3', contract([Y_HOST]), 'c3');
  grant.run('wg-glob', 'wf-4', contract(['*.myshopify.com', 'acme2.myshopify.com']), 'c4');
  // Workflows with their accepted grants: the shop alone, the shop beside a neighbour, a glob and
  // the neighbour. Each schedule binds a value; one names the shop.
  acceptedWorkflow('wf-shop', [X_HOST], { shop: X_HOST, limit: 5 });
  acceptedWorkflow('wf-pair', [X_HOST, 'acme2.myshopify.com'], { store: 'acme2.myshopify.com' });
  acceptedWorkflow('wf-glob', ['*.myshopify.com', 'acme2.myshopify.com'], { store: 'https://acme2.myshopify.com/admin', note: 'xacme.myshopify.com' });

  const event = d.prepare("INSERT INTO inbound_events (id, trigger_id, dedup_key, received_at, state, reason, run_id, values_json, headers_json, updated_at) VALUES (?, 'wh', ?, '2026-12-01T00:00:00.000Z', ?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')");
  const headers = (shop: string): string => JSON.stringify({ 'x-shopify-topic': 'orders/create', 'x-shopify-shop-domain': shop, 'x-shopify-webhook-id': 'w' });
  event.run('ev-x-done', 'k-x-done', 'done', null, 'run-1', null, headers(X_HOST));
  event.run('ev-x-waiting', 'k-x-waiting', 'received', null, null, JSON.stringify({ values: { order: `#1001 at ${X_HOST}` } }), headers(X_HOST));
  event.run('ev-x-failed', 'k-x-failed', 'failed', `Could not update order #1002 on ${X_HOST}.`, 'run-2', JSON.stringify({ values: { order: '#1002' } }), headers('Acme.myshopify.com'));
  event.run('ev-y', 'k-y', 'received', null, null, JSON.stringify({ values: { order: '#2001' } }), headers(Y_HOST));
  event.run('ev-acme2', 'k-acme2', 'failed', 'Could not update order #3 on acme2.myshopify.com.', 'run-3', null, headers('acme2.myshopify.com'));
  // A delivery from elsewhere whose run's result names the shop, and one whose result does not.
  event.run('ev-hook-failed', 'k-hook-failed', 'failed', `Stock sync with https://${X_HOST}/admin stopped.`, 'run-4', null, JSON.stringify({ 'x-github-event': 'push' }));
  event.run('ev-hook-other', 'k-hook-other', 'failed', 'Stock sync stopped: timeout.', 'run-5', null, JSON.stringify({ 'x-github-event': 'push' }));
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
    audit: all("SELECT * FROM audit_log WHERE run_id IN ('plan-y', 'run-kept-y') ORDER BY id"),
    triggers: all("SELECT * FROM triggers WHERE id IN ('keep-y', 'keep-neighbour', 'bulk-plan-y', 'bulk-preview-plan-y', 'bulk-plan-acme2', 'bulk-preview-plan-acme2', 'sched-wf-glob', 'plan-text-y', 'plan-watch-y', 'plan-hook-y') ORDER BY id"),
    workflows: all("SELECT * FROM workflows WHERE id = 'wf-glob'"),
    workflowGrants: all("SELECT * FROM workflow_grants WHERE id IN ('wg-y', 'wg-glob', 'rec-wf-glob') ORDER BY id"),
    events: all("SELECT * FROM inbound_events WHERE id IN ('ev-y', 'ev-acme2', 'ev-hook-other') ORDER BY id"),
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
  // The cleanup's directory, absent here: the erasure's files step finds it empty.
  store.configureFlatFilePass({ apisDir: join(dir, 'apis'), dataDir: dir, startState: 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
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
  vi.unstubAllEnvs();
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

  it('(c) the shop\'s destinations in the vault bindings survive erasure → gone, each name keeps its others, a name left with none stays bound to a destination no request reaches', async () => {
    await eraseX();
    expect(binding('S_CID')).toEqual([`https://${Y_HOST}`, `https://${Y_HOST}/admin/oauth/access_token`]);
    expect(binding('ACME_ONLY')).toEqual([ERASED_DESTINATION]);
    // It parses as a URL on the reserved domain, and is not spelled as the parser spells one, so no
    // request's origin and no profile's destination is ever equal to it.
    const parsedPlaceholder = new URL(ERASED_DESTINATION);
    expect(parsedPlaceholder.hostname).toBe('erased.invalid');
    expect([`${parsedPlaceholder.protocol}//${parsedPlaceholder.host}`, parsedPlaceholder.origin, parsedPlaceholder.href]).not.toContain(ERASED_DESTINATION);
    expect(binding('OTHER_ONLY')).toEqual([`https://${Y_HOST}`]);
    expect(binding('NEIGHBOURS')).toEqual(['https://acme2.myshopify.com', 'https://xacme.myshopify.com', 'https://acme.myshopify.com.evil.example']);
    expect(count('SELECT COUNT(*) AS n FROM vault_name_bindings WHERE endpoints LIKE ?', `%//${X_HOST}"%`)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM vault_name_bindings WHERE endpoints LIKE ?', `%//${X_HOST}/%`)).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(c) a name the owner binds again after the erasure keeps only the new destination, not the placeholder', async () => {
    await eraseX();
    new VaultNameBindings(db()).extend({ kind: 'owner' }, 'ACME_ONLY', ['https://acme2.myshopify.com']);
    expect(binding('ACME_ONLY')).toEqual(['https://acme2.myshopify.com']);
  });

  it('(d) a bulk run on exactly the shop\'s host that no container record holds survives erasure → gone with its targets, probes, triggers and audit rows; runs on any other host stay', async () => {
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

  it('(f) the shop\'s host in a workflow\'s contract survives erasure → gone from the contract, the neighbour stays, and every grant record naming the shop is deleted', async () => {
    // Before: both runs are handed their grants, with the request grant switched on.
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    expect(decide('wf-shop').contract?.hostPatterns).toEqual([X_HOST]);
    expect(decide('wf-pair').contract?.hostPatterns).toEqual([X_HOST, 'acme2.myshopify.com']);
    await eraseX();
    expect(all<{ id: string }>('SELECT id FROM workflow_grants ORDER BY id').map((r) => r.id)).toEqual(['rec-wf-glob', 'wg-glob', 'wg-y']);
    expect(contractOf('wf-pair')).toEqual(reviewed(['acme2.myshopify.com']));
    expect(contractOf('wf-shop')).toEqual(reviewed([]));
    for (const id of ['wf-shop', 'wf-pair']) {
      const d = decide(id);
      expect(d.contract).toBeUndefined();
      expect(d.note).toMatch(/^Ran without its write grant: /);
    }
    // The schedule's value that named the shop goes; the others stay.
    expect(JSON.parse((db().prepare("SELECT params_json FROM triggers WHERE id = 'sched-wf-shop'").get() as { params_json: string }).params_json)).toEqual({ limit: 5 });
    expect(JSON.parse((db().prepare("SELECT params_json FROM triggers WHERE id = 'sched-wf-pair'").get() as { params_json: string }).params_json)).toEqual({ store: 'acme2.myshopify.com' });
    expect(count("SELECT COUNT(*) AS n FROM workflow_grants WHERE lower(contract_json) LIKE '%\"acme.myshopify.com%'")).toBe(0);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(f) a workflow whose only host was the shop: its contract keeps an empty host list, which grants a request to no host, the former shop included', async () => {
    vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', '1');
    const put = (host: string) => ({ url: `https://${host}/admin/products.json`, method: 'PUT' });
    // The gate a run's request meets before it is sent (`contractGrants`, read by the permission
    // guard and by http_request's own consent gate): before, the contract handed to the run
    // grants the write on the shop.
    const handed = decide('wf-shop').contract;
    expect(handed).toBeDefined();
    // `decide` reads the records; the runner's grant decider adds its proof of the acceptance.
    expect(contractGrants('http_request', put(X_HOST), acceptedWorkflowContract(handed!))).toBe(true);
    await eraseX();
    expect(contractOf('wf-shop').hostPatterns).toEqual([]);
    // The workflow's own contract now grants no host, not every host; the run is not handed it.
    // Asked here as if it had been accepted, so its host list is what refuses.
    const emptied = acceptedWorkflowContract(contractOf('wf-shop'));
    for (const host of [X_HOST, 'acme2.myshopify.com', 'api.example.com']) {
      expect(contractGrants('http_request', put(host), emptied), host).toBe(false);
    }
    expect(decide('wf-shop').contract).toBeUndefined();
  });

  it('(f) the changed contract alone withholds the grant: with the record of the acceptance put back, the checksum no longer holds', async () => {
    const record = db().prepare("SELECT * FROM workflow_grants WHERE id = 'rec-wf-pair'").get() as Record<string, unknown>;
    expect(decide('wf-pair').contract).toBeDefined();
    await eraseX();
    const cols = Object.keys(record);
    db().prepare(`INSERT INTO workflow_grants (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => record[c]));
    const d = decide('wf-pair');
    expect(d.contract).toBeUndefined();
    expect(d.note).toMatch(/changed after the grant was accepted/);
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
    // A reason that names the shop goes, on the shop's delivery and on any other; other reasons stay.
    expect(all<{ id: string; reason: string | null; state: string }>("SELECT id, reason, state FROM inbound_events WHERE id IN ('ev-x-failed', 'ev-hook-failed', 'ev-hook-other') ORDER BY id")).toEqual([
      { id: 'ev-hook-failed', reason: null, state: 'failed' },
      { id: 'ev-hook-other', reason: 'Stock sync stopped: timeout.', state: 'failed' },
      { id: 'ev-x-failed', reason: null, state: 'failed' },
    ]);
    expect(othersSnapshot()).toEqual(before);
  });

  it('(h) the stored cause of a run that was refused a page on the shop is cleared; one that names another shop stays', async () => {
    const cause = (host: string): string => JSON.stringify({ kind: 'read_refused', hosts: ['a.example.com', host] });
    const insert = db().prepare("INSERT INTO triggers (id, title, last_run_status, last_run_cause) VALUES (?, 'weekly report', 'failed', ?)");
    insert.run('plan-read-x', cause(X_HOST));
    insert.run('plan-read-y', cause(Y_HOST));
    await eraseX();
    const stored = (id: string): unknown => (db().prepare('SELECT last_run_cause AS c FROM triggers WHERE id = ?').get(id) as { c: string | null }).c;
    expect(stored('plan-read-x')).toBeNull();
    expect(stored('plan-read-y')).toBe(cause(Y_HOST));
  });

  it('(h) a kept plan whose title, description and cause name the shop: the host is replaced in its text, its cause cleared, its stamp taken off, and it is switched off; the other shop\'s plans stay as they were', async () => {
    await eraseX();
    expect(db().prepare("SELECT confirmed_at, confirmed_by, confirmed_hosts, stamp_connections, text_by, text_by_mandate_id, consent_reminded_at FROM triggers WHERE id = 'plan-text-x'").get())
      .toEqual({ confirmed_at: null, confirmed_by: null, confirmed_hosts: null, stamp_connections: null, text_by: 'lynox', text_by_mandate_id: null, consent_reminded_at: null });
    const p = db().prepare("SELECT title, description, condition_json, last_run_cause, enabled FROM triggers WHERE id = 'plan-text-x'").get() as Record<string, unknown>;
    expect(p).toEqual({
      title: `Prices on ${ERASED_STORE_TEXT}`,
      description: `Every night compare prices on https://${ERASED_STORE_TEXT}/admin with ${ERASED_STORE_TEXT}. and report.`,
      condition_json: JSON.stringify({ schedule_cron: '0 2 * * *', watch_config: null }),
      last_run_cause: null,
      enabled: 0,
    });
    expect(othersSnapshot()).toEqual(before);
  });

  it('(h) switched on again by the owner, the rewritten plan does not run on the old stamp: it waits for the owner to confirm what it now says', async () => {
    const t = new TriggerStore(engine);
    db().prepare("UPDATE triggers SET next_run_at = '2026-12-01T00:00:00.000Z' WHERE id = 'plan-text-x'").run();
    const later = new Date(Date.now() + 86_400_000).toISOString();
    expect(t.getDue(later).map((r) => r.id)).toContain('plan-text-x');
    await eraseX();
    expect(t.setEnabled('plan-text-x', true)).toBe(true);
    expect(t.getDue(later).map((r) => r.id)).not.toContain('plan-text-x');
  });

  it('(h) a watch on a page of the shop loses its address and baseline and is switched off, so it is not due again', async () => {
    await eraseX();
    const t = new TriggerStore(engine);
    const w = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'plan-watch-x'").get() as { condition_json: string; enabled: number };
    expect(JSON.parse(JSON.parse(w.condition_json).watch_config as string)).toEqual({ interval_minutes: 60, selector: null });
    expect(w.enabled).toBe(0);
    // A percent-encoded mention in another setting is replaced, and that watch stops as well.
    const e = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'plan-watch-encoded'").get() as { condition_json: string; enabled: number };
    expect(JSON.parse(JSON.parse(e.condition_json).watch_config as string)).toEqual({ url: 'https://example.org/r', interval_minutes: 60, selector: ERASED_STORE_TEXT });
    expect(e.enabled).toBe(0);
    expect(t.getDue(new Date(Date.now() + 86_400_000).toISOString()).map((r) => r.id)).not.toContain('plan-watch-x');
    // Fullwidth letters are the same host to a URL: that watch loses its address too.
    const wide = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'plan-watch-wide'").get() as { condition_json: string; enabled: number };
    expect(JSON.parse(JSON.parse(wide.condition_json).watch_config as string)).toEqual({ interval_minutes: 60, selector: null });
    expect(wide.enabled).toBe(0);
    // A baseline that names the shop after a line break, on a watch of another page: the page stays, the host goes.
    const sum = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'plan-watch-summary'").get() as { condition_json: string; enabled: number };
    expect(JSON.parse(JSON.parse(sum.condition_json).watch_config as string)).toEqual({ url: 'https://example.org/list', interval_minutes: 60, selector: null, last_hash: 'h3', last_summary: `Changes:\n${ERASED_STORE_TEXT} now lists 3 sofas` });
    expect(sum.enabled).toBe(0);
  });

  it('(h) a watch write that comes after the step over settings read before it is refused: on the shop\'s page, and on another page whose settings named the shop', async () => {
    const t = new TriggerStore(engine);
    const readOf = (id: string): string => JSON.parse((db().prepare('SELECT condition_json FROM triggers WHERE id = ?').get(id) as { condition_json: string }).condition_json).watch_config as string;
    const condOf = (id: string): string => (db().prepare('SELECT condition_json FROM triggers WHERE id = ?').get(id) as { condition_json: string }).condition_json;
    const read = { onShop: readOf('plan-watch-x'), foreign: readOf('plan-watch-encoded') };
    await eraseX();
    const after = { onShop: condOf('plan-watch-x'), foreign: condOf('plan-watch-encoded') };
    // The foreign page's address is kept: only the selector that named the shop changed.
    expect(JSON.parse(JSON.parse(after.foreign).watch_config as string)).toMatchObject({ url: 'https://example.org/r' });
    t.updateWatchConfig('plan-watch-x', JSON.stringify({ ...JSON.parse(read.onShop) as object, last_hash: 'h9', last_summary: 'Sale: 30% off' }), read.onShop);
    t.updateWatchConfig('plan-watch-encoded', JSON.stringify({ ...JSON.parse(read.foreign) as object, last_hash: 'h9', last_summary: `Now on ${X_HOST}` }), read.foreign);
    expect(condOf('plan-watch-x')).toBe(after.onShop);
    expect(condOf('plan-watch-encoded')).toBe(after.foreign);
  });

  it('(h) a paused watch whose settings did not change stores its baseline over what it read; settings read before a change are refused', () => {
    const t = new TriggerStore(engine);
    const first = JSON.stringify({ url: 'https://example.org/p', interval_minutes: 60 });
    db().prepare('INSERT INTO triggers (id, title, source, condition_json, enabled) VALUES (?, ?, \'watch\', ?, 0)')
      .run('watch-paused', 'Paused', JSON.stringify({ schedule_cron: null, watch_config: first }));
    const second = JSON.stringify({ url: 'https://example.org/p', interval_minutes: 60, last_hash: 'h5', last_summary: 's' });
    t.updateWatchConfig('watch-paused', second, first);
    const stored = (): Record<string, unknown> => JSON.parse(JSON.parse((db().prepare("SELECT condition_json FROM triggers WHERE id = 'watch-paused'").get() as { condition_json: string }).condition_json).watch_config as string) as Record<string, unknown>;
    expect(stored()).toMatchObject({ last_hash: 'h5', last_summary: 's' });
    // A second run that read the first settings, before the write above changed them.
    t.updateWatchConfig('watch-paused', JSON.stringify({ url: 'https://example.org/p', interval_minutes: 60, last_hash: 'h6' }), first);
    expect(stored()['last_hash']).toBe('h5');
  });

  it('(h) a watch on another page whose selector spells the shop with an escape in its own text loses that selector and is switched off', async () => {
    db().prepare('INSERT INTO triggers (id, title, source, condition_json) VALUES (?, ?, \'watch\', ?)')
      .run('watch-escaped', 'Escaped', JSON.stringify({ schedule_cron: null, watch_config: JSON.stringify({ url: 'https://example.org/e', interval_minutes: 60, selector: 'a[href*="\\u0061cme.myshopify.com"]' }) }));
    await eraseX();
    const w = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'watch-escaped'").get() as { condition_json: string; enabled: number };
    expect(JSON.parse(JSON.parse(w.condition_json).watch_config as string)).toEqual({ url: 'https://example.org/e', interval_minutes: 60, selector: ERASED_STORE_TEXT });
    expect(w.enabled).toBe(0);
  });

  it('(h) a very long percent-encoded run that is no UTF-8 in a plan\'s text does not stop the step: the erasure ends done and the host is gone', async () => {
    db().prepare('INSERT INTO triggers (id, title, description) VALUES (?, ?, ?)').run('plan-long', 'Long', `${'%FF'.repeat(200_000)} ${X_HOST}`);
    await eraseX();
    const d = (db().prepare("SELECT description, enabled FROM triggers WHERE id = 'plan-long'").get() as { description: string; enabled: number });
    expect(d.description.endsWith(` ${ERASED_STORE_TEXT}`)).toBe(true);
    expect(d.enabled).toBe(0);
  });

  it('(i) an audit row with a NUL before a folded spelling of the shop is read and deleted', async () => {
    db().prepare("INSERT INTO audit_log (ts, actor_kind, actor_display, action, target, phase, correlation_id, run_id) VALUES ('2026-12-02T00:00:00.000Z', 'agent', ?, 'http:read', 'GET https://example.org/n', 'ok', 'k', 'run-nul')")
      .run('x\u0000 https://\uff41cme.myshopify.com/');
    await eraseX();
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE run_id = 'run-nul'")).toBe(0);
  });

  it('(h) a mapping value that spells the shop with an escape in its own text is replaced, and that trigger is switched off', async () => {
    await eraseX();
    const e = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'plan-hook-escaped'").get() as { condition_json: string; enabled: number };
    expect(JSON.parse(e.condition_json).webhook.mapping).toEqual({ note: ERASED_STORE_TEXT, order: '$.id' });
    expect(e.enabled).toBe(0);
  });

  it('(h) a webhook trigger that served the erased connection is switched off and accepts no delivery; its mapping no longer names the shop', async () => {
    db().prepare("UPDATE triggers SET route_token_hash = 'rt-x', effect = 'run_workflow' WHERE id = 'plan-hook-x'").run();
    db().prepare("UPDATE triggers SET route_token_hash = 'rt-y', effect = 'run_workflow' WHERE id = 'plan-hook-y'").run();
    const before2 = db().prepare("SELECT * FROM triggers WHERE id = 'plan-hook-y'").get();
    const t = new TriggerStore(engine);
    expect(t.findWebhookReceiver('rt-x')).toBeDefined();
    await eraseX();
    expect(t.findWebhookReceiver('rt-x')).toBeUndefined();
    const h = db().prepare("SELECT condition_json, enabled FROM triggers WHERE id = 'plan-hook-x'").get() as { condition_json: string; enabled: number };
    // The entry whose key named the shop goes whole; a value that named it is replaced.
    expect(JSON.parse(h.condition_json).webhook.mapping).toEqual({ shop: ERASED_STORE_TEXT, order: '$.id' });
    expect(h.enabled).toBe(0);
    // One whose settings never named the shop: its connection is gone, and it is switched off too.
    const plain = db().prepare("SELECT source_connection_id, condition_json, enabled FROM triggers WHERE id = 'plan-hook-x-plain'").get() as { source_connection_id: string | null; condition_json: string; enabled: number };
    expect(plain).toEqual({ source_connection_id: null, condition_json: JSON.stringify({ schedule_cron: null, watch_config: null, webhook: { verifier: 'shopify-hmac', mapping: { order: '$.id' }, state: 'connection_removed' } }), enabled: 0 });
    expect(t.findWebhookReceiver('rt-y')).toBeDefined();
    expect(db().prepare("SELECT * FROM triggers WHERE id = 'plan-hook-y'").get()).toEqual(before2);
  });

  it('(i) every audit row of a kept run that names the shop in any column, in any spelling, is deleted; the other shop\'s and the neighbours\' rows stay byte for byte', async () => {
    const kept = all<{ id: number }>("SELECT id FROM audit_log WHERE run_id = 'run-kept' ORDER BY id").map((r) => r.id);
    expect(kept).toHaveLength(10);
    await eraseX();
    expect(all<{ target: string }>("SELECT target FROM audit_log WHERE run_id = 'run-kept' ORDER BY id").map((r) => r.target)).toEqual(['GET https://example.org/t']);
    const everything = all<Record<string, unknown>>('SELECT * FROM audit_log');
    for (const r of everything) {
      for (const v of Object.values(r)) {
        if (typeof v !== 'string') continue;
        expect(namesWholeHost(v, X_HOST), v).toBe(false);
        const read = v.normalize('NFKC').replace(/\\n/g, ' ').replace(/(?:%[0-9a-f]{2})+/gi, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
        expect(namesWholeHost(read.replace(/\p{Cf}/gu, ''), X_HOST), v).toBe(false);
      }
    }
    expect(othersSnapshot()).toEqual(before);
  });

  it('(i) an audit row is still never changed: an update outside the erasure is refused after it', async () => {
    await eraseX();
    expect(() => db().prepare("UPDATE audit_log SET target = 'x' WHERE run_id = 'run-kept'").run()).toThrow(/never changed/);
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
    // A second stored profile on the same shop. Nothing refuses one; what keeps its host is this
    // filter: a host another stored profile reaches is not cleared.
    const twin = storeProfile('shop-acme-2', 'acme');
    expect(erasedStoreHosts(db(), X, xProfile, [...store.knownProfiles(), twin])).toEqual([]);
    // A snapshot host that is no store host is not cleared anywhere.
    db().prepare('INSERT INTO connection_grant_hosts (grant_id, hosts_json) VALUES (?, ?)').run(grantsOf(X)[0], JSON.stringify(['api.example.com', 'shop.acme.myshopify.com', X_HOST]));
    expect(erasedStoreHosts(db(), X, undefined, [])).toEqual([X_HOST]);
  });
});

/** Every row of the places a–g the step writes, but the removal record's label (read apart). */
function placesSnapshot(): Snapshot {
  return {
    grantHosts: all('SELECT * FROM connection_grant_hosts ORDER BY id'),
    bindings: all('SELECT * FROM vault_name_bindings ORDER BY name'),
    runs: all('SELECT * FROM bulk_runs ORDER BY id'),
    targets: all('SELECT * FROM bulk_targets ORDER BY run_id, seq'),
    probes: all('SELECT * FROM bulk_host_probes ORDER BY host, run_id'),
    audit: all('SELECT * FROM audit_log WHERE run_id IS NOT NULL ORDER BY id'),
    triggers: all('SELECT id, confirmed_hosts, last_run_result, last_run_member_notes, params_json FROM triggers ORDER BY id'),
    workflows: all('SELECT id, definition_json FROM workflows ORDER BY id'),
    workflowGrants: all('SELECT * FROM workflow_grants ORDER BY id'),
    events: all('SELECT * FROM inbound_events ORDER BY id'),
  };
}

/** The store, with what the import waits on and the profiles it waits to write as given. */
function storeWithImport(waitsOn: () => number, waiting: () => ApiProfile[]): ErasureApiStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'importWaitsOn') return () => Array.from({ length: waitsOn() }, (_, i) => ({ file: `waiting-${String(i)}.json` }));
      if (prop === 'waitingProfiles') return () => waiting();
      const v: unknown = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe('what the store has not stored yet', () => {
  it('a profile the import waits to write on the same shop counts as another stored profile: the shop\'s host is left everywhere', async () => {
    const twin = storeProfile('shop-acme-2', 'acme');
    const id = await begin(erasureWith(undefined, undefined, () => storeWithImport(() => 0, () => [twin])));
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    // The connection's own rows go; nothing on the shared host does.
    expect(grantHostsOf(X)).toEqual([]);
    expect(binding('ACME_ONLY')).toEqual([`https://${X_HOST}`, `https://${X_HOST}/admin/oauth/access_token`]);
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'plan-x'")).toBe(1);
    expect(contractOf('wf-shop').hostPatterns).toEqual([X_HOST]);
    expect(count("SELECT COUNT(*) AS n FROM workflow_grants WHERE id = 'rec-wf-shop'")).toBe(1);
  });

  it('while the import waits on entries, the step writes nothing and the run stays pending there; once it no longer waits, a later attempt clears every place', async () => {
    let waits = 1;
    const places = placesSnapshot();
    const e = erasureWith(undefined, undefined, () => storeWithImport(() => waits, () => []));
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 1, released_at: null });
    // Not even the grants' host snapshots go: a later attempt reads the shop's host there.
    expect(placesSnapshot()).toEqual(places);
    waits = 0;
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
    expect(othersSnapshot()).toEqual(before);
  });
});

describe('a start that could not look for profile files', () => {
  it('the step writes nothing and the run stays pending there; a start that could look clears every place', async () => {
    let waits = 1;
    const id = await begin(erasureWith(undefined, undefined, () => storeWithImport(() => waits, () => [])));
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 1 });
    waits = 0;
    const places = placesSnapshot();
    /** The store of a new start, as the boot wires it. */
    const started = (state: 'unknown' | null): ApiStore => {
      const next = new ApiStore();
      const cs = new ConnectionStore(engine);
      next.importFromDirectoryIfNeeded(join(dir, 'apis'), cs, state);
      next.loadFromConnections(cs);
      next.setConnectionStore(cs);
      next.configureFlatFilePass({ apisDir: join(dir, 'apis'), dataDir: dir, startState: state ?? 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
      return next;
    };
    const blind = started('unknown');
    await erasureWith(undefined, undefined, () => blind).resumeOpen();
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 2, released_at: null });
    expect(placesSnapshot()).toEqual(places);
    const seeing = started(null);
    await erasureWith(undefined, undefined, () => seeing).resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
  });
});

describe('a step that cannot run keeps the mark until a later attempt gets through', () => {
  it('a write that fails last: the run stops at the step with the mark set and none of its earlier writes kept; a retry completes and clears every place', async () => {
    // The deliveries are the step's last place: the abort comes after every other place was written.
    db().exec(`CREATE TEMP TRIGGER fail_remains BEFORE UPDATE ON main.inbound_events BEGIN SELECT RAISE(ABORT, 'not now'); END;`);
    const places = placesSnapshot();
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 1, released_at: null });
    expect(store.storedProfile(X)).toBeUndefined();
    // One transaction: none of the places a–f written before the abort kept its write.
    expect(placesSnapshot()).toEqual(places);
    expect(grantHostsOf(X)).toEqual([JSON.stringify([X_HOST])]);
    expect(all<{ label: string | null }>('SELECT label FROM connection_records WHERE connection_id = ?', X)).toEqual([{ label: expect.any(String) }]);
    expect(binding('ACME_ONLY')).toEqual([`https://${X_HOST}`, `https://${X_HOST}/admin/oauth/access_token`]);
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'plan-x'")).toBe(1);
    expect(contractOf('wf-shop').hostPatterns).toEqual([X_HOST]);
    expect(count("SELECT COUNT(*) AS n FROM workflow_grants WHERE id IN ('wg-x-only', 'rec-wf-shop', 'rec-wf-pair')")).toBe(3);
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

  it('a bulk run on the shop\'s host that no container record holds, whose trigger a loop holds: asked to stop and waited for with the mark set, then deleted once it lets go', async () => {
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

  it('a held run the step first sees long after the mark still gets the whole wait, counted from that first sight', async () => {
    let clock = new Date('2026-12-17T08:00:00.000Z');
    const now = (): Date => clock;
    // The first attempt stops at the step without a fence, so no trigger is touched.
    db().exec(`CREATE TEMP TRIGGER fail_remains BEFORE UPDATE ON main.inbound_events BEGIN SELECT RAISE(ABORT, 'not now'); END;`);
    const id = await begin(erasureWith(undefined, now));
    expect(row(id)).toMatchObject({ state: 'running', phase: 'profile_removed', attempts: 1, released_at: null });
    db().exec('DROP TRIGGER temp.fail_remains;');
    // Two hours after the mark, well past the mark's own wait, a loop holds the run's trigger.
    clock = new Date(clock.getTime() + 2 * 60 * 60_000);
    const firstSeen = clock.toISOString();
    db().prepare("UPDATE triggers SET lease_until = '2999-01-01T00:00:00.000Z' WHERE id = 'bulk-plan-x'").run();
    const stopped: string[] = [];
    const fence = (): ErasureBulkFence => ({ triggers: new TriggerStore(engine), ledger: { stop: (r) => { stopped.push(r); }, leftWrites: () => false } });
    const e = erasureWith(fence, now);
    await e.resumeOpen();
    expect(stopped).toEqual(['plan-x']);
    expect(row(id)).toMatchObject({ state: 'running', released_at: null, attempts: 1 });
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'plan-x'")).toBe(1);
    expect(e.readSinks(id)[REMAINS_WAIT]).toMatchObject({ state: 'pending', held: ['plan-x'], since: firstSeen });
    // Still within the wait from the first sight: it waits on, and the first sight stays.
    clock = new Date(Date.parse(firstSeen) + BULK_LEASE_WAIT_MS - 1_000);
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'running', released_at: null, attempts: 1 });
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id = 'plan-x'")).toBe(1);
    expect(e.readSinks(id)[REMAINS_WAIT]?.since).toBe(firstSeen);
    // Past it: the run and its triggers are deleted under the lease.
    clock = new Date(Date.parse(firstSeen) + BULK_LEASE_WAIT_MS + 1_000);
    await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'done', phase: 'done' });
    expect(count("SELECT COUNT(*) AS n FROM bulk_runs WHERE id IN ('plan-x', 'plan-x-loud')")).toBe(0);
    expect(e.readSinks(id)[REMAINS_WAIT]).toMatchObject({ state: 'done', since: firstSeen });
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

describe('a run a store erasure overlapped books no result of its own', () => {
  const resultOf = (id: string): { last_run_result: string | null; last_run_cause: string | null; last_run_member_notes: string | null; last_run_status: string | null } =>
    db().prepare('SELECT last_run_result, last_run_cause, last_run_member_notes, last_run_status FROM triggers WHERE id = ?').get(id) as never;
  const taskManager = (): TaskManager => { history.setVerbGraph(engine); return new TaskManager(history); };
  const cause = { kind: 'http', url: `https://${X_HOST}/admin/products.json` } as never;
  // The run's lease, as the worker takes it before the run reads anything.
  const leased = (id: string, since: string): void => {
    db().prepare('UPDATE triggers SET lease_holder = ?, lease_until = ?, lease_since = ? WHERE id = ?').run('loop-1', '2999-01-01T00:00:00.000Z', since, id);
  };

  it('(j) a run that took its lease before the erasure and ends after it books the fixed sentence, without its cause or member lines', async () => {
    leased('keep-y', new Date(Date.now() - 1_000).toISOString());
    await eraseX();
    taskManager().recordTaskRun('keep-y', `Updated 3 products on ${X_HOST}.`, 'success', { cause, memberNotes: [`note on ${X_HOST}`] });
    expect(resultOf('keep-y')).toEqual({ last_run_result: STORE_ERASED_RESULT, last_run_cause: null, last_run_member_notes: null, last_run_status: 'success' });
    expect(sweep(X_HOST)).toEqual(SWEEPS.map(() => 0));
  });

  it('(j) a question\'s wait that ran out in a run an erasure overlapped books its sentence without the parked run\'s cause or member lines', async () => {
    leased('keep-y', new Date(Date.now() - 1_000).toISOString());
    await eraseX();
    taskManager().recordTaskRun('keep-y', WAIT_EXPIRED_RESULT, 'failed', { cause, memberNotes: [`profile of ${X_HOST}`] });
    expect(resultOf('keep-y')).toMatchObject({ last_run_result: WAIT_EXPIRED_RESULT, last_run_cause: null, last_run_member_notes: null });
  });

  it('(j) lynox\'s own sentence for a run\'s end is booked as it is, even when an erasure overlapped the run', async () => {
    leased('keep-y', new Date(Date.now() - 1_000).toISOString());
    await eraseX();
    for (const own of LYNOX_END_SENTENCES) {
      taskManager().recordTaskRun('keep-y', own, 'stopped', { keepSchedule: true, cause, memberNotes: [`profile of ${X_HOST}`] });
      // The sentence stays; the run's own cause and member lines still go: they can name the shop.
      expect(resultOf('keep-y')).toMatchObject({ last_run_result: own, last_run_cause: null, last_run_member_notes: null });
    }
  });

  it('(j) a run that took its lease after the erasure was released, and an end with no run, book their own result', async () => {
    await eraseX();
    const tm = taskManager();
    tm.recordTaskRun('keep-y', `Updated 3 products on ${Y_HOST}.`, 'success', { cause, memberNotes: ['a line'] });
    expect(resultOf('keep-y')).toMatchObject({ last_run_result: `Updated 3 products on ${Y_HOST}.`, last_run_cause: JSON.stringify(cause) });
    leased('keep-y', new Date(Date.now() + 1_000).toISOString());
    tm.recordTaskRun('keep-y', `Updated 4 products on ${Y_HOST}.`, 'success', { memberNotes: ['a line'] });
    expect(resultOf('keep-y').last_run_result).toBe(`Updated 4 products on ${Y_HOST}.`);
    expect(resultOf('keep-y').last_run_member_notes).not.toBeNull();
  });

  it('(j) a run that took its lease while an erasure ran, which then ended failed and unreleased, books the fixed sentence, and the check the worker reads before it pushes answers overlapped; released by a retry before the lease, the run books its own', async () => {
    // Every attempt fails at the remains step, so the erasure ends failed with its mark still set.
    db().exec(`CREATE TEMP TRIGGER fail_remains BEFORE UPDATE ON main.inbound_events BEGIN SELECT RAISE(ABORT, 'not now'); END;`);
    const e = erasureWith();
    const id = await begin(e);
    expect(row(id)).toMatchObject({ state: 'running', released_at: null });
    leased('keep-y', new Date(Date.now() + 1).toISOString());
    for (let i = 1; i < E6_MAX_ATTEMPTS; i++) await e.resumeOpen();
    expect(row(id)).toMatchObject({ state: 'failed', failed_step: 'remains', released_at: null });
    const tm = taskManager();
    tm.recordTaskRun('keep-y', `Updated 3 products on ${Y_HOST}.`, 'success', { cause, memberNotes: ['a line'] });
    expect(resultOf('keep-y')).toEqual({ last_run_result: STORE_ERASED_RESULT, last_run_cause: null, last_run_member_notes: null, last_run_status: 'success' });
    // The worker reads the same check right before it pushes or opens a chat.
    expect(new TriggerStore(engine).erasureOverlapsRun('keep-y')).toBe(true);
    // Control: a retry gets through and releases the erasure, then a run takes its lease.
    db().exec('DROP TRIGGER temp.fail_remains;');
    expect(e.retry(id)).toBe('started');
    await e.runOnce(id);
    expect(row(id).released_at).not.toBeNull();
    leased('keep-y', new Date(Date.now() + 1_000).toISOString());
    expect(new TriggerStore(engine).erasureOverlapsRun('keep-y')).toBe(false);
    tm.recordTaskRun('keep-y', `Updated 4 products on ${Y_HOST}.`, 'success', { cause, memberNotes: ['a line'] });
    expect(resultOf('keep-y')).toMatchObject({ last_run_result: `Updated 4 products on ${Y_HOST}.`, last_run_cause: JSON.stringify(cause) });
  });

  it('(j) an erasure going on now overlaps every run, and so does one that failed and was never released, however long ago', () => {
    const t = new TriggerStore(engine);
    const mark = db().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, deadline)
      VALUES (?, 'store', ?, 'owner_remove', 'marked', 0, ?, ?, ?, ?)`);
    const longAgo = '2026-01-01T00:00:00.000Z';
    const since = new Date().toISOString();
    const after = new Date(Date.parse(since) + 1).toISOString();
    mark.run('e-done', 'c-2', 'done', longAgo, longAgo, longAgo);
    expect(t.erasureOverlaps(since)).toBe(false);
    // Failed before the run started, never released.
    mark.run('e-failed', 'c-1', 'failed', longAgo, null, longAgo);
    expect(t.erasureOverlaps(since)).toBe(true);
    // Released by a retry before the run started: it no longer counts.
    db().prepare("UPDATE containment_erasures SET released_at = ? WHERE id = 'e-failed'").run(longAgo);
    expect(t.erasureOverlaps(since)).toBe(false);
    // Marked after the run started, then failed: it may have cleared the shop before it failed.
    mark.run('e-late', 'c-3', 'failed', after, null, longAgo);
    expect(t.erasureOverlaps(since)).toBe(true);
    db().prepare("DELETE FROM containment_erasures WHERE id = 'e-late'").run();
    // Released after the run started.
    db().prepare("UPDATE containment_erasures SET released_at = ? WHERE id = 'e-done'").run(after);
    expect(t.erasureOverlaps(since)).toBe(true);
    db().prepare("UPDATE containment_erasures SET released_at = ? WHERE id = 'e-done'").run(longAgo);
    mark.run('e-running', 'c-4', 'running', longAgo, null, longAgo);
    expect(t.erasureOverlaps(since)).toBe(true);
    // The record of a profile that could not be read marked nothing and erased nothing.
    db().prepare("DELETE FROM containment_erasures WHERE id = 'e-running'").run();
    db().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, released_at, deadline)
      VALUES ('e-unreadable', 'store', 'c-5', 'owner_remove', 'marked', 0, 'failed', 'profile_unreadable', ?, ?, ?)`).run(after, after, longAgo);
    expect(t.erasureOverlaps(since)).toBe(false);
    mark.run('e-running', 'c-4', 'running', longAgo, null, longAgo);
    // Read from the run's lease: a trigger no run holds was not overlapped.
    expect(t.erasureOverlapsRun('keep-y')).toBe(false);
    leased('keep-y', since);
    expect(t.erasureOverlapsRun('keep-y')).toBe(true);
  });
});
