/**
 * Notification router — best-effort delivery to registered channels.
 * Zero external dependencies.
 */

import { processErrorText } from './error-egress.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The options of a question as they leave the box: without the `'\x00'` marker a prompt's
 * option list ends with to say "free text is allowed too". The marker is for the owner's own
 * dialog; a mail or a push that lists it shows an empty or garbled choice.
 */
export function inquiryOptions(options: string[] | undefined): string[] | undefined {
  const shown = options?.filter((o) => o !== '\x00');
  return shown && shown.length > 0 ? shown : undefined;
}

export interface NotificationMessage {
  title: string;
  body: string;
  taskId?: string | undefined;
  priority: 'low' | 'normal' | 'high';
  followUps?: Array<{ label: string; task: string }> | undefined;
  inquiry?: {
    question: string;
    options?: string[] | undefined;
  } | undefined;
  /**
   * Who this message is FOR, when it is for one named person rather than for
   * whoever is watching the instance. Channel-specific address form; the
   * escalation mail channel reads it as an email address.
   *
   * Deliberately its own field and NOT a key in `data`: `data` is passthrough
   * that web-push serialises straight into the browser payload, so an address
   * parked there would ship a person's email to every subscribed browser of
   * the instance. Addressing is not payload.
   *
   * Absent is the normal case and means "not addressed" — `notify()` fans out
   * to every channel, so a channel that delivers to a person must refuse a
   * message without this field rather than guess a default recipient.
   */
  recipient?: string | undefined;
  /**
   * Which side of the instance this text is for, when the owner and the people the owner let in
   * (mandates) are to read different sentences: `owner` reaches the owner's own devices only,
   * `mandates` those of one live grant only, named by `mandateId`, and `all_mandates` those of
   * every live grant and none of the owner's (the mandates' sentence of a notice every reader
   * gets, so that a mandate is told what the owner is told). A channel counts only the devices
   * it was sent to.
   * Addressing, like `recipient`, so it is never part of what a channel sends. Absent means the
   * channel's whole audience, as before. A channel that cannot tell the two sides apart returns
   * `skipped` for a message that names one, or the owner would read the mandates' sentence and a
   * mandate the owner's (core's escalation mail channel does).
   */
  audience?: 'owner' | 'mandates' | 'all_mandates' | undefined;
  /**
   * With `audience: 'mandates'`, the grant whose devices the message is for. A sentence about one
   * grant's entry must not reach another grant's devices, so a mandates' message without it reaches
   * no device at all. Addressing, like `audience`.
   */
  mandateId?: string | undefined;
  /**
   * Channel-specific passthrough data — e.g. the inbox notifier sets
   * `{ itemId: '<inbox-row-id>' }` so the service worker's
   * `notificationclick` handler can deep-link to the affected mail.
   * Keep keys flat-string for JSON serialisation across web-push.
   */
  data?: Record<string, string> | undefined;
}

/**
 * What one channel did with one message. Three values because two of them used to be one:
 * a channel that a message was not meant for (an unaddressed message reaching a channel that
 * delivers to a named person) answered `true`, the same as a channel that delivered it.
 * Anyone counting `true` as "someone was told" then counted a channel that told nobody.
 *
 * - `delivered` — the message left for at least one reader.
 * - `skipped` — the message was not for this channel; nothing to do, nothing wrong.
 * - `failed` — the message was for this channel and did not reach anyone it tried.
 * - `no_recipient` — the message was for this channel, but the channel had nobody to deliver
 *   it to (a web push with no live subscription of the owner's). Nobody was told, exactly as
 *   with `failed`; it is its own value so the owner can be told that setting up a device would
 *   help, where after `failed` it would not.
 * - `reached_others` — the message left, but only for readers other than the owner (a web
 *   push that only a mandate's device took). It was sent, so whoever limits how often a
 *   channel sends counts it (`sendTo`); the owner was not told, so it never counts as
 *   delivered (`summarizeDelivery`). An escalation is the owner's alone, so it never reads
 *   this: with only someone else's device it is `no_recipient`.
 */
export type ChannelOutcome = 'delivered' | 'skipped' | 'failed' | 'no_recipient' | 'reached_others';

export interface NotificationChannel {
  readonly name: string;
  send(msg: NotificationMessage): Promise<ChannelOutcome>;
}

/** Per-channel outcome of one `notify()`, in registration order. Empty: no channel. */
export type NotifyReport = ReadonlyArray<{ readonly channel: string; readonly outcome: ChannelOutcome }>;

/**
 * Whether a `notify()` reached anyone: `delivered` iff at least one channel delivered,
 * `no_channel` when none was registered, `not_delivered` otherwise. A `skipped`,
 * `no_recipient` or `reached_others` channel never counts — that is the reason `ChannelOutcome` is more than
 * a boolean.
 */
export type DeliverySummary = 'delivered' | 'not_delivered' | 'no_channel';

/**
 * Why a `not_delivered` notice reached nobody: `no_subscription` when no channel had anyone to
 * deliver to (`no_recipient`), `send_failed` when a channel tried and did not get through. Only
 * the owner's own record reads it; the hooks and the control plane hear `DeliverySummary` alone.
 */
export type DeliveryCase = 'no_subscription' | 'send_failed';

/**
 * What a reported delivery adds for the trigger's record: why it reached nobody, and the chat
 * where the question or the alert stands, if there is one. `kind` says which of the two it is.
 */
export interface DeliveryDetail {
  readonly case?: DeliveryCase | undefined;
  readonly chat?: { readonly threadId: string; readonly kind: 'question' | 'alert' } | undefined;
}

/**
 * Why a `notify()` that reached nobody did so. Undefined unless `summarizeDelivery` says
 * `not_delivered`; undefined too when every channel skipped the message (none was meant), and
 * when a channel reached only others (`reached_others` does not say whether the owner had a
 * device, so neither case is known to be true). A skipping channel does not count either way.
 * A channel that was tried and failed makes it `send_failed` wherever it stands in the report,
 * ahead of one that reached only others: the order channels registered in decides nothing.
 */
export function deliveryCase(report: NotifyReport): DeliveryCase | undefined {
  if (summarizeDelivery(report) !== 'not_delivered') return undefined;
  let sawNoRecipient = false;
  let sawOthers = false;
  for (const { outcome } of report) {
    switch (outcome) {
      case 'skipped': break;
      case 'no_recipient': sawNoRecipient = true; break;
      case 'reached_others': sawOthers = true; break;
      case 'failed':
        return 'send_failed';
      case 'delivered':
        // Not reachable: summarizeDelivery said not_delivered.
        return undefined;
      default: {
        const unknown: never = outcome;
        return unknown;
      }
    }
  }
  if (sawOthers) return undefined;
  return sawNoRecipient ? 'no_subscription' : undefined;
}

/**
 * What a channel's `send` resolved to, read strictly. `NotificationChannel` is exported, and a
 * channel written against the earlier contract resolves to a boolean. Under that contract `true`
 * meant "handled" — delivered, or not for this channel (the escalation mail channel answered
 * `true` for an unaddressed message) — so it is read as `skipped`: still handled for `sendTo`,
 * as before, and never counted as someone told. Reading it as `delivered` would let such a
 * channel make an escalation read "sent" with nobody reached. `false` and any other value read
 * as `failed`.
 */
export function outcomeOf(value: unknown): ChannelOutcome {
  if (value === 'delivered' || value === 'skipped' || value === 'failed' || value === 'no_recipient' || value === 'reached_others') return value;
  return value === true ? 'skipped' : 'failed';
}

/** Whether `sendTo` counts an outcome as handled. Exhaustive, so a new outcome must decide. */
function handledForSendTo(outcome: ChannelOutcome): boolean {
  switch (outcome) {
    case 'delivered':
    case 'skipped':
    case 'reached_others':
      return true;
    case 'failed':
    case 'no_recipient':
      return false;
    default: {
      const unknown: never = outcome;
      return unknown;
    }
  }
}

export function summarizeDelivery(report: NotifyReport): DeliverySummary {
  if (report.length === 0) return 'no_channel';
  return report.some((r) => r.outcome === 'delivered') ? 'delivered' : 'not_delivered';
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export class NotificationRouter {
  private channels = new Map<string, NotificationChannel>();

  /** Register a channel. Replaces any existing channel with the same name. */
  register(channel: NotificationChannel): void {
    this.channels.set(channel.name, channel);
  }

  /** Unregister a channel by name. No-op if not found. */
  unregister(name: string): void {
    this.channels.delete(name);
  }

  /**
   * Send notification to **all** registered channels.
   * Best-effort — failures are logged to stderr, never thrown. Resolves to what each
   * channel did, so a caller that must know whether anyone was told can ask
   * (`summarizeDelivery`); a channel that threw counts as `failed`.
   */
  async notify(msg: NotificationMessage): Promise<NotifyReport> {
    return Promise.all(
      [...this.channels.values()].map(async (ch) => {
        let outcome: ChannelOutcome;
        try {
          outcome = outcomeOf(await ch.send(msg));
          if (outcome === 'failed') {
            process.stderr.write(
              `[notification-router] channel "${ch.name}" did not deliver\n`,
            );
          }
        } catch (err: unknown) {
          outcome = 'failed';
          // A channel's error can quote its provider's answer to the message it was sending.
          process.stderr.write(
            `[notification-router] channel "${ch.name}" failed: ${processErrorText(err)}\n`,
          );
        }
        return { channel: ch.name, outcome };
      }),
    );
  }

  /**
   * Send to a specific channel by name.
   * Returns `false` if the channel is not found or the send failed. A `skipped` message
   * returns `true`, as it did when channels answered with a boolean — callers throttle on
   * this value (`integrations/inbox/notifier.ts`), so its meaning stays "handled". So does
   * `reached_others`: a push a mandate's device took was sent, and the throttle counts it.
   * `no_recipient` is `false`, as a channel with nobody to deliver to always was.
   */
  async sendTo(
    channelName: string,
    msg: NotificationMessage,
  ): Promise<boolean> {
    const ch = this.channels.get(channelName);
    if (!ch) {
      return false;
    }
    try {
      return handledForSendTo(outcomeOf(await ch.send(msg)));
    } catch (err: unknown) {
      process.stderr.write(
        `[notification-router] channel "${channelName}" failed: ${processErrorText(err)}\n`,
      );
      return false;
    }
  }

  /** Whether at least one channel is registered. */
  hasChannels(): boolean {
    return this.channels.size > 0;
  }

  /** Names of all registered channels in insertion order. */
  getChannelNames(): string[] {
    return [...this.channels.keys()];
  }
}
