// === MailContext — everything the engine needs to run mail ===
//
// One cohesive bundle the Engine holds as a single field:
//   stateDb      — SQLite (dedup + accounts)
//   credStore    — vault-backed per-account credentials
//   registry     — accountId → live MailProvider map (used by tools)
//   watcher      — multi-account polling orchestrator
//
// The lifecycle:
//   new MailContext(stateDb, credStore)
//   await ctx.init()              // loads accounts + instantiates providers
//   await ctx.addAccount(config, creds)  // runtime add
//   await ctx.removeAccount(id)
//   const result = await ctx.testAccount(id)
//   await ctx.close()             // closes all providers + stops watcher
//
// The MailContext exposes `tools()` that returns the 5 ToolEntry objects,
// backed by its registry. Engine registers them on its own ToolRegistry.

import type { ToolEntry } from '../../types/index.js';
import type { InboxBucket, InboxItem, InboxUserAction } from '../../types/inbox.js';
import type { GoogleAuth } from '../google/google-auth.js';
import { detachedRunner, type DetachedRunner } from '../../core/detached-context.js';
import { SCOPES } from '../google/scopes.js';
import type { MailCredentialBackend } from './auth/app-password.js';
import { MailCredentialStore, vaultKeyForAccount } from './auth/app-password.js';
import { InboundMailDeferred } from './inbound-deferred.js';
import { ImapSmtpProvider } from './providers/imap-smtp.js';
import { OAuthGmailProvider } from './providers/oauth-gmail.js';
import {
  MailError,
  isReceiveOnlyType,
  personaFor,
  type MailAccountConfig,
  type MailAccountType,
  type MailAuthType,
  type MailEnvelope,
  type MailErrorCode,
  type MailProvider,
  type MailSendInput,
  type MailSendResult,
} from './provider.js';
import type { MailStateDb, MailFollowup } from './state.js';
import type { NotificationMessage } from '../../core/notification-router.js';
import { createMailTools, InMemoryMailRegistry } from './tools/index.js';
import { MailWatcher, type MailWatcherHandler } from './watch.js';
import { googleFetch } from '../../core/connector-egress.js';
import { inArrivalOrder, parentMessageIds } from './thread-key.js';

/** Most From addresses of one inbound mail a waiting follow-up is matched against. */
const MAX_REPLY_SENDERS = 5;

/**
 * The waits before each sync the liveness reconcile queues while the Google mailbox is out of step
 * with the credential. Three tries, then a slow sync every `GOOGLE_SLOW_SYNC_INTERVAL_MS`.
 */
export const GOOGLE_SYNC_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];

/**
 * The wait between two slow syncs of a Google mailbox once the bounded retries are spent. They run
 * only while the mailbox is out of step with the credential.
 */
export const GOOGLE_SLOW_SYNC_INTERVAL_MS = 15 * 60_000;

/**
 * What the Google row reports while its mailbox is out of step after a failed profile lookup. One
 * fixed sentence: never the provider's error text, never an address.
 */
export const GOOGLE_MAILBOX_UNCHECKED_MESSAGE = 'lynox could not check the Google mailbox yet. It keeps trying, at first within a few minutes and then every 15 minutes.';

/** The Google credential mail reads, resolved per use; an instance is taken as a fixed resolver. */
export type MailGoogleAuthSource = GoogleAuth | (() => GoogleAuth | null) | null;

/** What a Google mailbox attach is bound to (`_attachGoogleMailbox`). */
interface GoogleAttachTicket {
  /** The generation the caller started under, read before its first await. */
  readonly generation: number;
  /** The address the current credential's token resolved (the Gmail profile). */
  readonly resolvedAddress: string;
  /** The id of a row the caller inserted for this attach, deleted if the attach does not happen. */
  readonly insertedRowId: string | null;
  /** No account held the default when the row was resolved: the row takes it once it is attached. */
  readonly claimDefault: boolean;
}

/** The Google row the boot migration resolved: the profile's address, and whether it inserted the row. */
interface GoogleRowResolved {
  readonly address: string;
  readonly insertedRowId: string | null;
  readonly claimDefault: boolean;
}

export interface MailContextOptions {
  /**
   * Whether a Google token is held: in the vault or by the credential. Decides whether the owner's
   * removal of the Google mailbox is recorded (see `removeAccount`). The engine passes its own
   * predicate, which also sees a vault token no credential took; without one the credential is
   * asked.
   */
  googleTokenHeld?: (() => boolean) | undefined;
}

export interface AddAccountInput {
  config: MailAccountConfig;
  credentials: { user: string; pass: string };
}

export interface TestAccountResult {
  ok: boolean;
  error?: string | undefined;
  code?: string | undefined;
  /**
   * Which leg failed, so the caller can say so instead of guessing. Absent on
   * success and on failures that precede either connection (unknown account,
   * missing credentials).
   */
  stage?: 'imap' | 'smtp' | undefined;
  /**
   * Which legs were actually exercised. `smtp: false` on a passing result means
   * the account type is receive-only and the send path was deliberately not
   * probed — not that it was probed and passed.
   */
  checked?: { imap: boolean; smtp: boolean } | undefined;
}

/** Safe projection used by the HTTP layer — no secrets. */
function lastErrorField(e: { code: MailErrorCode; at: string; message?: string } | null): { lastError?: { code: MailErrorCode; at: string; message?: string } } {
  return e ? { lastError: e } : {};
}

export interface MailAccountView {
  id: string;
  displayName: string;
  address: string;
  preset: string;
  imap: { host: string; port: number; secure: boolean };
  smtp: { host: string; port: number; secure: boolean };
  /** True if credentials for this account are present in the vault. */
  hasCredentials: boolean;
  /** True if this account is currently the default. */
  isDefault: boolean;
  /** Semantic role — drives tone, auto-reply policy, and receive-only block. */
  type: MailAccountType;
  /** Auth/transport flavor — UI uses this to pick the right edit form. */
  authType: MailAuthType;
  /** Resolved persona (custom override or type default). */
  persona: string;
  /** True if this type is hard-blocked from sending. */
  receiveOnly: boolean;
  /**
   * Why this account is present but not working, when that is the case.
   *
   * `needs_mailbox_scope`: the row is a Google mailbox and the connected grant
   * carries no Gmail read scope. Without this the card shows an account that
   * silently does nothing, which reads as a bug in lynox rather than as a
   * permission the connection never asked for.
   */
  warning?: 'needs_mailbox_scope' | undefined;
  /**
   * The last background polling error, while it lasts: only the code and when it
   * started, never the provider's raw message. The UI turns the code into text.
   * A Google row whose profile lookup failed carries one fixed `message` instead
   * (`GOOGLE_MAILBOX_UNCHECKED_MESSAGE`).
   */
  lastError?: { code: MailErrorCode; at: string; message?: string } | undefined;
}

/**
 * Default no-op watcher handler — Phase 0 just dedups and discards. Phase 1
 * wires this to classification + notifications.
 */
const DEFAULT_HANDLER: MailWatcherHandler = async () => { /* no-op */ };

// ── MailHooks — extension points for CRM / tasks / notifications ───────────
//
// Phase 0.2 ships the INTERFACE with empty defaults. Phase 2 wires the real
// implementations in `engine.ts` that delegate to CRM (src/core/crm.ts),
// TaskManager (src/core/task-manager.ts), and NotificationRouter.
//
// The interface is intentionally minimal — hooks only fire at well-defined
// points and carry the minimum context needed. No LLM calls inside hooks;
// those happen at the layer that constructs the hook call (the watcher, the
// agent, or a Phase-1 classifier).

export interface ContactDiscoveryDecision {
  action: 'create' | 'ask' | 'skip';
  reason?: string | undefined;
}

export interface DealSignal {
  accountId: string;
  threadKey: string | undefined;
  signal: 'proposal_sent' | 'acceptance_received' | 'refusal_received' | 'deadline_set';
  detail: string;
}

export interface OutboundContext {
  input: MailSendInput;
  result: MailSendResult;
  isReply: boolean;
  originalMessageId?: string | undefined;
  /**
   * Thread key of the replied-to message (`resolveThreadKey` of the original
   * envelope). Lets the inbox reconcile fall back to a thread-key match when
   * the original mail carried no Message-ID — `originalMessageId` is then
   * absent and a message-id lookup can't fire.
   */
  originalThreadKey?: string | undefined;
}

export interface MailHooks {
  /**
   * Fires for every fresh (post-dedup) inbound envelope. A hook that cannot
   * take the mail now throws `InboundMailDeferred`; the batch then stays unseen.
   */
  onInboundMail?: (accountId: string, envelope: MailEnvelope) => Promise<void>;

  /** Fires after a successful mail_send or mail_reply. */
  onOutboundSent?: (accountId: string, ctx: OutboundContext) => Promise<void>;

  /**
   * Fires when a pending follow-up's reminder_at has passed. The hook is
   * expected to create a task, notify the user, or both. The follow-up is
   * marked 'reminded' before this fires so reminders never duplicate.
   */
  onFollowupDue?: (followup: MailFollowup) => Promise<void>;

  /** Fires when a pending follow-up was resolved because a reply arrived. */
  onFollowupResolved?: (followup: MailFollowup, replyEnvelope: MailEnvelope) => Promise<void>;

  /**
   * Fires when an inbound mail comes from an unknown sender that the per-
   * type default policy (see PER_TYPE_CRM_DEFAULTS) considers worth tracking.
   * Returns 'create' / 'ask' / 'skip'. The default default is 'ask' so the
   * user is always in the loop.
   */
  onContactDiscovered?: (accountId: string, address: string, context: MailEnvelope) => Promise<ContactDiscoveryDecision>;

  /** Fires when classification detects a deal-related signal (Phase 1+). */
  onDealSignalDetected?: (signal: DealSignal) => Promise<void>;

  /**
   * Fires after a freshly added account has been registered, credentials
   * stored, and the provider attached to the watcher. Used by the
   * unified-inbox bootstrap to trigger a cold-start backfill pass — the
   * caller MUST NOT block addAccount on this hook, so it is invoked
   * fire-and-forget. Hook implementations should never throw; any error
   * should surface through their own observability surface.
   */
  onAccountAdded?: (accountId: string, provider: MailProvider) => Promise<void>;

  /**
   * Not an event but a read: what the inbox classifier made of a thread, keyed as the
   * watcher keys it (`resolveThreadKey`), or null when it has no item for it (inbox off,
   * not yet classified, filtered as noise). The inbox keeps one item per thread and drops
   * later mails of a known thread as duplicates, so a lookup by a single message would miss
   * every mail after the first. `mail_triage` shows the verdict next to each message, so the
   * chat answers from the same verdict as the inbox instead of judging a 200-character
   * snippet again. Synchronous and must not throw.
   */
  inboxLabelOf?: (accountId: string, threadKey: string) => InboxLabel | null;

  /**
   * Not an event but a read: the inbox store as `inbox_read` sees it, the same rows the inbox
   * view shows (`GET /api/inbox/counts`, `/items`, `/items/:id/full`, `/items/:id/thread`).
   * Absent while the inbox is off. Wired with the runtime and replaced when it is rebuilt.
   */
  inboxReader?: InboxReader;
  /**
   * Not an event but a write: a rule the agent proposes (`inbox_rule_propose`). It waits for the
   * owner and applies only once confirmed. Absent while the inbox is off.
   */
  inboxRuleProposer?: InboxRuleProposer;
}

/** What `inbox_rule_propose` may do: file one waiting rule, nothing else. */
export interface InboxRuleProposer {
  propose(input: {
    accountId: string;
    matcherKind: 'from' | 'subject_contains' | 'matches_description';
    matcherValue: string;
    name: string;
    runId?: string | undefined;
  }):
    | { ok: true; id: string }
    | { ok: false; reason: 'limit'; pending: number }
    | { ok: false; reason: 'description_limit'; descriptions: number };
  /** At most this many waiting proposals per account. */
  readonly maxPending: number;
}

/** What `inbox_read` reads: the inbox store of one runtime, read-only. */
export interface InboxReader {
  /**
   * Open items per bucket, counted as `GET /api/inbox/counts` counts them, leaving out the
   * items of `exclude` (accounts).
   */
  countByBucket(exclude: ReadonlySet<string>): Record<InboxBucket, number>;
  /** The open items of one bucket, the ones `countByBucket` counts, newest first; with `ruleId`,
   *  only those that rule filed. */
  listItems(bucket: InboxBucket, limit: number, offset: number, exclude: ReadonlySet<string>, ruleId?: string): ReadonlyArray<InboxItem>;
  getItem(id: string): InboxItem | null;
  /** The item's own message text, or null when none is stored (a skipped sensitive mail). */
  bodyOf(item: InboxItem): string | null;
  /** The thread's stored messages, newest first. */
  threadOf(item: InboxItem, limit: number): ReadonlyArray<InboxThreadMessage>;
  /**
   * The sensitive categories the inbox found in the item's mail when it took it in, from the
   * item's audit (none when it found none). The check ran on more of the mail than the store
   * keeps, so a re-check of the stored text can miss what it found.
   */
  sensitiveAtIngest(item: InboxItem): ReadonlyArray<string>;
  /** Accounts the inbox leaves out (`LYNOX_INBOX_DISABLED_ACCOUNTS`). */
  disabledAccounts: ReadonlySet<string>;
}

/** One stored message of a thread, the fields `inbox_read` shows. */
export interface InboxThreadMessage {
  messageId: string;
  fromAddress: string;
  fromName?: string | undefined;
  subject: string;
  mailDate?: Date | undefined;
  direction: 'inbound' | 'outbound' | 'unknown';
  bodyMd?: string | undefined;
  snippet?: string | undefined;
  /** The inbox item this message was stored with, when the inbox stored it with one. */
  inboxItemId?: string | undefined;
}

/** The inbox's verdict on one thread, as `mail_triage` shows it. */
export interface InboxLabel {
  bucket: InboxBucket;
  /** Set once the user archived, replied to or snoozed the item. */
  userAction?: InboxUserAction | undefined;
  /**
   * The classifier's one-line reason for the verdict (`reasonDe`). Written by a model from the
   * mail itself, so it is the mail's text in other words: `mail_triage` shows it only inside the
   * message's untrusted-data block, never in the framing.
   */
  reason?: string | undefined;
}

/**
 * Per-type CRM defaults — which types should auto-link inbound mails to CRM
 * contacts, and which should auto-create new contacts without asking?
 *
 * Phase 2's engine-side hook implementation consumes these. Receive-only
 * types are all `off` because compliance mailboxes must never auto-enrich
 * CRM state — that's a human decision.
 */
export interface PerTypeCrmPolicy {
  logInteractions: boolean;
  autoCreateContact: 'always' | 'ask' | 'never';
  dealSignalListening: boolean;
}

export const PER_TYPE_CRM_DEFAULTS: Record<MailAccountType, PerTypeCrmPolicy> = {
  personal:      { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  business:      { logInteractions: true,  autoCreateContact: 'ask',   dealSignalListening: true },
  support:       { logInteractions: true,  autoCreateContact: 'ask',   dealSignalListening: false },
  sales:         { logInteractions: true,  autoCreateContact: 'always', dealSignalListening: true },
  hello:         { logInteractions: true,  autoCreateContact: 'ask',   dealSignalListening: true },
  info:          { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  newsletter:    { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  notifications: { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  abuse:         { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  privacy:       { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  security:      { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
  legal:         { logInteractions: false, autoCreateContact: 'never', dealSignalListening: false },
};

// ── Task-creation safety rules ──────────────────────────────────────────────
//
// When the Phase-2 task integration lands, it MUST respect these invariants.
// They exist as code-level constants rather than prose comments so any
// future code path that violates them will need an explicit override that
// gets caught in review.

export interface TaskCreationSafetyPolicy {
  /** Never auto-create a task without user confirmation. */
  requireConfirmation: boolean;
  /** Hard cap on mail-derived auto-created tasks per 24h window. */
  maxAutoTasksPerDay: number;
  /** Receive-only types NEVER auto-create tasks — always escalate to the user. */
  receiveOnlyAlwaysEscalate: boolean;
  /** Every mail-derived task must carry source tracking (account_id, uid, message_id). */
  requireSourceTracking: boolean;
  /** Rejected suggestions become negative patterns for future matching. */
  learnFromRejections: boolean;
  /** Tasks from compliance types (abuse/privacy/security/legal) carry a sensitive tag. */
  tagComplianceAsSensitive: boolean;
}

export const TASK_CREATION_SAFETY_POLICY: TaskCreationSafetyPolicy = {
  requireConfirmation: true,
  maxAutoTasksPerDay: 5,
  receiveOnlyAlwaysEscalate: true,
  requireSourceTracking: true,
  learnFromRejections: true,
  tagComplianceAsSensitive: true,
};

export class MailContext {
  readonly stateDb: MailStateDb;
  readonly credStore: MailCredentialStore;
  readonly registry: InMemoryMailRegistry;
  readonly watcher: MailWatcher;
  readonly hooks: MailHooks;
  /**
   * The Google credential, read through a resolver on every use — when there
   * is one, OAuth-Gmail accounts become first-class members of the registry
   * alongside IMAP/SMTP. Never captured: the engine creates its credential
   * once, possibly after mail (a brokered claim), and `syncGoogle` follows it.
   * The boot migration in init() also auto-creates a row for the existing
   * OAuth connection so users who connected Gmail via OAuth before this
   * refactor see their mailbox without re-authorizing.
   */
  get googleAuth(): GoogleAuth | null {
    return this.resolveGoogle();
  }
  private readonly resolveGoogle: () => GoogleAuth | null;
  private readonly googleTokenHeld: () => boolean;

  private handler: MailWatcherHandler;
  private initialized = false;
  /**
   * Google rows skipped this init for want of a Gmail read scope — see
   * `_buildProvider`. Per context and never reset: `init()` returns early on
   * `initialized`, so it runs once. A reset line here survived every mutation
   * because it could not run twice, which made it dead rather than untested.
   */
  private _skippedGoogleMailboxes = 0;

  /**
   * Moved by every detach of the Google mailbox (`detachGoogle`, the removal of its row). A sync
   * that began under an older value attaches nothing.
   */
  private _googleGeneration = 0;
  /**
   * The one chain every Google mailbox sync, `init()` and the removal of the Google row run on.
   * Only `_runGoogleStep` touches it.
   */
  private _googleChain: Promise<void> = Promise.resolve();
  /** Syncs queued or running on the chain; the erasure waits for them (`googleSyncRunning`). */
  private _googleSyncsPending = 0;
  /**
   * The timer that queues the next sync while the Google mailbox is out of step. Set only by
   * `_reconcileGoogleLiveness`; cleared by `_cancelGoogleRetry`.
   */
  private _googleRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Timers the reconcile set since the mailbox was last in step; picks the next wait. */
  private _googleRetriesUsed = 0;
  /**
   * Since when the Google profile lookup has failed (the last lookup failed); null once one
   * succeeds. Shown on the Google row while the mailbox is out of step (`listAccounts`).
   */
  private _googleUncheckedSince: string | null = null;
  private _closed = false;
  /**
   * Runs the Google chain's steps and its retry timer in the async context of the boot that built
   * this context, outside every run scope (`detached-context.ts`). A sync can be queued from inside
   * a tool call (a send's address mismatch, a refresh during a Google tool call); what it attaches
   * (the provider, the watcher's poll timer) outlives that call and must not keep its slot, its
   * abort signal, its plan or its worker task.
   */
  private readonly _detached: DetachedRunner = detachedRunner();

  constructor(
    stateDb: MailStateDb,
    credBackend: MailCredentialBackend,
    handler: MailWatcherHandler = DEFAULT_HANDLER,
    hooks: MailHooks = {},
    googleAuth: MailGoogleAuthSource = null,
    options: MailContextOptions = {},
  ) {
    this.stateDb = stateDb;
    this.credStore = new MailCredentialStore(credBackend);
    this.registry = new InMemoryMailRegistry();
    this.hooks = hooks;
    this.resolveGoogle = typeof googleAuth === 'function' ? googleAuth : () => googleAuth;
    this.googleTokenHeld = options.googleTokenHeld ?? (() => {
      const google = this.resolveGoogle();
      return google !== null && (google.holdsGrant === true || google.tokenStored === true);
    });

    // Wrap the user handler so that every inbound envelope also fires
    // onInboundMail hooks AND resolves any matching follow-ups.
    const wrappedHandler: MailWatcherHandler = async (accountId, envelopes) => {
      // Oldest arrival first, as the server dated them: a provider lists the newest first, and the
      // first mail of a thread handed to the inbox is the one that becomes its item.
      for (const env of inArrivalOrder(envelopes)) {
        // Resolve any pending follow-ups in this thread that were waiting
        // for a reply from the sender of this inbound. A follow-up is kept under the sent mail's
        // Message-ID, which an answer's thread key is not wherever the server gives no thread id or
        // its own one; so it is also matched by the mails the reply headers name, in this account.
        // An automatic reply (an out-of-office note, a read receipt) is not the answer waited for.
        const keys = env.isAutoReply ? [] : parentMessageIds(env);
        if (!env.isAutoReply && env.threadKey && !keys.includes(env.threadKey)) keys.unshift(env.threadKey);
        // The From list comes from the sender: only its first few addresses are looked up.
        for (const sender of env.from.slice(0, MAX_REPLY_SENDERS)) {
          for (const key of keys) {
            const resolved = this.stateDb.resolveFollowupsByReply(accountId, key, sender.address);
            if (this.hooks.onFollowupResolved) {
              for (const followup of resolved) {
                try { await this.hooks.onFollowupResolved(followup, env); } catch { /* swallow */ }
              }
            }
          }
        }

        // Fire inbound hook. Its errors are swallowed, except a deferral: that one ends the
        // batch here, so the watcher leaves it unseen for the next tick (inbound-deferred.ts).
        if (this.hooks.onInboundMail) {
          try {
            await this.hooks.onInboundMail(accountId, env);
          } catch (err: unknown) {
            if (err instanceof InboundMailDeferred) throw err;
            /* swallow */
          }
        }
      }

      // Delegate to user handler
      await handler(accountId, envelopes);
    };

    this.handler = wrappedHandler;
    this.watcher = new MailWatcher(stateDb, wrappedHandler);
  }

  /**
   * Fire the outbound hook after a successful send — the symmetric twin of the
   * inbound-hook firing in the watcher wrapper above. Currently driven by
   * `mail_reply` so the inbox can reconcile a just-answered item to `replied`;
   * `mail_send` can call this too when a consumer needs the outbound event.
   * Best-effort: a throwing hook never fails the send that already happened.
   */
  async notifyOutboundSent(accountId: string, ctx: OutboundContext): Promise<void> {
    if (this.hooks.onOutboundSent) {
      try { await this.hooks.onOutboundSent(accountId, ctx); } catch { /* swallow */ }
    }
  }

  /**
   * Check every registered account for follow-ups whose reminder is due.
   * Called from the watcher tick (or from a separate interval if preferred).
   * Marks each due follow-up as 'reminded' BEFORE firing the hook so we
   * never double-remind even if the hook is slow.
   */
  async checkDueFollowups(now: Date = new Date()): Promise<number> {
    const due = this.stateDb.dueFollowups(now);
    let fired = 0;
    for (const followup of due) {
      const marked = this.stateDb.markFollowupReminded(followup.id);
      if (!marked) continue; // someone else got to it (race); skip
      fired++;
      if (this.hooks.onFollowupDue) {
        try { await this.hooks.onFollowupDue(followup); } catch { /* swallow */ }
      }
    }
    return fired;
  }

  /**
   * Load all configured accounts from the state DB, instantiate their
   * providers, populate the registry, and attach them to the watcher.
   * Idempotent — repeated calls are a no-op after first init.
   *
   * Boot migration: if `googleAuth` is set and authenticated, ensures a
   * matching `oauth_google` row exists in `mail_accounts` so users who
   * connected Gmail via OAuth before the unification refactor still see
   * their mailbox. Idempotent — re-runs are no-ops once the row exists.
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    // On the Google chain, so a sync that a token change queues meanwhile does not attach the
    // same mailbox beside it.
    await this._runGoogleStep(() => this._initOnChain());
  }

  private async _initOnChain(): Promise<void> {
    // Taken before the first await: a token change while the boot migration looks up the profile
    // moves it, and the Google row is then not attached here (the sync that change queues runs
    // after init, on the same chain).
    const generation = this._googleGeneration;
    // Boot migration must run BEFORE the provider loop so the new row is
    // picked up in the same init() pass.
    const resolved = await this._migrateOAuthGmailRow();

    const accounts = this.stateDb.listAccounts();
    for (const account of accounts) {
      // A sync that ran before init may already have attached the Google row.
      if (this.registry.get(account.id)) continue;
      try {
        if (account.authType === 'oauth_google') {
          if (!this._googleMailboxBuildable()) continue;
          // The profile lookup failed, so whose mailbox the row is cannot be told: nothing is
          // attached. The mailbox is out of step, so the reconcile after this step queues a sync.
          if (resolved === 'lookup_failed' || resolved === null) continue;
          await this._attachGoogleMailbox(account, { generation, resolvedAddress: resolved.address, insertedRowId: resolved.insertedRowId, claimDefault: resolved.claimDefault });
          continue;
        }
        const provider = this._buildProvider(account);
        if (!provider) continue;
        this.registry.add(provider);
        await this.watcher.attach(provider);
      } catch {
        // Non-fatal: one bad account should not block the rest
      }
    }

    if (this._skippedGoogleMailboxes > 0) {
      // One line for the whole init, not one per account and not one per poll.
      // The remedy is the same for every affected mailbox, so naming them adds
      // nothing an operator can act on — and would put addresses in a log.
      console.warn(`[lynox:mail] ${this._skippedGoogleMailboxes} mailbox(es) connected through Google were skipped: the grant carries no Gmail read scope. Connect them over IMAP, or re-consent with full access.`);
    }

    // Restore the persisted default. If the DB has a row marked is_default=1
    // and that provider registered successfully, promote it. Otherwise, fall
    // back to the first registered provider (matches pre-v6 first-wins
    // semantics for fresh installs) and persist the choice so subsequent
    // boots stay stable.
    this._reconcileDefault();

    // Start the followup check loop — one timer for all accounts
    this.watcher.startFollowupCheck(() => this.checkDueFollowups().then(() => { /* void */ }));
  }

  /**
   * Sync the in-memory registry default with the persisted is_default flag.
   * Called from init() after providers are registered, and from addAccount
   * / removeAccount whenever the registry shape changes.
   *
   * Rules:
   *   1. Persisted default exists AND its provider is registered → promote.
   *   2. Persisted default exists but its provider failed to register
   *      (e.g. revoked OAuth, expired IMAP creds) → preserve the persisted
   *      choice. The DB row stays marked is_default=1 so when the account
   *      is reconnected it snaps back. The in-memory registry already
   *      holds *some* default from registry.add() seeding, which keeps
   *      tools functional; callers can compare stateDb.defaultAccountId()
   *      with registry.default() to detect the mismatch.
   *   3. No persisted default has ever been set → fresh-install fallback:
   *      pick the first registered provider and persist the choice.
   *   4. No persisted default and nothing registered → leave both null.
   *
   * `persistFallback: false` keeps case 3 in memory: a Google mailbox detached or refused on its
   * way in is not the owner picking another default, and the Google row takes the default no
   * account holds once it is attached again (`_attachGoogleMailbox`).
   */
  private _reconcileDefault(opts: { persistFallback: boolean } = { persistFallback: true }): void {
    const persistedId = this.stateDb.defaultAccountId();
    const registered = this.registry.list();

    if (persistedId && registered.includes(persistedId)) {
      this.registry.setDefault(persistedId);
      return;
    }
    if (persistedId) {
      // Case 2: do not overwrite the user's choice.
      return;
    }
    if (registered.length === 0) return;
    const fallback = registered[0]!;
    if (opts.persistFallback) this.stateDb.setDefaultAccount(fallback);
    this.registry.setDefault(fallback);
  }

  /**
   * Set `id` as the default account. Updates both the persisted flag and
   * the in-memory registry. Throws MailError when the id is not registered.
   *
   * Concurrency: this is per-user UI state, not transactional. Two tabs
   * issuing set-default at the same time both succeed and the later writer
   * wins — accepted semantics. Callers that care about strict ordering
   * should fence at a higher layer.
   */
  setDefault(id: string): void {
    if (!this.registry.get(id)) {
      throw new MailError('not_found', `Cannot set default — account "${id}" is not registered`);
    }
    this.stateDb.setDefaultAccount(id);
    this.registry.setDefault(id);
  }

  /**
   * Instantiate the right provider for a configured account. Returns null
   * when prerequisites are missing (e.g. IMAP creds missing from vault, or
   * GoogleAuth absent for an oauth_google row) — the caller skips that
   * account but continues with the rest.
   */
  /**
   * Can the connected Google account actually be read as a MAILBOX?
   *
   * A connection and a mailbox are two different things, and until Stage 1 they
   * were the same question here: both gates below asked `isAuthenticated()`.
   * That was invisible while the default consent set granted `gmail.readonly`
   * to every connection — it stops being invisible on a set that grants
   * Calendar and Drive-file access and no Gmail at all, where the provider
   * builds happily and every Gmail call comes back 403, in a loop, with the
   * watcher retrying.
   *
   * The scope is the question, not the connection.
   */
  private hasMailboxScope(): boolean {
    const google = this.googleAuth;
    if (!google || !google.isAuthenticated()) return false;
    // Three of the Gmail read scopes; `gmail.send` is not among them, which is
    // the whole point of asking per scope rather than per connection.
    //
    // `gmail.metadata` is EXCLUDED on purpose, not forgotten — and the reason
    // is narrower than "the provider needs full messages", which was the first
    // version of this comment and is false: `envelopesFor` really does fetch
    // `format=metadata` (`oauth-gmail.ts › envelopesFor`), so listing a mailbox
    // would work. `fetch` asks for `format=full` (`oauth-gmail.ts › fetch`),
    // which metadata-only access cannot serve. Admitting the scope would
    // therefore register a provider that lists mail nobody can open — a worse
    // failure than refusing, because it looks like it works.
    // `hasUserScope`: a service account acts as itself and has no user's mailbox.
    return google.hasUserScope(SCOPES.GMAIL_READONLY)
      || google.hasUserScope(SCOPES.GMAIL_MODIFY)
      || google.hasUserScope(SCOPES.MAIL_GOOGLE_COM);
  }

  /**
   * Whether a Google row can have a provider at all: a connected credential with a Gmail read
   * scope. Counts a row skipped for want of the scope, for init's one log line. The provider itself
   * is built and attached only by `_attachGoogleMailbox`.
   */
  private _googleMailboxBuildable(): boolean {
    const google = this.googleAuth;
    if (!google || !google.isAuthenticated()) return false;
    if (!this.hasMailboxScope()) {
      // The row STAYS — it is the user's mailbox — but no provider is
      // registered, so nothing polls it into a 403 loop.
      //
      // When the scope arrives later, the token change runs `syncGoogle`,
      // which attaches it without a restart.
      //
      // Counted here, reported ONCE by `init()`. Nothing identifying is
      // logged, and `account.id` would not have been safe either: a migrated
      // Google row's id is `gmail-` plus the address with its `@` replaced,
      // so logging the id logs the address in a costume.
      this._skippedGoogleMailboxes++;
      return false;
    }
    return true;
  }

  /** The provider of a non-Google row; a Google row goes through `_attachGoogleMailbox`. */
  private _buildProvider(account: MailAccountConfig): MailProvider | null {
    if (account.authType === 'imap') {
      // Credentials may be missing if the DB row survived a vault rotation.
      // Skip silently — the user re-enters the password and we re-init.
      if (!this.credStore.has(account.id)) return null;
      return new ImapSmtpProvider(account, this.credStore.buildResolver(account.id));
    }
    // Unknown auth type — defensively skip rather than throw
    return null;
  }

  /**
   * Insert a placeholder `oauth_google` row for the user's primary Gmail
   * mailbox if Google OAuth is authenticated and no such row exists yet.
   * The row stores empty-string IMAP placeholders because the v5 schema
   * still requires them as NOT NULL — relaxing those is out of scope for
   * this PR.
   *
   * The user's email is fetched from the Gmail profile endpoint. Failures
   * here are non-fatal — we just skip the migration and let the next init
   * try again.
   */
  private async _migrateOAuthGmailRow(): Promise<GoogleRowResolved | 'lookup_failed' | null> {
    const google = this.googleAuth;
    if (!google || !google.isAuthenticated()) return null;
    // The owner removed this mailbox: it comes back only with a new consent. A mark that cannot be
    // read changes nothing now; the retry reads it again.
    const mark = this.stateDb.googleMailboxMark();
    if (mark === 'removed') return null;
    if (mark === 'unknown') return 'lookup_failed';
    // Before the profile fetch, not after: `users.getProfile` is itself
    // authorised by a Gmail read scope, so without one this would spend a 403
    // on every init to learn what the grant already says.
    if (!this.hasMailboxScope()) return null;

    // Fetch the *current* Google account email up front. Doing this before
    // the early-return lets us detect a disconnect→reconnect-with-different-
    // account scenario: if an oauth_google row exists but its address no
    // longer matches the live Google profile, the user re-linked to a new
    // mailbox and we drop+recreate the row.
    const email = await this._fetchGoogleProfileEmail(google);
    if (!email) {
      this._googleLookupFailed();
      return 'lookup_failed'; // a retry resolves it; so does the next init
    }
    this._googleUncheckedSince = null;

    const { row, inserted, claimDefault } = this._ensureGoogleRow(email);
    return { address: email, insertedRowId: inserted ? row.id : null, claimDefault };
  }

  /**
   * The `oauth_google` row for `email`: the existing one when its address matches, otherwise a new
   * one in place of the old (whose dedup state is forgotten).
   */
  private _ensureGoogleRow(email: string): { row: MailAccountConfig; inserted: boolean; claimDefault: boolean } {
    const existing = this.stateDb.listAccounts().find(a => a.authType === 'oauth_google');
    if (existing) {
      if (existing.address.toLowerCase() === email.toLowerCase()) return { row: existing, inserted: false, claimDefault: false };
      // Mailbox identity changed — drop the stale row before creating the new
      // one. Forget dedup state too so the new mailbox doesn't silently
      // suppress messages that look identical to old ones.
      this.stateDb.forgetAccount(existing.id);
      this.stateDb.deleteAccount(existing.id);
    }

    const slug = this._slugForEmail(email);
    const id = `gmail-${slug}`;

    // If no row currently holds the default flag, the new row takes it. This is
    // the explicit fix for the "DEFAULT badge wandert" bug: users who connected
    // OAuth-Gmail BEFORE the unification refactor never had a row to mark
    // default. When that row is now created by this migration, we reclaim
    // the default for the OAuth account ahead of any later-added IMAP.
    // Taken only once the row is attached (`_attachGoogleMailbox`): a row the door
    // refuses is deleted again, and must not move the default on its way out.
    const claimDefault = this.stateDb.defaultAccountId() === null;

    const row: MailAccountConfig = {
      id,
      displayName: email,
      address: email,
      preset: 'gmail',
      // v5 schema still requires non-null IMAP fields; placeholders are
      // unused by OAuthGmailProvider. A future PR can relax the NOT NULL
      // constraint via a table rebuild.
      imap: { host: '', port: 0, secure: true },
      smtp: { host: '', port: 0, secure: true },
      authType: 'oauth_google',
      oauthProviderKey: 'GOOGLE_OAUTH_TOKENS',
      type: 'personal',
      isDefault: false,
    };
    this.stateDb.upsertAccount(row);
    return { row: this.stateDb.getAccount(id) ?? row, inserted: true, claimDefault };
  }

  /** Returns the live Google profile email, or null on transient failure. */
  private async _fetchGoogleProfileEmail(google: GoogleAuth): Promise<string | null> {
    try {
      const token = await google.getAccessToken();
      const res = await googleFetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      }, google.hostPolicy);
      if (!res.ok) return null;
      const profile = await res.json() as { emailAddress?: string };
      return profile.emailAddress ?? null;
    } catch {
      return null;
    }
  }

  /** A Gmail provider that resolves the credential per call and reports a changed address. */
  private _googleProvider(account: MailAccountConfig): OAuthGmailProvider {
    return new OAuthGmailProvider(account, this.resolveGoogle, {
      onAddressMismatch: () => { void this.syncGoogle().catch(() => { /* the next event retries */ }); },
    });
  }

  // ── The Google mailbox follows the credential ───────────────────────────

  /** Whether a sync of the Google mailbox is queued or running; the erasure waits for it. */
  get googleSyncRunning(): boolean {
    return this._googleSyncsPending > 0;
  }

  /**
   * Whether the Google mailbox is out of step with the credential: wanted (a Gmail read scope and
   * no removal by the owner) but not attached, or attached but not wanted. A token refresh queues
   * a sync only then, so an ordinary refresh costs nothing.
   */
  googleOutOfStep(): boolean {
    const attached = this._googleProviderIds().length > 0;
    const mark = this.stateDb.googleMailboxMark();
    // A mark that cannot be read: an attached mailbox stays as it is; a detached one that has the
    // scope is out of step, so it is tried again (the door attaches nothing until the mark reads).
    if (mark === 'unknown') return !attached && this.hasMailboxScope();
    const wanted = this.hasMailboxScope() && mark === 'kept';
    return wanted !== attached;
  }

  private _googleProviderIds(): string[] {
    return this.registry.list().filter(id => this.registry.get(id)?.authType === 'oauth_google');
  }

  /**
   * Remove every Google mailbox provider from the registry and the watcher and close it,
   * synchronously: called from the token-change hook on a grant or a disconnect, before anything
   * else can use the old account's provider. A closed provider refuses new calls and aborts its
   * reads; a send already on the wire finishes, with the token it resolved its address with.
   */
  detachGoogle(): void {
    this._googleGeneration++;
    this._cancelGoogleRetry();
    // A failure of the account detached here is not one of the next: its row would otherwise show
    // the time of an earlier failure until the new lookup answers. Nor are its waits: the next
    // account starts again at the first, short wait.
    this._googleUncheckedSince = null;
    this._googleRetriesUsed = 0;
    this._removeGoogleProviders();
  }

  private _removeGoogleProviders(): void {
    const ids = this._googleProviderIds();
    for (const id of ids) {
      const provider = this.registry.get(id);
      // The watcher's detach changes its state before its first await.
      void this.watcher.detach(id).catch(() => { /* nothing polls it any more */ });
      void provider?.close().catch(() => { /* closed is set before the first await */ });
      this.registry.remove(id);
    }
    if (ids.length > 0) this._reconcileDefault({ persistFallback: false });
  }

  /**
   * Bring the Google mailbox in step with the credential: attach it when the credential is
   * connected with a Gmail read scope, under the row of the connected account's address; detach
   * it otherwise. Queued on one chain per context, so two syncs never run at once. Whether another
   * sync follows is decided by the reconcile after the step (`_reconcileGoogleLiveness`), not here.
   */
  syncGoogle(): Promise<void> {
    return this._queueGoogleSync(null);
  }

  /** Queue a sync on the chain; `queuedBy` is the reconcile's timer when that fired it. */
  private _queueGoogleSync(queuedBy: ReturnType<typeof setTimeout> | null): Promise<void> {
    this._googleSyncsPending++;
    // run-group-starter: only counts the pending syncs down once the step ended; the step itself runs under this._detached.
    return this._runGoogleStep(() => this._syncGoogleOnChain(), queuedBy)
      .catch(() => { /* a failed sync leaves the mailbox detached; the reconcile queues the next */ })
      .finally(() => { this._googleSyncsPending--; });
  }

  /**
   * The one place a step of the Google chain runs: `init()`, every sync (also one the reconcile's
   * timer queued) and the removal of the Google row. Each step runs after the one before, under
   * `this._detached` — a step can be queued from inside a call (a mail tool's address mismatch),
   * and what it attaches (the provider, the watcher's timers) outlives that call. After every step,
   * also one that threw, the liveness reconcile decides whether a sync follows. `queuedBy` is the
   * reconcile's timer when it queued this step: that timer has fired, so it is released here, and
   * the reconcile after the step can set the next one.
   */
  private _runGoogleStep<T>(step: () => Promise<T>, queuedBy: ReturnType<typeof setTimeout> | null = null): Promise<T> {
    // run-group-starter: the step runs under this._detached (boot snapshot, outside every run scope), so nothing it starts carries a run's group.
    const run = this._googleChain.then(() => this._detached(async () => {
      if (queuedBy !== null && this._googleRetryTimer === queuedBy) this._cancelGoogleRetry();
      try {
        return await step();
      } finally {
        this._reconcileGoogleLiveness();
      }
    }));
    // run-group-starter: the next step waits for this one, whatever its outcome.
    this._googleChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * The one rule that keeps the Google mailbox alive, run after every chain step. Out of step with
   * the credential (`googleOutOfStep`) and no timer set: set one that queues a sync after the next
   * of the bounded waits, then every `GOOGLE_SLOW_SYNC_INTERVAL_MS`. In step: clear the timer, the
   * count of waits and the unchecked state. Called twice in a row, it leaves one timer. The timer
   * only queues a step; it runs under `this._detached`, is unref'd, and is cancelled by a detach,
   * the removal of the Google row and `close()`. An erasure does not cancel it: it needs the Google
   * token gone first, so a sync it queues during or after one stops at step 1.
   */
  private _reconcileGoogleLiveness(): void {
    if (this._closed) {
      this._cancelGoogleRetry();
      return;
    }
    let outOfStep: boolean;
    try {
      outOfStep = this.googleOutOfStep();
    } catch {
      // Whether it is in step cannot be told: try again rather than leave it as it is.
      outOfStep = true;
    }
    if (!outOfStep) {
      this._cancelGoogleRetry();
      this._googleRetriesUsed = 0;
      this._googleUncheckedSince = null;
      return;
    }
    if (this._googleRetryTimer !== null) return;
    const wait = GOOGLE_SYNC_RETRY_DELAYS_MS[this._googleRetriesUsed] ?? GOOGLE_SLOW_SYNC_INTERVAL_MS;
    if (this._googleRetriesUsed < GOOGLE_SYNC_RETRY_DELAYS_MS.length) this._googleRetriesUsed++;
    // run-group-starter: queues one sync of one mailbox, run under this._detached; cancelled by close() and unref'd, holds nothing open.
    const timer = setTimeout(() => this._detached(() => { void this._queueGoogleSync(timer); }), wait);
    timer.unref?.();
    this._googleRetryTimer = timer;
  }

  private async _syncGoogleOnChain(): Promise<void> {
    if (this._closed) return;
    const generation = this._googleGeneration;
    // 1. Not connected, no Gmail read scope, or removed by the owner: nothing is attached. The row
    //    stays, as at boot.
    const google = this.googleAuth;
    const mark = this.stateDb.googleMailboxMark();
    if (google === null || !this.hasMailboxScope() || mark === 'removed') {
      this._removeGoogleProviders();
      return;
    }
    // A mark that cannot be read: stay as is (a live mailbox is not detached). A detached one is
    // out of step, so the reconcile after this step queues the next sync.
    if (mark === 'unknown') return;
    // 2. The connected account's address. On failure stay as is.
    const email = await this._fetchGoogleProfileEmail(google);
    if (email === null) {
      this._googleLookupFailed();
      return;
    }
    this._googleUncheckedSince = null;
    // 3. Anything that changed meanwhile ends this sync: a detach, the removal of the row, the
    //    loss of the connection or its scope, a mark that became unreadable.
    if (!this._googleSyncStillCurrent(generation)) return;
    const attached = this._googleProviderIds();
    const current = this.stateDb.listAccounts().find(a => a.authType === 'oauth_google');
    if (current !== undefined && current.address.toLowerCase() === email.toLowerCase() && attached.length === 1 && attached[0] === current.id) {
      // Already attached under the right row.
      return;
    }
    // 4. The row of this address, in place of one of another address.
    this._removeGoogleProviders();
    const { row, inserted, claimDefault } = this._ensureGoogleRow(email);
    // 5. Attach, unless something moved since step 3.
    const provider = await this._attachGoogleMailbox(row, { generation, resolvedAddress: email, insertedRowId: inserted ? row.id : null, claimDefault });
    if (provider === null) return;
    // 6. The default, and the hook (the inbox backfill skips an account it already read).
    this._reconcileDefault();
    if (this.hooks.onAccountAdded) {
      void this.hooks.onAccountAdded(row.id, provider).catch(() => {});
    }
  }

  /**
   * The one door through which a Google mailbox provider is built, registered and attached: boot,
   * a sync (also one a retry queued), and so a row an import left for the next boot. Right before
   * the attach, and again after it, it asks that the owner has not removed the mailbox, that the
   * generation is still the one the caller started under (no detach, grant or removal since), that
   * the credential still reads a mailbox, and that the row is the one of the address the current
   * credential's token resolved. Otherwise it attaches nothing, takes back what it attached, and
   * deletes a row the caller inserted for this attach. Returns the attached provider, or null.
   */
  private async _attachGoogleMailbox(row: MailAccountConfig, ticket: GoogleAttachTicket): Promise<OAuthGmailProvider | null> {
    if (!this._googleAttachAllowed(row, ticket)) {
      this._dropInsertedGoogleRow(row, ticket);
      return null;
    }
    const provider = this._googleProvider(row);
    this.registry.add(provider);
    try {
      await this.watcher.attach(provider);
    } catch {
      // Nothing polls it; the provider stays usable for tools.
    }
    if (this.registry.get(row.id) !== provider || !this._googleAttachAllowed(row, ticket)) {
      // Overtaken while attaching: take back what this attach added.
      if (this.registry.get(row.id) === provider) this.registry.remove(row.id);
      await this.watcher.detach(row.id).catch(() => { /* already gone */ });
      await provider.close().catch(() => { /* already closed */ });
      this._dropInsertedGoogleRow(row, ticket);
      return null;
    }
    // Attached: the row takes the default no account held when it was resolved.
    if (ticket.claimDefault && this.stateDb.defaultAccountId() === null) this.stateDb.setDefaultAccount(row.id);
    this._googleUncheckedSince = null;
    return provider;
  }

  private _googleAttachAllowed(row: MailAccountConfig, ticket: GoogleAttachTicket): boolean {
    if (row.authType !== 'oauth_google' || this._closed) return false;
    // (a) The owner removed the mailbox, or the mark cannot be read: only the door reads an
    //     unknown mark as removed, and attaches nothing on it.
    if (this.stateDb.googleMailboxMark() !== 'kept') return false;
    // (b) A detach, a grant or a removal since the caller started.
    if (ticket.generation !== this._googleGeneration) return false;
    if (!this.hasMailboxScope()) return false;
    // (c) The row must be the mailbox of the account the current credential resolved, and still exist.
    const address = ticket.resolvedAddress.toLowerCase();
    const stored = this.stateDb.getAccount(row.id);
    return row.address.toLowerCase() === address && stored?.address.toLowerCase() === address;
  }

  /** Delete a Google row the caller inserted for an attach that did not happen. */
  private _dropInsertedGoogleRow(row: MailAccountConfig, ticket: GoogleAttachTicket): void {
    if (ticket.insertedRowId !== row.id || this.registry.get(row.id)) return;
    this.stateDb.forgetAccount(row.id);
    this.stateDb.deleteAccount(row.id);
    // An inserted row takes the default only once attached, so it does not hold it here. If the
    // row it replaced held it, no account holds it now, and none is given it here.
    this._reconcileDefault({ persistFallback: false });
  }

  private _googleSyncStillCurrent(generation: number): boolean {
    return generation === this._googleGeneration
      && !this._closed
      && this.hasMailboxScope()
      && this.stateDb.googleMailboxMark() === 'kept';
  }

  /** A profile lookup failed: the Google row reports it while the mailbox is out of step. */
  private _googleLookupFailed(): void {
    this._googleUncheckedSince ??= new Date().toISOString();
  }

  /** Clear the reconcile's timer, whether it is pending or has fired. */
  private _cancelGoogleRetry(): void {
    if (this._googleRetryTimer === null) return;
    clearTimeout(this._googleRetryTimer);
    this._googleRetryTimer = null;
  }

  /**
   * Build a stable slug from an email address. Preserves `+`, `.`, and `_`
   * inside the local-part so `user@x` and `user+spam@x` and `user.x@y`
   * never collide and silently overwrite each other in the mail_accounts
   * table.
   */
  private _slugForEmail(email: string): string {
    return email.toLowerCase().replace(/[^a-z0-9+._-]+/g, '-').replace(/^-+|-+$/g, '');
  }

  /**
   * Add a new account or update an existing one. Persists the config to the
   * state DB, writes the credentials to the vault, then instantiates the
   * provider and attaches it to the watcher.
   */
  async addAccount(input: AddAccountInput): Promise<void> {
    // Identity guard: the per-account vault key (vaultKeyForAccount) is derived
    // from the id and is lossy — distinct ids like "a.b" / "a-b" collapse to the
    // same key. Reject a NEW account whose key collides with a DIFFERENT existing
    // account, so its credentials can never overwrite or be resolved as another
    // account's. A same-id re-auth recomputes the same key and is allowed (update).
    const newKey = vaultKeyForAccount(input.config.id);
    for (const existing of this.stateDb.listAccounts()) {
      // Only IMAP accounts store credentials under the per-account vault key
      // (OAuth tokens live under a fixed shared key), so a collision can only
      // matter against another IMAP account.
      if (existing.authType === 'imap' && existing.id !== input.config.id && vaultKeyForAccount(existing.id) === newKey) {
        throw new MailError(
          'unsupported',
          `Account id "${input.config.id}" collides with existing account "${existing.id}" on its credential key — choose a distinct id.`,
        );
      }
    }

    this.stateDb.upsertAccount(input.config);
    this.credStore.save(input.config.id, input.credentials);

    // If there's an existing provider for this id, detach + close it first
    const existing = this.registry.get(input.config.id);
    if (existing) {
      await this.watcher.detach(input.config.id);
      await existing.close();
      this.registry.remove(input.config.id);
    }

    const provider = new ImapSmtpProvider(input.config, this.credStore.buildResolver(input.config.id));
    this.registry.add(provider);
    await this.watcher.attach(provider);

    // Reconcile so the first-added account becomes default automatically,
    // but a later add does NOT overwrite the user's existing choice. The
    // bug we're fixing: previously registry.add() always defaulted-when-
    // null, which silently demoted whichever account was registered first.
    this._reconcileDefault();

    // Fire-and-forget — addAccount must not block on a provider.list()
    // round-trip. The hook implementation (unified-inbox bootstrap)
    // guarantees never to throw; we still attach a no-op catch so a
    // future regression cannot leak an unhandled rejection.
    if (this.hooks.onAccountAdded) {
      void this.hooks.onAccountAdded(input.config.id, provider).catch(() => {});
    }
  }

  /**
   * Remove an account entirely: detach watcher, close provider, drop vault
   * credentials, drop dedup state, delete the DB row.
   */
  async removeAccount(accountId: string): Promise<boolean> {
    const row = this.stateDb.getAccount(accountId);
    if (row?.authType === 'oauth_google') {
      // Synchronously, before the turn on the chain comes: no pending retry or running sync may
      // attach this mailbox again. The owner's removal sticks while a token is held, so the
      // reconcile after the step finds the mailbox in step; without one (the erasure revokes
      // first) there is no connected credential, and it is in step as well.
      this._googleGeneration++;
      this._cancelGoogleRetry();
      if (this.googleTokenHeld()) this.stateDb.setGoogleMailboxRemoved(true);
      return this._runGoogleStep(() => this._removeAccountNow(accountId));
    }
    return this._removeAccountNow(accountId);
  }

  private async _removeAccountNow(accountId: string): Promise<boolean> {
    const existing = this.registry.get(accountId);
    if (existing) {
      await this.watcher.detach(accountId);
      await existing.close();
      this.registry.remove(accountId);
    }
    this.credStore.delete(accountId);
    this.stateDb.forgetAccount(accountId);
    const removed = this.stateDb.deleteAccount(accountId);

    // If the removed account was the default, fall back to whichever
    // account remains registered (or clear it). Persisted is_default is
    // updated alongside the in-memory registry.
    this._reconcileDefault();
    return removed;
  }

  /**
   * Verify that the configured credentials can open an IMAP session AND an
   * SMTP session. Does not store anything — the caller uses this as a pre-save
   * check in the onboarding UI.
   *
   * Both legs are probed because they fail independently: IMAP on 993 is
   * reachable from anywhere, while outbound SMTP on 465 is blocked by many
   * hosting providers. Testing only IMAP produced a green setup whose first
   * send timed out silently, with nothing in the flow pointing at the port.
   * Receive-only account types skip the SMTP leg — they are refused at the
   * send path anyway (see isReceiveOnlyType), so requiring a working submission
   * server for them would reject valid setups.
   *
   * Accepts either an already-saved account id or a draft config+credentials
   * pair (preferred in UI flows — no write-then-rollback needed).
   */
  async testAccount(input: string | AddAccountInput): Promise<TestAccountResult> {
    let config: MailAccountConfig;
    let credentials: { user: string; pass: string };

    if (typeof input === 'string') {
      const stored = this.stateDb.getAccount(input);
      if (!stored) return { ok: false, error: `No account "${input}"`, code: 'not_found' };
      config = stored;
      try {
        credentials = this.credStore.resolve(input);
      } catch {
        return { ok: false, error: 'No stored credentials', code: 'auth_failed' };
      }
    } else {
      config = input.config;
      credentials = input.credentials;
    }

    const probeSmtp = !isReceiveOnlyType(config.type);
    const probe = new ImapSmtpProvider(config, () => credentials);
    let stage: 'imap' | 'smtp' = 'imap';
    try {
      // list() exercises IMAP auth end-to-end without fetching bodies
      await probe.list({ limit: 1 });
      if (probeSmtp) {
        stage = 'smtp';
        // Connect + AUTH on the submission server, sending nothing.
        await probe.verifySmtp();
      }
      return { ok: true, checked: { imap: true, smtp: probeSmtp } };
    } catch (err) {
      // A failure on the IMAP leg means the SMTP leg never ran, whatever
      // probeSmtp said — `checked` reports what happened, not what was planned.
      const base = { ok: false as const, stage, checked: { imap: true, smtp: stage === 'smtp' } };
      if (err instanceof MailError) {
        return { ...base, error: err.message, code: err.code };
      }
      return { ...base, error: err instanceof Error ? err.message : String(err), code: 'unknown' };
    } finally {
      await probe.close();
    }
  }

  /** Safe (no-secret) list for the HTTP layer and the UI. */
  listAccounts(): ReadonlyArray<MailAccountView> {
    const defaultId = this.registry.default();
    return this.stateDb.listAccounts().map(account => ({
      id: account.id,
      displayName: account.displayName,
      address: account.address,
      preset: account.preset,
      imap: { host: account.imap.host, port: account.imap.port, secure: account.imap.secure },
      smtp: { host: account.smtp.host, port: account.smtp.port, secure: account.smtp.secure },
      hasCredentials: this.credStore.has(account.id),
      isDefault: account.id === defaultId,
      type: account.type,
      authType: account.authType,
      persona: personaFor(account),
      receiveOnly: isReceiveOnlyType(account.type),
      ...(account.authType === 'oauth_google' && !this.hasMailboxScope()
        ? { warning: 'needs_mailbox_scope' as const }
        : {}),
      ...lastErrorField(this.watcher.lastError(account.id) ?? (account.authType === 'oauth_google' ? this._googleUncheckedError() : null)),
    }));
  }

  /** The Google row's error while its mailbox is out of step after a failed profile lookup. */
  private _googleUncheckedError(): { code: MailErrorCode; at: string; message: string } | null {
    if (this._googleUncheckedSince === null || !this.googleOutOfStep()) return null;
    return { code: 'unknown', at: this._googleUncheckedSince, message: GOOGLE_MAILBOX_UNCHECKED_MESSAGE };
  }

  /**
   * Get the stored config for an accountId, or null if not configured.
   * Used by tools to check type + persona without rehydrating the provider.
   */
  getAccountConfig(accountId: string): MailAccountConfig | null {
    return this.stateDb.getAccount(accountId);
  }

  /**
   * Find a registered account by its email address (case-insensitive).
   * Used by mail_reply's smart reply-from derivation.
   */
  findAccountByAddress(address: string): MailAccountConfig | null {
    const needle = address.toLowerCase();
    for (const account of this.stateDb.listAccounts()) {
      if (account.address.toLowerCase() === needle) return account;
    }
    return null;
  }

  /** Build the 5 mail tools backed by this context's registry + self-reference for type lookups. */
  tools(): ToolEntry[] {
    return createMailTools(this.registry, this);
  }

  /** Close every provider + stop the watcher. Safe to call multiple times. */
  async close(): Promise<void> {
    this._closed = true;
    this._googleGeneration++;
    this._cancelGoogleRetry();
    await this.watcher.stopAll();
    const providers: MailProvider[] = this.registry.list().map(id => this.registry.get(id)!);
    await Promise.allSettled(providers.map(p => p.close()));
    this.registry.clear();
  }
}

/**
 * The push for a tracked follow-up that fell due. It names the owner's correspondent and the
 * reason the owner noted, so it goes to the owner's devices only: a push skips the access trail a
 * read of the owner's mail leaves, and lands on a lock screen. A follow-up names no author, so
 * one a person the owner let in set up reminds the owner, not them.
 */
export function followupDuePush(followup: Pick<MailFollowup, 'reason' | 'recipient'>): NotificationMessage & { audience: 'owner' } {
  return {
    title: 'Follow-up fällig',
    body: followup.reason
      ? `${followup.reason} (an ${followup.recipient})`
      : `Antwort ausstehend von ${followup.recipient}`,
    priority: 'normal',
    audience: 'owner',
  };
}
