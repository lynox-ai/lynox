import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the next integrity check of a database answers: a thrown SQLite code, or a report of a fault. */
const sqlite = vi.hoisted(() => ({ next: null as string | null }));
vi.mock('better-sqlite3', async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof import('better-sqlite3') }>()).default;
  class Checked extends real {
    override pragma(source: string, options?: import('better-sqlite3').PragmaOptions): unknown {
      const next = sqlite.next;
      if (next !== null && source === 'integrity_check') {
        sqlite.next = null;
        if (next === 'fault') return [{ integrity_check: 'wrong # of entries in index i' }];
        throw new real.SqliteError('the check stopped', next);
      }
      return super.pragma(source, options);
    }
  }
  return { default: Checked };
});

const { default: Database } = await import('better-sqlite3');
const { computeFileChecksum, verifyBackup } = await import('./backup-verify.js');
const { BackupManager } = await import('./backup.js');
type Entry = import('./backup-verify.js').BackupFileEntry;

/**
 * Whether a backup that fails its check is found broken or only could not be checked
 * (`inconclusive`). The prune under the age bound removes the one, never the other.
 */
describe('a check that fails: broken, or not checked', () => {
  let root = '';
  let backup = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lynox-verify-inconclusive-'));
    backup = join(root, 'backup');
    mkdirSync(backup);
    sqlite.next = null;
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const db = (name: string): Entry => {
    const path = join(backup, name);
    const d = new Database(path);
    d.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    d.prepare('INSERT INTO t (v) VALUES (?)').run('a row');
    d.close();
    return { path: name, size_bytes: readFileSync(path).length, checksum_sha256: computeFileChecksum(path), type: 'sqlite' };
  };

  it('control: a sound database is valid, and nothing is inconclusive', () => {
    expect(verifyBackup(backup, [db('x.db')])).toEqual({ valid: true, errors: [], files_checked: 1 });
  });

  it.each(['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'fault'])('%s: the database is found broken', (next) => {
    const entry = db('x.db');
    sqlite.next = next;
    expect(verifyBackup(backup, [entry])).toEqual({ valid: false, errors: ['SQLite integrity check failed: x.db'], files_checked: 1 });
  });

  it.each(['SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_NOMEM', 'SQLITE_CANTOPEN'])('%s: the check could not run, so nothing is found broken', (next) => {
    const entry = db('x.db');
    sqlite.next = next;
    expect(verifyBackup(backup, [entry])).toEqual({ valid: false, errors: ['SQLite integrity check failed: x.db'], files_checked: 1, inconclusive: true });
  });

  it('a checksum that does not match is broken, even when the integrity check could not run', () => {
    const entry = { ...db('x.db'), checksum_sha256: '0'.repeat(64) };
    sqlite.next = 'SQLITE_FULL';
    expect(verifyBackup(backup, [entry])).toEqual({ valid: false, errors: ['Checksum mismatch: x.db', 'SQLite integrity check failed: x.db'], files_checked: 1 });
  });

  it('one file found broken makes the backup broken, whatever could not be checked beside it', () => {
    const entry = db('x.db');
    sqlite.next = 'SQLITE_FULL';
    const missing: Entry = { path: 'gone.md', size_bytes: 1, checksum_sha256: '0'.repeat(64), type: 'file' };
    expect(verifyBackup(backup, [entry, missing])).toEqual({ valid: false, errors: ['SQLite integrity check failed: x.db', 'Missing file: gone.md'], files_checked: 2 });
  });

  describe('the manifest, as the manager reads it', () => {
    const manager = (): InstanceType<typeof BackupManager> => {
      mkdirSync(join(root, 'lynox'), { recursive: true });
      return new BackupManager(join(root, 'lynox'), { backupDir: root, retentionDays: 30, encrypt: false }, null);
    };

    it('one that is no JSON is broken', () => {
      writeFileSync(join(backup, 'manifest.json'), '{ not json');
      const result = manager().verifyBackup(backup);
      expect(result.valid).toBe(false);
      expect(result.inconclusive).toBeUndefined();
    });

    it('one that is missing is broken', () => {
      const result = manager().verifyBackup(backup);
      expect(result).toEqual({ valid: false, errors: ['Missing manifest.json'], files_checked: 0 });
    });

    it.skipIf(process.getuid?.() === 0)('one this process cannot read could not be checked', () => {
      const path = join(backup, 'manifest.json');
      writeFileSync(path, JSON.stringify({ files: [] }));
      chmodSync(path, 0o000);
      try {
        expect(manager().verifyBackup(backup)).toEqual({ valid: false, errors: ['Invalid manifest.json'], files_checked: 0, inconclusive: true });
      } finally {
        chmodSync(path, 0o600);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a backup folder this process cannot search is not checked, not missing its manifest', () => {
      writeFileSync(join(backup, 'manifest.json'), JSON.stringify({ files: [] }));
      chmodSync(backup, 0o600);
      try {
        expect(manager().verifyBackup(backup)).toEqual({
          valid: false,
          errors: ['manifest.json could not be checked inside the backup (EACCES)'],
          files_checked: 0,
          inconclusive: true,
        });
      } finally {
        chmodSync(backup, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a manifest that is a link is refused as one, also when its target cannot be asked', () => {
      const away = join(root, 'away');
      mkdirSync(away);
      writeFileSync(join(away, 'manifest.json'), JSON.stringify({ files: [] }));
      symlinkSync(join(away, 'manifest.json'), join(backup, 'manifest.json'));
      chmodSync(away, 0o600);
      try {
        expect(manager().verifyBackup(backup)).toEqual({ valid: false, errors: ['manifest.json is a link inside the backup'], files_checked: 0 });
      } finally {
        chmodSync(away, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a folder the manifest names that cannot be asked is not checked, and not called missing', () => {
      const folder = join(backup, 'outer');
      mkdirSync(join(folder, 'inner'), { recursive: true });
      chmodSync(folder, 0o600);
      try {
        expect(verifyBackup(backup, [{ path: 'outer/inner', size_bytes: 0, checksum_sha256: '', type: 'directory' }])).toEqual({
          valid: false,
          errors: ['outer/inner could not be checked inside the backup (EACCES)'],
          files_checked: 1,
          inconclusive: true,
        });
      } finally {
        chmodSync(folder, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a file in a folder this process cannot search could not be checked', () => {
      const folder = join(backup, 'sub');
      mkdirSync(folder);
      writeFileSync(join(folder, 'a.txt'), 'a');
      writeFileSync(join(backup, 'manifest.json'), JSON.stringify({ files: [{ path: 'sub/a.txt', size_bytes: 1, checksum_sha256: 'x', type: 'file' }] }));
      chmodSync(folder, 0o600);
      try {
        expect(manager().verifyBackup(backup)).toEqual({
          valid: false,
          errors: ['sub/a.txt could not be checked inside the backup (EACCES)'],
          files_checked: 0,
          inconclusive: true,
        });
      } finally {
        chmodSync(folder, 0o700);
      }
    });
  });
});
