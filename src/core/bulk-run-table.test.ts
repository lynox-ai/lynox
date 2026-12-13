import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';

// A data-store run's status names the table it changes, so the page can tell two runs on two
// tables apart. Every other system has no table, also where a collection was passed.

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-bulk-table-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});
afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = { key: 'B01', before: { absent: false as const, value: { sku: 'B01', preis_chf: 4.5 } }, after: { sku: 'B01', preis_chf: 4.8 } };

describe('a run names its table', () => {
  it('a data-store run carries its table in its status and in the list', () => {
    const id = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'data_store:sortiment', targetCollection: 'sortiment', targets: [row] }).id;
    expect(ledger.getStatus(id)?.targetCollection).toBe('sortiment');
    expect(ledger.listRuns(50).find((r) => r.id === id)?.targetCollection).toBe('sortiment');
  });

  it('a data-store plan a new planning drops is named by its table', () => {
    const plan = () => ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, ownerWatching: true, targetSystem: 'data_store', scope: 'data_store:sortiment', targetCollection: 'sortiment', targets: [row] });
    const first = plan().id;
    let dropped: { id: string; targetCollection: string | null }[] = [];
    for (let i = 0; i < 12 && dropped.length === 0; i++) dropped = plan().dropped;
    expect(dropped.find((d) => d.id === first)?.targetCollection).toBe('sortiment');
  });

  it('a workspace run has none, even with a collection passed', () => {
    const id = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'workspace', targetCollection: 'sortiment',
      targets: [{ key: 'a.txt', before: { absent: false, value: 'x' }, after: 'y' }] }).id;
    expect(ledger.getStatus(id)?.targetCollection).toBeNull();
  });
});
