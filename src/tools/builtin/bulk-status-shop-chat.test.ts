import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bulkStatusTool } from './bulk.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { Containment } from '../../core/containment.js';
import { recordPlannerOrigin } from '../../core/planner-origin.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import type { IAgent } from '../../types/index.js';

/**
 * `bulk_status` without a run id in a chat that read shop data lists only the runs planned from it
 * (in a planner the server recorded as opened from this chat), not the newest runs of every chat. A
 * clean chat keeps the list of the newest runs.
 */
let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let containment: Containment;

const agentIn = (threadId: string): IAgent =>
  ({ toolContext: { bulkLedger: ledger, containment }, currentThreadId: threadId, principal: OWNER_PRINCIPAL } as unknown as IAgent);
const plan = (createdBy: string, scope: string): string => ledger.recordDryRun({
  createdBy, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope,
  targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
}).id;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-bulk-status-shop-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  containment = new Containment(engineDb.getDb(), null);
});
afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('bulk_status in a shop chat', () => {
  it('lists only the runs planned from this chat', async () => {
    containment.contain({ kind: 'thread', id: 'shop' }, { kind: 'shopify', connectionId: 'p-1' }, 'shop-a.example');
    recordPlannerOrigin(engineDb, 'planner', 'shop');
    const mine = plan('planner', 'from-the-planner');
    const other = plan('elsewhere', 'from-another-chat');
    const out = await bulkStatusTool.handler({}, agentIn('shop'));
    expect(out).toContain(mine);
    expect(out).not.toContain(other);
  });

  it('says so when no run was planned from this chat', async () => {
    containment.contain({ kind: 'thread', id: 'shop' }, { kind: 'shopify', connectionId: 'p-1' }, 'shop-a.example');
    plan('elsewhere', 'from-another-chat');
    expect(await bulkStatusTool.handler({}, agentIn('shop'))).toBe('No bulk runs were planned from this chat.');
  });

  it('lists the newest runs of every chat in a clean chat', async () => {
    recordPlannerOrigin(engineDb, 'planner', 'shop');
    const mine = plan('planner', 'from-the-planner');
    const other = plan('elsewhere', 'from-another-chat');
    const out = await bulkStatusTool.handler({}, agentIn('clean'));
    expect(out).toContain(mine);
    expect(out).toContain(other);
  });
});
