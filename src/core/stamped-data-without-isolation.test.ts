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
    mkdirSync(join(dir, 'artifacts-contained'), { recursive: true });
    writeFileSync(join(dir, 'artifacts-contained', 'index.json'), '{}');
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

  async function refusal(call: Promise<string>): Promise<ToolSoftFailure> {
    try {
      const r = await call;
      throw new Error(`expected a refusal, got: ${r}`);
    } catch (err: unknown) {
      if (!isToolSoftFailure(err)) throw err;
      return err;
    }
  }

  it('refuses any command with the self-host text and runs nothing, then runs again once the data is gone', async () => {
    const dir = dataDir({ datastore: STAMP_ROW, reports: true });
    process.env['LYNOX_DATA_DIR'] = dir;
    const marker = join(tmp, 'ran');
    for (const command of ['true', 'echo hi', 'ls /']) {
      const err = await refusal(bashTool.handler({ command: `${command}; touch ${marker}` }, localAgent));
      expect(err.agentVisibleResult).toBe(SHELL_STAMPED_REFUSAL_SELF_HOST);
    }
    expect(existsSync(marker)).toBe(false);

    // The owner erases the store connection's data: the rows and the reports go. No restart.
    const db = new Database(join(dir, 'datastore.db'));
    db.exec('DELETE FROM collection_stamps');
    db.close();
    await refusal(bashTool.handler({ command: `touch ${marker}` }, localAgent));
    expect(existsSync(marker)).toBe(false);
    rmSync(join(dir, 'artifacts-contained'), { recursive: true });
    expect(await bashTool.handler({ command: `touch ${marker}; echo ran` }, localAgent)).toBe('ran\n');
    expect(existsSync(marker)).toBe(true);
  });

  it('refuses with the managed text when a tier is set', async () => {
    process.env['LYNOX_DATA_DIR'] = dataDir({ engine: CARD_ROW });
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    const err = await refusal(bashTool.handler({ command: 'true' }, localAgent));
    expect(err.agentVisibleResult).toBe(SHELL_STAMPED_REFUSAL_MANAGED);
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

describe('file tools and the data store database without shell isolation', () => {
  const MODES = [undefined, 'supervised', 'autonomous'] as const;
  const edit = (path: string) => ({ path, old_string: 'a', new_string: 'b' });

  it('bars read_file, write_file and edit_file on datastore.db and the files beside it, in a data dir not named .lynox', () => {
    const dir = dataDir({ datastore: STAMP_ROW });
    process.env['LYNOX_DATA_DIR'] = dir;
    setShellIsolationForTest(LOCAL);
    for (const name of ['datastore.db', 'datastore.db-wal', 'datastore.db-shm', 'datastore.db-journal', 'DataStore.DB']) {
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
  /** A backup of a source data dir whose data store holds `datastore`, restored by a manager of `target`. */
  async function backupOf(datastore: string, encrypt: boolean): Promise<{ path: string; target: string; restore: () => ReturnType<BackupManager['restoreBackup']> }> {
    const key = encrypt ? 'a-vault-key-for-the-stamped-restore-test' : null;
    const src = join(tmp, 'src');
    mkdirSync(join(src, 'memory'), { recursive: true });
    writeFileSync(join(src, 'memory', 'note.md'), 'from the backup');
    dbWith(join(src, 'datastore.db'), datastore);
    const backupDir = join(tmp, 'backups');
    process.env['LYNOX_DATA_DIR'] = src;
    const created = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt }, key).createBackup();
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

  /** A finished transfer of a source whose data store holds `datastore` into a fresh target. */
  function transfer(datastore: string): { importer: MigrationImporter; dst: string } {
    const src = join(tmp, 'src');
    const dst = join(tmp, 'dst');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
    dbWith(join(src, 'datastore.db'), datastore);
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(dst, 'config.json'), '{}');
    const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: DST_KEY });
    const sh = importer.startHandshake('e'.repeat(64));
    const kp = generateEphemeralKeypair();
    const key = deriveTransferKey(kp.privateKey, deserializePublicKey(sh.serverPubKey), Buffer.from(sh.challengeNonce, 'hex'));
    importer.completeHandshake(serializePublicKey(kp.publicKey));
    const result = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY }).export(key);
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

