import { describe, it, expect, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { BACKUP_HOLD_WARN_MS, BackupManager, FRESH_BACKUP_OWED, PROVISIONED_BACKUP_MAX_AGE_DAYS } from './backup.js';
import { afterBackupAgeSweep, backupRetentionState, BACKUP_AGE_STALL_MS, sweepBackupAge, type BackupAgeSweepOutcome, type BackupAgeSweepState } from './backup-age-sweep.js';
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

  function setup(opts: { maxAgeDays?: number | undefined; retentionDays?: number } = {}): { word: () => string; manager: Manager; backupDir: string; lynoxDir: string; lines: string[]; told: string[]; sweep: () => Promise<BackupAgeSweepOutcome> } {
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
    // The days the owner's notice was handed, as the engine's listener gets them.
    const told: string[] = [];
    let state: BackupAgeSweepState = { cleanAt: Date.now(), failed: false };
    return { word: () => backupRetentionState(state, Date.now()), manager, backupDir, lynoxDir, lines, told, sweep: async () => {
      const outcome = await sweepBackupAge(manager, lynoxDir, (l) => lines.push(l), (goes) => told.push(goes.toISOString().slice(0, 10)));
      state = afterBackupAgeSweep(state, outcome, Date.now());
      return outcome;
    } };
  }

  /** From here on a backup names a wrong checksum, so its own check refuses it. */
  function failCheck(manager: BackupManager): void {
    type Entry = { path: string; size_bytes: number; checksum_sha256: string; type: string };
    const inner = manager as unknown as { fileEntry(dir: string, rel: string, type: string): Entry };
    const real = inner.fileEntry.bind(manager);
    vi.spyOn(inner, 'fileEntry').mockImplementation((dir, rel, type) => ({ ...real(dir, rel, type), checksum_sha256: '0'.repeat(64) }));
  }

  const forward = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };
  const names = (dir: string): string[] => readdirSync(dir).filter((n) => /^\d{4}-/.test(n)).sort();
  async function made(manager: BackupManager): Promise<string> {
    const r = await manager.createBackup();
    expect(r.success).toBe(true);
    return basename(r.path);
  }

  it('no backup is ever older than 30 days in 70 days without a restart, and the one there can be restored', async () => {
    const { manager, backupDir, lynoxDir, sweep } = setup();
    const first = await made(manager);
    writeFileSync(join(lynoxDir, 'memory', 'facts.md'), 'as it is now');
    const oldest = (): number => Math.max(...manager.listBackups().map((b) => Date.now() - new Date(b.created_at).getTime()));
    let reached = 0;
    for (let h = 0; h < 70 * 24; h++) {
      forward(HOUR);
      // Asked before the round: that is when a backup is oldest.
      reached = Math.max(reached, oldest());
      expect(await sweep()).toBe('ok');
      expect(names(backupDir).length).toBeGreaterThanOrEqual(1);
    }
    expect(reached).toBeLessThanOrEqual(30 * DAY);
    expect(reached).toBeGreaterThan(29 * DAY);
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

  it('the old one goes two hours before the 30 days are over, not earlier, whatever the retention setting', async () => {
    for (const retentionDays of [30, 90, 0]) {
      const { manager, backupDir, sweep } = setup({ retentionDays });
      const first = await made(manager);
      forward(30 * DAY - 2 * HOUR);
      await sweep();
      expect(names(backupDir), String(retentionDays)).toContain(first);
      expect(manager.pastBound(new Date())).toBe(0);
      forward(1000);
      expect(manager.pastBound(new Date())).toBe(1);
      await sweep();
      expect(names(backupDir), String(retentionDays)).toHaveLength(1);
      expect(names(backupDir), String(retentionDays)).not.toContain(first);
      vi.useRealTimers();
    }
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
    expect(lines.join('')).toContain('making it failed: EIO: read error');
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
    failCheck(manager);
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

  /**
   * An engine.db with one open erasure of a store connection; the returned call finishes it. The
   * table carries the two record columns a backup reads to leave contained copies out: a backup
   * that cannot read them fails rather than copying.
   */
  function openErasure(dir: string): () => void {
    const db = new Database(join(dir, 'engine.db'));
    db.exec("CREATE TABLE containment_erasures (released_at TEXT, containers_json TEXT NOT NULL DEFAULT '{}', derived_json TEXT NOT NULL DEFAULT '{}'); INSERT INTO containment_erasures (released_at) VALUES (NULL)");
    return () => { db.exec("UPDATE containment_erasures SET released_at = 'x'"); db.close(); };
  }

  it('an open erasure of a store connection holds back the fresh copy, and the bound wins: the word and the log say so from five days before it, and at it the last backup goes too', async () => {
    const { manager, backupDir, lynoxDir, lines, told, sweep, word } = setup();
    const older = await made(manager);
    forward(HOUR);
    const last = await made(manager);
    const finish = openErasure(lynoxDir);
    const create = vi.spyOn(manager, 'createBackup');
    forward(24 * DAY);
    expect(await sweep()).toBe('ok');
    expect(word()).toBe('ok');
    expect(told, 'the owner hears nothing before the five days').toEqual([]);
    forward(DAY);
    expect(await sweep()).toBe('failed');
    expect(word()).toBe('stalled');
    // The owner's notice is handed the same day the log names.
    expect(told).toEqual(['2026-01-30']);
    // The day, and nothing that names the store or its connection.
    expect(lines.at(-1)).toBe('[lynox:backup] The last backup goes at its age limit on 2026-01-30 without a fresh one: the open deletion of a store connection\'s data holds it back. Starting the failed deletion again ends this\n');
    expect(names(backupDir)).toEqual([older, last]);
    for (let h = 0; h < 5 * 24; h++) { forward(HOUR); expect(await sweep()).toBe('failed'); }
    expect(names(backupDir)).toEqual([]);
    expect(lines.join('')).toContain('at their age limit without a fresh one');
    expect(existsSync(join(lynoxDir, FRESH_BACKUP_OWED))).toBe(true);
    expect(lines.at(-1)).toContain('a fresh one is owed');
    expect(create).not.toHaveBeenCalled();
    finish();
    expect(await sweep()).toBe('ok');
    expect(word()).toBe('ok');
    expect(names(backupDir)).toHaveLength(1);
    expect(existsSync(join(lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  it('a newest found broken does not hide the last usable one: the word warns five days before that one goes', async () => {
    const { manager, backupDir, lynoxDir, sweep, lines } = setup();
    const usable = await made(manager);
    openErasure(lynoxDir);
    forward(10 * DAY);
    // A newer backup another process made, whose files changed since.
    const other = new Manager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false }, null);
    vi.spyOn(other as unknown as { storeErasureSeen(): string | null }, 'storeErasureSeen').mockReturnValue('none');
    const spoilt = basename((await other.createBackup()).path);
    writeFileSync(join(backupDir, spoilt, 'memory', 'facts.md'), 'changed');
    forward(15 * DAY);
    expect(await sweep()).toBe('failed');
    expect(lines.at(-1)).toContain('The last backup goes at its age limit on 2026-01-30');
    expect(names(backupDir)).toEqual([usable, spoilt]);
  });

  it('an erasure released while the round ran removes nothing at the bound', async () => {
    const { manager, backupDir, lynoxDir, sweep } = setup();
    const last = await made(manager);
    const finish = openErasure(lynoxDir);
    forward(31 * DAY);
    const prune = manager.pruneBackups.bind(manager);
    vi.spyOn(manager, 'pruneBackups').mockImplementationOnce((...a) => { finish(); return prune(...a); });
    await sweep();
    expect(names(backupDir)).toContain(last);
    expect(existsSync(join(lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  it('with the folder in use empty, the last backup in a former folder is the one the word warns of', async () => {
    const s = setup();
    await made(s.manager);
    openErasure(s.lynoxDir);
    const moved = join(s.lynoxDir, '..', 'moved');
    const there = new Manager(s.lynoxDir, { backupDir: moved, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [s.backupDir] }, null);
    const lines: string[] = [];
    forward(24 * DAY);
    // A fresh one is due in the empty folder, and the erasure holds it back: nothing to warn of yet.
    expect(await sweepBackupAge(there, s.lynoxDir, (l) => lines.push(l))).toBe('waited');
    expect(lines).toEqual([]);
    forward(DAY);
    expect(await sweepBackupAge(there, s.lynoxDir, (l) => lines.push(l))).toBe('failed');
    expect(lines.at(-1)).toContain('The last backup goes at its age limit on 2026-01-30');
  });

  it('with the erasure closed, the newest stays past the bound beside nothing else, as before', async () => {
    const { manager, backupDir, lynoxDir, sweep } = setup();
    const last = await made(manager);
    const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
      success: false, path: '', duration_ms: 1, error: 'EIO',
      manifest: { version: 'unknown', created_at: '', lynox_dir: '', encrypted: false, files: [], checksum: '' },
    });
    forward(40 * DAY);
    expect(await sweep()).toBe('failed');
    expect(create).toHaveBeenCalled();
    expect(names(backupDir)).toEqual([last]);
    expect(existsSync(join(lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  /** The last backup gone at the bound under an open erasure; the returned call finishes the erasure. */
  async function goneAtBound(s: ReturnType<typeof setup>): Promise<() => void> {
    await made(s.manager);
    const finish = openErasure(s.lynoxDir);
    forward(31 * DAY);
    expect(await s.sweep()).toBe('failed');
    expect(names(s.backupDir)).toEqual([]);
    return finish;
  }

  it('the backup owed stays owed after a restart, while the erasure is open and once it is not', async () => {
    const s = setup();
    const finish = await goneAtBound(s);
    const again = new Manager(s.lynoxDir, { backupDir: s.backupDir, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, null);
    const lines: string[] = [];
    forward(DAY);
    expect(await sweepBackupAge(again, s.lynoxDir, (l) => lines.push(l))).toBe('failed');
    expect(lines.join('')).toContain('a fresh one is owed');
    finish();
    again.free = 0;
    expect(await sweepBackupAge(again, s.lynoxDir, () => undefined)).toBe('failed');
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(true);
    again.free = undefined;
    expect(await sweepBackupAge(again, s.lynoxDir, () => undefined)).toBe('ok');
    expect(names(s.backupDir)).toHaveLength(1);
  });

  it('the backup owed stays owed in a changed backup folder, and the fresh one goes there', async () => {
    const s = setup();
    const finish = await goneAtBound(s);
    finish();
    const moved = join(s.lynoxDir, '..', 'moved');
    const there = new Manager(s.lynoxDir, { backupDir: moved, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [s.backupDir] }, null);
    expect(await sweepBackupAge(there, s.lynoxDir, () => undefined)).toBe('ok');
    expect(names(moved)).toHaveLength(1);
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  it('a newest that is not whole does not end the backup owed: the word stays stalled and a fresh one is made', async () => {
    const s = setup();
    const finish = await goneAtBound(s);
    finish();
    s.manager.free = 0;
    expect(await s.sweep()).toBe('failed');
    // A backup another process made, whose files changed since.
    s.manager.free = undefined;
    const other = new Manager(s.lynoxDir, { backupDir: s.backupDir, retentionDays: 30, encrypt: false }, null);
    const spoilt = basename((await other.createBackup()).path);
    writeFileSync(join(s.backupDir, spoilt, 'memory', 'facts.md'), 'changed');
    s.manager.free = 0;
    expect(await s.sweep()).toBe('failed');
    expect(s.word()).toBe('stalled');
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(true);
    s.manager.free = undefined;
    expect(await s.sweep()).toBe('ok');
    expect(names(s.backupDir).filter((n) => n !== spoilt)).toHaveLength(1);
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  it('a whole newest made elsewhere ends the backup owed without a copy of its own', async () => {
    const s = setup();
    const finish = await goneAtBound(s);
    finish();
    await made(new Manager(s.lynoxDir, { backupDir: s.backupDir, retentionDays: 30, encrypt: false }, null));
    const create = vi.spyOn(s.manager, 'createBackup');
    expect(await s.sweep()).toBe('ok');
    expect(create).not.toHaveBeenCalled();
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  it('the note owed is ended only by a copy that stays: one an erasure disturbed is removed and the note stays', async () => {
    const s = setup();
    const finish = await goneAtBound(s);
    finish();
    let asked = 0;
    expect(await s.manager.refreshNewest(() => ++asked === 1)).toEqual({ status: 'disturbed' });
    expect(names(s.backupDir)).toEqual([]);
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(true);
    expect(await s.manager.refreshNewest(() => true)).toEqual({ status: 'made' });
    expect(existsSync(join(s.lynoxDir, FRESH_BACKUP_OWED))).toBe(false);
  });

  it('a note that would be written through a link is not written, and the last backup goes all the same, with a line', async () => {
    const { manager, backupDir, lynoxDir } = setup();
    await made(manager);
    const target = join(lynoxDir, '..', 'elsewhere');
    symlinkSync(target, join(lynoxDir, FRESH_BACKUP_OWED));
    forward(31 * DAY);
    const lines: string[] = [];
    const log = vi.spyOn(process.stderr, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
    try {
      expect(manager.removePastBound(new Date())).toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(names(backupDir)).toEqual([]);
    expect(existsSync(target)).toBe(false);
    expect(lines.join('')).toBe('[lynox:backup] The note that a fresh backup is owed could not be written (EEXIST) — the backups at their age limit go anyway\n');
  });

  it('a note owed that cannot be written does not hold the removal: the last backup goes at the bound, with a line, and the word is stalled', async () => {
    const { manager, backupDir, lynoxDir, sweep, word } = setup();
    await made(manager);
    openErasure(lynoxDir);
    // A folder where the note goes: it cannot be written as a file.
    mkdirSync(join(lynoxDir, FRESH_BACKUP_OWED));
    forward(31 * DAY);
    const lines: string[] = [];
    const log = vi.spyOn(process.stderr, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
    try {
      expect(await sweep()).toBe('failed');
    } finally {
      log.mockRestore();
    }
    expect(word()).toBe('stalled');
    expect(names(backupDir)).toEqual([]);
    expect(lines.join('')).toContain('[lynox:backup] The note that a fresh backup is owed could not be written (EEXIST) — the backups at their age limit go anyway\n');
  });

  it('an engine.db that cannot be read holds back the fresh copy too, and the last backup stays, however long', async () => {
    const { manager, backupDir, lynoxDir, lines, sweep } = setup();
    const last = await made(manager);
    writeFileSync(join(lynoxDir, 'engine.db'), 'x'.repeat(5000));
    forward(40 * DAY);
    for (let h = 0; h < 6; h++) {
      expect(await sweep()).toBe('failed');
      forward(HOUR);
    }
    expect(names(backupDir)).toEqual([last]);
    expect(lines.join('')).toContain('engine.db cannot be read');
  });

  it('an engine.db that cannot be read is not taken for an open erasure: five days before the bound, with no copy due, nothing warns of the last backup going', async () => {
    const { manager, backupDir, lynoxDir, lines, sweep } = setup();
    const last = await made(manager);
    writeFileSync(join(lynoxDir, 'engine.db'), 'x'.repeat(5000));
    forward(25 * DAY);
    // Inside the window in which an open erasure would warn, and before a fresh copy is due.
    expect(Date.now()).toBeGreaterThanOrEqual(manager.lastGoesAt()!.getTime() - BACKUP_HOLD_WARN_MS);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).toEqual([last]);
    expect(lines.join('')).not.toContain('The last backup goes at its age limit');
  });

  it.each([
    ['its files changed', (dir: string) => writeFileSync(join(dir, 'memory', 'facts.md'), 'changed')],
    ['its proof of origin is missing', (dir: string) => {
      const path = join(dir, 'manifest.json');
      const { auth: _auth, ...rest } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify(rest));
    }],
  ])('a newest backup that is not whole (%s) does not send the last good one away', async (_what, spoil) => {
    const { backupDir, lynoxDir } = setup();
    const signed = (): Manager => new Manager(lynoxDir, { backupDir, retentionDays: 7, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, 'k'.repeat(64));
    const good = await made(signed());
    forward(HOUR);
    const bad = await made(signed());
    spoil(join(backupDir, bad));
    forward(10 * DAY);
    // Another process than the one that made them, as after a restart.
    const manager = signed();
    expect(manager.pruneBackups()).toBe(0);
    const create = vi.spyOn(manager, 'createBackup').mockResolvedValueOnce({
      success: false, path: '', duration_ms: 1, error: 'EIO',
      manifest: { version: 'unknown', created_at: '', lynox_dir: '', encrypted: false, files: [], checksum: '' },
    });
    expect(await sweepBackupAge(manager, lynoxDir, () => undefined)).toBe('failed');
    expect(names(backupDir)).toContain(good);
    expect(await sweepBackupAge(manager, lynoxDir, () => undefined)).toBe('ok');
    expect(create).toHaveBeenCalledTimes(2);
    expect(names(backupDir)).not.toContain(good);
    expect(names(backupDir)).toHaveLength(1);
  });

  describe('under the bound, a newest that is not usable', () => {
    /**
     * Three backups 40, 35 and 20 days old: the two older ones are past the bound. Made by the
     * setup's manager; `fresh` is another one on the same folders, which has checked none of them.
     */
    async function three(): Promise<{ backupDir: string; lynoxDir: string; oldest: string; older: string; newest: string; fresh: () => Manager; file: (name: string) => string }> {
      const { manager, backupDir, lynoxDir } = setup();
      const oldest = await made(manager);
      forward(5 * DAY);
      const older = await made(manager);
      forward(15 * DAY);
      const newest = await made(manager);
      forward(20 * DAY);
      const fresh = (): Manager => new Manager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, null);
      return { backupDir, lynoxDir, oldest, older, newest, fresh, file: (name) => join(backupDir, name, 'memory', 'facts.md') };
    }

    it('a newest found broken keeps the newest usable one before it past the bound, and nothing else', async () => {
      const { backupDir, oldest, older, newest, fresh, file } = await three();
      writeFileSync(file(newest), 'changed since');
      expect(fresh().pruneBackups()).toBe(1);
      expect(names(backupDir)).toEqual([older, newest]);
      expect(names(backupDir)).not.toContain(oldest);
    });

    it('with none usable only the newest stays', async () => {
      const { backupDir, oldest, older, newest, fresh, file } = await three();
      for (const name of [oldest, older, newest]) writeFileSync(file(name), 'changed since');
      expect(fresh().pruneBackups()).toBe(2);
      expect(names(backupDir)).toEqual([newest]);
    });

    it.skipIf(process.getuid?.() === 0)('a backup whose check could not run stays, and so does the usable one before it; a broken one between goes', async () => {
      const { backupDir, oldest, older, newest, fresh, file } = await three();
      writeFileSync(file(older), 'changed since');
      chmodSync(file(newest), 0o000);
      try {
        const m = fresh();
        expect(m.pruneBackups()).toBe(1);
        expect(names(backupDir)).toEqual([oldest, newest]);
        // Not checked, not broken: a newest found broken would keep the oldest past the bound as well,
        // but nothing the oldest's stay hangs on would be a check that could not run.
        expect(m.checksHeld(new Date()), 'the newest counts as not checked').toBe(true);
      } finally {
        chmodSync(file(newest), 0o600);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a folder inside a backup that cannot be searched is not checked, not broken: that backup stays', async () => {
      const { backupDir, oldest, older, newest, fresh, file } = await three();
      writeFileSync(file(newest), 'changed since');
      const folder = join(backupDir, older, 'memory');
      chmodSync(folder, 0o000);
      try {
        expect(fresh().pruneBackups()).toBe(0);
        expect(names(backupDir)).toEqual([oldest, older, newest]);
      } finally {
        chmodSync(folder, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('with none usable the newest stays, and one that could not be checked; broken ones go', async () => {
      const { backupDir, oldest, older, newest, fresh, file } = await three();
      writeFileSync(file(newest), 'changed since');
      writeFileSync(file(oldest), 'changed since');
      chmodSync(file(older), 0o000);
      try {
        expect(fresh().pruneBackups()).toBe(1);
        expect(names(backupDir)).toEqual([older, newest]);
      } finally {
        chmodSync(file(older), 0o600);
      }
    });

    it('a newest found broken gets a fresh one, and then what is past the bound goes', async () => {
      const { backupDir, lynoxDir, newest, fresh, file } = await three();
      writeFileSync(file(newest), 'changed since');
      expect(await sweepBackupAge(fresh(), lynoxDir, () => undefined)).toBe('ok');
      const left = names(backupDir);
      expect(left).toHaveLength(2);
      expect(left[0]).toBe(newest);
    });

    it('with none usable here, a former folder with a backup past the bound holds the prune', async () => {
      const { manager, backupDir, lynoxDir } = setup();
      const former = await made(manager);
      forward(10 * DAY);
      const inUse = join(lynoxDir, '..', 'moved');
      const moved = (): Manager => new Manager(lynoxDir, { backupDir: inUse, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [backupDir] }, null);
      const a = await made(moved());
      forward(5 * DAY);
      const b = await made(moved());
      for (const name of [a, b]) writeFileSync(join(inUse, name, 'memory', 'facts.md'), 'changed since');
      forward(20 * DAY);
      expect(moved().pruneBackups()).toBe(0);
      expect(names(backupDir)).toEqual([former]);
      expect(names(inUse)).toEqual([a, b]);
    });

    it('each backup is checked once per process, and one that could not be checked again only after half an hour', async () => {
      const { fresh, file, newest } = await three();
      writeFileSync(file(newest), 'changed since');
      const m = fresh();
      const verify = vi.spyOn(m, 'verifyBackup');
      m.pruneBackups();
      const first = verify.mock.calls.length;
      expect(first).toBe(2);
      m.pruneBackups();
      expect(verify.mock.calls.length).toBe(first);
    });

    it.skipIf(process.getuid?.() === 0)('one that could not be checked is checked again after half an hour', async () => {
      const { fresh, file, newest } = await three();
      chmodSync(file(newest), 0o000);
      try {
        const m = fresh();
        const verify = vi.spyOn(m, 'verifyBackup');
        m.pruneBackups();
        const first = verify.mock.calls.length;
        forward(29 * 60_000);
        m.pruneBackups();
        expect(verify.mock.calls.length).toBe(first);
        forward(2 * 60_000);
        m.pruneBackups();
        expect(verify.mock.calls.length).toBeGreaterThan(first);
      } finally {
        chmodSync(file(newest), 0o600);
      }
    });

    it.skipIf(process.getuid?.() === 0)('by day 25 a check that could not run makes a fresh backup due, and a failing one is a failure with a line', async () => {
      const { manager, backupDir, lynoxDir } = setup();
      const older = await made(manager);
      forward(10 * DAY);
      const newest = await made(manager);
      const file = join(backupDir, newest, 'memory', 'facts.md');
      chmodSync(file, 0o000);
      const lines: string[] = [];
      const m = new Manager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, null);
      const round = (): Promise<BackupAgeSweepOutcome> => sweepBackupAge(m, lynoxDir, (l) => lines.push(l));
      try {
        forward(14 * DAY);
        expect(await round(), 'day 24: not yet').toBe('ok');
        expect(names(backupDir)).toEqual([older, newest]);
        forward(DAY);
        m.free = 0;
        expect(await round(), 'day 25, no room for a fresh one').toBe('failed');
        expect(lines.join('')).toContain('A fresh backup is due, and making it failed');
        expect(names(backupDir)).toEqual([older, newest]);
        m.free = undefined;
        forward(HOUR);
        expect(await round(), 'with room').toBe('ok');
        expect(names(backupDir)).toHaveLength(3);
      } finally {
        chmodSync(file, 0o600);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a check that could not run makes nothing due while nothing it keeps is near the bound', async () => {
      const { manager, backupDir, lynoxDir } = setup();
      const oldest = await made(manager);
      forward(24 * DAY);
      const kept = await made(manager);
      forward(DAY);
      const newest = await made(manager);
      const file = join(backupDir, newest, 'memory', 'facts.md');
      chmodSync(file, 0o000);
      const m = new Manager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, null);
      m.free = 0;
      try {
        forward(HOUR);
        // The oldest is 25 days old and goes at the bound beside the usable one after it, which is a day old.
        expect(await sweepBackupAge(m, lynoxDir, () => undefined), 'no fresh one due, so no failure without room').toBe('ok');
        expect(names(backupDir)).toEqual([oldest, kept, newest]);
      } finally {
        chmodSync(file, 0o600);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a backup whose manifest cannot be read stays past the bound, and from day 25 the check fails with a line', async () => {
      const { manager, backupDir, lynoxDir } = setup();
      const older = await made(manager);
      forward(10 * DAY);
      const newest = await made(manager);
      const manifest = join(backupDir, older, 'manifest.json');
      chmodSync(manifest, 0o000);
      const lines: string[] = [];
      const round = (): Promise<BackupAgeSweepOutcome> => sweepBackupAge(new Manager(lynoxDir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, null), lynoxDir, (l) => lines.push(l));
      try {
        forward(14 * DAY);
        expect(await round(), 'day 24: not yet').toBe('ok');
        forward(DAY);
        expect(await round(), 'day 25').toBe('failed');
        expect(lines.join('')).toContain('A backup close to its age limit stays because it or a newer one could not be checked or shown usable, and stays while that holds');
        forward(10 * DAY);
        lines.length = 0;
        expect(await round(), 'past the bound').toBe('failed');
        expect(names(backupDir)).toContain(older);
        // Kept on purpose: the line names that cause beside a failed removal, not a failed removal alone.
        expect(lines.join('')).toContain('1 backup(s) past their age limit are still there: a removal failed, or a backup stays because it or a newer one could not be checked or shown usable');
        expect(lines.join('')).not.toContain('could not be removed');
      } finally {
        chmodSync(manifest, 0o600);
      }
    });
  });

  it('a newest backup that is whole lets the older ones go without a fresh one', async () => {
    const { backupDir, lynoxDir } = setup();
    const signed = (): Manager => new Manager(lynoxDir, { backupDir, retentionDays: 7, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS }, 'k'.repeat(64));
    await made(signed());
    forward(HOUR);
    const newest = await made(signed());
    forward(10 * DAY);
    expect(await sweepBackupAge(signed(), lynoxDir, () => undefined)).toBe('ok');
    expect(names(backupDir)).toEqual([newest]);
  });

  it.each([
    ['a name without a valid date', '2026-99-01T00000000Z'],
    ['a name with a date in the future', '2030-01-01T00000000Z'],
  ])('an unreadable folder with %s goes by its own age', async (_what, folder) => {
    const { manager, backupDir, sweep } = setup();
    await made(manager);
    const path = join(backupDir, folder);
    mkdirSync(path);
    utimesSync(path, new Date(), new Date());
    forward(28 * DAY);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).toContain(folder);
    forward(3 * DAY);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).not.toContain(folder);
  });

  it('a removal that stopped half way is still counted, and tried again', async () => {
    const { manager, backupDir, sweep } = setup();
    const old = await made(manager);
    forward(40 * DAY);
    await made(manager);
    // What a removal that failed on one entry leaves: no manifest, and a folder changed just now.
    rmSync(join(backupDir, old, 'manifest.json'));
    utimesSync(join(backupDir, old), new Date(), new Date());
    expect(manager.pastBound(new Date())).toBe(1);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).not.toContain(old);
  });

  it('a workspace that cannot be opened fails the fresh copy with a line, and what is past the bound goes all the same', async () => {
    const { manager, backupDir, lynoxDir, lines, sweep } = setup();
    await made(manager);
    forward(DAY);
    const newer = await made(manager);
    writeFileSync(join(lynoxDir, 'workspace'), 'not a folder');
    forward(40 * DAY);
    expect(await sweep()).toBe('failed');
    expect(names(backupDir)).toEqual([newer]);
    expect(lines.join('')).toMatch(/making it failed: .*workspace/i);
  });

  it('the copy a restore takes first stays although it failed its check, and goes at the bound like any other', async () => {
    const { manager, backupDir, sweep } = setup();
    const from = await made(manager);
    forward(HOUR);
    failCheck(manager);
    const restored = await manager.restoreBackup(join(backupDir, from), { allowUnverified: true });
    releaseRestoreLock('restore');
    expect(restored.success).toBe(true);
    const safety = names(backupDir).filter((n) => n !== from);
    expect(safety).toHaveLength(1);
    vi.restoreAllMocks();
    forward(31 * DAY);
    expect(await sweep()).toBe('ok');
    expect(names(backupDir)).not.toContain(safety[0]);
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
    lines.length = 0;
    forward(HOUR);
    expect(await sweep()).toBe('failed');
    expect(lines.join('')).toContain('could not be removed');
    prune.mockRestore();
    expect(await sweep()).toBe('ok');
  });

  it.skipIf(process.getuid?.() === 0)('a backup the engine could not remove is a failure from day 25, before the bound, and the word says stalled without a restart', async () => {
    const { manager, backupDir, lines, sweep, word } = setup();
    const older = await made(manager);
    forward(10 * DAY);
    await made(manager);
    chmodSync(backupDir, 0o500);
    try {
      forward(14 * DAY);
      expect(await sweep(), 'day 24: not yet').toBe('ok');
      expect(word()).toBe('ok');
      forward(DAY);
      expect(await sweep(), 'day 25').toBe('failed');
      expect(word()).toBe('stalled');
      expect(lines.join('')).toContain('1 backup(s) close to their age limit cannot be removed');
      expect(names(backupDir)).toContain(older);
    } finally {
      chmodSync(backupDir, 0o700);
    }
    lines.length = 0;
    forward(HOUR);
    expect(await sweep(), 'once the folder can be written again').toBe('ok');
    expect(word()).toBe('ok');
  });

  it.skipIf(process.getuid?.() === 0)('so is a folder inside a backup that could not be emptied, in a former backup folder too', async () => {
    const { manager, backupDir, lynoxDir, lines } = setup();
    const older = await made(manager);
    const inUse = join(lynoxDir, '..', 'moved');
    const moved = new Manager(lynoxDir, { backupDir: inUse, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [backupDir] }, null);
    forward(DAY);
    expect(await sweepBackupAge(moved, lynoxDir, (l) => lines.push(l))).toBe('ok');
    const inner = join(backupDir, older, 'memory');
    chmodSync(inner, 0o500);
    try {
      forward(23 * DAY);
      expect(await sweepBackupAge(moved, lynoxDir, (l) => lines.push(l)), 'day 24: not yet').toBe('ok');
      forward(DAY);
      expect(await sweepBackupAge(moved, lynoxDir, (l) => lines.push(l)), 'day 25').toBe('failed');
      expect(lines.join('')).toContain('1 backup(s) close to their age limit cannot be removed');
    } finally {
      chmodSync(inner, 0o700);
    }
    expect(await sweepBackupAge(moved, lynoxDir, () => undefined)).toBe('ok');
  });

  describe('what the day-25 check counts as removable', () => {
    /** A backup 25 days old beside a newer one, so no fresh one is due; `round` sweeps with the setup's manager. */
    async function aged(): Promise<{ manager: Manager; backupDir: string; older: string; lines: string[]; round: () => Promise<BackupAgeSweepOutcome> }> {
      const { manager, backupDir, lines, sweep } = setup();
      const older = await made(manager);
      forward(10 * DAY);
      await made(manager);
      forward(15 * DAY);
      return { manager, backupDir, older, lines, round: sweep };
    }

    it.skipIf(process.getuid?.() === 0)('an empty folder inside a backup that cannot be written is removable', async () => {
      const { backupDir, older, round } = await aged();
      const empty = join(backupDir, older, 'empty');
      mkdirSync(empty);
      chmodSync(empty, 0o500);
      try {
        expect(await round()).toBe('ok');
      } finally {
        chmodSync(empty, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a backup swapped for a link after its listing is not followed', async () => {
      const { manager, backupDir, older } = await aged();
      const outside = join(backupDir, '..', 'outside');
      mkdirSync(join(outside, 'locked'), { recursive: true });
      writeFileSync(join(outside, 'locked', 'f'), 'x');
      chmodSync(join(outside, 'locked'), 0o500);
      const inner = manager as unknown as { scanFolder(dir: string, namedOnly: boolean): { backups: Array<{ name: string; createdAt: Date; version: unknown }>; unread: string[] } };
      const real = inner.scanFolder.bind(manager);
      // The listing saw a backup; by the walk a link to a tree it cannot empty stands in its place.
      vi.spyOn(inner, 'scanFolder').mockImplementation((dir, namedOnly) => {
        const listed = real(dir, namedOnly);
        if (dir === backupDir) {
          rmSync(join(backupDir, older), { recursive: true, force: true });
          symlinkSync(join(outside, 'locked'), join(backupDir, older));
        }
        return listed;
      });
      try {
        expect(manager.removalHeld(new Date())).toBe(0);
      } finally {
        chmodSync(join(outside, 'locked'), 0o700);
      }
    });

    it('a removable folder whose name is not UTF-8 raises nothing', async () => {
      const { backupDir, older, lines, round } = await aged();
      const odd = Buffer.concat([Buffer.from(join(backupDir, older) + '/a'), Buffer.from([0xff])]);
      mkdirSync(Buffer.concat([odd, Buffer.from('/inner')]), { recursive: true });
      writeFileSync(Buffer.concat([odd, Buffer.from('/inner/f')]), 'x');
      expect(await round()).toBe('ok');
      expect(lines.join('')).not.toContain('cannot be removed');
    });

    it.skipIf(process.getuid?.() === 0)('a folder whose name is not UTF-8 is walked too', async () => {
      const { backupDir, older, lines, round } = await aged();
      const odd = Buffer.concat([Buffer.from(join(backupDir, older) + '/a'), Buffer.from([0xff])]);
      const locked = Buffer.concat([odd, Buffer.from('/locked')]);
      mkdirSync(locked, { recursive: true });
      writeFileSync(Buffer.concat([locked, Buffer.from('/f')]), 'x');
      chmodSync(locked, 0o500);
      try {
        expect(await round()).toBe('failed');
        expect(lines.join('')).toContain('1 backup(s) close to their age limit cannot be removed');
      } finally {
        chmodSync(locked, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('in a sticky folder an entry of another owner is not removable', async () => {
      const { backupDir, older, round } = await aged();
      const sticky = join(backupDir, older, 'memory');
      chmodSync(sticky, 0o1777);
      const real = process.getuid!();
      const uid = vi.spyOn(process, 'getuid').mockReturnValue(real + 1);
      try {
        expect(await round(), 'sticky').toBe('failed');
        chmodSync(sticky, 0o777);
        forward(HOUR);
        expect(await round(), 'not sticky').toBe('ok');
        // Last: a round that finds it removable keeps that answer for a day.
        chmodSync(sticky, 0o1777);
        forward(DAY);
        uid.mockReturnValue(real);
        // The engine owns the folder and what is in it: the sticky bit holds nothing back.
        expect(await round(), 'sticky, own').toBe('ok');
      } finally {
        uid.mockRestore();
        chmodSync(sticky, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('a folder that cannot be read as a backup is asked too', async () => {
      const { manager, backupDir, lines, sweep } = setup();
      const first = await made(manager);
      writeFileSync(join(backupDir, first, 'manifest.json'), 'not json');
      utimesSync(join(backupDir, first), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
      forward(DAY);
      expect(await sweep()).toBe('ok');
      const inner = join(backupDir, first, 'memory');
      chmodSync(inner, 0o500);
      try {
        forward(23 * DAY);
        expect(await sweep(), 'day 24: not yet').toBe('ok');
        forward(DAY);
        expect(await sweep(), 'day 25').toBe('failed');
        expect(lines.join('')).toContain('1 backup(s) close to their age limit cannot be removed');
      } finally {
        chmodSync(inner, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('one found removable is asked again after a day, not every round', async () => {
      const { backupDir, lines, round } = await aged();
      expect(await round(), 'day 25, removable').toBe('ok');
      chmodSync(backupDir, 0o500);
      try {
        forward(HOUR);
        expect(await round(), 'an hour later: not asked again').toBe('ok');
        forward(DAY);
        expect(await round(), 'a day later: asked again').toBe('failed');
        expect(lines.join('')).toContain('1 backup(s) close to their age limit cannot be removed');
      } finally {
        chmodSync(backupDir, 0o700);
      }
    });
  });

  it.skipIf(process.getuid?.() === 0).each([
    ['the folder in use', false],
    ['a former folder', true],
  ])('%s that cannot be read is a failure from the first round, through day 25, and the word says stalled (the round\'s own catch holds this, not the day-25 check)', async (_what, former) => {
    const { manager, backupDir, lynoxDir, lines } = setup();
    await made(manager);
    const inUse = join(lynoxDir, '..', 'moved');
    const m = former ? new Manager(lynoxDir, { backupDir: inUse, retentionDays: 30, encrypt: false, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [backupDir] }, null) : manager;
    let state: BackupAgeSweepState = { cleanAt: Date.now(), failed: false };
    const round = async (): Promise<BackupAgeSweepOutcome> => {
      const outcome = await sweepBackupAge(m, lynoxDir, (l) => lines.push(l));
      state = afterBackupAgeSweep(state, outcome, Date.now());
      return outcome;
    };
    forward(HOUR);
    expect(await round()).toBe('ok');
    chmodSync(backupDir, 0o000);
    try {
      forward(HOUR);
      expect(await round(), 'the first round').toBe('failed');
      expect(backupRetentionState(state, Date.now())).toBe('stalled');
      forward(25 * DAY);
      expect(await round(), 'day 25').toBe('failed');
      expect(backupRetentionState(state, Date.now())).toBe('stalled');
      expect(lines.join('')).toContain('The hourly backup age check failed');
    } finally {
      chmodSync(backupDir, 0o700);
    }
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
