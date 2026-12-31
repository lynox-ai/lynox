import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * A one-shot hook right AFTER a file of this path is opened: it replaces the file by name while
 * the descriptor still holds the bytes it opened. A check that reads the descriptor sees those
 * bytes; one that opens the name again gets the replacement.
 */
const afterOpen = vi.hoisted(() => ({ path: null as string | null, run: null as (() => void) | null, created: [] as string[] }));
/** The next write, once: fails with this code, or (`'short'`) takes no byte, as a disk running full does. */
const nextWrite = vi.hoisted(() => ({ fail: null as string | null }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: ((...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      if (typeof args[1] === 'number' && (args[1] & fs.constants.O_CREAT) !== 0) afterOpen.created.push(String(args[0]));
      if (afterOpen.run !== null && String(args[0]) === afterOpen.path) {
        const run = afterOpen.run;
        afterOpen.run = null;
        run();
      }
      return fd;
    }) as typeof fs.openSync,
    writeSync: ((...args: Parameters<typeof fs.writeSync>) => {
      const fail = nextWrite.fail;
      if (fail !== null) {
        nextWrite.fail = null;
        if (fail === 'short') return 0;
        throw Object.assign(new Error(`${fail}: write`), { code: fail });
      }
      return fs.writeSync(...args);
    }) as typeof fs.writeSync,
  };
});

const { BACKUP_CHECK_DIR, CHECK_BLOCK_BYTES, computeFileChecksum, verifyBackup, verifySqliteIntegrity } = await import('./backup-verify.js');
const { BackupManager } = await import('./backup.js');
type Entry = import('./backup-verify.js').BackupFileEntry;

let root: string;
let backup: string;
/** The folder the private copies go to, so a test sees whether one is left behind. */
let scratch: string;
const tmpBefore = process.env['TMPDIR'];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lynox-verify-copy-test-'));
  backup = join(root, 'backup');
  scratch = join(root, 'tmp');
  mkdirSync(backup);
  mkdirSync(scratch);
  process.env['TMPDIR'] = scratch;
  afterOpen.path = null;
  afterOpen.run = null;
  afterOpen.created = [];
  nextWrite.fail = null;
});
afterEach(() => {
  if (tmpBefore === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = tmpBefore;
  rmSync(root, { recursive: true, force: true });
});

const entryFor = (name: string): Entry => {
  const path = join(backup, name);
  return { path: name, size_bytes: readFileSync(path).length, checksum_sha256: computeFileChecksum(path), type: 'sqlite' };
};

/** A database with a few rows in one table, closed, written as `name` into the backup. */
const plainDb = (name: string): void => {
  const db = new Database(join(backup, name));
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
  for (let i = 0; i < 20; i++) insert.run(`row ${String(i)}`);
  db.close();
};

describe('the integrity check of a database in a backup', () => {
  it('control: a sound database is verified on a copy in a folder of its own outside the backup, and no copy is left behind', () => {
    plainDb('x.db');
    const result = verifyBackup(backup, [entryFor('x.db')]);
    expect(result).toEqual({ valid: true, errors: [], files_checked: 1 });
    expect(afterOpen.created).toHaveLength(1);
    const copy = afterOpen.created[0] ?? '';
    expect(copy.startsWith(`${scratch}/lynox-verify-`)).toBe(true);
    expect(copy.endsWith('/check.db')).toBe(true);
    expect(copy.slice(scratch.length + 1).split('/')).toHaveLength(2);
    expect(readdirSync(scratch)).toEqual([]);
    expect(readdirSync(backup)).toEqual(['x.db']);
  });

  it('a database over several blocks is checked whole: the copy holds every block', () => {
    const db = new Database(join(backup, 'x.db'));
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 40; i++) insert.run('v'.repeat(64 * 1024));
    db.close();
    const entry = entryFor('x.db');
    expect(entry.size_bytes).toBeGreaterThan(2 * CHECK_BLOCK_BYTES);
    expect(verifyBackup(backup, [entry])).toEqual({ valid: true, errors: [], files_checked: 1 });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('control: a damaged database fails by name, and no copy is left behind', () => {
    plainDb('x.db');
    const fd = openSync(join(backup, 'x.db'), 'r+');
    writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 4096);
    closeSync(fd);
    const result = verifyBackup(backup, [entryFor('x.db')]);
    expect(result).toEqual({ valid: false, errors: ['SQLite integrity check failed: x.db'], files_checked: 1 });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('a -wal beside a database with a WAL header does not change the result, and no -shm is made in the backup', () => {
    // A database in WAL mode whose table page was rewritten into the -wal, not checkpointed.
    const live = join(root, 'live.db');
    const db = new Database(live);
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 20; i++) insert.run(`row ${String(i)}`);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec("UPDATE t SET v = v || ' again'");
    copyFileSync(live, join(backup, 'x.db'));
    copyFileSync(`${live}-wal`, join(backup, 'x.db-wal'));
    db.close();
    // The table page in the database itself is damaged; the -wal holds a sound one for it.
    const fd = openSync(join(backup, 'x.db'), 'r+');
    writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 4096);
    closeSync(fd);
    const wal = readFileSync(join(backup, 'x.db-wal'));
    // The instrument: read by its name, beside that -wal, the damaged database checks as sound.
    const beside = join(root, 'beside');
    mkdirSync(beside);
    copyFileSync(join(backup, 'x.db'), join(beside, 'x.db'));
    copyFileSync(join(backup, 'x.db-wal'), join(beside, 'x.db-wal'));
    expect(verifySqliteIntegrity(join(beside, 'x.db'))).toBe(true);

    const result = verifyBackup(backup, [entryFor('x.db')]);
    expect(result).toEqual({ valid: false, errors: ['SQLite integrity check failed: x.db'], files_checked: 1 });
    expect(readdirSync(backup).sort()).toEqual(['x.db', 'x.db-wal']);
    expect(readFileSync(join(backup, 'x.db-wal')).equals(wal)).toBe(true);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe('the folder a database is copied to for its check', () => {
  it('a write that fails for want of room: named as no room to check, not as an unreadable file, and no copy is left behind', () => {
    plainDb('x.db');
    const entry = entryFor('x.db');
    nextWrite.fail = 'ENOSPC';
    expect(verifyBackup(backup, [entry])).toEqual({ valid: false, errors: ['No room to check the database: x.db (ENOSPC)'], files_checked: 1, inconclusive: true });
    expect(nextWrite.fail).toBeNull(); // the write was tried
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('a write that takes no byte: named as no room to check, not checked on a shorter copy', () => {
    plainDb('x.db');
    const entry = entryFor('x.db');
    nextWrite.fail = 'short';
    expect(verifyBackup(backup, [entry])).toEqual({ valid: false, errors: ['No room to check the database: x.db (ENOSPC)'], files_checked: 1, inconclusive: true });
    expect(nextWrite.fail).toBeNull();
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('a given folder is made 0700 and the copy is made in it, then removed', () => {
    plainDb('x.db');
    const checkDir = join(root, 'data', BACKUP_CHECK_DIR);
    mkdirSync(join(root, 'data'));
    expect(verifyBackup(backup, [entryFor('x.db')], checkDir)).toEqual({ valid: true, errors: [], files_checked: 1 });
    expect(lstatSync(checkDir).mode & 0o777).toBe(0o700);
    expect(afterOpen.created).toHaveLength(1);
    expect((afterOpen.created[0] ?? '').startsWith(`${checkDir}/check-`)).toBe(true);
    expect(readdirSync(checkDir)).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('a link where the folder should be: refused by name, and nothing is made where it points', () => {
    plainDb('x.db');
    mkdirSync(join(root, 'data'));
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    const checkDir = join(root, 'data', BACKUP_CHECK_DIR);
    symlinkSync(elsewhere, checkDir);
    expect(verifyBackup(backup, [entryFor('x.db')], checkDir)).toEqual({
      valid: false,
      errors: [`No room to check the database: x.db (${BACKUP_CHECK_DIR} in the data directory is not a directory of this process)`],
      files_checked: 1,
      inconclusive: true,
    });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(afterOpen.created).toEqual([]);
  });

  it('a folder others may write to: refused by name, and no copy is made in it', () => {
    plainDb('x.db');
    mkdirSync(join(root, 'data'));
    const checkDir = join(root, 'data', BACKUP_CHECK_DIR);
    mkdirSync(checkDir);
    // Group write and other write, each on its own.
    for (const mode of [0o720, 0o702]) {
      chmodSync(checkDir, mode);
      expect(verifyBackup(backup, [entryFor('x.db')], checkDir)).toEqual({
        valid: false,
        errors: [`No room to check the database: x.db (${BACKUP_CHECK_DIR} in the data directory is not a directory of this process)`],
        files_checked: 1,
        inconclusive: true,
      });
      expect(readdirSync(checkDir)).toEqual([]);
      expect(afterOpen.created).toEqual([]);
    }
  });

  it('a backup copies its databases in the data dir\'s check folder, and a second backup does not carry a copy left there', async () => {
    const data = join(root, 'data');
    mkdirSync(data);
    const live = new Database(join(data, 'history.db'));
    live.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('x');");
    live.close();
    writeFileSync(join(data, 'config.json'), '{}');
    const manager = new BackupManager(data, { backupDir: join(data, 'backups'), retentionDays: 30, encrypt: false }, null);
    const first = await manager.createBackup();
    expect(first.success).toBe(true);
    const checkDir = join(data, BACKUP_CHECK_DIR);
    expect(afterOpen.created.filter(p => p.startsWith(`${checkDir}/check-`)).length).toBeGreaterThan(0);
    expect(readdirSync(checkDir)).toEqual([]);
    // What a process that died mid-check leaves behind.
    mkdirSync(join(checkDir, 'check-left'), { mode: 0o700 });
    copyFileSync(join(data, 'history.db'), join(checkDir, 'check-left', 'check.db'));
    const second = await manager.createBackup();
    expect(second.success).toBe(true);
    expect(second.manifest.files.map(f => f.path).filter(p => p.includes(BACKUP_CHECK_DIR) || p.includes('check.db'))).toEqual([]);
    expect(readdirSync(second.path)).not.toContain(BACKUP_CHECK_DIR);
    expect(manager.verifyBackup(second.path)).toEqual({ valid: true, errors: [], files_checked: second.manifest.files.length });
    expect(readdirSync(checkDir)).toEqual(['check-left']);
  });
});

describe('a prune clears what a check left behind', () => {
  const DAY = 24 * 60 * 60 * 1000;
  let data: string;
  let checkDir: string;
  const manager = () => new BackupManager(data, { backupDir: join(data, 'backups'), retentionDays: 30, encrypt: false }, null);
  /** A check's folder with a copy in it, its mtime `ageMs` back. */
  const leftover = (name: string, ageMs: number): string => {
    const dir = join(checkDir, name);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'check.db'), 'copy');
    const at = new Date(Date.now() - ageMs);
    utimesSync(dir, at, at);
    return dir;
  };
  beforeEach(() => {
    data = join(root, 'data');
    checkDir = join(data, BACKUP_CHECK_DIR);
    mkdirSync(checkDir, { recursive: true, mode: 0o700 });
  });

  it('removes a check folder older than a day, keeps a fresh one, a link of that name, another name and the folder itself', () => {
    leftover('check-old', DAY + 60_000);
    leftover('check-fresh', DAY - 60_000);
    leftover('other-old', DAY + 60_000);
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'keep.txt'), 'kept');
    symlinkSync(elsewhere, join(checkDir, 'check-link'));
    // Old on both sides: the link is kept for being a link, not for pointing at something fresh.
    const at = new Date(Date.now() - 2 * DAY);
    utimesSync(elsewhere, at, at);
    lutimesSync(join(checkDir, 'check-link'), at, at);
    expect(manager().pruneBackups()).toBe(0);
    expect(readdirSync(checkDir).sort()).toEqual(['check-fresh', 'check-link', 'other-old']);
    expect(readFileSync(join(elsewhere, 'keep.txt'), 'utf8')).toBe('kept');
    expect(lstatSync(checkDir).isDirectory()).toBe(true);
  });

  it('also with retention switched off', () => {
    leftover('check-old', DAY + 60_000);
    expect(manager().pruneBackups(0)).toBe(0);
    expect(readdirSync(checkDir)).toEqual([]);
  });

  it('nothing is removed from a check folder others may write to', () => {
    leftover('check-old', DAY + 60_000);
    // Group write and other write, each on its own.
    for (const mode of [0o720, 0o702]) {
      chmodSync(checkDir, mode);
      expect(manager().pruneBackups()).toBe(0);
      expect(readdirSync(checkDir)).toEqual(['check-old']);
    }
  });

  it.skipIf(process.getuid?.() === 0)('a check folder that cannot be read does not fail the prune: it says so in the log and goes on', async () => {
    leftover('check-old', DAY + 60_000);
    writeFileSync(join(data, 'config.json'), '{}');
    const m = manager();
    const expired = await m.createBackup();
    expect(expired.success).toBe(true);
    // Its manifest dated past the retention: the prune that goes on removes it.
    const manifestPath = join(expired.path, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { created_at: string };
    manifest.created_at = new Date(Date.now() - 40 * DAY).toISOString();
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const kept = await m.createBackup();
    expect(kept.success).toBe(true);
    chmodSync(checkDir, 0o000);
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      expect(m.pruneBackups()).toBe(1);
    } finally {
      spy.mockRestore();
      chmodSync(checkDir, 0o700);
    }
    expect(written).toEqual(['[lynox:backup] could not clear old check copies: EACCES\n']);
    expect(readdirSync(checkDir)).toEqual(['check-old']);
    expect(readdirSync(join(data, 'backups'))).toEqual([kept.path.split('/').pop()]);
  });
});

describe.skipIf(process.platform !== 'linux')('a FIFO swapped in for a database after its checksum', () => {
  /**
   * A check that waited on the FIFO would block the whole process, past any test timeout. So the
   * test starts its own way out: a process that, after `UNBLOCK_MS`, opens the FIFO for writing,
   * again and again, which ends each blocked open. The test tells by the time it took whether the
   * check waited. The helper is bounded itself (10 s) and killed afterwards as a group.
   */
  const UNBLOCK_MS = 2000;
  const helpers: number[] = [];
  afterEach(() => {
    for (const pid of helpers.splice(0)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* the group has ended already */ }
    }
  });
  const fifoAt = (path: string): void => {
    execFileSync('mkfifo', [path]);
    const helper = spawn('timeout', ['10', 'sh', '-c', `sleep ${String(UNBLOCK_MS / 1000)}; while :; do : > "$0"; done`, path], { stdio: 'ignore', detached: true });
    helper.unref();
    if (helper.pid !== undefined) helpers.push(helper.pid);
  };

  it('does not hold the verify pass: the check runs on the bytes the checksum was taken over', () => {
    plainDb('x.db');
    const entry = entryFor('x.db');
    const path = join(backup, 'x.db');
    afterOpen.path = path;
    afterOpen.run = () => {
      rmSync(path);
      fifoAt(path);
    };
    const began = Date.now();
    const result = verifyBackup(backup, [entry]);
    expect(afterOpen.run).toBeNull(); // the hook ran
    expect(Date.now() - began).toBeLessThan(UNBLOCK_MS / 2);
    expect(result).toEqual({ valid: true, errors: [], files_checked: 1 });
    expect(readdirSync(scratch)).toEqual([]);
  });
});
