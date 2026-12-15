import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bulkPlanAnswer, bulkPlanTool } from './bulk.js';
import { EngineDb } from '../../core/engine-db.js';
import { DataStore } from '../../core/data-store.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import type { PlannedTarget } from '../../core/bulk-ledger.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { setTenantWorkspace, clearTenantWorkspace } from '../../core/workspace.js';
import type { IAgent, MemoryScopeRef } from '../../types/index.js';
import { TEST_STAMP } from '../../../tests/helpers/row-stamp.js';

/**
 * A judged plan keeps a refused target only with its key and reason: its page reads verdicts, not
 * plans. The data-store planner hands a judged source no refused value today, so the planner is
 * wrapped here to add one refused target that carries a row, a name and a value, and the run must
 * store none of them. The same target on a plan without a judge keeps all three (the control).
 */

const MARK = 'ZXQ-REFUSED-MARK';
const refused = {
  key: 'S9', invalid: 'unknown_column', rejected: { field: 'colour', value: `${MARK}-value` },
  before: { absent: false, value: { sku: 'S9', price: 10 } }, title: `${MARK}-name`,
} as unknown as PlannedTarget;

vi.mock('../../core/bulk-plan.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../core/bulk-plan.js')>();
  return { ...real, planDataStore: (...args: Parameters<typeof real.planDataStore>) => [...real.planDataStore(...args), refused] };
});

const scope: MemoryScopeRef = { type: 'context', id: 'bulk-judged-refused-test' };
let dir: string;
let ws: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let store: DataStore;

function agent(): IAgent {
  return { toolContext: { bulkLedger: ledger, dataStore: store }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent;
}

function runIdOf(result: string): string {
  const m = /Bulk run ([0-9a-f-]{36})/.exec(result);
  if (!m) throw new Error(`no run id in: ${result}`);
  return m[1]!;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-judged-refused-')));
  ws = join(dir, 'workspace');
  mkdirSync(ws);
  setTenantWorkspace(ws);
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  store = new DataStore(join(dir, 'datastore.db'));
  store.createCollection({
    name: 'products', scope, uniqueKey: ['sku'],
    columns: [{ name: 'sku', type: 'string' }, { name: 'price', type: 'number' }],
  }, { kind: 'owner' });
  store.insertRecords({ collection: 'products', records: [{ sku: 'S1', price: 10 }], stamp: TEST_STAMP }, { kind: 'owner' });
});

afterEach(() => {
  try {
    clearTenantWorkspace();
    engineDb.close();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('a judged data-store plan', () => {
  it('stores a refused target with its key and reason only, where a plan without a judge keeps its row, name and value', async () => {
    writeFileSync(join(ws, 'judged.json'), JSON.stringify([{ target: 'S1' }]));
    const judged = await bulkPlanAnswer({
      target_system: 'data_store', target_collection: 'products', source_file: 'judged.json',
      judge: { rule: 'raise the price by one', schema: { price: { type: 'number' } } },
    } as unknown as Parameters<typeof bulkPlanTool.handler>[0], agent());
    const s9 = ledger.getPreview(runIdOf(judged)).find((t) => t.key === 'S9')!;
    expect(s9).toMatchObject({ change: 'invalid', error: 'unknown_column' });
    expect(s9.rejected).toBeUndefined();
    expect(JSON.stringify(s9)).not.toContain(MARK);
    expect(s9.before ?? null).toBeNull();

    // Control: without a judge the same refused target keeps what the wrapper gave it.
    writeFileSync(join(ws, 'plain.json'), JSON.stringify([{ target: 'S1', after: { price: 11 } }]));
    const plain = await bulkPlanAnswer({ target_system: 'data_store', target_collection: 'products', source_file: 'plain.json' }, agent());
    const kept = ledger.getPreview(runIdOf(plain)).find((t) => t.key === 'S9')!;
    expect(kept).toMatchObject({ change: 'invalid', title: `${MARK}-name`, rejected: { field: 'colour', value: `${MARK}-value` } });
    expect(kept.before).toEqual({ absent: false, value: { sku: 'S9', price: 10 } });
  });
});
