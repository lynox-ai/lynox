import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A one-shot hook on reading a backup's source file: the restore reads an entry's bytes after its
 * last check of the live path and right before it opens the entry's folder, so a link swapped in
 * here lands in exactly that window. The verify pass reads the same file first; `skip` lets the
 * reads before the restore's own one go by.
 */
const readHook = vi.hoisted(() => ({ path: null as string | null, skip: 0, run: null as (() => void) | null, lengths: null as number[] | null }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      fire(String(args[0]));
      return fs.readFileSync(...args);
    }) as typeof fs.readFileSync,
    // The restore opens an entry by name (no-follow) and reads the descriptor: the open is the read.
    readSync: ((...args: Parameters<typeof fs.readSync>) => {
      if (readHook.lengths !== null && typeof args[3] === 'number') readHook.lengths.push(args[3]);
      return fs.readSync(...args);
    }) as typeof fs.readSync,
    openSync: ((...args: Parameters<typeof fs.openSync>) => {
      fire(String(args[0]));
      return fs.openSync(...args);
    }) as typeof fs.openSync,
  };
  function fire(path: string): void {
    if (readHook.run !== null && path === readHook.path && readHook.skip-- <= 0) {
      const run = readHook.run;
      readHook.run = null;
      run();
    }
  }
});

const { BackupManager, RESTORE_RUNNING } = await import('./backup.js');
const { BACKUP_LIST_PROOF_FILE } = await import('./data-dir-inventory.js');
const { reloadConfig } = await import('./config.js');
const { _resetWorkspaceAccess } = await import('./workspace-access.js');
type WorkspaceFoldSeam = { workspaceNamesFold: (anchor: unknown, relDir: string) => boolean };

let tmp: string;
let data: string;
let backupDir: string;
let outside: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bk-guards-')));
  data = join(tmp, 'data');
  backupDir = join(tmp, 'backups');
  outside = join(tmp, 'outside');
  mkdirSync(join(data, 'workspace', 'http-api'), { recursive: true });
  mkdirSync(join(data, 'memory'), { recursive: true });
  mkdirSync(outside);
  for (const k of ['LYNOX_DATA_DIR', 'LYNOX_DIR', 'LYNOX_WORKSPACE_ROOT']) saved[k] = process.env[k];
  process.env['LYNOX_DATA_DIR'] = data;
  delete process.env['LYNOX_DIR'];
  delete process.env['LYNOX_WORKSPACE_ROOT'];
  reloadConfig();
  _resetWorkspaceAccess();
});

afterEach(() => {
  readHook.path = null;
  readHook.skip = 0;
  readHook.run = null;
  readHook.lengths = null;
  _resetWorkspaceAccess();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  reloadConfig();
  rmSync(tmp, { recursive: true, force: true });
});

const manager = (): InstanceType<typeof BackupManager> => new BackupManager(data, { backupDir, retentionDays: 30, encrypt: false }, null);
const ws = (rel: string): string => join(data, 'workspace', rel);

/** The refusals for a folded pair (ux U-139), word for word. */
const foldedText = (a: string, b: string): string =>
  `This backup holds "${a}" and "${b}", and this machine's filesystem takes them for one name: it does not tell upper from lower case, or two ways of writing the same letter, apart. ` +
  'Restoring would fail halfway, so the restore was refused; nothing was replaced. ' +
  'To restore this backup, use a machine whose filesystem tells these names apart (Linux usually does), or rename one of the two where the backup was made and back up again.';
const unaskedText = (a: string, b: string, code: string): string =>
  `Could not check whether this machine's filesystem tells "${a}" and "${b}" apart (${code}), so the restore was refused; nothing was replaced. ` +
  `Check that lynox can create a file in the folder of "${a}" (a full disk or a missing permission are the usual causes), then start the restore again.`;

describe('two restores at once', () => {
  it('refuses the second while the first runs, word for word, and the first goes through', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    expect(created.success).toBe(true);
    writeFileSync(join(data, 'memory', 'x.md'), 'live');

    const first = m.restoreBackup(created.path, { allowUnverified: true });
    const second = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(second).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: 'restore_in_progress', error: RESTORE_RUNNING });
    expect(RESTORE_RUNNING).toBe('A restore is already running, so this one was not started. Wait for the running restore: when it succeeds, the instance restarts. If the instance does not restart, the running restore did not succeed, and you can start a restore again.');

    const done = await first;
    expect(done.success, String(done.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
    // The first succeeded, and the instance restarts after it: until then a restore stays refused.
    const third = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(third.code).toBe('restore_in_progress');
  });

  it('lets a restore run again after one that failed', async () => {
    const m = manager();
    const failed = await m.restoreBackup(join(tmp, 'no-such-backup'), { allowUnverified: true });
    expect(failed.success).toBe(false);
    expect(failed.code).toBeUndefined();
    const created = await m.createBackup();
    const after = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(after.success, String(after.error)).toBe(true);
  });
});

describe('a link swapped into the data dir after the last check', () => {
  it('is refused, nothing lands where it points, and no live file is replaced', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    readHook.path = join(created.path, 'memory', 'x.md');
    readHook.skip = 1; // the verify pass
    readHook.run = () => {
      renameSync(join(data, 'memory'), join(data, 'memory.real'));
      symlinkSync(outside, join(data, 'memory'));
    };

    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(readHook.run).toBeNull(); // the hook ran
    expect(result.success).toBe(false);
    // Refused by the anchored write, not by the check before it (which the swap came after).
    expect(result.error).not.toMatch(/is a link on this machine/);
    expect(result.error).toMatch(/symlink|not a directory|ELOOP|ENOTDIR/i);
    // The user reads this text: no fd path in it.
    expect(result.error).not.toContain('/proc/self/fd/');
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(data, 'memory.real', 'x.md'), 'utf8')).toBe('live');
  });

  it('control: without the swap, the same backup is restored', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
    expect(readdirSync(join(data, 'memory')).filter(n => n.startsWith('.lynox-stage-'))).toEqual([]);
    // Every file of the backup is counted, the data-dir set's as well.
    expect(result.files_restored).toBe(created.manifest.files.filter(f => f.type !== 'directory').length);
    expect(result.files_restored).toBeGreaterThan(0);
  });

  it('set during the safety backup, is refused by the check before staging, word for word', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    const real = m.createBackup.bind(m);
    vi.spyOn(m, 'createBackup').mockImplementation(async () => {
      const safety = await real();
      renameSync(join(data, 'memory'), join(data, 'memory.real'));
      symlinkSync(outside, join(data, 'memory'));
      return safety;
    });
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing to restore: memory is a link on this machine; the restore does not write through it. Nothing was replaced.');
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('a folder of the backup that the live data dir does not have yet', () => {
  it('is made, two levels deep, and the files land in it', async () => {
    mkdirSync(join(data, 'memory', 'p1'));
    writeFileSync(join(data, 'memory', 'p1', 'manifest.json'), '{"p":1}');
    const m = manager();
    const created = await m.createBackup();
    rmSync(join(data, 'memory'), { recursive: true });
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'p1', 'manifest.json'), 'utf8')).toBe('{"p":1}');
  });
});

describe('temps of a write in flight', () => {
  it('a stage temp the backup caught is neither written back nor named; a live one is left alone', async () => {
    const temp = `.lynox-stage-${'a'.repeat(24)}`;
    mkdirSync(join(data, 'artifacts'), { recursive: true });
    writeFileSync(join(data, 'artifacts', temp), 'caught in flight');
    writeFileSync(join(data, 'artifacts', 'index.json'), '[]');
    const m = manager();
    const created = await m.createBackup();
    expect(created.manifest.files.map(f => f.path)).toContain(`artifacts/${temp}`);
    rmSync(join(data, 'artifacts', temp));
    // Another component's temp, written while the restore runs.
    const live = `.lynox-stage-${'b'.repeat(24)}`;
    writeFileSync(join(data, 'artifacts', live), 'in flight now');
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(existsSync(join(data, 'artifacts', temp))).toBe(false);
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(data, 'artifacts', live))).toBe(true);
    expect(readFileSync(join(data, 'artifacts', live), 'utf8')).toBe('in flight now');
  });
});

describe('the workspace set, where its filesystem folds names', () => {
  /** A backup whose workspace set holds `http-api/A` (a file) beside `http-api/a/b` (a file in a folder). */
  async function foldingBackup(): Promise<{ m: InstanceType<typeof BackupManager>; path: string }> {
    writeFileSync(ws('http-api/A'), 'a file');
    mkdirSync(ws('http-api/a'));
    writeFileSync(ws('http-api/a/b'), 'in a folder');
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    expect(created.success).toBe(true);
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    writeFileSync(ws('http-api/A'), 'live file');
    return { m, path: created.path };
  }

  it('is refused word for word before any live file is replaced, asked in the pair\'s folder', async () => {
    const { m, path } = await foldingBackup();
    const folds = vi.spyOn(m as unknown as WorkspaceFoldSeam, 'workspaceNamesFold').mockReturnValue(true);
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe(foldedText('workspace/http-api/A', 'workspace/http-api/a/b'));
    expect(result.pre_restore_backup_path).toBe('');
    expect(folds).toHaveBeenCalledTimes(1);
    expect(folds.mock.calls[0]?.[1]).toBe('http-api');
    // Nothing replaced: neither the data-dir set nor the workspace set.
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
    expect(readFileSync(ws('http-api/A'), 'utf8')).toBe('live file');
  });

  it('is refused word for word when the filesystem cannot be asked', async () => {
    const { m, path } = await foldingBackup();
    vi.spyOn(m as unknown as WorkspaceFoldSeam, 'workspaceNamesFold').mockImplementation(() => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe(unaskedText('workspace/http-api/A', 'workspace/http-api/a/b', 'ENOSPC'));
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('asks in the nearest folder that exists, when the pair\'s own folder is not there yet', async () => {
    mkdirSync(ws('http-api/new/deeper/a'), { recursive: true });
    writeFileSync(ws('http-api/new/deeper/A'), 'a file');
    writeFileSync(ws('http-api/new/deeper/a/b'), 'in a folder');
    const m = manager();
    const created = await m.createBackup();
    rmSync(ws('http-api/new'), { recursive: true });
    const folds = vi.spyOn(m as unknown as WorkspaceFoldSeam, 'workspaceNamesFold').mockReturnValue(false);
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(folds).toHaveBeenCalledTimes(1);
    expect(folds.mock.calls[0]?.[1]).toBe('http-api');
  });

  it('is refused word for word, naming the root and the code, when the workspace root cannot be opened to ask', async () => {
    const { m, path } = await foldingBackup();
    rmSync(join(data, 'workspace'), { recursive: true });
    writeFileSync(join(data, 'workspace'), 'not a folder');
    _resetWorkspaceAccess();
    const folds = vi.spyOn(m as unknown as WorkspaceFoldSeam, 'workspaceNamesFold');
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success).toBe(false);
    const root = JSON.stringify(join(data, 'workspace'));
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/A" and "workspace/http-api/a/b" apart: ' +
      `the workspace folder ${root} could not be opened (ENOTDIR). So the restore was refused; nothing was replaced. ` +
      `Check that ${root} exists and that lynox may open it, then start the restore again.`,
    );
    expect(folds).not.toHaveBeenCalled();
    expect(result.pre_restore_backup_path).toBe('');
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('is refused word for word, naming the root without a code, when its open fails with no code', async () => {
    const { m, path } = await foldingBackup();
    _resetWorkspaceAccess();
    readHook.path = join(data, 'workspace');
    readHook.run = () => { throw new Error('refused without a code'); };
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(readHook.run).toBeNull(); // the hook ran
    expect(result.success).toBe(false);
    const root = JSON.stringify(join(data, 'workspace'));
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/A" and "workspace/http-api/a/b" apart: ' +
      `the workspace folder ${root} could not be opened. So the restore was refused; nothing was replaced. ` +
      `Check that ${root} exists and that lynox may open it, then start the restore again.`,
    );
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('is refused word for word when the workspace root is no longer the folder opened at start', async () => {
    const { m, path } = await foldingBackup();
    // The backup opened the root; it is moved away and another folder takes its name.
    renameSync(join(data, 'workspace'), join(tmp, 'workspace-moved'));
    mkdirSync(join(data, 'workspace'));
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success).toBe(false);
    const root = JSON.stringify(join(data, 'workspace'));
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/A" and "workspace/http-api/a/b" apart: ' +
      `the workspace folder ${root} is no longer the folder lynox opened at start; it was moved, replaced or removed. So the restore was refused; nothing was replaced. ` +
      'Restart lynox, then start the restore again.',
    );
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
    expect(readdirSync(join(data, 'workspace'))).toEqual([]);
  });

  it('is refused word for word, naming the link, when the pair\'s folder is a link', async () => {
    const { m, path } = await foldingBackup();
    rmSync(ws('http-api'), { recursive: true });
    symlinkSync(outside, ws('http-api'));
    const folds = vi.spyOn(m as unknown as WorkspaceFoldSeam, 'workspaceNamesFold');
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/A" and "workspace/http-api/a/b" apart: ' +
      `${JSON.stringify(ws('http-api'))} is a link on this machine, and the restore does not write through links. So the restore was refused; nothing was replaced. ` +
      `To restore this backup, remove the link ${JSON.stringify(ws('http-api'))} (what it points to stays where it is), then start the restore again.`,
    );
    expect(folds).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('names the link itself when it is a folder above the pair\'s, not the pair\'s folder', async () => {
    mkdirSync(ws('http-api/new/deeper/a'), { recursive: true });
    writeFileSync(ws('http-api/new/deeper/A'), 'a file');
    writeFileSync(ws('http-api/new/deeper/a/b'), 'in a folder');
    const m = manager();
    const created = await m.createBackup();
    rmSync(ws('http-api'), { recursive: true });
    symlinkSync(outside, ws('http-api'));
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/new/deeper/A" and "workspace/http-api/new/deeper/a/b" apart: ' +
      `${JSON.stringify(ws('http-api'))} is a link on this machine, and the restore does not write through links. So the restore was refused; nothing was replaced. ` +
      `To restore this backup, remove the link ${JSON.stringify(ws('http-api'))} (what it points to stays where it is), then start the restore again.`,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('names the link by its absolute path under an external workspace root', async () => {
    const ext = join(tmp, 'ext-root');
    mkdirSync(join(ext, 'http-api', 'a'), { recursive: true });
    writeFileSync(join(ext, 'http-api', 'A'), 'a file');
    writeFileSync(join(ext, 'http-api', 'a', 'b'), 'in a folder');
    process.env['LYNOX_WORKSPACE_ROOT'] = ext;
    reloadConfig();
    _resetWorkspaceAccess();
    const m = manager();
    const created = await m.createBackup();
    expect(created.success).toBe(true);
    expect(created.manifest.files.map(f => f.path)).toContain('workspace/http-api/A');
    rmSync(join(ext, 'http-api'), { recursive: true });
    symlinkSync(outside, join(ext, 'http-api'));
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    const link = JSON.stringify(join(ext, 'http-api'));
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/A" and "workspace/http-api/a/b" apart: ' +
      `${link} is a link on this machine, and the restore does not write through links. So the restore was refused; nothing was replaced. ` +
      `To restore this backup, remove the link ${link} (what it points to stays where it is), then start the restore again.`,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('is refused word for word, naming the file, where the backup has a folder', async () => {
    const { m, path } = await foldingBackup();
    rmSync(ws('http-api'), { recursive: true });
    writeFileSync(ws('http-api'), 'a file of the user');
    const folds = vi.spyOn(m as unknown as WorkspaceFoldSeam, 'workspaceNamesFold');
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'Could not check whether this machine\'s filesystem tells "workspace/http-api/A" and "workspace/http-api/a/b" apart: ' +
      `${JSON.stringify(ws('http-api'))} is a file on this machine, where the backup has a folder. So the restore was refused; nothing was replaced. ` +
      `To restore this backup, move or rename the file ${JSON.stringify(ws('http-api'))}, then start the restore again.`,
    );
    expect(folds).not.toHaveBeenCalled();
    expect(readFileSync(ws('http-api'), 'utf8')).toBe('a file of the user');
  });

  it('control: where the filesystem keeps the names apart, both are restored', async () => {
    const { m, path } = await foldingBackup();
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(ws('http-api/A'), 'utf8')).toBe('a file');
    expect(readFileSync(ws('http-api/a/b'), 'utf8')).toBe('in a folder');
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
  });

  it('asks the real filesystem through the root\'s anchor, and leaves no probe behind', async () => {
    const { m, path } = await foldingBackup();
    const result = await m.restoreBackup(path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readdirSync(ws('http-api')).filter(n => n.startsWith('.lynox-fold-probe-'))).toEqual([]);
    expect(existsSync(ws('http-api/A'))).toBe(true);
  });
});

describe('a link inside the backup (the read side)', () => {
  /** A file of this machine, outside the data dir and the backup. */
  const hostFile = (content: string): string => {
    const at = join(outside, 'host-secret.txt');
    writeFileSync(at, content);
    return at;
  };

  it('a file entry that is a link: refused, word for word, nothing replaced', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    // Same bytes as the entry: the checksum alone would let this through.
    const entry = join(created.path, 'memory', 'x.md');
    rmSync(entry);
    symlinkSync(hostFile('backed up'), entry);

    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing to restore: memory/x.md is a link inside the backup. Nothing was replaced.');
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('a folder of the backup that is a link: refused, word for word', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const lent = join(outside, 'lent-memory');
    mkdirSync(lent);
    writeFileSync(join(lent, 'x.md'), 'backed up');
    rmSync(join(created.path, 'memory'), { recursive: true });
    symlinkSync(lent, join(created.path, 'memory'));

    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing to restore: memory is a link inside the backup. Nothing was replaced.');
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('a link to a file of another size: the refusal names no size of the file it points to', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    const entry = join(created.path, 'memory', 'x.md');
    rmSync(entry);
    symlinkSync(hostFile('a host file of 31 bytes, not 9.'), entry);

    const restored = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(restored.success).toBe(false);
    expect(restored.error).not.toMatch(/Size mismatch|got 31/);
    const verified = m.verifyBackup(created.path);
    expect(verified.valid).toBe(false);
    expect(verified.errors).toEqual(['memory/x.md is a link inside the backup']);
  });

  it('a link swapped in after the check, right before the read: the no-follow open refuses it', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const entry = join(created.path, 'memory', 'x.md');
    const target = hostFile('backed up');
    readHook.path = entry;
    readHook.skip = 1; // the verify pass
    readHook.run = () => {
      rmSync(entry);
      symlinkSync(target, entry);
    };

    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(readHook.run).toBeNull(); // the hook ran
    expect(result.success).toBe(false);
    expect(result.error).toContain('Backup file changed after it was verified — refusing to restore: memory/x.md');
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('a workspace entry that is a link: refused, word for word, the workspace file not replaced', async () => {
    writeFileSync(ws('http-api/f.txt'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    expect(created.manifest.files.map(f => f.path)).toContain('workspace/http-api/f.txt');
    writeFileSync(ws('http-api/f.txt'), 'live');
    const entry = join(created.path, 'workspace', 'http-api', 'f.txt');
    rmSync(entry);
    symlinkSync(hostFile('backed up'), entry);

    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing to restore: workspace/http-api/f.txt is a link inside the backup. Nothing was replaced.');
    expect(readFileSync(ws('http-api/f.txt'), 'utf8')).toBe('live');
  });

  it('a manifest.json that is a link: refused by restore and verify, word for word', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const manifest = join(created.path, 'manifest.json');
    const elsewhere = join(outside, 'manifest.json');
    renameSync(manifest, elsewhere);
    symlinkSync(elsewhere, manifest);

    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing to restore: manifest.json is a link inside the backup. Nothing was replaced.');
    expect(m.verifyBackup(created.path)).toEqual({ valid: false, errors: ['manifest.json is a link inside the backup'], files_checked: 0 });
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('a manifest.json that is a link: the list does not show the file it points to', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    const id = created.path.split('/').pop() as string;
    expect(m.listBackups().map(b => b.backup_id)).toContain(id);
    // A JSON file of this machine, shaped enough to pass as a manifest.
    const hostJson = join(outside, 'host.json');
    writeFileSync(hostJson, JSON.stringify({ host_secret: 'HOST-ONLY', created_at: '2099-01-01T00:00:00.000Z', files: [] }));
    const manifest = join(created.path, 'manifest.json');
    rmSync(manifest);
    symlinkSync(hostJson, manifest);

    const listed = m.listBackups();
    expect(listed.map(b => b.backup_id)).not.toContain(id);
    expect(JSON.stringify(listed)).not.toContain('HOST-ONLY');
  });

  it('a manifest.json that is a link: prune does not take it for the newest backup and keeps the real one', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const dated = async (createdAt: string): Promise<string> => {
      const made = await m.createBackup();
      const at = join(made.path, 'manifest.json');
      writeFileSync(at, JSON.stringify({ ...JSON.parse(readFileSync(at, 'utf8')), created_at: createdAt }));
      return made.path;
    };
    const older = await dated('2020-01-01T00:00:00.000Z');
    const newest = await dated('2021-01-01T00:00:00.000Z');
    const linked = await dated('2019-01-01T00:00:00.000Z');
    const hostJson = join(outside, 'host.json');
    writeFileSync(hostJson, JSON.stringify({ created_at: '2099-01-01T00:00:00.000Z', files: [] }));
    rmSync(join(linked, 'manifest.json'));
    symlinkSync(hostJson, join(linked, 'manifest.json'));

    expect(m.pruneBackups(30)).toBe(1);
    expect(existsSync(older)).toBe(false);
    expect(existsSync(newest)).toBe(true);
    expect(existsSync(linked)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('a component that cannot be asked: refused with its code, not thrown', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const folder = join(created.path, 'memory');
    chmodSync(folder, 0o000);
    try {
      const result = await m.restoreBackup(created.path, { allowUnverified: true });
      expect(result.success).toBe(false);
      expect(result.error).toBe('Refusing to restore: memory/x.md could not be checked inside the backup (EACCES). Nothing was replaced.');
      expect(m.verifyBackup(created.path).errors).toEqual(['memory/x.md could not be checked inside the backup (EACCES)']);
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });

  it('control: the same backup without a link is verified and restored', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    expect(m.verifyBackup(created.path)).toMatchObject({ valid: true, errors: [] });
    const result = await m.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
  });

  it('a manifest.json that is a link: a list with a vault key leaves it out, keeps no answer for it, and lists it again once it is a file', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = new BackupManager(data, { backupDir, retentionDays: 30, encrypt: false }, 'vault-key-guards');
    const created = await m.createBackup();
    const id = created.path.split('/').pop() as string;
    expect(m.listBackups().map(b => b.backup_id)).toContain(id);
    const manifest = join(created.path, 'manifest.json');
    const elsewhere = join(outside, 'manifest.json');
    renameSync(manifest, elsewhere);
    symlinkSync(elsewhere, manifest);

    const listed = m.listBackups();
    expect(listed.map(b => b.backup_id)).not.toContain(id);
    // The kept answers are written after a list that changed them: the linked one has none.
    const kept = JSON.parse(readFileSync(join(backupDir, BACKUP_LIST_PROOF_FILE), 'utf8')) as { entries: Record<string, unknown> };
    expect(Object.keys(kept.entries)).not.toContain(id);
    rmSync(manifest);
    renameSync(elsewhere, manifest);
    expect(m.listBackups().map(b => b.backup_id)).toContain(id);
  });

  it('a sparse manifest.json above the size readFileSync reads: unreadable, without a buffer of its size', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    truncateSync(join(created.path, 'manifest.json'), 2 ** 31);
    readHook.lengths = [];
    const verify = m.verifyBackup(created.path);
    expect(verify.valid).toBe(false);
    expect(verify.errors).toEqual(['Invalid manifest.json']);
    // Refused by its size at the open: no read asks for the file's length.
    expect(Math.max(0, ...readHook.lengths)).toBeLessThan(1024 * 1024);
  });

  it('control: the backups folder itself may be a link', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const via = join(tmp, 'backups-link');
    symlinkSync(created.path, via);
    const result = await m.restoreBackup(via, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
  });
});

describe.skipIf(process.platform !== 'linux')('a FIFO where a backup file is read', () => {
  /**
   * A read that waited on a FIFO would block the whole process, past any test timeout. So each
   * test starts its own way out: a process that, after `UNBLOCK_MS`, opens the FIFO for writing,
   * again and again, which ends each blocked open with an empty read. The test then tells by the
   * time it took whether a read waited. The helper process is bounded itself and killed afterwards.
   */
  const UNBLOCK_MS = 2000;
  /** Every helper started, ended as a whole group after each test, also one that failed. */
  const helpers: number[] = [];
  afterEach(() => {
    for (const pid of helpers.splice(0)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* the group has ended already */ }
    }
  });
  const fifoAt = (path: string): (() => void) => {
    execFileSync('mkfifo', [path]);
    // Its own process group, so the kill takes `timeout` and the shell under it alike.
    // After the pause it opens the FIFO for writing again and again: every open that waited ends.
    const helper = spawn('timeout', ['10', 'sh', '-c', `sleep ${String(UNBLOCK_MS / 1000)}; while :; do : > "$0"; done`, path], { stdio: 'ignore', detached: true });
    helper.unref();
    if (helper.pid !== undefined) helpers.push(helper.pid);
    return () => {
      if (helper.pid !== undefined) try { process.kill(-helper.pid, 'SIGKILL'); } catch { /* ended already */ }
    };
  };

  it('as manifest.json: restore, verify, the list and prune answer at once, without waiting on it', async () => {
    writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
    const m = manager();
    const created = await m.createBackup();
    const id = created.path.split('/').pop() as string;
    writeFileSync(join(data, 'memory', 'x.md'), 'live');
    const manifest = join(created.path, 'manifest.json');
    rmSync(manifest);
    const stop = fifoAt(manifest);
    try {
      const began = Date.now();
      const result = await m.restoreBackup(created.path, { allowUnverified: true });
      const verified = m.verifyBackup(created.path);
      const listed = m.listBackups();
      const pruned = m.pruneBackups(30);
      expect(Date.now() - began).toBeLessThan(UNBLOCK_MS / 2);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid manifest.json');
      expect(verified).toEqual({ valid: false, errors: ['Invalid manifest.json'], files_checked: 0 });
      expect(listed.map(b => b.backup_id)).not.toContain(id);
      expect(pruned).toBe(0);
    } finally {
      stop();
    }
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
  });
});
