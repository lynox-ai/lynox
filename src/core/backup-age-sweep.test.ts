import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { BackupManager, PROVISIONED_BACKUP_MAX_AGE_DAYS } from './backup.js';
import { afterBackupAgeSweep, backupRetentionState, BACKUP_AGE_STALL_MS, sweepBackupAge, type BackupAgeSweepOutcome } from './backup-age-sweep.js';
import { acquireSlot } from './export-slot.js';
import { releaseRestoreLock, takeRestoreLock } from './restore-lock.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Its free space can be set; without that it is the disk's own. */
class Manager extends BackupManager {
  free: number | undefined;
  protected override freeBytes(dir: string): number { return this.free ?? super.freeBytes(dir); }
}

describe('sweepBackupAge: local backups under the bound while the engine runs', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function setup(opts: { maxAgeDays?: number | undefined; retentionDays?: number } = {}): { manager: Manager; backupDir: string; lynoxDir: string; lines: string[]; sweep: () => Promise<BackupAgeSweepOutcome> } {
    const root = mkdtempSync(join(tmpdir(), 'lynox-backup-age-'));
    dirs.push(root);
    const lynoxDir = join(root, 'lynox');
    const backupDir = join(root, 'backups');
    mkdirSync(join(lynoxDir, 'memory'), { recursive: true });
    mkdirSync(backupDir);
    writeFileSync(join(lynoxDir, 'memory', 'facts.md'), 'as it was');
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z'), toFake: ['Date'] });
    const maxAgeDays = 'maxAgeDays' in opts ? opts.maxAgeDays : PROVISIONED_BACKUP_MAX_AGE_DAYS;
    const manager = new Manager(lynoxDir, { backupDir, retentionDays: opts.retentionDays ?? 30, encrypt: false, maxAgeDays }, null);
    const lines: string[] = [];
    return { manager, backupDir, lynoxDir, lines, sweep: () => sweepBackupAge(manager, lynoxDir, (l) => lines.push(l)) };
  }

  const forward = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };
  const names = (dir: string): string[] => readdirSync(dir).filter((n) => /^\d{4}-/.test(n)).sort();
  async function made(manager: BackupManager): Promise<string> {
    const r = await manager.createBackup();
    expect(r.success).toBe(true);
    return basename(r.path);
  }

  it('no backup is older than 30 days and an hour in 70 days without a restart, and the one there can be restored', async () => {
    const { manager, backupDir, lynoxDir, sweep } = setup();
    const first = await made(manager);
    writeFileSync(join(lynoxDir, 'memory', 'facts.md'), 'as it is now');
    for (let h = 0; h < 70 * 24; h++) {
      forward(HOUR);
      expect(await sweep()).toBe('ok');
      for (const b of manager.listBackups()) {
        expect(Date.now() - new Date(b.created_at).getTime()).toBeLessThanOrEqual(30 * DAY + HOUR);
      }
      expect(names(backupDir).length).toBeGreaterThanOrEqual(1);
    }
    expect(names(backupDir)).not.toContain(first);
    // Two fresh ones in 70 days, not one an hour.
    expect(names(backupDir).length).toBeLessThanOrEqual(2);

    writeFileSync(join(lynoxDir, 'memory', 'facts.md'), 'broken');
    const restored = await manager.restoreBackup(join(backupDir, names(backupDir).pop()!), { allowUnverified: true });
    releaseRestoreLock('restore');
    expect(restored.success).toBe(true);
    expect(readFileSync(join(lynoxDir, 'memory', 'facts.md'), 'utf8')).toBe('as it is now');
  }, 60_000);

  it('a fresh one is made a day before the bound, not earlier', async () => {
    const { manager, backupDir, sweep } = setup();
    const first = await made(manager);
    forward(29 * DAY - HOUR);
    await sweep();
    expect(names(backupDir)).toEqual([first]);
    forward(HOUR);
    await sweep();
    // The old one is no longer the newest, and still within the bound.
    expect(names(backupDir)).toHaveLength(2);
    expect(names(backupDir)).toContain(first);
  });

  it('when the fresh one fails the newest stays past the bound, the log says so, and the next hour tries again', async () => {
    const { manager, backupDir, lines, sweep } = setup();
    const first = await made(manager);
    const fail = vi.spyOn(manager, 'createBackup').mockResolvedValue({
      success: false, path: '', duration_ms: 1, error: 'EIO: read error',
      manifest: { version: 'unknown', created_at: '', lynox_dir: '', encrypted: false, files: [], checksum: '' },
    });
    forward(40 * DAY);
    expect(await sweep()).toBe('failed');
    expect(names(backupDir)).toEqual([first]);
    expect(lines.join('')).toContain('fresh one failed: EIO: read error');
    fail.mockRestore();
    forward(HOUR);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).toHaveLength(1);
    expect(names(backupDir)).not.toContain(first);
  });

  it('a fresh one that fails its own check is removed, so the good one stays the newest', async () => {
    const { manager, backupDir, lines, sweep } = setup();
    const first = await made(manager);
    forward(40 * DAY);
    type Entry = { path: string; size_bytes: number; checksum_sha256: string; type: string };
    const inner = manager as unknown as { fileEntry(dir: string, rel: string, type: string): Entry };
    const real = inner.fileEntry.bind(manager);
    vi.spyOn(inner, 'fileEntry').mockImplementation((dir, rel, type) => ({ ...real(dir, rel, type), checksum_sha256: '0'.repeat(64) }));
    expect(await sweep()).toBe('failed');
    expect(lines.join('')).toContain('Verification failed');
    expect(names(backupDir)).toEqual([first]);
  });

  it('without room for two copies nothing is written', async () => {
    const { manager, backupDir, lines, sweep } = setup();
    const first = await made(manager);
    const create = vi.spyOn(manager, 'createBackup');
    manager.free = 2 * 'as it was'.length - 1;
    forward(40 * DAY);
    expect(await sweep()).toBe('failed');
    expect(create).not.toHaveBeenCalled();
    expect(names(backupDir)).toEqual([first]);
    expect(lines.join('')).toContain('not enough free disk space');
    manager.free = 2 * 'as it was'.length;
    expect(await sweep()).toBe('ok');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a restore or a migration import holds the data', (dir: string) => { expect(takeRestoreLock('import', dir)).toBeNull(); return () => releaseRestoreLock('import'); }],
    ['the erasure of a store connection is open', (dir: string) => {
      const db = new Database(join(dir, 'engine.db'));
      db.exec('CREATE TABLE containment_erasures (released_at TEXT); INSERT INTO containment_erasures VALUES (NULL)');
      return () => { db.exec("UPDATE containment_erasures SET released_at = 'x'"); db.close(); };
    }],
    ['an erasure runs', (dir: string) => { const s = acquireSlot(dir, 'erasure', 'command'); if (!s.ok) throw new Error('held'); return () => s.slot.release(); }],
  ])('waits while %s: nothing made, nothing removed', async (_what, hold) => {
    const { manager, backupDir, lynoxDir, sweep } = setup();
    const old = await made(manager);
    forward(DAY);
    const newer = await made(manager);
    forward(40 * DAY);
    const release = hold(lynoxDir);
    expect(await sweep()).toBe('waited');
    expect(names(backupDir)).toEqual([old, newer]);
    release();
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).toHaveLength(1);
  });

  it('waits while another backup runs', async () => {
    const { manager, sweep } = setup();
    const running = manager.createBackup();
    expect(manager.busy).toBe(true);
    expect(await sweep()).toBe('waited');
    await running;
  });

  it('a restore that starts while the fresh one is made keeps every backup it may read', async () => {
    const { manager, backupDir, lynoxDir, sweep } = setup();
    const old = await made(manager);
    forward(40 * DAY);
    const real = manager.createBackup.bind(manager);
    vi.spyOn(manager, 'createBackup').mockImplementation(async () => { const r = await real(); takeRestoreLock('restore', lynoxDir); return r; });
    expect(await sweep()).toBe('waited');
    // The fresh one may hold half of each state, so it does not stay as the newest.
    expect(names(backupDir)).toEqual([old]);
    releaseRestoreLock('restore');
  });

  it('makes no first backup, and does nothing at all without a bound', async () => {
    const none = setup();
    expect(await none.sweep()).toBe('ok');
    expect(names(none.backupDir)).toEqual([]);
    const free = setup({ maxAgeDays: undefined });
    await made(free.manager);
    forward(90 * DAY);
    expect(await free.manager.refreshNewest()).toEqual({ status: 'not_due' });
  });

  it('a folder it cannot read as a backup gets a readable one beside it, and goes at the bound', async () => {
    const { manager, backupDir, sweep } = setup();
    const first = await made(manager);
    writeFileSync(join(backupDir, first, 'manifest.json'), 'not json');
    const age = (): void => utimesSync(join(backupDir, first), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    age();
    forward(DAY);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).toHaveLength(2);
    forward(28 * DAY);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).toContain(first);
    forward(2 * DAY);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).not.toContain(first);
  });

  it.each([
    ['a database', ['history.db']],
    ['the log a database has not folded in yet', ['history.db-wal']],
    ['a file deep in a folder', ['artifacts', 'a', 'b.bin']],
    ['a workspace file', ['workspace', 'big.bin']],
    ['a single file', ['config.json']],
  ])('%s that grew since the last backup counts for the room it needs', async (_what, path) => {
    const { manager, lynoxDir, sweep } = setup();
    await made(manager);
    const file = join(lynoxDir, ...path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'x'.repeat(1000));
    const create = vi.spyOn(manager, 'createBackup').mockRejectedValue(new Error('asked'));
    manager.free = 2 * (1000 + 'as it was'.length) - 1;
    forward(40 * DAY);
    expect(await sweep()).toBe('failed');
    expect(create).not.toHaveBeenCalled();
    manager.free++;
    await sweep();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('data that shrank since the last backup needs no more than it is', async () => {
    const { manager, lynoxDir, sweep } = setup();
    writeFileSync(join(lynoxDir, 'memory', 'big.md'), 'x'.repeat(1000));
    await made(manager);
    rmSync(join(lynoxDir, 'memory', 'big.md'));
    manager.free = 2 * 'as it was'.length;
    forward(40 * DAY);
    expect(await sweep()).toBe('ok');
  });

  it('a backup past the bound that cannot be removed is a failure with a line, every hour', async () => {
    const { manager, backupDir, lines, sweep } = setup();
    const old = await made(manager);
    forward(40 * DAY);
    // The prune goes on past a folder it cannot remove; here it removes nothing.
    const prune = vi.spyOn(manager, 'pruneBackups').mockReturnValue(0);
    expect(await sweep()).toBe('failed');
    expect(names(backupDir)).toContain(old);
    expect(lines.join('')).toContain('1 backup(s) past their age limit could not be removed');
    forward(HOUR);
    expect(await sweep()).toBe('failed');
    prune.mockRestore();
    expect(await sweep()).toBe('ok');
  });

  it('counts what is past the bound in every folder, readable or not', async () => {
    const { manager, backupDir, lynoxDir } = setup();
    const old = await made(manager);
    const unread = join(backupDir, '2025-12-01T00000000Z');
    mkdirSync(unread);
    utimesSync(unread, new Date('2025-12-01T00:00:00Z'), new Date('2025-12-01T00:00:00Z'));
    const moved = new Manager(lynoxDir, { backupDir: join(lynoxDir, '..', 'moved'), retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [backupDir] }, null);
    expect(moved.pastBound(new Date())).toBe(1);
    forward(29 * DAY);
    expect(manager.pastBound(new Date())).toBe(1);
    forward(2 * DAY);
    expect(manager.pastBound(new Date())).toBe(2);
    expect(moved.pastBound(new Date())).toBe(2);
    expect(names(backupDir)).toContain(old);
  });

  it('a backup left in a former folder gets a fresh one in the folder in use, and goes at the bound', async () => {
    const { manager, backupDir, lynoxDir } = setup();
    const old = await made(manager);
    const inUse = join(lynoxDir, '..', 'moved');
    const moved = new Manager(lynoxDir, { backupDir: inUse, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [backupDir] }, null);
    forward(31 * DAY);
    expect(names(backupDir)).toEqual([old]);
    expect(await sweepBackupAge(moved, lynoxDir, () => undefined)).toBe('ok');
    expect(names(inUse)).toHaveLength(1);
    expect(names(backupDir)).toEqual([]);
  });

  it('never throws: a prune that throws is a failure with a line', async () => {
    const { manager, lines, sweep } = setup();
    vi.spyOn(manager, 'pruneBackups').mockImplementation(() => { throw new Error('EACCES'); });
    expect(await sweep()).toBe('failed');
    expect(lines.join('')).toContain('hourly backup age check failed');
  });

  it('the health word: stalled after a failure until a round runs through, and when none has for hours', () => {
    const start = { cleanAt: 0, failed: false };
    expect(backupRetentionState(start, BACKUP_AGE_STALL_MS)).toBe('ok');
    expect(backupRetentionState(start, BACKUP_AGE_STALL_MS + 1)).toBe('stalled');
    const failed = afterBackupAgeSweep(start, 'failed', HOUR);
    expect(backupRetentionState(failed, HOUR)).toBe('stalled');
    // A round that waited does not take a failure back, and does not count as one.
    expect(backupRetentionState(afterBackupAgeSweep(failed, 'waited', 2 * HOUR), 2 * HOUR)).toBe('stalled');
    expect(backupRetentionState(afterBackupAgeSweep(start, 'waited', HOUR), HOUR)).toBe('ok');
    expect(backupRetentionState(afterBackupAgeSweep(failed, 'ok', 2 * HOUR), 2 * HOUR)).toBe('ok');
  });
});
