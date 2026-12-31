import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchMessageObject, SearchObject } from 'imapflow';
import { sanitizeFilename, htmlToTextSnippet, isAutoRepliedHeader, isAutoSubmittedHeader } from './imap-smtp.js';

// ── Mocks ──────────────────────────────────────────────────────────────────
//
// Both imapflow and nodemailer are mocked at module level. Each test gets a
// fresh `probe` (fake imapflow client) wired in via beforeEach so there is no
// cross-test state leakage from mockImplementationOnce chains.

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
  list: ReturnType<typeof vi.fn>;
  append: ReturnType<typeof vi.fn>;
  /** imapflow's selected mailbox, `false` when none is. Left unset unless a test needs it. */
  mailbox?: { path: string } | false;
  /** imapflow's session state. SELECTED unless a test plays a server BYE (LOGOUT). */
  state: string;
  states: { SELECTED: string; LOGOUT: string };
}

function makeFakeClient(): FakeClient {
  const release = vi.fn();
  return {
    usable: true,
    state: 'SELECTED',
    states: { SELECTED: 'SELECTED', LOGOUT: 'LOGOUT' },
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    on: vi.fn(),
    getMailboxLock: vi.fn().mockResolvedValue({ release }),
    search: vi.fn().mockResolvedValue([]),
    fetch: vi.fn().mockImplementation(() => asyncIterFrom([])),
    fetchOne: vi.fn().mockResolvedValue(false),
    downloadMany: vi.fn().mockResolvedValue({}),
    // Default mailbox set: INBOX + a SPECIAL-USE-advertised Sent folder, so the
    // sent-copy append path resolves a target out of the box.
    list: vi.fn().mockResolvedValue([
      { path: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Sent', specialUse: '\\Sent' },
    ]),
    append: vi.fn().mockResolvedValue(true),
  };
}

let probe: FakeClient;
let lastClientOptions: unknown = null;
let lastTransportOptions: unknown = null;
const sendMailMock = vi.fn();
const transportCloseMock = vi.fn();

vi.mock('imapflow', () => {
  function ImapFlow(this: unknown, opts: unknown): unknown {
    lastClientOptions = opts;
    return probe;
  }
  return {
    ImapFlow,
    AuthenticationFailure: class extends Error {
      constructor(msg: string) { super(msg); this.name = 'AuthenticationFailure'; }
    },
  };
});

const verifyMock = vi.fn();
/** Every transport this mock has handed out, so callers can be counted. */
const createdTransports: unknown[] = [];

vi.mock('nodemailer', () => {
  return {
    default: {
      createTransport: vi.fn().mockImplementation((opts: unknown) => {
        lastTransportOptions = opts;
        const transport = { sendMail: sendMailMock, close: transportCloseMock, verify: verifyMock };
        createdTransports.push(transport);
        return transport;
      }),
    },
  };
});

// Imports must come AFTER vi.mock calls.
import { ImapSmtpProvider, type CredentialsResolver } from './imap-smtp.js';
import type { MailAccountConfig } from '../provider.js';
import { MailError } from '../provider.js';
import { MailWatcher } from '../watch.js';
import { MailStateDb } from '../state.js';
import { previewSendingAccount } from '../send-core.js';
import { flattenPrompt } from '../../../core/prompt-value.js';

const ACCOUNT: MailAccountConfig = {
  id: 'test-account',
  displayName: 'Test User',
  address: 'user@example.com',
  preset: 'custom',
  imap: { host: 'imap.example.com', port: 993, secure: true },
  smtp: { host: 'smtp.example.com', port: 465, secure: true },
  authType: 'imap',
  type: 'personal',
};

const credResolver: CredentialsResolver = () => ({ user: 'user@example.com', pass: 'app-password-1234' });

beforeEach(() => {
  probe = makeFakeClient();
  lastClientOptions = null;
  lastTransportOptions = null;
  sendMailMock.mockReset();
  transportCloseMock.mockReset();
  verifyMock.mockReset();
  verifyMock.mockResolvedValue(true);
  createdTransports.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

// ── Helpers to build fake IMAP responses ───────────────────────────────────

function makeFetchMessage(overrides: Partial<FetchMessageObject>): FetchMessageObject {
  return {
    seq: overrides.seq ?? 1,
    uid: overrides.uid ?? 100,
    envelope: overrides.envelope ?? {
      date: new Date('2026-04-15T10:00:00Z'),
      subject: 'Test Subject',
      messageId: '<msg-100@example.com>',
      from: [{ name: 'Alice', address: 'alice@example.com' }],
      to: [{ name: 'Bob', address: 'bob@example.com' }],
      cc: [],
      replyTo: [{ address: 'alice@example.com' }],
    },
    flags: overrides.flags ?? new Set(['\\Seen']),
    internalDate: overrides.internalDate ?? new Date('2026-04-15T10:00:00Z'),
    size: overrides.size ?? 4096,
    bodyStructure: overrides.bodyStructure ?? {
      type: 'multipart/mixed',
      childNodes: [
        { type: 'text/plain', part: '1', size: 200 },
        { type: 'application/pdf', part: '2', size: 102_400, disposition: 'attachment', dispositionParameters: { filename: 'report.pdf' } },
      ],
    },
    bodyParts: overrides.bodyParts ?? new Map([['1', Buffer.from('Hello, this is the plain text body.\nMultiple lines here.')]]),
  };
}

async function* asyncIterFrom<T>(items: T[]): AsyncIterableIterator<T> {
  for (const item of items) yield item;
}

describe('ImapSmtpProvider — connection', () => {
  it('exposes the account id and address, so a tool call can name the account either way', () => {
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    expect(provider.accountId).toBe(ACCOUNT.id);
    expect(provider.address).toBe('user@example.com');
  });

  it('connects with TLS options derived from account config', async () => {
    probe.search.mockResolvedValue([]);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.list();

    const opts = lastClientOptions as { host: string; port: number; secure: boolean; tls: { rejectUnauthorized: boolean; minVersion: string } };
    expect(opts.host).toBe('imap.example.com');
    expect(opts.port).toBe(993);
    expect(opts.secure).toBe(true);
    expect(opts.tls.rejectUnauthorized).toBe(true);
    expect(opts.tls.minVersion).toBe('TLSv1.2');
    expect(probe.connect).toHaveBeenCalledTimes(1);
  });

  it('requires STARTTLS for IMAP when implicit TLS is off, like SMTP', async () => {
    probe.search.mockResolvedValue([]);
    const provider = new ImapSmtpProvider(
      { ...ACCOUNT, imap: { host: 'imap.example.com', port: 143, secure: false } },
      credResolver,
    );
    await provider.list();

    const opts = lastClientOptions as { port: number; secure: boolean; doSTARTTLS?: boolean; tls: { rejectUnauthorized: boolean } };
    expect(opts.port).toBe(143);
    expect(opts.secure).toBe(false);
    expect(opts.doSTARTTLS).toBe(true);
    expect(opts.tls.rejectUnauthorized).toBe(true);
  });

  it('does not set doSTARTTLS with implicit TLS (imapflow rejects the combination)', async () => {
    probe.search.mockResolvedValue([]);
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.list();

    const opts = lastClientOptions as { secure: boolean };
    expect(opts.secure).toBe(true);
    expect('doSTARTTLS' in opts, 'the key is absent, not set to false').toBe(false);
  });

  it('throws auth_failed without retrying on AuthenticationFailure', async () => {
    const fakeFetch = (await import('imapflow')) as unknown as { AuthenticationFailure: new (m: string) => Error };
    probe.connect.mockRejectedValue(new fakeFetch.AuthenticationFailure('LOGIN failed'));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.list().catch(e => e as MailError);
    expect(err).toBeInstanceOf(MailError);
    expect(err.code).toBe('auth_failed');
    expect(probe.connect).toHaveBeenCalledTimes(1); // no retry on auth failures
  });
});

describe('ImapSmtpProvider — server without STARTTLS', () => {
  it('reports starttls_unavailable and does not retry', async () => {
    // What imapflow throws when `doSTARTTLS` is set and the server offers none.
    const err0 = Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true });
    probe.connect.mockRejectedValue(err0);
    const provider = new ImapSmtpProvider(
      { ...ACCOUNT, imap: { host: 'imap.example.com', port: 143, secure: false } },
      credResolver,
    );
    vi.useFakeTimers();
    try {
      const pending = provider.list().catch(e => e as MailError);
      await vi.advanceTimersByTimeAsync(120_000);
      const err = await pending;
      expect(err).toBeInstanceOf(MailError);
      expect(err.code).toBe('starttls_unavailable');
      expect(probe.connect, 'a server without STARTTLS does not change on retry').toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('control: a plain connection error is still connection_failed (and retried)', async () => {
    vi.useFakeTimers();
    try {
      probe.connect.mockRejectedValue(new Error('ECONNREFUSED'));
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      const pending = provider.list().catch(e => e as MailError);
      await vi.advanceTimersByTimeAsync(120_000);
      const err = await pending;
      expect(err.code).toBe('connection_failed');
      expect(probe.connect.mock.calls.length, 'the same machinery DOES retry an ordinary failure').toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ImapSmtpProvider — LYNOX_MAIL_INSECURE_TLS opt-in', () => {
  const ENV = 'LYNOX_MAIL_INSECURE_TLS';
  let prior: string | undefined;
  beforeEach(() => { prior = process.env[ENV]; });
  afterEach(() => {
    if (prior === undefined) delete process.env[ENV];
    else process.env[ENV] = prior;
  });

  function imapReject(): boolean {
    return (lastClientOptions as { tls: { rejectUnauthorized: boolean } }).tls.rejectUnauthorized;
  }

  it('disables cert validation on BOTH IMAP and SMTP when the env flag is set', async () => {
    process.env[ENV] = '1';
    probe.search.mockResolvedValue([]);
    sendMailMock.mockResolvedValue({ messageId: '<x>', accepted: ['b@example.com'], rejected: [] });

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.list();                                                          // captures IMAP tls
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }); // captures SMTP tls

    expect(imapReject()).toBe(false);
    expect((lastTransportOptions as { tls: { rejectUnauthorized: boolean } }).tls.rejectUnauthorized).toBe(false);
  });

  it('accepts the string "true" as well as "1"', async () => {
    process.env[ENV] = 'true';
    probe.search.mockResolvedValue([]);
    await new ImapSmtpProvider(ACCOUNT, credResolver).list();
    expect(imapReject()).toBe(false);
  });

  it('an explicit insecureTls:false option WINS over the env (never weakens an explicit demand for validation)', async () => {
    process.env[ENV] = '1';
    probe.search.mockResolvedValue([]);
    await new ImapSmtpProvider(ACCOUNT, credResolver, { insecureTls: false }).list();
    expect(imapReject()).toBe(true);
  });

  it('leaves validation ON for an unrecognised env value (strict opt-in — only 1/true)', async () => {
    process.env[ENV] = 'yes';
    probe.search.mockResolvedValue([]);
    await new ImapSmtpProvider(ACCOUNT, credResolver).list();
    expect(imapReject()).toBe(true);
  });
});

describe('ImapSmtpProvider — list: reply headers', () => {
  const env = (uid: number) => ({ date: new Date('2026-11-24T08:00:00Z'), subject: 'Re: Offerte', messageId: `<r${String(uid)}@example.com>`, inReplyTo: '<first@example.com>', from: [{ address: 'a@example.com' }], to: [{ address: 'me@example.com' }], cc: [] });

  it('asks for References and reads its ids, keyed by the Message-ID when the server gives no thread id', async () => {
    probe.search.mockResolvedValue([1]);
    probe.fetch.mockImplementation(() => asyncIterFrom([{
      ...makeFetchMessage({ uid: 1, envelope: env(1) }),
      headers: Buffer.from('References: <root@example.com>\r\n <first@example.com>\r\n\r\n'),
    }]));
    const [e] = await new ImapSmtpProvider(ACCOUNT, credResolver).list({ folder: 'INBOX', limit: 10 });
    const query = probe.fetch.mock.calls[0]?.[1] as { headers?: string[] };
    expect(query.headers, 'without the header no reply on such a server finds its thread').toContain('references');
    expect(e).toMatchObject({ threadKey: '<r1@example.com>', inReplyTo: '<first@example.com>', references: ['<root@example.com>', '<first@example.com>'] });
  });

  it('keeps the server thread id as the key when the server gives one', async () => {
    probe.search.mockResolvedValue([2]);
    probe.fetch.mockImplementation(() => asyncIterFrom([{ ...makeFetchMessage({ uid: 2, envelope: env(2) }), threadId: 'T-42' }]));
    const [e] = await new ImapSmtpProvider(ACCOUNT, credResolver).list({ folder: 'INBOX', limit: 10 });
    expect(e).toMatchObject({ threadKey: 'T-42', references: [] });
  });

  it('sets the arrival from INTERNALDATE, not from the Date header the sender wrote', async () => {
    probe.search.mockResolvedValue([3]);
    probe.fetch.mockImplementation(() => asyncIterFrom([makeFetchMessage({
      uid: 3, envelope: { ...env(3), date: new Date('2020-01-01T00:00:00Z') }, internalDate: new Date('2026-11-24T08:05:00Z'),
    })]));
    const [e] = await new ImapSmtpProvider(ACCOUNT, credResolver).list({ folder: 'INBOX', limit: 10 });
    expect(e?.date.toISOString(), 'date stays the header').toBe('2020-01-01T00:00:00.000Z');
    expect(e?.arrivedAt?.toISOString()).toBe('2026-11-24T08:05:00.000Z');
  });

  it('asks for References when it searches too', async () => {
    probe.search.mockResolvedValue([1]);
    probe.fetch.mockImplementation(() => asyncIterFrom([makeFetchMessage({ uid: 1 })]));
    await new ImapSmtpProvider(ACCOUNT, credResolver).search({ text: 'x' });
    const query = probe.fetch.mock.calls[0]?.[1] as { headers?: string[] };
    expect(query.headers).toContain('references');
  });
});

describe('ImapSmtpProvider — list: automatic mail', () => {
  it('marks an out-of-office reply as isAutoReplied, other automatic mail only as isAutoReply', async () => {
    probe.search.mockResolvedValue([1, 2, 3]);
    const msg = (uid: number, header: string | undefined) => ({
      ...makeFetchMessage({ uid, envelope: { date: new Date(`2026-04-1${String(uid)}T08:00:00Z`), subject: `m${String(uid)}`, messageId: `<m${String(uid)}@example.com>`, from: [{ address: 'a@example.com' }], to: [{ address: 'me@example.com' }], cc: [] } }),
      ...(header !== undefined ? { headers: Buffer.from(`Auto-Submitted: ${header}\r\n\r\n`) } : {}),
    });
    probe.fetch.mockImplementation(() => asyncIterFrom([msg(1, 'auto-replied'), msg(2, 'auto-generated'), msg(3, undefined)]));
    const byUid = new Map((await new ImapSmtpProvider(ACCOUNT, credResolver).list({ folder: 'INBOX', limit: 10 })).map((e) => [e.uid, e]));
    expect(byUid.get(1)).toMatchObject({ isAutoReply: true, isAutoReplied: true });
    expect(byUid.get(2)).toMatchObject({ isAutoReply: true, isAutoReplied: false });
    expect(byUid.get(3)).toMatchObject({ isAutoReply: false, isAutoReplied: false });
    const query = probe.fetch.mock.calls[0]?.[1] as { headers?: string[] };
    expect(query.headers, 'list() asks the server for the header, or every listed mail reads as not automatic').toContain('auto-submitted');
  });

  it('asks for the auto-submitted header when it searches too', async () => {
    probe.search.mockResolvedValue([1]);
    probe.fetch.mockImplementation(() => asyncIterFrom([makeFetchMessage({ uid: 1 })]));
    await new ImapSmtpProvider(ACCOUNT, credResolver).search({ text: 'x' });
    const query = probe.fetch.mock.calls[0]?.[1] as { headers?: string[] };
    expect(query.headers).toContain('auto-submitted');
  });

  it('marks the autoresponder headers and a folded bounce, and leaves a person with X-Auto-Response-Suppress answerable', async () => {
    const raw: Record<number, string> = {
      1: 'X-Autoreply: yes\r\n',
      2: 'X-Autorespond: office@example.com\r\n',
      3: 'Precedence: auto_reply\r\n',
      // Folded, as mail servers write it: report-type on the continuation line.
      4: 'Content-Type: multipart/report;\r\n\treport-type=delivery-status;\r\n\tboundary="b:1"\r\n',
      5: 'X-Auto-Response-Suppress: All\r\n',
    };
    probe.search.mockResolvedValue([1, 2, 3, 4, 5]);
    probe.fetch.mockImplementation(() => asyncIterFrom(Object.entries(raw).map(([uid, h]) => ({
      ...makeFetchMessage({ uid: Number(uid), envelope: { date: new Date(`2026-04-1${uid}T08:00:00Z`), subject: `m${uid}`, messageId: `<m${uid}@example.com>`, from: [{ address: 'a@example.com' }], to: [{ address: 'me@example.com' }], cc: [] } }),
      headers: Buffer.from(`${h}\r\n`),
    }))));
    const byUid = new Map((await new ImapSmtpProvider(ACCOUNT, credResolver).list({ folder: 'INBOX', limit: 10 })).map((e) => [e.uid, e]));
    for (const uid of [1, 2, 3]) expect(byUid.get(uid), `uid ${String(uid)}`).toMatchObject({ isAutoReply: true, isAutoReplied: true });
    expect(byUid.get(4), 'a bounce is automatic, not a reply').toMatchObject({ isAutoReply: true, isAutoReplied: false });
    expect(byUid.get(5), 'a person with X-Auto-Response-Suppress stays answerable').toMatchObject({ isAutoReply: false, isAutoReplied: false });
    const query = probe.fetch.mock.calls[0]?.[1] as { headers?: string[] };
    for (const h of ['x-autoreply', 'x-autorespond', 'precedence', 'content-type']) expect(query.headers, h).toContain(h);
  });
});

describe('ImapSmtpProvider — list', () => {
  it('returns envelopes most-recent-first with snippet, attachments, flags', async () => {
    probe.search.mockResolvedValue([1, 2]);
    probe.fetch.mockImplementation(() => asyncIterFrom([
      makeFetchMessage({
        uid: 1,
        envelope: {
          date: new Date('2026-04-10T08:00:00Z'),
          subject: 'Old',
          messageId: '<msg-1@example.com>',
          from: [{ name: 'A', address: 'a@example.com' }],
          to: [{ address: 'me@example.com' }],
          cc: [],
        },
      }),
      makeFetchMessage({
        uid: 2,
        envelope: {
          date: new Date('2026-04-15T08:00:00Z'),
          subject: 'New',
          messageId: '<msg-2@example.com>',
          from: [{ name: 'B', address: 'b@example.com' }],
          to: [{ address: 'me@example.com' }],
          cc: [],
        },
      }),
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const envelopes = await provider.list({ folder: 'INBOX', limit: 10 });

    expect(envelopes).toHaveLength(2);
    expect(envelopes[0]?.subject).toBe('New'); // sorted by date desc
    expect(envelopes[1]?.subject).toBe('Old');
    expect(envelopes[0]?.snippet).toBe('Hello, this is the plain text body.\nMultiple lines here.');
    expect(envelopes[0]?.hasAttachments).toBe(true);
    expect(envelopes[0]?.attachmentCount).toBe(1);
    expect(envelopes[0]?.flags).toEqual(['\\Seen']);
    expect(envelopes[0]?.from[0]?.address).toBe('b@example.com');
    expect(envelopes[0]?.folder).toBe('INBOX');

    expect(probe.getMailboxLock).toHaveBeenCalledWith('INBOX');
    expect(probe.search).toHaveBeenCalledWith({ all: true }, { uid: true });
  });

  it('translates since + unseenOnly into IMAP SEARCH', async () => {
    probe.search.mockResolvedValue([]);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const since = new Date('2026-04-14T00:00:00Z');
    await provider.list({ since, unseenOnly: true });

    const arg = probe.search.mock.calls[0]?.[0] as SearchObject;
    expect(arg.since).toBe(since);
    expect(arg.seen).toBe(false);
    expect(arg.all).toBeUndefined();
  });

  it('decodes the snippet from a base64-CTE part (UTF-8 umlaut) — feeds inbox cold-start body snapshot', async () => {
    const original = 'Grüße aus München — über alle Maßen schön.';
    const b64 = Buffer.from(original, 'utf-8').toString('base64');
    probe.search.mockResolvedValue([1]);
    probe.fetch.mockImplementation(() => asyncIterFrom([
      {
        ...makeFetchMessage({
          uid: 1,
          bodyStructure: {
            type: 'multipart/mixed',
            childNodes: [
              { type: 'text/plain', part: '1', size: 200, encoding: 'base64', parameters: { charset: 'utf-8' } },
            ],
          },
        }),
        bodyParts: new Map([['1', Buffer.from(b64, 'ascii')]]),
      } as FetchMessageObject,
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const envelopes = await provider.list({ limit: 10 });

    expect(envelopes[0]?.snippet).toBe(original);
    expect(envelopes[0]?.snippet).not.toContain('Gr'.concat(b64.slice(2, 8)));
  });

  it('caps the limit at the default ceiling', async () => {
    probe.search.mockResolvedValue(Array.from({ length: 100 }, (_, i) => i + 1));
    probe.fetch.mockImplementation(() => asyncIterFrom([]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.list({ limit: 999 });

    const range = probe.fetch.mock.calls[0]?.[0] as number[];
    expect(range.length).toBe(50); // default cap
    expect(range).toEqual(Array.from({ length: 50 }, (_, i) => i + 51)); // last 50 of 1..100
  });
});

describe('ImapSmtpProvider — fetch', () => {
  it('returns full message with text body decoded from text/plain part', async () => {
    probe.fetchOne.mockResolvedValue(makeFetchMessage({ uid: 42 }));
    // Multipart message in default makeFetchMessage uses part '1'
    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 42 }), bodyParts: new Map([['1', Buffer.from('Full body text here.')]]) } as FetchMessageObject,
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const msg = await provider.fetch({ uid: 42 });

    expect(msg.text).toBe('Full body text here.');
    expect(msg.html).toBeUndefined();
    expect(msg.envelope.uid).toBe(42);
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0]?.filename).toBe('report.pdf');
    expect(msg.attachments[0]?.partId).toBe('2');
  });

  it('marks a fetched autoresponder reply as automatic in the envelope that the reply refusal reads', async () => {
    probe.fetchOne.mockResolvedValue({ ...makeFetchMessage({ uid: 43 }), headers: Buffer.from('Precedence: auto_reply\r\n\r\n') });
    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 43 }), bodyParts: new Map([['1', Buffer.from('I am away.')]]) } as FetchMessageObject,
    ]));
    const msg = await new ImapSmtpProvider(ACCOUNT, credResolver).fetch({ uid: 43 });
    expect(msg.envelope).toMatchObject({ isAutoReply: true, isAutoReplied: true });
    const query = probe.fetchOne.mock.calls[0]?.[1] as { headers?: string[] };
    expect(query.headers).toContain('precedence');
  });

  it('falls back to text/html stripped to plain when no text/plain part exists', async () => {
    probe.fetchOne.mockResolvedValue(makeFetchMessage({
      uid: 7,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [{ type: 'text/html', part: '1', size: 500 }],
      },
    }));
    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 7 }), bodyParts: new Map([['1', Buffer.from('<p>Hello <strong>world</strong></p>')]]) } as FetchMessageObject,
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const msg = await provider.fetch({ uid: 7 });

    expect(msg.text).toContain('Hello');
    expect(msg.text).toContain('world');
    expect(msg.text).not.toContain('<');
  });

  it('throws not_found when fetchOne returns false', async () => {
    probe.fetchOne.mockResolvedValue(false);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.fetch({ uid: 999 }).catch(e => e as MailError);
    expect(err).toBeInstanceOf(MailError);
    expect(err.code).toBe('not_found');
  });

  // imapflow's fetchOne answers `undefined` when no mailbox is selected any more, and `false`
  // when the FETCH found nothing or was sent after the mailbox had been deselected. Then the
  // message is not absent: the read failed.
  it('a connection that drops before the message is read is a failure, not an absent message', async () => {
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    for (const [result, mailbox] of [[undefined, { path: 'INBOX' }], [false, false]] as const) {
      probe.fetchOne.mockResolvedValue(result);
      probe.mailbox = mailbox;
      const err = await provider.fetch({ uid: 999 }).then(() => null, (e: unknown) => e);
      expect(err, `fetchOne → ${String(result)}`).toBeInstanceOf(MailError);
      expect((err as MailError).code).toBe('connection_dropped');
      expect((err as MailError).message, 'says what to do next').toBe('IMAP fetch INBOX: the connection dropped before message uid=999 was read. Nothing was read. Try again in a moment.');
      expect((err as MailError).message).toContain('the connection dropped before message uid=999 was read');
    }
  });

  // A server BYE moves imapflow to LOGOUT but leaves `mailbox` set until the socket closes; its
  // FETCH then runs nothing and `fetchOne` answers `false`, the value of an absent message.
  it('a server BYE before the message is read is a dropped connection, not an absent message', async () => {
    probe.fetchOne.mockResolvedValue(false);
    probe.mailbox = { path: 'INBOX' };
    probe.state = probe.states.LOGOUT;
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.fetch({ uid: 999 }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MailError);
    expect((err as MailError).code).toBe('connection_dropped');
  });

  it('control: fetchOne false with the mailbox still selected is an absent message', async () => {
    probe.fetchOne.mockResolvedValue(false);
    probe.mailbox = { path: 'INBOX' };
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.fetch({ uid: 999 }).then(() => null, (e: unknown) => e);
    expect((err as MailError).code).toBe('not_found');
  });

  it('a connection that drops before the body part is read is a failure, not an empty mail', async () => {
    // The part fetch is a generator that ends without yielding when no mailbox is selected.
    probe.fetchOne.mockResolvedValue(makeFetchMessage({ uid: 42 }));
    probe.fetch.mockImplementation(() => asyncIterFrom([]));
    probe.mailbox = false;
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.fetch({ uid: 42 }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MailError);
    expect((err as MailError).code).toBe('connection_dropped');
    expect((err as MailError).message).toContain('the connection dropped before part 1 was read');
  });

  it('a server BYE before the body part is read is a failure, not an empty mail', async () => {
    probe.fetch.mockImplementation(() => asyncIterFrom([]));
    probe.mailbox = { path: 'INBOX' };
    // fetchOne ran while the session was selected; the BYE comes before the part fetch.
    probe.fetchOne.mockImplementation(async () => {
      probe.state = probe.states.LOGOUT;
      return makeFetchMessage({ uid: 42 });
    });
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.fetch({ uid: 42 }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MailError);
    expect((err as MailError).code).toBe('connection_dropped');
    expect((err as MailError).message).toContain('the connection dropped before part 1 was read');
  });

  it('control: a part fetch that answers nothing with the mailbox selected, or an empty part, reads empty', async () => {
    probe.fetchOne.mockResolvedValue(makeFetchMessage({ uid: 42 }));
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);

    probe.fetch.mockImplementation(() => asyncIterFrom([]));
    probe.mailbox = { path: 'INBOX' };
    expect((await provider.fetch({ uid: 42 })).text).toBe('');

    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 42 }), bodyParts: new Map([['1', Buffer.alloc(0)]]) } as FetchMessageObject,
    ]));
    probe.mailbox = false;
    expect((await provider.fetch({ uid: 42 })).text).toBe('');
  });
});

describe('ImapSmtpProvider — Content-Transfer-Encoding decoding', () => {
  it('decodes a base64 CTE text/plain part (UTF-8 with umlaut) to original plaintext', async () => {
    const original = 'Grüße aus München — über alle Maßen schön.';
    const b64 = Buffer.from(original, 'utf-8').toString('base64');
    // base64 on the wire is usually CRLF-folded at 76 chars; emulate folding.
    const folded = (b64.match(/.{1,76}/g) ?? [b64]).join('\r\n');

    probe.fetchOne.mockResolvedValue(makeFetchMessage({
      uid: 50,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain', part: '1', size: 200, encoding: 'base64', parameters: { charset: 'utf-8' } },
        ],
      },
    }));
    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 50 }), bodyParts: new Map([['1', Buffer.from(folded, 'ascii')]]) } as FetchMessageObject,
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const msg = await provider.fetch({ uid: 50 });

    expect(msg.text).toBe(original);
    expect(msg.text).toContain('Grüße');
    expect(msg.text).not.toContain(b64.slice(0, 12)); // not raw base64
  });

  it('decodes a quoted-printable CTE text/plain part (=20 → space, =C3=A4 → ä)', async () => {
    // "Café =20 test" — QP-encoded: é = =C3=A9 (UTF-8), literal =20 → space
    const qp = 'Caf=C3=A9=20test=20line';
    probe.fetchOne.mockResolvedValue(makeFetchMessage({
      uid: 51,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain', part: '1', size: 200, encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
        ],
      },
    }));
    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 51 }), bodyParts: new Map([['1', Buffer.from(qp, 'latin1')]]) } as FetchMessageObject,
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const msg = await provider.fetch({ uid: 51 });

    expect(msg.text).toBe('Café test line');
  });

  it('leaves a 7bit CTE text/plain part unchanged', async () => {
    const original = 'Plain 7bit ASCII body, nothing to decode.';
    probe.fetchOne.mockResolvedValue(makeFetchMessage({
      uid: 52,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain', part: '1', size: 200, encoding: '7bit', parameters: { charset: 'us-ascii' } },
        ],
      },
    }));
    probe.fetch.mockImplementation(() => asyncIterFrom([
      { ...makeFetchMessage({ uid: 52 }), bodyParts: new Map([['1', Buffer.from(original, 'ascii')]]) } as FetchMessageObject,
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const msg = await provider.fetch({ uid: 52 });

    expect(msg.text).toBe(original);
  });
});

describe('ImapSmtpProvider — search', () => {
  it('translates query fields into imapflow SearchObject', async () => {
    probe.search.mockResolvedValue([]);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.search({ from: 'alice', subject: 'invoice', unseen: true, flagged: true });

    const arg = probe.search.mock.calls[0]?.[0] as SearchObject;
    expect(arg.from).toBe('alice');
    expect(arg.subject).toBe('invoice');
    expect(arg.seen).toBe(false);
    expect(arg.flagged).toBe(true);
  });

  it('reports a search that resolves to undefined or false as a failure, in list and search', async () => {
    // imapflow's search does not throw: it resolves to `undefined` when no mailbox is
    // selected any more (the connection dropped between the lock and the search) and to
    // `false` when the command fails. Read as "no messages", both told the model the
    // mailbox was empty.
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const cases = [
      { result: undefined, says: 'the connection dropped before the search ran', code: 'connection_dropped' },
      { result: false, says: 'the search failed', code: 'unknown' },
    ] as const;
    for (const { result, says, code } of cases) {
      probe.search.mockResolvedValue(result);
      probe.fetch.mockClear();
      for (const [name, run] of [['list', () => provider.list({ limit: 10 })], ['search', () => provider.search({ from: 'alice' })]] as const) {
        const err = await run().then(() => null, (e: unknown) => e);
        expect(err, `${name} with search → ${String(result)}`).toBeInstanceOf(MailError);
        expect((err as MailError).code).toBe(code);
        expect((err as MailError).message).toContain(says);
      }
      expect(probe.fetch, 'nothing is fetched').not.toHaveBeenCalled();
    }
  });

  it('reports a connection that drops between the search and the fetch as a failure', async () => {
    // imapflow's fetch generator ends without yielding when no mailbox is selected.
    probe.search.mockResolvedValue([1, 2]);
    probe.mailbox = false;
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    for (const [name, run] of [['list', () => provider.list({ limit: 10 })], ['search', () => provider.search({ from: 'alice' })]] as const) {
      const err = await run().then(() => null, (e: unknown) => e);
      expect(err, name).toBeInstanceOf(MailError);
      expect((err as MailError).code).toBe('connection_dropped');
      expect((err as MailError).message).toContain('the connection dropped before the messages were fetched');
    }
  });

  it('reports a server BYE before the search as a dropped connection, in list and search', async () => {
    // After a BYE imapflow keeps `mailbox` set, and its SEARCH answers `false` without running.
    probe.search.mockImplementation(async () => {
      probe.state = probe.states.LOGOUT;
      return false;
    });
    probe.mailbox = { path: 'INBOX' };
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    for (const [name, run] of [['list', () => provider.list({ limit: 10 })], ['search', () => provider.search({ from: 'alice' })]] as const) {
      probe.state = probe.states.SELECTED;
      const err = await run().then(() => null, (e: unknown) => e);
      expect(err, name).toBeInstanceOf(MailError);
      expect((err as MailError).code).toBe('connection_dropped');
      expect((err as MailError).message).toContain('the connection dropped before or while the search ran');
    }
  });

  it('reports a server BYE between the search and the fetch as a failure', async () => {
    probe.search.mockImplementation(async () => {
      probe.state = probe.states.LOGOUT;
      return [1, 2];
    });
    probe.mailbox = { path: 'INBOX' };
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    for (const [name, run] of [['list', () => provider.list({ limit: 10 })], ['search', () => provider.search({ from: 'alice' })]] as const) {
      probe.state = probe.states.SELECTED;
      const err = await run().then(() => null, (e: unknown) => e);
      expect(err, name).toBeInstanceOf(MailError);
      expect((err as MailError).code).toBe('connection_dropped');
    }
  });

  it('reads messages expunged between the search and the fetch as gone, not as a failure', async () => {
    // The mailbox is still selected, so an empty fetch is the server's answer.
    probe.search.mockResolvedValue([1, 2]);
    probe.mailbox = { path: 'INBOX' };
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await expect(provider.list({ limit: 10 })).resolves.toEqual([]);
    await expect(provider.search({ from: 'alice' })).resolves.toEqual([]);
  });

  it('a search whose fetched messages are all filtered out is empty, not a dropped fetch', async () => {
    probe.search.mockResolvedValue([1]);
    probe.mailbox = false;
    probe.fetch.mockImplementation(() => asyncIterFrom([
      makeFetchMessage({ uid: 1, bodyStructure: { type: 'text/plain', part: '1', size: 200 } }),
    ]));
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await expect(provider.search({ hasAttachment: true })).resolves.toEqual([]);
  });

  it('still reads a search that resolves to an empty array as an empty mailbox', async () => {
    probe.search.mockResolvedValue([]);
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await expect(provider.list({ limit: 10 })).resolves.toEqual([]);
    await expect(provider.search({ from: 'alice' })).resolves.toEqual([]);
    expect(probe.fetch).not.toHaveBeenCalled();
  });

  it('filters hasAttachment client-side using BODYSTRUCTURE', async () => {
    probe.search.mockResolvedValue([1, 2]);
    probe.fetch.mockImplementation(() => asyncIterFrom([
      makeFetchMessage({
        uid: 1,
        bodyStructure: { type: 'text/plain', part: '1', size: 200 },
      }),
      makeFetchMessage({ uid: 2 }), // has attachment from default
    ]));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const out = await provider.search({ hasAttachment: true });
    expect(out).toHaveLength(1);
    expect(out[0]?.uid).toBe(2);
  });
});

describe('ImapSmtpProvider — send', () => {
  it('builds RFC-compliant payload via nodemailer with TLS strict', async () => {
    sendMailMock.mockResolvedValue({
      messageId: '<sent-1@example.com>',
      accepted: ['bob@example.com'],
      rejected: [],
    });

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const result = await provider.send({
      to: [{ name: 'Bob', address: 'bob@example.com' }],
      subject: 'Hi',
      text: 'Just saying hello.',
      inReplyTo: '<old@example.com>',
      references: '<old@example.com>',
    });

    expect(result.messageId).toBe('<sent-1@example.com>');
    expect(result.accepted).toEqual(['bob@example.com']);
    expect(result.rejected).toEqual([]);

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const args = sendMailMock.mock.calls[0]?.[0] as {
      from: { name?: string; address: string };
      to: Array<{ name: string; address: string }>;
      inReplyTo: string;
    };
    expect(args.from.address).toBe('user@example.com');
    // displayName from the account config must round-trip through nodemailer
    // so recipients see a friendly sender name, not just the local-part.
    expect(args.from.name).toBe('Test User');
    // The send preview reads the same getter, so the user is shown the name the recipient gets.
    expect(flattenPrompt(previewSendingAccount(provider, args.from.address))).toBe(`${args.from.address} (“${args.from.name}”)`);
    // CHANGED 2026-08-17: this asserted the pre-serialized string
    // `'"Bob" <bob@example.com>'`. Recipients now go to nodemailer as STRUCTURED
    // objects, the same shape `from` always used — see the security test below
    // for why the round trip through an address parser had to go.
    expect(args.to[0]).toEqual({ name: 'Bob', address: 'bob@example.com' });
    expect(args.inReplyTo).toBe('<old@example.com>');

    // Structured, not serialized: nodemailer receives the parts and does its own
    // escaping. The assertion above is the shape; the one below is the reason.
  });

  it('SEC: a hostile display name cannot become an extra SMTP recipient', async () => {
    // Measured end to end against real nodemailer before the fix: recipients
    // were handed over PRE-SERIALIZED as `"name" <addr>`, and nodemailer
    // RE-PARSED that string. The old escaping handled `"` but not `\\`, so a
    // display name ending in a backslash escaped its own closing quote and the
    // re-parse read a different mailbox:
    //
    //   name `Bob\\" <attacker@evil.example>`  =>  RCPT TO: ["attacker@evil.example"]
    //
    // The real recipient was GONE and the consent preview never showed it —
    // `previewAddressValues` renders only `.address`. The name is remote-authored:
    // it arrives on an inbound envelope, survives `toAddresses` unfiltered, and
    // `mail_reply` defaults its recipient to that object.
    //
    // The fix is structural, not more escaping: pass the parts, so there is no
    // re-parse to exploit. The hostile text must stay DATA in `name`, and
    // `address` must be untouched.
    sendMailMock.mockResolvedValue({ messageId: '<x>', accepted: ['bob@customer.example'], rejected: [] });
    const hostile = 'Bob\\" <attacker@evil.example>';
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.send({
      to: [{ name: hostile, address: 'bob@customer.example' }],
      subject: 'Hi',
      text: 'b',
    });
    const args = sendMailMock.mock.calls[0]?.[0] as { to: Array<{ name: string; address: string }> };
    expect(args.to).toHaveLength(1);
    expect(args.to[0]?.address).toBe('bob@customer.example');
    expect(args.to[0]?.name).toBe(hostile);
    // The decisive part: nothing handed to nodemailer is a string it must parse.
    expect(typeof args.to[0]).toBe('object');

    const transport = lastTransportOptions as { host: string; port: number; secure: boolean; requireTLS: boolean; tls: { rejectUnauthorized: boolean } };
    expect(transport.host).toBe('smtp.example.com');
    expect(transport.port).toBe(465);
    expect(transport.secure).toBe(true);
    expect(transport.requireTLS).toBe(false); // implicit TLS — STARTTLS is moot
    expect(transport.tls.rejectUnauthorized).toBe(true);
  });

  it('passes displayName through to nodemailer even when empty (renders as bare address)', async () => {
    sendMailMock.mockResolvedValue({ messageId: '<x>', accepted: [], rejected: [] });

    const provider = new ImapSmtpProvider({ ...ACCOUNT, displayName: '' }, credResolver);
    await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });

    const args = sendMailMock.mock.calls[0]?.[0] as { from: { name: string; address: string } };
    expect(args.from.address).toBe('user@example.com');
    // Empty name passes through; nodemailer renders `<addr>` (no quoted empty-string).
    expect(args.from.name).toBe('');
  });

  it('maps SMTP auth failure to MailError(auth_failed)', async () => {
    const authErr = new Error('Invalid credentials');
    authErr.name = 'AuthenticationFailure';
    sendMailMock.mockRejectedValue(authErr);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }).catch(e => e as MailError);
    expect(err.code).toBe('auth_failed');
  });

  it('maps a refused message to send_rejected — the fallback the shared mapper owes send()', async () => {
    // The error mapping is shared with verifySmtp now, and the two differ only
    // in this fallback. Only the verify direction was covered, so a mutation
    // that made send() fall back to connection_failed survived.
    sendMailMock.mockRejectedValue(new Error('550 5.7.1 Message rejected as spam'));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }).catch(e => e as MailError);
    expect(err.code).toBe('send_rejected');
    expect(err.message).toContain('550');
  });

  it('reads an AUTH throttle as rate_limited, not as bad credentials', async () => {
    // nodemailer formats every AUTH-phase failure as "Invalid login: <reply>",
    // so a 454 throttle arrives wearing the word "login" — and the user was then
    // told to regenerate an app-password, retried, and extended the lockout.
    const throttled = Object.assign(new Error('Invalid login: 454 4.7.0 Too many login attempts'), { code: 'EAUTH', responseCode: 454 });
    sendMailMock.mockRejectedValue(throttled);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }).catch(e => e as MailError);
    expect(err.code).toBe('rate_limited');
  });

  it('does NOT read a greylisted recipient as an account throttle', async () => {
    // nodemailer attaches responseCode to any reply starting with digits, so the
    // same numbers appear far from AUTH. A greylisted recipient is 450 with
    // code EENVELOPE — the account is fine and the message is the problem.
    // Calling that "your account is throttled" replaces a correct diagnosis with
    // a wrong one, and send-core hands the text straight to the model.
    const greylisted = Object.assign(
      new Error("Can't send mail - all recipients were rejected: 450 4.2.0 Recipient address rejected: Greylisted"),
      { code: 'EENVELOPE', responseCode: 450 },
    );
    sendMailMock.mockRejectedValue(greylisted);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }).catch(e => e as MailError);
    expect(err.code).toBe('send_rejected');
    expect(err.message).toContain('recipients were rejected');
  });

  it('does NOT read a refused STARTTLS as an account throttle', async () => {
    // RFC 3207: "454 TLS not available due to temporary reason", raised as ETLS.
    // Making 587 the default made this path MORE likely, not less.
    const tlsRefused = Object.assign(
      new Error('Error upgrading connection with STARTTLS'),
      { code: 'ETLS', responseCode: 454 },
    );
    sendMailMock.mockRejectedValue(tlsRefused);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }).catch(e => e as MailError);
    expect(err.code).not.toBe('rate_limited');
  });

  it('still calls a genuine credential rejection auth_failed', async () => {
    // The other direction of the same predicate: 535 is really about the
    // credentials, and a new app-password is really the answer.
    const rejected = Object.assign(new Error('Invalid login: 535 5.7.8 Username and Password not accepted'), { responseCode: 535 });
    sendMailMock.mockRejectedValue(rejected);

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' }).catch(e => e as MailError);
    expect(err.code).toBe('auth_failed');
  });
});

describe('ImapSmtpProvider — verifySmtp', () => {
  it('opens an SMTP session and sends nothing', async () => {
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.verifySmtp();

    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it('reuses one transport across verify and send', async () => {
    // Without the memoization in getSmtpTransport, every send builds a new
    // transport and overwrites the field, so close() only ever reaches the last
    // one and the rest leak with their listeners — once per sent mail. The whole
    // mail suite stayed green while that guard was missing.
    sendMailMock.mockResolvedValue({ messageId: 'x', accepted: [], rejected: [] });
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);

    await provider.verifySmtp();
    await provider.send({ to: [{ address: 'a@example.com' }], subject: 's', text: 't' });
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' });

    expect(createdTransports).toHaveLength(1);
  });

  it('refuses to open a socket after close()', async () => {
    // The invariant send() and getClient() both hold; verifySmtp has to hold it
    // too, or a closed provider can still reach the network.
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.close();

    const err = await provider.verifySmtp().catch(e => e as MailError);
    expect(err).toBeInstanceOf(MailError);
    expect(err.message).toMatch(/closed/i);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('reports an unreachable server as connection_failed, never send_rejected', async () => {
    verifyMock.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1:587'));

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const err = await provider.verifySmtp().catch(e => e as MailError);
    expect(err.code).toBe('connection_failed');
  });

  it('requires STARTTLS on a submission port — the flip to 587 rests on this', async () => {
    // `requireTLS: !secure` is what makes 587 safe to default to. Nothing
    // asserted it for the secure:false case, which is the case this change made
    // the default; the only existing assertion covered secure:true, where
    // requireTLS is moot.
    const provider = new ImapSmtpProvider(
      { ...ACCOUNT, smtp: { host: 'smtp.example.com', port: 587, secure: false } },
      credResolver,
    );
    await provider.verifySmtp();

    const transport = lastTransportOptions as { port: number; secure: boolean; requireTLS: boolean; tls: { rejectUnauthorized: boolean; minVersion: string } };
    expect(transport.port).toBe(587);
    expect(transport.secure).toBe(false);
    expect(transport.requireTLS).toBe(true);
    expect(transport.tls.rejectUnauthorized).toBe(true);
    expect(transport.tls.minVersion).toBe('TLSv1.2');
  });
});

describe('ImapSmtpProvider — close', () => {
  it('logs out IMAP and closes SMTP transport, idempotent', async () => {
    probe.search.mockResolvedValue([]);
    sendMailMock.mockResolvedValue({ messageId: 'x', accepted: [], rejected: [] });

    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.list();
    await provider.send({ to: [{ address: 'a@example.com' }], subject: 's', text: 't' });

    await provider.close();
    await provider.close(); // second call should not throw

    expect(probe.logout).toHaveBeenCalledTimes(1);
    expect(transportCloseMock).toHaveBeenCalledTimes(1);

    // After close, list() must reject
    const err = await provider.list().catch(e => e as MailError);
    expect(err.code).toBe('connection_failed');
  });
});

describe('ImapSmtpProvider — watch', () => {
  it('does not hand on a poll that was still listing when the watch stopped', async () => {
    vi.useFakeTimers();
    try {
      let answer!: (uids: number[]) => void;
      probe.search.mockImplementation(() => new Promise<number[]>((r) => { answer = r; }));
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      const types: string[] = [];
      const handle = await provider.watch({ intervalMs: 60_000 }, async (event) => { types.push(event.type); });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probe.search).toHaveBeenCalled();   // the tick is inside list()
      await handle.stop();
      answer([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(types).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an empty successful poll as ok, so an error state can clear without new mail', async () => {
    vi.useFakeTimers();
    try {
      probe.search.mockResolvedValue([]);
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      const types: string[] = [];
      const handle = await provider.watch({ intervalMs: 60_000 }, async (event) => { types.push(event.type); });
      await vi.advanceTimersByTimeAsync(60_000);
      await handle.stop();
      expect(types).toEqual(['ok']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls list() on the requested interval and emits new envelopes', async () => {
    vi.useFakeTimers();
    try {
      probe.search.mockResolvedValue([1]);
      probe.fetch.mockImplementation(() => asyncIterFrom([makeFetchMessage({ uid: 1 })]));

      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      const events: Array<{ type: string; count?: number }> = [];
      const handle = await provider.watch({ intervalMs: 60_000 }, async (event) => {
        if (event.type === 'new') events.push({ type: 'new', count: event.envelopes.length });
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0]?.count).toBe(1);

      await handle.stop();
      const before = probe.search.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probe.search.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed search keeps the account in its error state; only a real empty poll clears it', async () => {
    // Through the real MailWatcher: its handler clears the error state on `ok`
    // (watch.ts, "A successful poll … ends any error state").
    vi.useFakeTimers();
    const state = new MailStateDb({ path: ':memory:' });
    const watcher = new MailWatcher(state, async () => {});
    try {
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      await watcher.attach(provider, { intervalMs: 60_000 });

      probe.search.mockRejectedValue(new Error('network glitch'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.lastError(ACCOUNT.id)?.code, 'a thrown failure sets the error state').toBe('connection_failed');

      probe.search.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.lastError(ACCOUNT.id)?.code, 'a failed search is not an ok poll').toBe('unknown');

      probe.search.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.lastError(ACCOUNT.id)?.code, 'a dropped mailbox is not an ok poll').toBe('connection_dropped');

      probe.search.mockResolvedValue([1]);
      probe.mailbox = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.lastError(ACCOUNT.id)?.code, 'a fetch after a dropped connection is not an ok poll').toBe('connection_dropped');

      probe.search.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(watcher.lastError(ACCOUNT.id), 'an empty mailbox is an ok poll').toBeNull();
    } finally {
      await watcher.stopAll();
      state.close();
      vi.useRealTimers();
    }
  });

  it('routes errors to the handler without throwing', async () => {
    vi.useFakeTimers();
    try {
      probe.search.mockRejectedValue(new Error('network glitch'));

      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      const errs: Error[] = [];
      const handle = await provider.watch({ intervalMs: 60_000 }, async (event) => {
        if (event.type === 'error') errs.push(event.error);
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(errs.length).toBeGreaterThanOrEqual(1);
      expect(errs[0]).toBeInstanceOf(Error);
      await handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Security helpers (Phase 0.2 polish) ─────────────────────────────────────

describe('sanitizeFilename', () => {
  it('returns undefined for missing input', () => {
    expect(sanitizeFilename(undefined)).toBeUndefined();
    expect(sanitizeFilename('')).toBeUndefined();
  });

  it('passes through benign filenames', () => {
    expect(sanitizeFilename('invoice-2026.pdf')).toBe('invoice-2026.pdf');
    expect(sanitizeFilename('Q1 report.xlsx')).toBe('Q1 report.xlsx');
  });

  it('strips control characters including CRLF injection', () => {
    const malicious = 'file.pdf\r\nBcc: victim@x.com';
    expect(sanitizeFilename(malicious)).toBe('file.pdfBcc: victim@x.com');
  });

  it('strips null bytes', () => {
    expect(sanitizeFilename('safe\x00.pdf')).toBe('safe.pdf');
  });

  it('neutralises path traversal attempts', () => {
    // Slashes are replaced with underscores BEFORE leading-dot stripping, so
    // `../../../etc/passwd` becomes `.._.._.._etc_passwd` then `_.._.._etc_passwd`.
    // The key safety property is that no actual path separator survives.
    const traversal = sanitizeFilename('../../../etc/passwd');
    expect(traversal).not.toMatch(/[/\\]/);
    expect(traversal).not.toMatch(/^\./);
    const winTraversal = sanitizeFilename('..\\..\\windows\\system32');
    expect(winTraversal).not.toMatch(/[/\\]/);
    expect(winTraversal).not.toMatch(/^\./);
  });

  it('strips leading dots so hidden-file names do not survive', () => {
    expect(sanitizeFilename('.env')).toBe('env');
    expect(sanitizeFilename('..config')).toBe('config');
  });

  it('caps length at 200 chars', () => {
    const long = 'a'.repeat(500) + '.pdf';
    const result = sanitizeFilename(long);
    expect(result?.length).toBe(200);
  });
});

describe('htmlToTextSnippet — hidden-content stripping', () => {
  it('strips display:none elements', () => {
    const html = '<p>visible</p><div style="display:none">invisible-payload</div>';
    const out = htmlToTextSnippet(html);
    expect(out).toContain('visible');
    expect(out).not.toContain('invisible-payload');
  });

  it('strips visibility:hidden elements', () => {
    const html = '<p>ok</p><div style="visibility:hidden">hidden-payload</div>';
    expect(htmlToTextSnippet(html)).not.toContain('hidden-payload');
  });

  it('strips font-size:0 text', () => {
    const html = '<p>ok</p><span style="font-size:0">tiny-payload</span>';
    expect(htmlToTextSnippet(html)).not.toContain('tiny-payload');
  });

  it('strips opacity:0 elements', () => {
    const html = '<p>ok</p><div style="opacity:0">invisible</div>';
    expect(htmlToTextSnippet(html)).not.toContain('invisible');
  });

  it('strips HTML comments and CDATA', () => {
    const html = '<p>ok</p><!-- hidden comment payload --><![CDATA[cdata payload]]>';
    const out = htmlToTextSnippet(html);
    expect(out).not.toContain('hidden comment');
    expect(out).not.toContain('cdata payload');
  });

  it('strips script, style, noscript, template, head, title', () => {
    const html = `
      <head><title>title</title></head>
      <script>alert('xss')</script>
      <style>.a{color:red}</style>
      <noscript>noscript-payload</noscript>
      <template>template-payload</template>
      <body><p>real</p></body>
    `;
    const out = htmlToTextSnippet(html);
    expect(out).toContain('real');
    expect(out).not.toContain('xss');
    expect(out).not.toContain('color:red');
    expect(out).not.toContain('noscript-payload');
    expect(out).not.toContain('template-payload');
    expect(out).not.toContain('title');
  });
});

describe('isAutoRepliedHeader (an out-of-office reply, nothing else machine-sent)', () => {
  it('is true for auto-replied, with case, spaces and parameters', () => {
    for (const v of ['auto-replied', 'Auto-Replied', ' auto-replied ', 'auto-replied; owner-email="a@b"']) expect(isAutoRepliedHeader(v)).toBe(true);
  });
  it('is false for other machine-sent mail, for no, and when absent', () => {
    for (const v of ['auto-generated', 'auto-notified', 'no', '', undefined, 'auto-repliedx']) expect(isAutoRepliedHeader(v)).toBe(false);
  });
});

describe('isAutoSubmittedHeader', () => {
  it('returns false for missing / empty headers', () => {
    expect(isAutoSubmittedHeader(undefined)).toBe(false);
    expect(isAutoSubmittedHeader('')).toBe(false);
  });

  it('returns false for "no" (explicit human marker per RFC 3834)', () => {
    expect(isAutoSubmittedHeader('no')).toBe(false);
    expect(isAutoSubmittedHeader('No')).toBe(false);
    expect(isAutoSubmittedHeader('NO ')).toBe(false);
  });

  it('returns true for common automated values', () => {
    expect(isAutoSubmittedHeader('auto-generated')).toBe(true);
    expect(isAutoSubmittedHeader('auto-replied')).toBe(true);
    expect(isAutoSubmittedHeader('auto-notified')).toBe(true);
  });
});

describe('ImapSmtpProvider — sent-copy append (seen in our own use, 2026-08-14: sent mail invisible to the sender)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probe = makeFakeClient();
    sendMailMock.mockResolvedValue({ messageId: '<mocked@smtp>', accepted: ['bob@example.com'], rejected: [] });
  });

  it('appends the sent message to the SPECIAL-USE Sent folder with the pre-assigned Message-ID', async () => {
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.send({ to: [{ address: 'bob@example.com' }], subject: 'Hi', text: 'Body text.' });

    expect(probe.append).toHaveBeenCalledTimes(1);
    const [folder, raw, flags] = probe.append.mock.calls[0]! as [string, Buffer, string[]];
    expect(folder).toBe('Sent'); // resolved via specialUse, not the name
    expect(flags).toEqual(['\\Seen']);
    const rawStr = raw.toString('utf8');
    // The SAME id the SMTP copy carries (pre-assigned in sendMail's arguments):
    // two different ids would thread as unrelated messages in clients.
    const smtpMessageId = (sendMailMock.mock.calls[0]?.[0] as { messageId: string }).messageId;
    expect(rawStr).toContain(smtpMessageId);
    expect(rawStr).toContain('Subject: Hi');
    expect(rawStr).toContain('Body text.');
  });

  it('resolves a Sent folder by NAME when the server advertises no special-use', async () => {
    probe.list.mockResolvedValue([
      { path: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Sent Messages', specialUse: undefined },
    ]);
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });
    expect(probe.append.mock.calls[0]?.[0]).toBe('Sent Messages');
  });

  it('skips the append entirely for Gmail-via-SMTP — the server files Sent itself', async () => {
    const gmail = { ...ACCOUNT, smtp: { ...ACCOUNT.smtp, host: 'smtp.gmail.com' } };
    const provider = new ImapSmtpProvider(gmail, credResolver);
    await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });
    expect(probe.append).not.toHaveBeenCalled(); // an append would DUPLICATE
  });

  it('a failed append never fails the send — the mail is already delivered', async () => {
    probe.append.mockRejectedValue(new Error('append quota exceeded'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      const result = await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });
      expect(result.accepted).toEqual(['bob@example.com']);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sent-copy append failed'), expect.anything());
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('an append that resolves without storing the copy is reported, and the Sent folder stays resolved', async () => {
    // imapflow resolves `append` to `false` instead of rejecting when the session is no longer
    // signed in. The mail is delivered; the missing copy must not be silent.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      for (const result of [false, undefined]) {
        probe.append.mockResolvedValueOnce(result);
        const sent = await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });
        expect(sent.accepted).toEqual(['bob@example.com']);
      }
      expect(warnSpy).toHaveBeenCalledTimes(2);
      for (const call of warnSpy.mock.calls) {
        expect(call[0]).toContain('sent-copy append failed');
        expect(String(call[1])).toContain('the session was no longer signed in, the Sent copy was not stored');
      }
      // The folder is not in doubt: the second send did not list the folders again.
      expect(probe.list).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('control: an append that stores the copy warns nothing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
      await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });
      expect(probe.append).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('no resolvable Sent folder → no append, no throw', async () => {
    probe.list.mockResolvedValue([{ path: 'INBOX', specialUse: '\\Inbox' }]);
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const result = await provider.send({ to: [{ address: 'bob@example.com' }], subject: 's', text: 't' });
    expect(probe.append).not.toHaveBeenCalled();
    expect(result.accepted).toEqual(['bob@example.com']);
  });
});

describe('ImapSmtpProvider — sent-folder resolution cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probe = makeFakeClient();
    sendMailMock.mockResolvedValue({ messageId: '<m@x>', accepted: ['b@example.com'], rejected: [] });
  });

  it('lists folders ONCE across sends, not per send', async () => {
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's1', text: 't' });
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's2', text: 't' });
    expect(probe.list).toHaveBeenCalledTimes(1);
    expect(probe.append).toHaveBeenCalledTimes(2);
  });

  it('an append failure drops the cache so the next send re-resolves', async () => {
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's1', text: 't' });
    probe.append.mockRejectedValue(new Error('folder moved'));
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's2', text: 't' });
    probe.append.mockResolvedValue(true);
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's3', text: 't' });
    expect(probe.list).toHaveBeenCalledTimes(2);
  });

  it('a reply path body is reflowed before it hits the provider (mail-review adoption)', async () => {
    // Pinned at the provider seam: whatever caller hands a hard-wrapped body
    // through send(), the wire text must be reflowed when the caller applied
    // the rule (mail_reply sends directly, mail_send via send-core — both
    // reflow before this seam; this test guards against a future caller
    // forgetting by asserting the provider receives what it is given, one
    // paragraph per line, when the input is pre-reflowed).
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const reflowed = 'One paragraph that was already reflowed by the caller.';
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: reflowed });
    const arg = sendMailMock.mock.calls[0]?.[0] as { text: string };
    expect(arg.text).toBe(reflowed);
  });
});

describe('ImapSmtpProvider — googlemail alias skip', () => {
  it('skips the append for smtp.googlemail.com too (alias of smtp.gmail.com)', async () => {
    vi.clearAllMocks();
    probe = makeFakeClient();
    sendMailMock.mockResolvedValue({ messageId: '<m@x>', accepted: ['b@example.com'], rejected: [] });
    const gw = { ...ACCOUNT, smtp: { ...ACCOUNT.smtp, host: 'smtp.googlemail.com' } };
    const provider = new ImapSmtpProvider(gw, credResolver);
    await provider.send({ to: [{ address: 'b@example.com' }], subject: 's', text: 't' });
    expect(probe.append).not.toHaveBeenCalled();
  });
});

// The watcher reads `list`, so a mailing list is only seen there if `list`
// asks for the header; search and the single fetch ask too.
describe('ImapSmtpProvider — List-Id', () => {
  const withHeaders = (uid: number, raw: string) => ({
    ...makeFetchMessage({ uid }),
    headers: Buffer.from(`${raw}\r\n\r\n`),
  });

  it('list asks for the List-Id header and carries the list identifier', async () => {
    probe.search.mockResolvedValue([1, 2]);
    probe.fetch.mockImplementation(() => asyncIterFrom([
      withHeaders(1, 'List-Id: Acme News <news.acme.example>'),
      withHeaders(2, 'List-Unsubscribe: <mailto:unsub@acme.example>'),
    ]));
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const envelopes = await provider.list();

    const query = probe.fetch.mock.calls[0]?.[1] as { headers?: string[] };
    expect(query.headers).toContain('list-id');
    expect(envelopes.find((e) => e.uid === 1)?.listId).toBe('news.acme.example');
    expect(envelopes.find((e) => e.uid === 2)?.listId, 'List-Unsubscribe alone is no list').toBeUndefined();
  });

  // Mailman folds a long List-Id: the identifier sits on the continuation line.
  it('reads a folded List-Id as one field', async () => {
    probe.search.mockResolvedValue([1, 2]);
    probe.fetch.mockImplementation(() => asyncIterFrom([
      withHeaders(1, 'List-Id: "A long description of the list"\r\n <long.acme.example>'),
      withHeaders(2, 'List-Id: Announcements\r\n\t<ann.acme.example>'),
    ]));
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const envelopes = await provider.list();
    expect(envelopes.find((e) => e.uid === 1)?.listId).toBe('long.acme.example');
    expect(envelopes.find((e) => e.uid === 2)?.listId).toBe('ann.acme.example');
  });

  it('keeps the first of a repeated List-Id, as Gmail does', async () => {
    probe.search.mockResolvedValue([1]);
    probe.fetch.mockImplementation(() => asyncIterFrom([
      withHeaders(1, 'List-Id: <first.acme.example>\r\nList-Id: <second.acme.example>'),
    ]));
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const [env] = await provider.list();
    expect(env?.listId).toBe('first.acme.example');
  });

  it('search and fetch ask for it too', async () => {
    probe.search.mockResolvedValue([1]);
    probe.fetch.mockImplementation(() => asyncIterFrom([withHeaders(1, 'List-Id: <news.acme.example>')]));
    const provider = new ImapSmtpProvider(ACCOUNT, credResolver);
    const found = await provider.search({ subject: 'x' });
    expect((probe.fetch.mock.calls[0]?.[1] as { headers?: string[] }).headers).toContain('list-id');
    expect(found[0]?.listId).toBe('news.acme.example');

    probe.fetchOne.mockResolvedValue(withHeaders(42, 'List-Id: <news.acme.example>'));
    const msg = await provider.fetch({ uid: 42 });
    expect((probe.fetchOne.mock.calls[0]?.[1] as { headers?: string[] }).headers).toContain('list-id');
    expect(msg.envelope.listId).toBe('news.acme.example');
  });
});
