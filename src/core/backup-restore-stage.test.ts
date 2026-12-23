import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupManager, RESTORE_STAGE_SKIPPED } from './backup.js';
import { reloadConfig } from './config.js';
import { isRestoreStageName, isStageName, RESTORE_STAGE_PREFIX, STAGE_PREFIX } from './workspace-fd.js';
import { _resetWorkspaceAccess } from './workspace-access.js';

// The restore stages the data-dir set under a temp shape of its own, sweeps that shape before it
// stages, and leaves the generic stage shape that other writers use while they run alone.

const HEX24 = 'abcdef0123456789abcdef01';
const restoreTemp = `${RESTORE_STAGE_PREFIX}${HEX24}`;
const genericTemp = `${STAGE_PREFIX}${HEX24}`;

let tmp: string;
let data: string;
let backupDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-restore-stage-')));
  data = join(tmp, 'data');
  backupDir = join(tmp, 'backups');
  mkdirSync(join(data, 'memory'), { recursive: true });
  for (const k of ['LYNOX_DATA_DIR', 'LYNOX_DIR', 'LYNOX_WORKSPACE_ROOT']) saved[k] = process.env[k];
  process.env['LYNOX_DATA_DIR'] = data;
  delete process.env['LYNOX_DIR'];
  delete process.env['LYNOX_WORKSPACE_ROOT'];
  reloadConfig();
  _resetWorkspaceAccess();
});

afterEach(() => {
  _resetWorkspaceAccess();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  reloadConfig();
  rmSync(tmp, { recursive: true, force: true });
});

const manager = (): BackupManager => new BackupManager(data, { backupDir, retentionDays: 30, encrypt: false }, null);

describe('the shapes', () => {
  it('tells the restore temp from the generic stage temp', () => {
    expect(isRestoreStageName(restoreTemp)).toBe(true);
    expect(isStageName(restoreTemp)).toBe(false);
    expect(isStageName(genericTemp)).toBe(true);
    expect(isRestoreStageName(genericTemp)).toBe(false);
    expect(isRestoreStageName(`${restoreTemp}0`)).toBe(false);
    expect(isRestoreStageName(`x${restoreTemp}`)).toBe(false);
  });
});

describe('a restore temp left in a data-dir folder', () => {
  it('is removed by the next restore, a link of that shape too without touching its target, and no temp of the restore is left', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    expect(created.success, String(created.error)).toBe(true);
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    // What a crash between staging and the swap leaves behind.
    writeFileSync(join(data, 'memory', restoreTemp), 'leftover');
    const target = join(tmp, 'outside.txt');
    writeFileSync(target, 'outside');
    const linkName = `${RESTORE_STAGE_PREFIX}${'0'.repeat(24)}`;
    symlinkSync(target, join(data, 'memory', linkName));

    const done = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
    expect(existsSync(join(data, 'memory', restoreTemp))).toBe(false);
    expect(() => lstatSync(join(data, 'memory', linkName))).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('outside');
    expect(readdirSync(join(data, 'memory')).filter(isRestoreStageName)).toEqual([]);
  });

  it('leaves a folder of that shape alone, with what it holds', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    mkdirSync(join(data, 'memory', restoreTemp));
    writeFileSync(join(data, 'memory', restoreTemp, 'inside.md'), 'kept');

    const done = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(lstatSync(join(data, 'memory', restoreTemp)).isDirectory()).toBe(true);
    expect(readFileSync(join(data, 'memory', restoreTemp, 'inside.md'), 'utf8')).toBe('kept');
  });

  it('leaves a generic stage temp in the same folder alone (control)', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', genericTemp), 'in flight');

    const done = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', genericTemp), 'utf8')).toBe('in flight');
  });
});

describe('a backup file named in the restore temp shape', () => {
  it('is not restored, is named in skipped with its reason, and its neighbour is restored', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    writeFileSync(join(data, 'memory', restoreTemp), 'from the backup');
    const m = manager();
    const created = await m.createBackup();
    expect(created.success, String(created.error)).toBe(true);
    rmSync(join(data, 'memory', restoreTemp));
    writeFileSync(join(data, 'memory', 'x.md'), 'live');

    const done = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
    expect(existsSync(join(data, 'memory', restoreTemp))).toBe(false);
    expect(done.skipped).toEqual([`memory/${restoreTemp}`]);
    expect(done.skipped_reasons).toEqual({ [`memory/${restoreTemp}`]: RESTORE_STAGE_SKIPPED });
  });

  it('a generic stage temp in the backup is still neither restored nor named (control)', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    writeFileSync(join(data, 'memory', genericTemp), 'from the backup');
    const m = manager();
    const created = await m.createBackup();
    rmSync(join(data, 'memory', genericTemp));

    const done = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(existsSync(join(data, 'memory', genericTemp))).toBe(false);
    expect(done.skipped).toEqual([]);
    expect(done.skipped_reasons).toBeUndefined();
  });
});

describe('a workspace file named in the restore temp shape', () => {
  it('is restored like any other workspace file: the workspace set never stages or sweeps that shape', async () => {
    mkdirSync(join(data, 'workspace', 'notes'), { recursive: true });
    writeFileSync(join(data, 'workspace', 'notes', restoreTemp), 'workspace file');
    const m = manager();
    const created = await m.createBackup();
    expect(created.success, String(created.error)).toBe(true);
    rmSync(join(data, 'workspace', 'notes', restoreTemp));

    const done = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(readFileSync(join(data, 'workspace', 'notes', restoreTemp), 'utf8')).toBe('workspace file');
    expect(done.skipped).toEqual([]);
    expect(done.skipped_reasons).toBeUndefined();
  });
});
