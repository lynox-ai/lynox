/**
 * Every entry a running store leaves in the data dir has a row in the data-dir inventory, so
 * none of them falls to the erasure as an entry it does not know (`classifyEntry` → unknown),
 * and none is carried or left out by chance. Pinned on the stamped directory, which the source
 * scan of `data-dir-coverage.test.ts` missed while its path was built from the first directory's
 * name: the backup did not carry it, the archive left it out unannounced, and the erasure asked
 * the owner about it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { ArtifactStore } from './artifact-store.js';
import { DATA_DIR_INVENTORY, BACKUP_COPY_DIRS, MIGRATE_DIRS } from './data-dir-inventory.js';
import { classifyEntry } from './data-dir-erase.js';
import { STAMPED_DIRS } from './stamped-paths.js';

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let saved: string | undefined;

beforeEach(() => {
  saved = process.env['LYNOX_DATA_DIR'];
  dir = mkdtempSync(join(tmpdir(), 'lynox-dd-stamped-'));
  process.env['LYNOX_DATA_DIR'] = dir;
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
});
afterEach(() => {
  engineDb.close();
  mirrorDb.close();
  if (saved === undefined) delete process.env['LYNOX_DATA_DIR'];
  else process.env['LYNOX_DATA_DIR'] = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe('the stamped entries of the data dir', () => {
  it('a store that saved a clean and a stamped report leaves only entries the inventory declares', () => {
    const containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
    containment.contain({ kind: 'thread', id: 'shop-chat' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');
    const store = new ArtifactStore();
    store.setStampGate({
      containment: () => containment,
      threadStore: () => ({ getThread: () => ({ skip_extraction: 0 }) as never, updateThread: () => true as never }),
      isolated: () => true,
    });
    store.save({ title: 'KPIs', content: '<p>KPIs</p>', type: 'html' }, { kind: 'owner' });
    expect(store.save({ title: 'Shop report', content: '# Sales', type: 'markdown' }, { kind: 'chat', threadId: 'shop-chat' }).stamped).toBe(true);

    const declared = new Set(DATA_DIR_INVENTORY.map((e) => e.name));
    const entries = readdirSync(dir);
    expect(entries).toEqual(expect.arrayContaining(['artifacts', 'artifacts-contained']));
    // A SQLite database's own side files belong to its row.
    const rowOf = (e: string): string => e.replace(/-(wal|shm|journal)$/, '');
    expect(entries.filter((e) => !declared.has(rowOf(e)))).toEqual([]);
    expect(entries.filter((e) => classifyEntry(e).kind === 'unknown')).toEqual([]);
  });

  it('every stamped directory has a row that neither a backup nor a migration carries', () => {
    for (const name of STAMPED_DIRS) {
      const row = DATA_DIR_INVENTORY.find((e) => e.name === name);
      expect(row, name).toMatchObject({ kind: 'dir', backup: false, migrate: false });
      expect(BACKUP_COPY_DIRS, name).not.toContain(name);
      expect(MIGRATE_DIRS, name).not.toContain(name);
      expect(classifyEntry(name).kind, name).not.toBe('unknown');
    }
  });
});
