import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';

/**
 * The titles a run stored, read for the owner's access log: only for the keys asked for, and the
 * walk over the run's encrypted rows stops once every key asked for is found, so one page of the
 * log does not decrypt every target of a run that holds thousands.
 */

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
const RUN = 'run-titles';
const TARGETS = 50;
const key = (i: number): string => `gid://shopify/Product/${String(i)}`;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-titles-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  const db = engineDb.getDb();
  db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase) VALUES (?, 'h', 'https://shop.example.myshopify.com', 'restorable', 'previewed')`).run(RUN);
  const insert = db.prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, target_title) VALUES (?, ?, ?, 'unchanged', ?)`);
  for (let i = 0; i < TARGETS; i++) {
    // Every tenth target holds no title (an image, or read before titles were kept).
    insert.run(RUN, i, engineDb.enc(key(i)), i % 10 === 5 ? null : engineDb.enc(`Title ${String(i)}`));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('targetTitlesOf: the stored titles of the keys asked for, and no more', () => {
  it('stops at the key asked for: one early key decrypts that row and the one before it, never the rest', () => {
    const dec = vi.spyOn(engineDb, 'dec');
    const titles = ledger.targetTitlesOf(RUN, new Set([key(1)]));
    expect([...titles]).toEqual([[key(1), 'Title 1']]);
    // Key of seq 0, key of seq 1, title of seq 1.
    expect(dec).toHaveBeenCalledTimes(3);
  });

  it('returns each key asked for, stopping at the last of them', () => {
    const dec = vi.spyOn(engineDb, 'dec');
    const titles = ledger.targetTitlesOf(RUN, new Set([key(12), key(3)]));
    expect(new Map(titles)).toEqual(new Map([[key(3), 'Title 3'], [key(12), 'Title 12']]));
    // The keys of the twelve titled rows from seq 0 to 12 (5 holds no title), none past 12, and two titles.
    expect(dec).toHaveBeenCalledTimes(12 + 2);
  });

  it('decrypts no title but the ones asked for, even when a key is not in the run', () => {
    const dec = vi.spyOn(engineDb, 'dec');
    const titles = ledger.targetTitlesOf(RUN, new Set([key(2), 'gid://shopify/Product/999']));
    expect([...titles]).toEqual([[key(2), 'Title 2']]);
    // Every titled row's key walked (the missing key keeps the walk going), one title.
    expect(dec).toHaveBeenCalledTimes(TARGETS - TARGETS / 10 + 1);
  });

  it('names nothing for a target without a title, and reads nothing when no key is asked for', () => {
    expect(ledger.targetTitlesOf(RUN, new Set([key(5)])).size).toBe(0);
    const dec = vi.spyOn(engineDb, 'dec');
    expect(ledger.targetTitlesOf(RUN, new Set()).size).toBe(0);
    expect(dec).not.toHaveBeenCalled();
  });
});
