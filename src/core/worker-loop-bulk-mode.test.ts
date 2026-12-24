/**
 * The worker builds a bulk run's client in one of two modes (`bulkClientFactory`): its reads, on the
 * contract the ledger hands out for any run, and its writes, on the contract the ledger hands out
 * only for an approved run. Read here through a real ledger, so a run that was never approved gets
 * no client to write with.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';

vi.mock('./bulk-external.js', async (orig) => ({
  ...(await orig<typeof import('./bulk-external.js')>()),
  externalClient: () => ({}),
}));

import { WorkerLoop } from './worker-loop.js';

const CONTRACT = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET', 'PATCH'],
  hostPatterns: ['shop.example.com'], pathPatterns: ['/wp-json/wc/v3/products/1'], paramConstraints: {},
};

let dir = '';
afterEach(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }); dir = ''; });

type Factory = (run: object) => unknown;
type WithFactory = { bulkClientFactory(mode: 'read' | 'write', ledger: BulkLedger): Promise<Factory> };

async function factories(): Promise<{ db: EngineDb; ledger: BulkLedger; read: Factory; write: Factory; loop: WorkerLoop }> {
  dir = mkdtempSync(join(tmpdir(), 'lynox-worker-mode-'));
  const db = new EngineDb(join(dir, 'engine.db'), '');
  const ledger = new BulkLedger(db, null);
  const engine = {
    getApiStore: () => ({ checkRateLimit: () => null }),
    getSecretStore: () => ({ resolve: () => null }),
    getToolContext: () => ({ networkPolicy: 'allow-all', containment: null }),
    getAuditLog: () => null,
  } as unknown as Engine;
  const loop = new WorkerLoop(engine, { hasChannels: () => false, notify: async () => undefined } as unknown as NotificationRouter, 60_000);
  const withFactory = loop as unknown as WithFactory;
  return { db, ledger, read: await withFactory.bulkClientFactory('read', ledger), write: await withFactory.bulkClientFactory('write', ledger), loop };
}

function storeRun(db: EngineDb, runId: string, phase: string): object {
  db.getDb().prepare(
    `INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, contract_json) VALUES (?, 'rule', 'http:shop.example.com', 'none', ?, ?)`,
  ).run(runId, phase, JSON.stringify(CONTRACT));
  return { id: runId, targetSystem: 'http:shop.example.com', contractJson: JSON.stringify(CONTRACT), delegatedPlanner: null };
}

describe('the client a bulk run is built in each mode', () => {
  it('builds no client to write with for a run that was not approved, and one to read with', async () => {
    const { db, read, write, loop } = await factories();
    const run = storeRun(db, 'run-p', 'previewed');
    expect(write(run)).toBeNull();
    expect(read(run)).not.toBeNull();
    loop.stop();
  });

  it('builds a client to write with once the run is approved', async () => {
    const { db, ledger, write, loop } = await factories();
    const run = storeRun(db, 'run-a', 'approved');
    db.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum('run-a'), 'run-a');
    expect(write(run)).not.toBeNull();
    loop.stop();
  });
});
