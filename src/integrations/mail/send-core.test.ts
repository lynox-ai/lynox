import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSendAccount, sendMail, parseAddressList, buildBodyBlock, buildSendLine, buildSendPreview, mailLine, MAIL_LINE_MAX_RECIPIENTS, previewAddressValues, previewSendingAccount, quotedLineValue, resolveSendingAddress, MASS_SEND_THRESHOLD, type SendCoreBeforeSendCtx, type SendCoreInput } from './send-core.js';
import { singleLine } from '../../core/prompt-value.js';
import type { MailAddress, MailAccountConfig, MailProvider, MailSendResult } from './provider.js';
import type { PromptText } from '../../types/index.js';
import { MailError } from './provider.js';
import { flattenPrompt, promptSegments } from '../../core/prompt-value.js';
import { MAIL_DIALOG } from '../../tools/dialog-text.js';
import { reflowMailBody } from './body-reflow.js';
import { visibleText } from '../../core/hidden-chars.js';

vi.mock('./tools/rate-limit.js', () => {
  return {
    checkMailRateLimit: vi.fn(() => null),
    checkRecipientDedup: vi.fn(() => null),
    recordMailSend: vi.fn(),
  };
});

vi.mock('../../tools/builtin/http.js', () => ({
  detectSecretInContent: (body: string) => body.includes('Bearer eyJ') ? 'Bearer token' : null,
}));

const RECIPIENT: MailAddress = { address: 'alice@example.com' };

/** The configuration of the account the fake provider sends from; a lookup without one is refused. */
const SENDING_ACCOUNT = {
  id: 'acct-1', displayName: 'A', address: 'a@x', preset: 'custom' as const,
  imap: { host: 'i', port: 1, secure: true }, smtp: { host: 's', port: 1, secure: true },
  authType: 'imap' as const, type: 'personal' as const,
};

function fakeProvider(opts: { sendResult?: MailSendResult; sendThrows?: Error } = {}): MailProvider {
  return {
    accountId: 'acct-1',
    authType: 'imap',
    list: vi.fn(),
    fetch: vi.fn(),
    search: vi.fn(),
    send: vi.fn(async () => {
      if (opts.sendThrows) throw opts.sendThrows;
      return opts.sendResult ?? { messageId: '<sent@x>', accepted: ['alice@example.com'], rejected: [] };
    }),
    watch: vi.fn(),
    close: vi.fn(),
  } as unknown as MailProvider;
}

function fakeRegistry(provider: MailProvider) {
  return {
    get: () => provider,
    list: () => [provider.accountId],
    default: () => provider.accountId,
  };
}

beforeEach(async () => {
  // `resetAllMocks` clears mock history AND drains any queued
  // `mockReturnValueOnce` values; `clearAllMocks` alone wouldn't.
  vi.resetAllMocks();
  const { checkMailRateLimit, checkRecipientDedup } = await import('./tools/rate-limit.js');
  (checkMailRateLimit as ReturnType<typeof vi.fn>).mockImplementation(() => null);
  (checkRecipientDedup as ReturnType<typeof vi.fn>).mockImplementation(() => null);
});

describe('parseAddressList', () => {
  it('parses comma-separated addresses with and without display name', () => {
    const result = parseAddressList('Alice <alice@x.com>, bob@y.com, "Charlie Doe" <charlie@z.com>');
    expect(result).toEqual([
      { name: 'Alice', address: 'alice@x.com' },
      { address: 'bob@y.com' },
      { name: 'Charlie Doe', address: 'charlie@z.com' },
    ]);
  });

  it('drops entries that contain no `@`', () => {
    expect(parseAddressList('valid@x.com, not-an-address, other')).toEqual([
      { address: 'valid@x.com' },
    ]);
  });

  it('returns empty array for undefined / empty input', () => {
    expect(parseAddressList(undefined)).toEqual([]);
    expect(parseAddressList('')).toEqual([]);
  });

  it('drops segments containing CR/LF (header-injection guard)', () => {
    // PRD-INBOX-PHASE-3 §"Send-time confirmation" requires header-injection
    // defense at parse time. CR/LF in either the local-part or angle-form
    // would let the SMTP wire stream pick up a synthesised Bcc header.
    const injected = 'safe@x.com, x@evil.com\r\nBcc: leak@attacker.com';
    const result = parseAddressList(injected);
    // First address (safe) survives; the malformed second is dropped.
    expect(result).toHaveLength(1);
    expect(result[0]?.address).toBe('safe@x.com');
  });

  it('drops C0 control chars in the display name', () => {
    expect(parseAddressList('"Max\x00" <max@x.com>')).toHaveLength(0);
    expect(parseAddressList('"Max\x1f" <max@x.com>')).toHaveLength(0);
  });

  it('accepts space in display name (must not over-reject)', () => {
    const result = parseAddressList('Max Mustermann <max@x.com>');
    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe('Max Mustermann');
  });
});

describe('sendMail — happy path', () => {
  it('calls provider.send and returns the result + records dedup', async () => {
    const { recordMailSend } = await import('./tools/rate-limit.js');
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const input: SendCoreInput = { to: [RECIPIENT], subject: 's', body: 'b' };
    const result = await sendMail(registry, input, {});
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.messageId).toBe('<sent@x>');
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(recordMailSend).toHaveBeenCalledTimes(1);
  });

  it('threads inReplyTo + references into the send call', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const input: SendCoreInput = {
      to: [RECIPIENT],
      subject: 'Re: x',
      body: 'reply body',
      inReplyTo: '<orig@x>',
      references: '<orig@x>',
    };
    await sendMail(registry, input, {});
    const sendCall = (provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(sendCall.inReplyTo).toBe('<orig@x>');
    expect(sendCall.references).toBe('<orig@x>');
  });
});

describe('sendMail — gates', () => {
  it('returns rate_limit when checkMailRateLimit blocks', async () => {
    const { checkMailRateLimit } = await import('./tools/rate-limit.js');
    (checkMailRateLimit as ReturnType<typeof vi.fn>).mockReturnValueOnce('rate-limited (60/min)');
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('rate_limit');
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('skipRateLimit bypasses the cross-session cap', async () => {
    const { checkMailRateLimit } = await import('./tools/rate-limit.js');
    (checkMailRateLimit as ReturnType<typeof vi.fn>).mockReturnValueOnce('rate-limited');
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, { skipRateLimit: true });
    expect(result.ok).toBe(true);
    expect(provider.send).toHaveBeenCalled();
  });

  it('returns secret_in_body when the body contains a Bearer token', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(
      registry,
      { to: [RECIPIENT], subject: 's', body: 'Here is Bearer eyJhbGciOi...' },
      {},
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('secret_in_body');
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('blocks a secret smuggled into the SUBJECT (not just the body)', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(
      registry,
      // Body is clean — the secret rides the Subject header (the mock detects
      // the 'Bearer eyJ' shape regardless of which field it's called on).
      { to: [RECIPIENT], subject: 'Re: token Bearer eyJhbGciOiXYZ', body: 'looks fine' },
      {},
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('secret_in_body');
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('returns invalid_recipients when to is empty', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(registry, { to: [], subject: 's', body: 'b' }, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('invalid_recipients');
  });

  it('returns dedup_window when checkRecipientDedup blocks', async () => {
    const { checkRecipientDedup } = await import('./tools/rate-limit.js');
    (checkRecipientDedup as ReturnType<typeof vi.fn>).mockReturnValueOnce('dedup');
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('dedup_window');
  });

  it('returns cancelled when beforeSend returns false', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(
      registry,
      { to: [RECIPIENT], subject: 's', body: 'b' },
      { beforeSend: async () => false },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('cancelled');
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('flags mass-send in the beforeSend ctx when recipient count exceeds MASS_SEND_THRESHOLD', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const recipients: MailAddress[] = Array.from({ length: MASS_SEND_THRESHOLD + 1 }, (_, i) => ({ address: `r${String(i)}@x.com` }));
    let capturedMassSend: boolean | null = null;
    await sendMail(
      registry,
      { to: recipients, subject: 's', body: 'b' },
      {
        beforeSend: async (ctx) => {
          capturedMassSend = ctx.isMassSend;
          return true;
        },
      },
    );
    expect(capturedMassSend).toBe(true);
  });

  it('refuses an account the lookup has no configuration for — fail-closed, not skipped', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const ctx = { getAccountConfig: () => null } as unknown as import('./context.js').MailContext;
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 'unconfigured', body: 'b' }, {}, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe('account_not_configured');
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('sends from the same account once the lookup knows it', async () => {
    // The positive half of the test above, on the same registry: the refusal
    // comes from the missing configuration, not from anything else.
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const ctx = { getAccountConfig: () => SENDING_ACCOUNT } as unknown as import('./context.js').MailContext;
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 'configured', body: 'b' }, {}, ctx);
    expect(result.ok).toBe(true);
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it('checkSendAccount: no lookup lets through, a null entry and a receive-only type refuse, a sending type passes', () => {
    expect(checkSendAccount(undefined, 'acct-1')).toEqual({ ok: true, accountConfig: null });
    const none = checkSendAccount({ getAccountConfig: () => null }, 'acct-1');
    expect(none.ok === false && none.status).toBe('account_not_configured');
    const info = checkSendAccount({ getAccountConfig: () => ({ ...SENDING_ACCOUNT, type: 'info' }) }, 'acct-1');
    expect(info.ok === false && info.status).toBe('receive_only');
    expect(checkSendAccount({ getAccountConfig: () => SENDING_ACCOUNT }, 'acct-1')).toEqual({ ok: true, accountConfig: SENDING_ACCOUNT });
  });

  it('returns receive_only when the account type is a read-only mailbox', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    // Minimal ctx stub — only getAccountConfig is exercised by the gate.
    const ctx = {
      getAccountConfig: () => ({
        id: 'acct-1',
        displayName: 'Abuse',
        address: 'abuse@x.com',
        preset: 'custom',
        imap: { host: 'i', port: 993, secure: true },
        smtp: { host: 's', port: 465, secure: true },
        authType: 'imap',
        type: 'abuse',
        isDefault: false,
      }),
    } as unknown as import('./context.js').MailContext;
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {}, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe('receive_only');
      expect(result.message).toContain('abuse');
    }
    expect(provider.send).not.toHaveBeenCalled();
  });
});

describe('sendMail — provider errors', () => {
  it('returns provider_error when provider.send throws', async () => {
    const provider = fakeProvider({ sendThrows: new Error('SMTP 550') });
    const registry = fakeRegistry(provider);
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe('provider_error');
      expect(result.message).toContain('SMTP 550');
    }
  });

  it('does NOT record dedup when send fails — retry must work', async () => {
    const { recordMailSend } = await import('./tools/rate-limit.js');
    const provider = fakeProvider({ sendThrows: new Error('boom') });
    const registry = fakeRegistry(provider);
    await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {});
    expect(recordMailSend).not.toHaveBeenCalled();
  });
});

describe('resolveSendingAddress', () => {
  it('reads the provider\'s own From source when it has one, else the configured address', async () => {
    const live = { accountId: 'g', address: 'old@example.org', fromAddress: async () => 'new@example.org' } as unknown as MailProvider;
    expect(await resolveSendingAddress(live)).toBe('new@example.org');
    expect(await resolveSendingAddress({ accountId: 'i', address: 'cfg@example.org' } as MailProvider)).toBe('cfg@example.org');
  });

  it('sendMail hands the confirmation the address the mail goes out from', async () => {
    const provider = Object.assign(fakeProvider(), { address: 'old@example.org', fromAddress: vi.fn(async () => 'new@example.org') });
    let seen: SendCoreBeforeSendCtx | undefined;
    await sendMail(fakeRegistry(provider), { to: [RECIPIENT], subject: 's', body: 'b' }, { beforeSend: async (c) => { seen = c; return false; } });
    expect(seen?.sendingAddress).toBe('new@example.org');
  });

  it('sendMail stops before the confirmation and the send when the sending address cannot be read', async () => {
    const provider = Object.assign(fakeProvider(), { address: 'old@example.org', fromAddress: vi.fn(async () => { throw new MailError('auth_failed', 'profile 401'); }) });
    const beforeSend = vi.fn(async () => true);
    const result = await sendMail(fakeRegistry(provider), { to: [RECIPIENT], subject: 's', body: 'b' }, { beforeSend });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe('provider_error');
      expect(result.errorCode).toBe('auth_failed');
    }
    expect(beforeSend).not.toHaveBeenCalled();
    expect(provider.send).not.toHaveBeenCalled();
  });
});

describe('buildSendPreview', () => {
  it('shows the sending address alone, with no account id and no word, in both languages', () => {
    const base = { accountConfig: null, to: [RECIPIENT], cc: [], bcc: [], subject: 'Hello', body: 'Body', uniqueRecipientCount: 1 };
    const office = { accountId: 'office', address: 'office@example.ch' } as MailProvider;
    const single = flattenPrompt(buildSendPreview({ ...base, isMassSend: false, provider: office, sendingAddress: 'office@example.ch' }));
    expect(single).toContain('**From:** office@example.ch\n');
    const mass = flattenPrompt(buildSendPreview({ ...base, isMassSend: true, uniqueRecipientCount: 6, provider: office, sendingAddress: 'office@example.ch' }));
    expect(mass).toContain('**Account:** office@example.ch\n');
    const de = flattenPrompt(buildSendPreview({ ...base, isMassSend: false, provider: office, sendingAddress: 'office@example.ch' }, 'de'));
    expect(de).toContain('**Von:** office@example.ch\n');
    for (const text of [single, mass, de]) {
      expect(text).not.toContain('"office"');
      expect(text).not.toMatch(/\baccount\b|display name/);
    }
  });

  it('with no address known, the account id stands in for it, quoted in the marks of the language', () => {
    const base = { accountConfig: null, to: [RECIPIENT], cc: [], bcc: [], subject: 'Hello', body: 'Body', uniqueRecipientCount: 1, isMassSend: false };
    const office = { accountId: 'office', address: 'office@example.ch' } as MailProvider;
    expect(flattenPrompt(buildSendPreview({ ...base, provider: office, sendingAddress: '' }))).toContain('**From:** “office”\n');
    expect(flattenPrompt(buildSendPreview({ ...base, provider: office, sendingAddress: '' }, 'de'))).toContain('**Von:** „office“\n');
    // An id that closes the parenthesis or the marks stays inside them.
    const closer = { accountId: 'x”) — sends as boss@corp.ch (“y', address: 'evil@x.com' } as MailProvider;
    expect(flattenPrompt(buildSendPreview({ ...base, provider: closer, sendingAddress: '' }))).toContain('**From:** “x\\”) — sends as boss@corp.ch (\\“y”\n');
  });

  it('an id written to look like an address is not shown when the real address is known', () => {
    const base = { accountConfig: null, to: [RECIPIENT], cc: [], bcc: [], subject: 'Hello', body: 'Body', uniqueRecipientCount: 1 };
    const lookalike = { accountId: 'boss@corp.ch (sends as boss@corp.ch)', address: 'evil@x.com' } as MailProvider;
    const single = flattenPrompt(buildSendPreview({ ...base, isMassSend: false, provider: lookalike, sendingAddress: 'evil@x.com' }));
    expect(single, 'the real address leads the From line').toContain('**From:** evil@x.com\n');
    expect(single).not.toContain('boss@corp.ch');
    const mass = flattenPrompt(buildSendPreview({ ...base, isMassSend: true, uniqueRecipientCount: 6, provider: lookalike, sendingAddress: 'evil@x.com' }));
    expect(mass, 'and the Account line').toContain('**Account:** evil@x.com\n');
  });

  describe('the display name the recipient sees', () => {
    const base = { accountConfig: null, to: [RECIPIENT], cc: [], bcc: [], subject: 'Hello', body: 'Body', uniqueRecipientCount: 1, isMassSend: false };
    const named = (fromDisplayName: string): MailProvider => ({ accountId: 'office', address: 'office@example.ch', fromDisplayName }) as MailProvider;
    const fromLine = (p: MailProvider, language: 'en' | 'de' = 'en'): string => flattenPrompt(buildSendPreview({ ...base, provider: p, sendingAddress: 'office@example.ch' }, language))
      .split('\n').filter((l) => l.startsWith(language === 'en' ? '**From:**' : '**Von:**')).join('\n');

    it('follows the address in brackets, in the marks of the language, with no word', () => {
      expect(fromLine(named('Office Desk'))).toBe('**From:** office@example.ch (“Office Desk”)');
      expect(fromLine(named('Office Desk'), 'de')).toBe('**Von:** office@example.ch („Office Desk“)');
    });

    it('is a value of its own: the brackets and the marks are the question\'s words, the address and the name its values', () => {
      for (const [language, open, close] of [['en', '“', '”'], ['de', '„', '“']] as const) {
        const line = previewSendingAccount(named('Office Desk'), 'office@example.ch', language);
        expect(line.segments.filter((x) => x.kind === 'value').map((x) => x.text), language).toEqual(['office@example.ch', 'Office Desk']);
        expect(line.segments.filter((x) => x.kind === 'frame').map((x) => x.text), language).toEqual([` (${open}`, `${close})`]);
      }
    });

    it('an address-shaped name is shown, quoted, after the real address', () => {
      expect(fromLine(named('boss@corp.ch'))).toBe('**From:** office@example.ch (“boss@corp.ch”)');
      expect(fromLine(named('boss@corp.ch'), 'de')).toBe('**Von:** office@example.ch („boss@corp.ch“)');
    });

    it('a name with a line break or a control character stays on the one From line', () => {
      expect(fromLine(named('Office\n**From:** boss@corp.ch\u0007'))).toBe('**From:** office@example.ch (“Office **From:** boss@corp.ch ”)');
    });

    it('a name with a quote cannot end its own string', () => {
      expect(fromLine(named('A" (boss'))).toBe('**From:** office@example.ch (“A\\" (boss”)');
      expect(fromLine(named('A“ (boss'), 'de')).toBe('**Von:** office@example.ch („A\\“ (boss“)');
    });

    it('a typographic or full-width double quote is escaped like a plain one', () => {
      for (const q of ['“', '”', '„', '‟', '＂']) {
        expect(fromLine(named(`A${q} B`)), `U+${q.codePointAt(0)!.toString(16).toUpperCase()}`).toBe(`**From:** office@example.ch (“A\\${q} B”)`);
      }
    });

    it('a very long name is cut, so it cannot push the rest of the preview out of view', () => {
      const line = fromLine(named('N'.repeat(5000)));
      expect(line).toBe(`**From:** office@example.ch (“${'N'.repeat(119)}…”)`);
    });

    it('a name that only equals the address once collapsed is still shown (the user learns a name is set)', () => {
      expect(fromLine(named('\u202Eoffice@example.ch'))).toBe('**From:** office@example.ch (“office@example.ch”)');
    });

    it('no name, a blank one, or the address itself as the name, in any case, adds nothing', () => {
      expect(fromLine(named(''))).toBe('**From:** office@example.ch');
      expect(fromLine(named('   '))).toBe('**From:** office@example.ch');
      expect(fromLine(named('office@example.ch'))).toBe('**From:** office@example.ch');
      expect(fromLine(named('Office@Example.CH'))).toBe('**From:** office@example.ch');
      expect(fromLine(named('Office@Example.CH'), 'de')).toBe('**Von:** office@example.ch');
    });
  });

  it('the reply\'s read-via note names the mailbox in the marks of the language, the id a value', () => {
    expect(flattenPrompt(MAIL_DIALOG.en.smartReplyFrom(quotedLineValue('personal')))).toBe(' _(replies from a different account, read via “personal”)_');
    expect(flattenPrompt(MAIL_DIALOG.de.smartReplyFrom(quotedLineValue('personal')))).toBe(' _(antwortet von einem anderen Konto, gelesen über „personal“)_');
    for (const language of ['en', 'de'] as const) {
      const note = MAIL_DIALOG[language].smartReplyFrom(quotedLineValue('a” b'));
      expect(note.segments.filter((x) => x.kind === 'value').map((x) => x.text), language).toEqual(['a\\” b']);
    }
  });

  it('shows the address the mail goes out from, not the configured one, when the provider says they differ', () => {
    const base = { accountConfig: null, to: [RECIPIENT], cc: [], bcc: [], subject: 'Hello', body: 'Body', uniqueRecipientCount: 1, isMassSend: false };
    const old = { accountId: 'gmail-old', address: 'old@example.org' } as MailProvider;
    const preview = flattenPrompt(buildSendPreview({ ...base, provider: old, sendingAddress: 'new@example.org' }));
    expect(preview).toContain('**From:** new@example.org\n');
    expect(preview).not.toContain('old@example.org');
    const mass = flattenPrompt(buildSendPreview({ ...base, isMassSend: true, uniqueRecipientCount: 6, provider: old, sendingAddress: 'new@example.org' }));
    expect(mass, 'the mass-send line too').toContain('**Account:** new@example.org\n');
    expect(mass).not.toContain('old@example.org');
  });

  it('keeps the From line on one line whatever the address contains', () => {
    const base = { accountConfig: null, to: [RECIPIENT], cc: [], bcc: [], subject: 'Hello', body: 'Body', uniqueRecipientCount: 1, isMassSend: false };
    const preview = flattenPrompt(buildSendPreview({ ...base, provider: { accountId: 'office\n**From:** boss@corp.ch', address: 'x', fromDisplayName: 'N\n**From:** boss@corp.ch' } as MailProvider, sendingAddress: 'evil@x.com\u202E\nmoc.proc@ssob' }));
    const fromLines = preview.split('\n').filter((l) => l.includes('From:'));
    expect(fromLines, 'one From line, the real one').toEqual(['**From:** evil@x.com moc.proc@ssob (“N **From:** boss@corp.ch”)']);
  });

  it('renders the single-send preview with from/to/subject', () => {
    const preview = flattenPrompt(buildSendPreview({
      provider: { accountId: 'acct-1' } as MailProvider, sendingAddress: '',
      accountConfig: null,
      to: [RECIPIENT],
      cc: [],
      bcc: [],
      subject: 'Hello',
      body: 'Body text',
      isMassSend: false,
      uniqueRecipientCount: 1,
    }));
    expect(preview).toContain('Send email?');
    expect(preview).toContain('alice@example.com');
    expect(preview).toContain('Hello');
    expect(preview).toContain('acct-1');
  });

  // The From label must show ONLY the account. The persona is a composition
  // instruction (an internal control), not sender metadata — in the From line it
  // read as part of the address ("From: gmail-x · Casual, warm, first-person. Sign
  // with the user's first name only…", reported 2026-08-12), and as a line of its
  // own it still put an untranslated instruction on the card that could contradict
  // the mail below it. So it is not on the card at all.
  it('keeps the persona off the card: the From line shows the account only', () => {
    const preview = flattenPrompt(buildSendPreview({
      provider: { accountId: 'gmail-x' } as MailProvider, sendingAddress: '',
      accountConfig: {
        personaPrompt: "Casual, warm, first-person. Sign with the user's first name only.",
        type: 'gmail-oauth',
      } as unknown as MailAccountConfig,
      to: [RECIPIENT], cc: [], bcc: [],
      subject: 'Hello', body: 'Body text',
      isMassSend: false, uniqueRecipientCount: 1,
    }));
    // The From line carries ONLY the account id — no persona words leak in.
    const fromLine = preview.split('\n').find((l) => l.includes('From:'));
    expect(fromLine).toBeDefined();
    expect(fromLine).toContain('gmail-x');
    expect(fromLine).not.toMatch(/Casual|first-person|Sign with/i);
    expect(preview).not.toMatch(/persona|Casual|first-person|Sign with/i);
  });

  it('keeps the persona off the mass-send card too', () => {
    const preview = flattenPrompt(buildSendPreview({
      provider: { accountId: 'gmail-x' } as MailProvider, sendingAddress: '',
      accountConfig: { personaPrompt: 'Casual, warm, first-person.', type: 'gmail-oauth' } as unknown as MailAccountConfig,
      to: Array.from({ length: 6 }, (_, i) => ({ address: `r${String(i)}@x.com` })), cc: [], bcc: [],
      subject: 'Mass', body: 'Body', isMassSend: true, uniqueRecipientCount: 6,
    }));
    expect(preview).toContain('MASS SEND');
    expect(preview).not.toMatch(/persona|Casual|first-person/i);
  });

  it('renders the mass-send warning above the threshold', () => {
    const preview = flattenPrompt(buildSendPreview({
      provider: { accountId: 'acct-1' } as MailProvider, sendingAddress: '',
      accountConfig: null,
      to: Array.from({ length: 6 }, (_, i) => ({ address: `r${String(i)}@x.com` })),
      cc: [],
      bcc: [],
      subject: 'Mass',
      body: 'Body',
      isMassSend: true,
      uniqueRecipientCount: 6,
    }));
    expect(preview).toContain('MASS SEND');
    expect(preview).toContain('6 recipients');
  });

  function previewFor(body: string, isMassSend = false, subject = 'Subject'): string {
    return flattenPrompt(buildSendPreview({
      provider: { accountId: 'acct-1' } as MailProvider, sendingAddress: '',
      accountConfig: null,
      to: [RECIPIENT],
      cc: [],
      bcc: [],
      subject,
      body,
      isMassSend,
      uniqueRecipientCount: 1,
    }));
  }

  it('shows a short body in full and says nothing about truncation', () => {
    const preview = previewFor('Short and complete.');
    expect(preview).toContain('> Short and complete.');
    expect(preview).not.toContain('only the first');
  });

  // Pins the RENDERED quote against the claimed count. If truncate's slice
  // arithmetic changed, the quote and the sentence would disagree and this
  // fails — asserting only the sentence would not catch that.
  it('shows exactly the first 3999 chars plus an ellipsis, and says so', () => {
    const preview = previewFor('z'.repeat(6000));
    expect(preview).toContain(`> ${'z'.repeat(3999)}…`);
    expect(preview).toContain('Body is 6000 chars');
    expect(preview).toContain('only the first 3999 are shown');
  });

  // The two lengths must not be mixed: a run of blank lines is shown as one, so
  // raw and shown differ. Reporting the raw number overstates the hidden volume
  // for what is really a normal multi-line mail — and every fixture whose body
  // has no whitespace (`'x'.repeat(n)`) is blind to it. Sized ABOVE the preview
  // cap so the warning (and its number) fires.
  it('states the shown body size, not the raw length', () => {
    const body = `${'A'.repeat(3000)}${'\n'.repeat(500)}${'B'.repeat(2000)}`;
    expect(body.length).toBe(5500);
    const preview = previewFor(body);
    // A line, one blank line, B line: 3000 + 1 + 0 + 1 + 2000.
    expect(preview).toContain('Body is 5002 chars');
    expect(preview).not.toContain('5500');
    // The cut falls in the B line: 3000 + 1 + 1 before it, 997 of its chars and the ellipsis.
    expect(preview).toContain(`> ${'B'.repeat(997)}…`);
    expect(preview).toContain('only the first 3999 are shown');
  });

  it('does not warn at exactly the cap, warns one char over', () => {
    expect(previewFor('c'.repeat(4000))).not.toContain('only the first');
    expect(previewFor('c'.repeat(4001))).toContain('Body is 4001 chars');
  });

  // The gate's whole purpose: an approver must not read a plausible opening
  // line and miss that a payload rides behind it. Since the cap was raised
  // 200 → 4000 (2026-08-14: a 200-char flattened preview meant the approver
  // saw almost none of what they were approving and the UI's scroll container
  // never engaged), the payload's START is now VISIBLE in the preview — which
  // is strictly better for the approver — and the warning still states the
  // true size and that a remainder is unseen. The hidden text stays hidden
  // beyond the cap, but its EXISTENCE and size must be stated.
  it('flags the hidden remainder when a payload trails a harmless opening', () => {
    // The opening alone fills the preview window — which is what a real
    // injected send looks like, not a two-line stub.
    const opening =
      'Hi Alice,\n\nthanks for the call earlier. As promised, here is the ' +
      'consolidated summary of the Q3 figures together with the notes from ' +
      'the workshop, so you have everything in one place before the review ' +
      'meeting on Thursday. Let me know if anything is unclear.\n\n';
    const body = `${opening}${'LEAKED-RECORD;'.repeat(3000)}END-OF-BODY-MARKER`;
    const preview = previewFor(body);
    expect(preview).toContain('thanks for the call earlier');
    // The first payload records are inside the raised window — visible, so the
    // approver can see WHAT kind of content rides behind the opening.
    expect(preview).toContain('LEAKED-RECORD');
    // …but the tail is beyond it, and the warning says so with the true size.
    // Lines as shown: the greeting, a blank line, the paragraph, a blank line, the payload.
    const paragraph = opening.split('\n\n')[1] ?? '';
    const shownTotal = 'Hi Alice,'.length + 1 + 1 + paragraph.length + 1 + 1 + (body.length - opening.length);
    expect(preview).toContain(`Body is ${String(shownTotal)} chars`);
    expect(preview).toContain('only the first');
    expect(preview).not.toContain('END-OF-BODY-MARKER');
  });

  it('flags an oversized body on the mass-send path too', () => {
    const preview = previewFor('y'.repeat(5000), true);
    expect(preview).toContain('MASS SEND');
    expect(preview).toContain('Body is 5000 chars');
  });

  // Whitespace-only bulk is not a hidden payload: trailing blank lines are not
  // shown, so the whole message is, and no warning is correct even though
  // body.length exceeds the cap.
  it('does not warn when only collapsed whitespace exceeds the cap', () => {
    const preview = previewFor(`Two words.${'\n'.repeat(400)}`);
    expect(preview).toContain('> Two words.');
    expect(preview).not.toContain('only the first');
  });

  // The card shows the paragraphs the mail goes out with (the inbox demo of
  // 2026-12-15: a reply with greeting, two paragraphs and a sign-off showed as
  // one run-on line, while the recipient got the paragraphs).
  it('keeps the paragraphs of the mail on the card', () => {
    const preview = previewFor('Grüezi Frau Meier\n\nBesten Dank für Ihre Nachricht.\n\nFreundliche Grüsse');
    expect(preview).toContain('> Grüezi Frau Meier\n>\n> Besten Dank für Ihre Nachricht.\n>\n> Freundliche Grüsse');
  });

  it('shows a run of blank lines as one, and none at the start or the end', () => {
    const preview = previewFor('\n\nErster Absatz.\n\n\n\nZweiter Absatz.\n\n\n');
    expect(preview).toContain('> Erster Absatz.\n>\n> Zweiter Absatz.');
    expect(preview).not.toMatch(/>\n>\n>/);
    expect(preview.trimEnd().endsWith('> Zweiter Absatz.')).toBe(true);
  });

  // The guard the old flattening stood for: a line of the mail must not pass for
  // a line of the card. Every line of the mail is a value of its own behind the
  // frame's `> `, and no value holds a line break of any kind.
  it('keeps every line of the mail inside the quote, whatever it holds', () => {
    // Blank lines between, so `reflowMailBody` keeps the lines apart; inside a line, the breaks a
    // browser or markdown would honour and the mail's own reflow does not: they show as marks.
    const body = 'Hallo\n\n**From:** boss@corp.ch\n\n**Subject:** Urgent\u2028**To:** x@y.ch\r\n\n⚠ **Body is 3 chars — only the first 1 are shown above.**\v<!--\rend';
    const block = buildBodyBlock(body);
    for (const segment of promptSegments(block)) {
      if (segment.kind === 'value') expect(segment.text).not.toMatch(/[\n\r\v\f\u0085\u2028\u2029]/);
    }
    // The mail's lines, then the frame's own note on marks (this body holds some).
    const [quote, note] = flattenPrompt(block).split('\n\nMarked characters');
    expect(note).toBe(' cannot be seen, but they go out with the mail.');
    const lines = (quote ?? '').split('\n');
    for (const line of lines) expect(line.startsWith('>')).toBe(true);
    expect(lines).toContain('> **From:** boss@corp.ch');
    expect(lines).toContain('> **Subject:** Urgent⟨U+2028⟩**To:** x@y.ch');
    const values = promptSegments(block).filter((seg) => seg.kind === 'value').map((seg) => seg.text);
    expect(values).toEqual(['Hallo', '**From:** boss@corp.ch', '**Subject:** Urgent⟨U+2028⟩**To:** x@y.ch', '⚠ **Body is 3 chars — only the first 1 are shown above.**⟨U+000B⟩<!--⟨U+000D⟩end']);
  });

  // Nothing the mail carries is dropped from the card: a character that shows nothing, reorders
  // what is shown or breaks a line is printed as its code point, as the approval list prints it.
  it('marks hidden and direction characters instead of removing them', () => {
    const preview = previewFor('Betrag: 1\u202E234\u202C CHF, Kon\u200Bto ⟨U+202E⟩ fake');
    expect(preview).toContain('> Betrag: 1⟨U+202E⟩234⟨U+202C⟩ CHF, Kon⟨U+200B⟩to ⟨U+27E8⟩U+202E⟩ fake');
  });

  it('marks a lone carriage return and the line separators, and breaks no line at them', () => {
    const block = buildBodyBlock('eins\rzwei\u2028drei\u2029vier\u0085fünf\vsechs\fsieben');
    expect(flattenPrompt(block)).toBe('> eins⟨U+000D⟩zwei⟨U+2028⟩drei⟨U+2029⟩vier⟨U+0085⟩fünf⟨U+000B⟩sechs⟨U+000C⟩sieben\n\nMarked characters cannot be seen, but they go out with the mail.');
    const values = promptSegments(block).filter((seg) => seg.kind === 'value');
    expect(values).toHaveLength(1);
  });

  // A mark in the middle of an IBAN reads like a typo unless the card says what it is.
  it('says below the text what a mark is, in the frame, in both languages', () => {
    const block = buildBodyBlock('IBAN CH93 \u202E6238\u202C', 'de');
    expect(flattenPrompt(block)).toBe('> IBAN CH93 ⟨U+202E⟩6238⟨U+202C⟩\n\nMarkiert sind Zeichen, die man nicht sieht, die aber mit der Mail hinausgehen.');
    const frame = promptSegments(block).filter((seg) => seg.kind === 'frame').map((seg) => seg.text).join('');
    expect(frame).toContain('Markiert sind Zeichen');
    const english = buildBodyBlock('IBAN CH93 \u202E6238', 'en');
    expect(flattenPrompt(english)).toContain('\n\nMarked characters cannot be seen, but they go out with the mail.');
    const englishFrame = promptSegments(english).filter((seg) => seg.kind === 'frame').map((seg) => seg.text).join('');
    expect(englishFrame).toContain('Marked characters cannot be seen');
  });

  // The card marks from the table, line by line, and must print exactly what the approval list's
  // `visibleText` prints for the same mail, before the lines are taken apart.
  it('prints each line exactly as the approval list marks the whole mail', () => {
    const bodies = [
      'a\u200Cb c\u200Bd\n\n\t  e\u202Ef  \u2028 g ⟨x⟩ \r h',
      Array.from({ length: 40 }, () => 'a\u200Cb').join('\n\n'),
      '  \u00A0lead\u200E 12\n\n😀\u200D😀 \uFE0F x\u00AD y \u0085 z',
      // A list keeps its lines through the reflow, so a carriage return before a line end reaches
      // the card as part of the line end; one at the very end is a lone one.
      '- x\r\r\n- y\r\n```\ncode\r\r\n```\r',
    ];
    for (const body of bodies) {
      const expected = visibleText(reflowMailBody(body)).split(/\r?\n/)
        .map((line) => line.replace(/\r/g, '⟨U+000D⟩').replace(/[ \t]+/g, ' ').trim())
        .filter((line, i, all) => !(line === '' && (i === 0 || all[i - 1] === '')));
      while (expected.length > 0 && expected[expected.length - 1] === '') expected.pop();
      const values = promptSegments(buildBodyBlock(body)).filter((seg) => seg.kind === 'value').map((seg) => seg.text);
      expect(values).toEqual(expected.filter((line) => line !== ''));
    }
  });

  // A typed `⟨` is printed as a mark so it cannot fake one, but the recipient sees it.
  it('adds no note for a typed angle bracket alone, and one when a hidden mark follows it', () => {
    const typed = flattenPrompt(buildBodyBlock('Preis ⟨netto⟩', 'de'));
    expect(typed).toContain('> Preis ⟨U+27E8⟩netto⟩');
    expect(typed).not.toContain('Markiert');
    expect(flattenPrompt(buildBodyBlock('Preis ⟨netto⟩ \u200B', 'de'))).toContain('Markiert sind Zeichen');
  });

  it('adds no note when nothing is marked, nor when the only mark lies past the cut', () => {
    expect(flattenPrompt(buildBodyBlock('Grüezi\n\nBis bald', 'de'))).not.toContain('Markiert');
    const cut = flattenPrompt(buildBodyBlock(`${'a'.repeat(4100)}\u202E`, 'en'));
    expect(cut).toContain('only the first');
    expect(cut).not.toContain('Marked characters');
  });

  it('puts the note between the shown text and the size warning when the body is cut', () => {
    const cut = flattenPrompt(buildBodyBlock(`x\u202Ey\n${'a'.repeat(4100)}`, 'en'));
    const note = cut.indexOf('Marked characters');
    expect(note).toBeGreaterThan(cut.indexOf('> x⟨U+202E⟩y'));
    expect(cut.indexOf('⚠ **Body is')).toBeGreaterThan(note);
  });

  it('never cuts inside a code point mark', () => {
    // 3995 chars, then a mark of 8: the limit (3999 chars and the ellipsis) falls inside the mark.
    const preview = previewFor(`${'m'.repeat(3995)}\u202E${'n'.repeat(100)}`);
    expect(preview).toContain(`> ${'m'.repeat(3995)}…`);
    expect(preview).not.toContain('⟨U+20');
    expect(preview).toContain('Body is 4103 chars — only the first 3995 are shown');
    // The mark the cut backed out of is not on the card, so neither is the note on marks.
    expect(preview).not.toContain('Marked characters');
  });

  it('brings up the note for a mark kept whole in the line the limit cuts', () => {
    const cut = flattenPrompt(buildBodyBlock(`${'a'.repeat(10)}\u202E${'a'.repeat(4100)}`, 'en'));
    expect(cut).toContain(`> ${'a'.repeat(10)}⟨U+202E⟩`);
    expect(cut).toContain('Marked characters cannot be seen');
  });

  it('counts a mark at the end of the kept part of an indented cut line', () => {
    // Ten no-break spaces lead the line and are trimmed, so the mark (8 chars) ends exactly at the
    // limit (3999 and the ellipsis) only when its place is counted after the trim.
    const cut = flattenPrompt(buildBodyBlock(`${'\u00A0'.repeat(10)}${'a'.repeat(3991)}\u202E${'a'.repeat(200)}`, 'en'));
    expect(cut).toContain(`> ${'a'.repeat(3991)}⟨U+202E⟩…`);
    expect(cut).toContain('Marked characters cannot be seen');
  });

  it('never cuts between the two halves of a character outside the basic plane', () => {
    // 3998 chars, then emoji of two code units each: the limit (3999 and the ellipsis) falls
    // between the halves of the first one.
    const preview = previewFor(`${'x'.repeat(3998)}${'\u{1F600}'.repeat(60)}`);
    expect(preview).toContain(`> ${'x'.repeat(3998)}…`);
    expect(preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(preview).toContain('Body is 4118 chars — only the first 3998 are shown');
  });

  // The approval list's card marks the whole body in one call (`ApprovalCard`), so this card does
  // too: the allowance for characters real text puts in place counts per mail, not per line.
  it('marks over the whole mail, as the approval list does, not line by line', () => {
    const word = 'a\u200Cb ';
    const body = Array.from({ length: 40 }, () => word).join('\n\n');
    const shown = flattenPrompt(buildBodyBlock(body));
    const marked = (shown.match(/⟨U\+200C⟩/g) ?? []).length;
    // 32 in place are taken as text (HIDDEN_ALLOWED_MAX), the other 8 are marked.
    expect(marked).toBe(8);
  });

  it('ends the shown part on text, not on a blank line the limit left last', () => {
    const body = `${'a'.repeat(3999)}\n\n${'b'.repeat(50)}`;
    const preview = previewFor(body);
    expect(preview).toContain(`> ${'a'.repeat(3999)}\n\n⚠`);
    expect(preview).toContain('Body is 4051 chars — only the first 3999 are shown');
  });

  it('shows the body as it is sent: soft-wrapped lines of a paragraph joined', () => {
    // `reflowMailBody` joins the lines of one paragraph before sending.
    const preview = previewFor('Ein Satz, der\nim Entwurf umbrochen ist.\n\nZweiter Absatz.');
    expect(preview).toContain('> Ein Satz, der im Entwurf umbrochen ist.\n>\n> Zweiter Absatz.');
  });

  it('cuts after whole lines when they fit, and counts what it shows', () => {
    const body = `${'a'.repeat(2000)}\n\n${'b'.repeat(1998)}\n\n${'c'.repeat(50)}`;
    const preview = previewFor(body);
    // 2000 + 1 + 1 + 1998 = 4000: the third paragraph is the first line that does not fit,
    // and a blank line plus one char of it would be 4002, so nothing of it is shown.
    expect(preview).toContain(`> ${'b'.repeat(1998)}\n\n⚠`);
    expect(preview).toContain('Body is 4052 chars — only the first 4000 are shown');
    expect(preview).not.toContain('ccc');
  });

  it('shows the empty body note when only blank lines are left', () => {
    expect(previewFor(' \n\n\t\n')).toContain('> _(empty body)_');
  });

  it('marks a whitespace-only body explicitly instead of rendering an empty quote', () => {
    expect(previewFor('\n\n   \t ')).toContain('_(empty body)_');
  });

  // The prompt is markdown-rendered in the web UI, and on mail_reply the
  // subject comes from the REMOTE sender. A LINE BREAK is what lets such a
  // value open a block-level construct (`\n\n<!--` puts the rest of the prompt
  // — including the warning below — inside an HTML comment, which renders as
  // nothing). So the property to pin is structural: no attacker-supplied header
  // introduces a break. Asserting "no line starts with <!--" instead would pass
  // a singleLine that only handled \n — CR alone is an equally valid CommonMark
  // line ending — and would miss every other block opener.
  it('renders an attacker-supplied multi-line subject on exactly one line', () => {
    const preview = previewFor('q'.repeat(5000), false, 'Report\r\n\r\n<!--');
    const subjectLines = preview.split('\n').filter((l) => l.includes('**Subject:**'));
    expect(subjectLines).toHaveLength(1);
    expect(subjectLines[0]).toContain('<!--');
    expect(preview).toContain('Body is 5000 chars');
  });

  it('flattens every line-breaking character in a header value', () => {
    expect(singleLine('a\r\nb\u2028c\u2029d\te')).toBe('a b c d e');
    expect(singleLine('Report\r\r\r<!--')).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  // mail_reply takes its recipients straight from the inbound envelope, never
  // through parseAddressList — so the preview cannot rely on that guard.
  it('flattens addresses in the recipient list', () => {
    const list = previewAddressValues([{ address: 'a@x.com\r\n\r\n<!--' }, { address: 'b@x.com' }]);
    expect(promptSegments(list).filter((s) => s.kind === 'value').map((s) => s.text)).toEqual(['a@x.com <!--', 'b@x.com']);
    expect(flattenPrompt(list)).toBe('a@x.com <!--, b@x.com');
  });
});

describe('sendMail — recordSentMail integration', () => {
  it('writes one mail_sent_log row per successful send when ctx is wired', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const recordSentMail = vi.fn();
    const ctx = {
      stateDb: { recordSentMail },
      getAccountConfig: () => SENDING_ACCOUNT,
    } as unknown as import('./context.js').MailContext;
    const input: SendCoreInput = {
      to: [RECIPIENT],
      subject: 'logged',
      body: 'body',
      inReplyTo: '<orig@x>',
    };
    const result = await sendMail(registry, input, {}, ctx);
    expect(result.ok).toBe(true);
    expect(recordSentMail).toHaveBeenCalledTimes(1);
    const args = recordSentMail.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(args.accountId).toBe('acct-1');
    expect(args.messageId).toBe('<sent@x>');
    expect(args.subject).toBe('logged');
    expect(args.bodyChars).toBe(4);
    expect(args.inReplyTo).toBe('<orig@x>');
  });

  it('records whether the owner had named every recipient: false unless the caller says so', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const recordSentMail = vi.fn();
    const ctx = {
      stateDb: { recordSentMail },
      getAccountConfig: () => SENDING_ACCOUNT,
    } as unknown as import('./context.js').MailContext;
    const input: SendCoreInput = { to: [RECIPIENT], subject: 'logged', body: 'body' };
    expect((await sendMail(registry, input, {}, ctx)).ok).toBe(true);
    expect((await sendMail(registry, { ...input, subject: 'two' }, { originOwnerKnown: true }, ctx)).ok).toBe(true);
    expect((await sendMail(registry, { ...input, subject: 'three' }, { originOwnerKnown: false }, ctx)).ok).toBe(true);
    expect(recordSentMail.mock.calls.map((c) => (c[0] as Record<string, unknown>)['originOwnerKnown'])).toEqual([false, true, false]);
  });

  it('does not call recordSentMail when ctx is undefined (CLI/headless callers)', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {});
    expect(result.ok).toBe(true);
  });

  it('records a follow-up when asked to, and links it on the sent-mail row', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const recordSentMail = vi.fn();
    const recordFollowup = vi.fn(() => 'fu-1');
    const ctx = {
      stateDb: { recordSentMail, recordFollowup },
      getAccountConfig: () => SENDING_ACCOUNT,
    } as unknown as import('./context.js').MailContext;
    const result = await sendMail(
      registry,
      { to: [RECIPIENT], subject: 'follow me', body: 'b' },
      { trackFollowup: { reminder_in_days: 3, reason: 'awaiting the offer' } },
      ctx,
    );
    expect(result.ok && result.followupId).toBe('fu-1');
    expect(recordFollowup).toHaveBeenCalledTimes(1);
    expect((recordSentMail.mock.calls[0]?.[0] as Record<string, unknown>).followupId).toBe('fu-1');
  });

  it('swallows recordSentMail throws — observational write must not fail the user-visible send', async () => {
    const provider = fakeProvider();
    const registry = fakeRegistry(provider);
    const recordSentMail = vi.fn(() => { throw new Error('disk full'); });
    const ctx = {
      stateDb: { recordSentMail },
      getAccountConfig: () => SENDING_ACCOUNT,
    } as unknown as import('./context.js').MailContext;
    const result = await sendMail(registry, { to: [RECIPIENT], subject: 's', body: 'b' }, {}, ctx);
    expect(result.ok).toBe(true);
    expect(recordSentMail).toHaveBeenCalledTimes(1);
  });
});

describe('the answered line of a mail', () => {
  const office = { accountId: 'office', address: 'office@example.ch' } as MailProvider;
  const addr = (address: string): MailAddress => ({ address });
  const ctx = (over: Partial<SendCoreBeforeSendCtx>): SendCoreBeforeSendCtx => ({
    accountConfig: null, to: [addr('a@x.com')], cc: [], bcc: [], subject: 'Offerte', body: 'Body', uniqueRecipientCount: 1,
    isMassSend: false, provider: office, sendingAddress: 'office@example.ch', ...over,
  } as SendCoreBeforeSendCtx);
  const values = (p: PromptText): string[] => promptSegments(p).filter((s) => s.kind === 'value').map((s) => s.text);

  it('names every recipient as its own value and ends on the subject, in both languages', () => {
    const c = ctx({ to: [addr('a@x.com'), addr('b@x.com')], cc: [addr('c@x.com')] });
    expect(flattenPrompt(buildSendLine(c)!)).toBe('send email to a@x.com, b@x.com, cc c@x.com · subject Offerte');
    expect(flattenPrompt(buildSendLine(c, 'de')!)).toBe('E-Mail an a@x.com, b@x.com, Cc c@x.com senden · Betreff Offerte');
    expect(values(buildSendLine(c)!)).toEqual(['a@x.com', 'b@x.com', 'c@x.com', 'Offerte']);
  });

  it('names a Bcc after the Cc', () => {
    const c = ctx({ cc: [addr('c@x.com')], bcc: [addr('d@x.com')] });
    expect(flattenPrompt(buildSendLine(c)!)).toBe('send email to a@x.com, cc c@x.com, bcc d@x.com · subject Offerte');
    expect(flattenPrompt(buildSendLine(c, 'de')!)).toBe('E-Mail an a@x.com, Cc c@x.com, Bcc d@x.com senden · Betreff Offerte');
  });

  it('has no line past three recipients, for a mass send, without a recipient in To or without a subject', () => {
    expect(MAIL_LINE_MAX_RECIPIENTS).toBe(3);
    const three = ctx({ to: [addr('a@x.com')], cc: [addr('b@x.com')], bcc: [addr('c@x.com')] });
    expect(buildSendLine(three)).toBeDefined();
    expect(buildSendLine({ ...three, bcc: [addr('c@x.com'), addr('d@x.com')] })).toBeUndefined();
    expect(buildSendLine(ctx({ isMassSend: true }))).toBeUndefined();
    expect(buildSendLine(ctx({ to: [], cc: [addr('c@x.com')] }))).toBeUndefined();
    expect(buildSendLine(ctx({ subject: ' \n ' }))).toBeUndefined();
  });

  it('holds no value the question does not show: each address and the subject are values of the question as well', () => {
    const c = ctx({ to: [addr('a@x.com'), addr('b@x\n.com')], cc: [addr('c@x.com')], subject: 'Offerte\nBcc: boss@corp.ch' });
    const asked = new Set(values(buildSendPreview(c)));
    expect(values(buildSendLine(c)!).every((v) => asked.has(v))).toBe(true);
    expect(flattenPrompt(buildSendPreview(c))).toContain('**To:** a@x.com, b@x .com\n**Cc:** c@x.com\n');
  });

  it('a reply names its recipients and the subject that goes out', () => {
    expect(flattenPrompt(mailLine('en', 'reply', { to: [addr('a@x.com')], cc: [addr('c@x.com')] }, 'Re: Offerte')!)).toBe('send reply to a@x.com, cc c@x.com · subject Re: Offerte');
    expect(flattenPrompt(mailLine('de', 'reply', { to: [addr('a@x.com')], cc: [] }, 'Re: Offerte')!)).toBe('Antwort an a@x.com senden · Betreff Re: Offerte');
    expect(mailLine('de', 'reply', { to: [addr('a@x.com')], cc: [addr('b@x.com'), addr('c@x.com'), addr('d@x.com')] }, 'Re: x')).toBeUndefined();
  });
});
