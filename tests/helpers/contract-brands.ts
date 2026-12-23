/**
 * Branded contracts for tests, got from the real issuers and nothing else. The engine brands a
 * contract only where it checked what the brand stands for (`src/tools/contract-proof.ts`), and
 * this helper goes through those same doors: a bulk run row in a ledger of its own, read back by
 * the ledger, and a workflow grant decided by `grantDecider` over records that match its stamp.
 * It lives under `tests/`, outside the build, and a source scan pins that no file under `src`
 * outside the tests imports it.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from '../../src/core/engine-db.js';
import { BulkLedger } from '../../src/core/bulk-ledger.js';
import type { Engine } from '../../src/core/engine.js';
import { grantDecider } from '../../src/core/saved-workflow-runner.js';
import { grantChecksum, type GrantHasher } from '../../src/core/workflow-grant.js';
import type { CapabilityContract, ReviewedGrantStamp } from '../../src/types/capability-contract.js';
import type { PlannedPipeline } from '../../src/types/pipeline.js';

let shared: { db: EngineDb; ledger: BulkLedger } | null = null;

function ledger(): { db: EngineDb; ledger: BulkLedger } {
  if (shared === null) {
    const db = new EngineDb(join(mkdtempSync(join(tmpdir(), 'lynox-contract-brands-')), 'engine.db'), '');
    shared = { db, ledger: new BulkLedger(db, null) };
  }
  return shared;
}

/** A run row holding `contract` as its stored contract, in `phase`, replacing one of the same id. */
function storeRun(runId: string, contract: CapabilityContract, phase: 'planned' | 'approved'): BulkLedger {
  const { db, ledger: l } = ledger();
  const sql = db.getDb();
  sql.prepare('DELETE FROM bulk_runs WHERE id = ?').run(runId);
  sql.prepare(
    `INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, contract_json) VALUES (?, 'rule', ?, 'none', ?, ?)`,
  ).run(runId, `http:${contract.hostPatterns[0] ?? 'example.com'}`, phase, JSON.stringify(contract));
  return l;
}

/** `contract` as the ledger hands a run's reads out: write verbs taken out, branded for the run `runId`. */
export function engineReadContract(contract: CapabilityContract, runId = 'run-reads'): CapabilityContract {
  const handed = storeRun(runId, contract, 'planned').runReadContract(runId);
  if (handed === null) throw new Error('the ledger handed out no read contract');
  return handed;
}

/** `contract` as the ledger hands out an approved run's: its approval checksum recorded and recomputed. */
export function approvedRunContract(contract: CapabilityContract, runId = 'run-approved'): CapabilityContract {
  const l = storeRun(runId, contract, 'approved');
  const sql = ledger().db.getDb();
  sql.prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(l.computeChecksum(runId), runId);
  const handed = l.approvedRunContract(runId);
  if (handed === null) throw new Error('the ledger handed out no approved contract');
  return handed;
}

const HASHER: GrantHasher = {
  hashIsKeyed: false,
  keyedHash(parts: Iterable<string>): string {
    const h = createHash('sha256');
    for (const p of parts) h.update(`${String(Buffer.byteLength(p))}:`).update(p);
    return h.digest('hex');
  },
};

/**
 * `contract` as a scheduled run of an accepted workflow is handed it: decided by `grantDecider`
 * over a schedule, grant record and hash that match a stamp made for it. The request grant is
 * switched on for the decision, so the hosts are kept; the targets' switch is read later, per call.
 */
export function acceptedWorkflowContract(
  contract: CapabilityContract, opts: { grantId?: string | undefined; afterUntrusted?: boolean | undefined } = {},
): CapabilityContract {
  const grantId = opts.grantId ?? 'grant-test';
  const afterUntrusted = opts.afterUntrusted ?? false;
  const cron = '0 6 * * *';
  const { checksum, binding } = grantChecksum(HASHER, { contract, steps: [], mode: 'autonomous', parameters: [], boundParams: {}, cron, afterUntrusted });
  const stamp: ReviewedGrantStamp = { by: 'local', at: '2026-10-07T00:00:00.000Z', checksum, binding, triggerId: 'trig-test', afterUntrusted, grantId };
  const planned = {
    id: 'wf-test', name: 'test', goal: 'g', steps: [], reasoning: 'r', estimatedCost: 0, createdAt: stamp.at,
    executed: false, template: true, mode: 'autonomous', parameters: [], capabilityContract: contract, reviewedGrant: stamp, confirmedAt: stamp.at,
  } as unknown as PlannedPipeline;
  const engine = {
    getTaskManager: () => ({ getTrigger: (id: string) => (id === 'trig-test' ? { pipeline_id: 'wf-test', schedule_cron: cron, pipeline_params: '{}' } : undefined) }),
    getEngineDb: () => HASHER,
    getRunHistory: () => ({
      readWorkflowGrant: (id: string) => ({
        state: 'found',
        grant: {
          grantId: id, workflowId: 'wf-test', contractJson: JSON.stringify(contract), by: 'local', name: null, at: stamp.at,
          checksum, binding, triggerId: 'trig-test', cron, boundParamsJson: '{}', afterUntrusted,
        },
      }),
    }),
  } as unknown as Engine;
  const before = process.env['LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT'];
  process.env['LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT'] = '1';
  try {
    const decided = grantDecider(engine, { kind: 'schedule', triggerId: 'trig-test' })(planned).contract;
    if (decided === undefined) throw new Error('grantDecider handed out no contract');
    return decided;
  } finally {
    if (before === undefined) delete process.env['LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT'];
    else process.env['LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT'] = before;
  }
}
