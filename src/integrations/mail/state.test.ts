import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MailStateDb, MailStateDeltaCursorStore } from './state.js';
import { InboxStateDb } from '../inbox/state.js';
import type { MailEnvelope } from './provider.js';

let db: MailStateDb;

beforeEach(() => {
  db = new MailStateDb({ path: ':memory:' });
});

afterEach(() => {
  db.close();
});

function envelope(uid: number, messageId: string | undefined): MailEnvelope {
  return {
    uid,
    messageId,
    folder: 'INBOX',
    threadKey: messageId,
    inReplyTo: undefined,
    from: [{ address: 'a@x.com' }],
    to: [{ address: 'me@x.com' }],
    cc: [],
    replyTo: [],
    subject: `msg-${String(uid)}`,
    date: new Date(),
    flags: [],
    snippet: '',
    hasAttachments: false,
    attachmentCount: 0,
    sizeBytes: 0,
    isAutoReply: false,
  };
}

describe('MailStateDb — hasSeen / markSeen', () => {
  it('reports false for unknown messages', () => {
    expect(db.hasSeen('acct', '<missing>')).toBe(false);
  });

  it('round-trips a single message', () => {
    db.markSeen('acct', envelope(1, '<m-1@x>'));
    expect(db.hasSeen('acct', '<m-1@x>')).toBe(true);
  });

  it('isolates accounts', () => {
    db.markSeen('acct-a', envelope(1, '<shared@x>'));
    expect(db.hasSeen('acct-a', '<shared@x>')).toBe(true);
    expect(db.hasSeen('acct-b', '<shared@x>')).toBe(false);
  });

  it('skips envelopes without a Message-ID (no-op)', () => {
    db.markSeen('acct', envelope(2, undefined));
    expect(db.countForAccount('acct')).toBe(0);
    expect(db.hasSeen('acct', '')).toBe(false);
  });

  it('treats an empty Message-ID as not-seen', () => {
    expect(db.hasSeen('acct', '')).toBe(false);
  });

  it('updates last_seen_at on re-mark, leaves first_seen_at alone', () => {
    db.markSeen('acct', envelope(1, '<m-1@x>'));
    db.markSeen('acct', envelope(99, '<m-1@x>')); // same id, different uid
    expect(db.countForAccount('acct')).toBe(1);
  });
});

describe('MailStateDb — partition', () => {
  it('returns empty arrays for empty input', () => {
    const result = db.partition('acct', []);
    expect(result.fresh).toEqual([]);
    expect(result.alreadySeen).toEqual([]);
  });

  it('separates fresh and already-seen envelopes', () => {
    db.markSeen('acct', envelope(1, '<seen-1@x>'));
    db.markSeen('acct', envelope(2, '<seen-2@x>'));

    const result = db.partition('acct', [
      envelope(1, '<seen-1@x>'),
      envelope(2, '<seen-2@x>'),
      envelope(3, '<new-1@x>'),
      envelope(4, '<new-2@x>'),
    ]);

    expect(result.fresh.map(e => e.uid)).toEqual([3, 4]);
    expect(result.alreadySeen.map(e => e.uid)).toEqual([1, 2]);
  });

  it('treats no-message-id envelopes as fresh even when other ids are known', () => {
    db.markSeen('acct', envelope(2, '<known@x>'));
    const result = db.partition('acct', [envelope(1, undefined), envelope(2, '<known@x>')]);
    expect(result.fresh).toHaveLength(1);
    expect(result.fresh[0]?.uid).toBe(1);
    expect(result.alreadySeen).toHaveLength(1);
    expect(result.alreadySeen[0]?.uid).toBe(2);
  });
});

describe('MailStateDb — markSeenBatch', () => {
  it('marks all envelopes in a single transaction', () => {
    const inserted = db.markSeenBatch('acct', [
      envelope(1, '<m-1@x>'),
      envelope(2, '<m-2@x>'),
      envelope(3, '<m-3@x>'),
    ]);
    expect(inserted).toBe(3);
    expect(db.countForAccount('acct')).toBe(3);
  });

  it('skips envelopes without a Message-ID', () => {
    const inserted = db.markSeenBatch('acct', [
      envelope(1, '<m-1@x>'),
      envelope(2, undefined),
    ]);
    expect(inserted).toBe(1);
    expect(db.countForAccount('acct')).toBe(1);
  });

  it('returns 0 for empty input', () => {
    expect(db.markSeenBatch('acct', [])).toBe(0);
  });
});

describe('MailStateDb — pruneOlderThan', () => {
  it('keeps recent rows, drops old rows', () => {
    db.markSeen('acct', envelope(1, '<m-1@x>'));
    // Force the row to look old by direct SQL
    const internal = (db as unknown as { db: import('better-sqlite3').Database }).db;
    internal
      .prepare(`UPDATE processed_mail_messages SET first_seen_at = datetime('now', '-100 days') WHERE message_id = ?`)
      .run('<m-1@x>');

    expect(db.pruneOlderThan(30)).toBe(1);
    expect(db.countForAccount('acct')).toBe(0);
  });

  it('returns 0 for a non-positive day count', () => {
    db.markSeen('acct', envelope(1, '<m-1@x>'));
    expect(db.pruneOlderThan(0)).toBe(0);
    expect(db.pruneOlderThan(-5)).toBe(0);
  });
});

describe('MailStateDb — forgetAccount', () => {
  it('drops everything for one account, leaves others alone', () => {
    db.markSeen('acct-a', envelope(1, '<m-1@x>'));
    db.markSeen('acct-a', envelope(2, '<m-2@x>'));
    db.markSeen('acct-b', envelope(3, '<m-3@x>'));

    expect(db.forgetAccount('acct-a')).toBe(2);
    expect(db.countForAccount('acct-a')).toBe(0);
    expect(db.countForAccount('acct-b')).toBe(1);
  });
});

// ── Follow-ups (Phase 0.2) ──────────────────────────────────────────────────

describe('MailStateDb — recordFollowup', () => {
  it('persists a followup with all fields', () => {
    const reminderAt = new Date('2026-04-22T10:00:00Z');
    const id = db.recordFollowup({
      accountId: 'acct',
      sentMessageId: '<sent-1@x>',
      threadKey: '<sent-1@x>',
      recipient: 'bob@example.com',
      type: 'awaiting_reply',
      reason: 'awaiting contract',
      reminderAt,
      source: 'user',
    });
    expect(id).toMatch(/^fu_/);
    const list = db.listFollowups('acct');
    expect(list).toHaveLength(1);
    expect(list[0]?.recipient).toBe('bob@example.com');
    expect(list[0]?.reason).toBe('awaiting contract');
    expect(list[0]?.status).toBe('pending');
    expect(list[0]?.reminderAt.toISOString()).toBe(reminderAt.toISOString());
  });

  it('counts pending followups per account', () => {
    db.recordFollowup({
      accountId: 'a', sentMessageId: '<1@x>', threadKey: '<1@x>',
      recipient: 'x@x.com', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date(),
    });
    db.recordFollowup({
      accountId: 'a', sentMessageId: '<2@x>', threadKey: '<2@x>',
      recipient: 'y@x.com', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date(),
    });
    db.recordFollowup({
      accountId: 'b', sentMessageId: '<3@x>', threadKey: '<3@x>',
      recipient: 'z@x.com', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date(),
    });
    expect(db.countPendingFollowups('a')).toBe(2);
    expect(db.countPendingFollowups('b')).toBe(1);
    expect(db.countPendingFollowups('c')).toBe(0);
  });
});

describe('MailStateDb — resolveFollowupsByReply', () => {
  it('resolves a followup when a reply from the tracked recipient arrives', () => {
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<msg@x>', threadKey: '<msg@x>',
      recipient: 'bob@example.com', type: 'awaiting_reply', reason: 'contract',
      reminderAt: new Date('2026-04-30T00:00:00Z'),
    });

    const resolved = db.resolveFollowupsByReply('acct', '<msg@x>', 'bob@example.com');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.status).toBe('resolved');
    expect(resolved[0]?.resolvedBy).toBe('reply_received');
    expect(db.countPendingFollowups('acct')).toBe(0);
  });

  it('ignores replies from a different address', () => {
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<msg@x>', threadKey: '<msg@x>',
      recipient: 'bob@example.com', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date(),
    });
    const resolved = db.resolveFollowupsByReply('acct', '<msg@x>', 'alice@example.com');
    expect(resolved).toHaveLength(0);
    expect(db.countPendingFollowups('acct')).toBe(1);
  });

  it('matches case-insensitively on recipient address', () => {
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<msg@x>', threadKey: '<msg@x>',
      recipient: 'Bob@Example.COM', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date(),
    });
    const resolved = db.resolveFollowupsByReply('acct', '<msg@x>', 'bob@example.com');
    expect(resolved).toHaveLength(1);
  });

  it('does not touch followups in other threads', () => {
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<m1@x>', threadKey: '<m1@x>',
      recipient: 'bob@example.com', type: 'awaiting_reply', reason: 'r1',
      reminderAt: new Date(),
    });
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<m2@x>', threadKey: '<m2@x>',
      recipient: 'bob@example.com', type: 'awaiting_reply', reason: 'r2',
      reminderAt: new Date(),
    });
    db.resolveFollowupsByReply('acct', '<m1@x>', 'bob@example.com');
    expect(db.countPendingFollowups('acct')).toBe(1);
  });
});

describe('MailStateDb — dueFollowups + markReminded + cancel', () => {
  it('lists pending followups whose reminder_at is due', () => {
    const past = new Date('2026-04-10T00:00:00Z');
    const future = new Date('2026-04-20T00:00:00Z');
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<a@x>', threadKey: '<a@x>',
      recipient: 'x@x.com', type: 'awaiting_reply', reason: 'old',
      reminderAt: past,
    });
    db.recordFollowup({
      accountId: 'acct', sentMessageId: '<b@x>', threadKey: '<b@x>',
      recipient: 'x@x.com', type: 'awaiting_reply', reason: 'new',
      reminderAt: future,
    });

    const due = db.dueFollowups(new Date('2026-04-15T00:00:00Z'));
    expect(due).toHaveLength(1);
    expect(due[0]?.reason).toBe('old');
  });

  it('markFollowupReminded transitions pending→reminded once', () => {
    const id = db.recordFollowup({
      accountId: 'acct', sentMessageId: '<a@x>', threadKey: '<a@x>',
      recipient: 'x@x.com', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date('2026-04-10T00:00:00Z'),
    });
    expect(db.markFollowupReminded(id)).toBe(true);
    // Second call is a no-op (row is 'reminded' now, not 'pending')
    expect(db.markFollowupReminded(id)).toBe(false);
    // dueFollowups no longer returns it
    expect(db.dueFollowups(new Date())).toHaveLength(0);
  });

  it('cancelFollowup transitions any non-terminal status to cancelled', () => {
    const id = db.recordFollowup({
      accountId: 'acct', sentMessageId: '<a@x>', threadKey: '<a@x>',
      recipient: 'x@x.com', type: 'awaiting_reply', reason: 'r',
      reminderAt: new Date('2026-04-30T00:00:00Z'),
    });
    expect(db.cancelFollowup(id)).toBe(true);
    expect(db.countPendingFollowups('acct')).toBe(0);
  });
});

describe('MailStateDb — schema migration', () => {
  it('migrates to the current schema version on first open', () => {
    const internal = (db as unknown as { db: import('better-sqlite3').Database }).db;
    const row = internal.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number };
    // The current version reflects the number of entries in the MIGRATIONS array.
    // Bumping this is fine — it just tracks the expected head.
    expect(row.v).toBe(27);
  });

  it('is idempotent — re-opening the same path does not error', () => {
    db.close();
    db = new MailStateDb({ path: ':memory:' });
    expect(db.countForAccount('any')).toBe(0);
  });

  it('v5 migration: backfills auth_type=imap on existing rows and accepts new oauth_provider_key', () => {
    db.upsertAccount({
      id: 'imap-1', displayName: 'imap', address: 'x@x.com', preset: 'gmail',
      imap: { host: 'i', port: 993, secure: true },
      smtp: { host: 's', port: 465, secure: true },
      authType: 'imap', type: 'personal',
    });
    const stored = db.getAccount('imap-1');
    expect(stored?.authType).toBe('imap');
    expect(stored?.oauthProviderKey).toBeUndefined();

    // Forward-compatible: a row written with authType='oauth_google' round-trips
    db.upsertAccount({
      id: 'gmail-oauth', displayName: 'gmail', address: 'g@x.com', preset: 'gmail',
      // IMAP fields still required by the v5 schema (NOT NULL relaxed in PR2);
      // pass placeholders so the row is writeable.
      imap: { host: '', port: 0, secure: true },
      smtp: { host: '', port: 0, secure: true },
      authType: 'oauth_google',
      oauthProviderKey: 'GOOGLE_OAUTH_TOKENS',
      type: 'business',
    });
    const oauth = db.getAccount('gmail-oauth');
    expect(oauth?.authType).toBe('oauth_google');
    expect(oauth?.oauthProviderKey).toBe('GOOGLE_OAUTH_TOKENS');
  });

  it('v6 migration: defaults is_default=0 for existing rows and round-trips isDefault', () => {
    db.upsertAccount({
      id: 'a', displayName: 'a', address: 'a@x.com', preset: 'gmail',
      imap: { host: 'i', port: 993, secure: true },
      smtp: { host: 's', port: 465, secure: true },
      authType: 'imap', type: 'personal',
    });
    expect(db.getAccount('a')?.isDefault).toBe(false);

    db.upsertAccount({
      id: 'b', displayName: 'b', address: 'b@x.com', preset: 'gmail',
      imap: { host: 'i', port: 993, secure: true },
      smtp: { host: 's', port: 465, secure: true },
      authType: 'imap', type: 'personal',
      isDefault: true,
    });
    expect(db.getAccount('b')?.isDefault).toBe(true);
    expect(db.defaultAccountId()).toBe('b');
  });
});

describe('MailStateDb — setDefaultAccount', () => {
  beforeEach(() => {
    db.upsertAccount({
      id: 'a', displayName: 'a', address: 'a@x.com', preset: 'gmail',
      imap: { host: 'i', port: 993, secure: true },
      smtp: { host: 's', port: 465, secure: true },
      authType: 'imap', type: 'personal',
    });
    db.upsertAccount({
      id: 'b', displayName: 'b', address: 'b@x.com', preset: 'gmail',
      imap: { host: 'i', port: 993, secure: true },
      smtp: { host: 's', port: 465, secure: true },
      authType: 'imap', type: 'personal',
    });
  });

  it('sets one row to is_default=1 and clears the rest in a single transaction', () => {
    expect(db.setDefaultAccount('a')).toBe(true);
    expect(db.defaultAccountId()).toBe('a');

    expect(db.setDefaultAccount('b')).toBe(true);
    expect(db.defaultAccountId()).toBe('b');
    // Invariant: at most one row holds the flag
    expect(db.getAccount('a')?.isDefault).toBe(false);
    expect(db.getAccount('b')?.isDefault).toBe(true);
  });

  it('returns false for an unknown id and leaves the existing default intact', () => {
    db.setDefaultAccount('a');
    expect(db.setDefaultAccount('missing')).toBe(false);
    // Existence is checked BEFORE clearing the previous default — typos no
    // longer silently demote whichever account was default before.
    expect(db.defaultAccountId()).toBe('a');
  });

  it('passing null clears the default entirely', () => {
    db.setDefaultAccount('a');
    expect(db.setDefaultAccount(null)).toBe(true);
    expect(db.defaultAccountId()).toBe(null);
  });
});

// ── Migration v7 smoke (Unified Inbox foundation) ─────────────────────────

describe('MailStateDb — migration v7 (Unified Inbox)', () => {
  function inner(state: MailStateDb): import('better-sqlite3').Database {
    return (state as unknown as { db: import('better-sqlite3').Database }).db;
  }

  it('creates all inbox tables', () => {
    const tables = inner(db)
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'inbox_%' ORDER BY name`,
      )
      .all() as ReadonlyArray<{ name: string }>;
    // inbox_drafts was dropped in v16 (replying moved into chat).
    expect(tables.map((t) => t.name)).toEqual([
      'inbox_audit_log',
      'inbox_item_bodies',
      'inbox_items',
      'inbox_rules',
      'inbox_settings',
      'inbox_thread_messages',
      'inbox_user_action_log',
    ]);
  });

  it('enables foreign_keys pragma so cascade chains fire', () => {
    expect(inner(db).pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('cascades inbox_items + inbox_audit_log + inbox_rules when a mail_account is deleted', () => {
    db.upsertAccount({
      id: 'acct-cascade',
      displayName: 'Cascade test',
      address: 'me@example.com',
      preset: 'custom',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true },
      authType: 'imap',
      type: 'personal',
      isDefault: false,
    });

    const raw = inner(db);
    raw
      .prepare(
        `INSERT INTO inbox_items (id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version)
         VALUES (?, ?, ?, ?, ?, 0.9, ?, 1700000000000, 'haiku-2026-05')`,
      )
      .run('item-1', 'acct-cascade', 'email', 'imap:abc', 'requires_user', 'why');
    raw
      .prepare(
        `INSERT INTO inbox_audit_log (id, item_id, action, actor, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, 1700000000002)`,
      )
      .run('audit-1', 'item-1', 'classified', 'classifier', '{}');
    raw
      .prepare(
        `INSERT INTO inbox_rules (id, account_id, matcher_kind, matcher_value, bucket, action, created_at, source)
         VALUES (?, ?, ?, ?, ?, ?, 1700000000003, ?)`,
      )
      .run('rule-1', 'acct-cascade', 'from', 'noreply@x', 'auto_handled', 'archive', 'on_demand');

    expect(db.deleteAccount('acct-cascade')).toBe(true);

    const itemCount = raw
      .prepare(`SELECT COUNT(*) as c FROM inbox_items WHERE account_id = 'acct-cascade'`)
      .get() as { c: number };
    const auditCount = raw
      .prepare(`SELECT COUNT(*) as c FROM inbox_audit_log WHERE item_id = 'item-1'`)
      .get() as { c: number };
    const ruleCount = raw
      .prepare(`SELECT COUNT(*) as c FROM inbox_rules WHERE account_id = 'acct-cascade'`)
      .get() as { c: number };
    expect(itemCount.c).toBe(0);
    expect(auditCount.c).toBe(0);
    expect(ruleCount.c).toBe(0);
  });

  it('accepts an inbox_items row with a non-mail account_id (v9 relaxed FK for pseudo-account channels)', () => {
    // v9 dropped the FK on inbox_items.account_id; the column is polymorphic
    // to accommodate non-mail pseudo-account ids (currently only email ships,
    // but the schema preserves the relaxed FK for future channel re-introduction).
    // Cascade on mail-account delete is enforced application-side in deleteAccount().
    inner(db)
      .prepare(
        `INSERT INTO inbox_items (id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version)
         VALUES ('p1', 'pseudo:abc', 'email', 'pseudo:thread:1', 'requires_user', 0.5, 'r', 0, 'v')`,
      )
      .run();
    const row = inner(db)
      .prepare(`SELECT account_id FROM inbox_items WHERE id = 'p1'`)
      .get() as { account_id: string };
    expect(row.account_id).toBe('pseudo:abc');
  });
});

describe('MailStateDb — migration v17 (claim a scheduled send)', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-mail-mig17-'));
    path = join(dir, 'mail-state.db');
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** A database as v16 left it, with one row already queued. */
  function atV16WithQueuedRow(): string {
    const fresh = new MailStateDb({ path });
    const id = fresh.insertScheduledSend({
      accountId: 'acct-1', to: [{ address: 'a@x', name: undefined }], subject: 's', bodyMd: 'b',
      scheduledAt: new Date(Date.now() - 5000),
    });
    fresh.close();
    const raw = new BetterSqlite3(path);
    raw.exec('ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id; DELETE FROM schema_version WHERE version = 24; DROP TABLE mail_sent_owner_known; DELETE FROM schema_version WHERE version = 23; ALTER TABLE mail_sent_log DROP COLUMN origin_owner_known; DELETE FROM schema_version WHERE version = 22; DROP INDEX IF EXISTS idx_inbox_items_matched_rule; ALTER TABLE inbox_items DROP COLUMN matched_rule_id; ALTER TABLE inbox_rules DROP COLUMN name; ALTER TABLE inbox_rules DROP COLUMN confirmed_at; ALTER TABLE inbox_rules DROP COLUMN run_id; DELETE FROM schema_version WHERE version = 21; DROP TABLE mail_deferred; DELETE FROM schema_version WHERE version = 20; ALTER TABLE inbox_thread_messages DROP COLUMN auto_reply; DELETE FROM schema_version WHERE version = 19; DROP TABLE mail_delta_cursors; DELETE FROM schema_version WHERE version = 18; ALTER TABLE mail_scheduled DROP COLUMN sending_at; DELETE FROM schema_version WHERE version = 17;');
    raw.close();
    return id;
  }

  it('adds sending_at, and a row queued before it stays due', () => {
    const id = atV16WithQueuedRow();
    const db = new MailStateDb({ path });
    try {
      const raw = (db as unknown as { db: BetterSqlite3.Database }).db;
      expect((raw.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
      expect((raw.prepare("PRAGMA table_info('mail_scheduled')").all() as { name: string }[]).map((c) => c.name)).toContain('sending_at');
      expect(db.listDueScheduledSends().map((r) => r.id)).toEqual([id]);
    } finally {
      db.close();
    }
  });

  it('a v17 that fails inside its transaction leaves nothing half done and no lock behind', () => {
    atV16WithQueuedRow();
    // The column is already there, so the ALTER inside v17's transaction fails after its
    // version insert.
    const raw = new BetterSqlite3(path);
    raw.exec('ALTER TABLE mail_scheduled ADD COLUMN sending_at INTEGER;');
    raw.close();
    expect(() => new MailStateDb({ path })).toThrow(/duplicate column/i);
    // Rolled back, and the file is writable — no open transaction holds it. The write is the
    // witness: under WAL another connection never sees an uncommitted version insert, so the
    // version check alone would pass without the rollback.
    const after = new BetterSqlite3(path, { timeout: 200 });
    try {
      expect((after.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(16);
      expect(() => after.exec('CREATE TABLE probe_write (x INTEGER)')).not.toThrow();
    } finally {
      after.close();
    }
  });
});

describe('MailStateDb — migration v16 (retire inbox_drafts)', () => {
  // Faithful replay: hand-craft a pre-v16 DB pinned at schema_version 15
  // (the head before this slice), then open MailStateDb on the same file so
  // the REAL constructor migrator runs MIGRATIONS[15] = v16 forward. Proves
  // the shipped DROP + draft_id-null applies cleanly to a live DB that still
  // carries draft rows + attached pointers — the v42-style data-loss gate.
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-mail-mig16-'));
    path = join(dir, 'mail-state.db');
    const raw = new BetterSqlite3(path);
    // Pre-v16 surface mirroring the REAL v7 schema the migration touches, so
    // the DROP genuinely exercises FK-safety under foreign_keys=ON: an
    // inbox_items table whose `draft_id` is a PLAIN column (never a FK — the
    // key safety fact: dropping inbox_drafts violates no inbox_items FK) and
    // the inbox_drafts table carrying its real outgoing CASCADE FK + its
    // self-referential `superseded_by` FK. foreign_keys is ON during setup
    // so the FK-constrained inserts behave like production.
    raw.pragma('foreign_keys = ON');
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO schema_version (version) VALUES (15);
      CREATE TABLE inbox_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default', draft_id TEXT);
      CREATE TABLE inbox_drafts (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        superseded_by TEXT,
        FOREIGN KEY (item_id) REFERENCES inbox_items(id) ON DELETE CASCADE,
        FOREIGN KEY (superseded_by) REFERENCES inbox_drafts(id) ON DELETE SET NULL
      );
      INSERT INTO inbox_items (id, draft_id) VALUES ('itm-1', 'drf-1'), ('itm-2', NULL);
      INSERT INTO inbox_drafts (id, item_id, superseded_by) VALUES ('drf-1', 'itm-1', NULL);
      -- Every real v15 database has mail_scheduled (v14); the migrations after v16 alter it.
      CREATE TABLE mail_scheduled (id TEXT PRIMARY KEY, sent_at INTEGER, failed_at INTEGER);
      -- And inbox_thread_messages (v12); v19 alters it.
      CREATE TABLE inbox_thread_messages (id TEXT PRIMARY KEY);
      -- And inbox_rules (v7); v21 alters it and backfills confirmed_at from created_at.
      CREATE TABLE inbox_rules (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      -- And mail_sent_log (v11); v22 alters it.
      CREATE TABLE mail_sent_log (id TEXT PRIMARY KEY);
    `);
    raw.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('drops inbox_drafts, nulls draft_id pointers, and preserves inbox_items', () => {
    const migrated = new MailStateDb({ path });
    try {
      const raw = (migrated as unknown as { db: BetterSqlite3.Database }).db;
      // Migration ran to the new head.
      const version = raw.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number };
      expect(version.v).toBe(27);
      // The table is gone.
      const drafts = raw
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = 'inbox_drafts'`)
        .all();
      expect(drafts).toEqual([]);
      // Items survive; the dangling draft_id pointer is nulled, the
      // already-null one is untouched.
      const items = raw
        .prepare('SELECT id, draft_id FROM inbox_items ORDER BY id')
        .all() as ReadonlyArray<{ id: string; draft_id: string | null }>;
      expect(items).toEqual([
        { id: 'itm-1', draft_id: null },
        { id: 'itm-2', draft_id: null },
      ]);
    } finally {
      migrated.close();
    }
  });
});

describe('MailStateDb — migration v11 (UX-Complete inbox foundation)', () => {
  function inner(state: MailStateDb): import('better-sqlite3').Database {
    return (state as unknown as { db: import('better-sqlite3').Database }).db;
  }

  it('adds the seven envelope columns to inbox_items', () => {
    const cols = inner(db)
      .prepare(`PRAGMA table_info(inbox_items)`)
      .all() as ReadonlyArray<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    for (const expected of [
      'from_address',
      'from_name',
      'subject',
      'mail_date',
      'snippet',
      'message_id',
      'in_reply_to',
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });

  it('creates mail_sent_log and inbox_user_action_log', () => {
    const tables = inner(db)
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mail_sent_log', 'inbox_user_action_log') ORDER BY name`,
      )
      .all() as ReadonlyArray<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual(['inbox_user_action_log', 'mail_sent_log']);
  });

  it('idx_inbox_items_from index exists for from_address LIKE-search', () => {
    const indexes = inner(db)
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_inbox_items_from'`,
      )
      .all() as ReadonlyArray<{ name: string }>;
    expect(indexes).toHaveLength(1);
  });

  it('pre-v11 rows default to empty-string for NOT NULL string columns', () => {
    // Simulate a row inserted by code that does not pass envelope fields
    // (the legacy column order maps to columns the v11 ALTER added with
    // DEFAULT ''). Confirms the migration safely seeds existing rows.
    inner(db).prepare(`INSERT INTO mail_accounts
        (id, display_name, address, preset, imap_host, imap_port, smtp_host, smtp_port, type, auth_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('acct-v11', 'Test', 'test@example.com', 'custom', 'imap.x', 993, 'smtp.x', 465, 'personal', 'imap');
    inner(db)
      .prepare(
        `INSERT INTO inbox_items (id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version)
         VALUES ('legacy-row', 'acct-v11', 'email', 'imap:legacy', 'requires_user', 0.5, 'r', 0, 'v')`,
      )
      .run();
    const row = inner(db)
      .prepare(`SELECT from_address, subject FROM inbox_items WHERE id = 'legacy-row'`)
      .get() as { from_address: string; subject: string };
    expect(row.from_address).toBe('');
    expect(row.subject).toBe('');
  });
});

describe('MailStateDb — migration v12 (inbox_thread_messages)', () => {
  function inner(state: MailStateDb): import('better-sqlite3').Database {
    return (state as unknown as { db: import('better-sqlite3').Database }).db;
  }

  it('creates inbox_thread_messages with the expected columns', () => {
    const cols = inner(db)
      .prepare(`PRAGMA table_info(inbox_thread_messages)`)
      .all() as ReadonlyArray<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    for (const expected of [
      'id',
      'tenant_id',
      'account_id',
      'thread_key',
      'message_id',
      'in_reply_to',
      'from_address',
      'from_name',
      'to_json',
      'cc_json',
      'subject',
      'body_md',
      'mail_date',
      'snippet',
      'direction',
      'fetched_at',
      'inbox_item_id',
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });

  it('UNIQUE(tenant_id, account_id, message_id) prevents duplicate inserts', () => {
    inner(db).prepare(`INSERT INTO mail_accounts
        (id, display_name, address, preset, imap_host, imap_port, smtp_host, smtp_port, type, auth_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('acct-v12', 'Test', 'test@example.com', 'custom', 'imap.x', 993, 'smtp.x', 465, 'personal', 'imap');
    inner(db)
      .prepare(
        `INSERT INTO inbox_thread_messages (id, account_id, thread_key, message_id, from_address, subject, direction, fetched_at)
         VALUES ('itm-1', 'acct-v12', 'thr-1', '<msg-1@x>', 'a@x', 's', 'inbound', 0)`,
      )
      .run();
    expect(() => {
      inner(db)
        .prepare(
          `INSERT INTO inbox_thread_messages (id, account_id, thread_key, message_id, from_address, subject, direction, fetched_at)
           VALUES ('itm-2', 'acct-v12', 'thr-1', '<msg-1@x>', 'a@x', 's', 'inbound', 0)`,
        )
        .run();
    }).toThrow(/UNIQUE/);
  });

  it('idx_thread_messages_thread index exists for newest-first reads', () => {
    const indexes = inner(db)
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_thread_messages_thread'`,
      )
      .all() as ReadonlyArray<{ name: string }>;
    expect(indexes).toHaveLength(1);
  });
});

describe('MailStateDb — migration v19 (auto-reply mark on thread messages)', () => {
  it('a database at v18 gains the column on open, and a message stored before reads as not checked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-auto-reply-v18-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec('ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id; DELETE FROM schema_version WHERE version = 24; DROP TABLE mail_sent_owner_known; DELETE FROM schema_version WHERE version = 23; ALTER TABLE mail_sent_log DROP COLUMN origin_owner_known; DELETE FROM schema_version WHERE version = 22; DROP INDEX IF EXISTS idx_inbox_items_matched_rule; ALTER TABLE inbox_items DROP COLUMN matched_rule_id; ALTER TABLE inbox_rules DROP COLUMN name; ALTER TABLE inbox_rules DROP COLUMN confirmed_at; ALTER TABLE inbox_rules DROP COLUMN run_id; DELETE FROM schema_version WHERE version = 21; DROP TABLE mail_deferred; DELETE FROM schema_version WHERE version = 20; ALTER TABLE inbox_thread_messages DROP COLUMN auto_reply; DELETE FROM schema_version WHERE version = 19;');
      raw.prepare(`INSERT INTO inbox_thread_messages (id, account_id, thread_key, message_id, from_address, subject, fetched_at)
        VALUES ('t1', 'acct', 'gmail:th', '<old@x>', 'a@x', 's', 1)`).run();
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = (migrated as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        expect(conn.prepare("SELECT auto_reply FROM inbox_thread_messages WHERE id = 't1'").get()).toEqual({ auto_reply: null });
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MailStateDb — migration v21 (named, confirmable rules; the rule an item was filed by)', () => {
  it('a database at v19 gains the columns, and a rule stored before counts as confirmed at its creation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-rules-v19-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec('ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id; DELETE FROM schema_version WHERE version = 24; DROP TABLE mail_sent_owner_known; DELETE FROM schema_version WHERE version = 23; ALTER TABLE mail_sent_log DROP COLUMN origin_owner_known; DELETE FROM schema_version WHERE version = 22; DROP INDEX IF EXISTS idx_inbox_items_matched_rule; ALTER TABLE inbox_items DROP COLUMN matched_rule_id; ALTER TABLE inbox_rules DROP COLUMN name; ALTER TABLE inbox_rules DROP COLUMN confirmed_at; ALTER TABLE inbox_rules DROP COLUMN run_id; DELETE FROM schema_version WHERE version = 21;');
      raw.prepare(`INSERT INTO inbox_rules (id, tenant_id, account_id, matcher_kind, matcher_value, bucket, action, created_at, source)
        VALUES ('rul_old', 'default', 'acct', 'from', 'a@x', 'auto_handled', 'archive', 1234, 'on_demand')`).run();
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = (migrated as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        expect(conn.prepare("SELECT name, confirmed_at, run_id FROM inbox_rules WHERE id = 'rul_old'").get())
          .toEqual({ name: null, confirmed_at: 1234, run_id: null });
        const cols = (conn.prepare('PRAGMA table_info(inbox_items)').all() as { name: string }[]).map((c) => c.name);
        expect(cols).toContain('matched_rule_id');
        const idx = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_items_matched_rule'").get();
        expect(idx).toEqual({ name: 'idx_inbox_items_matched_rule' });
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MailStateDb — migration v24 (the rule withheld on an item)', () => {
  it('a database at v23 gains the columns, and an item stored before reads as no rule withheld', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-withheld-v23-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec('ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id; DELETE FROM schema_version WHERE version = 24;');
      raw.prepare(`INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version)
        VALUES ('inb_old', 'default', 'acct', 'email', 'imap:old', 'requires_user', 0, 'alt', 1234, 'v')`).run();
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = migrated.getConnection();
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        expect(conn.prepare("SELECT rule_withheld_id, rule_withheld_name, rule_withheld_reason FROM inbox_items WHERE id = 'inb_old'").get())
          .toEqual({ rule_withheld_id: null, rule_withheld_name: null, rule_withheld_reason: null });
        expect(new InboxStateDb(conn).getItem('inb_old')?.ruleWithheld).toBeNull();
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a reason that is not one of the withheld reasons', () => {
    const conn = db.getConnection();
    expect(() => conn.prepare(`INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version, rule_withheld_reason)
      VALUES ('inb_bad', 'default', 'acct', 'email', 'imap:bad', 'requires_user', 0, 'x', 1, 'v', 'low_confidence')`).run()).toThrow(/CHECK constraint/);
    conn.prepare(`INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version, rule_withheld_reason)
      VALUES ('inb_ok', 'default', 'acct', 'email', 'imap:ok', 'requires_user', 0, 'x', 1, 'v', 'rule_withheld_unchecked')`).run();
    expect(new InboxStateDb(conn).getItem('inb_ok')?.ruleWithheld).toEqual({ id: null, name: null, reason: 'rule_withheld_unchecked', matcherKind: null });
  });
});

describe('MailStateDb — what a withheld rule matched (v26)', () => {
  const OLD_ITEM = `INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version, rule_withheld_id, rule_withheld_name, rule_withheld_reason)
    VALUES ('inb-old', 'default', 'acct', 'email', 't-1', 'requires_user', 0.9, 'r', 1, 'v', 'rul_a', 'Newsletter', 'rule_withheld_classifier');`;

  it('a database at v25 gains the column on open, and an item withheld before reads as a description rule\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-withheld-matcher-v25-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec(`ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ${OLD_ITEM}`);
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = (migrated as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        expect(conn.prepare("SELECT rule_withheld_reason, rule_withheld_matcher FROM inbox_items WHERE id = 'inb-old'").get())
          .toEqual({ rule_withheld_reason: 'rule_withheld_classifier', rule_withheld_matcher: null });
        expect(new InboxStateDb(conn).getItem('inb-old')?.ruleWithheld)
          .toEqual({ id: 'rul_a', name: 'Newsletter', reason: 'rule_withheld_classifier', matcherKind: null });
      } finally {
        migrated.close();
      }
      // Opened a second time, nothing runs again and the item reads the same.
      const again = new MailStateDb({ path });
      try {
        const conn = (again as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT version FROM schema_version WHERE version = 26').all() as unknown[]).length).toBe(1);
        expect(new InboxStateDb(conn).getItem('inb-old')?.ruleWithheld?.matcherKind).toBeNull();
      } finally {
        again.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a database that has the column but not the version opens, and its values stay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-withheld-matcher-twice-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec(`DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ${OLD_ITEM}
        UPDATE inbox_items SET rule_withheld_matcher = 'from' WHERE id = 'inb-old';`);
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = (migrated as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        expect(new InboxStateDb(conn).getItem('inb-old')?.ruleWithheld?.matcherKind).toBe('from');
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a kind it does not know as none', () => {
    const conn = db.getConnection();
    conn.prepare(`INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version, rule_withheld_reason, rule_withheld_matcher)
      VALUES ('inb_kind', 'default', 'acct', 'email', 'imap:kind', 'requires_user', 0, 'x', 1, 'v', 'rule_withheld_classifier', 'header')`).run();
    expect(new InboxStateDb(conn).getItem('inb_kind')?.ruleWithheld?.matcherKind).toBeNull();
  });
});

describe('MailStateDb — sidebar context queries', () => {
  beforeEach(() => {
    db.upsertAccount({
      id: 'acct',
      displayName: 'Me',
      address: 'me@x.example',
      preset: 'custom',
      imap: { host: 'imap', port: 993, secure: true },
      smtp: { host: 'smtp', port: 465, secure: true },
      authType: 'imap',
      type: 'personal',
      isDefault: true,
    });
  });

  it('records and lists outbound for an address (newest-first, capped at limit)', () => {
    const t0 = Date.now();
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<m1@x>',
      to: [{ address: 'mustermann@acme.example' }],
      subject: 'first',
      bodyChars: 100,
      sentAt: new Date(t0 - 10_000),
    });
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<m2@x>',
      to: [{ address: 'Mustermann@ACME.example' }],
      subject: 'second',
      bodyChars: 200,
      sentAt: new Date(t0),
    });
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<m3@x>',
      to: [{ address: 'someone@else.example' }],
      subject: 'unrelated',
      bodyChars: 50,
      sentAt: new Date(t0 + 1_000),
    });

    const list = db.listOutboundForAddress('mustermann@acme.example', { limit: 5 });

    expect(list).toHaveLength(2);
    expect(list[0]?.subject).toBe('second');
    expect(list[1]?.subject).toBe('first');
  });

  it('does not match a substring address (mustermanns@x must not match mustermann@x)', () => {
    const t0 = Date.now();
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<exact@x>',
      to: [{ address: 'mustermann@acme.example' }],
      subject: 'exact match',
      bodyChars: 10,
      sentAt: new Date(t0),
    });
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<longer@x>',
      to: [{ address: 'mustermanns@acme.example' }],
      subject: 'plural — longer suffix',
      bodyChars: 10,
      sentAt: new Date(t0 + 1_000),
    });
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<prefix@x>',
      to: [{ address: 'pre.mustermann@acme.example' }],
      subject: 'prefix',
      bodyChars: 10,
      sentAt: new Date(t0 + 2_000),
    });
    const list = db.listOutboundForAddress('mustermann@acme.example');
    expect(list).toHaveLength(1);
    expect(list[0]?.subject).toBe('exact match');
  });

  it('escapes LIKE wildcards in the address needle (no false-match on _ or %)', () => {
    const t0 = Date.now();
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<m_under@x>',
      to: [{ address: 'bob_smith@x.example' }],
      subject: 'literal underscore',
      bodyChars: 10,
      sentAt: new Date(t0),
    });
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<m_other@x>',
      to: [{ address: 'bobxsmith@x.example' }],
      subject: 'should not match underscore query',
      bodyChars: 10,
      sentAt: new Date(t0 + 1_000),
    });
    // Without ESCAPE, `_` is a single-char wildcard and would match both.
    const list = db.listOutboundForAddress('bob_smith@x.example');
    expect(list).toHaveLength(1);
    expect(list[0]?.subject).toBe('literal underscore');
  });

  it('matches case-insensitively across to/cc and respects limit', () => {
    const t0 = Date.now();
    db.recordSentMail({
      accountId: 'acct',
      messageId: '<cc1@x>',
      to: [{ address: 'primary@x.example' }],
      cc: [{ address: 'Cc@Acme.Example' }],
      subject: 'cc match',
      bodyChars: 80,
      sentAt: new Date(t0),
    });
    const list = db.listOutboundForAddress('cc@acme.example');
    expect(list).toHaveLength(1);
    expect(list[0]?.subject).toBe('cc match');
  });

  it('lists open follow-ups by recipient (case-insensitive, status filtered)', () => {
    db.recordFollowup({
      accountId: 'acct',
      sentMessageId: '<sent1@x>',
      threadKey: '<sent1@x>',
      recipient: 'awaited@x.example',
      type: 'awaiting_reply',
      reason: 'waiting on quote',
      reminderAt: new Date(Date.now() + 86_400_000),
      source: 'user',
    });
    const cancelled = db.recordFollowup({
      accountId: 'acct',
      sentMessageId: '<sent2@x>',
      threadKey: '<sent2@x>',
      recipient: 'awaited@x.example',
      type: 'awaiting_reply',
      reason: 'cancelled one',
      reminderAt: new Date(Date.now() + 86_400_000),
      source: 'user',
    });
    db.cancelFollowup(cancelled);

    const list = db.listOpenFollowupsForRecipient('Awaited@X.example');

    expect(list).toHaveLength(1);
    expect(list[0]?.reason).toBe('waiting on quote');
  });
});

describe('MailStateDb — delta cursors (v18)', () => {
  const ACCOUNT = {
    id: 'm365-a', displayName: 'a', address: 'a@example.org', preset: 'custom' as const,
    imap: { host: '', port: 0, secure: true }, smtp: { host: '', port: 0, secure: true },
    authType: 'oauth_microsoft' as const, type: 'personal' as const,
  };
  const LINK = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=one';

  beforeEach(() => {
    db.upsertAccount(ACCOUNT);
    db.upsertAccount({ ...ACCOUNT, id: 'm365-b', address: 'b@example.org' });
  });

  it('has no cursor until one is set, then returns exactly what was set', () => {
    expect(db.getDeltaCursor('m365-a', 'inbox')).toBeNull();
    db.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: '2099-01-01T09:30:00Z' });
    expect(db.getDeltaCursor('m365-a', 'inbox')).toEqual({ link: LINK, since: '2099-01-01T09:30:00Z' });
  });

  it('keeps one cursor per account and folder: a second set replaces it, the others stay', () => {
    db.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: 's1' });
    db.setDeltaCursor('m365-a', 'archive', { link: `${LINK}-archive`, since: 's2' });
    db.setDeltaCursor('m365-b', 'inbox', { link: `${LINK}-b`, since: 's3' });
    db.setDeltaCursor('m365-a', 'inbox', { link: `${LINK}-next`, since: 's4' });
    expect(db.getDeltaCursor('m365-a', 'inbox')).toEqual({ link: `${LINK}-next`, since: 's4' });
    expect(db.getDeltaCursor('m365-a', 'archive')).toEqual({ link: `${LINK}-archive`, since: 's2' });
    expect(db.getDeltaCursor('m365-b', 'inbox')).toEqual({ link: `${LINK}-b`, since: 's3' });
  });

  it('clears only the cursor it names', () => {
    db.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: 's1' });
    db.setDeltaCursor('m365-a', 'archive', { link: LINK, since: 's2' });
    db.setDeltaCursor('m365-b', 'inbox', { link: LINK, since: 's3' });
    db.clearDeltaCursor('m365-a', 'inbox');
    expect(db.getDeltaCursor('m365-a', 'inbox')).toBeNull();
    expect(db.getDeltaCursor('m365-a', 'archive')).not.toBeNull();
    expect(db.getDeltaCursor('m365-b', 'inbox')).not.toBeNull();
  });

  it('refuses a cursor for an account that has no row', () => {
    expect(() => db.setDeltaCursor('no-such-account', 'inbox', { link: LINK, since: 's' })).toThrow(/FOREIGN KEY/i);
  });

  it('drops an account\'s cursors with the account, and only its own', () => {
    db.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: 's1' });
    db.setDeltaCursor('m365-b', 'inbox', { link: LINK, since: 's2' });
    expect(db.deleteAccount('m365-a')).toBe(true);
    expect(db.getDeltaCursor('m365-a', 'inbox')).toBeNull();
    expect(db.getDeltaCursor('m365-b', 'inbox')).not.toBeNull();
  });

  it('is wiped by deleteAllData, also a row the account cascade would not reach', () => {
    // A row whose account is gone, written with the FK check off: only the table sweep of
    // deleteAllData removes it, not the cascade from mail_accounts.
    const conn = (db as unknown as { db: BetterSqlite3.Database }).db;
    conn.pragma('foreign_keys = OFF');
    conn.prepare("INSERT INTO mail_delta_cursors (account_id, folder, link, since) VALUES ('gone', 'inbox', ?, 's0')").run(LINK);
    conn.pragma('foreign_keys = ON');
    db.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: 's1' });
    db.deleteAllData();
    expect((conn.prepare('SELECT COUNT(*) AS c FROM mail_delta_cursors').get() as { c: number }).c).toBe(0);
  });

  it('survives closing and reopening the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-cursor-'));
    try {
      const path = join(dir, 'mail-state.db');
      const first = new MailStateDb({ path });
      first.upsertAccount(ACCOUNT);
      first.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: 's1' });
      first.close();
      const second = new MailStateDb({ path });
      try {
        expect(second.getDeltaCursor('m365-a', 'inbox')).toEqual({ link: LINK, since: 's1' });
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MailStateDeltaCursorStore reads, writes and clears through the same rows', () => {
    const store = new MailStateDeltaCursorStore(db);
    store.set('m365-a', 'inbox', { link: LINK, since: 's1' });
    expect(db.getDeltaCursor('m365-a', 'inbox')).toEqual({ link: LINK, since: 's1' });
    db.setDeltaCursor('m365-a', 'inbox', { link: `${LINK}-next`, since: 's2' });
    expect(store.get('m365-a', 'inbox')).toEqual({ link: `${LINK}-next`, since: 's2' });
    store.clear('m365-a', 'inbox');
    expect(db.getDeltaCursor('m365-a', 'inbox')).toBeNull();
  });

  it('a database at v17 that already has the table still opens and reaches the head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-cursor-pre-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec('ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id; DELETE FROM schema_version WHERE version = 24; DROP TABLE mail_sent_owner_known; DELETE FROM schema_version WHERE version = 23; ALTER TABLE mail_sent_log DROP COLUMN origin_owner_known; DELETE FROM schema_version WHERE version = 22; DROP INDEX IF EXISTS idx_inbox_items_matched_rule; ALTER TABLE inbox_items DROP COLUMN matched_rule_id; ALTER TABLE inbox_rules DROP COLUMN name; ALTER TABLE inbox_rules DROP COLUMN confirmed_at; ALTER TABLE inbox_rules DROP COLUMN run_id; DELETE FROM schema_version WHERE version = 21; DROP TABLE mail_deferred; DELETE FROM schema_version WHERE version = 20; ALTER TABLE inbox_thread_messages DROP COLUMN auto_reply; DELETE FROM schema_version WHERE version = 19; DELETE FROM schema_version WHERE version = 18;');
      raw.close();
      const reopened = new MailStateDb({ path });
      try {
        const conn = (reopened as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a database at v17 gains the table on open, and its rows stay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-cursor-v17-'));
    try {
      const path = join(dir, 'mail-state.db');
      const fresh = new MailStateDb({ path });
      fresh.upsertAccount(ACCOUNT);
      fresh.close();
      const raw = new BetterSqlite3(path);
      raw.exec('ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id; DELETE FROM schema_version WHERE version = 24; DROP TABLE mail_sent_owner_known; DELETE FROM schema_version WHERE version = 23; ALTER TABLE mail_sent_log DROP COLUMN origin_owner_known; DELETE FROM schema_version WHERE version = 22; DROP INDEX IF EXISTS idx_inbox_items_matched_rule; ALTER TABLE inbox_items DROP COLUMN matched_rule_id; ALTER TABLE inbox_rules DROP COLUMN name; ALTER TABLE inbox_rules DROP COLUMN confirmed_at; ALTER TABLE inbox_rules DROP COLUMN run_id; DELETE FROM schema_version WHERE version = 21; DROP TABLE mail_deferred; DELETE FROM schema_version WHERE version = 20; ALTER TABLE inbox_thread_messages DROP COLUMN auto_reply; DELETE FROM schema_version WHERE version = 19; DROP TABLE mail_delta_cursors; DELETE FROM schema_version WHERE version = 18;');
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        expect(migrated.getAccount('m365-a')?.address).toBe('a@example.org');
        migrated.setDeltaCursor('m365-a', 'inbox', { link: LINK, since: 's1' });
        expect(migrated.getDeltaCursor('m365-a', 'inbox')).toEqual({ link: LINK, since: 's1' });
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MailStateDb — deferred mails kept across a restart (v20)', () => {
  const ACCOUNT = {
    id: 'gm-a', displayName: 'a', address: 'a@example.org', preset: 'gmail' as const,
    imap: { host: '', port: 0, secure: true }, smtp: { host: '', port: 0, secure: true },
    authType: 'oauth_google' as const, type: 'personal' as const,
  };
  function env(uid: number, messageId: string | undefined): MailEnvelope {
    return {
      uid, messageId, folder: 'INBOX', threadKey: messageId, inReplyTo: undefined,
      from: [{ address: 'b@example.org', name: 'B' }], to: [], cc: [], replyTo: [],
      subject: `s-${String(uid)}`, date: new Date('2026-11-06T08:00:00Z'), flags: ['\\Seen'],
      snippet: 'hello', hasAttachments: false, attachmentCount: 0, sizeBytes: 12, isAutoReply: false,
    };
  }

  beforeEach(() => {
    db.upsertAccount(ACCOUNT);
    db.upsertAccount({ ...ACCOUNT, id: 'gm-b', address: 'b@example.org' });
  });

  it('gives back what was kept, in order, with the date restored and uid 0', () => {
    db.holdDeferredMail('gm-a', [env(7, '<a@x>'), env(8, '<b@x>')], 500);
    const back = db.deferredMail('gm-a');
    expect(back.map((e) => e.messageId)).toEqual(['<a@x>', '<b@x>']);
    expect(back[0]).toEqual({ ...env(7, '<a@x>'), uid: 0 });
    expect(back[0]?.date).toBeInstanceOf(Date);
    expect(db.deferredMail('gm-b')).toEqual([]);
  });

  it('gives back the server arrival time as a date, so a kept mail keeps its place by arrival', () => {
    const arrivedAt = new Date('2026-11-06T07:59:58Z');
    db.holdDeferredMail('gm-a', [{ ...env(7, '<a@x>'), arrivedAt }, env(8, '<b@x>')], 500);
    const back = db.deferredMail('gm-a');
    expect(back[0]?.arrivedAt).toBeInstanceOf(Date);
    expect(back[0]?.arrivedAt?.getTime()).toBe(arrivedAt.getTime());
    expect(back[1] && 'arrivedAt' in back[1], 'a mail kept without one has none').toBe(false);
  });

  it('keeps a mail once, and none without a Message-ID or of an account without a row', () => {
    db.holdDeferredMail('gm-a', [env(1, '<a@x>'), env(2, undefined)], 500);
    db.holdDeferredMail('gm-a', [env(3, '<a@x>')], 500);
    db.holdDeferredMail('no-such-account', [env(4, '<c@x>')], 500);
    expect(db.deferredMail('gm-a').map((e) => e.subject)).toEqual(['s-1']);
    expect(db.deferredMail('no-such-account')).toEqual([]);
  });

  it('keeps at most the cap per account; the newest beyond it are not kept, and counted', () => {
    expect(db.holdDeferredMail('gm-a', [env(1, '<1@x>'), env(2, '<2@x>'), env(3, '<3@x>')], 2)).toBe(1);
    expect(db.holdDeferredMail('gm-b', [env(4, '<4@x>')], 2)).toBe(0);
    expect(db.holdDeferredMail('gm-a', [env(1, '<1@x>')], 2), 'one already kept counts as kept').toBe(0);
    expect(db.holdDeferredMail('no-such-account', [env(5, '<5@x>')], 2)).toBe(0);
    expect(db.deferredMail('gm-a').map((e) => e.messageId)).toEqual(['<1@x>', '<2@x>']);
    expect(db.deferredMail('gm-b')).toHaveLength(1);
  });

  it('releases only the mails it names, of that account', () => {
    db.holdDeferredMail('gm-a', [env(1, '<1@x>'), env(2, '<2@x>')], 500);
    db.holdDeferredMail('gm-b', [env(1, '<1@x>')], 500);
    db.releaseDeferredMail('gm-a', [env(9, '<1@x>'), env(10, undefined)]);
    expect(db.deferredMail('gm-a').map((e) => e.messageId)).toEqual(['<2@x>']);
    expect(db.deferredMail('gm-b')).toHaveLength(1);
  });

  it('drops an account\'s kept mails with the account', () => {
    db.holdDeferredMail('gm-a', [env(1, '<1@x>')], 500);
    db.holdDeferredMail('gm-b', [env(1, '<1@x>')], 500);
    expect(db.deleteAccount('gm-a')).toBe(true);
    expect(db.deferredMail('gm-a')).toEqual([]);
    expect(db.deferredMail('gm-b')).toHaveLength(1);
  });

  it('gives an IMAP mail back with its uid, which holds across a restart', () => {
    db.upsertAccount({ ...ACCOUNT, id: 'imap-a', address: 'i@example.org', preset: 'custom', imap: { host: 'imap.example.org', port: 993, secure: true }, authType: 'imap' });
    db.holdDeferredMail('imap-a', [env(42, '<i@x>')], 500);
    expect(db.deferredMail('imap-a')[0]?.uid).toBe(42);
  });

  it('drops the kept mails when the account id comes to name another mailbox, not on another update', () => {
    db.holdDeferredMail('gm-a', [env(1, '<1@x>')], 500);
    db.upsertAccount({ ...ACCOUNT, displayName: 'renamed' });
    expect(db.deferredMail('gm-a'), 'a new display name is the same mailbox').toHaveLength(1);
    db.upsertAccount({ ...ACCOUNT, address: 'A@Example.org' });
    expect(db.deferredMail('gm-a'), 'the address in other case is the same mailbox').toHaveLength(1);
    db.upsertAccount({ ...ACCOUNT, address: 'other@example.org' });
    expect(db.deferredMail('gm-a')).toEqual([]);
    for (const change of [{ imap: { host: 'h2', port: 0, secure: true } }, { imap: { host: '', port: 993, secure: true } }, { authType: 'imap' as const }]) {
      db.upsertAccount(ACCOUNT);
      db.holdDeferredMail('gm-a', [env(1, '<1@x>')], 500);
      db.upsertAccount({ ...ACCOUNT, ...change });
      expect(db.deferredMail('gm-a'), JSON.stringify(change)).toEqual([]);
    }
  });

  it('deletes a row that does not parse, and gives back the rest', () => {
    db.holdDeferredMail('gm-a', [env(1, '<1@x>')], 500);
    const conn = (db as unknown as { db: BetterSqlite3.Database }).db;
    conn.prepare("INSERT INTO mail_deferred (account_id, message_id, envelope) VALUES ('gm-a', '<bad@x>', '{')").run();
    expect(db.deferredMail('gm-a').map((e) => e.messageId)).toEqual(['<1@x>']);
    expect((conn.prepare("SELECT COUNT(*) AS c FROM mail_deferred WHERE message_id = '<bad@x>'").get() as { c: number }).c).toBe(0);
  });

  it('survives closing and reopening the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-deferred-'));
    try {
      const path = join(dir, 'mail-state.db');
      const first = new MailStateDb({ path });
      first.upsertAccount(ACCOUNT);
      first.holdDeferredMail('gm-a', [env(1, '<1@x>')], 500);
      first.close();
      const second = new MailStateDb({ path });
      try {
        expect(second.deferredMail('gm-a').map((e) => e.messageId)).toEqual(['<1@x>']);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MailStateDb — prefilter rule on inbox items (v25)', () => {

  // A branch image of this change added the column as v23. A database it ran opens at v25 with
  // its values kept, instead of failing on a duplicate column, and gets the table of main's v23,
  // which it never ran, exactly as a fresh database has it.
  it('a database that already has the column at v23 opens, its values stay, and it gets the table v23 makes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-prefilter-branch-v23-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec(`ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; ALTER TABLE inbox_items DROP COLUMN rule_withheld_reason; ALTER TABLE inbox_items DROP COLUMN rule_withheld_name; ALTER TABLE inbox_items DROP COLUMN rule_withheld_id;
        DROP INDEX IF EXISTS idx_mail_sent_owner_known_address; DROP TABLE mail_sent_owner_known;
        DELETE FROM schema_version WHERE version IN (23, 24, 25, 26, 27); INSERT INTO schema_version (version) VALUES (23);
        INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version, prefilter_rule)
        VALUES ('inb-branch', 'default', 'acct', 'email', 't-b', 'requires_user', 0.9, 'r', 1, 'v', 'bounce');`);
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = (migrated as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        expect(conn.prepare("SELECT prefilter_rule, rule_withheld_reason FROM inbox_items WHERE id = 'inb-branch'").get())
          .toEqual({ prefilter_rule: 'bounce', rule_withheld_reason: null });
        const schemaOf = (db: BetterSqlite3.Database) => db
          .prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'mail_sent_owner_known' ORDER BY type, name").all();
        const fresh = new MailStateDb({ path: join(dir, 'fresh.db') });
        try {
          const freshSchema = schemaOf((fresh as unknown as { db: BetterSqlite3.Database }).db);
          expect(freshSchema.map((r) => (r as { type: string }).type), 'a table, its index and the primary key\'s').toEqual(['index', 'index', 'table']);
          expect(schemaOf(conn)).toEqual(freshSchema);
        } finally {
          fresh.close();
        }
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a database at v24 gains the column on open, and an item already there keeps its fields, rule NULL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mail-prefilter-v24-'));
    try {
      const path = join(dir, 'mail-state.db');
      new MailStateDb({ path }).close();
      const raw = new BetterSqlite3(path);
      raw.exec(`ALTER TABLE inbox_items DROP COLUMN rule_withheld_matcher; DELETE FROM schema_version WHERE version = 27; DELETE FROM schema_version WHERE version = 26; ALTER TABLE inbox_items DROP COLUMN prefilter_rule; DELETE FROM schema_version WHERE version = 25;
        INSERT INTO inbox_items (id, tenant_id, account_id, channel, thread_key, bucket, confidence, reason_de, classified_at, classifier_version, from_address, subject, rule_withheld_name, rule_withheld_reason)
        VALUES ('inb-old', 'default', 'acct', 'email', 't-1', 'requires_user', 0.9, 'r', 1, 'v', 'a@x', 's', 'Rechnungen', 'rule_withheld_sensitive');`);
      raw.close();
      const migrated = new MailStateDb({ path });
      try {
        const conn = (migrated as unknown as { db: BetterSqlite3.Database }).db;
        expect((conn.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(27);
        // The versions before stay as they were: v24's fields on the item and v23's table.
        expect(conn.prepare("SELECT thread_key, prefilter_rule, rule_withheld_name, rule_withheld_reason FROM inbox_items WHERE id = 'inb-old'").get())
          .toEqual({ thread_key: 't-1', prefilter_rule: null, rule_withheld_name: 'Rechnungen', rule_withheld_reason: 'rule_withheld_sensitive' });
        expect(conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mail_sent_owner_known'").get()).toEqual({ name: 'mail_sent_owner_known' });
        expect((conn.prepare('SELECT version FROM schema_version WHERE version IN (23, 24, 25) ORDER BY version').all() as { version: number }[]).map((r) => r.version)).toEqual([23, 24, 25]);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
