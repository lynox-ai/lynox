import { LinearJwtRegExp, JWT_AUDIT_PREVIEW } from './jwt-scan.js';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import type { Channel, ChannelListener } from 'node:diagnostics_channel';
import { channels } from './observability.js';
import { getLynoxDir } from './config.js';
import { BASH_OBSERVE_EVENT } from '../tools/bash-allowlist.js';
import { SQLITE_BUSY_TIMEOUT_MS, zeroDeletedContent } from './sqlite-constants.js';
import { isErrorTextReducedForProcess } from './error-egress.js';
import { EXFIL_DETAIL_REDUCED } from './output-guard.js';

export interface SecurityEvent {
  event_type: string;
  tool_name?: string | undefined;
  input_preview?: string | undefined;
  decision: string;
  autonomy_level?: string | undefined;
  agent_name?: string | undefined;
  run_id?: string | undefined;
  source?: string | undefined;
  detail?: string | undefined;
  /** A2 (S5): the capability-contract version that governed this decision.
   * Null in A1/A2 (the seam carries no contract); Slice B populates it. */
  contract_version?: string | undefined;
}

/** Linear-time JWT match (see `jwt-scan.ts`). */
const AUDIT_PREVIEW_JWT = new LinearJwtRegExp(JWT_AUDIT_PREVIEW, 'g');

/** Mask common secret patterns in preview strings. Exported for the linear-time sweep test. */
export function maskSecrets(text: string): string {
  return text
    .replace(/sk-ant-[a-zA-Z0-9_-]{6,}/g, 'sk-ant-***')
    .replace(/sk-[a-zA-Z0-9]{6,}/g, 'sk-***')
    .replace(/ghp_[a-zA-Z0-9]{6,}/g, 'ghp_***')
    .replace(/gho_[a-zA-Z0-9]{6,}/g, 'gho_***')
    .replace(/AKIA[A-Z0-9]{6,}/g, 'AKIA***')
    .replace(/AIza[a-zA-Z0-9_-]{6,}/g, 'AIza***')
    .replace(AUDIT_PREVIEW_JWT, 'eyJ***');
}

export class SecurityAudit {
  private db: Database.Database;
  private insertStmt: Database.Statement;
  private subscriptions: Array<[Channel, ChannelListener]> = [];

  constructor(dbPath?: string | undefined) {
    const path = dbPath ?? join(getLynoxDir(), 'history.db');
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    // A second connection to history.db, and it writes user text (`input_preview`):
    // the same settings as the store's own, so it zeroes what it deletes and waits
    // for a writer in another process instead of dropping its insert on an instant
    // BUSY.
    this.db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    zeroDeletedContent(this.db);

    // Ensure security_events table exists (idempotent)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS security_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        tool_name TEXT,
        input_preview TEXT,
        decision TEXT NOT NULL,
        autonomy_level TEXT,
        agent_name TEXT,
        run_id TEXT,
        source TEXT,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_type ON security_events(event_type);
      CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at);
    `);

    // A2 (S5): own the `contract_version` column idempotently HERE.
    // security-audit.ts owns `security_events` on its OWN DB connection
    // (separate from RunHistory's), so a RunHistory migration `ALTER` plus this
    // module's idempotent CREATE would race to add the column on a fresh DB
    // (whichever connection runs second throws "duplicate column"). A
    // pragma-guarded add is order-independent and keeps the single owner. The
    // column is null in A1/A2 (the capability-contract seam carries no
    // contract); Slice B stamps the authorising version.
    const cols = this.db.prepare(`PRAGMA table_info(security_events)`).all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'contract_version')) {
      this.db.exec(`ALTER TABLE security_events ADD COLUMN contract_version TEXT`);
    }

    // On an instance that holds an exact connection, rows written before this rule (or before the
    // instance held one) are brought to the form it writes now: no preview, no path in the two
    // anomaly events, and the injection event's label cut to its kind (`sourceKind`). Most of them
    // carry no run id, so no erasure would. Only the old forms match (a quoted path, a label with
    // `:`), so rows in the new form are left as they are on every later boot.
    if (isErrorTextReducedForProcess() && this.hasOldForms()) {
      // A rewrite that fails (a busy database, say) costs only the rewrite: the audit still opens
      // and records, in the reduced form, and the next open tries again.
      try {
        this.rewriteOldForms();
      } catch {
        process.stderr.write('[lynox] Security audit: older events could not be brought to the reduced form; retrying on the next start\n');
      }
    }

    this.insertStmt = this.db.prepare(`
      INSERT INTO security_events (event_type, tool_name, input_preview, decision, autonomy_level, agent_name, run_id, source, detail, contract_version)
      VALUES (@event_type, @tool_name, @input_preview, @decision, @autonomy_level, @agent_name, @run_id, @source, @detail, @contract_version)
    `);

    // Subscribe to guardBlock channel (existing). A2: map the run id (so a
    // headless step's block is attributable to its run) + the contract version
    // that governed the decision — both newly carried on the published event.
    const onGuardBlock = (msg: unknown): void => {
      const event = msg as { toolName?: string; warning?: string; autonomy?: string; runId?: string; contractVersion?: number };
      this.record({
        event_type: event.warning?.includes('[BLOCKED') ? 'tool_blocked' : 'danger_flagged',
        tool_name: event.toolName,
        input_preview: event.warning?.slice(0, 500),
        decision: event.warning?.includes('[BLOCKED') ? 'blocked' : 'flagged',
        autonomy_level: event.autonomy,
        run_id: event.runId,
        contract_version: event.contractVersion !== undefined ? String(event.contractVersion) : undefined,
      });
    };
    // Subscribe to security channels
    const onSecurityEvent = (msg: unknown): void => {
      this.record(msg as SecurityEvent);
    };
    this.subscriptions = [
      [channels.guardBlock, onGuardBlock],
      [channels.securityBlocked, onSecurityEvent],
      [channels.securityFlagged, onSecurityEvent],
      [channels.securityInjection, onSecurityEvent],
    ];
    for (const [ch, fn] of this.subscriptions) ch.subscribe(fn);
  }

  /**
   * Stop listening and close the connection. Idempotent. Without it every engine that shut
   * down left its listeners on the process-wide channels and its connection open, so the
   * events of a later engine in the same process were recorded once per engine that came
   * before it.
   */
  /** Whether any row is still in a form the reduced rule no longer writes. A read, so an open with nothing to rewrite takes no write lock. */
  private hasOldForms(): boolean {
    return this.db.prepare(`SELECT 1 FROM security_events WHERE input_preview IS NOT NULL
      OR (event_type IN ('anomaly_read_then_exfil', 'anomaly_google_then_sensitive_read') AND instr(detail, '"') > 0)
      OR (event_type = 'injection_detected' AND instr(source, ':') > 0) LIMIT 1`).get() !== undefined;
  }

  /** Brings every old-form row to the reduced form, in one transaction. */
  private rewriteOldForms(): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE security_events SET input_preview = NULL WHERE input_preview IS NOT NULL').run();
      this.db.prepare(`UPDATE security_events SET detail = '${EXFIL_DETAIL_REDUCED}'
        WHERE event_type = 'anomaly_read_then_exfil' AND instr(detail, '"') > 0`).run();
      this.db.prepare(`UPDATE security_events SET detail = substr(detail, 1, instr(detail, ' followed by read_file on "') - 1) || ' followed by read_file on a sensitive path'
        WHERE event_type = 'anomaly_google_then_sensitive_read' AND instr(detail, ' followed by read_file on "') > 0`).run();
      this.db.prepare(`UPDATE security_events SET detail = NULL
        WHERE event_type = 'anomaly_google_then_sensitive_read' AND instr(detail, '"') > 0`).run();
      // kind = the part before the first ':', or 'data' outside [a-z_]{1,32}, as sourceKind.
      this.db.prepare(`UPDATE security_events
        SET source = k.kind,
            detail = CASE WHEN substr(detail, 1, length('Injection patterns in ' || source || ':')) = 'Injection patterns in ' || source || ':'
              THEN 'Injection patterns in ' || k.kind || substr(detail, length('Injection patterns in ' || source) + 1) ELSE NULL END
        FROM (SELECT id AS kid, CASE
                WHEN length(substr(source, 1, instr(source, ':') - 1)) BETWEEN 1 AND 32
                 AND substr(source, 1, instr(source, ':') - 1) NOT GLOB '*[^a-z_]*'
                THEN substr(source, 1, instr(source, ':') - 1) ELSE 'data' END AS kind
              FROM security_events WHERE event_type = 'injection_detected' AND instr(source, ':') > 0) AS k
        WHERE security_events.id = k.kid`).run();
    })();
  }

  close(): void {
    for (const [ch, fn] of this.subscriptions) ch.unsubscribe(fn);
    this.subscriptions = [];
    if (this.db.open) this.db.close();
  }

  /**
   * The preview is what a person typed or a tool was handed: on an instance that holds an exact
   * connection it can quote what a run read from a store. Some events are recorded before their run
   * has a row (the input guard runs before `insertRun`) or without a run at all, so no erasure keyed
   * by run could reach them later. There the event is kept and its preview is not written at all.
   */
  record(event: SecurityEvent): void {
    try {
      this.insertStmt.run({
        event_type: event.event_type,
        tool_name: event.tool_name ?? null,
        input_preview: event.input_preview && !isErrorTextReducedForProcess() ? maskSecrets(event.input_preview.slice(0, 500)) : null,
        decision: event.decision,
        autonomy_level: event.autonomy_level ?? null,
        agent_name: event.agent_name ?? null,
        run_id: event.run_id ?? null,
        source: event.source ?? null,
        detail: event.detail ?? null,
        contract_version: event.contract_version ?? null,
      });
    } catch {
      // Silently ignore insert failures — security audit should never crash the runtime
    }
  }

  getRecentEvents(hours = 24): Array<Record<string, unknown>> {
    try {
      const stmt = this.db.prepare(
        `SELECT * FROM security_events WHERE created_at >= datetime('now', '-' || ? || ' hours') ORDER BY created_at DESC LIMIT 100`,
      );
      return stmt.all(hours) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  }

  getEventCounts(days = 7): Array<{ event_type: string; count: number }> {
    try {
      const stmt = this.db.prepare(
        `SELECT event_type, COUNT(*) as count FROM security_events WHERE created_at >= datetime('now', '-' || ? || ' days') GROUP BY event_type ORDER BY count DESC`,
      );
      return stmt.all(days) as Array<{ event_type: string; count: number }>;
    } catch {
      return [];
    }
  }

  /**
   * Content-free aggregate of security events over a time window, grouped by
   * the non-content dimensions only. Used by the managed control plane's
   * abuse-detection poll: it must reveal WHETHER guards are firing and how
   * often, never WHAT triggered them.
   *
   * The projection is an explicit column list — `input_preview` and `detail`
   * (the only two columns that can carry customer content) are never selected,
   * so this method is structurally incapable of leaking content even if the
   * caller serialises the whole result. This is the security invariant the
   * `/api/security/events/aggregate` endpoint relies on; the regression test
   * asserts the keys can never appear.
   *
   * The bash allowlist's observe records are left out. They count how a feature is
   * used rather than whether a guard fired, and sending usage off the instance is a
   * separate decision from sending guard activity.
   */
  getContentFreeAggregates(windowHours = 24): SecurityEventAggregate[] {
    try {
      const stmt = this.db.prepare(
        `SELECT event_type, tool_name, decision, autonomy_level,
                COUNT(*) as count, MAX(created_at) as last_seen
         FROM security_events
         WHERE created_at >= datetime('now', '-' || ? || ' hours')
           AND event_type != ?
         GROUP BY event_type, tool_name, decision, autonomy_level
         ORDER BY count DESC`,
      );
      return stmt.all(windowHours, BASH_OBSERVE_EVENT) as SecurityEventAggregate[];
    } catch {
      return [];
    }
  }
}

/**
 * One row of {@link SecurityAudit.getContentFreeAggregates}. Every field is a
 * non-content dimension (enum/identifier/timestamp/count) — there is no slot
 * for `input_preview` or `detail`.
 */
export interface SecurityEventAggregate {
  event_type: string;
  tool_name: string | null;
  decision: string;
  autonomy_level: string | null;
  count: number;
  last_seen: string;
}
