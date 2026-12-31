// === Mail send-core — shared SMTP send pipeline ===
//
// Single source of truth for outbound mail. Encapsulates everything
// `mail_send` (and the inbox-reply HTTP handler, and any future
// outbound caller) does between input parsing and the final
// `provider.send()` call:
//
//   1. Rate-limit gate         (cross-session, configurable cap)
//   2. Receive-only block      (compliance/bulk mailboxes are read-only)
//   3. Recipient address parse + count validation
//   4. Recipient-dedup window  (catches retry storms)
//   5. Mass-send recipient check (caller decides what to do above N)
//   6. Secret-in-content scan  (no Bearer tokens / API keys outbound)
//   7. `provider.send()`
//   8. Dedup record (only on success — failed sends can legitimately retry)
//   9. Optional follow-up reminder + outbound hook
//
// Confirmation prompts are NOT in the core. The agent-tool wrapper
// calls `agent.promptUser()` between mass-send detection and
// provider.send; the inbox-reply HTTP handler treats the explicit user
// click as the confirmation and skips the prompt.

import { mailTargets, UnknownSendTargetError, type SendTarget } from '../../core/send-target.js';
import {
  MailError,
  isReceiveOnlyType,
  type MailAccountConfig,
  type MailAddress,
  type MailErrorCode,
  type MailSendInput,
  type MailSendResult,
} from './provider.js';
import type { MailContext } from './context.js';

/**
 * The one thing `sendMail` reads from the mail context: the account's
 * configuration, which decides whether the account may send at all
 * (receive-only types are refused). Narrowed so a caller that is not the
 * agent's tool, such as the scheduled-send poller or the escalation channel,
 * can hand it over without the whole context.
 */
export type MailAccountLookup = Pick<MailContext, 'getAccountConfig'>;

/**
 * Hand `sendMail` the account lookup ALONE. A caller holding the whole
 * context would otherwise also switch on the follow-up and sent-mail log
 * writes below, which only the agent's own send makes.
 */
/** The answer of {@link checkSendAccount}; on `ok`, the config it read (null only without a lookup). */
export type SendAccountVerdict =
  | { ok: true; accountConfig: MailAccountConfig | null }
  | { ok: false; status: 'receive_only' | 'account_not_configured'; message: string };

/**
 * May this account send? Decided here once, for every sending path.
 *
 * FAIL-CLOSED on a missing configuration: when the caller hands over an
 * account lookup and it has no entry for the account, the send is refused.
 * Every provider in the registry is built from a stored account row, so a
 * provider without one is a stale or half-removed account, not a legitimate
 * sender; letting it through would skip the receive-only check exactly when
 * the account's type cannot be read.
 *
 * Without a lookup at all (`undefined`) there is nothing to decide with and the
 * send is not refused here; every production caller passes one.
 */
export function checkSendAccount(lookup: MailAccountLookup | undefined, accountId: string): SendAccountVerdict {
  if (!lookup) return { ok: true, accountConfig: null };
  const accountConfig = lookup.getAccountConfig(accountId);
  if (accountConfig === null) {
    return {
      ok: false,
      status: 'account_not_configured',
      message: `account "${accountId}" has no stored configuration, so its type cannot be checked`,
    };
  }
  if (isReceiveOnlyType(accountConfig.type)) {
    return {
      ok: false,
      status: 'receive_only',
      message: `account "${accountId}" has type "${accountConfig.type}" which is receive-only`,
    };
  }
  return { ok: true, accountConfig };
}

export function accountLookupOnly(accounts: MailAccountLookup): MailAccountLookup {
  return { getAccountConfig: (id) => accounts.getAccountConfig(id) };
}
import { reflowMailBody } from './body-reflow.js';
import { hiddenCharIndexes, printCodePoint } from '../../core/hidden-chars.js';
import type { MailProvider } from './provider.js';
import type { SentMailLogInput } from './state.js';
import { resolveProvider, type MailRegistry } from './tools/registry.js';
import {
  checkMailRateLimit,
  checkRecipientDedup,
  recordMailSend,
} from './tools/rate-limit.js';
import { joinPrompts, pv, singleLine } from '../../core/prompt-value.js';
import { MAIL_DIALOG, escapeQuoted, type DialogLanguage, type MailDialog } from '../../tools/dialog-text.js';
import type { PromptText } from '../../types/index.js';

/**
 * Recipient count above which callers should force explicit confirmation
 * with the full list — anti-blast safety net from the PRD ("Never auto-
 * send to >5 recipients without explicit user approval"). Exported so
 * the agent-tool wrapper can switch confirmation UI shape on it.
 */
export const MASS_SEND_THRESHOLD = 5;

/**
 * How many distinct recipients a mail has (addresses compared lower-cased, To, Cc and Bcc
 * together), and whether that makes it a mass send. The one rule for the send's confirmation
 * and for a mail shown in the approval queue.
 */
export function recipientSpread(recipients: ReadonlyArray<{ readonly address: string }>): { uniqueRecipientCount: number; isMassSend: boolean } {
  const unique = new Set<string>();
  for (const a of recipients) unique.add(a.address.toLowerCase());
  return { uniqueRecipientCount: unique.size, isMassSend: unique.size > MASS_SEND_THRESHOLD };
}

export interface SendCoreInput {
  /** Account id; omit to use the registry default. */
  account?: string | undefined;
  /** Already-parsed `to` list. The agent-tool wrapper parses from CSV strings. */
  to: ReadonlyArray<MailAddress>;
  cc?: ReadonlyArray<MailAddress> | undefined;
  bcc?: ReadonlyArray<MailAddress> | undefined;
  subject: string;
  body: string;
  /** Optional In-Reply-To header — inbox replies set this from the original Message-ID. */
  inReplyTo?: string | undefined;
  /** Optional References header — chain previous messages for proper threading. */
  references?: string | undefined;
}

export interface SendCoreFollowup {
  reminder_in_days: number;
  reason: string;
  type?: 'awaiting_reply' | 'user_deliverable' | 'custom' | undefined;
}

export interface SendCoreOptions {
  /** Pre-send confirmation hook — runs after all blocking gates pass. `true` sends, `false`
   *  cancels, and `{ queued }` means the hook handed the mail to the approval queue instead:
   *  nothing is sent, and `queued` is what the caller reports. */
  beforeSend?: ((ctx: SendCoreBeforeSendCtx) => Promise<boolean | SendCoreQueued>) | undefined;
  /** Optional follow-up registration on success — passed through to MailContext. */
  trackFollowup?: SendCoreFollowup | undefined;
  /**
   * Skip the cross-session rate-limit gate. Inbox-reply skips it because
   * the user manually clicks once per draft — there is no agent loop to
   * rate-limit. Default false.
   */
  skipRateLimit?: boolean | undefined;
  /**
   * Every recipient of this send was one the owner had named, as the caller checked it. It is
   * recorded on the sent log (`SentMailLogInput.originOwnerKnown`), and only such a send makes
   * its recipients count as known later. Default false: a send approved on a card, and every
   * caller that did not check, records false.
   */
  originOwnerKnown?: boolean | undefined;
}

/** A `beforeSend` outcome: the mail was filed (or refused) for approval, not sent. */
export interface SendCoreQueued {
  queued: string;
}

export interface SendCoreBeforeSendCtx {
  provider: MailProvider;
  accountConfig: MailAccountConfig | null;
  to: ReadonlyArray<MailAddress>;
  cc: ReadonlyArray<MailAddress>;
  bcc: ReadonlyArray<MailAddress>;
  subject: string;
  body: string;
  isMassSend: boolean;
  uniqueRecipientCount: number;
  /** The address the mail goes out from, from {@link resolveSendingAddress}. */
  sendingAddress: string;
}

export type SendCoreResult =
  | { ok: true; result: MailSendResult; followupId: string | null }
  | { ok: false; status: SendCoreFailureStatus; message: string; secretLabel?: string | undefined; errorCode?: MailErrorCode | undefined };

export type SendCoreFailureStatus =
  | 'rate_limit'
  | 'invalid_recipients'
  | 'receive_only'
  | 'account_not_configured'
  | 'dedup_window'
  | 'secret_in_body'
  | 'cancelled'
  /** `beforeSend` handed the mail to the approval queue; nothing was sent. */
  | 'queued'
  | 'provider_error';

/**
 * What a send fixed before its consent step: the gates passed, and this is what goes out.
 * Today the commit follows the consent within the same call. Not a record that can wait:
 * it holds the live provider, and {@link commitSend} re-runs none of the gates.
 */
export interface PreparedSend {
  provider: MailProvider;
  accountConfig: MailAccountConfig | null;
  input: SendCoreInput;
  cc: ReadonlyArray<MailAddress>;
  bcc: ReadonlyArray<MailAddress>;
  isMassSend: boolean;
  uniqueRecipientCount: number;
}

export type SendCoreFailure = Extract<SendCoreResult, { ok: false }>;

/**
 * The pipeline. Validation gates fire first; `beforeSend` runs after
 * mass-send detection and before the actual send. Discriminated
 * `{ok: false, status, message}` failures let the caller choose between
 * "show modal" (mass-send cancelled), "block with reason" (secret
 * detected), or "transient error" (provider raised).
 *
 * Three steps: {@link prepareSend} (the gates), the consent (`beforeSend`),
 * {@link commitSend} (the send and what it records).
 */
export async function sendMail(
  registry: MailRegistry,
  input: SendCoreInput,
  opts: SendCoreOptions = {},
  ctx?: MailContext | MailAccountLookup,
): Promise<SendCoreResult> {
  const prepared = await prepareSend(registry, input, opts, ctx);
  if (!prepared.ok) return prepared;
  const p = prepared.prepared;

  if (opts.beforeSend) {
    let sendingAddress: string;
    try {
      sendingAddress = await resolveSendingAddress(p.provider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 'provider_error', message: `could not read the sending address: ${msg}`, errorCode: err instanceof MailError ? err.code : undefined };
    }
    const approved = await opts.beforeSend({
      provider: p.provider,
      accountConfig: p.accountConfig,
      to: p.input.to,
      cc: p.cc,
      bcc: p.bcc,
      subject: p.input.subject,
      body: p.input.body,
      isMassSend: p.isMassSend,
      uniqueRecipientCount: p.uniqueRecipientCount,
      sendingAddress,
    });
    if (typeof approved === 'object') return { ok: false, status: 'queued', message: approved.queued };
    if (!approved) return { ok: false, status: 'cancelled', message: 'send cancelled' };
  }

  return commitSend(p, opts, ctx);
}

/** The gates of a send, before its consent step: rate, secret content, sending account,
 *  recipients, dedup. Sends nothing. */
export async function prepareSend(
  registry: MailRegistry,
  input: SendCoreInput,
  opts: SendCoreOptions,
  ctx?: MailContext | MailAccountLookup,
): Promise<{ ok: true; prepared: PreparedSend } | SendCoreFailure> {
  if (!opts.skipRateLimit) {
    const rateBlock = checkMailRateLimit('mail_send');
    if (rateBlock) return { ok: false, status: 'rate_limit', message: rateBlock };
  }

  // Secret-in-content scan BEFORE provider lookup — cheaper to bail early.
  // Scan the Subject as well as the body: the Subject is an equally valid
  // exfil channel (it rides the wire in the `Subject:` header) and was
  // previously unscanned. Two separate scans (not a concatenation) avoid a
  // false match straddling the subject/body seam.
  const { detectSecretInContent } = await import('../../tools/builtin/http.js');
  const secretMatch = detectSecretInContent(input.subject) ?? detectSecretInContent(input.body);
  if (secretMatch) {
    return {
      ok: false,
      status: 'secret_in_body',
      message: `outbound message contains a ${secretMatch}; refusing to send`,
      secretLabel: secretMatch,
    };
  }

  const provider = resolveProvider(registry, input.account);
  const verdict = checkSendAccount(ctx, provider.accountId);
  if (!verdict.ok) return { ok: false, status: verdict.status, message: verdict.message };
  const accountConfig = verdict.accountConfig;

  if (input.to.length === 0) {
    return { ok: false, status: 'invalid_recipients', message: 'no valid recipients' };
  }

  const cc = input.cc ?? [];
  const bcc = input.bcc ?? [];
  const allRecipients = [...input.to, ...cc, ...bcc];
  const dedupBlock = checkRecipientDedup(allRecipients, input.subject);
  if (dedupBlock) return { ok: false, status: 'dedup_window', message: dedupBlock };

  const { isMassSend, uniqueRecipientCount } = recipientSpread(allRecipients);

  return { ok: true, prepared: { provider, accountConfig, input, cc, bcc, isMassSend, uniqueRecipientCount } };
}

/** The send after its consent step: exactly what {@link prepareSend} fixed, then the dedup
 *  record, the follow-up and the sent log. */
export async function commitSend(
  prepared: PreparedSend,
  opts: SendCoreOptions,
  ctx?: MailContext | MailAccountLookup,
): Promise<SendCoreResult> {
  const { provider, input, cc, bcc } = prepared;
  const allRecipients = [...input.to, ...cc, ...bcc];
  const sendInput: MailSendInput = {
    to: [...input.to],
    subject: input.subject,
    // Reflow the model's hard editing-wrap before the wire: text/plain renders
    // every CRLF as a real break, so the ~76-char wrap the model emits showed
    // up mid-sentence in clients (Apple Mail, 2026-08-14). Structural lines
    // (quotes, lists, code, signature) survive verbatim — see body-reflow.ts.
    // Same words the approver consented to; only whitespace changes.
    text: reflowMailBody(input.body),
  };
  if (cc.length > 0) sendInput.cc = [...cc];
  if (bcc.length > 0) sendInput.bcc = [...bcc];
  if (input.inReplyTo !== undefined) sendInput.inReplyTo = input.inReplyTo;
  if (input.references !== undefined) sendInput.references = input.references;

  let result: MailSendResult;
  try {
    result = await provider.send(sendInput);
  } catch (err) {
    if (err instanceof MailError) {
      return { ok: false, status: 'provider_error', message: `${err.code}: ${err.message}`, errorCode: err.code };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 'provider_error', message: msg };
  }

  // Dedup record + follow-up only on success — failed sends can
  // legitimately retry without hitting the window.
  recordMailSend(allRecipients, input.subject);

  let followupId: string | null = null;
  const stateDb = ctx && 'stateDb' in ctx ? ctx.stateDb : undefined;
  if (opts.trackFollowup && stateDb) {
    const days = Number(opts.trackFollowup.reminder_in_days);
    if (Number.isFinite(days) && days > 0 && opts.trackFollowup.reason) {
      const reminderAt = new Date(Date.now() + days * 86_400_000);
      const primary = input.to[0]?.address ?? '';
      const messageId = result.messageId || `local-${String(Date.now())}`;
      try {
        followupId = stateDb.recordFollowup({
          accountId: provider.accountId,
          sentMessageId: messageId,
          threadKey: messageId,
          recipient: primary,
          type: opts.trackFollowup.type ?? 'awaiting_reply',
          reason: opts.trackFollowup.reason,
          reminderAt,
          source: 'agent',
        });
      } catch {
        // Follow-up registration failure must not fail the send itself.
        followupId = null;
      }
    }
  }

  const sentLogInput: SentMailLogInput = {
    accountId: provider.accountId,
    messageId: result.messageId || `local-${String(Date.now())}`,
    to: input.to,
    cc,
    bcc,
    subject: input.subject,
    bodyChars: sendInput.text.length,
    originOwnerKnown: opts.originOwnerKnown === true,
  };
  if (input.inReplyTo !== undefined) sentLogInput.inReplyTo = input.inReplyTo;
  if (followupId !== null) sentLogInput.followupId = followupId;
  writeSentLog(ctx, sentLogInput);

  return { ok: true, result, followupId };
}

/**
 * Persist a sent mail to the sent log (`mail_sent_log`): the outbound history of the inbox sidebar
 * and the export, and, where `originOwnerKnown` is set, the record of recipients the owner named.
 * Written by `sendMail` when its context carries the state database, and by the reply's commit.
 * Observational data: a write failure must never roll back the user-visible send. Logged so persistent
 * schema/permission breakage stays diagnosable (a silent swallow once cost a week of missing
 * sidebar history). Without a state database (a minimal context) nothing is written.
 */
export function writeSentLog(ctx: MailContext | MailAccountLookup | undefined, entry: SentMailLogInput): void {
  const stateDb = ctx && 'stateDb' in ctx ? ctx.stateDb : undefined;
  if (!stateDb) return;
  try {
    stateDb.recordSentMail(entry);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[mail/send-core] recordSentMail failed: ${msg}\n`);
  }
}

/** Chars of the body rendered inline in the preview, counted over its lines
 *  joined by one line feed each (`bodyLines`).
 *  4000 since 2026-08-14: at 200 the approver saw almost none of what they
 *  were approving (owner feedback: „damit der user auch sehen kann was er freigibt"),
 *  and the web preview's scroll container (max-h-64 + overflow-y-auto, which
 *  already exists for this prompt) never engaged. */
const BODY_PREVIEW_CHARS = 4000;

/** One line of the mail as the card shows it, and where in it a character that cannot be seen is
 *  printed as its code point: the offsets at which those marks start, as the marking itself
 *  decided them (`hiddenCharIndexes`), never read back from the text. */
interface CardLine {
  readonly text: string;
  readonly hiddenAt: readonly number[];
}

/**
 * The body as the approver should read it: the text that goes out (`reflowMailBody`, as
 * `sendMail` sends it), marked from the same table and over the same text as the approval list's
 * card (`hiddenCharIndexes` over the whole body, as `visibleText` in `ApprovalCard` marks
 * `bodyText`), so the two cards never mark the same mail differently. A character that shows
 * nothing, reorders what is shown or breaks a line (`hidden-chars.ts`: format and control
 * characters, the line and paragraph separators and the rest of the class) is printed as its code
 * point, never removed: the mail goes out with it, so an approver who sees `1234⟨U+202E⟩5678` sees
 * why the recipient reads the digits in another order. A typed `⟨` is printed the same way, so it
 * cannot pass for a mark, but it is no hidden character.
 *
 * Then one entry per line (the mail's own line ends, `\r?\n`), so no entry holds a break of any
 * kind. A carriage return left inside a line is marked too: a terminal would start the line again
 * at it. White space shows as one space, as the web shows it anyway. An empty entry is a blank
 * line between paragraphs; blank lines at the start and the end go, and a run of them becomes one:
 * a run says nothing a single blank line does not, and it would only push the rest of the mail out
 * of the card.
 */
function bodyLines(body: string): CardLine[] {
  const text = reflowMailBody(body);
  const chars = Array.from(text);
  const hidden = new Set(hiddenCharIndexes(text));
  const lines: CardLine[] = [];
  let shown = '';
  let hiddenAt: number[] = [];
  const endLine = (): void => {
    const lead = shown.length - shown.trimStart().length;
    const line = { text: shown.trim(), hiddenAt: hiddenAt.map((at) => at - lead) };
    shown = '';
    hiddenAt = [];
    if (line.text === '' && (lines.length === 0 || lines[lines.length - 1]!.text === '')) return;
    lines.push(line);
  };
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === '\n') { endLine(); continue; }
    if (c === '\r' && chars[i + 1] === '\n') continue;
    if (c === ' ' || c === '\t') {
      if (!shown.endsWith(' ')) shown += ' ';
      continue;
    }
    const mark = hidden.has(i) || c === '\r';
    if (mark) hiddenAt.push(shown.length);
    shown += printCodePoint(c, mark);
  }
  endLine();
  while (lines.length > 0 && lines[lines.length - 1]!.text === '') lines.pop();
  return lines;
}

/** The lines as a quote: each line a value behind the frame's own `> `, a blank line the bare `>`.
 *  A value never holds a line break (`bodyLines`), so every line on the card that is not inside the
 *  quote is the frame's: a line of the mail cannot pass for the card's `**From:**` or its warning,
 *  on the web (a value is text, set apart by the quote) and in the flattened text of the CLI (every
 *  line of the mail starts with `> `). */
function quotedLines(lines: readonly CardLine[]): PromptText {
  return joinPrompts(lines.map(({ text }) => (text === '' ? pv`>` : pv`> ${text}`)), '\n');
}

/**
 * Render the body block for the confirmation preview, with the paragraphs it is sent with.
 *
 * The gate exists so a human approves the RESOLVED send rather than the
 * agent's description of it — so the preview must not silently hide most of
 * what goes on the wire. A cut that only ends in a bare "…" reads the
 * same whether 20 or 40'000 chars were cut: an approver sees a plausible
 * opening line and no signal that a payload follows it. That is exactly the
 * shape a prompt-injection- or hallucination-driven send takes (the body is
 * also the exfil channel the `detectSecretInContent` scan above only covers
 * for *credential*-shaped content, not for bulk data). So when the body does
 * not fit, say how large it really is and that the remainder is unseen.
 */
export function buildBodyBlock(body: string, language: DialogLanguage = 'en'): PromptText {
  const said = MAIL_DIALOG[language];
  const lines = bodyLines(body);
  const total = lines.map(({ text }) => text).join('\n').length;
  if (total === 0) return said.emptyBody;
  if (total <= BODY_PREVIEW_CHARS) return withMarkedNote(lines, said);
  // Whole lines while they fit, then the line the limit falls in, cut. Both numbers count the
  // joined lines, so the sentence compares like with like (the raw `body.length` would count
  // white space the card does not show).
  const shown: CardLine[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = (shown.length > 0 ? 1 : 0) + line.text.length;
    if (used + cost <= BODY_PREVIEW_CHARS) {
      shown.push(line);
      used += cost;
      continue;
    }
    const separator = shown.length > 0 ? 1 : 0;
    // Room for the cut part and its ellipsis. The cut never ends inside a code point mark (it
    // would read as a broken one) or between the halves of a surrogate pair.
    let kept = line.text.slice(0, Math.max(0, BODY_PREVIEW_CHARS - used - separator - 1));
    const open = kept.lastIndexOf('\u27E8');
    if (open > kept.lastIndexOf('⟩')) kept = kept.slice(0, open);
    if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
    if (kept !== '') {
      // A mark that starts in the kept part is whole in it (the back-out above).
      shown.push({ text: `${kept}…`, hiddenAt: line.hiddenAt.filter((at) => at < kept.length) });
      used += separator + kept.length;
    }
    break;
  }
  // A blank line the limit left last says nothing, and its line feed is no shown character.
  while (shown.length > 0 && shown[shown.length - 1]!.text === '') {
    shown.pop();
    used -= 1;
  }
  return said.bodyCut(withMarkedNote(shown, said), String(total), String(used));
}

/** The quoted lines, and below them the note on marks when the shown lines print a character that
 *  cannot be seen as its code point. A typed `⟨`, printed the same way, can be seen: alone it
 *  brings up no note. */
function withMarkedNote(lines: readonly CardLine[], said: MailDialog): PromptText {
  const quoted = quotedLines(lines);
  return lines.some((line) => line.hiddenAt.length > 0) ? pv`${quoted}\n\n${said.markedNote}` : quoted;
}

// Two mechanisms, and they cover DIFFERENT surfaces — this is the rule, not a
// belt-and-braces habit:
//   `pv`         separates frame from value, and the web renderer puts values
//                in text nodes. That is what makes a value inert where markdown
//                is parsed.
//   `singleLine` collapses a value that is single-line BY NATURE (a header, an
//                address, an id). The CLI renders the FLATTENED string with no
//                markdown at all, so nothing there distinguishes a value's
//                newline from the frame's — the collapse is what protects that
//                surface, and only there does it cost a legitimate value
//                nothing.
// A legitimately multi-line value (a body, a plan summary) gets `pv` alone; a
// header field gets both. On `mail_reply` the Subject is chosen by whoever sent
// the mail, so it is attacker-controlled with no model in the loop — which is
// why this file was the first to need either.

/**
 * Render an address list for a preview: one line, each address flattened.
 *
 * `mail_send`, and `mail_reply`'s `to`/`cc` overrides, get their recipients from
 * `parseAddressList`, which already drops any segment containing CR/LF.
 * `mail_reply`'s default recipient does NOT: it is
 * `original.envelope.replyTo[0] ?? original.envelope.from[0]`, and reply_all's Cc
 * comes from `original.envelope.to`/`.cc` — parsed IMAP values that never pass
 * through `parseAddress`. The guarantee is therefore not uniform across
 * callers, so the preview does not depend on it.
 */
export function previewAddressList(addrs: ReadonlyArray<MailAddress>): string {
  return addrs.map((a) => singleLine(a.address)).join(', ');
}

/**
 * The same list for the question itself: each address its own value, the commas the question's.
 * The answered line (`mailLine`) names the addresses one by one, and the page shows it only where
 * each of its values stands in the question as well.
 */
export function previewAddressValues(addrs: ReadonlyArray<MailAddress>): PromptText {
  return joinPrompts(addrs.map((a) => pv`${singleLine(a.address)}`), ', ');
}

/** Most recipients, To, Cc and Bcc together, a mail's answered line names; with more it keeps its usual form. */
export const MAIL_LINE_MAX_RECIPIENTS = 3;

/**
 * The answered question of a mail in one line, or `undefined` where it keeps its usual form: more
 * than {@link MAIL_LINE_MAX_RECIPIENTS} recipients, none in To, or no subject to end on. Every
 * address and the subject as the question shows them (`previewAddressValues`, `singleLine`).
 */
export function mailLine(
  language: DialogLanguage,
  kind: 'send' | 'reply',
  lists: { to: ReadonlyArray<MailAddress>; cc: ReadonlyArray<MailAddress>; bcc?: ReadonlyArray<MailAddress> | undefined },
  subject: string,
): PromptText | undefined {
  const bcc = lists.bcc ?? [];
  if (lists.to.length === 0 || lists.to.length + lists.cc.length + bcc.length > MAIL_LINE_MAX_RECIPIENTS) return undefined;
  const shown = singleLine(subject);
  if (shown.trim() === '') return undefined;
  const addresses = (list: ReadonlyArray<MailAddress>): string[] => list.map((a) => singleLine(a.address));
  const said = MAIL_DIALOG[language];
  return kind === 'send'
    ? said.sendLine(addresses(lists.to), addresses(lists.cc), addresses(bcc), shown)
    : said.replyLine(addresses(lists.to), addresses(lists.cc), shown);
}

/** The answered line of a `mail_send` question (`mailLine`); none for a mass send. */
export function buildSendLine(ctx: SendCoreBeforeSendCtx, language: DialogLanguage = 'en'): PromptText | undefined {
  return ctx.isMassSend ? undefined : mailLine(language, 'send', ctx, ctx.subject);
}

/**
 * The address a mail from this provider goes out from: what `send` puts in From, which for
 * Gmail is the live profile of the connected Google account rather than the configured one.
 */
export async function resolveSendingAddress(provider: MailProvider): Promise<string> {
  return provider.fromAddress ? await provider.fromAddress() : provider.address;
}

/** Longest free-text value the sending line shows; a longer one would push the recipients out of view. */
const PREVIEW_VALUE_MAX = 120;

/**
 * A free-text value in the sending line, as it stands between the marks of the question's
 * language: collapsed to one line, capped at {@link PREVIEW_VALUE_MAX} characters, every
 * quote-like character and `\` in it escaped (`escapeQuoted`), so it cannot close its marks and
 * write a second sender phrase onto the line. Without the marks an id such as
 * `x) — sends as boss@corp.ch (y` closed the parenthesis. The display name, the account id that
 * stands in for an unknown address, and the reply's read-via note all go through here.
 */
export function quotedLineValue(value: string): string {
  const chars = [...singleLine(value)];
  return escapeQuoted(chars.length > PREVIEW_VALUE_MAX ? `${chars.slice(0, PREVIEW_VALUE_MAX - 1).join('')}…` : chars.join(''));
}

/**
 * The sending account as the user should see it before approving: the address the mail goes
 * out from first, then, in brackets, the display name the recipient will see next to it, in the
 * quotation marks of the question's language. The address and the name are values; the
 * brackets and the marks are the question's own, and no words stand around them, so the line
 * reads the same in every language. The name is free text (a model can set it when it connects
 * an account), so it comes after the address and quoted, where it cannot pass itself off as the
 * address. The account id is not shown: the address already says which mailbox sends. Only when
 * no address is known does the id stand in for it, quoted.
 */
export function previewSendingAccount(provider: MailProvider, sendingAddress: string, language: DialogLanguage = 'en'): PromptText {
  const address = singleLine(sendingAddress);
  // The marks are written here, not interpolated: an interpolated mark would be a value.
  const quoted = (value: string): PromptText => language === 'de' ? pv`„${quotedLineValue(value)}“` : pv`“${quotedLineValue(value)}”`;
  const name = provider.fromDisplayName ?? '';
  // Hidden when it is blank or the address itself, in any case. A name that merely looks equal
  // once collapsed — a bidi override in it — is still shown, so the user learns a name is set;
  // the preview shows it collapsed and cannot show the override the recipient gets.
  const named = name.trim() !== '' && name.toLowerCase() !== sendingAddress.toLowerCase()
    ? pv` (${quoted(name)})` : pv``;
  return address === '' ? pv`${quoted(provider.accountId)}${named}` : pv`${address}${named}`;
}

/**
 * Build the agent-prompt preview text the tool wrapper shows to the
 * user. Kept in send-core so the inbox-pane (if it ever surfaces a
 * preview elsewhere) can render the same shape.
 */
export function buildSendPreview(ctx: SendCoreBeforeSendCtx, language: DialogLanguage = 'en'): PromptText {
  const said = MAIL_DIALOG[language];
  const bodyPreview = buildBodyBlock(ctx.body, language);
  const from = previewSendingAccount(ctx.provider, ctx.sendingAddress, language);
  if (ctx.isMassSend) {
    const recipients = [...ctx.to, ...ctx.cc, ...ctx.bcc].map((a) => `  • ${singleLine(a.address)}`).join('\n');
    return said.massSend(String(ctx.uniqueRecipientCount), from, recipients, singleLine(ctx.subject), bodyPreview);
  }
  const copies = joinPrompts([
    ctx.cc.length > 0 ? said.cc(previewAddressValues(ctx.cc)) : pv``,
    ctx.bcc.length > 0 ? said.bcc(previewAddressValues(ctx.bcc)) : pv``,
  ], '');
  return said.send(previewAddressValues(ctx.to), copies, singleLine(ctx.subject), from, bodyPreview);
}

/**
 * Parse a comma-separated recipient list into MailAddress objects.
 * Accepts `Name <addr@host>`, `"Name" <addr@host>`, or bare `addr@host`.
 */
/**
 * The send targets of a call's recipient fields, parsed as the send parses them. A field that is
 * set but yields no address (only text that does not parse, or a value that is not text) makes the
 * whole call's targets unreadable: the check before a send then refuses it.
 *
 * `requireOne`: a send whose recipients are only these fields (no default recipient) with none
 * set at all is unreadable too. An empty list never means "nothing to check, so send".
 */
export function recipientFieldTargets(
  fields: readonly unknown[],
  parse: (raw: string) => MailAddress[] = parseAddressList,
  requireOne = false,
): SendTarget[] {
  const addresses: string[] = [];
  for (const field of fields) {
    if (field === undefined || field === null) continue;
    if (typeof field !== 'string') throw new UnknownSendTargetError('recipient field');
    if (field.trim() === '') continue;
    const parsed = parse(field);
    if (parsed.length === 0) throw new UnknownSendTargetError('recipient field');
    addresses.push(...parsed.map((a) => a.address));
  }
  if (requireOne && addresses.length === 0) throw new UnknownSendTargetError('recipient field');
  return mailTargets(addresses);
}

export function parseAddressList(raw: string | undefined): MailAddress[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(parseAddress)
    .filter((a): a is MailAddress => a !== null);
}

function parseAddress(raw: string): MailAddress | null {
  // Defense-in-depth header-injection guard: any CR/LF (or other ASCII
  // control char) in a recipient string lets an attacker append
  // synthetic SMTP headers (Bcc:, Subject:, body separator) when the
  // value reaches the wire. Most MTAs re-encode but we never want to
  // rely on that — drop any segment containing such bytes.
  if (/[\r\n\x00-\x1f]/.test(raw)) return null;
  const angle = raw.match(/^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/);
  if (angle) {
    const name = angle[1]?.trim();
    const address = angle[2]?.trim();
    if (!address || !address.includes('@')) return null;
    return name ? { name, address } : { address };
  }
  if (raw.includes('@')) return { address: raw };
  return null;
}
