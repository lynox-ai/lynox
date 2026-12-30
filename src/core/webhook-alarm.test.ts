import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { WEBHOOK_ALARM_WINDOW_MS, WebhookDeliveryCounts, webhookAlarmSentence, windowStartOf } from './webhook-alarm.js';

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

  it('says one sentence in the singular and the plural, with repeats only when there are any', () => {
    expect(webhookAlarmSentence(1, 0)).toBe('In one hour, 1 delivery failed its signature check and no new delivery passed it. The signing secret may have changed or be missing. If this goes on, the provider may remove the subscription.');
    // A repeated delivery passed the check: the sentence says no NEW one did, never that none did.
    expect(webhookAlarmSentence(4, 1)).toContain('4 deliveries failed their signature check and no new delivery passed it. 1 repeated delivery came in.');
    expect(webhookAlarmSentence(4, 1)).not.toContain('none passed');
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
