import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailStateDb } from '../mail/state.js';
import { InboxStateDb } from './state.js';
import { InboxRulesLoader } from './rules-loader.js';
import { createInboxClassifierHook, type AccountResolver, type HookQueue } from './watcher-hook.js';
import type { MailAccountConfig, MailEnvelope } from '../mail/provider.js';
import type { InboxQueuePayload } from './runner.js';

const ACCOUNT: MailAccountConfig = {
  id: 'acct-1',
  displayName: 'Me (Acme)',
  address: 'me@acme.example',
  preset: 'custom',
  imap: { host: 'i', port: 993, secure: true },
  smtp: { host: 's', port: 465, secure: true },
  authType: 'imap',
  type: 'personal',
  isDefault: true,
};

let mail: MailStateDb;
let inbox: InboxStateDb;
let rules: InboxRulesLoader;
let queueCalls: InboxQueuePayload[];
let queue: HookQueue;
let accounts: AccountResolver;

beforeEach(() => {
  mail = new MailStateDb({ path: ':memory:' });
  mail.upsertAccount(ACCOUNT);
  inbox = new InboxStateDb(mail.getConnection());
  rules = new InboxRulesLoader(inbox);
  queueCalls = [];
  queue = {
    enqueue: vi.fn((p: InboxQueuePayload) => {
      queueCalls.push(p);
      return true;
    }),
  };
  accounts = {
    resolve: vi.fn((id: string) =>
      id === ACCOUNT.id ? { address: ACCOUNT.address, displayName: ACCOUNT.displayName } : null,
    ),
  };
});

afterEach(() => {
  mail.close();
});

/** What Gmail's receiving server writes for a mail whose sender and signature it confirmed: DMARC
 *  passed for the sender's domain, DKIM for the domain. A rule on a sender or list-id applies at once
 *  only for such a mail. */
const CONFIRMED = { authentication: { dmarcPassFrom: 'example.com', dkimPassDomains: ['example.com'] } };

function envelope(overrides: Partial<MailEnvelope> = {}): MailEnvelope {
  return {
    uid: 1,
    messageId: '<m1@x>',
    folder: 'INBOX',
    threadKey: 'imap:thread-1',
    inReplyTo: undefined,
    from: [{ address: 'mustermann@example.com', name: 'Max Mustermann' }],
    to: [{ address: ACCOUNT.address }],
    cc: [],
    replyTo: [],
    subject: 'Termin nächste Woche?',
    date: new Date(),
    flags: [],
    snippet: 'Hi Me, hast du Zeit am Mittwoch?',
    hasAttachments: false,
    attachmentCount: 0,
    sizeBytes: 0,
    isAutoReply: false,
    ...overrides,
  };
}

describe('createInboxClassifierHook — enqueue path', () => {
  it('builds a classifier payload from the envelope and enqueues it', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    const env = envelope();
    await hook(ACCOUNT.id, env);
    expect(queueCalls).toHaveLength(1);
    const payload = queueCalls[0]!;
    expect(payload).toEqual({
      accountId: 'acct-1',
      channel: 'email',
      threadKey: 'imap:thread-1',
      classifierInput: {
        accountAddress: 'me@acme.example',
        accountDisplayName: 'Me (Acme)',
        subject: 'Termin nächste Woche?',
        fromAddress: 'mustermann@example.com',
        fromDisplayName: 'Max Mustermann',
        body: 'Hi Me, hast du Zeit am Mittwoch?',
      },
      envelope: {
        fromAddress: 'mustermann@example.com',
        fromName: 'Max Mustermann',
        subject: 'Termin nächste Woche?',
        mailDate: env.date,
        snippet: 'Hi Me, hast du Zeit am Mittwoch?',
        messageId: '<m1@x>',
        inReplyTo: undefined,
      },
      mail: env,
    });
    // No item written yet — queue's onSuccess does that asynchronously.
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('falls back to messageId when threadKey is absent', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ threadKey: undefined }));
    expect(queueCalls[0]?.threadKey).toBe('imap:<m1@x>');
  });

  it('synthesises a key from folder+uid when both threadKey and messageId are absent', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ threadKey: undefined, messageId: undefined, folder: 'Spam', uid: 42 }));
    expect(queueCalls[0]?.threadKey).toBe('imap:Spam:42');
  });
});

describe('createInboxClassifierHook — short-circuit and skip', () => {
  it('skips when the account is unknown', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook('unknown', envelope());
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('skips when the envelope has no sender', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ from: [] }));
    expect(queueCalls).toHaveLength(0);
  });

  it('skips when the (account, thread) is already classified', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    inbox.insertItem({
      accountId: ACCOUNT.id,
      channel: 'email',
      threadKey: 'imap:thread-1',
      bucket: 'requires_user',
      confidence: 0.9,
      reasonDe: 'pre-existing',
      classifiedAt: new Date(),
      classifierVersion: 'haiku-2026-05',
    });
    await hook(ACCOUNT.id, envelope());
    expect(queueCalls).toHaveLength(0);
  });

  // Audit K-SR-01: unsnooze_on_reply was schema-+API-supported but never
  // actuated. A reply on a snoozed thread should auto-clear the snooze
  // when the user opted into reply-wake.
  it('auto-unsnoozes on reply when unsnooze_on_reply is set', async () => {
    const itemId = inbox.insertItem({
      accountId: ACCOUNT.id,
      channel: 'email',
      threadKey: 'imap:thread-1',
      bucket: 'requires_user',
      confidence: 0.9,
      reasonDe: 'pre-existing',
      classifiedAt: new Date(),
      classifierVersion: 'haiku-2026-05',
    }).id;
    const future = new Date(Date.now() + 7 * 24 * 60_000 * 60); // 7d out
    inbox.setSnooze(itemId, future, null, /* unsnoozeOnReply */ true);

    // Sanity: row is snoozed before the hook fires.
    expect(inbox.getItem(itemId)?.snoozeUntil).toBeDefined();

    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope());

    expect(queueCalls).toHaveLength(0); // still short-circuited
    const after = inbox.getItem(itemId);
    expect(after?.snoozeUntil).toBeUndefined(); // ← was cleared
    const audit = inbox.listAuditForItem(itemId);
    expect(audit.map(a => a.action)).toContain('unsnoozed_on_reply');
  });

  it('does NOT auto-unsnooze when unsnooze_on_reply is off', async () => {
    const itemId = inbox.insertItem({
      accountId: ACCOUNT.id,
      channel: 'email',
      threadKey: 'imap:thread-1',
      bucket: 'requires_user',
      confidence: 0.9,
      reasonDe: 'pre-existing',
      classifiedAt: new Date(),
      classifierVersion: 'haiku-2026-05',
    }).id;
    const future = new Date(Date.now() + 7 * 24 * 60_000 * 60);
    inbox.setSnooze(itemId, future, null, /* unsnoozeOnReply */ false);

    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope());

    expect(inbox.getItem(itemId)?.snoozeUntil).toBeDefined(); // ← preserved
  });
});

describe('createInboxClassifierHook — rule short-circuit', () => {
  it('writes an item + audit directly when a from-rule matches and skips the queue', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'from',
      matcherValue: 'mustermann@example.com',
      bucket: 'auto_handled',
      action: 'archive',
      source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope(CONFIRMED));

    expect(queueCalls).toHaveLength(0);
    const items = inbox.listItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      bucket: 'auto_handled',
      confidence: 1,
      reasonDe: 'Regel: Absender = mustermann@example.com',
      classifierVersion: expect.stringMatching(/^rule:rul_/),
    });
    const audit = inbox.listAuditForItem(items[0]!.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'rule_applied',
      actor: 'rule_engine',
    });
    const auditPayload = JSON.parse(audit[0]!.payloadJson) as Record<string, unknown>;
    expect(auditPayload).toMatchObject({
      matcher_kind: 'from',
      matcher_value: 'mustermann@example.com',
      action: 'archive',
    });
  });

  it('uses the subject_contains rule when from does not match', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'subject_contains',
      matcherValue: 'invoice',
      bucket: 'auto_handled',
      action: 'mark_read',
      source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ subject: 'Your INVOICE INV-2026-0042' }));
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()).toHaveLength(1);
    // The reason names the rule in words, not by its field name.
    expect(inbox.listItems()[0]!.reasonDe).toBe('Regel: Betreff enthält invoice');
  });

  it('falls through to the queue when no rule matches', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'from',
      matcherValue: 'someone-else@x',
      bucket: 'auto_handled',
      action: 'archive',
      source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope());
    expect(queueCalls).toHaveLength(1);
    expect(inbox.listItems()).toHaveLength(0);
  });
});

describe('createInboxClassifierHook — description rules wait for the model check in the runner', () => {
  it('a fixed rule files the mail before any description rule is asked, even one created earlier', async () => {
    inbox.insertRule({ accountId: ACCOUNT.id, matcherKind: 'matches_description', matcherValue: 'Terminanfragen', bucket: 'auto_handled', action: 'mark_read', source: 'on_demand', createdAt: new Date(1_000) });
    const fixed = inbox.insertRule({ accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com', bucket: 'requires_user', action: 'show', source: 'on_demand', createdAt: new Date(2_000) });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope());
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()[0]).toMatchObject({ bucket: 'requires_user', matchedRuleId: fixed });
  });

  it('with only a description rule, the mail goes to the queue: the hook applies none itself', async () => {
    inbox.insertRule({ accountId: ACCOUNT.id, matcherKind: 'matches_description', matcherValue: 'Termin', bucket: 'auto_handled', action: 'archive', source: 'on_demand' });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope());
    expect(queueCalls).toHaveLength(1);
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('marks an out-of-office reply in the payload, so the runner asks no description rule about it — and no other machine-sent mail', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ isAutoReply: true, isAutoReplied: true }));
    await hook(ACCOUNT.id, envelope({ uid: 2, messageId: '<m2@x>', threadKey: 'imap:thread-2', isAutoReply: true }));
    await hook(ACCOUNT.id, envelope({ uid: 3, messageId: '<m3@x>', threadKey: 'imap:thread-3' }));
    expect(queueCalls).toHaveLength(3);
    expect(queueCalls[0]!.isAutoReplied).toBe(true);
    expect('isAutoReplied' in queueCalls[1]!).toBe(false);
    expect('isAutoReplied' in queueCalls[2]!).toBe(false);
  });
});

describe('createInboxClassifierHook — sensitive-content pre-filter', () => {
  it('detects an OTP-shaped mail and skips the LLM, audit records the category', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(
      ACCOUNT.id,
      envelope({
        subject: 'Your verification code',
        snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.',
      }),
    );
    expect(queueCalls).toHaveLength(0);
    const items = inbox.listItems();
    expect(items).toHaveLength(1);
    expect(items[0]?.bucket).toBe('requires_user');
    expect(items[0]?.classifierVersion).toBe('sensitive-prefilter');
    expect(items[0]?.reasonDe).toContain('OTP/2FA');
    // A sensitive skip without a rule withholds none.
    expect(items[0]?.ruleWithheld).toBeNull();

    const audit = inbox.listAuditForItem(items[0]!.id);
    expect(audit[0]?.actor).toBe('rule_engine');
    const payloadJson = JSON.parse(audit[0]!.payloadJson) as Record<string, unknown>;
    expect(payloadJson['skipped_llm']).toBe(true);
    expect(payloadJson['sensitive_categories']).toContain('otp_or_2fa');
  });

  it('skips classification for an API-key disclosure', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(
      ACCOUNT.id,
      envelope({ subject: 'API key', snippet: 'Hier dein Key: sk-ant-api03-abcdefghijklmnopqr' }),
    );
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()[0]?.classifierVersion).toBe('sensitive-prefilter');
  });

  // A rule that files a sensitive mail as handled does not apply, the
  // owner's own included; the mail goes to "requires you" without a model, in every mode.
  for (const mode of ['skip', 'mask', 'allow'] as const) {
    it(`an auto_handled rule does not silence a sensitive mail (mode ${mode})`, async () => {
      const ruleId = inbox.insertRule({
        accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com',
        bucket: 'auto_handled', action: 'archive', source: 'on_demand', name: 'Kunde Mustermann',
      });
      const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, sensitiveMode: mode });
      const outcome = await hook(ACCOUNT.id, envelope({ subject: 'Your code', snippet: 'OTP 482917' }));
      expect(outcome).toBe('sensitive_skipped');
      const item = inbox.listItems()[0]!;
      expect(item.bucket).toBe('requires_user');
      expect(item.classifierVersion).toBe('sensitive-prefilter');
      expect(item.matchedRuleId).toBeUndefined();
      expect(queue.enqueue).not.toHaveBeenCalled();
      const payload = JSON.parse(inbox.listAuditForItem(item.id)[0]!.payloadJson) as Record<string, unknown>;
      expect(payload['rule_withheld']).toBe(ruleId);
      expect(payload['fail_reason']).toBe('rule_withheld_sensitive');
      expect(payload['rule_name']).toBe('Kunde Mustermann');
      expect(payload['sensitive_mode']).toBe(mode);
      expect(item.ruleWithheld).toEqual({ id: ruleId, name: 'Kunde Mustermann', reason: 'rule_withheld_sensitive', matcherKind: 'from' });
    });
  }

  it('a requires_user rule still files a sensitive mail, and the item names the rule', async () => {
    const ruleId = inbox.insertRule({
      accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com',
      bucket: 'requires_user', action: 'show', source: 'on_demand', name: 'Kunde Mustermann',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ subject: 'Your code', snippet: 'OTP 482917' }))).toBe('rule_applied');
    const item = inbox.listItems()[0]!;
    expect(item.bucket).toBe('requires_user');
    expect(item.matchedRuleId).toBe(ruleId);
    expect(item.ruleWithheld).toBeNull();
    const payload = JSON.parse(inbox.listAuditForItem(item.id)[0]!.payloadJson) as Record<string, unknown>;
    expect(payload['rule_name']).toBe('Kunde Mustermann');
  });

  it('a withheld rule without a name is named by its id alone, and the name is the one it had then', async () => {
    const ruleId = inbox.insertRule({
      accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com',
      bucket: 'auto_handled', action: 'archive', source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ subject: 'Your code', snippet: 'OTP 482917' }));
    const item = inbox.listItems()[0]!;
    expect(item.ruleWithheld).toEqual({ id: ruleId, name: null, reason: 'rule_withheld_sensitive', matcherKind: 'from' });
    const payload = JSON.parse(inbox.listAuditForItem(item.id)[0]!.payloadJson) as Record<string, unknown>;
    expect('rule_name' in payload).toBe(false);
  });

  it('a follow-up in the thread of a withheld item leaves what was withheld as it was', async () => {
    const ruleId = inbox.insertRule({
      accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com',
      bucket: 'auto_handled', action: 'archive', source: 'on_demand', name: 'Kunde Mustermann',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ subject: 'Your code', snippet: 'OTP 482917' }));
    // The same thread again, now not sensitive: the item is not classified again.
    expect(await hook(ACCOUNT.id, envelope({ uid: 2, messageId: '<m2@x>', subject: 'Your code', snippet: 'Danke.' }))).toBe('duplicate');
    const items = inbox.listItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.ruleWithheld).toEqual({ id: ruleId, name: 'Kunde Mustermann', reason: 'rule_withheld_sensitive', matcherKind: 'from' });
    expect(items[0]!.matchedRuleId).toBeUndefined();
  });

  it('an auto_handled rule still files a mail that is not sensitive', async () => {
    const ruleId = inbox.insertRule({
      accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com',
      bucket: 'auto_handled', action: 'archive', source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ subject: 'Wochenbericht', snippet: 'Anbei der Bericht.', ...CONFIRMED }))).toBe('rule_applied');
    expect(inbox.listItems()[0]!.bucket).toBe('auto_handled');
    expect(inbox.listItems()[0]!.matchedRuleId).toBe(ruleId);
  });
});

describe('createInboxClassifierHook — sensitiveMode = mask', () => {
  it('redacts the OTP digit run and enqueues the masked classifier input', async () => {
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts, sensitiveMode: 'mask',
    });
    await hook(
      ACCOUNT.id,
      envelope({
        subject: 'Sicherheitscode',
        snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.',
      }),
    );
    expect(queueCalls).toHaveLength(1);
    const enqueued = queueCalls[0]!;
    expect(enqueued.classifierInput.body).not.toContain('482917');
    expect(enqueued.classifierInput.body).toContain('[REDACTED:OTP]');
    expect(enqueued.sensitive).toMatchObject({
      categories: ['otp_or_2fa'],
      masked: true,
    });
    expect(enqueued.sensitive!.redactionCount).toBeGreaterThan(0);
  });

  it('falls through to a plain enqueue when nothing is sensitive', async () => {
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts, sensitiveMode: 'mask',
    });
    await hook(ACCOUNT.id, envelope({ snippet: 'Treffen wir uns am Mittwoch?' }));
    const enqueued = queueCalls[0]!;
    expect(enqueued.sensitive).toBeUndefined();
    expect(enqueued.classifierInput.body).toBe('Treffen wir uns am Mittwoch?');
  });
});

describe('createInboxClassifierHook — folder blacklist + per-account disable', () => {
  it('skips a mail whose folder is in the blacklist (case-insensitive)', async () => {
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts,
      folderBlacklist: new Set(['Banking', 'Privat']),
    });
    await hook(ACCOUNT.id, envelope({ folder: 'banking' }));
    await hook(ACCOUNT.id, envelope({ folder: 'PRIVAT', threadKey: 'imap:t2' }));
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('processes a mail in a folder NOT on the blacklist', async () => {
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts,
      folderBlacklist: new Set(['Banking']),
    });
    await hook(ACCOUNT.id, envelope({ folder: 'INBOX' }));
    expect(queueCalls).toHaveLength(1);
  });

  it('skips when accountId is in the disabled set', async () => {
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts,
      disabledAccounts: new Set([ACCOUNT.id]),
    });
    await hook(ACCOUNT.id, envelope());
    expect(queueCalls).toHaveLength(0);
  });
});

describe('createInboxClassifierHook — sensitiveMode = allow', () => {
  it('sends the raw body to the classifier and tags the audit categories', async () => {
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts, sensitiveMode: 'allow',
    });
    await hook(
      ACCOUNT.id,
      envelope({ subject: 'Sicherheitscode', snippet: 'Code 482917' }),
    );
    expect(queueCalls).toHaveLength(1);
    const enqueued = queueCalls[0]!;
    // Raw — NOT redacted
    expect(enqueued.classifierInput.body).toBe('Code 482917');
    expect(enqueued.classifierInput.subject).toBe('Sicherheitscode');
    // Tagged for audit
    expect(enqueued.sensitive).toEqual({
      categories: ['otp_or_2fa'],
      masked: false,
      redactionCount: 0,
    });
  });
});

describe('createInboxClassifierHook — push notifier wire', () => {
  it('fires notifier on the rule path when the rule lands in requires_user', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'from',
      matcherValue: 'mustermann@example.com',
      bucket: 'requires_user',
      action: 'show',
      source: 'on_demand',
    });
    const notifyNewItem = vi.fn(async () => true);
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts, notifier: { notifyNewItem },
    });
    await hook(ACCOUNT.id, envelope());
    expect(notifyNewItem).toHaveBeenCalledTimes(1);
    expect(notifyNewItem.mock.calls[0]?.[0]).toMatchObject({ bucket: 'requires_user' });
  });

  it('does NOT fire on the rule path when rule routes to auto_handled', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'from',
      matcherValue: 'mustermann@example.com',
      bucket: 'auto_handled',
      action: 'archive',
      source: 'on_demand',
    });
    const notifyNewItem = vi.fn(async () => true);
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts, notifier: { notifyNewItem },
    });
    await hook(ACCOUNT.id, envelope());
    expect(notifyNewItem).not.toHaveBeenCalled();
  });

  it('fires notifier on the sensitive-skip path (always lands in requires_user)', async () => {
    const notifyNewItem = vi.fn(async () => true);
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue, accounts, notifier: { notifyNewItem },
    });
    await hook(ACCOUNT.id, envelope({
      subject: 'Your verification code',
      snippet: 'Your one-time code is 123456. Do not share.',
    }));
    expect(queueCalls).toHaveLength(0); // sensitive-skip → no LLM
    expect(notifyNewItem).toHaveBeenCalledTimes(1);
  });
});

describe('createInboxClassifierHook — queue overflow dead-letter', () => {
  it('returns "enqueued" and inserts no item when the queue accepts', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    const outcome = await hook(ACCOUNT.id, envelope());
    expect(outcome).toBe('enqueued');
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('dead-letters as a requires_user item when the queue rejects the enqueue', async () => {
    // A full/draining queue returns false. The mail was already marked seen by
    // the watcher, so a silent drop would lose it permanently — instead it must
    // surface as a requires_user item the user can act on.
    const fullQueue: HookQueue = { enqueue: vi.fn(() => false) };
    const hook = createInboxClassifierHook({ state: inbox, rules, queue: fullQueue, accounts });
    const outcome = await hook(ACCOUNT.id, envelope());
    expect(outcome).toBe('dead_lettered');
    const items = inbox.listItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      bucket: 'requires_user',
      confidence: 0,
      classifierVersion: 'queue-overflow',
    });
    const audit = inbox.listAuditForItem(items[0]!.id);
    const payload = JSON.parse(audit[0]!.payloadJson) as Record<string, unknown>;
    expect(payload['dead_letter']).toBe(true);
    expect(payload['reason']).toBe('queue_overflow');
  });

  it('fires the notifier for the dead-lettered item so it surfaces', async () => {
    const notifyNewItem = vi.fn(async () => true);
    const fullQueue: HookQueue = { enqueue: vi.fn(() => false) };
    const hook = createInboxClassifierHook({
      state: inbox, rules, queue: fullQueue, accounts, notifier: { notifyNewItem },
    });
    await hook(ACCOUNT.id, envelope());
    expect(notifyNewItem).toHaveBeenCalledTimes(1);
    expect(notifyNewItem.mock.calls[0]?.[0]).toMatchObject({ bucket: 'requires_user' });
  });
});

// The watcher drops no mail on a pattern of its sender any more. A newsletter
// domain's mail becomes an item that says it was handled, with no LLM call;
// an automated sender's (no-reply, notifications, alerts) is classified, since
// real invoices come from there. Every item records the rule its mail met.
describe('createInboxClassifierHook — prefilter rules', () => {
  const LIST = 'announcements.example.com';
  const NEWSLETTER = [{ address: 'promo@newsletter.shop.example' }];
  const NOREPLY = [{ address: 'noreply@announcements.example.com' }];
  const ruleOf = (threadKey: string): unknown =>
    (mail.getConnection().prepare('SELECT prefilter_rule AS r FROM inbox_items WHERE thread_key = ?').get(threadKey) as { r: unknown } | undefined)?.r;

  it('files a newsletter domain\'s mail as a visible handled item and skips the queue', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: NEWSLETTER }))).toBe('prefilter_filed');

    expect(queueCalls).toHaveLength(0);
    const items = inbox.listItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      bucket: 'auto_handled',
      reasonDe: 'Newsletter-Domain: newsletter.shop.example',
      classifierVersion: 'prefilter',
    });
    expect(ruleOf('imap:thread-1')).toBe('newsletter_domain');
    const audit = inbox.listAuditForItem(items[0]!.id);
    expect(audit[0]).toMatchObject({ action: 'classified', actor: 'rule_engine' });
    expect(JSON.parse(audit[0]!.payloadJson)).toEqual({ prefilter_rule: 'newsletter_domain', domain: 'newsletter.shop.example', skipped_llm: true });
  });

  it('a handled newsletter sends no notification', async () => {
    const notifyNewItem = vi.fn(async () => true);
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, notifier: { notifyNewItem } });
    expect(await hook(ACCOUNT.id, envelope({ from: NEWSLETTER }))).toBe('prefilter_filed');
    expect(notifyNewItem).not.toHaveBeenCalled();
  });

  it('the handled item keeps the mail\'s text, so it can still be read', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    await hook(ACCOUNT.id, envelope({ from: NEWSLETTER, snippet: 'Unsere Herbstaktion' }));
    expect(inbox.listThreadMessages(ACCOUNT.id, 'imap:thread-1')[0]?.bodyMd).toBe('Unsere Herbstaktion');
  });

  // A delivery failure notice may be the only sign that a mail the user sent
  // did not arrive; it comes in waves that neither the classifier's budget nor
  // the shared push budget should pay for.
  it('files a delivery failure notice as needing the user, without a call or a push', async () => {
    const notifyNewItem = vi.fn(async () => true);
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, notifier: { notifyNewItem } });
    expect(await hook(ACCOUNT.id, envelope({ from: [{ address: 'MAILER-DAEMON@mx.example' }] }))).toBe('prefilter_filed');
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-2', from: [{ address: 'postmaster@mx.example' }] }))).toBe('prefilter_filed');
    expect(queueCalls).toHaveLength(0);
    const reason = 'Meldet, dass eine deiner Mails nicht ankam. Prüf in deinen gesendeten Mails, ob das stimmt.';
    expect(inbox.listItems().map((i) => [i.bucket, i.reasonDe])).toEqual([['requires_user', reason], ['requires_user', reason]]);
    expect(notifyNewItem).not.toHaveBeenCalled();
    expect(ruleOf('imap:thread-1')).toBe('bounce');
    expect(JSON.parse(inbox.listAuditForItem(inbox.listItems()[0]!.id)[0]!.payloadJson)).toEqual({ prefilter_rule: 'bounce', skipped_llm: true });
  });

  // The domain lands in the reason the user reads; a sender's text there is
  // not a domain, and the mail is classified instead.
  it('a sender-written text in place of a domain is classified, never put in the reason', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    const lure = envelope({ from: [{ address: 'x@newsletter.bank.example \u202E Konto gesperrt, bitte bestätigen' }], subject: '', snippet: '' });
    expect(await hook(ACCOUNT.id, lure)).toBe('enqueued');
    expect(inbox.listItems()).toHaveLength(0);
  });

  // The user sees the first From address. A newsletter domain behind a
  // contact's address must not file the mail as handled.
  it('only the sender shown decides', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: [{ address: 'ceo@client.example' }, ...NEWSLETTER] }))).toBe('enqueued');
    expect(queueCalls[0]?.envelope?.prefilterRule).toBeUndefined();
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-2', from: [...NEWSLETTER, { address: 'ceo@client.example' }] })), 'CONTROL').toBe('prefilter_filed');
  });

  it('a bulk subdomain is filed the same way, named by its domain', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: [{ address: 'news@mail.notifications.uber.example' }], listId: LIST }))).toBe('prefilter_filed');
    expect(inbox.listItems()[0]?.reasonDe).toBe('Newsletter-Domain: mail.notifications.uber.example');
    expect(ruleOf('imap:thread-1')).toBe('bulk_subdomain');
    expect(JSON.parse(inbox.listAuditForItem(inbox.listItems()[0]!.id)[0]!.payloadJson)).toMatchObject({ list_id: LIST });
  });

  // Real invoices and warnings come from no-reply and notifications addresses.
  it('an automated sender\'s mail is classified, with its rule on the way', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: NOREPLY }))).toBe('enqueued');
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-2', from: NOREPLY, listId: LIST })), 'a list does not change that').toBe('enqueued');
    expect(queueCalls.map((p) => p.envelope?.prefilterRule)).toEqual(['automated_sender', 'automated_sender']);
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('CONTROL: an ordinary sender\'s mail is classified with no rule', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope())).toBe('enqueued');
    expect(queueCalls[0]?.envelope?.prefilterRule).toBeUndefined();
  });

  // Anyone can write a List-Id. An invoice or a payment demand from an
  // ordinary sender must reach the classifier, which files such mail as
  // needing the user and pushes it; a List-Id does not make it "handled".
  it('a list mail from an ordinary sender is classified, not filed as handled', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    const invoice = envelope({
      from: [{ address: 'billing@supplier.example' }],
      listId: LIST,
      subject: 'Rechnung 2026-118, zahlbar bis 30.11.',
      // Printed with spaces, so the sensitive filter does not see an IBAN.
      snippet: 'Bitte überweisen Sie CHF 4 870.00 auf CH93 0076 2011 6238 5295 7.',
    });
    expect(await hook(ACCOUNT.id, invoice)).toBe('enqueued');
    expect(queueCalls).toHaveLength(1);
    expect(inbox.listItems()).toHaveLength(0);
  });

  // A group address (info@ as a Google group) stamps a list-id under the
  // business's own domain; what the group relays is judged by its sender.
  it('a newsletter relayed by the business\'s own group is filed visibly, not dropped', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: NEWSLETTER, listId: 'info.acme.example' }))).toBe('prefilter_filed');
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-2', from: NOREPLY, listId: 'info.acme.example' }))).toBe('enqueued');
    // The list's domain no longer decides: the same senders on a foreign list are judged alike.
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-3', from: NEWSLETTER, listId: LIST }))).toBe('prefilter_filed');
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-4', from: NOREPLY, listId: LIST }))).toBe('enqueued');
  });

  it('a list-id rule matches the list and wins over the default', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'list_id',
      matcherValue: LIST,
      bucket: 'requires_user',
      action: 'show',
      source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: NEWSLETTER, listId: LIST }))).toBe('rule_applied');
    expect(inbox.listItems()[0]).toMatchObject({ bucket: 'requires_user', reasonDe: `Regel: Verteilerliste = ${LIST}` });
    expect(ruleOf('imap:thread-1'), 'the rule item records the prefilter rule too').toBe('newsletter_domain');
  });

  // Anyone can write a List-Id, so a list-id rule must not carry a mail with
  // a code past the sensitive check, in any mode.
  for (const mode of ['mask', 'allow'] as const) {
    it(`a list-id rule that files as handled does not silence a sensitive mail (mode ${mode})`, async () => {
      const ruleId = inbox.insertRule({
        accountId: ACCOUNT.id, matcherKind: 'list_id', matcherValue: LIST,
        bucket: 'auto_handled', action: 'archive', source: 'on_demand',
      });
      const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, sensitiveMode: mode });
      const coded = { subject: 'Your verification code', snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.' };
      expect(await hook(ACCOUNT.id, envelope({ listId: LIST, ...coded }))).toBe('sensitive_skipped');
      const item = inbox.listItems()[0]!;
      expect(item.bucket).toBe('requires_user');
      expect(queue.enqueue).not.toHaveBeenCalled();
      const payload = JSON.parse(inbox.listAuditForItem(item.id)[0]!.payloadJson) as Record<string, unknown>;
      expect(payload['rule_withheld']).toBe(ruleId);
    });

    it(`a list-id rule that files as needing the user still applies to a sensitive mail (mode ${mode})`, async () => {
      inbox.insertRule({
        accountId: ACCOUNT.id, matcherKind: 'list_id', matcherValue: LIST,
        bucket: 'requires_user', action: 'show', source: 'on_demand',
      });
      const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, sensitiveMode: mode });
      const coded = { subject: 'Your verification code', snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.' };
      expect(await hook(ACCOUNT.id, envelope({ listId: LIST, ...coded }))).toBe('rule_applied');
      expect(inbox.listItems()[0]).toMatchObject({ bucket: 'requires_user', reasonDe: `Regel: Verteilerliste = ${LIST}` });
      expect(queue.enqueue).not.toHaveBeenCalled();
    });
  }

  it('a list-id rule does not outrank the sensitive check', async () => {
    inbox.insertRule({
      accountId: ACCOUNT.id,
      matcherKind: 'list_id',
      matcherValue: LIST,
      bucket: 'auto_handled',
      action: 'archive',
      source: 'on_demand',
    });
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    const coded = { subject: 'Your verification code', snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.' };
    expect(await hook(ACCOUNT.id, envelope({ listId: LIST, ...coded }))).toBe('sensitive_skipped');
    expect(await hook(ACCOUNT.id, envelope({ threadKey: 'imap:thread-2', listId: LIST, ...CONFIRMED })), 'CONTROL: without a code the rule applies').toBe('rule_applied');
  });

  it('the sensitive check comes first: a newsletter mail with a code stores no body', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    const out = await hook(ACCOUNT.id, envelope({
      from: NEWSLETTER,
      subject: 'Your verification code',
      snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.',
    }));
    expect(out).toBe('sensitive_skipped');
    expect(inbox.listItems()[0]?.classifierVersion).toBe('sensitive-prefilter');
    expect(ruleOf('imap:thread-1')).toBe('newsletter_domain');
  });

  // In mask mode a sensitive mail is classified on its masked text; a
  // newsletter mail must not skip that and be stored raw as handled.
  it('a sensitive newsletter mail in mask mode goes to the classifier', async () => {
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, sensitiveMode: 'mask' });
    const out = await hook(ACCOUNT.id, envelope({
      from: NEWSLETTER,
      subject: 'Your verification code',
      snippet: 'Bestätigungscode 482917 ist gültig für 5 Minuten.',
    }));
    expect(out).toBe('enqueued');
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('a dead-lettered automated sender\'s mail records its rule', async () => {
    const fullQueue: HookQueue = { enqueue: vi.fn(() => false) };
    const hook = createInboxClassifierHook({ state: inbox, rules, queue: fullQueue, accounts });
    expect(await hook(ACCOUNT.id, envelope({ from: NOREPLY }))).toBe('dead_lettered');
    expect(ruleOf('imap:thread-1')).toBe('automated_sender');
  });
});

describe('createInboxClassifierHook — a flagged mail on the rule path and in the push', () => {
  const OTP = { subject: 'Your code', snippet: 'OTP 482917' };
  const PLAIN = { subject: 'Wochenbericht', snippet: 'Anbei der Bericht.' };
  function showRule(): void {
    inbox.insertRule({
      accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'mustermann@example.com',
      bucket: 'requires_user', action: 'show', source: 'on_demand',
    });
  }
  const storedBody = (): string | null =>
    inbox.listThreadMessages(ACCOUNT.id, 'imap:thread-1').find((m) => m.messageId === '<m1@x>')?.bodyMd ?? null;

  it('a rule files a flagged mail under skip without its text, as the sensitive-skip branch does', async () => {
    showRule();
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts });
    expect(await hook(ACCOUNT.id, envelope(OTP))).toBe('rule_applied');
    expect(storedBody()).toBeNull();
  });

  it('a rule still stores the text of a mail that is not flagged', async () => {
    showRule();
    expect(await createInboxClassifierHook({ state: inbox, rules, queue, accounts })(ACCOUNT.id, envelope(PLAIN))).toBe('rule_applied');
    expect(storedBody()).toBe('Anbei der Bericht.');
  });

  it('a rule stores the text of a flagged mail under allow', async () => {
    showRule();
    const hook = createInboxClassifierHook({ state: inbox, rules, queue, accounts, sensitiveMode: 'allow' });
    expect(await hook(ACCOUNT.id, envelope(OTP))).toBe('rule_applied');
    expect(storedBody()).toBe('OTP 482917');
  });

  it('tells the notifier a rule-filed flagged mail is flagged', async () => {
    const notifyNewItem = vi.fn(async () => true);
    showRule();
    await createInboxClassifierHook({ state: inbox, rules, queue, accounts, notifier: { notifyNewItem } })(ACCOUNT.id, envelope(OTP));
    expect(notifyNewItem.mock.calls[0]?.[1]).toEqual({ flagged: true });
  });

  it('tells the notifier a flagged mail is flagged on the sensitive-skip and dead-letter paths, and a plain one is not', async () => {
    const notifyNewItem = vi.fn(async () => true);
    const fullQueue: HookQueue = { enqueue: vi.fn(() => false) };
    await createInboxClassifierHook({ state: inbox, rules, queue, accounts, notifier: { notifyNewItem } })(ACCOUNT.id, envelope(OTP));
    await createInboxClassifierHook({ state: inbox, rules, queue: fullQueue, accounts, notifier: { notifyNewItem }, sensitiveMode: 'mask' })(
      ACCOUNT.id, envelope({ ...OTP, messageId: '<m2@x>', threadKey: 'imap:thread-2' }));
    await createInboxClassifierHook({ state: inbox, rules, queue: fullQueue, accounts, notifier: { notifyNewItem } })(
      ACCOUNT.id, envelope({ ...PLAIN, messageId: '<m3@x>', threadKey: 'imap:thread-3' }));
    expect(notifyNewItem.mock.calls.map((c) => (c as unknown[])[1])).toEqual([{ flagged: true }, { flagged: true }, { flagged: false }]);
  });
});

// Anyone can write a From or a List-Id. A rule that files a mail as handled by one of them applies
// at once only when the receiving server confirmed the sender; otherwise the runner applies it once
// the classifier also sees the mail as handled. A rule that files a mail as needing the user is
// never held back.
describe('createInboxClassifierHook — a rule on a sender the receiving server did not confirm', () => {
  const SENDER = 'mustermann@example.com';
  const LIST = 'news.example.com';
  const rule = (matcherKind: 'from' | 'list_id', bucket: 'auto_handled' | 'requires_user' = 'auto_handled') => inbox.insertRule({
    accountId: ACCOUNT.id, matcherKind, matcherValue: matcherKind === 'from' ? SENDER : LIST, bucket, action: bucket === 'auto_handled' ? 'archive' : 'show', source: 'on_demand',
  });
  const checks = (dmarcPassFrom: string | undefined, dkimPassDomains: string[] = []) => ({ authentication: { dmarcPassFrom, dkimPassDomains } });
  const hook = () => createInboxClassifierHook({ state: inbox, rules, queue, accounts });

  it('hands a from rule on an unconfirmed sender to the runner with the mail, and files nothing itself', async () => {
    const ruleId = rule('from');
    for (const [i, over] of ([
      ['no result read', {}],
      ['DMARC for another domain', checks('other.example')],
      ['DMARC not passed, only DKIM', checks(undefined, ['example.com'])],
      ['two From addresses', { ...checks('example.com'), from: [{ address: SENDER }, { address: 'b@example.com' }] }],
    ] satisfies [string, Partial<MailEnvelope>][]).entries()) {
      expect(await hook()(ACCOUNT.id, envelope({ threadKey: `imap:u-${i}`, messageId: `<u${i}@x>`, ...over[1] })), over[0]).toBe('enqueued');
      expect(queueCalls.at(-1)?.unconfirmedRule?.id, over[0]).toBe(ruleId);
    }
    expect(inbox.listItems()).toHaveLength(0);
  });

  it('applies a from rule at once when DMARC passed for the sender\'s domain', async () => {
    const ruleId = rule('from');
    expect(await hook()(ACCOUNT.id, envelope(checks('example.com')))).toBe('rule_applied');
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()[0]).toMatchObject({ bucket: 'auto_handled', matchedRuleId: ruleId });
  });

  it('applies a rule that files the mail as needing the user at once, confirmed or not', async () => {
    const ruleId = rule('from', 'requires_user');
    expect(await hook()(ACCOUNT.id, envelope())).toBe('rule_applied');
    expect(queueCalls).toHaveLength(0);
    expect(inbox.listItems()[0]).toMatchObject({ bucket: 'requires_user', matchedRuleId: ruleId });
  });

  it('applies a list-id rule at once only for a DKIM pass by the list\'s domain or a parent of it', async () => {
    const ruleId = rule('list_id');
    expect(await hook()(ACCOUNT.id, envelope({ listId: LIST, ...checks(undefined, ['example.com']) }))).toBe('rule_applied');
    expect(inbox.listItems()[0]).toMatchObject({ matchedRuleId: ruleId });
    inbox.insertRule({ accountId: ACCOUNT.id, matcherKind: 'list_id', matcherValue: 'news.shop.co.uk', bucket: 'auto_handled', action: 'archive', source: 'on_demand' });
    rules.invalidateAll();
    for (const [i, over] of ([
      ['no result read', {}],
      ['DKIM by another domain', checks(undefined, ['evil.example'])],
      ['DKIM by a domain the list only ends in as text', checks(undefined, ['ws.example.com.evil'])],
      ['DKIM by a public suffix', { ...checks(undefined, ['co.uk']), listId: 'news.shop.co.uk' }],
      ['DMARC alone', checks('example.com')],
    ] satisfies [string, Partial<MailEnvelope>][]).entries()) {
      expect(await hook()(ACCOUNT.id, envelope({ listId: LIST, threadKey: `imap:l-${i}`, messageId: `<l${i}@x>`, ...over[1] })), over[0]).toBe('enqueued');
      expect(queueCalls.at(-1)?.unconfirmedRule?.matcherKind, over[0]).toBe('list_id');
    }
  });

  it('hands it on before the newsletter prefilter would file it', async () => {
    inbox.insertRule({ accountId: ACCOUNT.id, matcherKind: 'from', matcherValue: 'info@newsletter.shop.example', bucket: 'auto_handled', action: 'archive', source: 'on_demand' });
    expect(await hook()(ACCOUNT.id, envelope({ from: [{ address: 'info@newsletter.shop.example' }] }))).toBe('enqueued');
    expect(queueCalls[0]?.unconfirmedRule?.matcherKind).toBe('from');
  });
});
