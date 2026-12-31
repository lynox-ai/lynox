/**
 * The ledger of verified inbound webhook deliveries (`inbound_events`, engine.db v47).
 *
 * Under the trigger's cap of waiting events, recording is what the receiver's 200 means: the
 * insert either adds a row (a new event) or meets the unique `dedup_key` (a delivery whose
 * signed content is already here, which starts nothing). For a Shopify trigger the key is unique
 * per instance, not per trigger, because one provider secret verifies at every trigger of that
 * provider: a body recorded at one trigger is a duplicate at all of them. A shared-token
 * trigger's key names the trigger, so the same body at another one is a new event.
 *
 * Rows move `received` → `running` → `done` | `failed` | `dropped`, or `received` → `dropped`
 * when the drain refuses to run one; the owner's start by hand moves a `failed` one that kept its
 * values back to `received` ({@link InboundEventStore.requeueFailed}). The receiver writes the first state; the drain, under the
 * trigger's lease, the others, each move a compare-and-set on the state it expects, so a writer
 * that lost the race changes nothing. The erasure of a store connection clears the headers and
 * values of the deliveries that name its shop (`store-host-remains.ts`), and drops the ones still
 * waiting; their rows and keys stay. It also clears a reason that names the shop, on any row.
 * A new verified delivery over the trigger's cap of waiting events (for a Shopify trigger, one
 * for its shop) is no row here: the receiver only counts it
 * ({@link InboundEventStore.countNotKept}), so its body has no key, and sent again once the queue
 * drained it is a new event. One for another shop is still a dropped row, and a duplicate is
 * neither.
 * Nothing deletes a row, and no boot sweep
 * touches the table: a `received` row survives a restart and runs after it, and a `running` row
 * a lost process left behind is reported once as of unknown outcome, never run again by itself.
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EngineDb } from './engine-db.js';
import type { MappedValues } from './webhook-verifiers.js';

export type InboundEventState = 'received' | 'running' | 'done' | 'failed' | 'dropped';

export interface InboundEventRecord {
  id: string;
  triggerId: string;
  dedupKey: string;
  receivedAt: string;
  state: InboundEventState;
  reason: string | null;
  runId: string | null;
  valuesJson: string | null;
  headersJson: string;
  /** The run attempt a `running` event belongs to. */
  attemptId: string | null;
  /** Its values are stored but cannot be read with this instance's key; `valuesJson` is null then. */
  valuesUnreadable: boolean;
  reportedAt: string | null;
  unknownReportedAt: string | null;
}

/** How far back the trigger's page lists failed and dropped events: as long as a failed one keeps its values. */
export const ENDED_EVENTS_SHOWN_MS = 30 * 24 * 60 * 60_000;
/** The most failed and dropped events the trigger's page lists. */
export const ENDED_EVENTS_SHOWN_MAX = 50;

/** A failed or dropped event as the trigger's page lists it: no values, no headers. */
export interface EndedEvent {
  id: string;
  state: 'failed' | 'dropped';
  receivedAt: string;
  /** When it took the state it is in. */
  endedAt: string;
  reason: string | null;
  /** The spending limit that stopped its run, for a run a limit stopped after a step; null otherwise and on events from before it was kept. */
  limitKind: EventLimitKind | null;
  /** Whether it still holds values this instance's key can read; never the values themselves. */
  hasValues: boolean;
}

/** The spending limit that stopped an event's run: the limit per run, the daily or the monthly budget. */
export type EventLimitKind = 'run' | 'daily' | 'monthly';
const EVENT_LIMIT_KINDS: ReadonlySet<string> = new Set<EventLimitKind>(['run', 'daily', 'monthly']);

/** How a run of an event ended, as the drain writes it. */
export type EventOutcome =
  | { state: 'done'; runId?: string | undefined }
  | { state: 'failed'; reason: string; runId?: string | undefined; limitKind?: EventLimitKind | undefined }
  | { state: 'dropped'; reason: string };

export interface RecordDelivery {
  triggerId: string;
  dedupKey: string;
  /** The delivery's evidence headers (never the signature itself). */
  headers: Readonly<Record<string, string>>;
  /** `dropped` for a verified delivery the receiver itself refuses to run, with its reason. */
  state: 'received' | 'dropped';
  reason?: string | undefined;
  /** The values the trigger's mapping read out of the verified body (`received` only). */
  values?: MappedValues | undefined;
  now?: string | undefined;
}

interface InboundEventDbRow {
  id: string;
  trigger_id: string;
  dedup_key: string;
  received_at: string;
  state: InboundEventState;
  reason: string | null;
  run_id: string | null;
  values_json: string | null;
  headers_json: string;
  attempt_id: string | null;
  reported_at: string | null;
  unknown_reported_at: string | null;
}

const COLUMNS = 'id, trigger_id, dedup_key, received_at, state, reason, run_id, values_json, headers_json, attempt_id, reported_at, unknown_reported_at';

export class InboundEventStore {
  private readonly db: Database.Database;

  constructor(private readonly engine: EngineDb) {
    this.db = engine.getDb();
  }

  /** Whether a delivery with this dedup key is recorded already, at any trigger. */
  has(dedupKey: string): boolean {
    return this.db.prepare('SELECT 1 FROM inbound_events WHERE dedup_key = ?').get(dedupKey) !== undefined;
  }

  /**
   * Record one verified delivery. `recorded` when it is new; `duplicate` when a row with the
   * same `dedup_key` exists already, whatever its trigger or state, and then nothing changes.
   */
  record(input: RecordDelivery): 'recorded' | 'duplicate' {
    const now = input.now ?? new Date().toISOString();
    const info = this.db.prepare(
      `INSERT INTO inbound_events (id, trigger_id, dedup_key, received_at, state, reason, values_json, headers_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dedup_key) DO NOTHING`,
    ).run(
      randomUUID(), input.triggerId, input.dedupKey, now, input.state, input.reason ?? null,
      // A dropped event runs nothing, so its values are not kept. They are a third party's
      // personal data (an order's name and address), so they are encrypted like the other
      // engine.db fields: with the vault key, and as plain text by an engine without one.
      input.state === 'received' && input.values !== undefined ? this.engine.enc(JSON.stringify(input.values)) : null,
      JSON.stringify(input.headers), now,
    );
    return info.changes === 1 ? 'recorded' : 'duplicate';
  }

  /** A trigger's events, oldest first. */
  listByTrigger(triggerId: string): InboundEventRecord[] {
    const rows = this.db.prepare(
      `SELECT ${COLUMNS} FROM inbound_events WHERE trigger_id = ? ORDER BY received_at ASC, id ASC`,
    ).all(triggerId) as InboundEventDbRow[];
    return rows.map((r) => this.#toRecord(r));
  }

  /**
   * The triggers with something for the drain: an event to run, a dropped one not reported yet,
   * deliveries not kept over the cap that nobody told yet,
   * or a `running` one not reported yet (a run of this process writes its outcome before its
   * lease is free, so under the lease such a row is one a lost process left behind).
   */
  triggersWithWork(): string[] {
    return (this.db.prepare(
      `SELECT DISTINCT trigger_id FROM inbound_events
       WHERE state = 'received'
          OR (state IN ('dropped', 'failed') AND reported_at IS NULL)
          OR (state = 'running' AND unknown_reported_at IS NULL)
       UNION SELECT trigger_id FROM webhook_overflow WHERE unreported > 0
       ORDER BY trigger_id`,
    ).all() as Array<{ trigger_id: string }>).map((r) => r.trigger_id);
  }

  /** The trigger's oldest event not run yet. */
  oldestReceived(triggerId: string): InboundEventRecord | undefined {
    const row = this.db.prepare(
      `SELECT ${COLUMNS} FROM inbound_events WHERE trigger_id = ? AND state = 'received'
       ORDER BY received_at ASC, id ASC LIMIT 1`,
    ).get(triggerId) as InboundEventDbRow | undefined;
    return row === undefined ? undefined : this.#toRecord(row);
  }

  /** `received` → `running` under `attemptId`; false when the row is no longer `received`. */
  begin(id: string, attemptId: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(
      `UPDATE inbound_events SET state = 'running', attempt_id = ?, updated_at = ? WHERE id = ? AND state = 'received'`,
    ).run(attemptId, now, id).changes === 1;
  }

  /**
   * Write the outcome of the run of attempt `attemptId`; false when the row is not that
   * attempt's `running` any more, and then nothing changes. `done` and `dropped` clear the
   * values, which nothing will read again; `failed` keeps them for the retention window.
   */
  finish(id: string, attemptId: string, outcome: EventOutcome, now = new Date().toISOString()): boolean {
    const clear = outcome.state !== 'failed';
    return this.db.prepare(
      `UPDATE inbound_events SET state = ?, reason = ?, run_id = COALESCE(?, run_id), limit_kind = ?, updated_at = ?${clear ? ', values_json = NULL' : ''}
       WHERE id = ? AND state = 'running' AND attempt_id = ?`,
    ).run(outcome.state, outcome.state === 'done' ? null : outcome.reason, 'runId' in outcome ? outcome.runId ?? null : null,
      outcome.state === 'failed' ? outcome.limitKind ?? null : null, now, id, attemptId).changes === 1;
  }

  /** `received` → `dropped` with its reason, before any run; its values are cleared. */
  drop(id: string, reason: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(
      `UPDATE inbound_events SET state = 'dropped', reason = ?, values_json = NULL, updated_at = ? WHERE id = ? AND state = 'received'`,
    ).run(reason, now, id).changes === 1;
  }

  /**
   * Drop every event of a trigger that waits to run, with its values: a trigger that no longer
   * accepts events leaves nothing waiting for it.
   */
  dropWaiting(triggerId: string, reason: string, now = new Date().toISOString()): number {
    return this.db.prepare(
      `UPDATE inbound_events SET state = 'dropped', reason = ?, values_json = NULL, updated_at = ? WHERE trigger_id = ? AND state = 'received'`,
    ).run(reason, now, triggerId).changes;
  }

  /**
   * The trigger's failed and dropped events received since `since`, newest first, at most `limit`:
   * what the trigger's page lists. Only the state, the times and the stored reason; never the
   * values or the headers.
   */
  listEnded(triggerId: string, since: string, limit: number): EndedEvent[] {
    return (this.db.prepare(
      `SELECT id, state, received_at, updated_at, reason, limit_kind, values_json FROM inbound_events
       WHERE trigger_id = ? AND state IN ('failed', 'dropped') AND received_at >= ?
       ORDER BY received_at DESC, id DESC LIMIT ?`,
    ).all(triggerId, since, limit) as Array<{ id: string; state: 'failed' | 'dropped'; received_at: string; updated_at: string; reason: string | null; limit_kind: string | null; values_json: string | null }>)
      // Values this instance's key can no longer read count as gone, as the run again route reads them.
      .map((r) => ({
        id: r.id, state: r.state, receivedAt: r.received_at, endedAt: r.updated_at, reason: r.reason,
        limitKind: r.limit_kind !== null && EVENT_LIMIT_KINDS.has(r.limit_kind) ? r.limit_kind as EventLimitKind : null,
        hasValues: r.values_json !== null && this.engine.tryDec(r.values_json) !== null,
      }));
  }

  /** How many of the trigger's events received since `since` failed. */
  countFailed(triggerId: string, since: string): number {
    return (this.db.prepare(
      `SELECT COUNT(*) AS n FROM inbound_events WHERE trigger_id = ? AND state = 'failed' AND received_at >= ?`,
    ).get(triggerId, since) as { n: number }).n;
  }

  /** The event `id` of trigger `triggerId`, or undefined when it is none of that trigger's. */
  getOfTrigger(id: string, triggerId: string): InboundEventRecord | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM inbound_events WHERE id = ? AND trigger_id = ?`).get(id, triggerId) as InboundEventDbRow | undefined;
    return row === undefined ? undefined : this.#toRecord(row);
  }

  /**
   * The owner's start by hand of a failed event: `failed` → `received`, in one statement and only
   * while it is a failed event of `triggerId` that still holds its values, so of two calls at once
   * only one moves it. The drain runs it at its next pass, with the same values. Its reason, run, and
   * both reports are cleared, so the outcome of this run is told like a new one.
   */
  requeueFailed(id: string, triggerId: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(
      `UPDATE inbound_events SET state = 'received', reason = NULL, run_id = NULL, limit_kind = NULL, attempt_id = NULL, reported_at = NULL, unknown_reported_at = NULL, updated_at = ?
       WHERE id = ? AND trigger_id = ? AND state = 'failed' AND values_json IS NOT NULL`,
    ).run(now, id, triggerId).changes === 1;
  }

  /** How many of the trigger's events wait to run. */
  countWaiting(triggerId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM inbound_events WHERE trigger_id = ? AND state = 'received'`).get(triggerId) as { n: number }).n;
  }

  /**
   * Turn `done` and `dropped` events received before `before` into tombstones: what they held
   * (headers, reason, run id, values) is cleared, and the row stays with its trigger, dedup key,
   * state and time. The key is the replay protection — Shopify's HMAC carries no time, so a
   * captured body whose row were gone would run again — and it is kept for good, so a body is
   * never replayable, however long ago it ran. Tombstones grow only with
   * verified new deliveries. A dropped row becomes one only once it was reported, so its reason
   * reaches the owner first.
   */
  tombstoneRows(before: string): number {
    return this.db.prepare(
      `UPDATE inbound_events SET headers_json = '{}', reason = NULL, run_id = NULL, values_json = NULL, attempt_id = NULL
       WHERE state IN ('done', 'dropped') AND received_at < ?
         AND (state = 'done' OR reported_at IS NOT NULL)
         AND (headers_json <> '{}' OR reason IS NOT NULL OR run_id IS NOT NULL OR values_json IS NOT NULL OR attempt_id IS NOT NULL)`,
    ).run(before).changes;
  }

  /** The trigger's dropped and failed events not reported to the owner yet, oldest first. */
  unreportedEnds(triggerId: string): InboundEventRecord[] {
    return (this.db.prepare(
      `SELECT ${COLUMNS} FROM inbound_events WHERE trigger_id = ? AND state IN ('dropped', 'failed') AND reported_at IS NULL
       ORDER BY received_at ASC, id ASC`,
    ).all(triggerId) as InboundEventDbRow[]).map((r) => this.#toRecord(r));
  }

  /** The trigger's `running` events whose outcome nobody reported, oldest first. */
  unreportedRunning(triggerId: string): InboundEventRecord[] {
    return (this.db.prepare(
      `SELECT ${COLUMNS} FROM inbound_events WHERE trigger_id = ? AND state = 'running' AND unknown_reported_at IS NULL
       ORDER BY received_at ASC, id ASC`,
    ).all(triggerId) as InboundEventDbRow[]).map((r) => this.#toRecord(r));
  }

  /** Mark a dropped or failed event reported; false when it was already. */
  markReported(id: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(
      `UPDATE inbound_events SET reported_at = ? WHERE id = ? AND state IN ('dropped', 'failed') AND reported_at IS NULL`,
    ).run(now, id).changes === 1;
  }

  /** Mark a `running` event reported as of unknown outcome; false when it was already. */
  markUnknownReported(id: string, now = new Date().toISOString()): boolean {
    return this.db.prepare(
      `UPDATE inbound_events SET unknown_reported_at = ? WHERE id = ? AND state = 'running' AND unknown_reported_at IS NULL`,
    ).run(now, id).changes === 1;
  }

  /**
   * Clear the values of events received before `before` that kept them (`failed`, and `running`
   * of unknown outcome): past the retention window, the owner's customers'
   * data is not kept for nothing. The rows stay. A `received` event
   * keeps its values however long it waits: it has not run, and it runs with them.
   */
  sweepValues(before: string): number {
    return this.db.prepare(
      `UPDATE inbound_events SET values_json = NULL
       WHERE values_json IS NOT NULL AND state IN ('failed', 'running') AND received_at < ?`,
    ).run(before).changes;
  }

  #toRecord(r: InboundEventDbRow): InboundEventRecord {
    const values = r.values_json === null ? null : this.engine.tryDec(r.values_json);
    return {
      id: r.id,
      triggerId: r.trigger_id,
      dedupKey: r.dedup_key,
      receivedAt: r.received_at,
      state: r.state,
      reason: r.reason,
      runId: r.run_id,
      valuesJson: values,
      valuesUnreadable: r.values_json !== null && values === null,
      headersJson: r.headers_json,
      attemptId: r.attempt_id,
      reportedAt: r.reported_at,
      unknownReportedAt: r.unknown_reported_at,
    };
  }

  /**
   * One more verified delivery the trigger did not keep because its queue was full. A count, not a
   * row: whatever a sender sends over the cap, the trigger has one row here (`webhook_overflow`).
   */
  countNotKept(triggerId: string, now = new Date().toISOString()): void {
    this.db.prepare(
      `INSERT INTO webhook_overflow (trigger_id, not_kept, unreported, last_at) VALUES (?, 1, 1, ?)
       ON CONFLICT(trigger_id) DO UPDATE SET not_kept = not_kept + 1, unreported = unreported + 1, last_at = excluded.last_at`,
    ).run(triggerId, now);
  }

  /**
   * The deliveries the trigger did not keep and nobody told yet, set back to 0 in the same
   * transaction: the drain tells each of them once. 0 when there are none.
   */
  takeNotKept(triggerId: string): number {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT unreported FROM webhook_overflow WHERE trigger_id = ?').get(triggerId) as { unreported: number } | undefined;
      if (row === undefined || row.unreported === 0) return 0;
      this.db.prepare('UPDATE webhook_overflow SET unreported = 0 WHERE trigger_id = ?').run(triggerId);
      return row.unreported;
    })();
  }

  /** How many deliveries the trigger did not keep, ever, and when the last one came; undefined when none. */
  notKept(triggerId: string): { count: number; lastAt: string } | undefined {
    const row = this.db.prepare('SELECT not_kept, last_at FROM webhook_overflow WHERE trigger_id = ? AND not_kept > 0').get(triggerId) as { not_kept: number; last_at: string } | undefined;
    return row === undefined ? undefined : { count: row.not_kept, lastAt: row.last_at };
  }

  /** How many events the instance holds, over all triggers. */
  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM inbound_events').get() as { c: number }).c;
  }
}
