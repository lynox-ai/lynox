import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { BackupManager, backupOnVersionChange, filesystemFoldsNames, isRestorableEntryPath } from './backup.js';
import { WorkspaceAccessError } from './workspace-fd.js';
import { _resetRestoreLockForTests } from './restore-lock.js';
import { canonicalJson, deriveBackupKey, deriveManifestKey, encryptFile, decryptFile, isEncryptedBackupFile, manifestMac } from './backup-crypto.js';
import { BACKUP_CHECK_DIR, computeFileChecksum, verifySqliteIntegrity } from './backup-verify.js';

function createTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'lynox-backup-test-'));
}

function createTestSqlite(path: string): void {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.prepare('CREATE TABLE test (id INTEGER PRIMARY KEY, value TEXT)').run();
  db.prepare("INSERT INTO test VALUES (1, 'hello')").run();
  db.prepare("INSERT INTO test VALUES (2, 'world')").run();
  db.close();
}

describe('backup-crypto', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = createTmpDir(); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it('deriveBackupKey produces 32-byte key', () => {
    const key = deriveBackupKey('test-vault-key-123');
    expect(key).toBeInstanceOf(Buffer);
    expect(key.length).toBe(32);
  });

  it('deriveBackupKey is deterministic', () => {
    const key1 = deriveBackupKey('same-key');
    const key2 = deriveBackupKey('same-key');
    expect(key1.equals(key2)).toBe(true);
  });

  it('deriveBackupKey differs for different vault keys', () => {
    const key1 = deriveBackupKey('key-a');
    const key2 = deriveBackupKey('key-b');
    expect(key1.equals(key2)).toBe(false);
  });

  it('encrypt and decrypt round-trip', () => {
    const srcFile = join(tmpDir, 'plain.txt');
    const encFile = join(tmpDir, 'encrypted.bin');
    const decFile = join(tmpDir, 'decrypted.txt');
    const original = 'Hello, World! This is a test file with some content.';
    writeFileSync(srcFile, original);

    const key = deriveBackupKey('test-key');
    encryptFile(srcFile, encFile, key);

    // Encrypted file should differ from original
    const encContent = readFileSync(encFile);
    expect(encContent.toString()).not.toBe(original);
    expect(isEncryptedBackupFile(encFile)).toBe(true);

    // Decrypt
    decryptFile(encFile, decFile, key);
    expect(readFileSync(decFile, 'utf-8')).toBe(original);
  });

  it('decrypt with wrong key throws', () => {
    const srcFile = join(tmpDir, 'plain.txt');
    const encFile = join(tmpDir, 'encrypted.bin');
    const decFile = join(tmpDir, 'decrypted.txt');
    writeFileSync(srcFile, 'secret data');

    const key1 = deriveBackupKey('correct-key');
    const key2 = deriveBackupKey('wrong-key');
    encryptFile(srcFile, encFile, key1);

    expect(() => decryptFile(encFile, decFile, key2)).toThrow();
  });

  it('isEncryptedBackupFile returns false for plain files', () => {
    const plainFile = join(tmpDir, 'plain.txt');
    writeFileSync(plainFile, 'not encrypted');
    expect(isEncryptedBackupFile(plainFile)).toBe(false);
  });
});

describe('backup-verify', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = createTmpDir(); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it('computeFileChecksum is deterministic', () => {
    const file = join(tmpDir, 'test.txt');
    writeFileSync(file, 'consistent content');
    const c1 = computeFileChecksum(file);
    const c2 = computeFileChecksum(file);
    expect(c1).toBe(c2);
    expect(c1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('computeFileChecksum differs for different content', () => {
    const f1 = join(tmpDir, 'a.txt');
    const f2 = join(tmpDir, 'b.txt');
    writeFileSync(f1, 'content A');
    writeFileSync(f2, 'content B');
    expect(computeFileChecksum(f1)).not.toBe(computeFileChecksum(f2));
  });

  it('verifySqliteIntegrity returns true for valid db', () => {
    const dbPath = join(tmpDir, 'valid.db');
    createTestSqlite(dbPath);
    expect(verifySqliteIntegrity(dbPath)).toBe(true);
  });

  it('verifySqliteIntegrity returns false for corrupt db', () => {
    const dbPath = join(tmpDir, 'corrupt.db');
    writeFileSync(dbPath, 'this is not a sqlite file');
    expect(verifySqliteIntegrity(dbPath)).toBe(false);
  });
});

describe('BackupManager', () => {
  let lynoxDir: string;
  let backupDir: string;
  let manager: BackupManager;

  beforeEach(() => {
    lynoxDir = createTmpDir();
    backupDir = join(lynoxDir, 'backups');

    // Create test data
    createTestSqlite(join(lynoxDir, 'history.db'));
    mkdirSync(join(lynoxDir, 'memory', '_global'), { recursive: true });
    writeFileSync(join(lynoxDir, 'memory', '_global', 'facts.txt'), 'User is a developer');
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));

    manager = new BackupManager(lynoxDir, {
      backupDir,
      retentionDays: 30,
      encrypt: false,
    }, null);
  });

  afterEach(() => {
    rmSync(lynoxDir, { recursive: true, force: true });
  });

  // The Art. 17 erasure refuses while `busy`: a backup or restore that is still running
  // when the stores are emptied writes their old content back afterwards.
  it('is busy while a backup or a restore runs, and not after either settles', async () => {
    expect(manager.busy).toBe(false);
    const backup = manager.createBackup();
    expect(manager.busy).toBe(true);
    const made = await backup;
    expect(manager.busy).toBe(false);

    const restore = manager.restoreBackup(made.path, { allowUnverified: true });
    expect(manager.busy).toBe(true);
    await restore;
    expect(manager.busy).toBe(false);

    await manager.restoreBackup(join(lynoxDir, 'no-such-backup'));
    expect(manager.busy).toBe(false);
  });

  it('counts a restore by itself, not only through the safety backup it takes', async () => {
    const made = await manager.createBackup();
    // The safety backup is the restore's one await; stubbed so it does not count, the
    // restore's own counter is all that can make `busy` true while it runs.
    let seen: boolean | undefined;
    vi.spyOn(manager, 'createBackup').mockImplementation(async () => {
      seen = manager.busy;
      return { success: false, path: '', manifest: made.manifest, duration_ms: 0, error: 'stub' };
    });
    await manager.restoreBackup(made.path, { allowUnverified: true });
    expect(seen).toBe(true);
    expect(manager.busy).toBe(false);
  });

  it('createBackup produces a valid backup', async () => {
    const result = await manager.createBackup();
    expect(result.success).toBe(true);
    expect(result.path).toBeTruthy();
    expect(result.manifest.files.length).toBeGreaterThan(0);
    expect(result.manifest.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);

    // Manifest written
    expect(existsSync(join(result.path, 'manifest.json'))).toBe(true);
  });

  it('createBackup uses VACUUM INTO for SQLite (produces valid copy)', async () => {
    const result = await manager.createBackup();
    expect(result.success).toBe(true);

    // Find the history.db in backup
    const historyEntry = result.manifest.files.find(f => f.path === 'history.db');
    expect(historyEntry).toBeDefined();
    expect(historyEntry!.type).toBe('sqlite');

    // Verify the backup copy is valid SQLite
    const backupDbPath = join(result.path, 'history.db');
    expect(verifySqliteIntegrity(backupDbPath)).toBe(true);

    // Verify data was copied
    const db = new Database(backupDbPath, { readonly: true });
    const rows = db.prepare('SELECT COUNT(*) as cnt FROM test').get() as { cnt: number };
    expect(rows.cnt).toBe(2);
    db.close();
  });

  it('createBackup copies memory files', async () => {
    const result = await manager.createBackup();
    expect(result.success).toBe(true);
    expect(existsSync(join(result.path, 'memory', '_global', 'facts.txt'))).toBe(true);
    expect(readFileSync(join(result.path, 'memory', '_global', 'facts.txt'), 'utf-8')).toBe('User is a developer');
  });

  it('createBackup copies config.json', async () => {
    const result = await manager.createBackup();
    expect(result.success).toBe(true);
    expect(existsSync(join(result.path, 'config.json'))).toBe(true);
    const config = JSON.parse(readFileSync(join(result.path, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(config['default_tier']).toBe('balanced');
  });

  it('createBackup skips missing databases gracefully', async () => {
    // vault.db and datastore.db don't exist — should not fail
    const result = await manager.createBackup();
    expect(result.success).toBe(true);
    expect(result.manifest.files.find(f => f.path === 'vault.db')).toBeUndefined();
    expect(result.manifest.files.find(f => f.path === 'datastore.db')).toBeUndefined();
  });

  it('verifyBackup passes for freshly created backup', async () => {
    const result = await manager.createBackup();
    expect(result.success).toBe(true);
    const verification = manager.verifyBackup(result.path);
    expect(verification.valid).toBe(true);
    expect(verification.files_checked).toBeGreaterThan(0);
    expect(verification.errors).toHaveLength(0);
  });

  it('verifyBackup fails for missing manifest', () => {
    const fakeDir = join(backupDir, 'fake');
    mkdirSync(fakeDir, { recursive: true });
    const verification = manager.verifyBackup(fakeDir);
    expect(verification.valid).toBe(false);
    expect(verification.errors).toContain('Missing manifest.json');
  });

  it('listBackups returns backups sorted newest first', async () => {
    await manager.createBackup();
    // Small delay to ensure different timestamps
    await new Promise(r => setTimeout(r, 50));
    await manager.createBackup();

    const list = manager.listBackups();
    expect(list.length).toBe(2);
    expect(new Date(list[0]!.created_at).getTime()).toBeGreaterThanOrEqual(
      new Date(list[1]!.created_at).getTime(),
    );
  });

  it('pruneBackups with retentionDays=0 is disabled', async () => {
    await manager.createBackup();
    await new Promise(r => setTimeout(r, 50));
    await manager.createBackup();

    // retention=0 means disabled
    const pruned = manager.pruneBackups(0);
    expect(pruned).toBe(0);
    expect(manager.listBackups().length).toBe(2);
  });

  /**
   * Date a backup's manifest back by `days`, which is all `pruneBackups` reads its age from, and
   * optionally name the engine version that took it.
   */
  function age(path: string, days: number, version?: string): void {
    const file = join(path, 'manifest.json');
    const manifest = JSON.parse(readFileSync(file, 'utf-8')) as { created_at: string; version: string };
    manifest.created_at = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
    if (version !== undefined) manifest.version = version;
    writeFileSync(file, JSON.stringify(manifest));
  }

  /** `count` backups, oldest first, each `days[i]` old and taken by `versions[i]`. */
  async function backups(days: number[], versions: string[]): Promise<string[]> {
    const paths: string[] = [];
    for (let i = 0; i < days.length; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 20));
      const made = await manager.createBackup();
      expect(made.success).toBe(true);
      paths.push(made.path);
    }
    paths.forEach((p, i) => age(p, days[i]!, versions[i]!));
    return paths;
  }

  /** Every path under the data dir, relative, sorted. */
  function tree(): string[] {
    return (readdirSync(lynoxDir, { recursive: true }) as string[]).map(String).sort();
  }

  it('the backup at a version change removes backups past the retention period, and nothing else in the data dir', async () => {
    const old1 = await manager.createBackup();
    await new Promise(r => setTimeout(r, 20));
    const old2 = await manager.createBackup();
    await new Promise(r => setTimeout(r, 20));
    const recent = await manager.createBackup();
    expect([old1.success, old2.success, recent.success]).toEqual([true, true, true]);
    age(old1.path, 40);
    age(old2.path, 31);
    // Things in the backup folder that are not backups, and must survive the prune.
    mkdirSync(join(backupDir, 'not-a-backup'));
    writeFileSync(join(backupDir, 'not-a-backup', 'keep.txt'), 'keep');
    mkdirSync(join(backupDir, 'half-written.tmp'));
    writeFileSync(join(backupDir, 'notes.txt'), 'keep');
    // The check folder the prune sweeps: only its stale `check-*` copies may go.
    const checks = join(lynoxDir, BACKUP_CHECK_DIR);
    mkdirSync(checks, { recursive: true, mode: 0o700 });
    chmodSync(checks, 0o700);
    writeFileSync(join(checks, 'keep.txt'), 'keep');
    mkdirSync(join(checks, 'check-live'));
    mkdirSync(join(checks, 'check-dead'));
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(join(checks, 'check-dead'), twoDaysAgo, twoDaysAgo);
    const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir + sep);
    const gone = [join('backups', basename(old1.path)), join('backups', basename(old2.path)), join(BACKUP_CHECK_DIR, 'check-dead')];
    const before = tree().filter(p => !gone.some(g => within(p, g)));

    const made = await manager.backupBeforeUpdate('0.0.0-no-such-version');

    expect(made.success).toBe(true);
    // MUTATION THIS KILLS: a version-change backup that prunes nothing (the old behaviour).
    expect(made.pruned).toBe(2);
    expect(existsSync(old1.path)).toBe(false);
    expect(existsSync(old2.path)).toBe(false);
    expect(existsSync(join(checks, 'check-dead'))).toBe(false);
    expect(existsSync(recent.path)).toBe(true);
    expect(existsSync(made.path)).toBe(true);
    // Everything that was there apart from the two expired backups is still there, and the
    // only new paths are the new backup's own.
    const after = tree();
    expect(before.filter(p => !after.includes(p))).toEqual([]);
    const added = after.filter(p => !before.includes(p));
    const own = join('backups', basename(made.path));
    expect(added.filter(p => !within(p, own))).toEqual([]);
  });

  it('at startup on a new version: backs up, removes expired backups but keeps the old version\'s last one, records the version', async () => {
    const [oldest, firstOfOld, lastOfOldVersion] = await backups([60, 50, 40], ['2.20.0', '2.20.0', '2.20.0']);
    const versionFile = join(lynoxDir, '.last_version');
    writeFileSync(versionFile, '2.20.0');
    const lines: string[] = [];

    await backupOnVersionChange(manager, versionFile, '2.21.0', (l) => lines.push(l));

    // MUTATION THIS KILLS: startup taking the backup without the retention prune.
    expect(existsSync(oldest!)).toBe(false);
    expect(existsSync(firstOfOld!)).toBe(false);
    // MUTATION THIS KILLS: keeping only the newest backup — the one just taken carries the new
    // schema already (migrations run first), so the old version's last backup is the way back.
    expect(existsSync(lastOfOldVersion!)).toBe(true);
    expect(manager.listBackups()).toHaveLength(2);
    expect(readFileSync(versionFile, 'utf-8')).toBe('2.21.0');
    expect(lines.join('')).toContain('Removed 2 backup(s) older than the retention period');
  });

  it('the way back is the old version\'s last backup, not the second-newest: a newer backup of another version does not take its place', async () => {
    const [lastOfOld, other] = await backups([50, 40], ['2.20.0', '2.19.0']);

    const made = await manager.backupBeforeUpdate('2.20.0');

    expect(made.success).toBe(true);
    // MUTATION THIS KILLS: keeping the two newest whatever their version.
    expect(existsSync(lastOfOld!)).toBe(true);
    expect(existsSync(other!)).toBe(false);
  });

  it('a backup of the old version that fails its check is not the way back: the last good one before it stays too', async () => {
    const [olderGood, good, broken] = await backups([70, 60, 50], ['2.20.0', '2.20.0', '2.20.0']);
    // A copied file no longer matches the checksum the manifest holds for it.
    const copied = readdirSync(broken!, { recursive: true }).map(String).find(p => p.endsWith('config.json'));
    expect(copied).toBeDefined();
    writeFileSync(join(broken!, copied!), '{"tampered":true}');
    expect(manager.verifyBackup(broken!).valid).toBe(false);

    await manager.backupBeforeUpdate('2.20.0');

    // MUTATION THIS KILLS: taking the newest backup of the old version as the way back unchecked.
    expect(existsSync(good!)).toBe(true);
    expect(existsSync(broken!)).toBe(true);
    expect(existsSync(olderGood!)).toBe(false);
  });

  it('a pre-restore safety copy of the old version is not the way back: the last backup before it stays too', async () => {
    const [olderGood, good] = await backups([70, 60], ['2.20.0', '2.20.0']);
    // A restore under the old version: its safety copy holds the state the restore replaced.
    const restored = await manager.restoreBackup(good!, { allowUnverified: true });
    expect(restored.success).toBe(true);
    const safetyPath = restored.pre_restore_backup_path;
    expect(existsSync(safetyPath + '.pre-restore')).toBe(true);
    age(safetyPath, 50, '2.20.0');

    await manager.backupBeforeUpdate('2.20.0');

    // MUTATION THIS KILLS: a restore that does not mark its safety copy, or a prune that ignores the mark.
    expect(existsSync(good!)).toBe(true);
    expect(existsSync(safetyPath)).toBe(true);
    expect(existsSync(olderGood!)).toBe(false);
  });

  it('with no good backup of the old version, the newest good backup of an earlier one is the way back (a backup restored under the old version)', async () => {
    const [olderX, x] = await backups([90, 80], ['2.19.0', '2.19.0']);
    // Under 2.20.0 the owner restored x: the old version's only backup is the safety copy.
    const restored = await manager.restoreBackup(x!, { allowUnverified: true });
    expect(restored.success).toBe(true);
    age(restored.pre_restore_backup_path, 70, '2.20.0');

    await manager.backupBeforeUpdate('2.20.0');

    // MUTATION THIS KILLS: no fallback when the old version has no good, unmarked backup.
    expect(existsSync(x!)).toBe(true);
    expect(existsSync(restored.pre_restore_backup_path)).toBe(true);
    expect(existsSync(olderX!)).toBe(false);
  });

  it('the old version\'s first-start backup is the way back when it is its only one; a pruned backup\'s mark goes with it', async () => {
    const [olderVersion, firstStart] = await backups([90, 80], ['2.19.0', '2.20.0']);
    writeFileSync(olderVersion! + '.pre-restore', '');

    const made = await manager.backupBeforeUpdate('2.20.0');

    expect(made.pruned).toBe(1);
    expect(existsSync(firstStart!)).toBe(true);
    expect(existsSync(olderVersion!)).toBe(false);
    expect(existsSync(olderVersion! + '.pre-restore')).toBe(false);
  });

  it('at a first startup (no version file): records the version, owner-only, and takes no backup', async () => {
    const versionFile = join(lynoxDir, '.last_version');

    await backupOnVersionChange(manager, versionFile, '2.21.0', () => undefined);

    expect(readFileSync(versionFile, 'utf-8')).toBe('2.21.0');
    expect(statSync(versionFile).mode & 0o777).toBe(0o600);
    expect(manager.listBackups()).toHaveLength(0);
  });

  it('the engine takes its version-change backup through backupOnVersionChange, never a bare createBackup', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'engine.ts'), 'utf-8');
    const start = src.indexOf('// Auto-backup on version change');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('// Version check failed', start);
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);
    // MUTATION THIS KILLS: the engine calling createBackup directly, which skips the prune.
    expect(block).toContain('backupOnVersionChange(this._backupManager');
    expect(block).not.toContain('createBackup(');
  });

  it('at startup on the same version, or an unknown one: no backup and no prune', async () => {
    const expired = await manager.createBackup();
    age(expired.path, 40);
    const versionFile = join(lynoxDir, '.last_version');
    writeFileSync(versionFile, '2.21.0');

    await backupOnVersionChange(manager, versionFile, '2.21.0', () => undefined);
    await backupOnVersionChange(manager, versionFile, 'unknown', () => undefined);

    expect(existsSync(expired.path)).toBe(true);
    expect(manager.listBackups()).toHaveLength(1);
    expect(readFileSync(versionFile, 'utf-8')).toBe('2.21.0');
  });

  it('a failed backup at a version change removes no earlier backup', async () => {
    const all = await backups([60, 50, 40], ['2.19.0', '2.19.0', '2.20.0']);
    await new Promise(r => setTimeout(r, 20));
    const newest = await manager.createBackup();
    age(newest.path, 30, '2.19.0');
    all.push(newest.path);
    vi.spyOn(manager, 'createBackup').mockResolvedValueOnce({ ...newest, success: false, error: 'disk full' });

    const made = await manager.backupBeforeUpdate('2.20.0');

    expect(made.success).toBe(false);
    // MUTATION THIS KILLS: a prune after a failed backup, which would leave no way back.
    expect(made.pruned).toBe(0);
    for (const p of all) expect(existsSync(p)).toBe(true);
  });

  it('restoreBackup creates safety backup first', async () => {
    const backup = await manager.createBackup();
    expect(backup.success).toBe(true);

    // Modify the source data
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'deep' }));

    const result = await manager.restoreBackup(backup.path, { allowUnverified: true });
    expect(result.success).toBe(true);
    expect(result.pre_restore_backup_path).toBeTruthy();
    expect(existsSync(result.pre_restore_backup_path)).toBe(true);

    // Config should be restored to original
    const config = JSON.parse(readFileSync(join(lynoxDir, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(config['default_tier']).toBe('balanced');
  });

  it('restoreBackup fails gracefully with missing manifest', async () => {
    const fakeDir = join(backupDir, 'fake');
    mkdirSync(fakeDir, { recursive: true });
    const result = await manager.restoreBackup(fakeDir);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Missing manifest.json');
  });
});

describe('BackupManager (encrypted)', () => {
  let lynoxDir: string;
  let backupDir: string;
  let manager: BackupManager;
  const VAULT_KEY = 'test-vault-key-for-backup-encryption';

  beforeEach(() => {
    lynoxDir = createTmpDir();
    backupDir = join(lynoxDir, 'backups');

    createTestSqlite(join(lynoxDir, 'history.db'));
    writeFileSync(join(lynoxDir, 'config.json'), '{"api_key":"secret"}');

    manager = new BackupManager(lynoxDir, {
      backupDir,
      retentionDays: 30,
      encrypt: true,
    }, VAULT_KEY);
  });

  afterEach(() => {
    rmSync(lynoxDir, { recursive: true, force: true });
  });

  it('creates encrypted backup', async () => {
    const result = await manager.createBackup();
    expect(result.success).toBe(true);
    expect(result.manifest.encrypted).toBe(true);

    // Config file in backup should be encrypted (not readable as JSON)
    const backupConfigPath = join(result.path, 'config.json');
    expect(isEncryptedBackupFile(backupConfigPath)).toBe(true);
  });

  it('restore decrypts encrypted backup', async () => {
    const backup = await manager.createBackup();
    expect(backup.success).toBe(true);

    // Modify source
    writeFileSync(join(lynoxDir, 'config.json'), '{"api_key":"changed"}');

    const result = await manager.restoreBackup(backup.path);
    expect(result.success).toBe(true);

    // Should be decrypted back to original
    const config = JSON.parse(readFileSync(join(lynoxDir, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(config['api_key']).toBe('secret');
  });
});

describe('restoreBackup safety guards', () => {
  let lynoxDir: string;
  let backupDir: string;

  beforeEach(() => {
    lynoxDir = createTmpDir();
    backupDir = join(lynoxDir, 'backups');
    createTestSqlite(join(lynoxDir, 'history.db'));
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
  });

  afterEach(() => { rmSync(lynoxDir, { recursive: true, force: true }); });

  function liveRowCount(): number {
    const db = new Database(join(lynoxDir, 'history.db'), { readonly: true });
    try {
      return (db.prepare('SELECT COUNT(*) as cnt FROM test').get() as { cnt: number }).cnt;
    } finally {
      db.close();
    }
  }

  it('refuses to restore an encrypted backup when the vault key is missing (no ciphertext over live DBs)', async () => {
    // Make an ENCRYPTED backup with a key.
    const encManager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: true }, 'vault-key-xyz');
    const created = await encManager.createBackup();
    expect(created.success).toBe(true);
    expect(created.manifest.encrypted).toBe(true);

    // A fresh manager with NO key attempts the restore.
    const keyless = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    const result = await keyless.restoreBackup(created.path);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/encrypted|key/i);
    // Live DB untouched — still valid SQLite with its 2 rows, NOT overwritten
    // with raw ciphertext (the pre-fix `copyFileSync` branch).
    expect(verifySqliteIntegrity(join(lynoxDir, 'history.db'))).toBe(true);
    expect(liveRowCount()).toBe(2);
  });

  it('refuses to restore an encrypted backup with the WRONG key before any live write', async () => {
    // Encrypted backup made with key A.
    const encManager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: true }, 'vault-key-A');
    const created = await encManager.createBackup();
    expect(created.success).toBe(true);

    // A manager holding a DIFFERENT key attempts the restore — checksum verify
    // passes (ciphertext intact) but decrypt would AES-GCM-fail mid-loop.
    const wrongKey = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: true }, 'vault-key-B-different');
    const result = await wrongKey.restoreBackup(created.path, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/does not match this backup/i); // the key pre-flight message
    // Live DB untouched — the wrong key is caught BEFORE the destructive loop.
    expect(verifySqliteIntegrity(join(lynoxDir, 'history.db'))).toBe(true);
    expect(liveRowCount()).toBe(2);
  });

  it('refuses to restore a corrupt/truncated backup (verify-before-restore)', async () => {
    const manager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    const created = await manager.createBackup();
    expect(created.success).toBe(true);

    // Corrupt a backup file so its checksum no longer matches the manifest.
    writeFileSync(join(created.path, 'history.db'), 'CORRUPTED');

    const result = await manager.restoreBackup(created.path, { allowUnverified: true });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/verification failed/i);
    expect(liveRowCount()).toBe(2); // live DB never overwritten from a bad archive
  });

  it('leaves ALL live files untouched when the restore fails part-way (stage+swap, not half-restored)', async () => {
    // A backup that passes verify + key pre-flight can still fail DURING the
    // apply (disk full, an I/O error, a decrypt that throws on a later file).
    // The restore must not overwrite live DBs one-by-one in place — that leaves
    // the data dir half old / half new (some DBs reverted, others still current).
    // With stage+swap, all copy/decrypt runs to sibling temp paths first, so a
    // failure staging a LATER file aborts before any live file is swapped.
    const manager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    const created = await manager.createBackup(); // snapshot: history.db=2 rows, config.default_tier=balanced
    expect(created.success).toBe(true);

    // Drift the LIVE state away from the backup so a real restore WOULD change
    // it — history.db → 4 rows, config → deep. The failed restore must leave
    // exactly THIS drifted state intact (neither reverted nor half-reverted).
    const live = new Database(join(lynoxDir, 'history.db'));
    live.prepare("INSERT INTO test VALUES (3, 'three')").run();
    live.prepare("INSERT INTO test VALUES (4, 'four')").run();
    live.close();
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'deep' }));

    // Force config.json's staging to fail mid-restore (AFTER history.db has already
    // staged): its bytes in the backup change after the verify pass, inside the safety
    // backup, so staging finds a checksum it did not verify. The deterministic stand-in
    // for a disk I/O error on a later file.
    const spy = vi.spyOn(manager, 'createBackup').mockImplementation(async () => {
      writeFileSync(join(created.path, 'config.json'), JSON.stringify({ default_tier: 'swapped' }));
      return { success: false, path: '', manifest: created.manifest, duration_ms: 0, error: 'stub' };
    });
    let result;
    try {
      result = await manager.restoreBackup(created.path, { allowUnverified: true });
    } finally {
      spy.mockRestore();
    }
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/changed after it was verified/);

    // history.db was NEVER reverted over the live DB: live still has its drifted
    // 4 rows, not the backup's 2. (The pre-fix in-place restore copied history.db
    // over live before config.json failed → this would have read 2, or the whole
    // restore would have "succeeded" and reverted live wholesale.)
    expect(liveRowCount()).toBe(4);
    // config.json likewise untouched — still the drifted value.
    const cfg = JSON.parse(readFileSync(join(lynoxDir, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(cfg['default_tier']).toBe('deep');
    // The staged temp for history.db was cleaned up on the abort.
    expect(readdirSync(lynoxDir).filter(n => n.includes('.restore-staging'))).toEqual([]);
  });
});

describe('restoreBackup refuses manifest paths that leave their place', () => {
  let lynoxDir: string;
  let backupDir: string;
  const escapees: string[] = [];

  beforeEach(() => {
    lynoxDir = createTmpDir();
    backupDir = join(lynoxDir, 'backups');
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
  });

  afterEach(() => {
    rmSync(lynoxDir, { recursive: true, force: true });
    for (const p of escapees.splice(0)) rmSync(p, { force: true });
  });

  /** Adds an entry with `path` to a fresh backup's manifest, its bytes placed where the restore reads them. */
  async function backupWithEntry(path: string, bytes: string): Promise<{ manager: BackupManager; backupPath: string }> {
    const manager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    const created = await manager.createBackup();
    expect(created.success).toBe(true);
    const src = join(created.path, path);
    // Every directory the path names must exist in the backup, so an unchecked restore can
    // open it by name: `memory/..` resolves only through an existing `memory`.
    mkdirSync(join(created.path, 'memory'), { recursive: true });
    mkdirSync(dirname(src), { recursive: true });
    writeFileSync(src, bytes);
    const manifestPath = join(created.path, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { files: Array<Record<string, unknown>> };
    manifest.files.push({ path, size_bytes: Buffer.byteLength(bytes), checksum_sha256: computeFileChecksum(src), type: 'file' });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    return { manager, backupPath: created.path };
  }

  it('refuses a leading .. and writes nothing outside the data dir', async () => {
    const name = `${basename(lynoxDir)}-escaped.txt`;
    const outside = join(dirname(lynoxDir), name);
    escapees.push(outside, join(dirname(backupDir), name));
    const { manager, backupPath } = await backupWithEntry(`../${name}`, 'planted');
    const backupsBefore = manager.listBackups().length;

    const result = await manager.restoreBackup(backupPath);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/outside the backup/);
    expect(existsSync(outside)).toBe(false);
    // Refused before the restore's own work began: no safety backup was taken.
    expect(result.pre_restore_backup_path).toBe('');
    expect(manager.listBackups().length).toBe(backupsBefore);
  });

  it('refuses a .. inside the path, which resolves inside the data dir but leaves its entry', async () => {
    // A consistent backup: the bytes sit at their own file, so only the path is wrong.
    const { manager, backupPath } = await backupWithEntry('memory/../planted.txt', 'planted');

    const result = await manager.restoreBackup(backupPath);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/outside the backup/);
    expect(existsSync(join(lynoxDir, 'planted.txt'))).toBe(false);
  });

  it('restores the same backup when the added entry is a plain path (control)', async () => {
    const { manager, backupPath } = await backupWithEntry('memory/planted.txt', 'plain');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'planted.txt'), 'utf-8')).toBe('plain');
  });

  it('verifyBackup reports the path instead of reading through it', async () => {
    const { manager, backupPath } = await backupWithEntry('memory/../planted.txt', 'planted');
    const result = manager.verifyBackup(backupPath);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toMatch(/outside the backup/);
  });

  it('refuses a manifest whose files is not a list, without throwing', async () => {
    const manager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    const created = await manager.createBackup();
    const manifestPath = join(created.path, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: { path: 'config.json' } }));

    const result = await manager.restoreBackup(created.path);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a list/);
  });

  it('isRestorableEntryPath takes plain relative names only', () => {
    for (const ok of ['config.json', 'workspace/a/b.txt', '..env', 'a/.hidden', 'a..b/c']) {
      expect(isRestorableEntryPath(ok), ok).toBe(true);
    }
    for (const bad of ['', '/etc/passwd', '../x', 'a/../b', 'a/./b', './a', 'a//b', 'a/', 'a/..', 'a\0b', 7, null, undefined]) {
      expect(isRestorableEntryPath(bad), String(bad)).toBe(false);
    }
  });
});

describe('restoreBackup writes only where createBackup writes', () => {
  let lynoxDir: string;
  let backupDir: string;

  beforeEach(() => {
    lynoxDir = createTmpDir();
    backupDir = join(lynoxDir, 'backups');
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
    mkdirSync(join(lynoxDir, 'memory'));
    writeFileSync(join(lynoxDir, 'memory', 'a.txt'), 'kept');
  });

  afterEach(() => {
    rmSync(lynoxDir, { recursive: true, force: true });
  });

  /** A fresh backup with `extra` entries appended to its manifest, each with matching bytes in the backup. */
  async function backupWith(extra: Array<{ path: string; bytes: string }>): Promise<{ manager: BackupManager; backupPath: string }> {
    const manager = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    const created = await manager.createBackup();
    expect(created.success).toBe(true);
    const manifestPath = join(created.path, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { files: Array<Record<string, unknown>> };
    for (const { path, bytes } of extra) {
      const src = join(created.path, path);
      mkdirSync(dirname(src), { recursive: true });
      writeFileSync(src, bytes);
      const checksum = createHash('sha256').update(bytes).digest('hex');
      manifest.files.push({ path, size_bytes: Buffer.byteLength(bytes), checksum_sha256: checksum, type: 'file' });
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    // The live data drifts after the backup, so a restore that ran shows in config.json.
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'deep' }));
    return { manager, backupPath: created.path };
  }

  const liveTier = (): unknown => (JSON.parse(readFileSync(join(lynoxDir, 'config.json'), 'utf-8')) as Record<string, unknown>)['default_tier'];

  it('writes no name the inventory keeps out of a backup, and names each in the result', async () => {
    const foreign = ['http-secret', 'vault.key', 'plugins/evil/index.js'];
    const { manager, backupPath } = await backupWith(foreign.map(path => ({ path, bytes: 'planted' })));

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(true);
    for (const path of foreign) expect(existsSync(join(lynoxDir, path)), path).toBe(false);
    expect(result.skipped).toEqual(foreign);
    // Control: the rest of the same backup was restored.
    expect(liveTier()).toBe('balanced');
  });

  it('logs what it left out, since the view shows it only once', async () => {
    const foreign = ['http-secret', 'vault.key', 'a1', 'a2', 'a3', 'a4'];
    const { manager, backupPath } = await backupWith(foreign.map(path => ({ path, bytes: 'planted' })));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
      expect(result.success).toBe(true);
      const lines = write.mock.calls.map(([chunk]) => String(chunk)).filter(l => l.includes('did not write back'));
      expect(lines).toEqual(['[lynox:backup] restore did not write back 6 of the backup\'s entries (no current area matches their name; they stay in the backup): http-secret, vault.key, a1, a2, a3, …\n']);
    } finally {
      write.mockRestore();
    }
  });

  it('logs nothing about left-out entries when none were', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/b.txt', bytes: 'plain' }]);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
      expect(result.success).toBe(true);
      expect(result.skipped).toEqual([]);
      expect(write.mock.calls.some(([chunk]) => String(chunk).includes('did not write back'))).toBe(false);
    } finally {
      write.mockRestore();
    }
  });

  it('writes no case variant of a directory and no directory name as a file', async () => {
    const odd = ['Workspace/x.txt', 'Memory/x.txt', 'workspace', 'CONFIG.JSON'];
    const { manager, backupPath } = await backupWith(odd.map(path => ({ path, bytes: 'planted' })));

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(true);
    expect(existsSync(join(lynoxDir, 'Workspace'))).toBe(false);
    expect(existsSync(join(lynoxDir, 'Memory'))).toBe(false);
    expect(existsSync(join(lynoxDir, 'CONFIG.JSON'))).toBe(false);
    const workspace = join(lynoxDir, 'workspace');
    expect(existsSync(workspace) && statSync(workspace).isFile()).toBe(false);
    expect(result.skipped).toEqual(odd);
    expect(liveTier()).toBe('balanced');
  });

  it('restores a file of the user that ends in .restore-staging, and writes no name shaped like its own temp', async () => {
    const temp = 'memory/a.txt.0123456789abcdef.restore-staging';
    const { manager, backupPath } = await backupWith([
      { path: 'memory/notiz.restore-staging', bytes: 'mine' },
      { path: temp, bytes: 'planted' },
      { path: 'memory/b.txt', bytes: 'plain' },
    ]);

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'notiz.restore-staging'), 'utf-8')).toBe('mine');
    expect(existsSync(join(lynoxDir, temp))).toBe(false);
    // A temp is nobody's file: it is not reported as left out either.
    expect(result.skipped).toEqual([]);
    // Control: a plain name inside the same directory is restored.
    expect(readFileSync(join(lynoxDir, 'memory', 'b.txt'), 'utf-8')).toBe('plain');
    expect(readdirSync(join(lynoxDir, 'memory')).filter(n => /\.[0-9a-f]{16}\.restore-staging$/.test(n))).toEqual([]);
  });

  it('restores two names that differ only in case on a filesystem that keeps them apart', async () => {
    const { manager, backupPath } = await backupWith([
      { path: 'memory/Note.md', bytes: 'upper' },
      { path: 'memory/note.md', bytes: 'lower' },
    ]);

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'Note.md'), 'utf-8')).toBe('upper');
    expect(readFileSync(join(lynoxDir, 'memory', 'note.md'), 'utf-8')).toBe('lower');
  });

  /** The refusals for a folded pair (ux U-139), word for word. */
  const foldedText = (a: string, b: string): string =>
    `This backup holds "${a}" and "${b}", and this machine's filesystem takes them for one name: it does not tell upper from lower case, or two ways of writing the same letter, apart. ` +
    'Restoring would fail halfway, so the restore was refused; nothing was replaced. ' +
    'To restore this backup, use a machine whose filesystem tells these names apart (Linux usually does), or rename one of the two where the backup was made and back up again.';
  const unaskedText = (a: string, b: string, code: string): string =>
    `Could not check whether this machine's filesystem tells "${a}" and "${b}" apart (${code}), so the restore was refused; nothing was replaced. ` +
    `Check that lynox can create a file in the folder of "${a}" (a full disk or a missing permission are the usual causes), then start the restore again.`;

  /** The data dir's fold probe, asked through the data dir's anchor for a folder relative to it. */
  type FoldSeam = { namesFold: (anchor: unknown, relDir: string) => boolean };
  /** The data dir's handle, and the by-name probe used where there is none. */
  type DataAnchorSeam = { openDataDirAnchor: () => unknown; namesFoldByName: (dir: string) => boolean };

  it('refuses two names that differ only in case or Unicode form where the filesystem folds them, before replacing anything', async () => {
    for (const [a, b] of [['memory/Note.md', 'memory/note.md'], ['memory/caf\u00e9.md', 'memory/cafe\u0301.md']] as const) {
      const { manager, backupPath } = await backupWith([{ path: a, bytes: 'one' }, { path: b, bytes: 'two' }]);
      const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockReturnValue(true);
      try {
        const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
        expect(result.success, b).toBe(false);
        expect(result.error).toBe(foldedText(a, b));
        expect(result.pre_restore_backup_path).toBe('');
        expect(liveTier()).toBe('deep');
        expect(existsSync(join(lynoxDir, a))).toBe(false);
        expect(folds).toHaveBeenCalledWith(expect.anything(), 'memory');
      } finally {
        folds.mockRestore();
      }
    }
  });

  it('asks in the folder of the pair, where a filesystem may fold although the root does not', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/new/Note.md', bytes: 'one' }, { path: 'memory/new/note.md', bytes: 'two' }]);
    // Only `memory/` folds; `memory/new/` does not exist yet and would inherit it.
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockImplementation((_anchor, relDir) => relDir === 'memory');
    try {
      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
      expect(result.success).toBe(false);
      expect(result.error).toBe(foldedText('memory/new/Note.md', 'memory/new/note.md'));
      expect(folds).toHaveBeenCalledTimes(1);
      expect(folds).toHaveBeenCalledWith(expect.anything(), 'memory');
      expect(liveTier()).toBe('deep');
    } finally {
      folds.mockRestore();
    }
  });

  it('asks for every pair, not only the first', async () => {
    const { manager, backupPath } = await backupWith([
      { path: 'memory/X.md', bytes: 'one' }, { path: 'memory/x.md', bytes: 'two' },
      { path: 'artifacts/Y.md', bytes: 'three' }, { path: 'artifacts/y.md', bytes: 'four' },
    ]);
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockImplementation((_anchor, relDir) => relDir !== 'memory');
    try {
      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
      expect(result.success).toBe(false);
      expect(result.error).toBe(foldedText('artifacts/Y.md', 'artifacts/y.md'));
      expect(liveTier()).toBe('deep');
    } finally {
      folds.mockRestore();
    }
  });

  it('refuses a file one entry names where another needs a folder, where the filesystem folds them', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/A', bytes: 'a file' }, { path: 'memory/a/b.md', bytes: 'in a folder' }]);
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockReturnValue(true);
    try {
      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
      expect(result.success).toBe(false);
      expect(result.error).toBe(foldedText('memory/A', 'memory/a/b.md'));
      expect(result.pre_restore_backup_path).toBe('');
      expect(existsSync(join(lynoxDir, 'memory', 'a'))).toBe(false);
      expect(liveTier()).toBe('deep');
    } finally {
      folds.mockRestore();
    }
    // Control: where names are kept apart, both are restored.
    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'A'), 'utf-8')).toBe('a file');
    expect(readFileSync(join(lynoxDir, 'memory', 'a', 'b.md'), 'utf-8')).toBe('in a folder');
  });

  it('refuses when it cannot ask the filesystem, before replacing anything', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/Note.md', bytes: 'one' }, { path: 'memory/note.md', bytes: 'two' }]);
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockImplementation(() => {
      throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
    });
    try {
      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });
      expect(result.success).toBe(false);
      expect(result.error).toBe(unaskedText('memory/Note.md', 'memory/note.md', 'EROFS'));
      expect(result.pre_restore_backup_path).toBe('');
      expect(liveTier()).toBe('deep');
    } finally {
      folds.mockRestore();
    }
  });

  it('asks the filesystem whether it folds names: this one does not', () => {
    expect(filesystemFoldsNames(lynoxDir)).toBe(false);
    // Each lookup on its own decides: one that finds the upper-case name, one that finds the NFD form.
    expect(filesystemFoldsNames(lynoxDir, (p) => p !== p.toLowerCase() && basename(p) === basename(p).toUpperCase())).toBe(true);
    expect(filesystemFoldsNames(lynoxDir, (p) => p !== p.normalize('NFC'))).toBe(true);
    expect(filesystemFoldsNames(lynoxDir, () => false)).toBe(false);
    // The probe leaves nothing behind.
    expect(readdirSync(lynoxDir).filter(n => n.startsWith('.lynox-fold-probe-'))).toEqual([]);
  });

  it('refuses a file entry over a live folder before any live file is replaced', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/sub', bytes: 'a file' }]);
    mkdirSync(join(lynoxDir, 'memory', 'sub'));
    writeFileSync(join(lynoxDir, 'memory', 'sub', 'keep.txt'), 'kept');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/memory\/sub is a folder on this machine, the backup has a file there/);
    expect(result.pre_restore_backup_path).toBe('');
    expect(liveTier()).toBe('deep');
    expect(readFileSync(join(lynoxDir, 'memory', 'sub', 'keep.txt'), 'utf-8')).toBe('kept');
  });

  it('never writes through a link in the live data directory', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'lynox-link-target-'));
    try {
      const { manager, backupPath } = await backupWith([{ path: 'memory/linked/x.md', bytes: 'planted' }]);
      symlinkSync(outside, join(lynoxDir, 'memory', 'linked'));

      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/memory\/linked is a link on this machine/);
      expect(readdirSync(outside)).toEqual([]);
      expect(liveTier()).toBe('deep');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a folded pair in a folder that is a link by the link check, without probing through the link', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'lynox-link-target-'));
    try {
      const { manager, backupPath } = await backupWith([{ path: 'memory/linked/X.md', bytes: 'one' }, { path: 'memory/linked/x.md', bytes: 'two' }]);
      rmSync(join(lynoxDir, 'memory', 'linked'), { recursive: true, force: true });
      symlinkSync(outside, join(lynoxDir, 'memory', 'linked'));
      const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold');

      const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Refusing to restore: memory/linked is a link on this machine; the restore does not write through it. Nothing was replaced.');
      expect(result.pre_restore_backup_path).toBe('');
      expect(folds).not.toHaveBeenCalled();
      expect(readdirSync(outside)).toEqual([]);
      expect(liveTier()).toBe('deep');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // On a filesystem that folds, a lookup of one name of a pair finds the other's entry: simulated
  // here by the live entry under the other name, with the probe answering that the filesystem folds.
  it.each([
    ['a folder where the backup has the file', (dir: string) => mkdirSync(join(dir, 'memory', 'A'))],
    ['a file where the backup needs the folder', (dir: string) => writeFileSync(join(dir, 'memory', 'a'), 'live')],
  ] as const)('gives the fold refusal, not the folder or file check, when the live dir holds %s', async (_what, live) => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/A', bytes: 'a file' }, { path: 'memory/a/b.md', bytes: 'in a folder' }]);
    live(lynoxDir);
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockReturnValue(true);

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toBe(foldedText('memory/A', 'memory/a/b.md'));
    expect(folds).toHaveBeenCalledWith(expect.anything(), 'memory');
    expect(result.pre_restore_backup_path).toBe('');
    expect(liveTier()).toBe('deep');
  });

  it('control: where the filesystem keeps them apart, the folder check still refuses a folder where the backup has a file', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/A', bytes: 'a file' }, { path: 'memory/a/b.md', bytes: 'in a folder' }]);
    mkdirSync(join(lynoxDir, 'memory', 'A'));
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold').mockReturnValue(false);

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing to restore: memory/A is a folder on this machine, the backup has a file there. Nothing was replaced.');
    expect(folds).toHaveBeenCalledTimes(1);
    expect(liveTier()).toBe('deep');
  });

  it('asks by name where the platform has no fd-relative open', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/Note.md', bytes: 'one' }, { path: 'memory/note.md', bytes: 'two' }]);
    vi.spyOn(manager as unknown as DataAnchorSeam, 'openDataDirAnchor').mockImplementation(() => {
      throw new WorkspaceAccessError('UNSUPPORTED', 'fd-based workspace access is not available here');
    });
    const byName = vi.spyOn(manager as unknown as DataAnchorSeam, 'namesFoldByName').mockReturnValue(true);
    const anchored = vi.spyOn(manager as unknown as FoldSeam, 'namesFold');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toBe(foldedText('memory/Note.md', 'memory/note.md'));
    expect(byName).toHaveBeenCalledTimes(1);
    expect(byName).toHaveBeenCalledWith(join(lynoxDir, 'memory'));
    expect(anchored).not.toHaveBeenCalled();
    expect(liveTier()).toBe('deep');
  });

  it('refuses with the code when the data dir cannot be opened to ask', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/Note.md', bytes: 'one' }, { path: 'memory/note.md', bytes: 'two' }]);
    vi.spyOn(manager as unknown as DataAnchorSeam, 'openDataDirAnchor').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    const byName = vi.spyOn(manager as unknown as DataAnchorSeam, 'namesFoldByName');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toBe(unaskedText('memory/Note.md', 'memory/note.md', 'EACCES'));
    expect(byName).not.toHaveBeenCalled();
    expect(result.pre_restore_backup_path).toBe('');
    expect(liveTier()).toBe('deep');
  });

  it('neither restores nor names a file of the fold probe\'s shape, and restores its neighbour', async () => {
    const probe = 'memory/.lynox-fold-probe-0123456789ab-\u00e9a';
    const { manager, backupPath } = await backupWith([{ path: probe, bytes: 'carried by the backup' }, { path: 'memory/b.txt', bytes: 'plain' }]);

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success, String(result.error)).toBe(true);
    expect(existsSync(join(lynoxDir, probe))).toBe(false);
    expect(result.skipped).toEqual([]);
    expect(readFileSync(join(lynoxDir, 'memory', 'b.txt'), 'utf-8')).toBe('plain');
  });

  it('control: the same pair in a real folder is asked through the data dir\'s anchor', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/linked/X.md', bytes: 'one' }, { path: 'memory/linked/x.md', bytes: 'two' }]);
    mkdirSync(join(lynoxDir, 'memory', 'linked'));
    const folds = vi.spyOn(manager as unknown as FoldSeam, 'namesFold');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success, String(result.error)).toBe(true);
    expect(folds).toHaveBeenCalledTimes(1);
    expect(folds).toHaveBeenCalledWith(expect.objectContaining({ kind: 'anchor' }), 'memory/linked');
    expect(readdirSync(join(lynoxDir, 'memory', 'linked')).filter(n => n.startsWith('.lynox-fold-probe-'))).toEqual([]);
  });

  it('leaves a user file ending in .restore-staging beside a file it restores, and restores that file', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/b.txt', bytes: 'plain' }]);
    const users = join(lynoxDir, 'memory', 'b.txt.restore-staging');
    writeFileSync(users, 'mine');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success, String(result.error)).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'b.txt'), 'utf-8')).toBe('plain');
    expect(readFileSync(users, 'utf-8')).toBe('mine');
  });

  it('removes a temp and a fold probe a crashed restore left beside a file it restores', async () => {
    const { manager, backupPath } = await backupWith([{ path: 'memory/b.txt', bytes: 'plain' }]);
    const stale = join(lynoxDir, 'memory', 'b.txt.fedcba9876543210.restore-staging');
    writeFileSync(stale, 'stale');
    // And a fold probe a crash left there.
    const probe = join(lynoxDir, 'memory', '.lynox-fold-probe-0123456789ab-\u00e9a');
    writeFileSync(probe, '');
    // Control: a user's own dotfile, and one that only starts like a probe, stay.
    const dotfiles = ['.notes', '.lynox-fold-probe-mine'].map(n => join(lynoxDir, 'memory', n));
    for (const f of dotfiles) writeFileSync(f, 'mine');

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success, String(result.error)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(probe)).toBe(false);
    for (const f of dotfiles) expect(readFileSync(f, 'utf-8'), f).toBe('mine');
    // Control: a file of the live folder the restore does not name stays.
    expect(readFileSync(join(lynoxDir, 'memory', 'a.txt'), 'utf-8')).toBe('kept');
  });

  it('skips nothing in a backup it made itself, a database included', async () => {
    createTestSqlite(join(lynoxDir, 'history.db'));
    const { manager, backupPath } = await backupWith([]);
    rmSync(join(lynoxDir, 'history.db'));

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(true);
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(lynoxDir, 'history.db'))).toBe(true);
    expect(liveTier()).toBe('balanced');
  });

  it('refuses a path named twice before any live file is replaced', async () => {
    const { manager, backupPath } = await backupWith([
      { path: 'memory/twice.txt', bytes: 'one' },
      { path: 'memory/twice.txt', bytes: 'one' },
    ]);

    const result = await manager.restoreBackup(backupPath, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/names a path twice/);
    expect(result.pre_restore_backup_path).toBe('');
    expect(liveTier()).toBe('deep');
    expect(existsSync(join(lynoxDir, 'memory', 'twice.txt'))).toBe(false);
  });
});

describe('restoreBackup asks for the proof of origin', () => {
  let lynoxDir: string;
  let backupDir: string;
  const KEY = 'vault-key-provenance';

  beforeEach(() => {
    lynoxDir = createTmpDir();
    backupDir = join(lynoxDir, 'backups');
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
  });

  afterEach(() => { rmSync(lynoxDir, { recursive: true, force: true }); });

  const mgr = (encrypt: boolean, key: string | null = KEY): BackupManager =>
    new BackupManager(lynoxDir, { backupDir, retentionDays: 30, encrypt }, key);

  function readManifest(path: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf-8')) as Record<string, unknown>;
  }
  function writeManifest(path: string, manifest: Record<string, unknown>): void {
    writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest));
  }
  /** Drifts the live config so a restore that ran shows: the backup holds `balanced`. */
  function driftLive(): void {
    writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'deep' }));
  }
  const liveTier = (): unknown => (JSON.parse(readFileSync(join(lynoxDir, 'config.json'), 'utf-8')) as Record<string, unknown>)['default_tier'];

  it('signs every backup of an engine with a vault key, encrypted or not, and restores it without asking', async () => {
    for (const encrypt of [false, true]) {
      writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
      const created = await mgr(encrypt).createBackup();
      expect(created.success).toBe(true);
      const manifest = readManifest(created.path);
      expect(manifest['auth']).toEqual({ alg: 'hmac-sha256', mac: manifestMac(manifest, deriveManifestKey(KEY)) });
      driftLive();

      const result = await mgr(encrypt).restoreBackup(created.path);

      expect(result.success, String(result.error)).toBe(true);
      expect(liveTier()).toBe('balanced');
      // A restore that succeeded holds the restore lock until the process exits; the next round
      // stands for a restart.
      _resetRestoreLockForTests();
    }
  });

  it('refuses a backup whose file list was changed, and restores it once the caller allows it', async () => {
    const created = await mgr(false).createBackup();
    const manifest = readManifest(created.path);
    // An extra entry, with its file and a matching checksum: everything a forger can do without the key.
    // Inside a directory the backup carries, so only the missing proof of origin stands in its way.
    mkdirSync(join(created.path, 'memory'), { recursive: true });
    writeFileSync(join(created.path, 'memory', 'planted.txt'), 'planted');
    (manifest['files'] as unknown[]).push({ path: 'memory/planted.txt', size_bytes: 7, checksum_sha256: computeFileChecksum(join(created.path, 'memory', 'planted.txt')), type: 'file' });
    writeManifest(created.path, manifest);
    driftLive();

    const refused = await mgr(false).restoreBackup(created.path);

    expect(refused.success).toBe(false);
    expect(refused.code).toBe('unverified_backup');
    expect(refused.provenance).toBe('mismatch');
    expect(refused.pre_restore_backup_path).toBe('');
    expect(existsSync(join(lynoxDir, 'memory', 'planted.txt'))).toBe(false);
    expect(liveTier()).toBe('deep');

    const allowed = await mgr(false).restoreBackup(created.path, { allowUnverified: true });
    expect(allowed.success, String(allowed.error)).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'planted.txt'), 'utf-8')).toBe('planted');
  });

  it('refuses an encrypted backup whose manifest was turned to encrypted: false', async () => {
    const created = await mgr(true).createBackup();
    writeManifest(created.path, { ...readManifest(created.path), encrypted: false });
    driftLive();

    const refused = await mgr(true).restoreBackup(created.path);

    expect(refused.code).toBe('unverified_backup');
    expect(refused.provenance).toBe('mismatch');
    expect(liveTier()).toBe('deep');
  });

  it('refuses a backup without a signature, and one made under another vault key, until the caller allows it', async () => {
    const unsigned = await mgr(false).createBackup();
    const { auth: _auth, ...rest } = readManifest(unsigned.path);
    writeManifest(unsigned.path, rest);
    const none = await mgr(false).restoreBackup(unsigned.path);
    expect(none.code).toBe('unverified_backup');
    expect(none.provenance).toBe('none');
    expect(none.error).toMatch(/no proof of origin/);

    const foreign = await mgr(false, 'another-vault-key').createBackup();
    const other = await mgr(false).restoreBackup(foreign.path);
    expect(other.provenance).toBe('mismatch');
    expect(other.error).toMatch(/does not match this vault key/);

    driftLive();
    const allowed = await mgr(false).restoreBackup(unsigned.path, { allowUnverified: true });
    expect(allowed.success, String(allowed.error)).toBe(true);
    expect(liveTier()).toBe('balanced');
  });

  it('asks on an engine without a vault key, and restores once the caller allows it', async () => {
    const created = await mgr(false, null).createBackup();
    expect(readManifest(created.path)['auth']).toBeUndefined();
    driftLive();

    const refused = await mgr(false, null).restoreBackup(created.path);
    expect(refused.code).toBe('unverified_backup');
    expect(refused.provenance).toBe('no-key');
    expect(liveTier()).toBe('deep');

    const allowed = await mgr(false, null).restoreBackup(created.path, { allowUnverified: true });
    expect(allowed.success, String(allowed.error)).toBe(true);
    expect(liveTier()).toBe('balanced');
  });

  it('takes only the literal true as the caller allowing it', async () => {
    const created = await mgr(false, null).createBackup();
    const loose = await mgr(false, null).restoreBackup(created.path, { allowUnverified: 'yes' as unknown as boolean });
    expect(loose.code).toBe('unverified_backup');
  });

  it('refuses a plaintext file in an encrypted backup even when the caller allows an unverified one', async () => {
    const created = await mgr(true).createBackup();
    const manifest = readManifest(created.path);
    // Swap the ciphertext of config.json for plaintext and fix its entry: no key needed for that.
    writeFileSync(join(created.path, 'config.json'), JSON.stringify({ default_tier: 'planted' }));
    const entry = (manifest['files'] as Array<Record<string, unknown>>).find(e => e['path'] === 'config.json')!;
    entry['size_bytes'] = readFileSync(join(created.path, 'config.json')).length;
    entry['checksum_sha256'] = computeFileChecksum(join(created.path, 'config.json'));
    writeManifest(created.path, manifest);
    driftLive();

    const result = await mgr(true).restoreBackup(created.path, { allowUnverified: true });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/holds a file that is not/);
    expect(liveTier()).toBe('deep');
  });

  it('refuses a file swapped after the verify pass, read once and checked as staged', async () => {
    for (const encrypt of [false, true]) {
      writeFileSync(join(lynoxDir, 'config.json'), JSON.stringify({ default_tier: 'balanced' }));
      const manager = mgr(encrypt);
      const created = await manager.createBackup();
      driftLive();
      // The window between verify and staging is the safety backup; the swap lands inside it.
      const spy = vi.spyOn(manager, 'createBackup').mockImplementation(async () => {
        writeFileSync(join(created.path, 'config.json'), JSON.stringify({ default_tier: 'swapped' }));
        return { success: false, path: '', manifest: created.manifest, duration_ms: 0, error: 'stub' };
      });
      try {
        const result = await manager.restoreBackup(created.path);
        expect(result.success, `encrypt=${String(encrypt)}`).toBe(false);
        expect(result.error).toMatch(/changed after it was verified/);
        expect(liveTier()).toBe('deep');
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('refuses a file deleted after the verify pass instead of skipping it', async () => {
    const manager = mgr(false);
    const created = await manager.createBackup();
    driftLive();
    const spy = vi.spyOn(manager, 'createBackup').mockImplementation(async () => {
      rmSync(join(created.path, 'config.json'));
      return { success: false, path: '', manifest: created.manifest, duration_ms: 0, error: 'stub' };
    });
    try {
      const result = await manager.restoreBackup(created.path);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/changed after it was verified/);
      expect(liveTier()).toBe('deep');
    } finally {
      spy.mockRestore();
    }
  });

  it('does not let a leftover staging temp lend its mode to the restored file', async () => {
    const created = await mgr(false).createBackup();
    const stale = join(lynoxDir, 'config.json.0123456789abcdef.restore-staging');
    writeFileSync(stale, 'stale');
    chmodSync(stale, 0o666);

    const result = await mgr(false).restoreBackup(created.path);

    expect(result.success, String(result.error)).toBe(true);
    expect(statSync(join(lynoxDir, 'config.json')).mode & 0o777).toBe(0o600);
    expect(existsSync(stale)).toBe(false);
  });

  it('asks before it verifies the files: a backup without proof and with a missing file is a question, not a verify error', async () => {
    const created = await mgr(false).createBackup();
    const { auth: _auth, ...rest } = readManifest(created.path);
    writeManifest(created.path, rest);
    rmSync(join(created.path, 'config.json'));

    const result = await mgr(false).restoreBackup(created.path);

    expect(result.code).toBe('unverified_backup');
  });

  it('reads a malformed signature as a mismatch, without throwing', async () => {
    const created = await mgr(false).createBackup();
    const manifest = readManifest(created.path);
    const mac = (manifest['auth'] as { mac: string }).mac;
    for (const auth of [null, [], { alg: 'sha1', mac }, { alg: 'hmac-sha256', mac: 7 }, { alg: 'hmac-sha256', mac: mac.toUpperCase() }, { alg: 'hmac-sha256', mac: `${mac}zz` }]) {
      writeManifest(created.path, { ...manifest, auth });
      const result = await mgr(false).restoreBackup(created.path);
      expect(result.provenance, JSON.stringify(auth)).toBe('mismatch');
    }
  });

  it('does not sign with an empty vault key, and asks on restore', async () => {
    const created = await mgr(false, '').createBackup();
    expect(readManifest(created.path)['auth']).toBeUndefined();
    expect((await mgr(false, '').restoreBackup(created.path)).provenance).toBe('no-key');
  });

  it('refuses a manifest that is JSON null instead of throwing', async () => {
    const created = await mgr(false).createBackup();
    writeFileSync(join(created.path, 'manifest.json'), 'null');
    const result = await mgr(false).restoreBackup(created.path);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid manifest.json');
  });

  it('keys the manifest MAC apart from the file cipher, and ignores key order and the auth field', () => {
    expect(deriveManifestKey(KEY).equals(deriveBackupKey(KEY))).toBe(false);
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }] })).toBe(canonicalJson({ a: [{ c: 'x', d: 2 }], b: 1 }));
    const k = deriveManifestKey(KEY);
    expect(manifestMac({ a: 1, auth: { mac: 'x' } }, k)).toBe(manifestMac({ a: 1 }, k));
    expect(manifestMac({ a: 1 }, k)).not.toBe(manifestMac({ a: 2 }, k));
  });
});
