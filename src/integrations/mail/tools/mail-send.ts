// === mail_send tool ===
//
// Send a brand-new message via SMTP. PERMISSION-GUARDED — both at the
// permission-guard layer (autonomous-mode block) AND inline via
// agent.promptUser() before the actual send.
//
// All non-prompt logic (rate-limit, dedup, secret scan, provider.send,
// follow-up registration) lives in `mail/send-core.ts` so the inbox
// HTTP handler can share the exact same outbound pipeline. This
// wrapper only adds the agent-driven confirmation step.

import type { IAgent, ToolEntry } from '../../../types/index.js';
import type { MailContext } from '../context.js';
import {
  buildSendPreview,
  parseAddressList,
  recipientFieldTargets,
  sendMail,
  type SendCoreInput,
  type SendCoreOptions,
} from '../send-core.js';
import type { MailRegistry } from './registry.js';
import { consentMeta, consentOptions, consentRefusal, decideConsent, type ConsentOutcome } from '../../../core/consent-ask.js';
import type { MailAddress } from '../provider.js';
import { reflowMailBody } from '../body-reflow.js';
import { currentCallOwnerKnownFor, currentCallFiling } from '../../../core/call-connection.js';
import { NOT_MARKED_MESSAGE } from '../../../core/approval-filing.js';
import { wrapUntrustedData } from '../../../core/data-boundary.js';
import { approvalFollowup, type StoredAddress } from '../../../core/approval-store.js';
import { isOwnerPrincipal } from '../../../core/request-principal.js';

/** Who a follow-up reminds as a push, as a mandate's session tells the person it works for. */
const FOLLOWUP_TO_OWNER_ONLY: Readonly<Record<'de' | 'en', string>> = Object.freeze({
  en: 'Only the owner of this instance gets this follow-up as a push.',
  de: 'Dieses Follow-up bekommt nur der Inhaber dieser Instanz als Push.',
});

interface MailSendToolInput {
  account?: string | undefined;
  to: string;
  cc?: string | undefined;
  bcc?: string | undefined;
  subject: string;
  body: string;
  /**
   * Optional explicit follow-up tracking. When set, after a successful send
   * the tool registers a follow-up reminder. The watcher checks due reminders
   * each tick and fires MailHooks.onFollowupDue.
   *
   * Phase 0.2 is explicit-only — no LLM detection. Phase 1 may auto-populate
   * this based on outbound content classification.
   */
  track_followup?: {
    reminder_in_days: number;
    reason: string;
    type?: 'awaiting_reply' | 'user_deliverable' | 'custom' | undefined;
  } | undefined;
}

/**
 * Whether the send registers this follow-up once the owner approves the mail (`sendMail`): a
 * positive number of days whose reminder falls on a date, and a reason.
 */
function sendRegisters(f: { reminder_in_days: number; reason: string }): boolean {
  const days = f.reminder_in_days;
  // An endless or too large a number of days gives no date (`recordFollowup` cannot store it).
  return days > 0 && f.reason !== '' && !Number.isNaN(new Date(Date.now() + days * 86_400_000).getTime());
}

export function createMailSendTool(registry: MailRegistry, ctx?: MailContext): ToolEntry<MailSendToolInput> {
  return {
    outwardWrite: () => 'send',
    // Every recipient, parsed as the handler parses them for the send.
    sendTargets: (input) => recipientFieldTargets([input.to, input.cc, input.bcc], undefined, true),
    definition: {
      name: 'mail_send',
      description:
        'Send a new email via SMTP. Requires user confirmation before delivery (both interactively and via the autonomy permission guard). Use mail_reply to respond to an existing thread — that path preserves In-Reply-To and References headers.',
      input_schema: {
        type: 'object' as const,
        properties: {
          account: { type: 'string', description: 'Account id or its mail address. Omit to use the default account.' },
          to: { type: 'string', description: 'Recipient(s), comma-separated. Required.' },
          cc: { type: 'string', description: 'CC recipient(s), comma-separated.' },
          bcc: { type: 'string', description: 'BCC recipient(s), comma-separated.' },
          subject: { type: 'string', description: 'Email subject line. Required.' },
          body: { type: 'string', description: 'Plain-text body. Required.' },
          track_followup: {
            type: 'object',
            description: 'Optional: register a follow-up reminder after sending. The agent (or user) sets this explicitly when a response is expected or a deliverable is due.',
            properties: {
              reminder_in_days: { type: 'number', description: 'How many days until the reminder fires.' },
              reason: { type: 'string', description: 'Short human-readable reason (e.g. "awaiting contract", "deliver Q1 report").' },
              type: {
                type: 'string',
                enum: ['awaiting_reply', 'user_deliverable', 'custom'],
                description: 'awaiting_reply = counterparty should respond; user_deliverable = user commits to deliver; custom = anything else.',
              },
            },
            required: ['reminder_in_days', 'reason'],
          },
        },
        required: ['to', 'subject', 'body'],
      },
    },
    requiresConfirmation: true,
    queueable: true,
    redactInputForAudit: (input: MailSendToolInput) => {
      const { body: _body, ...rest } = input;
      return { ...rest, body_chars: typeof input.body === 'string' ? input.body.length : 0 };
    },
    handler: async (input: MailSendToolInput, agent: IAgent): Promise<string> => {
      if (!input.to) return 'mail_send error: "to" is required';
      if (!input.subject) return 'mail_send error: "subject" is required';
      if (!input.body) return 'mail_send error: "body" is required';

      // Fail-safe: refuse when no interactive prompt is available (autonomous
      // mode). The permission-guard already blocks mail_send there, but this
      // is the belt-and-braces — the send-core's `beforeSend` hook below
      // would throw otherwise.
      //
      // A call the danger check let through to be filed has no one to ask: it files in the
      // consent hook below, after every gate of the send.
      const filing = currentCallFiling();
      if (!filing && !agent.promptUser) {
        return 'mail_send error: sending requires interactive user confirmation, which is not available in this mode.';
      }
      const promptUser = agent.promptUser;
      // What the confirmation decided, so a refusal can say whether the answer was understood.
      let consent: ConsentOutcome = 'dismissed';

      const to = parseAddressList(input.to);
      const cc = parseAddressList(input.cc);
      const bcc = parseAddressList(input.bcc);

      const coreInput: SendCoreInput = { to, cc, bcc, subject: input.subject, body: input.body };
      // Whether the mail was filed with a follow-up the send will register: a queue's refusal files
      // neither, and a follow-up it could not read or would skip is not one.
      let filed = false;
      if (input.account !== undefined) coreInput.account = input.account;

      const opts: SendCoreOptions = {
        beforeSend: async (sendCtx) => {
          if (filing) {
            if (!agent.fileApproval) return { queued: NOT_MARKED_MESSAGE };
            // What the approval queue stores (PRD §4.3a): the values the confirmation would
            // show, the body as it will go out (`commitSend` reflows after this hook).
            const stored = (list: ReadonlyArray<MailAddress>): StoredAddress[] =>
              list.map(a => (a.name !== undefined ? { name: a.name, address: a.address } : { address: a.address }));
            const followup = approvalFollowup(input.track_followup);
            const outcome = agent.fileApproval({
              kind: 'mail_send',
              payload: {
                accountId: sendCtx.provider.accountId,
                fromAddress: sendCtx.sendingAddress,
                to: stored(sendCtx.to),
                cc: stored(sendCtx.cc),
                bcc: stored(sendCtx.bcc),
                subject: sendCtx.subject,
                bodyText: reflowMailBody(sendCtx.body),
                trackFollowup: followup,
              },
            });
            filed = outcome.ok && followup !== null && sendRegisters(followup);
            return { queued: outcome.message };
          }
          if (!promptUser) return false;
          const preview = buildSendPreview(sendCtx, agent.dialogLanguage ?? 'en');
          // Only the `send` key sends; a label, a typed "ja" or any other text does not.
          consent = decideConsent('send', await promptUser(preview, consentOptions('send'), consentMeta('send')));
          return consent === 'send';
        },
      };
      if (input.track_followup) opts.trackFollowup = input.track_followup;
      // Logged as sent to owner-named recipients only when the dispatcher found every one of them
      // owner-known before any question (`currentCallOwnerKnownFor`); a yes to its question is not that.
      opts.originOwnerKnown = currentCallOwnerKnownFor([...to, ...cc, ...bcc].map((a) => a.address));

      // A follow-up a mandate's session asked for reminds the owner's devices alone: the session
      // tells the person it works for, who would otherwise wait for it.
      // Read before the send: nothing after it may throw.
      const followupToOwnerOnly = input.track_followup && !isOwnerPrincipal(agent.principal)
        ? `\nTell the person in this chat: ${FOLLOWUP_TO_OWNER_ONLY[agent.dialogLanguage ?? 'en']}`
        : '';
      const result = await sendMail(registry, coreInput, opts, ctx);

      if (!result.ok) {
        switch (result.status) {
          case 'rate_limit':
            return result.message;
          case 'invalid_recipients':
            return 'mail_send error: "to" did not parse to any valid addresses';
          case 'receive_only':
            return `mail_send blocked: ${result.message}. ` +
              `Compliance (abuse/privacy/security/legal) and bulk (info/newsletter/notifications) mailboxes cannot send mail. ` +
              `Pick a different account via the "account" parameter.`;
          case 'account_not_configured':
            return `mail_send blocked: ${result.message}. ` +
              `The account is not set up for sending. Reconnect it in the mail settings, or pick another account via the "account" parameter.`;
          case 'dedup_window':
            return result.message;
          case 'secret_in_body': {
            const { mailSecretRefusal } = await import('../../../tools/builtin/http.js');
            return mailSecretRefusal('mail_send', result.secretLabel ?? 'credential');
          }
          case 'queued':
            // Filed for the owner's approval, or refused by the queue: the text says which,
            // and that nothing was sent.
            return `${result.message}${filed ? followupToOwnerOnly : ''}`;
          case 'cancelled':
            // beforeSend returned false — user clicked No (or the answer
            // wasn't a positive token). Mass-send vs single-send is implicit
            // in the preview already.
            return consentRefusal(consent, 'mail_send cancelled by user.');
          case 'provider_error':
            // The provider's or the mail server's own text: marked, since the server (or a relay)
            // chose it. The sentence says only that sending failed: on one path nothing was sent yet.
            return `mail_send error: the mail could not be sent. The error text:\n${wrapUntrustedData(result.message, 'mail_send')}`;
        }
      }

      const followupNote = result.followupId
        ? `\nFollow-up registered: ${result.followupId}${followupToOwnerOnly}`
        : (input.track_followup ? '\n(follow-up registration failed — send itself succeeded)' : '');

      return `Email sent.\nMessage-ID: ${result.result.messageId}\nAccepted: ${result.result.accepted.join(', ') || '(none)'}${result.result.rejected.length > 0 ? `\nRejected: ${result.result.rejected.join(', ')}` : ''}${followupNote}`;
    },
  };
}
