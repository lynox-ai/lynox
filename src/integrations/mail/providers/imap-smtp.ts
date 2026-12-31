// === IMAP/SMTP base provider ===
//
// Wraps imapflow (read) + nodemailer (send) behind the MailProvider interface.
// All preset providers (gmail, icloud, fastmail, yahoo, outlook, custom) build
// on top of this — they only differ in the host/port/TLS configuration.

import { randomUUID } from 'node:crypto';
import { ImapFlow, type FetchMessageObject, type MailboxLockObject, type MessageStructureObject, type SearchObject } from 'imapflow';
import nodemailer, { type Transporter } from 'nodemailer';
// The same composer `sendMail` uses to serialize a message; the Sent-append
// path builds its copy with it.
import MailComposer from 'nodemailer/lib/mail-composer/index.js';

import {
  MailError,
  type MailAccountConfig,
  type MailAddress,
  type MailAttachmentMeta,
  type MailAuthType,
  type MailEnvelope,
  type MailFetchOptions,
  type MailFlag,
  type MailListOptions,
  type MailMessage,
  type MailProvider,
  type MailSearchOptions,
  type MailSearchQuery,
  type MailSendInput,
  type MailSendResult,
  type MailWatchEvent,
  type MailWatchHandle,
  type MailWatchHandler,
  type MailWatchOptions,
  listIdFromHeader,
} from '../provider.js';
import { currentCallSignal } from '../../../core/call-connection.js';
import { processErrorText } from '../../../core/error-egress.js';
import { AUTOMATIC_MAIL_HEADERS, automaticMail } from '../automatic-mail.js';
import { parseReferenceIds } from '../thread-key.js';

// ── Credentials ────────────────────────────────────────────────────────────
//
// Phase 0: app-password only. Phase 1b will add { accessToken } for ms-oauth.
export interface MailCredentials {
  user: string;
  pass: string;
}

/** Async resolver so the provider never holds the password long-term. */
export type CredentialsResolver = () => Promise<MailCredentials> | MailCredentials;

/**
 * Provider construction options.
 *
 * `insecureTls` disables certificate validation on both IMAP and SMTP. Set it
 * directly only in integration tests (against self-signed GreenMail). All
 * preset factories leave it unset in production — the operator instead opts in
 * fleet-wide via `LYNOX_MAIL_INSECURE_TLS=1` (see `insecureTlsFromEnv`), the
 * supported path for a self-hosted internal mail server presenting a
 * self-signed certificate. An explicit option still wins over the env.
 */
export interface ImapSmtpProviderOptions {
  insecureTls?: boolean;
}

/**
 * Explicit, operator-level opt-in to accept self-signed / untrusted IMAP+SMTP
 * certificates: `LYNOX_MAIL_INSECURE_TLS=1|true`. Default OFF — certificate
 * validation stays on unless the operator deliberately disables it. Read
 * per-construction (not cached at module load) so the flag takes effect on the
 * next provider build without a process restart. A `insecureTls` construction
 * option overrides this, so the env only fills the unset production default and
 * never weakens a caller that explicitly demanded validation.
 */
function insecureTlsFromEnv(): boolean {
  const v = process.env['LYNOX_MAIL_INSECURE_TLS'];
  return v === '1' || v === 'true';
}

// ── Tuning constants (PRD: production security requirements) ───────────────

const CONNECT_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 60_000;
/** Hard ceiling for the best-effort Sent-copy APPEND — below the SMTP socket
 *  timeout on purpose: the copy is optional and must never hold a delivered
 *  send hostage to IMAP reconnect backoff. */
const SENT_APPEND_TIMEOUT_MS = 5_000;
const RECONNECT_BACKOFF_INITIAL_MS = 1_000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;
const RECONNECT_MAX_ATTEMPTS = 5;
const SNIPPET_BYTES = 1_024;
const SNIPPET_CHARS = 500;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 50;
const DEFAULT_WATCH_INTERVAL_MS = 120_000; // 2 minutes per PRD
const DEFAULT_WATCH_MAX_PER_TICK = 50;
/** Upper bound on any downloaded body part. Silently trimmed beyond this. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** Upper bound on attachment filename length after sanitization. */
const MAX_FILENAME_LENGTH = 200;

// ── Helpers ────────────────────────────────────────────────────────────────

function toAddresses(input: ReadonlyArray<{ name?: string | undefined; address?: string | undefined }> | undefined): MailAddress[] {
  if (!input) return [];
  const out: MailAddress[] = [];
  for (const a of input) {
    if (!a.address) continue;
    out.push(a.name ? { name: a.name, address: a.address } : { address: a.address });
  }
  return out;
}

function toFlags(set: ReadonlySet<string> | undefined): ReadonlyArray<MailFlag> {
  if (!set) return [];
  return [...set] as ReadonlyArray<MailFlag>;
}

/** Find the first text/plain part in a parsed BODYSTRUCTURE tree. */
function findTextPart(node: MessageStructureObject | undefined, mime: 'text/plain' | 'text/html'): MessageStructureObject | undefined {
  if (!node) return undefined;
  if (node.type === mime) return node;
  if (node.childNodes) {
    for (const child of node.childNodes) {
      const found = findTextPart(child, mime);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Sanitize an attachment filename.
 *
 * Adversarial filenames can carry path traversal (`../../etc/passwd`), CRLF
 * injection (`\r\nBcc: victim@x.com`), control characters, null bytes, and
 * excessive length. We strip all of these defensively before the filename
 * reaches the UI or the LLM context.
 */
export function sanitizeFilename(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw);
  if (s.length === 0) return undefined;
  const cleaned = s
    .replace(/[\x00-\x1f\x7f]/g, '')    // control chars incl. CR/LF/NUL
    .replace(/[/\\]/g, '_')              // path separators
    .replace(/^\.+/, '')                 // leading dots (foo. → hidden, ../ → ..)
    .replace(/\s+/g, ' ')                // collapse whitespace
    .trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > MAX_FILENAME_LENGTH ? cleaned.slice(0, MAX_FILENAME_LENGTH) : cleaned;
}

/** Walk BODYSTRUCTURE collecting attachment-like (non-inline-text) parts. */
function collectAttachmentMetas(node: MessageStructureObject | undefined): MailAttachmentMeta[] {
  const out: MailAttachmentMeta[] = [];
  if (!node) return out;

  const visit = (n: MessageStructureObject): void => {
    const isMultipart = n.type.startsWith('multipart/');
    const disposition = (n.disposition ?? '').toLowerCase();
    const isAttachment =
      !isMultipart &&
      (disposition === 'attachment' ||
        (disposition === 'inline' && !n.type.startsWith('text/')) ||
        (!disposition && !n.type.startsWith('text/') && !n.type.startsWith('multipart/')));

    if (isAttachment && n.part) {
      const params = n.dispositionParameters ?? n.parameters ?? {};
      const filenameRaw = params['filename'] ?? params['name'];
      out.push({
        partId: n.part,
        filename: sanitizeFilename(filenameRaw),
        contentType: n.type,
        sizeBytes: n.size ?? 0,
        contentId: n.id ?? undefined,
        inline: disposition === 'inline',
      });
    }

    if (n.childNodes) {
      for (const child of n.childNodes) visit(child);
    }
  };

  visit(node);
  return out;
}

function countAttachments(node: MessageStructureObject | undefined): number {
  return collectAttachmentMetas(node).length;
}

function hasAttachments(node: MessageStructureObject | undefined): boolean {
  return countAttachments(node) > 0;
}

/**
 * RFC 2045 quoted-printable decoding for body parts. `=20` → space, `=3D`
 * → `=`, soft line breaks (`=\r\n` or `=\n`) join lines, every other `=XX`
 * is a hex byte. Returns the raw decoded bytes; charset interpretation
 * happens afterwards in `decodeBuffer` so unknown-charset bodies are
 * handled uniformly across all transfer encodings.
 */
function decodeQuotedPrintableBytes(input: string): Buffer {
  const cleaned = input
    // Soft line breaks (must come first so we don't try to interpret `=\r` as a hex escape)
    .replace(/=\r?\n/g, '')
    // Hex escapes
    .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  return Buffer.from(cleaned, 'binary');
}

/**
 * Decode a raw body-part Buffer per its Content-Transfer-Encoding into the
 * actual content bytes, BEFORE charset interpretation. IMAP delivers the
 * part exactly as encoded on the wire (base64 / quoted-printable / 7bit /
 * 8bit / binary), so without this step base64/QP bodies leak to the UI as
 * their raw encoded payload. `7bit`/`8bit`/`binary` (and anything unknown)
 * pass through untouched.
 */
function decodeTransferEncoding(buf: Buffer, encoding?: string): Buffer {
  const enc = (encoding ?? '7bit').toLowerCase().trim();
  if (enc === 'base64') {
    // Base64 is ASCII; strip all whitespace (CRLF folding) before decoding.
    return Buffer.from(buf.toString('ascii').replace(/\s/g, ''), 'base64');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableBytes(buf.toString('latin1'));
  }
  // 7bit / 8bit / binary / unknown — already the literal content bytes.
  return buf;
}

/** Decode a body-part Buffer using a permissive charset hint. */
function decodeBuffer(buf: Buffer, charset?: string): string {
  const cs = (charset ?? 'utf-8').toLowerCase();
  // Node Buffer supports utf-8, latin1, ascii, utf16le, etc. Map common aliases.
  const mapped =
    cs === 'utf-8' || cs === 'utf8' ? 'utf-8' :
    cs === 'iso-8859-1' || cs === 'latin1' ? 'latin1' :
    cs === 'us-ascii' || cs === 'ascii' ? 'ascii' :
    'utf-8';
  try {
    return buf.toString(mapped as BufferEncoding);
  } catch {
    return buf.toString('utf-8');
  }
}

/** Truncate to N characters at a word boundary, preserve no trailing whitespace. */
function snippet(text: string, max: number): string {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  const cut = cleaned.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/**
 * HTML → text for snippets and plain fallback extraction.
 *
 * Importantly this strips content-bearing elements that an adversary could
 * use to show the user one thing and the agent a different thing:
 *   • script, style, noscript, template, head, title
 *   • elements with display:none, visibility:hidden, font-size:0, opacity:0
 *   • HTML comments and CDATA (can hide injection payloads)
 *
 * The goal is defense against phishing mails that smuggle adversarial
 * content into the LLM context via hidden text.
 */
export function htmlToTextSnippet(html: string): string {
  return html
    // Remove hidden-style elements first — by far the biggest risk
    .replace(/<[^>]*\bstyle\s*=\s*"[^"]*display\s*:\s*none[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*'[^']*display\s*:\s*none[^']*'[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*"[^"]*visibility\s*:\s*hidden[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*'[^']*visibility\s*:\s*hidden[^']*'[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*"[^"]*font-size\s*:\s*0[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*'[^']*font-size\s*:\s*0[^']*'[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*"[^"]*opacity\s*:\s*0[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<[^>]*\bstyle\s*=\s*'[^']*opacity\s*:\s*0[^']*'[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    // Content-bearing but non-visible elements
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<template[\s\S]*?<\/template>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<title[\s\S]*?<\/title>/gi, '')
    // Comments and CDATA — never visible but can carry payloads
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    // Block-element breaks before stripping remaining tags
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    // Strip any remaining tags
    .replace(/<[^>]+>/g, '')
    // Common entities
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n');
}

export { isAutoSubmittedHeader, isAutoRepliedHeader } from '../automatic-mail.js';

/** The headers fetched with every envelope: the automatic-mail marks, lower-cased for imapflow. */
const AUTOMATIC_MAIL_FETCH_HEADERS = AUTOMATIC_MAIL_HEADERS.map((h) => h.toLowerCase());
// What the watcher's list reads: the automatic-mail headers, and References, which tells the inbox
// the thread of a reply when the server gives no thread id.
const LIST_FETCH_HEADERS = ['references', ...AUTOMATIC_MAIL_FETCH_HEADERS];

function isAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AuthenticationFailure') return true;
  // imapflow sets authenticationFailed on the error object
  if ('authenticationFailed' in err && (err as unknown as Record<string, unknown>).authenticationFailed) return true;
  // imapflow responseStatus / responseText carry the IMAP response code
  const resp = String((err as unknown as Record<string, unknown>).responseText ?? '').toLowerCase();
  if (resp.includes('authenticationfailed') || resp.includes('authenticate')) return true;
  const msg = err.message.toLowerCase();
  return msg.includes('authentication') || msg.includes('invalid credentials') || msg.includes('login failed') || msg.includes('login');
}

/**
 * The server offers no STARTTLS while the account requires it (`doSTARTTLS`, set
 * whenever implicit TLS is off). imapflow marks that error with `tlsFailed`. It is
 * permanent for the account, so it is not retried, and it gets its own code: a
 * generic connection failure would hide that the refusal was deliberate.
 */
function isStarttlsUnavailable(err: unknown): boolean {
  return err instanceof Error
    && (err as unknown as Record<string, unknown>)['tlsFailed'] === true
    && /starttls/i.test(err.message);
}

function wrapImapError(err: unknown, fallback: string): MailError {
  if (err instanceof MailError) return err;
  if (isStarttlsUnavailable(err)) {
    return new MailError('starttls_unavailable', `${fallback}: the server does not offer STARTTLS`, { cause: err });
  }
  if (isAuthError(err)) return new MailError('auth_failed', 'IMAP authentication failed', { cause: err });
  if (err instanceof Error && err.message.toLowerCase().includes('timeout')) {
    return new MailError('timeout', `${fallback}: timeout`, { cause: err });
  }
  if (err instanceof Error && err.message.toLowerCase().includes('certificate')) {
    return new MailError('tls_failed', `${fallback}: TLS verification failed`, { cause: err });
  }
  return new MailError('connection_failed', `${fallback}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/**
 * The UIDs of an imapflow `search`, or a `MailError` when the search failed.
 *
 * A failed SEARCH command does not reject: `search` resolves to `false` when the server
 * answers NO or BAD (a BADCHARSET for a non-ASCII text search among them) or the connection
 * closes or times out while the command runs, and to `undefined` when no mailbox is selected
 * any more (the connection dropped between the lock and the search). What does reject — a
 * socket that is already gone, a query imapflow cannot compile — reaches `wrapImapError`
 * through the caller's catch. An empty mailbox resolves to `[]`, and only that means "no
 * mail". Reading `false` and `undefined` as empty told the model there was no mail, and
 * turned a failed poll into an `ok` that cleared the account's error state.
 *
 * `undefined`, or any answer once the session has left the mailbox, is `connection_dropped`.
 * Otherwise `false` stays `unknown`, not `connection_failed`: it also covers a server that
 * refused the search, and the owner's text for `connection_failed` says the server could not be
 * reached. The message says which of the two it was.
 */
function searchUidsOrThrow(result: number[] | false | undefined, folder: string, client: ImapFlow): number[] {
  if (Array.isArray(result)) return result;
  if (result === undefined) {
    throw new MailError('connection_dropped', `IMAP search ${folder}: the connection dropped before the search ran.${DROPPED_NEXT_STEP}`);
  }
  // A server BYE leaves `mailbox` set; imapflow's SEARCH then answers `false` without sending
  // anything, so `false` with the session out of the mailbox is a drop too. `false` cannot tell
  // before from during: a BYE while SEARCH ran ends in the same place.
  if (mailboxLost(client)) {
    throw new MailError('connection_dropped', `IMAP search ${folder}: the connection dropped before or while the search ran.${DROPPED_NEXT_STEP}`);
  }
  throw new MailError('unknown', `IMAP search ${folder}: the search failed (the server refused it, or the connection dropped while it ran)`);
}

/**
 * The same failure one step later. imapflow's `fetch` generator ends without yielding and
 * without throwing when no mailbox is selected any more, so a connection that drops between
 * the search and the fetch read as "no mail" too. Asked for UIDs, got none, and the client
 * has no mailbox (`mailbox` is `false`, never `undefined`, in imapflow): that is the drop.
 * Both callers return before the fetch when the search found nothing, so it only runs
 * after a search that asked for at least one message.
 * Messages expunged between the search and the fetch leave the mailbox selected, so an empty
 * answer there stays empty.
 */
function assertFetchRan(client: ImapFlow, fetched: number, folder: string): void {
  if (fetched === 0 && mailboxLost(client)) {
    throw new MailError('connection_dropped', `IMAP fetch ${folder}: the connection dropped before the messages were fetched.${DROPPED_NEXT_STEP}`);
  }
}

/** What the model reads after a drop: nothing was read, and a second call can succeed. */
const DROPPED_NEXT_STEP = ' Nothing was read. Try again in a moment.';

/**
 * Whether the session has left the mailbox a read was started in. imapflow clears `mailbox` on
 * close, but a server BYE only moves `state` to LOGOUT and leaves `mailbox` set until the socket
 * closes. Its FETCH then answers nothing (it runs only in SELECTED), and `fetchOne` reads that
 * as `false`, the same value as a message that is not there. So both are checked.
 */
function mailboxLost(client: ImapFlow): boolean {
  return client.mailbox === false || client.state !== client.states.SELECTED;
}

// ── A stop of the run ──────────────────────────────────────────────────────
//
// imapflow takes no AbortSignal, and its commands run one after the other on the one
// connection. A read stops by leaving: the caller stops waiting, the command it left goes on.
// What that does to the connection is the provider's business (`readCommand`).

/** The error a stopped read leaves with. An `AbortError`, so it is not taken for a mail
 *  failure (`wrapImapError` would call it unreachable); it names no account or address. */
function imapStopped(): Error {
  return new DOMException('the mail read was stopped', 'AbortError');
}

function isImapStopped(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/** `wrapImapError`, except that a stopped read leaves as it is. */
function wrapImapReadError(err: unknown, fallback: string): Error {
  return isImapStopped(err) ? err as Error : wrapImapError(err, fallback);
}

/**
 * What `start` resolves to, unless the current call is stopped first. A call already stopped
 * does not start it. When the stop comes first, `onStop` runs and the returned promise rejects
 * with {@link imapStopped}; `start`'s own outcome comes later and is dropped, a rejection
 * included. Outside a call it is `start()` itself.
 */
function untilStopped<T>(start: () => Promise<T>, onStop?: (pending: Promise<T>) => void): Promise<T> {
  const signal = currentCallSignal();
  if (signal === undefined) return start();
  if (signal.aborted) return Promise.reject(imapStopped());
  const pending = start();
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      onStop?.(pending);
      reject(imapStopped());
    };
    // run-group-starter: removed when the read settles, or fired once; it only rejects this read and lets go of its connection, and reports no spend.
    signal.addEventListener('abort', stop, { once: true });
    pending.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value); },
      (err: unknown) => { signal.removeEventListener('abort', stop); reject(err); },
    );
  });
}

/**
 * SMTP reply codes that mean "not now", not "not you" — but ONLY when they came
 * out of the AUTH phase. nodemailer formats every failure there as
 * `Invalid login: <server reply>`, so a throttle arrives wearing the word
 * "login" and `isAuthError` — which matches on that word — reads it as bad
 * credentials. The user is then told to regenerate an app-password, retries,
 * and extends the very lockout that caused it.
 *
 * 421 service unavailable / closing · 454 temporary authentication failure,
 * which is what Gmail and Yahoo send for "too many login attempts".
 *
 * The phase check is not decoration. nodemailer attaches `responseCode` to any
 * reply that starts with digits, so the same numbers turn up far from AUTH:
 * a greylisted recipient is `450 … Recipient address rejected` (EENVELOPE), and
 * a server refusing STARTTLS answers `454 TLS not available` (ETLS). Reading
 * either as "your account is throttled" would replace a correct diagnosis with
 * a wrong one — and the STARTTLS case got MORE likely with this change, which
 * makes 587 the default.
 */
const SMTP_AUTH_THROTTLE_CODES = new Set([421, 454]);

/** True only for a throttle reply raised while authenticating. */
function isSmtpAuthThrottle(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { code, responseCode } = err as { code?: unknown; responseCode?: unknown };
  return code === 'EAUTH' && typeof responseCode === 'number' && SMTP_AUTH_THROTTLE_CODES.has(responseCode);
}

/**
 * Shared SMTP error mapping for send() and verifySmtp(). The two differ only
 * in the fallback: a send that reaches the server and is refused is
 * `send_rejected`, while a verify that gets that far has nothing to reject —
 * anything left over is a connection problem.
 */
export function wrapSmtpError(err: unknown, op: 'send' | 'verify'): MailError {
  if (err instanceof MailError) return err;
  // Before isAuthError, which would otherwise swallow these — see above.
  if (isSmtpAuthThrottle(err)) {
    const { responseCode } = err as { responseCode: number };
    return new MailError('rate_limited', `SMTP server is throttling this account (${String(responseCode)}) — wait before retrying`, { cause: err });
  }
  if (isAuthError(err)) return new MailError('auth_failed', 'SMTP authentication failed', { cause: err });
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  // By code as well: a server that stops answering while the session is set up ends in "Greeting
  // never received" or "TLS handshake timed out", both with `ETIMEDOUT`. A DNS lookup that times
  // out has the code `EDNS` and is not read as a timeout here.
  const timedOut = typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ETIMEDOUT';
  if (timedOut || lower.includes('timeout')) return new MailError('timeout', 'SMTP timeout', { cause: err });
  if (lower.includes('certificate')) return new MailError('tls_failed', 'SMTP TLS verification failed', { cause: err });
  return op === 'send'
    ? new MailError('send_rejected', `SMTP send failed: ${message}`, { cause: err })
    : new MailError('connection_failed', `SMTP connection failed: ${message}`, { cause: err });
}

// ── Provider ───────────────────────────────────────────────────────────────

export class ImapSmtpProvider implements MailProvider {
  readonly accountId: string;
  readonly address: string;
  readonly authType: MailAuthType = 'imap';

  private readonly account: MailAccountConfig;
  private readonly resolveCredentials: CredentialsResolver;

  /** What `send` puts in From as the name — the preview reads this same getter. */
  get fromDisplayName(): string {
    return this.account.displayName;
  }
  private readonly tlsRejectUnauthorized: boolean;

  private client: ImapFlow | null = null;
  /** Resolved Sent-folder path, cached after the first successful lookup —
   *  the review found appendSentCopy paid a full `client.list()` roundtrip on
   *  EVERY send. Mailbox layout does not change mid-session; the cache is
   *  dropped on an append failure (folder may have been removed). */
  private sentFolderPath: string | null | undefined = undefined;
  private connecting: Promise<ImapFlow> | null = null;
  /** The connection a stopped read left a command on, until it closes (`readCommand`). At
   *  most one: while it lives, a further stop leaves its connection in place. It counts until
   *  its close event and not until a deadline: its socket timeout counts idle time, so a
   *  server that answers the abandoned command late keeps it open past any fixed age. */
  private orphan: ImapFlow | null = null;
  private smtpTransport: Transporter | null = null;
  private closed = false;

  constructor(account: MailAccountConfig, resolveCredentials: CredentialsResolver, options?: ImapSmtpProviderOptions) {
    this.accountId = account.id;
    this.address = account.address;
    this.account = account;
    this.resolveCredentials = resolveCredentials;
    this.tlsRejectUnauthorized = !(options?.insecureTls ?? insecureTlsFromEnv());
  }

  // ── Connection management ────────────────────────────────────────────────

  private async getClient(): Promise<ImapFlow> {
    if (this.closed) throw new MailError('connection_failed', 'Provider closed');
    if (this.client && this.client.usable) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = this.connectWithBackoff();
    try {
      this.client = await this.connecting;
      return this.client;
    } finally {
      this.connecting = null;
    }
  }

  private async connectWithBackoff(): Promise<ImapFlow> {
    let attempt = 0;
    let delay = RECONNECT_BACKOFF_INITIAL_MS;
    let lastErr: unknown;

    while (attempt < RECONNECT_MAX_ATTEMPTS) {
      attempt++;
      try {
        const creds = await this.resolveCredentials();
        const client = new ImapFlow({
          host: this.account.imap.host,
          port: this.account.imap.port,
          secure: this.account.imap.secure,
          // Without implicit TLS, require STARTTLS — the same rule SMTP follows
          // with `requireTLS: !secure`. Set only when `secure` is false: imapflow
          // rejects `secure: true` together with `doSTARTTLS: true`.
          ...(this.account.imap.secure ? {} : { doSTARTTLS: true }),
          auth: { user: creds.user, pass: creds.pass },
          logger: false,
          connectionTimeout: CONNECT_TIMEOUT_MS,
          greetingTimeout: GREETING_TIMEOUT_MS,
          socketTimeout: SOCKET_TIMEOUT_MS,
          tls: { rejectUnauthorized: this.tlsRejectUnauthorized, minVersion: 'TLSv1.2' },
          clientInfo: { name: 'lynox-mail', version: '0.1.0' },
          disableAutoIdle: true,
        });

        client.on('error', () => {
          // Mark client unusable on socket error so next call reconnects.
          if (this.client === client) this.client = null;
        });
        client.on('close', () => {
          if (this.client === client) this.client = null;
        });

        await client.connect();
        return client;
      } catch (err) {
        lastErr = err;
        if (isAuthError(err) || isStarttlsUnavailable(err)) {
          // No point retrying: neither a wrong login nor a server without STARTTLS changes on retry.
          throw wrapImapError(err, 'IMAP connect');
        }
        if (attempt >= RECONNECT_MAX_ATTEMPTS) break;
        await sleep(delay);
        delay = Math.min(delay * 2, RECONNECT_BACKOFF_MAX_MS);
      }
    }

    throw wrapImapError(lastErr, 'IMAP connect');
  }

  /** The connection for a read, unless the call is stopped first. The connect itself is shared
   *  (`connecting`, the watcher waits on it too) and goes on. */
  private readClient(): Promise<ImapFlow> {
    return untilStopped(() => this.getClient());
  }

  /** The mailbox lock for a read, unless the call is stopped first. A stop here keeps the
   *  connection: while the lock is queued no command of this call is on the wire, and a SELECT
   *  the lock sends holds later reads only as it would without a stop. The lock, once it comes,
   *  is released at once, or it would hold every later read on this connection. */
  private readLock(client: ImapFlow, folder: string): Promise<MailboxLockObject> {
    return untilStopped(
      () => client.getMailboxLock(folder),
      (pending) => { pending.then((lock) => lock.release(), () => {}); },
    );
  }

  /**
   * Run `start`, a read command on `client`, until the current call is stopped. A stop that
   * comes first leaves the command on the wire, and every later command on this connection
   * would queue behind it until the server answers or the socket timeout ends it. So the
   * provider lets go of the connection without closing it — a close would end the commands of
   * other callers queued on it too — and the next read connects anew; the orphan ends at its
   * own socket timeout, one idle timeout after its last traffic. Only while no other orphan
   * lives: a further stop meanwhile leaves its connection in place, which waits as it would
   * without a stop. Should an orphan's close never come, every later stop behaves that way.
   *
   * Only `list`, `search`, `fetch` and `downloadPartAsText` call this. A send or a Sent-copy
   * append takes no stop and never lets go of a connection.
   */
  private readCommand<T>(client: ImapFlow, start: () => Promise<T>): Promise<T> {
    return untilStopped(start, () => {
      if (this.client !== client) return;
      if (this.orphan !== null) return;
      this.client = null;
      this.orphan = client;
      // run-group-starter: fires once, when this connection closes; it only clears the orphan field and reports no spend.
      client.on('close', () => {
        if (this.orphan === client) this.orphan = null;
      });
    });
  }

  private getSmtpTransport(creds: MailCredentials): Transporter {
    if (this.smtpTransport) return this.smtpTransport;

    this.smtpTransport = nodemailer.createTransport({
      host: this.account.smtp.host,
      port: this.account.smtp.port,
      secure: this.account.smtp.secure,
      auth: { user: creds.user, pass: creds.pass },
      requireTLS: !this.account.smtp.secure,
      tls: { rejectUnauthorized: this.tlsRejectUnauthorized, minVersion: 'TLSv1.2' },
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: GREETING_TIMEOUT_MS,
      socketTimeout: SOCKET_TIMEOUT_MS,
    });
    return this.smtpTransport;
  }

  /**
   * Open an SMTP session — connect, STARTTLS/implicit TLS, AUTH — and send
   * nothing. This is what a pre-save connection test needs: `list()` proves
   * IMAP works and says nothing about the send path, so an account whose
   * outbound SMTP port is blocked shows no symptom until the first send, hours
   * or days after setup.
   *
   * Resolves on success; throws a MailError otherwise.
   */
  async verifySmtp(): Promise<void> {
    if (this.closed) throw new MailError('connection_failed', 'Provider closed');
    let creds: MailCredentials;
    try {
      creds = await this.resolveCredentials();
    } catch (err) {
      throw new MailError('auth_failed', 'Could not resolve mail credentials', { cause: err });
    }
    try {
      await this.getSmtpTransport(creds).verify();
    } catch (err) {
      throw wrapSmtpError(err, 'verify');
    }
  }

  // ── list ────────────────────────────────────────────────────────────────

  async list(opts: MailListOptions = {}): Promise<ReadonlyArray<MailEnvelope>> {
    const folder = opts.folder ?? 'INBOX';
    const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIST_LIMIT, DEFAULT_LIST_LIMIT));
    const client = await this.readClient();

    const lock = await this.readLock(client, folder).catch((err: unknown) => {
      throw wrapImapReadError(err, `IMAP open ${folder}`);
    });

    try {
      const search: SearchObject = {};
      if (opts.since) search.since = opts.since;
      if (opts.unseenOnly) search.seen = false;
      if (Object.keys(search).length === 0) search.all = true;

      const uids = searchUidsOrThrow(await this.readCommand(client, () => client.search(search, { uid: true })), folder, client);
      if (uids.length === 0) return [];

      // Take the most recent N (search returns ascending)
      const slice = uids.slice(-limit);

      const envelopes = await this.readCommand(client, async () => {
        const out: MailEnvelope[] = [];
        for await (const msg of client.fetch(
          slice,
          {
            uid: true,
            envelope: true,
            flags: true,
            internalDate: true,
            size: true,
            bodyStructure: true,
            bodyParts: [{ key: '1', maxLength: SNIPPET_BYTES }],
            // The watcher lists new mail; without these headers no listed mail is ever automatic,
            // a reply on a server without thread ids never finds its thread, and no List-Id
            // reaches the inbox rules or the prefilter.
            headers: [...LIST_FETCH_HEADERS, 'list-id'],
          },
          { uid: true },
        )) {
          out.push(this.buildEnvelope(folder, msg));
        }
        return out;
      });
      assertFetchRan(client, envelopes.length, folder);

      // Most-recent-first
      envelopes.sort((a, b) => b.date.getTime() - a.date.getTime());
      return envelopes;
    } catch (err) {
      throw wrapImapReadError(err, `IMAP list ${folder}`);
    } finally {
      lock.release();
    }
  }

  // ── fetch ───────────────────────────────────────────────────────────────

  async fetch(opts: MailFetchOptions): Promise<MailMessage> {
    const folder = opts.folder ?? 'INBOX';
    const client = await this.readClient();
    const lock = await this.readLock(client, folder).catch((err: unknown) => {
      throw wrapImapReadError(err, `IMAP open ${folder}`);
    });

    try {
      const msg = await this.readCommand(client, () => client.fetchOne(
        String(opts.uid),
        {
          uid: true,
          envelope: true,
          flags: true,
          internalDate: true,
          size: true,
          bodyStructure: true,
          headers: ['in-reply-to', 'references', ...AUTOMATIC_MAIL_FETCH_HEADERS, 'list-id'],
        },
        { uid: true },
      ));

      // `fetchOne` answers `undefined` when no mailbox is selected any more, and `false` when the
      // FETCH found nothing or was sent after the mailbox had been deselected. With no mailbox
      // selected the read never happened: that is not an absent message. A server BYE leaves the
      // mailbox set but the session out of SELECTED (`mailboxLost`), with the same `false`.
      if (!msg) {
        if (msg === undefined || mailboxLost(client)) {
          throw new MailError('connection_dropped', `IMAP fetch ${folder}: the connection dropped before message uid=${String(opts.uid)} was read.${DROPPED_NEXT_STEP}`);
        }
        throw new MailError('not_found', `Message uid=${String(opts.uid)} not found in ${folder}`);
      }

      const envelope = this.buildEnvelope(folder, msg);

      const textPart = findTextPart(msg.bodyStructure, 'text/plain');
      const htmlPart = findTextPart(msg.bodyStructure, 'text/html');
      // Single-part messages have no childNodes — IMAP section is BODY[TEXT], not BODY[1].
      const isMultipart = (msg.bodyStructure?.childNodes?.length ?? 0) > 0;

      let text = '';
      if (textPart) {
        const partId = isMultipart ? (textPart.part ?? '1') : 'TEXT';
        text = await this.downloadPartAsText(client, opts.uid, partId, textPart.encoding, textPart.parameters?.['charset']);
      } else if (htmlPart) {
        const partId = isMultipart ? (htmlPart.part ?? '1') : 'TEXT';
        const html = await this.downloadPartAsText(client, opts.uid, partId, htmlPart.encoding, htmlPart.parameters?.['charset']);
        text = htmlToTextSnippet(html);
      }

      let html: string | undefined;
      if (opts.includeHtml && htmlPart) {
        const partId = isMultipart ? (htmlPart.part ?? '1') : 'TEXT';
        html = await this.downloadPartAsText(client, opts.uid, partId, htmlPart.encoding, htmlPart.parameters?.['charset']);
      }

      const headers = msg.headers ? parseHeaders(msg.headers.toString('utf-8')) : new Map<string, string>();

      return {
        envelope,
        text,
        html,
        attachments: collectAttachmentMetas(msg.bodyStructure),
        inReplyTo: msg.envelope?.inReplyTo ?? headers.get('in-reply-to'),
        references: headers.get('references'),
      };
    } catch (err) {
      throw wrapImapReadError(err, `IMAP fetch uid=${String(opts.uid)}`);
    } finally {
      lock.release();
    }
  }

  private async downloadPartAsText(
    client: ImapFlow,
    uid: number,
    partId: string,
    encoding?: string,
    charset?: string,
  ): Promise<string> {
    // Use fetch() with explicit bodyParts rather than downloadMany() — downloadMany
    // also requests BODY[<part>.MIME] which fails on single-part messages because
    // there is no per-part MIME header section to read.
    //
    // imapflow normalizes bodyParts keys to lowercase internally (in its fetch
    // handling of body parts), so the Map is keyed by the lowercased identifier.
    //
    // We cap via maxLength at the fetch-request level to keep memory bounded
    // on pathological HTML bombs. The cap is silent — callers get a trimmed
    // body with a trailing marker so they know truncation happened.
    const key = partId.toLowerCase();
    return this.readCommand(client, async () => {
      let fetched = 0;
      for await (const msg of client.fetch(
        String(uid),
        { uid: true, bodyParts: [{ key, maxLength: MAX_BODY_BYTES }] },
        { uid: true },
      )) {
        fetched++;
        const buf = msg.bodyParts?.get(key);
        if (buf && buf.length > 0) {
          // Decode the Content-Transfer-Encoding (base64 / quoted-printable)
          // BEFORE charset, otherwise encoded bodies leak raw to the UI.
          const decodedBytes = decodeTransferEncoding(buf, encoding);
          const text = decodeBuffer(decodedBytes, charset);
          if (buf.length >= MAX_BODY_BYTES) {
            return `${text}\n\n[… body truncated at ${String(MAX_BODY_BYTES)} bytes for safety]`;
          }
          return text;
        }
      }
      // The generator ends without yielding when no mailbox is selected any more (as in
      // `assertFetchRan`): the connection dropped, and the part was never read. A message that
      // came back with an empty part is empty.
      if (fetched === 0 && mailboxLost(client)) {
        throw new MailError('connection_dropped', `IMAP fetch uid=${String(uid)}: the connection dropped before part ${partId} was read.${DROPPED_NEXT_STEP}`);
      }
      return '';
    });
  }

  // ── search ──────────────────────────────────────────────────────────────

  async search(query: MailSearchQuery, opts: MailSearchOptions = {}): Promise<ReadonlyArray<MailEnvelope>> {
    const folder = opts.folder ?? 'INBOX';
    const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_SEARCH_LIMIT, DEFAULT_SEARCH_LIMIT));
    const client = await this.readClient();
    const lock = await this.readLock(client, folder).catch((err: unknown) => {
      throw wrapImapReadError(err, `IMAP open ${folder}`);
    });

    try {
      const search: SearchObject = {};
      if (query.text) search.text = query.text;
      if (query.from) search.from = query.from;
      if (query.to) search.to = query.to;
      if (query.subject) search.subject = query.subject;
      if (query.since) search.since = query.since;
      if (query.before) search.before = query.before;
      if (query.unseen) search.seen = false;
      if (query.flagged) search.flagged = true;
      if (Object.keys(search).length === 0) search.all = true;

      const uids = searchUidsOrThrow(await this.readCommand(client, () => client.search(search, { uid: true })), folder, client);
      if (uids.length === 0) return [];

      const slice = uids.slice(-limit);

      const { envelopes, fetched } = await this.readCommand(client, async () => {
        const out: MailEnvelope[] = [];
        let count = 0;
        for await (const msg of client.fetch(
          slice,
          {
            uid: true,
            envelope: true,
            flags: true,
            internalDate: true,
            size: true,
            bodyStructure: true,
            bodyParts: [{ key: '1', maxLength: SNIPPET_BYTES }],
            // The watcher lists new mail; without these headers no listed mail is ever automatic,
            // a reply on a server without thread ids never finds its thread, and no List-Id
            // reaches the inbox rules or the prefilter.
            headers: [...LIST_FETCH_HEADERS, 'list-id'],
          },
          { uid: true },
        )) {
          count += 1;
          const envelope = this.buildEnvelope(folder, msg);
          if (query.hasAttachment && !envelope.hasAttachments) continue;
          out.push(envelope);
        }
        return { envelopes: out, fetched: count };
      });
      assertFetchRan(client, fetched, folder);

      envelopes.sort((a, b) => b.date.getTime() - a.date.getTime());
      return envelopes;
    } catch (err) {
      throw wrapImapReadError(err, `IMAP search ${folder}`);
    } finally {
      lock.release();
    }
  }

  // ── send ────────────────────────────────────────────────────────────────

  async send(input: MailSendInput): Promise<MailSendResult> {
    if (this.closed) throw new MailError('connection_failed', 'Provider closed');
    let creds: MailCredentials;
    try {
      creds = await this.resolveCredentials();
    } catch (err) {
      throw new MailError('auth_failed', 'Could not resolve mail credentials', { cause: err });
    }

    const transport = this.getSmtpTransport(creds);
    // Pre-assign the Message-ID so the SMTP copy and the Sent-APPEND copy are
    // thread-identical — two independently generated ids would show up as
    // unrelated messages in clients that display both. (seen in our own use, 2026-08-14:
    // sent mail was invisible to the sender because nothing appends to Sent;
    // this is the append half.)
    const messageId = `<${randomUUID()}@${this.account.address.split('@')[1] ?? 'localhost'}>`;

    try {
      const result = await transport.sendMail({
        from: { name: this.fromDisplayName, address: this.account.address },
        to: input.to.map(toNodemailerAddress),
        cc: input.cc?.map(toNodemailerAddress),
        bcc: input.bcc?.map(toNodemailerAddress),
        replyTo: input.replyTo ? toNodemailerAddress(input.replyTo) : undefined,
        subject: input.subject,
        text: input.text,
        html: input.html,
        inReplyTo: input.inReplyTo,
        references: input.references,
        messageId,
        attachments: input.attachments?.map(a => ({
          filename: a.filename,
          content: Buffer.from(a.content),
          contentType: a.contentType,
        })),
      });

      // Sent-folder APPEND, best-effort. A failure here must NOT fail a send
      // that is already on the wire — the mail exists; only the sender's own
      // "Gesendete" view would miss it (logged, not thrown). Bounded by a race
      // timeout: IMAP connection problems retry with backoff, and the caller
      // must not wait out that backoff for a copy that is optional. Skipped
      // entirely for Gmail-via-SMTP: smtp.gmail.com files SMTP sends into Sent
      // server-side, an append would duplicate.
      const smtpHost = this.account.smtp.host.toLowerCase();
      // googlemail.com is Google's documented alias endpoint for smtp.gmail.com
      // (same submission service, same server-side Sent filing) — the review
      // caught the alias slipping past the skip and duplicating Sent.
      const googleFilesSentItself = smtpHost.includes('gmail') || smtpHost.includes('googlemail');
      if (!googleFilesSentItself) {
        try {
          await Promise.race([
            this.appendSentCopy(input, messageId),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('sent-copy append timed out')), SENT_APPEND_TIMEOUT_MS).unref()),
          ]);
        } catch (err) {
          console.warn('[mail] sent-copy append failed (mail is delivered):', processErrorText(err));
        }
      }

      return {
        messageId: result.messageId ?? messageId,
        accepted: (result.accepted ?? []).map(addrToPlain),
        rejected: (result.rejected ?? []).map(addrToPlain),
      };
    } catch (err) {
      throw wrapSmtpError(err, 'send');
    }
  }

  /** Re-serialize the sent message with the SAME Message-ID and APPEND it to
   *  the account's Sent folder (SPECIAL-USE `\Sent`, name fallbacks for servers
   *  that don't advertise special-use). Returns silently when no Sent folder
   *  resolves — nothing sensible to append to. Throws on transport failure;
   *  the caller decides fatality (never fatal post-SMTP). */
  private async appendSentCopy(input: MailSendInput, messageId: string): Promise<void> {
    const composer = new MailComposer({
      from: { name: this.fromDisplayName, address: this.account.address },
      to: input.to.map(toNodemailerAddress),
      cc: input.cc?.map(toNodemailerAddress),
      bcc: input.bcc?.map(toNodemailerAddress),
      replyTo: input.replyTo ? toNodemailerAddress(input.replyTo) : undefined,
      subject: input.subject,
      text: input.text,
      html: input.html,
      inReplyTo: input.inReplyTo,
      references: input.references,
      messageId,
      date: new Date(),
      attachments: input.attachments?.map(a => ({
        filename: a.filename,
        content: Buffer.from(a.content),
        contentType: a.contentType,
      })),
    });
    const raw = await new Promise<Buffer>((resolve, reject) => {
      composer.compile().build((err, buf) => (err ? reject(err) : resolve(buf)));
    });

    const client = await this.getClient();
    let sentPath = this.sentFolderPath;
    if (sentPath === undefined) {
      const folders = await client.list();
      const sent =
        folders.find(f => f.specialUse === '\\Sent')
        ?? folders.find(f => /^(INBOX\.)?Sent( Messages| Items)?$/i.test(f.path));
      if (!sent) {
        this.sentFolderPath = null; // nothing sensible — remember, don't re-list every send
        return;
      }
      sentPath = this.sentFolderPath = sent.path;
    }
    if (sentPath === null) return;
    let appended: Awaited<ReturnType<ImapFlow['append']>>;
    try {
      appended = await client.append(sentPath, raw, ['\\Seen'], new Date());
    } catch (err) {
      this.sentFolderPath = undefined; // folder may be gone — re-resolve next time
      throw err;
    }
    // imapflow resolves `append` to `false` instead of rejecting when the session is no longer
    // signed in: the copy was not stored. The folder is not in doubt, so it stays resolved.
    if (!appended) {
      throw new MailError('unknown', `IMAP append ${sentPath}: the session was no longer signed in, the Sent copy was not stored`);
    }
  }

  // ── watch ───────────────────────────────────────────────────────────────

  async watch(opts: MailWatchOptions, handler: MailWatchHandler): Promise<MailWatchHandle> {
    const folder = opts.folder ?? 'INBOX';
    const intervalMs = Math.max(30_000, opts.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS);
    const maxPerTick = Math.max(1, opts.maxPerTick ?? DEFAULT_WATCH_MAX_PER_TICK);

    let lastPolledAt = new Date();
    let stopped = false;
    let ticking = false;

    const tick = async (): Promise<void> => {
      if (stopped || ticking || this.closed) return;
      ticking = true;
      try {
        const since = new Date(lastPolledAt.getTime() - 60_000); // 1-minute overlap to ride IMAP date granularity
        lastPolledAt = new Date();
        const envelopes = await this.list({ folder, since, limit: maxPerTick });
        // A tick already listing when the account was removed must not hand its mail on.
        if (stopped || this.closed) return;
        const event: MailWatchEvent = envelopes.length === 0 ? { type: 'ok' } : { type: 'new', envelopes };
        await handler(event);
      } catch (err) {
        const event: MailWatchEvent = { type: 'error', error: err instanceof Error ? err : new Error(String(err)) };
        try { await handler(event); } catch { /* swallow handler errors */ }
      } finally {
        ticking = false;
      }
    };

    const timer = setInterval(() => { void tick(); }, intervalMs);
    timer.unref();

    return {
      stop: async (): Promise<void> => {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  // ── close ───────────────────────────────────────────────────────────────

  async close(): Promise<void> {
    this.closed = true;
    if (this.client) {
      try {
        await this.client.logout();
      } catch {
        try { this.client.close(); } catch { /* ignore */ }
      }
      this.client = null;
    }
    // A connection a stopped read let go of ends with the provider, not at its socket timeout.
    if (this.orphan) {
      try { this.orphan.close(); } catch { /* ignore */ }
      this.orphan = null;
    }
    if (this.smtpTransport) {
      try { this.smtpTransport.close(); } catch { /* ignore */ }
      this.smtpTransport = null;
    }
  }

  // ── envelope construction ──────────────────────────────────────────────

  private buildEnvelope(folder: string, msg: FetchMessageObject): MailEnvelope {
    const env = msg.envelope;
    const internal = msg.internalDate;
    const date =
      env?.date instanceof Date ? env.date :
      internal instanceof Date ? internal :
      typeof internal === 'string' ? new Date(internal) :
      new Date(0);
    const arrived = internal instanceof Date ? internal : typeof internal === 'string' ? new Date(internal) : undefined;

    // Extract snippet from BODYPART '1' if requested in the fetch. Decode the
    // part's Content-Transfer-Encoding BEFORE charset — the BODYSTRUCTURE node
    // for part '1' carries the encoding/charset. Without this the snippet (and
    // the body snapshot persisted by inbox cold-start, which reads list()) is
    // raw base64/quoted-printable instead of plaintext.
    let snippetText = '';
    const partBuf = msg.bodyParts?.get('1');
    if (partBuf) {
      // Resolve the encoding/charset from the actual text part — the SAME way
      // the full-body path (downloadPartAsText) does, via findTextPart. The
      // earlier findPartById('1') lookup missed single-part messages (the root
      // text node has no `.part='1'`), so its encoding fell through to 7bit and
      // base64/QP snippets leaked raw into the list + THREAD-VERLAUF + the
      // cold-start-persisted snippet. findTextPart returns the text/plain (or
      // text/html) node — which carries `.encoding` for both single- and
      // multipart — exactly the node BODY[1] was fetched from.
      const textNode =
        findTextPart(msg.bodyStructure, 'text/plain') ??
        findTextPart(msg.bodyStructure, 'text/html') ??
        msg.bodyStructure;
      const decodedBytes = decodeTransferEncoding(partBuf, textNode?.encoding);
      const decoded = decodeBuffer(decodedBytes, textNode?.parameters?.['charset']);
      // If the part was actually HTML (e.g. message has only text/html as part 1),
      // strip it down before snippeting.
      const looksHtml = /<[a-z!/][\s\S]*?>/i.test(decoded.slice(0, 200));
      snippetText = snippet(looksHtml ? htmlToTextSnippet(decoded) : decoded, SNIPPET_CHARS);
    }

    // Automatic-mail detection — must never auto-reply to these
    const headers = msg.headers ? parseHeaders(msg.headers.toString('utf-8')) : new Map<string, string>();
    const { isAutoReply, isAutoReplied } = automaticMail((name) => headers.get(name.toLowerCase()));

    return {
      uid: msg.uid,
      messageId: env?.messageId,
      folder,
      threadKey: msg.threadId ?? env?.messageId,
      inReplyTo: env?.inReplyTo,
      references: parseReferenceIds(headers.get('references')),
      from: toAddresses(env?.from),
      to: toAddresses(env?.to),
      cc: toAddresses(env?.cc),
      replyTo: toAddresses(env?.replyTo),
      subject: env?.subject ?? '',
      date,
      arrivedAt: arrived !== undefined && Number.isFinite(arrived.getTime()) ? arrived : undefined,
      flags: toFlags(msg.flags),
      snippet: snippetText,
      hasAttachments: hasAttachments(msg.bodyStructure),
      attachmentCount: countAttachments(msg.bodyStructure),
      sizeBytes: msg.size,
      isAutoReply,
      isAutoReplied,
      listId: listIdFromHeader(headers.get('list-id')),
    };
  }
}

// ── small utils kept private to this file ─────────────────────────────────

/**
 * Hand nodemailer a STRUCTURED address, never a pre-serialized string.
 *
 * This used to build `"name" <addr>` by hand and let nodemailer re-parse it —
 * which is a round trip through an address parser with attacker-influenceable
 * input in the middle. The name is remote-authored: it arrives on an inbound
 * message's envelope (imapflow decodes the RFC 2047 phrase to arbitrary bytes),
 * survives `toAddresses` unfiltered, and `mail_reply` defaults its recipient to
 * exactly that object. The old escaping handled `"` but not `\`, so a display
 * name ending in a backslash escaped its own closing quote and the re-parse read
 * a DIFFERENT mailbox — measured end to end against real nodemailer:
 *
 *   name `Bob\" <attacker@evil.example>`  →  RCPT TO: ["attacker@evil.example"]
 *
 * The real recipient was gone, the attacker was the sole one, and the consent
 * preview never showed it because `previewAddressValues` renders only `.address`.
 *
 * Passing the object removes the re-parse instead of trying to out-escape it —
 * the same shape `from:` has always used, which is why `from:` was never
 * affected. Escaping is nodemailer's job once it owns the parts.
 */
function toNodemailerAddress(a: MailAddress): { name: string; address: string } {
  // CRLF still stripped here as defence in depth: it keeps a newline out of the
  // parts even if a future nodemailer path folds them differently.
  return {
    name: a.name?.replace(/[\r\n]/g, '') ?? '',
    address: a.address.replace(/[\r\n]/g, ''),
  };
}

function addrToPlain(a: string | { address?: string }): string {
  if (typeof a === 'string') return a;
  return a.address ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms).unref(); });
}

/** Header block → lower-cased name → value. A folded header (RFC 5322 §2.2.3: a line that starts
 *  with whitespace continues the one before) is read as one value, so a bounce's
 *  `Content-Type: multipart/report;` with `report-type=…` on the next line keeps both halves. */
export function parseHeaders(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && lines.length > 0) lines[lines.length - 1] += ` ${line.trim()}`;
    else lines.push(line);
  }
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    // The first of a repeated field wins, as Gmail's header lookup does.
    if (key && value && !out.has(key)) out.set(key, value);
  }
  return out;
}
