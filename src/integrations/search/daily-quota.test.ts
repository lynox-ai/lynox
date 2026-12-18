import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DailyQuota, MANAGED_BRAVE_DAILY_SEARCHES } from './daily-quota.js';

describe('DailyQuota — a daily bound on searches that spend a shared key', () => {
  let dir: string;
  let file: string;
  let day: Date;
  const clock = () => day;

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
    expect([q.take(), q.take(), q.take(), q.take()]).toEqual([true, true, true, false]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ day: '2026-12-18', count: 3 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('stays refused after a restart until the UTC day changes', () => {
    const first = new DailyQuota(file, 2, clock);
    first.take(); first.take();
    const afterRestart = new DailyQuota(file, 2, clock);
    expect(afterRestart.take()).toBe(false);
    day = new Date('2026-12-18T23:59:59Z');
    expect(afterRestart.take()).toBe(false);
    day = new Date('2026-12-19T00:00:00Z');
    expect(afterRestart.take()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ day: '2026-12-19', count: 1 });
  });

  it('refuses when the count on disk cannot be read as one', () => {
    for (const bad of ['not json', '{"day":"2026-12-18"}', '{"day":"2026-12-18","count":-1}', '{"day":"2026-12-18","count":1.5}', 'null']) {
      writeFileSync(file, bad);
      expect(new DailyQuota(file, 5, clock).take(), bad).toBe(false);
    }
  });

  it('refuses when the count cannot be written', () => {
    chmodSync(dir, 0o500);
    expect(new DailyQuota(file, 5, clock).take()).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('says once a day that the limit is reached, never the queries', () => {
    const write = vi.mocked(process.stderr.write);
    const q = new DailyQuota(file, 1, clock);
    q.take(); q.take(); q.take();
    const lines = write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('managed search'));
    expect(lines).toEqual(['[lynox] managed search limit of 1 reached for today; using the fallback search\n']);
  });
});
