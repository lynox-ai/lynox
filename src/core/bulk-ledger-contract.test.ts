/**
 * The two doors through which a bulk run's contract reaches its client (`BulkLedger`): the run's
 * reads, branded for the engine's own reads, and an approved run's writes, branded as accepted only
 * while the approval checksum still holds over the row as it is read. Both read the row themselves.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';
import { brandOf } from '../tools/contract-proof.js';
import type { CapabilityContract } from '../types/capability-contract.js';

const CONTRACT: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET', 'PATCH'],
  hostPatterns: ['shop.example.com'], pathPatterns: ['/wp-json/wc/v3/products/1'], paramConstraints: {},
};

let dir = '';
afterEach(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }); dir = ''; });

function setup(): { db: EngineDb; ledger: BulkLedger } {
  dir = mkdtempSync(join(tmpdir(), 'lynox-ledger-contract-'));
  const db = new EngineDb(join(dir, 'engine.db'), '');
  return { db, ledger: new BulkLedger(db, null) };
}

function storeRun(db: EngineDb, runId: string, phase: string, contract: CapabilityContract = CONTRACT): void {
  db.getDb().prepare(
    `INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, contract_json) VALUES (?, 'rule', 'http:shop.example.com', 'none', ?, ?)`,
  ).run(runId, phase, JSON.stringify(contract));
  db.getDb().prepare(
    `INSERT INTO bulk_targets (run_id, seq, target_key, change, before, after_planned) VALUES (?, 1, ?, 'update', ?, ?)`,
  ).run(runId, db.enc('https://shop.example.com/wp-json/wc/v3/products/1'), db.enc('{"name":"Alt"}'), db.enc('{"name":"Neu"}'));
}

function approve(db: EngineDb, ledger: BulkLedger, runId: string): void {
  db.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(runId), runId);
}

describe('a run\'s read contract', () => {
  it('carries the stored contract\'s reads only, branded for this run', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-r', 'planned');
    const read = ledger.runReadContract('run-r');
    expect(read?.httpMethods).toEqual(['GET']);
    expect(brandOf(read ?? undefined)).toEqual({ kind: 'engine_read', runId: 'run-r' });
  });

  it('is not handed out for a stored contract that does not say it was reviewed', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-u', 'planned', { ...CONTRACT, origin: 'authorship' });
    expect(ledger.runReadContract('run-u')).toBeNull();
  });
});

describe('an approved run\'s contract', () => {
  it('is handed out, branded for this run, while the run is approved or writing', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-a', 'approved');
    approve(db, ledger, 'run-a');
    expect(brandOf(ledger.approvedRunContract('run-a') ?? undefined)).toEqual({ kind: 'bulk', runId: 'run-a' });
    db.getDb().prepare("UPDATE bulk_runs SET phase = 'writing' WHERE id = 'run-a'").run();
    expect(brandOf(ledger.approvedRunContract('run-a') ?? undefined)).toEqual({ kind: 'bulk', runId: 'run-a' });
  });

  it('is not handed out in any phase before the approval or after the write', () => {
    const { db, ledger } = setup();
    for (const phase of ['planned', 'previewed', 'done', 'aborted', 'undone']) {
      storeRun(db, `run-${phase}`, phase);
      approve(db, ledger, `run-${phase}`);
      expect(ledger.approvedRunContract(`run-${phase}`)).toBeNull();
    }
  });

  it('is not handed out for a run with no recorded approval', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-n', 'approved');
    expect(ledger.approvedRunContract('run-n')).toBeNull();
  });

  it('is not handed out once the stored contract changed after it was handed out', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-c', 'approved');
    approve(db, ledger, 'run-c');
    expect(ledger.approvedRunContract('run-c')).not.toBeNull();
    db.getDb().prepare('UPDATE bulk_runs SET contract_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...CONTRACT, hostPatterns: ['other.example.com'] }), 'run-c');
    expect(ledger.approvedRunContract('run-c')).toBeNull();
  });

  it('is not handed out when a target changed after the approval', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-t', 'approved');
    approve(db, ledger, 'run-t');
    db.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ?').run(db.enc('{"name":"Anders"}'), 'run-t');
    expect(ledger.approvedRunContract('run-t')).toBeNull();
  });

  it('is checked again and handed out after a new approval', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-re', 'approved');
    approve(db, ledger, 'run-re');
    expect(ledger.approvedRunContract('run-re')).not.toBeNull();
    db.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ?').run(db.enc('{"name":"Anders"}'), 'run-re');
    approve(db, ledger, 'run-re');
    expect(brandOf(ledger.approvedRunContract('run-re') ?? undefined)).toEqual({ kind: 'bulk', runId: 'run-re' });
  });

  it('is not handed out for a stored contract that does not say it was reviewed', () => {
    const { db, ledger } = setup();
    storeRun(db, 'run-o', 'approved', { ...CONTRACT, origin: 'authorship' });
    approve(db, ledger, 'run-o');
    expect(ledger.approvedRunContract('run-o')).toBeNull();
  });
});
