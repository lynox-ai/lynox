import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { BackupManager } from './backup.js';
import { reloadConfig } from './config.js';
import {
  RESTORE_LOCK_FILE,
  RESTORE_LOCK_GARBLED_MS,
  RESTORE_LOCK_UNCHECKED,
  RESTORE_LOCK_UNCHECKED_CODE,
  RESTORE_RUNNING,
  SYSTEM_PROCESS_FACTS,
  _cannotReadLockForTests,
  _resetRestoreLockForTests,
  _restoreLockFileForTests,
  _restoreLockTokenForTests,
  _setRestoreLockFactsForTests,
  releaseRestoreLock,
  restoreLockCode,
  restoreLockHeld,
  restoreLockHolder,
  restoreLockRefusal,
  restoreLockState,
  startTicksFromStat,
  takeRestoreLock,
  type ProcessFacts,
} from './restore-lock.js';

// The restore lock across processes: a lock file in the data dir that a second process on the same
// data dir finds held, and that a holder proven gone does not keep held.

vi.setConfig({ testTimeout: 60_000 });

const CHILD = join(import.meta.dirname, '..', '..', 'tests', 'fixtures', 'restore-lock-child.ts');
const LINUX = process.platform === 'linux';

let tmp: string;
let data: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  _resetRestoreLockForTests();
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-restore-lock-file-')));
  data = join(tmp, 'data');
  mkdirSync(join(data, 'memory'), { recursive: true });
  for (const k of ['LYNOX_DATA_DIR', 'LYNOX_DIR', 'LYNOX_MANAGED_INSTANCE_ID']) saved[k] = process.env[k];
  process.env['LYNOX_DATA_DIR'] = data;
  delete process.env['LYNOX_DIR'];
  delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
  reloadConfig();
});

afterEach(() => {
  _resetRestoreLockForTests();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  reloadConfig();
  rmSync(tmp, { recursive: true, force: true });
});

const lockPath = (): string => join(data, RESTORE_LOCK_FILE);

/** A lock file as another process would have written it. */
function writeForeignLock(over: Partial<Record<string, unknown>> = {}): void {
  writeFileSync(lockPath(), JSON.stringify({
    who: 'restore', identity: SYSTEM_PROCESS_FACTS.identity(), bootId: 'boot-a', pid: 4242,
    startTicks: '1000', token: 'someone-else', at: Date.now(), ...over,
  }));
}

/** Process facts that answer as given; the defaults describe the foreign lock above as alive. */
function facts(over: Partial<ProcessFacts> = {}): ProcessFacts {
  return {
    identity: () => SYSTEM_PROCESS_FACTS.identity(),
    bootId: () => 'boot-a',
    alive: () => true,
    startTicks: (pid) => (pid === 4242 ? '1000' : '2000'),
    ...over,
  };
}

/** A child process on the same data dir that takes the lock; resolves once it has. */
function childTakes(mode: 'hold' | 'exit'): Promise<{ child: ChildProcessWithoutNullStreams; line: string; closed: Promise<number | null> }> {
  return new Promise((resolve, reject) => {
    // TMPDIR too: the child's tsx keeps its cache there, and it goes with the test's directory.
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: '1', HOME: tmp, TMPDIR: tmp };
    delete env['ANTHROPIC_API_KEY'];
    delete env['MISTRAL_API_KEY'];
    const child = spawn(process.execPath, ['--import', 'tsx', CHILD, data, mode], { env });
    const closed = new Promise<number | null>((res) => child.on('close', (code) => res(code)));
    let out = '';
    let err = '';
    let done = false;
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      const nl = out.indexOf('\n');
      if (!done && nl >= 0) { done = true; resolve({ child, line: out.slice(0, nl), closed }); }
    });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', reject);
    void closed.then((code) => { if (!done) reject(new Error(`child ended (${String(code)}) before taking the lock: ${out} ${err}`)); });
  });
}

describe('restore lock across processes', () => {
  it('refuses a restore and an import while another process on the same data dir holds the lock, and takes it once that process is killed', async () => {
    const { child, line, closed } = await childTakes('hold');
    try {
      expect(line).toBe(`taken restore ${RESTORE_LOCK_FILE}`);
      expect(existsSync(lockPath())).toBe(true);
      // Checked on Linux (the same process, started at the recorded time); elsewhere not checkable.
      expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: !LINUX });
      expect(takeRestoreLock('import', data)).toEqual({ holder: 'restore', unchecked: !LINUX });
      expect(restoreLockHolder()).toBeNull();

      const m = new BackupManager(data, { backupDir: join(tmp, 'backups'), retentionDays: 30, encrypt: false }, null);
      const refused = await m.restoreBackup(join(tmp, 'no-such-backup'));
      expect(refused.code).toBe('restore_in_progress');
      expect(refused.error).toBe(restoreLockRefusal('restore', 'restore', !LINUX));
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
    // Killed outright: its file is still there, and its holder is proven gone.
    expect(existsSync(lockPath())).toBe(true);
    expect(takeRestoreLock('import', data)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ who: 'import', pid: process.pid });
  });

  it('a process that exits after taking the lock removes its lock file on the way out', async () => {
    const { line, closed } = await childTakes('exit');
    expect(line).toBe(`taken restore ${RESTORE_LOCK_FILE}`);
    expect(await closed).toBe(0);
    expect(existsSync(lockPath())).toBe(false);
  });
});

describe('restore lock file: when a holder counts as gone', () => {
  it('takes the file, removes it on release, and leaves no file after a refusal in this process', () => {
    expect(takeRestoreLock('restore', data)).toBeNull();
    const info = JSON.parse(readFileSync(lockPath(), 'utf8')) as Record<string, unknown>;
    expect(info).toMatchObject({ who: 'restore', pid: process.pid, identity: SYSTEM_PROCESS_FACTS.identity() });
    expect(takeRestoreLock('import', data)).toEqual({ holder: 'restore', unchecked: false });
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ who: 'restore', pid: process.pid });
    releaseRestoreLock('restore');
    expect(existsSync(lockPath())).toBe(false);
  });

  it('a holder alive under the same identity, boot and start time holds it', () => {
    writeForeignLock();
    _setRestoreLockFactsForTests(facts());
    expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: false });
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ token: 'someone-else' });
  });

  it('reports the holder the file names', () => {
    writeForeignLock({ who: 'import' });
    _setRestoreLockFactsForTests(facts());
    expect(takeRestoreLock('restore', data)).toEqual({ holder: 'import', unchecked: false });
  });

  it('a holder whose PID is gone is taken over', () => {
    writeForeignLock();
    _setRestoreLockFactsForTests(facts({ alive: (pid) => pid !== 4242 }));
    expect(takeRestoreLock('restore', data)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ pid: process.pid, who: 'restore' });
  });

  it('a PID alive again under a later process (another start time), as after a container is recreated, is taken over', () => {
    writeForeignLock();
    _setRestoreLockFactsForTests(facts({ startTicks: () => '9999' }));
    expect(takeRestoreLock('restore', data)).toBeNull();
  });

  it('a lock from another boot is taken over', () => {
    writeForeignLock({ bootId: 'boot-old' });
    _setRestoreLockFactsForTests(facts());
    expect(takeRestoreLock('restore', data)).toBeNull();
  });

  it('a lock of another identity is held and unchecked, and the refusal names the way out', () => {
    writeForeignLock({ identity: 'host:elsewhere' });
    _setRestoreLockFactsForTests(facts({ alive: () => false, bootId: () => 'boot-other' }));
    const held = takeRestoreLock('restore', data);
    expect(held).toEqual({ holder: 'restore', unchecked: true });
    expect(restoreLockRefusal(held!.holder, 'restore', held!.unchecked)).toBe(RESTORE_LOCK_UNCHECKED);
    expect(restoreLockRefusal(held!.holder, 'restore', false)).toBe(RESTORE_RUNNING);
    expect(RESTORE_LOCK_UNCHECKED).toContain(RESTORE_LOCK_FILE);
  });

  it('gives a refusal by a holder it cannot check its own code, for a restore and an import alike', () => {
    expect(restoreLockCode('restore', true)).toBe(RESTORE_LOCK_UNCHECKED_CODE);
    expect(restoreLockCode('import', true)).toBe(RESTORE_LOCK_UNCHECKED_CODE);
    expect(RESTORE_LOCK_UNCHECKED_CODE).toBe('restore_lock_unchecked');
    // Control: a holder it can check keeps the code that names it.
    expect(restoreLockCode('restore')).toBe('restore_in_progress');
    expect(restoreLockCode('import', false)).toBe('import_in_progress');
  });

  it('a restore refused by a holder it cannot check returns that code and the text naming the file', async () => {
    writeForeignLock({ identity: 'host:elsewhere' });
    const m = new BackupManager(data, { backupDir: join(tmp, 'backups'), retentionDays: 30, encrypt: false }, null);
    const refused = await m.restoreBackup(join(tmp, 'no-such-backup'));
    expect(refused).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: RESTORE_LOCK_UNCHECKED_CODE, error: RESTORE_LOCK_UNCHECKED });
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ token: 'someone-else' });
  });

  it('a holder alive whose start time cannot be read is held and unchecked', () => {
    writeForeignLock();
    _setRestoreLockFactsForTests(facts({ startTicks: () => null }));
    expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: true });
    writeForeignLock({ startTicks: null });
    _setRestoreLockFactsForTests(facts());
    expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: true });
  });

  it('a garbled lock file holds while fresh and is taken over once old', () => {
    writeFileSync(lockPath(), '{"who":"rest');
    expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: true });
    const old = (Date.now() - RESTORE_LOCK_GARBLED_MS - 60_000) / 1000;
    utimesSync(lockPath(), old, old);
    expect(takeRestoreLock('restore', data)).toBeNull();
  });

  it('a garbled lock file dated in the future does not hold', () => {
    writeFileSync(lockPath(), '{"who":"rest');
    const future = (Date.now() + 365 * 24 * 3600_000) / 1000;
    utimesSync(lockPath(), future, future);
    expect(takeRestoreLock('restore', data)).toBeNull();
  });

  it('a link under the lock name is no lock: it is removed without touching its target, and the lock is taken', () => {
    const target = join(tmp, 'target');
    writeFileSync(target, 'keep me');
    symlinkSync(target, lockPath());
    expect(takeRestoreLock('restore', data)).toBeNull();
    expect(readFileSync(target, 'utf8')).toBe('keep me');
    expect(lstatSync(lockPath()).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ pid: process.pid });
  });

  it('an oversized file under the lock name is no lock and is taken over', () => {
    writeFileSync(lockPath(), 'x'.repeat(5000));
    expect(takeRestoreLock('restore', data)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('a socket under the lock name is no lock and is taken over', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(lockPath(), resolve));
    try {
      expect(takeRestoreLock('restore', data)).toBeNull();
      expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ pid: process.pid });
    } finally {
      // Closing the server removes its path, which by now is the lock file: assert before this.
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.skipIf(process.getuid?.() === 0)('a lock file that cannot be read is refused as a holder it cannot check, and stays as it was', () => {
    writeForeignLock();
    chmodSync(lockPath(), 0o000);
    try {
      expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: true });
      expect(takeRestoreLock('import', data)).toEqual({ holder: 'restore', unchecked: true });
      expect(restoreLockHolder()).toBeNull();
    } finally {
      chmodSync(lockPath(), 0o600);
    }
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ token: 'someone-else' });
  });

  it('counts only a denied read of a lock file as a holder it cannot check; any other error stays an error', () => {
    const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });
    expect(_cannotReadLockForTests(errno('EACCES'))).toBe(true);
    expect(_cannotReadLockForTests(errno('EPERM'))).toBe(true);
    expect(_cannotReadLockForTests(errno('ENOENT'))).toBe(false);
    expect(_cannotReadLockForTests(errno('EIO'))).toBe(false);
    expect(_cannotReadLockForTests(errno('EMFILE'))).toBe(false);
    expect(_cannotReadLockForTests(new Error('no code'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('a restore refused by a lock file it cannot read returns the unchecked code and leaves the file', async () => {
    writeForeignLock();
    chmodSync(lockPath(), 0o000);
    try {
      const m = new BackupManager(data, { backupDir: join(tmp, 'backups'), retentionDays: 30, encrypt: false }, null);
      const refused = await m.restoreBackup(join(tmp, 'no-such-backup'));
      expect(refused).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: RESTORE_LOCK_UNCHECKED_CODE, error: RESTORE_LOCK_UNCHECKED });
    } finally {
      chmodSync(lockPath(), 0o600);
    }
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ token: 'someone-else' });
  });

  it.skipIf(process.getuid?.() === 0)('a lock name that cannot even be looked at counts as held and fails the take', () => {
    chmodSync(data, 0o600);
    try {
      expect(restoreLockHeld(data)).toBe(true);
      expect(() => takeRestoreLock('restore', data)).toThrow(/^The restore lock file in the data directory could not be taken \(EACCES\)\.$/);
      expect(restoreLockHolder()).toBeNull();
    } finally {
      chmodSync(data, 0o700);
    }
  });

  it.skipIf(process.getuid?.() === 0)('restoreLockHeld counts a lock file it cannot read as held', () => {
    writeForeignLock();
    chmodSync(lockPath(), 0o000);
    try {
      expect(restoreLockHeld(data)).toBe(true);
    } finally {
      chmodSync(lockPath(), 0o600);
    }
  });

  it('a directory under the lock name holds, unchecked, and is left in place', () => {
    mkdirSync(lockPath());
    expect(takeRestoreLock('restore', data)).toEqual({ holder: 'restore', unchecked: true });
    expect(existsSync(lockPath())).toBe(true);
  });

  it('a lock file this process left behind (its own token) is taken over by this process', () => {
    writeForeignLock({ token: _restoreLockTokenForTests(), pid: process.pid });
    _setRestoreLockFactsForTests(facts({ startTicks: () => '1000' }));
    expect(takeRestoreLock('import', data)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ who: 'import' });
  });

  it.skipIf(process.getuid?.() === 0)('a file release cannot remove stays named, and this process takes it over afterwards', () => {
    expect(takeRestoreLock('restore', data)).toBeNull();
    chmodSync(data, 0o500);
    try {
      releaseRestoreLock('restore');
      expect(restoreLockHolder()).toBeNull();
      expect(existsSync(lockPath())).toBe(true);
      expect(_restoreLockFileForTests()).toBe(lockPath());
    } finally {
      chmodSync(data, 0o700);
    }
    expect(takeRestoreLock('import', data)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ who: 'import', pid: process.pid });
  });

  it('restoreLockState tells a holder it cannot check from one it can, and both from a free lock', () => {
    expect(restoreLockState(data)).toBe('free');
    writeForeignLock();
    _setRestoreLockFactsForTests(facts());
    expect(restoreLockState(data)).toBe('held');
    _setRestoreLockFactsForTests(facts({ startTicks: () => null }));
    expect(restoreLockState(data)).toBe('unchecked');
    writeForeignLock({ identity: 'host:elsewhere' });
    expect(restoreLockState(data)).toBe('unchecked');
    _setRestoreLockFactsForTests(facts({ alive: () => false }));
    writeForeignLock();
    expect(restoreLockState(data)).toBe('free');
    rmSync(lockPath());
    // A garbled file while it is young, and a directory under the name, cannot be checked either.
    writeFileSync(lockPath(), '{"who":"rest');
    expect(restoreLockState(data)).toBe('unchecked');
    rmSync(lockPath());
    mkdirSync(lockPath());
    expect(restoreLockState(data)).toBe('unchecked');
    rmSync(lockPath(), { recursive: true });
    // Held in this process: no file to judge, and never unchecked.
    expect(takeRestoreLock('restore', data)).toBeNull();
    expect(restoreLockState(data)).toBe('held');
  });

  it.skipIf(process.getuid?.() === 0)('restoreLockState counts a lock file it cannot read as unchecked', () => {
    writeForeignLock();
    chmodSync(lockPath(), 0o000);
    try {
      expect(restoreLockState(data)).toBe('unchecked');
    } finally {
      chmodSync(lockPath(), 0o600);
    }
  });

  it('restoreLockHeld reads the lock without taking or removing it', () => {
    expect(restoreLockHeld(data)).toBe(false);
    writeForeignLock();
    _setRestoreLockFactsForTests(facts());
    expect(restoreLockHeld(data)).toBe(true);
    _setRestoreLockFactsForTests(facts({ alive: () => false }));
    expect(restoreLockHeld(data)).toBe(false);
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ token: 'someone-else' });
    rmSync(lockPath());
    expect(takeRestoreLock('restore', data)).toBeNull();
    expect(restoreLockHeld(data)).toBe(true);
  });

  it('a lock file that cannot be written fails with a fixed text naming no path, and a restore returns it as a failure', async () => {
    const missing = join(tmp, 'no-such-data-dir');
    expect(() => takeRestoreLock('restore', missing)).toThrow(/^The restore lock file in the data directory could not be taken \(ENOENT\)\.$/);
    expect(restoreLockHolder()).toBeNull();
    const m = new BackupManager(missing, { backupDir: join(tmp, 'backups'), retentionDays: 30, encrypt: false }, null);
    const failed = await m.restoreBackup(join(tmp, 'no-such-backup'));
    expect(failed.success).toBe(false);
    expect(failed.error).toBe('The restore lock file in the data directory could not be taken (ENOENT).');
    expect(restoreLockHolder()).toBeNull();
  });

  it('release removes only its own file, never one another process wrote in its place', () => {
    expect(takeRestoreLock('restore', data)).toBeNull();
    writeForeignLock();
    releaseRestoreLock('restore');
    expect(restoreLockHolder()).toBeNull();
    expect(JSON.parse(readFileSync(lockPath(), 'utf8'))).toMatchObject({ token: 'someone-else' });
  });

  it('a failed restore removes its lock file', async () => {
    const m = new BackupManager(data, { backupDir: join(tmp, 'backups'), retentionDays: 30, encrypt: false }, null);
    const failed = await m.restoreBackup(join(tmp, 'no-such-backup'));
    expect(failed.success).toBe(false);
    expect(restoreLockHolder()).toBeNull();
    expect(existsSync(lockPath())).toBe(false);
  });
});

describe('restore lock: process facts', () => {
  it('the identity is the managed instance id when set, the host name otherwise', () => {
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst123';
    expect(SYSTEM_PROCESS_FACTS.identity()).toBe('instance:inst123');
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = '  ';
    expect(SYSTEM_PROCESS_FACTS.identity()).toMatch(/^host:/);
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    expect(SYSTEM_PROCESS_FACTS.identity()).toMatch(/^host:/);
  });

  it('reads the start time after the last parenthesis of the command name', () => {
    const tail = ['S', ...Array.from({ length: 18 }, (_, i) => String(i + 4)), '777', '23', '24'].join(' ');
    expect(startTicksFromStat(`12 (node) ${tail}`)).toBe('777');
    expect(startTicksFromStat(`12 (a) b (c d)) ${tail}`)).toBe('777');
    expect(startTicksFromStat('12 node S 1')).toBeNull();
    expect(startTicksFromStat('12 (node) S 1 2')).toBeNull();
  });

  it.runIf(LINUX)('on Linux, this process has a boot id and a stable start time, and a PID nobody holds is not alive', () => {
    expect(SYSTEM_PROCESS_FACTS.bootId()).toMatch(/^[0-9a-f-]{36}$/);
    const ticks = SYSTEM_PROCESS_FACTS.startTicks(process.pid);
    expect(ticks).toMatch(/^[0-9]+$/);
    expect(SYSTEM_PROCESS_FACTS.startTicks(process.pid)).toBe(ticks);
    expect(SYSTEM_PROCESS_FACTS.alive(process.pid)).toBe(true);
    expect(SYSTEM_PROCESS_FACTS.alive(2 ** 22 + 1)).toBe(false);
  });
});
