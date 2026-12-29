import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

// The writes here go to a fixture shop whose `/products/<id>` nobody has measured. These tests
// are about the write mechanics, under the probe a MEASURED form has (one confirmed probe per
// host, verb and kind); `bulk-write-forms.test.ts` covers the table and the unmeasured path.
// The describe 'an unmeasured write form' turns the stand-in off and gets the real table.
const formFixture = vi.hoisted(() => ({ measured: true }));
vi.mock('./bulk-write-forms.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./bulk-write-forms.js')>();
  const stand = (host: string, method: string | null): boolean => formFixture.measured && host === 'shop.example.com' && method !== null;
  return {
    ...real,
    isMeasuredWriteForm: (host: string, path: string, method: string) => stand(host, method) || real.isMeasuredWriteForm(host, path, method),
    writeFormOf: (host: string, paths: readonly string[], method: string | null) =>
      stand(host, method) && paths.length > 0 ? 'measured' : real.writeFormOf(host, paths, method),
  };
});

import dns from 'node:dns/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { Containment } from './containment.js';
import { pluginDoorAllowKey, setPluginDoorAllowSource } from './outbound-write.js';
import { BulkLedger, BULK_CLAIM_STALE_MS, BULK_HALT_REASONS, FIRST_JUDGED_RUN_MAX, JUDGED_SAMPLE_SIZE, resourceKindOf, type BulkRunForApply } from './bulk-ledger.js';
import type { StoreAttachRefusal } from './shopify-host.js';
import type { AttachedConnection } from './bulk-connection.js';
import {
  BULK_PAUSE_STOP_CHECK_MS, BULK_RETRY_AFTER_CAP_MS, BulkHostBudget, externalClient, externalWriter, mintBulkContract, parseBulkContract, planExternal, refusedAnswer, writeMethodOf,
  type BulkWriteMethod, type ExternalClient,
} from './bulk-external.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { runBulkPreview } from './bulk-preview.js';
import { BULK_NOTICES } from './bulk-notices.js';
import { bulkWriterFor, runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { setPinnedTransportForTests, StoreRequestRefusedError, type PinnedTransportInput } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { TriggerStore } from './trigger-store.js';
import { WorkerLoop } from './worker-loop.js';
import { ApiStore } from './api-store.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';
import { detectSecretInContent } from '../tools/builtin/http.js';
import { bulkStatusTool, formatStatus } from '../tools/builtin/bulk.js';
import type { IAgent } from '../types/index.js';
import { bindingsAsMigrated } from '../../tests/helpers/vault-bindings.js';
import { shopifySeoEntityFields } from './bulk-shopify.js';
import { judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import { approvedRunContract } from '../../tests/helpers/contract-brands.js';

/**
 * Build plan B, the write half (§1.4, §2.3–§2.4, §4 F5/F7): an approved external run is
 * PATCHed field by field, read back, and taken back against what the host kept — tested
 * against a shop that normalises what it is sent and keeps fields of its own.
 */

const HOST = 'shop.example.com';
const TOKEN = 'not-a-real-token-only-a-fixture';

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

interface Shop {
  items: Map<string, Record<string, unknown>>;
  requests: { method: string; path: string; body: unknown; auth: string | undefined }[];
  /** Per `METHOD path`, answered instead: a status, headers and a body. */
  special: Map<string, { status: number; headers?: Record<string, string>; body?: string }>;
  /** A PUT that replaces the resource with the body — the failure the probe is for. */
  replacingPut?: boolean;
  /** Paths whose write is applied and then answered 502: it landed, the answer says it failed. */
  landThenFail?: Set<string>;
  /** `METHOD path` whose request reaches the shop and whose connection then breaks. */
  dropAfter?: Set<string>;
  /** Per `METHOD path`, the store's pass refuses the request at the send (`StoreRequestRefusedError`). */
  passRefuses?: Set<string>;
  /** Per `METHOD path`, the answers of the next requests in order (0: the connection breaks);
   *  once used up, the shop answers as usual. */
  sequence?: Map<string, number[]>;
}

/** A price as the shop stores it: always two decimals. */
const normalise = (v: unknown): unknown => (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v).toFixed(2) : v);

function shop(): Shop {
  const s: Shop = { items: new Map(), requests: [], special: new Map() };
  for (let i = 0; i < 4; i++) {
    s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
  }
  return s;
}

function serve(s: Shop): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  let clock = 0;
  return setPinnedTransportForTests(async (input: PinnedTransportInput) => {
    const path = new URL(input.url).pathname;
    const body = input.body === undefined ? undefined : JSON.parse(input.body.toString('utf8')) as unknown;
    const auth = Object.entries(input.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
    s.requests.push({ method: input.method, path, body, auth });
    if (s.passRefuses?.has(`${input.method} ${path}`)) throw new StoreRequestRefusedError('Blocked: request to a Shopify store refused: the body names an access token. Do not retry it with a changed body.');
    if (s.dropAfter?.has(`${input.method} ${path}`)) throw new Error('connection reset');
    const next = s.sequence?.get(`${input.method} ${path}`)?.shift();
    if (next === 0) throw new Error('connection reset');
    if (next !== undefined) return new Response(null, { status: next, headers: next === 429 ? { 'retry-after': '1' } : {} });
    const sp = s.special.get(`${input.method} ${path}`);
    if (sp) return new Response(sp.body ?? null, { status: sp.status, headers: sp.headers ?? {} });
    const item = s.items.get(path);
    if (!item) return new Response(null, { status: 404 });
    if (input.method === 'PUT' && s.replacingPut) {
      for (const k of Object.keys(item)) if (k !== 'id') delete item[k];
    }
    if (input.method === 'PATCH' || input.method === 'PUT' || input.method === 'POST') {
      for (const [k, v] of Object.entries(body as Record<string, unknown>)) item[k] = normalise(v);
      item['updated_at'] = `t${String(++clock)}`;
      if (s.landThenFail?.has(path)) return new Response(null, { status: 502 });
      return new Response(null, { status: 204 });
    }
    if (input.method !== 'GET') return new Response(null, { status: 405 });
    return new Response(JSON.stringify(item), { status: 200 });
  });
}

const url = (i: number | string): string => `https://${HOST}/products/${String(i)}`;

function client(opts: { attach?: boolean; refuse?: StoreAttachRefusal; methods?: string[]; contract?: CapabilityContract; rateLimit?: () => string | null; rateLimitFreesInMs?: () => number | null; scan?: (text: string) => string | null; connectedAccount?: (url: string) => boolean; connection?: (url: string, method: string) => AttachedConnection | null; renew?: (url: string) => Promise<'renewed' | 'not-run' | 'ineligible' | 'dead' | 'client-misnamed' | 'erasing'>; reconnect?: 'ended' | 'client-misnamed' } = {}): ExternalClient {
  return externalClient({
    contract: approvedRunContract(opts.contract ?? mintBulkContract(HOST, [0, 1, 2, 3, 'x'].map(url))),
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (u, headers, method, out) => {
      opts.methods?.push(method);
      if (opts.refuse !== undefined) {
        if (out) {
          out.refusal = opts.refuse;
          if (opts.reconnect !== undefined) out.reconnect = opts.reconnect;
        }
        return null;
      }
      if (opts.attach === false) {
        if (opts.reconnect !== undefined && out !== undefined) out.reconnect = opts.reconnect;
        return null;
      }
      headers['authorization'] = `Bearer ${TOKEN}`;
      if (opts.renew !== undefined && out !== undefined) out.renew = () => opts.renew!(u);
      return opts.connection ? opts.connection(u, method) : { id: 'fixture', grantId: 'grant-1' };
    },
    rateLimit: opts.rateLimit ?? (() => null),
    rateLimitFreesInMs: opts.rateLimitFreesInMs ?? (() => null),
    scan: opts.scan ?? detectSecretInContent,
    connectedAccount: opts.connectedAccount ?? (() => false),
    recordRead: null,
  });
}

/** The writer as the worker builds it: from the run's OWN stored contract, or none. */
const contractWriter = (run: BulkRunForApply) => bulkWriterFor(run, null, (r) => {
  const contract = parseBulkContract(r.contractJson);
  const method = contract ? writeMethodOf(contract) : null;
  return contract && method ? externalWriter(client({ contract }), { method, sleep: noSleep }) : null;
});

const noSleep = async (): Promise<void> => {};
/** The writer the worker builds, over this test's client. */
const writerFor = (c: ExternalClient) => (run: BulkRunForApply) => bulkWriterFor(run, null, () => externalWriter(c, { sleep: noSleep }));

/** Plan, preview and approve an external run: what an owner does before the first write. */
/** A probe the owner confirmed for the host and verb — the fixture for tests that are not
 *  about the probe itself. */
function seedProbe(method: BulkWriteMethod = 'PATCH', kind = '/products/', probePath = `${kind}900`): void {
  // A probe vouches only through the one target its run wrote (`probeWroteMeasuredForm`), so
  // the fixture carries that run and that target too.
  const runId = `fixture-probe-${method}-${kind}-${probePath}`;
  const db = engineDb.getDb();
  db.prepare(`INSERT OR IGNORE INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied)
    VALUES (?, 'fixture', ?, 'restorable', 'done', 1, 1)`).run(runId, `http:${HOST}`);
  db.prepare(`INSERT OR IGNORE INTO bulk_targets (run_id, seq, target_key, change, applied_at, result)
    VALUES (?, 0, ?, 'update', '2026-09-30T00:00:00.000Z', ?)`).run(runId, engineDb.enc(`https://${HOST}${probePath}`), engineDb.enc('written'));
  db.prepare('INSERT OR REPLACE INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, ?, ?, ?, ?)')
    .run(HOST, method, kind, runId, '2026-09-30T00:00:00.000Z');
}

async function previewedRun(
  rows: { target: string; after: unknown }[], c: ExternalClient = client(), method: BulkWriteMethod = 'PATCH',
  planScan: (text: string) => string | null = detectSecretInContent,
): Promise<string> {
  const targets = planExternal(rows, HOST, planScan);
  const out = ledger.recordExternalPlan({
    createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, contract: mintBulkContract(HOST, targets.filter((t) => !('invalid' in t)).map((t) => t.key), method),
  });
  if (!out.ok) throw new Error(out.reason);
  if (!ledger.resumePreview(out.status.id).ok) throw new Error('not started');
  const preview = await runBulkPreview(out.status.id, { ledger, clientFor: () => c, budget: new BulkHostBudget(10_000, 0), sleep: noSleep });
  if (preview.status !== 'done') throw new Error(`preview ${preview.status}`);
  return out.status.id;
}

/** Plan, preview and approve an external run with a confirmed probe for its verb. */
async function approvedRun(
  rows: { target: string; after: unknown }[], c: ExternalClient = client(), method: BulkWriteMethod = 'PATCH',
  planScan: (text: string) => string | null = detectSecretInContent,
): Promise<string> {
  const runId = await previewedRun(rows, c, method, planScan);
  seedProbe(method);
  const approved = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! });
  if (!approved.ok) throw new Error(approved.reason);
  return runId;
}

// Built at run time so no pattern scan reads a key in this file.
const LOOKS_LIKE_A_KEY = ['sk', 'ant', 'x'.repeat(24)].join('-');

/** The error recorded on each failed target of a run, in target order. */
function targetErrors(runId: string): string[] {
  return (engineDb.getDb().prepare('SELECT error FROM bulk_targets WHERE run_id = ? AND error IS NOT NULL ORDER BY seq').all(runId) as { error: string }[])
    .map((r) => r.error);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-ext-apply-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('applying an external run', () => {
  it('a contained run halts before it reads a target whose key leaves its store, and sends nothing', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '9.5' } }], c);
      // A key the web parser reads to another host, though it does not start with a scheme and two slashes.
      engineDb.getDb().prepare('UPDATE bulk_targets SET target_key = ? WHERE run_id = ? AND seq = 0').run('https:\\\\other.example.com\\products\\0', runId);
      seedProbe();
      const approved = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! });
      if (!approved.ok) throw new Error(approved.reason);
      // Contained for the store's connection at the run's own host: the lock holds, so the writer is built.
      new Containment(engineDb.getDb(), null).contain({ kind: 'bulk_run', id: runId }, { kind: 'api', connectionId: 'shop' }, HOST);
      s.requests.length = 0;
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, haltReason: BULK_HALT_REASONS.containedTarget });
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });

  it('patches exactly the planned fields, reads each target back, and the first tick after approval writes (§6 P5)', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '9.5', title: 'New' } }], c);
      s.requests.length = 0;
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      // Approval → first tick: no checksum halt, although the run carries a contract.
      expect(out.status).toBe('done');
      expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 2, failed: 0, conflicts: 0, haltReason: null });
      // The shop kept its own fields, and normalised the price.
      expect(s.items.get('/products/0')).toEqual({ id: 0, title: 'Item 0', price: '15.00', updated_at: 't1' });
      // Only GET and PATCH, and a PATCH carries the planned fields and nothing else.
      expect(new Set(s.requests.map((r) => r.method))).toEqual(new Set(['GET', 'PATCH']));
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => [r.path, r.body])).toEqual([
        ['/products/0', { price: '15' }], ['/products/1', { price: '9.5', title: 'New' }],
      ]);
      // What the host kept is stored — encrypted, like the images.
      const rows = engineDb.getDb().prepare('SELECT after_actual, result FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId) as { after_actual: string; result: string }[];
      expect(rows.map((r) => JSON.parse(engineDb.dec(r.after_actual)) as unknown)).toEqual([
        { value: { price: '15.00' }, estimated: false }, { value: { price: '9.50', title: 'New' }, estimated: false },
      ]);
      expect(rows.every((r) => !r.after_actual.includes('15.00') && !r.result.includes('written'))).toBe(true);
      expect(rows.map((r) => engineDb.dec(r.result))).toEqual(['written', 'written']);
    } finally {
      restore();
    }
  });

  it('undoes against what the host kept, not what was sent, and restores exactly the fields', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }]);
      // Both runs write under their own stored contract — the undo's is copied from its source.
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      // Someone else changes target 1 in between: that one is a conflict, not overwritten.
      s.items.get('/products/1')!['price'] = '21.00';

      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      const approved = ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! });
      expect(approved.ok).toBe(true);
      const out = await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(out.status).toBe('done');
      // Target 0: the host normalised '15' to '15.00'; expecting '15' would have been a
      // conflict. It is restored.
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
      expect(s.items.get('/products/1')!['price']).toBe('21.00');
      expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 1, conflicts: 1 });
      expect(s.items.get('/products/0')!['title']).toBe('Item 0');
    } finally {
      restore();
    }
  });

  it('a write that landed although its answer said it failed is part of the undo, and is taken back', async () => {
    const s = shop();
    s.landThenFail = new Set(['/products/1']);
    const restore = serve(s);
    try {
      // Values the shop keeps as sent, so what the host holds is exactly what was planned.
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, failed: 1 });
      expect(s.items.get('/products/1')!['price']).toBe('20.00');

      s.landThenFail.clear();
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status.total).toBe(2);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
      expect(ledger.getStatus(runId)!.phase).toBe('undone');
    } finally {
      restore();
    }
  });

  it('names a send without a confirmed write apart from the written targets, and its undo finds it unchanged where it never arrived', async () => {
    const s = shop();
    // The second send leaves and the connection drops before the host applies it: lynox sent to
    // the target, has no answer, and the target still holds its value from before.
    s.dropAfter = new Set(['PATCH /products/1']);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
      // The undo still takes back both, but the page names them apart: one written, one open.
      expect(ledger.countUndoable(runId)).toBe(2);
      expect(ledger.countUndoableParts(runId)).toEqual({ written: 1, open: 1 });
      // Where the head counts written targets, it counts the same one.
      expect(ledger.getStatus(runId)!.heads?.written).toBe(1);

      s.dropAfter.clear();
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ? AND phase = 'writing'`).run(runId);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status.total).toBe(2);
      // Of the two targets it gives a value back, one takes back a write never confirmed.
      expect(ledger.countUndoOpenTargets(undo.status.id)).toBe(1);
      expect(ledger.countUndoOpenTargets(runId)).toBe(0);
      // Only targets that get a value back count: one the undo removes is listed apart.
      const openSeq = (engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? AND source_seq = 1').get(undo.status.id) as { seq: number }).seq;
      engineDb.getDb().prepare(`UPDATE bulk_targets SET change = 'delete' WHERE run_id = ? AND seq = ?`).run(undo.status.id, openSeq);
      expect(ledger.countUndoOpenTargets(undo.status.id)).toBe(0);
      engineDb.getDb().prepare(`UPDATE bulk_targets SET change = 'update' WHERE run_id = ? AND seq = ?`).run(undo.status.id, openSeq);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      expect([s.items.get('/products/0')!['price'], s.items.get('/products/1')!['price']]).toEqual(['12.00', '12.00']);
      // The open target never held the run's value: the undo finds it as it should be, unchanged,
      // and does not show it as a target someone changed in between.
      expect(ledger.getStatus(undo.status.id)).toMatchObject({ conflicts: 0 });
      expect(ledger.getStatus(undo.status.id)!.heads).toMatchObject({ unchanged: 1, written: 1, conflict: 0 });
      // Only the undo sent a PATCH to the first target; the open one got no second write.
      expect(s.requests.filter((r) => r.method === 'PATCH' && r.path === '/products/1')).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('does not name a send the host refused as open, though its undo still reads it', async () => {
    const s = shop();
    // The host refuses the second write: it changed nothing there, and the head counts it failed.
    s.sequence = new Map([['PATCH /products/1', [422]]]);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
      expect(ledger.getStatus(runId)!.heads).toMatchObject({ written: 1, failed: 1, unclear: 0 });
      // The undo takes back both, as before; the page names only the written one.
      expect(ledger.countUndoable(runId)).toBe(2);
      expect(ledger.countUndoableParts(runId)).toEqual({ written: 1, open: 0 });
    } finally {
      restore();
    }
  });

  it('counts a target as unchanged when the hung loop\'s send is refused after another loop found it as planned, and its undo leaves it alone', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }]);
      const run = ledger.getRunForApply(runId)!;
      const t0 = Date.now();
      // Loop A claims the target and sends; its send hangs, without an answer yet.
      expect(ledger.claimTarget(runId, 0, t0)).toBe(true);
      expect(ledger.markSent(runId, 0)).toBe(true);
      // Past the bound loop B takes the target and finds it already as planned: someone else set it.
      const tB = t0 + BULK_CLAIM_STALE_MS + 1_000;
      expect(ledger.claimTarget(runId, 0, tB)).toBe(true);
      expect(ledger.recordApplied(run, 0, 'already', tB, null, null, false, false, tB)).toBe(true);
      // A's send was open at the find, so the target still counts as written.
      expect(ledger.getStatus(runId, tB)!.heads).toMatchObject({ written: 1, unchanged: 0 });
      // Then the host refuses A's send: none of the run's sends landed there.
      expect(ledger.markRefused(runId, 0)).toBe(true);
      expect(ledger.getStatus(runId, tB)!.heads).toMatchObject({ written: 0, unchanged: 1 });
      expect(ledger.getStatus(runId, tB)!.foundAsPlanned).toBe(1);
      expect(ledger.countUndoable(runId)).toBe(0);
      // Once the run is done, its undo finds nothing to take back.
      expect(ledger.setPhase(runId, ['approved'], 'writing')).toBe(true);
      expect(ledger.finish(run)).toBe(true);
      expect(ledger.planUndo(runId)).toMatchObject({ ok: false, reason: 'nothing_to_undo' });
    } finally {
      restore();
    }
  });

  it.each([
    ['a local run', (runId: string) => { engineDb.getDb().prepare(`UPDATE bulk_runs SET target_system = 'workspace' WHERE id = ?`).run(runId); }, 0],
    ['a run from before sends were tracked', (runId: string) => { engineDb.getDb().prepare('UPDATE bulk_runs SET unsent_tracked = 0 WHERE id = ?').run(runId); }, 0],
    ['a target already taken back', (runId: string) => { engineDb.getDb().prepare(`UPDATE bulk_targets SET undone_at = '2026-11-28T12:00:00.000Z' WHERE run_id = ?`).run(runId); }, 0],
    ['a target found before it was sent to', (runId: string) => { engineDb.getDb().prepare('UPDATE bulk_targets SET found_unsent = 1 WHERE run_id = ?').run(runId); }, 1],
  ] as const)('sets no found mark on a refusal after the find for %s', async (_what, prepare, found) => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }]);
      const run = ledger.getRunForApply(runId)!;
      const t0 = Date.now();
      expect(ledger.claimTarget(runId, 0, t0)).toBe(true);
      expect(ledger.markSent(runId, 0)).toBe(true);
      const tB = t0 + BULK_CLAIM_STALE_MS + 1_000;
      expect(ledger.claimTarget(runId, 0, tB)).toBe(true);
      expect(ledger.recordApplied(run, 0, 'already', tB, null, null, false, false, tB)).toBe(true);
      prepare(runId);
      expect(ledger.markRefused(runId, 0)).toBe(true);
      expect(engineDb.getDb().prepare('SELECT found_unsent AS f FROM bulk_targets WHERE run_id = ? AND seq = 0').get(runId)).toEqual({ f: found });
    } finally {
      restore();
    }
  });

  it('keeps a target written when a refused send leaves another send of the run counted', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }]);
      const run = ledger.getRunForApply(runId)!;
      const t0 = Date.now();
      // Two sends, the second written: one refusal leaves the written one counted.
      expect(ledger.claimTarget(runId, 0, t0)).toBe(true);
      expect(ledger.markSent(runId, 0)).toBe(true);
      expect(ledger.markSent(runId, 0)).toBe(true);
      expect(ledger.recordApplied(run, 0, 'ok', t0, null, null, false, false, t0)).toBe(true);
      expect(ledger.markRefused(runId, 0)).toBe(true);
      // No found mark either: the readers that take a written target off `found_unsent = 0` alone
      // (the probe step among them) keep it.
      expect(engineDb.getDb().prepare('SELECT found_unsent AS f, unknown_sends AS u FROM bulk_targets WHERE run_id = ? AND seq = 0').get(runId)).toEqual({ f: 0, u: 1 });
      expect(ledger.getStatus(runId, t0)!.heads).toMatchObject({ written: 1, unchanged: 0 });
      expect(ledger.countUndoable(runId)).toBe(1);
    } finally {
      restore();
    }
  });

  it('counts a target the host refused and someone else then set as planned as unchanged, and its undo leaves it alone', async () => {
    const s = shop();
    // The host refuses the second write: the run changed nothing there.
    s.sequence = new Map([['PATCH /products/1', [422]]]);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(ledger.getStatus(runId)!.heads).toMatchObject({ written: 1, failed: 1 });
      // Someone else sets that target to the planned value; the resume finds it so.
      s.items.get('/products/1')!['price'] = '20.00';
      expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      const patches = (): number => s.requests.filter((r) => r.method === 'PATCH' && r.path === '/products/1').length;
      expect(patches()).toBe(1);
      expect(ledger.getStatus(runId)!.heads).toMatchObject({ written: 1, unchanged: 1, failed: 0 });
      expect(ledger.getStatus(runId)!.foundAsPlanned).toBe(1);
      expect(ledger.countUndoable(runId)).toBe(1);
      expect(ledger.getPreview(runId).map((t) => t.written)).toEqual([true, false]);

      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status.total).toBe(1);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      // The first target gets its value back; the value someone else set stays, and no send reached it.
      expect([s.items.get('/products/0')!['price'], s.items.get('/products/1')!['price']]).toEqual(['12.00', '20.00']);
      expect(patches()).toBe(1);
    } finally {
      restore();
    }
  });

  it('counts an applied target a stale loop sent to after another found it as written, as the head does', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      // A loop found the first target as planned, and a loop that had lost its claim sent to it after.
      engineDb.getDb().prepare('UPDATE bulk_targets SET found_unsent = 1, write_sent = 1 WHERE run_id = ? AND seq = 0').run(runId);
      expect(ledger.getStatus(runId)!.heads?.written).toBe(2);
      expect(ledger.countUndoable(runId)).toBe(2);
      expect(ledger.countUndoableParts(runId)).toEqual({ written: 2, open: 0 });
    } finally {
      restore();
    }
  });

  it('marks in the undo\'s preview the target that takes back a write never confirmed, not the written one, and keeps the mark once it is taken out', async () => {
    const s = shop();
    s.dropAfter = new Set(['PATCH /products/1']);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ? AND phase = 'writing'`).run(runId);
      // The source's own preview marks nothing: only an undo reads first.
      expect(ledger.getPreview(runId).filter((x) => x.undoOpen === true)).toHaveLength(0);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      const seqOf = (sourceSeq: number): number => (engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? AND source_seq = ?').get(undo.status.id, sourceSeq) as { seq: number }).seq;
      const marks = (): Record<number, boolean> => Object.fromEntries(ledger.getPreview(undo.status.id).map((x) => [x.seq, x.undoOpen === true]));
      expect(marks()).toEqual({ [seqOf(0)]: false, [seqOf(1)]: true });
      expect(ledger.deselectTarget(undo.status.id, seqOf(1), { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      // The count leaves it out; the row keeps its mark, for the owner who puts it back.
      expect(ledger.countUndoOpenTargets(undo.status.id)).toBe(0);
      expect(marks()).toEqual({ [seqOf(0)]: false, [seqOf(1)]: true });
    } finally {
      restore();
    }
  });

  it('does not count an undo target the owner took out as one that is checked first', async () => {
    const s = shop();
    s.dropAfter = new Set(['PATCH /products/1']);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ? AND phase = 'writing'`).run(runId);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.countUndoOpenTargets(undo.status.id)).toBe(1);
      const openSeq = (engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? AND source_seq = 1').get(undo.status.id) as { seq: number }).seq;
      expect(ledger.deselectTarget(undo.status.id, openSeq, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect(ledger.countUndoOpenTargets(undo.status.id)).toBe(0);
    } finally {
      restore();
    }
  });

  it('counts no open target on a local run, where a write has a known outcome', () => {
    const run = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'w',
      targets: [{ key: '/a', before: { absent: false, value: 'old' }, after: 'new' }, { key: '/b', before: { absent: false, value: 'old' }, after: 'new' }],
    });
    // One written, one marked sent without a recorded write: locally that send is not open.
    engineDb.getDb().prepare('UPDATE bulk_targets SET applied_at = 1 WHERE run_id = ? AND seq = 0').run(run.id);
    engineDb.getDb().prepare('UPDATE bulk_targets SET write_sent = 1 WHERE run_id = ? AND seq = 1').run(run.id);
    expect(ledger.countUndoableParts(run.id)).toEqual({ written: 1, open: 0 });
    expect(ledger.countUndoable(run.id)).toBe(1);
  });

  it('a failed write that landed stays in the undo after a resume turned its retry into a conflict', async () => {
    const s = shop();
    s.landThenFail = new Set(['/products/1']);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(s.items.get('/products/1')!['price']).toBe('20.00');
      s.landThenFail.clear();
      // The resume clears the failure and retries: the target no longer holds its before-image,
      // so the retry records a conflict — the failed write's own mark is gone.
      expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, conflicts: 1 });

      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      // Both targets may hold the run's write, so both are in the undo.
      expect(undo.status.total).toBe(2);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(ledger.getStatus(runId)!.phase).not.toBe('undone');
    } finally {
      restore();
    }
  });

  it('a failed write that landed and was normalised by the host is a conflict, and the run is not reported undone', async () => {
    const s = shop();
    s.landThenFail = new Set(['/products/1']);
    const restore = serve(s);
    try {
      // The shop stores '20' as '20.00': the undo expects what was planned, finds what was kept.
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(s.items.get('/products/1')!['price']).toBe('20.00');
      s.landThenFail.clear();
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 1, conflicts: 1 });
      expect(s.items.get('/products/1')!['price']).toBe('20.00');
      // What may still hold the run's write is standing: the run is not undone.
      expect(ledger.getStatus(runId)!.phase).not.toBe('undone');
      expect(ledger.getStatus(runId)!.phase).toMatch(/^(done|writing)$/);
    } finally {
      restore();
    }
  });

  it('a failed write not landed yet is found unchanged by the undo and left alone, but stays unclear: it may still land', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 502 });
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      s.special.clear();
      const phase = ledger.getStatus(runId)!.phase;
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect(undo.status.total).toBe(2);
      s.requests.length = 0;
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      // Target 1 already holds its before-state: read, not written.
      expect(s.requests.filter((r) => r.method === 'GET').map((r) => r.path)).toContain('/products/1');
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
      // Not taken back: the 502 send may still land. The run is not undone, the target counts as
      // unclear, not as settled, and its row is not marked undone, so it does not read as standing
      // as before the run.
      const undoneAt = (engineDb.getDb().prepare('SELECT undone_at FROM bulk_targets WHERE run_id = ? AND seq = 1').get(runId) as { undone_at: string | null }).undone_at;
      expect(undoneAt).toBeNull();
      expect(ledger.getStatus(runId)!.phase).toBe(phase);
      expect(ledger.getStatus(runId)!.heads).toMatchObject({ unclear: 1, settled: 0 });
      expect(ledger.getPreview(runId)[1]).toMatchObject({ error: 'write_failed', undone: false });
      // It lands after the undo: a new undo still takes it back, and only then is the run undone.
      s.items.get('/products/1')!['price'] = '20.00';
      const again = ledger.planUndo(runId);
      if (!again.ok) throw new Error(again.reason);
      expect(again.status.total).toBe(1);
      expect(ledger.approve(again.status.id, { checksum: ledger.computeChecksum(again.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(again.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
      expect(ledger.getStatus(runId)!.phase).toBe('undone');
    } finally {
      restore();
    }
  });

  it('offers another undo as the way back exactly where a new undo of the run would be planned, in every state of its family', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 502 });
    const restore = serve(s);
    try {
      const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', deps);
      s.special.clear();
      const u1 = ledger.planUndo(runId);
      if (!u1.ok) throw new Error(u1.reason);
      expect(ledger.approve(u1.status.id, { checksum: ledger.computeChecksum(u1.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(u1.status.id, 'bulk_undo', deps)).status).toBe('done');
      // The page's offer, on the box and on the row, against what a new undo of the run meets.
      const offered = (): boolean => {
        const box = ledger.getStatus(runId)!.undoFinished === true;
        const row = ledger.getPreview(runId)[1]!.undoFoundBefore === true;
        expect(row, 'row and box agree').toBe(box);
        return box;
      };
      const planned = (): boolean => {
        const p = ledger.planUndo(runId);
        // A plan stays previewed: it holds nothing, and its targets record nothing.
        return p.ok;
      };
      const approved = (id: string): void => {
        expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)! }).ok).toBe(true);
      };
      const drop = (id: string): void => { engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?").run(id); };
      // A finished undo, nothing open.
      expect(offered()).toBe(true);
      expect(planned()).toBe(true);
      // A direct undo of the run approved: a new one is refused, and none is offered.
      const direct = ledger.planUndo(runId);
      if (!direct.ok) throw new Error(direct.reason);
      approved(direct.status.id);
      expect(offered()).toBe(false);
      expect(planned()).toBe(false);
      drop(direct.status.id);
      // An undo of the finished undo approved: the family has a run that may write.
      const ofUndo = ledger.planUndo(u1.status.id);
      if (!ofUndo.ok) throw new Error(ofUndo.reason);
      approved(ofUndo.status.id);
      expect(offered()).toBe(false);
      expect(planned()).toBe(false);
      drop(ofUndo.status.id);
      // A halted undo holds nothing: a new one is planned, and offered.
      const halted = ledger.planUndo(runId);
      if (!halted.ok) throw new Error(halted.reason);
      approved(halted.status.id);
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'writing', halt_reason = 'expired' WHERE id = ?").run(halted.status.id);
      expect(offered()).toBe(true);
      expect(planned()).toBe(true);
      drop(halted.status.id);
      // Back to nothing open: offered again, and planned.
      expect(offered()).toBe(true);
      expect(planned()).toBe(true);
    } finally {
      restore();
    }
  });

  it('a target a finished undo found unchanged while the send may still land is marked so, and its run tells the model to undo again', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 502 });
    const restore = serve(s);
    try {
      const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', deps);
      s.special.clear();
      // Before any undo: unclear, but no undo found it, and the model reads a new plan as the way.
      expect(ledger.getPreview(runId)[1]).toMatchObject({ error: 'write_failed', sendUnclear: true });
      expect(ledger.getPreview(runId)[1]!.undoFoundBefore).toBeUndefined();
      expect(ledger.getStatus(runId)!.undoFinished).toBeUndefined();
      expect(formatStatus(ledger.getStatus(runId)!)).toContain('a new plan reads them afresh');
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', deps)).status).toBe('done');
      const preview = ledger.getPreview(runId);
      expect(preview[1]).toMatchObject({ error: 'write_failed', undone: false, sendUnclear: true, undoFoundBefore: true });
      // The target the undo wrote back is taken back: nothing open there.
      expect(preview[0]!.undoFoundBefore).toBeUndefined();
      const status = ledger.getStatus(runId)!;
      expect(status.undoFinished).toBe(true);
      expect(status.sentUnknown).toBe(1);
      expect(formatStatus(status)).toContain('a change that still arrives is taken back by another undo');
      expect(formatStatus(status)).not.toContain('a new plan reads them afresh');
      // The undo is a run of its own kind: it carries neither mark.
      expect(ledger.getStatus(undo.status.id)!.undoFinished).toBeUndefined();
      // Only a finished undo counts: one still writing has not found what the run left.
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'writing' WHERE id = ?").run(undo.status.id);
      expect(ledger.getPreview(runId)[1]!.undoFoundBefore).toBeUndefined();
      expect(ledger.getStatus(runId)!.undoFinished).toBeUndefined();
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'done' WHERE id = ?").run(undo.status.id);
      // Another undo approved and not yet run: a new one would be refused now, so no way back is named.
      const pending = ledger.planUndo(runId);
      if (!pending.ok) throw new Error(pending.reason);
      expect(ledger.approve(pending.status.id, { checksum: ledger.computeChecksum(pending.status.id)! }).ok).toBe(true);
      expect(ledger.getPreview(runId)[1]!.undoFoundBefore).toBeUndefined();
      expect(ledger.getStatus(runId)!.undoFinished).toBeUndefined();
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?").run(pending.status.id);
      expect(ledger.getPreview(runId)[1]!.undoFoundBefore).toBe(true);
      // The change lands, and another undo from the run takes it back: the mark goes with it.
      s.items.get('/products/1')!['price'] = '20.00';
      const again = ledger.planUndo(runId);
      if (!again.ok) throw new Error(again.reason);
      expect(ledger.approve(again.status.id, { checksum: ledger.computeChecksum(again.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(again.status.id, 'bulk_undo', deps)).status).toBe('done');
      expect(ledger.getPreview(runId)[1]!.undoFoundBefore).toBeUndefined();
      expect(ledger.getStatus(runId)!.undoFinished).toBeUndefined();
      // The owner undoes that undo: the run's change is back on purpose, though the first undo
      // once found the target as before. The latest undo of the target decides: no mark.
      const redo = ledger.planUndo(again.status.id);
      if (!redo.ok) throw new Error(redo.reason);
      expect(ledger.approve(redo.status.id, { checksum: ledger.computeChecksum(redo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(redo.status.id, 'bulk_undo', deps)).status).toBe('done');
      expect(s.items.get('/products/1')!['price']).toBe('20.00');
      expect(ledger.getPreview(runId)[1]).toMatchObject({ undone: false, sendUnclear: true });
      expect(ledger.getPreview(runId)[1]!.undoFoundBefore).toBeUndefined();
      expect(ledger.getStatus(runId)!.undoFinished).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('a halted or aborted newest undo offers no way out on the targets it recorded, and a finished one again does', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 502 });
    const restore = serve(s);
    try {
      const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', deps);
      s.special.clear();
      const undoOnce = async (): Promise<string> => {
        const u = ledger.planUndo(runId);
        if (!u.ok) throw new Error(u.reason);
        expect(ledger.approve(u.status.id, { checksum: ledger.computeChecksum(u.status.id)! }).ok).toBe(true);
        expect((await runBulkEffect(u.status.id, 'bulk_undo', deps)).status).toBe('done');
        return u.status.id;
      };
      const marked = (): boolean => {
        const row = ledger.getPreview(runId)[1]!.undoFoundBefore === true;
        expect(ledger.getStatus(runId)!.undoFinished === true, 'row and box agree').toBe(row);
        return row;
      };
      await undoOnce();
      expect(marked()).toBe(true);
      // A second undo records the target too, found unchanged again. It is the newest undo of the
      // target, so its phase decides: the page offers the way out only once it has finished.
      const newest = await undoOnce();
      const recorded = engineDb.getDb().prepare('SELECT applied_at FROM bulk_targets WHERE run_id = ? AND source_seq = 1').get(newest) as { applied_at: string | null };
      expect(recorded.applied_at).not.toBeNull();
      expect(marked()).toBe(true);
      // Halted, it holds nothing, so a new undo would be planned; the target still offers no way out.
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'writing', halt_reason = 'expired' WHERE id = ?").run(newest);
      expect(ledger.planUndo(runId).ok).toBe(true);
      expect(marked()).toBe(false);
      // Aborted, likewise.
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'aborted', halt_reason = NULL WHERE id = ?").run(newest);
      expect(marked()).toBe(false);
      // Finished again: the way out is offered again.
      engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'done' WHERE id = ?").run(newest);
      expect(marked()).toBe(true);
    } finally {
      restore();
    }
  });

  it('a write the host refused is found unchanged by the undo and taken back: a refusal cannot land later', async () => {
    const s = shop();
    s.sequence = new Map([['PATCH /products/1', [422]]]);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status.total).toBe(2);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      s.requests.length = 0;
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
      const undoneAt = (engineDb.getDb().prepare('SELECT undone_at FROM bulk_targets WHERE run_id = ? AND seq = 1').get(runId) as { undone_at: string | null }).undone_at;
      expect(undoneAt).not.toBeNull();
      expect(ledger.getStatus(runId)!.phase).toBe('undone');
    } finally {
      restore();
    }
  });

  it('a halted undo is stale once an undo of it sent to a target without a clear answer: that send may have written it back', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      expect((await runBulkEffect(runId, 'bulk_apply', deps)).status).toBe('done');
      // U takes back one of the two, newest first, and halts: the run still stands on the other.
      const u = ledger.planUndo(runId);
      if (!u.ok) throw new Error(u.reason);
      expect(ledger.approve(u.status.id, { checksum: ledger.computeChecksum(u.status.id)!, maxTargets: 1 }).ok).toBe(true);
      expect((await runBulkEffect(u.status.id, 'bulk_undo', deps)).status).toBe('halted');
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
      // An undo of U sends the run's value back to that target and gets no clear answer.
      const redo = ledger.planUndo(u.status.id);
      if (!redo.ok) throw new Error(redo.reason);
      expect(ledger.approve(redo.status.id, { checksum: ledger.computeChecksum(redo.status.id)! }).ok).toBe(true);
      s.special.set('PATCH /products/1', { status: 502 });
      await runBulkEffect(redo.status.id, 'bulk_undo', deps);
      s.special.clear();
      expect(ledger.getStatus(redo.status.id)!.sentUnknown).toBe(1);
      expect(ledger.getStatus(runId)!.phase).toBe('done');
      // U, planned before that undo, would write over what it may have written: refused as stale.
      expect(ledger.resume(u.status.id, { checksum: ledger.computeChecksum(u.status.id)!, maxTargets: 2 })).toEqual({ ok: false, reason: 'undo_stale' });
    } finally {
      restore();
    }
  });

  it('an undo of an undo leaves the undo\'s unclear target unclear when it finds it unchanged', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      expect((await runBulkEffect(runId, 'bulk_apply', deps)).status).toBe('done');
      // U takes both back; its send to the second gets no clear answer and has not landed.
      const u = ledger.planUndo(runId);
      if (!u.ok) throw new Error(u.reason);
      expect(ledger.approve(u.status.id, { checksum: ledger.computeChecksum(u.status.id)! }).ok).toBe(true);
      s.special.set('PATCH /products/1', { status: 502 });
      await runBulkEffect(u.status.id, 'bulk_undo', deps);
      s.special.clear();
      expect(ledger.getStatus(u.status.id)!.sentUnknown).toBe(1);
      expect(s.items.get('/products/1')!['price']).toBe('20.00');
      const uPhase = ledger.getStatus(u.status.id)!.phase;
      const runPhase = ledger.getStatus(runId)!.phase;
      // An undo of U finds the second target still holding what U would give back: U's send may
      // still land there, so U's target is not taken back.
      const v = ledger.planUndo(u.status.id);
      if (!v.ok) throw new Error(v.reason);
      expect(ledger.approve(v.status.id, { checksum: ledger.computeChecksum(v.status.id)! }).ok).toBe(true);
      s.requests.length = 0;
      expect((await runBulkEffect(v.status.id, 'bulk_undo', deps)).status).toBe('done');
      // Read, not written: it already holds the value V gives back.
      expect(s.requests.some((r) => r.method === 'GET' && r.path === '/products/1')).toBe(true);
      expect(s.requests.some((r) => r.method === 'PATCH' && r.path === '/products/1')).toBe(false);
      // U's target for the run's second target (seq 1).
      const second = engineDb.getDb().prepare('SELECT undone_at FROM bulk_targets WHERE run_id = ? AND source_seq = 1').all(u.status.id) as { undone_at: string | null }[];
      expect(second).toEqual([{ undone_at: null }]);
      expect(ledger.getStatus(u.status.id)!.phase).toBe(uPhase);
      expect(ledger.getStatus(runId)!.phase).toBe(runPhase);
    } finally {
      restore();
    }
  });

  // A run halted with a target never sent, then undone: the undo leaves one target it cannot
  // settle (unclear, or a conflict), so the run is not undone and still stands halted.
  async function haltedThenUndone(s: ReturnType<typeof shop>, settle: 'unclear' | 'conflict'): Promise<{ runId: string; undoId: string }> {
    const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
    const runId = await previewedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '20.00' } })));
    seedProbe('PATCH');
    expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 2 }).ok).toBe(true);
    if (settle === 'unclear') s.special.set('PATCH /products/1', { status: 502 });
    expect((await runBulkEffect(runId, 'bulk_apply', deps)).status).toBe('halted');
    s.special.clear();
    if (settle === 'conflict') s.items.get('/products/1')!['price'] = '30.00';
    const u = ledger.planUndo(runId);
    if (!u.ok) throw new Error(u.reason);
    expect(ledger.approve(u.status.id, { checksum: ledger.computeChecksum(u.status.id)! }).ok).toBe(true);
    expect((await runBulkEffect(u.status.id, 'bulk_undo', deps)).status).toBe('done');
    expect(ledger.getStatus(u.status.id)!.phase).toBe('done');
    expect(ledger.getStatus(runId)!.phase).toBe('writing');
    return { runId, undoId: u.status.id };
  }

  for (const settle of ['unclear', 'conflict'] as const) {
    it(`does not write on a halted run once its undo finished, though a target the undo left ${settle} keeps it from reading as undone`, async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const { runId } = await haltedThenUndone(s, settle);
        s.requests.length = 0;
        expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! })).toEqual({ ok: false, reason: 'source_undone' });
        // Nothing armed, nothing sent: the target the run never sent stays as it was.
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter })).status).not.toBe('done');
        expect(s.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
        expect(s.items.get('/products/2')!['price']).toBe('12.00');
      } finally {
        restore();
      }
    });
  }

  it('writes on a halted run again once the undo of it was itself undone', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const deps = { ledger, trailFor: () => null, writerFor: contractWriter };
      const { runId, undoId } = await haltedThenUndone(s, 'unclear');
      const v = ledger.planUndo(undoId);
      if (!v.ok) throw new Error(v.reason);
      expect(ledger.approve(v.status.id, { checksum: ledger.computeChecksum(v.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(v.status.id, 'bulk_undo', deps)).status).toBe('done');
      expect(ledger.getStatus(undoId)!.phase).toBe('undone');
      const resumed = ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! });
      expect(resumed.ok).toBe(true);
    } finally {
      restore();
    }
  });

  // The WooCommerce product form is measured, and a product's stock fields lie on the field-effect
  // table: a run of that form is approved and written, and a stock field never goes out with it.
  it('an approved WooCommerce product run never sends a field its stock status follows from, and writes the rest', async () => {
    const s = shop();
    const woo = (i: number): string => `https://${HOST}/wp-json/wc/v3/products/${String(i)}`;
    for (const i of [0, 1]) s.items.set(`/wp-json/wc/v3/products/${String(i)}`, { id: i, name: `Item ${String(i)}`, price: '12.00', stock_quantity: 0, updated_at: 't0' });
    const restore = serve(s);
    try {
      // A connected account: the measured form is what this run writes under, not the probed way.
      const c = client({ contract: mintBulkContract(HOST, [woo(0), woo(1)]), connectedAccount: () => true });
      const runId = await approvedRun([{ target: woo(0), after: { price: '15' } }, { target: woo(1), after: { stock_quantity: 5 } }], c);
      // The plan already holds the stock target as invalid; the approval covers the other.
      expect(targetErrors(runId)).toEqual(['effect_field']);
      s.requests.length = 0;
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(out.status).toBe('done');
      expect(s.requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.body])).toEqual([['PATCH', '/wp-json/wc/v3/products/0', { price: '15' }]]);
      expect(s.items.get('/wp-json/wc/v3/products/1')).toMatchObject({ stock_quantity: 0 });
      // Under the run's own contract the client refuses the stock field itself, before the transport.
      s.requests.length = 0;
      expect(await c.write(woo(1), 'PATCH', { stock_quantity: 5 })).toEqual({ kind: 'not_granted' });
      expect(await c.write(woo(1), 'PATCH', { stock_status: 'instock' })).toEqual({ kind: 'not_granted' });
      expect(s.requests).toEqual([]);
      // The control: the same target with a field off the table goes out under the same contract.
      expect(await c.write(woo(1), 'PATCH', { price: '9' })).toEqual({ kind: 'ok', value: undefined });
      expect(s.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['PATCH /wp-json/wc/v3/products/1']);
    } finally {
      restore();
    }
  });

  // A plugin's own door on the shop is held for a run, under its grant too, until the owner lets
  // that door on that shop be treated like other writes (`plugin-door-allow.ts`).
  it('writes through a plugin\'s door only once the owner treats that door on that shop like other writes', async () => {
    const s = shop();
    const door = `https://${HOST}/wp-json/acme-pay/v1/items/1`;
    s.items.set('/wp-json/acme-pay/v1/items/1', { id: 1, price: '12.00', updated_at: 't0' });
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [door]), connectedAccount: () => true });
      s.requests.length = 0;
      expect(await c.write(door, 'PATCH', { price: '9' })).toEqual({ kind: 'not_granted' });
      expect(s.requests).toEqual([]);
      // Another namespace allowed on the shop, and this one on another shop: still held.
      setPluginDoorAllowSource(() => new Set([pluginDoorAllowKey(HOST, 'rest', 'acme-pay/v2'), pluginDoorAllowKey('other.example', 'rest', 'acme-pay/v1')]));
      expect(await c.write(door, 'PATCH', { price: '9' })).toEqual({ kind: 'not_granted' });
      setPluginDoorAllowSource(() => new Set([pluginDoorAllowKey(HOST, 'rest', 'acme-pay/v1')]));
      expect(await c.write(door, 'PATCH', { price: '9' })).toEqual({ kind: 'ok', value: undefined });
      expect(s.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['PATCH /wp-json/acme-pay/v1/items/1']);
    } finally {
      setPluginDoorAllowSource(null);
      restore();
    }
  });

  it('sends no WooCommerce meta entry its store keeps for itself, none to a customer, and no batch or nested variation', async () => {
    const s = shop();
    s.items.set('/wp-json/wc/v3/products/1', { id: 1, name: 'Item 1', price: '12.00', stock_quantity: 0, updated_at: 't0' });
    s.items.set('/wp-json/wc/v3/orders/2', { id: 2, customer_id: 3, updated_at: 't0' });
    s.items.set('/wp-json/wc/v3/products/1/variations/4', { id: 4, price: '12.00', updated_at: 't0' });
    s.items.set('/wp-json/wc/v3/customers/5', { id: 5, first_name: 'A', updated_at: 't0' });
    const restore = serve(s);
    try {
      const product = `https://${HOST}/wp-json/wc/v3/products/1`;
      const order = `https://${HOST}/wp-json/wc/v3/orders/2`;
      const variation = `https://${HOST}/wp-json/wc/v3/products/1/variations/4`;
      const customer = `https://${HOST}/wp-json/wc/v3/customers/5`;
      const batch = `https://${HOST}/wp-json/wc/v3/products/batch`;
      const v1product = `https://${HOST}/wp-json/wc/v1/products/1`;
      const hooks = `https://${HOST}/wp-json/wc/v3/webhooks/batch`;
      // No connected account: these paths are held by the meta check, not by the measured forms.
      const c = client({ contract: mintBulkContract(HOST, [product, order, variation, customer, batch, v1product, hooks]), connectedAccount: () => false });
      for (const [target, body] of [
        [product, { name: 'x', meta_data: [{ key: '_stock_status', value: 'instock' }] }],
        [product, { meta_data: [{ key: '_STOCK', value: '5' }] }],
        [product, { meta_data: [{ key: 'manage_stock', value: 'yes' }] }],
        [product, { meta_data: [{ key: 'note', value: 'x' }, { key: ' __backorders', value: 'yes' }] }],
        [product, { META_DATA: [{ key: '_stock_status', value: 'instock' }] }],
        [product, { meta_data: { key: '_stock_status', value: 'instock' } }],
        [product, { meta_data: [{ value: 'instock' }] }],
        [product, { meta_data: ['_stock_status'] }],
        [order, { meta_data: [{ key: '_customer_user', value: 9 }] }],
        [order, { meta_data: [{ key: '_date_paid', value: '1' }] }],
        [variation, { meta_data: [{ key: '_stock_status', value: 'instock' }] }],
        [variation, { meta_data: [{ key: 'backorders', value: 'yes' }] }],
        [customer, { meta_data: [{ key: 'wp_capabilities', value: { administrator: true } }] }],
        [customer, { meta_data: [{ key: 'session_tokens', value: {} }] }],
        [customer, { meta_data: [{ key: 'care_note', value: 'x' }] }],
        [batch, { update: [{ id: 1, meta_data: [{ key: '_stock', value: '5' }] }] }],
        [v1product, { variations: [{ id: 4, stock_quantity: 0 }] }],
        [hooks, { update: [{ id: 3, delivery_url: 'https://elsewhere.example' }] }],
      ] as const) {
        expect(await c.write(target, 'PATCH', body), JSON.stringify(body)).toEqual({ kind: 'not_granted' });
      }
      expect(s.requests).toEqual([]);
      // The control: a meta entry of the shop's own under the same contract goes out, and a
      // customer write without meta entries does too.
      for (const target of [product, order, variation]) {
        expect(await c.write(target, 'PATCH', { meta_data: [{ key: 'care_note', value: 'x' }] })).toEqual({ kind: 'ok', value: undefined });
      }
      expect(await c.write(customer, 'PATCH', { first_name: 'B', meta_data: [] })).toEqual({ kind: 'ok', value: undefined });
      expect(s.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        'PATCH /wp-json/wc/v3/products/1', 'PATCH /wp-json/wc/v3/orders/2', 'PATCH /wp-json/wc/v3/products/1/variations/4', 'PATCH /wp-json/wc/v3/customers/5',
      ]);
    } finally {
      restore();
    }
  });

  it('a plan holds a meta list and a batch body as fields it cannot write', () => {
    const product = `https://${HOST}/wp-json/wc/v3/products/1`;
    const planned = planExternal([
      { target: product, after: { meta_data: [{ key: 'care_note', value: 'x' }] } },
      { target: `https://${HOST}/wp-json/wc/v3/products/batch`, after: { update: [{ id: 1, stock_status: 'instock' }] } },
    ], HOST, detectSecretInContent);
    expect(planned.map((t) => t.invalid)).toEqual(['field_not_scalar', 'field_not_scalar']);
  });

  it('a plan refuses a target whose address looks like a secret: it is never requested', () => {
    const [target] = planExternal([{ target: url(LOOKS_LIKE_A_KEY), after: { price: '1' } }], HOST, detectSecretInContent);
    expect(target).toMatchObject({ invalid: 'secret_in_target' });
  });

  it('sends nothing whose address or body looks like it carries a secret', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const keyed = url(LOOKS_LIKE_A_KEY);
      const c = client({ contract: mintBulkContract(HOST, [url(0), keyed]) });
      expect(await c.write(url(0), 'PATCH', { note: `token ${LOOKS_LIKE_A_KEY}` })).toEqual({ kind: 'secret' });
      expect(await c.get(keyed)).toEqual({ kind: 'secret' });
      // The same calls without the key go out: the refusal is the scan, not something else.
      expect((await c.write(url(0), 'PATCH', { note: 'plain' })).kind).not.toBe('secret');
      expect((await c.get(url(0))).kind).not.toBe('secret');
      expect(s.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['PATCH /products/0', 'GET /products/0']);
    } finally {
      restore();
    }
  });

  it('a run over more paths than a saved workflow\'s grant may name still reads and writes under its own contract', async () => {
    // Both are `reviewed`, and both go through `contractGrants`. The form a workflow's grant
    // must have (`reviewedContractShapeError`, at most MAX_REVIEWED_PATHS paths) is checked
    // only where a workflow is saved; checking it at dispatch would halt every bulk run
    // larger than that.
    const s = shop();
    for (let i = 4; i < 30; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    const restore = serve(s);
    try {
      const many = Array.from({ length: 30 }, (_, i) => url(i));
      const c = client({ contract: mintBulkContract(HOST, many) });
      expect((await c.get(url(29))).kind).toBe('ok');
      expect((await c.write(url(29), 'PATCH', { price: '13.00' })).kind).toBe('ok');
    } finally {
      restore();
    }
  });

  it('a small run halted by one such target writes the rest on resume, and leaves that one failed', async () => {
    const s = shop();
    s.items.set(`/products/${LOOKS_LIKE_A_KEY}`, { id: 9, title: 'Keyed', price: '12.00' });
    const restore = serve(s);
    try {
      // Planned without the scan so the keyed target gets as far as the write.
      const keyed = url(LOOKS_LIKE_A_KEY);
      const c = client({ contract: mintBulkContract(HOST, [keyed, url(1), url(2)]) });
      const runId = await approvedRun(
        [{ target: keyed, after: { price: '15.00' } }, { target: url(1), after: { price: '15.00' } }, { target: url(2), after: { price: '15.00' } }],
        client({ scan: () => null, contract: mintBulkContract(HOST, [keyed, url(1), url(2)]) }), 'PATCH', () => null,
      );
      const writer = (run: BulkRunForApply) => bulkWriterFor(run, null, () => externalWriter(c, { sleep: noSleep }));
      s.requests.length = 0;
      // One failure in three is over the failure-rate rule: the run halts at once.
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writer })).status).toBe('halted');
      expect(ledger.getStatus(runId)!.failed).toBe(1);
      expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
      // The resume sets the halt's count back, but that target stays failed — and counted.
      expect(ledger.getStatus(runId)!.failed).toBe(1);
      const done = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writer });
      expect(done.status).toBe('done');
      expect([s.items.get('/products/1')!['price'], s.items.get('/products/2')!['price']]).toEqual(['15.00', '15.00']);
      expect(targetErrors(runId)).toEqual(['secret']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 2, failed: 1 });
      expect(done.summary).toContain('2 applied, 1 failed,');
      const agent = { toolContext: { bulkLedger: ledger } } as unknown as IAgent;
      expect(await bulkStatusTool.handler({ run_id: runId }, agent)).toContain('Applied 2, failed 1, conflicts 0, undone 0.');
      expect(s.requests.filter((r) => r.path.includes(LOOKS_LIKE_A_KEY))).toEqual([]);
    } finally {
      restore();
    }
  });

  it('a plan refuses a target whose address decodes to something that looks like a secret', () => {
    const [target] = planExternal([{ target: url(LOOKS_LIKE_A_KEY.replace(/-/g, '%2D')), after: { price: '1' } }], HOST, detectSecretInContent);
    expect(target).toMatchObject({ invalid: 'secret_in_target' });
  });

  it('scans the address in the form the host decodes it to', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const encoded = url(LOOKS_LIKE_A_KEY.replace(/-/g, '%2D'));
      const c = client({ contract: mintBulkContract(HOST, [encoded, url(0)]) });
      expect(await c.get(encoded)).toEqual({ kind: 'secret' });
      expect((await c.get(url(0))).kind).not.toBe('secret');
      expect(s.requests.map((r) => r.path)).toEqual(['/products/0']);
    } finally {
      restore();
    }
  });

  it('the credential the engine attaches is not what is scanned: a stored token that looks like a key still goes out', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = externalClient({
        contract: approvedRunContract(mintBulkContract(HOST, [url(0)])),
        hostPolicy: createToolContext({}),
        ackHosts: undefined,
        attach: async (_u, headers) => { headers['authorization'] = `Bearer ${LOOKS_LIKE_A_KEY}`; return { id: 'fixture', grantId: 'grant-1' }; },
        rateLimit: () => null,
        rateLimitFreesInMs: () => null,
        scan: detectSecretInContent,
        connectedAccount: () => false,
        recordRead: null,
      });
      expect((await c.write(url(0), 'PATCH', { note: 'plain' })).kind).not.toBe('secret');
      expect(s.requests.map((r) => [r.method, r.auth])).toEqual([['PATCH', `Bearer ${LOOKS_LIKE_A_KEY}`]]);
    } finally {
      restore();
    }
  });

  // The contract granted a PATCH; a slot that turns it into a DELETE (or names another write,
  // re-targets it, or changes how its body is read) after that check must not go out. The
  // denylist keeps such a slot from being attached; this fake attach goes past it, to test the
  // comparison behind it. The body holds a form override in a JSON string: as JSON it names
  // nothing, read as the form the Content-Type slot declares it names a DELETE.
  it.each([
    ['x-http-method-override', 'DELETE'],
    ['x-method-override', 'PUT'],
    ['x-forwarded-host', 'internal.example'],
    ['content-type', 'application/x-www-form-urlencoded'],
  ])('SECURITY: an attach that sets %s halts the write and sends nothing', async (name, value) => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = externalClient({
        contract: approvedRunContract(mintBulkContract(HOST, [url(0)])),
        hostPolicy: createToolContext({}),
        ackHosts: undefined,
        attach: async (_u, headers) => { headers['authorization'] = `Bearer ${TOKEN}`; headers[name] = value; return { id: 'fixture', grantId: 'grant-1' }; },
        connectedAccount: () => false,
        recordRead: null,
        rateLimit: () => null,
        rateLimitFreesInMs: () => null,
        scan: detectSecretInContent,
      });
      expect((await c.write(url(0), 'PATCH', { note: 'a&_method=DELETE&b' })).kind).toBe('no_credential');
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });

  it('SECURITY: a read whose attach sets a method override sends nothing either', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = externalClient({
        contract: approvedRunContract(mintBulkContract(HOST, [url(0)])),
        hostPolicy: createToolContext({}),
        ackHosts: undefined,
        attach: async (_u, headers) => { headers['x-http-method-override'] = 'DELETE'; return { id: 'fixture', grantId: 'grant-1' }; },
        connectedAccount: () => false,
        recordRead: null,
        rateLimit: () => null,
        rateLimitFreesInMs: () => null,
        scan: detectSecretInContent,
      });
      expect((await c.get(url(0))).kind).toBe('no_credential');
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });

  it('an undo that would write back a value that looks like a secret fails that target, and sends nothing for it', async () => {
    const s = shop();
    s.items.get('/products/0')!['note'] = `old ${LOOKS_LIKE_A_KEY}`;
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { note: 'clean' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      expect(s.items.get('/products/0')!['note']).toBe('clean');
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      s.requests.length = 0;
      await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter });
      // The target fails on its own; the run's failure rules decide what follows.
      expect(ledger.getStatus(undo.status.id)!.failed).toBe(1);
      expect(targetErrors(undo.status.id)).toEqual(['secret']);
      expect(s.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(s.items.get('/products/0')!['note']).toBe('clean');
    } finally {
      restore();
    }
  });

  it('counts a target already holding the planned value as applied, and records what it holds', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }], c);
      s.items.get('/products/0')!['price'] = '15.00';
      s.requests.length = 0;
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(s.requests.map((r) => r.method)).toEqual(['GET']);
      const row = engineDb.getDb().prepare('SELECT after_actual FROM bulk_targets WHERE run_id = ?').get(runId) as { after_actual: string };
      expect(JSON.parse(engineDb.dec(row.after_actual))).toEqual({ value: { price: '15.00' }, estimated: false });
    } finally {
      restore();
    }
  });

  it('a failed read-back keeps the write and stores what was sent, marked as estimated', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      let gets = 0;
      const flaky: ExternalClient = {
        get sent() { return c.sent; },
        track: () => c.track(),
        write: (u, m, b, sig, on) => c.write(u, m, b, sig, on),
        async get(u, sig) { return ++gets === 2 ? { kind: 'failed' } : c.get(u, sig); },
      };
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(flaky) })).status).toBe('done');
      const row = engineDb.getDb().prepare('SELECT after_actual FROM bulk_targets WHERE run_id = ?').get(runId) as { after_actual: string };
      expect(JSON.parse(engineDb.dec(row.after_actual))).toEqual({ value: { price: '15' }, estimated: true });
    } finally {
      restore();
    }
  });

  it('never follows a redirect on a write: the target fails with its own reason, nothing else is sent', async () => {
    const s = shop();
    s.special.set('PATCH /products/0', { status: 302, headers: { location: `https://${HOST}/products/1` } });
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(2), after: { price: '15' } }], c);
      s.requests.length = 0;
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      const errors = engineDb.getDb().prepare('SELECT seq, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId);
      expect(errors).toEqual([{ seq: 0, error: 'redirect' }, { seq: 1, error: null }]);
      expect(s.requests.filter((r) => r.path === '/products/1')).toEqual([]);
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  describe('a 401 to a token the engine can renew (a store connection whose token expires)', () => {
    it('renews once and sends the same write once more, which lands', async () => {
      const s = shop();
      s.sequence = new Map([['PATCH /products/0', [401]]]);
      const restore = serve(s);
      try {
        const renewed: string[] = [];
        const refused: number[] = [];
        const c = client({ renew: async (u) => { renewed.push(u); return 'renewed' as const; } });
        expect((await c.write(url(0), 'PATCH', { price: '13.00' }, undefined, undefined, () => { refused.push(1); })).kind).toBe('ok');
        expect(renewed).toEqual([url(0)]);
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
        expect(s.items.get('/products/0')?.['price']).toBe('13.00');
        // The first send was refused and is reported so, once; the second landed.
        expect(refused).toEqual([1]);
      } finally {
        restore();
      }
    });

    it('a token that runs out in the middle of a run is renewed there, and the run writes every target', async () => {
      const s = shop();
      // Targets 0 is written on the old token; at target 1 the hour is up.
      s.sequence = new Map([['PATCH /products/1', [401]]]);
      const restore = serve(s);
      try {
        let renewals = 0;
        const c = client({ renew: async () => { renewals++; return 'renewed' as const; } });
        const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).not.toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 3, failed: 0 });
        expect(renewals).toBe(1);
        expect([0, 1, 2].map((i) => s.items.get(`/products/${String(i)}`)?.['price'])).toEqual(['15.00', '15.00', '15.00']);
      } finally {
        restore();
      }
    });

    for (const [renewal, reason] of [['ineligible', 'storeAccessEnded'], ['not-run', 'unauthorized']] as const) {
      it(`a 401 whose renewal says ${renewal} halts the run with ${reason}, sent once, resumable`, async () => {
        const s = shop();
        s.special.set('PATCH /products/0', { status: 401 });
        const restore = serve(s);
        try {
          const c = client({ renew: async () => renewal });
          const runId = await approvedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
          const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
          expect(out.status).toBe('halted');
          expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS[reason], applied: 0 });
          expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
          expect(ledger.listPending(runId)).toEqual([0, 1]);
        } finally {
          restore();
        }
      });
    }

    it('a second 401 after the renewal halts the run as before, and nothing is renewed twice', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 401 });
      const restore = serve(s);
      try {
        let renewals = 0;
        const c = client({ renew: async () => { renewals++; return 'renewed' as const; } });
        const runId = await approvedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.unauthorized, applied: 0 });
        expect(renewals).toBe(1);
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
        // Both sends were refused and reported so: the target is unwritten and resumable, not unclear.
        expect(ledger.listPending(runId)).toEqual([0, 1]);
      } finally {
        restore();
      }
    });

    it('when nothing was renewed, the request is not sent again', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 401 });
      const restore = serve(s);
      try {
        const c = client({ renew: async () => 'not-run' as const });
        const refused: number[] = [];
        expect((await c.write(url(0), 'PATCH', { price: '13.00' }, undefined, undefined, () => { refused.push(1); })).kind).toBe('unauthorized');
        // A refusal that stands is reported, once.
        expect(refused).toEqual([1]);
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      } finally {
        restore();
      }
    });

    for (const [renewal, why] of [['dead', 'ended'], ['ineligible', 'ended'], ['client-misnamed', 'client-misnamed']] as const) {
      it(`a 401 whose renewal says ${renewal} answers reconnect (${why}), sent once and reported refused once`, async () => {
        const s = shop();
        s.special.set('PATCH /products/0', { status: 401 });
        const restore = serve(s);
        try {
          const c = client({ renew: async () => renewal });
          const refused: number[] = [];
          expect(await c.write(url(0), 'PATCH', { price: '13.00' }, undefined, undefined, () => { refused.push(1); })).toEqual({ kind: 'reconnect', why });
          expect(refused).toEqual([1]);
          expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
        } finally {
          restore();
        }
      });
    }

    it('a 401 whose renewal says the connection is being erased answers store_refused connectionErasing, sent once and reported refused once', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 401 });
      const restore = serve(s);
      try {
        const c = client({ renew: async () => 'erasing' as const });
        const refused: number[] = [];
        expect(await c.write(url(0), 'PATCH', { price: '13.00' }, undefined, undefined, () => { refused.push(1); })).toEqual({ kind: 'store_refused', reason: 'connectionErasing' });
        expect(refused).toEqual([1]);
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it('a run whose attach is refused because the connection is being erased halts with that reason, nothing sent', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const ok = client();
        const runId = await approvedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), ok);
        const c = client({ refuse: 'connectionErasing' });
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.connectionErasing, applied: 0 });
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0);
      } finally {
        restore();
      }
    });

    for (const [why, reason] of [['ended', 'storeAccessEnded'], ['client-misnamed', 'storeClientMisnamed']] as const) {
      it(`a store connection that has to be connected again (${why}) halts the run with its own reason, nothing sent, resumable`, async () => {
        const s = shop();
        const restore = serve(s);
        try {
          const ok = client();
          const runId = await approvedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), ok);
          const c = client({ attach: false, reconnect: why });
          const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
          expect(out.status).toBe('halted');
          expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS[reason], applied: 0 });
          expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0);
          expect(ledger.listPending(runId)).toEqual([0, 1]);
        } finally {
          restore();
        }
      });
    }

    it('a 403 is not a token that ran out: no renewal, no second send', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 403 });
      const restore = serve(s);
      try {
        let renewals = 0;
        const c = client({ renew: async () => { renewals++; return 'renewed' as const; } });
        expect((await c.write(url(0), 'PATCH', { price: '13.00' })).kind).toBe('unauthorized');
        expect(renewals).toBe(0);
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      } finally {
        restore();
      }
    });
  });

  it('serves beside a failed target whether it was applied and whether a send to it has no clear answer', async () => {
    // Each its own run, whose first target fails: a redirect on the write after it went out, a
    // redirect on the read before it, a clear refusal, a server error (no clear answer).
    const cases: [string, { status: number; headers?: Record<string, string> }, { error: string; sendUnclear: boolean }][] = [
      ['PATCH', { status: 302, headers: { location: `https://${HOST}/products/9` } }, { error: 'redirect', sendUnclear: true }],
      ['GET', { status: 302, headers: { location: `https://${HOST}/products/9` } }, { error: 'redirect', sendUnclear: false }],
      ['PATCH', { status: 422 }, { error: 'write_failed', sendUnclear: false }],
      ['PATCH', { status: 500 }, { error: 'write_failed', sendUnclear: true }],
    ];
    for (const [method, answer, said] of cases) {
      const s = shop();
      const restore = serve(s);
      try {
        const c = client();
        const runId = await approvedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
        s.special.set(`${method} /products/0`, answer);
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(ledger.getPreview(runId)[0], `${method} ${String(answer.status)}`).toMatchObject({ ...said, applied: false });
      } finally {
        restore();
      }
    }
  });

  it('serves neither beside a target without an error, and applied beside an error left on an applied target', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      const t = ledger.getPreview(runId)[0]!;
      expect([t.error, 'applied' in t, 'sendUnclear' in t]).toEqual([null, false, false]);
      // An error a loop that lost its claim left on a target another loop applied.
      engineDb.getDb().prepare("UPDATE bulk_targets SET error = 'conflict' WHERE run_id = ? AND seq = 0").run(runId);
      // Its send stays counted as unanswered after it was recorded; the page shows no error on an
      // applied target, so that does not reach a sentence.
      expect(ledger.getPreview(runId)[0]).toMatchObject({ error: 'conflict', applied: true, sendUnclear: true });
    } finally {
      restore();
    }
  });

  it('halts at the first target on a refused or missing credential, leaving it unwritten and resumable', async () => {
    const s = shop();
    s.special.set('PATCH /products/0', { status: 401 });
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.unauthorized, applied: 0, failed: 0 });
      expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      // Released, not failed: the resume takes it again.
      expect(ledger.listPending(runId)).toEqual([0, 1, 2]);
      const claims = engineDb.getDb().prepare('SELECT seq, claimed_at FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId);
      expect(claims).toEqual([0, 1, 2].map((seq) => ({ seq, claimed_at: null })));

      s.special.clear();
      const resumed = ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! });
      expect(resumed.ok).toBe(true);
      const noCred = client({ attach: false });
      const before = s.requests.length;
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(noCred) })).status).toBe('halted');
      expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.credential);
      expect(s.requests.length).toBe(before);
    } finally {
      restore();
    }
  });

  describe('a 403 to a write', () => {
    it('halts the run as a refused write when no write of the pass was accepted before it, and marks the refused target', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 403 });
      const restore = serve(s);
      try {
        const c = client();
        const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        // The halt's sentence names "this target": the page marks it, as a failed write.
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenWrite, applied: 0, failed: 1, sentUnknown: 0 });
        expect(ledger.getPreview(runId).map((t) => t.error)).toEqual(['forbidden', null, null]);
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it('clears the refused target\'s mark on a resume and tries it again', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 403 });
      const restore = serve(s);
      try {
        const c = client();
        const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
        expect(ledger.getPreview(runId)[0]!.error).toBe('forbidden');
        // The cause at the host is gone: the resume sends the refused target again, and it lands.
        s.special.delete('PATCH /products/0');
        expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: null, applied: 3, failed: 0 });
        expect(ledger.getPreview(runId).map((t) => t.error)).toEqual([null, null, null]);
        expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0', '/products/0', '/products/1', '/products/2']);
      } finally {
        restore();
      }
    });

    it('sends nothing to a refused target in the undo: it still holds its old value', async () => {
      const s = shop();
      s.special.set('PATCH /products/1', { status: 403 });
      const restore = serve(s);
      try {
        const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15.00' } })));
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
        // Three targets allow no failure: the refused one halts the run, target 0 stays written.
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.failureRate, applied: 1, failed: 1 });
        expect(ledger.getPreview(runId).map((t) => t.error)).toEqual([null, 'forbidden', null]);
        const undo = ledger.planUndo(runId);
        if (!undo.ok) throw new Error(undo.reason);
        expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
        const before = s.requests.length;
        expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
        // Only the written target is taken back. A target sent to is part of the undo whatever its
        // answer (`write_sent`): the refused one is read, holds the old value, and gets nothing.
        const undoRequests = s.requests.slice(before);
        expect(undoRequests.filter((r) => r.path === '/products/1').map((r) => r.method)).toEqual(['GET']);
        expect(undoRequests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
        // Found already on the old value: done without a send, neither a conflict nor a failure.
        expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 2, failed: 0, conflicts: 0 });
        expect(s.items.get('/products/0')!['price']).toBe('12.00');
        expect(s.items.get('/products/1')!['price']).toBe('12.00');
      } finally {
        restore();
      }
    });

    it('sends nothing to the target a refused first write halted on, in the undo', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const c = client();
        const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
        // A first pass writes target 0, then a resumed pass halts on its first write, to target 1.
        s.special.set('PATCH /products/1', { status: 401 });
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
        s.special.set('PATCH /products/1', { status: 403 });
        expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenWrite, applied: 1, failed: 1 });
        expect(ledger.getPreview(runId).map((t) => t.error)).toEqual([null, 'forbidden', null]);
        const undo = ledger.planUndo(runId);
        if (!undo.ok) throw new Error(undo.reason);
        expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
        const before = s.requests.length;
        expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
        const undoRequests = s.requests.slice(before);
        expect(undoRequests.filter((r) => r.path === '/products/1').map((r) => r.method)).toEqual(['GET']);
        expect(undoRequests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
        expect(s.items.get('/products/1')!['price']).toBe('12.00');
      } finally {
        restore();
      }
    });

    // Forty targets: the failure-rate halt then allows two failed targets in a pass
    // (`bulkFailureLimit`), so one refused target does not halt the run on its own.
    const n = 40;
    const forty = (s: Shop): { c: ExternalClient; rows: { target: string; after: unknown }[] } => {
      for (let i = 4; i < n; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
      const keys = Array.from({ length: n }, (_, i) => url(i));
      return { c: client({ contract: mintBulkContract(HOST, keys) }), rows: keys.map((target) => ({ target, after: { price: '15' } })) };
    };

    it('fails only its target after a write of the pass was accepted, and the run goes on', async () => {
      const s = shop();
      s.special.set('PATCH /products/1', { status: 403 });
      const restore = serve(s);
      try {
        const { c, rows } = forty(s);
        const runId = await approvedRun(rows, c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('done');
        // The refused send is answered: no send stays unclear.
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: null, applied: n - 1, failed: 1, sentUnknown: 0 });
        expect(ledger.getPreview(runId).map((t) => t.error)).toEqual(Array.from({ length: n }, (_, i) => (i === 1 ? 'forbidden' : null)));
        expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(Array.from({ length: n }, (_, i) => `/products/${String(i)}`));
      } finally {
        restore();
      }
    });

    it('halts the run when the write before it was refused rather than accepted, and marks the 403 target, not only the other', async () => {
      const s = shop();
      s.special.set('PATCH /products/0', { status: 422 });
      s.special.set('PATCH /products/1', { status: 403 });
      const restore = serve(s);
      try {
        const { c, rows } = forty(s);
        const runId = await approvedRun(rows, c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenWrite, applied: 0, failed: 2 });
        expect(ledger.getPreview(runId).slice(0, 3).map((t) => t.error)).toEqual(['write_failed', 'forbidden', null]);
      } finally {
        restore();
      }
    });

    it('halts the run as a refused read on a 403 to the read before a write, also after a write of the pass was accepted', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const { c, rows } = forty(s);
        const runId = await approvedRun(rows, c);
        s.special.set('GET /products/1', { status: 403 });
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenRead, applied: 1, failed: 0 });
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it('counts an accepted write in its own pass only: the first 403 of a resumed pass halts the run', async () => {
      const s = shop();
      s.special.set('PATCH /products/1', { status: 401 });
      const restore = serve(s);
      try {
        const { c, rows } = forty(s);
        const runId = await approvedRun(rows, c);
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.unauthorized, applied: 1 });
        s.special.set('PATCH /products/1', { status: 403 });
        expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenWrite, applied: 1, failed: 1 });
        expect(ledger.getPreview(runId)[1]!.error).toBe('forbidden');
      } finally {
        restore();
      }
    });

    it('still halts the run on a 401 after a write of the pass was accepted', async () => {
      const s = shop();
      s.special.set('PATCH /products/1', { status: 401 });
      const restore = serve(s);
      try {
        const c = client();
        const runId = await approvedRun([0, 1, 2, 3].map((i) => ({ target: url(i), after: { price: '15' } })), c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.unauthorized, applied: 1, failed: 0 });
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
      } finally {
        restore();
      }
    });

    it('ends a run whose access is withdrawn mid-run on the failure rules after three refused targets, not after all of them', async () => {
      const s = shop();
      // From target 2 on, every write is refused with a 403.
      for (let i = 2; i < n; i++) s.special.set(`PATCH /products/${String(i)}`, { status: 403 });
      const restore = serve(s);
      try {
        const { c, rows } = forty(s);
        const runId = await approvedRun(rows, c);
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.consecutiveFailures, applied: 2, failed: 3 });
        const patches = s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path);
        expect(patches).toEqual([0, 1, 2, 3, 4].map((i) => `/products/${String(i)}`));
        expect(ledger.getPreview(runId).slice(0, 6).map((t) => t.error)).toEqual([null, null, 'forbidden', 'forbidden', 'forbidden', null]);
      } finally {
        restore();
      }
    });
  });

  it('halts the write on a pass\'s refusal at the send with its own reason, keeps what was written before, and counts the refusal as no write', async () => {
    const s = shop();
    s.passRefuses = new Set(['PATCH /products/1']);
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.storeRequestRefused, applied: 1, failed: 0, sentUnknown: 0 });
      // Target 0 stays written; the refused PATCH reached the stub only as the refusal, and target 2 after it was not sent.
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0', '/products/1']);
      expect(refusedAnswer({ kind: 'store_request_refused' })).toBe(true);
    } finally {
      restore();
    }
  });

  it('answers no send for a refusal at the attach, which sent nothing', () => {
    for (const unsent of [{ kind: 'store_refused', reason: 'shopifyNotCleared' }, { kind: 'reconnect', why: 'ended' }, { kind: 'no_credential' }] as const) {
      expect([unsent.kind, refusedAnswer(unsent)]).toEqual([unsent.kind, false]);
    }
  });

  it('a reconnect goes before a store\'s own cause, and either before a missing credential', async () => {
    // The attach gives at most one of the two; were it ever to give both, connecting again is
    // what the run asks for. Nothing is sent either way.
    const s = shop();
    const restore = serve(s);
    try {
      expect(await client({ refuse: 'shopifyNotCleared', reconnect: 'ended' }).write(url(0), 'PATCH', { price: '13.00' })).toEqual({ kind: 'reconnect', why: 'ended' });
      expect(await client({ refuse: 'shopifyNotCleared' }).write(url(0), 'PATCH', { price: '13.00' })).toEqual({ kind: 'store_refused', reason: 'shopifyNotCleared' });
      expect(await client({ attach: false }).write(url(0), 'PATCH', { price: '13.00' })).toEqual({ kind: 'no_credential' });
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });

  it('halts on the store\'s own cause, not on a missing credential, leaving the targets unwritten and pending', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      for (const cause of ['shopifySelfHosted', 'shopifyNotSetUp', 'shopifyUnconfirmed', 'shopifyNotCleared', 'containmentUnwritable'] as const) {
        engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted'`).run();
        const c = client({ refuse: cause });
        const runId = await approvedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), client());
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(out.status, cause).toBe('halted');
        expect(ledger.getStatus(runId), cause).toMatchObject({ haltReason: BULK_HALT_REASONS[cause], applied: 0, failed: 0 });
        expect(ledger.listPending(runId), cause).toEqual([0, 1]);
      }
      expect(s.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
    } finally {
      restore();
    }
  });

  // The attach refuses a write through a profile that skips its provider and lets a read go
  // (`attachEngineManagedAuth`): it can only tell them apart by the method it is handed.
  it('hands the credential attach the method each request is sent with', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const methods: string[] = [];
      const c = client({ methods });
      await c.get(url(0));
      await c.write(url(0), 'PATCH', { price: '15' });
      // A body that names another method is handed as the method a server reads it as, the one
      // the contract was checked against.
      expect(await c.write(url(1), 'POST', { _method: 'PATCH', price: '16' })).not.toEqual({ kind: 'not_granted' });
      expect(methods).toEqual(['GET', 'PATCH', 'PATCH']);
    } finally {
      restore();
    }
  });

  // An API whose URL does not say it speaks GraphQL runs a `query` field as a document: the
  // contract reads the body the run sends, not only its method and path.
  it('sends no record whose body a GraphQL server would run as a mutation; CONTROL: a field that only names one is sent', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [url(0)], 'POST') });
      expect(await c.write(url(0), 'POST', { query: 'mutation { deleteAll { id } }' })).toEqual({ kind: 'not_granted' });
      expect(await c.write(url(0), 'POST', { documentId: 'stored-1' })).toEqual({ kind: 'not_granted' });
      expect(s.requests.filter((r) => r.method === 'POST')).toEqual([]);
      expect(await c.write(url(0), 'POST', { subscription: 'premium', note: 'Mutation (Variante) {neu}' })).not.toEqual({ kind: 'not_granted' });
    } finally {
      restore();
    }
  });

  it('waits out one 429 on a write, then writes', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      s.special.set('PATCH /products/0', { status: 429, headers: { 'retry-after': '2' } });
      const slept: number[] = [];
      const once: ExternalClient = {
        get sent() { return c.sent; },
        track: () => c.track(),
        get: (u, sig) => c.get(u, sig),
        async write(u, m, b, sig, on) {
          const r = await c.write(u, m, b, sig, on);
          s.special.delete('PATCH /products/0');
          return r;
        },
      };
      const out = await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(once, { sleep: async (ms) => { slept.push(ms); } })),
      });
      expect(out.status).toBe('done');
      expect(slept).toEqual([2_000]);
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
    } finally {
      restore();
    }
  });

  it('an undo from an estimated read-back finds the normalised target a conflict, and leaves it', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      let gets = 0;
      const flaky: ExternalClient = {
        get sent() { return c.sent; },
        track: () => c.track(),
        write: (u, m, b, sig, on) => c.write(u, m, b, sig, on),
        async get(u, sig) { return ++gets === 2 ? { kind: 'failed' } : c.get(u, sig); },
      };
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(flaky) });
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! });
      await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      // It expected '15' (what was sent); the shop holds '15.00'. Not overwritten.
      expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 0, conflicts: 1 });
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
    } finally {
      restore();
    }
  });

  it('waits a second on a spent profile rate limit that cannot say when it frees up, then writes', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
      // The first check (the write's read) finds the limit spent; the one after the wait does not.
      let checks = 0;
      const c = client({ rateLimit: () => (++checks === 1 ? 'spent' : null) });
      const slept: number[] = [];
      const out = await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, { sleep: async (ms) => { slept.push(ms); } })),
      });
      expect(out.status).toBe('done');
      expect(slept).toEqual([1_000]);
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
    } finally {
      restore();
    }
  });

  it('waits for a spent per-minute profile limit to refill, so a run of 200 targets over 60 requests a minute ends done', async () => {
    const s = shop();
    for (let i = 4; i < 200; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 200 }, (_, i) => url(i));
      const runId = await previewedRun(keys.map((target) => ({ target, after: { price: '15' } })), client({ contract: mintBulkContract(HOST, keys) }));
      seedProbe('PATCH');
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
      // A fixed window of 60 requests a minute, as the profile limiter keeps it, on a clock that
      // only the writer's waits move. Three requests a target (read, write, read-back) spend it
      // after 20 targets.
      let clock = 0;
      let windowStart = 0;
      let left = 60;
      const limited = client({
        contract: mintBulkContract(HOST, keys),
        rateLimit: () => {
          if (clock - windowStart >= 60_000) { windowStart = clock; left = 60; }
          if (left <= 0) return 'spent';
          left--;
          return null;
        },
        rateLimitFreesInMs: () => (left > 0 || clock - windowStart >= 60_000 ? 0 : windowStart + 60_000 - clock),
      });
      const slept: number[] = [];
      const out = await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null,
        writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(limited, { sleep: async (ms) => { slept.push(ms); clock += ms; } })),
      });
      expect(out.status).toBe('done');
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 200, failed: 0, haltReason: null });
      expect(targetErrors(runId)).toEqual([]);
      // The limit was met and waited out to its refill, each time, not passed over with a second.
      // Each time spent at its window's start (only the waits move this clock): a full window,
      // plus the margin that lets the request after the wait find it refilled.
      expect(slept).toEqual(Array.from({ length: 9 }, () => 60_050));
      expect(s.items.get('/products/199')!['price']).toBe('15.00');
    } finally {
      restore();
    }
  });

  it('keeps the one-second wait on a profile limit that refills later than a Retry-After is waited for, and fails the target', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
      // An hourly limit, spent: waiting it out would hold the run an hour on one request.
      const c = client({ rateLimit: () => 'spent', rateLimitFreesInMs: () => 45 * 60_000 });
      const slept: number[] = [];
      await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, { sleep: async (ms) => { slept.push(ms); } })),
      });
      expect(slept).toEqual([1_000]);
      expect(targetErrors(runId)).toEqual(['write_failed']);
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  describe("the owner's stop during a rate limit's pause", () => {
    it('ends the pause at its next check: the run stops, the waiting target is given back unwritten and not failed', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '15' } }]);
        // A spent per-minute window, 45 s from its refill: without the stop, a 45-second wait.
        const c = client({ rateLimit: () => 'spent', rateLimitFreesInMs: () => 45_000 });
        s.requests.length = 0;
        const slept: number[] = [];
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, {
            stopped: () => ledger.isStopRequested(runId),
            sleep: async (ms) => { slept.push(ms); if (slept.length === 2) ledger.requestStop(runId); },
          })),
        });
        expect(out.status).toBe('stopped');
        // Two slices waited, the stop given in the second, read before the third.
        expect(slept).toEqual([BULK_PAUSE_STOP_CHECK_MS, BULK_PAUSE_STOP_CHECK_MS]);
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, failed: 0, haltReason: BULK_HALT_REASONS.stoppedByOwner });
        expect(targetErrors(runId)).toEqual([]);
        // Given back, so a resume takes it again; nothing reached the shop.
        expect(ledger.listPending(runId)).toEqual([0, 1]);
        expect(engineDb.getDb().prepare('SELECT seq, claimed_at FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId))
          .toEqual([0, 1].map((seq) => ({ seq, claimed_at: null })));
        expect(s.requests).toEqual([]);
      } finally {
        restore();
      }
    });

    it('sends a write refused with a 429 no second time once the owner stopped in its pause, and leaves no open send', async () => {
      const s = shop();
      s.sequence = new Map<string, number[]>().set('PATCH /products/0', [429]);
      const restore = serve(s);
      try {
        const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
        s.requests.length = 0;
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(client(), {
            stopped: () => ledger.isStopRequested(runId),
            sleep: async () => { ledger.requestStop(runId); },
          })),
        });
        expect(out.status).toBe('stopped');
        expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, failed: 0, haltReason: BULK_HALT_REASONS.stoppedByOwner });
        // The 429 answered the one send, so a resume writes the target rather than holding it as unclear.
        expect(ledger.hasUnknownSend(runId, 0)).toBe(false);
        expect(ledger.listPending(runId)).toEqual([0]);
        expect(engineDb.getDb().prepare('SELECT claimed_at FROM bulk_targets WHERE run_id = ? AND seq = 0').get(runId)).toEqual({ claimed_at: null });
        expect(s.items.get('/products/0')!['price']).toBe('12.00');
      } finally {
        restore();
      }
    });

    it('keeps a target written when the stop comes in the pause before its read-back', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '15' } }]);
        // Spent at the third request: the read-back of the first target.
        let asked = 0;
        const c = client({ rateLimit: () => (++asked === 3 ? 'spent' : null), rateLimitFreesInMs: () => 5_000 });
        s.requests.length = 0;
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, {
            stopped: () => ledger.isStopRequested(runId),
            sleep: async () => { ledger.requestStop(runId); },
          })),
        });
        expect(out.status).toBe('stopped');
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, failed: 0, haltReason: BULK_HALT_REASONS.stoppedByOwner });
        // The stop ended the read-back's pause: the read-back itself never left.
        expect(s.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /products/0', 'PATCH /products/0']);
        expect(s.items.get('/products/0')!['price']).toBe('15.00');
        expect(s.items.get('/products/1')!['price']).toBe('12.00');
        expect(ledger.listPending(runId)).toEqual([1]);
      } finally {
        restore();
      }
    });

    it('waits a pause out in full, slice by slice, while no stop comes', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
        let asked = 0;
        const c = client({ rateLimit: () => (++asked === 1 ? 'spent' : null), rateLimitFreesInMs: () => 2_500 });
        const slept: number[] = [];
        let checks = 0;
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, {
            stopped: () => { checks++; return ledger.isStopRequested(runId); },
            sleep: async (ms) => { slept.push(ms); },
          })),
        });
        expect(out.status).toBe('done');
        // The refill and its margin, in slices no longer than the check's interval.
        expect(slept).toEqual([1_000, 1_000, 550]);
        expect(checks).toBe(4);
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, failed: 0 });
      } finally {
        restore();
      }
    });

    it('leaves a target another loop took in the pause to that loop, and keeps the end that loop gave the run', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '15' } }]);
        const c = client({ rateLimit: () => 'spent', rateLimitFreesInMs: () => 45_000 });
        const taken = new Date(Date.now() + 60_000).toISOString();
        s.requests.length = 0;
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, {
            stopped: () => ledger.isStopRequested(runId),
            // In the pause the owner stops, another loop takes the target, and that loop halts the run.
            sleep: async () => {
              ledger.requestStop(runId);
              engineDb.getDb().prepare('UPDATE bulk_targets SET claimed_at = ? WHERE run_id = ? AND seq = 0').run(taken, runId);
              ledger.halt(runId, BULK_HALT_REASONS.markupAddedByShop);
            },
          })),
        });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ failed: 0, haltReason: BULK_HALT_REASONS.markupAddedByShop });
        expect(engineDb.getDb().prepare('SELECT claimed_at FROM bulk_targets WHERE run_id = ? AND seq = 0').get(runId)).toEqual({ claimed_at: taken });
        expect(s.requests).toEqual([]);
      } finally {
        restore();
      }
    });

    it('takes a stop it cannot read for no stop, and waits the pause out', async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
        let asked = 0;
        const c = client({ rateLimit: () => (++asked === 1 ? 'spent' : null), rateLimitFreesInMs: () => 1_950 });
        const slept: number[] = [];
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, {
            stopped: () => { throw new Error('database is locked'); },
            sleep: async (ms) => { slept.push(ms); },
          })),
        });
        expect(out.status).toBe('done');
        expect(slept).toEqual([1_000, 1_000]);
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, failed: 0, haltReason: null });
        expect(s.items.get('/products/0')!['price']).toBe('15.00');
      } finally {
        restore();
      }
    });
  });

  it('halts a write its contract does not grant, before anything is sent', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
      // The same host and paths, reading only: the PATCH is not granted.
      const readOnly = client({ contract: { ...mintBulkContract(HOST, [url(0)]), httpMethods: ['GET'] } });
      s.requests.length = 0;
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(readOnly) });
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.contract);
      expect(s.requests.map((r) => r.method)).toEqual(['GET']);
    } finally {
      restore();
    }
  });

  it('a local target found already written records no read-back image', async () => {
    const run = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'w',
      targets: [{ key: '/k', before: { absent: false, value: 'old' }, after: 'new' }],
    });
    ledger.approve(run.id, { checksum: ledger.computeChecksum(run.id)! });
    const already: TargetWriter = { async read() { return { absent: false, value: 'new' }; }, async write() { return 'written'; } };
    expect((await runBulkEffect(run.id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => already })).status).toBe('done');
    expect(engineDb.getDb().prepare('SELECT after_actual FROM bulk_targets WHERE run_id = ?').get(run.id)).toEqual({ after_actual: null });
  });

  it('never deletes an external target, and halts a run whose writer is missing', async () => {
    const w = externalWriter(client(), { sleep: noSleep });
    await expect(w.write(url(0), { absent: true })).rejects.toThrow(/never removed/);
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }]);
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, null, null) });
      expect(out.status).toBe('refused');
      expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
    } finally {
      restore();
    }
  });

  it('writes through a real worker tick off the approval\'s trigger, with the stored credential', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      // PUT, not the default: the worker takes the verb from the run's contract.
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], client(), 'PUT');
      const apiStore = new ApiStore();
      apiStore.register({
        id: 'shop', name: 'Shop', base_url: `https://${HOST}/`, description: 'Shop',
        auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'] },
        custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-09-30T00:00:00.000Z' },
      });
      const triggers = new TriggerStore(engineDb);
      expect(triggers.getDue().map((t) => [t.effect, t.bulk_run_id])).toEqual([['bulk_apply', runId]]);
      const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
        triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
        triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
      });
      const engine = {
        getTaskManager: () => ({
          getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
          claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
          getTrigger: (id: string) => triggers.getById(id), recordTaskRun,
        }),
        getBulkLedger: () => ledger,
        getDataStore: () => null,
        getApiStore: () => apiStore,
        getSecretStore: () => ({ resolve: (k: string) => (k === 'SHOP_TOKEN' ? TOKEN : null) }),
        getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(apiStore) }),
        getAuditLog: () => null,
        getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p) }),
        getUserConfig: () => ({}),
        getEngineDb: () => null,
        getMandateEnds: () => null,
      } as unknown as Engine;
      const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
      s.requests.length = 0;
      await loop.tick();
      await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
      expect(recordTaskRun.mock.calls[0]![2]).toBe('success');
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
      expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 1 });
      expect(s.requests.map((r) => [r.method, r.auth])).toEqual([
        ['GET', `Bearer ${TOKEN}`], ['PUT', `Bearer ${TOKEN}`], ['GET', `Bearer ${TOKEN}`],
      ]);
    } finally {
      restore();
    }
  });

  // PRD customer-granted-operator-access §3.9: the reads an apply makes for a run a delegated
  // session planned — the target before it is written, and after — are rows under the planner,
  // each before it is sent. (The write itself is a row of its own concern.)
  it('records the reads of an apply a delegated session planned, before each is sent', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], client(), 'PUT');
      engineDb.getDb().prepare('UPDATE bulk_runs SET principal = ?, mandate_id = ? WHERE id = ?').run('mandate:helper@example.invalid', 'grant-1', runId);
      const apiStore = new ApiStore();
      apiStore.register({
        id: 'shop', name: 'Shop', base_url: `https://${HOST}/`, description: 'Shop',
        auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'] },
        custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-09-30T00:00:00.000Z' },
      });
      const triggers = new TriggerStore(engineDb);
      const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
        triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
        triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
      });
      const recs: Array<{ principal: unknown; action: string; target?: string; phase?: string; correlationId?: string; runId?: string }> = [];
      const sentAtRecord: number[] = [];
      const engine = {
        getTaskManager: () => ({
          getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
          claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
          getTrigger: (id: string) => triggers.getById(id), recordTaskRun,
        }),
        getBulkLedger: () => ledger,
        getDataStore: () => null,
        getApiStore: () => apiStore,
        getSecretStore: () => ({ resolve: (k: string) => (k === 'SHOP_TOKEN' ? TOKEN : null) }),
        getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(apiStore) }),
        getAuditLog: () => ({ record: (e: (typeof recs)[number]) => { sentAtRecord.push(s.requests.length); recs.push(e); } }),
        getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p) }),
        getUserConfig: () => ({}),
        getEngineDb: () => null,
        getMandateEnds: () => null,
      } as unknown as Engine;
      const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
      s.requests.length = 0;
      await loop.tick();
      await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
      expect(s.requests.map((r) => r.method)).toEqual(['GET', 'PUT', 'GET']);
      const planner = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'grant-1' };
      // The run's own pair around them: planned by the session, approved by the owner, and how
      // many targets were written (PRD customer-granted-operator-access §3.9, one pair per call).
      expect(recs.map((r) => [r.principal, r.action, r.target, r.phase, r.runId])).toEqual([
        [planner, 'bulk:apply', `host=${HOST} approved_by=owner`, 'attempt', runId],
        [planner, 'bulk:read', `GET ${HOST}/products/0`, 'read', runId],
        [planner, 'bulk:read', `GET ${HOST}/products/0`, 'read', runId],
        [planner, 'bulk:apply', `host=${HOST} approved_by=owner outcome=done written=1 failed=0`, 'done', runId],
      ]);
      expect(sentAtRecord, 'the run row before anything is sent, each read row before its read, the last after the run').toEqual([0, 0, 2, 3]);
      expect(new Set(recs.filter((r) => r.action === 'bulk:apply').map((r) => r.correlationId)).size, 'the pair shares one correlation id').toBe(1);
      expect(JSON.stringify(recs), 'nothing written reaches a row').not.toMatch(/15\.00|"15"|price/);
    } finally {
      restore();
    }
  });

  it('the worker\'s own client reads the store: an unmeasured write to a connected account is not sent', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      // PUT, not the default: the worker takes the verb from the run's contract.
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], client(), 'PUT');
      const apiStore = new ApiStore();
      apiStore.register({
        id: 'shop', name: 'Shop', base_url: `https://${HOST}/`, description: 'Shop',
        // A bearer credential the worker can attach, on a profile that names a built-in provider:
        // the check reads only `preset_id`, and the reads before the write still go out.
        auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'], oauth: { preset_id: 'example-shop' } } as never,
        custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-09-30T00:00:00.000Z' },
      });
      const triggers = new TriggerStore(engineDb);
      expect(triggers.getDue().map((t) => [t.effect, t.bulk_run_id])).toEqual([['bulk_apply', runId]]);
      const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
        triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
        triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
      });
      const engine = {
        getTaskManager: () => ({
          getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
          claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
          getTrigger: (id: string) => triggers.getById(id), recordTaskRun,
        }),
        getBulkLedger: () => ledger,
        getDataStore: () => null,
        getApiStore: () => apiStore,
        getSecretStore: () => ({ resolve: (k: string) => (k === 'SHOP_TOKEN' ? TOKEN : null) }),
        getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(apiStore) }),
        getAuditLog: () => null,
        getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p) }),
        getUserConfig: () => ({}),
        getEngineDb: () => null,
        getMandateEnds: () => null,
      } as unknown as Engine;
      const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
      // The run was approved under this file's stand-in, which counts every form on HOST as
      // measured; the worker now reads the real table, where `/products/0` is not a measured form.
      formFixture.measured = false;
      s.requests.length = 0;
      await loop.tick();
      await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
      expect(s.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(s.items.get('/products/0')!['price']).not.toBe('15.00');
    } finally {
      formFixture.measured = true;
      restore();
    }
  });

  it('the worker\'s own client scans what it sends: a target whose address looks like a secret fails, nothing is sent', async () => {
    const s = shop();
    const key = LOOKS_LIKE_A_KEY;
    s.items.set(`/products/${key}`, { id: 9, title: 'Keyed', price: '12.00' });
    const restore = serve(s);
    try {
      // Plan and preview run without the scan, so the run reaches approval; what the worker
      // builds for the write is the client under test.
      const runId = await approvedRun(
        [{ target: url(key), after: { price: '15' } }],
        client({ scan: () => null, contract: mintBulkContract(HOST, [url(key)]) }), 'PATCH', () => null,
      );
      const apiStore = new ApiStore();
      apiStore.register({
        id: 'shop', name: 'Shop', base_url: `https://${HOST}/`, description: 'Shop',
        auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'] },
        custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-09-30T00:00:00.000Z' },
      });
      const triggers = new TriggerStore(engineDb);
      const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
        triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
        triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
      });
      const engine = {
        getTaskManager: () => ({
          getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
          claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
          getTrigger: (id: string) => triggers.getById(id), recordTaskRun,
        }),
        getBulkLedger: () => ledger,
        getDataStore: () => null,
        getApiStore: () => apiStore,
        getSecretStore: () => ({ resolve: (k: string) => (k === 'SHOP_TOKEN' ? TOKEN : null) }),
        getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(apiStore) }),
        getAuditLog: () => null,
        getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p) }),
        getUserConfig: () => ({}),
        getEngineDb: () => null,
        getMandateEnds: () => null,
      } as unknown as Engine;
      const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
      s.requests.length = 0;
      await loop.tick();
      await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
      expect(targetErrors(runId)).toEqual(['secret']);
      expect(s.requests).toEqual([]);
      expect(s.items.get(`/products/${key}`)!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });
});

describe('the write verb and the one-target probe', () => {
  it('a run approved for one target sends its verb to one target even when that write fails, and may retry it', async () => {
    const s = shop();
    // 25 targets, so one failure stays under the failure-rate halt: only the approval's bound
    // can stop the run after it.
    for (let i = 4; i < 25; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    // A refusal, so the resume may send again; a send without a clear answer is not retried.
    s.special.set('PATCH /products/0', { status: 422 });
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 25 }, (_, i) => url(i));
      const c = client({ contract: mintBulkContract(HOST, keys) });
      const runId = await previewedRun(keys.map((target) => ({ target, after: { price: '15' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);

      const first = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(first.status).toBe('halted');
      // At its bound, but the one write failed: not the planned halt.
      expect(first.planned).toBeUndefined();
      // The failed write may have reached its target: the approval for one is spent.
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, failed: 1, haltReason: BULK_HALT_REASONS.maxTargets });

      // A resume retries the same target — no new one receives the verb.
      s.special.delete('PATCH /products/0');
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      const second = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(second.status).toBe('halted');
      // A run approved for one target before any probe holds, stopped after that one written:
      // the planned halt the owner continues from.
      expect(second.planned).toBe(true);
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0', '/products/0']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
    } finally {
      restore();
    }
  });

  it('a write answered with a redirect counts as sent: the approval for one is spent and the undo takes it back', async () => {
    const s = shop();
    for (let i = 4; i < 25; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    // A host may apply a write and answer it with a redirect to the result.
    s.special.set('PATCH /products/0', { status: 303 });
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 25 }, (_, i) => url(i));
      const c = client({ contract: mintBulkContract(HOST, keys) });
      const runId = await previewedRun(keys.map((target) => ({ target, after: { price: '15' } })), c);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1 }).ok).toBe(true);

      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, haltReason: BULK_HALT_REASONS.maxTargets, sentUnknown: 1 });

      // Nor is it sent again: whether the host applied it, the redirect does not say.
      s.special.delete('PATCH /products/0');
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, sentUnknown: 1 });

      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status.total).toBe(1);
    } finally {
      restore();
    }
  });

  for (const landed of [true, false]) {
    it(`a send without a clear answer leaves a resume that only checks; found ${landed ? 'as planned it is the probe' : 'missing it stays unclear'}`, async () => {
      const s = shop();
      s.special.set('PATCH /products/1', { status: 303 });
      const restore = serve(s);
      try {
        const c = client();
        const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
        const checksum = ledger.computeChecksum(runId)!;
        expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        // The one place is spent on the unclear send: the next pass would only read it.
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, sentUnknown: 1, resumeTries: 1, resumeSends: 0 });
        expect(ledger.probeBlockFor(runId)?.step).toBeNull();

        s.special.delete('PATCH /products/1');
        if (landed) s.items.get('/products/1')!['price'] = '15.00';
        expect(ledger.resume(runId, { checksum }).ok).toBe(true);
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        // Checking sent nothing again.
        expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1']);
        if (!landed) {
          expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, sentUnknown: 1, resumeSends: 0, haltReason: BULK_HALT_REASONS.maxTargets });
          expect(ledger.probeKey(runId)).toBeNull();
          expect(ledger.confirmProbe(runId)).toEqual({ ok: false, reason: 'not_a_probe' });
          return;
        }
        // This run's own send, found arrived: the probe, confirmed like a written one.
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, sentUnknown: 0, haltReason: BULK_HALT_REASONS.maxTargets });
        expect(ledger.probeKey(runId)).toBe(url(1));
        // Found, not written: the page says lynox cannot tell it wrote it.
        expect(ledger.probeFound(runId)).toBe(true);
        expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'none' }], step: 'confirm' });
        expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
        expect(ledger.getStatus(runId)).toMatchObject({ resumeTries: 0, resumeSends: 0 });
        expect(ledger.resume(runId, { checksum, maxTargets: 3 }).ok).toBe(true);
        expect(ledger.getStatus(runId)).toMatchObject({ resumeTries: 2, resumeSends: 2 });
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1', '/products/2', '/products/3']);
        expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 3 });
      } finally {
        restore();
      }
    });
  }

  it('a target its run found as planned and never sent to is no probe, in a run from before sends were told apart', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      // A run from before sends were told apart from finds: the found target is counted applied.
      engineDb.getDb().prepare('UPDATE bulk_runs SET unsent_tracked = 0 WHERE id = ?').run(runId);
      s.items.get('/products/1')!['price'] = '15.00';
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1 });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).not.toContain('/products/1');
      // Never sent to: someone else set the value, so it proves nothing about the run.
      expect(ledger.probeKey(runId)).toBeNull();
      expect(ledger.confirmProbe(runId)).toEqual({ ok: false, reason: 'not_a_probe' });
    } finally {
      restore();
    }
  });

  it('a target whose send the host refused, found as planned later, is no probe: someone else set it', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 422 });
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      // A clear refusal: nothing unclear, so the next pass may send to it again.
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, failed: 1, sentUnknown: 0, resumeSends: 1 });

      s.special.delete('PATCH /products/1');
      s.items.get('/products/1')!['price'] = '15.00';
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1 });
      // The write form failed at the host; the value there is someone else's, so it confirms nothing.
      expect(ledger.probeKey(runId)).toBeNull();
      expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'none' }], step: 'already_first' });
      expect(ledger.confirmProbe(runId)).toEqual({ ok: false, reason: 'not_a_probe' });
    } finally {
      restore();
    }
  });

  it('a target whose unclear send was followed by a conflict is not counted among the sends of the next pass', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 303 });
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      s.special.delete('PATCH /products/1');
      // Someone set a third value: the check finds a conflict, and the run still never sends it again.
      s.items.get('/products/1')!['price'] = '99.00';
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, conflicts: 1, sentUnknown: 0, resumeTries: 1, resumeSends: 0 });
    } finally {
      restore();
    }
  });

  it('a write whose connection broke after the request left spends the approval', async () => {
    const s = shop();
    for (let i = 4; i < 25; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    s.dropAfter = new Set(['PATCH /products/0']);
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 25 }, (_, i) => url(i));
      const c = client({ contract: mintBulkContract(HOST, keys) });
      const runId = await previewedRun(keys.map((target) => ({ target, after: { price: '15' } })), c);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1 }).ok).toBe(true);

      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, haltReason: BULK_HALT_REASONS.maxTargets, sentUnknown: 1 });
    } finally {
      restore();
    }
  });

  it('a write stopped before its request left does not spend the approval', async () => {
    const s = shop();
    for (let i = 4; i < 25; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 25 }, (_, i) => url(i));
      // The scan at the request stops the first target's body, which the plan let through.
      const c = client({ contract: mintBulkContract(HOST, keys), scan: (text) => (text.includes('MARKED') ? 'x' : null) });
      const runId = await previewedRun(keys.map((target, i) => ({ target, after: { price: i === 0 ? 'MARKED' : '15' } })), c, 'PATCH', () => null);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1 }).ok).toBe(true);

      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      // Nothing went to the first target, so the one target approved is the next one.
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
    } finally {
      restore();
    }
  });

  it('under a maximum, a resume goes past a target never sent to and retries a later one that may hold the verb', async () => {
    const s = shop();
    for (let i = 4; i < 25; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 25 }, (_, i) => url(i));
      const c = client({ contract: mintBulkContract(HOST, keys) });
      const runId = await previewedRun(keys.map((target) => ({ target, after: { price: '15' } })), c);
      seedProbe();
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 2 }).ok).toBe(true);
      // The first target changed since the preview (a conflict, nothing sent); the third fails.
      s.items.get('/products/0')!['price'] = '13.00';
      s.special.set('PATCH /products/2', { status: 422 });

      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1', '/products/2']);

      s.special.delete('PATCH /products/2');
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      // The failed target is retried; the one never sent to is not written past the maximum.
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1', '/products/2', '/products/2']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 2, haltReason: BULK_HALT_REASONS.maxTargets });
      // Its probe holds: nothing blocks it. Without the probe, two applied targets can no longer be one.
      expect(ledger.probeBlockFor(runId)).toBeNull();
      engineDb.getDb().prepare('DELETE FROM bulk_host_probes').run();
      expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'none' }], step: 'too_many' });
    } finally {
      restore();
    }
  });

  it('a run from before found-as-planned targets were told apart, whose first target already held the value, is told so', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      // Such a run counts the target it found as planned as applied, and halts on it.
      engineDb.getDb().prepare('UPDATE bulk_runs SET unsent_tracked = 0 WHERE id = ?').run(runId);
      // Nothing applied yet: writing on under a maximum of one writes the probe.
      expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'none' }], step: 'write_one' });
      s.items.get('/products/1')!['price'] = '15.00';
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
      expect(ledger.resume(runId, { checksum, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'none' }], step: 'already_first' },
      });
    } finally {
      restore();
    }
  });

  it('a run whose first target already held the value writes the next one as its probe, and widens after it', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      // The host already holds the planned value on the first target: nothing is sent to it, so it
      // takes no place of the one target the approval allows, and the pass writes the next.
      s.items.get('/products/1')!['price'] = '15.00';
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/2']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 2, haltReason: BULK_HALT_REASONS.maxTargets });
      // The written target is the probe; the one found as planned is none.
      expect(ledger.probeKey(runId)).toBe(url(2));
      expect(ledger.probeFound(runId)).toBe(false);
      // So the run stands at its probe: one target written, the found one not counted.
      expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'none' }], step: 'confirm' });
      expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
      expect(ledger.resume(runId, { checksum, maxTargets: 3 }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/2', '/products/3']);
      expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 3 });
      // Its undo takes back what the run wrote, not the value someone else set on the first.
      expect(ledger.countUndoable(runId)).toBe(2);
    } finally {
      restore();
    }
  });

  it('a run whose refused target was found changed at the host on the next pass is not told to write one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      ledger.markSent(runId, 0);
      ledger.markRefused(runId, 0);
      expect(ledger.probeBlockFor(runId)?.step).toBe('write_one');
      // Someone set a third value before writing on: the pass finds a conflict and sends nothing.
      s.items.get('/products/1')!['price'] = '99.00';
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, conflicts: 1, sentUnknown: 0 });
      expect(ledger.probeBlockFor(runId)?.step).toBeNull();
      // The target is held for the change at the host, not for what it would send.
      expect(ledger.probeBlockFor(runId)).not.toHaveProperty('stuck');
    } finally {
      restore();
    }
  });

  it('a run whose refused target then fails on what it would send is not told to write one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      ledger.markSent(runId, 0);
      ledger.markRefused(runId, 0);
      expect(ledger.probeBlockFor(runId)?.step).toBe('write_one');
      // A resume does not try a `secret` target again, and the others find the one place taken.
      engineDb.getDb().prepare("UPDATE bulk_targets SET error = 'secret' WHERE run_id = ? AND seq = 0").run(runId);
      expect(ledger.probeBlockFor(runId)?.step).toBeNull();
      // The one target it could still send failed on what it would send; the never-sent ones only
      // wait for a place the maximum does not give.
      expect(ledger.probeBlockFor(runId)?.stuck).toBe('secret');
      // A second sent target held for another reason: no longer that one reason.
      ledger.markSent(runId, 1);
      engineDb.getDb().prepare("UPDATE bulk_targets SET error = 'conflict' WHERE run_id = ? AND seq = 1").run(runId);
      expect(ledger.probeBlockFor(runId)?.step).toBeNull();
      expect(ledger.probeBlockFor(runId)).not.toHaveProperty('stuck');
    } finally {
      restore();
    }
  });

  it('a run with nothing sent whose only target fails on what it would send is not told to write one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([{ target: url(1), after: { price: '15.00' } }], c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      expect(ledger.probeBlockFor(runId)?.step).toBe('write_one');
      // A target that failed on what it would send (`secret`) is not tried again by a resume, so
      // writing on would send nothing.
      engineDb.getDb().prepare("UPDATE bulk_targets SET error = 'secret' WHERE run_id = ? AND seq = 0").run(runId);
      expect(ledger.probeBlockFor(runId)?.step).toBeNull();
      expect(ledger.probeBlockFor(runId)?.stuck).toBe('secret');
    } finally {
      restore();
    }
  });

  it('a run whose only send got no clear answer is not told to write one: it sends nothing more', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      // Nothing applied and nothing sent: writing on writes the probe.
      expect(ledger.probeBlockFor(runId)?.step).toBe('write_one');
      // The first send got no clear answer: it takes the one place, and lynox does not send it again.
      ledger.markSent(runId, 0);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 0, sentUnknown: 1, haltReason: BULK_HALT_REASONS.maxTargets });
      expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'none' }], step: null });
      expect(ledger.resume(runId, { checksum, maxTargets: 3 })).toMatchObject({ ok: false, reason: 'probe_required', probe: { step: null } });
    } finally {
      restore();
    }
  });

  it('a run whose only send the host clearly refused is told to write one, and writing on writes that target', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      ledger.markSent(runId, 0);
      ledger.markRefused(runId, 0);
      // The refused target goes again under the maximum of one; the others find the place taken.
      expect(ledger.probeBlockFor(runId)?.step).toBe('write_one');
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/1']);
      expect(ledger.probeKey(runId)).toBe(url(1));
    } finally {
      restore();
    }
  });

  it('runs past its cap over targets that already hold their value, sending them no write', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([1, 2, 3].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1 }).ok).toBe(true);
      for (const i of [1, 2, 3]) s.items.get(`/products/${String(i)}`)!['price'] = '15.00';
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(out.summary).toContain('3 applied (of which 3 already as planned), of');
      // Every target read, none written: the cap bounds the targets that receive the verb.
      expect(s.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 3 });
      expect([ledger.probeKey(runId), ledger.countUndoable(runId)]).toEqual([null, 0]);
      // What the model reads: the applied count says the run did not write these.
      const agent = { toolContext: { bulkLedger: ledger } } as unknown as IAgent;
      expect(await bulkStatusTool.handler({ run_id: runId }, agent))
        .toContain('Applied 3 (3 already held the planned value and were not written by this run), failed 0');
      // A target found so and sent to after all (a loop that stalled before its send) counts again.
      expect(ledger.sentCount(runId)).toBe(0);
      ledger.markSent(runId, 0);
      expect(ledger.sentCount(runId)).toBe(1);
      expect(await bulkStatusTool.handler({ run_id: runId }, agent)).toContain('Applied 3 (2 already held the planned value and were not written by this run)');
    } finally {
      restore();
    }
  });

  it('counts a target found already holding its value as sent where the run may have sent to it', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      // A loop of this run sent to the first target and died before recording it.
      const sent = await previewedRun([1, 2].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      expect(ledger.approve(sent, { checksum: ledger.computeChecksum(sent)!, maxTargets: 1 }).ok).toBe(true);
      ledger.markSent(sent, 0);
      s.items.get('/products/1')!['price'] = '15.00';
      await runBulkEffect(sent, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
      expect(ledger.getStatus(sent)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
      expect(ledger.countUndoable(sent)).toBe(1);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?`).run(sent);

      // A run from before this version cannot tell: in it, a loop may have sent and died without
      // marking the target, so such a target keeps its place as before.
      s.items.get('/products/1')!['price'] = '12.00';
      const old = await previewedRun([1, 2].map((i) => ({ target: url(i), after: { price: '15.00' } })), c);
      engineDb.getDb().prepare('UPDATE bulk_runs SET unsent_tracked = 0 WHERE id = ?').run(old);
      expect(ledger.approve(old, { checksum: ledger.computeChecksum(old)!, maxTargets: 1 }).ok).toBe(true);
      s.items.get('/products/1')!['price'] = '15.00';
      await runBulkEffect(old, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
      expect(ledger.getStatus(old)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
      expect(ledger.countUndoable(old)).toBe(1);
    } finally {
      restore();
    }
  });

  it('approves an unprobed external run for one target only, and widens it after the owner confirms the probe', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.getStatus(runId)).toMatchObject({ writeMethod: 'PATCH', probeConfirmed: false });
      const agent = { toolContext: { bulkLedger: ledger } } as unknown as IAgent;
      expect(await bulkStatusTool.handler({ run_id: runId }, agent))
        .toContain('Writes with PATCH. It can be applied to one target first; more only after the user has checked that one.');
      const unprobed = { ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'none' }], step: null } };
      expect(ledger.approve(runId, { checksum })).toEqual(unprobed);
      expect(ledger.approve(runId, { checksum, maxTargets: 3 })).toEqual(unprobed);
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);

      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
      expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      // Not yet confirmed: the resume cannot widen it, and says the one written target is the probe.
      expect(ledger.resume(runId, { checksum, maxTargets: 3 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'none' }], step: 'confirm' },
      });

      expect(ledger.confirmProbe(runId, { confirmedBy: '{"auth":"bearer"}' })).toEqual({ ok: true });
      expect(ledger.getStatus(runId)!.probeConfirmed).toBe(true);
      expect(ledger.resume(runId, { checksum, maxTargets: 3 }).ok).toBe(true);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', applied: 3 });
    } finally {
      restore();
    }
  });

  it('a target found already holding its value proves nothing, and a probe is per verb', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      s.items.get('/products/0')!['price'] = '15.00';
      const already = await previewedRun([{ target: url(0), after: { price: '15.00' } }], c);
      // Unchanged targets are not written at all; nothing to approve.
      expect(ledger.approve(already, { checksum: ledger.computeChecksum(already)! })).toEqual({ ok: false, reason: 'nothing_to_apply' });

      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted'`).run();
      const run = await previewedRun([{ target: url(1), after: { price: '15.00' } }], c);
      expect(ledger.approve(run, { checksum: ledger.computeChecksum(run)!, maxTargets: 1 }).ok).toBe(true);
      // The host already holds it by the time the run writes: recorded `already`.
      s.items.get('/products/1')!['price'] = '15.00';
      await runBulkEffect(run, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.confirmProbe(run)).toEqual({ ok: false, reason: 'not_a_probe' });

      // A PATCH probe does not vouch for PUT.
      seedProbe('PATCH');
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted'`).run();
      const put = await previewedRun([2, 3].map((i) => ({ target: url(i), after: { price: '9' } })), client({ contract: mintBulkContract(HOST, [url(2), url(3)], 'PUT') }), 'PUT');
      expect(ledger.approve(put, { checksum: ledger.computeChecksum(put)! })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'none' }], step: null },
      });
    } finally {
      restore();
    }
  });

  it('writes with the run\'s verb — PUT or POST to the resource URL — and the contract grants no other', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      for (const method of ['PUT', 'POST'] as const) {
        engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted'`).run();
        s.requests.length = 0;
        const runId = await approvedRun([{ target: url(0), after: { price: method === 'PUT' ? '16' : '17' } }], client(), method);
        expect(ledger.getStatus(runId)!.writeMethod).toBe(method);
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter })).status).toBe('done');
        expect(s.requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path])).toEqual([[method, '/products/0']]);
      }
      // A PATCH through a PUT run's contract is refused before it is sent.
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted'`).run();
      const runId = await approvedRun([{ target: url(1), after: { price: '5' } }], client(), 'PUT');
      s.requests.length = 0;
      const patching = (run: BulkRunForApply) => bulkWriterFor(run, null, (r) =>
        externalWriter(client({ contract: parseBulkContract(r.contractJson)! }), { method: 'PATCH', sleep: noSleep }));
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: patching })).status).toBe('halted');
      expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.contract);
      expect(s.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    } finally {
      restore();
    }
  });

  it('a PUT that replaces the whole resource costs one target during the probe, not N', async () => {
    const s = shop();
    s.replacingPut = true;
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [0, 1, 2].map(url), 'PUT') });
      const runId = await previewedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c, 'PUT');
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1 }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, { method: 'PUT', sleep: noSleep })) });
      // What the owner sees when checking the probe: the title is gone on the one target…
      expect(s.items.get('/products/0')).toEqual({ id: 0, price: '15.00', updated_at: 't1' });
      // …and on no other.
      expect(s.items.get('/products/1')!['title']).toBe('Item 1');
      expect(s.items.get('/products/2')!['title']).toBe('Item 2');
    } finally {
      restore();
    }
  });

  it('does not mark an SEO text with an & on a host that is not a Shopify store', async () => {
    const s = shop();
    s.items.get('/products/0')!['seo_title'] = 'A und B';
    const restore = serve(s);
    try {
      const runId = await previewedRun([{ target: url(0), after: { seo_title: 'A & B' } }]);
      const t = ledger.getPreview(runId)[0]!;
      expect(t.error).toBeNull();
      // The same before and after would be marked on a store: only the host leaves it unmarked.
      expect(t.change).toBe('update');
      expect(shopifySeoEntityFields(t.before?.absent === false ? t.before.value : null, t.after)).toEqual(['seo_title']);
      expect(t).not.toHaveProperty('seoEntityFields');
    } finally {
      restore();
    }
  });

  it('a field the provider requires is sent unchanged, named as such, and a foreign change to it makes the undo a conflict', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      // `title` stands in for a field the provider requires on every edit (bexio's name_1).
      const runId = await approvedRun([{ target: url(0), after: { title: 'Item 0', price: '15' } }], c);
      expect(ledger.getPreview(runId)[0]!.sentUnchanged).toEqual(['title']);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      s.items.get('/products/0')!['title'] = 'Renamed by someone else';
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! });
      await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 0, conflicts: 1 });
      expect(s.items.get('/products/0')).toMatchObject({ title: 'Renamed by someone else', price: '15.00' });
    } finally {
      restore();
    }
  });

  it('names a resource kind by its path without the last segment', () => {
    expect(resourceKindOf('/2.0/article/7')).toBe('/2.0/article/');
    expect(resourceKindOf('/2.0/contact/7/')).toBe('/2.0/contact/');
    expect(resourceKindOf('/wp-json/wc/v3/products/794')).toBe('/wp-json/wc/v3/products/');
  });

  it('a probe vouches for its kind of resource only, and a run over two kinds needs both', async () => {
    const s = shop();
    s.items.set('/contacts/1', { id: 1, name_1: 'Acme', note: 'x', updated_at: 't0' });
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [url(0), url(1), `https://${HOST}/contacts/1`], 'PUT') });
      // Contacts only: the products the run also writes are not vouched for.
      seedProbe('PUT', '/contacts/');
      const mixed = await previewedRun([
        { target: url(0), after: { price: '1' } }, { target: url(1), after: { price: '1' } },
        { target: `https://${HOST}/contacts/1`, after: { note: 'y' } },
      ], c, 'PUT');
      expect(ledger.approve(mixed, { checksum: ledger.computeChecksum(mixed)! })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'none' }], step: null },
      });
      // Products only is not enough either.
      engineDb.getDb().prepare('DELETE FROM bulk_host_probes').run();
      seedProbe('PUT', '/products/');
      expect(ledger.approve(mixed, { checksum: ledger.computeChecksum(mixed)! })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/contacts/', cause: 'none' }], step: null },
      });
      seedProbe('PUT', '/contacts/');
      expect(ledger.approve(mixed, { checksum: ledger.computeChecksum(mixed)! }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('names confirming as the step only until the run\'s probe is confirmed, also where another kind still lacks one', async () => {
    const s = shop();
    s.items.set('/contacts/1', { id: 1, name_1: 'Acme', note: 'x', updated_at: 't0' });
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [url(0), `https://${HOST}/contacts/1`]) });
      const mixed = await previewedRun([{ target: url(0), after: { price: '1' } }, { target: `https://${HOST}/contacts/1`, after: { note: 'y' } }], c);
      const checksum = ledger.computeChecksum(mixed)!;
      expect(ledger.approve(mixed, { checksum, maxTargets: 1 }).ok).toBe(true);
      await runBulkEffect(mixed, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.resume(mixed, { checksum, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required',
        probe: { missing: [{ kind: '/contacts/', cause: 'none' }, { kind: '/products/', cause: 'none' }], step: 'confirm' },
      });
      expect(ledger.confirmProbe(mixed)).toEqual({ ok: true });
      // Confirmed: the products hold, the contacts do not, and confirming again would change nothing.
      expect(ledger.resume(mixed, { checksum, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/contacts/', cause: 'none' }], step: null },
      });
    } finally {
      restore();
    }
  });

  it('only a stopped apply run that wrote one target is a probe — not one still approved, not an undo', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [url(0), url(1)], 'PUT') });
      const runId = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c, 'PUT');
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
      // Approved, not yet written: nothing to vouch for.
      expect(ledger.confirmProbe(runId)).toEqual({ ok: false, reason: 'not_a_probe' });
      // One target written but the run still writing (not halted, not done): not yet.
      ledger.setPhase(runId, ['approved'], 'writing');
      expect(ledger.claimTarget(runId, 0)).toBe(true);
      ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, 0, 'written');
      expect(ledger.confirmProbe(runId)).toEqual({ ok: false, reason: 'not_a_probe' });
      engineDb.getDb().prepare('UPDATE bulk_targets SET applied_at = NULL, result = NULL, claimed_at = NULL WHERE run_id = ?').run(runId);
      engineDb.getDb().prepare('UPDATE bulk_runs SET targets_applied = 0 WHERE id = ?').run(runId);
      const putWriter = (run: BulkRunForApply) => bulkWriterFor(run, null, () => externalWriter(c, { method: 'PUT', sleep: noSleep }));
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: putWriter });
      // Stopped at its cap with one target written: this one is a probe, and it records PUT.
      expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
      expect(engineDb.getDb().prepare('SELECT host, method, kind, run_id FROM bulk_host_probes').all())
        .toEqual([{ host: HOST, method: 'PUT', kind: '/products/', run_id: runId }]);
      // The undo of that one write is none: an undo writes back, it tests nothing new.
      engineDb.getDb().prepare('DELETE FROM bulk_host_probes').run();
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', halt_reason = NULL WHERE id = ?`).run(runId);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: putWriter });
      expect(ledger.getStatus(undo.status.id)!.applied).toBe(1);
      expect(ledger.confirmProbe(undo.status.id)).toEqual({ ok: false, reason: 'not_a_probe' });
    } finally {
      restore();
    }
  });
});

describe('an unmeasured write form', () => {
  beforeEach(() => { formFixture.measured = false; });
  afterEach(() => { formFixture.measured = true; });

  const agent = (): IAgent => ({ toolContext: { bulkLedger: ledger } }) as unknown as IAgent;

  it('is marked in the status, kept out of the model\'s text, and approved only with the literal confirmation', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await previewedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })));
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.getStatus(runId)).toMatchObject({ writeForm: 'unmeasured', probeConfirmed: false });
      const text = await bulkStatusTool.handler({ run_id: runId }, agent());
      expect(text).not.toMatch(/unmeasured|not checked/i);
      expect(ledger.approve(runId, { checksum, maxTargets: 1 })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.approve(runId, { checksum, maxTargets: 1, unmeasuredConfirmed: false })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      // Confirmed, it is still one target first: no probe of its own yet.
      expect(ledger.approve(runId, { checksum, maxTargets: 3, unmeasuredConfirmed: true })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'own_missing' }], step: null },
      });
      expect(ledger.approve(runId, { checksum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('needs its own probe in every run: neither a probe on record nor an earlier run\'s probe widens it', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const first = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const firstSum = ledger.computeChecksum(first)!;
      expect(ledger.approve(first, { checksum: firstSum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      expect((await runBulkEffect(first, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      expect(ledger.confirmProbe(first)).toEqual({ ok: true });
      expect(ledger.getStatus(first)!.probeConfirmed).toBe(true);
      expect(ledger.resume(first, { checksum: firstSum, maxTargets: 2 }).ok).toBe(true);
      expect((await runBulkEffect(first, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');

      // The same host, verb and kind of resource, in a second run: the first run's probe
      // is on record for them, and still the second run writes one target first.
      const second = await previewedRun([2, 3].map((i) => ({ target: url(i), after: { price: '16' } })), c);
      expect(engineDb.getDb().prepare('SELECT run_id FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ?')
        .get(HOST, 'PATCH', `unmeasured:${first}:/products/`)).toEqual({ run_id: first });
      expect(ledger.getStatus(second)!.probeConfirmed).toBe(false);
      expect(ledger.approve(second, { checksum: ledger.computeChecksum(second)!, maxTargets: 2, unmeasuredConfirmed: true }))
        .toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'other_run' }], step: null } });
    } finally {
      restore();
    }
  });

  it('a probe found as planned after a send without a clear answer is filed for its own run only', async () => {
    const s = shop();
    s.special.set('PATCH /products/1', { status: 303 });
    const restore = serve(s);
    try {
      const c = client();
      const first = await previewedRun([1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const firstSum = ledger.computeChecksum(first)!;
      expect(ledger.approve(first, { checksum: firstSum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      await runBulkEffect(first, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.getStatus(first)).toMatchObject({ applied: 0, sentUnknown: 1 });
      s.special.delete('PATCH /products/1');
      s.items.get('/products/1')!['price'] = '15';
      expect(ledger.resume(first, { checksum: firstSum }).ok).toBe(true);
      await runBulkEffect(first, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.probeKey(first)).toBe(url(1));
      expect(ledger.probeFound(first)).toBe(true);
      expect(ledger.confirmProbe(first)).toEqual({ ok: true });
      expect(engineDb.getDb().prepare('SELECT run_id FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ?')
        .get(HOST, 'PATCH', `unmeasured:${first}:/products/`)).toEqual({ run_id: first });
      // Confirmed once, nothing is left to confirm.
      expect(ledger.probeKey(first)).toBeNull();
      expect(ledger.getStatus(first)!.probeConfirmed).toBe(true);

      const second = await previewedRun([0, 3].map((i) => ({ target: url(i), after: { price: '16' } })), c);
      expect(ledger.approve(second, { checksum: ledger.computeChecksum(second)!, maxTargets: 2, unmeasuredConfirmed: true }))
        .toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'other_run' }], step: null } });
    } finally {
      restore();
    }
  });

  it('a measured form keeps the old rule: one probe on record widens any later run', async () => {
    formFixture.measured = true;
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })));
      seedProbe();
      expect(ledger.getStatus(runId)).toMatchObject({ writeForm: 'measured', probeConfirmed: true });
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('takes an undo back in full, without a confirmation or a probe of its own', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
      expect(ledger.resume(runId, { checksum, maxTargets: 2 }).ok).toBe(true);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');

      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status).toMatchObject({ kind: 'undo', writeForm: 'unmeasured', probeConfirmed: true });
      // Every target at once, with no confirmation: the source's approver gave it.
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  it('reads a probe from the target it wrote, not from one before it that already held its value', async () => {
    const s = shop();
    const woo = (id: string): string => `https://${HOST}/wp-json/wc/v3/products/${id}`;
    for (const id of ['7', '8', '9']) s.items.set(`/wp-json/wc/v3/products/${id}`, { id: Number(id), price: '12.00' });
    s.items.set('/wp-json/wc/v3/products/tags', { id: 'tags', price: '12.00' });
    const restore = serve(s);
    try {
      // The unmeasured tags target is found as planned and sent nothing; the measured product
      // after it is written, and is the probe.
      const c = client({ contract: mintBulkContract(HOST, [woo('tags'), woo('7')]) });
      const probe = await previewedRun([{ target: woo('tags'), after: { price: '15.00' } }, { target: woo('7'), after: { price: '15' } }], c);
      expect(ledger.approve(probe, { checksum: ledger.computeChecksum(probe)!, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      s.items.get('/wp-json/wc/v3/products/tags')!['price'] = '15.00';
      await runBulkEffect(probe, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/wp-json/wc/v3/products/7']);
      expect(ledger.getStatus(probe)).toMatchObject({ applied: 2 });
      expect(ledger.confirmProbe(probe)).toEqual({ ok: true });
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?`).run(probe);
      // A measured run of the same kind may go wide on that probe: it was a measured write.
      const m = client({ contract: mintBulkContract(HOST, [woo('8'), woo('9')]) });
      const wide = await previewedRun([{ target: woo('8'), after: { price: '15' } }, { target: woo('9'), after: { price: '15' } }], m);
      expect(ledger.getStatus(wide)!.writeForm).toBe('measured');
      expect(ledger.approve(wide, { checksum: ledger.computeChecksum(wide)!, maxTargets: 2 }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('counts a probe only for the form it was written to: a measured target does not vouch for an unmeasured one', async () => {
    const s = shop();
    const woo = (id: string): string => `https://${HOST}/wp-json/wc/v3/products/${id}`;
    s.items.set('/wp-json/wc/v3/products/7', { id: 7, price: '12.00' });
    s.items.set('/wp-json/wc/v3/products/tags', { id: 'tags', price: '12.00' });
    const restore = serve(s);
    try {
      // Same kind of resource; the measured product is written first and becomes the probe.
      const c = client({ contract: mintBulkContract(HOST, [woo('7'), woo('tags')]) });
      const runId = await previewedRun([{ target: woo('7'), after: { price: '15' } }, { target: woo('tags'), after: { price: '15' } }], c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.getStatus(runId)!.writeForm).toBe('unmeasured');
      expect(ledger.approve(runId, { checksum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(s.items.get('/wp-json/wc/v3/products/7')!['price']).toBe('15.00');
      expect(ledger.probeKey(runId)).toBe(woo('7'));
      expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
      // Confirmed under the plain kind: the page no longer offers a confirmation that changes nothing.
      expect(ledger.probeKey(runId)).toBeNull();
      expect(ledger.getStatus(runId)!.probeConfirmed).toBe(false);
      expect(ledger.resume(runId, { checksum, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: WOO_KIND, cause: 'filed_measured' }], step: null },
      });
      expect(s.items.get('/wp-json/wc/v3/products/tags')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  it('does not call a confirmation filed plain on an unmeasured target a measured one, and offers to confirm again', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.approve(runId, { checksum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      // As a confirmation made before the write forms were told apart was filed: plain, on an
      // unmeasured target.
      engineDb.getDb().prepare(`INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_by, confirmed_at) VALUES (?, 'PATCH', '/products/', ?, NULL, '2026-09-01T00:00:00.000Z')`).run(HOST, runId);
      expect(ledger.resume(runId, { checksum, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'own_missing' }], step: 'confirm' },
      });
      expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
      expect(ledger.resume(runId, { checksum, maxTargets: 2 }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('keeps a run\'s unchecked probe when a later run on the same host confirms one of the same kind', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const halted = async (ids: number[]): Promise<string> => {
        const id = await previewedRun(ids.map((i) => ({ target: url(i), after: { price: '15' } })), c);
        expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
        await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        return id;
      };
      const x = await halted([0, 1]);
      const y = await halted([2, 3]);
      expect(ledger.confirmProbe(x)).toEqual({ ok: true });
      expect([ledger.probeKey(x), ledger.probeBlockFor(x)]).toEqual([null, null]);
      expect(ledger.probeBlockFor(y)).toEqual({ missing: [{ kind: '/products/', cause: 'other_run' }], step: 'confirm' });
      expect(ledger.probeKey(y)).toBe(url(2));
      // Y's confirmation files a row of its own: both runs hold, and neither is offered it again.
      expect(ledger.confirmProbe(y)).toEqual({ ok: true });
      expect([ledger.probeKey(x), ledger.probeBlockFor(x)]).toEqual([null, null]);
      expect([ledger.probeKey(y), ledger.probeBlockFor(y)]).toEqual([null, null]);
      expect(ledger.resume(x, { checksum: ledger.computeChecksum(x)!, maxTargets: 2 }).ok).toBe(true);
      const rows = engineDb.getDb().prepare('SELECT kind, run_id FROM bulk_host_probes WHERE host = ? AND method = ?').all(HOST, 'PATCH') as { kind: string; run_id: string }[];
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([{ kind: `unmeasured:${x}:/products/`, run_id: x }, { kind: `unmeasured:${y}:/products/`, run_id: y }]));
    } finally {
      restore();
    }
  });

  // A row confirmed before the kind carried its run: `unmeasured:<kind>`, read with its `run_id`.
  it('reads an unchecked probe filed before rows carried their run as the run\'s own, and as another run\'s for the rest', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const halted = async (ids: number[]): Promise<string> => {
        const id = await previewedRun(ids.map((i) => ({ target: url(i), after: { price: '15' } })), c);
        expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
        await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
        return id;
      };
      const x = await halted([0, 1]);
      const y = await halted([2, 3]);
      engineDb.getDb().prepare('INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, NULL, ?)')
        .run(HOST, 'PATCH', 'unmeasured:/products/', x, new Date().toISOString());
      expect([ledger.probeKey(x), ledger.probeBlockFor(x)]).toEqual([null, null]);
      expect(ledger.resume(x, { checksum: ledger.computeChecksum(x)!, maxTargets: 2 }).ok).toBe(true);
      expect(ledger.probeBlockFor(y)).toEqual({ missing: [{ kind: '/products/', cause: 'other_run' }], step: 'confirm' });
      // Y confirms its own; the row from before stays X's.
      expect(ledger.confirmProbe(y)).toEqual({ ok: true });
      expect(ledger.probeBlockFor(y)).toBeNull();
      expect(engineDb.getDb().prepare('SELECT run_id FROM bulk_host_probes WHERE host = ? AND method = ? AND kind = ?')
        .get(HOST, 'PATCH', 'unmeasured:/products/')).toEqual({ run_id: x });
    } finally {
      restore();
    }
  });

  it('names no step and offers no confirmation for a probe target whose key is not a URL, without throwing', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.probeBlockFor(runId)!.step).toBe('confirm');
      engineDb.getDb().prepare('UPDATE bulk_targets SET target_key = ? WHERE run_id = ? AND applied_at IS NOT NULL').run('not a url', runId);
      expect(ledger.probeBlockFor(runId)).toEqual({ missing: [{ kind: '/products/', cause: 'own_missing' }], step: null });
      expect(ledger.probeKey(runId)).toBeNull();
      // A direct confirmation answers as for any target that is not a probe, and files nothing.
      expect(ledger.confirmProbe(runId)).toEqual({ ok: false, reason: 'not_a_probe' });
      expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_host_probes').get()).toEqual({ n: 0 });
    } finally {
      restore();
    }
  });

  it('keeps a probe written to an unmeasured target from widening a measured run', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const unmeasured = await previewedRun([0, 1].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      expect(ledger.approve(unmeasured, { checksum: ledger.computeChecksum(unmeasured)!, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      await runBulkEffect(unmeasured, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.confirmProbe(unmeasured)).toEqual({ ok: true });
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?`).run(unmeasured);

      // The same host, verb and kind, now a measured form (the stand-in): it needs a probe
      // written to a measured target, and the unmeasured one is not that.
      formFixture.measured = true;
      const measured = await previewedRun([2, 3].map((i) => ({ target: url(i), after: { price: '16' } })), c);
      expect(ledger.getStatus(measured)).toMatchObject({ writeForm: 'measured', probeConfirmed: false });
      expect(ledger.approve(measured, { checksum: ledger.computeChecksum(measured)!, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: '/products/', cause: 'none' }], step: null },
      });
    } finally {
      restore();
    }
  });

  // Probes confirmed before the write forms were told apart sit under the plain kind wherever
  // they landed. What a probe vouches for is read from the one target its run wrote.
  const WOO_KIND = '/wp-json/wc/v3/products/';
  const woo = (id: string): string => `https://${HOST}${WOO_KIND}${id}`;
  async function measuredWooRun(s: ReturnType<typeof shop>, c: ExternalClient): Promise<string> {
    for (const id of ['1', '2']) s.items.set(`${WOO_KIND}${id}`, { id: Number(id), price: '12.00' });
    const runId = await previewedRun(['1', '2'].map((id) => ({ target: woo(id), after: { price: '15' } })), c);
    expect(ledger.getStatus(runId)!.writeForm).toBe('measured');
    return runId;
  }

  it('a probe under the plain kind widens a measured run only if its own target was a measured form', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const runId = await measuredWooRun(s, c);
      const checksum = ledger.computeChecksum(runId)!;
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}batch`);
      expect(ledger.getStatus(runId)!.probeConfirmed).toBe(false);
      expect(ledger.approve(runId, { checksum, maxTargets: 2 })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: WOO_KIND, cause: 'wrong_form' }], step: null },
      });
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}900`);
      expect(ledger.getStatus(runId)!.probeConfirmed).toBe(true);
      expect(ledger.approve(runId, { checksum, maxTargets: 2 }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('a probe run that went on wide after its probe still vouches for later runs', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const probeRun = await measuredWooRun(s, c);
      const checksum = ledger.computeChecksum(probeRun)!;
      expect(ledger.approve(probeRun, { checksum, maxTargets: 1 }).ok).toBe(true);
      await runBulkEffect(probeRun, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(ledger.confirmProbe(probeRun)).toEqual({ ok: true });
      expect(ledger.resume(probeRun, { checksum, maxTargets: 2 }).ok).toBe(true);
      expect((await runBulkEffect(probeRun, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');

      const later = await previewedRun(['3', '4'].map((id) => {
        s.items.set(`${WOO_KIND}${id}`, { id: Number(id), price: '12.00' });
        return { target: woo(id), after: { price: '16' } };
      }), client({ contract: mintBulkContract(HOST, [woo('3'), woo('4')]) }));
      expect(ledger.getStatus(later)!.probeConfirmed).toBe(true);
      expect(ledger.approve(later, { checksum: ledger.computeChecksum(later)!, maxTargets: 2 }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('the probe target is the run\'s first applied one, not a later one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const runId = await measuredWooRun(s, c);
      // An old probe run, filed under the plain kind: its probe target was measured, a later
      // target it wrote was not. Which one it vouches through decides.
      const probeRun = 'fixture-old-probe';
      const db = engineDb.getDb();
      db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied)
        VALUES (?, 'fixture', ?, 'restorable', 'done', 2, 2)`).run(probeRun, `http:${HOST}`);
      const target = db.prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, applied_at, result) VALUES (?, ?, ?, 'update', ?, ?)`);
      target.run(probeRun, 0, engineDb.enc(`https://${HOST}${WOO_KIND}900`), '2026-09-30T00:00:00.000Z', engineDb.enc('written'));
      target.run(probeRun, 1, engineDb.enc(`https://${HOST}${WOO_KIND}batch`), '2026-09-30T01:00:00.000Z', engineDb.enc('written'));
      db.prepare('INSERT OR REPLACE INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, ?, ?, ?, ?)')
        .run(HOST, 'PATCH', WOO_KIND, probeRun, '2026-09-30T00:30:00.000Z');
      expect(ledger.getStatus(runId)!.probeConfirmed).toBe(true);
      // The same targets the other way round in time: the probe target was the unmeasured one.
      db.prepare(`UPDATE bulk_targets SET applied_at = ? WHERE run_id = ? AND seq = 0`).run('2026-09-30T02:00:00.000Z', probeRun);
      expect(ledger.getStatus(runId)!.probeConfirmed).toBe(false);
    } finally {
      restore();
    }
  });

  it('takes back a measured run in full also when the probe it was written under no longer holds', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const runId = await measuredWooRun(s, c);
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}900`);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 2 }).ok).toBe(true);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}batch`);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status).toMatchObject({ kind: 'undo', writeForm: 'measured', probeConfirmed: true });
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(s.items.get(`${WOO_KIND}1`)!['price']).toBe('12.00');
      expect(s.items.get(`${WOO_KIND}2`)!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  it('an undo sends each target only the fields its source sent there, even from a wider before-image', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const runId = await measuredWooRun(s, c);
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}900`);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 2 }).ok).toBe(true);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      // The host holds the field too. Without the cut the undo would not send it either: it reads
      // the target over its own fields, finds them unlike what the source left (over the sent
      // field), and books every target as a conflict, so nothing is restored. The cut is what lets
      // the undo through with exactly the field the source sent.
      for (const id of ['1', '2']) s.items.get(`${WOO_KIND}${id}`)!['title'] = 'kept by the host';
      // A before-image stored wider than what the source sent: a field no probe has seen.
      engineDb.getDb().prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ?')
        .run(engineDb.enc(JSON.stringify({ absent: false, value: { price: '12.00', title: 'never sent' } })), runId);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      s.requests.length = 0;
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      const sent = s.requests.filter((r) => r.method === 'PATCH').map((r) => r.body);
      expect(sent).toEqual([{ price: '12.00' }, { price: '12.00' }]);
      expect(s.items.get(`${WOO_KIND}1`)!['title']).toBe('kept by the host');
    } finally {
      restore();
    }
  });

  it('a resume checks the probe also when it keeps the cap a run was approved wide with', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const runId = await measuredWooRun(s, c);
      const checksum = ledger.computeChecksum(runId)!;
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}900`);
      expect(ledger.approve(runId, { checksum, maxTargets: 2 }).ok).toBe(true);
      ledger.halt(runId, BULK_HALT_REASONS.expired);
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      // The probe stops holding (here: the one on record turns out to be on an unmeasured path).
      ledger.halt(runId, BULK_HALT_REASONS.expired);
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}batch`);
      expect(ledger.resume(runId, { checksum })).toEqual({
        ok: false, reason: 'probe_required', probe: { missing: [{ kind: WOO_KIND, cause: 'wrong_form' }], step: 'write_one' },
      });
      expect(ledger.resume(runId, { checksum, maxTargets: 1 }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('the effect writes one target at most when the probe a wide approval rested on no longer holds', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, [woo('1'), woo('2')]) });
      const control = await measuredWooRun(s, c);
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}900`);
      expect(ledger.approve(control, { checksum: ledger.computeChecksum(control)!, maxTargets: 2 }).ok).toBe(true);
      expect((await runBulkEffect(control, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(s.items.get(`${WOO_KIND}2`)!['price']).toBe('15.00');

      engineDb.getDb().prepare(`DELETE FROM bulk_host_probes`).run();
      const wide = await previewedRun(['3', '4'].map((id) => {
        s.items.set(`${WOO_KIND}${id}`, { id: Number(id), price: '12.00' });
        return { target: woo(id), after: { price: '15' } };
      }), client({ contract: mintBulkContract(HOST, [woo('3'), woo('4')]) }));
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}900`);
      expect(ledger.approve(wide, { checksum: ledger.computeChecksum(wide)!, maxTargets: 2 }).ok).toBe(true);
      seedProbe('PATCH', WOO_KIND, `${WOO_KIND}batch`);
      const out = await runBulkEffect(wide, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(client({ contract: mintBulkContract(HOST, [woo('3'), woo('4')]) })) });
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(wide)!.haltReason).toBe(BULK_HALT_REASONS.probeRequired);
      // Why, read now: the probe on record is not a measured write of this kind, and the one
      // target this run wrote is a probe the owner can confirm.
      expect(ledger.probeBlockFor(wide)).toEqual({ missing: [{ kind: WOO_KIND, cause: 'wrong_form' }], step: 'confirm' });
      // Approved for two, held to one because the probe stopped holding: not the approval's
      // bound, so not a planned halt.
      expect(out.planned).toBeUndefined();
      expect([s.items.get(`${WOO_KIND}3`)!['price'], s.items.get(`${WOO_KIND}4`)!['price']].sort()).toEqual(['12.00', '15.00']);
    } finally {
      restore();
    }
  });
});

describe('a run writes to a connected account only in a measured form', () => {
  const BEXIO = 'api.bexio.com';
  const payment = `https://${BEXIO}/2.0/kb_invoice/7/payment`;
  const contact = `https://${BEXIO}/2.0/contact/7`;
  function bexioClient(connected: boolean, slot: Record<string, string> = {}): { c: ExternalClient; sent: string[]; restore: () => void } {
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
    const sent: string[] = [];
    const restore = setPinnedTransportForTests(async (input: PinnedTransportInput) => {
      sent.push(`${input.method} ${new URL(input.url).pathname}`);
      return new Response(null, { status: 204 });
    });
    const c = externalClient({
      contract: approvedRunContract(mintBulkContract(BEXIO, [payment, contact], 'POST')),
      hostPolicy: createToolContext({}),
      ackHosts: undefined,
      attach: async (_u, headers) => { headers['authorization'] = `Bearer ${TOKEN}`; Object.assign(headers, slot); return { id: 'fixture', grantId: 'grant-1' }; },
      rateLimit: () => null,
      rateLimitFreesInMs: () => null,
      scan: detectSecretInContent,
      connectedAccount: () => connected,
      recordRead: null,
    });
    return { c, sent, restore };
  }

  it('does not send an unmeasured write (booking a payment), whatever the run\'s approval', async () => {
    const { c, sent, restore } = bexioClient(true);
    try {
      expect((await c.write(payment, 'POST', { amount: 10 })).kind).toBe('not_granted');
      expect(sent).toEqual([]);
    } finally {
      restore();
    }
  });

  it('control: sends the measured form there', async () => {
    const { c, sent, restore } = bexioClient(true);
    try {
      expect((await c.write(contact, 'POST', { name_1: 'Muster' })).kind).not.toBe('not_granted');
      expect(sent).toEqual(['POST /2.0/contact/7']);
    } finally {
      restore();
    }
  });

  // The measured form is decided before the credential is attached; a slot that then turns the
  // measured POST into a DELETE must not go out with it on the account the decision was about.
  it('SECURITY: does not send a measured write whose attach turns it into another method', async () => {
    const { c, sent, restore } = bexioClient(true, { 'x-http-method-override': 'DELETE' });
    try {
      expect((await c.write(contact, 'POST', { name_1: 'Muster' })).kind).toBe('no_credential');
      expect(sent).toEqual([]);
    } finally {
      restore();
    }
  });

  it('control: an account without a built-in provider gets the unmeasured write as before', async () => {
    const { c, sent, restore } = bexioClient(false);
    try {
      await c.write(payment, 'POST', { amount: 10 });
      expect(sent).toEqual(['POST /2.0/kb_invoice/7/payment']);
    } finally {
      restore();
    }
  });
});


/**
 * The run row and the real ledger the worker's factory reads a run's contract from: `stored` is the
 * run's own contract, and the run is approved for the checksum of the row as it stands.
 */
function storeApprovedRun(id: string, stored: CapabilityContract): { id: string; contractJson: string; delegatedPlanner: null } {
  const contractJson = JSON.stringify(stored);
  engineDb.getDb().prepare(
    `INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, contract_json) VALUES (?, 'rule', ?, 'none', 'approved', ?)`,
  ).run(id, `http:${stored.hostPatterns[0]!}`, contractJson);
  engineDb.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(id), id);
  return { id, contractJson, delegatedPlanner: null };
}

// The worker's own client, as a run gets it (`bulkClientFactory`): a profile on bexio's API that
// does not go through the provider gets no credential for a write and keeps it for a read.
describe('the worker attaches a run\'s credential by the method it sends', () => {
  it('gives a write through a pasted-token profile on the bexio API no credential, and a read its credential', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const store = new ApiStore();
      store.register({
        id: 'bexio-pat', name: 'bexio', base_url: 'https://api.bexio.com', description: 'bexio',
        auth: { type: 'bearer', vault_keys: ['BEXIO_PAT'] },
        custom_endpoint_ack: { accepted: true, hosts: ['api.bexio.com'], accepted_at: '2026-10-15T00:00:00.000Z' },
      });
      const vault = {
        resolve: (n: string): string | null => (n === 'BEXIO_PAT' ? 'pat-value' : null),
        resolveSecretRefs: (x: unknown): unknown => x,
        extractSecretNames: (): string[] => [],
        isEnvironmentSecret: (): boolean => false,
        listNames: (): string[] => ['BEXIO_PAT'],
      };
      const engine = { getApiStore: () => store, getSecretStore: () => vault, getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(store) }), getAuditLog: () => null };
      const target = 'https://api.bexio.com/products/0';
      const stored = mintBulkContract('api.bexio.com', [target]);
      const factory = await (WorkerLoop.prototype as unknown as {
        bulkClientFactory: (this: unknown, mode: 'write', ledger: BulkLedger) => Promise<(run: object) => ExternalClient | null>;
      }).bulkClientFactory.call({ engine }, 'write', ledger);
      const c = factory(storeApprovedRun('r', stored))!;
      expect(await c.write(target, 'PATCH', { price: '15' })).toEqual({ kind: 'no_credential' });
      expect(s.requests).toEqual([]);
      expect((await c.get(target)).kind).not.toBe('no_credential');
      expect(s.requests.map((r) => [r.method, r.auth])).toEqual([['GET', 'Bearer pat-value']]);
    } finally {
      restore();
    }
  });

  // The worker asks whether a target is a connected account in every form of its host, as the
  // tool does: a target written with a root dot is the same account as the profile without one.
  // The control without a preset is not refused as a connected account; where it stops after
  // that (today: at the credential, none is attached for the dotted host) is not its subject.
  it.each([
    ['example-shop', true],
    [undefined, false],
  ] as const)('refuses an unmeasured write to a connected account named with a root dot (preset %s: refused as connected %s)', async (presetId, refusedAsConnected) => {
    const s = shop();
    const restore = serve(s);
    formFixture.measured = false;
    try {
      const store = new ApiStore();
      store.register({
        id: 'shop', name: 'Shop', base_url: `https://${HOST}/`, description: 'Shop',
        auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'], ...(presetId === undefined ? {} : { oauth: { preset_id: presetId } }) } as never,
        custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-10-15T00:00:00.000Z' },
      });
      const vault = {
        resolve: (n: string): string | null => (n === 'SHOP_TOKEN' ? TOKEN : null),
        resolveSecretRefs: (x: unknown): unknown => x,
        extractSecretNames: (): string[] => [],
        isEnvironmentSecret: (): boolean => false,
        listNames: (): string[] => ['SHOP_TOKEN'],
      };
      const engine = { getApiStore: () => store, getSecretStore: () => vault, getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(store) }), getAuditLog: () => null };
      const target = `https://${HOST}./products/0`;
      const stored = mintBulkContract(`${HOST}.`, [target]);
      const factory = await (WorkerLoop.prototype as unknown as {
        bulkClientFactory: (this: unknown, mode: 'write', ledger: BulkLedger) => Promise<(run: object) => ExternalClient | null>;
      }).bulkClientFactory.call({ engine }, 'write', ledger);
      const c = factory(storeApprovedRun('r', stored))!;
      const result = await c.write(target, 'PATCH', { price: '15' });
      if (refusedAsConnected) {
        expect(result).toEqual({ kind: 'not_granted' });
        expect(s.requests).toEqual([]);
      } else {
        expect(result).not.toEqual({ kind: 'not_granted' });
      }
    } finally {
      formFixture.measured = true;
      restore();
    }
  });
});

// PRD connection-attribution A7: the connection and grant whose credential each target's requests
// carried, per target, because a re-consent can land mid-run.
describe('the connection and grant of each bulk target (A7)', () => {
  type Row = { seq: number; read_connection_id: string | null; read_grant_id: string | null; write_connection_id: string | null; write_grant_id: string | null };
  const rowsOf = (runId: string): Row[] => engineDb.getDb().prepare(
    'SELECT seq, read_connection_id, read_grant_id, write_connection_id, write_grant_id FROM bulk_targets WHERE run_id = ? ORDER BY seq',
  ).all(runId) as Row[];
  const runOf = (runId: string): unknown => engineDb.getDb().prepare('SELECT first_connection_id AS connection_id, first_grant_id AS grant_id FROM bulk_runs WHERE id = ?').get(runId);
  const shopGrant = (grantId: string | null): AttachedConnection => ({ id: 'shop', grantId });

  it('records the grant each target was read and written under, and none it did not carry', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      // Target 0 under g1 throughout. Target 1 is read under g1, and its write goes out under g2: a
      // re-consent between its check and its write. Its read-back is under g2 again.
      let writing = false;
      const c = client({ connection: (u, method) => shopGrant(writing && u === url(1) && (method !== 'GET' || s.requests.some((r) => r.method === 'PATCH' && r.path === '/products/1')) ? 'g2' : 'g1') });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }], c);
      expect(rowsOf(runId).map((r) => [r.read_connection_id, r.read_grant_id, r.write_connection_id]), 'the preview reads each before-image under g1, nothing is written yet')
        .toEqual([['shop', 'g1', null], ['shop', 'g1', null]]);
      writing = true;
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(out.status).toBe('done');
      expect(rowsOf(runId)).toEqual([
        { seq: 0, read_connection_id: 'shop', read_grant_id: 'g1', write_connection_id: 'shop', write_grant_id: 'g1' },
        // Its check went out under g1 and its write under g2: the target holds data of both, so its
        // write grant is unknown rather than either one.
        { seq: 1, read_connection_id: 'shop', read_grant_id: 'g1', write_connection_id: 'shop', write_grant_id: null },
      ]);
      expect(runOf(runId), 'the run keeps its first grant as a summary').toEqual({ connection_id: 'shop', grant_id: 'g1' });
    } finally {
      restore();
    }
  });

  it('records the write of a target whose answer said it failed, and none for a target never sent to', async () => {
    const s = shop();
    s.landThenFail = new Set(['/products/0']);
    const restore = serve(s);
    try {
      const c = client({ connection: () => shopGrant('g1') });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(targetErrors(runId)).toEqual(['write_failed']);
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: 'g1' });
    } finally {
      restore();
    }
  });

  it('a re-consent between the write and its read-back leaves the write grant unknown: the stored after-image is the newer grant\'s', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      let writing = false;
      const c = client({ connection: (_u, method) => shopGrant(writing && method === 'GET' && s.requests.some((r) => r.method === 'PATCH') ? 'g2' : 'g1') });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      writing = true;
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: null });
    } finally {
      restore();
    }
  });

  it('a write the host refused after it left halts the run and still records whose credential it carried', async () => {
    const s = shop();
    s.special.set('PATCH /products/0', { status: 401 });
    const restore = serve(s);
    try {
      const c = client({ connection: () => shopGrant('g1') });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(out.status).toBe('halted');
      // The target is released, not recorded: only the mark made as the write left names it.
      const row = engineDb.getDb().prepare('SELECT write_sent, applied_at, error FROM bulk_targets WHERE run_id = ?').get(runId);
      expect(row).toEqual({ write_sent: 1, applied_at: null, error: null });
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: 'g1' });
    } finally {
      restore();
    }
  });

  it('a target found changed is a conflict, recorded with the connection its check was read under', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      let grant = 'g1';
      const c = client({ connection: () => shopGrant(grant) });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      s.items.get('/products/0')!['price'] = '13.00';
      grant = 'g2';
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      expect(targetErrors(runId)).toEqual(['conflict']);
      expect(rowsOf(runId)[0]).toMatchObject({ read_grant_id: 'g1', write_connection_id: 'shop', write_grant_id: 'g2' });
    } finally {
      restore();
    }
  });

  it('each target counts only its own requests: one wholly under the next grant names that grant', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      let writing = false;
      const c = client({ connection: (u) => shopGrant(writing && u === url(1) ? 'g2' : 'g1') });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }], c);
      writing = true;
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(rowsOf(runId).map((r) => r.write_grant_id)).toEqual(['g1', 'g2']);
    } finally {
      restore();
    }
  });

  it('records nothing for a request whose credential could not be attached', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], client({ connection: () => shopGrant('g1') }));
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(client({ attach: false })) });
      expect(out.status).toBe('halted');
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: null, write_grant_id: null });
    } finally {
      restore();
    }
  });

  it('counts only requests that were sent: one stopped by the rate limit after its attach carried nothing', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      let limited = true;
      const c = client({ connection: () => shopGrant(limited ? 'g-limited' : 'g1'), rateLimit: () => (limited ? 'spent' : null) });
      const track = c.track();
      expect((await c.get(url(0))).kind).toBe('rate_limited');
      expect(track(), 'attached but not sent').toBeNull();
      limited = false;
      expect((await c.get(url(0))).kind).toBe('ok');
      expect(track()).toEqual(shopGrant('g1'));
      expect(c.track()(), 'a new mark starts empty').toBeNull();
    } finally {
      restore();
    }
  });

  it('the ledger merges each side across stages: a grant once unknown is never named again, the run keeps its first', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }], client({ connection: () => shopGrant('g0') }));
      expect(runOf(runId), 'the preview recorded the run\'s first connection').toEqual({ connection_id: 'shop', grant_id: 'g0' });
      // A write leaving under g1 is recorded as it leaves, before the target is.
      ledger.markSent(runId, 0, shopGrant('g1'));
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: 'g1' });
      // The same grant again keeps it; a resume under g2 makes it unknown; g1 again does not bring it back.
      ledger.recordFailed(runId, 0, 'write_failed', shopGrant('g1'));
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: 'g1' });
      ledger.markSent(runId, 0, shopGrant('g2'));
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: null });
      ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, 0, 'written', Date.now(), null, shopGrant('g1'));
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: null });
      // Another connection's write keeps the first id, with an unknown grant.
      ledger.markSent(runId, 1, { id: 'other', grantId: 'g9' });
      ledger.markSent(runId, 1, shopGrant('g9'));
      expect(rowsOf(runId)[1]).toMatchObject({ write_connection_id: 'other', write_grant_id: null });
      // The run's summary stays the first one recorded.
      expect(runOf(runId)).toEqual({ connection_id: 'shop', grant_id: 'g0' });
      // A target recorded once is not recorded again: the second recordApplied changes nothing.
      ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, 1, 'written', Date.now(), null, shopGrant('g7'));
      ledger.recordApplied({ id: runId, kind: 'apply', sourceRunId: null }, 1, 'written', Date.now(), null, { id: 'late', grantId: 'g8' });
      expect(rowsOf(runId)[1]).toMatchObject({ write_connection_id: 'other', write_grant_id: null });
      // Neither side touches the other.
      expect(rowsOf(runId).map((r) => [r.read_connection_id, r.read_grant_id])).toEqual([['shop', 'g0'], ['shop', 'g0']]);
    } finally {
      restore();
    }
  });

  it('a read that makes the target invalid records no connection, and a read is recorded with its image only', async () => {
    const out = ledger.recordExternalPlan({
      createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets: planExternal([{ target: url(0), after: { price: '1' } }, { target: url(1), after: { price: '2' } }], HOST, detectSecretInContent),
      contract: mintBulkContract(HOST, [url(0), url(1)]),
    });
    if (!out.ok) throw new Error(out.reason);
    const runId = out.status.id;
    expect(ledger.resumePreview(runId).ok).toBe(true);
    expect(ledger.recordRead(runId, 0, { invalid: 'not_found' }, shopGrant('g1'))).toBe(true);
    expect(ledger.recordRead(runId, 1, { before: { price: '9' } }, shopGrant('g1'))).toBe(true);
    // A second read of a target already read stores nothing, so it records nothing either.
    expect(ledger.recordRead(runId, 1, { before: { price: '9' } }, shopGrant('g2'))).toBe(false);
    expect(rowsOf(runId).map((r) => [r.read_connection_id, r.read_grant_id])).toEqual([[null, null], ['shop', 'g1']]);
  });

  // Through a real worker tick: the worker's own client maps the attached profile to its id and
  // grant. An empty grant (a file-loaded profile) is none.
  it.each([['grant-shop', 'grant-shop'], ['', null]] as const)('the worker records the attached profile and its grant %j', async (held, recorded) => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], client({ connection: () => shopGrant('preview-grant') }), 'PUT');
      const apiStore = new ApiStore();
      apiStore.register({
        id: 'shop', name: 'Shop', base_url: `https://${HOST}/`, description: 'Shop',
        auth: { type: 'bearer', vault_keys: ['SHOP_TOKEN'] },
        custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-09-30T00:00:00.000Z' },
        oauth_grant: { grant_id: held },
      });
      expect(apiStore.get('shop')?.oauth_grant?.grant_id, 'the fixture holds the grant it was given').toBe(held);
      const triggers = new TriggerStore(engineDb);
      const recordTaskRun = vi.fn((id: string, result: string, status: 'success' | 'failed' | 'timeout') => {
        triggers.updateFields(id, { status: status === 'success' ? 'completed' : 'failed' });
        triggers.updateRunResult(id, { lastRunAt: new Date().toISOString(), lastRunResult: result, lastRunStatus: status, nextRunAt: null });
      });
      const engine = {
        getTaskManager: () => ({
          getDueTriggers: () => triggers.getDue(), getExpiredWaitingTriggers: () => [], endWait: () => false,
          claimLease: triggers.claimLease.bind(triggers), renewLease: triggers.renewLease.bind(triggers), releaseLease: triggers.releaseLease.bind(triggers),
          getTrigger: (id: string) => triggers.getById(id), recordTaskRun,
        }),
        getBulkLedger: () => ledger,
        getDataStore: () => null,
        getApiStore: () => apiStore,
        getSecretStore: () => ({ resolve: (k: string) => (k === 'SHOP_TOKEN' ? TOKEN : null) }),
        getToolContext: () => ({ ...createToolContext({}), vaultNameBindings: bindingsAsMigrated(apiStore) }),
        getAuditLog: () => null,
        getRunHistory: () => ({ updateTrigger: (id: string, p: Parameters<TriggerStore['updateFields']>[1]) => triggers.updateFields(id, p) }),
        getUserConfig: () => ({}),
        getEngineDb: () => null,
        getMandateEnds: () => null,
      } as unknown as Engine;
      const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: vi.fn() } as unknown as NotificationRouter, 60_000);
      await loop.tick();
      await vi.waitFor(() => expect(recordTaskRun).toHaveBeenCalled(), { timeout: 10_000 });
      expect(recordTaskRun.mock.calls[0]![2]).toBe('success');
      expect(rowsOf(runId)[0]).toMatchObject({ write_connection_id: 'shop', write_grant_id: recorded });
    } finally {
      restore();
    }
  });

  // A run in flight at the upgrade to v43: its earlier half recorded nothing, which is unknown.
  it('a write first sent before v43 recorded anything leaves the write grant unknown, whatever the retry carried', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }], client({ connection: () => shopGrant('g1') }));
      // Target 0 was sent to by the earlier image, which recorded no connection; target 1 never.
      engineDb.getDb().prepare('UPDATE bulk_targets SET write_sent = 1 WHERE run_id = ? AND seq = 0').run(runId);
      ledger.markSent(runId, 0, shopGrant('g2'));
      ledger.markSent(runId, 1, shopGrant('g2'));
      expect(rowsOf(runId).map((r) => [r.write_connection_id, r.write_grant_id])).toEqual([['shop', null], ['shop', 'g2']]);
    } finally {
      restore();
    }
  });

  it('an undo of a target read before v43 and written after it leaves the read grant unknown', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client({ connection: () => shopGrant('g2') });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }], c);
      // Target 0's preview ran on the earlier image: its read side was never recorded.
      engineDb.getDb().prepare('UPDATE bulk_targets SET read_connection_id = NULL, read_grant_id = NULL WHERE run_id = ? AND seq = 0').run(runId);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      // Newest first: target 1 (both sides g2), then target 0 (read unknown, write g2).
      expect(rowsOf(undo.status.id).map((r) => [r.read_connection_id, r.read_grant_id])).toEqual([['shop', 'g2'], ['shop', null]]);
    } finally {
      restore();
    }
  });

  it('an undo target is read under both sides of its source target, merged', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      let grant = 'g1';
      const c = client({ connection: () => shopGrant(grant) });
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }, { target: url(1), after: { price: '20' } }], c);
      // Target 0 is written under the grant it was read under; target 1, after a re-consent, under g2.
      const writer = externalWriter(c, { sleep: noSleep });
      const switching = { ...writer, write: async (key: string, after: Parameters<typeof writer.write>[1], onSend?: () => void) => {
        if (key === url(1)) grant = 'g2';
        return writer.write(key, after, onSend);
      } };
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: (run) => bulkWriterFor(run, null, () => switching) });
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      // The undo plans target 1 first (newest first): its before-image is what g2 wrote, its after
      // what g1 read, so its read grant is unknown. Target 0 holds g1 on both sides.
      expect(rowsOf(undo.status.id).map((r) => [r.read_connection_id, r.read_grant_id, r.write_connection_id])).toEqual([
        ['shop', null, null], ['shop', 'g1', null],
      ]);
    } finally {
      restore();
    }
  });
});


// A chat that plans a store change through a bulk run stays outside containment because the
// model sees nothing the store holds: the planning chat learns of a run only through bulk_status
// and the run's summary. This holds a run through every phase it can reach — planned, previewed,
// approved, halted by a host that refused a write with a text of its own — with a marker in a
// value the host holds, in a planned value and in the host's refusal.
describe('what the model sees of an external run', () => {
  it('bulk_status and the run summary name no stored value, no planned value and no host error text', async () => {
    const IN_HOST = 'ZXQ-HOST-VALUE';
    const IN_AFTER = 'ZXQ-PLANNED-VALUE';
    const IN_ERROR = 'ZXQ-HOST-ERROR';
    const s = shop();
    s.items.set('/products/1', { id: 1, title: `${IN_HOST} title`, price: '12.00', updated_at: 't0' });
    s.special.set('PATCH /products/2', { status: 422, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ errors: { title: [`${IN_ERROR} is not allowed`] } }) });
    const restore = serve(s);
    try {
      const agent = { toolContext: { bulkLedger: ledger } } as unknown as IAgent;
      const seen: string[] = [];
      const look = async (runId: string): Promise<void> => {
        seen.push(await bulkStatusTool.handler({ run_id: runId }, agent));
        seen.push(await bulkStatusTool.handler({}, agent));
      };
      const rows = [0, 1, 2].map((i) => ({ target: url(i), after: { title: `${IN_AFTER} ${String(i)}` } }));
      const targets = planExternal(rows, HOST, detectSecretInContent);
      const planned = ledger.recordExternalPlan({
        createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, contract: mintBulkContract(HOST, targets.map((t) => t.key), 'PATCH'),
      });
      if (!planned.ok) throw new Error(planned.reason);
      const runId = planned.status.id;
      await look(runId);
      expect(ledger.resumePreview(runId).ok).toBe(true);
      const c = client();
      expect((await runBulkPreview(runId, { ledger, clientFor: () => c, budget: new BulkHostBudget(10_000, 0), sleep: noSleep })).status).toBe('done');
      await look(runId);
      seedProbe('PATCH');
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
      await look(runId);
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      seen.push(out.summary);
      await look(runId);

      // Positive control: the markers are really there — in the ledger, and in what the host
      // answered — so their absence below is not the absence of anything to leak.
      const preview = JSON.stringify(ledger.getPreview(runId));
      expect(preview).toContain(IN_HOST);
      expect(preview).toContain(IN_AFTER);
      expect(s.requests.some((r) => r.method === 'PATCH' && r.path === '/products/2')).toBe(true);
      expect(ledger.getStatus(runId)!.failed).toBe(1);
      expect(seen.some((t) => t.includes('failed 1'))).toBe(true);

      for (const text of seen) {
        for (const mark of [IN_HOST, IN_AFTER, IN_ERROR]) expect(text, text.slice(0, 200)).not.toContain(mark);
      }
    } finally {
      restore();
    }
  });
});

describe('a send without a clear answer is not sent again', () => {
  // Five targets: under twenty, so the first failure halts the pass (`bulkFailureLimit` 0).
  const FIVE = [0, 1, 2, 3, 4];
  const rows = () => FIVE.map((i) => ({ target: url(i), after: { price: '15.00' } }));
  const patches = (s: Shop): string[] => s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path);
  const run = (runId: string, c: ExternalClient, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply') =>
    runBulkEffect(runId, effect, { ledger, trailFor: () => null, writerFor: writerFor(c) });
  const resume = (runId: string): void => {
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
  };
  const fiveShop = (): Shop => {
    const s = shop();
    s.items.set('/products/4', { id: 4, title: 'Item 4', price: '12.00', updated_at: 't0' });
    return s;
  };
  /** A run whose first write got a 502 and did not land, resumed once: target 0 stands unknown. */
  async function unknownFirst(s: Shop, c: ExternalClient): Promise<string> {
    s.special.set('PATCH /products/0', { status: 502 });
    const runId = await approvedRun(rows(), c);
    expect((await run(runId, c)).status).toBe('halted');
    // Unclear from the halt on, when the owner decides whether to resume: failed, and not
    // among the targets the resume sends to.
    expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.failureRate, failed: 1, sentUnknown: 1 });
    // The halt names it as this pass's unclear send, and none as a target that failed.
    expect(ledger.getStatus(runId)).toMatchObject({ passUnclear: 1, heads: { failed: 0, unclear: 1 } });
    s.special.delete('PATCH /products/0');
    resume(runId);
    return runId;
  }

  it('a 5xx after the send: the resume does not send it again, writes the rest and does not halt on it', async () => {
    const s = fiveShop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await unknownFirst(s, c);
      const second = await run(runId, c);
      expect(second.status).toBe('done');
      expect(second.summary).toContain('1 unclear: sent without a clear answer, not sent again.');
      expect(patches(s)).toEqual(['/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 4, failed: 0, failedOnce: 1, sentUnknown: 1, passUnclear: 0 });
      expect(targetErrors(runId)).toEqual(['sent_unknown']);
      // The model reads it too, so it does not plan the run as if that target were open.
      const agent = { toolContext: { bulkLedger: ledger } } as unknown as IAgent;
      expect(await bulkStatusTool.handler({ run_id: runId }, agent)).toContain('Unclear: 1 target got a send without a clear answer;');
    } finally {
      restore();
    }
  });

  it('a write that landed although it got a 5xx is found written on the resume, and not sent again', async () => {
    const s = fiveShop();
    s.landThenFail = new Set(['/products/0']);
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect((await run(runId, c)).status).toBe('halted');
      s.landThenFail.clear();
      resume(runId);
      expect((await run(runId, c)).status).toBe('done');
      expect(patches(s)).toEqual(['/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 5, sentUnknown: 0 });
    } finally {
      restore();
    }
  });

  it('a broken connection after the send is not sent again, whatever the host would answer now', async () => {
    const s = fiveShop();
    s.dropAfter = new Set(['PATCH /products/0']);
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect((await run(runId, c)).status).toBe('halted');
      s.dropAfter.clear();
      s.special.set('PATCH /products/0', { status: 422 });
      resume(runId);
      expect((await run(runId, c)).status).toBe('done');
      expect(patches(s)).toEqual(['/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(ledger.getStatus(runId)!.sentUnknown).toBe(1);
    } finally {
      restore();
    }
  });

  it('a 408 to a write is not a refusal: the resume does not send it again, while a 404 is', async () => {
    for (const status of [408, 404]) {
      const s = fiveShop();
      s.special.set('PATCH /products/0', { status });
      const restore = serve(s);
      try {
        const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
        const runId = await approvedRun(rows(), c);
        expect((await run(runId, c)).status).toBe('halted');
        s.special.delete('PATCH /products/0');
        resume(runId);
        expect((await run(runId, c)).status).toBe('done');
        expect(patches(s).filter((p) => p === '/products/0').length, String(status)).toBe(status === 408 ? 1 : 2);
      } finally {
        restore();
      }
    }
  });

  it('a 429 that is retried and then breaks off leaves the target unknown', async () => {
    const s = fiveShop();
    s.sequence = new Map([['PATCH /products/0', [429, 0]]]);
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect((await run(runId, c)).status).toBe('halted');
      resume(runId);
      expect((await run(runId, c)).status).toBe('done');
      expect(patches(s)).toEqual(['/products/0', '/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(ledger.getStatus(runId)!.sentUnknown).toBe(1);
    } finally {
      restore();
    }
  });

  it('a 429 that is retried and then refused is sent again on the resume: each refusal clears its own send', async () => {
    const s = fiveShop();
    s.sequence = new Map([['PATCH /products/0', [429, 422]]]);
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect((await run(runId, c)).status).toBe('halted');
      resume(runId);
      expect((await run(runId, c)).status).toBe('done');
      expect(patches(s)).toEqual(['/products/0', '/products/0', '/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 5, sentUnknown: 0 });
    } finally {
      restore();
    }
  });

  it('a send refused with 401 halts, and the resume sends it again', async () => {
    const s = fiveShop();
    s.special.set('PATCH /products/0', { status: 401 });
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect((await run(runId, c)).status).toBe('halted');
      expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.unauthorized, sentUnknown: 0 });
      s.special.delete('PATCH /products/0');
      resume(runId);
      expect((await run(runId, c)).status).toBe('done');
      expect(patches(s)).toEqual(['/products/0', '/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 5, sentUnknown: 0 });
    } finally {
      restore();
    }
  });

  it('a send a dead loop marked and never answered is not sent again', async () => {
    const s = fiveShop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      // What a loop that died while its requests were out leaves behind: the sends, no answer.
      // Three in a row, which as failures would halt the pass.
      for (const seq of [0, 1, 2]) ledger.markSent(runId, seq);
      expect((await run(runId, c)).status).toBe('done');
      expect(patches(s)).toEqual(['/products/3', '/products/4']);
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 2, sentUnknown: 3 });
    } finally {
      restore();
    }
  });

  it('a target a loop holds is not counted unclear while its send is out, and is once the claim is given back', async () => {
    const s = fiveShop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect(ledger.claimTarget(runId, 0)).toBe(true);
      ledger.markSent(runId, 0);
      expect(ledger.getStatus(runId)!.sentUnknown).toBe(0);
      ledger.releaseClaim(runId, 0);
      expect(ledger.getStatus(runId)!.sentUnknown).toBe(1);
    } finally {
      restore();
    }
  });

  describe('counted unclear on every way a pass stops', () => {
    const SIXTY = Array.from({ length: 60 }, (_, i) => i);
    const sixtyShop = (): Shop => {
      const s = shop();
      for (let i = 4; i < 60; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
      return s;
    };
    const sixty = async (s: Shop, c: ExternalClient): Promise<string> =>
      approvedRun(SIXTY.map((i) => ({ target: url(i), after: { price: '15.00' } })), c);

    it('three in a row', async () => {
      const s = sixtyShop();
      for (const i of [0, 1, 2]) s.special.set(`PATCH /products/${String(i)}`, { status: 502 });
      const restore = serve(s);
      try {
        const c = client({ contract: mintBulkContract(HOST, SIXTY.map(url)) });
        const runId = await sixty(s, c);
        expect((await run(runId, c)).status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.consecutiveFailures, sentUnknown: 3 });
      } finally {
        restore();
      }
    });

    it('the time budget', async () => {
      const s = sixtyShop();
      s.special.set('PATCH /products/0', { status: 502 });
      const restore = serve(s);
      try {
        const c = client({ contract: mintBulkContract(HOST, SIXTY.map(url)) });
        const runId = await sixty(s, c);
        // The clock runs out once the first write went out.
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null, writerFor: writerFor(c), now: () => (patches(s).length > 0 ? 1e13 : 0),
        });
        expect(out.status).toBe('halted');
        expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.timeBudget, sentUnknown: 1 });
      } finally {
        restore();
      }
    });

    it("the owner's stop", async () => {
      const s = sixtyShop();
      s.special.set('PATCH /products/0', { status: 502 });
      const restore = serve(s);
      try {
        const c = client({ contract: mintBulkContract(HOST, SIXTY.map(url)) });
        const runId = await sixty(s, c);
        // The stop is read between targets: it takes effect once the first write went out.
        const out = await runBulkEffect(runId, 'bulk_apply', {
          ledger, trailFor: () => null,
          writerFor: (r) => {
            const w = writerFor(c)(r)!;
            // The owner stops the run once the first write went out, whatever came back.
            return { ...w, read: w.read.bind(w), write: async (...args: Parameters<TargetWriter['write']>) => { try { return await w.write(...args); } finally { ledger.requestStop(runId); } } };
          },
        });
        expect(out.status).not.toBe('done');
        expect(patches(s)).toEqual(['/products/0']);
        expect(ledger.getStatus(runId)!.sentUnknown).toBe(1);
      } finally {
        restore();
      }
    });
  });

  it('a target another loop wrote is not counted unclear, whatever a loop that lost its claim recorded on it', async () => {
    const s = fiveShop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await unknownFirst(s, c);
      expect((await run(runId, c)).status).toBe('done');
      expect(ledger.getStatus(runId)!.sentUnknown).toBe(1);
      // The loop that took the target over writes it after the first recorded it unclear.
      const forApply = ledger.getRunForApply(runId)!;
      ledger.recordApplied(forApply, 0, 'written');
      expect(ledger.getStatus(runId)).toMatchObject({ applied: 5, sentUnknown: 0 });
    } finally {
      restore();
    }
  });

  it('an unclear target takes nothing from the failure limit of the pass', async () => {
    const s = shop();
    for (let i = 4; i < 40; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    s.special.set('PATCH /products/2', { status: 422 });
    const restore = serve(s);
    try {
      const keys = Array.from({ length: 40 }, (_, i) => url(i));
      const c = client({ contract: mintBulkContract(HOST, keys) });
      const runId = await approvedRun(keys.map((target) => ({ target, after: { price: '15.00' } })), c);
      // Forty targets may fail twice in a pass. Two unclear ones and one refusal stay under it.
      ledger.markSent(runId, 0);
      ledger.markSent(runId, 1);
      expect((await run(runId, c)).status).toBe('done');
      expect(ledger.getStatus(runId)).toMatchObject({ failureLimit: 2, applied: 37, failed: 1, sentUnknown: 2 });
    } finally {
      restore();
    }
  });

  it('after a later resume the target counts as written once the change shows, and as a conflict once something else does', async () => {
    for (const later of ['15.00', '13.00'] as const) {
      const s = fiveShop();
      const restore = serve(s);
      try {
        const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
        const runId = await unknownFirst(s, c);
        // The second pass halts on a refusal of its own, with target 0 still unknown.
        s.special.set('PATCH /products/2', { status: 422 });
        expect((await run(runId, c)).status).toBe('halted');
        expect(ledger.getStatus(runId)!.sentUnknown).toBe(1);
        s.special.delete('PATCH /products/2');
        s.items.get('/products/0')!['price'] = later;
        resume(runId);
        expect((await run(runId, c)).status).toBe('done');
        expect(patches(s).filter((p) => p === '/products/0')).toEqual(['/products/0']);
        expect(ledger.getStatus(runId)).toMatchObject(later === '15.00'
          ? { applied: 5, sentUnknown: 0, conflicts: 0 }
          : { applied: 4, sentUnknown: 0, conflicts: 1 });
      } finally {
        restore();
      }
    }
  });

  it('an undo whose send gets no clear answer is not sent again on its resume', async () => {
    const s = fiveShop();
    const restore = serve(s);
    try {
      const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
      const runId = await approvedRun(rows(), c);
      expect((await run(runId, c)).status).toBe('done');
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      s.requests.length = 0;
      s.special.set('PATCH /products/0', { status: 502 });
      expect((await run(undo.status.id, c, 'bulk_undo')).status).toBe('halted');
      s.special.delete('PATCH /products/0');
      resume(undo.status.id);
      expect((await run(undo.status.id, c, 'bulk_undo')).status).toBe('done');
      // An undo writes newest first; each target once.
      expect([...patches(s)].sort()).toEqual(['/products/0', '/products/1', '/products/2', '/products/3', '/products/4']);
      expect(ledger.getStatus(undo.status.id)!.sentUnknown).toBe(1);
    } finally {
      restore();
    }
  });

  it('an undo leaves an unknown write not landed yet unclear, and takes back one that landed', async () => {
    for (const landed of [false, true]) {
      const s = fiveShop();
      const restore = serve(s);
      try {
        const c = client({ contract: mintBulkContract(HOST, FIVE.map(url)) });
        const runId = await unknownFirst(s, c);
        expect((await run(runId, c)).status).toBe('done');
        if (landed) s.items.get('/products/0')!['price'] = '15.00';
        const undo = ledger.planUndo(runId);
        if (!undo.ok) throw new Error(undo.reason);
        expect(undo.status.total).toBe(5);
        expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
        s.requests.length = 0;
        expect((await run(undo.status.id, c, 'bulk_undo')).status).toBe('done');
        expect(patches(s).includes('/products/0')).toBe(landed);
        expect(s.items.get('/products/0')!['price']).toBe('12.00');
        // Landed: taken back, so the run no longer counts it unclear, and counts it undone although
        // it was never recorded as applied: an external undo sent to it. Not landed yet: the undo
        // found it as before, but the send may still land, so it stays unclear and not undone.
        expect(ledger.getStatus(runId)).toMatchObject(landed
          ? { sentUnknown: 0, undone: 5, phase: 'undone' }
          : { sentUnknown: 1, undone: 4, phase: 'done' });
      } finally {
        restore();
      }
    }
  });
});

describe('the head counts of an external run', () => {
  const none = { deselected: 0, invalid: 0, noNewValue: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 0 };

  it('a send without an answer is counted once, as unclear, before and after a resume', async () => {
    const s = shop();
    s.dropAfter = new Set(['PATCH /products/0']);
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([0, 1, 2].map((i) => ({ target: url(i), after: { price: '15' } })), c);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('halted');
      const halted = ledger.getStatus(runId)!;
      // Before the resume the target is both failed and unclear in the counts beside the heads.
      expect([halted.failed, halted.sentUnknown]).toEqual([1, 1]);
      expect(halted.heads).toEqual({ ...none, unclear: 1, open: 2 });

      s.dropAfter = new Set();
      expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) });
      const resumed = ledger.getStatus(runId)!;
      expect(resumed.heads).toEqual({ ...none, unclear: 1, written: 2 });
      expect(Object.values(resumed.heads).reduce((a, b) => a + b, 0)).toBe(resumed.total);
    } finally {
      restore();
    }
  });
});

describe('a live loop past the claim bound, on its heartbeat', () => {
  /** A client over `c` that counts the writes it lets through. */
  const counting = (c: ExternalClient): ExternalClient & { writes: number } => {
    const out = {
      writes: 0,
      get sent() { return c.sent; },
      track: () => c.track(),
      get: (u: string, sig?: AbortSignal) => c.get(u, sig),
      async write(...args: Parameters<ExternalClient['write']>) { out.writes++; return c.write(...args); },
    };
    return out;
  };

  it('counts a send still waiting for its answer past the bound as open, not unclear, and no second loop sends it', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      let at = Date.now();
      const late = at + 2 * BULK_CLAIM_STALE_MS;
      const b = counting(c);
      let heads: unknown = null;
      let bStatus = '';
      const a: ExternalClient = {
        get sent() { return c.sent; },
        track: () => c.track(),
        get: (u, sig) => c.get(u, sig),
        async write(u, m, body, sig, onSend, onRefused) {
          // The request has left; its answer takes past twice the bound, and the heartbeat beats meanwhile.
          onSend?.();
          at = late;
          await sleep(40);
          heads = ledger.getStatus(runId, late + 1_000)!.heads;
          bStatus = (await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(b), now: () => late + 1_000 })).status;
          return c.write(u, m, body, sig, undefined, onRefused);
        },
      };
      const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(a), now: () => at, claimHeartbeatMs: 5 });
      expect(out.status).toBe('done');
      expect(heads).toMatchObject({ unclear: 0, open: 1 });
      expect(bStatus).toBe('pending');
      expect(b.writes).toBe(0);
      expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
    } finally {
      restore();
    }
  });

  it('keeps the target through a 429 whose Retry-After wait, with the send before it, runs past the bound: no second loop takes it, and the write lands once', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      s.special.set('PATCH /products/0', { status: 429, headers: { 'retry-after': '60' } });
      let at = Date.now();
      const late = at + 2 * BULK_CLAIM_STALE_MS;
      const b = counting(c);
      const slept: number[] = [];
      let bStatus = '';
      const waitOut = async (ms: number): Promise<void> => {
        slept.push(ms);
        s.special.delete('PATCH /products/0');
        // The wait, with what came before it, runs past twice the bound; the heartbeat beats meanwhile.
        at = late;
        await sleep(40);
        bStatus = (await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(b), now: () => late + 1_000 })).status;
      };
      const out = await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null, now: () => at, claimHeartbeatMs: 5,
        writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(c, { sleep: waitOut })),
      });
      expect(out.status).toBe('done');
      expect(slept).toEqual([60_000]);
      expect(bStatus).toBe('pending');
      expect(b.writes).toBe(0);
      expect(s.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
    } finally {
      restore();
    }
  });
});

describe('a refusal of a request that never left takes back no send', () => {
  /** Loop A's client: the first write goes to the store and gets a 429; the retry, after the
   *  wait, is refused before it leaves (as a blocked address is), so no send of A's is marked. */
  const blockedRetry = (c: ExternalClient): ExternalClient => {
    let calls = 0;
    return {
      get sent() { return c.sent; },
      track: () => c.track(),
      get: (u, sig) => c.get(u, sig),
      async write(u, m, body, sig, onSend, onRefused) {
        calls++;
        if (calls === 1) return c.write(u, m, body, sig, onSend, onRefused);
        onRefused?.();
        return { kind: 'blocked' };
      },
    };
  };
  const row = (runId: string) => engineDb.getDb().prepare('SELECT unknown_sends AS unknown, found_unsent AS found, applied_at AS applied FROM bulk_targets WHERE run_id = ? AND seq = 0')
    .get(runId) as { unknown: number; found: number; applied: string | null };

  it('keeps another loop\'s written send counted, and the target written', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15' } }], c);
      s.special.set('PATCH /products/0', { status: 429, headers: { 'retry-after': '1' } });
      let at = Date.now();
      const late = at + 2 * BULK_CLAIM_STALE_MS;
      const waitOut = async (): Promise<void> => {
        s.special.delete('PATCH /products/0');
        // A stands still past the bound; loop B takes the target and writes it.
        at = late;
        expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c), now: () => late + 1_000 })).status).toBe('done');
      };
      await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null, now: () => at,
        writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(blockedRetry(c), { sleep: waitOut })),
      });
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
      // B's send landed and stays counted; A's refused retry never left and books nothing.
      expect(row(runId)).toMatchObject({ unknown: 1, found: 0 });
      expect(ledger.getStatus(runId, late + 1_000)!.heads).toMatchObject({ written: 1, unchanged: 0 });
      expect(ledger.countUndoable(runId)).toBe(1);
    } finally {
      restore();
    }
  });

  it('keeps another loop\'s unclear send counted, so a find on the resume still counts the target written', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }], c);
      s.special.set('PATCH /products/0', { status: 429, headers: { 'retry-after': '1' } });
      let at = Date.now();
      const late = at + 2 * BULK_CLAIM_STALE_MS;
      const waitOut = async (): Promise<void> => {
        s.special.delete('PATCH /products/0');
        // B's write lands, and the store answers it with a 502: B cannot tell it landed.
        s.landThenFail = new Set(['/products/0']);
        at = late;
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c), now: () => late + 1_000 });
        s.landThenFail = undefined;
      };
      await runBulkEffect(runId, 'bulk_apply', {
        ledger, trailFor: () => null, now: () => at,
        writerFor: (run) => bulkWriterFor(run, null, () => externalWriter(blockedRetry(c), { sleep: waitOut })),
      });
      expect(s.items.get('/products/0')!['price']).toBe('15.00');
      expect(row(runId)).toMatchObject({ unknown: 1, applied: null });
      // A resume finds the target as planned. B's send may be what set it, so the find is not
      // one the run changed nothing at: the target stays written, and its undo takes it back.
      expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)!, now: late + 2_000 }).ok).toBe(true);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c), now: () => late + 2_000 });
      expect(row(runId)).toMatchObject({ unknown: 1, found: 0 });
      expect(row(runId).applied).not.toBeNull();
      expect(ledger.getStatus(runId, late + 2_000)!.heads).toMatchObject({ written: 1, unchanged: 0 });
      expect(ledger.countUndoable(runId)).toBe(1);
    } finally {
      restore();
    }
  });
});

// An undo's `delete` comes only from a target its source created, and only a local run creates:
// an external target is read before it can be approved, and a read finds it or refuses it, never
// as absent. So every entry an undo removes is one a local run confirmed it wrote, and the undo's
// `changes.delete` counts only those. These tests hold the chain together for the URL form (the
// read and the undo) and for a judged run's read; every form records its reads through
// `recordRead`, whose type takes no absent image.
describe('an external run never creates', () => {
  it('refuses a target the host does not have at its read, rather than planning a create', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await previewedRun([{ target: url(0), after: { price: '15.00' } }, { target: url('x'), after: { price: '20.00' } }]);
      const rows = engineDb.getDb().prepare('SELECT seq, change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId) as { seq: number; change: string; error: string | null }[];
      expect(rows).toEqual([{ seq: 0, change: 'update', error: null }, { seq: 1, change: 'invalid', error: 'not_found' }]);
      expect(ledger.getStatus(runId)!.changes.create).toBe(0);
    } finally {
      restore();
    }
  });

  it('gives an undo with no entry to remove, also where a send got no clear answer', async () => {
    const s = shop();
    s.dropAfter = new Set(['PATCH /products/1']);
    const restore = serve(s);
    try {
      const runId = await approvedRun([{ target: url(0), after: { price: '15.00' } }, { target: url(1), after: { price: '20.00' } }]);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: contractWriter });
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ? AND phase = 'writing'`).run(runId);
      // The undo takes back the written target and the open one: the case is not empty.
      expect(ledger.countUndoableParts(runId)).toEqual({ written: 1, open: 1 });
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(undo.status.total).toBe(2);
      expect(undo.status.changes.delete).toBe(0);
      const changes = engineDb.getDb().prepare('SELECT change FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(undo.status.id) as { change: string }[];
      expect(changes.map((c) => c.change)).toEqual(['update', 'update']);
    } finally {
      restore();
    }
  });

  // A judged run reads its targets with the rule's template as the after-state; the read decides
  // the same way. The list and Shopify forms have their own tests beside their readers
  // (bulk-list-read.test.ts, bulk-shopify.test.ts).
  it('refuses a target the host does not have at a judged run\'s read, rather than planning a create', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const rule = normalizeJudgeRule({ rule: 'Set the price.', schema: { price: { type: 'string', maxLength: 10 } } });
      const targets = planExternal([url(0), url('x')].map((target) => ({ target, after: judgeTemplate(rule) })), HOST, detectSecretInContent);
      const out = ledger.recordExternalPlan({
        createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, judge: rule,
        contract: mintBulkContract(HOST, targets.filter((t) => !('invalid' in t)).map((t) => t.key)),
      });
      if (!out.ok) throw new Error(out.reason);
      const runId = out.status.id;
      expect(ledger.resumePreview(runId, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(runId)!.hash, costCapUsd: 1 }).ok).toBe(true);
      const read = await runBulkPreview(runId, { ledger, clientFor: () => client(), budget: new BulkHostBudget(10_000, 0), sleep: noSleep });
      expect(read.status).toBe('done');
      // Both targets were asked for at the host: the refusal is the read's answer, not the plan's.
      expect(s.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /products/0', 'GET /products/x']);
      const rows = engineDb.getDb().prepare('SELECT seq, change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId) as { seq: number; change: string; error: string | null }[];
      expect(rows).toEqual([{ seq: 0, change: 'update', error: null }, { seq: 1, change: 'invalid', error: 'not_found' }]);
      expect(ledger.getStatus(runId)!.changes.create).toBe(0);
    } finally {
      restore();
    }
  });
});

describe('the first judged run on a host and form', () => {
  /** A judged run over `n` products of the shop, read and judged (by hand, without a model call),
   *  standing previewed. With `host`, a run planned for that host instead. */
  async function judgedRun(n: number, s: Shop, opts: { kind?: string; reversed?: boolean } = {}): Promise<string> {
    const kind = opts.kind ?? 'products';
    for (let i = 0; i < n; i++) s.items.set(`/${kind}/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    const at = (i: number): string => `https://${HOST}/${kind}/${String(i)}`;
    const keys = Array.from({ length: n }, (_, i) => at(i));
    if (opts.reversed === true) keys.reverse();
    const rule = normalizeJudgeRule({ rule: 'Set the price.', schema: { price: { type: 'string', maxLength: 10 } } });
    const targets = planExternal(keys.map((target) => ({ target, after: judgeTemplate(rule) })), HOST, detectSecretInContent);
    const contract = mintBulkContract(HOST, keys);
    const out = ledger.recordExternalPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, judge: rule, contract });
    if (!out.ok) throw new Error(out.reason);
    const runId = out.status.id;
    if (!ledger.resumePreview(runId, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(runId)!.hash, costCapUsd: 1 }).ok) throw new Error('not started');
    const read = await runBulkPreview(runId, { ledger, clientFor: () => client({ contract }), budget: new BulkHostBudget(10_000, 0), sleep: noSleep });
    if (read.status !== 'done') throw new Error(`read ${read.status}`);
    for (let seq = 0; seq < n; seq++) {
      if (!ledger.claimJudge(runId, seq, 't', Date.now(), 60_000)) throw new Error(`claim ${String(seq)}`);
      if (!ledger.recordJudgement(runId, seq, 't', { after: { price: '15.00' } })) throw new Error(`judge ${String(seq)}`);
    }
    if (!ledger.finishJudge(runId)) throw new Error('not previewed');
    seedProbe('PATCH', `/${kind}/`);
    return runId;
  }
  const allSeqs = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
  const approve = (runId: string, maxTargets?: number) => ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, marked: [], ...(maxTargets === undefined ? {} : { maxTargets }) });
  /** A later judged run is approved once its page showed its sample; these runs mark nothing. */
  const seeSample = (runId: string): void => { expect(ledger.markSeen(runId, ledger.sampleOf(runId, []).seqs).ok).toBe(true); };

  let restore: () => void;
  let s: Shop;
  beforeEach(() => { s = shop(); restore = serve(s); });
  afterEach(() => { restore(); });

  it('lets a judged run with no earlier one write to 50 targets, and refuses 51', async () => {
    expect(FIRST_JUDGED_RUN_MAX).toBe(50);
    const runId = await judgedRun(51, s);
    expect(ledger.firstRunCapped(runId)).toBe(true);
    expect(approve(runId)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    expect(approve(runId, 51)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    const fifty = approve(runId, 50);
    expect(fifty.ok).toBe(true);
    expect(engineDb.getDb().prepare('SELECT max_targets, first_approved_max FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ max_targets: 50, first_approved_max: 50 });
  });

  it('lets a later judged run go past 50 once the owner confirmed an earlier one of at most 50, every row on screen', async () => {
    const first = await judgedRun(50, s);
    // Exactly the first run's size is not held.
    expect(ledger.firstRunCapped(first)).toBe(false);
    expect(ledger.markSeen(first, allSeqs(50))).toEqual({ ok: true, marked: 50 });
    expect(ledger.seenOf(first)).toEqual({ seen: 50, judged: 50, confirmed: false });
    expect(approve(first).ok).toBe(true);
    const second = await judgedRun(60, s);
    // Every row on screen is not enough: the owner has not confirmed having looked through them.
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    expect(ledger.confirmSeen(first)).toEqual({ ok: true });
    expect(ledger.seenOf(first)).toEqual({ seen: 50, judged: 50, confirmed: true });
    seeSample(second);
    expect(approve(second).ok).toBe(true);
  });

  it('takes the owner\'s confirmation only once every row of the run came on screen, in a phase that reports them', async () => {
    const runId = await judgedRun(3, s);
    expect(ledger.markSeen(runId, [0, 1])).toEqual({ ok: true, marked: 2 });
    expect(ledger.confirmSeen(runId)).toEqual({ ok: false, reason: 'not_all_seen' });
    expect(ledger.seenOf(runId).confirmed).toBe(false);
    expect(ledger.markSeen(runId, [2])).toEqual({ ok: true, marked: 1 });
    expect(ledger.confirmSeen(runId, 1000)).toEqual({ ok: true });
    // Once: a second confirmation keeps the first time.
    expect(ledger.confirmSeen(runId, 2000)).toEqual({ ok: true });
    expect(engineDb.getDb().prepare('SELECT seen_confirmed_at FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ seen_confirmed_at: 1000 });
    expect(ledger.confirmSeen('no-such-run')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('does not take the owner\'s confirmation of a run that ended, though approved within the first run\'s size', async () => {
    const runId = await judgedRun(3, s);
    expect(ledger.markSeen(runId, [0, 1, 2]).ok).toBe(true);
    expect(approve(runId, 3).ok).toBe(true);
    // While it writes, it is asked.
    expect(ledger.seenConfirmable(runId)).toBe(true);
    for (const phase of ['done', 'aborted', 'undone'] as const) {
      engineDb.getDb().prepare('UPDATE bulk_runs SET phase = ? WHERE id = ?').run(phase, runId);
      expect(ledger.seenConfirmable(runId), phase).toBe(false);
      expect(ledger.confirmSeen(runId), phase).toEqual({ ok: false, reason: 'wrong_phase' });
    }
    expect(engineDb.getDb().prepare('SELECT seen_confirmed_at FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ seen_confirmed_at: null });
  });

  it('does not take the owner\'s confirmation of a run that cannot count', async () => {
    const runId = await judgedRun(3, s);
    expect(ledger.markSeen(runId, [0, 1, 2]).ok).toBe(true);
    // Not yet approved: it can count.
    expect(ledger.seenConfirmable(runId)).toBe(true);
    // Ended without an approval.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(runId);
    expect(ledger.seenConfirmable(runId)).toBe(false);
    expect(ledger.confirmSeen(runId)).toEqual({ ok: false, reason: 'wrong_phase' });
    // Approved wide, or before the rule: never a first run, in any phase.
    for (const max of [51, -1]) {
      for (const phase of ['approved', 'writing', 'done'] as const) {
        engineDb.getDb().prepare('UPDATE bulk_runs SET phase = ?, approved_at = \'2026-12-01T00:00:00.000Z\', first_approved_max = ? WHERE id = ?').run(phase, max, runId);
        expect(ledger.seenConfirmable(runId), `${String(max)} ${phase}`).toBe(false);
        expect(ledger.confirmSeen(runId), `${String(max)} ${phase}`).toEqual({ ok: false, reason: 'wrong_phase' });
      }
    }
    expect(engineDb.getDb().prepare('SELECT seen_confirmed_at FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ seen_confirmed_at: null });
  });

  it('does not take the owner\'s confirmation for a run without a verdict', async () => {
    // No verdict at all (set by hand): nothing to have looked through.
    const none = await judgedRun(3, s);
    engineDb.getDb().prepare('UPDATE bulk_targets SET judged_at = NULL WHERE run_id = ?').run(none);
    expect(ledger.confirmSeen(none)).toEqual({ ok: false, reason: 'not_all_seen' });
  });

  it('does not count an earlier run whose rows were not all on screen, though confirmed', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(49))).toEqual({ ok: true, marked: 49 });
    expect(approve(first).ok).toBe(true);
    // Confirmed by hand, as no page offers it: only the missing row holds the next run.
    engineDb.getDb().prepare('UPDATE bulk_runs SET seen_confirmed_at = 1 WHERE id = ?').run(first);
    const second = await judgedRun(60, s);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('does not count an earlier run first approved for more than 50', async () => {
    const first = await judgedRun(51, s);
    expect(ledger.markSeen(first, allSeqs(51)).ok).toBe(true);
    // Approved wide under an older rule: set by hand, as no approve gets there now.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', approved_at = '2026-12-01T00:00:00.000Z', max_targets = 51, first_approved_max = 51 WHERE id = ?`).run(first);
    const second = await judgedRun(60, s);
    expect(approve(second).ok).toBe(false);
  });

  it('does not count an earlier run on another kind of resource', async () => {
    const first = await judgedRun(50, s, { kind: 'variants' });
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    const second = await judgedRun(60, s);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('does not count an earlier run on another host', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET target_system = 'http:other.example.com' WHERE id = ?`).run(first);
    const second = await judgedRun(60, s);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('lets a run approved for 50 be resumed wider once every row came on screen and the owner confirmed it, and not otherwise', async () => {
    const runId = await judgedRun(60, s);
    expect(ledger.markSeen(runId, allSeqs(59)).ok).toBe(true);
    expect(approve(runId, 50).ok).toBe(true);
    const checksum = ledger.computeChecksum(runId)!;
    expect(ledger.resume(runId, { checksum, maxTargets: 51 })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    expect(ledger.markSeen(runId, [59])).toEqual({ ok: true, marked: 1 });
    expect(ledger.resume(runId, { checksum, maxTargets: 60 })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    expect(ledger.confirmSeen(runId).ok).toBe(true);
    expect(ledger.resume(runId, { checksum, maxTargets: 60 }).ok).toBe(true);
    // The widened run keeps the cap it was first approved with, so it still counts for the next one.
    expect(engineDb.getDb().prepare('SELECT max_targets, first_approved_max FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ max_targets: 60, first_approved_max: 50 });
  });

  it('refuses the resume of a judged run approved wide before the rule, also when the cap stays', async () => {
    const runId = await judgedRun(51, s);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'approved', approved_at = '2026-12-01T00:00:00.000Z', approval_checksum = ?, max_targets = 51 WHERE id = ?`)
      .run(ledger.computeChecksum(runId), runId);
    expect(ledger.resume(runId, { checksum: ledger.computeChecksum(runId)! })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('does not hold a run without a judge', async () => {
    const keys = Array.from({ length: 60 }, (_, i) => `https://${HOST}/products/${String(i)}`);
    for (let i = 0; i < 60; i++) s.items.set(`/products/${String(i)}`, { id: i, title: `Item ${String(i)}`, price: '12.00', updated_at: 't0' });
    const runId = await previewedRun(keys.map((target) => ({ target, after: { price: '15' } })), client({ contract: mintBulkContract(HOST, keys) }));
    seedProbe('PATCH');
    expect(approve(runId).ok).toBe(true);
  });

  /** A run as the migration leaves one approved before the rule: marked -1. */
  const approvedBeforeRule = (runId: string): void => {
    engineDb.getDb().prepare('UPDATE bulk_runs SET first_approved_max = -1 WHERE id = ?').run(runId);
  };

  it('lets a run approved before the rule write on past 50, and holds a new run on its host and form', async () => {
    const old = await judgedRun(60, s);
    expect(approve(old, 1).ok).toBe(true);
    approvedBeforeRule(old);
    // Its page holds nothing and does not say it counts.
    expect(ledger.firstRunCapped(old)).toBe(false);
    expect(ledger.seenCapped(old)).toBe(false);
    expect(ledger.firstRunCounts(old)).toBe(false);
    expect(ledger.resume(old, { checksum: ledger.computeChecksum(old)!, maxTargets: 60 }).ok).toBe(true);
    // Every verdict of it seen: still no earlier run for a new one.
    engineDb.getDb().prepare('UPDATE bulk_targets SET seen_at = 1 WHERE run_id = ?').run(old);
    const fresh = await judgedRun(60, s);
    expect(approve(fresh)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('holds a run approved for its probe before the rule when it writes on past 50', async () => {
    const probe = await judgedRun(60, s);
    expect(approve(probe, 1).ok).toBe(true);
    // As the migration leaves a run approved within 50: empty.
    engineDb.getDb().prepare('UPDATE bulk_runs SET first_approved_max = NULL WHERE id = ?').run(probe);
    expect(ledger.firstRunCounts(probe)).toBe(false);
    expect(ledger.resume(probe, { checksum: ledger.computeChecksum(probe)!, maxTargets: 60 })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('does not count a partial run of at most 50 approved before the rule, every row on screen and confirmed', async () => {
    const part = await judgedRun(50, s);
    expect(ledger.markSeen(part, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(part).ok).toBe(true);
    expect(approve(part).ok).toBe(true);
    approvedBeforeRule(part);
    const fresh = await judgedRun(60, s);
    expect(approve(fresh)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    // Control: the same run approved under the rule opens the host and form.
    engineDb.getDb().prepare('UPDATE bulk_runs SET first_approved_max = 50 WHERE id = ?').run(part);
    seeSample(fresh);
    expect(approve(fresh).ok).toBe(true);
  });

  it('stamps a judged target once, and not one without a verdict or a missing one', async () => {
    const runId = await judgedRun(3, s);
    // A target the judge has not decided (set by hand): nothing to have seen.
    engineDb.getDb().prepare('UPDATE bulk_targets SET judged_at = NULL WHERE run_id = ? AND seq = 2').run(runId);
    expect(ledger.markSeen(runId, [0, 0, 1, 2, 99])).toEqual({ ok: true, marked: 2 });
    expect(ledger.markSeen(runId, [0, 1, 2])).toEqual({ ok: true, marked: 0 });
    expect(ledger.seenOf(runId)).toEqual({ seen: 2, judged: 2, confirmed: false });
    expect(engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? AND seen_at IS NOT NULL ORDER BY seq').all(runId)).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(ledger.markSeen('no-such-run', [0])).toEqual({ ok: false, reason: 'not_found' });
  });

  it('stamps after the approval too, where the verdict is the one approved, and not once the run is done', async () => {
    const runId = await judgedRun(3, s);
    const before = ledger.loadTarget(runId, 0)!.after;
    expect(approve(runId, 1).ok).toBe(true);
    // A verdict is written only while its run is planned: after the approval it cannot change.
    expect(ledger.claimJudge(runId, 0, 'u', Date.now(), 60_000)).toBe(false);
    expect(ledger.recordJudgement(runId, 0, 'u', { after: { price: '99.00' } })).toBe(false);
    expect(ledger.loadTarget(runId, 0)!.after).toEqual(before);
    expect(ledger.markSeen(runId, [0])).toEqual({ ok: true, marked: 1 });
    ledger.setPhase(runId, ['approved'], 'writing');
    expect(ledger.markSeen(runId, [1])).toEqual({ ok: true, marked: 1 });
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(runId);
    expect(ledger.markSeen(runId, [2])).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('lets a run first approved for its probe go past 50 once its rows came on screen after the approval and the owner confirmed them', async () => {
    const runId = await judgedRun(60, s);
    expect(approve(runId, 1).ok).toBe(true);
    const checksum = ledger.computeChecksum(runId)!;
    expect(ledger.firstRunCapped(runId)).toBe(true);
    expect(ledger.resume(runId, { checksum, maxTargets: 60 })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    expect(ledger.markSeen(runId, allSeqs(60))).toEqual({ ok: true, marked: 60 });
    expect(ledger.firstRunCapped(runId)).toBe(true);
    expect(ledger.confirmSeen(runId).ok).toBe(true);
    expect(ledger.firstRunCapped(runId)).toBe(false);
    expect(ledger.resume(runId, { checksum, maxTargets: 60 }).ok).toBe(true);
  });

  it('asks no sample of a first run that covers itself once its verdicts were all on screen and confirmed', async () => {
    const runId = await judgedRun(60, s);
    expect(approve(runId, 1).ok).toBe(true);
    expect(ledger.sampleRequired(runId)).toBe(false);
    expect(ledger.markSeen(runId, allSeqs(60))).toEqual({ ok: true, marked: 60 });
    expect(ledger.confirmSeen(runId)).toEqual({ ok: true });
    // It covers itself now (its cap is lifted), and is still its host and form's first.
    expect(ledger.firstRunCapped(runId)).toBe(false);
    expect(ledger.sampleRequired(runId)).toBe(false);
  });

  // The first run's cap counts the run itself, as it did before its sample stopped doing so.
  it('lets that same first run, covered by itself, widen on resume', async () => {
    const runId = await judgedRun(60, s);
    expect(approve(runId, 1).ok).toBe(true);
    const checksum = ledger.computeChecksum(runId)!;
    expect(ledger.resume(runId, { checksum, maxTargets: 60 })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    expect(ledger.markSeen(runId, allSeqs(60)).ok).toBe(true);
    expect(ledger.confirmSeen(runId)).toEqual({ ok: true });
    expect(ledger.sampleRequired(runId)).toBe(false);
    expect(ledger.resume(runId, { checksum, maxTargets: 60 }).ok).toBe(true);
    expect(engineDb.getDb().prepare('SELECT max_targets FROM bulk_runs WHERE id = ?').get(runId)).toEqual({ max_targets: 60 });
  });

  it('does not count an earlier run that was undone since, though confirmed, nor once it is back: the undo clears its confirmation', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(first);
    // An undo of it that finished with nothing of it standing (none of its targets was written here).
    expect(ledger.finish({ id: 'an-undo', kind: 'undo', sourceRunId: first })).toBe(true);
    expect(engineDb.getDb().prepare('SELECT phase, seen_confirmed_at FROM bulk_runs WHERE id = ?').get(first)).toEqual({ phase: 'undone', seen_confirmed_at: null });
    const second = await judgedRun(60, s);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
    // Its undo taken back in turn (as `settleChainAbove` puts it back): the run stands again, without
    // the confirmation, so it still does not count.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = phase_before_undo, phase_before_undo = NULL WHERE id = ?`).run(first);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('clears the confirmation of an earlier run that an undo further down its chain takes back', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(first);
    // An undo of the first run (left unfinished here), and an undo of that undo that ends: the walk up
    // the chain (`settleChainAbove`) finds nothing of the first run standing and takes it back.
    const between = await judgedRun(3, s);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET kind = 'undo', source_run_id = ? WHERE id = ?`).run(first, between);
    expect(ledger.finish({ id: 'an-undo-of-the-undo', kind: 'undo', sourceRunId: between })).toBe(true);
    expect(engineDb.getDb().prepare('SELECT phase, seen_confirmed_at FROM bulk_runs WHERE id = ?').get(first)).toEqual({ phase: 'undone', seen_confirmed_at: null });
  });

  it('refuses a run that moved on since the first check for that, though the first judged run went missing too', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    const second = await judgedRun(60, s);
    seeSample(second);
    const check = ledger as unknown as { firstJudgedRunMissing: (...a: unknown[]) => string[] };
    const real = check.firstJudgedRunMissing.bind(ledger);
    let calls = 0;
    const spy = vi.spyOn(check, 'firstJudgedRunMissing').mockImplementation((...a: unknown[]) => {
      // The sample's own question (`sampleRequired`) is not a first-run check.
      if (a[2] === false) return real(...a);
      calls++;
      const res = real(...a);
      // After the first check, both: the earlier run undone, and this one ended.
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'undone', seen_confirmed_at = NULL WHERE id = ?`).run(first);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?`).run(second);
      return res;
    });
    try {
      expect(approve(second)).toEqual({ ok: false, reason: 'wrong_phase' });
      expect(calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a resume of a run that moved on since the first check for that, though the first judged run went missing too', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    const second = await judgedRun(60, s);
    seeSample(second);
    expect(approve(second).ok).toBe(true);
    const check = ledger as unknown as { firstJudgedRunMissing: (...a: unknown[]) => string[] };
    const real = check.firstJudgedRunMissing.bind(ledger);
    let calls = 0;
    const spy = vi.spyOn(check, 'firstJudgedRunMissing').mockImplementation((...a: unknown[]) => {
      // The sample's own question (`sampleRequired`) is not a first-run check.
      if (a[2] === false) return real(...a);
      calls++;
      const res = real(...a);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'undone', seen_confirmed_at = NULL WHERE id = ?`).run(first);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?`).run(second);
      return res;
    });
    try {
      expect(ledger.resume(second, { checksum: ledger.computeChecksum(second)! })).toEqual({ ok: false, reason: 'wrong_phase' });
      expect(calls).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not count an earlier run that is undone, where its confirmation was left (as a row from before this step)', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'undone' WHERE id = ?`).run(first);
    const second = await judgedRun(60, s);
    seeSample(second);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('checks the first judged run again under the write lock, and refuses where it went missing since the first check', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    const second = await judgedRun(60, s);
    seeSample(second);
    // The earlier run undone between the check and the lock: the second check sees it.
    const check = ledger as unknown as { firstJudgedRunMissing: (...a: unknown[]) => string[] };
    const real = check.firstJudgedRunMissing.bind(ledger);
    let calls = 0;
    const spy = vi.spyOn(check, 'firstJudgedRunMissing').mockImplementation((...a: unknown[]) => {
      // The sample's own question (`sampleRequired`) is not a first-run check.
      if (a[2] === false) return real(...a);
      calls++;
      if (calls === 2) engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'undone', seen_confirmed_at = NULL WHERE id = ?`).run(first);
      return real(...a);
    });
    try {
      expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
      expect(calls).toBe(2);
      expect(engineDb.getDb().prepare('SELECT phase FROM bulk_runs WHERE id = ?').get(second)).toEqual({ phase: 'previewed' });
    } finally {
      spy.mockRestore();
    }
  });

  it('checks the first judged run again under the write lock on a resume, and refuses where it went missing since the first check', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    const second = await judgedRun(60, s);
    seeSample(second);
    expect(approve(second).ok).toBe(true);
    const check = ledger as unknown as { firstJudgedRunMissing: (...a: unknown[]) => string[] };
    const real = check.firstJudgedRunMissing.bind(ledger);
    let calls = 0;
    const spy = vi.spyOn(check, 'firstJudgedRunMissing').mockImplementation((...a: unknown[]) => {
      // The sample's own question (`sampleRequired`) is not a first-run check.
      if (a[2] === false) return real(...a);
      calls++;
      if (calls === 2) engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'undone', seen_confirmed_at = NULL WHERE id = ?`).run(first);
      return real(...a);
    });
    try {
      engineDb.getDb().prepare(`UPDATE bulk_runs SET halt_reason = 'expired' WHERE id = ?`).run(second);
      expect(ledger.resume(second, { checksum: ledger.computeChecksum(second)! })).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
      expect(calls).toBe(2);
      // Nothing of the resume was written: its halt stands.
      expect(engineDb.getDb().prepare('SELECT halt_reason FROM bulk_runs WHERE id = ?').get(second)).toEqual({ halt_reason: 'expired' });
    } finally {
      spy.mockRestore();
    }
  });

  it('does not take the owner\'s confirmation of an undo', async () => {
    const runId = await judgedRun(3, s);
    expect(ledger.markSeen(runId, [0, 1, 2]).ok).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET kind = 'undo' WHERE id = ?`).run(runId);
    expect(ledger.seenConfirmable(runId)).toBe(false);
    expect(ledger.confirmSeen(runId)).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('names only the kinds an earlier run does not cover in a run that writes several', async () => {
    const first = await judgedRun(50, s);
    expect(ledger.markSeen(first, allSeqs(50)).ok).toBe(true);
    expect(ledger.confirmSeen(first).ok).toBe(true);
    expect(approve(first).ok).toBe(true);
    const keys = [...Array.from({ length: 30 }, (_, i) => `https://${HOST}/products/${String(i)}`), ...Array.from({ length: 30 }, (_, i) => `https://${HOST}/variants/${String(i)}`)];
    for (let i = 0; i < 30; i++) s.items.set(`/variants/${String(i)}`, { id: i, title: `V${String(i)}`, price: '12.00', updated_at: 't0' });
    const rule = normalizeJudgeRule({ rule: 'Set the price.', schema: { price: { type: 'string', maxLength: 10 } } });
    const targets = planExternal(keys.map((target) => ({ target, after: judgeTemplate(rule) })), HOST, detectSecretInContent);
    const contract = mintBulkContract(HOST, keys);
    const out = ledger.recordExternalPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, judge: rule, contract });
    if (!out.ok) throw new Error(out.reason);
    const both = out.status.id;
    expect(ledger.resumePreview(both, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(both)!.hash, costCapUsd: 1 }).ok).toBe(true);
    expect((await runBulkPreview(both, { ledger, clientFor: () => client({ contract }), budget: new BulkHostBudget(10_000, 0), sleep: noSleep })).status).toBe('done');
    for (let seq = 0; seq < keys.length; seq++) {
      expect(ledger.claimJudge(both, seq, 't', Date.now(), 60_000)).toBe(true);
      expect(ledger.recordJudgement(both, seq, 't', { after: { price: '15.00' } })).toBe(true);
    }
    expect(ledger.finishJudge(both)).toBe(true);
    seedProbe('PATCH', '/variants/');
    expect(approve(both)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/variants/'] } });
  });

  it('holds an atomic judged run past 50 for want of a first run, not for its cap', async () => {
    const runId = await judgedRun(51, s);
    engineDb.getDb().prepare('UPDATE bulk_runs SET atomic = 1 WHERE id = ?').run(runId);
    expect(approve(runId, 50)).toEqual({ ok: false, reason: 'bad_max_targets' });
    expect(approve(runId)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('keeps an atomic run whole on resume once the first run is no question', async () => {
    const runId = await judgedRun(3, s);
    engineDb.getDb().prepare('UPDATE bulk_runs SET atomic = 1 WHERE id = ?').run(runId);
    expect(approve(runId).ok).toBe(true);
    const checksum = ledger.computeChecksum(runId)!;
    expect(ledger.resume(runId, { checksum, maxTargets: 2 })).toEqual({ ok: false, reason: 'bad_max_targets' });
    expect(ledger.resume(runId, { checksum, maxTargets: 3 }).ok).toBe(true);
  });

  it('does not count an earlier run of at most 50 that holds no verdict', async () => {
    const first = await judgedRun(50, s);
    expect(approve(first).ok).toBe(true);
    // No target decided (set by hand): nothing the owner could have seen. Confirmed by hand, as no page
    // offers it: only the missing verdicts hold the next run.
    engineDb.getDb().prepare('UPDATE bulk_targets SET judged_at = NULL WHERE run_id = ?').run(first);
    engineDb.getDb().prepare('UPDATE bulk_runs SET seen_confirmed_at = 1 WHERE id = ?').run(first);
    expect(ledger.seenOf(first)).toEqual({ seen: 0, judged: 0, confirmed: true });
    const second = await judgedRun(60, s);
    expect(approve(second)).toEqual({ ok: false, reason: 'first_judged_run', firstRun: { max: 50, missing: ['/products/'] } });
  });

  it('says a run is held only in a phase whose page reports verdicts', async () => {
    const runId = await judgedRun(60, s);
    expect(approve(runId, 1).ok).toBe(true);
    expect(ledger.seenCapped(runId)).toBe(true);
    for (const phase of ['done', 'aborted']) {
      engineDb.getDb().prepare('UPDATE bulk_runs SET phase = ? WHERE id = ?').run(phase, runId);
      expect(ledger.firstRunCapped(runId)).toBe(true);
      expect(ledger.seenCapped(runId)).toBe(false);
    }
  });

  // The first run and the probe count the same thing as "this host and form": the keys come from
  // one function, and the probe the ledger confirms is filed under exactly those keys.
  it('keys the first run on the host, method and kind the probe is filed under', async () => {
    const runId = await judgedRun(2, s);
    engineDb.getDb().prepare('DELETE FROM bulk_host_probes').run();
    expect(approve(runId, 1).ok).toBe(true);
    const c = client({ contract: mintBulkContract(HOST, [0, 1].map(url)) });
    await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: (run: BulkRunForApply) => bulkWriterFor(run, null, () => externalWriter(c, { method: 'PATCH', sleep: noSleep })) });
    expect(ledger.confirmProbe(runId)).toEqual({ ok: true });
    const keys = ledger.writeKeysOfRun(runId)!;
    const filed = engineDb.getDb().prepare('SELECT host, method, kind FROM bulk_host_probes WHERE run_id = ?').all(runId);
    expect(filed).toEqual(keys.kinds.map((kind) => ({ host: keys.host, method: keys.method, kind })));
    expect(keys).toEqual({ host: HOST, form: null, method: 'PATCH', kinds: ['/products/'] });
  });
  describe('the sample a later judged run is approved after', () => {
    /** A first judged run of three on the host, every row on screen, confirmed and approved: what opens it. */
    async function opened(): Promise<void> {
      const first = await judgedRun(3, s);
      expect(ledger.sampleRequired(first)).toBe(false);
      expect(ledger.markSeen(first, allSeqs(3)).ok).toBe(true);
      expect(ledger.confirmSeen(first)).toEqual({ ok: true });
      expect(approve(first).ok).toBe(true);
    }
    const sampled = (runId: string): number[] => ledger.sampleOf(runId, []).seqs;
    const ruleHashOf = (runId: string): string =>
      (engineDb.getDb().prepare('SELECT rule_hash FROM bulk_runs WHERE id = ?').get(runId) as { rule_hash: string }).rule_hash;

    it('takes 30 verdicts, or all of a smaller run, and the same ones each time', async () => {
      expect(JUDGED_SAMPLE_SIZE).toBe(30);
      const big = await judgedRun(60, s);
      const drawn = sampled(big);
      expect(drawn).toHaveLength(30);
      expect(new Set(drawn).size).toBe(30);
      expect(drawn.every((seq) => seq >= 0 && seq < 60)).toBe(true);
      expect(sampled(big)).toEqual(drawn);
      expect(new BulkLedger(engineDb, null).sampleOf(big, []).seqs).toEqual(drawn);
      // One external read at a time: this run is set aside before the next is read.
      expect(ledger.discardRun(big)).toBe(true);
      const small = await judgedRun(10, s);
      expect(sampled(small)).toEqual(allSeqs(10));
    });

    it('ranks each target by the keyed hash over the verdicts the judging ended with, not by the run', async () => {
      const later = await judgedRun(60, s);
      const keyOf = new Map((engineDb.getDb().prepare('SELECT seq, target_key FROM bulk_targets WHERE run_id = ?').all(later) as { seq: number; target_key: string }[])
        .map((r) => [r.seq, engineDb.dec(r.target_key)]));
      const rank = (hash: string): number[] => allSeqs(60)
        .map((seq) => ({ seq, r: engineDb.keyedHash(['bulk-sample', hash, keyOf.get(seq)!]) }))
        .sort((x, y) => (x.r < y.r ? -1 : 1)).slice(0, 30).map((x) => x.seq).sort((x, y) => x - y);
      const judged = ruleHashOf(later);
      const before = sampled(later);
      expect(before).toEqual(rank(judged));
      // The same run with other verdicts (another rule_hash) has another sample.
      const other = 'f'.repeat(64);
      engineDb.getDb().prepare('UPDATE bulk_runs SET rule_hash = ? WHERE id = ?').run(other, later);
      expect(sampled(later)).toEqual(rank(other));
      expect(sampled(later)).not.toEqual(before);
    });

    it('fills a sample target the owner took out with the next in rank, and holds the approval until that one is seen', async () => {
      await opened();
      const later = await judgedRun(60, s);
      const drawn = sampled(later);
      expect(ledger.markSeen(later, drawn).ok).toBe(true);
      const out = drawn[0]!;
      expect(ledger.deselectTarget(later, out, { checksum: ledger.computeChecksum(later)! })).toMatchObject({ ok: true });
      const after = sampled(later);
      expect(after).toHaveLength(30);
      expect(after).not.toContain(out);
      const added = after.filter((seq) => !drawn.includes(seq));
      expect(added).toHaveLength(1);
      // The 29 already seen still count; the one that moved in is not seen yet.
      expect(approve(later)).toEqual({ ok: false, reason: 'sample_unseen', sample: { seqs: after, seen: 29, total: 30 } });
      expect(ledger.markSeen(later, added).ok).toBe(true);
      expect(approve(later).ok).toBe(true);
    });

    it('refuses a later judged run until its page showed every verdict of the sample', async () => {
      await opened();
      const later = await judgedRun(60, s);
      expect(ledger.sampleRequired(later)).toBe(true);
      const drawn = sampled(later);
      expect(approve(later)).toEqual({ ok: false, reason: 'sample_unseen', sample: { seqs: drawn, seen: 0, total: 30 } });
      expect(ledger.markSeen(later, drawn.slice(1)).ok).toBe(true);
      expect(approve(later)).toEqual({ ok: false, reason: 'sample_unseen', sample: { seqs: drawn, seen: 29, total: 30 } });
      // Verdicts outside the sample do not stand in for it.
      expect(ledger.markSeen(later, allSeqs(60).filter((seq) => seq !== drawn[0])).ok).toBe(true);
      expect(approve(later)).toMatchObject({ ok: false, reason: 'sample_unseen' });
      expect(ledger.markSeen(later, [drawn[0]!]).ok).toBe(true);
      expect(approve(later).ok).toBe(true);
    });

    it('holds a later run, also within 50, to the verdicts marked as different on top of its sample', async () => {
      await opened();
      const later = await judgedRun(40, s);
      const drawn = sampled(later);
      const outside = allSeqs(40).find((seq) => !drawn.includes(seq))!;
      expect(ledger.markSeen(later, drawn).ok).toBe(true);
      const withMark = (marked: number[]) => ledger.approve(later, { checksum: ledger.computeChecksum(later)!, marked });
      expect(withMark([outside])).toEqual({ ok: false, reason: 'sample_unseen', sample: { seqs: [...drawn, outside].sort((a, b) => a - b), seen: 30, total: 31 } });
      // A marked verdict the owner took out writes nothing, so it is not asked for.
      const out = ledger.deselectTarget(later, outside, { checksum: ledger.computeChecksum(later)! });
      expect(out).toMatchObject({ ok: true });
      expect(withMark([outside]).ok).toBe(true);
    });

    it('refuses a later run without the marks, and the first run on the host needs neither', async () => {
      const first = await judgedRun(3, s);
      expect(ledger.approve(first, { checksum: ledger.computeChecksum(first)! }).ok).toBe(true);
      ledger.markSeen(first, allSeqs(3));
      expect(ledger.confirmSeen(first)).toEqual({ ok: true });
      const later = await judgedRun(5, s);
      expect(ledger.markSeen(later, sampled(later)).ok).toBe(true);
      expect(ledger.approve(later, { checksum: ledger.computeChecksum(later)! })).toEqual({ ok: false, reason: 'outliers_unknown' });
      expect(ledger.approve(later, { checksum: ledger.computeChecksum(later)!, marked: [] }).ok).toBe(true);
    });

    it('reads the marks anew after a restart, from nothing held, and approves on them', async () => {
      await opened();
      const later = await judgedRun(5, s);
      expect(ledger.markSeen(later, sampled(later)).ok).toBe(true);
      // A new ledger over the same database holds no marks: they are computed, not refused.
      const restarted = new BulkLedger(engineDb, null);
      const marks = await restarted.judgeOutliersOf(later);
      expect(marks).not.toBeNull();
      expect(restarted.approve(later, { checksum: restarted.computeChecksum(later)!, marked: marks!.flagged.map((f) => f.seq) }).ok).toBe(true);
    });

    it('draws the same targets for the same run planned again in another order', async () => {
      const keysOf = (runId: string): string[] => {
        const seqs = new Set(sampled(runId));
        return (engineDb.getDb().prepare('SELECT seq, target_key FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(runId) as { seq: number; target_key: string }[])
          .filter((r) => seqs.has(r.seq)).map((r) => engineDb.dec(r.target_key)).sort();
      };
      const first = await judgedRun(60, s);
      const drawn = keysOf(first);
      expect(drawn).toHaveLength(30);
      expect(ledger.discardRun(first)).toBe(true);
      const again = await judgedRun(60, s, { reversed: true });
      expect(ruleHashOf(again)).toBe(ruleHashOf(first));
      // The order moved every target to another seq; the sample stays on the same targets.
      expect(keysOf(again)).toEqual(drawn);
    });

    it('asks a resume that writes past the approval for the sample, when the host was covered since', async () => {
      // The host's first run, approved within 50 and not yet seen in full: the next run is not covered.
      const first = await judgedRun(3, s);
      expect(approve(first).ok).toBe(true);
      const later = await judgedRun(60, s);
      expect(ledger.sampleRequired(later)).toBe(false);
      expect(ledger.approve(later, { checksum: ledger.computeChecksum(later)!, maxTargets: 1 }).ok).toBe(true);
      // The first run is on screen in full and confirmed now: the host is covered, and the later run needs its sample.
      expect(ledger.markSeen(first, allSeqs(3)).ok).toBe(true);
      expect(ledger.confirmSeen(first)).toEqual({ ok: true });
      expect(ledger.sampleRequired(later)).toBe(true);
      expect(ledger.sampleRequiredForResume(later, 60)).toBe(true);
      expect(ledger.sampleRequiredForResume(later, 1)).toBe(false);
      const checksum = ledger.computeChecksum(later)!;
      expect(ledger.resume(later, { checksum, maxTargets: 60 })).toEqual({ ok: false, reason: 'outliers_unknown' });
      const drawn = sampled(later);
      expect(ledger.resume(later, { checksum, maxTargets: 60, marked: [] })).toEqual({ ok: false, reason: 'sample_unseen', sample: { seqs: drawn, seen: 0, total: 30 } });
      // A resume that keeps the cap asks for nothing.
      expect(ledger.resume(later, { checksum, maxTargets: 1 }).ok).toBe(true);
      expect(ledger.markSeen(later, drawn).ok).toBe(true);
      expect(ledger.resume(later, { checksum, maxTargets: 60, marked: [] }).ok).toBe(true);
    });

    it('asks every run whose write form the engine cannot name for its sample, first run or not', async () => {
      const run = await judgedRun(5, s);
      engineDb.getDb().prepare('UPDATE bulk_runs SET contract_json = NULL WHERE id = ?').run(run);
      expect(ledger.writeKeysOfRun(run)).toMatchObject({ method: null });
      expect(ledger.sampleRequired(run)).toBe(true);
      // For its probe: one target, as a run of an unnamed form is approved.
      const asIs = () => ledger.approve(run, { checksum: ledger.computeChecksum(run)!, marked: [], unmeasuredConfirmed: true, maxTargets: 1 });
      expect(asIs()).toMatchObject({ ok: false, reason: 'sample_unseen', sample: { seen: 0, total: 5 } });
      expect(ledger.markSeen(run, allSeqs(5)).ok).toBe(true);
      expect(asIs().ok).toBe(true);
    });

    it('holds the marks for an answer that cannot wait only once they are computed', async () => {
      const later = await judgedRun(5, s);
      const fresh = new BulkLedger(engineDb, null);
      expect(fresh.markedVerdictsHeld(later)).toBeUndefined();
      const marks = await fresh.judgeOutliersOf(later);
      expect(fresh.markedVerdictsHeld(later)).toEqual(marks!.flagged.map((f) => f.seq));
      // Computed for other verdicts than the run holds now: not held.
      engineDb.getDb().prepare('UPDATE bulk_runs SET judge_rule_hash = ? WHERE id = ?').run('another', later);
      expect(fresh.markedVerdictsHeld(later)).toBeUndefined();
    });

    /** A later run of 60 approved for one target before its host was covered, the host covered since. */
    async function widenable(): Promise<string> {
      const first = await judgedRun(3, s);
      expect(approve(first).ok).toBe(true);
      const later = await judgedRun(60, s);
      expect(ledger.approve(later, { checksum: ledger.computeChecksum(later)!, maxTargets: 1 }).ok).toBe(true);
      expect(ledger.markSeen(first, allSeqs(3)).ok).toBe(true);
      expect(ledger.confirmSeen(first)).toEqual({ ok: true });
      expect(ledger.sampleRequired(later)).toBe(true);
      return later;
    }

    it('asks no sample of a resume once the page showed every verdict of the run', async () => {
      const later = await widenable();
      expect(ledger.markSeen(later, allSeqs(59)).ok).toBe(true);
      expect(ledger.sampleRequiredForResume(later, 60)).toBe(true);
      expect(ledger.markSeen(later, [59]).ok).toBe(true);
      expect(ledger.sampleRequiredForResume(later, 60)).toBe(false);
      expect(ledger.resume(later, { checksum: ledger.computeChecksum(later)!, maxTargets: 60 }).ok).toBe(true);
    });

    it('asks no sample of a resume of a run approved before the first-run rule', async () => {
      const later = await widenable();
      approvedBeforeRule(later);
      expect(ledger.sampleRequiredForResume(later, 60)).toBe(false);
      expect(ledger.resume(later, { checksum: ledger.computeChecksum(later)!, maxTargets: 60 }).ok).toBe(true);
    });

    it('does not ask an undo for a sample', async () => {
      await opened();
      const later = await judgedRun(5, s);
      expect(ledger.markSeen(later, sampled(later)).ok).toBe(true);
      expect(approve(later).ok).toBe(true);
      engineDb.getDb().prepare(`UPDATE bulk_targets SET applied_at = datetime('now'), result = 'ok' WHERE run_id = ?`).run(later);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', targets_applied = 5 WHERE id = ?`).run(later);
      const undo = ledger.planUndo(later);
      expect(undo.ok).toBe(true);
      if (undo.ok) expect(ledger.sampleRequired(undo.status.id)).toBe(false);
    });

    it('takes the sample from nothing the page sends: seen verdicts never draw it', async () => {
      await opened();
      const later = await judgedRun(60, s);
      const drawn = sampled(later);
      const others = allSeqs(60).filter((seq) => !drawn.includes(seq));
      expect(ledger.markSeen(later, others).ok).toBe(true);
      expect(sampled(later)).toEqual(drawn);
      expect(approve(later)).toMatchObject({ ok: false, reason: 'sample_unseen', sample: { seen: 0, total: 30 } });
    });
  });
});

// A form measured when its run was approved can be unmeasured in a later engine: the stand-in
// above is turned off after the approval, as an update that changes the table would.
describe('a write form that became unmeasured after its approval', () => {
  afterEach(() => { formFixture.measured = true; });

  /** Plan, preview and approve a run while its form is measured: no confirmation is given. */
  async function approvedMeasured(rows: number[], c: ExternalClient, approvedBy?: string, maxTargets = rows.length): Promise<string> {
    formFixture.measured = true;
    const runId = await previewedRun(rows.map((i) => ({ target: url(i), after: { price: '15' } })), c);
    seedProbe();
    expect(ledger.getStatus(runId)!.writeForm).toBe('measured');
    const approved = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets, ...(approvedBy !== undefined ? { approvedBy } : {}) });
    if (!approved.ok) throw new Error(approved.reason);
    return runId;
  }
  const approvedByOf = (runId: string): string | null =>
    (engineDb.getDb().prepare('SELECT approved_by FROM bulk_runs WHERE id = ?').get(runId) as { approved_by: string | null }).approved_by;
  const approvalConfirms = (runId: string): boolean => {
    const stored = approvedByOf(runId);
    return stored !== null && (JSON.parse(stored) as { unmeasuredConfirmed?: unknown }).unmeasuredConfirmed === true;
  };

  it('refuses to resume it without the confirmation, resumes it with one, and adds the confirmation to what the approval recorded', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const runId = await approvedMeasured([0], client(), JSON.stringify({ auth: 'cookie' }));
      expect(ledger.halt(runId, BULK_HALT_REASONS.stoppedByOwner)).toBe(true);
      formFixture.measured = false;
      const checksum = ledger.computeChecksum(runId)!;
      expect(ledger.writeFormUnconfirmed(runId)).toBe(true);
      expect(ledger.resume(runId, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.resume(runId, { checksum, unmeasuredConfirmed: false })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.getStatus(runId)!.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
      expect(approvedByOf(runId)).toBe(JSON.stringify({ auth: 'cookie' }));
      expect(ledger.resume(runId, { checksum, unmeasuredConfirmed: true, confirmedBy: JSON.stringify({ auth: 'bearer' }) }).ok).toBe(true);
      expect(ledger.getStatus(runId)!.haltReason).toBeNull();
      expect(JSON.parse(approvedByOf(runId)!)).toEqual({ auth: 'cookie', unmeasuredConfirmed: true, resumeConfirmedBy: 'bearer' });
      expect(ledger.writeFormUnconfirmed(runId)).toBe(false);
    } finally {
      restore();
    }
  });

  it('resumes a run whose approval confirmed the unmeasured form without asking again, and leaves its approval as recorded', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      formFixture.measured = false;
      const runId = await previewedRun([0].map((i) => ({ target: url(i), after: { price: '15' } })));
      const checksum = ledger.computeChecksum(runId)!;
      // A caller that records no approver still gets the confirmation kept with the approval.
      expect(ledger.approve(runId, { checksum, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      const recorded = approvedByOf(runId);
      expect(JSON.parse(recorded!)).toEqual({ unmeasuredConfirmed: true });
      expect(ledger.halt(runId, BULK_HALT_REASONS.stoppedByOwner)).toBe(true);
      expect(ledger.writeFormUnconfirmed(runId)).toBe(false);
      expect(ledger.resume(runId, { checksum }).ok).toBe(true);
      expect(approvedByOf(runId)).toBe(recorded);
    } finally {
      restore();
    }
  });

  it('holds a run approved with no record or one that does not read as an object, and keeps that record whole beside the confirmation', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      for (const stored of [null, 'not json {', '["cookie"]']) {
        const runId = await approvedMeasured([0], client());
        engineDb.getDb().prepare('UPDATE bulk_runs SET approved_by = ? WHERE id = ?').run(stored, runId);
        expect(ledger.halt(runId, BULK_HALT_REASONS.stoppedByOwner)).toBe(true);
        formFixture.measured = false;
        const checksum = ledger.computeChecksum(runId)!;
        expect([stored, ledger.resume(runId, { checksum })]).toEqual([stored, { ok: false, reason: 'unmeasured_unconfirmed' }]);
        expect(ledger.resume(runId, { checksum, unmeasuredConfirmed: true, confirmedBy: JSON.stringify({ auth: 'bearer' }) }).ok).toBe(true);
        const kept = stored === null ? {} : { approvedBy: stored };
        expect([stored, JSON.parse(approvedByOf(runId)!)]).toEqual([stored, { ...kept, unmeasuredConfirmed: true, resumeConfirmedBy: 'bearer' }]);
        // Ended, so it holds nothing for the next round.
        engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', halt_reason = NULL WHERE id = ?`).run(runId);
      }
    } finally {
      restore();
    }
  });

  /** A run written through and done while its form was measured, approved as `approvedBy` says. */
  async function writtenMeasured(c: ExternalClient, approvedBy?: string): Promise<string> {
    const runId = await approvedMeasured([0, 1], c, approvedBy);
    expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
    return runId;
  }
  /** The undo of a run that is done, as planned: previewed. */
  function undoOf(runId: string): string {
    const undo = ledger.planUndo(runId);
    if (!undo.ok) throw new Error(undo.reason);
    return undo.status.id;
  }
  // A root approved with the confirmation in its record, as the route keeps it when the owner sent it.
  const CONFIRMED_ROOT = JSON.stringify({ auth: 'cookie', unmeasuredConfirmed: true });

  it('refuses to approve an undo of a run approved on the measured form without the confirmation, approves it with one and records it with the undo\'s approval', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await writtenMeasured(c, JSON.stringify({ auth: 'cookie' }));
      formFixture.measured = false;
      const undoId = undoOf(runId);
      expect(ledger.getStatus(undoId)).toMatchObject({ kind: 'undo', writeForm: 'unmeasured' });
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(true);
      const checksum = ledger.computeChecksum(undoId)!;
      expect(ledger.approve(undoId, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.approve(undoId, { checksum, unmeasuredConfirmed: false })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.getStatus(undoId)!.phase).toBe('previewed');
      expect(ledger.approve(undoId, { checksum, unmeasuredConfirmed: true, approvedBy: JSON.stringify({ auth: 'bearer' }) }).ok).toBe(true);
      expect(JSON.parse(approvedByOf(undoId)!)).toEqual({ auth: 'bearer', unmeasuredConfirmed: true });
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(false);
      expect((await runBulkEffect(undoId, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  it('holds an undo approved on the measured form once the form is unmeasured, sends nothing, refuses to resume it without the confirmation and writes it back with one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await writtenMeasured(c);
      const undoId = undoOf(runId);
      const checksum = ledger.computeChecksum(undoId)!;
      expect(ledger.approve(undoId, { checksum }).ok).toBe(true);
      formFixture.measured = false;
      s.requests.length = 0;
      const built = vi.fn(writerFor(c));
      const out = await runBulkEffect(undoId, 'bulk_undo', { ledger, trailFor: () => null, writerFor: built });
      expect(out.status).toBe('refused');
      expect(built).not.toHaveBeenCalled();
      expect(s.requests).toEqual([]);
      expect(ledger.getStatus(undoId)).toMatchObject({ haltReason: BULK_HALT_REASONS.writeFormUnconfirmed, applied: 0 });
      expect(ledger.resume(undoId, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.resume(undoId, { checksum, unmeasuredConfirmed: true, confirmedBy: JSON.stringify({ auth: 'cookie' }) }).ok).toBe(true);
      expect(approvalConfirms(undoId)).toBe(true);
      expect((await runBulkEffect(undoId, 'bulk_undo', { ledger, trailFor: () => null, writerFor: built })).status).toBe('done');
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
      expect(s.items.get('/products/1')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  it('approves and resumes an undo of a run whose approval confirmed the unmeasured form without asking, and records nothing with it', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      formFixture.measured = false;
      const runId = await previewedRun([{ target: url(0), after: { price: '15' } }], c);
      expect(ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 1, unmeasuredConfirmed: true }).ok).toBe(true);
      expect((await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      const undoId = undoOf(runId);
      expect(ledger.getStatus(undoId)!.writeForm).toBe('unmeasured');
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(false);
      const checksum = ledger.computeChecksum(undoId)!;
      expect(ledger.approve(undoId, { checksum }).ok).toBe(true);
      expect(approvedByOf(undoId)).toBeNull();
      expect(ledger.halt(undoId, BULK_HALT_REASONS.stoppedByOwner)).toBe(true);
      expect(ledger.resume(undoId, { checksum }).ok).toBe(true);
      expect((await runBulkEffect(undoId, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      expect(s.items.get('/products/0')!['price']).toBe('12.00');
    } finally {
      restore();
    }
  });

  it('lets the chain\'s apply run decide for an undo of an undo, not the undo in between', async () => {
    for (const root of [undefined, CONFIRMED_ROOT]) {
      const s = shop();
      const restore = serve(s);
      try {
        const c = client();
        const runId = await writtenMeasured(c, root);
        formFixture.measured = false;
        // The undo in between is confirmed in its own approval either way.
        const firstUndo = undoOf(runId);
        expect(ledger.approve(firstUndo, { checksum: ledger.computeChecksum(firstUndo)!, unmeasuredConfirmed: true }).ok).toBe(true);
        expect((await runBulkEffect(firstUndo, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
        const redo = undoOf(firstUndo);
        const checksum = ledger.computeChecksum(redo)!;
        expect([root, ledger.writeFormUnconfirmed(redo)]).toEqual([root, root === undefined]);
        const unasked = ledger.approve(redo, { checksum });
        expect([root, unasked.ok ? 'ok' : unasked.reason]).toEqual([root, root === undefined ? 'unmeasured_unconfirmed' : 'ok']);
        if (root === undefined) expect(ledger.approve(redo, { checksum, unmeasuredConfirmed: true }).ok).toBe(true);
      } finally {
        restore();
        formFixture.measured = true;
      }
    }
  });

  it('asks an undo whose source is gone for the confirmation, and approves it with one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await writtenMeasured(c, CONFIRMED_ROOT);
      formFixture.measured = false;
      const undoId = undoOf(runId);
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(false);
      // As a deleted source leaves it: the link is set to NULL on delete.
      engineDb.getDb().prepare('UPDATE bulk_runs SET source_run_id = ? WHERE id = ?').run(null, undoId);
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(true);
      const checksum = ledger.computeChecksum(undoId)!;
      expect(ledger.approve(undoId, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.approve(undoId, { checksum, unmeasuredConfirmed: true }).ok).toBe(true);
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(false);
    } finally {
      restore();
    }
  });

  it('asks an undo whose source names a run that does not exist for the confirmation, and approves it with one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await writtenMeasured(c, CONFIRMED_ROOT);
      formFixture.measured = false;
      const undoId = undoOf(runId);
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(false);
      // A link that names no run, not NULL: only with the foreign key check off can it be stored.
      const db = engineDb.getDb();
      db.pragma('foreign_keys = OFF');
      try {
        db.prepare('UPDATE bulk_runs SET source_run_id = ? WHERE id = ?').run('no-such-run', undoId);
      } finally {
        db.pragma('foreign_keys = ON');
      }
      expect((db.prepare('SELECT source_run_id FROM bulk_runs WHERE id = ?').get(undoId) as { source_run_id: string | null }).source_run_id).toBe('no-such-run');
      expect(ledger.writeFormUnconfirmed(undoId)).toBe(true);
      const checksum = ledger.computeChecksum(undoId)!;
      expect(ledger.approve(undoId, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.approve(undoId, { checksum, unmeasuredConfirmed: true }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  it('asks an undo whose chain runs in a cycle for the confirmation, and approves it with one', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await writtenMeasured(c, CONFIRMED_ROOT);
      formFixture.measured = false;
      const firstUndo = undoOf(runId);
      expect(ledger.approve(firstUndo, { checksum: ledger.computeChecksum(firstUndo)! }).ok).toBe(true);
      expect((await runBulkEffect(firstUndo, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c) })).status).toBe('done');
      const redo = undoOf(firstUndo);
      expect(ledger.writeFormUnconfirmed(redo)).toBe(false);
      // The undo in between now names the undo of it as its source: no walk up reaches the apply run.
      engineDb.getDb().prepare('UPDATE bulk_runs SET source_run_id = ? WHERE id = ?').run(redo, firstUndo);
      // The walk stops where the cycle closes: it looks the undo in between up once, rather than
      // going round until its bound (which would give the same answer, so only the lookups tell).
      const lookups = vi.spyOn(ledger as unknown as { runRow(id: string): unknown }, 'runRow');
      try {
        expect(ledger.writeFormUnconfirmed(redo)).toBe(true);
        expect(lookups.mock.calls.filter(([id]) => id === firstUndo)).toHaveLength(1);
      } finally {
        lookups.mockRestore();
      }
      const checksum = ledger.computeChecksum(redo)!;
      expect(ledger.approve(redo, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.approve(redo, { checksum, unmeasuredConfirmed: true }).ok).toBe(true);
    } finally {
      restore();
    }
  });

  // The walk looks up at most 32 runs above the undo: 31 undo runs in between and the apply run
  // as the 32nd reach it; 32 in between do not.
  for (const [between, reaches] of [[31, true], [32, false], [40, false]] as const) {
    it(`${reaches ? 'takes' : 'asks'} an undo with ${String(between)} undo runs between it and its apply run ${reaches ? 'the confirmation of that apply run' : 'for the confirmation'}`, async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const c = client();
        const runId = await writtenMeasured(c, CONFIRMED_ROOT);
        formFixture.measured = false;
        const undoId = undoOf(runId);
        expect(ledger.writeFormUnconfirmed(undoId)).toBe(false);
        // Undo runs stacked between the undo and its apply run.
        const db = engineDb.getDb();
        let below = runId;
        for (let i = 0; i < between; i++) {
          const id = `chain-${String(i)}`;
          db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied, kind, source_run_id)
            VALUES (?, 'fixture', ?, 'restorable', 'done', 0, 0, 'undo', ?)`).run(id, `http:${HOST}`, below);
          below = id;
        }
        db.prepare('UPDATE bulk_runs SET source_run_id = ? WHERE id = ?').run(below, undoId);
        expect(ledger.writeFormUnconfirmed(undoId)).toBe(!reaches);
        const unasked = ledger.approve(undoId, { checksum: ledger.computeChecksum(undoId)! });
        expect(unasked.ok ? 'ok' : unasked.reason).toBe(reaches ? 'ok' : 'unmeasured_unconfirmed');
      } finally {
        restore();
      }
    });
  }

  for (const phase of ['approved', 'writing'] as const) {
    it(`halts a run picked up in ${phase} before it builds a writer or sends anything, and writes on once the owner confirms the form`, async () => {
      const s = shop();
      const restore = serve(s);
      try {
        const c = client();
        const runId = await approvedMeasured([0, 1], c, JSON.stringify({ auth: 'cookie' }), 1);
        // As after a restart in the middle of the run: the loop picks it up with no halt on it.
        if (phase === 'writing') engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'writing' WHERE id = ?`).run(runId);
        formFixture.measured = false;
        s.requests.length = 0;
        const built = vi.fn(writerFor(c));
        const out = await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: built });
        expect(out.status).toBe('refused');
        expect(out.summary.startsWith(BULK_NOTICES.en.halted('apply', BULK_HALT_REASONS.writeFormUnconfirmed))).toBe(true);
        expect(built).not.toHaveBeenCalled();
        expect(s.requests).toEqual([]);
        expect(ledger.getStatus(runId)).toMatchObject({ phase, haltReason: BULK_HALT_REASONS.writeFormUnconfirmed, applied: 0 });

        const checksum = ledger.computeChecksum(runId)!;
        expect(ledger.resume(runId, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
        expect(ledger.resume(runId, { checksum, unmeasuredConfirmed: true, confirmedBy: JSON.stringify({ auth: 'cookie' }) }).ok).toBe(true);
        await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: built });
        expect(built).toHaveBeenCalled();
        expect(s.requests.filter((r) => r.method === 'PATCH').map((r) => r.path)).toEqual(['/products/0']);
        expect(ledger.getStatus(runId)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.maxTargets });
      } finally {
        restore();
      }
    });
  }
});
