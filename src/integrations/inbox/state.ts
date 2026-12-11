// === Inbox state DB — repository for migration v7 tables ===
//
// Sits on top of the same `mail-state.db` connection as `MailStateDb`
// (per the PRD: tables live alongside mail to keep account FK chains sane).
// Callers wire it as:
//
//   const mail = new MailStateDb({ path });
//   const inbox = new InboxStateDb(mail.getConnection());
//
// Tests follow the same pattern with `:memory:`. The MailStateDb owns the
// connection lifecycle — InboxStateDb never closes it.
//
// The audit-log table is deliberately exposed as append-only: this module
// provides `appendAudit()` but no UPDATE/DELETE method, matching the PRD's
// tamper-evidence requirement (`§Threat Model — Audit-Log Tamper-Evidence`).

import type Database from 'better-sqlite3';
import type {
  InboxAuditAction,
  InboxAuditActor,
  InboxAuditEntry,
  InboxBucket,
  InboxChannel,
  InboxItem,
  InboxRule,
  InboxRuleAction,
  InboxRuleMatcherKind,
  InboxRuleSource,
  InboxRuleWithheld,
  InboxRuleWithheldReason,
  InboxUserAction,
} from '../../types/index.js';
import { INBOX_RULE_MATCHER_KINDS, INBOX_RULE_WITHHELD_REASONS } from '../../types/index.js';
import { sanitizeHeader, stripHtmlAndInvisibles } from './classifier/sanitize.js';
import type { PrefilterRule } from '../mail/triage/rules.js';
import { MAX_DESCRIPTION_RULES } from './rule-text.js';

/** Sentinel used in single-user instances. Team-inbox lands in Phase 5+. */
export const DEFAULT_TENANT_ID = 'default';

/** No account left out — the default for the account filters below. */
const NO_ACCOUNTS: ReadonlySet<string> = new Set<string>();

// ── Input shapes ───────────────────────────────────────────────────────────

export interface InboxItemInput {
  tenantId?: string | undefined;
  accountId: string;
  channel: InboxChannel;
  threadKey: string;
  bucket: InboxBucket;
  confidence: number;
  reasonDe: string;
  classifiedAt: Date;
  classifierVersion: string;
  unsnoozeOnReply?: boolean | undefined;
  // ── v11 envelope metadata (PRD-INBOX-PHASE-3) ──────────────────────────
  // Optional so existing tests + dead-letter paths still compile; the
  // writer-layer validation in `envelopeToItemInputFields` logs an
  // audit row when fromAddress/subject are empty but does not block.
  fromAddress?: string | undefined;
  fromName?: string | undefined;
  subject?: string | undefined;
  mailDate?: Date | undefined;
  snippet?: string | undefined;
  messageId?: string | undefined;
  inReplyTo?: string | undefined;
  /** The rule that filed the item (v20). */
  matchedRuleId?: string | undefined;
  /**
   * The prefilter rule the mail met, if any (v25): it lets the classifier's spend be counted per
   * rule, and the inbox tells a delivery failure notice's item by it.
   */
  prefilterRule?: PrefilterRule | undefined;
  /** The rule that named the item but was not applied (v24). Never set with `matchedRuleId`. */
  ruleWithheld?: { id: string; name: string | undefined; reason: InboxRuleWithheldReason; matcherKind: InboxRuleMatcherKind } | undefined;
}

/**
 * v11 envelope → InboxItemInput field projection.
 *
 * Single writer-layer shaping function so all four insert sites (rule
 * fast-path, sensitive-skip, runner.onSuccess, runner.onDeadLetter)
 * project the same envelope shape into the same column shape. Snippet
 * is capped to 200 chars at write-time per PRD §Architecture v11.1.
 *
 * Validation is intentionally non-blocking: empty from/subject log an
 * audit-row `classified_with_empty_metadata` upstream but the row still
 * inserts (preserves the user's right to see *every* item, even ones
 * where the provider gave us mangled headers).
 */
export interface EnvelopeShape {
  from: ReadonlyArray<{ name?: string | undefined; address: string }>;
  subject: string;
  date: Date;
  snippet: string;
  messageId: string | undefined;
  inReplyTo: string | undefined;
}

export function envelopeToItemInputFields(
  env: EnvelopeShape,
): Pick<InboxItemInput,
  'fromAddress' | 'fromName' | 'subject' | 'mailDate' | 'snippet' | 'messageId' | 'inReplyTo'
> {
  // Header values are attacker-controlled. sanitizeHeader strips
  // CR/LF, zero-width, bidi-control, TAGS-plane unicode (PRD threat
  // model §"XSS via subject/from in card render"). Caps mirror RFC
  // 5321 (320 for address) + RFC 5322 (998 for subject).
  const primary = env.from[0];
  const fromAddress = sanitizeHeader(primary?.address, 320);
  const fromNameRaw = sanitizeHeader(primary?.name);
  const fromName = fromNameRaw.length > 0 ? fromNameRaw : undefined;
  const subject = sanitizeHeader(env.subject, 998);
  const snippetRaw = sanitizeHeader(env.snippet, 200);
  return {
    fromAddress,
    fromName,
    subject,
    mailDate: env.date,
    snippet: snippetRaw.length > 0 ? snippetRaw : undefined,
    messageId: env.messageId,
    inReplyTo: env.inReplyTo,
  };
}

export interface InboxAuditInput {
  tenantId?: string | undefined;
  itemId: string;
  action: InboxAuditAction;
  actor: InboxAuditActor;
  /** Pre-serialized JSON snapshot of relevant state. */
  payloadJson: string;
  createdAt?: Date | undefined;
}

export interface InboxRuleInput {
  tenantId?: string | undefined;
  accountId: string;
  matcherKind: InboxRuleMatcherKind;
  matcherValue: string;
  bucket: InboxRule['bucket'];
  action: InboxRuleAction;
  source: InboxRuleSource;
  createdAt?: Date | undefined;
  /** What the rule is called (v20). */
  name?: string | undefined;
}

/** A rule the agent proposes (`inbox_rule_propose`). It waits for the owner: no bucket, action or
 *  source to choose — it can only send mail to `requires_user`, and applies only once confirmed. */
export interface InboxRuleProposal {
  tenantId?: string | undefined;
  accountId: string;
  matcherKind: InboxRuleMatcherKind;
  matcherValue: string;
  name: string;
  runId?: string | undefined;
}

export type ProposeRuleResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'limit'; pending: number }
  | { ok: false; reason: 'description_limit'; descriptions: number };

export type ThreadMessageDirection = 'inbound' | 'outbound' | 'unknown';

export interface ThreadMessageInput {
  tenantId?: string | undefined;
  accountId: string;
  threadKey: string;
  messageId: string;
  inReplyTo?: string | undefined;
  fromAddress: string;
  fromName?: string | undefined;
  /** JSON-encoded recipient array — caller stringifies. */
  toJson?: string | undefined;
  ccJson?: string | undefined;
  subject: string;
  bodyMd?: string | undefined;
  mailDate?: Date | undefined;
  snippet?: string | undefined;
  /** 'inbound' (received), 'outbound' (sent), or 'unknown'. Default 'inbound'. */
  direction?: ThreadMessageDirection | undefined;
  fetchedAt?: Date | undefined;
  /** FK into inbox_items.id when this message is the decision row's mail. */
  inboxItemId?: string | undefined;
  /** Whether it is an automatic reply; absent = not checked (stored as NULL). */
  autoReply?: boolean | undefined;
}

export interface ThreadMessage {
  id: string;
  tenantId: string;
  accountId: string;
  threadKey: string;
  messageId: string;
  inReplyTo: string | undefined;
  fromAddress: string;
  fromName: string | undefined;
  toJson: string | undefined;
  ccJson: string | undefined;
  subject: string;
  bodyMd: string | undefined;
  mailDate: Date | undefined;
  snippet: string | undefined;
  direction: ThreadMessageDirection;
  fetchedAt: Date;
  inboxItemId: string | undefined;
  /** true = automatic reply, false = checked and not one, undefined = not checked. */
  autoReply: boolean | undefined;
}

export interface ListItemsOptions {
  tenantId?: string | undefined;
  bucket?: InboxBucket | undefined;
  /** Default 50, capped at 500 to keep one query bounded. */
  limit?: number | undefined;
  offset?: number | undefined;
  /**
   * Free-text filter (PRD-INBOX-PHASE-3 §"Search-Bar"). LIKE-match across
   * subject, from_address, snippet, reason_de. Trimmed + lower-bounded at
   * length 1; longer than 200 chars is rejected at the handler layer.
   */
  q?: string | undefined;
  /**
   * Invert the snooze filter: return ONLY items with `snooze_until > now`,
   * ordered by wake time ASC. Used by the dedicated "Snoozed" zone the UI
   * shows so users can review + un-snooze deferred items. PR #285 hid
   * snoozed items from all buckets; without a recovery surface they
   * silently vanished.
   *
   * Mutually exclusive with the default snooze-elided behaviour: when set,
   * `bucket` is ignored (snoozed items can be in any bucket).
   */
  snoozedOnly?: boolean | undefined;
  /**
   * Only the items one rule filed (`matched_rule_id`; the rule's name is
   * the topic). Combines with `bucket` and `q`; ignored with `snoozedOnly`.
   */
  ruleId?: string | undefined;
}

// ── Row shapes (camelCase mapped from snake_case columns) ──────────────────

interface ItemRow {
  id: string;
  tenant_id: string;
  account_id: string;
  channel: string;
  thread_key: string;
  bucket: string;
  confidence: number;
  reason_de: string;
  classified_at: number;
  classifier_version: string;
  user_action: string | null;
  user_action_at: number | null;
  draft_id: string | null;
  snooze_until: number | null;
  snooze_condition: string | null;
  unsnooze_on_reply: number;
  // v11 envelope columns — DEFAULT '' on NOT NULL, NULL on the rest
  from_address: string;
  from_name: string | null;
  subject: string;
  mail_date: number | null;
  snippet: string | null;
  message_id: string | null;
  in_reply_to: string | null;
  // v13 reminder columns — 0/null on pre-v13 rows
  notify_on_unsnooze: number;
  notified_at: number | null;
  // v20 — null on items no rule filed
  matched_rule_id: string | null;
  // v24 — null on items no rule was withheld on (and the id null once that rule is deleted)
  rule_withheld_id: string | null;
  rule_withheld_name: string | null;
  rule_withheld_reason: string | null;
  /** v26; NULL on rows from before, which only a description rule withheld. */
  rule_withheld_matcher?: string | null;
  // v25 — null on items whose mail met no prefilter rule
  prefilter_rule: string | null;
}

interface AuditRow {
  id: string;
  tenant_id: string;
  item_id: string;
  action: string;
  actor: string;
  payload_json: string;
  created_at: number;
}

interface RuleRow {
  id: string;
  tenant_id: string;
  account_id: string;
  matcher_kind: string;
  matcher_value: string;
  bucket: string;
  action: string;
  created_at: number;
  source: string;
  // v20
  name: string | null;
  confirmed_at: number | null;
  run_id: string | null;
}

interface ThreadMessageRow {
  id: string;
  tenant_id: string;
  account_id: string;
  thread_key: string;
  message_id: string;
  in_reply_to: string | null;
  from_address: string;
  from_name: string | null;
  to_json: string | null;
  cc_json: string | null;
  subject: string;
  body_md: string | null;
  mail_date: number | null;
  snippet: string | null;
  direction: string;
  fetched_at: number;
  inbox_item_id: string | null;
  auto_reply: number | null;
}

// ── Row → domain mappers ───────────────────────────────────────────────────

function isRuleWithheldReason(value: string): value is InboxRuleWithheldReason {
  return (INBOX_RULE_WITHHELD_REASONS as ReadonlyArray<string>).includes(value);
}

/** The withheld rule of a row; the reason column is the marker (the id is cleared on delete). */
function rowToRuleWithheld(row: ItemRow): InboxRuleWithheld | null {
  const reason = row.rule_withheld_reason;
  if (reason === null || reason === undefined || !isRuleWithheldReason(reason)) return null;
  const kind = row.rule_withheld_matcher ?? null;
  return {
    id: row.rule_withheld_id ?? null,
    name: row.rule_withheld_name ?? null,
    reason,
    matcherKind: kind !== null && (INBOX_RULE_MATCHER_KINDS as ReadonlyArray<string>).includes(kind) ? kind as InboxRuleMatcherKind : null,
  };
}

function rowToItem(row: ItemRow): InboxItem {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    channel: row.channel as InboxChannel,
    threadKey: row.thread_key,
    bucket: row.bucket as InboxBucket,
    confidence: row.confidence,
    reasonDe: row.reason_de,
    classifiedAt: new Date(row.classified_at),
    classifierVersion: row.classifier_version,
    userAction: (row.user_action as InboxUserAction | null) ?? undefined,
    userActionAt: row.user_action_at !== null ? new Date(row.user_action_at) : undefined,
    draftId: row.draft_id ?? undefined,
    snoozeUntil: row.snooze_until !== null ? new Date(row.snooze_until) : undefined,
    snoozeCondition: row.snooze_condition ?? undefined,
    unsnoozeOnReply: row.unsnooze_on_reply === 1,
    fromAddress: row.from_address,
    fromName: row.from_name ?? undefined,
    subject: row.subject,
    mailDate: row.mail_date !== null ? new Date(row.mail_date) : undefined,
    snippet: row.snippet ?? undefined,
    messageId: row.message_id ?? undefined,
    inReplyTo: row.in_reply_to ?? undefined,
    notifyOnUnsnooze: row.notify_on_unsnooze === 1,
    notifiedAt: row.notified_at !== null ? new Date(row.notified_at) : undefined,
    ...(row.matched_rule_id !== null && row.matched_rule_id !== undefined ? { matchedRuleId: row.matched_rule_id } : {}),
    ruleWithheld: rowToRuleWithheld(row),
    ...(row.prefilter_rule !== null ? { prefilterRule: row.prefilter_rule as PrefilterRule } : {}),
  };
}

function rowToAudit(row: AuditRow): InboxAuditEntry {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    itemId: row.item_id,
    action: row.action as InboxAuditAction,
    actor: row.actor as InboxAuditActor,
    payloadJson: row.payload_json,
    createdAt: new Date(row.created_at),
  };
}

function rowToThreadMessage(row: ThreadMessageRow): ThreadMessage {
  const directionRaw = row.direction;
  const direction: ThreadMessageDirection =
    directionRaw === 'inbound' || directionRaw === 'outbound' ? directionRaw : 'unknown';
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    threadKey: row.thread_key,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to ?? undefined,
    fromAddress: row.from_address,
    fromName: row.from_name ?? undefined,
    toJson: row.to_json ?? undefined,
    ccJson: row.cc_json ?? undefined,
    subject: row.subject,
    bodyMd: row.body_md ?? undefined,
    mailDate: row.mail_date !== null ? new Date(row.mail_date) : undefined,
    snippet: row.snippet ?? undefined,
    direction,
    fetchedAt: new Date(row.fetched_at),
    inboxItemId: row.inbox_item_id ?? undefined,
    autoReply: row.auto_reply === null ? undefined : row.auto_reply === 1,
  };
}

function rowToRule(row: RuleRow): InboxRule {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    matcherKind: row.matcher_kind as InboxRuleMatcherKind,
    matcherValue: row.matcher_value,
    bucket: row.bucket as InboxRule['bucket'],
    action: row.action as InboxRuleAction,
    createdAt: new Date(row.created_at),
    source: row.source as InboxRuleSource,
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.confirmed_at !== null ? { confirmedAt: new Date(row.confirmed_at) } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
  };
}

// ── ID generation ──────────────────────────────────────────────────────────

function nextId(prefix: string): string {
  return `${prefix}_${String(Date.now())}_${Math.random().toString(36).slice(2, 10)}`;
}

const MAX_LIST_LIMIT = 500;

/**
 * Defense-in-depth clamp on the cached body. Today's writers are the
 * classifier (snippet, ~500 chars) and the body-refresh adapter (full
 * mail body); the cap keeps single rows bounded. Exported so callers
 * can truncate up-front and keep their reported byte counts honest
 * (rather than discovering after the fact that state silently clipped).
 */
export const MAX_ITEM_BODY_CHARS = 8 * 1024;

/**
 * The classifier version of an item a flagged follow-up raised to "requires you"
 * (`raiseToRequiresUser`): the list shows why it is back while it has this value. The owner's next
 * action or snooze turns it into {@link RAISED_SEEN_CLASSIFIER_VERSION}.
 */
export const RAISED_CLASSIFIER_VERSION = 'sensitive-follow-up';
export const RAISED_SEEN_CLASSIFIER_VERSION = 'sensitive-follow-up:seen';

export class InboxStateDb {
  constructor(private readonly db: Database.Database) {}

  // ── Items ────────────────────────────────────────────────────────────────

  /**
   * Insert an item. The v8 UNIQUE index on `(tenant_id, account_id, thread_key)` keeps one item
   * per thread: a second insert for the same thread writes nothing and returns the existing row's
   * id with `created: false`, so the caller can file its mail into that item instead of writing
   * over it.
   */
  insertItem(input: InboxItemInput): { id: string; created: boolean } {
    // An item is either filed by a rule or names one that was withheld, never both.
    if (input.matchedRuleId !== undefined && input.ruleWithheld !== undefined) {
      throw new Error('insertItem: matchedRuleId and ruleWithheld are exclusive');
    }
    const id = nextId('inb');
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const unsnoozeOnReply = input.unsnoozeOnReply ?? true;
    const result = this.db
      .prepare(
        `INSERT INTO inbox_items (
           id, tenant_id, account_id, channel, thread_key,
           bucket, confidence, reason_de, classified_at, classifier_version,
           unsnooze_on_reply,
           from_address, from_name, subject, mail_date, snippet,
           message_id, in_reply_to, matched_rule_id, prefilter_rule,
           rule_withheld_id, rule_withheld_name, rule_withheld_reason, rule_withheld_matcher
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, account_id, thread_key) DO NOTHING`,
      )
      .run(
        id,
        tenantId,
        input.accountId,
        input.channel,
        input.threadKey,
        input.bucket,
        input.confidence,
        input.reasonDe,
        input.classifiedAt.getTime(),
        input.classifierVersion,
        unsnoozeOnReply ? 1 : 0,
        input.fromAddress ?? '',
        input.fromName ?? null,
        input.subject ?? '',
        input.mailDate?.getTime() ?? null,
        input.snippet ?? null,
        input.messageId ?? null,
        input.inReplyTo ?? null,
        input.matchedRuleId ?? null,
        input.prefilterRule ?? null,
        input.ruleWithheld?.id ?? null,
        input.ruleWithheld?.name ?? null,
        input.ruleWithheld?.reason ?? null,
        input.ruleWithheld?.matcherKind ?? null,
      ) as { changes: number };
    if (result.changes > 0) return { id, created: true };
    // The thread has its item already. Return that row's id.
    const existing = this.db
      .prepare<[string, string, string], { id: string }>(
        `SELECT id FROM inbox_items
         WHERE tenant_id = ? AND account_id = ? AND thread_key = ?`,
      )
      .get(tenantId, input.accountId, input.threadKey);
    if (!existing) {
      throw new Error('insertItem: ON CONFLICT fired but no existing row found');
    }
    return { id: existing.id, created: false };
  }

  /**
   * Atomic insert-item + append-audit in a single transaction. Halves the
   * SQLite fsync cost on the watcher's hot path (each call previously did
   * two separate prepared-statement runs and two journal flushes per mail).
   * The audit is written only when this call created the item: an item that
   * existed already keeps its own verdict's audit (see `insertItem`).
   */
  insertItemWithAudit(item: InboxItemInput, audit: Omit<InboxAuditInput, 'itemId'>): { id: string; created: boolean } {
    const txn = this.db.transaction(() => {
      const inserted = this.insertItem(item);
      if (inserted.created) this.appendAudit({ ...audit, itemId: inserted.id });
      return inserted;
    });
    return txn();
  }

  /**
   * Look up an item by id. Always scoped to a tenant: callers that don't
   * pass one get the default tenant, so single-user installs are
   * unaffected. The `tenant_id` clause is the gate Phase-5 team-inbox
   * needs — without it a request authenticated as tenant A could mutate
   * tenant B's items just by guessing/leaking an id.
   */
  getItem(id: string, tenantId: string = DEFAULT_TENANT_ID): InboxItem | null {
    const row = this.db
      .prepare<[string, string], ItemRow>('SELECT * FROM inbox_items WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId);
    return row ? rowToItem(row) : null;
  }

  /**
   * Resolve the IMAP uid + folder a `mail_reply` needs from a stored RFC
   * message-id. The `processed_mail_messages` table is owned by `MailStateDb`
   * but lives on the SAME connection (see file header), so the inbox reader can
   * bridge an inbox item (message-id) to the uid the mail tools key on without
   * a live IMAP round-trip. Null when the message isn't in the dedup table
   * (pre-classify-window or moved folder) → the caller falls back to mail_search.
   * Null as well for uid 0: a mail kept across a restart while deferred comes back without a uid
   * (`MailStateDb.deferredMail`), and no provider gives out 0.
   */
  getUidByMessageId(accountId: string, messageId: string): { uid: number; folder: string } | null {
    if (!messageId) return null;
    const row = this.db
      .prepare<[string, string], { uid: number; folder: string }>(
        'SELECT uid, folder FROM processed_mail_messages WHERE account_id = ? AND message_id = ? LIMIT 1',
      )
      .get(accountId, messageId);
    return row && row.uid > 0 ? { uid: row.uid, folder: row.folder } : null;
  }

  /**
   * Look up an existing item for `(accountId, threadKey)`. Used by the
   * classifier worker to decide between insert vs re-classify on a known
   * thread (re-classification updates the existing row in a future commit;
   * Phase 1a always inserts).
   */
  findItemByThread(accountId: string, threadKey: string): InboxItem | null {
    const row = this.db
      .prepare<[string, string], ItemRow>(
        'SELECT * FROM inbox_items WHERE account_id = ? AND thread_key = ? ORDER BY classified_at DESC LIMIT 1',
      )
      .get(accountId, threadKey);
    return row ? rowToItem(row) : null;
  }

  /**
   * Look up the item whose source message has this RFC Message-ID — the bridge
   * the outbound-reply reconcile (`onOutboundSent`) uses to find the item a sent
   * reply answers. Keyed on message-id ALONE (NOT account): a Message-ID is
   * globally unique, and a reply can legitimately go out from a different
   * account than the one the mail was received on (mail_reply's smart
   * reply-from), so account-scoping here would silently MISS the item. Newest
   * -first if a re-classify ever duplicates a message-id across rows.
   */
  findItemByMessageId(messageId: string): InboxItem | null {
    if (!messageId) return null;
    const row = this.db
      .prepare<[string], ItemRow>(
        'SELECT * FROM inbox_items WHERE message_id = ? ORDER BY classified_at DESC LIMIT 1',
      )
      .get(messageId);
    return row ? rowToItem(row) : null;
  }

  /**
   * The item whose thread holds a message with this Message-ID — a later message of the thread,
   * not the one the item was filed from (`findItemByMessageId` covers that). Keyed on the
   * Message-ID alone, for the same reason: a reply can leave from another account.
   */
  findItemByThreadMessageId(messageId: string, preferAccountId?: string): InboxItem | null {
    if (!messageId) return null;
    // The same message can sit in two accounts' threads (a customer wrote to both). The account
    // the reply leaves from is the likelier one, so it wins; otherwise the newest item.
    const row = this.db
      .prepare<[string, string], ItemRow>(
        `SELECT i.* FROM inbox_thread_messages t
           JOIN inbox_items i
             ON i.tenant_id = t.tenant_id AND i.account_id = t.account_id AND i.thread_key = t.thread_key
          WHERE t.message_id = ?
          ORDER BY (i.account_id = ?) DESC, i.classified_at DESC LIMIT 1`,
      )
      .get(messageId, preferAccountId ?? '');
    return row ? rowToItem(row) : null;
  }

  /**
   * The item of this account and tenant that a mail answers, by a Message-ID the mail names as
   * its parent: the item's own mail or a message the thread store holds for it (a follow-up).
   * Unlike the two lookups above this one is scoped to the account and tenant: the Message-ID
   * comes from the sender's headers, and a mail must not join a thread it was not delivered into.
   * Only called for a server without thread ids, where an item filed from a mail with a
   * Message-ID has that Message-ID as its thread key; the query seeks the indexed thread key and
   * also requires the Message-ID, so an item keyed otherwise (a mail without one) is never named.
   */
  findItemByParentMessageId(accountId: string, messageId: string, tenantId: string = DEFAULT_TENANT_ID): InboxItem | null {
    if (!messageId) return null;
    const own = this.db
      .prepare<[string, string, string, string], ItemRow>(
        'SELECT * FROM inbox_items WHERE tenant_id = ? AND account_id = ? AND thread_key = ? AND message_id = ? LIMIT 1',
      )
      .get(tenantId, accountId, messageId, messageId);
    if (own) return rowToItem(own);
    const inThread = this.db
      .prepare<[string, string, string], ItemRow>(
        `SELECT i.* FROM inbox_thread_messages t
           JOIN inbox_items i
             ON i.tenant_id = t.tenant_id AND i.account_id = t.account_id AND i.thread_key = t.thread_key
          WHERE t.tenant_id = ? AND t.account_id = ? AND t.message_id = ?
          ORDER BY i.classified_at DESC LIMIT 1`,
      )
      .get(tenantId, accountId, messageId);
    return inThread ? rowToItem(inThread) : null;
  }

  /** Whether the thread store already holds this message for this account. */
  hasThreadMessage(tenantId: string, accountId: string, messageId: string): boolean {
    const row = this.db
      .prepare<[string, string, string], { n: number }>(
        'SELECT 1 AS n FROM inbox_thread_messages WHERE tenant_id = ? AND account_id = ? AND message_id = ? LIMIT 1',
      )
      .get(tenantId, accountId, messageId);
    return row !== undefined;
  }

  /**
   * Open a `replied` item again (a new message came into its thread). Only a `replied` item: an
   * archived one keeps the user's choice, and so does a snooze: whether a reply wakes it is the
   * user's `unsnooze_on_reply`, which the hook applies before this. The item takes the new message's date and
   * moves to the top of its list: lists sort by `classified_at`, and the row shows `mail_date`, so
   * a reopened item with the first mail's dates would sit far down with an old date. Neither
   * column is read as "when the classifier ran" anywhere else. Returns whether the row changed.
   */
  reopenReplied(id: string, tenantId: string, mailDate: Date, at: Date = new Date()): boolean {
    const result = this.db
      .prepare<[number, number, string, string], unknown>(
        `UPDATE inbox_items SET user_action = NULL, user_action_at = NULL, mail_date = ?, classified_at = ?
          WHERE id = ? AND tenant_id = ? AND user_action = 'replied'`,
      )
      .run(mailDate.getTime(), at.getTime(), id, tenantId) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Brings an item back to where the owner sees it, for a flagged message that arrived in its
   * thread: "requires you", no user action, not snoozed, with the message's date at the top of its
   * list. Only ever raises: an item that is open in "requires you" already is left alone, so the
   * same state reached twice writes nothing. Returns whether the row changed.
   */
  raiseToRequiresUser(id: string, tenantId: string, mailDate: Date, at: Date = new Date()): boolean {
    const now = at.getTime();
    const result = this.db
      .prepare<[number, number, string, string, number], unknown>(
        `UPDATE inbox_items
            SET bucket = 'requires_user', user_action = NULL, user_action_at = NULL,
                snooze_until = NULL, snooze_condition = NULL, notify_on_unsnooze = 0,
                classifier_version = '${RAISED_CLASSIFIER_VERSION}',
                mail_date = ?, classified_at = ?
          WHERE id = ? AND tenant_id = ?
            AND NOT (bucket = 'requires_user' AND user_action IS NULL
                     AND (snooze_until IS NULL OR snooze_until <= ?))`,
      )
      .run(mailDate.getTime(), now, id, tenantId, now) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Brings an item to "requires you" for a mail of its thread whose own verdict needs the owner,
   * filed after the item was created by another mail of the thread: no user action, not snoozed.
   * The item keeps its own reason, classifier version and mail date, so it never shows another
   * mail's verdict under its own sender; the joined mail's verdict is in its audit entry. Only ever
   * raises, as `raiseToRequiresUser`. Returns whether the row changed.
   */
  raiseForJoinedMail(id: string, tenantId: string, at: Date = new Date()): boolean {
    const now = at.getTime();
    const result = this.db
      .prepare<[number, string, string, number], unknown>(
        `UPDATE inbox_items
            SET bucket = 'requires_user', user_action = NULL, user_action_at = NULL,
                snooze_until = NULL, snooze_condition = NULL, notify_on_unsnooze = 0,
                classified_at = ?
          WHERE id = ? AND tenant_id = ?
            AND NOT (bucket = 'requires_user' AND user_action IS NULL
                     AND (snooze_until IS NULL OR snooze_until <= ?))`,
      )
      .run(now, id, tenantId, now) as { changes: number };
    return result.changes > 0;
  }

  /**
   * v11 thread-walk: all items sharing a thread_key, newest-first.
   *
   * PRD-INBOX-PHASE-3 §"Reading-Pane + Thread API" — `MailProvider.search`
   * does not accept `{threadKey}`, so we fall back to local SQL siblings
   * keyed off the v11 `message_id` + `thread_key` columns. Older messages
   * pre-classify-window are not in `inbox_items` at all; callers surface
   * that as `partial: true` to the UI.
   *
   * Capped at 50 per call to keep one query bounded; the Reading-Pane
   * thread block respects the same cap.
   */
  listItemsByThreadKey(
    accountId: string,
    threadKey: string,
    opts: { tenantId?: string | undefined; limit?: number | undefined } = {},
  ): ReadonlyArray<InboxItem> {
    const tenantId = opts.tenantId ?? DEFAULT_TENANT_ID;
    const limit = clampLimit(opts.limit ?? 50);
    const rows = this.db
      .prepare<[string, string, string, number], ItemRow>(
        `SELECT * FROM inbox_items
         WHERE tenant_id = ? AND account_id = ? AND thread_key = ?
         ORDER BY mail_date DESC, classified_at DESC
         LIMIT ?`,
      )
      .all(tenantId, accountId, threadKey, limit);
    return rows.map(rowToItem);
  }

  /**
   * v11 backfill writer: update envelope columns on an existing row,
   * keyed by (tenant_id, account_id, thread_key). Used by the
   * operator-driven backfill endpoint to fill in pre-v11 rows whose
   * NOT NULL columns default to '' until provider.list re-runs.
   *
   * Returns true when exactly one row was updated, false when no row
   * matched the key tuple. The endpoint counts updated vs missed so the
   * operator can see how many threads on the instance pre-date v11.
   */
  updateItemEnvelopeByThreadKey(
    accountId: string,
    threadKey: string,
    fields: {
      fromAddress: string;
      fromName: string | undefined;
      subject: string;
      mailDate: Date | undefined;
      snippet: string | undefined;
      messageId: string | undefined;
      inReplyTo: string | undefined;
    },
    tenantId: string = DEFAULT_TENANT_ID,
  ): boolean {
    this._updateItemEnvelopeStmt ??= this.db.prepare(
      `UPDATE inbox_items
       SET from_address = ?, from_name = ?, subject = ?,
           mail_date = ?, snippet = ?, message_id = ?, in_reply_to = ?
       WHERE tenant_id = ? AND account_id = ? AND thread_key = ?`,
    );
    const result = this._updateItemEnvelopeStmt.run(
      fields.fromAddress,
      fields.fromName ?? null,
      fields.subject,
      fields.mailDate?.getTime() ?? null,
      fields.snippet ?? null,
      fields.messageId ?? null,
      fields.inReplyTo ?? null,
      tenantId,
      accountId,
      threadKey,
    ) as { changes: number };
    return result.changes > 0;
  }
  private _updateItemEnvelopeStmt: Database.Statement | undefined;

  /**
   * Wrap N envelope-metadata UPDATEs in a single SQLite transaction so
   * a 200-row backfill is one fsync instead of 200. Exposed narrowly
   * for the backfill module — keeps the generic `runInTransaction`
   * helper off the public surface until the second caller arrives.
   */
  runBackfillMetadataBatch(fn: () => void): void {
    const txn = this.db.transaction(fn);
    txn();
  }

  /**
   * Generic transaction wrapper. Used by callers that need to pair a state
   * mutation with its audit row atomically (so an audit-write failure
   * rolls back the state change, and vice versa). better-sqlite3 catches
   * exceptions and rolls back; the return value flows through.
   */
  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Queue listing for the UI. Defaults to most-recently-classified-first
   * within a bucket, falling back to all buckets when `bucket` is omitted.
   */
  listItems(opts: ListItemsOptions = {}): ReadonlyArray<InboxItem> {
    const tenantId = opts.tenantId ?? DEFAULT_TENANT_ID;
    const limit = clampLimit(opts.limit ?? 50);
    const offset = Math.max(0, opts.offset ?? 0);
    // Snoozed items re-appear automatically once snooze_until <= now — no
    // waker job required.
    const now = Date.now();

    // ── Snoozed-only branch ─────────────────────────────────────────────
    // The default queue elides snoozed items so they don't clutter the
    // active zones. The Snoozed tab needs the inverse: ONLY items still
    // sleeping, ordered by wake time so the user sees what's coming up
    // first. Search still applies. Bucket is intentionally ignored —
    // snoozed items can live in any bucket and the user wants to see
    // all of them in one place.
    if (opts.snoozedOnly === true) {
      const q = opts.q?.trim() ?? '';
      const useSearch = q.length > 0;
      const qPattern = useSearch ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : '';
      const rows = useSearch
        ? this.db
            .prepare<[string, number, string, string, string, string, number, number], ItemRow>(
              `SELECT * FROM inbox_items
               WHERE tenant_id = ?
                 AND snooze_until IS NOT NULL AND snooze_until > ?
                 AND (subject LIKE ? ESCAPE '\\' OR from_address LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR reason_de LIKE ? ESCAPE '\\')
               ORDER BY snooze_until ASC
               LIMIT ? OFFSET ?`,
            )
            .all(tenantId, now, qPattern, qPattern, qPattern, qPattern, limit, offset)
        : this.db
            .prepare<[string, number, number, number], ItemRow>(
              `SELECT * FROM inbox_items
               WHERE tenant_id = ?
                 AND snooze_until IS NOT NULL AND snooze_until > ?
               ORDER BY snooze_until ASC
               LIMIT ? OFFSET ?`,
            )
            .all(tenantId, now, limit, offset);
      return rows.map(rowToItem);
    }

    // ── One rule's items ────────────────────────────────────────────────
    // Built from parts rather than as a seventh hand-written variant: every value is a bound
    // parameter, and the clauses are the same ones the variants below use.
    if (opts.ruleId !== undefined) {
      const where = ['tenant_id = ?', 'matched_rule_id = ?', '(snooze_until IS NULL OR snooze_until <= ?)'];
      const params: Array<string | number> = [tenantId, opts.ruleId, now];
      if (opts.bucket) {
        where.push('bucket = ?');
        params.push(opts.bucket);
      }
      const rq = opts.q?.trim() ?? '';
      if (rq.length > 0) {
        const p = `%${rq.replace(/[\\%_]/g, '\\$&')}%`;
        where.push(`(subject LIKE ? ESCAPE '\\' OR from_address LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR reason_de LIKE ? ESCAPE '\\')`);
        params.push(p, p, p, p);
      }
      params.push(limit, offset);
      const ruleRows = this.db
        .prepare<Array<string | number>, ItemRow>(
          `SELECT * FROM inbox_items WHERE ${where.join(' AND ')} ORDER BY classified_at DESC LIMIT ? OFFSET ?`,
        )
        .all(...params);
      return ruleRows.map(rowToItem);
    }

    // PRD §"Search-Bar": LIKE-match across subject/from/snippet/reason.
    // SQLite LIKE is case-insensitive on ASCII (default LIKE collation);
    // diacritic-folding is a Phase 5 improvement when search becomes a
    // hot path. `%` and `_` are wildcards — we escape them via ESCAPE
    // so a user typing "30% off" doesn't match every row.
    const q = opts.q?.trim() ?? '';
    const useSearch = q.length > 0;
    const qPattern = useSearch ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : '';
    type ItemRowQ = ItemRow;
    let rows: ItemRowQ[];
    if (opts.bucket) {
      rows = useSearch
        ? this.db
            .prepare<[string, string, number, string, string, string, string, number, number], ItemRowQ>(
              `SELECT * FROM inbox_items
               WHERE tenant_id = ? AND bucket = ?
                 AND (snooze_until IS NULL OR snooze_until <= ?)
                 AND (subject LIKE ? ESCAPE '\\' OR from_address LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR reason_de LIKE ? ESCAPE '\\')
               ORDER BY classified_at DESC
               LIMIT ? OFFSET ?`,
            )
            .all(tenantId, opts.bucket, now, qPattern, qPattern, qPattern, qPattern, limit, offset)
        : this.db
            .prepare<[string, string, number, number, number], ItemRowQ>(
              `SELECT * FROM inbox_items
               WHERE tenant_id = ? AND bucket = ?
                 AND (snooze_until IS NULL OR snooze_until <= ?)
               ORDER BY classified_at DESC
               LIMIT ? OFFSET ?`,
            )
            .all(tenantId, opts.bucket, now, limit, offset);
    } else {
      rows = useSearch
        ? this.db
            .prepare<[string, number, string, string, string, string, number, number], ItemRowQ>(
              `SELECT * FROM inbox_items
               WHERE tenant_id = ?
                 AND (snooze_until IS NULL OR snooze_until <= ?)
                 AND (subject LIKE ? ESCAPE '\\' OR from_address LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR reason_de LIKE ? ESCAPE '\\')
               ORDER BY classified_at DESC
               LIMIT ? OFFSET ?`,
            )
            .all(tenantId, now, qPattern, qPattern, qPattern, qPattern, limit, offset)
        : this.db
            .prepare<[string, number, number, number], ItemRowQ>(
              `SELECT * FROM inbox_items
               WHERE tenant_id = ?
                 AND (snooze_until IS NULL OR snooze_until <= ?)
               ORDER BY classified_at DESC
               LIMIT ? OFFSET ?`,
            )
            .all(tenantId, now, limit, offset);
    }
    return rows.map(rowToItem);
  }

  /**
   * Per-bucket counts for the queue badges in the header. Buckets without
   * any item are returned as 0 so the consumer never has to special-case.
   */
  /**
   * Cheap existence check used by the cold-start gate: if any item already
   * exists for an account, the backfill iterator has run at least once and
   * a fresh re-credential of the same account should not trigger a second
   * provider.list() pull.
   */
  hasAnyItemForAccount(accountId: string, tenantId: string = DEFAULT_TENANT_ID): boolean {
    const row = this.db
      .prepare<[string, string], { c: number }>(
        `SELECT COUNT(*) AS c FROM inbox_items WHERE tenant_id = ? AND account_id = ? LIMIT 1`,
      )
      .get(tenantId, accountId);
    return (row?.c ?? 0) > 0;
  }

  countItemsByBucket(
    tenantId: string = DEFAULT_TENANT_ID,
    excludeAccounts: ReadonlySet<string> = NO_ACCOUNTS,
  ): Record<InboxBucket, number> {
    // Mirrors listItems' snooze filter AND the client-side `!userAction`
    // filter applied in InboxView.svelte. Without the user_action exclusion
    // the badge sticks at the pre-archive number because SQL counts every
    // row regardless of whether the user already archived / replied /
    // marked-unhandled it.
    const now = Date.now();
    const rows = this.db
      .prepare<[string, number, string], { bucket: string; c: number }>(
        `SELECT bucket, COUNT(*) as c FROM inbox_items
         WHERE tenant_id = ?
           AND (snooze_until IS NULL OR snooze_until <= ?)
           AND user_action IS NULL
           AND account_id NOT IN (SELECT value FROM json_each(?))
         GROUP BY bucket`,
      )
      .all(tenantId, now, JSON.stringify([...excludeAccounts]));
    const counts: Record<InboxBucket, number> = {
      requires_user: 0,
      draft_ready: 0,
      auto_handled: 0,
    };
    for (const row of rows) {
      if (row.bucket in counts) {
        counts[row.bucket as InboxBucket] = row.c;
      }
    }
    return counts;
  }

  /**
   * The open items of one bucket, the rows `countItemsByBucket` counts: not snoozed, no user
   * action, outside `excludeAccounts`. Newest classification first, as `listItems` orders.
   */
  listOpenItems(opts: {
    tenantId?: string | undefined;
    bucket: InboxBucket;
    limit: number;
    offset: number;
    excludeAccounts?: ReadonlySet<string> | undefined;
    /** Only the items this rule filed. */
    ruleId?: string | undefined;
  }): ReadonlyArray<InboxItem> {
    const ruleId = opts.ruleId ?? null;
    const rows = this.db
      .prepare<[string, string, number, string | null, string | null, string, number, number], ItemRow>(
        `SELECT * FROM inbox_items
         WHERE tenant_id = ? AND bucket = ?
           AND (snooze_until IS NULL OR snooze_until <= ?)
           AND user_action IS NULL
           AND (? IS NULL OR matched_rule_id = ?)
           AND account_id NOT IN (SELECT value FROM json_each(?))
         ORDER BY classified_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(
        opts.tenantId ?? DEFAULT_TENANT_ID,
        opts.bucket,
        Date.now(),
        ruleId,
        ruleId,
        JSON.stringify([...(opts.excludeAccounts ?? NO_ACCOUNTS)]),
        clampLimit(opts.limit),
        Math.max(0, opts.offset),
      );
    return rows.map(rowToItem);
  }

  /**
   * Count of items currently snoozed (snooze_until > now). Surfaced as a
   * badge on the dedicated Snoozed zone tab so the user can see at a
   * glance how many decisions they've deferred. Phase 4 replaces this
   * with the broader Pending zone covering snooze + reminders.
   */
  countSnoozedItems(tenantId: string = DEFAULT_TENANT_ID): number {
    const now = Date.now();
    const row = this.db
      .prepare<[string, number], { c: number }>(
        `SELECT COUNT(*) AS c FROM inbox_items
         WHERE tenant_id = ?
           AND snooze_until IS NOT NULL AND snooze_until > ?`,
      )
      .get(tenantId, now);
    return row?.c ?? 0;
  }

  // ── v11.3 bulk-action UNDO stack ──────────────────────────────────────

  /**
   * Append per-item UNDO log row inside a bulk operation. Caller writes
   * one of these per affected item, all sharing the same `bulkId` so
   * `undoBulkActionLog(bulkId)` can reverse them in one transaction.
   *
   * `priorUserAction` snapshots the row's prior state so UNDO can
   * restore it (an item the user previously archived, then mass-archived,
   * stays archived after UNDO — preserves the audit-meaningful state).
   */
  insertBulkActionLog(input: {
    tenantId?: string | undefined;
    bulkId: string;
    itemId: string;
    priorUserAction: InboxUserAction | null;
    priorUserActionAt: Date | null;
    action: InboxUserAction;
    performedAt?: Date | undefined;
  }): string {
    const id = nextId('iul');
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const performedAt = input.performedAt ?? new Date();
    this.db
      .prepare(
        `INSERT INTO inbox_user_action_log (
           id, tenant_id, bulk_id, item_id,
           prior_user_action, prior_user_action_at,
           action, performed_at, undone_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        tenantId,
        input.bulkId,
        input.itemId,
        input.priorUserAction ?? null,
        input.priorUserActionAt?.getTime() ?? null,
        input.action,
        performedAt.getTime(),
      );
    return id;
  }

  /**
   * Flip `undone_at` on every active row sharing `bulkId` and reverse
   * each `inbox_items.user_action` back to its `prior_user_action`.
   * Returns the count of items reverted. Idempotent — a second call
   * sees `undone_at IS NOT NULL` and is a no-op.
   *
   * `withinMs` enforces the time-window: rows whose `performed_at` is
   * older than `now - withinMs` are NOT reverted; callers surface this
   * as 410 Gone to the UI.
   */
  undoBulkAction(bulkId: string, now: Date = new Date(), withinMs: number = 60_000): number {
    return this.undoBulkActionCounted(bulkId, now, withinMs).total;
  }

  /**
   * {@link undoBulkAction} with what it did: `total` log rows taken, `reverted` items put back,
   * `skipped` items left as they are because they changed since the bulk action.
   */
  undoBulkActionCounted(
    bulkId: string,
    now: Date = new Date(),
    withinMs: number = 60_000,
  ): { total: number; reverted: number; skipped: number } {
    const earliest = now.getTime() - withinMs;
    const rows = this.db
      .prepare<[string, number], { id: string; tenant_id: string; item_id: string; prior_user_action: string | null; prior_user_action_at: number | null; action: string }>(
        `SELECT id, tenant_id, item_id, prior_user_action, prior_user_action_at, action
         FROM inbox_user_action_log
         WHERE bulk_id = ? AND undone_at IS NULL AND performed_at >= ?`,
      )
      .all(bulkId, earliest);
    if (rows.length === 0) return { total: 0, reverted: 0, skipped: 0 };
    const undoMs = now.getTime();
    const flipUndone = this.db.prepare(
      `UPDATE inbox_user_action_log SET undone_at = ? WHERE id = ?`,
    );
    // Only an item still as the bulk action left it: one that changed since (a flagged message
    // brought it back to "requires you") is not put back out of view.
    const restoreAction = this.db.prepare(
      `UPDATE inbox_items SET user_action = ?, user_action_at = ? WHERE id = ? AND user_action IS ?`,
    );
    let reverted = 0;
    const txn = this.db.transaction(() => {
      for (const row of rows) {
        flipUndone.run(undoMs, row.id);
        const r = restoreAction.run(
          row.prior_user_action,
          row.prior_user_action_at,
          row.item_id,
          row.action,
        ) as { changes: number };
        reverted += r.changes;
        // The item's audit says it was put back: the action log is pruned after minutes, and a
        // later count of the mail since the owner last dealt with the thread reads the audit.
        if (r.changes > 0) {
          this.appendAudit({
            tenantId: row.tenant_id,
            itemId: row.item_id,
            action: 'undo',
            actor: 'user',
            payloadJson: JSON.stringify({ intent: 'bulk_undo', bulk_id: bulkId, undid: row.action, restored: row.prior_user_action }),
            createdAt: now,
          });
        }
      }
    });
    txn();
    return { total: rows.length, reverted, skipped: rows.length - reverted };
  }

  /**
   * Recent un-done bulks for the operator's UNDO menu. PRD §"UNDO-Toast
   * UX spec": "Route change → toasts dismiss but bulks stay undoable
   * from `/api/inbox/undo/recent` (the menu in InboxView header)".
   */
  listRecentBulks(
    tenantId: string = DEFAULT_TENANT_ID,
    withinMs: number = 60_000,
    limit: number = 5,
    now: Date = new Date(),
  ): ReadonlyArray<{ bulkId: string; action: InboxUserAction; performedAt: Date; itemCount: number }> {
    const earliest = now.getTime() - withinMs;
    const rows = this.db
      .prepare<[string, number, number], { bulk_id: string; action: string; performed_at: number; item_count: number }>(
        `SELECT bulk_id, action, MAX(performed_at) AS performed_at, COUNT(*) AS item_count
         FROM inbox_user_action_log
         WHERE tenant_id = ? AND undone_at IS NULL AND performed_at >= ?
         GROUP BY bulk_id
         ORDER BY performed_at DESC
         LIMIT ?`,
      )
      .all(tenantId, earliest, limit);
    return rows.map((r) => ({
      bulkId: r.bulk_id,
      action: r.action as InboxUserAction,
      performedAt: new Date(r.performed_at),
      itemCount: r.item_count,
    }));
  }

  /**
   * Cleanup task driven by `tasks` cron `inbox_action_log_prune`
   * (PRD §"Cleanup"). Drops rows older than `olderThanMs` regardless
   * of `undone_at` — they're no longer undoable and have served their
   * audit purpose via the parallel `inbox_audit_log` append-only stream.
   */
  pruneOldBulkActionLog(olderThanMs: number = 5 * 60 * 1000, now: Date = new Date()): number {
    const threshold = now.getTime() - olderThanMs;
    const result = this.db
      .prepare(`DELETE FROM inbox_user_action_log WHERE performed_at < ?`)
      .run(threshold) as { changes: number };
    return result.changes;
  }

  /**
   * Record a user action on an item. Pass `action: null` to revert (the
   * UNDO path) — that also clears `user_action_at`. Scoped to tenant so
   * cross-tenant id-guessing can't archive someone else's items.
   */
  updateUserAction(
    id: string,
    action: InboxUserAction | null,
    at: Date | null = new Date(),
    tenantId: string = DEFAULT_TENANT_ID,
  ): boolean {
    const result = this.db
      .prepare<[string | null, number | null, string | null, string, string], unknown>(
        // The owner's next action ends the "back here" of a raised item (`RAISED_CLASSIFIER_VERSION`).
        `UPDATE inbox_items SET user_action = ?, user_action_at = ?,
           classifier_version = CASE WHEN ? IS NOT NULL AND classifier_version = '${RAISED_CLASSIFIER_VERSION}'
             THEN '${RAISED_SEEN_CLASSIFIER_VERSION}' ELSE classifier_version END
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(action, action === null ? null : (at ?? new Date()).getTime(), action, id, tenantId) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Set or clear the snooze. Passing `until = null` clears the snooze
   * fields atomically — used by the auto-unsnooze-on-reply path. Scoped
   * to tenant.
   *
   * On clear (until=null) we deliberately do NOT touch `unsnooze_on_reply`.
   * The previous version rewrote it to the default `true` whenever the
   * snooze was cleared, which left the column with misleading data on a
   * cleared row (the flag should only matter while a snooze is active,
   * and a future audit grep over `unsnooze_on_reply = 1` would otherwise
   * surface phantom intent). We zero `notify_on_unsnooze` on clear since
   * a manual un-snooze shouldn't leave a reminder primed to re-fire.
   */
  setSnooze(
    id: string,
    until: Date | null,
    condition: string | null,
    unsnoozeOnReply: boolean = true,
    notifyOnUnsnooze: boolean = false,
    tenantId: string = DEFAULT_TENANT_ID,
  ): boolean {
    // Two branches because the SQL column set differs: clear-snooze leaves
    // unsnooze_on_reply alone, set-snooze writes it.
    if (until === null) {
      const result = this.db
        .prepare<[string, string], unknown>(
          `UPDATE inbox_items
           SET snooze_until = NULL, snooze_condition = NULL, notify_on_unsnooze = 0
           WHERE id = ? AND tenant_id = ?`,
        )
        .run(id, tenantId) as { changes: number };
      return result.changes > 0;
    }
    const result = this.db
      .prepare<[number, string | null, number, number, string, string], unknown>(
        `UPDATE inbox_items
         SET snooze_until = ?, snooze_condition = ?, unsnooze_on_reply = ?, notify_on_unsnooze = ?,
             classifier_version = CASE WHEN classifier_version = '${RAISED_CLASSIFIER_VERSION}'
               THEN '${RAISED_SEEN_CLASSIFIER_VERSION}' ELSE classifier_version END
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(
        until.getTime(),
        condition,
        unsnoozeOnReply ? 1 : 0,
        notifyOnUnsnooze ? 1 : 0,
        id,
        tenantId,
      ) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Items whose reminder is due to fire — `snooze_until <= now` AND the
   * notify flag is set AND the most recent fire (`notified_at`) is older
   * than the current snooze. The last condition prevents a re-snooze of
   * a previously-notified item from re-firing the stale reminder.
   *
   * Capped at `limit` to bound a single poller tick — backlog spills to
   * the next tick rather than flooding the notification channel.
   */
  listReminderWakeable(now: Date = new Date(), limit: number = 50): ReadonlyArray<InboxItem> {
    const rows = this.db
      .prepare<[number, number], ItemRow>(
        `SELECT * FROM inbox_items
         WHERE notify_on_unsnooze = 1
           AND snooze_until IS NOT NULL
           AND snooze_until <= ?
           AND user_action IS NULL
           AND (notified_at IS NULL OR notified_at < snooze_until)
         ORDER BY snooze_until ASC
         LIMIT ?`,
      )
      .all(now.getTime(), limit);
    return rows.map(rowToItem);
  }

  /**
   * Recent items from the same sender — used by the Mail-Context-Sidebar's
   * "Recent Threads" section. Excludes the currently-open item to avoid
   * showing the user the thread they're already reading. Case-insensitive
   * match on `from_address` because envelope casing isn't normalised at
   * write time.
   */
  listRecentByFromAddress(
    fromAddress: string,
    opts: { excludeItemId?: string | undefined; limit?: number | undefined; tenantId?: string | undefined } = {},
  ): ReadonlyArray<InboxItem> {
    const tenantId = opts.tenantId ?? DEFAULT_TENANT_ID;
    const limit = clampLimit(opts.limit ?? 5);
    const exclude = opts.excludeItemId ?? '';
    const rows = this.db
      .prepare<[string, string, string, number], ItemRow>(
        `SELECT * FROM inbox_items
         WHERE tenant_id = ?
           AND LOWER(from_address) = LOWER(?)
           AND id != ?
         ORDER BY COALESCE(mail_date, classified_at) DESC, classified_at DESC
         LIMIT ?`,
      )
      .all(tenantId, fromAddress, exclude, limit);
    return rows.map(rowToItem);
  }

  /**
   * Active mail-anchored reminders from the same sender — pending
   * snoozes with `notify_on_unsnooze = 1` that haven't been actioned.
   * Used by the sidebar so the user sees "you set a reminder for this
   * contact" alongside their current thread.
   */
  listActiveRemindersByFromAddress(
    fromAddress: string,
    opts: { excludeItemId?: string | undefined; limit?: number | undefined; tenantId?: string | undefined } = {},
  ): ReadonlyArray<InboxItem> {
    const tenantId = opts.tenantId ?? DEFAULT_TENANT_ID;
    const limit = clampLimit(opts.limit ?? 5);
    const exclude = opts.excludeItemId ?? '';
    const rows = this.db
      .prepare<[string, string, string, number], ItemRow>(
        `SELECT * FROM inbox_items
         WHERE tenant_id = ?
           AND LOWER(from_address) = LOWER(?)
           AND id != ?
           AND notify_on_unsnooze = 1
           AND snooze_until IS NOT NULL
           AND user_action IS NULL
         ORDER BY snooze_until ASC
         LIMIT ?`,
      )
      .all(tenantId, fromAddress, exclude, limit);
    return rows.map(rowToItem);
  }

  /** Stamp the fire time so the same wake-up doesn't re-emit. Scoped to tenant. */
  markReminderNotified(
    id: string,
    when: Date = new Date(),
    tenantId: string = DEFAULT_TENANT_ID,
  ): boolean {
    const result = this.db
      .prepare<[number, string, string], unknown>(
        `UPDATE inbox_items SET notified_at = ? WHERE id = ? AND tenant_id = ?`,
      )
      .run(when.getTime(), id, tenantId) as { changes: number };
    return result.changes > 0;
  }

  // ── Settings (KV, v15) ──────────────────────────────────────────────────

  /**
   * Read a per-user inbox preference. Returns the raw stored string or
   * the supplied fallback when the key is absent. Single-tenant deploy —
   * no `tenant_id` filter today; if multi-user-per-instance ever lands
   * the table grows a tenant column at the same time.
   */
  getSetting(key: string, fallback: string | null = null): string | null {
    const row = this.db
      .prepare<[string], { value: string }>(
        `SELECT value FROM inbox_settings WHERE key = ?`,
      )
      .get(key);
    return row?.value ?? fallback;
  }

  /** Upsert a setting. */
  setSetting(key: string, value: string): void {
    this.db
      .prepare<[string, string, number], unknown>(
        `INSERT INTO inbox_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }

  // ── Audit (append-only) ──────────────────────────────────────────────────

  /** Append an audit entry. There is intentionally no update or delete API. */
  appendAudit(input: InboxAuditInput): string {
    const id = nextId('aud');
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const createdAt = (input.createdAt ?? new Date()).getTime();
    this.db
      .prepare(
        `INSERT INTO inbox_audit_log (id, tenant_id, item_id, action, actor, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, tenantId, input.itemId, input.action, input.actor, input.payloadJson, createdAt);
    return id;
  }

  /**
   * The categories the sensitive check found in an item's own mail, from its audit: every branch
   * that files a flagged mail records them there. A reader withholds the item's mail by this, and a
   * push names no sender or subject for it.
   */
  sensitiveCategoriesAtIngest(item: Pick<InboxItem, 'id' | 'tenantId'>): string[] {
    const found = new Set<string>();
    for (const entry of this.listAuditForItem(item.id, item.tenantId)) {
      let payload: unknown;
      try { payload = JSON.parse(entry.payloadJson); } catch { continue; }
      const cats = (payload as { sensitive_categories?: unknown } | null)?.sensitive_categories;
      if (Array.isArray(cats)) for (const c of cats) if (typeof c === 'string' && c.length > 0) found.add(c);
    }
    return [...found];
  }

  listAuditForItem(
    itemId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): ReadonlyArray<InboxAuditEntry> {
    // Secondary sort by SQLite's implicit rowid (monotonic insert order)
    // keeps ordering stable when two audits land in the same millisecond.
    // The string `id` column embeds a random suffix so it isn't safe as a
    // secondary key.
    const rows = this.db
      .prepare<[string, string], AuditRow>(
        'SELECT * FROM inbox_audit_log WHERE item_id = ? AND tenant_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(itemId, tenantId);
    return rows.map(rowToAudit);
  }

  // ── v12 thread messages (per-message Reading-Pane storage) ─────────────

  /**
   * Insert a per-message thread row. ON CONFLICT DO NOTHING by
   * `(tenant_id, account_id, message_id)` so the same message arriving
   * via classify + backfill (or simultaneous watcher races) collapses
   * to a single row.
   *
   * Returns the inserted (or existing) row's id so callers can wire
   * future references. `inboxItemId` is the FK to `inbox_items` for
   * the row that owns this thread's bucket-decision; null for messages
   * we haven't seen as an inbox_items insert yet (sibling messages).
   */
  insertThreadMessage(input: ThreadMessageInput): string {
    const id = nextId('itm');
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    // Defense-in-depth body sanitisation (PRD §Threat Model "XSS via
    // body in Reading-Pane"); mirrors saveItemBody's strip pass.
    const sanitizedBody = input.bodyMd !== undefined
      ? stripHtmlAndInvisibles(input.bodyMd)
      : null;
    // ON CONFLICT preserves the existing row but upgrades any field
    // whose new value is more informative (longer body, non-null
    // mail_date, etc.). Defends the snippet-then-fullbody flow where
    // backfill might seed a row before runner.onSuccess gets the
    // classifier body.
    this._insertThreadMessageStmt ??= this.db.prepare(
      `INSERT INTO inbox_thread_messages (
         id, tenant_id, account_id, thread_key,
         message_id, in_reply_to,
         from_address, from_name, to_json, cc_json,
         subject, body_md, mail_date, snippet,
         direction, fetched_at, inbox_item_id, auto_reply
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, account_id, message_id) DO UPDATE SET
         body_md = CASE
           WHEN excluded.body_md IS NOT NULL
             AND length(excluded.body_md) > length(COALESCE(inbox_thread_messages.body_md, ''))
           THEN excluded.body_md
           ELSE inbox_thread_messages.body_md
         END,
         snippet = COALESCE(NULLIF(excluded.snippet, ''), inbox_thread_messages.snippet),
         mail_date = COALESCE(excluded.mail_date, inbox_thread_messages.mail_date),
         inbox_item_id = COALESCE(excluded.inbox_item_id, inbox_thread_messages.inbox_item_id),
         auto_reply = COALESCE(excluded.auto_reply, inbox_thread_messages.auto_reply)`,
    );
    // ON CONFLICT DO UPDATE always reports `changes > 0` (insert or
    // update path), so we drop the result and query for the canonical
    // id by `(tenant_id, account_id, message_id)` — the UNIQUE key
    // that the conflict clause guards.
    this._insertThreadMessageStmt.run(
      id,
      tenantId,
      input.accountId,
      input.threadKey,
      input.messageId,
      input.inReplyTo ?? null,
      input.fromAddress,
      input.fromName ?? null,
      input.toJson ?? null,
      input.ccJson ?? null,
      input.subject,
      sanitizedBody,
      input.mailDate?.getTime() ?? null,
      input.snippet ?? null,
      input.direction ?? 'inbound',
      (input.fetchedAt ?? new Date()).getTime(),
      input.inboxItemId ?? null,
      input.autoReply === undefined ? null : input.autoReply ? 1 : 0,
    );
    this._selectThreadMessageIdByMsgIdStmt ??= this.db.prepare<[string, string, string], { id: string }>(
      `SELECT id FROM inbox_thread_messages
       WHERE tenant_id = ? AND account_id = ? AND message_id = ?`,
    );
    const existing = this._selectThreadMessageIdByMsgIdStmt.get(tenantId, input.accountId, input.messageId);
    return existing?.id ?? id;
  }
  private _insertThreadMessageStmt: Database.Statement | undefined;
  private _selectThreadMessageIdByMsgIdStmt: Database.Statement<[string, string, string], { id: string }> | undefined;

  /**
   * All messages in a thread, newest-first. Cap mirrors the Reading-Pane
   * thread-history limit (50) per PRD §"Reading-Pane + Thread API".
   */
  listThreadMessages(
    accountId: string,
    threadKey: string,
    opts: { tenantId?: string | undefined; limit?: number | undefined } = {},
  ): ReadonlyArray<ThreadMessage> {
    const tenantId = opts.tenantId ?? DEFAULT_TENANT_ID;
    const limit = clampLimit(opts.limit ?? 50);
    const rows = this.db
      .prepare<[string, string, string, number], ThreadMessageRow>(
        `SELECT * FROM inbox_thread_messages
         WHERE tenant_id = ? AND account_id = ? AND thread_key = ?
         ORDER BY mail_date DESC, fetched_at DESC
         LIMIT ?`,
      )
      .all(tenantId, accountId, threadKey, limit);
    return rows.map(rowToThreadMessage);
  }

  /**
   * Single-message lookup by message_id. Used when /full needs the
   * body of the specific message an inbox_items row points at.
   */
  getThreadMessageByMessageId(
    accountId: string,
    messageId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): ThreadMessage | null {
    const row = this.db
      .prepare<[string, string, string], ThreadMessageRow>(
        `SELECT * FROM inbox_thread_messages
         WHERE tenant_id = ? AND account_id = ? AND message_id = ?`,
      )
      .get(tenantId, accountId, messageId);
    return row ? rowToThreadMessage(row) : null;
  }

  // ── Item bodies (lazy cache for the reading-pane body refresh) ─────────

  /**
   * Fetch the cached mail body for an item, or null when nothing has been
   * cached yet. CASCADE on inbox_items delete keeps the cache row from
   * outliving its owner — see migration v10.
   */
  getItemBody(itemId: string): { bodyMd: string; fetchedAt: Date; source: string } | null {
    const row = this.db
      .prepare<[string], { body_md: string; fetched_at: number; source: string }>(
        `SELECT body_md, fetched_at, source FROM inbox_item_bodies WHERE item_id = ?`,
      )
      .get(itemId);
    return row
      ? { bodyMd: row.body_md, fetchedAt: new Date(row.fetched_at), source: row.source }
      : null;
  }

  /**
   * Upsert the cached body. `INSERT OR REPLACE` so a refetch (user
   * explicitly asks "reload from server") overwrites the stored row
   * without a separate delete step.
   *
   * Defense-in-depth: HTML is stripped + invisible chars removed via
   * sanitizeBody before persistence (PRD-INBOX-PHASE-3 §Threat Model
   * "XSS via body in Reading-Pane"). The classifier prompt path already
   * feeds plaintext; this is the second line of defense for a future
   * full-body refresh path that might forward provider.fetch().html.
   * The body is then clamped to MAX_ITEM_BODY_CHARS so cold-start
   * backfill of multi-MB messages cannot bloat the table.
   */
  saveItemBody(
    itemId: string,
    bodyMd: string,
    source: string,
    fetchedAt: Date = new Date(),
  ): { bodyMd: string; bytesWritten: number; clampedAtCacheLayer: boolean } {
    const sanitized = stripHtmlAndInvisibles(bodyMd);
    const clampedAtCacheLayer = sanitized.length > MAX_ITEM_BODY_CHARS;
    const clamped = clampedAtCacheLayer ? sanitized.slice(0, MAX_ITEM_BODY_CHARS) : sanitized;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO inbox_item_bodies (item_id, body_md, fetched_at, source)
         VALUES (?, ?, ?, ?)`,
      )
      .run(itemId, clamped, fetchedAt.getTime(), source);
    return {
      bodyMd: clamped,
      bytesWritten: Buffer.byteLength(clamped, 'utf8'),
      clampedAtCacheLayer,
    };
  }

  // ── Rules ────────────────────────────────────────────────────────────────

  /**
   * A rule the owner makes. It is confirmed as it is made: the only producer is the owner-only
   * route. A rule the agent proposes goes through {@link proposeRule} instead and waits.
   */
  insertRule(input: InboxRuleInput): string {
    const id = nextId('rul');
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    const createdAt = (input.createdAt ?? new Date()).getTime();
    this.db
      .prepare(
        `INSERT INTO inbox_rules (id, tenant_id, account_id, matcher_kind, matcher_value, bucket, action, created_at, source, name, confirmed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        input.accountId,
        input.matcherKind,
        input.matcherValue,
        input.bucket,
        input.action,
        createdAt,
        input.source,
        input.name ?? null,
        createdAt,
      );
    return id;
  }

  /**
   * A rule the agent proposes: unconfirmed, `requires_user`, source `agent`, with the proposing run.
   * At most `maxPending` unconfirmed rules per account — counted and inserted under one write lock,
   * so two runs cannot both pass the count.
   */
  proposeRule(input: InboxRuleProposal, maxPending: number, at: Date = new Date()): ProposeRuleResult {
    const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
    return this.db.transaction((): ProposeRuleResult => {
      const { n } = this.db
        .prepare<[string, string], { n: number }>(
          'SELECT COUNT(*) AS n FROM inbox_rules WHERE tenant_id = ? AND account_id = ? AND confirmed_at IS NULL',
        )
        .get(tenantId, input.accountId) as { n: number };
      if (n >= maxPending) return { ok: false, reason: 'limit', pending: n };
      if (input.matcherKind === 'matches_description') {
        const descriptions = this.countRulesOfKind(input.accountId, 'matches_description', tenantId);
        if (descriptions >= MAX_DESCRIPTION_RULES) return { ok: false, reason: 'description_limit', descriptions };
      }
      const id = nextId('rul');
      this.db
        .prepare(
          `INSERT INTO inbox_rules (id, tenant_id, account_id, matcher_kind, matcher_value, bucket, action, created_at, source, name, confirmed_at, run_id)
           VALUES (?, ?, ?, ?, ?, 'requires_user', 'show', ?, 'agent', ?, NULL, ?)`,
        )
        .run(id, tenantId, input.accountId, input.matcherKind, input.matcherValue, at.getTime(), input.name, input.runId ?? null);
      return { ok: true, id };
    }).immediate();
  }

  /** Rules the agent proposed that wait for the owner's confirmation, over all accounts of a tenant. */
  countPendingRules(tenantId: string = DEFAULT_TENANT_ID): number {
    const { n } = this.db
      .prepare<[string], { n: number }>(
        'SELECT COUNT(*) AS n FROM inbox_rules WHERE tenant_id = ? AND confirmed_at IS NULL',
      )
      .get(tenantId) as { n: number };
    return n;
  }

  /** The same waiting rules, per account of the tenant; an account with none is left out. */
  countPendingRulesByAccount(tenantId: string = DEFAULT_TENANT_ID): Record<string, number> {
    const rows = this.db
      .prepare<[string], { account_id: string; n: number }>(
        'SELECT account_id, COUNT(*) AS n FROM inbox_rules WHERE tenant_id = ? AND confirmed_at IS NULL GROUP BY account_id ORDER BY account_id',
      )
      .all(tenantId);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.account_id] = r.n;
    return out;
  }

  /** How many rules of one kind an account has, waiting ones included. */
  countRulesOfKind(accountId: string, kind: InboxRuleMatcherKind, tenantId: string = DEFAULT_TENANT_ID): number {
    const { n } = this.db
      .prepare<[string, string, string], { n: number }>(
        'SELECT COUNT(*) AS n FROM inbox_rules WHERE tenant_id = ? AND account_id = ? AND matcher_kind = ?',
      )
      .get(tenantId, accountId, kind) as { n: number };
    return n;
  }

  /** The owner confirms a waiting rule. True when the rule exists; confirming it again keeps the
   *  first confirmation's time, so a retried click is not "not found". */
  confirmRule(id: string, tenantId: string = DEFAULT_TENANT_ID, at: Date = new Date()): boolean {
    const result = this.db
      .prepare('UPDATE inbox_rules SET confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ? AND tenant_id = ?')
      .run(at.getTime(), id, tenantId) as { changes: number };
    return result.changes > 0;
  }

  /** The rules that apply: confirmed ones only, in the order they were confirmed (the first match
   *  wins). A proposal confirmed today ranks after an owner rule made yesterday, though it was
   *  proposed before it; an owner's rule is confirmed when it is made. */
  listConfirmedRulesForAccount(
    accountId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): ReadonlyArray<InboxRule> {
    const rows = this.db
      .prepare<[string, string], RuleRow>(
        `SELECT * FROM inbox_rules
         WHERE tenant_id = ? AND account_id = ? AND confirmed_at IS NOT NULL
         ORDER BY confirmed_at ASC, created_at ASC, rowid ASC`,
      )
      .all(tenantId, accountId);
    return rows.map(rowToRule);
  }

  /** Every rule of an account, waiting ones included — what the owner's rule view lists. */
  listRulesForAccount(
    accountId: string,
    tenantId: string = DEFAULT_TENANT_ID,
  ): ReadonlyArray<InboxRule> {
    const rows = this.db
      .prepare<[string, string], RuleRow>(
        `SELECT * FROM inbox_rules
         WHERE tenant_id = ? AND account_id = ?
         ORDER BY created_at ASC`,
      )
      .all(tenantId, accountId);
    return rows.map(rowToRule);
  }

  /** Deletes a rule and clears it from the items it filed; its name stays in their audit. On the
   *  items it was withheld on, its id is cleared and its name and the reason stay. */
  deleteRule(id: string, tenantId: string = DEFAULT_TENANT_ID): boolean {
    return this.db.transaction((): boolean => {
      const result = this.db
        .prepare('DELETE FROM inbox_rules WHERE id = ? AND tenant_id = ?')
        .run(id, tenantId) as { changes: number };
      if (result.changes === 0) return false;
      this.db
        .prepare('UPDATE inbox_items SET matched_rule_id = NULL WHERE tenant_id = ? AND matched_rule_id = ?')
        .run(tenantId, id);
      this.db
        .prepare('UPDATE inbox_items SET rule_withheld_id = NULL WHERE tenant_id = ? AND rule_withheld_id = ?')
        .run(tenantId, id);
      return true;
    })();
  }
}

function clampLimit(n: number): number {
  if (n <= 0) return 50;
  return Math.min(MAX_LIST_LIMIT, n);
}
