import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { WEBHOOK_ALARM_WINDOW_MS, WebhookDeliveryCounts, windowStartOf } from './webhook-alarm.js';

// The counts the failure alarm reads, on a real engine database: fixed hours, judged once ended,
// claimed once.

describe('webhook delivery counts', () => {
  let dir: string;
  let engine: EngineDb;
  const HOUR = Date.parse('2026-12-28T09:00:00.000Z');
  let now: number;
  let counts: WebhookDeliveryCounts;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-webhook-alarm-'));
    engine = new EngineDb(join(dir, 'engine.db'));
    now = HOUR + 10 * 60_000;
    counts = new WebhookDeliveryCounts(engine, () => now);
  });

  afterEach(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('counts each outcome in the hour it came in', () => {
    counts.count('t1', 'failure');
    counts.count('t1', 'failure');
    counts.count('t1', 'duplicate');
    now += WEBHOOK_ALARM_WINDOW_MS;
    counts.count('t1', 'success');
    expect(counts.window('t1', windowStartOf(HOUR))).toEqual({ failures: 2, successes: 0, duplicates: 1, alarmedAt: null });
    expect(counts.window('t1', windowStartOf(now))).toMatchObject({ failures: 0, successes: 1 });
  });

  it('is due only once the hour ended, only with failures and no success, and is claimed once', () => {
    counts.count('fails', 'failure');
    counts.count('fails', 'duplicate');
    counts.count('mixed', 'failure');
    counts.count('mixed', 'success');
    counts.count('repeats', 'duplicate');
    expect(counts.dueAlarms()).toEqual([]);
    now += WEBHOOK_ALARM_WINDOW_MS;
    expect(counts.dueAlarms()).toEqual([{ triggerId: 'fails', windowStart: windowStartOf(HOUR), failures: 1, duplicates: 1 }]);
    expect(counts.claim('fails', windowStartOf(HOUR))).toBe(true);
    expect(counts.claim('fails', windowStartOf(HOUR))).toBe(false);
    expect(counts.dueAlarms()).toEqual([]);
  });

  it('shows the latest ended hour that failed, until a later hour passed', () => {
    counts.count('t1', 'failure');
    counts.count('t1', 'duplicate');
    // The hour running now does not count yet.
    expect(counts.latestAlarm('t1')).toBeNull();
    now += WEBHOOK_ALARM_WINDOW_MS;
    expect(counts.latestAlarm('t1')).toEqual({ triggerId: 't1', windowStart: windowStartOf(HOUR), failures: 1, duplicates: 1 });
    // Told already: the page still says it.
    expect(counts.claim('t1', windowStartOf(HOUR))).toBe(true);
    expect(counts.latestAlarm('t1')).not.toBeNull();
    // A delivery that passes in the hour running now ends it.
    counts.count('t1', 'success');
    expect(counts.latestAlarm('t1')).toBeNull();
  });

  it('shows the latest of several failed hours, and none older than a day', () => {
    counts.count('t1', 'failure');
    now += WEBHOOK_ALARM_WINDOW_MS;
    counts.count('t1', 'failure');
    counts.count('t1', 'failure');
    now += WEBHOOK_ALARM_WINDOW_MS;
    expect(counts.latestAlarm('t1')).toMatchObject({ windowStart: windowStartOf(HOUR + WEBHOOK_ALARM_WINDOW_MS), failures: 2 });
    now = HOUR + 26 * WEBHOOK_ALARM_WINDOW_MS;
    expect(counts.latestAlarm('t1')).toBeNull();
    // An hour with a success is no alarm, and another trigger's hour is not this one's.
    counts.count('t2', 'failure');
    counts.count('t2', 'success');
    counts.count('t3', 'failure');
    now += WEBHOOK_ALARM_WINDOW_MS;
    expect(counts.latestAlarm('t2')).toBeNull();
    expect(counts.latestAlarm('t1')).toBeNull();
    expect(counts.latestAlarm('t3')).toMatchObject({ failures: 1 });
  });

  it('keeps a week of hours', () => {
    counts.count('t1', 'failure');
    now += 8 * 24 * WEBHOOK_ALARM_WINDOW_MS;
    counts.count('t1', 'failure');
    counts.sweep();
    expect(counts.window('t1', windowStartOf(HOUR))).toBeUndefined();
    expect(counts.window('t1', windowStartOf(now))).toBeDefined();
  });
});
