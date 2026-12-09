import type { ThreadStore } from './thread-store.js';
import { isMandateTag } from './request-principal.js';
import { stripHidden } from './hidden-text.js';
import { deliveryCase, summarizeDelivery, type DeliveryDetail, type DeliverySummary, type NotificationMessage, type NotificationRouter } from './notification-router.js';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import { UNKNOWN_GRANT, type ConversationGrantSink } from './conversation-grants.js';
import { errorText, errorTextReduced } from './error-egress.js';

export interface EscalateOpts {
  /** Stable source key — one escalation thread per key, bumped on repeat
   *  (e.g. a scheduled task id, so a flaky daily cron = one thread, not N). */
  key: string;
  /** The thread's title and the push's. Not a turn: someone else may have written it. */
  title: string;
  /**
   * The `user` turn that fronts the body where the conversation needs one. The model reads it as
   * words the owner wrote, so it is a fixed sentence of the engine's, never the title or anything
   * a run read.
   */
  opener: string;
  /** The context the user needs — becomes the thread's seed message. */
  body: string;
  /** What the push says instead of `body`, when the push speaks the owner's language and the seed
   *  stays model context (ux Rest-P E15). Cut like `body`. */
  pushBody?: string | undefined;
  /**
   * The body carries text that came from outside: a model's summary of a page someone else
   * controls. The thread then keeps the record of outside reads (`ConversationLatch`), written
   * with the seed, so the owner's reply there counts as having read outside content and a durable
   * write it talks the model into is not stored as the owner's. Its grant set gets `unknown` before
   * the seed, so rows written from the reply carry a source mark: the page belongs to no
   * connection. Leave it out only where the body is lynox's own words.
   */
  readOutside?: boolean | undefined;
  /** Channel passthrough merged into the push (`threadId` is always added). */
  data?: Record<string, string> | undefined;
  /**
   * `owner`: the push goes to the owner's devices only. Without it, to every device, as an
   * escalation always went. For a report whose subject a person with access may not read: they
   * cannot act on it either.
   */
  audience?: 'owner' | undefined;
  /**
   * Called once the wakeup's channels have answered, with whether anyone was told. The
   * consumer records it on the case, so "escalated" can be told apart from "escalated and
   * reached nobody". It runs after this function has returned; a throw inside it is logged
   * and dropped, because the escalation itself has already happened. `detail` says why a
   * `not_delivered` one reached nobody, and names the alert's chat when there is one.
   */
  onReported?: ((delivery: DeliverySummary, detail?: DeliveryDetail) => void) | undefined;
}

/** The longest push body an escalation sends: a longer one is cut to this, its end replaced by `…`. */
export const PUSH_BODY_MAX = 200;

/** Sends the wakeup and hands its delivery to `onReported`. Never rejects. */
function sendWakeup(router: NotificationRouter, msg: NotificationMessage, onReported: EscalateOpts['onReported'], threadId?: string): void {
  void router.notify(msg).then((report) => {
    onReported?.(summarizeDelivery(report), {
      case: deliveryCase(report),
      ...(threadId !== undefined ? { chat: { threadId, kind: 'alert' } } : {}),
    });
  }).catch((err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[escalation] recording the delivery failed: ${detail}\n`);
  });
}

/**
 * The thread an escalation for `key` goes to: `escalation-<key>`, or, once the user has deleted
 * that one, `escalation-<key>-2`, then `-3`, the first that was not deleted. A deleted thread
 * stays deleted (`ThreadStore.createThread` refuses its id), and the next escalation for the same
 * key still gets a conversation, a new one. Derived from the store, so nothing else is kept.
 */
export function escalationThreadId(threadStore: ThreadStore, key: string): string {
  const first = `escalation-${key}`;
  if (!threadStore.isDeleted(first)) return first;
  for (let n = 2; ; n++) {
    const next = `${first}-${String(n)}`;
    if (!threadStore.isDeleted(next)) return next;
  }
}

/**
 * The reusable Agent→User escalation primitive (Slice B3): open (or BUMP) an
 * UNREAD chat thread seeded with `body` as context, and fire a push that merely
 * POINTS at it (the wakeup, not the content). One thread per `key`, bumped on
 * repeat. The thread is a normal resumable chat thread — the user opens it and
 * replies (Slice C adds the fix/retry tools). Returns the thread id, or null
 * when there is no ThreadStore (a headless setup) — in which case it degrades to
 * a bare push so the user is still notified.
 *
 * A free function (not just an Engine method) so it is unit-testable with a real
 * ThreadStore + a stub router, and so future consumers (the post-sprint Triggers
 * primitive) can reuse it directly.
 */
export function escalateToUser(
  threadStore: ThreadStore | null,
  router: NotificationRouter,
  opts: EscalateOpts,
  grants?: ConversationGrantSink | null,
): { threadId: string } | null {
  if (!threadStore) {
    sendWakeup(router, { title: opts.title, body: opts.pushBody ?? opts.body, priority: 'high', ...(opts.data ? { data: opts.data } : {}), ...(opts.audience ? { audience: opts.audience } : {}) }, opts.onReported);
    return null;
  }
  const threadId = escalationThreadId(threadStore, opts.key);
  // INSERT OR IGNORE — first event creates the thread (+ its title); later events
  // keep the same row and just append + re-unread below.
  threadStore.createThread(threadId, { title: stripHidden(opts.title) });
  // An escalation thread is the owner's. If a mandate's session ever holds this id, the
  // owner's detail must not land in a thread the mandate reaches: fall back to the bare push,
  // as without a thread store. `POST /api/sessions` refuses a mandate this id up front; this is
  // the second layer, for a row that got there any other way.
  if (isMandateTag(threadStore.getThread(threadId)?.created_by)) {
    sendWakeup(router, { title: opts.title, body: opts.pushBody ?? opts.body, priority: 'high', ...(opts.data ? { data: opts.data } : {}), ...(opts.audience ? { audience: opts.audience } : {}) }, opts.onReported);
    return null;
  }
  // Seed the agent's detail as an `assistant` turn, fronted by a user-role
  // "subject" ONLY when needed to keep the thread a VALID, RESUMABLE Anthropic
  // conversation (the Messages API requires the first message to be `user` and
  // roles to alternate). The leading user turn is required iff the thread is
  // empty (first escalation) OR its last API turn is already `assistant`. If the
  // last API turn is already `user` — a reply the user just sent, or a
  // concurrent bump that landed in that reply's persist window — we append the
  // assistant body ALONE, so no two consecutive `user` rows can ever reach the
  // API (which would 400 on the next cold resume). seq via getNextSeq
  // (MAX(seq)+1, deletion-safe) — not a count-based seq that would collide once
  // Slice C prunes a turn.
  const apiMsgs = threadStore.getMessages(threadId, { apiOnly: true });
  const lastRole = apiMsgs.length > 0 ? apiMsgs[apiMsgs.length - 1]!.role : null;
  const startSeq = threadStore.getNextSeq(threadId);
  const currentCount = threadStore.getThread(threadId)?.message_count ?? 0;
  // The turns the model reads when the owner replies, without the characters that render as
  // nothing (`hidden-text.ts`): a plan's title and a run's error can carry text someone else wrote.
  // The title is not one of them: a `user` turn speaks with the owner's voice, so it holds the
  // engine's opener, and the title is named in the body, where it reads as the report's data.
  const seeds: BetaMessageParam[] = [];
  if (lastRole === null || lastRole === 'assistant') {
    seeds.push({ role: 'user', content: [{ type: 'text', text: opts.opener }] });
  }
  seeds.push({ role: 'assistant', content: [{ type: 'text', text: stripHidden(opts.body) }] });
  if (opts.readOutside === true) {
    // The reply's grant set is rebuilt from the thread's recorded members, and the seed is an
    // assistant turn the resume does not read for marks: `unknown` goes in before the seed, or
    // the seed is not stored and only the bare push goes out.
    try {
      if (!grants) throw new Error('no grant record');
      grants.insertConversationGrant(threadId, UNKNOWN_GRANT);
    } catch (err: unknown) {
      process.stderr.write(`[escalation] the report's source mark could not be recorded, sent as a push only: ${errorText(err, errorTextReduced(null, {}))}\n`);
      sendWakeup(router, { title: opts.title, body: opts.pushBody ?? opts.body, priority: 'high', ...(opts.data ? { data: opts.data } : {}), ...(opts.audience ? { audience: opts.audience } : {}) }, opts.onReported);
      return null;
    }
    // Armed before the write: the record goes in the seed's transaction, or the seed is not stored.
    threadStore.armReadOutside(threadId);
  }
  threadStore.appendMessages(threadId, seeds, startSeq, { message_count: currentCount + seeds.length });
  // Re-mark unread + bump updated_at → floats to the top of the thread list.
  threadStore.updateThread(threadId, { is_unread: true });
  // The push is the wakeup that points at the thread (not the payload).
  const pushed = opts.pushBody ?? opts.body;
  sendWakeup(router, {
    title: opts.title,
    body: pushed.length > PUSH_BODY_MAX ? pushed.slice(0, PUSH_BODY_MAX - 3) + '…' : pushed,
    priority: 'high',
    data: { ...(opts.data ?? {}), threadId },
    ...(opts.audience ? { audience: opts.audience } : {}),
  }, opts.onReported, threadId);
  return { threadId };
}
