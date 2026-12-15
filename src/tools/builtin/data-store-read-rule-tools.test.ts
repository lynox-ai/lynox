/**
 * The read rule for stamped tables in the agent's tools (`stamp-read-rule.ts`): `data_store_query`
 * by a clean chat contains it for the table's stamp before it answers, and a refusal is answered
 * alone; `data_store_list` shows a stamped table only to a chat holding its stamp and contains
 * nobody; a dry run over a stamped table contains the planning chat, since the dry run shows it
 * what it read, and a run planned without a chat is refused.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { dataStoreListTool, dataStoreQueryTool } from './data-store.js';
import { bulkPlanAnswer, type bulkPlanTool } from './bulk.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { DataStore, type RowStamp } from '../../core/data-store.js';
import { Containment, type StampAccess } from '../../core/containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from '../../core/history-markers.js';
import { setTenantWorkspace, clearTenantWorkspace } from '../../core/workspace.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import type { IAgent } from '../../types/index.js';

const ACME = 'acme.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const ROW: RowStamp = { grants: null, runId: null, writtenBy: null, untrusted: false };
const SCOPE = { type: 'context' as const, id: '' };
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const product = (n: number): string => `https://${ACME}/admin/api/2025-10/products/${String(n)}.json`;

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let containment: Containment;
let ledger: BulkLedger;
let data: DataStore;
let flags: Map<string, number>;
let isolated: boolean;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-ds-read-tools-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  const mirror = new ContainmentMirror(mirrorDb);
  containment = new Containment(engineDb.getDb(), mirror);
  ledger = new BulkLedger(engineDb, mirror);
  isolated = true;
  flags = new Map([['shop-chat', 0], ['clean-chat', 0]]);
  data = new DataStore(join(dir, 'datastore.db'));
  data.setStampGate({
    containment: () => containment,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
    }),
    isolated: () => isolated,
  });
  mkdirSync(join(dir, 'workspace'));
  setTenantWorkspace(join(dir, 'workspace'));
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  // A table the contained chat staged: two product edits at its store.
  data.createCollection({ name: 'staged', scope: SCOPE, columns: [{ name: 'target', type: 'string' }, { name: 'status', type: 'string' }], uniqueKey: ['target'] }, chat('shop-chat'));
  data.insertRecords({ collection: 'staged', records: [{ target: product(1), status: 'draft' }, { target: product(2), status: 'draft' }], stamp: ROW }, chat('shop-chat'));
  data.createCollection({ name: 'clean_list', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }], uniqueKey: ['sku'] }, { kind: 'owner' });
});
afterEach(() => {
  clearTenantWorkspace();
  data.close();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

function agentFor(threadId: string | undefined): IAgent {
  return {
    toolContext: { bulkLedger: ledger, dataStore: data, artifactStore: null, containment },
    currentThreadId: threadId, principal: OWNER_PRINCIPAL,
  } as unknown as IAgent;
}
const holdsX = (threadId: string): boolean => containment.holdsStamp(threadId, [{ ...X, host: ACME }]);
const markErasure = (): void => {
  engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-x', 'api', 'shop-x', 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run();
};

describe('data_store_query', () => {
  it('contains a clean chat for the stamp before it shows the rows', async () => {
    const out = await dataStoreQueryTool.handler({ collection: 'staged' }, agentFor('clean-chat'));
    expect(out).toContain(product(1));
    expect(holdsX('clean-chat')).toBe(true);
    expect(flags.get('clean-chat')).toBe(1);
  });

  it('answers a refusal alone, with no row, when the connection is being erased', async () => {
    markErasure();
    const out = await dataStoreQueryTool.handler({ collection: 'staged' }, agentFor('clean-chat'));
    expect(out).toMatch(/^A store connection whose data this table holds is being removed/);
    expect(out).not.toContain('products/1');
    expect(holdsX('clean-chat')).toBe(false);
  });

  it('refuses a run without a chat', async () => {
    const out = await dataStoreQueryTool.handler({ collection: 'staged' }, agentFor(undefined));
    expect(out).toMatch(/does not exist, or it holds data read through a store connection and can only be read in a chat/);
    expect(out).not.toContain('products/1');
  });
});

describe('data_store_list', () => {
  it('shows the stamped table to the chat that holds its stamp, not to a clean chat, and contains nobody', async () => {
    expect(await dataStoreListTool.handler({}, agentFor('shop-chat'))).toContain('**staged**');
    const clean = await dataStoreListTool.handler({}, agentFor('clean-chat'));
    expect(clean).toContain('**clean_list**');
    expect(clean).not.toContain('staged');
    expect(containment.isContained({ threadId: 'clean-chat' })).toBe(false);
  });
});

describe('bulk_plan over a stamped table', () => {
  const plan = (agent: IAgent): Promise<string> =>
    bulkPlanAnswer({ target_system: 'http', target_host: ACME, source_collection: 'staged' } as unknown as Parameters<typeof bulkPlanTool.handler>[0], agent);

  it('contains the planning chat for the stamp, since the dry run shows it what it read', async () => {
    await plan(agentFor('clean-chat')).catch(() => undefined);
    expect(holdsX('clean-chat')).toBe(true);
    expect(flags.get('clean-chat')).toBe(1);
  });

  it('plans nothing without a chat, and says why', async () => {
    const before = (engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get() as { n: number }).n;
    const out = await plan(agentFor(undefined)).then((s) => s, (err: unknown) => (err instanceof Error ? err.message : String(err)));
    expect(out).toMatch(/does not exist, or it holds data read through a store connection and can only be read in a chat/);
    expect((engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get() as { n: number }).n).toBe(before);
  });
});
