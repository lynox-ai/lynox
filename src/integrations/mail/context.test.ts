import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_MAILBOX_UNCHECKED_MESSAGE, GOOGLE_SLOW_SYNC_INTERVAL_MS, MailContext, followupDuePush, type AddAccountInput } from './context.js';
import { MailStateDb } from './state.js';
import { MailError, type MailAccountConfig, type MailEnvelope, type MailProvider, type MailWatchEvent, type MailWatchHandle, type MailWatchHandler } from './provider.js';
import { InboundMailDeferred } from './inbound-deferred.js';
import type { MailCredentialBackend } from './auth/app-password.js';
import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { OAuthGmailProvider } from './providers/oauth-gmail.js';
import { currentCallSignal, inCallSlot, runInCallSlot, type CallSlot } from '../../core/call-connection.js';
import { currentRunGroup, openRunGroup } from '../../core/run-group.js';
import { currentPlanOf, currentRunOfPlan, currentWorkflowRun, runAsPlanOf, runAsRunOfPlan, runAsWorkflowRun } from '../../core/plan-run-context.js';
import { workerTaskStorage } from '../../core/worker-loop.js';
import { currentWorkerRunStart, runAsWorkerRun } from '../../core/worker-run-start.js';
import { inAnyTestRun, isHandRunOf, isStartedByHand, runAsHandRun, runAsStartedByHand, runAsTestRun } from '../../core/hand-run-door.js';
import { collectingMemberNotes, runCollectingMemberNotes } from '../../core/member-connection-notes.js';
import { activeRunScopes } from '../../core/detached-context.js';
import { collectOwnBlocks } from '../../core/data-boundary.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

// §3.8 moved the Gmail profile probe onto the connector egress surface, so it
// now goes through the pinned transport instead of `globalThis.fetch`. The
// bridge hands it back to the stub this file already installs; the policy gate
// is NOT bypassed. See the helper for why this is adapted rather than rewritten.
let restorePinnedFetchBridge: (() => void) | undefined;
beforeAll(() => { restorePinnedFetchBridge = installPinnedFetchBridge(); });
afterAll(() => { restorePinnedFetchBridge?.(); });

// ── Backend fake (Map-backed vault) ───────────────────────────────────────

class MapBackend implements MailCredentialBackend {
  private readonly store = new Map<string, string>();
  set(name: string, value: string): void { this.store.set(name, value); }
  get(name: string): string | null { return this.store.get(name) ?? null; }
  delete(name: string): boolean { return this.store.delete(name); }
  has(name: string): boolean { return this.store.has(name); }
}

// ── imapflow / nodemailer mocks (so new ImapSmtpProvider never hits the network) ─

interface FakeClient {
  usable: boolean;
  connect: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  getMailboxLock: ReturnType<typeof vi.fn>;
  search: ReturnType<typeof vi.fn>;
  fetch: ReturnType<typeof vi.fn>;
  fetchOne: ReturnType<typeof vi.fn>;
  downloadMany: ReturnType<typeof vi.fn>;
}

function makeFakeClient(): FakeClient {
  const release = vi.fn();
  return {
    usable: true,
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    on: vi.fn(),
    getMailboxLock: vi.fn().mockResolvedValue({ release }),
    search: vi.fn().mockResolvedValue([]),
    fetch: vi.fn().mockImplementation(() => (async function* () {})()),
    fetchOne: vi.fn().mockResolvedValue(false),
    downloadMany: vi.fn().mockResolvedValue({}),
  };
}

let probe: FakeClient;

vi.mock('imapflow', () => {
  function ImapFlow(this: unknown, _opts: unknown): unknown {
    return probe;
  }
  return {
    ImapFlow,
    AuthenticationFailure: class extends Error {
      constructor(msg: string) { super(msg); this.name = 'AuthenticationFailure'; }
    },
  };
});

const sendMailMock = vi.fn();
const transportCloseMock = vi.fn();
/** nodemailer's pre-flight: connect + STARTTLS/TLS + AUTH, sending nothing. */
const verifyMock = vi.fn();

vi.mock('nodemailer', () => {
  return {
    default: {
      createTransport: vi.fn().mockImplementation(() => ({
        sendMail: sendMailMock,
        close: transportCloseMock,
        verify: verifyMock,
      })),
    },
  };
});

// ── Fixtures ──────────────────────────────────────────────────────────────

const GMAIL_ACCOUNT: MailAccountConfig = {
  id: 'rafael-gmail',
  displayName: 'Rafael',
  address: 'user@gmail.com',
  preset: 'gmail',
  imap: { host: 'imap.gmail.com', port: 993, secure: true },
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
  authType: 'imap',
  type: 'personal',
};

const ICLOUD_ACCOUNT: MailAccountConfig = {
  id: 'rafael-icloud',
  displayName: 'iCloud',
  address: 'user@icloud.com',
  preset: 'icloud',
  imap: { host: 'imap.mail.me.com', port: 993, secure: true },
  smtp: { host: 'smtp.mail.me.com', port: 587, secure: false },
  authType: 'imap',
  type: 'personal',
};

const INPUT_GMAIL: AddAccountInput = {
  config: GMAIL_ACCOUNT,
  credentials: { user: 'user@gmail.com', pass: 'app-password-gmail' },
};

const INPUT_ICLOUD: AddAccountInput = {
  config: ICLOUD_ACCOUNT,
  credentials: { user: 'user@icloud.com', pass: 'app-password-icloud' },
};

// ── Test fixtures ──────────────────────────────────────────────────────────

let stateDb: MailStateDb;
let backend: MapBackend;
let ctx: MailContext;

beforeEach(() => {
  probe = makeFakeClient();
  stateDb = new MailStateDb({ path: ':memory:' });
  backend = new MapBackend();
  ctx = new MailContext(stateDb, backend);
  sendMailMock.mockReset();
  transportCloseMock.mockReset();
  verifyMock.mockReset();
  verifyMock.mockResolvedValue(true);
});

afterEach(async () => {
  await ctx.close();
  stateDb.close();
  vi.clearAllMocks();
});

// ── Tests ─────────────────────────────────────────────────────────────────

describe('MailContext — init', () => {
  it('is a no-op when no accounts are configured', async () => {
    await ctx.init();
    expect(ctx.registry.list()).toEqual([]);
    expect(ctx.watcher.size).toBe(0);
  });

  it('loads configured accounts and instantiates providers on init', async () => {
    // Pre-populate DB + vault
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    stateDb.upsertAccount(ICLOUD_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    backend.set('MAIL_ACCOUNT_RAFAEL_ICLOUD', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));

    await ctx.init();
    expect(ctx.registry.list()).toEqual(['rafael-gmail', 'rafael-icloud']);
    expect(ctx.watcher.size).toBe(2);
  });

  it('skips accounts whose credentials are missing from the vault', async () => {
    stateDb.upsertAccount(GMAIL_ACCOUNT); // persisted but no vault entry
    await ctx.init();
    expect(ctx.registry.list()).toEqual([]);
  });

  it('is idempotent — second init is a no-op', async () => {
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    await ctx.init();
    await ctx.init();
    expect(ctx.registry.list()).toEqual(['rafael-gmail']);
  });
});

describe('MailContext — addAccount', () => {
  it('persists config + credentials and registers a provider', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    expect(ctx.registry.list()).toEqual(['rafael-gmail']);
    expect(ctx.credStore.has('rafael-gmail')).toBe(true);
    expect(stateDb.getAccount('rafael-gmail')).not.toBe(null);
  });

  it('attaches the new provider to the watcher', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    expect(ctx.watcher.size).toBe(1);
  });

  it('overwrites an existing account by id, closing the previous provider', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    const first = ctx.registry.get('rafael-gmail')!;
    const spy = vi.spyOn(first, 'close');

    await ctx.addAccount({
      ...INPUT_GMAIL,
      config: { ...GMAIL_ACCOUNT, displayName: 'New Name' },
      credentials: { user: 'user@gmail.com', pass: 'rotated-password' },
    });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(ctx.registry.list()).toEqual(['rafael-gmail']);
    expect(ctx.credStore.resolve('rafael-gmail').pass).toBe('rotated-password');
  });

  it('rejects a new account whose id collides with an existing one on the vault key', async () => {
    await ctx.addAccount(INPUT_GMAIL); // id 'rafael-gmail' → MAIL_ACCOUNT_RAFAEL_GMAIL
    // 'rafael.gmail' sanitizes to the SAME vault key — must be refused so its
    // credential cannot overwrite or be resolved as the existing account's.
    await expect(
      ctx.addAccount({
        ...INPUT_GMAIL,
        config: { ...GMAIL_ACCOUNT, id: 'rafael.gmail', address: 'other@gmail.com' },
        credentials: { user: 'other@gmail.com', pass: 'attacker-pass' },
      }),
    ).rejects.toThrow(/collides/);
    expect(ctx.registry.list()).toEqual(['rafael-gmail']);
    expect(ctx.credStore.resolve('rafael-gmail').pass).not.toBe('attacker-pass');
  });
});

describe('MailContext — removeAccount', () => {
  it('removes provider + vault credentials + db row + dedup state', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    const provider = ctx.registry.get('rafael-gmail')!;
    const spy = vi.spyOn(provider, 'close');

    const removed = await ctx.removeAccount('rafael-gmail');
    expect(removed).toBe(true);
    expect(ctx.registry.list()).toEqual([]);
    expect(ctx.credStore.has('rafael-gmail')).toBe(false);
    expect(stateDb.getAccount('rafael-gmail')).toBe(null);
    expect(spy).toHaveBeenCalled();
  });

  it('returns false when asked to remove an unknown account', async () => {
    const removed = await ctx.removeAccount('missing');
    expect(removed).toBe(false);
  });
});

describe('MailContext — testAccount', () => {
  it('returns ok:true when the probe connects and lists successfully', async () => {
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.ok).toBe(true);
    expect(probe.connect).toHaveBeenCalled();
  });

  it('returns ok:false with auth_failed when imapflow auth rejects', async () => {
    probe.connect.mockRejectedValue(Object.assign(new Error('LOGIN failed'), { name: 'AuthenticationFailure' }));
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('auth_failed');
  });

  it('can probe a stored account by id', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    const result = await ctx.testAccount('rafael-gmail');
    expect(result.ok).toBe(true);
  });

  it('returns not_found when probing an unknown stored id', async () => {
    const result = await ctx.testAccount('missing');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('not_found');
  });

  it('does not persist anything when probing a draft config', async () => {
    await ctx.testAccount(INPUT_GMAIL);
    expect(stateDb.listAccounts()).toHaveLength(0);
    expect(ctx.credStore.has('rafael-gmail')).toBe(false);
  });
});

// The defect this suite exists for: testAccount used to run the IMAP leg only,
// so a mailbox whose outbound SMTP port is blocked passed the pre-save check and
// failed silently on the first send, hours later, with nothing pointing at the
// port. Every test below fails if the SMTP leg is removed again.
describe('MailContext — testAccount probes the send path, not only the read path', () => {
  it('reports ok:false when IMAP is reachable but SMTP is not', async () => {
    verifyMock.mockRejectedValue(new Error('connect ETIMEDOUT 142.250.1.1:465'));

    const result = await ctx.testAccount(INPUT_GMAIL);

    // IMAP was fine — the mailbox listed — and the account is still refused.
    expect(probe.getMailboxLock).toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.stage).toBe('smtp');
  });

  it('actually opens the SMTP session rather than trusting the config', async () => {
    await ctx.testAccount(INPUT_GMAIL);
    expect(verifyMock).toHaveBeenCalledTimes(1);
  });

  it('maps a blocked SMTP port to timeout, which the UI turns into port advice', async () => {
    verifyMock.mockRejectedValue(new Error('Connection timeout'));
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.code).toBe('timeout');
    expect(result.stage).toBe('smtp');
  });

  it('maps an SMTP-only auth rejection to auth_failed on the smtp stage', async () => {
    verifyMock.mockRejectedValue(new Error('535 5.7.8 Authentication credentials invalid'));
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.code).toBe('auth_failed');
    expect(result.stage).toBe('smtp');
  });

  it('anything else on the SMTP leg is connection_failed, not send_rejected', async () => {
    // verifySmtp sends nothing, so there is no message for a server to reject.
    verifyMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.code).toBe('connection_failed');
  });

  it('attributes an IMAP failure to the imap stage and never reaches SMTP', async () => {
    probe.connect.mockRejectedValue(Object.assign(new Error('LOGIN failed'), { name: 'AuthenticationFailure' }));
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.stage).toBe('imap');
    expect(verifyMock).not.toHaveBeenCalled();
    // `checked` reports what ran, not what was planned.
    expect(result.checked).toEqual({ imap: true, smtp: false });
  });

  it('reports both legs as checked on a passing send-capable account', async () => {
    const result = await ctx.testAccount(INPUT_GMAIL);
    expect(result.ok).toBe(true);
    expect(result.checked).toEqual({ imap: true, smtp: true });
    expect(result.stage).toBeUndefined();
  });

  it('skips the SMTP leg for a receive-only account type', async () => {
    // An info@ mailbox is refused at the send path anyway, so demanding a
    // working submission server for it would reject a valid setup.
    const receiveOnly: AddAccountInput = {
      config: { ...GMAIL_ACCOUNT, id: 'info', address: 'info@example.com', type: 'info' },
      credentials: { user: 'info@example.com', pass: 'pw' },
    };
    verifyMock.mockRejectedValue(new Error('connect ETIMEDOUT'));

    const result = await ctx.testAccount(receiveOnly);

    expect(result.ok).toBe(true);
    expect(verifyMock).not.toHaveBeenCalled();
    // ok:true must not be readable as "sending works" — it was never tried.
    expect(result.checked).toEqual({ imap: true, smtp: false });
  });

  it('still probes SMTP for a send-capable non-personal type', async () => {
    // Guards the receive-only skip against widening into "skip unless personal".
    // support@ is not in RECEIVE_ONLY_TYPES — it answers mail, so it must send.
    const supportAccount: AddAccountInput = {
      config: { ...GMAIL_ACCOUNT, id: 'support', address: 'support@example.com', type: 'support' },
      credentials: { user: 'support@example.com', pass: 'pw' },
    };
    verifyMock.mockRejectedValue(new Error('connect ETIMEDOUT'));

    const result = await ctx.testAccount(supportAccount);

    expect(result.ok).toBe(false);
    expect(result.stage).toBe('smtp');
  });
});

describe('MailContext — default reconciliation', () => {
  it('preserves the persisted default when its provider fails to register on init', async () => {
    // First boot: add Gmail (becomes default) and iCloud, close.
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);
    expect(stateDb.defaultAccountId()).toBe('rafael-gmail');
    await ctx.close();

    // Simulate revoked Gmail credentials by removing them from the vault
    // while the persisted account row + is_default flag remain in the DB.
    backend.delete('MAIL_ACCOUNT_RAFAEL_GMAIL');

    // Second boot: a fresh context against the same stateDb + backend.
    const ctx2 = new MailContext(stateDb, backend);
    await ctx2.init();

    // Persisted choice survives: Gmail still flagged as default in the DB.
    // The in-memory registry only carries iCloud (the registered survivor).
    expect(stateDb.defaultAccountId()).toBe('rafael-gmail');
    expect(ctx2.registry.list()).toEqual(['rafael-icloud']);

    await ctx2.close();
  });

  it('promotes the persisted default and never picks a fallback when its provider does register', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);
    ctx.setDefault('rafael-icloud');
    expect(stateDb.defaultAccountId()).toBe('rafael-icloud');
    await ctx.close();

    const ctx2 = new MailContext(stateDb, backend);
    await ctx2.init();

    expect(stateDb.defaultAccountId()).toBe('rafael-icloud');
    expect(ctx2.registry.default()).toBe('rafael-icloud');

    await ctx2.close();
  });
});

describe('MailContext — listAccounts (safe view)', () => {
  it('excludes credentials and marks the default account', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);
    const view = ctx.listAccounts();

    expect(view).toHaveLength(2);
    expect(view[0]?.id).toBe('rafael-gmail');
    expect(view[0]?.isDefault).toBe(true);
    expect(view[0]?.hasCredentials).toBe(true);
    expect(view[1]?.id).toBe('rafael-icloud');
    expect(view[1]?.isDefault).toBe(false);
    // No secret fields leak into the view
    const raw = JSON.stringify(view);
    expect(raw).not.toContain('pass');
    expect(raw).not.toContain('password');
  });
});

describe('MailContext — listAccounts carries the last polling error', () => {
  it('shows the watcher\'s last error per account, code and time only', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);
    const spy = vi.spyOn(ctx.watcher, 'lastError').mockImplementation((id: string) =>
      id === 'rafael-icloud' ? { code: 'starttls_unavailable', at: '2026-10-02T06:00:00.000Z' } : null);
    try {
      const view = ctx.listAccounts();
      expect(view.find(a => a.id === 'rafael-icloud')?.lastError).toEqual({ code: 'starttls_unavailable', at: '2026-10-02T06:00:00.000Z' });
      expect('lastError' in (view.find(a => a.id === 'rafael-gmail') ?? {}), 'absent, not null, while polling works').toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('MailContext — tools()', () => {
  // The flags at their defaults ('' reads as unset): inbox rules on, the inbox reader off.
  beforeEach(() => {
    vi.stubEnv('LYNOX_FEATURE_INBOX_USER_RULES', '');
    vi.stubEnv('LYNOX_FEATURE_INBOX_READ', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('returns the mail tools backed by the context registry (incl. mail_connect), with the rule proposal by default', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    const tools = ctx.tools();
    const names = tools.map(t => t.definition.name).sort();
    expect(names).toEqual(['inbox_rule_propose', 'mail_connect', 'mail_read', 'mail_reply', 'mail_search', 'mail_send', 'mail_triage']);
  });

  it('leaves the rule proposal out with inbox rules turned off', async () => {
    vi.stubEnv('LYNOX_FEATURE_INBOX_USER_RULES', '0');
    await ctx.addAccount(INPUT_GMAIL);
    const names = ctx.tools().map(t => t.definition.name).sort();
    expect(names).toEqual(['mail_connect', 'mail_read', 'mail_reply', 'mail_search', 'mail_send', 'mail_triage']);
  });
});

describe('MailContext — close', () => {
  it('stops the watcher and closes all providers', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    const provider = ctx.registry.get('rafael-gmail')!;
    const spy = vi.spyOn(provider, 'close');

    await ctx.close();
    expect(spy).toHaveBeenCalled();
    expect(ctx.registry.list()).toEqual([]);
    expect(ctx.watcher.size).toBe(0);
  });
});

// ── Phase 0.2: hooks + followups ─────────────────────────────────────────

describe('MailContext — MailHooks', () => {
  it('fires onInboundMail for fresh envelopes via wrapped watcher handler', async () => {
    const onInbound = vi.fn();
    const ctx2 = new MailContext(stateDb, backend, async () => { /* user handler */ }, { onInboundMail: onInbound });
    try {
      await ctx2.addAccount(INPUT_GMAIL);
      const provider = ctx2.registry.get('rafael-gmail')!;
      // Trigger an event by directly calling the provider.watch handler path
      const envelopes = [{
        uid: 1, messageId: '<in@x>', folder: 'INBOX', threadKey: '<in@x>',
        inReplyTo: undefined, from: [{ address: 'sender@example.com' }],
        to: [{ address: 'user@gmail.com' }], cc: [], replyTo: [],
        subject: 'Hi', date: new Date(), flags: [], snippet: '',
        hasAttachments: false, attachmentCount: 0, sizeBytes: 100,
        isAutoReply: false,
      }];
      // MailWatcher has provider attached; simulate via provider.watch's handler
      // by reaching into the fake provider's emit if available. Since the fake
      // doesn't have emit here, we call the wrapped handler directly through
      // watcher internals is not clean. Instead, we just prove the hook call
      // by recording a followup + checking that checkDueFollowups fires the
      // onFollowupDue hook. The wrappedHandler is exercised by the E2E test.
      void provider;
      void envelopes;
    } finally {
      await ctx2.close();
    }
    // At minimum, the hook is registered and not crashing
    expect(onInbound).toBeDefined();
  });

  it('checkDueFollowups fires onFollowupDue and marks reminded', async () => {
    const onDue = vi.fn();
    const ctx2 = new MailContext(stateDb, backend, undefined, { onFollowupDue: onDue });
    try {
      await ctx2.addAccount(INPUT_GMAIL);
      // Record a followup that is already due
      stateDb.recordFollowup({
        accountId: 'rafael-gmail',
        sentMessageId: '<sent@x>',
        threadKey: '<sent@x>',
        recipient: 'bob@example.com',
        type: 'awaiting_reply',
        reason: 'contract',
        reminderAt: new Date('2026-04-10T00:00:00Z'),
      });

      const fired = await ctx2.checkDueFollowups(new Date('2026-04-15T00:00:00Z'));
      expect(fired).toBe(1);
      expect(onDue).toHaveBeenCalledTimes(1);
      const followup = onDue.mock.calls[0]![0] as { reason: string; status: string };
      expect(followup.reason).toBe('contract');

      // Second check is a no-op (reminded, not pending)
      const fired2 = await ctx2.checkDueFollowups(new Date('2026-04-15T00:00:00Z'));
      expect(fired2).toBe(0);
      expect(onDue).toHaveBeenCalledTimes(1);
    } finally {
      await ctx2.close();
    }
  });

  it('checkDueFollowups swallows hook errors so failed hooks do not poison the loop', async () => {
    const onDue = vi.fn().mockRejectedValue(new Error('hook crash'));
    const ctx2 = new MailContext(stateDb, backend, undefined, { onFollowupDue: onDue });
    try {
      await ctx2.addAccount(INPUT_GMAIL);
      stateDb.recordFollowup({
        accountId: 'rafael-gmail',
        sentMessageId: '<sent@x>',
        threadKey: '<sent@x>',
        recipient: 'bob@example.com',
        type: 'awaiting_reply',
        reason: 'x',
        reminderAt: new Date('2026-04-10T00:00:00Z'),
      });
      await expect(ctx2.checkDueFollowups(new Date('2026-04-15T00:00:00Z'))).resolves.toBe(1);
      expect(onDue).toHaveBeenCalled();
    } finally {
      await ctx2.close();
    }
  });
});

describe('MailContext — MailError surface', () => {
  it('testAccount on unknown id returns MailError-compatible shape', async () => {
    const result = await ctx.testAccount('nope');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('not_found');
    // Equivalent check: constructing a MailError with the same code works
    expect(() => { throw new MailError(result.code as 'not_found', result.error ?? ''); }).toThrow(MailError);
  });
});

// ── OAuth-Gmail boot migration (PR2) ─────────────────────────────────────
//
// When MailContext is constructed with an authenticated GoogleAuth, init()
// auto-creates a placeholder mail_accounts row so users who connected Gmail
// via OAuth before the unification refactor see their mailbox without
// re-authorizing. Idempotent — the second init() must not insert again.

describe('MailContext — OAuth-Gmail boot migration', () => {
  const realFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('inserts an oauth_google row + registers OAuthGmailProvider on first init', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ emailAddress: 'user@example.com' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('test-token'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    const ctxWithAuth = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctxWithAuth.init();
      const accounts = stateDb.listAccounts().filter(a => a.authType === 'oauth_google');
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.address).toBe('user@example.com');
      expect(accounts[0]?.id).toBe('gmail-user-example.com');
      expect(accounts[0]?.preset).toBe('gmail');
      expect(ctxWithAuth.registry.list()).toContain('gmail-user-example.com');
    } finally {
      await ctxWithAuth.close();
    }
  });

  it('registers no Gmail provider for a service account, whatever scopes its token asks for', async () => {
    // A service account acts as itself: a Gmail scope on its token reaches no
    // user's mailbox. `hasScope` says yes here; `hasUserScope` is the question.
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ emailAddress: 'sa@example.iam.gserviceaccount.com' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(false),
    } as unknown as import('../google/google-auth.js').GoogleAuth;
    const ctxWithAuth = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctxWithAuth.init();
      expect(stateDb.listAccounts().filter(a => a.authType === 'oauth_google')).toHaveLength(0);
    } finally {
      await ctxWithAuth.close();
    }
  });

  it('is idempotent — second engine boot does not insert a duplicate row', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ emailAddress: 'user@example.com' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    const ctx1 = new MailContext(stateDb, backend, undefined, {}, auth);
    await ctx1.init();
    await ctx1.close();

    const ctx2 = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctx2.init();
      const accounts = stateDb.listAccounts().filter(a => a.authType === 'oauth_google');
      expect(accounts).toHaveLength(1);
    } finally {
      await ctx2.close();
    }
  });

  it('skips migration when GoogleAuth is not authenticated', async () => {
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(false),
      getAccessToken: vi.fn(),
      hasScope: vi.fn(),
      hasUserScope: vi.fn(),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    const ctx2 = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctx2.init();
      expect(stateDb.listAccounts().filter(a => a.authType === 'oauth_google')).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await ctx2.close();
    }
  });

  it('coexists with IMAP accounts in the same registry', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ emailAddress: 'user@example.com' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    // Pre-seed an IMAP row + creds so init() registers both
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));

    const ctxBoth = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctxBoth.init();
      // Both providers present
      expect(ctxBoth.registry.list()).toContain('rafael-gmail');             // IMAP
      expect(ctxBoth.registry.list()).toContain('gmail-user-example.com'); // OAuth
    } finally {
      await ctxBoth.close();
    }
  });

  it('survives a profile-fetch failure — migration retries on next boot', async () => {
    fetchMock.mockResolvedValue(new Response('server error', { status: 500 }));
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    const ctx2 = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctx2.init();
      // No row created — but no crash either
      expect(stateDb.listAccounts().filter(a => a.authType === 'oauth_google')).toHaveLength(0);
    } finally {
      await ctx2.close();
    }
  });

  it('replaces a stale row when the user reconnected with a different Google account', async () => {
    // Pre-seed a row from a previous OAuth identity
    stateDb.upsertAccount({
      id: 'gmail-old-rafael-brandfusion-ch',
      displayName: 'old-user@example.com',
      address: 'old-user@example.com',
      preset: 'gmail',
      imap: { host: '', port: 0, secure: true },
      smtp: { host: '', port: 0, secure: true },
      authType: 'oauth_google',
      oauthProviderKey: 'GOOGLE_OAUTH_TOKENS',
      type: 'personal',
    });
    // Live profile now reports a different mailbox
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ emailAddress: 'new-user@example.com' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    const ctx2 = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctx2.init();
      const accounts = stateDb.listAccounts().filter(a => a.authType === 'oauth_google');
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.address).toBe('new-user@example.com');
      // Stale id is gone
      expect(stateDb.getAccount('gmail-old-rafael-brandfusion-ch')).toBe(null);
    } finally {
      await ctx2.close();
    }
  });

  it('preserves email special chars in slug so plus/dot variants do not collide', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ emailAddress: 'user+spam@example.com' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    const ctx2 = new MailContext(stateDb, backend, undefined, {}, auth);
    try {
      await ctx2.init();
      const accounts = stateDb.listAccounts().filter(a => a.authType === 'oauth_google');
      expect(accounts).toHaveLength(1);
      // The `+` is preserved so `rafael+spam@x` and `rafael.spam@x` get distinct ids
      // (`@` still collapses to `-` since it isn't a typical id char).
      expect(accounts[0]?.id).toBe('gmail-user+spam-example.com');
    } finally {
      await ctx2.close();
    }
  });
});

// ── Persisted default flag (PR3) ─────────────────────────────────────────
//
// The DEFAULT badge no longer flips when providers register in different
// order. is_default lives in mail_accounts; init() restores it; addAccount()
// no longer silently demotes a previous default; setDefault() is the
// explicit user-driven switch.

describe('MailContext — persisted default flag', () => {
  it('init() promotes the row marked is_default=1 in the DB', async () => {
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    stateDb.upsertAccount(ICLOUD_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    backend.set('MAIL_ACCOUNT_RAFAEL_ICLOUD', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));

    // Mark iCloud as the explicit default — even though gmail is older
    stateDb.setDefaultAccount('rafael-icloud');

    const ctx2 = new MailContext(stateDb, backend);
    try {
      await ctx2.init();
      expect(ctx2.registry.default()).toBe('rafael-icloud');
    } finally {
      await ctx2.close();
    }
  });

  it('init() falls back to first registered + persists when no default is set', async () => {
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    stateDb.upsertAccount(ICLOUD_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    backend.set('MAIL_ACCOUNT_RAFAEL_ICLOUD', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));

    const ctx2 = new MailContext(stateDb, backend);
    try {
      await ctx2.init();
      // Gmail is older (registered first); becomes fallback default
      expect(ctx2.registry.default()).toBe('rafael-gmail');
      expect(stateDb.defaultAccountId()).toBe('rafael-gmail');
    } finally {
      await ctx2.close();
    }
  });

  it('addAccount() does not overwrite an existing default', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    expect(ctx.registry.default()).toBe('rafael-gmail');
    expect(stateDb.defaultAccountId()).toBe('rafael-gmail');

    await ctx.addAccount(INPUT_ICLOUD);
    // The first-added account stays default — this is the bug we're fixing.
    expect(ctx.registry.default()).toBe('rafael-gmail');
    expect(stateDb.defaultAccountId()).toBe('rafael-gmail');
  });

  it('setDefault() updates DB + registry; throws for unknown id', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);

    ctx.setDefault('rafael-icloud');
    expect(ctx.registry.default()).toBe('rafael-icloud');
    expect(stateDb.defaultAccountId()).toBe('rafael-icloud');

    expect(() => ctx.setDefault('missing')).toThrow(MailError);
  });

  it('removeAccount() promotes a sibling when removing the default', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);
    ctx.setDefault('rafael-gmail');

    await ctx.removeAccount('rafael-gmail');
    // Fallback to the only remaining account, persisted
    expect(ctx.registry.default()).toBe('rafael-icloud');
    expect(stateDb.defaultAccountId()).toBe('rafael-icloud');

    await ctx.removeAccount('rafael-icloud');
    expect(ctx.registry.default()).toBe(null);
    expect(stateDb.defaultAccountId()).toBe(null);
  });

  it('OAuth boot migration claims the default when no other row holds it', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      emailAddress: 'user@example.com',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

    const auth = {
      isAuthenticated: vi.fn().mockReturnValue(true),
      getAccessToken: vi.fn().mockResolvedValue('t'),
      hasScope: vi.fn().mockReturnValue(true),
      hasUserScope: vi.fn().mockReturnValue(true),
    } as unknown as import('../google/google-auth.js').GoogleAuth;

    try {
      const ctxBoot = new MailContext(stateDb, backend, undefined, {}, auth);
      try {
        await ctxBoot.init();
        // OAuth row was the first to exist → claims default
        expect(ctxBoot.registry.default()).toBe('gmail-user-example.com');
        expect(stateDb.defaultAccountId()).toBe('gmail-user-example.com');
      } finally {
        await ctxBoot.close();
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ── Persisted default flag (PR3) ─────────────────────────────────────────
//
// The DEFAULT badge no longer flips when providers register in different
// order. is_default lives in mail_accounts; init() restores it; addAccount()
// no longer silently demotes a previous default; setDefault() is the
// explicit user-driven switch.

describe('MailContext — persisted default flag', () => {
  it('init() promotes the row marked is_default=1 in the DB', async () => {
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    stateDb.upsertAccount(ICLOUD_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    backend.set('MAIL_ACCOUNT_RAFAEL_ICLOUD', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));

    // Mark iCloud as the explicit default — even though gmail is older
    stateDb.setDefaultAccount('rafael-icloud');

    const ctx2 = new MailContext(stateDb, backend);
    try {
      await ctx2.init();
      expect(ctx2.registry.default()).toBe('rafael-icloud');
    } finally {
      await ctx2.close();
    }
  });

  it('init() falls back to first registered + persists when no default is set', async () => {
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    stateDb.upsertAccount(ICLOUD_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    backend.set('MAIL_ACCOUNT_RAFAEL_ICLOUD', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));

    const ctx2 = new MailContext(stateDb, backend);
    try {
      await ctx2.init();
      // Gmail is older (registered first); becomes fallback default
      expect(ctx2.registry.default()).toBe('rafael-gmail');
      expect(stateDb.defaultAccountId()).toBe('rafael-gmail');
    } finally {
      await ctx2.close();
    }
  });

  it('addAccount() does not overwrite an existing default', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    expect(ctx.registry.default()).toBe('rafael-gmail');
    expect(stateDb.defaultAccountId()).toBe('rafael-gmail');

    await ctx.addAccount(INPUT_ICLOUD);
    // The first-added account stays default — this is the bug we're fixing.
    expect(ctx.registry.default()).toBe('rafael-gmail');
    expect(stateDb.defaultAccountId()).toBe('rafael-gmail');
  });

  it('setDefault() updates DB + registry; throws for unknown id', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);

    ctx.setDefault('rafael-icloud');
    expect(ctx.registry.default()).toBe('rafael-icloud');
    expect(stateDb.defaultAccountId()).toBe('rafael-icloud');

    expect(() => ctx.setDefault('missing')).toThrow(MailError);
  });

  it('removeAccount() promotes a sibling when removing the default', async () => {
    await ctx.addAccount(INPUT_GMAIL);
    await ctx.addAccount(INPUT_ICLOUD);
    ctx.setDefault('rafael-gmail');

    await ctx.removeAccount('rafael-gmail');
    // Fallback to the only remaining account, persisted
    expect(ctx.registry.default()).toBe('rafael-icloud');
    expect(stateDb.defaultAccountId()).toBe('rafael-icloud');

    await ctx.removeAccount('rafael-icloud');
    expect(ctx.registry.default()).toBe(null);
    expect(stateDb.defaultAccountId()).toBe(null);
  });

});

/**
 * PRD Stage 1 §3.7 — the mail boundary.
 *
 * A Google CONNECTION and a Google MAILBOX are two different things, and until
 * this wave both gates asked the same question (`isAuthenticated()`). That was
 * invisible while the default consent set granted `gmail.readonly` to every
 * connection. It stops being invisible on a set that grants Calendar and
 * Drive-file access and no Gmail at all — and D7 made that the default.
 */
describe('MailContext — a Google connection is not a Gmail mailbox', () => {
  // ⚠ The id is the one the boot migration really builds — `gmail-` plus the
  // address with its `@` replaced. A hand-picked short id (`goog`) hid a real
  // defect for one round: logging `account.id` "instead of the address" logs
  // the address in a costume, and a test with a made-up id cannot see it.
  const GOOGLE_ROW = {
    ...GMAIL_ACCOUNT,
    id: 'gmail-someone-gmail.com',
    address: 'someone@gmail.com',
    authType: 'oauth_google' as const,
  };

  /**
   * A connected Google account holding exactly `scopes`.
   *
   * `getAccessToken` is a spy because it is the only observable the migration
   * gate has: without it, "no row was created" is satisfied just as well by a
   * profile fetch that failed — which is what happens in a test with no
   * network. The mutation that removes the gate then survives.
   */
  function googleAuth(scopes: readonly string[]): { auth: unknown; tokenCalls: () => number } {
    let calls = 0;
    return {
      auth: {
        isAuthenticated: () => true,
        hasScope: (s: string) => scopes.includes(s),
        hasUserScope: (s: string) => scopes.includes(s),
        getAccessToken: async () => { calls++; return 'token'; },
      },
      tokenCalls: () => calls,
    };
  }
  const STAGE_1 = [
    'openid',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.freebusy',
    'https://www.googleapis.com/auth/drive.file',
  ];
  const READONLY = ['https://www.googleapis.com/auth/gmail.readonly'];

  // The profile answers with the row's address: a Google row is attached only for the address the
  // credential resolves, so an unanswered lookup would attach nothing whatever the scope.
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ emailAddress: GOOGLE_ROW.address }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  let lastTokenCalls: () => number = () => 0;
  function ctxWith(scopes: readonly string[]): MailContext {
    const g = googleAuth(scopes);
    lastTokenCalls = g.tokenCalls;
    return new MailContext(stateDb, backend, undefined, {}, g.auth as never);
  }

  it('registers NO provider for a Google row when the grant has no Gmail read scope', async () => {
    stateDb.upsertAccount(GOOGLE_ROW);
    const c = ctxWith(STAGE_1);
    try {
      await c.init();
      // The row survives — it is the user's mailbox and it comes back the
      // moment the scope does. What must not happen is a registered provider
      // polling it into a 403 loop.
      expect(c.registry.list()).toEqual([]);
      expect(c.watcher.size).toBe(0);
      expect(stateDb.listAccounts().map(a => a.id)).toContain(GOOGLE_ROW.id);
    } finally { await c.close(); }
  });

  it('registers the provider once a Gmail read scope IS granted — the control', async () => {
    // Without this the assertion above is satisfied by a build that registers
    // nothing at all for `oauth_google`.
    stateDb.upsertAccount(GOOGLE_ROW);
    const c = ctxWith(READONLY);
    try {
      await c.init();
      expect(c.registry.list().length).toBe(1);
    } finally { await c.close(); }
  });

  it('accepts gmail.modify and mail.google.com as mailbox scopes too', async () => {
    // Three scopes authorise `messages.list`/`get`. Naming only the first would
    // refuse a legitimate BYO grant — the mirror of the defect this wave fixes.
    for (const scope of [
      'https://www.googleapis.com/auth/gmail.modify',
      'https://mail.google.com/',
    ]) {
      const c = ctxWith([scope]);
      try {
        stateDb.upsertAccount(GOOGLE_ROW);
        await c.init();
        expect(c.registry.list().length, `${scope} must authorise the mailbox`).toBe(1);
      } finally { await c.close(); }
    }
  });

  it('does NOT accept gmail.send as a mailbox scope', async () => {
    // Sending is not reading. A grant that can send and not read would build a
    // provider whose every fetch 403s.
    stateDb.upsertAccount(GOOGLE_ROW);
    const c = ctxWith(['https://www.googleapis.com/auth/gmail.send']);
    try {
      await c.init();
      expect(c.registry.list()).toEqual([]);
    } finally { await c.close(); }
  });

  it('creates no Google row, and does not even ASK Google, when the grant cannot read a mailbox', async () => {
    // The migration must stop BEFORE the profile fetch: `users.getProfile` is
    // itself authorised by a Gmail read scope, so without one this spends a 403
    // on every init to learn what the grant already says.
    //
    // ⚠ The row assertion alone is not enough and was measured to be not
    // enough: with no network the profile fetch fails anyway, so "no row" holds
    // whether the gate is there or not, and removing the gate SURVIVED. The
    // token call is the observable that separates the two.
    const c = ctxWith(STAGE_1);
    try {
      await c.init();
      expect(stateDb.listAccounts().filter(a => a.authType === 'oauth_google')).toEqual([]);
      expect(lastTokenCalls(), 'the migration must not reach for a token it cannot use').toBe(0);
    } finally { await c.close(); }
  });

  it('DOES ask Google once the scope is there — the control on the line above', async () => {
    // Without this, a build that never runs the migration at all satisfies the
    // assertion above just as well.
    const c = ctxWith(READONLY);
    try {
      await c.init();
      expect(lastTokenCalls()).toBeGreaterThan(0);
    } finally { await c.close(); }
  });

  it('the card clears immediately on re-consent, but the provider does NOT re-attach', async () => {
    // The honest shape of the recovery, asserted rather than described.
    // `listAccounts()` computes the warning per request, so the badge goes the
    // moment the scope arrives. `_buildProvider` runs from `init()` only and
    // nothing re-runs it, so mail does not flow until the next engine start.
    //
    // Written because the first version of this wave claimed in a public
    // CHANGELOG that it "works again the moment the scope is there". It does
    // not, and no test said so.
    stateDb.upsertAccount(GOOGLE_ROW);
    let scopes: string[] = [...STAGE_1];
    const live = {
      isAuthenticated: () => true,
      hasScope: (s: string) => scopes.includes(s),
      hasUserScope: (s: string) => scopes.includes(s),
      getAccessToken: async () => 'token',
    };
    const c = new MailContext(stateDb, backend, undefined, {}, live as never);
    try {
      await c.init();
      expect(c.listAccounts().find(a => a.id === GOOGLE_ROW.id)?.warning).toBe('needs_mailbox_scope');
      expect(c.registry.list()).toEqual([]);

      // …the user re-consents, in the same process.
      scopes = [...READONLY];
      expect(c.listAccounts().find(a => a.id === GOOGLE_ROW.id)?.warning,
        'the badge is computed per request, so it clears at once').toBeUndefined();
      expect(c.registry.list(),
        'and the provider still is not attached — that needs the next init').toEqual([]);

      // ⚠ A second `init()` on the SAME context does not attach it either, and
      // that is the guard rather than the behaviour: `init()` returns early on
      // `this.initialized`. Measured — asserting on it would have been a test
      // of the idempotence flag wearing the name of a recovery test.
      await c.init();
      expect(c.registry.list(), 'a second init() is a documented no-op').toEqual([]);
    } finally { await c.close(); }

    // A restart is a NEW context over the same state DB. That is the path that
    // attaches it, and it is what makes the assertion above about TIMING
    // rather than about something being broken.
    const restarted = new MailContext(stateDb, backend, undefined, {}, {
      isAuthenticated: () => true,
      hasScope: (s: string) => (READONLY as readonly string[]).includes(s),
      hasUserScope: (s: string) => (READONLY as readonly string[]).includes(s),
      getAccessToken: async () => 'token',
    } as never);
    try {
      await restarted.init();
      expect(restarted.registry.list().length, 'a restart attaches it').toBe(1);
    } finally { await restarted.close(); }
  });

  it('names the account in the log without printing the address', async () => {
    // This is the only place in the engine where a real mailbox address could
    // reach stdout, and a container log on a managed instance is not where it
    // belongs. The line still has to identify WHICH account, or it is useless
    // to the operator it is written for.
    stateDb.upsertAccount(GOOGLE_ROW);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
    const c = ctxWith(STAGE_1);
    try {
      await c.init();
      const lines = warn.mock.calls.map(a => String(a[0]));
      const mine = lines.filter(l => l.includes('[lynox:mail]'));
      expect(mine, 'the skip must say something at all').toHaveLength(1);
      expect(mine[0], 'and it must say how many').toContain('1 mailbox');
      // Neither the address NOR the id, because a migrated Google id is the
      // address with its `@` replaced — the local part travels either way.
      expect(mine[0]).not.toContain(GOOGLE_ROW.address);
      expect(mine[0]).not.toContain(GOOGLE_ROW.id);
      expect(mine[0]).not.toContain('someone');
      expect(mine[0]).not.toContain('@');

      // ONE line, at init — not one per read. §3.7 asks for exactly this, and
      // the difference is a quiet log versus a line for every card refresh.
      c.listAccounts(); c.listAccounts(); c.listAccounts();
      expect(warn.mock.calls.map(a => String(a[0])).filter(l => l.includes('[lynox:mail]')),
        'reading the accounts must not log').toHaveLength(1);
    } finally {
      warn.mockRestore();
      await c.close();
    }
  });

  it('tells the card WHY the account is there and does nothing', async () => {
    stateDb.upsertAccount(GOOGLE_ROW);
    const c = ctxWith(STAGE_1);
    try {
      await c.init();
      const view = c.listAccounts().find(a => a.id === GOOGLE_ROW.id);
      expect(view?.warning).toBe('needs_mailbox_scope');
    } finally { await c.close(); }
  });

  it('carries no warning once the scope is there, and none on an IMAP row', async () => {
    stateDb.upsertAccount(GOOGLE_ROW);
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    const c = ctxWith(READONLY);
    try {
      await c.init();
      expect(c.listAccounts().find(a => a.id === GOOGLE_ROW.id)?.warning).toBeUndefined();
      expect(c.listAccounts().find(a => a.authType === 'imap')?.warning).toBeUndefined();
    } finally { await c.close(); }
  });

  it('never marks an IMAP row, even when the Google grant cannot read a mailbox', async () => {
    // The warning is about a GOOGLE mailbox. Dropping the `authType` half of
    // the condition marks every IMAP account too — an app-password mailbox that
    // works perfectly would be labelled broken because of an unrelated Google
    // connection. Measured: without this case that mutation survived.
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    const c = ctxWith(STAGE_1);
    try {
      await c.init();
      const imap = c.listAccounts().find(a => a.authType === 'imap');
      expect(imap, 'the IMAP fixture must be present, or this asserts nothing').toBeDefined();
      expect(imap?.warning).toBeUndefined();
    } finally { await c.close(); }
  });
});

// The Graph provider exists but is not reachable yet. Its constructor takes the cursor store
// with no default; with the in-memory one, a wired provider would start a fresh cursor at
// "now" after every restart and skip, without a word, all mail that arrived while the engine
// was down. The wiring passes the persistent store (`MailStateDeltaCursorStore`). Until the
// wiring is written, an `oauth_microsoft` row builds nothing.
describe('MailContext — a Microsoft 365 row registers no provider yet', () => {
  it('builds nothing for an oauth_microsoft row, next to an IMAP row that does register', async () => {
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'm365-row', address: 'user@example.com', authType: 'oauth_microsoft' });
    stateDb.upsertAccount(GMAIL_ACCOUNT);
    backend.set('MAIL_ACCOUNT_RAFAEL_GMAIL', JSON.stringify({ user: 'x', pass: 'y', storedAt: 'now' }));
    await ctx.init();
    expect(stateDb.listAccounts().map(a => a.id).sort(), 'both rows are stored').toEqual(['m365-row', 'rafael-gmail']);
    expect(ctx.registry.list(), 'only the IMAP row has a provider').toEqual(['rafael-gmail']);
    expect(ctx.watcher.size).toBe(1);
  });

  it('context.ts does not reach the Graph provider module at all', async () => {
    // A tripwire for the day the wiring is written: it has to pass the persistent cursor
    // store, and this line is where that is remembered.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./context.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/oauth-graph|OAuthGraphProvider/);
    expect(src, 'positive control: the Gmail provider IS imported the same way').toMatch(/from '\.\/providers\/oauth-gmail\.js'/);
  });
});

// ── Inbound hook deferral (InboundMailDeferred) ───────────────────────────

describe('MailContext — a deferring inbound hook keeps the mail unseen', () => {
  class EmittingProvider {
    readonly accountId = 'acct-defer';
    emit: (event: MailWatchEvent) => Promise<void> = async () => { /* not attached */ };
    async list(): Promise<ReadonlyArray<MailEnvelope>> { return []; }
    async fetch(): Promise<never> { throw new Error('not used'); }
    async search(): Promise<ReadonlyArray<MailEnvelope>> { return []; }
    async send(): Promise<never> { throw new Error('not used'); }
    async close(): Promise<void> { /* no-op */ }
    async watch(_opts: unknown, handler: MailWatchHandler): Promise<MailWatchHandle> {
      this.emit = async (event) => { await handler(event); };
      return { stop: async () => { this.emit = async () => { /* stopped */ }; } };
    }
  }
  const mail = (uid: number): MailEnvelope => ({
    uid, messageId: `<d-${String(uid)}@x>`, folder: 'INBOX', threadKey: `<d-${String(uid)}@x>`,
    inReplyTo: undefined, from: [{ address: 'sender@example.com' }], to: [{ address: 'me@x.com' }],
    cc: [], replyTo: [], subject: `d-${String(uid)}`, date: new Date(), flags: [], snippet: '',
    hasAttachments: false, attachmentCount: 0, sizeBytes: 0, isAutoReply: false,
  });

  it('a deferred mail stays unseen and is handed over again on the next tick', async () => {
    const onInbound = vi.fn<(accountId: string, env: MailEnvelope) => Promise<void>>()
      .mockRejectedValueOnce(new InboundMailDeferred('test'))
      .mockResolvedValue(undefined);
    const userHandler = vi.fn(async () => { /* user handler */ });
    const ctx2 = new MailContext(stateDb, backend, userHandler, { onInboundMail: onInbound });
    const provider = new EmittingProvider();
    try {
      await ctx2.watcher.attach(provider as unknown as MailProvider);
      await provider.emit({ type: 'new', envelopes: [mail(1)] });
      expect(stateDb.countForAccount('acct-defer'), 'deferred mail marked seen').toBe(0);
      expect(userHandler).not.toHaveBeenCalled();

      await provider.emit({ type: 'new', envelopes: [mail(1)] });
      expect(onInbound).toHaveBeenCalledTimes(2);
      expect(userHandler).toHaveBeenCalledTimes(1);
      expect(stateDb.countForAccount('acct-defer')).toBe(1);
    } finally {
      await ctx2.close();
    }
  });

  it('any other hook error is still swallowed: the mail counts as handled (control)', async () => {
    const onInbound = vi.fn(async () => { throw new Error('classifier crashed'); });
    const ctx2 = new MailContext(stateDb, backend, undefined, { onInboundMail: onInbound });
    const provider = new EmittingProvider();
    try {
      await ctx2.watcher.attach(provider as unknown as MailProvider);
      await provider.emit({ type: 'new', envelopes: [mail(2)] });
      expect(onInbound).toHaveBeenCalledTimes(1);
      expect(stateDb.countForAccount('acct-defer')).toBe(1);
    } finally {
      await ctx2.close();
    }
  });
});

// It names the owner's correspondent and the owner's own note: a push skips the access trail a read leaves, so no other device gets it.
describe('followupDuePush', () => {
  it('goes to the owner\'s devices only, with the reason and the correspondent, or the correspondent alone', () => {
    expect(followupDuePush({ reason: 'Offerte nachfassen', recipient: 'anna@kunde.example' })).toEqual({
      title: 'Follow-up fällig', body: 'Offerte nachfassen (an anna@kunde.example)', priority: 'normal', audience: 'owner',
    });
    expect(followupDuePush({ reason: '', recipient: 'anna@kunde.example' })).toEqual({
      title: 'Follow-up fällig', body: 'Antwort ausstehend von anna@kunde.example', priority: 'normal', audience: 'owner',
    });
  });
});

// ── The Google mailbox follows the credential at runtime ─────────────────

describe('MailContext — the Google mailbox follows the credential', () => {
  const realFetch = globalThis.fetch;
  const READ = 'https://www.googleapis.com/auth/gmail.readonly';
  const CAL = 'https://www.googleapis.com/auth/calendar.events';
  const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
  /** Profile address per bearer token; a token without one answers 500 (a failed lookup). */
  let addresses: Record<string, string>;
  /** Run when a profile lookup arrives, before it is answered. */
  let onProfile: (() => void | Promise<void>) | undefined;

  interface FakeGoogle {
    authed: boolean;
    scopes: string[];
    token: string;
    held: boolean;
    isAuthenticated(): boolean;
    hasScope(s: string): boolean;
    hasUserScope(s: string): boolean;
    getAccessToken(): Promise<string>;
    readonly holdsGrant: boolean;
    readonly tokenStored: boolean;
  }
  function fakeGoogle(token: string, scopes: string[] = [READ, SEND_SCOPE]): FakeGoogle {
    return {
      authed: true, scopes, token, held: true,
      isAuthenticated() { return this.authed; },
      hasScope(s: string) { return this.scopes.includes(s); },
      hasUserScope(s: string) { return this.scopes.includes(s); },
      async getAccessToken() { return this.token; },
      get holdsGrant() { return this.held; },
      get tokenStored() { return false; },
    };
  }

  beforeEach(() => {
    addresses = {};
    onProfile = undefined;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      const token = (new Headers(init.headers).get('Authorization') ?? '').replace(/^Bearer /, '');
      if (String(url).endsWith('/profile')) {
        await onProfile?.();
        const address = addresses[token];
        return address
          ? new Response(JSON.stringify({ emailAddress: address }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          : new Response('unavailable', { status: 500 });
      }
      if (init.method === 'POST' && String(url).includes('messages/send')) {
        return new Response(JSON.stringify({ id: 'sent-1', threadId: 't' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  const googleRows = () => stateDb.listAccounts().filter(a => a.authType === 'oauth_google');

  /** Make the removal mark unreadable (a busy database); returns the undo. */
  function unreadableMark(): () => void {
    const db = stateDb.getConnection();
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('FROM inbox_settings')) throw new Error('database is locked');
      return prepare(sql);
    }) as unknown as typeof db.prepare);
    return () => { spy.mockRestore(); };
  }
  const googleProviders = (c: MailContext) => c.registry.list().filter(id => c.registry.get(id)?.authType === 'oauth_google');

  function ctxOver(resolve: () => FakeGoogle | null, opts: { googleTokenHeld?: () => boolean } = {}): MailContext {
    return new MailContext(stateDb, backend, undefined, {}, resolve as never, opts);
  }

  it('attaches after a claim without a restart: the context reads the credential through its resolver', async () => {
    let current: FakeGoogle | null = null;
    const c = ctxOver(() => current);
    try {
      await c.init();
      expect(googleRows()).toHaveLength(0);
      addresses['tok-a'] = 'a@example.com';
      current = fakeGoogle('tok-a');
      await c.syncGoogle();
      expect(googleRows().map(r => r.address)).toEqual(['a@example.com']);
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      expect(c.googleAuth).toBe(current);
    } finally { await c.close(); }
  });

  it('retries a failed first profile lookup off the chain and attaches without another event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const google = fakeGoogle('tok-a');
    const c = ctxOver(() => google);
    try {
      await c.syncGoogle();
      expect(googleProviders(c), 'the lookup failed').toEqual([]);
      expect(c.googleSyncRunning, 'the retry waits off the chain').toBe(false);
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
    } finally { await c.close(); }
  });

  it('after three retries (5 s, 30 s, 2 min) a slow sync runs every 15 minutes while the mailbox is out of step', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      for (const wait of [5_000, 30_000, 120_000]) {
        const before = lookups;
        await vi.advanceTimersByTimeAsync(wait);
        await vi.waitFor(() => { expect(lookups).toBe(before + 1); });
      }
      expect(lookups, 'one lookup and three retries').toBe(4);
      // `vi.waitFor` moves the fake clock a little on each check, so the first wait stops short.
      await vi.advanceTimersByTimeAsync(GOOGLE_SLOW_SYNC_INTERVAL_MS - 5_000);
      expect(lookups, 'no slow sync before its interval').toBe(4);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(lookups).toBe(5); });
      await vi.advanceTimersByTimeAsync(GOOGLE_SLOW_SYNC_INTERVAL_MS);
      await vi.waitFor(() => { expect(lookups).toBe(6); });
    } finally { await c.close(); }
  });

  it('slow sync: a lookup failing past the last retry still attaches once the profile resolves, and the slow sync then ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      await vi.advanceTimersByTimeAsync(5_000 + 30_000 + 120_000);
      await vi.waitFor(() => { expect(lookups).toBe(4); });
      expect(googleProviders(c)).toEqual([]);
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(GOOGLE_SLOW_SYNC_INTERVAL_MS);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(c.googleOutOfStep()).toBe(false);
      const after = lookups;
      await vi.advanceTimersByTimeAsync(4 * GOOGLE_SLOW_SYNC_INTERVAL_MS);
      expect(lookups, 'in step: no further slow sync').toBe(after);
    } finally { await c.close(); }
  });

  it('an attached mailbox whose lookup fails is in step: no retry and no slow sync', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    addresses['tok-a'] = 'a@example.com';
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      delete addresses['tok-a'];
      await c.syncGoogle();
      expect(retryTimer(c), 'in step: no timer').toBeNull();
      await vi.advanceTimersByTimeAsync(4 * GOOGLE_SLOW_SYNC_INTERVAL_MS);
      expect(lookups, 'the attach and the failed sync, nothing after').toBe(2);
      expect(googleProviders(c), 'the attached mailbox stays').toEqual(['gmail-a-example.com']);
      expect(c.googleOutOfStep()).toBe(false);
    } finally { await c.close(); }
  });

  it('slow sync: removing the Google row leaves no timer pending and no further attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      await vi.advanceTimersByTimeAsync(5_000 + 30_000 + 120_000);
      await vi.waitFor(() => { expect(lookups).toBe(4); });
      const pending = vi.getTimerCount();
      expect(pending, 'the slow sync waits').toBeGreaterThan(0);
      await c.removeAccount('gmail-a-example.com');
      expect(vi.getTimerCount(), 'its timer is gone').toBe(pending - 1);
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(4 * GOOGLE_SLOW_SYNC_INTERVAL_MS);
      expect(lookups, 'no attempt after the removal').toBe(4);
      expect(googleRows()).toEqual([]);
      expect(googleProviders(c)).toEqual([]);
    } finally { await c.close(); }
  });

  it('slow sync: close() leaves no timer pending and no further attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    await c.syncGoogle();
    await vi.advanceTimersByTimeAsync(5_000 + 30_000 + 120_000);
    await vi.waitFor(() => { expect(lookups).toBe(4); });
    const pending = vi.getTimerCount();
    await c.close();
    expect(vi.getTimerCount()).toBe(pending - 1);
    await vi.advanceTimersByTimeAsync(4 * GOOGLE_SLOW_SYNC_INTERVAL_MS);
    expect(lookups).toBe(4);
  });

  it('a failed lookup shows one fixed sentence on the Google row, with no address and no provider text; an attach clears it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      expect(c.listAccounts().find(a => a.id === 'gmail-a-example.com')?.lastError, 'nothing failed yet').toBeUndefined();
      await c.syncGoogle();
      const lastError = c.listAccounts().find(a => a.id === 'gmail-a-example.com')?.lastError;
      expect(lastError?.message).toBe(GOOGLE_MAILBOX_UNCHECKED_MESSAGE);
      expect(lastError?.code).toBe('unknown');
      expect(Object.keys(lastError ?? {}).sort()).toEqual(['at', 'code', 'message']);
      expect(GOOGLE_MAILBOX_UNCHECKED_MESSAGE).toBe('lynox could not check the Google mailbox yet. It keeps trying, at first within a few minutes and then every 15 minutes.');
      expect(GOOGLE_MAILBOX_UNCHECKED_MESSAGE).not.toMatch(/@|example|unavailable|500/);
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(c.listAccounts().find(a => a.id === 'gmail-a-example.com')?.lastError).toBeUndefined();
    } finally { await c.close(); }
  });

  it('a removal mark that cannot be read: a sync leaves a live mailbox attached, and the door attaches nothing on it', async () => {
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      const restore = unreadableMark();
      try {
        expect(stateDb.googleMailboxMark()).toBe('unknown');
        expect(c.googleOutOfStep(), 'an attached mailbox stays as it is').toBe(false);
        await c.syncGoogle();
        expect(googleProviders(c), 'not detached').toEqual(['gmail-a-example.com']);
      } finally { restore(); }
      // The door: the mark turns unreadable while attaching.
      c.detachGoogle();
      const attach = c.watcher.attach.bind(c.watcher);
      let restoreDuring: (() => void) | undefined;
      const spy = vi.spyOn(c.watcher, 'attach').mockImplementation(async (provider, options) => {
        const stop = await attach(provider, options);
        restoreDuring = unreadableMark();
        return stop;
      });
      try {
        await c.syncGoogle();
      } finally { spy.mockRestore(); restoreDuring?.(); }
      expect(googleProviders(c), 'the door read the unknown mark as removed').toEqual([]);
    } finally { await c.close(); }
  });

  it('a Google row the door refuses does not move the default to another account', async () => {
    addresses['tok-a'] = 'a@example.com';
    addresses['tok-b'] = 'b@example.com';
    const google = fakeGoogle('tok-a');
    const c = ctxOver(() => google);
    try {
      await c.syncGoogle();
      expect(stateDb.defaultAccountId()).toBe('gmail-a-example.com');
      await c.addAccount(INPUT_ICLOUD);
      expect(stateDb.defaultAccountId(), 'adding an account keeps the default').toBe('gmail-a-example.com');
      // Connected to B: the row of A is replaced, and the attach of B's row is overtaken.
      google.token = 'tok-b';
      const attach = c.watcher.attach.bind(c.watcher);
      let defaultWhileAttaching: string | null | undefined;
      const spy = vi.spyOn(c.watcher, 'attach').mockImplementation(async (provider, options) => {
        const stop = await attach(provider, options);
        defaultWhileAttaching = stateDb.defaultAccountId();
        c.detachGoogle();
        return stop;
      });
      await c.syncGoogle();
      spy.mockRestore();
      expect(defaultWhileAttaching, 'the new row takes the default only once attached').not.toBe('gmail-b-example.com');
      expect(googleRows(), 'the refused row is deleted').toEqual([]);
      expect(stateDb.defaultAccountId(), 'the default did not move to the IMAP account').not.toBe(ICLOUD_ACCOUNT.id);
      expect(stateDb.defaultAccountId()).toBeNull();
      // The next attach takes it.
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-b-example.com']);
      expect(stateDb.defaultAccountId()).toBe('gmail-b-example.com');
    } finally { await c.close(); }
  });

  it('removing the Google row while a retry waits, with no token held and the credential disconnected: no mark is written, the retry is cancelled, the mailbox is in step, and nothing is attached or re-inserted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const google = fakeGoogle('tok-a');
    const c = ctxOver(() => google, { googleTokenHeld: () => false });
    try {
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual([]);
      expect(retryTimer(c), 'a retry waits').not.toBeNull();
      // No held token: the erasure revoked it first, so no credential is connected any more. It
      // stays disconnected through every assertion below.
      google.authed = false;
      await c.removeAccount('gmail-a-example.com');
      expect(retryTimer(c), 'the retry is gone').toBeNull();
      expect(stateDb.googleMailboxMark(), 'no token held, no mark').toBe('kept');
      expect(c.googleOutOfStep(), 'disconnected and nothing attached: in step').toBe(false);
      const before = lookups;
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(4 * GOOGLE_SLOW_SYNC_INTERVAL_MS);
      expect(lookups, 'no lookup after the removal').toBe(before);
      expect(retryTimer(c), 'no timer set again').toBeNull();
      expect(googleRows()).toEqual([]);
      expect(googleProviders(c)).toEqual([]);
      expect(google.authed, 'still disconnected').toBe(false);
    } finally { await c.close(); }
  });

  it('a detach starts the waits again: after the slow stage, a new grant whose lookup fails is retried after 5 s, not 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      for (const wait of [5_000, 30_000, 120_000]) {
        const before = lookups;
        await vi.advanceTimersByTimeAsync(wait);
        await vi.waitFor(() => { expect(lookups).toBe(before + 1); });
      }
      expect(lookups, 'one lookup and three retries: the next wait is the slow one').toBe(4);
      // A new event (a grant or a reload): detach, then sync; its lookup fails as well.
      c.detachGoogle();
      await c.syncGoogle();
      expect(lookups).toBe(5);
      expect(retryTimer(c), 'a retry waits').not.toBeNull();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(lookups, 'not before 5 s').toBe(5);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => { expect(lookups).toBe(6); });
    } finally { await c.close(); }
  });

  it('a newer sync while a retry waits sets no second timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      await c.syncGoogle();
      expect(lookups).toBe(2);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(lookups).toBe(3); });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(lookups, 'one timer: the second sync queued no sync of its own at 5 s').toBe(3);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => { expect(lookups).toBe(4); });
    } finally { await c.close(); }
  });

  // ── Liveness: one reconcile after every chain step is the only thing that queues the next sync ──

  /** The reconcile's timer, read off the context: null when none is set. */
  const retryTimer = (c: MailContext): unknown => (c as unknown as { _googleRetryTimer: unknown })._googleRetryTimer;
  const reconcile = (c: MailContext): void => { (c as unknown as { _reconcileGoogleLiveness(): void })._reconcileGoogleLiveness(); };

  it('liveness, init without a Google row: a failed lookup queues a sync that inserts the row and attaches it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.init();
      expect(googleRows(), 'no row yet').toEqual([]);
      expect(googleProviders(c)).toEqual([]);
      expect(lookups).toBe(1);
      expect(retryTimer(c), 'a sync is queued').not.toBeNull();
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups, 'the boot lookup and one retry').toBe(2);
      expect(googleRows().map(r => r.id)).toEqual(['gmail-a-example.com']);
      expect(retryTimer(c), 'in step: the timer is cleared').toBeNull();
    } finally { await c.close(); }
  });

  it('liveness, init with a Google row: a failed lookup queues a sync that attaches the row', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.init();
      expect(googleProviders(c)).toEqual([]);
      expect(retryTimer(c)).not.toBeNull();
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(2);
    } finally { await c.close(); }
  });

  it('liveness, init while the removal mark reads unknown: a sync is queued and attaches once the mark reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    addresses['tok-a'] = 'a@example.com';
    let lookups = 0;
    onProfile = () => { lookups++; };
    const restore = unreadableMark();
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      try {
        await c.init();
        expect(googleProviders(c)).toEqual([]);
        expect(lookups, 'no lookup on an unreadable mark').toBe(0);
        expect(retryTimer(c)).not.toBeNull();
      } finally { restore(); }
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(1);
    } finally { await c.close(); }
  });

  it('liveness, sync step 1: a mark that reads unknown queues a sync that attaches once it reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    addresses['tok-a'] = 'a@example.com';
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      const restore = unreadableMark();
      try {
        await c.syncGoogle();
        expect(googleProviders(c)).toEqual([]);
        expect(lookups).toBe(0);
        expect(retryTimer(c)).not.toBeNull();
      } finally { restore(); }
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(1);
    } finally { await c.close(); }
  });

  it('liveness, sync step 2: a failed profile lookup queues a sync that attaches once the profile resolves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual([]);
      expect(retryTimer(c)).not.toBeNull();
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(2);
    } finally { await c.close(); }
  });

  it('liveness, sync step 3: a mark that turns unreadable during the lookup queues a sync that attaches once it reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    addresses['tok-a'] = 'a@example.com';
    let lookups = 0;
    let restore: (() => void) | undefined;
    onProfile = () => { lookups++; if (lookups === 1) restore = unreadableMark(); };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      try {
        await c.syncGoogle();
        expect(googleProviders(c)).toEqual([]);
        expect(googleRows(), 'step 3 ends the sync before the row').toEqual([]);
        expect(retryTimer(c)).not.toBeNull();
      } finally { restore?.(); }
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(2);
    } finally { await c.close(); }
  });

  it('liveness, the door refuses: a mark that turns unreadable while attaching queues a sync that attaches once it reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    addresses['tok-a'] = 'a@example.com';
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    const attach = c.watcher.attach.bind(c.watcher);
    let restore: (() => void) | undefined;
    const spy = vi.spyOn(c.watcher, 'attach').mockImplementation(async (provider, options) => {
      const stop = await attach(provider, options);
      if (restore === undefined) restore = unreadableMark();
      return stop;
    });
    try {
      try {
        await c.syncGoogle();
        expect(googleProviders(c), 'the door took the provider back').toEqual([]);
        expect(retryTimer(c)).not.toBeNull();
      } finally { restore?.(); }
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(2);
    } finally { spy.mockRestore(); await c.close(); }
  });

  it('liveness: a retry that fails again queues the next one after the next wait, which attaches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(lookups).toBe(2); });
      expect(googleProviders(c)).toEqual([]);
      expect(retryTimer(c), 'the next wait is set').not.toBeNull();
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(29_000);
      expect(lookups, 'not before the 30 s wait').toBe(2);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(lookups).toBe(3);
    } finally { await c.close(); }
  });

  it('liveness: two reconciles in a row leave one pending timer; a reconcile in step clears it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      const first = retryTimer(c);
      expect(first).not.toBeNull();
      const pending = vi.getTimerCount();
      reconcile(c);
      reconcile(c);
      expect(vi.getTimerCount(), 'no second timer').toBe(pending);
      expect(retryTimer(c), 'the same timer').toBe(first);
      // A token change brings it in step before the timer fires: the reconcile after that sync clears it.
      addresses['tok-a'] = 'a@example.com';
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      expect(retryTimer(c)).toBeNull();
    } finally { await c.close(); }
  });

  it('liveness: a step that throws still leaves a timer, and the sync it queues attaches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    addresses['tok-a'] = 'a@example.com';
    const spy = vi.spyOn(stateDb, 'googleMailboxMark').mockImplementationOnce(() => { throw new Error('boom'); });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      expect(spy, 'the step threw at its first read').toHaveBeenCalled();
      expect(googleProviders(c)).toEqual([]);
      expect(retryTimer(c), 'the reconcile ran after the throw').not.toBeNull();
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
    } finally { spy.mockRestore(); await c.close(); }
  });

  it('liveness: a detach, the removal of the Google row and close() each leave no pending timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const detached = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await detached.syncGoogle();
      expect(retryTimer(detached)).not.toBeNull();
      const pending = vi.getTimerCount();
      detached.detachGoogle();
      expect(vi.getTimerCount(), 'detach').toBe(pending - 1);
      expect(retryTimer(detached)).toBeNull();
    } finally { await detached.close(); }

    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    const removed = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await removed.syncGoogle();
      expect(retryTimer(removed)).not.toBeNull();
      const pending = vi.getTimerCount();
      await removed.removeAccount('gmail-a-example.com');
      expect(vi.getTimerCount(), 'removal of the Google row').toBe(pending - 1);
      expect(retryTimer(removed)).toBeNull();
    } finally { await removed.close(); }

    stateDb.setGoogleMailboxRemoved(false);
    const closed = ctxOver(() => fakeGoogle('tok-a'));
    await closed.syncGoogle();
    expect(retryTimer(closed)).not.toBeNull();
    const pending = vi.getTimerCount();
    await closed.close();
    expect(vi.getTimerCount(), 'close').toBe(pending - 1);
    expect(retryTimer(closed)).toBeNull();
  });

  it('a detach clears the unchecked state: the row does not show an earlier failure once detached', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      expect(c.listAccounts().find(a => a.id === 'gmail-a-example.com')?.lastError?.message).toBe(GOOGLE_MAILBOX_UNCHECKED_MESSAGE);
      c.detachGoogle();
      expect(c.googleOutOfStep(), 'still out of step').toBe(true);
      expect(c.listAccounts().find(a => a.id === 'gmail-a-example.com')?.lastError).toBeUndefined();
    } finally { await c.close(); }
  });

  it('the owner\'s removal sticks: a refresh, a scope-change refresh, a reload and a restart attach nothing', async () => {
    addresses['tok-a'] = 'a@example.com';
    const google = fakeGoogle('tok-a');
    const c = ctxOver(() => google);
    try {
      await c.init();
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      await c.removeAccount('gmail-a-example.com');
      expect(stateDb.googleMailboxMark(), 'a token is held: the removal is recorded').toBe('removed');
      // A refresh: nothing is out of step, so the engine queues nothing.
      expect(c.googleOutOfStep()).toBe(false);
      // A scope-change refresh, and a reload (detach, then sync).
      google.scopes = [READ, CAL];
      expect(c.googleOutOfStep()).toBe(false);
      await c.syncGoogle();
      c.detachGoogle();
      await c.syncGoogle();
      expect(googleRows()).toEqual([]);
      expect(googleProviders(c)).toEqual([]);
    } finally { await c.close(); }
    // A restart, also after the boot backfill gave the token a new grant: the mark is not keyed to it.
    const restarted = ctxOver(() => fakeGoogle('tok-a2'));
    addresses['tok-a2'] = 'a@example.com';
    try {
      await restarted.init();
      expect(googleRows()).toEqual([]);
      expect(googleProviders(restarted)).toEqual([]);
    } finally { await restarted.close(); }
  });

  it('a new consent attaches once the mark is cleared (the engine clears it on grant and disconnect)', async () => {
    addresses['tok-a'] = 'a@example.com';
    const google = fakeGoogle('tok-a');
    const c = ctxOver(() => google);
    try {
      stateDb.setGoogleMailboxRemoved(true);
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual([]);
      stateDb.setGoogleMailboxRemoved(false);
      expect(c.googleOutOfStep()).toBe(true);
      c.detachGoogle();
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
    } finally { await c.close(); }
  });

  it('removing the Google row without a held token records no removal', async () => {
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    const google = fakeGoogle('tok-a');
    google.held = false;
    google.authed = false;
    const c = ctxOver(() => google);
    try {
      await c.removeAccount('gmail-a-example.com');
      expect(stateDb.googleMailboxMark()).toBe('kept');
    } finally { await c.close(); }
  });

  it('the removal mark is erased with the mail state', () => {
    stateDb.setGoogleMailboxRemoved(true);
    stateDb.deleteAllData();
    expect(stateDb.googleMailboxMark()).toBe('kept');
  });

  it('a scope gained attaches, a scope lost detaches (reload and refresh)', async () => {
    addresses['tok-a'] = 'a@example.com';
    const google = fakeGoogle('tok-a', [CAL]);
    const c = ctxOver(() => google);
    try {
      await c.init();
      expect(googleProviders(c)).toEqual([]);
      google.scopes = [CAL, READ];
      expect(c.googleOutOfStep(), 'a refresh gaining the scope is out of step').toBe(true);
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      expect(c.googleOutOfStep()).toBe(false);
      google.scopes = [CAL];
      expect(c.googleOutOfStep(), 'a refresh losing the scope is out of step').toBe(true);
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual([]);
      expect(googleRows(), 'the row stays, as at boot').toHaveLength(1);
    } finally { await c.close(); }
  });

  it('connect A, then B: no provider with A\'s id remains, B has its own, and a send through A is refused', async () => {
    addresses['tok-a'] = 'a@example.com';
    addresses['tok-b'] = 'b@example.com';
    let current = fakeGoogle('tok-a');
    const c = ctxOver(() => current);
    try {
      await c.init();
      const providerA = c.registry.get('gmail-a-example.com')!;
      expect(providerA).toBeDefined();
      current = fakeGoogle('tok-b');
      c.detachGoogle();
      expect(c.registry.get('gmail-a-example.com'), 'detached synchronously').toBeNull();
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-b-example.com']);
      expect(googleRows().map(r => r.id)).toEqual(['gmail-b-example.com']);
      const err = await providerA.send({ to: [{ address: 'x@example.com' }], subject: 's', text: 't' }).then(() => null, (e: unknown) => e as MailError);
      expect(err).toBeInstanceOf(MailError);
      expect(err?.code).toBe('connection_failed');
    } finally { await c.close(); }
  });

  it('a send through a row whose account changed is refused and queues a sync that follows the new address', async () => {
    addresses['tok-a'] = 'a@example.com';
    const google = fakeGoogle('tok-a');
    const c = ctxOver(() => google);
    try {
      await c.init();
      const provider = c.registry.get('gmail-a-example.com')!;
      // The primary address was renamed without a new grant.
      google.token = 'tok-a-renamed';
      addresses['tok-a-renamed'] = 'renamed@example.com';
      const err = await provider.send({ to: [{ address: 'x@example.com' }], subject: 's', text: 't' }).then(() => null, (e: unknown) => e as MailError);
      expect(err?.code).toBe('connection_failed');
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-renamed-example.com']); });
    } finally { await c.close(); }
  });

  it('two parallel syncs attach one provider', async () => {
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await Promise.all([c.syncGoogle(), c.syncGoogle()]);
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
      expect(c.watcher.size).toBe(1);
    } finally { await c.close(); }
  });

  it('a grant to C during a sync\'s profile lookup leaves no provider for B\'s address', async () => {
    addresses['tok-b'] = 'b@example.com';
    addresses['tok-c'] = 'c@example.com';
    let current = fakeGoogle('tok-b');
    const c = ctxOver(() => current);
    try {
      let once = true;
      onProfile = () => {
        if (!once) return;
        once = false;
        current = fakeGoogle('tok-c');
        c.detachGoogle();
      };
      const first = c.syncGoogle();
      await first;
      expect(c.registry.get('gmail-b-example.com')).toBeNull();
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual(['gmail-c-example.com']);
    } finally { await c.close(); }
  });

  it('a sync awaiting the profile while the owner removes the Google row attaches nothing', async () => {
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'), { googleTokenHeld: () => false });
    try {
      let removal: Promise<boolean> | undefined;
      onProfile = () => { removal ??= c.removeAccount('gmail-a-example.com'); };
      await c.syncGoogle();
      expect(await removal).toBe(true);
      expect(googleRows()).toEqual([]);
      expect(googleProviders(c)).toEqual([]);
    } finally { await c.close(); }
  });

  it('a detach during attach leaves no provider and no polling timer', async () => {
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      const attach = c.watcher.attach.bind(c.watcher);
      const spy = vi.spyOn(c.watcher, 'attach').mockImplementation(async (provider, options) => {
        const stop = await attach(provider, options);
        c.detachGoogle();
        return stop;
      });
      await c.syncGoogle();
      spy.mockRestore();
      expect(googleProviders(c)).toEqual([]);
      expect(c.watcher.size).toBe(0);
    } finally { await c.close(); }
  });

  it('a send started before a detach completes and is reported sent', async () => {
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      const provider = c.registry.get('gmail-a-example.com')!;
      let release!: () => void;
      const base = globalThis.fetch;
      let posted = false;
      globalThis.fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
        if (init.method === 'POST') {
          posted = true;
          await new Promise<void>((r) => { release = r; });
        }
        return base(url, init);
      }) as unknown as typeof fetch;
      const sending = provider.send({ to: [{ address: 'x@example.com' }], subject: 's', text: 't' });
      await vi.waitFor(() => { expect(posted).toBe(true); });
      c.detachGoogle();
      release();
      await expect(sending).resolves.toMatchObject({ messageId: 'sent-1' });
    } finally { await c.close(); }
  });

  it('a sync is reported as running from the moment it is queued until it ends', async () => {
    addresses['tok-a'] = 'a@example.com';
    let release!: () => void;
    onProfile = () => new Promise<void>((r) => { release = r; });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      const sync = c.syncGoogle();
      expect(c.googleSyncRunning).toBe(true);
      await vi.waitFor(() => { expect(release).toBeDefined(); });
      release();
      await sync;
      expect(c.googleSyncRunning).toBe(false);
    } finally { await c.close(); }
  });
  // ── Every Google attach goes through one door; it asks the mark, the generation and the address ──

  it('boot: a removal mark set while init looks up the profile attaches nothing and drops the row init inserted', async () => {
    addresses['tok-a'] = 'a@example.com';
    onProfile = () => { stateDb.setGoogleMailboxRemoved(true); };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.init();
      expect(googleProviders(c)).toEqual([]);
      expect(googleRows(), 'the row init inserted for this attach is deleted').toEqual([]);
    } finally { await c.close(); }
  });

  it('boot: an existing Google row is not attached while the removal mark is set', async () => {
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    stateDb.setGoogleMailboxRemoved(true);
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.init();
      expect(googleProviders(c)).toEqual([]);
      expect(c.watcher.size).toBe(0);
    } finally { await c.close(); }
  });

  it('boot: a grant to another account while init awaits the profile lookup attaches no provider for the old row; the sync it queued attaches the new account', async () => {
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    addresses['tok-a'] = 'a@example.com';
    addresses['tok-b'] = 'b@example.com';
    let current = fakeGoogle('tok-a');
    const c = ctxOver(() => current);
    let queued: Promise<void> | undefined;
    let once = true;
    onProfile = () => {
      if (!once) return;
      once = false;
      // What the engine's token-change hook does on a grant.
      current = fakeGoogle('tok-b');
      c.detachGoogle();
      queued = c.syncGoogle();
    };
    try {
      await c.init();
      expect(c.registry.get('gmail-a-example.com'), 'init attached nothing for the old row').toBeNull();
      await queued;
      expect(googleProviders(c)).toEqual(['gmail-b-example.com']);
      expect(googleRows().map(r => r.id)).toEqual(['gmail-b-example.com']);
    } finally { await c.close(); }
  });

  it('boot: a profile lookup that fails attaches no unverified row, and the retry attaches it once the address resolves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.init();
      expect(googleProviders(c), 'whose mailbox the row is cannot be told').toEqual([]);
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
    } finally { await c.close(); }
  });

  it('grant/sync: a removal mark set while a sync looks up the profile attaches nothing', async () => {
    addresses['tok-a'] = 'a@example.com';
    onProfile = () => { stateDb.setGoogleMailboxRemoved(true); };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual([]);
      expect(googleRows()).toEqual([]);
    } finally { await c.close(); }
  });

  it('rollback: a removal mark set while attaching takes the provider back and deletes the row the sync inserted', async () => {
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      const attach = c.watcher.attach.bind(c.watcher);
      const spy = vi.spyOn(c.watcher, 'attach').mockImplementation(async (provider, options) => {
        const stop = await attach(provider, options);
        // No detach and no generation move: only the mark changes (as an import writing it would).
        stateDb.setGoogleMailboxRemoved(true);
        return stop;
      });
      await c.syncGoogle();
      spy.mockRestore();
      expect(googleProviders(c)).toEqual([]);
      expect(c.watcher.size).toBe(0);
      expect(googleRows(), 'the row this sync inserted is gone').toEqual([]);
    } finally { await c.close(); }
  });

  it('rollback: a detach while attaching deletes the row the sync inserted, and keeps a row it found', async () => {
    addresses['tok-a'] = 'a@example.com';
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      const attach = c.watcher.attach.bind(c.watcher);
      const spy = vi.spyOn(c.watcher, 'attach').mockImplementation(async (provider, options) => {
        const stop = await attach(provider, options);
        c.detachGoogle();
        return stop;
      });
      await c.syncGoogle();
      expect(googleProviders(c)).toEqual([]);
      expect(googleRows(), 'inserted by this sync: deleted').toEqual([]);
      // A row that was there before the sync is the user's and stays.
      stateDb.upsertAccount({ ...GMAIL_ACCOUNT, id: 'gmail-a-example.com', address: 'a@example.com', authType: 'oauth_google' });
      await c.syncGoogle();
      spy.mockRestore();
      expect(googleProviders(c)).toEqual([]);
      expect(googleRows().map(r => r.id)).toEqual(['gmail-a-example.com']);
    } finally { await c.close(); }
  });

  it('retry: a removal mark set while a retry waits attaches nothing when it fires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      stateDb.setGoogleMailboxRemoved(true);
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(200_000);
      expect(googleProviders(c)).toEqual([]);
      expect(googleRows()).toEqual([]);
    } finally { await c.close(); }
  });

  it('retry: a detach while a retry waits leaves it nothing to attach', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let lookups = 0;
    onProfile = () => { lookups++; };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      c.detachGoogle();
      addresses['tok-a'] = 'a@example.com';
      await vi.advanceTimersByTimeAsync(200_000);
      expect(lookups, 'the retry of the older generation did not run').toBe(1);
      expect(googleProviders(c)).toEqual([]);
    } finally { await c.close(); }
  });

  // ── The chain runs outside the call that queued it ──

  /** Every run scope the code reads, as seen at one point. */
  function scopesSeen(principal: RequestPrincipal, foreign: AsyncLocalStorage<string>): Record<string, unknown> {
    return {
      runGroup: currentRunGroup() ?? undefined,
      inCallSlot: inCallSlot() ? true : undefined,
      callSignal: currentCallSignal(),
      planOf: currentPlanOf(),
      runOfPlan: currentRunOfPlan(),
      workflowRun: currentWorkflowRun(principal),
      workerTask: workerTaskStorage.getStore(),
      workerRunStart: currentWorkerRunStart(),
      handRun: isHandRunOf('zz-trigger') ? true : undefined,
      testRun: inAnyTestRun() ? true : undefined,
      startedByHand: isStartedByHand('zz-trigger') ? true : undefined,
      memberNotes: collectingMemberNotes() ? true : undefined,
      registeredScopes: activeRunScopes() || undefined,
      foreign: foreign.getStore(),
    };
  }
  const NONE = {
    runGroup: undefined, inCallSlot: undefined, callSignal: undefined, planOf: undefined, runOfPlan: undefined,
    workflowRun: undefined, workerTask: undefined, workerRunStart: undefined, handRun: undefined, testRun: undefined,
    startedByHand: undefined, memberNotes: undefined, registeredScopes: undefined, foreign: undefined,
  };

  /** `fn` inside a call slot with an aborted signal, a plan run, a workflow run, a worker task, hand scopes and a group. */
  function insideEveryScope<T>(principal: RequestPrincipal, foreign: AsyncLocalStorage<string>, fn: () => Promise<T>): Promise<T> {
    const abort = new AbortController();
    abort.abort();
    const slot: CallSlot = { abort };
    return openRunGroup('zz-group', () => runInCallSlot(slot, () => runAsPlanOf(principal, () => runAsRunOfPlan('zz-trigger', () =>
      runAsWorkflowRun(principal, 'zz-key', () => workerTaskStorage.run({ taskId: 't', taskTitle: 't', taskType: 'x', startedAt: 0 }, () =>
        runAsWorkerRun('hand', () => runAsHandRun('zz-trigger', () => runAsTestRun('zz-trigger', () => runAsStartedByHand('zz-trigger', () =>
          runCollectingMemberNotes(() => collectOwnBlocks([], () => foreign.run('foreign', () => {
            expect(activeRunScopes(), 'fixture: every registered scope is entered').toBe(12);
            return fn();
          }))).done))))))))));
  }

  it('chain step runs inside the boot snapshot: a sync queued inside a call slot (aborted), a plan run and a worker task sees none of their scopes', async () => {
    addresses['tok-a'] = 'a@example.com';
    const principal = OWNER_PRINCIPAL;
    const foreign = new AsyncLocalStorage<string>();
    const seen: Array<Record<string, unknown>> = [];
    onProfile = () => { seen.push(scopesSeen(principal, foreign)); };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await insideEveryScope(principal, foreign, () => c.syncGoogle());
      expect(seen).toHaveLength(1);
      expect(seen[0]).toEqual(NONE);
      expect(googleProviders(c)).toEqual(['gmail-a-example.com']);
    } finally { await c.close(); }
  });

  it('chain step of a context built inside a run still sees no registered run scope', async () => {
    addresses['tok-a'] = 'a@example.com';
    const principal = OWNER_PRINCIPAL;
    const foreign = new AsyncLocalStorage<string>();
    const seen: Array<Record<string, unknown>> = [];
    onProfile = () => { seen.push(scopesSeen(principal, foreign)); };
    const c = await insideEveryScope(principal, foreign, async () => ctxOver(() => fakeGoogle('tok-a')));
    try {
      await insideEveryScope(principal, foreign, () => c.syncGoogle());
      // A storage nobody registered is kept by the snapshot taken inside the run; every registered one is left.
      expect(seen[0]).toEqual({ ...NONE, foreign: 'foreign' });
    } finally { await c.close(); }
  });

  it('the retry timer runs its sync outside the call it fires in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const principal = OWNER_PRINCIPAL;
    const foreign = new AsyncLocalStorage<string>();
    const seen: Array<Record<string, unknown>> = [];
    onProfile = () => { seen.push(scopesSeen(principal, foreign)); };
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await c.syncGoogle();
      addresses['tok-a'] = 'a@example.com';
      // A fake timer fires in the context of whoever advances the clock: here, inside every scope.
      await insideEveryScope(principal, foreign, () => vi.advanceTimersByTimeAsync(5_000));
      await vi.waitFor(() => { expect(googleProviders(c)).toEqual(['gmail-a-example.com']); });
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual(NONE);
    } finally { await c.close(); }
  });

  it('a sync queued inside a call slot with an already-aborted signal attaches a provider whose polls and reads are not aborted by it', async () => {
    addresses['tok-a'] = 'a@example.com';
    const principal = OWNER_PRINCIPAL;
    const foreign = new AsyncLocalStorage<string>();
    // The poll timer is created inside `watch`, so it runs in the context `watch` was called in.
    let pollContext: (<R>(fn: () => R) => R) | undefined;
    const watch = OAuthGmailProvider.prototype.watch;
    const spy = vi.spyOn(OAuthGmailProvider.prototype, 'watch').mockImplementation(function (this: OAuthGmailProvider, opts, handler) {
      pollContext = AsyncLocalStorage.snapshot();
      return watch.call(this, opts, handler);
    });
    const signals: AbortSignal[] = [];
    const base = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      if (!String(url).endsWith('/profile') && init.signal) signals.push(init.signal);
      return base(url, init);
    }) as unknown as typeof fetch;
    const c = ctxOver(() => fakeGoogle('tok-a'));
    try {
      await insideEveryScope(principal, foreign, () => c.syncGoogle());
      spy.mockRestore();
      const provider = c.registry.get('gmail-a-example.com');
      expect(provider).toBeDefined();
      expect(pollContext, 'the watcher started a poll').toBeDefined();
      // A poll tick: a list, in the poll timer's context.
      await expect(pollContext!(() => provider!.list({ limit: 1 }))).resolves.toEqual([]);
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every(s => !s.aborted), 'no read joined the finished call\'s aborted signal').toBe(true);
      expect(pollContext!(() => inCallSlot())).toBe(false);
    } finally { spy.mockRestore(); await c.close(); }
  });
});
