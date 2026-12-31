/**
 * The failure alarm of a webhook trigger: per trigger and per hour, how many deliveries failed
 * verification, how many verified new ones were recorded and how many verified duplicates came.
 * Kept in engine.db (`webhook_delivery_windows`), so a restart does not reset a window.
 *
 * The owner is told when a window that has ended holds failures and no success: a rotated app
 * secret makes every delivery fail, and Shopify removes a subscription whose deliveries keep
 * failing for about four hours, so an hour leaves time to act. Failures alone are not enough
 * while successes come in: anyone with the address can produce failures. A verified duplicate is
 * no success (a provider retries after a lost answer), so it is named beside the failures and on
 * its own raises nothing. A window is told at most once: the row is claimed before the notice.
 *
 * Only an ended window is judged, so "no success in the window" is a fact and not a guess about
 * the rest of the hour.
 */
import type Database from 'better-sqlite3';
import type { EngineDb } from './engine-db.js';

/** The length of one window. Shorter than the provider's deletion clock (8 retries over 4 hours). */
export const WEBHOOK_ALARM_WINDOW_MS = 60 * 60_000;
/** How long an ended window is kept after it ended; older ones are swept. */
const WINDOW_KEPT_MS = 7 * 24 * 60 * 60_000;
/** How far back the trigger's page looks for an alarm. */
const ALARM_SHOWN_MS = 24 * 60 * 60_000;

export type DeliveryOutcome = 'failure' | 'success' | 'duplicate';

/** One ended window the owner is to hear about. */
export interface DueAlarm {
  readonly triggerId: string;
  readonly windowStart: string;
  readonly failures: number;
  readonly duplicates: number;
}

/** The start of the window `at` falls in, as stored: whole hours of UTC. */
export function windowStartOf(at: number): string {
  return new Date(Math.floor(at / WEBHOOK_ALARM_WINDOW_MS) * WEBHOOK_ALARM_WINDOW_MS).toISOString();
}

export class WebhookDeliveryCounts {
  private readonly db: Database.Database;

  constructor(engine: EngineDb, private readonly now: () => number = Date.now) {
    this.db = engine.getDb();
  }

  /** Count one delivery of `triggerId` in the window it arrived in. */
  count(triggerId: string, outcome: DeliveryOutcome): void {
    const column = outcome === 'failure' ? 'failures' : outcome === 'success' ? 'successes' : 'duplicates';
    this.db.prepare(
      `INSERT INTO webhook_delivery_windows (trigger_id, window_start, ${column}) VALUES (?, ?, 1)
       ON CONFLICT (trigger_id, window_start) DO UPDATE SET ${column} = ${column} + 1`,
    ).run(triggerId, windowStartOf(this.now()));
  }

  /** Ended windows with failures and no success that were not told yet, oldest first. */
  dueAlarms(): DueAlarm[] {
    const current = windowStartOf(this.now());
    const rows = this.db.prepare(
      `SELECT trigger_id, window_start, failures, duplicates FROM webhook_delivery_windows
       WHERE window_start < ? AND failures > 0 AND successes = 0 AND alarmed_at IS NULL
       ORDER BY window_start, trigger_id`,
    ).all(current) as Array<{ trigger_id: string; window_start: string; failures: number; duplicates: number }>;
    return rows.map((r) => ({ triggerId: r.trigger_id, windowStart: r.window_start, failures: r.failures, duplicates: r.duplicates }));
  }

  /** Claim one window's notice; true only for the one caller that claimed it. */
  claim(triggerId: string, windowStart: string): boolean {
    return this.db.prepare(
      'UPDATE webhook_delivery_windows SET alarmed_at = ? WHERE trigger_id = ? AND window_start = ? AND alarmed_at IS NULL',
    ).run(new Date(this.now()).toISOString(), triggerId, windowStart).changes === 1;
  }

  /**
   * The alarm the trigger's page shows: the latest window of the last 24 hours that has ended with
   * failures and no success, unless a later window, the one running now included, has a success.
   * Told or not: the page says what holds, the push says it once. Null when none holds.
   */
  latestAlarm(triggerId: string): DueAlarm | null {
    const now = this.now();
    const current = windowStartOf(now);
    const since = new Date(now - ALARM_SHOWN_MS).toISOString();
    const row = this.db.prepare(
      `SELECT window_start, failures, duplicates FROM webhook_delivery_windows
       WHERE trigger_id = ? AND window_start < ? AND window_start >= ? AND failures > 0 AND successes = 0
       ORDER BY window_start DESC LIMIT 1`,
    ).get(triggerId, current, since) as { window_start: string; failures: number; duplicates: number } | undefined;
    if (row === undefined) return null;
    const passedSince = this.db.prepare(
      'SELECT 1 FROM webhook_delivery_windows WHERE trigger_id = ? AND window_start > ? AND successes > 0 LIMIT 1',
    ).get(triggerId, row.window_start) !== undefined;
    return passedSince ? null : { triggerId, windowStart: row.window_start, failures: row.failures, duplicates: row.duplicates };
  }

  /** Drop windows that ended long ago. */
  sweep(): void {
    const before = new Date(this.now() - WINDOW_KEPT_MS).toISOString();
    this.db.prepare('DELETE FROM webhook_delivery_windows WHERE window_start < ?').run(before);
  }

  /** One window's counts (tests and the trigger view). */
  window(triggerId: string, windowStart: string): { failures: number; successes: number; duplicates: number; alarmedAt: string | null } | undefined {
    const row = this.db.prepare(
      'SELECT failures, successes, duplicates, alarmed_at FROM webhook_delivery_windows WHERE trigger_id = ? AND window_start = ?',
    ).get(triggerId, windowStart) as { failures: number; successes: number; duplicates: number; alarmed_at: string | null } | undefined;
    return row === undefined ? undefined : { failures: row.failures, successes: row.successes, duplicates: row.duplicates, alarmedAt: row.alarmed_at };
  }
}
