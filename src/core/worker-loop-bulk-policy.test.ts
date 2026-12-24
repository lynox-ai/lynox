/**
 * A bulk run reaches its host through the client the worker builds for it (`bulkClientFactory`):
 * a fresh run, a run resumed after a halt and a run picked up again after a restart all take this
 * one path. The credential attach it makes carries the instance network policy, because a store
 * token refresh that attach starts goes out under that policy (`store-token-refresh.ts`).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';

const hold = vi.hoisted(() => ({
  attachStores: [] as unknown[],
  clientOpts: null as null | {
    attach: (url: string, headers: Record<string, string>, method: string, out: object) => Promise<unknown>;
    rateLimitFreesInMs: (hostname: string) => number | null;
  },
}));

vi.mock('./bulk-external.js', async (orig) => ({
  ...(await orig<typeof import('./bulk-external.js')>()),
  externalClient: (opts: NonNullable<typeof hold.clientOpts>) => { hold.clientOpts = opts; return {}; },
}));
vi.mock('../tools/builtin/http.js', async (orig) => ({
  ...(await orig<typeof import('../tools/builtin/http.js')>()),
  attachStoredCredential: async (_u: string, _h: unknown, _w: boolean, stores: unknown) => { hold.attachStores.push(stores); return null; },
}));

import { WorkerLoop } from './worker-loop.js';

const HOST = 'acme.myshopify.com';
const CONTRACT_JSON = JSON.stringify({
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET', 'PATCH'],
  hostPatterns: [HOST], pathPatterns: ['/admin/products/1.json'], paramConstraints: {},
});

let dir = '';
let db: EngineDb;
let ledger: BulkLedger;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-worker-policy-'));
  db = new EngineDb(join(dir, 'engine.db'), '');
  ledger = new BulkLedger(db, null);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A planned run in the ledger the factory reads its contract from. */
function storeRun(runId: string): object {
  db.getDb().prepare(
    `INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, contract_json) VALUES (?, 'rule', ?, 'none', 'planned', ?)`,
  ).run(runId, `http:${HOST}`, CONTRACT_JSON);
  return { id: runId, targetSystem: `http:${HOST}`, contractJson: CONTRACT_JSON, delegatedPlanner: null };
}

describe('the client a bulk run sends through', () => {
  it('hands the instance network policy to the credential attach', async () => {
    const policy = { networkPolicy: 'deny-all' as const, allowedHosts: new Set(['x.example']), allowedWildcards: ['*.w.example'], enforceHttps: true };
    const engine = {
      getApiStore: () => ({ checkRateLimit: () => null }),
      getSecretStore: () => ({ resolve: () => null }),
      getToolContext: () => ({ ...policy, containment: null }),
      getAuditLog: () => null,
    } as unknown as Engine;
    const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: async () => undefined } as unknown as NotificationRouter, 60_000);
    const factory = await (loop as unknown as { bulkClientFactory(mode: 'read', ledger: object): Promise<(run: object) => unknown> }).bulkClientFactory('read', ledger);
    expect(factory(storeRun('run-1'))).not.toBeNull();
    await hold.clientOpts!.attach('https://acme.myshopify.com/admin/api/2025-10/graphql.json', {}, 'POST', {});
    expect(hold.attachStores).toHaveLength(1);
    const { hostPolicy } = hold.attachStores[0] as { hostPolicy: typeof policy };
    expect(hostPolicy.networkPolicy).toBe('deny-all');
    expect(hostPolicy.allowedHosts).toBe(policy.allowedHosts);
    expect(hostPolicy.allowedWildcards).toEqual(['*.w.example']);
    expect(hostPolicy.enforceHttps).toBe(true);
    loop.stop();
  });

  it('asks the API store how long a spent profile limit takes to refill', async () => {
    const engine = {
      getApiStore: () => ({ checkRateLimit: () => null, rateLimitFreesInMs: (hostname: string) => (hostname === 'acme.myshopify.com' ? 12_345 : null) }),
      getSecretStore: () => ({ resolve: () => null }),
      getToolContext: () => ({ networkPolicy: 'allow-all', containment: null }),
      getAuditLog: () => null,
    } as unknown as Engine;
    const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: async () => undefined } as unknown as NotificationRouter, 60_000);
    const factory = await (loop as unknown as { bulkClientFactory(mode: 'read', ledger: object): Promise<(run: object) => unknown> }).bulkClientFactory('read', ledger);
    expect(factory(storeRun('run-2'))).not.toBeNull();
    expect(hold.clientOpts!.rateLimitFreesInMs('acme.myshopify.com')).toBe(12_345);
    expect(hold.clientOpts!.rateLimitFreesInMs('other.example')).toBeNull();
    loop.stop();
  });
});
