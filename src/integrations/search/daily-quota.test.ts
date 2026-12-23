import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DailyQuota, MANAGED_BRAVE_DAILY_SEARCHES } from './daily-quota.js';
import { classifyEntry } from '../../core/data-dir-erase.js';

describe('DailyQuota — a daily bound on searches that spend a shared key', () => {
  let dir: string;
  let file: string;
  let day: Date;
  const clock = () => day;
  const onDisk = (): unknown => JSON.parse(readFileSync(file, 'utf8'));
  const notices = (): string[] => vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('managed search'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-quota-'));
    file = join(dir, 'search-quota.json');
    day = new Date('2026-12-18T10:00:00Z');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  it('is 100 searches a day on the managed key', () => {
    expect(MANAGED_BRAVE_DAILY_SEARCHES).toBe(100);
  });

  it('allows the limit, then refuses, and keeps the count in a private file', () => {
    const q = new DailyQuota(file, 3, clock);
    expect([q.take(), q.take(), q.take(), q.take()]).toEqual(['ok', 'ok', 'ok', 'limit']);
    expect(onDisk()).toEqual({ day: '2026-12-18', count: 3 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('stays refused after a restart until the UTC day changes', () => {
    const first = new DailyQuota(file, 2, clock);
    first.take(); first.take();
    const afterRestart = new DailyQuota(file, 2, clock);
    expect(afterRestart.take()).toBe('limit');
    day = new Date('2026-12-18T23:59:59Z');
    expect(afterRestart.take()).toBe('limit');
    day = new Date('2026-12-19T00:00:00Z');
    expect(afterRestart.take()).toBe('ok');
    expect(onDisk()).toEqual({ day: '2026-12-19', count: 1 });
  });

  it('a count it cannot read closes the bound for the rest of the day, and it opens again on the next', () => {
    for (const bad of ['not json', '{"day":"2026-12-18"}', '{"day":"2026-12-18","count":-1}', '{"day":"2026-12-18","count":1.5}', 'null']) {
      writeFileSync(file, bad);
      const q = new DailyQuota(file, 5, clock);
      expect(q.take(), bad).toBe('unavailable');
      expect(onDisk(), bad).toEqual({ day: '2026-12-18', count: 5 });
      expect(q.take(), bad).toBe('limit');
    }
    day = new Date('2026-12-19T00:00:00Z');
    expect(new DailyQuota(file, 5, clock).take()).toBe('ok');
  });

  it('a count file it may not read is not taken as no count', () => {
    writeFileSync(file, JSON.stringify({ day: '2026-12-18', count: 5 }));
    chmodSync(file, 0o000);
    expect(new DailyQuota(file, 5, clock).take()).toBe('unavailable');
    expect(onDisk()).toEqual({ day: '2026-12-18', count: 5 });
  });

  it('refuses when the count cannot be written, and leaves no stray file', () => {
    chmodSync(dir, 0o500);
    expect(new DailyQuota(file, 5, clock).take()).toBe('unavailable');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('writes through temp files the data-dir erasure recognises', () => {
    const tmp = `search-quota.json.${String(process.pid)}.deadbeef.tmp`;
    expect(classifyEntry(tmp)).toEqual({ kind: 'temp', of: 'search-quota.json' });
  });

  it('says once a day which bound refused, and says it again on the next day', () => {
    const q = new DailyQuota(file, 1, clock);
    q.take(); q.take(); q.take();
    day = new Date('2026-12-19T08:00:00Z');
    q.take(); q.take();
    const limitLine = '[lynox] managed search limit of 1 reached for today; using the fallback search\n';
    expect(notices()).toEqual([limitLine, limitLine]);
    writeFileSync(file, 'not json');
    q.take(); q.take();
    expect(notices()).toEqual([limitLine, limitLine, '[lynox] managed search count unavailable; using the fallback search for the rest of today\n']);
  });
});
