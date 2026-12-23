// === Mail state DB (Phase 0: Message-ID dedup) ===
//
// Persistent state for the mail integration. Phase 0 only stores the
// Message-ID dedup table — the watcher and tools both consult it before
// emitting "new" events so a message is processed exactly once across
// reconnects, restarts, and tenant migrations.
//
// Lives in its own SQLite file (~/.lynox/mail-state.db) following the same
// per-module-DB pattern as vault.db, run-history.db and agent-memory.db.

import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getLynoxDir } from '../../core/config.js';
import { ensureDirSync } from '../../core/atomic-write.js';
import { scrubFreedPages, zeroDeletedContent } from '../../core/sqlite-constants.js';
import { normalizeMailTarget } from '../../core/send-target.js';
import type { MailAccountConfig, MailAccountType, MailAuthType, MailAddress, MailEnvelope, MailPresetSlug } from './provider.js';
import { isValidAccountType, isValidAuthType } from './provider.js';
import type { DeltaCursor, DeltaCursorStore } from './providers/oauth-graph.js';

function defaultDbPath(): string {
  return join(getLynoxDir(), 'mail-state.db');
}

/**
 * The owner's removal mark of the Google mailbox as read: set, not set, or not readable (a busy or
 * unreadable database).
 */
export type GoogleMailboxMark = 'removed' | 'kept' | 'unknown';

/** The `inbox_settings` key of the owner's removal of the Google mailbox. */
export const GOOGLE_MAILBOX_REMOVED_KEY = 'google.mailbox_removed';

/**
 * Read the removal mark from a mail-state connection. Also used on a read-only connection by the
 * migration export, so a database that has no `inbox_settings` table yet reads as not removed.
 * Any other failure (a busy or unreadable database) throws: the caller decides what an unknown
 * mark means.
 */
export function readGoogleMailboxRemoved(db: Database.Database): boolean {
  let row: { value: string } | undefined;
  try {
    row = db
      .prepare<[string], { value: string }>('SELECT value FROM inbox_settings WHERE key = ?')
      .get(GOOGLE_MAILBOX_REMOVED_KEY);
  } catch (err: unknown) {
    if (err instanceof Error && /^no such table: inbox_settings$/.test(err.message)) return false;
    throw err;
  }
  return row?.value === 'true';
}

/** Set or clear the removal mark. Cleared means the key is absent, not stored as false. */
export function writeGoogleMailboxRemoved(db: Database.Database, removed: boolean): void {
  if (removed) {
    db.prepare<[string, string, number], unknown>(
      `INSERT INTO inbox_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(GOOGLE_MAILBOX_REMOVED_KEY, 'true', Date.now());
  } else {
    db.prepare<[string], unknown>('DELETE FROM inbox_settings WHERE key = ?').run(GOOGLE_MAILBOX_REMOVED_KEY);
  }
}

/**
 * Reserved id prefixes that must not appear in `mail_accounts.id`. The
 * inbox tables (v9+) treat the same string as a polymorphic discriminator
 * (channel detection in `inbox/watcher-hook.ts`), so a mail account with
 * a reserved prefix would silently misclassify its items. Currently empty
 * — re-add channel prefixes here when reintroducing non-email channels.
 */
const RESERVED_ACCOUNT_PREFIXES: ReadonlyArray<string> = [];

/** A migration: SQL run as one script, or a step that reads the schema before it changes it. */
type Migration = string | ((db: Database.Database) => void);

/** v23's table and index, kept in one place: v25 creates them too where v23 never ran (see v25).
 *  The text is the one v23 has always written, so `sqlite_master` reads the same either way. */
const OWNER_KNOWN_DDL = `CREATE TABLE IF NOT EXISTS mail_sent_owner_known (
     sent_id TEXT NOT NULL,
     tenant_id TEXT NOT NULL,
     address TEXT NOT NULL,
     PRIMARY KEY (sent_id, address)
   );
   CREATE INDEX IF NOT EXISTS idx_mail_sent_owner_known_address ON mail_sent_owner_known(tenant_id, address);`;

const MIGRATIONS: Migration[] = [
  // v1: Initial schema — Message-ID dedup table
  `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
   INSERT OR IGNORE INTO schema_version (version) VALUES (1);

   CREATE TABLE IF NOT EXISTS processed_mail_messages (
     account_id TEXT NOT NULL,
     message_id TEXT NOT NULL,
     uid INTEGER NOT NULL,
     folder TEXT NOT NULL DEFAULT 'INBOX',
     first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
     last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (account_id, message_id)
   );

   CREATE INDEX IF NOT EXISTS idx_processed_mail_account ON processed_mail_messages(account_id);
   CREATE INDEX IF NOT EXISTS idx_processed_mail_first_seen ON processed_mail_messages(first_seen_at);`,

  // v2: Configured accounts table (no secrets — credentials stay in vault)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (2);

   CREATE TABLE IF NOT EXISTS mail_accounts (
     id TEXT PRIMARY KEY,
     display_name TEXT NOT NULL,
     address TEXT NOT NULL,
     preset TEXT NOT NULL,
     imap_host TEXT NOT NULL,
     imap_port INTEGER NOT NULL,
     imap_secure INTEGER NOT NULL DEFAULT 1,
     smtp_host TEXT NOT NULL,
     smtp_port INTEGER NOT NULL,
     smtp_secure INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,

  // v3: Account semantic type + persona prompt. Existing rows default to 'personal'.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (3);

   ALTER TABLE mail_accounts ADD COLUMN type TEXT NOT NULL DEFAULT 'personal';
   ALTER TABLE mail_accounts ADD COLUMN persona_prompt TEXT;`,

  // v4: Follow-up tracking — explicit reminders for sent mails awaiting a reply
  // or user deliverables. No LLM detection in Phase 0.2; this is pure
  // infrastructure that Phase 1 classification will consume.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (4);

   CREATE TABLE IF NOT EXISTS mail_followups (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     sent_message_id TEXT NOT NULL,
     thread_key TEXT NOT NULL,
     recipient TEXT NOT NULL,
     type TEXT NOT NULL,
     reason TEXT NOT NULL,
     reminder_at TEXT NOT NULL,
     expected_by TEXT,
     source TEXT NOT NULL DEFAULT 'user',
     status TEXT NOT NULL DEFAULT 'pending',
     resolved_at TEXT,
     resolved_by TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE INDEX IF NOT EXISTS idx_followups_account ON mail_followups(account_id);
   CREATE INDEX IF NOT EXISTS idx_followups_thread ON mail_followups(thread_key);
   CREATE INDEX IF NOT EXISTS idx_followups_status_reminder ON mail_followups(status, reminder_at);`,

  // v5: Multi-auth-type foundation. Adds auth_type so OAuth-based mailboxes
  // (Gmail OAuth, Microsoft OAuth in Phase 1b+) can coexist with IMAP/SMTP
  // accounts in the same registry. Existing rows backfill to 'imap'.
  //
  // The IMAP-specific columns stay NOT NULL in this migration — relaxing
  // them requires a full table rebuild and will land alongside the first
  // OAuth provider implementation (PR2).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (5);

   ALTER TABLE mail_accounts ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'imap';
   ALTER TABLE mail_accounts ADD COLUMN oauth_provider_key TEXT;`,

  // v6: Persisted default mailbox. Before this migration, the default lived
  // in InMemoryMailRegistry and was clobbered on every restart by whichever
  // provider was registered first (created_at order). With multiple
  // mailboxes (OAuth-Gmail + IMAP), that flipped the user's default
  // unpredictably — the visible symptom of the unification bug.
  //
  // Application-level invariant: at most one row has is_default=1.
  // setDefaultAccount() enforces this in a single transaction.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (6);

   ALTER TABLE mail_accounts ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;`,

  // v7: Unified Inbox foundation (PRD-UNIFIED-INBOX Phase 1a).
  //
  // 5 new tables, channel-aware from day one. tenant_id is present everywhere
  // for forward-compat with team-inbox (Phase 5+); single-user instances use
  // the literal 'default' sentinel. ON DELETE CASCADE chains require the
  // foreign_keys pragma which the constructor enables for new connections.
  //
  // Bucket / channel / actor values are validated at the application layer
  // (consistent with auth_type / preset patterns above) — no CHECK constraints.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (7);

   CREATE TABLE IF NOT EXISTS inbox_items (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     channel TEXT NOT NULL,
     thread_key TEXT NOT NULL,
     bucket TEXT NOT NULL,
     confidence REAL NOT NULL,
     reason_de TEXT NOT NULL,
     classified_at INTEGER NOT NULL,
     classifier_version TEXT NOT NULL,
     user_action TEXT,
     user_action_at INTEGER,
     draft_id TEXT,
     snooze_until INTEGER,
     snooze_condition TEXT,
     unsnooze_on_reply INTEGER NOT NULL DEFAULT 1,
     FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
   );

   CREATE INDEX IF NOT EXISTS idx_inbox_items_queue
     ON inbox_items(tenant_id, bucket, classified_at DESC);
   CREATE INDEX IF NOT EXISTS idx_inbox_items_account
     ON inbox_items(tenant_id, account_id);
   CREATE INDEX IF NOT EXISTS idx_inbox_items_thread
     ON inbox_items(account_id, thread_key);
   CREATE INDEX IF NOT EXISTS idx_inbox_items_snooze
     ON inbox_items(snooze_until) WHERE snooze_until IS NOT NULL;

   CREATE TABLE IF NOT EXISTS inbox_audit_log (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     item_id TEXT NOT NULL,
     action TEXT NOT NULL,
     actor TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     FOREIGN KEY (item_id) REFERENCES inbox_items(id) ON DELETE CASCADE
   );

   CREATE INDEX IF NOT EXISTS idx_inbox_audit_item ON inbox_audit_log(item_id);
   CREATE INDEX IF NOT EXISTS idx_inbox_audit_tenant_created
     ON inbox_audit_log(tenant_id, created_at DESC);

   CREATE TABLE IF NOT EXISTS inbox_drafts (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     item_id TEXT NOT NULL,
     body_md TEXT NOT NULL,
     generated_at INTEGER NOT NULL,
     generator_version TEXT NOT NULL,
     user_edits_count INTEGER NOT NULL DEFAULT 0,
     superseded_by TEXT,
     FOREIGN KEY (item_id) REFERENCES inbox_items(id) ON DELETE CASCADE,
     FOREIGN KEY (superseded_by) REFERENCES inbox_drafts(id) ON DELETE SET NULL
   );

   CREATE INDEX IF NOT EXISTS idx_inbox_drafts_item ON inbox_drafts(item_id);

   CREATE TABLE IF NOT EXISTS inbox_rules (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     matcher_kind TEXT NOT NULL,
     matcher_value TEXT NOT NULL,
     bucket TEXT NOT NULL,
     action TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     source TEXT NOT NULL,
     FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
   );

   CREATE INDEX IF NOT EXISTS idx_inbox_rules_account
     ON inbox_rules(tenant_id, account_id);
   CREATE INDEX IF NOT EXISTS idx_inbox_rules_matcher
     ON inbox_rules(account_id, matcher_kind, matcher_value);`,

  // v8: Defense-in-depth against the watcher-hook dedup race.
  //
  // The watcher hook checks `findItemByThread` before enqueuing the
  // classifier, but the classify call is async — two mails arriving on the
  // same thread back-to-back can both pass the check before either insert
  // lands. Without a UNIQUE constraint we'd persist duplicate rows for the
  // same (tenant_id, account_id, thread_key) tuple, breaking the Phase-1a
  // "always insert on miss, never re-classify" contract.
  //
  // The matching INSERT-side change in `inbox/state.ts:insertItem` uses
  // ON CONFLICT DO NOTHING and falls back to a SELECT so the runner sees a
  // single canonical id regardless of which racing job won.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (8);

   CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_items_uniq_thread
     ON inbox_items(tenant_id, account_id, thread_key);`,

  // v9: Relax inbox_items.account_id + inbox_rules.account_id FK on
  // mail_accounts so the same tables can host non-mail pseudo-account
  // channels (account_id becomes a polymorphic string). SQLite cannot
  // drop a FK in place, so we use the canonical table-rebuild dance.
  // Historical note: this was originally added for the WhatsApp channel,
  // which was removed pre-HN-launch; the relaxed FK is retained for
  // future channel re-introductions.
  //
  // CASCADE on mail_account delete is now an application invariant: the
  // owning module is responsible for issuing the cleanup queries
  // (deleteAccount cascades via explicit DELETE in this same file).
  //
  // PRAGMA foreign_keys = OFF is required because inbox_audit_log /
  // inbox_drafts reference inbox_items via FK; dropping the table would
  // otherwise trip the integrity check. We restore the pragma at the end
  // of the migration string — the constructor's `foreign_keys = ON` call
  // already runs BEFORE this migration, so the effective end state is on.
  `PRAGMA foreign_keys = OFF;

   INSERT OR IGNORE INTO schema_version (version) VALUES (9);

   CREATE TABLE inbox_items_v9 (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     channel TEXT NOT NULL,
     thread_key TEXT NOT NULL,
     bucket TEXT NOT NULL,
     confidence REAL NOT NULL,
     reason_de TEXT NOT NULL,
     classified_at INTEGER NOT NULL,
     classifier_version TEXT NOT NULL,
     user_action TEXT,
     user_action_at INTEGER,
     draft_id TEXT,
     snooze_until INTEGER,
     snooze_condition TEXT,
     unsnooze_on_reply INTEGER NOT NULL DEFAULT 1
   );
   INSERT INTO inbox_items_v9 SELECT * FROM inbox_items;
   DROP TABLE inbox_items;
   ALTER TABLE inbox_items_v9 RENAME TO inbox_items;

   CREATE INDEX IF NOT EXISTS idx_inbox_items_queue
     ON inbox_items(tenant_id, bucket, classified_at DESC);
   CREATE INDEX IF NOT EXISTS idx_inbox_items_account
     ON inbox_items(tenant_id, account_id);
   CREATE INDEX IF NOT EXISTS idx_inbox_items_thread
     ON inbox_items(account_id, thread_key);
   CREATE INDEX IF NOT EXISTS idx_inbox_items_snooze
     ON inbox_items(snooze_until) WHERE snooze_until IS NOT NULL;
   CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_items_uniq_thread
     ON inbox_items(tenant_id, account_id, thread_key);

   CREATE TABLE inbox_rules_v9 (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     matcher_kind TEXT NOT NULL,
     matcher_value TEXT NOT NULL,
     bucket TEXT NOT NULL,
     action TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     source TEXT NOT NULL
   );
   INSERT INTO inbox_rules_v9 SELECT * FROM inbox_rules;
   DROP TABLE inbox_rules;
   ALTER TABLE inbox_rules_v9 RENAME TO inbox_rules;

   CREATE INDEX IF NOT EXISTS idx_inbox_rules_account
     ON inbox_rules(tenant_id, account_id);
   CREATE INDEX IF NOT EXISTS idx_inbox_rules_matcher
     ON inbox_rules(account_id, matcher_kind, matcher_value);

   PRAGMA foreign_keys = ON;`,

  // v10: Body cache for the draft-generator (PRD-UNIFIED-INBOX Phase 2).
  // Populated EAGERLY at classify time with the 500-char snippet the
  // classifier already had in memory — `runner.onSuccess` writes the
  // row alongside the audit insert. Generation reads from this cache
  // and pays zero provider round-trips on click. CASCADE on
  // inbox_items delete keeps the row from outliving the item.
  //
  // `source` mirrors the channel that produced the body ('imap',
  // 'gmail'). It is informational — the generator reads
  // body_md and does not branch on source — but it gives audit + a
  // future invalidation knob (e.g. refetch when Gmail sync resumes).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (10);

   CREATE TABLE IF NOT EXISTS inbox_item_bodies (
     item_id TEXT PRIMARY KEY,
     body_md TEXT NOT NULL,
     fetched_at INTEGER NOT NULL,
     source TEXT NOT NULL,
     FOREIGN KEY (item_id) REFERENCES inbox_items(id) ON DELETE CASCADE
   );`,

  // v11: UX-Complete inbox foundation (PRD-INBOX-PHASE-3-UX-COMPLETE).
  //
  // v11.1 — Envelope metadata + thread chain on inbox_items. Item cards
  //   showed account_id and classified_at because the envelope was
  //   discarded after classify; the canary surfaced this immediately
  //   (93 cards all reading "21:31", sender invisible). DEFAULT '' on
  //   the NOT NULL strings is a bridge value for pre-v11 rows that the
  //   operator-driven backfill endpoint then fills in place; the
  //   writer-layer (envelopeToItemInputFields) rejects empties going
  //   forward.
  //
  // v11.2 — mail_sent_log: outbound source-of-truth, written from
  //   send-core.ts post-provider.send. Decouples Phase-4 features
  //   (Send Later, reply-watching for follow-up auto-close, outbound
  //   thread context) from re-parsing IMAP Sent folder. body_chars
  //   stores size only — never the body itself (privacy).
  //
  // v11.3 — inbox_user_action_log: 60s-window UNDO stack for bulk
  //   actions. Per-id rows grouped by bulk_id; mutation-allowed (the
  //   `undone_at` flag flips) unlike append-only inbox_audit_log. The
  //   `tasks` cron 'inbox_action_log_prune' drops rows older than 5min.
  //
  // Pattern: pure ALTER TABLE ADD COLUMN — no v9-style rebuild dance.
  // Safe because FKs are INBOUND (inbox_audit_log/inbox_drafts/
  // inbox_item_bodies → inbox_items) and SQLite handles ADD COLUMN as
  // O(1) metadata only.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (11);

   ALTER TABLE inbox_items ADD COLUMN from_address TEXT NOT NULL DEFAULT '';
   ALTER TABLE inbox_items ADD COLUMN from_name TEXT;
   ALTER TABLE inbox_items ADD COLUMN subject TEXT NOT NULL DEFAULT '';
   ALTER TABLE inbox_items ADD COLUMN mail_date INTEGER;
   ALTER TABLE inbox_items ADD COLUMN snippet TEXT;
   ALTER TABLE inbox_items ADD COLUMN message_id TEXT;
   ALTER TABLE inbox_items ADD COLUMN in_reply_to TEXT;

   CREATE INDEX IF NOT EXISTS idx_inbox_items_from
     ON inbox_items(tenant_id, from_address);

   CREATE TABLE IF NOT EXISTS mail_sent_log (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     message_id TEXT NOT NULL,
     in_reply_to TEXT,
     to_json TEXT NOT NULL,
     cc_json TEXT,
     bcc_json TEXT,
     subject TEXT NOT NULL,
     body_chars INTEGER NOT NULL,
     sent_at INTEGER NOT NULL,
     reply_received_at INTEGER,
     followup_id TEXT,
     FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
   );

   CREATE INDEX IF NOT EXISTS idx_mail_sent_log_recent
     ON mail_sent_log(tenant_id, sent_at DESC);
   CREATE INDEX IF NOT EXISTS idx_mail_sent_log_message_id
     ON mail_sent_log(message_id);

   CREATE TABLE IF NOT EXISTS inbox_user_action_log (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     bulk_id TEXT NOT NULL,
     item_id TEXT NOT NULL,
     prior_user_action TEXT,
     prior_user_action_at INTEGER,
     action TEXT NOT NULL,
     performed_at INTEGER NOT NULL,
     undone_at INTEGER,
     FOREIGN KEY (item_id) REFERENCES inbox_items(id) ON DELETE CASCADE
   );

   CREATE INDEX IF NOT EXISTS idx_user_action_log_bulk
     ON inbox_user_action_log(bulk_id) WHERE undone_at IS NULL;
   CREATE INDEX IF NOT EXISTS idx_user_action_log_active
     ON inbox_user_action_log(performed_at DESC) WHERE undone_at IS NULL;`,

  // v12: Per-message thread storage for the Reading-Pane (PRD-INBOX-PHASE-3
  // §"Reading-Pane + Thread API" reconciliation).
  //
  // The v8 UNIQUE(tenant_id, account_id, thread_key) constraint on
  // `inbox_items` means each thread maps to exactly one row — the
  // "thread = unit of decision" contract from Phase 1a. Thread-history
  // for the Reading-Pane needs a different shape: many rows per thread,
  // one per individual mail. This sibling table provides that. inbox_items
  // stays the decision queue (unchanged); inbox_thread_messages is the
  // per-message log the Reading-Pane reads from.
  //
  // Writers: watcher-hook (rule fast-path, sensitive-skip), runner.onSuccess,
  // runner.onDeadLetter, backfill-metadata, and (Phase 4) send-core after
  // provider.send. `direction` discriminates inbound vs outbound at the
  // row level so the Reading-Pane can render both sides of a thread.
  //
  // FK direction matches v9's inbound pattern (CASCADE on mail_account
  // delete via application-level cleanup; SET NULL on inbox_item delete
  // so the message survives a queue purge but loses its decision-row
  // link — auditable and queryable).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (12);

   CREATE TABLE IF NOT EXISTS inbox_thread_messages (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     thread_key TEXT NOT NULL,
     message_id TEXT NOT NULL,
     in_reply_to TEXT,
     from_address TEXT NOT NULL,
     from_name TEXT,
     to_json TEXT,
     cc_json TEXT,
     subject TEXT NOT NULL,
     body_md TEXT,
     mail_date INTEGER,
     snippet TEXT,
     direction TEXT NOT NULL DEFAULT 'inbound',
     fetched_at INTEGER NOT NULL,
     inbox_item_id TEXT,
     FOREIGN KEY (inbox_item_id) REFERENCES inbox_items(id) ON DELETE SET NULL
   );

   CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_messages_msgid
     ON inbox_thread_messages(tenant_id, account_id, message_id);
   CREATE INDEX IF NOT EXISTS idx_thread_messages_thread
     ON inbox_thread_messages(tenant_id, account_id, thread_key, mail_date DESC);
   CREATE INDEX IF NOT EXISTS idx_thread_messages_item
     ON inbox_thread_messages(inbox_item_id);`,

  // v13: Reminder support on inbox_items.
  //
  // The `notify_on_unsnooze` flag makes a snooze into a reminder — when
  // `snooze_until <= now` AND this flag is set, the reminder poller fires
  // a notification ("Erinnerung: <subject>") and stamps `notified_at` so
  // re-snoozing the same item later doesn't re-fire the stale reminder.
  //
  // Snooze alone stays silent; this column is purely opt-in. Pre-v13
  // rows read as 0/null, preserving the existing silent-snooze semantics.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (13);

   ALTER TABLE inbox_items ADD COLUMN notify_on_unsnooze INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE inbox_items ADD COLUMN notified_at INTEGER;

   CREATE INDEX IF NOT EXISTS idx_inbox_items_reminder_wake
     ON inbox_items(tenant_id, notify_on_unsnooze, snooze_until)
     WHERE notify_on_unsnooze = 1 AND snooze_until IS NOT NULL;`,

  // v14: Send Later — outbound mails queued for future delivery.
  //
  // mail_scheduled rows are written by the API when the user picks
  // "Senden später" + a future timestamp. A 60s poller (mail-scheduled-
  // poller.ts) picks up rows where scheduled_at <= now AND sent_at IS NULL
  // AND failed_at IS NULL, hands them to the same sendMail() pipeline used
  // by immediate sends.
  //
  // Failure semantics: attempts is incremented on every fire; after
  // MAX_SCHEDULED_ATTEMPTS the row is marked failed (failed_at + fail_reason
  // set) and stays in the table for UI visibility. The user can re-queue
  // via UI which inserts a fresh row.
  //
  // No FK to inbox_items on reply_inbox_item_id because compose-fresh
  // (no inbox-thread parent) uses NULL. The partial index makes the
  // poller's hot query O(log n) over due rows only.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (14);

   CREATE TABLE IF NOT EXISTS mail_scheduled (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL DEFAULT 'default',
     account_id TEXT NOT NULL,
     to_json TEXT NOT NULL,
     cc_json TEXT,
     bcc_json TEXT,
     subject TEXT NOT NULL,
     body_md TEXT NOT NULL,
     in_reply_to TEXT,
     reply_inbox_item_id TEXT,
     scheduled_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     sent_at INTEGER,
     failed_at INTEGER,
     fail_reason TEXT,
     attempts INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX IF NOT EXISTS idx_mail_scheduled_due
     ON mail_scheduled(scheduled_at)
     WHERE sent_at IS NULL AND failed_at IS NULL;
   CREATE INDEX IF NOT EXISTS idx_mail_scheduled_account
     ON mail_scheduled(account_id, created_at DESC);`,

  // v15: Inbox-side per-user preferences. Today's only key is
  // `push.inbox_enabled` (default 'true') so the user can mute new-mail
  // pushes without unsubscribing the device — otherwise reminders +
  // scheduled-send failure pings get muted by the same toggle. Tiny
  // KV table keeps this simple; extend by adding more keys, not columns.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (15);

   CREATE TABLE IF NOT EXISTS inbox_settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   );`,

  // v16: Retire the autonomous draft store. Replying moved into chat (the
  // agent drives the generic `mail_reply` tool with the item loaded as
  // context), so the bespoke pre-draft store + its UI composer are gone.
  // First NULL the now-orphaned `inbox_items.draft_id` pointers (plain TEXT,
  // never a FK), then DROP the table. The DROP is FK-safe: no surviving
  // table references `inbox_drafts` — its only inbound FK is its own
  // self-ref (`superseded_by`), which drops with the table. The runner has
  // no transaction wrap (each statement autocommits), so the version bump is
  // ordered LAST — unlike the additive migrations above where order is
  // immaterial — so a crash mid-migration leaves version at 15 and the
  // destructive step re-runs on next boot. Every statement is idempotent
  // (OR IGNORE / WHERE … IS NOT NULL / IF EXISTS), so re-running is safe.
  `UPDATE inbox_items SET draft_id = NULL WHERE draft_id IS NOT NULL;
   DROP TABLE IF EXISTS inbox_drafts;
   INSERT OR IGNORE INTO schema_version (version) VALUES (16);`,

  // v17: a scheduled send is claimed before it is sent. `sending_at` is stamped by the one
  // poller tick that wins the claim, so a second tick or a second process cannot send the same
  // row, and a row left claimed by a crash is found and reported instead of sent again. One
  // transaction: the version and the column land together or not at all.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (17);
   ALTER TABLE mail_scheduled ADD COLUMN sending_at INTEGER;
   COMMIT;`,

  // v18: where a Microsoft Graph mailbox's watch resumes, per account and folder (the
  // `DeltaCursor` of `providers/oauth-graph.ts`): the next Graph link and the newest
  // `receivedDateTime` seen. In memory it is lost on every restart, and the watch begins again
  // at "now", past everything that arrived while the process was down. It goes with its
  // account: deleting the account row deletes its cursors. One transaction, as v17, and
  // `IF NOT EXISTS`, as v15: a table already there does not leave the file unopenable. Its
  // shape is then not checked; this migration is the only thing that creates the table.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (18);
   CREATE TABLE IF NOT EXISTS mail_delta_cursors (
     account_id TEXT NOT NULL,
     folder TEXT NOT NULL,
     link TEXT NOT NULL,
     since TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (account_id, folder),
     FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
   );
   COMMIT;`,

  // v19: whether a stored thread message is an automatic reply (an out-of-office note): 1 yes,
  // 0 checked and no, NULL not checked. The watcher hook sets it for a follow-up in a thread the
  // inbox holds; "Reply in chat" answers the newest inbound follow-up, and only one marked 0. Rows
  // from before carry NULL and are never taken, so nothing is backfilled: such an item keeps
  // answering its first mail, as before. One transaction, as v17.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (19);
   ALTER TABLE inbox_thread_messages ADD COLUMN auto_reply INTEGER;
   COMMIT;`,

  // v20: mails the inbox deferred (`InboundMailDeferred`), per account, as the watcher holds them
  // for its next poll (`watch.ts`). In memory they were lost on a restart, and Gmail and Graph do
  // not list a mail again. Keyed by Message-ID, the dedup key; the envelope as JSON. A row goes
  // once its mail is marked seen, and with its account (ON DELETE CASCADE). One transaction and
  // `IF NOT EXISTS`, as v18.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (20);
   CREATE TABLE IF NOT EXISTS mail_deferred (
     account_id TEXT NOT NULL,
     message_id TEXT NOT NULL,
     envelope TEXT NOT NULL,
     held_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (account_id, message_id),
     FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
   );
   COMMIT;`,

  // v21: rules the owner confirms, named, and the rule that filed an item. `name` is what a rule
  // is called and the topic an item was filed under; `confirmed_at` is set when the owner confirms
  // a rule, and the loader reads only confirmed rules; `run_id` names the run that proposed a
  // rule. Every rule that exists today was made by the owner through the owner-only route, so it
  // is confirmed as of its creation. `matched_rule_id` names the rule that filed an item;
  // deleting the rule clears it. One transaction, as v17.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (21);
   ALTER TABLE inbox_rules ADD COLUMN name TEXT;
   ALTER TABLE inbox_rules ADD COLUMN confirmed_at INTEGER;
   ALTER TABLE inbox_rules ADD COLUMN run_id TEXT;
   UPDATE inbox_rules SET confirmed_at = created_at;
   ALTER TABLE inbox_items ADD COLUMN matched_rule_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_inbox_items_matched_rule ON inbox_items(tenant_id, matched_rule_id);
   COMMIT;`,

  // v22: whether every recipient of a sent mail was one the owner had named before it went out
  // (`SentMailLogInput.originOwnerKnown`). Only such a send makes its recipients count as known
  // later (`isOwnerKnownRecipient`). Every older row is 0: nothing recorded it before, and a
  // send approved on a card is 0 too, since an approval is not the owner naming the address.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (22);
   ALTER TABLE mail_sent_log ADD COLUMN origin_owner_known INTEGER NOT NULL DEFAULT 0;
   COMMIT;`,

  // v23: the recipients of the sends flagged in v22, one normalized address per row, so the
  // check before a send (`isOwnerKnownRecipient`) is one indexed probe instead of a scan of the
  // whole log. Written with the log row by `recordSentMail`, only for a flagged send. No
  // backfill: nothing set the flag before this version was written, and an address missing
  // here only reads as not known.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (23);
   ${OWNER_KNOWN_DDL}
   COMMIT;`,

  // v24: the rule that named an item but was not applied: its id, its name as it was then, and
  // why (one of the reasons the CHECK below lists). Written with the item, as the bucket is, and
  // never by a later write: an item is classified once. Deleting the rule clears the id and keeps
  // name and reason. Rows from before carry NULL, which reads as "no rule withheld"; nothing is
  // backfilled, as no released version withheld a rule. One transaction, as v17.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (24);
   ALTER TABLE inbox_items ADD COLUMN rule_withheld_id TEXT;
   ALTER TABLE inbox_items ADD COLUMN rule_withheld_name TEXT;
   ALTER TABLE inbox_items ADD COLUMN rule_withheld_reason TEXT
     CHECK (rule_withheld_reason IS NULL OR rule_withheld_reason IN
       ('rule_withheld_sensitive', 'rule_withheld_classifier', 'rule_withheld_unchecked', 'forwarded_by_person'));
   COMMIT;`,

  // v25: which prefilter rule an inbox item's mail met (`automated_sender`,
  // `bounce`, `newsletter_domain`, `bulk_subdomain`), NULL when none did. The watcher no
  // longer drops mail on these rules, so an automated sender's mail now costs a
  // classifier call; this column lets that spend be counted per rule. Not shown
  // to the user. One transaction, as v17. A build of this change once ran from a branch
  // image that added the column as v23, so the column is added only when it is missing:
  // such a database then opens, and its values stay. That database reads 23 and so never
  // ran main's v23; its table and index are created here, from the same text.
  (db) => {
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO schema_version (version) VALUES (25)').run();
      const columns = db.prepare<[], { name: string }>('PRAGMA table_info(inbox_items)').all();
      if (!columns.some((c) => c.name === 'prefilter_rule')) {
        db.exec('ALTER TABLE inbox_items ADD COLUMN prefilter_rule TEXT');
      }
      db.exec(OWNER_KNOWN_DDL);
    })();
  },

  // v26: what a withheld rule matched (`from`, `list_id`, `matches_description`), so an item names
  // a fixed rule withheld because its sender was not confirmed apart from a description rule the
  // classifier overruled: the two are shown differently. NULL on rows from before, which only a
  // description rule withheld as `rule_withheld_classifier` or `_unchecked`. No CHECK: the kinds
  // are read against the type's list, and an unknown one reads as NULL. Added only when missing,
  // as v25, so the step can run twice.
  (db) => {
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO schema_version (version) VALUES (26)').run();
      const columns = db.prepare<[], { name: string }>('PRAGMA table_info(inbox_items)').all();
      if (!columns.some((c) => c.name === 'rule_withheld_matcher')) {
        db.exec('ALTER TABLE inbox_items ADD COLUMN rule_withheld_matcher TEXT');
      }
    })();
  },

  // v27: the recipients of a removed mailbox's sends. `deleteAccount` now removes them with the
  // mailbox; before, they stayed after the cascade had taken the log rows they belong to, and went
  // on into the data export. No path keeps such a row on purpose (the check before a send joins
  // the log row, and the file is backed up whole), so every row whose log row is gone goes here.
  // Runs again without change: a second pass finds none.
  `BEGIN;
   INSERT OR IGNORE INTO schema_version (version) VALUES (27);
   DELETE FROM mail_sent_owner_known
     WHERE NOT EXISTS (SELECT 1 FROM mail_sent_log l WHERE l.id = mail_sent_owner_known.sent_id);
   COMMIT;`,
];

export interface MailStateDbOptions {
  /** Override the on-disk path. Tests pass ':memory:' for an isolated DB. */
  path?: string | undefined;
}

export interface DedupPartition {
  /** Envelopes that the dedup table has not seen before. */
  fresh: ReadonlyArray<MailEnvelope>;
  /** Envelopes already recorded — should be skipped. */
  alreadySeen: ReadonlyArray<MailEnvelope>;
}

interface VersionRow { v: number }
interface CountRow { c: number }
interface ExistsRow { c: number }

interface AccountRow {
  id: string;
  display_name: string;
  address: string;
  preset: string;
  imap_host: string;
  imap_port: number;
  imap_secure: number;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: number;
  type: string;
  persona_prompt: string | null;
  auth_type: string;
  oauth_provider_key: string | null;
  is_default: number;
  created_at: string;
  updated_at: string;
}

// ── Follow-up types and row shape ──────────────────────────────────────────

export type MailFollowupType = 'awaiting_reply' | 'user_deliverable' | 'custom';
export type MailFollowupSource = 'user' | 'agent' | 'autoresp_detect';
export type MailFollowupStatus = 'pending' | 'resolved' | 'cancelled' | 'reminded';
export type MailFollowupResolver = 'reply_received' | 'user_cancelled' | 'timeout';

export interface MailFollowup {
  id: string;
  accountId: string;
  sentMessageId: string;
  threadKey: string;
  recipient: string;
  type: MailFollowupType;
  reason: string;
  reminderAt: Date;
  expectedBy: Date | undefined;
  source: MailFollowupSource;
  status: MailFollowupStatus;
  resolvedAt: Date | undefined;
  resolvedBy: MailFollowupResolver | undefined;
  createdAt: Date;
  updatedAt: Date;
}

export interface MailFollowupInput {
  accountId: string;
  sentMessageId: string;
  threadKey: string;
  recipient: string;
  type: MailFollowupType;
  reason: string;
  reminderAt: Date;
  expectedBy?: Date | undefined;
  source?: MailFollowupSource | undefined;
}

// ── mail_scheduled types (Send Later, v14) ──────────────────────────────

export interface ScheduledSendInput {
  tenantId?: string | undefined;
  accountId: string;
  to: ReadonlyArray<MailAddress>;
  cc?: ReadonlyArray<MailAddress> | undefined;
  bcc?: ReadonlyArray<MailAddress> | undefined;
  subject: string;
  bodyMd: string;
  /** RFC 5322 in-reply-to for thread-replies. Null on compose-fresh. */
  inReplyTo?: string | undefined;
  /** Inbox item the user clicked Send-Later from. Null on compose-fresh. */
  replyInboxItemId?: string | undefined;
  /** When the poller should fire the send. Must be in the future. */
  scheduledAt: Date;
}

export interface ScheduledSend {
  id: string;
  tenantId: string;
  accountId: string;
  to: ReadonlyArray<MailAddress>;
  cc: ReadonlyArray<MailAddress>;
  bcc: ReadonlyArray<MailAddress>;
  subject: string;
  bodyMd: string;
  inReplyTo: string | undefined;
  replyInboxItemId: string | undefined;
  scheduledAt: Date;
  createdAt: Date;
  sentAt: Date | undefined;
  failedAt: Date | undefined;
  failReason: string | undefined;
  attempts: number;
}

interface ScheduledSendRow {
  id: string;
  tenant_id: string;
  account_id: string;
  to_json: string;
  cc_json: string | null;
  bcc_json: string | null;
  subject: string;
  body_md: string;
  in_reply_to: string | null;
  reply_inbox_item_id: string | null;
  scheduled_at: number;
  created_at: number;
  sent_at: number | null;
  failed_at: number | null;
  fail_reason: string | null;
  attempts: number;
}

function rowToScheduledSend(row: ScheduledSendRow): ScheduledSend {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    to: JSON.parse(row.to_json) as MailAddress[],
    cc: row.cc_json ? (JSON.parse(row.cc_json) as MailAddress[]) : [],
    bcc: row.bcc_json ? (JSON.parse(row.bcc_json) as MailAddress[]) : [],
    subject: row.subject,
    bodyMd: row.body_md,
    inReplyTo: row.in_reply_to ?? undefined,
    replyInboxItemId: row.reply_inbox_item_id ?? undefined,
    scheduledAt: new Date(row.scheduled_at),
    createdAt: new Date(row.created_at),
    sentAt: row.sent_at !== null ? new Date(row.sent_at) : undefined,
    failedAt: row.failed_at !== null ? new Date(row.failed_at) : undefined,
    failReason: row.fail_reason ?? undefined,
    attempts: row.attempts,
  };
}

// ── mail_sent_log types (outbound history, v11.2) ───────────────────────

export interface SentMailLogInput {
  tenantId?: string | undefined;
  accountId: string;
  messageId: string;
  inReplyTo?: string | undefined;
  to: ReadonlyArray<MailAddress>;
  cc?: ReadonlyArray<MailAddress> | undefined;
  bcc?: ReadonlyArray<MailAddress> | undefined;
  subject: string;
  bodyChars: number;
  sentAt?: Date | undefined;
  followupId?: string | undefined;
  /** Every recipient was one the owner had named before the send (v22). Absent: false. */
  originOwnerKnown?: boolean | undefined;
}

export interface SentMailLogEntry {
  id: string;
  tenantId: string;
  accountId: string;
  messageId: string;
  inReplyTo: string | undefined;
  to: ReadonlyArray<MailAddress>;
  cc: ReadonlyArray<MailAddress>;
  bcc: ReadonlyArray<MailAddress>;
  subject: string;
  bodyChars: number;
  sentAt: Date;
  followupId: string | undefined;
}

interface SentMailLogRow {
  id: string;
  tenant_id: string;
  account_id: string;
  message_id: string;
  in_reply_to: string | null;
  to_json: string;
  cc_json: string | null;
  bcc_json: string | null;
  subject: string;
  body_chars: number;
  sent_at: number;
  reply_received_at: number | null;
  followup_id: string | null;
}

function rowToSentMailLog(row: SentMailLogRow): SentMailLogEntry {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to ?? undefined,
    to: JSON.parse(row.to_json) as MailAddress[],
    cc: row.cc_json ? (JSON.parse(row.cc_json) as MailAddress[]) : [],
    bcc: row.bcc_json ? (JSON.parse(row.bcc_json) as MailAddress[]) : [],
    subject: row.subject,
    bodyChars: row.body_chars,
    sentAt: new Date(row.sent_at),
    followupId: row.followup_id ?? undefined,
  };
}

interface FollowupRow {
  id: string;
  account_id: string;
  sent_message_id: string;
  thread_key: string;
  recipient: string;
  type: string;
  reason: string;
  reminder_at: string;
  expected_by: string | null;
  source: string;
  status: string;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
  updated_at: string;
}

function rowToFollowup(row: FollowupRow): MailFollowup {
  return {
    id: row.id,
    accountId: row.account_id,
    sentMessageId: row.sent_message_id,
    threadKey: row.thread_key,
    recipient: row.recipient,
    type: row.type as MailFollowupType,
    reason: row.reason,
    reminderAt: new Date(row.reminder_at),
    expectedBy: row.expected_by ? new Date(row.expected_by) : undefined,
    source: row.source as MailFollowupSource,
    status: row.status as MailFollowupStatus,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at) : undefined,
    resolvedBy: row.resolved_by as MailFollowupResolver | undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function rowToAccount(row: AccountRow): MailAccountConfig {
  const type: MailAccountType = isValidAccountType(row.type) ? row.type : 'personal';
  // Older rows (pre-v5) backfill to 'imap' via the migration default; guard
  // against any unexpected value just in case a hand-edited DB exists.
  const authType: MailAuthType = isValidAuthType(row.auth_type) ? row.auth_type : 'imap';
  return {
    id: row.id,
    displayName: row.display_name,
    address: row.address,
    preset: row.preset as MailPresetSlug,
    imap: { host: row.imap_host, port: row.imap_port, secure: row.imap_secure === 1 },
    smtp: { host: row.smtp_host, port: row.smtp_port, secure: row.smtp_secure === 1 },
    authType,
    oauthProviderKey: row.oauth_provider_key ?? undefined,
    type,
    personaPrompt: row.persona_prompt ?? undefined,
    isDefault: row.is_default === 1,
  };
}

/** Multi-statement runner — bracket access avoids a noisy lint false-positive. */
function runMultiStatement(db: Database.Database, sql: string): void {
  try {
    db['exec'](sql);
  } catch (err) {
    // A migration that opens its own transaction and fails inside it leaves that transaction
    // open — better-sqlite3 does not roll back for us — holding the write lock on a connection
    // the constructor is about to abandon.
    if (db.inTransaction) db['exec']('ROLLBACK');
    throw err;
  }
}

/**
 * SQLite-backed dedup store for processed mail messages. Per-account scope.
 */
export class MailStateDb {
  private readonly db: Database.Database;

  constructor(options?: MailStateDbOptions) {
    const path = options?.path ?? defaultDbPath();
    if (path !== ':memory:') {
      const dir = join(path, '..');
      ensureDirSync(dir);
    }
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    // ON DELETE CASCADE chains added in v7 (inbox_*) require this. Older
    // tables (mail_accounts, mail_followups) declare no FK constraints, so
    // enabling the pragma is a no-op for them.
    this.db.pragma('foreign_keys = ON');
    zeroDeletedContent(this.db);
    this._migrate();
  }

  /**
   * GDPR Art. 17: delete every row in mail-state.db (accounts, inbox items and bodies,
   * drafts, the sent log, follow-ups, …), keeping only `schema_version` so the file is
   * not re-migrated. Tables come from `sqlite_master`, so a table added later is wiped
   * without anyone remembering this method; `defer_foreign_keys` makes the order of the
   * deletes irrelevant to the CASCADE chains.
   */
  deleteAllData(): void {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name <> 'schema_version' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    this.db.transaction(() => {
      this.db.pragma('defer_foreign_keys = ON');
      for (const { name } of tables) this.db.prepare(`DELETE FROM "${name}"`).run();
    })();
  }

  /** Drop the free pages and empty the WAL; see `scrubFreedPages` in `sqlite-constants.ts`. */
  scrubFreedPages(): void {
    scrubFreedPages(this.db);
  }

  /** True if (accountId, messageId) is already in the table. */
  hasSeen(accountId: string, messageId: string): boolean {
    if (!messageId) return false;
    const row = this.db
      .prepare<[string, string], ExistsRow>(
        'SELECT 1 as c FROM processed_mail_messages WHERE account_id = ? AND message_id = ? LIMIT 1',
      )
      .get(accountId, messageId);
    return row !== undefined;
  }

  /**
   * Mark a single envelope as processed. Updates last_seen_at on conflict —
   * first_seen_at is preserved so we can reason about original arrival time.
   */
  markSeen(accountId: string, env: MailEnvelope): void {
    if (!env.messageId) return; // nothing to dedup on
    this.db
      .prepare(
        `INSERT INTO processed_mail_messages (account_id, message_id, uid, folder, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
         ON CONFLICT(account_id, message_id) DO UPDATE SET
           last_seen_at = datetime('now'),
           uid = excluded.uid,
           folder = excluded.folder`,
      )
      .run(accountId, env.messageId, env.uid, env.folder);
  }

  /**
   * Partition a list of envelopes into fresh + alreadySeen.
   * Envelopes without a Message-ID are always treated as fresh — the caller
   * decides whether to mark them seen (which will be a no-op).
   */
  partition(accountId: string, envelopes: ReadonlyArray<MailEnvelope>): DedupPartition {
    if (envelopes.length === 0) return { fresh: [], alreadySeen: [] };

    const fresh: MailEnvelope[] = [];
    const alreadySeen: MailEnvelope[] = [];
    const stmt = this.db.prepare<[string, string], ExistsRow>(
      'SELECT 1 as c FROM processed_mail_messages WHERE account_id = ? AND message_id = ? LIMIT 1',
    );

    for (const env of envelopes) {
      if (!env.messageId) {
        fresh.push(env);
        continue;
      }
      const seen = stmt.get(accountId, env.messageId);
      if (seen) {
        alreadySeen.push(env);
      } else {
        fresh.push(env);
      }
    }

    return { fresh, alreadySeen };
  }

  /**
   * Mark a batch of envelopes as processed in a single transaction. Returns
   * the number of rows actually inserted (excluding skipped no-message-id).
   */
  markSeenBatch(accountId: string, envelopes: ReadonlyArray<MailEnvelope>): number {
    if (envelopes.length === 0) return 0;
    const stmt = this.db.prepare(
      `INSERT INTO processed_mail_messages (account_id, message_id, uid, folder, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(account_id, message_id) DO UPDATE SET
         last_seen_at = datetime('now'),
         uid = excluded.uid,
         folder = excluded.folder`,
    );
    let count = 0;
    const txn = this.db.transaction((items: ReadonlyArray<MailEnvelope>) => {
      for (const env of items) {
        if (!env.messageId) continue;
        stmt.run(accountId, env.messageId, env.uid, env.folder);
        count++;
      }
    });
    txn(envelopes);
    return count;
  }

  /**
   * Drop entries older than `days` days. Returns the number of rows deleted.
   * Safety net for long-running instances that would otherwise grow forever.
   */
  pruneOlderThan(days: number): number {
    if (days <= 0) return 0;
    const result = this.db
      .prepare(`DELETE FROM processed_mail_messages WHERE first_seen_at < datetime('now', ?)`)
      .run(`-${String(days)} days`);
    return result.changes;
  }

  /** Number of dedup rows for an account. Useful for tests and admin UI. */
  countForAccount(accountId: string): number {
    const row = this.db
      .prepare<[string], CountRow>('SELECT COUNT(*) as c FROM processed_mail_messages WHERE account_id = ?')
      .get(accountId);
    return row?.c ?? 0;
  }

  /** Drop all dedup rows for an account — used when an account is deleted. */
  forgetAccount(accountId: string): number {
    const result = this.db
      .prepare('DELETE FROM processed_mail_messages WHERE account_id = ?')
      .run(accountId);
    return result.changes;
  }

  // ── Account configuration (no secrets) ──────────────────────────────────

  /** List all configured mail accounts. */
  listAccounts(): ReadonlyArray<MailAccountConfig> {
    const rows = this.db
      .prepare<[], AccountRow>('SELECT * FROM mail_accounts ORDER BY created_at ASC')
      .all();
    return rows.map(rowToAccount);
  }

  /** Look up one account by id, or null. */
  getAccount(id: string): MailAccountConfig | null {
    const row = this.db
      .prepare<[string], AccountRow>('SELECT * FROM mail_accounts WHERE id = ?')
      .get(id);
    return row ? rowToAccount(row) : null;
  }

  /**
   * Insert or update a mail account. Idempotent on the id. Reserved
   * channel prefixes (currently empty — see RESERVED_ACCOUNT_PREFIXES)
   * are rejected — those namespaces belong to inbox_items polymorphic
   * account_id values introduced in migration v9 and must not collide
   * with real mail
   * account ids.
   * Returns the persisted shape.
   */
  upsertAccount(account: MailAccountConfig): void {
    if (RESERVED_ACCOUNT_PREFIXES.some((p) => account.id.startsWith(p))) {
      throw new Error(
        `mail_accounts.id '${account.id}' uses a reserved channel prefix; `
        + `those are reserved for inbox_items polymorphic account ids.`,
      );
    }
    // An update keeps the row, so its ON DELETE CASCADE does not run. Mails kept for the account
    // (`mail_deferred`) belong to the mailbox it named: when the id now names another one, they go.
    this.db
      .prepare(
        `DELETE FROM mail_deferred WHERE account_id = ? AND EXISTS (SELECT 1 FROM mail_accounts WHERE id = ?
           AND (lower(address) <> lower(?) OR imap_host <> ? OR imap_port <> ? OR auth_type <> ?))`,
      )
      .run(account.id, account.id, account.address, account.imap.host, account.imap.port, account.authType);
    this.db
      .prepare(
        `INSERT INTO mail_accounts (id, display_name, address, preset, imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, type, persona_prompt, auth_type, oauth_provider_key, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           display_name = excluded.display_name,
           address = excluded.address,
           preset = excluded.preset,
           imap_host = excluded.imap_host,
           imap_port = excluded.imap_port,
           imap_secure = excluded.imap_secure,
           smtp_host = excluded.smtp_host,
           smtp_port = excluded.smtp_port,
           smtp_secure = excluded.smtp_secure,
           type = excluded.type,
           persona_prompt = excluded.persona_prompt,
           auth_type = excluded.auth_type,
           oauth_provider_key = excluded.oauth_provider_key,
           updated_at = datetime('now')`,
      )
      .run(
        account.id,
        account.displayName,
        account.address,
        account.preset,
        account.imap.host,
        account.imap.port,
        account.imap.secure ? 1 : 0,
        account.smtp.host,
        account.smtp.port,
        account.smtp.secure ? 1 : 0,
        account.type,
        account.personaPrompt ?? null,
        account.authType,
        account.oauthProviderKey ?? null,
        account.isDefault ? 1 : 0,
      );
  }

  /**
   * Mark `id` as the only default account in a single transaction. Pass null
   * to clear the default entirely (e.g. when the last account is removed).
   * Returns true when the row exists and was set; false otherwise.
   *
   * Existence is checked BEFORE clearing the previous default so a typo on
   * `setDefaultAccount('missing')` no longer wipes out the user's current
   * choice. Either the targeted row exists and we promote it, or nothing
   * changes.
   */
  setDefaultAccount(id: string | null): boolean {
    const txn = this.db.transaction((targetId: string | null) => {
      if (targetId !== null) {
        const exists = this.db.prepare('SELECT 1 FROM mail_accounts WHERE id = ?').get(targetId);
        if (!exists) return false;
      }
      this.db.prepare('UPDATE mail_accounts SET is_default = 0').run();
      if (targetId === null) return true;
      this.db.prepare('UPDATE mail_accounts SET is_default = 1 WHERE id = ?').run(targetId);
      return true;
    });
    return txn(id);
  }

  /** Return the id of the currently-default account, or null if none. */
  defaultAccountId(): string | null {
    const row = this.db
      .prepare<[], { id: string }>('SELECT id FROM mail_accounts WHERE is_default = 1 LIMIT 1')
      .get();
    return row?.id ?? null;
  }

  /**
   * Remove an account row plus its dependent inbox rows. The v9 migration
   * dropped the FK from inbox_items / inbox_rules onto mail_accounts to
   * accommodate non-mail pseudo-account channels; cascade is now an
   * application invariant we enforce here. Dedup state (processed_mail_messages,
   * mail_followups) is left intact — caller decides whether to forget it.
   * Rows that still carry an FK onto mail_accounts go through its ON DELETE
   * CASCADE, the Graph delta cursors (`mail_delta_cursors`) among them. The
   * recipients of its owner-known sends (`mail_sent_owner_known`) have no FK
   * and are removed here.
   */
  deleteAccount(id: string): boolean {
    const txn = this.db.transaction(() => {
      // Delete inbox-side dependents first so the FK chain
      // (inbox_audit_log + inbox_drafts -> inbox_items, both still
      // ON DELETE CASCADE) cleans up audits and drafts automatically.
      this.db.prepare('DELETE FROM inbox_items WHERE account_id = ?').run(id);
      this.db.prepare('DELETE FROM inbox_rules WHERE account_id = ?').run(id);
      // The recipients of this mailbox's sends hang off its log rows by id only, with no key the
      // cascade follows: removed here, while those log rows still name the mailbox.
      this.db.prepare(
        'DELETE FROM mail_sent_owner_known WHERE sent_id IN (SELECT id FROM mail_sent_log WHERE account_id = ?)',
      ).run(id);
      const result = this.db.prepare('DELETE FROM mail_accounts WHERE id = ?').run(id) as { changes: number };
      return result.changes > 0;
    });
    return txn();
  }

  // ── Delta cursors (Microsoft Graph watch, v18) ──────────────────────────

  getDeltaCursor(accountId: string, folder: string): DeltaCursor | null {
    const row = this.db
      .prepare<[string, string], { link: string; since: string }>('SELECT link, since FROM mail_delta_cursors WHERE account_id = ? AND folder = ?')
      .get(accountId, folder);
    return row ? { link: row.link, since: row.since } : null;
  }

  /** Throws when no account row has this id: a cursor belongs to an account. */
  setDeltaCursor(accountId: string, folder: string, cursor: DeltaCursor): void {
    this.db
      .prepare(
        `INSERT INTO mail_delta_cursors (account_id, folder, link, since, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT (account_id, folder) DO UPDATE SET link = excluded.link, since = excluded.since, updated_at = excluded.updated_at`,
      )
      .run(accountId, folder, cursor.link, cursor.since);
  }

  clearDeltaCursor(accountId: string, folder: string): void {
    this.db.prepare('DELETE FROM mail_delta_cursors WHERE account_id = ? AND folder = ?').run(accountId, folder);
  }

  // ── Deferred mails (the watcher's held mails, v20) ──────────────────────

  /**
   * Keep deferred mails across a restart, in order, up to `max` per account; beyond it the
   * newest are not kept. A mail without a Message-ID is not kept (no key to release it by), nor
   * one already kept, nor one of an account that has no row (removed, or never stored).
   * Returns how many mails with a Message-ID of an existing account are not kept (the cap).
   */
  holdDeferredMail(accountId: string, envelopes: ReadonlyArray<MailEnvelope>, max: number): number {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO mail_deferred (account_id, message_id, envelope)
       SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM mail_accounts WHERE id = ?)
         AND (SELECT COUNT(*) FROM mail_deferred WHERE account_id = ?) < ?`,
    );
    const isKept = this.db.prepare<[string, string], ExistsRow>('SELECT 1 as c FROM mail_deferred WHERE account_id = ? AND message_id = ?');
    return this.db.transaction(() => {
      let notKept = 0;
      for (const env of envelopes) {
        if (!env.messageId) continue;
        stmt.run(accountId, env.messageId, JSON.stringify(env), accountId, accountId, max);
        if (isKept.get(accountId, env.messageId) === undefined) notKept++;
      }
      return this.getAccount(accountId) === null ? 0 : notKept;
    })();
  }

  /**
   * The account's kept deferred mails, oldest first. An IMAP uid holds across a restart and
   * stays. Any other comes back as uid 0: a uid of Gmail or Graph names a message only within
   * the process that listed it (`uidToGmailId`), and in a new one the same number can name
   * another message. No provider gives out 0, so a read by it fails instead of reading the wrong
   * message (on Graph that leaves a kept follow-up's auto-reply question unknown, and the hook
   * reopens), and `getUidByMessageId` reads 0 as no uid. A row that does not parse is deleted.
   */
  deferredMail(accountId: string): MailEnvelope[] {
    const rows = this.db
      .prepare<[string], { message_id: string; envelope: string }>('SELECT message_id, envelope FROM mail_deferred WHERE account_id = ? ORDER BY rowid')
      .all(accountId);
    const stableUid = this.getAccount(accountId)?.authType === 'imap';
    const out: MailEnvelope[] = [];
    const drop = this.db.prepare('DELETE FROM mail_deferred WHERE account_id = ? AND message_id = ?');
    for (const row of rows) {
      try {
        const env = JSON.parse(row.envelope) as Omit<MailEnvelope, 'date' | 'arrivedAt'> & { date: string; arrivedAt?: string | undefined };
        const { arrivedAt, ...rest } = env;
        const arrived = typeof arrivedAt === 'string' ? new Date(arrivedAt) : undefined;
        out.push({
          ...rest,
          uid: stableUid ? env.uid : 0,
          date: new Date(env.date),
          // Kept as text; one that no longer reads as a date leaves the mail without an arrival.
          ...(arrived !== undefined && Number.isFinite(arrived.getTime()) ? { arrivedAt: arrived } : {}),
        });
      } catch {
        drop.run(accountId, row.message_id);
      }
    }
    return out;
  }

  /** Forget the kept deferred mails among `envelopes`: they were handled or are known. */
  releaseDeferredMail(accountId: string, envelopes: ReadonlyArray<MailEnvelope>): void {
    const stmt = this.db.prepare('DELETE FROM mail_deferred WHERE account_id = ? AND message_id = ?');
    this.db.transaction(() => {
      for (const env of envelopes) if (env.messageId) stmt.run(accountId, env.messageId);
    })();
  }

  // ── Follow-ups ──────────────────────────────────────────────────────────

  /**
   * Record a new follow-up reminder. Returns the assigned id.
   * The caller (tool or agent) supplies all fields; nothing is inferred.
   */
  recordFollowup(input: MailFollowupInput): string {
    const id = `fu_${String(Date.now())}_${Math.random().toString(36).slice(2, 10)}`;
    this.db
      .prepare(
        `INSERT INTO mail_followups (id, account_id, sent_message_id, thread_key, recipient, type, reason, reminder_at, expected_by, source, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'), datetime('now'))`,
      )
      .run(
        id,
        input.accountId,
        input.sentMessageId,
        input.threadKey,
        input.recipient,
        input.type,
        input.reason,
        input.reminderAt.toISOString(),
        input.expectedBy ? input.expectedBy.toISOString() : null,
        input.source ?? 'user',
      );
    return id;
  }

  /**
   * Mark all pending follow-ups for (accountId, threadKey) as resolved when
   * a reply arrives from one of the original recipients. Returns the list of
   * resolved follow-ups so the caller can fire hooks.
   */
  resolveFollowupsByReply(accountId: string, threadKey: string, replyFrom: string): ReadonlyArray<MailFollowup> {
    const pending = this.db
      .prepare<[string, string], FollowupRow>(
        `SELECT * FROM mail_followups
         WHERE account_id = ? AND thread_key = ? AND status IN ('pending', 'reminded')`,
      )
      .all(accountId, threadKey);

    const resolved: MailFollowup[] = [];
    const replyLc = replyFrom.toLowerCase();
    for (const row of pending) {
      // Only resolve if the reply came from someone we were waiting on
      if (row.recipient.toLowerCase() !== replyLc) continue;
      this.db
        .prepare(
          `UPDATE mail_followups SET status = 'resolved', resolved_at = datetime('now'), resolved_by = 'reply_received', updated_at = datetime('now') WHERE id = ?`,
        )
        .run(row.id);
      resolved.push(rowToFollowup({ ...row, status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: 'reply_received' }));
    }
    return resolved;
  }

  /**
   * List follow-ups whose reminder is due (reminder_at <= asOf) and status
   * is still 'pending' (not yet reminded). Used by the watcher's tick loop.
   */
  dueFollowups(asOf: Date): ReadonlyArray<MailFollowup> {
    const rows = this.db
      .prepare<[string], FollowupRow>(
        `SELECT * FROM mail_followups
         WHERE status = 'pending' AND reminder_at <= ?
         ORDER BY reminder_at ASC`,
      )
      .all(asOf.toISOString());
    return rows.map(rowToFollowup);
  }

  /** Transition a pending follow-up to 'reminded' so the reminder fires only once. */
  markFollowupReminded(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE mail_followups SET status = 'reminded', updated_at = datetime('now') WHERE id = ? AND status = 'pending'`,
      )
      .run(id);
    return result.changes > 0;
  }

  /** Cancel a follow-up (user says "I don't care anymore"). */
  cancelFollowup(id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE mail_followups SET status = 'cancelled', resolved_by = 'user_cancelled', resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status IN ('pending', 'reminded')`,
      )
      .run(id);
    return result.changes > 0;
  }

  /** Count pending follow-ups for an account. */
  countPendingFollowups(accountId: string): number {
    const row = this.db
      .prepare<[string], CountRow>(
        `SELECT COUNT(*) as c FROM mail_followups WHERE account_id = ? AND status = 'pending'`,
      )
      .get(accountId);
    return row?.c ?? 0;
  }

  /** List all follow-ups for an account (any status). */
  listFollowups(accountId: string): ReadonlyArray<MailFollowup> {
    const rows = this.db
      .prepare<[string], FollowupRow>(
        `SELECT * FROM mail_followups WHERE account_id = ? ORDER BY created_at DESC`,
      )
      .all(accountId);
    return rows.map(rowToFollowup);
  }

  // ── mail_sent_log (outbound source-of-truth, v11.2) ──────────────────

  /**
   * Persist an outbound send for context-sidebar + follow-up watching.
   * Schema lives in v11.2 but writes only land here in Phase 4a; older
   * sends are absent from the table. Callers swallow throws — this is
   * observational data, not load-bearing on the send itself.
   */
  recordSentMail(input: SentMailLogInput): string {
    const id = randomUUID().slice(0, 12);
    // The log row and its owner-known recipients in one transaction: a recipient is never
    // counted for a send the log does not hold.
    this.db.transaction(() => {
      this.db
        .prepare<[
          string, string, string, string, string | null,
          string, string | null, string | null,
          string, number, number, string | null, number,
        ], unknown>(
          `INSERT INTO mail_sent_log (
             id, tenant_id, account_id, message_id, in_reply_to,
             to_json, cc_json, bcc_json,
             subject, body_chars, sent_at, followup_id, origin_owner_known
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.tenantId ?? 'default',
          input.accountId,
          input.messageId,
          input.inReplyTo ?? null,
          JSON.stringify(input.to),
          input.cc && input.cc.length > 0 ? JSON.stringify(input.cc) : null,
          input.bcc && input.bcc.length > 0 ? JSON.stringify(input.bcc) : null,
          input.subject,
          input.bodyChars,
          (input.sentAt ?? new Date()).getTime(),
          input.followupId ?? null,
          input.originOwnerKnown === true ? 1 : 0,
        );
      if (input.originOwnerKnown === true) {
        const tenantId = input.tenantId ?? 'default';
        const insert = this.db.prepare<[string, string, string], unknown>(
          'INSERT OR IGNORE INTO mail_sent_owner_known (sent_id, tenant_id, address) VALUES (?, ?, ?)',
        );
        for (const entry of [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]) {
          const address = normalizeMailTarget(entry.address)?.value;
          if (address !== undefined) insert.run(id, tenantId, address);
        }
      }
    })();
    return id;
  }

  /**
   * Whether `address` was a recipient — to, cc or bcc — of a send whose every recipient the
   * owner had named (`origin_owner_known = 1`). Addresses are compared as whole normalized
   * tokens (`normalizeMailTarget`: lower case, the domain in ASCII form), never as substrings,
   * so `x@firma.ch` does not match a send to `max@firma.ch`. An address that does not
   * normalize is never known.
   */
  isOwnerKnownRecipient(address: string, opts: { tenantId?: string | undefined } = {}): boolean {
    const wanted = normalizeMailTarget(address)?.value;
    if (wanted === undefined) return false;
    // One indexed probe on the normalized recipients of flagged sends (v23), joined to the log
    // row so a recipient whose send is gone, or no longer flagged, does not count.
    const row = this.db
      .prepare<[string, string], { hit: number }>(
        `SELECT 1 AS hit FROM mail_sent_owner_known r
         JOIN mail_sent_log l ON l.id = r.sent_id
         WHERE r.tenant_id = ? AND r.address = ? AND l.origin_owner_known = 1
         LIMIT 1`,
      )
      .get(opts.tenantId ?? 'default', wanted);
    return row !== undefined;
  }

  /**
   * Outbound history to a specific address — used by the Mail-Context-
   * Sidebar. Scans `to_json`/`cc_json` via LIKE because the table is
   * small (one row per send) and the query runs only on Reading-Pane
   * open. Address must be pre-validated by the caller (length-capped,
   * RFC-charset checked); LIKE wildcards in the needle are escaped so
   * an unsanitised `bob_smith@x.com` cannot match unrelated rows.
   */
  listOutboundForAddress(
    address: string,
    opts: { limit?: number | undefined; tenantId?: string | undefined } = {},
  ): ReadonlyArray<SentMailLogEntry> {
    const limit = Math.min(Math.max(opts.limit ?? 5, 1), 50);
    const tenantId = opts.tenantId ?? 'default';
    const escaped = address.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
    const needle = `%"address":"${escaped}"%`;
    const rows = this.db
      .prepare<[string, string, string, number], SentMailLogRow>(
        `SELECT * FROM mail_sent_log
         WHERE tenant_id = ?
           AND (LOWER(to_json) LIKE ? ESCAPE '\\' OR LOWER(IFNULL(cc_json, '')) LIKE ? ESCAPE '\\')
         ORDER BY sent_at DESC
         LIMIT ?`,
      )
      .all(tenantId, needle, needle, limit);
    return rows.map(rowToSentMailLog);
  }

  /**
   * Open follow-ups awaiting a reply from a specific recipient. Filter
   * is recipient-side because that's the data the sidebar shows —
   * follow-ups we created when sending to this address and are still
   * waiting on. The table has no `tenant_id` column today (single-
   * instance assumption); add scoping here when multi-tenant lands.
   */
  listOpenFollowupsForRecipient(
    recipient: string,
    limit: number = 5,
  ): ReadonlyArray<MailFollowup> {
    const cappedLimit = Math.min(Math.max(limit, 1), 50);
    const rows = this.db
      .prepare<[string, number], FollowupRow>(
        `SELECT * FROM mail_followups
         WHERE LOWER(recipient) = LOWER(?)
           AND status IN ('pending', 'reminded')
         ORDER BY reminder_at ASC
         LIMIT ?`,
      )
      .all(recipient, cappedLimit);
    return rows.map(rowToFollowup);
  }

  // ── mail_scheduled (Send Later, v14) ──────────────────────────────────

  /**
   * Insert a queued send. Returns the row id (UUIDv4-ish slice). Caller
   * has already validated `scheduledAt` is in the future + the payload
   * fields; this layer is pure persistence.
   */
  insertScheduledSend(input: ScheduledSendInput): string {
    const id = randomUUID().slice(0, 12);
    this.db
      .prepare<[string, string, string, string, string | null, string | null, string, string, string | null, string | null, number, number], unknown>(
        `INSERT INTO mail_scheduled (
           id, tenant_id, account_id, to_json, cc_json, bcc_json,
           subject, body_md, in_reply_to, reply_inbox_item_id,
           scheduled_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.tenantId ?? 'default',
        input.accountId,
        JSON.stringify(input.to),
        input.cc ? JSON.stringify(input.cc) : null,
        input.bcc ? JSON.stringify(input.bcc) : null,
        input.subject,
        input.bodyMd,
        input.inReplyTo ?? null,
        input.replyInboxItemId ?? null,
        input.scheduledAt.getTime(),
        Date.now(),
      );
    return id;
  }

  /**
   * Items the poller should fire — `scheduled_at <= now`, not yet sent,
   * not yet permanently failed. Capped per call so a backlog spills to
   * the next tick rather than flooding SMTP.
   */
  listDueScheduledSends(now: Date = new Date(), limit: number = 25): ReadonlyArray<ScheduledSend> {
    const rows = this.db
      .prepare<[number, number], ScheduledSendRow>(
        `SELECT * FROM mail_scheduled
         WHERE scheduled_at <= ?
           AND sent_at IS NULL
           AND failed_at IS NULL
           AND sending_at IS NULL
         ORDER BY scheduled_at ASC
         LIMIT ?`,
      )
      .all(now.getTime(), limit);
    return rows.map(rowToScheduledSend);
  }

  /**
   * Claim a due row for sending. True only for the caller whose UPDATE changed it: a row that
   * is sent, failed, or already claimed is not claimed again — not by a second tick, not by a
   * second process on the same file.
   */
  claimScheduledSend(id: string, when: Date = new Date()): boolean {
    const result = this.db
      .prepare<[number, string], unknown>(
        `UPDATE mail_scheduled SET sending_at = ?
         WHERE id = ? AND sent_at IS NULL AND failed_at IS NULL AND sending_at IS NULL`,
      )
      .run(when.getTime(), id) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Rows claimed before `olderThan` that were never marked sent or failed: the process that
   * claimed them stopped mid-send. Whether the mail went out is unknown, so they are marked
   * failed with `reason` — shown, for a human to check — and never sent again on their own.
   * Returns how many.
   */
  failStaleScheduledSends(olderThan: Date, reason: string, when: Date = new Date()): number {
    const result = this.db
      .prepare<[number, string, number], unknown>(
        `UPDATE mail_scheduled SET failed_at = ?, fail_reason = ?
         WHERE sending_at IS NOT NULL AND sending_at < ? AND sent_at IS NULL AND failed_at IS NULL`,
      )
      .run(when.getTime(), reason, olderThan.getTime()) as { changes: number };
    return result.changes;
  }

  /**
   * Mark a scheduled send as delivered. Stamps sent_at + bumps attempts. Also over a row that
   * was marked failed in the meantime: a send that outlived its claim is reported by another
   * tick as "may have been sent", and when it then succeeds, that is the truth — leaving the
   * failure would invite a re-queue, i.e. the duplicate the claim exists to prevent.
   */
  markScheduledSent(id: string, when: Date = new Date()): boolean {
    const result = this.db
      .prepare<[number, string], unknown>(
        `UPDATE mail_scheduled
         SET sent_at = ?, attempts = attempts + 1, failed_at = NULL, fail_reason = NULL, sending_at = NULL
         WHERE id = ? AND sent_at IS NULL`,
      )
      .run(when.getTime(), id) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Increment the attempt counter on a failure that sent nothing, and release the claim. The
   * poller will retry the row on the next tick. After MAX_SCHEDULED_ATTEMPTS the caller should
   * switch to `markScheduledFailed` instead.
   */
  bumpScheduledAttempt(id: string): number {
    const row = this.db
      .prepare<[string], { attempts: number }>(
        `UPDATE mail_scheduled SET attempts = attempts + 1, sending_at = NULL
         WHERE id = ? AND sent_at IS NULL AND failed_at IS NULL
         RETURNING attempts`,
      )
      .get(id);
    return row?.attempts ?? 0;
  }

  /** Mark a scheduled send permanently failed — no further retries. */
  markScheduledFailed(id: string, reason: string, when: Date = new Date()): boolean {
    const result = this.db
      .prepare<[number, string, string], unknown>(
        `UPDATE mail_scheduled
         SET failed_at = ?, fail_reason = ?
         WHERE id = ? AND sent_at IS NULL AND failed_at IS NULL`,
      )
      .run(when.getTime(), reason, id) as { changes: number };
    return result.changes > 0;
  }

  /** List queued sends for an account — used by the UI to show outbox. */
  listScheduledForAccount(accountId: string, limit: number = 50): ReadonlyArray<ScheduledSend> {
    const rows = this.db
      .prepare<[string, number], ScheduledSendRow>(
        `SELECT * FROM mail_scheduled WHERE account_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(accountId, limit);
    return rows.map(rowToScheduledSend);
  }

  /**
   * Cancel a send that is still pending — not sent, not failed, not being sent. A row being
   * sent may already be on its way, and a failed row is not pending: if its reason says the
   * mail may have gone out, the row is the only record of that, and a send that outlived its
   * claim may still complete. Cancelling either would tell the user something stopped that
   * did not.
   */
  cancelScheduledSend(id: string): boolean {
    const result = this.db
      .prepare<[string], unknown>(
        `DELETE FROM mail_scheduled WHERE id = ? AND sent_at IS NULL AND failed_at IS NULL AND sending_at IS NULL`,
      )
      .run(id) as { changes: number };
    return result.changes > 0;
  }

  close(): void {
    this.db.close();
  }

  /**
   * Underlying connection. Exposed so sibling modules in the same
   * mail-state.db (e.g. `inbox/state.ts`) can share the FK-enabled,
   * post-migration connection without re-opening the file. The MailStateDb
   * instance retains lifecycle ownership — callers must not invoke
   * `.close()` on the returned handle.
   */
  getConnection(): Database.Database {
    return this.db;
  }

  /**
   * Whether the owner removed the mailbox of the Google connection. While set, nothing attaches
   * that mailbox again by itself (not a token refresh, a reload or a restart); a new consent or a
   * disconnect clears it. One key of `inbox_settings`, so it is erased with the mail state.
   */
  googleMailboxMark(): GoogleMailboxMark {
    try {
      return readGoogleMailboxRemoved(this.db) ? 'removed' : 'kept';
    } catch {
      // A busy or unreadable database: the mark is not known. Each caller decides what that means;
      // only the attach door reads it as removed (`MailContext._googleAttachAllowed`).
      return 'unknown';
    }
  }

  setGoogleMailboxRemoved(removed: boolean): void {
    writeGoogleMailboxRemoved(this.db, removed);
  }

  private _migrate(): void {
    const current = this._getVersion();
    for (let i = current; i < MIGRATIONS.length; i++) {
      const migration = MIGRATIONS[i]!;
      if (typeof migration === 'string') runMultiStatement(this.db, migration);
      else migration(this.db);
    }
  }

  private _getVersion(): number {
    try {
      const row = this.db
        .prepare<[], VersionRow>('SELECT MAX(version) as v FROM schema_version')
        .get();
      return row?.v ?? 0;
    } catch {
      return 0;
    }
  }
}

/**
 * The persistent `DeltaCursorStore`: a watch resumes where it stopped, across restarts.
 * Nothing constructs it yet; the provider it serves is not wired (see `providers/oauth-graph.ts`).
 */
export class MailStateDeltaCursorStore implements DeltaCursorStore {
  constructor(private readonly state: MailStateDb) {}
  get(accountId: string, folder: string): DeltaCursor | null {
    return this.state.getDeltaCursor(accountId, folder);
  }
  set(accountId: string, folder: string, cursor: DeltaCursor): void {
    this.state.setDeltaCursor(accountId, folder, cursor);
  }
  clear(accountId: string, folder: string): void {
    this.state.clearDeltaCursor(accountId, folder);
  }
}
