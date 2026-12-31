import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:net';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import {
  RESTORE_STAMPED_REFUSAL,
  SHELL_STAMPED_REFUSAL_MANAGED,
  SHELL_STAMPED_REFUSAL_SELF_HOST,
  stampedDataInDbBytes,
  stampedDataOnDisk,
} from './stamped-presence.js';
import { bashTool } from '../tools/builtin/bash.js';
import { isDangerous } from '../tools/permission-guard.js';
import { isToolSoftFailure, type ToolSoftFailure } from './tool-soft-failure.js';
import { BackupManager } from './backup.js';
import { MigrationExporter } from './migration-export.js';
import { MigrationImporter } from './migration-import.js';
import { generateEphemeralKeypair, serializePublicKey, deserializePublicKey, deriveTransferKey } from './migration-crypto.js';
import { resetShellIsolationForTest, setShellIsolationForTest, type ShellIsolation, type SidecarRoot } from './shell-isolation.js';
import { _resetWorkspaceAccess } from './workspace-access.js';
import { EngineDb } from './engine-db.js';
import { Containment, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { DataStore } from './data-store.js';
import { ArtifactStore } from './artifact-store.js';
import type { StampedLeftOut } from './stamped-copy.js';

/**
 * Backups and bundles made by an engine from before they left stamped data out (`stamped-copy.ts`):
 * they carry it, and the restore and the import still have to refuse them.
 */
class EarlierBackupManager extends BackupManager {
  protected override stripStampedCopy(): StampedLeftOut { return { tables: 0, cards: 0 }; }
}
class EarlierMigrationExporter extends MigrationExporter {
  protected override stripStampedCopy(): StampedLeftOut { return { tables: 0, cards: 0 }; }
}

const LOCAL = { kind: 'local' } as ShellIsolation;
const SIDECAR_ANCHOR = { kind: 'anchor', fd: -1, pathBuf: Buffer.from('/workspace') } as unknown as SidecarRoot['anchor'];
const SIDECAR: ShellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: { mode: 'sidecar', anchor: SIDECAR_ANCHOR, label: '/workspace' } };

let tmp = '';
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-stamped-noiso-')));
  for (const k of ['LYNOX_DATA_DIR', 'LYNOX_DIR', 'LYNOX_WORKSPACE_ROOT', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE']) saved[k] = process.env[k];
  delete process.env['LYNOX_DIR'];
  delete process.env['LYNOX_WORKSPACE_ROOT'];
  delete process.env['LYNOX_BILLING_TIER'];
  delete process.env['LYNOX_MANAGED_MODE'];
  _resetWorkspaceAccess();
});

afterEach(() => {
  resetShellIsolationForTest();
  _resetWorkspaceAccess();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(tmp, { recursive: true, force: true });
});

/** A database at `path` in WAL mode, as the data store keeps it, with `sql` run in it. */
function dbWith(path: string, sql: string): void {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(sql);
  db.close();
}
const STAMP_ROW = "CREATE TABLE collection_stamps (name TEXT, stamp_json TEXT); INSERT INTO collection_stamps VALUES ('orders', '[]');";
const SCRUB_ROW = "CREATE TABLE stamp_scrub_owed (since TEXT); INSERT INTO stamp_scrub_owed VALUES ('2026-12-18');";
const CLEAN_TABLES = "CREATE TABLE collection_stamps (name TEXT, stamp_json TEXT); CREATE TABLE stamp_scrub_owed (since TEXT); CREATE TABLE notes (t TEXT); INSERT INTO notes VALUES ('x');";
const CARD_ROW = "CREATE TABLE keyword_cards (id TEXT, stamp_json TEXT NOT NULL); INSERT INTO keyword_cards VALUES ('c1', '[{\"kind\":\"shopify\"}]');";

/** A data dir with the given parts, named without `.lynox`. */
function dataDir(parts: { datastore?: string; engine?: string; reports?: boolean } = {}): string {
  const dir = join(tmp, 'store-data');
  mkdirSync(dir, { recursive: true });
  if (parts.datastore !== undefined) dbWith(join(dir, 'datastore.db'), parts.datastore);
  if (parts.engine !== undefined) dbWith(join(dir, 'engine.db'), parts.engine);
  if (parts.reports === true) {
    mkdirSync(join(dir, 'artifacts-contained', 'versions'), { recursive: true });
    writeFileSync(join(dir, 'artifacts-contained', 'a1b2c3d4.html'), '<p>report</p>');
    writeFileSync(join(dir, 'artifacts-contained', 'index.json'), JSON.stringify([{ id: 'a1b2c3d4', title: 'Report' }]));
  }
  return dir;
}

/** Every entry below `dir`, with the hash of each file's bytes: equal means nothing was written. */
function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) { out[relative(dir, p)] = 'dir'; walk(p); }
      else out[relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

describe('stampedDataOnDisk', () => {
  it('is false for a clean data dir: no files, clean tables, an empty report directory', () => {
    expect(stampedDataOnDisk(dataDir())).toBe(false);
    const dir = dataDir({ datastore: CLEAN_TABLES, engine: 'CREATE TABLE keyword_cards (id TEXT, stamp_json TEXT NOT NULL);' });
    mkdirSync(join(dir, 'artifacts-contained'));
    expect(stampedDataOnDisk(dir)).toBe(false);
  });

  it.each([
    ['a stamp record', { datastore: STAMP_ROW }],
    ['a drop whose pages are not yet wiped', { datastore: SCRUB_ROW }],
    ['a stamped report', { reports: true }],
    ['a keyword card', { engine: CARD_ROW }],
  ])('is true for %s alone', (_what, parts) => {
    expect(stampedDataOnDisk(dataDir(parts))).toBe(true);
  });

  it('is false for a report directory as the store leaves it after erasing every report: an empty index and an empty versions/', () => {
    const dir = dataDir();
    mkdirSync(join(dir, 'artifacts-contained', 'versions'), { recursive: true });
    writeFileSync(join(dir, 'artifacts-contained', 'index.json'), '[]');
    expect(stampedDataOnDisk(dir)).toBe(false);
  });

  it.each([
    ['an index with an entry', (d: string) => writeFileSync(join(d, 'index.json'), '[{"id":"a1b2c3d4"}]')],
    ['an index that cannot be read', (d: string) => writeFileSync(join(d, 'index.json'), '[{')],
    ['an index that is not a list', (d: string) => writeFileSync(join(d, 'index.json'), '{}')],
    ['a report file without an entry', (d: string) => writeFileSync(join(d, 'a1b2c3d4.html'), 'x')],
    ['a version file', (d: string) => writeFileSync(join(d, 'versions', 'a1b2c3d4.v1.html'), 'x')],
    ['a leftover of a write', (d: string) => writeFileSync(join(d, '.index.json.tmp'), '[]')],
  ])('is true for a report directory with %s', (_what, plant) => {
    const dir = dataDir();
    const reports = join(dir, 'artifacts-contained');
    mkdirSync(join(reports, 'versions'), { recursive: true });
    writeFileSync(join(reports, 'index.json'), '[]');
    plant(reports);
    expect(stampedDataOnDisk(dir)).toBe(true);
  });

  it.each([
    ['a view', 'CREATE TABLE t (x); INSERT INTO t VALUES (1); CREATE VIEW collection_stamps AS SELECT x FROM t WHERE 0;'],
    ['an index', 'CREATE TABLE t (x); CREATE INDEX stamp_scrub_owed ON t (x);'],
  ])('is true for a data store where %s takes the name of a stamp table, though it has no row', (_what, sql) => {
    expect(stampedDataOnDisk(dataDir({ datastore: sql }))).toBe(true);
  });

  it('is true for a data store that cannot be read to tell', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'datastore.db'), 'not a database at all, just text long enough to be read');
    expect(stampedDataOnDisk(dir)).toBe(true);
  });

  it('is true for an engine.db that cannot be read to tell', () => {
    const dir = dataDir();
    writeFileSync(join(dir, 'engine.db'), 'not a database at all, just text long enough to be read');
    expect(stampedDataOnDisk(dir)).toBe(true);
  });

  it('reads the bytes of a WAL-mode store in memory: stamped true, clean false, garbage true', () => {
    const dir = dataDir({ datastore: STAMP_ROW });
    const stampedBytes = readFileSync(join(dir, 'datastore.db'));
    expect(stampedBytes[18]).toBe(2);
    expect(stampedDataInDbBytes(stampedBytes)).toBe(true);
    expect(stampedBytes[18]).toBe(2);
    rmSync(dir, { recursive: true });
    const clean = dataDir({ datastore: CLEAN_TABLES });
    expect(stampedDataInDbBytes(readFileSync(join(clean, 'datastore.db')))).toBe(false);
    expect(stampedDataInDbBytes(Buffer.from('garbage'))).toBe(true);
  });
});

describe('bash on an instance without shell isolation', () => {
  const localAgent = { toolContext: { shellIsolation: { kind: 'local' } } } as never;

  /** The command's output, or its refusal; the caller asserts which, so a run that was not refused fails in the test. */
  async function outcome(call: Promise<string>): Promise<string | ToolSoftFailure> {
    try {
      return await call;
    } catch (err: unknown) {
      if (!isToolSoftFailure(err)) throw err;
      return err;
    }
  }

  it('refuses any command with the self-host text and runs nothing, also while only the reports are left', async () => {
    const dir = dataDir({ datastore: STAMP_ROW, reports: true });
    process.env['LYNOX_DATA_DIR'] = dir;
    const marker = join(tmp, 'ran');
    for (const command of ['true', 'echo hi', 'ls /']) {
      const err = await outcome(bashTool.handler({ command: `${command}; touch ${marker}` }, localAgent));
      expect(err).toMatchObject({ agentVisibleResult: SHELL_STAMPED_REFUSAL_SELF_HOST });
    }
    expect(existsSync(marker)).toBe(false);

    // The rows go; the reports are still there, so the shell stays off.
    const db = new Database(join(dir, 'datastore.db'));
    db.exec('DELETE FROM collection_stamps');
    db.close();
    expect(isToolSoftFailure(await outcome(bashTool.handler({ command: `touch ${marker}` }, localAgent)))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('runs again, without a restart, once the real erasure of the store connection took its tables and reports', async () => {
    const dir = dataDir();
    process.env['LYNOX_DATA_DIR'] = dir;
    const X = { kind: 'api', connectionId: 'shop-x' } as const;
    const shopChat: StampAccess = { kind: 'chat', threadId: 'shop-chat' };
    const engineDb = new EngineDb(join(dir, 'engine.db'), '');
    const mirrorDb = new Database(':memory:');
    mirrorDb.exec(HISTORY_MARKERS_DDL);
    const containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
    let isolated = true;
    const flags = new Map([['shop-chat', 0]]);
    const gate = {
      containment: () => containment,
      threadStore: () => ({
        getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
        updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
      }),
      isolated: () => isolated,
    };
    const ds = new DataStore(join(dir, 'datastore.db'));
    ds.setStampGate(gate);
    const reports = new ArtifactStore(join(dir, 'artifacts'));
    reports.setStampGate(gate);
    const marker = join(tmp, 'ran');
    try {
      // Written while the shell was isolated; then the isolation is turned off.
      containment.contain({ kind: 'thread', id: 'shop-chat' }, X, 'acme.myshopify.com');
      ds.createCollection({ name: 'shop_report', scope: { type: 'context', id: '' }, columns: [{ name: 'sku', type: 'string' }], uniqueKey: ['sku'] }, shopChat);
      ds.insertRecords({ collection: 'shop_report', records: [{ sku: 'A-1' }], stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, shopChat);
      reports.save({ title: 'Report', content: '# Sales by product', type: 'markdown' }, shopChat);
      isolated = false;
      expect(isToolSoftFailure(await outcome(bashTool.handler({ command: `touch ${marker}` }, localAgent)))).toBe(true);

      // The tables go, with the scrub of their freed pages, which clears the owed scrub in the same call.
      expect(ds.dropStampedFor(X)).toBe(1);
      const check = new Database(join(dir, 'datastore.db'), { readonly: true });
      expect(check.prepare('SELECT count(*) AS n FROM stamp_scrub_owed').get()).toEqual({ n: 0 });
      expect(check.prepare('SELECT count(*) AS n FROM collection_stamps').get()).toEqual({ n: 0 });
      check.close();
      expect(isToolSoftFailure(await outcome(bashTool.handler({ command: `touch ${marker}` }, localAgent)))).toBe(true);
      expect(existsSync(marker)).toBe(false);

      // The reports go; the store keeps its empty index and versions/.
      expect(reports.eraseStampedFor(X, () => {})).toBe(1);
      expect(readFileSync(join(dir, 'artifacts-contained', 'index.json'), 'utf-8').trim()).toBe('[]');
      expect(await bashTool.handler({ command: `touch ${marker}; echo ran` }, localAgent)).toBe('ran\n');
      expect(existsSync(marker)).toBe(true);
    } finally {
      ds.close();
      engineDb.close();
      mirrorDb.close();
    }
  });

  it('refuses with the managed text when a tier is set', async () => {
    process.env['LYNOX_DATA_DIR'] = dataDir({ engine: CARD_ROW });
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    const err = await outcome(bashTool.handler({ command: 'true' }, localAgent));
    expect(err).toMatchObject({ agentVisibleResult: SHELL_STAMPED_REFUSAL_MANAGED });
  });

  it('runs a command over a clean data dir', async () => {
    process.env['LYNOX_DATA_DIR'] = dataDir({ datastore: CLEAN_TABLES });
    expect(await bashTool.handler({ command: 'echo ok' }, localAgent)).toBe('ok\n');
  });

  describe('with the shell sidecar', () => {
    let server: Server | null = null;
    afterEach(async () => {
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    });

    it('does not apply: the command goes to the sidecar', async () => {
      process.env['LYNOX_DATA_DIR'] = dataDir({ datastore: STAMP_ROW, reports: true });
      const sock = join(tmp, 'exec.sock');
      const seen: string[] = [];
      server = createServer((s) => {
        let buf = '';
        s.on('data', (d) => {
          buf += d.toString('utf8');
          if (buf.includes('\n')) {
            seen.push(buf.slice(0, buf.indexOf('\n')));
            s.end('{"t":"out","d":"there\\n"}\n' + JSON.stringify({ t: 'exit', code: 0, signal: null, timedOut: false }) + '\n');
          }
        });
      });
      await new Promise<void>((r) => server!.listen(sock, () => r()));
      const agent = { toolContext: { shellIsolation: { kind: 'sidecar', socket: sock, root: {} } } } as never;
      expect(await bashTool.handler({ command: 'echo there' }, agent)).toBe('there\n');
      expect(seen).toHaveLength(1);
    });
  });
});

describe('file tools and the databases that hold stamped data without shell isolation', () => {
  const MODES = [undefined, 'supervised', 'autonomous'] as const;
  const edit = (path: string) => ({ path, old_string: 'a', new_string: 'b' });

  it('bars read_file, write_file and edit_file on datastore.db, engine.db, the files beside them and their copies, in a data dir not named .lynox', () => {
    const dir = dataDir({ datastore: STAMP_ROW });
    process.env['LYNOX_DATA_DIR'] = dir;
    setShellIsolationForTest(LOCAL);
    const names = [
      'datastore.db', 'datastore.db-wal', 'datastore.db-shm', 'datastore.db-journal', 'DataStore.DB',
      'engine.db', 'engine.db-wal', 'ENGINE.db',
      // Copies: a backup, the copy a backup check makes, an export while it is made, a staged import.
      join('backups', '2026-12-18T00-00-00', 'datastore.db'), join('backups', '2026-12-18T00-00-00', 'engine.db'),
      join('backup-check', 'datastore.db'), join('export-staging', 'x1', 'datastore.db.snapshot'),
      join('.rekey-a1b2', 'engine.db'),
      'datastore.db.migration-tmp',
    ];
    for (const name of names) {
      for (const mode of MODES) {
        expect(isDangerous('read_file', { path: join(dir, name) }, mode)).toContain('[BLOCKED');
        expect(isDangerous('write_file', { path: join(dir, name), content: 'x' }, mode)).toContain('[BLOCKED');
        expect(isDangerous('edit_file', edit(join(dir, name)), mode)).toContain('[BLOCKED');
      }
    }
    expect(isDangerous('read_file', { path: join(dir, 'sub', '..', 'datastore.db') })).toContain('[BLOCKED');
  });

  it('bars batch_files over the data dir or above it, and a move into it', () => {
    const dir = dataDir({ reports: true });
    process.env['LYNOX_DATA_DIR'] = dir;
    setShellIsolationForTest(LOCAL);
    for (const directory of [dir, tmp]) {
      expect(isDangerous('batch_files', { directory, pattern: '*.db', operation: 'rename', rename_pattern: 'x-$1' }, 'supervised')).toContain('[BLOCKED');
    }
    expect(isDangerous('batch_files', { directory: join(tmp, 'elsewhere'), pattern: '*', operation: 'move', destination: dir }, 'supervised')).toContain('[BLOCKED');
    for (const copies of [join(dir, 'backups'), join(dir, 'backups', '2026-12-18T00-00-00'), join(dir, 'export-staging')]) {
      expect(isDangerous('batch_files', { directory: copies, pattern: '*.db', operation: 'rename', rename_pattern: 'x-$1' }, 'supervised')).toContain('[BLOCKED');
      expect(isDangerous('batch_files', { directory: join(tmp, 'elsewhere'), pattern: '*', operation: 'move', destination: copies }, 'supervised')).toContain('[BLOCKED');
    }
  });

  it('does not bar a file elsewhere in the data dir, a workspace file named like a database, nor batch_files in the workspace', () => {
    const dir = dataDir({ datastore: STAMP_ROW });
    process.env['LYNOX_DATA_DIR'] = dir;
    setShellIsolationForTest(LOCAL);
    expect(isDangerous('read_file', { path: join(dir, 'memory', 'notes.md') }, 'supervised') ?? '').not.toContain('[BLOCKED');
    expect(isDangerous('read_file', { path: join(tmp, 'elsewhere', 'datastore.db') }, 'supervised') ?? '').not.toContain('[BLOCKED');
    // Files of the user's in the workspace whose names only start like a database.
    for (const name of ['engine.db.csv', 'datastore.db-export', 'engine.db']) {
      const path = join(dir, 'workspace', name);
      expect(isDangerous('read_file', { path }, 'supervised') ?? '').not.toContain('[BLOCKED');
      expect(isDangerous('write_file', { path, content: 'x' }, 'supervised') ?? '').not.toContain('[BLOCKED');
      expect(isDangerous('edit_file', { path, old_string: 'a', new_string: 'b' }, 'supervised') ?? '').not.toContain('[BLOCKED');
    }
    // The lock holds meanwhile: the database itself stays barred.
    expect(isDangerous('read_file', { path: join(dir, 'datastore.db') }, 'supervised')).toContain('[BLOCKED');
    expect(isDangerous('batch_files', { directory: join(dir, 'workspace', 'reports'), pattern: '*.md', operation: 'rename', rename_pattern: 'x-$1' }, 'supervised') ?? '').not.toContain('[BLOCKED');
  });

  it('does not bar datastore.db over a clean data dir, nor with the shell sidecar', () => {
    const dir = dataDir({ datastore: CLEAN_TABLES });
    process.env['LYNOX_DATA_DIR'] = dir;
    setShellIsolationForTest(LOCAL);
    expect(isDangerous('read_file', { path: join(dir, 'datastore.db') }, 'supervised') ?? '').not.toContain('[BLOCKED');
    dbWith(join(dir, 'datastore.db'), "INSERT INTO collection_stamps VALUES ('orders', '[]');");
    expect(isDangerous('read_file', { path: join(dir, 'datastore.db') }, 'supervised')).toContain('[BLOCKED');
    setShellIsolationForTest(SIDECAR);
    expect(isDangerous('read_file', { path: join(dir, 'datastore.db') }, 'supervised') ?? '').not.toContain('[BLOCKED');
  });
});

describe('backup restore of stamped tables onto an instance without shell isolation', () => {
  /** A backup an earlier engine made of a source data dir whose data store holds `datastore`, restored by a manager of `target`. */
  async function backupOf(datastore: string, encrypt: boolean, engine?: string): Promise<{ path: string; target: string; restore: () => ReturnType<BackupManager['restoreBackup']> }> {
    const key = encrypt ? 'a-vault-key-for-the-stamped-restore-test' : null;
    const src = join(tmp, 'src');
    mkdirSync(join(src, 'memory'), { recursive: true });
    writeFileSync(join(src, 'memory', 'note.md'), 'from the backup');
    dbWith(join(src, 'datastore.db'), datastore);
    if (engine !== undefined) dbWith(join(src, 'engine.db'), engine);
    const backupDir = join(tmp, 'backups');
    process.env['LYNOX_DATA_DIR'] = src;
    const created = await new EarlierBackupManager(src, { backupDir, retentionDays: 30, encrypt }, key).createBackup();
    expect(created.success).toBe(true);
    const target = join(tmp, 'target');
    mkdirSync(join(target, 'memory'), { recursive: true });
    writeFileSync(join(target, 'memory', 'note.md'), 'the target before');
    writeFileSync(join(target, 'config.json'), '{}');
    process.env['LYNOX_DATA_DIR'] = target;
    _resetWorkspaceAccess();
    const m = new BackupManager(target, { backupDir, retentionDays: 30, encrypt }, key);
    return { path: created.path, target, restore: () => m.restoreBackup(created.path, { allowUnverified: true }) };
  }

  it.each([['plain', false], ['encrypted', true]] as const)('refuses a %s backup with stamped tables, with the code and the text, and changes nothing', async (_kind, encrypt) => {
    const { target, restore } = await backupOf(STAMP_ROW, encrypt);
    setShellIsolationForTest(LOCAL);
    const before = treeOf(target);
    const result = await restore();
    expect(result.success).toBe(false);
    expect(result.code).toBe('stamped_without_isolation');
    expect(result.error).toBe(RESTORE_STAMPED_REFUSAL);
    expect(result.pre_restore_backup_path).toBe('');
    expect(treeOf(target)).toEqual(before);
  });

  it('refuses a backup whose only stamp is a drop not yet wiped', async () => {
    const { target, restore } = await backupOf(SCRUB_ROW, false);
    setShellIsolationForTest(LOCAL);
    const before = treeOf(target);
    expect((await restore()).code).toBe('stamped_without_isolation');
    expect(treeOf(target)).toEqual(before);
  });

  it.each([['plain', false], ['encrypted', true]] as const)('refuses a %s backup whose engine.db holds a keyword card, and changes nothing', async (_kind, encrypt) => {
    const { target, restore } = await backupOf(CLEAN_TABLES, encrypt, CARD_ROW);
    setShellIsolationForTest(LOCAL);
    const before = treeOf(target);
    const result = await restore();
    expect(result.code).toBe('stamped_without_isolation');
    expect(result.error).toBe(RESTORE_STAMPED_REFUSAL);
    expect(treeOf(target)).toEqual(before);
  });

  it('restores a clean backup as before', async () => {
    const { target, restore } = await backupOf(CLEAN_TABLES, false);
    setShellIsolationForTest(LOCAL);
    const result = await restore();
    expect(result.success).toBe(true);
    expect(readFileSync(join(target, 'memory', 'note.md'), 'utf-8')).toBe('from the backup');
  });

  it('restores the stamped backup with the shell sidecar', async () => {
    const { target, restore } = await backupOf(STAMP_ROW, false);
    setShellIsolationForTest(SIDECAR);
    const result = await restore();
    expect(result.success).toBe(true);
    expect(readFileSync(join(target, 'memory', 'note.md'), 'utf-8')).toBe('from the backup');
  });
});

describe('migration import of stamped tables onto an instance without shell isolation', () => {
  const SRC_KEY = 'a-src-vault-key-for-the-stamped-import';
  const DST_KEY = 'a-dst-vault-key-for-the-stamped-import';

  /** A finished transfer, exported by an earlier engine, of a source whose data store holds `datastore` into a fresh target. */
  function transfer(datastore: string, engine?: string): { importer: MigrationImporter; dst: string } {
    const src = join(tmp, 'src');
    const dst = join(tmp, 'dst');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
    dbWith(join(src, 'datastore.db'), datastore);
    if (engine !== undefined) dbWith(join(src, 'engine.db'), engine);
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(dst, 'config.json'), '{}');
    const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: DST_KEY });
    const sh = importer.startHandshake('e'.repeat(64));
    const kp = generateEphemeralKeypair();
    const key = deriveTransferKey(kp.privateKey, deserializePublicKey(sh.serverPubKey), Buffer.from(sh.challengeNonce, 'hex'));
    importer.completeHandshake(serializePublicKey(kp.publicKey));
    const result = new EarlierMigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY }).export(key);
    expect(result.manifest.chunks.some(c => c.name.split(':')[0] === 'datastore.db')).toBe(true);
    importer.setManifest(result.manifest);
    for (const c of result.chunks) importer.receiveChunk(c);
    return { importer, dst };
  }

  it.each([['a stamp record', STAMP_ROW], ['a drop not yet wiped', SCRUB_ROW]])('refuses a bundle with %s, leaves no staged copy and changes nothing', (_what, datastore) => {
    const { importer, dst } = transfer(datastore);
    setShellIsolationForTest(LOCAL);
    const before = treeOf(dst);
    expect(() => importer.restore()).toThrow(RESTORE_STAMPED_REFUSAL);
    expect(readdirSync(dst).filter(n => n.includes('migration-tmp'))).toEqual([]);
    expect(treeOf(dst)).toEqual(before);
  });

  it('refuses a bundle whose engine.db holds a keyword card, and says so before the restore', () => {
    const { importer, dst } = transfer(CLEAN_TABLES, CARD_ROW);
    setShellIsolationForTest(LOCAL);
    expect(importer.bundleCarriesStampedData()).toBe(true);
    const before = treeOf(dst);
    expect(() => importer.restore()).toThrow(RESTORE_STAMPED_REFUSAL);
    expect(treeOf(dst)).toEqual(before);
  });

  it('judges every image staging would write: a second whole image of the store under another name counts', () => {
    const { importer } = transfer(CLEAN_TABLES);
    const session = (importer as unknown as { session: { manifest: { chunks: Array<{ name: string; seq: number; type: string }> }; receivedChunks: Map<number, Buffer> } }).session;
    expect(importer.bundleCarriesStampedData()).toBe(false);
    // A clean image as part0 and a stamped one under a name staging writes whole, to the same path.
    const chunk = session.manifest.chunks.find(c => c.name === 'datastore.db')!;
    const stampedSrc = join(tmp, 'stamped-image.db');
    dbWith(stampedSrc, STAMP_ROW);
    const db = new Database(stampedSrc);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    chunk.name = 'datastore.db:part0';
    const extraSeq = Math.max(...session.manifest.chunks.map(c => c.seq)) + 1;
    session.manifest.chunks.push({ ...chunk, name: 'datastore.db:x', seq: extraSeq });
    session.receivedChunks.set(extraSeq, readFileSync(stampedSrc));
    expect(importer.bundleCarriesStampedData()).toBe(true);
  });

  it('imports a clean bundle as before', () => {
    const { importer, dst } = transfer(CLEAN_TABLES);
    setShellIsolationForTest(LOCAL);
    expect(importer.restore().databasesRestored).toContain('datastore.db');
    expect(existsSync(join(dst, 'datastore.db'))).toBe(true);
  });

  it('imports the stamped bundle with the shell sidecar', () => {
    const { importer } = transfer(STAMP_ROW);
    setShellIsolationForTest(SIDECAR);
    expect(importer.restore().databasesRestored).toContain('datastore.db');
  });
});

