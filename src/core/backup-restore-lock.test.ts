import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupManager, IMPORT_REFUSED_FOR_RESTORE, IMPORT_RUNNING, RESTORE_REFUSED_FOR_IMPORT, RESTORE_RUNNING, type RestoreResult } from './backup.js';
import { reloadConfig } from './config.js';
import { EngineDb } from './engine-db.js';
import { MigrationExporter } from './migration-export.js';
import { MigrationImporter, RestoreLockedError } from './migration-import.js';
import { deriveTransferKey, deserializePublicKey, generateEphemeralKeypair, serializePublicKey } from './migration-crypto.js';
import { _resetRestoreLockForTests, restoreLockHolder, restoreLockRefusal, takeRestoreLock } from './restore-lock.js';
import { _resetWorkspaceAccess } from './workspace-access.js';

// The restore and the migration import share one process-wide lock: a second taker is refused at
// once, a taker that succeeded keeps it until the process exits, and one that failed frees it.

const VAULT_KEY = 'restore-lock-test-key-2026';

let tmp: string;
let data: string;
let backupDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  _resetRestoreLockForTests();
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-restore-lock-')));
  data = join(tmp, 'data');
  backupDir = join(tmp, 'backups');
  mkdirSync(join(data, 'memory'), { recursive: true });
  for (const k of ['LYNOX_DATA_DIR', 'LYNOX_DIR', 'LYNOX_WORKSPACE_ROOT', 'LYNOX_BILLING_TIER']) saved[k] = process.env[k];
  process.env['LYNOX_DATA_DIR'] = data;
  delete process.env['LYNOX_DIR'];
  delete process.env['LYNOX_WORKSPACE_ROOT'];
  delete process.env['LYNOX_BILLING_TIER'];
  reloadConfig();
  _resetWorkspaceAccess();
});

afterEach(() => {
  _resetRestoreLockForTests();
  _resetWorkspaceAccess();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  reloadConfig();
  rmSync(tmp, { recursive: true, force: true });
});

const manager = (): BackupManager => new BackupManager(data, { backupDir, retentionDays: 30, encrypt: false }, null);

/** A backup of `memory/x.md` holding 'backed up', with the live file changed after it. */
async function backupThenChange(m: BackupManager): Promise<string> {
  writeFileSync(join(data, 'memory', 'x.md'), 'backed up');
  const created = await m.createBackup();
  expect(created.success, String(created.error)).toBe(true);
  writeFileSync(join(data, 'memory', 'x.md'), 'live');
  return created.path;
}

/** An importer on its own data dir holding a complete bundle, ready for `restore()`. */
function receivedImporter(): MigrationImporter {
  const src = join(tmp, 'import-src');
  const dst = join(tmp, 'import-dst');
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  new EngineDb(join(src, 'engine.db'), VAULT_KEY).close();
  const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: VAULT_KEY });
  const handshake = importer.startHandshake('c'.repeat(64));
  const keypair = generateEphemeralKeypair();
  const key = deriveTransferKey(keypair.privateKey, deserializePublicKey(handshake.serverPubKey), Buffer.from(handshake.challengeNonce, 'hex'));
  importer.completeHandshake(serializePublicKey(keypair.publicKey));
  const { manifest, chunks } = new MigrationExporter({ lynoxDir: src, vaultKey: VAULT_KEY }).export(key);
  importer.setManifest(manifest);
  for (const chunk of chunks) importer.receiveChunk(chunk);
  expect(importer.isComplete()).toBe(true);
  return importer;
}

describe('the restore lock', { timeout: 30_000 }, () => {
  it('is free before any restore or import (control)', () => {
    expect(restoreLockHolder()).toBeNull();
  });

  it('words each refusal for who holds the lock and who was refused', () => {
    expect(RESTORE_RUNNING).toBe('A restore is already running, so this one was not started. Wait for the running restore: when it succeeds, the instance restarts. If the instance does not restart, the running restore did not succeed, and you can start a restore again.');
    expect(RESTORE_REFUSED_FOR_IMPORT).toBe('A migration import is running, so this restore was not started. When the import is done, the instance restarts, whether the import succeeded or not. After the restart, you can start the restore again.');
    expect(IMPORT_RUNNING).toBe('A migration import is already running, so this import was not started. When the running import is done, the instance restarts, whether it succeeded or not. After the restart, you can start the import again.');
    expect(IMPORT_REFUSED_FOR_RESTORE).toBe('A restore is running, so this import was not started. Wait for the restore: when it succeeds, the instance restarts. If the instance does not restart, the restore did not succeed. Either way, you can then start the import again.');
    expect(restoreLockRefusal('restore', 'restore')).toBe(RESTORE_RUNNING);
    expect(restoreLockRefusal('import', 'restore')).toBe(RESTORE_REFUSED_FOR_IMPORT);
    expect(restoreLockRefusal('import', 'import')).toBe(IMPORT_RUNNING);
    expect(restoreLockRefusal('restore', 'import')).toBe(IMPORT_REFUSED_FOR_RESTORE);
  });

  it('refuses a second restore at once while the first runs, without waiting for it', async () => {
    const m = manager();
    const path = await backupThenChange(m);
    let firstSettled = false;
    const first = m.restoreBackup(path, { allowUnverified: true }).finally(() => { firstSettled = true; });
    const second = await manager().restoreBackup(path, { allowUnverified: true });
    // Answered while the first was still running: the second never waited on it.
    expect(firstSettled).toBe(false);
    expect(second).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: 'restore_in_progress', error: RESTORE_RUNNING });
    const done = await first;
    expect(done.success, String(done.error)).toBe(true);
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('backed up');
  });

  it('refuses an import while a restore runs, with the import-refused text', async () => {
    const m = manager();
    const path = await backupThenChange(m);
    const importer = receivedImporter();
    const first = m.restoreBackup(path, { allowUnverified: true });
    let refused: unknown = null;
    try { importer.restore(); } catch (err) { refused = err; }
    expect(refused).toBeInstanceOf(RestoreLockedError);
    expect((refused as RestoreLockedError).heldBy).toBe('restore');
    expect((refused as Error).message).toBe(IMPORT_REFUSED_FOR_RESTORE);
    expect((await first).success).toBe(true);
  });

  it('refuses a restore while an import runs, with the import text, and the import goes through', async () => {
    const m = manager();
    const path = await backupThenChange(m);
    const importer = receivedImporter();
    let during: Promise<RestoreResult> | null = null;
    importer.restore(() => { during ??= m.restoreBackup(path, { allowUnverified: true }); });
    expect(during).not.toBeNull();
    const refused = await (during as unknown as Promise<RestoreResult>);
    expect(refused).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: 'import_in_progress', error: RESTORE_REFUSED_FOR_IMPORT });
    // Nothing was replaced by the refused restore.
    expect(readFileSync(join(data, 'memory', 'x.md'), 'utf8')).toBe('live');
    // The import succeeded, and its route ends the process: the lock stays held until then.
    expect(restoreLockHolder()).toBe('import');
  });

  it('stays held after a successful restore, so a new restore and a new import are both refused', async () => {
    const m = manager();
    const path = await backupThenChange(m);
    const done = await m.restoreBackup(path, { allowUnverified: true });
    expect(done.success, String(done.error)).toBe(true);
    expect(restoreLockHolder()).toBe('restore');

    const again = await manager().restoreBackup(path, { allowUnverified: true });
    expect(again).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: 'restore_in_progress', error: RESTORE_RUNNING });
    expect(() => receivedImporter().restore()).toThrow(IMPORT_REFUSED_FOR_RESTORE);
    expect(restoreLockHolder()).toBe('restore');
  });

  it('is free again after a failed restore, and a restore then goes through', async () => {
    const m = manager();
    const path = await backupThenChange(m);
    const failed = await m.restoreBackup(join(tmp, 'no-such-backup'), { allowUnverified: true });
    expect(failed.success).toBe(false);
    expect(failed.code).toBeUndefined();
    expect(restoreLockHolder()).toBeNull();
    const after = await m.restoreBackup(path, { allowUnverified: true });
    expect(after.success, String(after.error)).toBe(true);
  });

  it('is free again after a restore refused for lack of proof of origin', async () => {
    const m = manager();
    const path = await backupThenChange(m);
    const refused = await m.restoreBackup(path);
    expect(refused.code).toBe('unverified_backup');
    expect(restoreLockHolder()).toBeNull();
  });

  it('refuses an import while another import holds the lock, with the import text', () => {
    expect(takeRestoreLock('import', data)).toBeNull();
    expect(() => receivedImporter().restore()).toThrow(IMPORT_RUNNING);
    expect(restoreLockHolder()).toBe('import');
  });

  it('takes the lock before the import runs and frees it when the import throws', () => {
    const importer = receivedImporter();
    let inside: unknown = 'not called';
    vi.spyOn(importer as unknown as { restoreLocked: () => unknown }, 'restoreLocked').mockImplementation(() => {
      inside = restoreLockHolder();
      throw new Error('import failed');
    });
    expect(() => importer.restore()).toThrow('import failed');
    expect(inside).toBe('import');
    expect(restoreLockHolder()).toBeNull();
  });

  it('with lockHeld, runs under the lock its caller took, does not take it again, and keeps it on success', () => {
    const importer = receivedImporter();
    expect(takeRestoreLock('import', join(tmp, 'import-dst'))).toBeNull();
    let inside: unknown = 'not called';
    importer.restore(() => { if (inside === 'not called') inside = restoreLockHolder(); }, { lockHeld: true });
    expect(inside).toBe('import');
    expect(restoreLockHolder()).toBe('import');
  });

  it('with lockHeld, refuses when the caller does not hold the lock for an import, and leaves a restore\'s lock alone', () => {
    expect(() => receivedImporter().restore(undefined, { lockHeld: true })).toThrow('does not hold the restore lock');
    expect(restoreLockHolder()).toBeNull();
    expect(takeRestoreLock('restore', data)).toBeNull();
    expect(() => receivedImporter().restore(undefined, { lockHeld: true })).toThrow('does not hold the restore lock');
    expect(restoreLockHolder()).toBe('restore');
  });

  it('with lockHeld, refuses when the caller holds the import lock on another data directory', () => {
    const importer = receivedImporter();
    expect(takeRestoreLock('import', data)).toBeNull();
    expect(() => importer.restore(undefined, { lockHeld: true })).toThrow('does not hold the restore lock for an import on this data directory');
    expect(restoreLockHolder()).toBe('import');
  });

  it('with lockHeld, frees the lock when the import throws', () => {
    const importer = receivedImporter();
    expect(takeRestoreLock('import', join(tmp, 'import-dst'))).toBeNull();
    vi.spyOn(importer as unknown as { restoreLocked: () => unknown }, 'restoreLocked').mockImplementation(() => { throw new Error('import failed'); });
    expect(() => importer.restore(undefined, { lockHeld: true })).toThrow('import failed');
    expect(restoreLockHolder()).toBeNull();
  });

  it('is free again after an import that throws on damaged data', () => {
    const importer = receivedImporter();
    // Every received chunk overwritten: the restore's checks refuse it before anything is replaced.
    const received = (importer as unknown as { session: { receivedChunks: Map<number, Buffer> } }).session.receivedChunks;
    for (const buf of received.values()) buf.fill(0x41);
    expect(() => importer.restore()).toThrow();
    expect(restoreLockHolder()).toBeNull();
  });
});
