// === Unified Inbox types ===
//
// Source of truth for the channel-aware Inbox introduced in PRD-UNIFIED-INBOX
// Phase 1a. Schema lives in `core/src/integrations/mail/state.ts` migration v7;
// these types are the in-memory shape exchanged between the classifier worker,
// the `/api/inbox/*` HTTP layer, and the web-ui store.
//
// Single-user instances use the literal 'default' tenant_id. Team-inbox lands
// in Phase 5+ without a schema change.

import type { PrefilterRule } from '../integrations/mail/triage/rules.js';

export type InboxChannel = 'email';

/**
 * Classifier verdict for a thread.
 * - `requires_user`: visible in "Needs You" zone — user must decide/reply
 * - `draft_ready`:   visible in "Drafted for You" — draft generated lazily on click
 * - `auto_handled`:  collapsed "Handled Today" — archived/marked-read; UNDO available
 *
 * There is no `noise` bucket: a newsletter domain's mail is filed as
 * `auto_handled` without an LLM call, and nothing is dropped unseen.
 */
export type InboxBucket = 'requires_user' | 'draft_ready' | 'auto_handled';

/**
 * Terminal user disposition on an item, or null while still pending.
 * Drives zone membership and undo eligibility.
 */
export type InboxUserAction = 'archived' | 'replied' | 'snoozed' | 'unhandled';

export type InboxAuditAction =
  | 'classified'
  | 'archived'
  | 'replied'
  | 'snoozed'
  | 'undo'
  | 'unsnoozed_on_reply'
  | 'reopened_on_reply'
  | 'raised_on_sensitive_follow_up'
  /** A flagged follow-up on an item already open in "requires you": nothing raised, the flag noted. */
  | 'sensitive_follow_up_kept_open'
  /** A mail filed into its thread's item after that item was created by another mail of the
   *  thread: its own verdict, and whether that verdict raised the item to "requires you". */
  | 'joined_thread'
  | 'rule_applied'
  | 'generation_requested';

export type InboxAuditActor = 'classifier' | 'user' | 'rule_engine' | 'system';

/** `matches_description`: a description in words ("Mahnungen"), checked by a model in the runner
 *  before the classifier; the others are checked in the hook without a model. */
export type InboxRuleMatcherKind = 'from' | 'subject_contains' | 'list_id' | 'matches_description';

export const INBOX_RULE_MATCHER_KINDS: ReadonlyArray<InboxRuleMatcherKind> = ['from', 'subject_contains', 'list_id', 'matches_description'];

export type InboxRuleAction = 'archive' | 'mark_read' | 'label' | 'show';

/** How a rule entered the system — proactive threshold suggestion, chat-issued, or proposed by
 *  the agent (`inbox_rule_propose`), which the owner confirms before it applies. */
export type InboxRuleSource = 'proactive_threshold' | 'on_demand' | 'agent';

export interface InboxItem {
  id: string;
  tenantId: string;
  accountId: string;
  channel: InboxChannel;
  /** Stable per-channel thread identifier — `gmail:<threadId>` or `imap:<msgid-hash>`. */
  threadKey: string;
  bucket: InboxBucket;
  /** 0–1 classifier confidence. < 0.7 routes to `requires_user`. */
  confidence: number;
  /** One-line German summary of why this item matters. */
  reasonDe: string;
  classifiedAt: Date;
  /** Enables selective re-classify when the prompt or model changes. */
  classifierVersion: string;
  userAction: InboxUserAction | undefined;
  userActionAt: Date | undefined;
  /**
   * Vestigial since v16 retired the autonomous draft store (replying moved
   * into chat). The column survives but is always null — kept on the type
   * so existing readers compile; drop it once nothing references it.
   */
  draftId: string | undefined;
  snoozeUntil: Date | undefined;
  /** Free-form condition snapshot, e.g. `if_no_reply_by:2026-05-15`. */
  snoozeCondition: string | undefined;
  /** When true, sender's reply during a snooze brings the item back immediately. */
  unsnoozeOnReply: boolean;
  // ── v11 envelope metadata (PRD-INBOX-PHASE-3-UX-COMPLETE) ──────────────
  // Pre-v11 rows expose `''` for fromAddress/subject and `undefined` for
  // the optional fields until the operator-driven backfill endpoint
  // re-runs provider.list and fills them in place.
  fromAddress: string;
  fromName: string | undefined;
  subject: string;
  /** envelope.date.getTime() at watcher-hook time. Null for pre-v11 rows. */
  mailDate: Date | undefined;
  /** ≤200-char preview from envelope.snippet — cheap card preview without body fetch. */
  snippet: string | undefined;
  /** RFC 5322 Message-ID. Enables local SQL thread-walk via in_reply_to. */
  messageId: string | undefined;
  /** Parent Message-ID for sibling reverse-lookup. */
  inReplyTo: string | undefined;
  // ── v13 reminder fields ────────────────────────────────────────────────
  /** When true, the reminder poller fires a notification at unsnooze time
   *  instead of silently resurfacing. Set via setSnooze with the flag. */
  notifyOnUnsnooze: boolean;
  /** Last time the poller emitted a notification for this item. Used so a
   *  re-snooze + unsnooze of the same item doesn't re-fire the stale
   *  reminder — only fires when the current snooze_until > notified_at. */
  notifiedAt: Date | undefined;
  /** The rule that filed this item (v20); cleared when the rule is deleted. */
  matchedRuleId?: string | undefined;
  /**
   * The rule that named this item but was not applied (v24), or null when none was withheld.
   * Always set on an item read from the store; optional so hand-built items compile.
   */
  ruleWithheld?: InboxRuleWithheld | null | undefined;
  /**
   * Mail that came into the thread after this item's own mail, while the item is open: how many,
   * and the newest one's date, sender name (left out when that mail reads as sensitive) and
   * thread-message row id. Set by the inbox API on the items it returns, absent when there is none;
   * the item's reason and subject still describe its own mail.
   */
  followUps?: InboxItemFollowUps | undefined;
  /**
   * The prefilter rule the item's own mail met, absent when none did. `'bounce'`: the item was
   * created by a delivery failure notice. A raise leaves it as it is (it rewrites the classifier
   * version), so it tells such an item at any time.
   */
  prefilterRule?: PrefilterRule | undefined;
  /**
   * For an item created by a delivery failure notice: the newest mail of its thread that came
   * after the notice (`followUpsOf`), which the list row shows in place of the notice. Set by the
   * inbox API on the items it returns, absent when there is none. Display only: every other field
   * still describes the item's own mail, the notice.
   */
  shown?: InboxItemShown | undefined;
}

/**
 * See {@link InboxItem.shown}. All fields come from the same stored thread message. When that mail
 * reads as sensitive, or the intake check flagged it, the name and subject are left out.
 */
export interface InboxItemShown {
  /** The stored thread message's row id, as {@link InboxItemFollowUps.latestMessageId} names one. */
  id: string;
  fromAddress: string;
  fromName?: string | undefined;
  subject?: string | undefined;
  /** RFC 5322 Message-ID of the shown mail. */
  messageId: string;
  /** ISO date of the shown mail, absent when not known. */
  mailDate?: string | undefined;
  sensitive: boolean;
}

/** See {@link InboxItem.followUps}. */
export interface InboxItemFollowUps {
  count: number;
  /** ISO date of the newest follow-up, absent when its date is not known. */
  latestAt: string | undefined;
  latestFromName: string | undefined;
  latestMessageId: string;
}

/**
 * Why a rule that named a mail was not applied, so the mail is shown instead:
 * - `rule_withheld_sensitive`: the rule would have filed a sensitive mail as handled.
 * - `rule_withheld_classifier`: a description rule would have filed the mail as handled, and the
 *   classifier does not see it as handled; the classifier's verdict stands.
 * - `rule_withheld_unchecked`: as before, but the classifier's check could not run.
 * - `forwarded_by_person`: the rule would have filed a mail a person forwarded as handled.
 */
export type InboxRuleWithheldReason =
  | 'rule_withheld_sensitive'
  | 'rule_withheld_classifier'
  | 'rule_withheld_unchecked'
  | 'forwarded_by_person';

export const INBOX_RULE_WITHHELD_REASONS: ReadonlyArray<InboxRuleWithheldReason> = [
  'rule_withheld_sensitive',
  'rule_withheld_classifier',
  'rule_withheld_unchecked',
  'forwarded_by_person',
];

/** A rule withheld on an item, as it was when it was withheld. */
export interface InboxRuleWithheld {
  /** Null once the rule is deleted. */
  id: string | null;
  /** The rule's name when it was withheld; kept when the rule is renamed or deleted. Null when it had none. */
  name: string | null;
  reason: InboxRuleWithheldReason;
  /**
   * What the rule matched: `matches_description` for a rule on a description; `from` for a rule
   * on a sender the receiving server did not confirm, `list_id` for a rule on a list-id, each
   * withheld because the classifier did not agree or could not check;
   * any kind, `subject_contains` included, for a rule withheld because the mail looked sensitive.
   * Null on items from before it was kept: a description rule the classifier overruled or could
   * not check, or a rule of any kind on a sensitive mail.
   */
  matcherKind: InboxRuleMatcherKind | null;
}

export interface InboxAuditEntry {
  id: string;
  tenantId: string;
  itemId: string;
  action: InboxAuditAction;
  actor: InboxAuditActor;
  /** Snapshot payload as JSON string — bucket, confidence, llm_call_id, prev_state, etc. */
  payloadJson: string;
  createdAt: Date;
}

export interface InboxRule {
  id: string;
  tenantId: string;
  accountId: string;
  matcherKind: InboxRuleMatcherKind;
  matcherValue: string;
  /** Bucket the rule promotes the matched mail into. */
  bucket: Extract<InboxBucket, 'auto_handled' | 'requires_user'>;
  action: InboxRuleAction;
  createdAt: Date;
  source: InboxRuleSource;
  /** What the rule is called — the topic of the items it files. Absent on rules from before v20. */
  name?: string | undefined;
  /** When the owner confirmed it; absent while a proposed rule waits. Only confirmed rules apply. */
  confirmedAt?: Date | undefined;
  /** The run that proposed it (`source: 'agent'`). */
  runId?: string | undefined;
}
