import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bulkPlanAnswer, bulkStatusTool } from './bulk.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { Containment } from '../../core/containment.js';
import { plannedFromShopChat, recordPlannerOrigin } from '../../core/planner-origin.js';
import { setTenantWorkspace, clearTenantWorkspace } from '../../core/workspace.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import type { IAgent } from '../../types/index.js';

/**
 * `bulk_status` without a run id in a chat that read shop data lists only the runs planned from it
 * (in a planner the server recorded as opened from this chat), not the newest runs of every chat. A
 * clean chat keeps the list of the newest runs.
 */
let dir: string;
let ws: string;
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
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-status-shop-')));
  ws = join(dir, 'workspace');
  mkdirSync(ws);
  setTenantWorkspace(ws);
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  containment = new Containment(engineDb.getDb(), null);
});
afterEach(() => {
  clearTenantWorkspace();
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

describe('a run a sub-agent or a workflow step plans in a planner opened from a shop chat', () => {
  it('names the planner as its chat, shows in the shop chat, and is read as planned from a shop chat', async () => {
    containment.contain({ kind: 'thread', id: 'shop' }, { kind: 'shopify', connectionId: 'p-1' }, 'shop-a.example');
    recordPlannerOrigin(engineDb, 'planner', 'shop');
    // A spawn_agent child or a workflow step has no chat of its own: it runs for the planner.
    const child = { toolContext: { bulkLedger: ledger, containment }, currentThreadId: undefined, originThreadId: 'planner', principal: OWNER_PRINCIPAL } as unknown as IAgent;
    writeFileSync(join(ws, 'src.json'), JSON.stringify([{ target: 'notes.md', after: 'new text' }]));
    const out = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, child);
    const id = /Bulk run ([0-9a-f-]{36})/.exec(out)?.[1];
    if (id === undefined) throw new Error(`no run id in: ${out}`);
    expect(ledger.plannedIn(id)).toBe('planner');
    expect(ledger.listRunsShownIn('shop').map((r) => r.id)).toEqual([id]);
    expect(plannedFromShopChat(engineDb, ledger.plannedIn(id))).toBe(true);
    expect(await bulkStatusTool.handler({}, agentIn('shop'))).toContain(id);
  });

  it('is not shown in a shop chat its planner was not opened from', async () => {
    recordPlannerOrigin(engineDb, 'planner', 'shop');
    const child = { toolContext: { bulkLedger: ledger, containment }, currentThreadId: undefined, originThreadId: 'other-planner', principal: OWNER_PRINCIPAL } as unknown as IAgent;
    writeFileSync(join(ws, 'src.json'), JSON.stringify([{ target: 'notes.md', after: 'new text' }]));
    const out = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, child);
    const id = /Bulk run ([0-9a-f-]{36})/.exec(out)?.[1];
    if (id === undefined) throw new Error(`no run id in: ${out}`);
    expect(ledger.listRunsShownIn('shop')).toEqual([]);
    expect(plannedFromShopChat(engineDb, ledger.plannedIn(id))).toBe(false);
  });
});

