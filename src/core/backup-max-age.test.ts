import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chmodSync } from 'node:fs';
import { BackupManager, backupOnVersionChange, PROVISIONED_BACKUP_MAX_AGE_DAYS } from './backup.js';
import { RESTORE_LOCK_FILE, releaseRestoreLock, takeRestoreLock } from './restore-lock.js';

/**
 * Under a bound (`maxAgeDays`, set on an instance the hosting provisioned) no backup outlives it
 * except the newest, whatever the retention setting or the way back across a version change asks.
 * Without one, the prune keeps what it kept before.
 */
describe('pruneBackups under a bound', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  const DAY = 24 * 3600 * 1000;

  function setup(maxAgeDays: number | undefined, retentionDays = 30): { manager: BackupManager; backupDir: string; lynoxDir: string } {
    const root = mkdtempSync(join(tmpdir(), 'lynox-backup-maxage-'));
    dirs.push(root);
    const lynoxDir = join(root, 'lynox');
    const backupDir = join(root, 'backups');
    mkdirSync(lynoxDir);
    mkdirSync(backupDir);
    const manager = new BackupManager(lynoxDir, { backupDir, retentionDays, encrypt: false, maxAgeDays }, null);
    return { manager, backupDir, lynoxDir };
  }

  /** A folder with a backup's name, `days` old by its manifest and by its own time. */
  function name(daysAgo: number, n = 0): string {
    const iso = new Date(Date.now() - daysAgo * DAY - n * 1000).toISOString();
    return `${iso.replace(/[:.]/g, '').slice(0, 19)}Z`;
  }

  function backup(backupDir: string, daysAgo: number, version = '1.0.0', manifest: string | null = null): string {
    const n = name(daysAgo);
    const dir = join(backupDir, n);
    mkdirSync(dir);
    const created = new Date(Date.now() - daysAgo * DAY).toISOString();
    writeFileSync(join(dir, 'manifest.json'), manifest ?? JSON.stringify({ version, created_at: created, lynox_dir: '/x', encrypted: false, files: [], checksum: '' }));
    agePath(dir, daysAgo);
    return n;
  }

  function agePath(path: string, daysAgo: number): void {
    const t = new Date(Date.now() - daysAgo * DAY);
    utimesSync(path, t, t);
  }

  function left(backupDir: string): string[] {
    return readdirSync(backupDir).sort();
  }

  it('the bound is 30 days on a provisioned instance', () => {
    expect(PROVISIONED_BACKUP_MAX_AGE_DAYS).toBe(30);
  });

  it('a longer retention counts as the bound; without one it holds as set', () => {
    for (const [bound, kept] of [[30, false], [undefined, true]] as const) {
      const { manager, backupDir } = setup(bound, 90);
      const old = backup(backupDir, 45);
      const newest = backup(backupDir, 1);
      manager.pruneBackups();
      expect(left(backupDir).includes(old)).toBe(kept);
      expect(left(backupDir)).toContain(newest);
    }
  });

  it('a switched-off retention (0) counts as the bound, also when the caller passes it', () => {
    for (const [bound, kept] of [[30, false], [undefined, true]] as const) {
      const { manager, backupDir } = setup(bound, 0);
      const old = backup(backupDir, 45);
      backup(backupDir, 1);
      manager.pruneBackups();
      expect(left(backupDir).includes(old), 'retention setting 0').toBe(kept);
    }
    for (const [bound, kept] of [[30, false], [undefined, true]] as const) {
      const { manager, backupDir } = setup(bound, 30);
      const old = backup(backupDir, 45);
      backup(backupDir, 1);
      manager.pruneBackups(0);
      expect(left(backupDir).includes(old), 'the caller passes 0').toBe(kept);
    }
  });

  it('a shorter retention still applies under the bound', () => {
    const { manager, backupDir } = setup(30, 7);
    const mid = backup(backupDir, 10);
    const newest = backup(backupDir, 1);
    expect(manager.pruneBackups()).toBe(1);
    expect(left(backupDir)).toEqual([newest]);
    expect(left(backupDir)).not.toContain(mid);
  });

  it('the way back across a version change holds within the bound, not past it', () => {
    for (const [bound, keptOld] of [[30, false], [undefined, true]] as const) {
      const { manager, backupDir } = setup(bound, 7);
      const old = backup(backupDir, 60, '0.9.0');
      const within = backup(backupDir, 20, '0.9.0');
      const newest = backup(backupDir, 0, '1.0.0');
      manager.pruneBackups(undefined, ['0.9.0', '1.0.0']);
      expect(left(backupDir).includes(old)).toBe(keptOld);
      expect(left(backupDir)).toContain(within);
      expect(left(backupDir)).toContain(newest);
    }
  });

  it('the newest backup stays, however old', () => {
    const { manager, backupDir } = setup(30);
    const older = backup(backupDir, 90);
    const newest = backup(backupDir, 60);
    expect(manager.pruneBackups()).toBe(1);
    expect(left(backupDir)).toEqual([newest]);
    expect(left(backupDir)).not.toContain(older);
  });

  it('folders with a backup name it cannot read go by their age under the bound, and only then', () => {
    for (const [bound, gone] of [[30, true], [undefined, false]] as const) {
      const { manager, backupDir } = setup(bound);
      const newest = backup(backupDir, 1);
      const noManifest = name(40, 1);
      mkdirSync(join(backupDir, noManifest));
      agePath(join(backupDir, noManifest), 40);
      const broken = backup(backupDir, 41, '1.0.0', '{"version":');
      const undated = backup(backupDir, 42, '1.0.0', JSON.stringify({ version: '1.0.0', created_at: 'not a date' }));
      const temp = `${name(43)}.tmp`;
      mkdirSync(join(backupDir, temp));
      agePath(join(backupDir, temp), 43);
      const freshTemp = `${name(0, 5)}.tmp`;
      mkdirSync(join(backupDir, freshTemp));
      manager.pruneBackups();
      const after = left(backupDir);
      for (const n of [noManifest, broken, undated, temp]) expect(after.includes(n)).toBe(!gone);
      expect(after).toContain(newest);
      expect(after).toContain(freshTemp);
    }
  });

  it('a foreign folder, a file and a link beside the backups stay, however old', () => {
    const { manager, backupDir } = setup(30);
    const outside = mkdtempSync(join(tmpdir(), 'lynox-backup-maxage-out-'));
    dirs.push(outside);
    backup(backupDir, 1);
    mkdirSync(join(backupDir, 'my-own-folder'));
    agePath(join(backupDir, 'my-own-folder'), 400);
    writeFileSync(join(backupDir, 'notes.txt'), 'keep');
    agePath(join(backupDir, 'notes.txt'), 400);
    const linkName = name(50, 2);
    symlinkSync(outside, join(backupDir, linkName));
    manager.pruneBackups();
    const after = left(backupDir);
    expect(after).toContain('my-own-folder');
    expect(after).toContain('notes.txt');
    expect(after).toContain(linkName);
    expect(existsSync(outside)).toBe(true);
  });

  it('when no backup can be read, the newest folder by name stays', () => {
    const { manager, backupDir } = setup(30);
    const a = backup(backupDir, 50, '1.0.0', '{');
    const b = backup(backupDir, 45, '1.0.0', '{');
    manager.pruneBackups();
    expect(left(backupDir)).toEqual([b]);
    expect(left(backupDir)).not.toContain(a);
  });

  it('a folder named later than the newest readable backup stays when it cannot be read', () => {
    const { manager, backupDir } = setup(30);
    const older = backup(backupDir, 90);
    const readable = backup(backupDir, 70);
    const unreadLater = backup(backupDir, 60, '1.0.0', '{');
    const unreadEarlier = backup(backupDir, 80, '1.0.0', '{');
    manager.pruneBackups();
    expect(left(backupDir)).toEqual([readable, unreadLater].sort());
    expect(left(backupDir)).not.toContain(older);
    expect(left(backupDir)).not.toContain(unreadEarlier);
  });

  it('a folder named in the future is not kept as the latest when it cannot be read', () => {
    const { manager, backupDir } = setup(30);
    const readable = backup(backupDir, 70);
    const future = '9999-12-31T00000000Z';
    mkdirSync(join(backupDir, future));
    agePath(join(backupDir, future), 60);
    manager.pruneBackups();
    expect(left(backupDir)).toEqual([readable]);
  });

  describe('on a hosted instance the bound holds on every path that prunes', () => {
    const OLD = '1.0.0';
    const NEW = '2.0.0';

    /** A successful backup of `version` taken now, as createBackup would leave it. */
    function backupsNow(manager: BackupManager, backupDir: string, ok: boolean, version = NEW): void {
      vi.spyOn(manager, 'createBackup').mockImplementation(async () => {
        if (!ok) return { success: false, path: '', error: 'disk full', duration_ms: 1, manifest: { version: 'unknown', created_at: '', lynox_dir: '/x', encrypted: false, files: [], checksum: '' } } as never;
        const n = name(0, 7);
        mkdirSync(join(backupDir, n));
        const created = new Date().toISOString();
        writeFileSync(join(backupDir, n, 'manifest.json'), JSON.stringify({ version, created_at: created, lynox_dir: '/x', encrypted: false, files: [], checksum: '' }));
        return { success: true, path: join(backupDir, n), duration_ms: 1, manifest: { version, created_at: created, lynox_dir: '/x', encrypted: false, files: [], checksum: '' } } as never;
      });
    }

    /** What every path a hosted instance prunes on does, in the order the engine and the worker do it. */
    const paths: ReadonlyArray<readonly [string, (m: BackupManager, backupDir: string, versionFile: string) => Promise<void>]> = [
      ['start', async (m) => { m.pruneBackups(); }],
      ['scheduled backup, retention as set', async (m, d) => { backupsNow(m, d, true); await m.createBackup(); m.pruneBackups(7); }],
      ['scheduled backup, retention switched off', async (m, d) => { backupsNow(m, d, true); await m.createBackup(); m.pruneBackups(0); }],
      ['version change, then start', async (m, d, vf) => { backupsNow(m, d, true); await backupOnVersionChange(m, vf, NEW, () => undefined); m.pruneBackups(); }],
      ['version change whose backup fails, then start', async (m, d, vf) => { backupsNow(m, d, false); await backupOnVersionChange(m, vf, NEW, () => undefined); m.pruneBackups(); }],
      ['version change whose version file cannot be written, then start', async (m, d, vf) => {
        backupsNow(m, d, true);
        chmodSync(vf, 0o400);
        await expect(backupOnVersionChange(m, vf, NEW, () => undefined)).rejects.toThrow();
        m.pruneBackups();
      }],
    ];

    for (const [label, run] of paths) {
      it.skipIf(label.includes('cannot be written') && process.getuid?.() === 0)(label, async () => {
        const { manager, backupDir } = setup(30, 7);
        const versionFile = join(backupDir, '..', '.last_version');
        writeFileSync(versionFile, OLD);
        const ancient = backup(backupDir, 60, OLD);
        const wayBack = backup(backupDir, 20, OLD);
        backup(backupDir, 15, NEW);
        const newest = backup(backupDir, 1, NEW);
        await run(manager, backupDir, versionFile);
        const after = left(backupDir);
        // Nothing past the bound.
        expect(after).not.toContain(ancient);
        for (const n of after) expect(n.slice(0, 10) >= name(PROVISIONED_BACKUP_MAX_AGE_DAYS).slice(0, 10), n).toBe(true);
        // The newest stays, and so does the newest of the version before it, within the bound.
        expect(after, 'the newest').toContain(newest);
        expect(after, 'the way back').toContain(wayBack);
      });
    }

    it('going back keeps the state before the update it undoes, and the last of the version it leaves', async () => {
      const { manager, backupDir } = setup(30, 7);
      const versionFile = join(backupDir, '..', '.last_version');
      writeFileSync(versionFile, NEW);
      const firstOld = backup(backupDir, 25, OLD);
      const lastOld = backup(backupDir, 20, OLD);
      const firstNew = backup(backupDir, 15, NEW);
      const lastNew = backup(backupDir, 10, NEW);
      backupsNow(manager, backupDir, true, OLD);
      await backupOnVersionChange(manager, versionFile, OLD, () => undefined);
      manager.pruneBackups();
      const after = left(backupDir);
      expect(after, 'the state before the update').toContain(lastOld);
      expect(after, 'the last of the version left').toContain(lastNew);
      expect(after).not.toContain(firstOld);
      expect(after).not.toContain(firstNew);
      expect(after.length).toBe(3);
    });

    it('nothing past the bound survives, even when every backup is a run of its own', () => {
      const { manager, backupDir } = setup(30, 7);
      for (const [days, version] of [[60, OLD], [55, NEW], [50, OLD], [45, NEW], [40, OLD], [35, NEW]] as const) backup(backupDir, days, version);
      const newest = backup(backupDir, 1, OLD);
      manager.pruneBackups();
      expect(left(backupDir)).toEqual([newest]);
    });

    it('a backup whose version is not known neither ends a run nor is kept as one', () => {
      const { manager, backupDir } = setup(30, 7);
      backup(backupDir, 20, OLD);
      backup(backupDir, 15, 'unknown');
      backup(backupDir, 12, OLD);
      const newest = backup(backupDir, 1, OLD);
      manager.pruneBackups();
      expect(left(backupDir)).toEqual([newest]);
    });

    it('a backup dated in the future is not the newest and goes by its folder\'s age', () => {
      const { manager, backupDir } = setup(30, 7);
      const real = backup(backupDir, 35, OLD);
      const forged = backup(backupDir, 40, OLD);
      writeFileSync(join(backupDir, forged, 'manifest.json'), JSON.stringify({ version: OLD, created_at: new Date(Date.now() + 365 * DAY).toISOString(), lynox_dir: '/x', encrypted: false, files: [], checksum: '' }));
      const past = new Date(Date.now() - 40 * DAY);
      utimesSync(join(backupDir, forged), past, past);
      manager.pruneBackups();
      expect(left(backupDir), 'the real newest keeps its place, the forged copy goes').toEqual([real]);
    });

    it('nothing is pruned while a restore holds the data dir', () => {
      const { manager, backupDir, lynoxDir } = setup(30, 7);
      const old = backup(backupDir, 60, OLD);
      backup(backupDir, 1, NEW);
      expect(takeRestoreLock('restore', lynoxDir)).toBeNull();
      try {
        expect(manager.pruneBackups()).toBe(0);
        expect(left(backupDir)).toContain(old);
      } finally {
        releaseRestoreLock('restore');
      }
      manager.pruneBackups();
      expect(left(backupDir)).not.toContain(old);
    });

    it('a restore lock whose holder cannot be checked does not stop the prune, and says so', () => {
      const cases: ReadonlyArray<readonly [string, (lockPath: string) => void]> = [
        ['a folder under the lock\'s name', (p) => { mkdirSync(p); }],
        ['a lock of another identity', (p) => { writeFileSync(p, JSON.stringify({ who: 'restore', identity: 'some-other-host', bootId: null, pid: 1, startTicks: null, token: 'not-ours', at: Date.now() })); }],
      ];
      for (const [label, plant] of cases) {
        const { manager, backupDir, lynoxDir } = setup(30, 7);
        const old = backup(backupDir, 60, OLD);
        backup(backupDir, 1, NEW);
        plant(join(lynoxDir, RESTORE_LOCK_FILE));
        const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
          manager.pruneBackups();
          expect(left(backupDir), label).not.toContain(old);
          const lines = said.mock.calls.map((c) => String(c[0]));
          expect(lines.some((l) => l.includes('cannot be checked') && l.includes(RESTORE_LOCK_FILE)), label).toBe(true);
          expect(lines.join(''), 'no content of the lock').not.toContain('some-other-host');
        } finally {
          said.mockRestore();
        }
      }
    });

    it('two backups of the same moment: the later name is the newest, whatever the folder order', () => {
      // Several pairs, each written base first: a listing in any fixed order, or in hash order,
      // gets at least one pair wrong without the name deciding.
      for (const days of [40, 41, 42, 43, 44, 45, 46, 47]) {
        const { manager, backupDir } = setup(30, 7);
        const first = backup(backupDir, days, OLD);
        const second = `${first}-1`;
        mkdirSync(join(backupDir, second));
        writeFileSync(join(backupDir, second, 'manifest.json'), readFileSync(join(backupDir, first, 'manifest.json')));
        manager.pruneBackups();
        expect(left(backupDir), String(days)).toEqual([second]);
      }
    });

    it('a former folder\'s newest goes past the bound once the folder in use holds a backup', () => {
      const { backupDir, lynoxDir } = setup(30, 7);
      const former = join(lynoxDir, 'former');
      mkdirSync(former);
      backup(backupDir, 1, NEW);
      backup(former, 45, OLD);
      new BackupManager(lynoxDir, { backupDir, retentionDays: 30, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [former] }, null).pruneBackups();
      expect(readdirSync(former)).toEqual([]);
    });

    it('a former backup folder is pruned on its own under the bound, and only folders with a backup\'s name', () => {
      const { backupDir, lynoxDir } = setup(30, 7);
      const former = join(lynoxDir, 'former');
      mkdirSync(former);
      // While the folder in use holds no backup, the former folder's newest is the only copy and stays.
      const onlyCopy = backup(former, 60, OLD);
      new BackupManager(lynoxDir, { backupDir, retentionDays: 30, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [former] }, null).pruneBackups();
      expect(readdirSync(former)).toEqual([onlyCopy]);
      rmSync(join(former, onlyCopy), { recursive: true });
      const moved = new BackupManager(lynoxDir, { backupDir, retentionDays: 30, maxAgeDays: PROVISIONED_BACKUP_MAX_AGE_DAYS, formerBackupDirs: [former] }, null);
      backup(backupDir, 1, NEW);
      const oldThere = backup(former, 60, OLD);
      const wayBackThere = backup(former, 20, OLD);
      const newestThere = backup(former, 10, NEW);
      mkdirSync(join(former, 'keep-me'));
      writeFileSync(join(former, 'keep-me', 'manifest.json'), JSON.stringify({ version: OLD, created_at: new Date(0).toISOString() }));
      writeFileSync(join(former, 'stray.txt'), 'x');
      moved.pruneBackups();
      const there = readdirSync(former).sort();
      expect(there).not.toContain(oldThere);
      expect(there).toEqual([wayBackThere, newestThere, 'keep-me', 'stray.txt'].sort());
      // Without a bound the former folder is left alone.
      const selfHost = new BackupManager(lynoxDir, { backupDir, retentionDays: 1, formerBackupDirs: [former] }, null);
      selfHost.pruneBackups();
      expect(readdirSync(former).sort()).toEqual(there);
    });

    it('self-host keeps no way back of its own: without the bound only keepVersions keeps it, as before', () => {
      const { manager, backupDir } = setup(undefined, 7);
      backup(backupDir, 20, OLD);
      const newest = backup(backupDir, 1, NEW);
      manager.pruneBackups();
      expect(left(backupDir)).toEqual([newest]);
      const again = setup(undefined, 7);
      const kept = backup(again.backupDir, 20, OLD);
      backup(again.backupDir, 1, NEW);
      again.manager.pruneBackups(undefined, [OLD, NEW]);
      expect(left(again.backupDir)).toContain(kept);
    });
  });
});
