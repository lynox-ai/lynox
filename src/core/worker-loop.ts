/**
 * Worker loop — persistent background task executor.
 *
 * Runs on a timer, checks for due tasks in the database,
 * creates headless Sessions to execute them, and sends
 * results via NotificationRouter.
 *
 * Watch tasks use crypto.createHash('sha256') for content change detection.
 */

import { CONSENT_KEYS, type ConsentAction, type ConsentKind } from '../contract/prompt.js';
import { CONSENT_ACTION_LABELS, consentLabel } from '../tools/dialog-text.js';
import { join } from 'node:path';
import { claimStoreReconnectHints } from './store-token-refresh.js';
import { recipientsConfirmable } from './recipient-confirm.js';
import { errorText, errorTextReduced, FixedTextError, isErrorTextReducedForProcess, processErrorText, scheduleInLog } from './error-egress.js';
import { liveIn } from './mandate-ends.js';
import { containThreadFrom, threadIsContained } from './containment.js';
import { chatsGone, chatsNotEveryGrantReads, chatsReaderCannotRead, planChatUnreadable } from './plan-chat-words.js';
import { isProvisionedInstance } from './wire-capture.js';
import { noticeLanguage } from './notice-language.js';
import { unrecordedGrantNotice } from './write-notes.js';
import { WatchFetchFailure, WatchHttpStatusError, watchFetchCause } from './watch-fetch-cause.js';
import { CHAT_DELETED_RESULT, isOwnEventReason, OWN_FAILURE_REASONS, EVENT_HOLD_NOT_STARTED, EVENT_MAPPING_REFUSED, EVENT_READ_REFUSED, EVENT_READ_REFUSED_AND_FAILED, EVENT_READ_LEFT_OUT, EVENT_READ_LEFT_OUT_AND_FAILED, EVENT_OVERWRITE_HELD, EVENT_OUTCOME_UNKNOWN, EVENT_RUN_FAILED_EN, EVENT_SHOP_MOVED, EVENT_TRIGGER_NOT_LIVE, EVENT_VALUES_UNREADABLE, MANDATE_UNSTAMPED_RESULT, NO_REASON_RECORDED, PLAN_OF_ANOTHER_RESULT, PLAN_RUN_UNRECORDED_RESULT, RESUMED_RUN_NOT_CONTAINED, FOREIGN_ANSWER_STOPPED_ONE_SHOT, FOREIGN_ANSWER_STOPPED_SCHEDULED, MANDATE_ENDED_RESULT, WAIT_EXPIRED_RESULT, WATCH_READ_UNRECORDED_RESULT, WATCH_URL_MISSING_RESULT, WEBHOOK_ASKS_RESULT, resumedRunNotContained, WORKER_NOTICES, firstRunUnconfirmedReason, eventModeRefusedReason, watchChangedSeed, memberEndOfStatus, notRunReason, notRunNextSentence, capResetAt, limitStopCard, limitStopPush, eventLimitStopped, eventLimitStoppedStep, type MemberEnd, type NotRunCause, type WorkerNotices, EVENT_STOPPED, LYNOX_END_SENTENCES, EVENT_CAP_NOT_STARTED, EVENT_HOOK_NOT_STARTED, EVENT_NOT_STARTED_REASONS, EVENT_RUN_LIMIT_NOT_STARTED, eventReasonSaid } from './worker-notices.js';
import { QUEUE_FULL_REASON } from '../server/webhook-receiver.js';
import { CONTENT_REFUSED_NOTE } from './eager-persist.js';
import { readEnvAlias } from './env.js';
import { cpSuppliesLLMKey, isHostedInstance } from '../contract/vocab.js';
import { BULK_NOTICES, bulkHaltForReaders, bulkPushTitle, isDiscardReason, type BulkNotices, type BulkPushEnd } from './bulk-notices.js';
import { createHash, randomUUID } from 'node:crypto';
import { storedUntrustedCause } from './untrusted-signals.js';
import { grantRunNotice, isRefusedRead, originRunNotice, type OriginRefusal, type SendOrigin, type TriggerSetUpBy } from './origin-notices.js';
import { isFeatureEnabled } from './features.js';
import { InboundEventStore, type EventOutcome, type InboundEventRecord } from './inbound-events.js';
import { WebhookDeliveryCounts } from './webhook-alarm.js';
import { STORE_ERASED_RESULT, TriggerStore, type WebhookReceiverRow } from './trigger-store.js';
import { ConnectionStore } from './connection-store.js';
import { SHOPIFY_SHOP_HEADER, connectionShopHost, mappedValueOutsideTaskText, parseWebhookSpec } from './webhook-verifiers.js';
import type { PlannedPipeline, RunRefusedLines } from '../types/pipeline.js';
import { OWNER_PRINCIPAL, eventMandate, isMandateTag, isOwnerPrincipal, mandateNeedsOwnerStamp, ownedBy, ownerInstructionCounts, planAuthorshipOf, planMandate, planMembers, principalHasEnded, principalTag, setUpByOther, shownMandate } from './request-principal.js';
import { OutwardReadUnrecorded, httpTarget, namedTarget, newCorrelationId, outwardReadRecorder } from './audit-log.js';
import { handTestOf, isHandTestQuestion, principalOfPrompt, UnattendedBlockError, UNATTENDED_BLOCK_ANSWER, type PromptClosedReason } from './prompt-store.js';
import type { PlanAuthorshipRow, RequestPrincipal } from './request-principal.js';
import { runAsPlanOf, runAsRunOfPlan, type StampEntry } from './plan-run-context.js';
import { authorshipMovedRefusal, planOfTrigger, STAMPED_WORKFLOW_MOVED, stampFromRow, stampedWorkflowRefusal } from './plan-stamp.js';
import { ACCESS_ENDED_PAUSED_RESULT, ACCESS_ENDED_RESULT, PLAN_ENDED_RESULT, claimAdvanceWarnings, claimPauseNotices, markWarningsDelivered, pauseNoticeCovers, pausePlanNow, pausedAtNow, planPauseOn } from './plan-pause.js';
import { filingContextFor } from './approval-filing.js';
import { ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT, planIsErased } from './erased-plans.js';
import { runAsWorkerRun, type WorkerRunStart } from './worker-run-start.js';
import { HAND_TEST_EFFECTS, HandRunDoor, inAnyTestRun, isHandRunOf, isStartedByHand, runAsHandRun, runAsStartedByHand, runAsTestRun, type HandRunGrant, type HandRunMarker, type HandRunMinter } from './hand-run-door.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerRunScope } from './detached-context.js';
import { runWithLeaseGate, WORKFLOW_LEASE_LOST_RESULT } from './run-lease-gate.js';
import { fetchPinned } from './network-guard.js';
import { RunAbortedError } from './agent.js';
import { readBodyCapped, stripUntrustedSeparators, collapseToSingleLine } from './sanitize.js';
import type { Engine } from './engine.js';
import type { BulkHaltReason } from './bulk-ledger.js';
import type { Session } from './session.js';
import type { DeliverySummary, NotificationRouter, NotificationMessage, NotifyReport } from './notification-router.js';
import { deliveryCase, inquiryOptions, summarizeDelivery, type DeliveryDetail } from './notification-router.js';
import { stripHidden } from './hidden-text.js';
import { runTaskPrompt, RUN_TASK_ANSWERED, RUN_TASK_ANSWER_PREAMBLE } from './run-task-turn.js';
import type { PersistentBudgetReservation, TriggerRecord, TriggerEffect, PromptText, PromptMeta, BulkWriteEffect, BulkTriggerEffect } from '../types/index.js';
import { admittedTriggerTier, WATCH_OVERRIDE_REFUSAL, watchPolicyRefusal, type RunCause } from './task-manager.js';
import { storedNotRunCause, type LimitStopRunCause, type NotRunNext } from './not-run-cause.js';
import type { LimitStop } from '../types/orchestration.js';
import { readRefusedCause, readsAskedNoOne, readsReleasable, type ReadRefusedReason } from './read-refused-cause.js';
import { overwriteHeldCause, type OverwriteHeldReason } from './overwrite-held-cause.js';
import { readAddressWrites } from './outbound-write.js';
import { flattenPrompt, offBoxPrompt, promptSegments } from './prompt-value.js';
import { maskSecretPatterns, maskEngineEnvSecrets } from './secret-store.js';
import { WORKER_PROMPT_SUFFIX } from './prompts.js';
import { persistentBudgetHeadroom, reservePersistentBudget, releaseReservation, getSessionCostCeiling, checkPersistentBudget, budgetNoteRef, admissionShortfall, budgetCapsToWaitFor, budgetCapSetByEnv, budgetCapIsOwn, capWay, type BudgetCapName, type CapWay } from './session-budget.js';
// Pure budget arithmetic, no I/O. It lives under src/server/ because the HTTP
// handler was its first consumer; src/core/ is the better home now that there
// are two. `src/core/config.ts` already imports across the same seam, so this
// is precedented rather than novel.
import { WallClockBudget } from '../server/wall-clock-budget.js';
import type { AbortScope } from '../types/config.js';
import { lockedTierSlots } from './config.js';
import { WORKFLOW_STOPPED_ERROR, WORKFLOW_QUESTION_THREAD_DELETED_ERROR } from '../orchestrator/workflow-stop.js';
import { WORKFLOW_ENDED_MID_RUN_ERROR, workflowRunsAs } from '../orchestrator/run-source.js';
import { runStepIds, stepRunNames, storedStepOrder } from '../orchestrator/step-id.js';
import { failedRunBody } from './escalation-failure.js';
import { asksOnlyViaAskUser } from '../orchestrator/human-in-the-loop.js';
import { WorkflowQuestions, questionMandate } from './workflow-questions.js';
import { WEBHOOK_AWAITS_STAMP_REASON, workflowAwaitsStampResult, workflowStampStateOf } from './workflow-stamp.js';
import { compose, engineText, renderFence } from './data-boundary.js';
import { openRunGroup } from './run-group.js';
import { collectingMemberNotes, currentMemberNotes, currentMemberNotesIn, memberNotesRepeat, runCollectingMemberNotes, withMemberNotes } from './member-connection-notes.js';

/** The canonical "the human did not answer" value. Spelled the same in
 *  `http-api.ts` (which calls it "the canonical skip marker") and in
 *  `onboarding-promotion.ts` (`ONBOARDING_SKIP_MARKER`), and recognised by
 *  `ask-user.ts`. It is one more literal copy of a marker spelled out in several
 *  places, engine and web UI alike; every copy must stay spelled the same. */
const DISMISSED_ANSWER = '__dismissed__';

/** Above this many waiting triggers in one tick, one summary replaces the single reminders. */
const CONSENT_REMINDER_BATCH = 3;

/** What a stop ends a run with: lynox's own sentence (`RunAbortedError`'s default), never a run's words. */
const runAbortedText = (): string => new RunAbortedError().message;

/**
 * The reminders for the triggers whose reminder a tick just claimed.
 *
 * The headline is the engine's own sentence, never the trigger's title: an unconfirmed
 * `run_agent` trigger is typically one an agent wrote, possibly after reading outside
 * content, and a push headline is the line an owner acts on without opening anything. The
 * title goes into the body through {@link reminderTitle}, beside where to review the trigger
 * — the wording says to look before confirming, not to confirm. The whole body stays within
 * {@link REMINDER_BODY_MAX}, the shortest cut a channel applies (web push), so the review
 * pointer and the outside-content note survive a title of any length. More than
 * {@link CONSENT_REMINDER_BATCH} at once (the first tick after an upgrade, say) become one
 * summary, so a backlog does not arrive as a burst.
 */
export function consentReminderMessages(
  triggers: readonly TriggerRecord[],
  notices: WorkerNotices = WORKER_NOTICES.en,
): NotificationMessage[] {
  if (triggers.length === 0) return [];
  if (triggers.length > CONSENT_REMINDER_BATCH) {
    return [{
      title: notices.consentManyTitle(triggers.length),
      body: notices.consentManyBody,
      priority: 'normal',
    }];
  }
  return triggers.map((t) => {
    return {
      title: notices.consentOneTitle,
      body: notices.consentOneBody(reminderTitle(t.title), storedUntrustedCause(t.created_untrusted) !== 'none'),
      taskId: t.id,
      priority: 'normal' as const,
    };
  });
}

/** Web push cuts a body at 240 characters (`web-push-channel.ts`); nothing longer may matter. */
export const REMINDER_BODY_MAX = 240;
const REMINDER_TITLE_MAX = 80;

/**
 * A trigger title as the reminder quotes it: one line, without the characters that could
 * make agent-written text read as the engine's — double quote marks and their look-alikes
 * that would visibly close the quote around it, bidi controls that reorder what follows,
 * invisible format characters, C0/C1 controls, lone surrogates — and cut to {@link REMINDER_TITLE_MAX} UTF-16 units on a code-point
 * boundary, so an emoji is never split.
 */
/** Half of a surrogate pair with no other half (no `u` flag: it has to see code units). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const REMINDER_TITLE_STRIP = new RegExp(
  '['
  // double quote marks and their look-alikes, which could close the quote around the title
  + '"\\u201C\\u201D\\u201E\\u201F\\u2033\\u2036\\u275D\\u275E\\u301D\\u301E\\u301F\\uFF02\\u02DD'
  // bidi embeddings, overrides, isolates and marks, which reorder or hide what follows
  + '\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F\\u061C'
  // zero-width and invisible format characters, and the tag block
  + '\\u200B-\\u200D\\u2060\\uFEFF\\u{E0000}-\\u{E007F}'
  + ']|\\u2019{2,}',
  'gu',
);

export function reminderTitle(title: string): string {
  const cleaned = collapseToSingleLine(title.replace(LONE_SURROGATE, '').replace(REMINDER_TITLE_STRIP, ''));
  if (cleaned.length <= REMINDER_TITLE_MAX) return cleaned;
  // Measured in UTF-16 units, as the channel's cut measures — an emoji counts twice — but
  // cut only between code points.
  let out = '';
  for (const point of cleaned) {
    if (out.length + point.length > REMINDER_TITLE_MAX - 1) break;
    out += point;
  }
  return `${out}\u2026`;
}

/** What a scheduled workflow run records when its question was withdrawn with the deleted chat it was asked in. */
export const THREAD_DELETED_RESULT = 'Workflow ended without an answer: the conversation its question was asked in was deleted, and that was the only place to answer it';
/**
 * Whether a parked trigger is due on its own schedule at `now`: a cron or a watch whose next run
 * has come. A one-shot is not: its one run is the one that asked. A next run that cannot be read
 * counts as due, so such a row runs as it did before. A shutdown that keeps a waiting run's
 * question for the next process normally records the run's end, and with it the schedule's next
 * time (`recordTaskRun` withholds only the status of a parked row; a run started by hand keeps
 * the time it had), but only when the run unwinds before the stores close: `Engine.shutdown`
 * does not wait for it. A run that does not get there, or a crash, leaves the time that started
 * the run: a cron or a watch then reads as due here and runs as before, without the answer.
 */
export function dueOnItsOwn(trigger: Pick<TriggerRecord, 'schedule_cron' | 'watch_config' | 'next_run_at'>, now: number): boolean {
  if (!trigger.schedule_cron && !trigger.watch_config) return false;
  if (trigger.next_run_at === null || trigger.next_run_at === undefined) return true;
  const at = Date.parse(trigger.next_run_at);
  return Number.isNaN(at) || at <= now;
}


const DEFAULT_INTERVAL_MS = 60_000; // 1 minute

/** Every effect that runs a bulk run: what `stopBulkTasks` stops when bulk runs go off. A record
 *  over the union, so an effect added to `BulkTriggerEffect` does not compile until listed here. */
const BULK_EFFECT_KEYS: Record<BulkTriggerEffect, true> = { bulk_apply: true, bulk_undo: true, bulk_preview: true, bulk_judge: true };
const BULK_EFFECTS: ReadonlySet<string> = new Set(Object.keys(BULK_EFFECT_KEYS));
/** The bulk effects that write ({@link BULK_LEASE_TTL_MS}). A record over the union, so an effect
 *  added to `BulkTriggerEffect` does not compile until it is decided here. */
const SHORT_LEASE_KEYS: Record<BulkTriggerEffect, boolean> = { bulk_apply: true, bulk_undo: true, bulk_preview: false, bulk_judge: false };
const SHORT_LEASE_EFFECTS: ReadonlySet<string> = new Set(Object.keys(SHORT_LEASE_KEYS).filter((k) => SHORT_LEASE_KEYS[k as BulkTriggerEffect]));

/**
 * The run lease (engine.db v16): a running trigger renews it every heartbeat, and a lease
 * not renewed for {@link LEASE_TTL_MS} lapses. The heartbeat is a timer, not a hook per
 * tool call — one LLM turn may take ~40 minutes with its retries, and `ask_user`,
 * `spawn_agent` and `run_workflow` are unbounded. A timer cannot fire while synchronous
 * work blocks the event loop (`bash` ran `execSync` until it ran its command asynchronously),
 * which is why the lease is long, except a bulk write's ({@link BULK_LEASE_TTL_MS}). A lease
 * that lapses under a live run is reported as
 * interrupted by whichever process finds it, and the run is not started a second time —
 * except for an effect that resumes after loss ({@link RESUMES_AFTER_LOSS}), which another
 * process then runs beside the live one. A bulk run's per-target claim keeps the two apart:
 * a run stalled long enough to lose its lease has stale target claims too, and the other
 * process may take its targets over. Once the stalled run runs again it sends no further write
 * to a target taken from it and records nothing on it (`BulkLedger.renewClaim`); a send it had
 * already started when it stalled can still land. A bulk write run records nothing at all once
 * another process holds its lease: every record holds the lease in the same statement
 * (`BulkLease`), and the loop ends without booking its trigger. A run whose lease lapsed with
 * nobody taking it over still holds it, and writes on.
 */
const LEASE_HEARTBEAT_MS = 30_000;
/**
 * How long before the end it wrote the gate before a tool call stops trusting a lease without
 * asking the store (`#leaseGate`): another process takes the lease by its own clock, and the two
 * clocks may differ. It covers a difference below this margin only; processes sharing one store
 * file usually share a clock. Nor does it cover a call that stalls after the gate let it go.
 */
const LEASE_CLOCK_MARGIN_MS = 5_000;
const LEASE_TTL_MS = 15 * 60_000;
/**
 * The run lease of a bulk write ({@link SHORT_LEASE_EFFECTS}: apply and undo): four heartbeats,
 * so a write whose process died is taken over within minutes, not after the long lease. A live
 * write loop can lose it too, when anything in its process blocks the event loop longer (its own
 * pass, about 2 s for 5000 targets; a backup's synchronous copy, about 22 s for a 500 MB
 * database; both measured locally). Such a loop sends and records nothing more: each send renews
 * its target's claim under the lease right before the request leaves (`BulkLedger.markSent`),
 * and each record holds the lease in the same statement. The read phase (preview, judge) keeps the long lease:
 * its reads, claims and paid calls are not fenced on the lease, so a short one would only let two
 * processes run it side by side.
 */
const BULK_LEASE_TTL_MS = 4 * LEASE_HEARTBEAT_MS;
/** What a run the engine lost mid-way reads as — a RESULT; its run status is `interrupted`,
 *  the schedule's status `failed`. */
/** How long an event that did not run keeps its values. Nothing runs it again today. */
const EVENT_VALUES_KEPT_MS = 30 * 24 * 60 * 60_000;
/** What the owner is told of an event that was not run, or whose run did not complete: lynox's own sentences. */
// The stored English sentences live with their German ones (`worker-notices.ts`); exported here as before.
export {
  EVENT_HOLD_NOT_STARTED, EVENT_CAP_NOT_STARTED, EVENT_HOOK_NOT_STARTED, EVENT_TRIGGER_NOT_LIVE, EVENT_SHOP_MOVED, EVENT_VALUES_UNREADABLE, EVENT_MAPPING_REFUSED, EVENT_READ_REFUSED, EVENT_READ_REFUSED_AND_FAILED, EVENT_READ_LEFT_OUT, EVENT_READ_LEFT_OUT_AND_FAILED, EVENT_OVERWRITE_HELD, EVENT_OUTCOME_UNKNOWN,
  WEBHOOK_ASKS_RESULT, PLAN_OF_ANOTHER_RESULT, PLAN_RUN_UNRECORDED_RESULT, RESUMED_RUN_NOT_CONTAINED, resumedRunNotContained,
};
export const EVENT_RUN_FAILED = EVENT_RUN_FAILED_EN;
/**
 * What a push from a contained run says instead of the run's own text (`errorTextReduced`): the
 * run may have read a connected store, its result or question may carry what the store returned,
 * and a push leaves the instance. The text stays in the chat the push opens (ux U-088). "may":
 * a container whose state is unknown is reduced too.
 */
export const CONTAINED_RESULT_PUSH = WORKER_NOTICES.en.containedResult;
export const CONTAINED_QUESTION_PUSH = WORKER_NOTICES.en.containedQuestion;
/** The question a mail lists under the body, which already gives the reason. */
export const CONTAINED_QUESTION_INQUIRY = WORKER_NOTICES.en.containedQuestionInquiry;
export { EVENT_STOPPED } from './worker-notices.js';

/** The mapped values the ledger kept for an event, or none. */
function eventValues(valuesJson: string | null): Record<string, string | number | boolean> {
  if (valuesJson === null) return {};
  try {
    const kept = JSON.parse(valuesJson) as { values?: unknown };
    return kept.values !== null && typeof kept.values === 'object' ? kept.values as Record<string, string | number | boolean> : {};
  } catch {
    return {};
  }
}

/**
 * An event's outcome, as the run set it where it ended ({@link SlotEvent.outcome}); a run that
 * ended without setting one failed. A reason is kept to 500 characters. Nothing is read from
 * the trigger's row or from an error's wording.
 */
export function outcomeOfRun(entry: Pick<ActiveTask, 'event'>): EventOutcome {
  const set = entry.event?.outcome;
  if (set === undefined) return { state: 'failed', reason: 'The run ended without a recorded outcome.' };
  return set.state === 'done' ? set : { ...set, reason: set.reason.slice(0, 500) };
}

/** A failed event's reasons that are lynox's own sentences; kept beside the sentences (`worker-notices.ts`). */
export { CHAT_DELETED_RESULT, OWN_FAILURE_REASONS };
/** A failed event's reasons the owner hears of from the paused plan's notice (`plan-pause.ts`), once, where that notice covers the event (`pauseNoticeCovers`); otherwise the drain tells them. */
const TOLD_BY_PAUSE: ReadonlySet<string> = new Set([PLAN_ENDED_RESULT, ACCESS_ENDED_PAUSED_RESULT]);
/**
 * A failed event's reasons for a plan an erasure recorded (`erased-plans.ts`), told to no one: the
 * drain's push carries the plan's title, which is among the words the erasure deletes.
 */
const UNTOLD_ERASED: ReadonlySet<string> = new Set([ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT]);
/**
 * Marks a push that is not a run's end and so leaves while a store erasure overlaps the trigger's
 * run (`#pushOut`): a reminder, a question asked while the run goes on. Every other push is held
 * back by default; a source guard lists the calls that carry this mark.
 */
const NOT_RUN_END = 'not-run-end' as const;
/** How a notice of lynox's own names a plan: by `title`, or, `withheld`, neutrally. */
interface Said { readonly title: string; readonly withheld: boolean }
type SayNotice = (plan: Said) => Pick<NotificationMessage, 'title' | 'body'>;
/**
 * Marks a notice of lynox's own about a plan: the plan's name (`name`) and how the notice says it
 * (`say`). Never held back (`#pushOut`), so a notice the loop marks as told goes out; while a store
 * erasure may still find the shop in the plan's title, `#pushOut` has the notice said again with
 * the name withheld ({@link WorkerNotices.planNameWithheld}). Nothing in a notice is replaced, so
 * lynox's fixed sentences stay whole whatever the title is.
 */
interface OwnSentence { readonly ownSentence: string; readonly say: SayNotice }
const saidAs = (title: string): Said => ({ title, withheld: false });
/** A dropped event's reason that is not lynox's own, counted apart in the drain's summary. */
const WITHHELD_REASON = '';
const ownSentence = (name: string, say: SayNotice): OwnSentence => ({ ownSentence: name, say });
/** What a run a limit stopped has to report besides the stop (`#recordLimitStop`): for its stored
 *  result, the owner's push, and the push of the person it ran for. Each empty or opening with a newline.
 *  `refused`: the stored result's refused steps, per reader. */
interface LimitStopReport { readonly stored: string; readonly ownerLines: string; readonly grantLines: string; readonly refused?: RunRefusedLines | undefined }
/** The period a limit stop is told once in: the month for the monthly budget, the day otherwise
 *  (the start of the next one, `capResetAt`). */
const limitStopPeriod = (limit: LimitStop['limit'], now: Date): number => capResetAt(limit === 'monthly' ? 'monthly' : 'daily', now).getTime();
/** How each end of a run is recorded and announced (`recordAndNotify`). */
const RUN_END_LOOK = {
  success: { status: 'success', mark: '\u2713', priority: 'normal' },
  failed: { status: 'failed', mark: '\u2717', priority: 'high' },
  halted: { status: 'halted', mark: '\u23F8', priority: 'normal' },
  /** A run that finished and noted member-connection lines: recorded as halted, so the same
   *  refusal is not pushed again (`memberNotesRepeat`), but nothing waits, so no ⏸ (U-420). Its
   *  title leads with `titleWithNote`, since ⚠ also marks an interrupted run. */
  noted: { status: 'halted', mark: '\u26A0', priority: 'normal' },
  interrupted: { status: 'interrupted', mark: '\u26A0', priority: 'high' },
  /** A run kept from starting because someone it depends on has lost access: no retry, since
   *  a retry would meet the same end. Not the owner's stop, so it says its own reason. */
  stopped: { status: 'stopped', mark: '\u23F9', priority: 'high' },
  /** A run that never started: the spending cap or a check before the run did not let it
   *  begin. Not a success and not a failure; the title says it did not run. */
  not_run: { status: 'not_run', mark: '\u26A0', priority: 'normal' },
  /** A workflow run a spending limit stopped after some of its steps: not a failure, so no ✗, no
   *  high priority and no escalation thread; ⚠ as a run that did not start. */
  limit_stopped: { status: 'limit_stopped', mark: '\u26A0', priority: 'normal' },
} as const;
/**
 * Per effect: does a run continue where a lost run stopped without repeating anything that
 * run already did? Only then may a lost run be started again. Every effect has to answer —
 * `satisfies` makes a new effect type a compile error until it does, so the question
 * cannot be skipped by whoever adds the next one — and the answer is `false` unless the
 * effect is shown to repeat nothing. A bulk run claims each target once
 * (`BulkLedger.claimTarget`), and its preview skips the targets it has already read.
 * `bulk_judge` skips targets with a verdict and claims each one before its call is paid
 * (`BulkLedger.claimJudge`): a run started again after a loss pays at most one more call per
 * target whose claim expired (PRD bulk-loop §3.1).
 */
const RESUMES_AFTER_LOSS = {
  run_workflow: false,
  run_agent: false,
  backup: false,
  notify: false,
  bulk_apply: true,
  bulk_undo: true,
  bulk_preview: true,
  bulk_judge: true,
} as const satisfies Record<TriggerEffect, boolean>;
/**
 * Per effect: does a run stop when its heartbeat finds its lease held by another process or by
 * nobody? A model run (`run_agent`) does, except a watch's (see the heartbeat), and a workflow run
 * does, by a stop of its own (`ActiveTask.leaseStop`): its steps do not end on the run's abort, and
 * its questions read that abort as a teardown. Every other effect is not stopped here. A bulk run's sends and records hold the lease
 * themselves, per target (`BulkLedger`), and it may be resumed beside this one
 * ({@link RESUMES_AFTER_LOSS}); a backup writes a local file and is booked even when another
 * process took its lease; a notice is one push. Every effect has to answer, as in
 * {@link RESUMES_AFTER_LOSS}.
 */
const STOPS_ON_LOST_LEASE = {
  run_workflow: true,
  run_agent: true,
  backup: false,
  notify: false,
  bulk_apply: false,
  bulk_undo: false,
  bulk_preview: false,
  bulk_judge: false,
} as const satisfies Record<TriggerEffect, boolean>;
/** Whether the heartbeat stops `task`'s run when it finds the lease gone ({@link STOPS_ON_LOST_LEASE}, a watch's not). */
export function stopsOnLostLease(task: Pick<TriggerRecord, 'effect' | 'source'>): boolean {
  return STOPS_ON_LOST_LEASE[task.effect] && task.source !== 'watch';
}
const MAX_TASK_RESULT_CHARS = 4000; // truncate for notifications
const DEFAULT_TASK_TIMEOUT_MS = 5 * 60_000; // 5 minutes per task execution
// Per-run ceiling on a watch's change-analysis session — it is a single
// summarization turn, so a low cap bounds runaway LLM spend on a misbehaving
// watch (e.g. a page that changes every tick) without affecting normal use.
const WATCH_ANALYSIS_MAX_USD = 0.5;
const WORKER_MAX_ITERATIONS = 30; // cap agent loops per background task (cost control)
// Per-run cost ceiling on a standard/scheduled background task. executeWatch
// already caps its analysis turn at WATCH_ANALYSIS_MAX_USD; executeStandard runs
// a full autonomous task (up to WORKER_MAX_ITERATIONS loops) and previously had
// NO cost guard, so a runaway loop could burn unbounded LLM spend on a single
// unattended run. $15 is generous for a legitimate multi-step task yet well under
// the $50 interactive session ceiling. Doubles as the reservation estimate below.
const WORKER_MAX_COST_USD = 15;

/** Where the owner changes the limit per run on this instance (`capWay`). */
function runLimitWayHere(): CapWay {
  return capWay('session', isHostedInstance(readEnvAlias('LYNOX_BILLING_TIER')));
}

/**
 * Whether the owner can raise these caps under Settings → Limits: where the owner's own value is
 * the cap that holds (up to the ceiling), on every tier, a managed plan included; and on a
 * self-hosted instance where no environment variable sets a ceiling.
 */
function canRaiseBudget(caps: readonly BudgetCapName[]): boolean {
  const tier = readEnvAlias('LYNOX_BILLING_TIER');
  return caps.every(cap => budgetCapIsOwn(cap) || (!isHostedInstance(tier) && !budgetCapSetByEnv(cap)));
}
/**
 * The least headroom a scheduled run is started with.
 *
 * ⚠ A SETTING, not a measurement, and it prints in the log beside the figure it was
 * compared against so a reader can judge it.
 *
 * ⚠ AND ITS JUSTIFICATION IS NOT WHAT AN EARLIER VERSION OF THIS COMMENT CLAIMED. That
 * one said a run granted less than this "cannot finish a turn and record it", which has
 * the mechanism backwards: `CostGuard.recordTurn` books a turn's usage and only THEN
 * compares against the cap, and nothing checks before the call — so a run always
 * completes its first turn whatever it was granted, and a cold first turn costs more
 * than this floor on every model tier in `models.ts` bar the cheapest. The floor does
 * not separate "can run" from "cannot"; it bounds how small a breach we are willing to
 * book, and keeps the day's last cents from buying a run that stops immediately.
 *
 * A figure derived from the run's resolved model pricing would be more precise than
 * this constant.
 */
const MIN_VIABLE_RUN_USD = 0.05;
/**
 * How often a still-deferred task says so again.
 *
 * The admission runs every tick (one minute by default), so logging every deferral
 * would write 1440 lines a day per task — invisible in the same way silence is. The
 * first deferral and the resolution are logged immediately; in between, at most one
 * line per this interval. The `Missed run` log above uses the same shape for the same
 * reason.
 */
const DEFER_RELOG_MS = 10 * 60_000;
/**
 * How long a one-shot stopped inside its run waits before it is due again, when there is no
 * cap reset to wait for: a check before the run refused it, or spend could not be checked.
 */
const NOT_RUN_RETRY_MS = 60 * 60_000;
/**
 * How long only other runs in flight may hold a trigger back at admission before the owner is
 * told. Not the lease's lifetime: the heartbeat renews the lease, so it does not bound a run, and
 * healthy runs (a question to the owner, a workflow, a long turn) take longer than it.
 */
const WAITING_FOR_OTHERS_MS = 60 * 60_000;
/** The most triggers each per-trigger memory of a run that did not start holds before it is cleared. */
export const NOT_RUN_KEYS_MAX = 1024;
// Hard ceiling on a watch target's response body. The 30s fetch timeout bounds
// TIME, not BYTES — a hostile/misconfigured watch URL streaming multi-GB within
// the window would buffer the whole body into memory and OOM the worker. 10 MB
// is far above any real HTML page; the signal extractor caps further at 256 KB.
const WATCH_MAX_BODY_BYTES = 10 * 1024 * 1024;
/** How long a watch waits for its page. */
const WATCH_FETCH_TIMEOUT_MS = 30_000;
/** How much of a watch's last summary is kept with its baseline and handed to the next change. */
const WATCH_SUMMARY_CHARS = 2000;

/**
 * Reduce a fetched HTML page to a stable visible-content signal for change
 * detection. Hashing raw HTML makes a watch fire on every <script> nonce, CSP
 * token, build-id or timestamp churn even when nothing the user cares about
 * changed (the mistral.ai/news watch fired its analysis LLM daily for ~$0.25
 * on byte-churn alone). Stripping <script>/<style>/<noscript>/<meta>/<link>/
 * comments and collapsing whitespace leaves the visible text + <title> — what
 * "did the page change" actually means. An optional bare-tag `selector` (e.g.
 * "main", "article") narrows to the first matching region; #id/.class selectors
 * need a DOM parser and fall back to whole-page text.
 *
 * Detects visible-text + title changes; attribute/link-only changes (e.g. an
 * href version bump) are intentionally NOT detected (including attributes would
 * re-introduce the nonce/data-* churn this exists to remove). Input is
 * length-capped + quantifiers bounded because it runs on untrusted page bytes.
 * Exported for unit testing.
 */
export function extractWatchSignal(html: string, selector?: string): string {
  // Cap before any regex — this runs synchronously on the WorkerLoop over an
  // untrusted, uncapped fetched body; an unbounded tag-strip is O(n^2) on a
  // page of unclosed '<' and would hang the loop. 256 KB is far more HTML than
  // a content page a watch cares about.
  const MAX_INPUT = 256 * 1024;
  let s = (html.length > MAX_INPUT ? html.slice(0, MAX_INPUT) : html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]{0,2000}>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]{0,2000}>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]{0,2000}>[\s\S]*?<\/noscript>/gi, ' ')
    // <meta>/<link> are the churn-heavy head elements (CSP nonces, preload
    // hashes, csrf). Drop them but KEEP <title> (a title change is real).
    .replace(/<(?:meta|link)\b[^>]{0,2000}>/gi, ' ');
  // Best-effort region narrowing for a bare-tag selector (the common
  // "watch the article list" case). Nested same-name tags aren't handled —
  // it falls back to the whole body, which the text-strip below still
  // stabilises. #id / .class selectors need a real DOM parser (follow-up).
  if (selector) {
    const tag = selector.trim().toLowerCase();
    if (/^[a-z][a-z0-9]{0,40}$/.test(tag)) {
      const m = new RegExp(`<${tag}\\b[^>]{0,2000}>([\\s\\S]*?)</${tag}>`, 'i').exec(s);
      if (m && m[1]) s = m[1];
    }
  }
  // Strip exotic separators/control chars (NEL/U+2028/U+2029/C0/C1) the `\s+`
  // collapse below would otherwise leave on this attacker-controlled page text
  // before it is framed into the analysis LLM prompt — the same hardening #796
  // applies to the user's own message text. (`\s` already covers space/tab/LF/
  // CR/U+2028/U+2029 but NOT NEL or the rest of C0/C1.)
  return stripUntrustedSeparators(
    s
      // Bounded tag length keeps this linear instead of O(n^2) on '<' spam.
      .replace(/<[^>]{0,1000}>/g, ' ')
      .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Who started a run, and whom its plan acts for, as the run holds it. */
export interface RunStarterSlot {
  starter?: RequestPrincipal | undefined;
  planOf?: RequestPrincipal | undefined;
  /** The status `#recordRun` last recorded for this run, read by the end row of its trail. */
  ended?: RunEndStatus | undefined;
  /** The member-connection lines this run noted, for a record made outside its context (the catch). */
  memberNotes?: ReadonlySet<string> | undefined;
  /** The event a webhook run is for ({@link SlotEvent}); its outcome is set as the run ends. */
  event?: SlotEvent | undefined;
  /** Stopped because a mandate its plan depends on ended, or its plan was paused (`plan-pause.ts`). */
  accessEnded?: boolean | undefined;
  /** Stopped because the chat it ran in, or asked its question in, was deleted (`stopChatRuns`): recorded so, told to nobody. */
  chatDeleted?: boolean | undefined;
  /** Recorded as a paused plan's run: the schedule kept, and the tick tells the owner. */
  endedPaused?: boolean | undefined;
  /** The run's effect. A bulk run's end is booked only under its run lease (`#recordRun`). */
  effect?: string | undefined;
  /**
   * The run parked its trigger on a question, or tried to: from then on its end is booked only
   * under its run lease (`#recordRun`), as a bulk run's is. While it waited, another process may
   * have taken it for lost and recorded it (the tick's lost-wait sweep). Set at the park, whether
   * the park took or not, and never cleared for the rest of the run.
   */
  leaseFenced?: boolean | undefined;
  /** The run no longer holds its lease, so nothing of its end is booked or told from here (`#recordRun`). */
  displaced?: boolean | undefined;
  /**
   * The run history id (`runs.id`) of the model run this run made (`Session.lastRunId`): set when
   * an agent's or a watch's session run returns or throws, and booked with the run's end as the
   * trigger's `last_agent_run_id` (`#recordRun`). Absent for a run that made none.
   */
  agentRunId?: string | undefined;
}

/** What recording a run's end did (`WorkerLoop.#recordRun`). */
interface RunBooked { readonly retry: boolean; readonly displaced: boolean }

/** A grant's fixed run-end sentence, with each send the run refused as a line under it. */
function withRefusedLines(sentence: string, refused: string | null): string {
  return refused === null ? sentence : `${sentence}\n${refused.split('\n').map((l) => `\u2022 ${l}`).join('\n')}`;
}

/** A pass's halt reason for `recordAndNotify`, so its end is told by the reason it was said with. */
function haltOf(outcome: { readonly haltReason?: string }): { readonly haltReason: string } | undefined {
  return outcome.haltReason === undefined ? undefined : { haltReason: outcome.haltReason };
}

/**
 * The reason a question is closed with when the run that asked it was lost: whether a schedule
 * (a cron or a watch) runs the plan again, or nothing does.
 */
export function lostRunReason(task: Pick<TriggerRecord, 'schedule_cron' | 'watch_config'>): PromptClosedReason {
  return task.schedule_cron || task.watch_config ? 'run_lost_scheduled' : 'run_lost_one_shot';
}

/** What a run's end is recorded as (`TaskManager.recordTaskRun`). */
export type RunEndStatus = 'success' | 'failed' | 'timeout' | 'stopped' | 'halted' | 'interrupted' | 'not_run' | 'limit_stopped';

/** Per-task execution context available via AsyncLocalStorage. */
export interface WorkerTaskContext {
  taskId: string;
  taskTitle: string;
  taskType: string;
  startedAt: number;
  /** The running entry's starter, captured: `stop()` clears the map, and a writer that
   *  looked the entry up again after a shutdown would find nothing. */
  run?: RunStarterSlot | undefined;
}

/**
 * The event a webhook run is for. A run of a due trigger has none,
 * and then nothing in its frame differs: the event is read at two places only, the workflow's
 * inputs and the outcome written before the lease is given up.
 */
export interface SlotEvent {
  readonly eventId: string;
  readonly attemptId: string;
  /** The values mapped out of the event, as the ledger kept them. */
  readonly values: Readonly<Record<string, string | number | boolean>>;
  /** Every parameter the trigger's mapping fills, whether this event had a value for it or not. */
  readonly mappedNames: readonly string[];
  /**
   * How the run ended for the event, set where it ended: `dropped` by a refusal before
   * the workflow ran that holds until the owner acts, otherwise `done` or `failed` from the
   * runner's own result. The first one set stands. Never read back from the trigger.
   */
  outcome?: EventOutcome | undefined;
  /** Writes the event's outcome. Called before the lease is given up. */
  settle(entry: ActiveTask): void;
}

/** Set the outcome of a webhook run's event once; a later end does not overwrite it. */
function endEvent(slot: RunStarterSlot | undefined, outcome: EventOutcome): void {
  if (slot?.event !== undefined && slot.event.outcome === undefined) slot.event.outcome = outcome;
}

/** Active task state: abort control, the PAUSABLE execution deadline, and the
 *  store id of the prompt this task is currently parked on. */
export interface ActiveTask {
  controller: AbortController;
  /** The bulk run a bulk effect works on: where `stopTask` records the owner's stop of a write run. */
  bulkRunId?: string | undefined;
  /** The event this run is for, when the webhook drain started it ({@link SlotEvent}). */
  event?: SlotEvent | undefined;
  /** The member-connection lines the run noted, set at its dispatch (`RunStarterSlot.memberNotes`). */
  memberNotes?: ReadonlySet<string> | undefined;
  /** The key of the run's trail (`plan_run`), set once its start row is written; a plan's run only. */
  planRun?: string | undefined;
  /**
   * The run's effect, so a stop that reaches nothing can say what it was.
   *
   * Read as a plain string for the same reason the dispatch switch reads it that way:
   * the column is TEXT and a value the union does not know is possible at runtime.
   */
  readonly effect: string;
  /**
   * The run's session, so an owner has something to stop.
   *
   * ⛔ WHY THIS FIELD EXISTS, because the obvious alternative is wrong. Aborting
   * `controller` ends a WAIT, and a run whose handler reads it (`readsSignal`); an AGENT
   * turn is not one of those readers. A task that is COMPUTING in a session observes
   * none of them, so a stop route built on the controller alone would answer
   * 200 while the run carried on — which is exactly what the register row prescribed
   * before it was refuted. Ending a computing run needs `session.abort()`.
   *
   * ⚠ `undefined` until the run reaches the point where it creates its session — and
   * for every effect that never creates one. That list is NOT "bulk, backup, reminder",
   * which is what this comment said while the measurement two screens down was about
   * the effect it omitted: `createSession` has exactly two call sites in this file
   * (`executeStandard`, `executeWatch`), so **`run_workflow` has no session either**.
   * Its handle is the signal instead: `executePipeline` hands the run a stop it reads
   * before each step and a scope whose step agents the stop aborts. `stopHandleOf`
   * reports that rather than leaving the route to claim a stop it cannot deliver.
   */
  session?: Session | undefined;
  /**
   * Set ONLY by `stopTask` — never by the execution deadline, never by `stop()`.
   *
   * ⛔ All three abort the same controller, so `signal.aborted` cannot tell them apart,
   * and the difference is what the run gets RECORDED as: an owner's stop is not a
   * failure and must not be retried. Reading the signal instead of this flag would
   * have made a deadline expiry look like a stop, which is the same conflation in the
   * other direction.
   */
  stopRequested?: boolean | undefined;
  /**
   * A stop of a bulk write run whose mark the ledger refused (`stopTask`): the loop of this run in
   * this process stops on it as on the mark. Per run start, so a later run start never meets it; a
   * resume given while this run start still writes is stopped by it, as the in-process stop always did.
   */
  stopMarkFailed?: boolean | undefined;
  /** See {@link RunStarterSlot.accessEnded}. */
  accessEnded?: boolean | undefined;
  /** See {@link RunStarterSlot.chatDeleted}. */
  chatDeleted?: boolean | undefined;
  /**
   * The chat a run picking up an answer continues in, set when that is decided (`continueIn`),
   * before its session exists: a delete of that chat finds the run by this (`stopChatRuns`).
   */
  continueThreadId?: string | undefined;
  /**
   * The chat a `run_workflow` run asks its owner in (`#workflowQuestions`, the run's id): the run
   * has no session, so a delete of that chat finds the run by this (`stopChatRuns`).
   */
  questionThreadId?: string | undefined;
  /** See {@link RunStarterSlot.endedPaused}. */
  endedPaused?: boolean | undefined;
  /** See {@link RunStarterSlot.leaseFenced}. */
  leaseFenced?: boolean | undefined;
  /** See {@link RunStarterSlot.displaced}. */
  displaced?: boolean | undefined;
  /**
   * Until when this loop knows the run's lease to be its own (epoch ms): the end it wrote with
   * the last renewal that succeeded. Up to {@link LEASE_CLOCK_MARGIN_MS} before it no other process
   * can take the run, so the gate before a tool call reads nothing then (`#leaseGate`). Unset until
   * the first renewal, and again once the frame gave the lease back; infinite once a renewal found
   * the plan gone, so the gate does not ask again.
   */
  leaseUntil?: number | undefined;
  /**
   * The gate before a tool call refused once (`#leaseGate`), or the run's frame gave its lease back:
   * every further call of the run is refused too. Never cleared for the rest of the run.
   */
  leaseGateClosed?: boolean | undefined;
  /**
   * Aborted by `stopTask` and by nothing else — the owner's stop as a signal of its own.
   *
   * ⛔ Why not a listener on `controller`: the execution deadline aborts that controller
   * too, and an abort event fires ONCE per signal. A run past its deadline had used up the
   * event before the owner asked, so a listener waiting for the owner's abort never heard
   * it and the run carried on behind a 202. A signal only the owner aborts has no such
   * order to lose.
   */
  ownerStop: AbortController;
  /**
   * Aborted when a workflow run no longer holds its lease, or cannot tell (`#endForLostLease`): the
   * run ends before its next step and its steps in flight end, as on the owner's stop. Not the
   * controller: a workflow's questions read its abort as a teardown and would wait for ever.
   */
  leaseStop?: AbortController | undefined;
  /** Store id of the prompt this task is parked on; undefined while computing. */
  pendingPromptId?: string | undefined;
  /**
   * This RUN is being torn down — the process is going away, so a question it is parked
   * on must outlive it rather than be drained.
   *
   * ⛔ Why a mark and not `outcome.status === 'aborted'` at the wait. The status says a
   * wait was cut short; it does not say BY WHOM, and the causes want opposite
   * bookkeeping: a teardown means the question must survive, while an owner's explicit
   * stop of a running task aborts the SAME controller and means the opposite — that run
   * is over because its owner ended it, so its question is moot. Keying on the status
   * would leave the second case's pending row and `waiting` trigger standing until a
   * sweep collected them.
   *
   * ⛔ AND IT LIVES ON THE ENTRY, not on the loop. A loop-level flag needed clearing in
   * `start()` for a loop that is stopped and started again — a line with no production
   * path (`Engine.shutdown()` drops the loop right after stopping it), so no test could
   * cover it, which is a line that ships uncertified for a case nobody has. Per run, the
   * state is fresh by construction: an entry is built per `executeTask` and never reused.
   *
   * ⚠ `stop()` has exactly one production caller, `Engine.shutdown()` (measured). That is
   * what makes the teardown case the common one rather than a corner: every managed
   * deploy takes this path.
   */
  tearingDown?: boolean | undefined;
  /**
   * A teardown kept this run's question for the next process (`keepsQuestionForNextProcess`):
   * the run is not over, its question stays answerable where the owner got it, and the run
   * tells its real end once the answer re-arms it. However this process's part then ends,
   * on the normal end path or in the catch, it pushes nothing (U-420). On the entry, not in the
   * run's closure, because the catch in `#runFramed` reads it too.
   * What this leaves: a question that is never answered ends in the expiry sweep, which records
   * the run failed and pushes nothing, as for any expired question; the owner reads it in the
   * run history.
   */
  questionKept?: boolean | undefined;
  /**
   * Only an answered question made this run due: the tick's re-arm set its next run to now, the
   * row was not due on its own schedule, and nobody started it by hand ({@link isStartedByHand}).
   * Read by `executeStandard` when it does not take that answer: the run then has nothing to do
   * and is recorded stopped with its schedule's own next run, instead of starting from scratch.
   */
  dueOnlyByAnswer?: true | undefined;
  /**
   * This run's handler polls `controller.signal` itself, so for it the controller IS a
   * stop handle.
   *
   * ⛔ Set at the HAND-OVER of the signal, never from a list of effect names. The
   * property is "something downstream reads this signal"; the effect name is a
   * correlate of it, and the two disagreed for as long as only `bulk_preview` was handed
   * the signal: `bulk_apply`/`bulk_undo`, one case clause away with the same word in
   * their name, were handed nothing. Each of the three bulk effects and `run_workflow`
   * now sets it in its own clause, beside the call that passes the signal on.
   */
  readsSignal?: boolean | undefined;
  /** Stop the execution deadline while parked on a human, and re-arm after.
   *  Human think-time must not consume the task's compute budget. */
  pauseDeadline: () => void;
  resumeDeadline: () => void;
  /**
   * Whether this run is a test run by hand (hand-run-door.ts), as decided at dispatch. The
   * tick's sweep and answer re-arm read it: a live test owns its question, and the row's
   * stamp may have changed since the test began.
   */
  handRun: boolean;
  /** Who started the run by hand, when a request did, or whose answered question it picked
   *  up after a restart; absent for a run the schedule fired. `POST /api/tasks/:id/stop`
   *  reads it (a mandate stops only a run it started, §3.13 E7), and so does `#recordRun`
   *  (no retry). */
  starter?: RequestPrincipal | undefined;
  /** The mandates this run's plan depends on — the one that shaped the schedule and the one
   *  that shaped the workflow it runs (`planMembers`), read once at dispatch. Every one of them
   *  must stay live for the run to go on: the sweep and the check before each turn stop the
   *  run when one ends. Empty for the owner's plan. It decides only whether the run may go on. */
  planMembers: readonly RequestPrincipal[];
  /** The mandate this run acts for (`planMembers(…).of`): set for every start of a plan a
   *  mandate shaped and the owner stamped — the schedule, "Run now" by the owner or by a
   *  mandate. The run is built for it (its tool lock, its name on every row), its questions
   *  carry it, and it may stop the run beside the starter. Absent for the owner's plan, and for
   *  a mandate's test run by hand of a plan not yet stamped: that run is the starter's own. */
  planOf?: RequestPrincipal | undefined;
  /** The status `#recordRun` last recorded for this run, read by the end row of its trail. */
  ended?: RunEndStatus | undefined;
}

/** What a stop would actually reach in the phase it arrives in. */
/** What `runTriggerNow` answers. `leaseUntil` on `already_running` is when the run lease runs
 *  out, the earliest a new run can start; absent when the store could not say.
 *  `awaiting_hand_test`: the open question was asked by a mandate's test run by hand, which only
 *  that mandate answers (`isHandTestQuestion`). `asker` and `askerGrant` are the question's
 *  `created_by` tag and `mandate_id`, so the caller can tell the tester from anyone else, a later
 *  grant for the same address included; `tester` is its address, for the line that names who
 *  the start waits for, absent when the tag carries none. */
export type RunTriggerNowOutcome =
  | { ok: true }
  | { ok: false; reason: 'already_running'; leaseUntil?: string }
  | { ok: false; reason: 'awaiting_hand_test'; asker: string; askerGrant: string | null; tester?: string }
  | { ok: false; reason: 'not_found' | 'awaiting_answer' | 'awaits_owner_stamp' | 'runs_on_events' | 'paused' };

export type StopHandle = 'wait' | 'session' | 'signal';

/**
 * The answer to a stop. Three cases, because a boolean cannot carry the one that
 * matters: the run is in flight and nothing in this phase reads an abort.
 */
export type StopOutcome =
  | { kind: 'not_running' }
  | { kind: 'requested'; via: StopHandle }
  | { kind: 'unstoppable'; effect: string };

/**
 * What, if anything, a stop would reach in THIS phase of THIS run.
 *
 * ⭐ Exported and pure because it is the route's decision, and the route must not
 * claim a stop it cannot deliver. `200 {stopped:true}` for a run nothing can interrupt
 * is fail-open with ceremony — the owner stops watching and the run keeps writing,
 * which for a `bulk_apply` means it keeps writing its targets. Of the seven effects,
 * TWO never have a handle (`backup`, `notify`: short, and each a single external write
 * that a stop could only cut in half), one has one only for part of its run
 * (`run_agent`, late on the watch path) and four have one throughout (`bulk_preview`,
 * `bulk_apply`, `bulk_undo`, `run_workflow`), so the honest answer is a case rather
 * than a flag.
 *
 * Precedence is MOST CERTAIN first, not most powerful:
 *  · `wait` — the run is parked on a prompt whose `waitForSettled` awaits this
 *    controller's signal, so the abort ends the wait. The only certain one.
 *  · `session` — `Session.abort()` reaches `Agent.send()`'s controller, which exists
 *    only while a send is in flight (`agent.ts` creates it at the top of `send`, nulls
 *    it in the `finally`), so before the first send and between sends there is nothing
 *    to abort. Inside a tool handler there IS — the handler runs within that `try`, so
 *    the abort lands and the run ends at the next provider call with `RunAbortedError`.
 *    The agent passes the abort on to the call (`CallSlot.abort`): a handler that hands
 *    that signal to its I/O (`http_request`, `bash` in the sidecar) ends now; any other
 *    runs to its end first. Either way a REQUEST and not a confirmation,
 *    which is why the route answers 202.
 *  · `signal` — the handler polls the signal and stops between units of work (a bulk
 *    target, a workflow step). What happens to the unit in flight depends on the effect:
 *    a bulk write finishes and records it, a preview's read is cut short, and a
 *    workflow's step agents are aborted at their next provider call.
 */
export function stopHandleOf(active: ActiveTask): StopHandle | undefined {
  if (active.pendingPromptId !== undefined) return 'wait';
  if (active.session !== undefined) return 'session';
  if (active.readsSignal === true) return 'signal';
  return undefined;
}

/**
 * The effects whose run reads no abort at any point (see the `switch (effect)` in
 * `executeTask`): a stop is refused for them as `unstoppable`, whatever their phase.
 *
 * ⚠ A list of effect names, which {@link stopHandleOf} avoids on purpose — it answers
 * the schedules view's question BEFORE a stop is tried ("offer one?"), where the handle
 * only exists once the run has reached it. It fails toward offering: an effect added
 * later and missing here gets a stop button whose click answers `unstoppable`, which is
 * the honest refusal, never a stop that claims to have landed.
 */
const EFFECTS_NO_STOP_REACHES: ReadonlySet<string> = new Set(['backup', 'notify']);

/**
 * Whether a parked run's question must outlive this process: it is being torn down AND
 * its owner has not stopped it.
 *
 * ⛔ The second half is what the two designs need from each other. A teardown keeps the
 * question so the next process can re-arm the run when the answer lands; an owner's stop
 * drains it because that run is over. A stop and a teardown can both reach one run before
 * its wait continues, and then the stop wins: keeping the question would let a later
 * answer restart the run its owner ended. Exported so the rule can be asserted without
 * driving a shutdown.
 */
export function keepsQuestionForNextProcess(active: ActiveTask | undefined): boolean {
  return active?.tearingDown === true && active.stopRequested !== true;
}

/** Access the current worker task context from anywhere in the async call chain. */
export const workerTaskStorage = new AsyncLocalStorage<WorkerTaskContext>();
registerRunScope(workerTaskStorage);

function startedByOther(run: RunStarterSlot | undefined): boolean {
  return run?.starter !== undefined && !isOwnerPrincipal(run.starter);
}

/**
 * Worst-case per-run cost used as the admission reservation — it must be an
 * UPPER BOUND on what the run can add to recorded spend, or the reservation
 * under-covers and parallel fire can still overshoot the cap. Each effect
 * reserves the ceiling its own enforcement actually guarantees:
 *  - run_agent (watch): the $0.50 analysis costGuard.
 *  - run_agent (standard): the $15 per-run costGuard (executeStandard).
 *  - run_workflow: NO per-run dollar cap of its own — a saved workflow is
 *    bounded only by the per-session ceiling (orchestrator per-step
 *    checkSessionBudget), so reserve that ceiling, not $15.
 * Non-money effects (backup/notify/reminder) reserve nothing and must never be
 * blocked by (or consume headroom from) the cap. Exported for direct testing.
 */
export function reservationEstimate(task: TriggerRecord): number {
  if (task.effect === 'run_agent') {
    return task.source === 'watch' ? WATCH_ANALYSIS_MAX_USD : WORKER_MAX_COST_USD;
  }
  if (task.effect === 'run_workflow') return getSessionCostCeiling();
  return 0;
}

/** Re-exported where it was born; it lives beside the tags it reads. */
export { mandateNeedsOwnerStamp };


/**
 * Whether a hand-run grant covers this trigger: only the proposal of the person who holds
 * it. The door lets the person who set up or last changed a proposal test it; it does not
 * let a mandate run what someone else wrote — the owner's own unstamped agent action least
 * of all, whose consent stamp the door would otherwise step over.
 *
 * And only an effect whose run can be a test: an agent run or a workflow. A reminder's run is a
 * notification on the owner's devices and a backup's run is a backup on the owner's disk; their
 * "test" is the real result, reached without the owner's stamp. An effect this list does not
 * name is refused, so a new effect starts closed (`HAND_TEST_EFFECTS`, hand-run-door.ts).
 */
export function handRunCovers(grant: HandRunGrant | null, t: { created_by?: string | undefined; edited_by?: string | undefined; effect: string }): boolean {
  if (grant === null) return false;
  if (!HAND_TEST_EFFECTS.has(t.effect)) return false;
  const lastParty = t.edited_by ?? t.created_by;
  return isMandateTag(lastParty) && lastParty === principalTag(grant.principal);
}

/**
 * An engine consent's options as a notification lists them: the keys in the owner's words. A door
 * is treated like other writes only from the owner's browser session (`/reply`), so a notification
 * never offers that key.
 */
function consentInquiryOptions(kind: ConsentKind, language: 'de' | 'en', action?: ConsentAction): string[] {
  return CONSENT_KEYS[kind].filter((key) => key !== 'allow-door').map((key) => (key === 'confirm' && action !== undefined ? CONSENT_ACTION_LABELS[language][action] : consentLabel(kind, key, language)));
}

/** The refusal notice of a run that ended by throwing, with the lines a person with access reads in
 *  its place, carried from the run to where the failure is recorded. */
const ORIGIN_NOTICE_OF_ERROR = new WeakMap<object, RunRefusedLines>();
/** The error of a workflow run that threw after a step was refused a page, with that cause: recorded
 *  with it and not tried again, since the retry would meet the same refusal and repeat the rest; or
 *  after it held an overwrite of existing table rows, which a retry would hold the same way. */
const HELD_CAUSE_OF_ERROR = new WeakMap<object, ReadRefusedReason | OverwriteHeldReason>();
/** The error of a workflow run that ended because it no longer held its lease: its run's id, so the
 *  trigger still names the run, and whether a retry would only meet the same refusal again. */
const LEASE_ENDED_OF_ERROR = new WeakMap<object, { readonly runId: string | undefined; readonly noRetry: boolean }>();

export class WorkerLoop {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false; // prevent overlapping ticks
  private readonly activeTasks = new Map<string, ActiveTask>();
  /**
   * Chats a delete in this process is erasing right now (`markChatDeleting`): a run of this process
   * picking up an answer from one goes to a new thread, as for a deleted chat, so nothing it writes
   * lands under that chat while the erasure runs. Another engine process does not see the mark;
   * once the delete committed, the thread store's own mark covers every process.
   */
  readonly #chatsDeleting = new Map<string, number>();
  /**
   * Triggers the tick's re-arm made due only because their question was answered: not due on a
   * schedule of their own (a one-shot, or a cron or watch whose next run is still ahead). The next
   * run of each takes its entry (`ActiveTask.dueOnlyByAnswer`). In this process only: after a
   * restart between the re-arm and the run, the run reads as due on its schedule, as before.
   */
  readonly #dueOnlyByAnswer = new Set<string>();
  /** Per schedule, the steps' digest it last told the owner it waits on (`#tellAwaitsStampOnce`). */
  readonly #awaitsStampTold = new Map<string, string>();
  /** The tier each held-back trigger was last told about (`#holdForLockedSlot`). */
  readonly #slotLockedTold = new Map<string, string>();
  /** The one-time door for a mandate's hand run. Private: its minter goes out once. */
  readonly #handRunDoor = new HandRunDoor();
  /**
   * Task id → when it was last SAID to be deferred for budget. Drives both halves of
   * the visibility rule: a task absent from here is at its first deferral and speaks
   * at once; one present speaks again only after {@link DEFER_RELOG_MS}; and removal
   * is the transition back, which also speaks once.
   */
  private readonly deferredSaidAt = new Map<string, number>();
  /**
   * Per trigger, the cause and period of the last run that did not start and was told
   * (`#recordNotRun`): the cap (or `hook`) and the day or month it counts in. A refusal that
   * comes again in the same period is not told again; a run that did run forgets it. In memory:
   * after a restart it is told once more.
   */
  readonly #notRunTold = new Map<string, string>();
  /** Per trigger, when a run that did not start was last said in the log (`#logDidNotRun`): an agent run stopped before the model, or a workflow run the runner's gates refused before its first step. */
  readonly #blockedSaidAt = new Map<string, number>();
  /**
   * Per trigger, since when only other runs in flight have held it back at admission, and when
   * they last did. A wait that was not refused for longer than two ticks (the trigger was paused,
   * deleted, or its event dropped) starts again rather than going on from its old start.
   */
  readonly #waitingSince = new Map<string, { since: number; last: number }>();
  /** Names this loop's runs in the lease column; another process's loop has its own. */
  private readonly leaseHolder = randomUUID();

  constructor(
    private readonly engine: Engine,
    private readonly notificationRouter: NotificationRouter,
    private readonly intervalMs: number = DEFAULT_INTERVAL_MS,
    private readonly taskTimeoutMs: number = DEFAULT_TASK_TIMEOUT_MS,
    /** The run lease's timing; only tests shorten it. `bulkTtlMs` is a bulk write's. */
    private readonly lease: { heartbeatMs: number; ttlMs: number; bulkTtlMs?: number | undefined } = { heartbeatMs: LEASE_HEARTBEAT_MS, ttlMs: LEASE_TTL_MS, bulkTtlMs: BULK_LEASE_TTL_MS },
  ) {}

  /** How long a run lease of this effect holds without a renewal. */
  #leaseTtl(effect: string | undefined): number {
    return effect !== undefined && SHORT_LEASE_EFFECTS.has(effect) ? (this.lease.bulkTtlMs ?? BULK_LEASE_TTL_MS) : this.lease.ttlMs;
  }

  /**
   * The hosts the owner was shown when stamping this trigger, which its run may read from without
   * asking: only while the trigger carries the very stamp this run was leased with. None for a
   * trigger without a stamp, a stamp written without a preview, or one that cannot be read.
   */
  #confirmedReadHosts(task: TriggerRecord): readonly string[] {
    if (!task.confirmed_at) return [];
    try {
      const row = this.engine.getRunHistory?.()?.getTriggerConfirmedHosts?.(task.id);
      if (row === undefined || row.confirmedAt !== task.confirmed_at) return [];
      return row.confirmedHosts ?? [];
    } catch {
      return [];
    }
  }

  /** Where a target this trigger's run sends to comes from, when its instruction does not count. */
  #triggerSendOrigin(task: TriggerRecord, instructionCounts: boolean): SendOrigin | undefined {
    if (instructionCounts) return undefined;
    const mandate = shownMandate(task);
    const setUpBy: TriggerSetUpBy = mandate !== undefined ? { kind: 'other', who: mandate.address }
      : task.created_by === principalTag(OWNER_PRINCIPAL) ? { kind: 'owner' }
        : { kind: 'unknown' };
    // A trigger from before its creator was recorded, nobody else's hand in it: its refusal points
    // the owner at "Confirm recipients" in the Triggers view (`recipient-confirm.ts`).
    return { kind: 'triggerRun', name: task.title, setUpBy, ...(recipientsConfirmable(task) ? { predatesRecord: true } : {}) };
  }

  /** The result lines for the sends this run refused, or null when it refused none. */
  #originRefusedNotice(task: TriggerRecord, refusals: readonly OriginRefusal[], name: string | null = task.title): string | null {
    if (refusals.length === 0) return null;
    const lang = noticeLanguage(this.engine.config?.language);
    // One line per target and origin: a run that tried the same send again refused one thing, not two.
    return [...new Set(refusals.map((r) => originRunNotice(name, r, lang)))].join('\n');
  }

  /**
   * The same lines as someone the owner let in reads them (`grantRunNotice`): never the owner's
   * wording, its way out or who set the trigger up. `name` null leaves the plan and the target out.
   */
  #grantRefusedNotice(refusals: readonly OriginRefusal[], name: string | null): string | null {
    if (refusals.length === 0) return null;
    const lang = noticeLanguage(this.engine.config?.language);
    return [...new Set(refusals.map((r) => grantRunNotice(name, r, lang)))].join('\n');
  }

  /**
   * The refused steps a run's end stores beside its lines (`RunRefusedLines`): `owner`, the exact
   * block of the owner's lines its result holds, and the lines a person with access reads in its
   * place (`#grantRefusedNotice`), from `granted`. `named` false: the person the run is for reads them
   * without plan and target too, as every push of the run gives them. `bullet`: the block stands in
   * the result as a list (a workflow's report), so each line is stored so too.
   */
  #refusedLines(task: TriggerRecord, owner: string, granted: readonly OriginRefusal[], opts: { readonly named: boolean; readonly read?: boolean; readonly bullet?: boolean }): RunRefusedLines {
    const listed = (lines: string | null): string | null => (lines === null || opts.bullet !== true ? lines : lines.split('\n').map((l) => `\u2022 ${l}`).join('\n'));
    const hidden = listed(this.#grantRefusedNotice(granted, null));
    return { owner, named: opts.named ? listed(this.#grantRefusedNotice(granted, task.title)) : hidden, hidden, ...(opts.read === true ? { read: true as const } : {}) };
  }

  /**
   * Hands the refusal notice of a run that ended by throwing to where the failure is recorded
   * (`ORIGIN_NOTICE_OF_ERROR`), with the lines a person with access reads in its place, never with
   * plan and target: a failure's push carries no refusal lines. Never throws: a notice that cannot be built is left out, and the
   * run's own error, with the status it decides (failed, timeout, stopped), is what is recorded.
   */
  #carryOriginNotice(err: unknown, task: TriggerRecord, refusals: () => readonly OriginRefusal[]): void {
    if (typeof err !== 'object' || err === null) return;
    try {
      const all = refusals();
      const notice = this.#originRefusedNotice(task, all);
      // A page the run was refused: a person with access reads neither its text nor the page (`read`),
      // and their lines leave the page out, as the success path stores them.
      const read = all.some(isRefusedRead);
      if (notice !== null) ORIGIN_NOTICE_OF_ERROR.set(err, this.#refusedLines(task, notice, read ? all.filter((r) => !isRefusedRead(r)) : all, { named: false, read }));
    } catch { /* the run's own error stands */ }
  }

  /** The worker's own sentences in the instance's notice language, read per notice (`notice-language.ts`). */
  #notices(): WorkerNotices {
    return WORKER_NOTICES[noticeLanguage(this.engine.config?.language)];
  }

  /** A bulk run's outcome sentences in the same language. */
  #bulkNotices(): BulkNotices {
    return BULK_NOTICES[noticeLanguage(this.engine.config?.language)];
  }

  start(): void {
    if (this.timer) return; // already running
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref(); // don't prevent process exit
    // Run immediately on start
    void this.tick();
  }

  /**
   * Hand the run's session to its `activeTasks` ENTRY OBJECT, so a stop can reach it.
   *
   * ⛔ The entry, never a fresh `activeTasks.get()`. This file already paid for that
   * distinction once, two screens below: `stop()` CLEARS the map, so a per-call lookup
   * found `undefined` after a cancellation and skipped the aborted-check — an
   * unabortable park for the full 24-hour TTL. The entry object outlives its map entry,
   * which is what makes a cancellation observable at all. Taking the object also makes
   * the identity question disappear instead of answering it: there is no key to resolve
   * to a successor's run.
   */
  private static attachSession(entry: ActiveTask | undefined, session: Session): void {
    if (entry === undefined) return;
    entry.session = session;
  }

  /** The effect of the run of `taskId` in flight, or undefined when none is. */
  runningEffect(taskId: string): string | undefined {
    return this.activeTasks.get(taskId)?.effect;
  }

  /**
   * The trail key of the plan run of `taskId` in flight, or undefined when none is. The owner's
   * view asks by run, not by schedule: a run whose end row was lost is not the one running now.
   */
  runningPlanRun(taskId: string): string | undefined {
    return this.activeTasks.get(taskId)?.planRun;
  }

  /**
   * Whether `taskId` has a run in flight that a stop can end — the question the schedules
   * view asks before it offers "Stop run". False when nothing runs, and for the two effects
   * nothing in the run ever reads an abort (`backup`, `notify`: `executeTask` hands them no
   * session, signal or wait), where {@link stopTask} answers `unstoppable` every time.
   *
   * ⚠ Keyed on the EFFECT, not on {@link stopHandleOf} at this instant: an agent run is
   * registered before its session exists, so the instant test said "not stoppable" for
   * exactly the run an owner just started with "Run now". A stop in that window gets the
   * route's `unstoppable` answer, which is true then and short-lived.
   */
  runningStoppable(taskId: string): boolean {
    const active = this.activeTasks.get(taskId);
    if (active === undefined) return false;
    return stopHandleOf(active) !== undefined || !EFFECTS_NO_STOP_REACHES.has(active.effect);
  }

  /**
   * Who started a running task by hand, as a `principalTag`, or `'owner'` for a run the
   * schedule fired (the owner's schedule). `undefined` when the task is not running.
   */
  runningStarterTag(taskId: string): string | undefined {
    const active = this.activeTasks.get(taskId);
    if (active === undefined) return undefined;
    return principalTag(active.starter ?? OWNER_PRINCIPAL);
  }

  /**
   * The mandate a running task's plan acts for (`ActiveTask.planOf`), as a `principalTag`;
   * `undefined` when the task is not running or runs no mandate's plan.
   */
  runningPlanTag(taskId: string): string | undefined {
    const planOf = this.activeTasks.get(taskId)?.planOf;
    return planOf === undefined ? undefined : principalTag(planOf);
  }

  /**
   * Records a run's result. Every result this loop writes goes through here, so a run a
   * non-owner started gets no retry whichever path ends it: a retry carries no request, so it
   * would run as the schedule's run, not the request's (§3.12 point 6, "once per request"). Read off the running entry, so a run that took its starter from an answered
   * question after a restart is covered too. A test pins that this is the only caller.
   * @returns `retry`: whether recording scheduled a retry. `displaced`: a bulk run, or a run that
   *   parked on a question ({@link RunStarterSlot.leaseFenced}), whose lease this loop no longer
   *   holds, so nothing was booked — another engine process carries the run on and
   *   tells its end, or the lease was released and the run starts again as its schedule says, or
   *   its trigger is gone with its run. This loop tells the owner nothing of it either.
   */
  #recordRun(
    tm: ReturnType<Engine['getTaskManager']> | undefined,
    id: string,
    result: string,
    status: RunEndStatus,
    run?: RunStarterSlot | null,
    opts?: { readonly keepSchedule?: true; readonly noRetry?: true; readonly cause?: RunCause; readonly retryAt?: string; readonly endOneShot?: true; readonly runId?: string | undefined; readonly refused?: RunRefusedLines | undefined; readonly scheduleFrom?: string },
  ): RunBooked {
    // A request of this run that would have carried someone else's own login was refused: what
    // ends as a success halts (`withMemberNotes`), and its lines are recorded apart from the
    // result, for the owner alone to read under it (`lastRunResultFor`).
    // `null`: the caller decided there is no run, so nothing is looked up.
    const slot = run === undefined ? this.#runSlotOf(id) : run ?? undefined;
    // Inside the run its collector answers; the catch records outside it, from the run's entry.
    let memberNotes = collectingMemberNotes() ? currentMemberNotes() : [...(slot?.memberNotes ?? [])];
    // The owner's lines on refused steps in `result`, stored with the lines for every other reader
    // to read theirs in place of them (`runEndFor`).
    let refused = opts?.refused;
    ({ status } = withMemberNotes(result, status, memberNotes));
    // Kept for the end row, which reads the running entry. Both: the slot the caller passed is
    // that entry in the run's catch, where the lookup can miss it (outside the run's context,
    // after `stop()` cleared the map); the lookup is that entry where the caller passed a slot
    // of its own.
    if (slot !== undefined) slot.ended = status;
    // ⛔ A run refused before it started has no run, but the trigger may have one going: the
    // admission is checked before the lease, so a webhook trigger's next event can be refused
    // while its last one runs. That run's slot is not this record's to end — marked from here,
    // its event took `not_run`'s end first and its real end could no longer set it.
    const live = status === 'not_run' && run === null ? undefined : this.#runSlotOf(id);
    if (live !== undefined) live.ended = status;
    // A run stopped because its plan's access ended says so, not "on your instruction"; and when
    // its plan is paused, or a member's end is proven now, it keeps its schedule (`plan-pause.ts`).
    // Checked first, so a plan whose access ended still pauses when its chat was deleted too.
    if (status === 'stopped' && slot?.accessEnded === true && planPauseOn()) {
      const paused = this.#pauseForStop(id);
      result = paused ? ACCESS_ENDED_PAUSED_RESULT : ACCESS_ENDED_RESULT;
      // The access's end stands in for what the run did, its lines included: a mandate reads it
      // as it is, not the sentence for an end with lines. Its result holds no refused step either.
      memberNotes = [];
      refused = undefined;
      if (paused) {
        // The workflow run's id stays: the run did start, and its trigger names it (`last_run_id`).
        opts = { keepSchedule: true, ...(opts?.runId !== undefined ? { runId: opts.runId } : {}) };
        slot.endedPaused = true;
      }
    } else if (status === 'stopped' && slot?.chatDeleted === true) {
      // A run stopped because its chat was deleted says so, not "on your instruction". Not behind
      // the pause switch: it pauses nothing. The refused lines go with the result they are a block
      // of, as for an access's end: their named line can carry text from outside. The
      // member-connection lines stay: they are lynox's own lines for the owner.
      result = CHAT_DELETED_RESULT;
      refused = undefined;
    }
    // A webhook run's event takes the end where nothing more specific was set: lynox's own
    // sentence, or the masked error of a run that threw.
    endEvent(slot ?? live, status === 'success' ? { state: 'done' } : { state: 'failed', reason: result });
    // A run that did run ends the refusal it was told of: the next one is told again. A run a limit
    // stopped keeps what it was told, so the same stop in a row is told once (`#recordLimitStop`).
    if (status !== 'not_run' && status !== 'limit_stopped') { this.#notRunTold.delete(id); this.#waitingSince.delete(id); }
    // A bulk run's end is booked only while this loop holds the run's lease: a loop another engine
    // process took the run over from neither ends nor re-arms the trigger that loop runs under.
    const bulk = BULK_EFFECTS.has(slot?.effect ?? live?.effect ?? '');
    // So is the end of a run that parked on a question: while it waited, another process may have
    // taken it for lost and recorded it, and then this end is not booked a second time.
    const fenced = bulk || slot?.leaseFenced === true || live?.leaseFenced === true;
    let displaced = false;
    const onLeaseLost = (): void => {
      displaced = true;
      if (slot !== undefined) slot.displaced = true;
      if (live !== undefined) live.displaced = true;
    };
    const agentRunId = status === 'not_run' ? undefined : (slot ?? live)?.agentRunId;
    const record = {
      ...(startedByOther(slot) || opts?.noRetry === true ? { noRetry: true } : {}),
      ...(opts?.keepSchedule === true ? { keepSchedule: true } : {}),
      // Why this run failed or never started, as a cause lynox knows; the run's end stores it, or clears it.
      ...(opts?.cause !== undefined ? { cause: opts.cause } : {}),
      ...(memberNotes.length > 0 ? { memberNotes } : {}),
      ...(refused !== undefined ? { refused } : {}),
      ...(fenced ? { leaseHolder: this.leaseHolder, onLeaseLost } : {}),
      ...(opts?.retryAt !== undefined ? { retryAt: opts.retryAt } : {}),
      ...(opts?.scheduleFrom !== undefined ? { scheduleFrom: opts.scheduleFrom } : {}),
      ...(opts?.endOneShot === true ? { endOneShot: true } : {}),
      // A workflow run's `pipeline_runs` id, the one `diagnose_workflow_run` reads; every other end
      // records none, which clears the trigger's last one (`last_run_id`).
      ...(opts?.runId !== undefined ? { runId: opts.runId } : {}),
      // The model run an agent's or a watch's run made, as its session named it (`agentRunId`); an
      // end of a run that made none records none, which clears the trigger's last one
      // (`last_agent_run_id`). A run that did not start names none, even where the slot looked up
      // is another run of the trigger still going.
      ...(agentRunId !== undefined ? { agentRunId } : {}),
    };
    const retry = tm?.recordTaskRun(id, result, status, ...(Object.keys(record).length > 0 ? [record] : [])) ?? false;
    return { retry, displaced };
  }

  /**
   * Whom the run of `id` is built for: the mandate its plan acts for (`planOf`), else whoever
   * started it by hand, else the owner, named as such. Every session, workflow run and question
   * of the run takes it from here, and none of them reads an absent principal as the owner (1055).
   */
  #runAs(id: string, starter: RequestPrincipal | undefined): RequestPrincipal {
    return this.#runSlotOf(id)?.planOf ?? starter ?? OWNER_PRINCIPAL;
  }

  /**
   * An admission refusal of a run that would reserve `estimateUSD`, told by its cause
   * (`admissionShortfall`):
   * - a cap recorded spend reached, or spend that cannot be checked: told as reached;
   * - recorded spend alone leaves too little for this run: told so, with what the run needs, since
   *   it is refused at every tick until the cap resets — silent, it would be refused unseen;
   * - only other runs in flight stand in the way: the log line alone, as it passes once they end.
   *   After {@link WAITING_FOR_OTHERS_MS} of that it is told too, with no advice: a reservation
   *   is a sum without its holders, so nothing here tells a hung run from a long healthy one,
   *   and advice to restart would end the very run it waits for.
   * @param atLeast `estimateUSD` is the least a run is started with, not what it reserves.
   */
  #admissionRefused(task: TriggerRecord, estimateUSD: number, atLeast: boolean): void {
    const why = admissionShortfall(estimateUSD);
    if (why.kind === 'in_flight') {
      const now = Date.now();
      const wait = this.#waitingSince.get(task.id);
      if (wait === undefined || now - wait.last > 2 * this.intervalMs) {
        if (wait === undefined && this.#waitingSince.size >= NOT_RUN_KEYS_MAX) this.#waitingSince.clear();
        this.#waitingSince.set(task.id, { since: now, last: now });
        return;
      }
      wait.last = now;
      if (now - wait.since < WAITING_FOR_OTHERS_MS) return;
      this.#recordNotRun(task, { kind: 'waiting', since: new Date(wait.since) }, 'admission', null);
      return;
    }
    this.#waitingSince.delete(task.id);
    this.#recordNotRun(task, why.kind === 'reached'
      ? { kind: 'cap', ref: budgetNoteRef(why.check) }
      : { kind: 'too_small', cap: why.cap, limitUSD: why.limitUSD, spentUSD: why.spentUSD, needUSD: estimateUSD, atLeast, ...(why.own === true ? { own: true } : {}) }, 'admission', null);
  }

  /**
   * A run that never started, recorded `not_run` and told to the owner: the spending cap refused
   * it at admission (`at: 'admission'`), or the cap or a check before the run (`'hook'`) stopped
   * it inside `Session.run` before the model was called, or the content check refused its task
   * there, or the runner refused a workflow's run before its first step: nothing of the AI budget
   * free (the hold), the daily or monthly budget used up, spend that could not be checked, or a
   * check before the start (`at: 'run'`).
   *
   * Told at most once per trigger, cause and period — the cap's day or month, else the day —
   * because the admission refuses again at every tick. The admission's refusal is recorded only
   * when it is told, so its time stays the first refusal's; a refusal inside a run is recorded
   * each time, since the run was started and its schedule moves on (`recordTaskRun`).
   *
   * A one-shot stopped inside its run — an agent run inside `Session.run`, or a workflow the
   * runner refused before its first step — is due again when the cap opens, or after
   * {@link NOT_RUN_RETRY_MS}. It ends instead, with a sentence that says why, when a new start
   * would not help: it had picked up an answer to its question (`answered`), which was released
   * before the run and would not reach a new start — that start would repeat the steps before the
   * question — or the content check refused it, which the same text meets again. A run started by
   * hand keeps its schedule as it was.
   *
   * The notice names no thread (the run wrote none) and offers no follow-up: there is nothing to
   * show in detail and nothing to run again by hand while the cause holds.
   *
   * @param runAs Whom the run was for, inside a run; `null` at admission, where there is no run yet.
   * @param firstCheck A watch without a baseline yet: there is no last check to compare against.
   * @param byDrain Recorded only: the webhook drain tells the event's end, together with the other
   *   events of the trigger that ended the same way, so a hold that lasts is told for every event.
   * @param answered The run had picked up an answer to its question.
   */
  #recordNotRun(task: TriggerRecord, cause: NotRunCause, at: 'admission' | 'run', runAs: RequestPrincipal | null, firstCheck = false, byDrain = false, answered = false): void {
    const now = new Date();
    const cap = cause.kind === 'cap' ? cause.ref.cap : cause.kind === 'too_small' ? cause.cap : undefined;
    const period = now.toISOString().slice(0, cap === 'monthly' ? 7 : 10);
    const key = `${cause.kind}:${cap ?? '-'}:${period}`;
    const told = this.#notRunTold.get(task.id) === key;
    if (at === 'admission' && told) return;
    const lang = noticeLanguage(this.engine.config?.language);
    const n = WORKER_NOTICES[lang];
    const tier = readEnvAlias('LYNOX_BILLING_TIER');
    const ctx = { managed: cpSuppliesLLMKey(tier), selfHosted: !isHostedInstance(tier), watch: task.watch_config !== undefined && task.watch_config !== null };
    const reason = notRunReason(lang, cause, { ...ctx, now });
    // Stored with the run, so the Triggers view says the same reason (`blocked_reason`).
    const runCause = storedNotRunCause(cause, { ...ctx, resetAt: (c) => capResetAt(c, now) });
    const byHand = at === 'run' && (isHandRunOf(task.id) || isStartedByHand(task.id));
    // A webhook trigger's run is for one event, which has ended: it is not given a one-shot's retry time.
    const oneShot = at === 'run' && WorkerLoop.#isOneShot(task) && !byHand;
    // Stopped by its owner meanwhile, or parked on a question, a one-shot is neither ended nor due
    // again here (`recordTaskRun` leaves both as they are), so nothing is said of what comes next.
    const live = oneShot ? (this.engine.getTaskManager()?.getTrigger(task.id)?.status ?? task.status) : undefined;
    const held = live === 'stopped' || live === 'waiting';
    // An answer would not reach a new start, and the content check refuses the same text again.
    // A run a person other than the owner started is that person's and is not retried: a retry
    // would run as the plan's own. Outside a run by hand that is the person whose answer was picked
    // up, so it ends as with that answer.
    const pickedUp = answered || (oneShot && startedByOther(this.#runSlotOf(task.id)));
    const ends = oneShot && !held && (pickedUp || cause.kind === 'content');
    // An end is told even after the same cause was told today: the owner last heard of a new try.
    const tellKey = ends ? `${key}:end` : key;
    const retryAt = oneShot && !held && !ends
      ? (cap === 'daily' || cap === 'monthly' ? capResetAt(cap, now) : new Date(now.getTime() + NOT_RUN_RETRY_MS))
      : undefined;
    const next: NotRunNext | undefined = ends ? { kind: 'ends', why: pickedUp ? 'answer' : 'content' }
      : retryAt !== undefined ? { kind: 'retry', atMs: retryAt.getTime() } : undefined;
    // What becomes of the trigger, as `recordTaskRun` schedules it: a run by hand leaves the
    // schedule as it was; refused at admission it stays due; a one-shot is due again at
    // `retryAt`; a watch checks again at its next time; a cron's missed time is missed.
    // A wait for other runs says in its reason what becomes of it; one that stays due waits for
    // the budget, or — after a check before the run, the content check, or spend that cannot be
    // checked — for a start at all.
    const waits = cap === 'daily' || cap === 'monthly' || cause.kind === 'hold' ? n.notRunWaits : n.notRunWaitsCheck;
    const then = byHand ? n.notRunByHand
      : cause.kind === 'waiting' ? undefined
      : at === 'admission' ? waits
      // Stopped inside its run, a webhook event has ended: it does not stay due.
      : task.source === 'webhook' ? n.notRunEventNotAgain
      : held ? undefined
      : next !== undefined ? notRunNextSentence(lang, next, now)
      : task.watch_config ? (firstCheck ? n.notRunWatchFirst : n.notRunWatchNext)
      : task.schedule_cron ? n.notRunSkipped : waits;
    const result = then === undefined ? reason : `${reason} ${then}`;
    if (at === 'run') {
      // The card says the same next step from the stored cause (`notRunNextSentence`).
      this.#recordRun(this.engine.getTaskManager(), task.id, result, 'not_run', undefined, { cause: next === undefined ? runCause : { ...runCause, next }, ...(retryAt === undefined ? {} : { retryAt: retryAt.toISOString() }), ...(ends ? { endOneShot: true } : {}) });
    } else {
      // Inside the tick's loop over due triggers: a store error here must not keep the
      // triggers after this one from their admission.
      try {
        this.#recordRun(this.engine.getTaskManager(), task.id, result, 'not_run', null, { keepSchedule: true, cause: runCause });
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] recording the refused run of ${task.id} failed: ${processErrorText(err)}\n`);
      }
    }
    if (this.#notRunTold.get(task.id) === tellKey || byDrain) return;
    // Bounded, and only a new trigger can grow it: a trigger told again replaces its own key.
    if (!this.#notRunTold.has(task.id) && this.#notRunTold.size >= NOT_RUN_KEYS_MAX) this.#notRunTold.clear();
    // Not marked told from inside a test run by hand: its push to the owner is dropped there
    // (`#notify`), and the owner who stamps the proposal must still hear of the same refusal.
    if (!inAnyTestRun()) this.#notRunTold.set(task.id, tellKey);
    if (!this.notificationRouter.hasChannels()) return;
    const say: SayNotice = (plan) => ({ title: `${RUN_END_LOOK.not_run.mark} ${n.notRunTitle(plan.title)}`, body: result });
    const notice = {
      ...say(saidAs(task.title)),
      taskId: task.id,
      priority: RUN_END_LOOK.not_run.priority,
    };
    // To the owner, and inside a run to the mandate it ran for (`questionMandate`). Refused at
    // admission there is no run yet, so no mandate it was for: the owner alone.
    void this.#notify({ ...notice, audience: 'owner' }, ownSentence(task.title, say));
    const forMandate = runAs === null ? null : questionMandate(runAs);
    // That person reads the plan by the name it has for them (`#planNameFor`).
    if (runAs !== null && forMandate !== null) {
      const name = this.#planNameFor(task, runAs);
      void this.#notify({ ...notice, ...say(saidAs(name)), ...forMandate }, ownSentence(name, say));
    }
  }

  /**
   * The owner started one of the trigger's events again by hand: what was told of its stops and
   * refusals is forgotten, so the run that start makes is told however it ends. Without it a run
   * that stops at the same limit as the stop the owner saw (the limit per run, on the same day)
   * would end with no word to the person who just started it.
   */
  startedByHand(triggerId: string): void {
    this.#notRunTold.delete(triggerId);
  }

  /**
   * A workflow run a spending limit stopped before a step (`LimitStop`, a clean stop: no step failed
   * for anything else): the limit per run, or the daily or monthly budget. With no step done nothing
   * of it ran, so it is a run that did not start (`#recordNotRun`), as a cap's refusal before the
   * start is. After a step, it is recorded as its own end, `limit_stopped`, with the stop as numbers
   * (`LimitStopRunCause`) for the Triggers view: not failed, no retry (the same occurrence would meet
   * the same limit), no escalation thread. The steps that finished keep their results and their cost.
   *
   * What the owner must read of the run whatever its end (`report`: a send refused for a target the
   * owner did not name, a write refused or possibly landed, why it had no write grant) stays in the
   * stored result and in both pushes, as on a success or a failure.
   *
   * Told with priority normal, once per stop of the same limit in a row and per period (the day for
   * the daily budget and the limit per run, the month for the monthly one), for a schedule and a
   * webhook's events alike: the told key is the one a not-run refusal keeps (`#notRunTold`), and a
   * run that ends otherwise clears it (`#recordRun`), as does a start by hand (`startedByHand`). A
   * run with lines to report is told each time.
   */
  #recordLimitStop(task: TriggerRecord, stop: LimitStop, runAs: RequestPrincipal, byEvent: boolean, runId: string | undefined, report: LimitStopReport): void {
    const slot = this.#runSlotOf(task.id);
    if (stop.stepsDone === 0) {
      const cause: NotRunCause = stop.limit === 'run'
        ? { kind: 'run_limit', limitUSD: stop.capUSD, needUSD: stop.nextStepUSD ?? 0, way: runLimitWayHere() }
        : { kind: 'cap', ref: { cap: stop.limit, limitUSD: stop.capUSD, spentUSD: stop.periodSpentUSD ?? 0, ...(stop.own === true ? { own: true } : {}) } };
      endEvent(slot, { state: 'failed', reason: stop.limit === 'run' ? EVENT_RUN_LIMIT_NOT_STARTED : EVENT_CAP_NOT_STARTED, runId });
      this.#logDidNotRun(task, `stopped by the ${stop.limit === 'run' ? 'limit per run' : `${stop.limit} budget`} before its first step`);
      this.#recordNotRun(task, cause, 'run', runAs, false, byEvent);
      return;
    }
    const now = new Date();
    const lang = noticeLanguage(this.engine.config?.language);
    const tier = readEnvAlias('LYNOX_BILLING_TIER');
    const cause: LimitStopRunCause = {
      kind: 'limit_stop', limit: stop.limit, capUSD: stop.capUSD, spentUSD: stop.spentUSD,
      stepsDone: stop.stepsDone, stepsTotal: stop.stepsTotal, own: stop.limit !== 'run' && stop.own === true,
      selfHosted: !isHostedInstance(tier),
      ...(stop.limit === 'run' ? { way: runLimitWayHere() } : { resetAtMs: capResetAt(stop.limit, now).getTime() }),
    };
    // A webhook event's stop is told here, with the run's push, and not again by the drain.
    endEvent(slot, { state: 'failed', reason: eventLimitStopped(stop.stepsDone), runId, limitKind: stop.limit });
    this.#recordRun(this.engine.getTaskManager(), task.id, `${limitStopCard(lang, cause, now)}${report.stored}`, 'limit_stopped', undefined, { cause, runId, ...(report.refused !== undefined ? { refused: report.refused } : {}) });
    const hasLines = report.ownerLines !== '' || report.grantLines !== '';
    const tellKey = `limit_stop:${stop.limit}:${String(limitStopPeriod(stop.limit, now))}`;
    if (this.#notRunTold.get(task.id) === tellKey && !hasLines) return;
    if (!this.#notRunTold.has(task.id) && this.#notRunTold.size >= NOT_RUN_KEYS_MAX) this.#notRunTold.clear();
    // Not marked told from inside a test run by hand, whose push is dropped (`#notify`).
    if (!inAnyTestRun()) this.#notRunTold.set(task.id, tellKey);
    if (!this.notificationRouter.hasChannels()) return;
    const look = RUN_END_LOOK.limit_stopped;
    const say: SayNotice = (plan) => {
      const push = limitStopPush(lang, cause, plan.title, now);
      return { title: `${look.mark} ${push.title}`, body: push.body };
    };
    const notice = { ...say(saidAs(task.title)), taskId: task.id, priority: look.priority };
    // With lines of the run's own (a target it tried, a write), the push is held back while an
    // erasure overlaps the run, as any run end's push: they can name what the erasure clears.
    if (report.ownerLines === '') void this.#notify({ ...notice, audience: 'owner' }, ownSentence(task.title, say));
    else void this.#notify({ ...notice, body: `${notice.body}${report.ownerLines}`, audience: 'owner' });
    // And to the person the run was for, under the plan's name for them, as a not-run notice goes,
    // with the sends it refused in the lines a grant reads (`#grantRefusedNotice`).
    const forMandate = questionMandate(runAs);
    if (forMandate !== null) {
      const name = this.#planNameFor(task, runAs);
      const theirs = { ...notice, ...say(saidAs(name)), ...forMandate };
      if (report.grantLines === '') void this.#notify(theirs, ownSentence(name, say));
      else void this.#notify({ ...theirs, body: `${theirs.body}${report.grantLines}` });
    }
  }

  /** A trigger that runs once: no schedule, no watch, not started by events. */
  static #isOneShot(task: TriggerRecord): boolean {
    return !task.schedule_cron && !task.watch_config && task.source !== 'webhook';
  }

  /**
   * Whether `Session.run` ended before the model was called, with lynox's own sentence as its
   * answer: the spending cap or a check before the run blocked it (`run_blocked`), or the content
   * check refused its task (`content_refused`). Either way nothing of the run happened.
   */
  static #didNotRun(session: Pick<Session, 'getLastRunNotice'>): boolean {
    const notice = session.getLastRunNotice?.();
    return notice === 'run_blocked' || notice === CONTENT_REFUSED_NOTE;
  }

  /**
   * A run {@link #didNotRun} says never reached the model: the cap it reached when the session
   * names one, the content check, else a check before the run. The session's sentence goes to
   * the log only: a hook's or the content check's may carry a third party's text, and the notice
   * says it in the owner's language. On an instance with an exact connection the log carries the
   * cause's kind instead of the sentence, as the title beside it is reduced to the id.
   */
  #runBlocked(task: TriggerRecord, session: Pick<Session, 'getLastRunBudget' | 'getLastRunNotice' | 'getLastRunHoldExhausted'>, said: string, runAs: RequestPrincipal, firstCheck = false, answered = false): void {
    const budget = session.getLastRunBudget?.();
    // The session sets at most one of these per run: the budget check returns before the run's
    // admission, where nothing of the AI budget being free is found; the content check comes after.
    const cause: NotRunCause = session.getLastRunNotice?.() === CONTENT_REFUSED_NOTE ? { kind: 'content' }
      : session.getLastRunHoldExhausted?.() === true ? { kind: 'hold' }
      : budget !== undefined ? { kind: 'cap', ref: budget } : { kind: 'hook' };
    this.#logDidNotRun(task, isErrorTextReducedForProcess() ? `stopped by ${cause.kind}` : said);
    this.#recordNotRun(task, cause, 'run', runAs, firstCheck, false, answered);
  }

  /**
   * The log line of a run that did not start. Throttled like `sayBudgetDeferred`: a watch, a cron
   * or a webhook trigger the same cause stops at every run would otherwise write it each time.
   */
  #logDidNotRun(task: TriggerRecord, why: string): void {
    const now = Date.now();
    const saidAt = this.#blockedSaidAt.get(task.id);
    if (saidAt !== undefined && now - saidAt < DEFER_RELOG_MS) return;
    if (saidAt === undefined && this.#blockedSaidAt.size >= NOT_RUN_KEYS_MAX) this.#blockedSaidAt.clear();
    this.#blockedSaidAt.set(task.id, now);
    process.stderr.write(`[lynox:worker] Did not run: ${this.#planInLog(task.title, task.id)} — ${why}\n`);
  }

  /**
   * A run held back by a locked tier (`assertNoLockedSlot`). The lock lasts until the owner picks a
   * model in Settings, so the run waits instead of failing: a schedule stays on and is recorded
   * halted (no retry; it is skipped until its next occurrence); a one-shot — a webhook trigger too —
   * is switched off with its time kept, as one recorded halted would be written done. The owner is told once per tier, not at every run.
   * A run started by hand is answered like any refusal before dispatch.
   */
  async #holdForLockedSlot(task: TriggerRecord, entry: ActiveTask, tier: string): Promise<void> {
    const notice = this.#notices().slotLocked(tier);
    if (isStartedByHand(task.id)) {
      await this.#refuseBeforeDispatch(task, entry, notice);
      return;
    }
    const tm = this.engine.getTaskManager();
    if (!task.schedule_cron && !task.watch_config) {
      tm?.setEnabled?.(task.id, false);
      this.#recordRun(tm, task.id, `${notice} ${this.#notices().slotLockedSwitchedOff}`, 'halted', undefined, { keepSchedule: true });
    } else {
      this.#recordRun(tm, task.id, notice, 'halted');
    }
    if (this.#slotLockedTold.get(task.id) === tier) return;
    // Not marked told while `#notify` holds the notice back (`#erasedNow`): marked, it would not be
    // sent once the record reads again and the plan is not one an erasure deletes.
    if (this.#erasedNow(task.id) !== false) return;
    if (this.#slotLockedTold.size >= 1024) this.#slotLockedTold.clear();
    this.#slotLockedTold.set(task.id, tier);
    if (!this.notificationRouter.hasChannels()) return;
    // Only the owner can pick the tier's model, so only the owner's devices are told.
    const say: SayNotice = (plan) => ({ title: `${RUN_END_LOOK.halted.mark} ${plan.title}`, body: notice });
    void this.#pushOut({ ...say(saidAs(task.title)), taskId: task.id, priority: RUN_END_LOOK.halted.priority, audience: 'owner' }, ownSentence(task.title, say));
  }

  /**
   * Tell the owner once that a schedule waits for its workflow's stamp: again only when the
   * steps changed since (a new digest), so a schedule that meets the same wait at every run is
   * recorded each time, not pushed each time. Kept in memory: after a restart it is told once more.
   */
  #tellAwaitsStampOnce(task: TriggerRecord, planned: PlannedPipeline): void {
    const key = this.engine.getRunHistory()?.workflowStampDigest(planned) ?? 'no-hash';
    if (this.#awaitsStampTold.get(task.id) === key) return;
    if (this.#awaitsStampTold.size >= 1024) this.#awaitsStampTold.clear();
    this.#awaitsStampTold.set(task.id, key);
    if (!this.notificationRouter.hasChannels()) return;
    // Only the owner stamps a workflow (the stamp routes are the owner's): no other device is told.
    const say: SayNotice = (plan) => ({ title: `${RUN_END_LOOK.halted.mark} ${plan.title}`, body: workflowAwaitsStampResult(planned.id) });
    void this.#notify({ ...say(saidAs(task.title)), taskId: task.id, priority: RUN_END_LOOK.halted.priority, audience: 'owner' }, ownSentence(task.title, say));
  }

  /**
   * The starter slot of the run this code is part of: the one the run captured, carried in
   * its context, so a shutdown that cleared the map does not turn a mandate's run into the
   * owner's. Outside a run (the tick's sweeps) the map, which is all there is.
   */
  #runSlotOf(id: string): RunStarterSlot | undefined {
    const ctx = workerTaskStorage.getStore();
    return ctx?.taskId === id && ctx.run !== undefined ? ctx.run : this.activeTasks.get(id);
  }

  /**
   * Keeps the model run `session` made for the run of `id` on that run's slot (`agentRunId`), for
   * its end to book on the trigger. Only inside the run's own context: outside it nothing is kept.
   */
  #noteAgentRun(id: string, session: { readonly lastRunId?: string | null }): void {
    const ctx = workerTaskStorage.getStore();
    if (ctx?.taskId !== id || ctx.run === undefined) return;
    const runId = session.lastRunId;
    ctx.run.agentRunId = typeof runId === 'string' && runId !== '' ? runId : undefined;
  }

  /**
   * Whether a store erasure overlapped the run of `id` that holds the trigger's lease now
   * (`TriggerStore.erasureOverlapsRun`), read now. The run's end is booked against the same check
   * (`TaskManager.recordTaskRun`), which writes STORE_ERASED_RESULT in its place; this is read
   * again right before the end opens a chat, pushes or keeps a baseline, since an erasure marked
   * after the booking can still clear the shop before anyone reads it. A check that throws counts
   * as overlapped. An engine whose run history has no such check (a store-less boot) has no
   * erasure either.
   */
  #erasedDuring(id: string): boolean {
    try {
      return this.engine.getRunHistory?.()?.erasureOverlapsRun?.(id) ?? false;
    } catch {
      return true;
    }
  }
  /** Whether a notice of lynox's own names plan `id` neutrally (`RunHistory.erasureWithholdsName`); a check that throws withholds it. */
  #nameWithheld(id: string): boolean {
    try {
      return this.engine.getRunHistory?.()?.erasureWithholdsName?.(id) ?? false;
    } catch {
      return true;
    }
  }


  /**
   * Stop a RUNNING task on its owner's explicit instruction.
   *
   * ⭐ Both aborts, and in this order. `session.abort()` is the one that ends a
   * computing run; `controller.abort()` is the one that ends a wait. A run can be in
   * either state and the caller cannot know which, so a stop that did one of them
   * would work for half the cases — and the half it missed is the motivating one.
   *
   * ⚠ The session abort is wrapped: it reaches into the agent, and if it throws, the
   * controller must still be aborted. Otherwise a throwing session leaves a task that
   * is neither stopped nor running.
   *
   * ⛔ This is NOT the execution deadline. The deadline still ends only a wait, and
   * wiring it to this method is a decision nobody has taken — see the NOTE ON REACH
   * in `executeTask`. Do not route the timer here "but disabled".
   *
   * ⛔ AND IT DOES NOT PAUSE THE DEADLINE. An earlier version did: `pauseDeadline`
   * stops the timer AND the budget clock, and `resumeDeadline` has exactly one caller
   * (the prompt un-park), so a stop that did not land left the run with its budget
   * clock stopped for good. ⚠ What that costs is bounded — the timer today ends a WAIT,
   * not a computing run (see the NOTE ON REACH), so the lost bound can only bite at the
   * run's NEXT park — which is why "it un-bounded a runaway run" was too strong a claim
   * for it. Pausing is not needed for the recorded word either: the catch prefers the
   * stop over a timeout.
   *
   * ⚠ REACH: this run and the agents its chain created, nothing else. `Session.abort()`
   * aborts its own agent and the members of that agent's abort scope — children,
   * workflow steps, grandchildren — and no other session's. An earlier version of this
   * comment argued against shipping because the abort was process-wide; `session.ts`
   * scoped it since, which is what this route relies on.
   */
  stopTask(taskId: string): StopOutcome {
    const active = this.activeTasks.get(taskId);
    if (active === undefined) return { kind: 'not_running' };
    const via = stopHandleOf(active);
    // Nothing in this phase reads an abort. Report that, and change NOTHING: setting
    // `stopRequested` here would stamp the run's own natural end — a success, or a
    // failure with a cause of its own — as the owner's stop, in the ledger the owner
    // reads to decide whether to retry. An honest refusal is cheaper than a wrong word.
    if (via === undefined) return { kind: 'unstoppable', effect: active.effect };
    // A bulk write run reads the owner's stop from its ledger, where a loop in another process
    // reads it too: recorded before anything is aborted. A store that refuses the write must not
    // cost the aborts below, nor the stops of the other tasks a sweep goes on to: it is reported,
    // and the run's loop in this process stops on `stopMarkFailed` as it would on the mark.
    try {
      this.requestBulkStop(active.effect, active.bulkRunId);
    } catch (err: unknown) {
      active.stopMarkFailed = true;
      const reduce = errorTextReduced(this.engine.getToolContext().containment, { bulkRunId: active.bulkRunId });
      process.stderr.write(`[lynox:worker] recording the stop of "${taskId}" in its ledger threw: ${errorText(err, reduce)}\n`);
    }
    active.stopRequested = true;
    active.ownerStop.abort();
    try {
      active.session?.abort();
    } catch (err: unknown) {
      // Swallowed on purpose, and reported. `Session.abort()` reaches into the agent;
      // a throw there must not cost the controller abort, which is what ends a PARKED
      // run — propagating it would leave a task neither stopped nor running, and would
      // answer the owner 500 for a stop that did land on the wait. The write makes the
      // swallow observable instead of silent.
      process.stderr.write(`[lynox:worker] session abort threw while stopping "${taskId}": ${err instanceof Error ? err.message : String(err)}\n`);
    }
    active.controller.abort();
    return { kind: 'requested', via };
  }

  /**
   * The mandates a trigger's plan depends on (`planMembers`): the schedule's, and for
   * `run_workflow` the workflow's, found the way the run will find it (`getPipeline`) and read
   * by its exact id. Never throws: a workflow whose authorship cannot be read gives
   * `unreadable`, and the run does not start.
   */
  async #planMembersOf(task: TriggerRecord): Promise<Awaited<ReturnType<typeof planOfTrigger>>> {
    return planOfTrigger(task, this.engine.getRunHistory());
  }


  /**
   * The gate's pause: true when the run was refused because its plan is paused, or because a
   * member's end is proven and the plan was paused just now; recorded with the schedule kept and
   * not pushed. False when the pause is off or nothing is proven — the gate then goes on as on
   * main, where an unproven end is refused through the `stopped` path and nothing sticks.
   */
  #gatePause(task: TriggerRecord, ended: boolean): boolean {
    if (!planPauseOn()) return false;
    const db = this.engine.getEngineDb()?.getDb();
    const ends = this.engine.getMandateEnds();
    if (db === undefined || ends === null) return false;
    const tm = this.engine.getTaskManager();
    if (pausedAtNow(db, task.id) !== null) {
      this.#recordRun(tm, task.id, PLAN_ENDED_RESULT, 'stopped', undefined, { keepSchedule: true });
      return true;
    }
    if (!ended) return false;
    try {
      if (pausePlanNow(db, task.id, (id) => ends.endRow(id), this.#closedPromptOf(task.id)) !== true) return false;
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] could not pause ${this.#planInLog(task.title, task.id)}, refused without it: ${processErrorText(err)}\n`);
      return false;
    }
    this.#recordRun(tm, task.id, PLAN_ENDED_RESULT, 'stopped', undefined, { keepSchedule: true });
    return true;
  }

  /** Whether the plan of a run stopped for its access is paused now, pausing it if an end is proven. */
  #pauseForStop(id: string): boolean {
    if (!planPauseOn()) return false;
    const db = this.engine.getEngineDb()?.getDb();
    const ends = this.engine.getMandateEnds();
    if (db === undefined || ends === null) return false;
    try {
      return pausedAtNow(db, id) !== null || pausePlanNow(db, id, (m) => ends.endRow(m), this.#closedPromptOf(id)) === true;
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] could not pause ${id} after its access ended: ${processErrorText(err)}\n`);
      return false;
    }
  }

  /** Whether the plan of a running entry is paused now, read fresh. Off with the pause. */
  #pausedNow(id: string): boolean {
    if (!planPauseOn()) return false;
    const db = this.engine.getEngineDb()?.getDb();
    return db !== undefined && pausedAtNow(db, id) !== null;
  }

  /**
   * Close a trigger's open question with `reason` and detach an answered one, so no answer reaches
   * a later run of it. Throws what the store throws; the callers keep it best effort.
   */
  #closeTriggerPrompts(id: string, reason: PromptClosedReason): void {
    const prompts = this.engine.getPromptStore();
    if (!prompts) return;
    prompts.expirePendingForTrigger(id, reason);
    // Bounded: every release detaches one row, and a row that does not detach ends the loop.
    for (let i = 0; i < 100; i++) {
      const answered = prompts.getAnsweredForTrigger(id);
      if (answered === undefined || !prompts.releaseTrigger(answered.id)) return;
    }
  }

  /** Whether the run that asked still holds the trigger's lease unrecorded (`TaskManager.heldByAskingRun`). A store that cannot say reads as no: the row goes the way it went before. */
  #heldByAskingRun(id: string): boolean {
    try {
      return this.engine.getTaskManager()?.heldByAskingRun(id) === true;
    } catch {
      return false;
    }
  }

  /** Whether the run that asked still holds the trigger's lease at `now`, unrecorded (`TaskManager.askingRunLeaseLives`). A store that cannot say reads as no: the row goes the way it went before. */
  #askingRunLeaseLives(id: string, now: string): boolean {
    try {
      return this.engine.getTaskManager()?.askingRunLeaseLives(id, now) === true;
    } catch {
      return false;
    }
  }

  /** Whether the trigger is a lost wait now (`TaskManager.isLostWait`). A store that cannot say reads as no: the start goes the way it went before. */
  #isLostWait(id: string, now: string): boolean {
    try {
      return this.engine.getTaskManager()?.isLostWait(id, now) === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the trigger is a proposal for the lost-wait handling: a plan waiting for the owner's
   * stamp, or one whose latest question a test run by hand asked. A question that cannot be read
   * counts as `onReadError`: by default as such, so the row is left as it is.
   */
  #isProposal(task: TriggerRecord, onReadError = true): boolean {
    if (mandateNeedsOwnerStamp(task)) return true;
    try {
      return this.engine.getPromptStore()?.getLatestForTrigger(task.id)?.hand_run === 1;
    } catch {
      return onReadError;
    }
  }

  /**
   * A run that parked its trigger on a question and lost its process: its lease ran out and it
   * recorded nothing (`TaskManager.getLostWaiting`). It is recorded once, in one transaction with
   * the end of its wait and the clearing of its lease, and never started again from the top:
   *   · `interrupted` with no retry. Its schedule is counted from when the lost run started, so
   *     an occurrence of its own that came due since runs once, without the answer; a next run
   *     already later than that start (a run by hand before the plan's time) is kept. A one-shot
   *     ends.
   *   · `stopped` with the schedule kept, where its plan is paused (read before the transaction,
   *     as the expiry sweep reads it).
   * Only after the commit, and only when it was recorded here: the owner is told it was
   * interrupted (not for a paused plan, whose pause is told on its own), and the question is
   * closed, an answer detached. Both best effort; what they leave the next dispatch clears.
   * The recording inside the transaction also forgets, in memory, that a refusal of the plan was
   * told and since when other runs held it back (`#recordRun`). A rollback does not bring either
   * back; the cost is at most that a later refusal is told once more, or its wait counted anew.
   * @returns Whether it was recorded here.
   */
  #settleLostWait(task: TriggerRecord, now: string): boolean {
    const tm = this.engine.getTaskManager();
    if (!tm) return false;
    const paused = this.#pauseForStop(task.id);
    const interrupted = this.#notices().interrupted;
    // Whether a store erasure overlapped the lost run (`#erasedDuring`), read inside the
    // transaction, before its lease is cleared: the check reads the run's start from the lease, so
    // after the commit it would always say no. The booking reads the same check (STORE_ERASED_RESULT).
    let erased = false;
    const settled = tm.settleLostWait(task.id, now, (lost) => {
      erased = this.#erasedDuring(task.id);
      return paused
        ? this.#recordRun(tm, task.id, PLAN_ENDED_RESULT, 'stopped', null, { keepSchedule: true })
        : this.#recordRun(tm, task.id, interrupted, 'interrupted', null, lost.nextRunAt !== null && lost.nextRunAt > lost.leaseSince
          ? { noRetry: true, keepSchedule: true }
          : { noRetry: true, scheduleFrom: lost.leaseSince });
    });
    if (!settled.settled) return false;
    process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} lost the run that asked its question; recorded ${paused ? 'as paused' : 'interrupted'}\n`);
    // Told as any run's end whose run an erasure overlapped is: not at all (`#pushOut`). Its push
    // names the plan by its title, which can name the shop the erasure clears.
    if (!paused && !erased) {
      try {
        this.recordAndNotify(task, this.#notices().interrupted, 'interrupted', this.#notices().interrupted, { booked: settled.value });
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] telling the lost run of ${task.id} failed: ${processErrorText(err)}\n`);
      }
    }
    try {
      this.#closeTriggerPrompts(task.id, paused ? 'plan_paused' : lostRunReason(task));
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] closing the question of the lost run of ${task.id} failed: ${processErrorText(err)}\n`);
    }
    return true;
  }

  /** Whether the plan's latest question was closed because a mandate ended (`PausedFor.closedPrompt`). */
  #closedPromptOf(id: string): boolean {
    try {
      return this.engine.getPromptStore()?.getLatestForTrigger(id)?.closed_reason === 'mandate_ended';
    } catch {
      return false;
    }
  }

  /** The trigger's row read again by its exact id; the record given when it cannot be read. */
  #freshRecord(task: TriggerRecord): TriggerRecord {
    if (!planPauseOn()) return task;
    try {
      const fresh = this.engine.getTaskManager()?.getTrigger(task.id);
      return fresh !== undefined && fresh.id === task.id ? fresh : task;
    } catch {
      return task;
    }
  }

  /** Whether a mandate the run's plan depends on has ended (`principalHasEnded`). */
  #planHasEnded(entry: ActiveTask, isLive: (mandateId: string) => boolean = (id) => liveIn(this.engine.getMandateEnds())(id)): boolean {
    return entry.planMembers.some((m) => principalHasEnded(m, isLive));
  }

  /**
   * Right before a turn reaches the provider, or a workflow's first step: a run whose starter's grant has ended by now is
   * stopped here, recorded as `stopped` (PRD customer-granted-operator-access §3.13 B8), and so
   * is a run whose plan depends on a mandate that has ended (`entry.planMembers`). The
   * grant was live when the run was let in; a sweep finds a run only once it is registered,
   * and one that lands before the run's session exists has nothing to abort.
   */
  #stopIfStarterEnded(entry: ActiveTask | undefined, starter: RequestPrincipal | undefined, id?: string): void {
    const isLive = liveIn(this.engine.getMandateEnds());
    const starterEnded = starter !== undefined && principalHasEnded(starter, isLive);
    // A plan paused while its run went on stops too, even when an extension made its member live again.
    const planEnded = entry !== undefined && (this.#planHasEnded(entry, isLive) || (id !== undefined && this.#pausedNow(id)));
    if (!starterEnded && !planEnded) return;
    // The entry only records it as a stop; the decision needs none.
    if (entry !== undefined) {
      entry.stopRequested = true;
      if (planEnded) entry.accessEnded = true;
    }
    throw new RunAbortedError();
  }

  /**
   * Stop every running task whose starter's grant has ended (PRD customer-granted-operator-access
   * §3.13 B8; `principalHasEnded`): a mandate's hand run, or a question of a mandate's picked up
   * after its answer — and any run, however started, of a plan one of whose mandates has ended
   * (`planMembers`). A run of the owner's own plan that the schedule fired has neither, so it stays.
   * Goes through {@link stopTask}, so the run ends as `stopped`, is not retried, and its open
   * question is drained. Returns the ids a stop was requested for; a task in a phase that reads
   * no abort is left for the next sweep.
   */
  stopEndedStarters(isLive: (mandateId: string) => boolean): string[] {
    const stopped: string[] = [];
    for (const [taskId, active] of [...this.activeTasks]) {
      const starterEnded = active.starter !== undefined && principalHasEnded(active.starter, isLive);
      const planEnded = this.#planHasEnded(active, isLive) || this.#pausedNow(taskId);
      if (!starterEnded && !planEnded) continue;
      if (planEnded) active.accessEnded = true;
      if (this.stopTask(taskId).kind === 'requested') stopped.push(taskId);
    }
    return stopped;
  }

  /**
   * Stop every running bulk task (writing, undoing, reading or judging a run): bulk runs were
   * just turned off (`Engine._applyBulkSwitch`). Through {@link stopTask}, as the owner's stop,
   * so a writing run ends between two targets — an atomic one rolled back, any other halted
   * where it stood and resumable once bulk runs are on again. A task that has not reached its
   * handler yet reads no abort; it finds no ledger there and is skipped. Returns the ids a stop
   * was requested for.
   */
  stopBulkTasks(): string[] {
    const stopped: string[] = [];
    for (const [taskId, active] of [...this.activeTasks]) {
      if (!BULK_EFFECTS.has(active.effect)) continue;
      if (this.stopTask(taskId).kind === 'requested') stopped.push(taskId);
    }
    return stopped;
  }

  /**
   * Stop the running task of each plan in `planIds`: a store connection's erasure recorded them
   * (`erased-plans.ts`), and their runs have chats of their own, which its stop of the store's
   * chats does not reach. Through {@link stopTask}; a run whose stop was requested already is
   * not asked again, a later run of the same plan is. Returns the ids a stop was requested for
   * now; a task in a phase that reads no abort is left for the caller to ask again.
   */
  stopPlanRuns(planIds: readonly string[]): string[] {
    const stopped: string[] = [];
    for (const taskId of planIds) {
      const active = this.activeTasks.get(taskId);
      if (active === undefined || active.stopRequested === true) continue;
      if (this.stopTask(taskId).kind === 'requested') stopped.push(taskId);
    }
    return stopped;
  }

  /**
   * Stop every running task whose chat is `threadId`: a task run that continues in it or runs in
   * it, and a `run_workflow` run that asks its owner there (`questionThreadId`). The chat is being
   * deleted (`DELETE /api/threads/:id`). Through {@link stopTask}, so a bulk write run gets its
   * ledger mark; recorded as {@link CHAT_DELETED_RESULT} and told to nobody, since the owner
   * deleted the chat. A run whose stop was requested already is not asked again. Returns the ids
   * a stop was requested for now; a task in a phase that reads no abort is left for the caller to
   * ask again. A schedule created in that chat is not touched: its next run starts as it says.
   */
  stopChatRuns(threadId: string): string[] {
    const stopped: string[] = [];
    for (const [taskId, active] of [...this.activeTasks]) {
      if (!WorkerLoop.#inChat(active, threadId) || active.stopRequested === true) continue;
      active.chatDeleted = true;
      if (this.stopTask(taskId).kind === 'requested') stopped.push(taskId);
      // Not stopped: its own end is what it records, not the chat's deletion.
      else active.chatDeleted = undefined;
    }
    return stopped;
  }

  /** Whether a task whose chat is `threadId` runs in this process ({@link stopChatRuns}'s match). */
  isChatRunning(threadId: string): boolean {
    for (const [, active] of this.activeTasks) if (WorkerLoop.#inChat(active, threadId)) return true;
    return false;
  }

  static #inChat(active: ActiveTask, threadId: string): boolean {
    return active.session?.sessionId === threadId || active.questionThreadId === threadId || active.continueThreadId === threadId;
  }

  /**
   * Mark the chat `threadId` as being deleted in this process (`DELETE /api/threads/:id`), before
   * the delete looks for its runs: a run of this process picking up an answer from it from now on
   * goes to a new thread. Another engine process sees the chat deleted only once the delete commits. Returns the
   * release, which the delete calls once its erasure has committed, or failed. Counted, so two
   * deletes of one chat at once release it only when both are done.
   */
  markChatDeleting(threadId: string): () => void {
    this.#chatsDeleting.set(threadId, (this.#chatsDeleting.get(threadId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#chatsDeleting.get(threadId) ?? 1) - 1;
      if (left > 0) this.#chatsDeleting.set(threadId, left);
      else this.#chatsDeleting.delete(threadId);
    };
  }

  /** Whether a run of the plan `planId` is in flight in this process. */
  isPlanRunning(planId: string): boolean {
    return this.activeTasks.has(planId);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Cleared with the loop. Two reasons, and the second is the one that shows: entries
    // otherwise outlive the triggers they name for the process lifetime (a deleted or
    // disabled task leaves one behind), and a task that was deferred before a restart
    // would SKIP its first-deferral line afterwards — the one line this whole half of the
    // change exists to produce.
    this.deferredSaidAt.clear();
    for (const [, active] of this.activeTasks) {
      // Marked BEFORE the abort, which is what settles a parked wait — and on the entry,
      // so the run's own continuation reads it from the object it already captured.
      active.tearingDown = true;
      // No `resolve('Task cancelled.')` here any more. That string was handed to
      // a parked agent in the slot a USER ANSWER occupies, where it is not
      // distinguishable from one — the same failure `onboarding-promotion.ts`
      // guards with `ONBOARDING_SKIP_MARKER` after a control-flow string was
      // promoted as a literal fact. The wait is now a store prompt awaited with
      // this controller's signal, so aborting IS the cancellation and the waiter
      // observes `status: 'aborted'`.
      active.pauseDeadline();
      active.controller.abort();
    }
    this.activeTasks.clear();
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  get activeTaskCount(): number {
    return this.activeTasks.size;
  }

  /** Resolve a pending user-input request for a background task. Returns true if resolved.
   *  Now a thin adapter over the prompt store: the same `answerUser` the HTTP
   *  reply route calls, so this method and the route settle the SAME row instead
   *  of two parallel mechanisms. It had zero callers for as long as it owned its
   *  own in-memory resolver. */
  resolveTaskInput(taskId: string, answer: string): boolean {
    const promptId = this.activeTasks.get(taskId)?.pendingPromptId;
    if (promptId === undefined) return false;
    // No request answers here: the engine itself does, which is the owner's.
    return this.engine.getPromptStore()?.answerUser(promptId, answer, OWNER_PRINCIPAL) ?? false;
  }

  /** Get pending input request for a task, if any. */
  getTaskPendingInput(taskId: string): { question: string; options?: string[] | undefined } | undefined {
    const promptId = this.activeTasks.get(taskId)?.pendingPromptId;
    if (promptId === undefined) return undefined;
    const row = this.engine.getPromptStore()?.getById(promptId);
    if (!row) return undefined;
    const options = row.options_json ? (JSON.parse(row.options_json) as string[]) : undefined;
    return { question: row.question, options };
  }

  /**
   * Run a trigger immediately, off-schedule — the "Run now" UI action.
   *
   * Dispatches through the SAME `executeTask` path the scheduler uses, so a
   * manual run inherits every gate and wrapper the scheduled run has:
   * - the autonomous-only + first-run-confirm consent gate for pipeline
   *   triggers (`executePipeline` refuses an un-confirmed workflow — a manual
   *   run can't smuggle past consent any more than a cron tick can);
   * - the abort/timeout controller, per-task context, Bugsink capture, and
   *   result/failure notification.
   *
   * Fire-and-forget: a pipeline run can take minutes, so the caller is not made
   * to await it — the outcome lands in the trigger's run history (and, on
   * failure, the escalation thread). The typed result lets the HTTP layer 404 a
   * stale id and 409 a trigger that is already running (the scheduler picked it
   * up, or a previous Run-now is still in flight). Does NOT consult the
   * `enabled` kill-switch: pausing stops the *schedule* from auto-firing; an
   * explicit manual run is a deliberate override (the consent gate still bites — except
   * for a test run by hand through the one-time door, `marker`, whose marker is the
   * second disjunct of both stamp checks; see `executeTask`).
   */
  async runTriggerNow(
    triggerId: string,
    marker?: HandRunMarker,
  ): Promise<RunTriggerNowOutcome> {
    // A marker that is not dispatched is dropped on the way out, whatever refused it: it
    // was minted for this one request and must not wait for a later one.
    let dispatched = false;
    try {
      const outcome = await this.#runTriggerNow(triggerId, marker);
      dispatched = outcome.ok;
      return outcome;
    } finally {
      if (!dispatched) this.#handRunDoor.revoke(marker);
    }
  }

  /**
   * Claim the minter of the one-time hand-run door (PRD customer-granted-operator-access
   * §3.12 point 6). Exactly once per worker loop; the HTTP layer takes it and keeps it
   * private, and a second claim throws. See hand-run-door.ts for why a marker, not a
   * principal, is what passes the stamp checks.
   */
  claimHandRunMinter(): HandRunMinter {
    return this.#handRunDoor.claimMinter();
  }

  async #runTriggerNow(
    triggerId: string,
    marker: HandRunMarker | undefined,
  ): Promise<RunTriggerNowOutcome> {
    const taskManager = this.engine.getTaskManager();
    if (!taskManager) return { ok: false, reason: 'not_found' };
    let trigger = taskManager.getTrigger(triggerId);
    if (!trigger) return { ok: false, reason: 'not_found' };
    // A plan an erasure recorded is being deleted (`erased-plans.ts`): to the person starting it,
    // already gone. Refused before any lease or run record, so nothing of it is written again; a
    // record that cannot be read refuses the same way, as the dispatch would refuse the run.
    if (this.#erasedNow(trigger.id) !== false) return { ok: false, reason: 'not_found' };
    // A paused plan (`plan-pause.ts`) waits for its takeover, by hand as well: refused before
    // anything is recorded, read fresh.
    if (this.#pausedNow(trigger.id)) return { ok: false, reason: 'paused' };
    // A proposal a mandate made waits for the owner's stamp (PRD customer-granted-operator-
    // access §3.12). Refused here, before any run is recorded: the dispatch backstop would
    // refuse it too, but by recording a failed run, and a one-shot proposal recorded as
    // failed loses its next run — pressing "Run now" would destroy what it was asked to start.
    // The one exception is a live marker for this trigger: the test run by hand (§3.12
    // point 6). Checked here without using it up; the dispatch consumes it.
    if (mandateNeedsOwnerStamp(trigger) && !handRunCovers(this.#handRunDoor.peek(marker, trigger.id), trigger)) {
      return { ok: false, reason: 'awaits_owner_stamp' };
    }
    // A webhook trigger runs with an event's values. Started
    // by hand it would have none, and run with the trigger's own instead.
    if (trigger.source === 'webhook') return { ok: false, reason: 'runs_on_events' };
    // A question from a mandate's test run by hand is answered only by that mandate, so for
    // anyone else neither "already running" nor "answer it" names a step they can take. Asked
    // before the running check: a parked run of this process stays in `activeTasks` while it
    // waits, and that is when the owner's row offers "Stop run". A read, before any lease.
    const handTest = trigger.status === 'waiting' ? this.engine.getPromptStore()?.getPendingForTrigger(trigger.id) : undefined;
    if (handTest !== undefined && isHandTestQuestion(handTest) && handTest.created_by !== null) {
      const tester = handTestOf(handTest);
      return { ok: false, reason: 'awaiting_hand_test', asker: handTest.created_by, askerGrant: handTest.mandate_id, ...(tester !== undefined ? { tester } : {}) };
    }
    if (this.activeTasks.has(trigger.id)) return this.#alreadyRunning(trigger.id);
    // A run that parked on a question and lost its process (its lease ran out unrecorded) is
    // recorded first, as the tick's lost-wait sweep records it, and its question closed: the
    // start by hand then runs as a new run, without the answer, instead of being refused as
    // waiting for one. A proposal is left to the checks below.
    const lostAt = new Date().toISOString();
    if (this.#isLostWait(trigger.id, lostAt) && !this.#isProposal(trigger)) {
      const settled = this.#settleLostWait(trigger, lostAt);
      // Settling may pause the plan (its access ended while the run waited): refused as paused, as
      // above. Read whether it was settled or not, because the pause is taken before the settle.
      if (this.#pausedNow(trigger.id)) return { ok: false, reason: 'paused' };
      if (settled) {
        trigger = taskManager.getTrigger(trigger.id);
        if (!trigger) return { ok: false, reason: 'not_found' };
      }
    }
    // ⛔ A trigger with an OPEN QUESTION is running too, and after a restart
    // `activeTasks` cannot say so. In-process the guard above covers it; in the next
    // process the map is empty and the lease is free — on a graceful deploy immediately,
    // because `executeTask`'s `finally` releases it, and only after its TTL when the
    // process was killed. "Run now" then dispatched a trigger whose question was still
    // open: the second run mints a fresh session id, so the per-session unique index does
    // not collide, and the trigger ends up with TWO pending prompts pointing at it. The
    // second park overwrites `waiting_until`, extending the deadline that bounded the
    // first, and the second run's `finally` un-parks the trigger — orphaning the first
    // question where neither `expireUnparked` (it has a pointer) nor the waiting sweep
    // (the trigger is no longer `waiting`) can collect it, for its full 24-hour TTL.
    //
    // ⚠ Reachable through a DEPLOY only since the teardown fix: before it, a graceful
    // shutdown left nothing waiting, so the window was crash-only. Closed here because
    // the state is now created by design.
    //
    // ⛔ THE CONJUNCTION, and each half closes a lockout the other caused. The status
    // alone is a correlate: a trigger stuck `waiting` by a swallowed `endTriggerWait`
    // failure has no open question, and refusing there took away the owner's only way
    // out for up to 24 hours while telling them to answer a question that was already
    // answered and consumed. The pending ROW alone is the mirror: `complete`/`update` take
    // a trigger out of `waiting` through `updateFields` and touch `pending_prompts` not at
    // all (the bypass `TriggerStore.endWait`'s own docblock names), so a row can point at
    // a trigger that is no longer waiting — and refusing THERE locked the owner out of a
    // trigger they had just completed, with the question surfaced by no view.
    //
    // ⭐ And the orphan is SETTLED rather than stepped over. Nothing else can collect it:
    // the boot sweep spares any row with a live pointer, the expiry-sweep and answer-rearm
    // passes iterate `waiting` triggers only, and `expireOld` waits for its own 24-hour
    // clock. Until then it holds the thread's slot in the partial unique index
    // `pending_prompts(session_id) WHERE status='pending'`, so the next `ask_user` in that
    // chat throws `PromptConflictError` — uncaught on that path. Before the teardown fix
    // a deploy drained it; now it survives, which is what makes collecting it here a
    // repair and not a courtesy.
    const promptStore = this.engine.getPromptStore();
    const open = promptStore?.getPendingForTrigger(trigger.id);
    if (open && trigger.status === 'waiting') return { ok: false, reason: 'awaiting_answer' };
    if (open) promptStore?.expirePendingForTrigger(trigger.id, 'plan_ended');
    // A run another engine process holds counts as running too. A lost run does not stop
    // a manual one: running it again is what the person asked for.
    const lease = this.takeLease(trigger.id, trigger.effect);
    if (lease === 'not_found') return { ok: false, reason: 'not_found' };
    if (lease === 'held') return this.#alreadyRunning(trigger.id);
    // Resolve to the canonical id (getTrigger accepts an id-prefix) so the
    // activeTasks guard + run history key on exactly the row we found.
    // Inside the started-by-hand scope, so a run under a grant records that a person started it.
    void runAsStartedByHand(trigger.id, () => this.executeTask(trigger, null, marker));
    return { ok: true };
  }

  /** `already_running`, with the time its lease runs out when the store can say: the earliest a
   *  run can be started again. After a deploy the lease of the lost run holds until its TTL, and
   *  without the time the owner can only retry blindly. A live holder renews the lease, so it is a
   *  lower bound. A time already past is left out: a run of this process whose renewals failed
   *  still refuses a second start, and "again at <a past time>" would contradict the refusal. */
  #alreadyRunning(triggerId: string): RunTriggerNowOutcome {
    let leaseUntil: string | null = null;
    try { leaseUntil = this.engine.getTaskManager()?.leaseUntil(triggerId) ?? null; } catch { /* the refusal stands without the time */ }
    const ahead = leaseUntil !== null && Date.parse(leaseUntil) > Date.now();
    return ahead ? { ok: false, reason: 'already_running', leaseUntil: leaseUntil! } : { ok: false, reason: 'already_running' };
  }

  /**
   * Take a trigger's run lease. A store error reads as `held`: the trigger waits one
   * tick rather than run without the guard (two processes contending for the write
   * lock is exactly when the guard matters).
   */
  private takeLease(triggerId: string, effect: string | undefined): 'claimed' | 'interrupted' | 'held' | 'not_found' {
    const taskManager = this.engine.getTaskManager();
    if (!taskManager) return 'not_found';
    const now = Date.now();
    try {
      return taskManager.claimLease(
        triggerId, this.leaseHolder, new Date(now + this.#leaseTtl(effect)).toISOString(), new Date(now).toISOString(),
      );
    } catch {
      return 'held';
    }
  }

  /**
   * When a run that stands still will be picked up again: the end of a lease that another
   * holder took and stopped renewing — a process that is gone (a crash, a restart). Null when
   * the trigger is free or gone, when this loop holds the lease (its run is running), and when
   * the holder renewed it within two heartbeats (another live process is running it).
   */
  resumesAt(triggerId: string, now = Date.now()): string | null {
    const tm = this.engine.getTaskManager();
    const lease = tm?.leaseOf(triggerId) ?? null;
    if (!lease || lease.holder === null || lease.until === null || lease.holder === this.leaseHolder) return null;
    const until = Date.parse(lease.until);
    if (!Number.isFinite(until) || until <= now) return null;
    const renewedAt = until - this.#leaseTtl(tm?.getTrigger(triggerId)?.effect);
    return now - renewedAt > 2 * this.lease.heartbeatMs ? lease.until : null;
  }

  /** @internal Exposed for testing. */
  async tick(): Promise<void> {
    if (this.ticking) return; // skip if previous tick still running
    this.ticking = true;
    try {
      const taskManager = this.engine.getTaskManager();
      if (!taskManager) return;

      // A webhook trigger runs only from its events, through the drain. One that reached this
      // list (a `next_run_at` from a synced row) would run with the trigger's own params, an
      // untainted seed and a `schedule` origin that may hold a grant.
      const dueTasks = taskManager.getDueTriggers().filter((t) => t.source !== 'webhook');

      // §0 E5/A12 — the SECOND query, and the only thing in the engine that can
      // still see a parked trigger. `getDueTriggers` excludes `waiting` by
      // design (T3, or every tick would re-fire a trigger whose question is
      // still open), which means after that gate no existing loop would ever
      // look at one again. A trigger parked by a process that died mid-question
      // would wait forever; this is what collects it.
      //
      // Ordered per §0 E6: settle the prompt row BEST-EFFORT first, then end the
      // wait unconditionally. A prompt left pending stays answerable for its full
      // TTL, and an answer arriving after the sweep would revive a trigger the
      // sweep had just ended. The reverse order trades a dead prompt row — which
      // costs nothing — for a zombie trigger.
      //
      // `failed` is the honest terminal status: the run asked a question and
      // never got its answer, so it did not succeed. `endWait` is conditional on
      // the row still being `waiting`, so this and a live run's own un-park can
      // race without either needing to check first.
      // §0 A10 — an ANSWER ends a wait too, and long before the deadline would.
      // Scanned separately from the expiry below and FIRST, because when both
      // apply the answer is the better outcome: a question that was answered a
      // minute before its deadline should produce a run, not a failure.
      //
      // Two queries rather than a join: `triggers` is in engine.db and
      // `pending_prompts` in history.db, and the tree has no ATTACH. The per-row
      // lookup is affordable because the outer set is parked triggers, i.e.
      // bounded by simultaneously unanswered questions.
      //
      // `endWait` gates it, so a trigger the run's own `finally` un-parked in
      // the same moment is claimed once. Making it due is a second write and
      // only happens for the winner.
      try {
        for (const parked of taskManager.getWaitingTriggers()) {
          // A run of this process waits for its own answer and takes it from its wait; a live
          // test run by hand records its end as a test. The row cannot say so: the owner may have
          // stamped it since.
          if (this.activeTasks.has(parked.id)) continue;
          const answered = this.engine.getPromptStore()?.getAnsweredForTrigger(parked.id);
          if (!answered) continue;
          // The run that asked still holds the lease it asked under and recorded nothing: while
          // it lives (in another process) it takes the answer from its wait, and once its lease
          // has run out the lost-wait sweep below records it. Re-armed here, the answer would
          // start it again from the top and repeat what came before its question. A proposal
          // and a trigger whose runs come from events keep the way below.
          // A latest question that cannot be read is judged by the answer already read, so a read
          // error does not pass over the lease of the run that asked.
          if (parked.source !== 'webhook' && parked.source !== 'inbox_event' && !this.#isProposal(parked, answered.hand_run === 1)
            && this.#heldByAskingRun(parked.id)) continue;
          if (taskManager.endWait(parked.id, 'open')) {
            // A proposal's question came from a test run by hand; its schedule is not the
            // test's to move. Outside any run, so this asks the ROW (hand-run-door.ts says
            // why writers inside a run must not). It keeps its own time and runs with the answer once the
            // owner stamps it, while the answer is still held.
            // The question records whether a run by hand asked it: after a restart the row may
            // have been stamped since the test, and only the question still knows.
            if (!mandateNeedsOwnerStamp(parked) && answered.hand_run !== 1) {
              // Read before the write below moves it: whether the row was due on its own schedule.
              // A one-shot has none left (its run is the one that asked); a cron or a watch is due
              // on its own once its next run has come. A webhook's runs come from its events, never
              // from this, so it is not marked. Marked only once the write went through.
              const onlyByAnswer = parked.source !== 'webhook' && !dueOnItsOwn(parked, Date.now());
              this.engine.getRunHistory()?.updateTrigger(parked.id, { nextRunAt: new Date().toISOString() });
              if (onlyByAnswer) this.#dueOnlyByAnswer.add(parked.id);
              else this.#dueOnlyByAnswer.delete(parked.id);
            }
            process.stderr.write(
              `[lynox:worker] ${this.#planInLog(parked.title, parked.id)} got its answer — due again\n`,
            );
          }
        }
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:worker] answer re-arm failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      // A run that parked on a question and lost its process: its lease ran out and it recorded
      // nothing. Recorded once here, before the expiry sweep below, so a wait whose deadline
      // passed too ends `interrupted` with no retry rather than `failed` (which a one-shot with
      // retries would start again from the top). Fenced per row, and as a whole, like the sweeps.
      try {
        const now = new Date().toISOString();
        for (const lost of taskManager.getLostWaiting(now)) {
          try {
            if (this.activeTasks.has(lost.id)) continue;
            // A proposal's question came from a test run by hand: the expiry sweep keeps ending it.
            if (this.#isProposal(lost)) continue;
            this.#settleLostWait(lost, now);
          } catch (err: unknown) {
            process.stderr.write(`[lynox:worker] could not record the lost run of ${lost.id}: ${processErrorText(err)}\n`);
          }
        }
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] lost-wait sweep failed: ${processErrorText(err)}\n`);
      }

      //
      // Fenced off from the dispatch below. Collecting abandoned waits is
      // housekeeping; firing due triggers is the loop's job. A store error here
      // must degrade to "waits not collected this tick", never to "nothing ran" —
      // and before this fence it did exactly that, because the throw escaped
      // straight past the dispatch loop.
      try {
        const sweptAt = new Date().toISOString();
        for (const parked of taskManager.getExpiredWaitingTriggers(sweptAt)) {
          // The same for an expired wait: a live test ends its own wait, as a test.
          if (this.activeTasks.get(parked.id)?.handRun === true) continue;
          // A wait whose deadline passed while the run that asked still holds its lease is left
          // here. That run, if it lives, ends its own wait: its wait closes the question at the
          // deadline, and the run records its end under its lease. If it died, the lost-wait sweep
          // above records it once its lease runs out: interrupted with no retry, any answer
          // detached. Ended here, it would be recorded failed with its answer still attached, and
          // a retry would start it again from the top and take that answer.
          if (this.#askingRunLeaseLives(parked.id, sweptAt) && !this.#isProposal(parked)) continue;
          // Read before the expiry below settles it, and from any status: the engine's own
          // expiry may already have settled the question (register: hand-run question origin).
          const asked = this.engine.getPromptStore()?.getLatestForTrigger(parked.id);
          try {
            this.engine.getPromptStore()?.expirePendingForTrigger(parked.id, 'timed_out');
          } catch (err: unknown) {
            process.stderr.write(
              `[lynox:worker] prompt settle failed for ${parked.id}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
          // A paused plan's wait, or one whose member's end is proven now, ends paused rather than
          // `failed`: the wait is over, the schedule is kept for the takeover (`plan-pause.ts`).
          if (this.#pauseForStop(parked.id)) {
            try {
              if (taskManager.endWait(parked.id, 'open')) this.#recordRun(taskManager, parked.id, PLAN_ENDED_RESULT, 'stopped', null, { keepSchedule: true });
            } catch (err: unknown) {
              process.stderr.write(`[lynox:worker] could not end the paused wait of ${parked.id}: ${processErrorText(err)}\n`);
            }
            continue;
          }
          // A proposal's wait came from a test run by hand: it ends back where it was, not
          // `failed`. Outside any run, so this asks the ROW.
          const proposal = mandateNeedsOwnerStamp(parked) || asked?.hand_run === 1;
          if (taskManager.endWait(parked.id, proposal ? 'open' : 'failed')) {
            // Ending the wait is not the whole job, and getting this wrong is a
            // LOOP rather than a stall. `next_run_at` still points at the run that
            // parked — a moment in the past — and `getDue`'s denylist deliberately
            // keeps a FAILED trigger due while it has a cron schedule (that is the
            // auto-recovery). So a swept cron trigger is due again on the very next
            // tick: it re-asks immediately instead of at its next occurrence.
            //
            // Recording it as the failed run it was puts it back through the same
            // branch logic that schedules every other outcome — next occurrence for
            // cron, interval for watch, `next_run_at = NULL` for a one-shot.
            //
            // INSIDE the `if`, and that placement is the point. An earlier comment
            // here said the ORDER mattered because `recordTaskRun` withholds status
            // writes from a parked trigger and would otherwise skip the scheduling.
            // That was false: the guard withholds only the STATUS, and `next_run_at`
            // is written either way, so both orders leave the same row. The real
            // reason is exactly-once FOR THIS CALLER: `endWait` resolves the race
            // against a live run's own un-park, so the sweep only stamps a result
            // when it won. Recording first would stamp a failed run onto a trigger
            // another party had already finished.
            //
            // ⚠ Not a system-wide guarantee, and an earlier draft of this comment
            // said it was. A run whose wait the sweep expired is NOT aborted — its
            // `promptUser` returns the dismissal marker and the agent turn carries
            // on — so `executeStandard` can still reach its own `recordTaskRun`
            // afterwards and overwrite what the sweep wrote. That a run which never
            // got its answer still reports success is §0 A7, which this wave does
            // not build; the overwrite is the same defect seen from the other end.
            try {
              // A proposal's expired question was a test's: recorded as one, so its
              // schedule stays as it was.
              // After a restart no run holds the starter; the question still says who asked.
              // ⚠ Stricter than the answer path (`#executeStandard`, which keeps a stamped plan's
              // retry): a question of a stamped plan's scheduled run and one of its mandate's start
              // by hand both carry that mandate and no hand flag, so after a restart they cannot be
              // told apart, and the one a request started must not be retried. Both lose the retry.
              const run = this.activeTasks.get(parked.id)
                ?? (asked && isMandateTag(asked.created_by) ? { starter: principalOfPrompt(asked) } : null);
              if (proposal) await runAsHandRun(parked.id, async () => { this.#recordRun(taskManager, parked.id, WAIT_EXPIRED_RESULT, 'failed', run); });
              else this.#recordRun(taskManager, parked.id, WAIT_EXPIRED_RESULT, 'failed', run);
            } catch (err: unknown) {
              process.stderr.write(
                // Recording the run computes the next occurrence, whose error quotes the stored cron expression or a
                // snippet of the watch config (URL, selector): text a model wrote.
                `[lynox:worker] could not record the expired wait for ${parked.id}: ${processErrorText(err)}\n`,
              );
            }
            process.stderr.write(
              `[lynox:worker] ${this.#planInLog(parked.title, parked.id)} waited past ${parked.waiting_until ?? '?'} without an answer — ended\n`,
            );
          }
        }
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:worker] wait sweep failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      // The consent reminder. `getDueTriggers` holds an unconfirmed `run_agent` trigger
      // back without touching it — no disable, no failed run, `next_run_at` kept so that
      // confirming makes it due in place — and that care is what made the wait invisible:
      // nothing ran, so nothing said anything. This tells the owner once per unconfirmed
      // phase, the first time such a trigger would have run. It records no run and changes
      // nothing else on the trigger. With no channel configured it waits rather than claiming
      // the reminder, so a channel added later still gets it; a channel that is configured but
      // fails to deliver does use it up (the router reports per channel, and retrying every
      // minute would be worse). Fenced like the wait sweep: a failure here must not stop the
      // dispatch below.
      try {
        if (this.notificationRouter.hasChannels()) {
          // Claimed only for a plan no erasure recorded and whose record reads (`#erasedNow`): the
          // reminder of any other is not sent (`#notify`), and claimed it would never be sent at all.
          const claimed = taskManager.getAwaitingConsentUnreminded()
            .filter((waiting) => this.#erasedNow(waiting.id) === false && taskManager.markConsentReminded(waiting.id));
          // Only the owner confirms a plan: a person with access cannot, so is not reminded.
          const notices = this.#notices();
          const messages = consentReminderMessages(claimed, notices);
          for (const [i, message] of messages.entries()) {
            // One message per plan names it in its body; the batch's summary names none.
            const named = messages.length === claimed.length ? claimed[i] : undefined;
            const say: SayNotice = named === undefined
              ? () => ({ title: message.title, body: message.body })
              : (plan) => ({ title: message.title, body: notices.consentOneBody(plan.withheld ? null : plan.title, storedUntrustedCause(named.created_untrusted) !== 'none') });
            void this.#notify({ ...message, audience: 'owner' }, ownSentence(named === undefined ? '' : reminderTitle(named.title), say));
          }
        }
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:worker] consent reminder failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      // The owner's hint that a store's access runs out soon (`store-token-refresh.ts`): only with a
      // channel, claimed on the grant before it is sent. No timer and no refresh of its own.
      try {
        const apiStore = this.engine.getApiStore();
        if (apiStore && this.notificationRouter.hasChannels()) {
          const { getLynoxDir } = await import('./config.js');
          for (const message of claimStoreReconnectHints(apiStore, join(getLynoxDir(), 'apis'), noticeLanguage(this.engine.config?.language))) {
            void this.#notify(message);
          }
        }
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] store reconnect hint failed: ${processErrorText(err)}\n`);
      }

      // The owner's notice of paused plans (`plan-pause.ts`), in the reminder's order: only with a
      // channel, claimed before it is sent, so two processes on one file send it once and none is
      // used up while no channel is registered. The server registers its push channel before it
      // starts the worker, so a pause from the boot sweep is told on the first tick when push is
      // set up. Fenced like the reminder.
      try {
        if (planPauseOn() && this.notificationRouter.hasChannels()) {
          const db = this.engine.getEngineDb()?.getDb();
          if (db !== undefined) {
            for (const message of claimPauseNotices(db, undefined, noticeLanguage(this.engine.config?.language))) void this.#notify(message);
          }
        }
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:worker] paused-plan notice failed: ${processErrorText(err)}\n`,
        );
      }

      // The owner's advance warning before a mandate's known end (`plan-pause.ts`), in the same
      // order: only with a channel, claimed before it is sent. Not awaited, so a slow channel does
      // not hold up the due plans below; the warning counts as given only once a channel accepted
      // it, and a warning no channel accepted is not sent again. Fenced like the notice.
      try {
        if (planPauseOn() && this.notificationRouter.hasChannels()) {
          const db = this.engine.getEngineDb()?.getDb();
          if (db !== undefined) {
            for (const { message, keys } of claimAdvanceWarnings(db, undefined, noticeLanguage(this.engine.config?.language))) {
              void this.#notify(message)
                .then((report) => { if (summarizeDelivery(report) === 'delivered') markWarningsDelivered(db, keys); })
                .catch((err: unknown) => {
                  process.stderr.write(`[lynox:worker] advance warning: sending it or recording it as delivered failed: ${processErrorText(err)}\n`);
                });
            }
          }
        }
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:worker] advance warning failed: ${processErrorText(err)}\n`,
        );
      }

      // Missed run detection: warn about tasks that were due >10min ago
      const now = Date.now();
      for (const task of dueTasks) {
        if (task.next_run_at) {
          const dueAt = new Date(task.next_run_at).getTime();
          const delayMs = now - dueAt;
          if (delayMs > 10 * 60_000) {
            const delayMin = Math.round(delayMs / 60_000);
            process.stderr.write(
              `[lynox:worker] Missed run: ${this.#planInLog(task.title, task.id)} was due ${String(delayMin)}min ago\n`,
            );
          }
        }
      }

      for (const task of dueTasks) {
        // Skip if already executing
        if (this.activeTasks.has(task.id)) continue;
        // An erasure record that cannot be read now leaves the plan due and untouched: nothing
        // reserved, leased or recorded, so a one-shot without retries is not spent on a refusal,
        // and the next tick reads again. The run frame's gate reads once more and refuses a plan
        // the record names.
        if (this.#erasedNow(task.id) === 'unreadable') continue;
        // Admission control against the daily/monthly cap. This loop is fully
        // synchronous and reservePersistentBudget is synchronous, so every
        // due-task's reservation lands before any executeTask body runs — that
        // atomicity is what closes the parallel-fire race (each task sees the
        // prior reservations instead of the same stale pre-run total).
        const estimate = reservationEstimate(task);
        // ⛔ A GRANT, not the worst case — and the run's own cap is lowered to match.
        //
        // `reservePersistentBudget` projects a run's WORST CASE onto recorded spend,
        // deliberately (see its comment), and that is sound WHILE the per-run cap is
        // smaller than the persistent cap. Nothing checked that precondition, and on a
        // plan whose daily cap is no larger than `WORKER_MAX_COST_USD` it does not hold:
        // the projection then tips at the first cent of recorded spend (`0.01 + cap >
        // cap`) and no scheduled agent task is admitted again until the daily window
        // rolls. On a plan whose daily cap is SMALLER than the worst case it never fits
        // at all, so such a task never runs once, from the first tick of the first day.
        // (The per-plan figures live with the plans, in the control plane, not here.)
        //
        // ⛔ THE COUPLING. Granting less than the worst case is only safe because
        // `capUSD` travels into the run's own `costGuard` below: restoring the constant
        // there would let the run spend the full worst case against a grant of a few
        // cents. The two numbers are one decision; whoever unpicks one unpicks both.
        //
        // ⚠ AND WHAT THE COUPLING DOES NOT REACH, so nobody reads it as a guarantee it
        // is not. It bounds THIS agent's own turns, nothing else:
        //   · the cost guard books a turn and only then compares, so the bound is
        //     `grant + one turn`, not `grant` (see MIN_VIABLE_RUN_USD);
        //   · `spawn_agent` children and the in-run `run_workflow` tool carry their own
        //     budgets and bill the same daily cap.
        // What this coupling removes is the standstill.
        //
        // Only `run_agent` is couplable: `executeStandard` and `executeWatch` each set a
        // per-run `costGuard`, so there is a number to lower. `run_workflow` has no
        // per-run cap of its own — its bound is the per-session ceiling — so it keeps the
        // worst-case reservation rather than a grant that nothing would enforce.
        const headroom = persistentBudgetHeadroom();
        // ⛔ The SESSION ceiling is in the min, and leaving it out was a real hole: the
        // worker is the one caller that always passes a `costGuard`, and
        // `Engine.createSession` applies the managed per-run ceiling only when the caller
        // passed none. So without this term a scheduled run was permitted MORE per run
        // than the same tenant's interactive chat, on every tier where the session
        // ceiling is the smaller number. `getSessionCostCeiling` was already imported for
        // `reservationEstimate`; it is the ceiling a single run cannot pass anyway.
        const sessionCeiling = getSessionCostCeiling();
        const capUSD = task.effect === 'run_agent' && headroom !== null
          ? Math.min(estimate, headroom, sessionCeiling)
          : null;
        const grant = capUSD ?? estimate;
        // Which budget to wait for, for the stop's way out: only when the room in the daily
        // or monthly budget, not the estimate or the session ceiling, set the grant, and only
        // the caps that recorded spend made short and a new day or month refills
        // (`budgetCapsToWaitFor`). Otherwise the way out stays "split it".
        const need = Math.min(estimate, sessionCeiling);
        // Only `executeStandard` (a run_agent turn outside a watch) reads it; other effects
        // carry it unread. A cap short on spend leaves less headroom than `need`, so it set
        // the grant too, short of spend recorded between the two reads.
        const capBy = budgetCapsToWaitFor(need);

        if (capUSD !== null && capUSD < MIN_VIABLE_RUN_USD) {
          // ⚠ This branch PREEMPTS the reservation below, which is where the name of the
          // cap comes from — so without the second sentence the log said "$0.00 of
          // headroom" and never which cap was exhausted. On a plan whose monthly cap
          // binds before its daily one that is the difference between "retry after
          // midnight" and "done for the month", i.e. the same two-states-look-alike
          // confusion the silence used to cause. `checkPersistentBudget` reads recorded
          // spend only and is the existing diagnosis for exactly this.
          const hit = checkPersistentBudget().reason;
          this.sayBudgetDeferred(
            task,
            `$${capUSD.toFixed(2)} of headroom left, under the $${MIN_VIABLE_RUN_USD.toFixed(2)} a run is given at minimum`
            + (hit === undefined ? '' : ` — ${hit}`),
          );
          // And to the owner, by what refused it: the log line alone reaches only
          // someone who reads the engine's log.
          this.#admissionRefused(task, MIN_VIABLE_RUN_USD, true);
          continue;
        }
        const reservation = reservePersistentBudget(grant);
        if (!reservation.allowed) {
          // Still reachable with a grant, which is why this branch stays: the reservation
          // recomputes recorded spend, so a write from another process can land between
          // the headroom read above and this call. The task stays due (next_run_at
          // untouched) and retries once budget frees or the daily window resets — but it
          // no longer does so SILENTLY, which is what made "never started" and "hung
          // scheduler" indistinguishable from outside.
          this.sayBudgetDeferred(task, reservation.reason ?? 'budget admission refused');
          this.#admissionRefused(task, grant, false);
          continue;
        }
        // Taken after the reservation, so a deferred task never holds a lease it does not use.
        const lease = this.takeLease(task.id, task.effect);
        if (lease === 'held' || lease === 'not_found') {
          releaseReservation(reservation);
          continue;
        }
        // AFTER the lease, so the word is true of a task that really proceeds. Said before
        // it, a task admitted by budget and then refused by the lease wrote "budget freed"
        // and then a fresh FIRST-deferral line next tick, as if it had never been deferred.
        this.sayBudgetAdmitted(task);
        if (lease === 'interrupted' && !RESUMES_AFTER_LOSS[task.effect]) {
          // A run the engine lost mid-way is not started again: what it already did — a
          // mail sent, a record written, tokens spent — would happen twice. It is recorded
          // `interrupted`, which schedules it exactly like a failure (the next
          // occurrence for a cron, nothing more for a one-shot, a retry where the owner
          // asked for retries — a retry does run it from the start, which is what retries
          // were set up for), and the owner can run it again by hand. Fenced per task: a
          // store error here must not stop the other due triggers of this tick; the lease
          // then stays and lapses again, and the run is reported once more, never re-run.
          releaseReservation(reservation);
          try {
            this.recordAndNotify(task, this.#notices().interrupted, 'interrupted');
            this.engine.getTaskManager()?.releaseLease(task.id, this.leaseHolder);
          } catch (err: unknown) {
            process.stderr.write(
              // Same as the expired wait above: the next occurrence's error quotes the cron or the watch config.
              `[lynox:worker] recording or releasing the interrupted run of ${task.id} failed: ${processErrorText(err)}\n`,
            );
          }
          continue;
        }
        // A run recorded `interrupted` may have left its question behind: the lost-wait sweep
        // closes it after its commit, best effort, and an answer can also come in after that.
        // Neither is this run's: an open question is closed, an answer detached, before it starts.
        // Only under the lease this loop now holds, so a fresh question of a run another process
        // just started is never touched. A proposal keeps its question.
        if (lease === 'claimed' && task.last_run_status === 'interrupted' && !this.#isProposal(task)) {
          try {
            this.#closeTriggerPrompts(task.id, lostRunReason(task));
          } catch (err: unknown) {
            process.stderr.write(`[lynox:worker] closing the question left by the interrupted run of ${task.id} failed: ${processErrorText(err)}\n`);
          }
        }
        // Fire and forget — don't await, execute in parallel. Release the
        // reservation once the task settles, via .finally so it runs even if
        // executeTask's synchronous prologue throws — a leaked reservation would
        // otherwise shrink the tenant's daily headroom for the process lifetime.
        // The run's cost guard is told its budget is held only when the grant IS that budget
        // (`capUSD`); an estimate-sized hold under a larger constant ceiling covers less than it.
        void this.executeTask(task, capUSD, undefined, capUSD !== null ? reservation : undefined, capBy)
          // run-group-starter: fires once, when this run settles; it only frees the run's budget reservation and reports no spend.
          .finally(() => releaseReservation(reservation));
      }
      // After the due triggers, and on its own: a drain that throws leaves the next tick's
      // due triggers as they were. No signal from the receiver wakes it, so an event waits
      // for the next tick at most.
      try {
        this.#drainWebhooks(taskManager);
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] webhook drain: ${processErrorText(err)}\n`);
      }
    } catch {
      // Best-effort — don't crash the loop
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The webhook drain: at most one recorded event per webhook
   * trigger per tick is run, as a run of its trigger, under the trigger's lease. Off with the
   * feature switch; then it does not read the table.
   *
   * Per trigger, in this order (the due loop's order):
   *   1. Its dropped events, and the count of deliveries not kept over its cap, are reported to the
   *      owner, each once.
   *   2. A run of it in this process → nothing more now.
   *   3. Checked live before anything is reserved: a trigger `findAcceptingWebhook` no longer
   *      returns, or that is gone, has all its waiting events dropped; otherwise its oldest
   *      waiting event is dropped if it is a Shopify event whose shop is no longer the connection's.
   *   4. Budget reserved, then the lease taken; a lease another process holds, or one a lost
   *      run left behind (`interrupted`, which a trigger without a next run never yields),
   *      gives both back and runs nothing.
   *   5. Under the lease, a `running` event nobody reported is reported once as of unknown
   *      outcome — it may have run — and is not run again by itself.
   *   6. The oldest event moves to `running` under a new attempt id, and the run starts in the
   *      frame every run of a trigger shares ({@link SlotEvent}); its outcome is written before
   *      the lease is given up.
   */
  #drainWebhooks(taskManager: NonNullable<ReturnType<Engine['getTaskManager']>>): void {
    if (!isFeatureEnabled('inbound-webhooks')) return;
    const engineDb = this.engine.getEngineDb();
    if (!engineDb) return;
    const ledger = new InboundEventStore(engineDb);
    const triggers = new TriggerStore(engineDb);
    const connections = new ConnectionStore(engineDb);
    const windowStart = new Date(Date.now() - EVENT_VALUES_KEPT_MS).toISOString();
    ledger.sweepValues(windowStart);
    ledger.tombstoneRows(windowStart);
    // The failure alarm first and on its own: a trigger whose deliveries all fail has no events to
    // drain, and an alarm that throws holds up no event.
    try {
      this.#sayWebhookAlarms(taskManager, new WebhookDeliveryCounts(engineDb));
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] webhook alarm: ${processErrorText(err)}\n`);
    }
    for (const triggerId of ledger.triggersWithWork()) {
      // One trigger that throws (a store error, a row that does not read) must not hold up the
      // triggers after it in every tick.
      try {
        const record = taskManager.getTrigger(triggerId);
        const title = record?.title ?? 'A webhook trigger';
        // A report for each event that did not end done; a done one is not told. Dropped
        // events are told together per reason, with their number: a trigger switched off with a
        // queue, or a sender with the route token and many signed bodies, would otherwise push
        // once per event. So are events whose run did not start (nothing of the AI budget free,
        // the daily or monthly budget used up, a check before the start): a cause that lasts
        // stops every event that comes. Any other failed one is told on its own.
        const dropped = new Map<string, number>();
        // The summaries go out even when a later claim throws: a dropped event already marked
        // reported is told by nothing else.
        try {
          // Deliveries the receiver did not keep over the cap are a count, not rows: taken here and
          // set back to 0, they are told with the dropped events of the same reason.
          const notKept = ledger.takeNotKept(triggerId);
          if (notKept > 0) dropped.set(QUEUE_FULL_REASON, notKept);
          for (const ended of ledger.unreportedEnds(triggerId)) {
            if (!ledger.markReported(ended.id)) continue;
            if (ended.state === 'dropped' || (ended.reason !== null && EVENT_NOT_STARTED_REASONS.has(ended.reason))) {
              // Only lynox's own sentences are told; any other text stays on the event.
              const why = ended.reason === null ? NO_REASON_RECORDED : isOwnEventReason(ended.reason) ? ended.reason : WITHHELD_REASON;
              dropped.set(why, (dropped.get(why) ?? 0) + 1);
              continue;
            }
            // A drop's reason is one of lynox's sentences, and so are some failures'; any other
            // failure's reason can hold the run's error, which may carry a third party's text, so
            // that one stays on the event and is not pushed.
            // A mapping refusal opens with lynox's sentence and goes on with the owner's own
            // workflow; only the sentence is told.
            // A run a spending limit stopped was told by its own push (`#recordLimitStop`), once per
            // stop of the same kind in a row, as a schedule's.
            if (ended.reason !== null && eventLimitStoppedStep(ended.reason) !== undefined) continue;
            // A run its paused plan ended is told by the pause's notice when that notice was claimed
            // after the run ended, or is still to be claimed and will be; otherwise (claimed before,
            // the switch off, the plan taken over or completed) the drain tells it itself, in the
            // pause's own sentence.
            const toldByPause = TOLD_BY_PAUSE.has(ended.reason ?? '');
            // The event is already marked reported: a check that throws tells it rather than lose it.
            if (toldByPause && this.#pauseNoticeCovers(engineDb, triggerId, ended.id)) continue;
            const said = ended.reason === null ? EVENT_RUN_FAILED
              : OWN_FAILURE_REASONS.has(ended.reason) || toldByPause ? ended.reason
              : ended.reason.startsWith(EVENT_MAPPING_REFUSED) ? EVENT_MAPPING_REFUSED
              : EVENT_RUN_FAILED;
            // The owner who stopped the run asked for it, and is not told of it again; nor of one
            // stopped because its chat was deleted (`stopChatRuns`). The reason stays on the event.
            if (said === EVENT_STOPPED || said === CHAT_DELETED_RESULT || UNTOLD_ERASED.has(ended.reason ?? '')) continue;
            // Stored in English, said in the owner's language (ux Rest-P rule 1).
            this.#sayEvent(triggerId, title, this.#notices().eventReason(said), record);
          }
        } finally {
          for (const [why, count] of dropped) {
            const n = this.#notices();
            this.#sayEvent(triggerId, title, n.eventsNotRun(count, why === WITHHELD_REASON ? n.eventReasonWithheld : eventReasonSaid(n, why, runLimitWayHere())), record);
          }
        }
        if (this.activeTasks.has(triggerId)) continue;
        const event = ledger.oldestReceived(triggerId);
        const accepting = triggers.findAcceptingWebhook(triggerId);
        const trigger = taskManager.getTrigger(triggerId);
        // As in the tick: an erasure record that cannot be read now leaves the events of a plan
        // that is still there received and a lost run unreported, and the next pass reads again.
        // Begun and refused, an event would end failed and never run; dropped as not live or moved,
        // the next pass would report it under the plan's title. A plan that is gone has no title to
        // report under, so its events are dropped below as before.
        if (trigger !== undefined && this.#erasedNow(triggerId) === 'unreadable') continue;
        if (accepting === undefined || trigger === undefined || trigger.id !== triggerId) {
          // All at once, and reported by the next pass, like every drop.
          if (event !== undefined) ledger.dropWaiting(triggerId, EVENT_TRIGGER_NOT_LIVE);
          continue;
        }
        if (event !== undefined && this.#eventShopMoved(accepting, event, connections)) {
          ledger.drop(event.id, EVENT_SHOP_MOVED);
          continue;
        }
        const lost = ledger.unreportedRunning(triggerId);
        if (event === undefined && lost.length === 0) continue;

        const grant = reservationEstimate(trigger);
        const reservation = reservePersistentBudget(grant);
        if (!reservation.allowed) {
          this.sayBudgetDeferred(trigger, reservation.reason ?? 'budget admission refused');
          // The event stays waiting, untouched; the owner hears why it has not run yet. Only
          // when one waits: a pass for a lost run's report alone has no run that did not start.
          if (event !== undefined) this.#admissionRefused(trigger, grant, false);
          continue;
        }
        let lease: ReturnType<WorkerLoop['takeLease']>;
        try {
          lease = this.takeLease(triggerId, trigger.effect);
        } catch (err: unknown) {
          // Not held up by the trigger's catch below with the reservation still taken.
          releaseReservation(reservation);
          throw err;
        }
        if (lease !== 'claimed') {
          releaseReservation(reservation);
          if (lease === 'interrupted') {
            // Fails closed: never read as `claimed`. The lease is ours now; give it back.
            process.stderr.write(`[lynox:worker] ${this.#planInLog(trigger.title, triggerId)} webhook trigger reported a lost run on its lease; no event run\n`);
            try { taskManager.releaseLease(triggerId, this.leaseHolder); } catch { /* it lapses on its own */ }
          }
          continue;
        }
        let started = false;
        try {
          for (const stale of lost) {
            if (ledger.markUnknownReported(stale.id)) {
              this.#sayEvent(triggerId, trigger.title, this.#notices().eventOutcomeUnknown, trigger);
            }
          }
          if (event === undefined) continue;
          const attemptId = randomUUID();
          if (!ledger.begin(event.id, attemptId)) continue;
          // Values that cannot be read now (another vault key) are not run as none: the event fails.
          // Its values are kept for a while, but nothing runs it again.
          if (event.valuesUnreadable) {
            ledger.finish(event.id, attemptId, { state: 'failed', reason: EVENT_VALUES_UNREADABLE });
            continue;
          }
          const slotEvent: SlotEvent = {
            eventId: event.id,
            attemptId,
            values: eventValues(event.valuesJson),
            // The names the trigger maps now, and every name the event's values were recorded
            // under: the spec can change after receipt, and the recorded values are what runs.
            mappedNames: [...new Set([...Object.keys(parseWebhookSpec(accepting.conditionJson)?.mapping ?? {}), ...Object.keys(eventValues(event.valuesJson))])],
            settle: (entry) => {
              ledger.finish(event.id, attemptId, outcomeOfRun(entry));
            },
          };
          started = true;
          // The row read again now that the lease is held, as `executeTask` does: an owner's takeover
          // of the plan may have committed since the read above.
          // run-group-starter: fires once, when this run settles; it only frees the run's budget reservation and reports no spend.
          void this.#runInSlot(this.#freshRecord(trigger), null, false, undefined, slotEvent).finally(() => releaseReservation(reservation));
        } finally {
          if (!started) {
            releaseReservation(reservation);
            try { taskManager.releaseLease(triggerId, this.leaseHolder); } catch { /* it lapses on its own */ }
          }
        }
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] webhook drain failed for trigger ${triggerId}: ${processErrorText(err)}\n`);
      }
    }
  }

  /**
   * The failure alarm (`webhook-alarm.ts`): each ended hour in which a webhook trigger's deliveries
   * failed verification and none passed is told once, through the drain's own notice path. The push
   * says the failures and points to the trigger's page, which names the repeats and the way out.
   * Claimed before it is said, so a second pass or a second process says nothing more. A trigger
   * that is gone is not told about.
   */
  #sayWebhookAlarms(taskManager: NonNullable<ReturnType<Engine['getTaskManager']>>, counts: WebhookDeliveryCounts): void {
    counts.sweep();
    for (const due of counts.dueAlarms()) {
      if (!counts.claim(due.triggerId, due.windowStart)) continue;
      const record = taskManager.getTrigger(due.triggerId);
      if (record === undefined || record.id !== due.triggerId) continue;
      this.#sayEvent(due.triggerId, record.title, this.#notices().webhookAlarm(due.failures), record);
    }
  }

  /**
   * Whether a Shopify event names another shop than the trigger's connection serves now. The
   * header is not signed — Shopify's HMAC covers the body only — and is worth comparing only
   * because the receiver checked it against the same connection when it recorded the event; a
   * receiver that stopped checking would make this test worthless without failing it.
   */
  #eventShopMoved(trigger: WebhookReceiverRow, event: InboundEventRecord, connections: ConnectionStore): boolean {
    if (parseWebhookSpec(trigger.conditionJson)?.verifier !== 'shopify-hmac') return false;
    const shopHost = trigger.sourceConnectionId === null ? null : connectionShopHost(connections.get(trigger.sourceConnectionId));
    let named: unknown;
    try { named = (JSON.parse(event.headersJson) as Record<string, unknown>)[SHOPIFY_SHOP_HEADER]; } catch { named = undefined; }
    return shopHost === null || typeof named !== 'string' || named.toLowerCase() !== shopHost;
  }

  /** {@link pauseNoticeCovers}, read as not covering when it cannot be read: told twice beats never. */
  #pauseNoticeCovers(engineDb: NonNullable<ReturnType<Engine['getEngineDb']>>, triggerId: string, eventId: string): boolean {
    try {
      return pauseNoticeCovers(engineDb.getDb(), triggerId, eventId);
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] pause notice check failed for trigger ${triggerId}: ${processErrorText(err)}\n`);
      return false;
    }
  }

  /**
   * One report of an event, outside any run: lynox's own sentence, never an error's text. The owner
   * reads it under the trigger's title. Beside the owner only the mandate that set the trigger up
   * hears it (`eventMandate`), under the name the plan has for that person (`#planNameFor`); no
   * trigger read, or a mark that does not name that person whole, and the owner alone hears it.
   */
  #sayEvent(triggerId: string, title: string, sentence: string, trigger: TriggerRecord | undefined): void {
    process.stderr.write(`[lynox:worker] ${this.#planInLog(title, triggerId)} ${sentence}\n`);
    if (!this.notificationRouter.hasChannels()) return;
    const say: SayNotice = (plan) => ({ title: `\u26a0 ${plan.title}`, body: sentence });
    const message = { ...say(saidAs(title)), taskId: triggerId, priority: 'normal' as const };
    void this.#notify({ ...message, audience: 'owner' }, ownSentence(title, say));
    const setter = trigger === undefined ? undefined : eventMandate(planAuthorshipOf(trigger));
    const to = setter === undefined ? null : questionMandate(setter);
    if (trigger === undefined || setter === undefined || to === null) return;
    const name = this.#planNameFor(trigger, setter);
    void this.#notify({ ...message, ...say(saidAs(name)), ...to }, ownSentence(name, say));
  }

  /**
   * The name the people with access read a plan by in a push to all of them: its title, or, where
   * its workflow ran from a chat not every one of them may read, `unsharedChatPlan` (the rule of the
   * trigger routes, `planChatUnreadable`; fail-closed). The owner keeps the title; a push to one
   * person alone names the plan for that person (`#planNameFor`).
   */
  #planNameForGrants(task: Pick<TriggerRecord, 'id' | 'title' | 'effect' | 'pipeline_id'>): string {
    return this.#planNameFor(task, undefined);
  }

  /**
   * The name `reader` reads a plan by in a push addressed to them alone (`questionMandate`): its
   * title, or `unsharedChatPlan` where its workflow ran from a chat that person may not read
   * (`chatsReaderCannotRead`, the rule of the trigger routes; fail-closed). The owner reads the
   * title. Without a reader, the name for a push to every person with access (`#planNameForGrants`).
   * Whoever a run is for (its planner, its starter, the one it asks) is judged as a reader too: a
   * person with access becomes one by switching an owner's plan on, without reading its chat.
   */
  #planNameFor(task: Pick<TriggerRecord, 'id' | 'title' | 'effect' | 'pipeline_id'>, reader: RequestPrincipal | undefined): string {
    return this.#planHiddenFrom(task, reader) ? WORKER_NOTICES[noticeLanguage(this.engine.config?.language)].unsharedChatPlan : task.title;
  }

  /** Whether {@link #planNameFor} names the plan otherwise than by its title for `reader`. */
  #planHiddenFrom(task: Pick<TriggerRecord, 'id' | 'effect' | 'pipeline_id'>, reader: RequestPrincipal | undefined): boolean {
    if (reader !== undefined && isOwnerPrincipal(reader)) return false;
    let history: ReturnType<Engine['getRunHistory']> | undefined;
    try { history = this.engine.getRunHistory(); } catch { history = undefined; }
    const unreadable = (chats: readonly string[]): ReadonlySet<string> => {
      const containment = this.engine.getToolContext().containment;
      if (reader !== undefined) return chatsReaderCannotRead(reader, history, containment, this.engine.getThreadStore(), chats);
      return history ? chatsNotEveryGrantReads(history, containment, chats) : new Set(['']);
    };
    return planChatUnreadable(task, history, { unreadable, gone: (chats) => chatsGone(this.engine.getThreadStore(), chats) });
  }

  /**
   * Say that a task was NOT started for budget, without flooding the log.
   *
   * ⚠ This is the visible half of the fix, and the reason it is needed: the code this
   * replaced `continue`d with no output at all, so from outside "the budget refused it"
   * and "the scheduler is wedged" produced the identical observation — nothing. The
   * reason string comes from `reservePersistentBudget`, which has always returned one;
   * nobody read it.
   *
   * First deferral, then at most one line per {@link DEFER_RELOG_MS} — not per tick. The
   * tick is a minute, so speaking every time would write ~1440 lines a day for ONE task,
   * which buries the line as thoroughly as the silence did.
   */
  private sayBudgetDeferred(task: TriggerRecord, reason: string): void {
    const now = Date.now();
    const saidAt = this.deferredSaidAt.get(task.id);
    if (saidAt !== undefined && now - saidAt < DEFER_RELOG_MS) return;
    const again = saidAt === undefined ? '' : ' (still)';
    this.deferredSaidAt.set(task.id, now);
    process.stderr.write(
      `[lynox:worker] Not started${again}: ${this.#planInLog(task.title, task.id)} — ${reason}\n`,
    );
  }

  /**
   * The transition back, said once, so a reader sees the deferral END and not only its
   * start. Called after the lease is held, so "admitted" is a statement about a task that
   * is actually proceeding — and it says "admitted" rather than "started" because what it
   * reports is the budget decision, not the run's outcome.
   */
  private sayBudgetAdmitted(task: TriggerRecord): void {
    if (!this.deferredSaidAt.delete(task.id)) return;
    process.stderr.write(
      `[lynox:worker] Budget freed: ${this.#planInLog(task.title, task.id)} is admitted again\n`,
    );
  }

  /**
   * @param capUSD The dollar ceiling the admission reserved for THIS run, or null for the
   * paths that do not reserve (the manual "Run now" below, and any direct caller). Null
   * keeps each executor's own constant, so an unreserved run behaves exactly as before.
   */
  private async executeTask(record: TriggerRecord, capUSD: number | null = null, marker?: HandRunMarker, hold?: PersistentBudgetReservation, capBy: readonly BudgetCapName[] = []): Promise<void> {
    // Who a plan depends on is read from the row as it is now, not as `getDue` returned it: the
    // owner's takeover (`plan-takeover.ts`) can commit in between, and every reader below — the
    // stamp checks, the plan's members and whom it acts for, the gate, the trail, the watch's
    // reader — would otherwise decide on the marks it covered. Off with the pause, as on main.
    const task = this.#freshRecord(record);
    // The one-time door (PRD customer-granted-operator-access §3.12 point 6): a marker
    // minted by a request for THIS trigger is the second disjunct of both stamp checks
    // below, and it is used up here, by the dispatch that sees it. Nothing passes them
    // without one the HTTP layer minted — not a principal, not a look-alike object, not
    // the same marker twice.
    //
    // A run that passes on it is a TEST of a proposal, and that is decided HERE, once,
    // from the row as it stood at dispatch — a proposal still waiting for the owner's
    // stamp — and carried by the run (hand-run-door.ts, `runAsHandRun`). Every writer
    // inside the run asks the run, not the row: the stamp may change while it is under way.
    const grant = this.#handRunDoor.consume(marker, task.id);
    const handRun = mandateNeedsOwnerStamp(task) && handRunCovers(grant, task);
    // Who started the run by hand, when a request did. It decides the run's TOOLS, and that
    // is separate from whether the run is a test: a mandate may start by hand a schedule it
    // set up that the owner has since stamped, which is no test (the stamp makes it due on
    // its own) and still a turn the mandate started (PRD §3.13 E4, D1). Without a grant the
    // run was started by the schedule or by the owner's "Run now", and it runs as the schedule's
    // run: for the mandate its plan acts for, else for the owner.
    //
    // It is read from the grant, so it holds for the attempt this dispatch starts.
    const starter = grant?.principal;
    if (!handRun || !grant) return this.#executeTask(task, capUSD, false, starter, hold, capBy);
    // One line per hand start, naming who started it. A process log, not a record.
    process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} test run by hand by ${principalTag(grant.principal)}\n`);
    return runAsHandRun(task.id, () => runAsTestRun(task.id, () => this.#executeTask(task, capUSD, true, grant.principal, hold, capBy)));
  }

  async #executeTask(task: TriggerRecord, capUSD: number | null, handRun: boolean, starter?: RequestPrincipal, hold?: PersistentBudgetReservation, capBy: readonly BudgetCapName[] = []): Promise<void> {
    return this.#runInSlot(task, capUSD, handRun, starter, undefined, hold, capBy);
  }

  /**
   * The frame of every run of a trigger: its deadline, its entry in `activeTasks`, the lease
   * heartbeat, the gates, the dispatch, the recorded end, and the lease given up last. A run of
   * a due trigger and a webhook run share it whole ({@link SlotEvent} says where they differ),
   * so a gate or a stop added here holds for both.
   *
   * How the run was started is decided here, once, for everything the run does
   * (`worker-run-start.ts`): a workflow the run's session starts records it. A hand run of
   * a mandate's proposal (`handRun`) always comes through `runTriggerNow`, inside the hand scope.
   */
  #runInSlot(task: TriggerRecord, capUSD: number | null, handRun: boolean, starter: RequestPrincipal | undefined, event: SlotEvent | undefined, hold?: PersistentBudgetReservation, capBy: readonly BudgetCapName[] = []): Promise<void> {
    const start: WorkerRunStart = isStartedByHand(task.id) ? 'hand'
      : event !== undefined ? 'event'
        : task.effect === 'run_agent' && this.#picksUpAnswer(task.id) ? 'answered' : 'schedule';
    return runAsWorkerRun(start, () => this.#runFramed(task, capUSD, handRun, starter, event, hold, capBy));
  }

  /** Whether this run picks up an answered question: then how the run that asked was started is
   *  not known here (`worker-run-start.ts`). Read only for `run_agent`, the one effect whose run
   *  asks a question under its trigger and picks the answer up (`executeStandard`), so the other
   *  effects' dispatch reads nothing more than before. A store that cannot be read must not throw out of
   *  here, before the frame exists; the frame's own read of the question then ends the run as it
   *  did before. */
  #picksUpAnswer(triggerId: string): boolean {
    try {
      return this.engine.getPromptStore()?.getAnsweredForTrigger(triggerId) !== undefined;
    } catch {
      return true;
    }
  }

  async #runFramed(task: TriggerRecord, capUSD: number | null, handRun: boolean, starter: RequestPrincipal | undefined, event: SlotEvent | undefined, hold?: PersistentBudgetReservation, capBy: readonly BudgetCapName[] = []): Promise<void> {
    const controller = new AbortController();

    // The execution deadline. It used to be an `AbortSignal.timeout()` wired to
    // `controller.abort()` while nothing in this file ever read the signal, so
    // the deadline fired into the void. The invariant that matters now: the
    // signal has a consumer — the prompt wait below — so `stop()` reaches a task
    // parked on a human instead of leaving it awaiting a promise nobody can
    // settle.
    //
    // PAUSABLE, and that is load-bearing rather than tidy: `ask_user` is exempt
    // from the per-tool cap (`Agent.TOOL_TIMEOUT_EXEMPT`), so while a task is
    // parked this deadline is the only clock that could fire. Unpaused it would
    // abort the run mid-question — the exact failure `WallClockBudget` was
    // written for on the HTTP path (its docstring cites issue #77: the human
    // answers, the run is already gone). Human think-time must not consume
    // compute budget.
    //
    // NOTE ON REACH: the timer aborts the controller, which today ends a WAIT.
    // It does not kill a computing run — that needs `session.abort()`, and
    // enabling it is a separate, measured decision: on one production instance
    // 1 of 17 pipeline runs and 1 of 58 headless runs ran past this 5-minute
    // default, the longest being 15.2 minutes AND SUCCEEDING. Turning a bound
    // on that has never fired would abort work that completes today.
    const budget = new WallClockBudget(this.taskTimeoutMs);
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = (): void => {
      deadlineTimer = setTimeout(() => controller.abort(), budget.arm(Date.now()));
      deadlineTimer.unref();
    };
    const pauseDeadline = (): void => {
      if (deadlineTimer === undefined) return;
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
      budget.pause(Date.now());
    };
    const resumeDeadline = (): void => {
      if (deadlineTimer !== undefined) return;
      armDeadline();
    };
    armDeadline();
    // Captured, never re-looked-up. `stop()` CLEARS the map, and the catch below reads
    // `stopRequested` to decide whether the run gets retried — through a fresh lookup
    // that found `undefined` after a shutdown, which recorded the stopped run as
    // `failed` and re-fired it with a backoff. Same rule, same reason as
    // `attachSession`: the entry object outlives its map entry.
    // Registered before anything awaits, so a second tick sees the run. The schedule's mandate
    // is known from the row; the workflow's is read inside the run, before the access gate.
    const entry: ActiveTask = {
      controller, ownerStop: new AbortController(), leaseStop: new AbortController(), effect: task.effect, bulkRunId: task.bulk_run_id, pauseDeadline, resumeDeadline, handRun, starter,
      planMembers: planMembers(planMandate(planAuthorshipOf(task)), undefined).members, event,
    };
    this.activeTasks.set(task.id, entry);
    // Taken by whichever run comes next, so it never outlives that run. A run started by hand is
    // the starter's, not the answer's, and runs. A webhook's runs are never marked (the re-arm
    // skips them), and a run of an event never reads the mark: events run only workflows
    // (`findAcceptingWebhook`), and the mark is read in `executeStandard` alone.
    if (this.#dueOnlyByAnswer.delete(task.id) && !isStartedByHand(task.id)) entry.dueOnlyByAnswer = true;
    // A renewal fails for two reasons, and only one is another process: the row can also
    // be gone, because the schedule was deleted while the run went on. That is said once,
    // since every later interval would only repeat it.
    let scheduleGone = false;
    const heartbeat = setInterval(() => {
      if (scheduleGone) return;
      try {
        const tm = this.engine.getTaskManager();
        const until = new Date(Date.now() + this.#leaseTtl(task.effect)).toISOString();
        const renewed = tm?.renewLease(task.id, this.leaseHolder, until);
        if (renewed === true) entry.leaseUntil = Date.parse(until);
        if (renewed === false) {
          if (!tm?.getTrigger(task.id)) {
            scheduleGone = true;
            process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} was deleted while it ran; the run continues and its end is not recorded on the schedule\n`);
          } else if (entry.displaced === true) {
            // The wait for its answer already ended the run for this loss, and said so.
          } else if (!stopsOnLostLease(task)) {
            process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} lost its run lease to another engine process\n`);
          } else {
            // Another process holds the lease, or nobody does: it may have taken the run for lost,
            // recorded it and started the next one. A model run stops here, as a run that finds its
            // lease gone while it waits for an answer does: its end is booked only under its lease
            // (`leaseFenced`), so nothing over the new holder's, and its own end is not told
            // (`displaced`). A step it already started when the lease went is not torn down; the
            // abort ends the run at its next turn or tool call, a workflow's stop (`leaseStop`) at its
            // next step. A watch is not stopped here (`STOPS_ON_LOST_LEASE`): its analysis session may
            // not be attached yet, and what the watch writes and tells after its analysis does not read
            // the booking.
            process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} lost its run lease to another engine process; the run stops here\n`);
            this.#endForLostLease(task, entry, true);
            clearInterval(heartbeat);
          }
        }
      } catch { /* best-effort: a missed renewal only shortens the lease, and the next one tries again */ }
    }, this.lease.heartbeatMs);
    heartbeat.unref();

    // AsyncLocalStorage — per-task context for logging/tracing
    const taskCtx: WorkerTaskContext = {
      taskId: task.id,
      taskTitle: task.title,
      taskType: task.effect,
      startedAt: Date.now(),
      run: entry,
    };

    let trail: PlanRunTrail | undefined;
    try {
      // Within the run of this plan, so what the run writes records the chats that wrote the plan
      // (`sourceChatsOf`).
      await runAsRunOfPlan(task.id, () => runWithLeaseGate(() => this.#leaseGate(task, entry), () => workerTaskStorage.run(taskCtx, async () => {
        // Dispatch on the EFFECT axis (S3-behaviour-a). This switch IS the
        // money-vs-deterministic boundary: run_workflow/run_agent may mint a Run
        // (→ managed onBeforeRun gate / onAfterRun debit); backup/notify never do. The one
        // stated exception: an effect may spend without minting a Run only if it gates and
        // debits each model call by itself — `bulk_judge` (PRD bulk-loop §3.1).
        // `effect` is read as a plain string (the store casts it from a TEXT column,
        // so a value the union doesn't know — a newer schema, a synced/corrupt row —
        // is possible at runtime) → the default fails CLOSED, never a money run.
        const effect: string = task.effect;
        // Erasure gate, before every other: a plan a store connection's erasure recorded
        // (`erased-plans.ts`) is about to be deleted, and its row stays until the erasure's sinks
        // run. A due time, an event or a hand start in that gap, here or in another engine process,
        // would run it after `stopPlanRuns` looked, so neither refused nor stopped. Read fresh from
        // engine.db, where the erasure writes its record and the approval queue reads it.
        const erased = this.#erasedNow(task.id);
        if (erased !== false) {
          await this.#refuseErased(task, entry, erased);
          return;
        }
        // Mandate gate — DEFENSE-IN-DEPTH backstop to the getDueTriggers exclusion (PRD
        // customer-granted-operator-access §3.12, §3.13). A trigger a mandate created or
        // last changed runs only after the OWNER stamped it, whatever its effect: a
        // `run_workflow` would otherwise run on the stamp of the workflow it names. The
        // owner's triggers never reach this (their tags are `owner` or absent).
        if (mandateNeedsOwnerStamp(task) && !handRun) {
          endEvent(entry, { state: 'dropped', reason: MANDATE_UNSTAMPED_RESULT });
          this.recordAndNotify(task, this.#notices().mandateUnstamped, false);
          return;
        }
        // Access gate, for every effect and every start (the schedule, a hand start by the owner
        // or by a mandate): a plan a mandate shaped runs only while that mandate's access is
        // live — the schedule's mandate and the workflow's, both. Otherwise it would keep acting
        // under the owner's stamp for someone whose access ended.
        // Only a workflow run reads anything more; every other effect stays as synchronous here
        // as it was.
        const plan = effect === 'run_workflow' ? await this.#planMembersOf(task) : planMembers(planMandate(planAuthorshipOf(task)), undefined);
        if (effect === 'run_workflow') {
          entry.planMembers = plan.members;
          if ('unreadable' in plan && plan.unreadable) {
            // A failure, not a stop: the read can succeed on a retry.
            await this.#refuseBeforeDispatch(task, entry, this.#notices().planAuthorsUnreadable);
            return;
          }
        }
        const ended = this.#planHasEnded(entry);
        // The pause (`plan-pause.ts`) sticks where the end above would not: read AFTER the
        // liveness above and fresh from engine.db, not from the record `getDue` returned. Another
        // process on the same file can commit a login that extends the grant together with the
        // pause between the two; in this order the gate sees one or the other. Recorded with the
        // schedule kept, and not pushed: the tick tells the owner, once.
        // A webhook run's event ends there, failed with the pause's reason and its values kept for
        // the retention window; the pause's notice tells the owner.
        if (this.#gatePause(task, ended)) return;
        if (ended) {
          endEvent(entry, { state: 'dropped', reason: PLAN_ENDED_RESULT });
          // A mandate's end does not undo itself, so a schedule meets this at every time it is due.
          // The owner hears it once; the later ones are recorded without a push.
          if (task.last_run_status === 'stopped' && task.last_run_result === PLAN_ENDED_RESULT) {
            this.#recordRun(this.engine.getTaskManager(), task.id, PLAN_ENDED_RESULT, 'stopped');
          } else {
            // Recorded as the stored sentence the takeover compares (`plan-takeover.ts`), said in the owner's language.
            this.recordAndNotify(task, PLAN_ENDED_RESULT, 'stopped', this.#notices().planEnded);
          }
          return;
        }
        // The run acts for the mandate that shaped its plan last (`planOf`), whoever starts it,
        // once the owner stamped the schedule: built for that mandate, its questions carry it, and
        // it may stop the run. Not a mandate's test run by hand of a schedule not stamped yet — that
        // run is its starter's own — and not a bulk effect, whose run carries its own planner.
        if (plan.of !== undefined && !mandateNeedsOwnerStamp(task) && !effect.startsWith('bulk_')) entry.planOf = plan.of;
        // A mandate starts by hand only a plan that acts for it. A plan acts for whichever member
        // changed it last, so the trigger of one mandate on a workflow another changed later acts
        // for the other: started by the first, it would run in the other's name.
        if (entry.planOf !== undefined && entry.starter !== undefined && !isOwnerPrincipal(entry.starter)
          && principalTag(entry.starter) !== principalTag(entry.planOf)) {
          await this.#refuseBeforeDispatch(task, entry, this.#notices().planOfAnother);
          return;
        }
        // Nothing that calls a model runs while a saved tier holds a model this engine does not
        // know (`assertNoLockedSlot`): its band has nowhere safe to go, and the run's session would
        // carry its content to the other bands. The deterministic effects (backup, reminder, the
        // bulk reads and writes) call no model and go on. Checked before a mandate's trail opens,
        // so a run that does not start leaves no start there.
        if (effect === 'run_agent' || effect === 'run_workflow' || effect === 'bulk_judge') {
          const locked = lockedTierSlots()[0];
          if (locked !== undefined) {
            await this.#holdForLockedSlot(task, entry, locked.tier);
            return;
          }
        }
        // A run that acts for a mandate is on that mandate's trail from start to end, and it does
        // not start when its start cannot be written there.
        if (entry.planOf !== undefined) {
          const opened = planRunTrail(entry.planOf, this.engine.getAuditLog(), task.id, entry.starter ?? (isStartedByHand(task.id) ? OWNER_PRINCIPAL : undefined));
          try {
            opened.begin();
          } catch {
            await this.#refuseBeforeDispatch(task, entry, this.#notices().planRunUnrecorded);
            return;
          }
          trail = opened;
          entry.planRun = opened.key;
        }
        const dispatch = async (): Promise<void> => {
          switch (effect) {
            case 'backup':
              await this.executeBackup(task);
              break;
            case 'notify':
              // Standalone reminder — notification only, no agent run. The
              // mail-anchored variant lives in inbox-reminder-poller.ts; this handles
              // user-created reminders (chat /reminder, AutomationHub) that may or may
              // not link to an inbox item.
              await this.executeReminder(task);
              break;
            case 'run_workflow':
              // executePipeline handles a null target_workflow_id (FK ON DELETE SET
              // NULL nulls a deleted workflow's link) as a benign skip — never a
              // fall-through to an autonomous run of the title.
              // The run reads the owner's stop (`ownerStop`) before each step and ends its step
              // agents on it, so it has a stop handle — set at the hand-over.
              entry.readsSignal = true;
              this.#stopIfStarterEnded(entry, starter, task.id);
              // The confirmation this plan was read with, whenever the run acts for a mandate (with a
              // list or without): its principal and its list come from that read, so the runner
              // refuses a copy of the workflow confirmed since (`stampedWorkflowRefusal`). The
              // owner's own run acts for nobody else and reads the copy it finds. Every run also
              // hands on whom the plan's read acts for (`plan.of`): the runner refuses a copy that
              // acts for another since (`authorshipMovedRefusal`), in either direction.
              await this.executePipeline(task, starter, entry.ownerStop.signal, entry.event, entry.planOf !== undefined ? stampedWf : undefined, { of: plan.of }, entry.leaseStop?.signal);
              break;
            case 'run_agent':
              // Consent gate (triggers-consent) — DEFENSE-IN-DEPTH backstop to the
              // primary getDueTriggers exclusion. A `run_agent` trigger runs an
              // AUTONOMOUS agent turn (the injection-amplification surface), so unlike
              // the deterministic effects it needs an explicit human first-run-confirm
              // (`run_workflow` has its own confirmedAt gate in executePipeline;
              // backup/notify are deterministic → exempt). getDueTriggers already
              // excludes an unconfirmed one, so this branch is normally unreachable (the
              // owner hears about such a trigger from the consent reminder in tick); if
              // a `confirmed_at`-less run_agent trigger ever reaches dispatch (a direct
              // executeTask call, a bypassed read path), refuse it — record + stop,
              // NEVER mint the autonomous run.
              if (!task.confirmed_at && !handRun) {
                this.recordAndNotify(task, this.#notices().confirmationSkipped, false);
                break;
              }
              // Source-gated executor choice — NOT a money boundary (both branches are
              // the run_agent effect = may mint a Run). A `watch` source runs its
              // change-detection gate first (executeWatch: no change → no spend); any
              // other source runs the agent turn directly (executeStandard).
              if (task.source === 'watch') {
                await this.executeWatch(task, capUSD, starter);
              } else {
                await this.executeStandard(task, capUSD, starter, hold, capBy);
              }
              break;
            case 'bulk_apply':
            case 'bulk_undo':
              // Deterministic: writes an APPROVED bulk run's targets, mints no Run. The
              // consent is the approval route that armed this trigger (PRD
              // bulk-changes-reversible §3.4); the handler refuses any run that is not
              // approved, inside its window and matching the approved checksum.
              // A stop reaches it between targets: `stopTask` records the owner's stop in the run's
              // ledger (`BulkLedger.requestStop`), which `runBulkEffect` reads there. The flag is
              // set at the hand-over, as for `bulk_preview`, so the route answers a stop here.
              entry.readsSignal = true;
              await this.executeBulk(task, effect, () => entry.stopMarkFailed === true);
              break;
            case 'bulk_preview':
              // Deterministic: reads a planned external run's targets into its ledger and
              // writes none of them. Its trigger is armed only by the owner starting or
              // resuming the read; the handler refuses any run that is not planned and unhalted.
              // The one handler that polls the run's signal (`runBulkPreview` checks
              // `deps.signal` between targets), so for this effect the controller IS the
              // stop handle. Set HERE, at the hand-over, so the flag and the signal
              // cannot drift apart — and so no list of effect names has to be kept true.
              entry.readsSignal = true;
              await this.executeBulkPreview(task, controller.signal, () => entry.stopRequested === true);
              break;
            case 'bulk_judge':
              // Spends money without minting a Run: one model call per target, each behind its
              // own gate and booked by its own report (the stated exception to the boundary
              // above). Armed only by the owner's start of a judged run; the handler refuses
              // any run that is not planned and unhalted. Reads the signal between targets.
              entry.readsSignal = true;
              await this.executeBulkJudge(task, controller.signal, () => entry.stopRequested === true);
              break;
            default:
              // Fail-closed (RU2): an unknown effect must NOT reach an autonomous
              // money-spending run. Record + stop, so it stops re-firing every tick.
              this.recordAndNotify(task, this.#notices().unknownEffect(effect), false);
          }
        };
        // The mandate's own connections the owner's stamp lists for this run, read once here and
        // held to the stamp they were written with: a stamp moved since the snapshot this run was
        // leased from, or a workflow confirmed again since the stamp, leaves none.
        let stamp: readonly StampEntry[] | null = null;
        const stampedWf = (plan as { workflowConfirmedAt?: string | null }).workflowConfirmedAt ?? null;
        if (entry.planOf !== undefined) {
          const row = this.engine.getRunHistory?.()?.getTriggerStampConnections?.(task.id);
          if (row !== undefined && row.confirmedAt === (task.confirmed_at ?? null)) stamp = stampFromRow(row.stampConnections, row.confirmedAt, stampedWf);
        }
        // Outermost, so every request of the run — whichever effect, whichever plan — notes a
        // refused member connection where `#recordRun` and the notification read it.
        // The title goes with it: the owner's wording of a line names the plan (UX-065).
        const collected = runCollectingMemberNotes(() => (entry.planOf !== undefined ? runAsPlanOf(entry.planOf, dispatch, stamp, trail?.key) : dispatch()), task.title);
        entry.memberNotes = collected.notes;
        await collected.done;
      })));
    } catch (err: unknown) {
      // Bugsink capture for background task failures
      void import('./error-reporting.js').then(({ captureError }) => {
        import('@sentry/node').then((Sentry) => {
          Sentry.withScope((scope) => {
            scope.setTag('task.id', task.id);
            scope.setTag('task.source', task.source);
            scope.setTag('task.effect', task.effect);
            scope.setTag('source', 'worker-loop');
            captureError(err);
          });
        }).catch(() => {
          // @sentry/node not installed — use basic capture
          captureError(err);
        });
      }).catch(() => {});

      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      // Masked ONCE, here, where the text is known to be a provider's error and
      // before it forks. It forks three ways — the stored run result, the
      // notification body, and the follow-up prompt — and only the first of
      // those stays on the instance. An earlier attempt masked it inside
      // `recordTaskRun` instead, which covered the stored copy and left the
      // notification, i.e. the one reader that leaves the machine, untouched.
      //
      // Masking here rather than at the store also keeps it OFF the results
      // that are not errors: `recordTaskRun` is called with a watch run's
      // SUMMARY too, and `includeGeneric` eats any 40-character run — a commit
      // SHA, a page slug — so a summary masked on the way in would be compared
      // against a masked baseline on the next tick.
      const rawErrorMsg = isTimeout
        ? `Task timed out after ${Math.round(this.taskTimeoutMs / 1000)}s`
        : (err instanceof Error ? err.message : String(err));
      const errorMsg = maskSecretPatterns(rawErrorMsg, { includeGeneric: true });
      // ⭐ A stop outranks both. The abort that ends the run is indistinguishable from a
      // deadline expiry at the signal, so the cause comes from the flag the owner's stop
      // sets — and getting this wrong is not cosmetic: `failed` and `timeout` both enter
      // the backoff re-fire in `recordTaskRun`, so a stop recorded as either would
      // RESTART the run its owner just stopped.
      // The captured ENTRY, not a lookup: by the time a stopped run's error has
      // unwound (`Session.run`'s own catch awaits an import, a run update, the
      // after-run hooks and a totals rollup first), a shutdown may have cleared the
      // map — and a lookup that misses reads as "not stopped", which sends the run its
      // owner stopped straight into the backoff re-fire.
      //
      // ⛔ AND THE ABORT MUST HAVE LANDED. `RunAbortedError` is thrown by `Agent.send`
      // exactly when its controller was aborted, so the conjunction says "the owner
      // asked AND that is why this ended". The flag alone was wrong in a way that only
      // shows up later: `Session.abort()` reaches a null agent controller whenever no
      // send is in flight, and the flag is never cleared — so a provider error twenty
      // minutes after a stop that missed was recorded as the owner's stop, told the
      // model "STOPPED BY ITS OWNER: <provider error>", and lost the retry it was owed.
      // A stop that missed does not rename a failure with a cause of its own, which is
      // what the route's 202 promises: a request, never a confirmation. ⚠ It is not
      // without ANY effect: the controller stays aborted, so a question the run asks
      // afterwards is dismissed at once and the run is recorded stopped (the 202 note
      // says so).
      //
      // ⛔ The EXACT class, not `instanceof`. `ToolLoopBreakError` and
      // `ContinuationLoopError` extend `RunAbortedError`, and both are the agent ending
      // its own run — so a stop that missed, followed by a loop break, was recorded as
      // the owner's stop and lost its retry, the defect two lines up through a subclass.
      // `Agent.send` throws the base class itself, and only it, when its controller was
      // aborted. A subclass added later reads as a failure until someone decides
      // otherwise, which is the direction that keeps the retry.
      const wasStopped = entry.stopRequested === true
        && err instanceof RunAbortedError
        && Object.getPrototypeOf(err) === RunAbortedError.prototype;
      const status = wasStopped
        ? 'stopped' as const
        : (isTimeout ? 'timeout' as const : 'failed' as const);

      // Whether the run will be retried is what recording it decided — read back from
      // `recordTaskRun`, not recomputed here. A copy of its conditions stood here and
      // drifted: it counted a retry for a cron or a watch with retries set, which is never
      // retried, and for a schedule deleted while it ran, which has no row to retry from;
      // either failure was then reported by nothing. What the copy guarded still holds,
      // because `recordTaskRun` decides it the same way:
      //
      // ⛔ Derived from the STATUS, not from the counters alone. `recordTaskRun` sends
      // only `failed` and `timeout` into the backoff, so after a stop the counters still
      // read "it will try again" while nothing will — and this value's SECOND job is to
      // suppress the failure notification. A retriable one-shot that was stopped
      // therefore ended in silence: no retry, and no word to the owner either. Losing
      // the retry is intended (the owner's last instruction was stop); losing the
      // notification with it was not.
      // A test run by hand is never retried (`recordTaskRun` leaves its schedule alone),
      // so its failure is reported now or never.
      // Nor is a run a non-owner started by hand: a retry carries no request, so it would run as
      // the schedule's run, not the request's (§3.12 point 6, "once per request").
      const taskManager = this.engine.getTaskManager();
      const refusedNotice = typeof err === 'object' && err !== null ? ORIGIN_NOTICE_OF_ERROR.get(err) : undefined;
      const recordedError = refusedNotice === undefined ? errorMsg : `${refusedNotice.owner}\n\n${errorMsg}`;
      // A watch that could not read its page failed for a cause lynox told: stored with the run, so
      // the trigger list can say it (`blocked_reason`). Any other error stores none.
      const runCause: RunCause | undefined = status === 'failed' && err instanceof WatchFetchFailure ? { kind: 'watch_fetch', cause: err.watchCause } : undefined;
      const readRefused = status === 'failed' && typeof err === 'object' && err !== null ? HELD_CAUSE_OF_ERROR.get(err) : undefined;
      // The refusal notice goes with the lines a person with access reads in its place (`runEndFor`).
      const withRefused = refusedNotice === undefined ? {} : { refused: refusedNotice };
      const leaseEnded = typeof err === 'object' && err !== null ? LEASE_ENDED_OF_ERROR.get(err) : undefined;
      const { retry: willRetry, displaced } = this.#recordRun(taskManager, task.id, recordedError, status, entry,
        leaseEnded !== undefined ? { runId: leaseEnded.runId, ...(leaseEnded.noRetry ? { noRetry: true as const } : {}), ...withRefused }
          : readRefused !== undefined ? { cause: readRefused, noRetry: true, ...withRefused } : runCause === undefined ? (refusedNotice === undefined ? undefined : withRefused) : { cause: runCause, ...withRefused });
      if (displaced) this.#logDisplaced(task, err);

      // If the task was parked on a human it was interrupted while waiting.
      // It used to be RESOLVED with 'Task failed while waiting for your
      // response.' — a sentence delivered into the slot a user answer occupies,
      // which the model cannot tell from an answer. Aborting the controller
      // ends the store wait as `aborted` instead, a state the caller reads as
      // a non-answer.
      entry.pauseDeadline();
      entry.controller.abort();

      // Only notify when no retry comes (`willRetry` above) — or on a stop, which does
      // not retry and so has no later attempt to report. A cron or a watch is never
      // retried, so each of its failed runs reports. ⚠ A stop is not "final" either: a stopped CRON
      // keeps its schedule and a stopped watch its interval (`recordTaskRun` computes
      // both), so what ends here is the RUN, not necessarily the trigger. The word and
      // the follow-ups differ because the reader's next move does: "Explain why this
      // failed" is the wrong offer for a run that did what it was told.
      // A webhook run's failure is told once, by the drain from its event, not here too; a paused
      // plan's stop is told by the tick's notice, once (`plan-pause.ts`).
      // Nor a run whose question a teardown kept for the next process: it is not over, and it
      // tells its real end when the answer re-arms it (`ActiveTask.questionKept`, U-420).
      // Nor a bulk run whose lease this loop lost while it failed (`displaced`, see `#recordRun`):
      // its end is told by the loop that runs it now, or by the run its schedule starts again.
      // Nor a run stopped because its chat was deleted: the owner deleted it (`stopChatRuns`).
      if (!willRetry && !displaced && entry.event === undefined && entry.endedPaused !== true && entry.questionKept !== true && !(status === 'stopped' && entry.chatDeleted === true) && this.notificationRouter.hasChannels()) {
        const stopped = status === 'stopped';
        // The push leaves the instance: a contained run's error goes out as class and status
        // only (`error-egress.ts`). A timeout keeps its text, which lynox wrote itself (above).
        // The stored run result keeps the masked full text.
        const reduce = errorTextReduced(this.engine.getToolContext().containment, {
          threadId: entry.session?.sessionId, bulkRunId: task.bulk_run_id ?? undefined,
        });
        const pushedMsg = reduce && !isTimeout ? errorText(err, true) : errorMsg;
        const notices = this.#notices();
        const failedEnd: BulkPushEnd = stopped ? 'stopped' : this.#bulkRunHalted(task) ? 'halted' : 'failed';
        const failedTitle = (name: string): string => `${stopped ? '\u23f9' : '\u2717'} ${this.#pushTitleOf(task, failedEnd, name)}`;
        const failure: Omit<NotificationMessage, 'audience' | 'mandateId'> = {
          title: failedTitle(task.title),
          body: stopped ? notices.stoppedWith(pushedMsg) : notices.failed(pushedMsg),
          taskId: task.id,
          priority: stopped ? 'normal' : 'high',
          // The tasks stay English model text: no channel shows them (`WorkerNotices.chipRunAgain`).
          followUps: stopped
            ? [{ label: notices.chipRunAgain, task: stripHidden(task.description ?? task.title) }]
            : [
              { label: notices.chipRetry, task: stripHidden(task.description ?? task.title) },
              { label: notices.chipExplain, task: `Explain why this failed: ${stripHidden(task.title)} — Error: ${stripHidden(pushedMsg)}` },
            ],
        };
        // The run's title, error and task can name what the owner's mail holds: to the owner's
        // devices, and to the mandate the run is for, whose run it is. A push skips the access
        // trail and lands on a lock screen.
        await this.#notify({ ...failure, audience: 'owner' });
        // The captured ENTRY, not a lookup (above): a shutdown may have cleared the map, and a
        // mandate's answer may have made the run its own since it started (`starter`).
        const failedForWho = entry.planOf ?? entry.starter ?? OWNER_PRINCIPAL;
        const failedFor = questionMandate(failedForWho);
        if (failedFor !== null) {
          // That person reads the plan by the name it has for them (`#planNameFor`); where that is
          // not its title, without the follow-ups, which carry its title and instruction.
          const { followUps: _followUps, ...withoutFollowUps } = failure;
          // Where not, also without the error or the stop's result: it can carry the chat's words.
          // A timeout's text is lynox's own sentence (the deadline above), so it stays as everyone
          // reads it. A stop says only that it stopped: "on your instruction" would be untrue for a
          // reader who did not stop it, and lynox's own stop sentence (`RunAbortedError`) adds
          // nothing; any other stop text is left out by name (U-541 N5). Told by the run's own
          // message, not the pushed one: a contained run pushes the class name, never that sentence.
          const hiddenBody = status === 'timeout'
            ? failure.body
            : stopped
              ? (rawErrorMsg.length > 0 && rawErrorMsg !== runAbortedText() ? `${notices.stoppedUnshared} ${notices.resultLeftOutUnshared}` : notices.stoppedUnshared)
              : notices.failedUnshared;
          await this.#notify(!this.#planHiddenFrom(task, failedForWho) ? { ...failure, ...failedFor } : { ...withoutFollowUps, title: failedTitle(this.#planNameFor(task, failedForWho)), body: hiddenBody, ...failedFor });
        }
      }
    } finally {
      // Clear the deadline timer before dropping the entry, off the captured ENTRY: a
      // lookup here is the third instance of the defect this change repaired twice, and
      // it sat beside a comment calling `pauseDeadline` "the only handle on it once the
      // map entry is gone" — which is precisely what a lookup through the map cannot
      // reach. Harmless until now only because `stop()` pauses each deadline before
      // clearing.
      entry.pauseDeadline();
      // After the result is recorded, which is what the row names.
      trail?.end(entry.ended);
      this.activeTasks.delete(task.id);
      // After the result is recorded, so `next_run_at` has moved before the row is free.
      clearInterval(heartbeat);
      try {
        // An event's outcome is written while the lease still holds ([L1]): a drain of another
        // process cannot take the event up between the run's end and its row. A settle that
        // fails leaves the row `running`, which the next drain reports as of unknown outcome;
        // it never keeps the lease.
        if (event !== undefined) {
          try {
            this.#settleEvent(task.id, event, entry);
          } catch (err: unknown) {
            process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} could not record the outcome of event ${event.eventId}: ${processErrorText(err)}\n`);
          }
        }
      } finally {
        try {
          // Before the lease goes: a call still made in the run's context after its frame ended
          // (a promise it left behind) is refused, not let through on the lease's old end.
          entry.leaseGateClosed = true;
          entry.leaseUntil = undefined;
          this.engine.getTaskManager()?.releaseLease(task.id, this.leaseHolder);
        } catch { /* a lease left behind lapses on its own */ }
      }
    }
  }

  /**
   * Whether a run's wait ended because the run was taken for lost: its question was closed as a
   * lost run, or (for a run that parked under its lease) this loop no longer holds that lease.
   * A store that cannot say reads as no: the run goes on as before.
   */
  #lostWhileWaiting(id: string, promptId: string, active: ActiveTask | undefined): boolean {
    try {
      const reason = this.engine.getPromptStore()?.getById(promptId)?.closed_reason;
      if (reason === 'run_lost_scheduled' || reason === 'run_lost_one_shot') return true;
    } catch { /* read as not closed as lost */ }
    return active !== undefined && active.leaseFenced === true && this.#leaseLostAt(id);
  }

  /**
   * Renew this loop's run lease of `task` in one write, so the run holds it from here on: a
   * process that would take the run for lost or claim its trigger reads the lease's end in the
   * same transaction as its own write, and finds it alive. False when another holder has it or
   * nobody does. `failed` when the write or the read after it throws: most likely another
   * process holds the write lock, which is exactly when the run may be taken for lost, so the
   * caller does not go on as if it held the lease. Undefined when there is nothing to renew (no
   * task manager, the trigger is gone): the run goes on as before.
   */
  #keepLease(task: Pick<TriggerRecord, 'id' | 'effect'>): boolean | 'failed' | undefined {
    const tm = this.engine.getTaskManager();
    if (!tm) return undefined;
    try {
      const until = Date.now() + this.#leaseTtl(task.effect);
      if (tm.renewLease(task.id, this.leaseHolder, new Date(until).toISOString())) {
        const live = this.activeTasks.get(task.id);
        if (live !== undefined) live.leaseUntil = until;
        return true;
      }
      return tm.getTrigger(task.id) ? false : undefined;
    } catch {
      return 'failed';
    }
  }

  /**
   * A run that no longer holds its lease, or cannot tell: its end is booked only under its lease
   * (`leaseFenced`), so nothing over a new holder's record. One that lost it (`lost`) does not tell
   * its own end either (`displaced`); one whose renewal failed may still hold it, and then books and
   * tells its end as a run that failed. A model run and a workflow run (`stopsOnLostLease`) are
   * stopped as well, a workflow by its own stop (`leaseStop`), which ends it before its next step
   * and ends a question's wait without the teardown; any other run goes on, and every further tool
   * call of it is refused (`leaseGateClosed`).
   */
  #endForLostLease(task: Pick<TriggerRecord, 'effect' | 'source'>, entry: ActiveTask, lost: boolean): void {
    if (lost) entry.displaced = true;
    entry.leaseFenced = true;
    if (!stopsOnLostLease(task)) return;
    if (task.effect === 'run_workflow') {
      entry.leaseStop?.abort();
      return;
    }
    try { entry.session?.abort(); } catch { /* the controller abort below still ends the run */ }
    entry.controller.abort();
  }

  /**
   * Whether a tool call of `task`'s run may go (`run-lease-gate.ts`), asked right before each
   * call in the run, its spawned agents and its workflow steps. While this loop knows the lease
   * to be its own (`leaseUntil`, the end of the last renewal that succeeded) nothing is read or
   * written: before that end no other process can take the run. After it the lease is renewed
   * first, by the same step as before an answer is taken (`#keepLease`). Renewed, or the trigger
   * gone (the run goes on as before): the call goes. Another holder, nobody, or a renewal that
   * failed: the call does not go, nor any later one of the run (`leaseGateClosed`), and the run
   * ends as one that lost its lease or cannot tell (`#endForLostLease`). The local end is trusted
   * only up to {@link LEASE_CLOCK_MARGIN_MS} before it, for processes whose clocks differ. A call
   * already running when the lease went is not torn down.
   */
  #leaseGate(task: TriggerRecord, entry: ActiveTask): boolean {
    if (entry.displaced === true || entry.leaseGateClosed === true) return false;
    if (entry.leaseUntil !== undefined && Date.now() < entry.leaseUntil - LEASE_CLOCK_MARGIN_MS) return true;
    const kept = this.#keepLease(task);
    if (kept === true) return true;
    // The trigger is gone (or there is no store): nothing can take the run, so it is not asked again.
    if (kept === undefined) { entry.leaseUntil = Number.POSITIVE_INFINITY; return true; }
    entry.leaseGateClosed = true;
    const stops = stopsOnLostLease(task);
    if (kept === 'failed') {
      process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} could not renew its run lease before a tool call; the call is not made${stops ? ' and the run stops here' : ''}\n`);
    } else {
      process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} no longer holds its run lease at a tool call; the call is not made${stops ? ' and the run stops here' : ''}\n`);
    }
    this.#endForLostLease(task, entry, kept === false);
    return false;
  }

  /**
   * Whether this loop no longer holds the run lease of `id`: nobody holds it, or another holder
   * does. False when the trigger is gone or the lease cannot be read.
   */
  #leaseLostAt(id: string): boolean {
    try {
      const lease = this.engine.getTaskManager()?.leaseOf(id) ?? null;
      return lease !== null && lease.holder !== this.leaseHolder;
    } catch {
      return false;
    }
  }

  /**
   * Run `write` while this loop holds the trigger's run lease. False when another holder has it:
   * a loop another engine process took the trigger over from leaves the run to that loop, which
   * reads it on, and the write does not happen. Without a run history there is no lease to hold,
   * and `write` runs.
   */
  #underRunLease(task: TriggerRecord, write: () => void): boolean {
    const history = this.engine.getRunHistory();
    if (!history) { write(); return true; }
    return history.underTriggerLease(task.id, this.leaseHolder, write).held;
  }

  /**
   * The ledger a bulk tick works on, and the stop it reads. While bulk runs are on: the live
   * ledger and the run's own signal. While they are OFF (`Engine._applyBulkSwitch`, or a boot
   * after the control plane removed the flag): the switched-off ledger with the owner's stop
   * already given, so the tick ends the run exactly as `stopBulkTasks` ends a running one — an
   * atomic run rolled back, any other halted where it stood — and writes nothing. Skipping
   * instead would leave a run that was waiting between ticks unhalted with its trigger spent,
   * and an atomic one half written. Null ledger only without engine.db.
   *
   * `stopCause`: who that stop came from. `operator` where the lynox team turned bulk runs off for
   * this pool instance and the owner did not (`Engine.bulkOffByOperator`): the run's halt then
   * stores the team's reason, and the owner is told. An engine without that reading (a test's
   * stand-in) reads as the owner's, as before.
   */
  private bulkTick(signal: AbortSignal, ownerStopped: () => boolean): { ledger: ReturnType<Engine['getBulkLedger']>; signal: AbortSignal; ownerStopped: () => boolean; switchedOff: boolean; stopCause: 'owner' | 'operator' } {
    const live = this.engine.getBulkLedger();
    if (live) {
      // On again: a later turning off is a new one, and the owner hears of it again.
      this.#operatorOffTold = false;
      return { ledger: live, signal, ownerStopped, switchedOff: false, stopCause: 'owner' };
    }
    const stopCause = this.engine.bulkOffByOperator?.() === true ? 'operator' : 'owner';
    return { ledger: this.engine.getBulkLedgerSwitchedOff?.() ?? null, signal: AbortSignal.abort(), ownerStopped: () => true, switchedOff: true, stopCause };
  }

  /**
   * Whether the owner has been told that the lynox team turned bulk runs off, since this loop last
   * saw them on. Kept in memory, not in engine.db: the team's off takes effect at a boot, and that
   * boot's ticks halt every run that comes due while off, each once; a halted run fires no trigger
   * again. A further boot while still off tells the owner again only when a run is halted after it
   * (one whose trigger came due only then), which is news to the owner. Reset when bulk runs are
   * seen on (`bulkTick`).
   */
  #operatorOffTold = false;

  /**
   * A bulk run the tick ended because the lynox team turned bulk runs off: recorded as stopped
   * with `result`, each run with its own. The owner alone is told, once per turning off, not per
   * run or tick, in the instance's language, with the way to get them back. Not a mandate: only the
   * owner can write to support for the instance, and the run page cannot be opened while bulk runs
   * are off. A loop that lost the run lease tells nobody.
   */
  #endOperatorStop(task: TriggerRecord, result: string): void {
    if (this.#recordRun(this.engine.getTaskManager(), task.id, result, 'stopped').displaced) {
      this.#logDisplaced(task);
      return;
    }
    if (this.#operatorOffTold || !this.notificationRouter.hasChannels()) return;
    this.#operatorOffTold = true;
    const look = RUN_END_LOOK.stopped;
    const name = this.#pushTitleOf(task, 'stopped');
    const body = this.#bulkNotices().bulkRunsOffPush;
    const say: SayNotice = (plan) => ({ title: `${look.mark} ${plan.title}`, body });
    void this.#notify({
      ...say(saidAs(name)),
      taskId: task.id,
      priority: look.priority,
      audience: 'owner',
    }, ownSentence(name, say));
  }

  /**
   * Record the owner's stop of a bulk WRITE run in its ledger (`BulkLedger.requestStop`), where its
   * loop reads it, in this process or another. Only for `bulk_apply` and `bulk_undo` (the trigger
   * `bulk-<id>`): the read phase under `bulk-preview-<id>` keeps its own stop. `arm`: the stop
   * found no loop of the run in this process, so the run's trigger is made due now and a loop
   * takes the stop up. False when nothing was recorded — not a write run, no ledger, or the run
   * no longer stoppable (not approved or writing, halted, or stopped already).
   */
  requestBulkStop(effect: string, runId: string | undefined, arm = false): boolean {
    if ((effect !== 'bulk_apply' && effect !== 'bulk_undo') || runId === undefined) return false;
    const ledger = this.engine.getBulkLedger() ?? this.engine.getBulkLedgerSwitchedOff?.() ?? null;
    return ledger?.requestStop(runId, { arm }) ?? false;
  }

  /**
   * Write a bulk run off its trigger. A run left `pending` (targets another loop holds,
   * or claims of a loop that died) is re-armed shortly; every other outcome ends the
   * trigger — a halt waits for a human to resume it through the approval route, and so
   * does the owner's stop, which ends the run between two targets.
   */
  private async executeBulk(task: TriggerRecord, effect: BulkWriteEffect, stopMarkFailed: () => boolean = () => false): Promise<void> {
    // The live signal is not read here: the run reads the owner's stop from its ledger.
    const { ledger, switchedOff, stopCause: offCause } = this.bulkTick(AbortSignal.abort(), () => false);
    if (!ledger || task.bulk_run_id === undefined) {
      this.recordAndNotify(task, this.#bulkNotices().bulkOff, false);
      return;
    }
    // Bulk runs are off: the tick ends the run as the owner's stop ends it, through the same mark.
    // Who the stop came from is decided by the mark itself, in one step: a mark this tick set is the
    // lynox team's. A mark this tick did not set is read as the owner's stop, so neither the team's
    // reason nor a push; the mark does not record who set it.
    const markedHere = switchedOff && ledger.requestStop(task.bulk_run_id);
    const stopCause = switchedOff && offCause === 'operator' && markedHere ? 'operator' : 'owner';
    const { runBulkEffect, bulkWriterFor, BULK_RETRY_DELAY_MS } = await import('./bulk-apply.js');
    const { externalRunWriter } = await import('./bulk-external-writer.js');
    const dataStore = this.engine.getDataStore();
    // Built only for an external run: a local run needs none of the stores it reads.
    const external = ledger.getRunForApply(task.bulk_run_id)?.targetSystem.startsWith('http:') === true;
    const clientFor = external ? await this.bulkClientFactory('write', ledger) : (): null => null;
    const { namedTarget, newCorrelationId } = await import('./audit-log.js');
    const { externalHostOf } = await import('./bulk-ledger.js');
    const trailTools = { namedTarget, newCorrelationId, externalHostOf };
    // Read for every run a delegated session planned, inside the instance too (660b): its trail
    // needs it, and a trail without a log refuses the call. The owner's own run writes none.
    const delegated = ledger.getRunForApply(task.bulk_run_id)?.delegatedPlanner;
    const auditLog = delegated !== null && delegated !== undefined && !isOwnerPrincipal(delegated) ? this.engine.getAuditLog() : null;
    let outcome: Awaited<ReturnType<typeof runBulkEffect>>;
    try {
      outcome = await runBulkEffect(task.bulk_run_id, effect, {
        ledger,
        writerFor: (run) => bulkWriterFor(run, dataStore, (r) => externalRunWriter(r, ledger, clientFor)),
        // Every record of the run holds this trigger's lease, the one this loop runs under.
        lease: { triggerId: task.id, holder: this.leaseHolder },
        stopMarkFailed,
        stopCause,
        trailFor: (run) => bulkRunTrail(run, auditLog, trailTools),
        notices: this.#bulkNotices(),
        // Read at the call, so a connection confirmed again since the run halted counts.
        shopifyGrantOf: (host) => this.engine.getApiStore()?.getByHostname(host)?.oauth_grant,
      });
    } catch (err: unknown) {
      // What leaves here reaches the run result, the notification, the follow-up prompt and the
      // error tracker (the dispatch catch above). Today only fixed texts are thrown inside, but
      // a write handles target content, so nothing of a thrown message leaves: the tracker gets
      // the class and status, the rest a fixed text (PRD bulk-loop §3.1, error classes). Rethrown, so the
      // dispatch keeps deciding retry, timeout and stop as before.
      const { judgeErrorForTracker } = await import('./bulk-judge.js');
      void import('./error-reporting.js').then(({ captureError }) => captureError(judgeErrorForTracker(err, effect))).catch(() => {});
      const fixed = new Error(this.#bulkNotices().writeError);
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) fixed.name = err.name;
      throw fixed;
    }
    if (outcome.status === 'displaced') {
      // The run's lease is no longer this loop's: a loop of another engine process holds it and
      // carries the run on, or the lease was released, or the schedule was deleted. This one
      // neither books the trigger nor tells the owner, since the run's end is not this loop's.
      this.#logDisplaced(task);
      return;
    }
    if (outcome.status === 'stopped' && stopCause === 'operator') {
      // The lynox team turned bulk runs off, not the owner: recorded as stopped, and the owner is told.
      this.#endOperatorStop(task, outcome.summary);
      return;
    }
    if (outcome.status === 'stopped') {
      // Recorded as the owner's stop, not a failure: no retry, and no notification — the
      // owner is the one who asked. The summary names how many targets were written.
      this.#recordRun(this.engine.getTaskManager(), task.id, outcome.summary, 'stopped');
      return;
    }
    if (outcome.status === 'pending') {
      if (this.#recordRun(this.engine.getTaskManager(), task.id, outcome.summary, 'success').displaced) this.#logDisplaced(task);
      this.engine.getRunHistory()?.updateTrigger(task.id, {
        status: 'open',
        nextRunAt: new Date(Date.now() + BULK_RETRY_DELAY_MS).toISOString(),
      }, { leaseHolder: this.leaseHolder });
      return;
    }
    // A halt at the approved maximum is the run doing what it was told: recorded as such,
    // not as the failure every other halt is.
    // A halt whose summary is too long for a push is pushed in its short version; the run result
    // keeps the summary with the way.
    this.recordAndNotify(task, outcome.summary, outcome.status === 'done' ? true : outcome.planned === true ? 'halted' : false, outcome.pushSummary, haltOf(outcome));
  }

  /**
   * Read an external bulk run's targets off its preview trigger. A preview that waits
   * (the host budget, a rate limit, a 429, a stopped tick) is re-armed for when it may
   * go on; every other outcome ends the trigger — a halt waits for the owner's resume.
   */
  private async executeBulkPreview(task: TriggerRecord, liveSignal: AbortSignal, liveStopped: () => boolean): Promise<void> {
    const { ledger, signal, ownerStopped, stopCause } = this.bulkTick(liveSignal, liveStopped);
    if (!ledger || task.bulk_run_id === undefined) {
      this.recordAndNotify(task, this.#bulkNotices().bulkOff, false);
      return;
    }
    // Loaded already: the ledger above is this module's. Everything that can throw is inside
    // the try, so a throw before the read halts the run as one during it does.
    const { externalHostOf, BULK_HALT_REASONS } = await import('./bulk-ledger.js');
    let outcome: Awaited<ReturnType<typeof import('./bulk-preview.js').runBulkPreview>>;
    try {
      const { runBulkPreview } = await import('./bulk-preview.js');
      const clientFor = await this.bulkClientFactory('read', ledger);
      const apiStore = this.engine.getApiStore();
      const run = ledger.getRunForPreview(task.bulk_run_id);
      const host = run ? externalHostOf(run.targetSystem) : null;
      const cost = host === null ? undefined : apiStore?.getByHostname(host)?.cost;
      outcome = await runBulkPreview(task.bulk_run_id, {
        ledger,
        signal,
        costPerCallUsd: cost?.model === 'per_call' ? cost.rate_usd : undefined,
        clientFor: (r, listQuery, shopifyRead) => clientFor(r, listQuery, shopifyRead),
        notices: this.#bulkNotices(),
        underLease: (write) => this.#underRunLease(task, write),
      });
    } catch (err: unknown) {
      // A preview that threw would leave its run `planned` and unhalted with no trigger
      // left to read it — and holding the one-external-run slot. Halted, the owner can
      // resume it. The error is still reported: it is a defect, not a host's answer.
      void import('./error-reporting.js').then(({ captureError }) => captureError(err)).catch(() => {});
      // The halt is one UPDATE and can itself throw (SQLITE_BUSY). The owner still hears the
      // handler's fixed sentence, never the raw error the dispatch would report; the run is then
      // halted by its next status read.
      let reason: string | null | undefined;
      let displaced = false;
      try {
        const runId = task.bulk_run_id;
        displaced = !this.#underRunLease(task, () => { ledger.haltPreview(runId, BULK_HALT_REASONS.unavailable); });
        if (!displaced) reason = ledger.getStatus(runId)?.haltReason;
      } catch (haltErr: unknown) {
        void import('./error-reporting.js').then(({ captureError }) => captureError(haltErr)).catch(() => {});
      }
      if (displaced) { this.#logDisplaced(task, err); return; }
      const say = this.#bulkNotices();
      this.recordAndNotify(task, reason ? say.halted('preview', reason) : say.previewEnded, false, undefined, reason ? { haltReason: reason } : undefined);
      return;
    }
    if (outcome.status === 'pending') {
      // ⛔ A `pending` outcome means "come back in 30 seconds" — and `runBulkPreview`
      // returns exactly that for an ABORTED signal, which it reads as a pause
      // (`bulk-preview.ts`, the check at the top of its target loop). So a stop bought a
      // 30-second snooze, recorded as a SUCCESS, and the worker restarted the read the
      // owner had just stopped: the one effect whose stop route reports `via: 'signal'`
      // was the one effect where the stop did the opposite of what it said. The outer
      // catch never runs here, so none of the stop machinery downstream sees it either.
      //
      // Halted rather than re-armed: a halt is the state the owner resumes from, and the
      // resume route re-upserts this trigger. No notification — the owner is the one who
      // asked, and this path (unlike the catch) is their own action completing.
      //
      // ⛔ The OWNER'S flag, not `signal.aborted`. Three things abort this controller —
      // this stop, `stop()` at shutdown, and the execution deadline — and only the first
      // is an instruction to end the read. For the other two the `pending` answer is the
      // designed pause: the read chunks across ticks and survives a deploy. Keyed on the
      // signal, every deploy during a preview halted it as "stopped by its owner" and left
      // it for a person to resume.
      // Not under this loop's lease, unlike the read's own halts: the owner's stop is an instruction
      // about the run, not a state of this loop. A read phase has no stop mark in the ledger, so a
      // loop another engine process took the trigger over from reaches that loop only by this halt;
      // that loop stops before its next target, list page or model call. The halt writes only a run
      // still planned and unhalted (`haltPreview`); the booking stays under the lease.
      // The halt is one UPDATE and can throw (SQLITE_BUSY), as in the catch above: the owner still
      // hears the fixed sentence, never the raw error the dispatch would record, and the error goes
      // to the tracker. The run, left planned and unhalted with its trigger ended, is halted by its
      // next status read, with the reason of a read that failed rather than the stop's: the stop
      // stays in the run's recorded result.
      const runId = task.bulk_run_id;
      const halt = (reason: BulkHaltReason): void => {
        try {
          ledger.haltPreview(runId, reason);
        } catch (haltErr: unknown) {
          void import('./error-reporting.js').then(({ captureError }) => captureError(haltErr)).catch(() => {});
        }
      };
      if (signal.aborted && ownerStopped() && stopCause === 'operator') {
        // The lynox team turned bulk runs off, not the owner: its own reason, and the owner is told.
        halt(BULK_HALT_REASONS.bulkRunsOff);
        this.#endOperatorStop(task, 'Bulk preview stopped: bulk runs turned off by the lynox team.');
        return;
      }
      if (signal.aborted && ownerStopped()) {
        halt(BULK_HALT_REASONS.stoppedByOwner);
        if (this.#recordRun(this.engine.getTaskManager(), task.id, 'Bulk preview stopped on your instruction.', 'stopped').displaced) this.#logDisplaced(task);
        return;
      }
      // A loop another engine process took the trigger over from books nothing and says so once.
      if (this.#recordRun(this.engine.getTaskManager(), task.id, outcome.summary, 'success').displaced) this.#logDisplaced(task);
      // Under this loop's lease, as `executeBulk` re-arms: a loop another engine process took
      // the trigger over from does not set the trigger that loop runs under.
      this.engine.getRunHistory()?.updateTrigger(task.id, {
        status: 'open',
        nextRunAt: new Date(outcome.retryAt ?? Date.now()).toISOString(),
      }, { leaseHolder: this.leaseHolder });
      return;
    }
    // A halt the pass did not write: another engine process holds the trigger and reads the run on.
    if (outcome.displaced === true) { this.#logDisplaced(task); return; }
    if (outcome.gone === true) { this.#endGonePass(task, outcome.summary, 'preview', BULK_HALT_REASONS.stoppedByOwner, BULK_HALT_REASONS.bulkRunsOff, outcome.haltReason); return; }
    this.recordAndNotify(task, outcome.summary, outcome.status === 'done', undefined, haltOf(outcome));
  }

  /**
   * Judge a bulk run off its read phase's trigger (PRD bulk-loop §3.1): an external run's targets
   * are read first, with the preview's read, then each target gets its verdict. A judge that
   * waits (a 429 or 5xx, the host budget, a stopped tick) is re-armed for when it may go on; every
   * other outcome ends the trigger — a halt waits for the owner's start.
   */
  private async executeBulkJudge(task: TriggerRecord, liveSignal: AbortSignal, liveStopped: () => boolean): Promise<void> {
    const { ledger, signal, ownerStopped, stopCause } = this.bulkTick(liveSignal, liveStopped);
    if (!ledger || task.bulk_run_id === undefined) {
      this.recordAndNotify(task, this.#bulkNotices().bulkOff, false);
      return;
    }
    const runId = task.bulk_run_id;
    // Loaded already: the ledger above is this module's. Everything that can throw is inside
    // the try, so a throw before the judge began halts the run as one during it does.
    const { externalHostOf, BULK_HALT_REASONS } = await import('./bulk-ledger.js');
    const capture = (err: Error): void => { void import('./error-reporting.js').then(({ captureError }) => captureError(err)).catch(() => {}); };
    let outcome: Awaited<ReturnType<typeof import('./bulk-judge.js').runBulkJudge>>;
    try {
      const { runBulkJudge, resolveJudgeModel } = await import('./bulk-judge.js');
      const { runBulkPreview } = await import('./bulk-preview.js');
      const { dataStoreJudgeColumns } = await import('./bulk-apply.js');
      const { fireBeforeRunGate, reportMeteredCost } = await import('./metered-request.js');
      const { checkPersistentBudget } = await import('./session-budget.js');
      const { getActiveProvider } = await import('./llm-client.js');
      const { detectSecretInContent } = await import('../tools/builtin/http.js');
      const clientFor = await this.bulkClientFactory('read', ledger);
      const apiStore = this.engine.getApiStore();
      const secretStore = this.engine.getSecretStore();
      const dataStore = this.engine.getDataStore();
      const history = this.engine.getRunHistory();
      const run = ledger.getRunForPreview(runId);
      const host = run ? externalHostOf(run.targetSystem) : null;
      const cost = host === null ? undefined : apiStore?.getByHostname(host)?.cost;
      // Each execution is a run group of its own, not the bulk run: a judge re-armed after a
      // wait, or started again after a halt, is a new execution and a new group.
      outcome = await openRunGroup(randomUUID(), () => runBulkJudge(runId, {
        ledger,
        signal,
        notices: this.#bulkNotices(),
        underLease: (write) => this.#underRunLease(task, write),
        readTargets: host === null ? undefined : () => runBulkPreview(runId, {
          ledger,
          signal,
          costPerCallUsd: cost?.model === 'per_call' ? cost.rate_usd : undefined,
          clientFor: (r, listQuery, shopifyRead) => clientFor(r, listQuery, shopifyRead),
          notices: this.#bulkNotices(),
          underLease: (write) => this.#underRunLease(task, write),
        }),
        resolveModel: (tier) => resolveJudgeModel(this.engine.getUserConfig(), tier, this.engine.client, getActiveProvider()),
        gate: (tier, maxCostCents) => fireBeforeRunGate(this.engine, tier, { maxCostCents }),
        report: (gateRunId, usd, tier) => reportMeteredCost(this.engine, gateRunId, usd, tier),
        bookSpend: (entry) => history?.recordBulkJudgeCost(entry),
        settleSpend: (row, entry) => history?.settleBulkJudgeCost(row, entry),
        budgetAllows: () => checkPersistentBudget().allowed,
        scanSecret: detectSecretInContent,
        maskVault: (text) => secretStore ? secretStore.maskSecrets(text) : maskEngineEnvSecrets(text),
        columns: (collection, plannedId) => (dataStore ? dataStoreJudgeColumns(dataStore, collection, plannedId) : null),
        captureError: capture,
      }));
    } catch (err: unknown) {
      // A judge that threw (the ledger, SQLite) would leave its run planned and unhalted with no
      // trigger left. Halted, the owner can start it again. Reported by class only: the original
      // error may carry a target's text (PRD bulk-loop §3.1, error classes).
      // The report is started first, so a halt that throws does not take it along.
      void import('./bulk-judge.js').then(({ judgeErrorForTracker }) => capture(judgeErrorForTracker(err))).catch(() => {});
      // A halt that throws (SQLITE_BUSY) leaves the fixed sentence, never the raw error; its class
      // reaches the tracker like the judge's own. The next status read halts the run, internal or
      // external, once its trigger has ended (`freeDeadReads`).
      let reason: string | null | undefined;
      let displaced = false;
      try {
        displaced = !this.#underRunLease(task, () => { ledger.haltPreview(runId, BULK_HALT_REASONS.unavailable); });
        if (!displaced) reason = ledger.getStatus(runId)?.haltReason;
      } catch (haltErr: unknown) {
        void import('./bulk-judge.js').then(({ judgeErrorForTracker }) => capture(judgeErrorForTracker(haltErr))).catch(() => {});
      }
      if (displaced) { this.#logDisplaced(task, err); return; }
      const say = this.#bulkNotices();
      this.recordAndNotify(task, reason ? say.halted('judge', reason) : say.judgeEnded, false, undefined, reason ? { haltReason: reason } : undefined);
      return;
    }
    if (outcome.status === 'pending') {
      // The owner's stop, not a deadline or shutdown: see `executeBulkPreview`.
      // Not under this loop's lease: see `executeBulkPreview`.
      // A halt that throws: see `executeBulkPreview`; its class reaches the tracker like the judge's own.
      const halt = (reason: BulkHaltReason): void => {
        try {
          ledger.haltPreview(runId, reason);
        } catch (haltErr: unknown) {
          void import('./bulk-judge.js').then(({ judgeErrorForTracker }) => capture(judgeErrorForTracker(haltErr))).catch(() => {});
        }
      };
      if (signal.aborted && ownerStopped() && stopCause === 'operator') {
        halt(BULK_HALT_REASONS.bulkRunsOff);
        this.#endOperatorStop(task, 'Bulk judge stopped: bulk runs turned off by the lynox team.');
        return;
      }
      if (signal.aborted && ownerStopped()) {
        halt(BULK_HALT_REASONS.stoppedByOwner);
        if (this.#recordRun(this.engine.getTaskManager(), task.id, 'Bulk judge stopped on your instruction.', 'stopped').displaced) this.#logDisplaced(task);
        return;
      }
      if (this.#recordRun(this.engine.getTaskManager(), task.id, outcome.summary, 'success').displaced) this.#logDisplaced(task);
      // Under this loop's lease: see `executeBulkPreview`.
      this.engine.getRunHistory()?.updateTrigger(task.id, {
        status: 'open',
        nextRunAt: new Date(outcome.retryAt ?? Date.now()).toISOString(),
      }, { leaseHolder: this.leaseHolder });
      return;
    }
    if (outcome.displaced === true) { this.#logDisplaced(task); return; }
    if (outcome.gone === true) { this.#endGonePass(task, outcome.summary, 'judge', BULK_HALT_REASONS.stoppedByOwner, BULK_HALT_REASONS.bulkRunsOff, outcome.haltReason); return; }
    this.recordAndNotify(task, outcome.summary, outcome.status === 'done', undefined, haltOf(outcome));
  }

  /**
   * How an external bulk run reaches its host: the run's own contract as the ledger hands it out,
   * the engine's network policy and profile store, and the credential attach `http_request` uses.
   * `mode` says which contract: `read` for a preview, a judge's reads and a list page (the stored
   * contract with its write verb taken out), `write` for an apply or an undo (the stored contract
   * of an approved run whose checksum still holds). A preview and a write go through the same
   * phase-less client otherwise, so the mode is the caller's, never read off the arguments.
   * Null when the contract is unreadable, not approved, or the stores are missing — the run then
   * halts as unavailable rather than sending anything.
   */
  private async bulkClientFactory(
    mode: 'read' | 'write',
    ledger: Pick<import('./bulk-ledger.js').BulkLedger, 'runReadContract' | 'approvedRunContract'>,
  ): Promise<(run: Pick<import('./bulk-ledger.js').BulkRunForPreview, 'id' | 'targetSystem' | 'contractJson' | 'delegatedPlanner'>, listQuery?: import('../tools/permission-guard.js').ListQueryConstraints, shopifyRead?: import('../tools/permission-guard.js').ShopifyReadPhase, shopifyApply?: import('../tools/permission-guard.js').ShopifyApplyPhase) => import('./bulk-external.js').ExternalClient | null> {
    const { externalClient } = await import('./bulk-external.js');
    const { httpTarget, outwardReadRecorder } = await import('./audit-log.js');
    const { bulkRunContract } = await import('./bulk-external-writer.js');
    const { attachStoredCredential, connectedAccountProfiles, detectSecretInContent, isWriteMethod } = await import('../tools/builtin/http.js');
    const { resolveGuardedAckHosts } = await import('./tool-context.js');
    const apiStore = this.engine.getApiStore();
    const secretStore = this.engine.getSecretStore();
    const toolContext = this.engine.getToolContext();
    const auditLog = this.engine.getAuditLog();
    return (run, listQuery, shopifyRead, shopifyApply) => {
      // Read from the run's row by the ledger, never parsed here: only the ledger's copy carries
      // the brand the grants below ask for (`contract-proof.ts`).
      const handed = mode === 'write' ? ledger.approvedRunContract(run.id) : ledger.runReadContract(run.id);
      if (!handed || !apiStore || !secretStore) return null;
      // A list page's query is granted only on a copy made here, in memory, from the run's
      // read contract: the stored contract itself never carries it (`withListQuery`). A Shopify
      // run's reads likewise, by the exact bodies the engine sends (`withShopifyRead`), from
      // what the preview took from this run's ledger rows. The two copies are never combined:
      // each drops the other's grant.
      const contract = bulkRunContract(handed, run.targetSystem, { listQuery, shopifyRead, shopifyApply }, run.id);
      if (contract === null) return null;
      return externalClient({
        contract,
        hostPolicy: toolContext,
        ackHosts: resolveGuardedAckHosts(toolContext),
        // A bulk run runs once the owner approved it (`approve` is the owner's), as the owner's.
        // The connection a request carried: the attached profile's id and the grant it held when
        // its credential was read. An empty or non-string grant (a file-loaded profile) is none.
        attach: async (url, headers, method, out) => {
          const profile = await attachStoredCredential(url, headers, isWriteMethod(method), { apiStore, secretStore, principal: OWNER_PRINCIPAL, mandateEnds: toolContext.mandateEnds, secretReleases: toolContext.secretReleases, exactClearance: toolContext.exactClearance, storeBindingDigest: toolContext.storeBindingDigest, containment: toolContext.containment, vaultNameBindings: toolContext.vaultNameBindings, hostPolicy: toolContext }, { bulkRunId: run.id }, out);
          if (profile === null) return null;
          const grantId: unknown = profile.oauth_grant?.grant_id;
          return { id: profile.id, grantId: typeof grantId === 'string' && grantId !== '' ? grantId : null };
        },
        rateLimit: (hostname) => apiStore.checkRateLimit(hostname),
        rateLimitFreesInMs: (hostname) => apiStore.rateLimitFreesInMs(hostname),
        scan: detectSecretInContent,
        connectedAccount: (url) => connectedAccountProfiles(url, apiStore).length > 0,
        recordRead: bulkReadRecorder(run, auditLog, outwardReadRecorder, httpTarget),
      });
    };
  }

  /** Execute a backup task — no LLM needed, direct BackupManager call. */
  private async executeBackup(task: TriggerRecord): Promise<void> {
    const backupManager = this.engine.getBackupManager();
    if (!backupManager) {
      throw new Error('Backup manager not initialized');
    }

    const result = await backupManager.createBackup();
    const taskManager = this.engine.getTaskManager();

    if (taskManager) {
      this.#recordRun(
        taskManager,
        task.id,
        result.success
          ? `Backup created: ${result.path} (${String(result.duration_ms)}ms)`
          : `Backup failed: ${result.error ?? 'unknown'}`,
        result.success ? 'success' : 'failed',
      );
    }

    // Auto-prune old backups
    const config = this.engine.getUserConfig();
    const retentionDays = config.backup_retention_days ?? 30;
    // A retention of 0 keeps every backup, except on a hosted instance: there it counts as the bound.
    if (retentionDays > 0 || isProvisionedInstance()) {
      backupManager.pruneBackups(retentionDays);
    }

    if (!result.success) {
      throw new Error(result.error ?? 'Backup failed');
    }
  }

  /**
   * Standalone reminder — emit a notification, record success. No agent
   * run, no LLM cost. The optional `inbox_item_id` link is documented in
   * the payload for the UI to deep-link, but firing logic stays simple:
   * a reminder = "tell the user something at time X".
   */
  private async executeReminder(task: TriggerRecord): Promise<void> {
    // The title can name a correspondent and a subject: the owner's devices only, as the inbox's
    // pushes. A push skips the access trail and lands on a lock screen. A mandate's mark on the
    // trigger does not say who wrote the title, so it chooses no other reader.
    // Whether it reached the owner is recorded as an escalation's is, so the owner's view says
    // "sent" or why it reached nobody (`deliveryCase`), and the owner's task list says so too
    // (`escalationRecordFor`). The run itself is recorded done either way: its status and result
    // are read by everyone the owner let in, and whether the owner's devices were reached is the
    // owner's to know.
    const reported = this.#recordEscalation(task.id);
    const report = await this.#notify({
      title: this.#notices().reminderTitle,
      body: task.title,
      taskId: task.id,
      priority: 'normal',
      audience: 'owner',
    }, NOT_RUN_END);
    const delivery = summarizeDelivery(report);
    const why = deliveryCase(report);
    // A record that cannot be written must not turn a reminder that was sent into a failed run.
    try {
      reported(delivery, { case: why });
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] recording a reminder's delivery failed: ${processErrorText(err)}\n`);
    }
    const taskManager = this.engine.getTaskManager();
    if (taskManager) {
      this.#recordRun(taskManager, task.id, 'reminder fired', 'success');
    }
  }

  /** Execute a standard or scheduled task via headless Session. */
  /** @param starter Who started this run by hand, when a request did. The run is built for the
   *  mandate its plan acts for, else for this starter (`#runAs`), and that one's tool lock applies. */
  private async executeStandard(task: TriggerRecord, capUSD: number | null = null, handStarter?: RequestPrincipal, hold?: PersistentBudgetReservation, capBy: readonly BudgetCapName[] = []): Promise<void> {
    // §0 A10 — is this run happening BECAUSE a question was answered?
    //
    // The answered row carries both halves the new run needs: the thread the
    // question was asked in, and the question and answer themselves. Reusing the
    // thread alone would not be enough, and that is a measured claim rather than
    // a cautious one: answering updates a `pending_prompts` row and nothing else
    // — `prompt-store.ts` writes to that table and to no other — so the reply
    // reaches a thread only through the run that was waiting for it, and after a
    // restart there is no such run. A new turn in the old thread would see its
    // own unanswered question.
    //
    // Not a resumption. Nothing about the paused run is restored; the answer is
    // read out of a row and handed to a fresh turn as input, which is why §0 E3's
    // objection — that "continuing" would promise a state restoration that does
    // not exist — does not apply to it.
    let answered = this.engine.getPromptStore()?.getAnsweredForTrigger(task.id);
    // Who this run is for. A request that started it by hand says so; a run that picks up
    // an answer after its starter's request is gone reads who asked from the question
    // (register: hand-run question origin, second half). A mandate's question keeps the
    // mandate's tool lock across a restart instead of coming back as the owner's run. It
    // only narrows the tools: nothing that grants a hand run reads it.
    // A mandate's answer is taken only while its grant lives (§3.13 B4). The answering request
    // was checked, but a revoke or the grant's end can come between the answer and this pickup.
    // Then the answer is released unread, whoever starts the run: a run by hand goes on
    // without it, and a run that only the answer started is not made in the mandate's name;
    // it is recorded as failed, with no retry, like any run a mandate started.
    const asker = answered !== undefined && isMandateTag(answered.created_by) ? principalOfPrompt(answered) : undefined;
    let askerStarts = true;
    if (answered !== undefined && asker?.kind === 'mandate' && principalHasEnded(asker, liveIn(this.engine.getMandateEnds()))) {
      this.engine.getPromptStore()?.releaseTrigger(answered.id);
      // An asker who is a member of the plan pauses it once its end is proven (`plan-pause.ts`).
      const askerIsMember = this.activeTasks.get(task.id)?.planMembers.some((m) => principalTag(m) === principalTag(asker)) === true;
      if (handStarter === undefined && askerIsMember && this.#pauseForStop(task.id)) {
        this.#recordRun(this.engine.getTaskManager(), task.id, PLAN_ENDED_RESULT, 'stopped', { starter: asker }, { keepSchedule: true });
        return;
      }
      // Started by hand is read from the run's scope, not from `handStarter`: the owner's "Run now"
      // carries no starter, and it runs, without the answer, as a mandate's run by hand does. (An
      // asker who is a member of the plan paused it above, for the owner's "Run now" too.)
      if (!isStartedByHand(task.id)) {
        this.#recordRun(this.engine.getTaskManager(), task.id, MANDATE_ENDED_RESULT, 'failed', { starter: asker });
        process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} was answered under an access that has since ended — not run\n`);
        return;
      }
      // Without the answer, the run is not the asker's either: the owner's "Run now" would
      // otherwise be built for the ended access and stop at once.
      answered = undefined;
      askerStarts = false;
    }
    // And the run is that mandate's from here on: it may stop it, and it is not retried.
    // Except in a mandate's plan (`planOf`): its questions carry the plan's mandate because the
    // plan asked, not because anyone started the run by hand, so the asker is no starter there.
    // The run is built for the plan either way, and the schedule may retry it.
    const running = this.#runSlotOf(task.id);
    const starter = handStarter ?? (running?.planOf !== undefined || !askerStarts ? undefined : asker);
    if (running !== undefined && running.starter === undefined && starter !== undefined) running.starter = starter;
    const runAs = this.#runAs(task.id, starter);
    const triggerTier = admittedTriggerTier(task.model_tier);
    // An answer given in a conversation that is not the one of whom the run is for is not taken:
    // a run by hand of a mandate, or a mandate's plan, that picked up a question asked in the
    // owner's chat would write into that chat, or, in a new thread, put its question and answer
    // where the mandate reads them (a mandate reads every chat it opened, contained or not). The
    // answer is released unread, as for an access that has ended, and the run goes on without it.
    // The owner owns every conversation; a missing row is no one's.
    const threads = answered !== undefined ? this.engine.getThreadStore() : null;
    if (answered !== undefined && !isOwnerPrincipal(runAs) && !ownedBy(threads?.getThread(answered.session_id), runAs)) {
      this.engine.getPromptStore()?.releaseTrigger(answered.id);
      // A run that only this answer made due has nothing left to do without it: started over, it
      // would repeat what it did before its question, with its effects, and ask again. It is
      // recorded stopped, without keeping the schedule, so a cron or a watch goes to its own next
      // run and a one-shot ends (`recordTaskRun`). A run due on its own schedule, or started by
      // hand, runs as before, without the answer.
      if (this.activeTasks.get(task.id)?.dueOnlyByAnswer === true) {
        const ownSchedule = Boolean(task.schedule_cron) || Boolean(task.watch_config);
        this.#recordRun(this.engine.getTaskManager(), task.id, ownSchedule ? FOREIGN_ANSWER_STOPPED_SCHEDULED : FOREIGN_ANSWER_STOPPED_ONE_SHOT, 'stopped');
        process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} was made due only by an answer from another chat, which it does not take — not run\n`);
        return;
      }
      answered = undefined;
    }
    // Same thread, so the run's own history shows the exchange it continues — unless the owner
    // deleted that conversation in the meantime, or is deleting it now (`markChatDeleting`). Then
    // the run goes to a new thread: a deleted one is not opened again, and the question and its
    // answer reach the run as input anyway.
    const continueIn = answered !== undefined && threads?.isDeleted(answered.session_id) !== true
      && !this.#chatsDeleting.has(answered.session_id)
      ? answered.session_id
      : undefined;
    // On the run's entry at once, before its session exists, so a delete of that chat finds it.
    const continuing = this.activeTasks.get(task.id);
    if (continueIn !== undefined && continuing !== undefined) continuing.continueThreadId = continueIn;
    // Its task text was written in the conversation that created it, after outside content when
    // the record says so. A run resumed in a new thread takes a question an earlier run wrote,
    // after whatever that run read; the deleted thread's record is gone with it, so the new one
    // starts as if it had read outside content.
    const seeded = storedUntrustedCause(task.created_untrusted) !== 'none'
      || (answered !== undefined && continueIn === undefined);
    const session = this.engine.createSession({
      autonomy: 'autonomous',
      ...(continueIn !== undefined ? { sessionId: continueIn } : {}),
      systemPromptSuffix: WORKER_PROMPT_SUFFIX,
      // Per-run cost ceiling: without this an autonomous background task could
      // loop up to WORKER_MAX_ITERATIONS times with no dollar bound. The guard
      // stops the agent loop once estimated spend crosses the cap.
      //
      // ⛔ `capUSD` is the admission's GRANT and it must win when there is one. The
      // admission reserved that amount against the daily cap on the strength of this
      // line; restoring the bare constant here would let the run spend the full $15 on
      // a grant of, say, $0.40 — the reservation would then under-count by the
      // difference and the daily cap would be the thing that breaks. Null means nobody
      // reserved (a manual run), and then the constant is the only bound there is.
      // The admission's reservation, so a sub-agent batch carved out of this budget is not held
      // against the caps a second time. The guard checks it is a live reservation that covers
      // the limit; a hand run or a run without a grant has none.
      costGuard: { maxBudgetUSD: capUSD ?? WORKER_MAX_COST_USD, heldAgainstCaps: hold },
      principal: runAs,
      // The tier the user chose for this trigger, held to the ceiling by the session.
      ...(triggerTier ? { model: triggerTier } : {}),
      // That conversation's grants are not stored with the task, so such a run writes under
      // `unknown`: the same signal that marks its approvals as created untrusted. And it starts
      // with that conversation's taint, so the gates that read it hold as they did there.
      ...(seeded ? { seedUnknownGrant: true, seedTaint: true } : {}),
    });
    // The new thread takes the question and its answer as input, and the question may quote what
    // a connected store returned: when the deleted conversation was contained, the new thread is
    // contained before the run starts (`containThreadFrom`), or the run does not start.
    if (answered !== undefined && continueIn === undefined) {
      const { containment } = this.engine.getToolContext();
      if (threadIsContained(containment, answered.session_id)) {
        try {
          containThreadFrom({ containment, threadStore: this.engine.getThreadStore() }, answered.session_id, session.sessionId);
        } catch (err: unknown) {
          // The cause, for the instance log the refusal points to; neither the question nor the thread.
          process.stderr.write(`[lynox:worker] task ${task.id}: the new thread of a run resumed from a deleted contained one could not be contained: ${processErrorText(err)}\n`);
          // The answer is released unread, as the refusal says: kept, every later pickup of this
          // trigger would meet the same refusal until the question expires.
          try {
            this.engine.getPromptStore()?.releaseTrigger(answered.id);
          } catch (releaseErr: unknown) {
            process.stderr.write(`[lynox:worker] task ${task.id}: the refused run's answer could not be released: ${processErrorText(releaseErr)}\n`);
          }
          const refusal = this.#notices().resumedRunNotContained(isProvisionedInstance());
          throw new FixedTextError(refusal, refusal);
        }
      }
    }
    // Cost control: cap agent loop iterations for background tasks
    // Background model: the user's choice (`background_model`, already bounded at
    // config load) beats the operator's `worker_profile`, which routes background
    // tasks to a cheaper provider (managed: Mistral). The choice is made in one place,
    // `Engine.workerRunModelOverride`, which `resolveWorkerRunModel` reads too. A
    // trigger's own tier beats both, and then the override is empty.
    session._recreateAgent({
      maxIterations: WORKER_MAX_ITERATIONS,
      autonomy: 'autonomous',
      ...this.engine.workerRunModelOverride('standard', triggerTier),
    });
    // A trigger's run hands a mail to its owner instead of parking on a question about it. Set
    // after the rebuild above, which a session keeps it across. A run started by hand asks in its
    // thread as before, and so does one picked up again after its question was answered: that
    // pickup is no longer inside the hand scope, but the answered row says the run was started by
    // hand.
    if (!isStartedByHand(task.id) && answered?.hand_run !== 1) {
      const filing = filingContextFor(() => this.engine.getApprovalStore(), {
        source: 'task', triggerId: task.id, principal: runAs, threadId: session.sessionId,
        createdUntrusted: storedUntrustedCause(task.created_untrusted) !== 'none',
      });
      if (filing !== undefined) session.approvalFiling = filing;
    }

    // §0 A7 — did every question this run asked actually get an answer?
    //
    // `DISMISSED_ANSWER` is a RETURN VALUE, not an exception: an unanswered
    // question hands the agent a result instead of a reply, and it carries on
    // reasoning from there. Whatever it then produces was built on
    // an answer nobody gave, and reporting that as `success` is the failure this
    // whole arc started from — a trigger that says it did its job after asking
    // something and hearing nothing.
    //
    // Set from every path that fabricates an answer, not just the expiry: an
    // aborted wait and a missing prompt store produce the same fiction.
    let questionWentUnanswered = false;
    // The question was answered but the run did not act on the answer (a lease renewal that failed).
    let answerNotTaken = false;

    // Wire promptUser through the PROMPT STORE — the same surface the HTTP path
    // uses (`insertAskUser` -> `waitForSettled`). It used to be a bare Promise
    // whose `resolve` sat in memory under `activeTasks`, and that second,
    // poorer copy is what made a background question unanswerable: no
    // persistence, no 24h expiry, no abort, and an answer method
    // (`resolveTaskInput`) with zero callers because the route that settles a
    // prompt — `POST /api/sessions/:id/reply` -> `answerUser` — only ever knew
    // about store rows. Going through the store INHERITS all four rather than
    // re-implementing them.
    // Captured ONCE, here, where `executeTask` has just put the entry in the map
    // (both entry points — `tick` and `runTriggerNow` — go through it). Looking
    // it up per call instead was a real defect: `stop()` CLEARS the map, so a
    // second `ask_user` after a cancellation found `undefined`, skipped the
    // aborted-check below, and then waited with NO signal — an unabortable park
    // for the full 24h TTL. The entry object outlives the map entry, which is
    // exactly what makes the cancellation observable after a `stop()`.
    const active = this.activeTasks.get(task.id);
    // The owner's stop handle, attached to the SAME captured entry the prompt wiring
    // below uses — so a stop reaches this run whether it is computing or parked.
    WorkerLoop.attachSession(active, session);
    session.promptUser = async (rawQuestion: string | PromptText, options?: string[], meta?: PromptMeta): Promise<string> => {
      // Resolved at ASK time, not at wiring time: `Engine._promptStore` starts
      // null and is assigned during init (engine.ts:1101), and is set back to
      // null if that init fails — so a store captured when the task started
      // could be stale in both directions.
      const promptStore = this.engine.getPromptStore();
      // The flattened form is what the notification body and the `question` column carry.
      // The SEGMENTS are stored beside it whenever the prompt has a value, exactly as the
      // HTTP path does: the owner's UI renders a stored question from them, and without
      // them it parses the flattened text as markdown, where a multi-line value (a write's
      // body, N12-4) can close the code fence the frame opened and forge a line.
      const question = flattenPrompt(rawQuestion);
      const segments = promptSegments(rawQuestion);
      const storedSegments = segments.some((s) => s.kind === 'value') ? segments : undefined;
      // Already cancelled: `waitForSettled` would settle 'aborted' at once, but
      // only AFTER this inserted a row and pushed a high-priority question at a
      // user whose task is gone. Refuse before either side effect.
      if (active?.controller.signal.aborted === true) { questionWentUnanswered = true; return DISMISSED_ANSWER; }
      // The prompt's own signal: the run's, joined with that of the tool call that asks
      // (`Agent._promptSignal`). It aborts when the engine stopped waiting for the call (its tool
      // timeout); a question nobody awaits any more is not raised, and one already raised is
      // drained below, as the HTTP path withdraws it.
      const promptSignal = meta?.signal;
      if (promptSignal?.aborted === true) { questionWentUnanswered = true; return DISMISSED_ANSWER; }
      if (!promptStore) {
        // No store: no durable park and no way to answer. The canonical marker
        // is the honest outcome — hanging would be worse, and a prose sentence
        // would land in the slot an answer occupies.
        questionWentUnanswered = true;
        return DISMISSED_ANSWER;
      }
      // Who asked, and whether a run by hand did: what the sweep and the re-arm read after
      // a restart, when this run is gone (register: hand-run question origin).
      // Read later, from the notification below, by someone who did not watch the run: a hard
      // block is refused before anything is stored, parked or sent.
      let promptId: string;
      try {
        promptId = promptStore.insertQuestion({ blocked: meta?.blocked === true, attended: false }, session.sessionId, question, options, undefined, storedSegments, undefined, task.id, {
          principal: runAs,
          handRun: active?.handRun === true,
        }, meta?.consent, meta?.consentAction, meta?.consentLanguage, meta?.consentDoor);
      } catch (err: unknown) {
        if (err instanceof UnattendedBlockError) return UNATTENDED_BLOCK_ANSWER;
        throw err;
      }
      // §0 A8/A11 — PARK the trigger. Until now the pairing between this trigger
      // and the question it is waiting on existed only in a notification payload
      // and in this closure's stack frame, neither of which survives the process.
      //
      // The deadline is READ BACK off the prompt row rather than computed here,
      // and that is the requirement, not an implementation taste: two independent
      // numbers would be a defect in both directions — a wait that ends first
      // kills a still-answerable question, a prompt that expires first leaves the
      // trigger waiting for an answer nobody can give. One source, read back.
      //
      // If the row cannot be read back there is no deadline to park against, and
      // a trigger parked without one is INVISIBLE to the expiry sweep — it would
      // wait forever. Not parking is the safe direction: the run still waits in
      // memory exactly as it did before this slice, and the trigger stays where
      // the ordinary status writers can reach it.
      //
      // Under the run's own lease. While it waits, another process may take the run for lost
      // once its lease runs out unrenewed, record it and clear the lease (the tick's lost-wait
      // sweep). A run that then asks again must not park the trigger a second time: its park
      // changes no row, and the lease is gone or someone else's. That run is over here — its
      // question is closed, it is aborted as a stop aborts it (but not recorded as one) and it
      // tells nobody, because its end was recorded and told where it was taken for lost. A row
      // that is gone, or a store that cannot say whose the lease is, goes the way it went before.
      const parkedUntil = promptStore.getById(promptId)?.expires_at;
      if (parkedUntil !== undefined) {
        // From the first park on, whether it took or not, the run's end is booked only under its lease.
        if (active) active.leaseFenced = true;
        let parkedRow: boolean | undefined;
        try {
          parkedRow = this.engine.getRunHistory()?.updateTrigger(task.id, { status: 'waiting', waitingUntil: parkedUntil }, { leaseHolder: this.leaseHolder });
        } catch (err: unknown) {
          process.stderr.write(
            `[lynox:worker] park failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        if (parkedRow === false && this.#leaseLostAt(task.id)) {
          process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} no longer holds its run lease while it asks; the run ends here\n`);
          try {
            promptStore.expirePrompt(promptId, lostRunReason(task));
            promptStore.releaseTrigger(promptId);
          } catch (err: unknown) {
            process.stderr.write(`[lynox:worker] closing the question of ${task.id} failed: ${processErrorText(err)}\n`);
          }
          if (active) {
            active.displaced = true;
            try { active.session?.abort(); } catch { /* the controller abort below still ends the run's waits */ }
            active.controller.abort();
          }
          questionWentUnanswered = true;
          return DISMISSED_ANSWER;
        }
      }
      if (active) {
        active.pendingPromptId = promptId;
        // Park the execution deadline: from here until the prompt settles the
        // clock must not run, or the human's think-time eats the task's budget.
        active.pauseDeadline();
      }
      // ⛔ MASKED for the notification, and only for it. This string is model-authored
      // from the run's context — files, mail, the data store — and the notification is
      // the one consumer that LEAVES THE BOX: the escalation channel puts it in an email
      // body and the web-push payload carries it. The same string is masked 200 lines
      // below for the model, on the stated reasoning that an `ask_user` exchange is where
      // someone pastes an API key; the off-box path had no mask at all, which is the half
      // of that judgement that was wrong.
      //
      // ⚠ NOT the stored row. That one is read by the owner on their own machine, through
      // their own UI, and masking it would cost them the question's detail to protect
      // them from themselves. Three consumers, two of which need the mask; masking at the
      // source would have taken the third with it.
      // ⚠ The VAULT's mask only, never the generic pattern fallback. That fallback exists
      // for error messages and "eats any 40-character run" — a commit SHA, a page slug —
      // which is the right trade for a provider's prose and the wrong one for a sentence
      // a human has to read and answer: measured, it mangled ordinary question text and
      // broke the tests that assert the owner is shown the question. So this masks what
      // is KNOWN to be a secret and leaves everything else intact. A secret that was
      // never stored in the vault still reaches the mail body; that is a narrower gap
      // than the one it replaces, and it is the same gap the model-facing path has.
      const secretStore = this.engine.getSecretStore();
      // And WITHOUT the segments a gate marked on-box-only (a write's body values, see
      // `onBoxBlock`): the stored row keeps them for the owner's own UI, the copy that leaves
      // the box carries the field names the question lists, never the values.
      const offBoxText = flattenPrompt(offBoxPrompt(rawQuestion));
      const offBoxQuestion = secretStore ? secretStore.maskAll(offBoxText) : maskEngineEnvSecrets(offBoxText);
      // A contained run's question leaves as a fixed sentence and without its options: it may
      // quote what a connected store returned, which no vault mask knows (`error-egress.ts`).
      const questionReduced = errorTextReduced(this.engine.getToolContext().containment, {
        threadId: session.sessionId, bulkRunId: task.bulk_run_id ?? undefined,
      });
      // Whether the question reached anyone goes onto the trigger and, through the engine as a
      // workflow question's does, to the hooks: on a managed instance a push that reached nobody
      // then mails the owner a fixed text that names neither the question nor the task.
      const notices = this.#notices();
      const asked = {
        title: `\u2753 ${task.title}`,
        body: questionReduced ? notices.containedQuestion : offBoxQuestion,
        taskId: task.id,
        priority: 'high' as const,
        // Deep-link to the asking thread so a tap opens the conversation where
        // the answer is expected (sw.js routes `data.threadId` \u2192 `/app?thread=\u2026`).
        // `promptId` rides along so a client can settle this exact row.
        data: { threadId: session.sessionId, promptId },
        // The options leave the box too (the mail channel lists them), so they are masked like the body.
        inquiry: questionReduced
          ? { question: notices.containedQuestionInquiry }
          : { question: offBoxQuestion, options: meta?.consent !== undefined ? consentInquiryOptions(meta.consent, noticeLanguage(this.engine.config?.language), meta.consentAction) : inquiryOptions(options)?.map((o) => (secretStore ? secretStore.maskAll(o) : maskEngineEnvSecrets(o))) },
      };
      // To whoever can answer it (`questionMandate`); whether it reached the owner is what is recorded.
      // A test run's question is its starter's alone: no push to the owner, and no delivery
      // recorded, which on a managed instance would mail the owner that it reached nobody.
      if (active?.handRun !== true) {
        const recordDelivery = this.engine.escalationReporter(this.#recordEscalation(task.id, { threadId: session.sessionId, kind: 'question' }), 'question');
        void this.#notify({ ...asked, audience: 'owner' }, NOT_RUN_END).then((report) => { recordDelivery(summarizeDelivery(report), { case: deliveryCase(report) }); }).catch((err: unknown) => {
          process.stderr.write(`[lynox:worker] recording a task question's delivery failed: ${processErrorText(err)}\n`);
        });
      }
      // The principal the question's row was stored for: who can answer it is who it goes to.
      const askedOf = questionMandate(runAs);
      // That person reads the plan by the name it has for them (`#planNameFor`).
      if (askedOf !== null) void this.#notify({ ...asked, title: `\u2753 ${this.#planNameFor(task, runAs)}`, ...askedOf }, NOT_RUN_END).catch(() => { /* best effort, as every push */ });
      try {
        const taskSignal = active?.controller.signal;
        const waitSignal = taskSignal && promptSignal ? AbortSignal.any([taskSignal, promptSignal]) : taskSignal ?? promptSignal;
        const outcome = await promptStore.waitForSettled(promptId, waitSignal);
        // An answer is taken only by a run that still holds its lease, parked or not, and holds it
        // on: it renews the lease before it goes on (`#keepLease`). A lease that ran out but was
        // not yet taken over is this run's again then, and no other process takes the run for lost
        // or claims its trigger after it. Once the lease is gone or another holder's, the answer is
        // not its to act on (the lost path below).
        const answered = outcome.status === 'answered';
        const kept = answered ? this.#keepLease(task) : undefined;
        if (answered && (kept === true || kept === undefined)) return outcome.row.answer ?? DISMISSED_ANSWER;
        // The renewal failed, so whether the run still holds its lease is unknown. It does not act
        // on the answer, since another process may be taking it for lost right now; it ends here
        // and books its own end under its lease (`leaseFenced`): failed if the lease is still its
        // own, nothing if another process recorded it meanwhile. Told as a run that failed, not as
        // one whose question went unanswered (`answerNotTaken`): its question was answered.
        if (kept === 'failed') {
          process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} could not renew its run lease when its answer came; it does not act on the answer and ends here\n`);
          try {
            promptStore.releaseTrigger(promptId);
          } catch (err: unknown) {
            process.stderr.write(`[lynox:worker] detaching the answer of ${task.id} failed: ${processErrorText(err)}\n`);
          }
          if (active) {
            active.leaseFenced = true;
            try { active.session?.abort(); } catch { /* the controller abort below still ends the run */ }
            active.controller.abort();
          }
          questionWentUnanswered = true;
          answerNotTaken = true;
          return DISMISSED_ANSWER;
        }
        // Taken for lost while it waited: another process recorded the run and closed its question
        // as a lost run, or the lease it parked under is gone. The run ends here as on a park that
        // finds its lease gone: no further step, aborted as a stop aborts it (but not recorded as
        // one), and it tells nobody, because its end was recorded and told where it was taken for lost.
        if (answered || this.#lostWhileWaiting(task.id, promptId, active)) {
          // Not said again when the heartbeat already stopped the run for the same loss.
          if (active?.displaced !== true) process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} was taken for lost while it waited; the run ends here\n`);
          try {
            promptStore.expirePrompt(promptId, lostRunReason(task));
            promptStore.releaseTrigger(promptId);
          } catch (err: unknown) {
            process.stderr.write(`[lynox:worker] closing the question of ${task.id} failed: ${processErrorText(err)}\n`);
          }
          if (active) {
            active.displaced = true;
            // Its end is booked only under its lease, as a parked run's is: a run that never parked
            // and lost its lease books no end over the one its new holder records.
            active.leaseFenced = true;
            try { active.session?.abort(); } catch { /* the controller abort below still ends the run */ }
            active.controller.abort();
          }
          questionWentUnanswered = true;
          return DISMISSED_ANSWER;
        }
        // An ABORTED wait leaves the row `pending` — `waitForSettled` resolves
        // off the signal without touching it. Two consequences, both real: the
        // row keeps this session's slot in the partial unique index
        // (`pending_prompts(session_id) WHERE status='pending'`), so the agent's
        // very next `ask_user` throws `PromptConflictError` out of this closure;
        // and it stays answerable for its full TTL with nobody awaiting the
        // answer — the shape `WallClockBudget`'s docstring cites as issue #77.
        // Drain the row. Idempotent and scoped `WHERE status='pending'`, so an
        // already-`expired` outcome costs one no-op UPDATE and a concurrent
        // answer is never overwritten.
        //
        // ⚠ `active` is undefined only if the entry was already gone when this closure was
        // wired, i.e. the run is not tracked at all; then the drain runs, which is the
        // behaviour that predates this fix and costs nothing — there is no process to
        // leave the question for.
        //
        // ⛔ A TEARDOWN IS NOT AN END TO THE WAIT, and this is where that was lost.
        // `Engine.shutdown()` calls `stop()` FIRST and closes the history DB much later,
        // with awaits in between (an in-flight inbox rebootstrap, the inbox runtime,
        // every shutdown hook). So the abort settles this wait, this continuation runs while
        // the database is still WIDE OPEN, and the three writes on this path all went
        // through cleanly: the prompt expired, its trigger pointer released, the trigger
        // un-parked. A question the product promises will "survive the restart it is
        // waiting across" was destroyed BY the restart — on managed, on every deploy.
        //
        // ⚠ The premise that hid it is written two screens down, in the `finally`: "a
        // question that outlives the process never gets here — that path is a crash".
        // A graceful shutdown gets here, and it is exactly the case the durable pointer
        // exists for. The sentence is corrected there.
        //
        // The two costs the drain below exists to avoid are both costs of CARRYING ON,
        // and neither is paid at teardown: the row's slot in the partial unique index
        // only matters to a NEXT `ask_user` in this process, and "answerable with nobody
        // awaiting it" is not the issue-#77 shape here but the durable wait working as
        // designed — the next process re-arms the run when the answer lands.
        if (keepsQuestionForNextProcess(active)) {
          questionWentUnanswered = true;
          active!.questionKept = true;
          return DISMISSED_ANSWER;
        }

        // The throw is SWALLOWED, and the reason is specific to where this sits.
        // It runs on the CANCELLATION path, and `Engine.shutdown()` calls
        // `stop()` and later closes the history DB — so the write can land on a
        // closed handle. By this point the wait has already settled, so a throw
        // would not re-park it; what it WOULD do is reject `promptUser`, turning
        // a clean cancellation into a failed tool call for an agent that is
        // being torn down anyway. A row that survives to its TTL is the cheaper
        // outcome.
        //
        // (The HTTP takeover path faces the same hazard and answers it by
        // ORDERING instead — it aborts before the bookkeeping, so a store throw
        // cannot leave its run parked. That option is not available here,
        // because here the abort is what ended the wait in the first place.)
        try {
          promptStore.expirePrompt(promptId, 'run_stopped');
        } catch (err: unknown) {
          // Silent would hide the cases that are NOT a shutdown: `stop()` is a
          // public method and can run with the DB wide open, where a failure
          // here means SQLITE_BUSY or schema drift and leaves a pending row
          // answerable with no reader. One line, because the wait must settle
          // either way and a teardown is the wrong place to throw.
          process.stderr.write(
            `[lynox:worker] prompt drain failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        questionWentUnanswered = true;
        return DISMISSED_ANSWER;
      } catch (err: unknown) {
        // A read of the row failed and the wait was refused (`waitForSettled`). Left alone the
        // question stays pending for its TTL: answerable with nobody reading the answer, and
        // holding this session's slot, so the next `ask_user` throws `PromptConflictError`.
        // Close it, as the drain above does. The question went unanswered, so the run cannot
        // end succeeded however the model carries on; the call itself fails as before. A
        // teardown keeps it for the next process, as above; a write that fails too is one line,
        // the TTL still closes it.
        questionWentUnanswered = true;
        if (keepsQuestionForNextProcess(active)) {
          active!.questionKept = true;
        } else {
          try {
            promptStore.expirePrompt(promptId, 'run_stopped');
          } catch (expireErr: unknown) {
            process.stderr.write(
              `[lynox:worker] closing a question after its wait failed for ${task.id}: ${processErrorText(expireErr)}\n`,
            );
          }
        }
        throw err;
      } finally {
        // Detach the prompt from the trigger — once, here, for every way this
        // wait can end.
        //
        // Put on each consuming branch first, and that was the wrong shape: an
        // obligation every exit has to remember is one some exit will not. The
        // answered branch got it, and then the review found the abort branch,
        // where a reply committing concurrently with an abort leaves the row
        // `answered` with the pointer live and `expirePrompt` a silent no-op.
        // Enumerating exits does not end; owning the row does.
        //
        // Reaching this line means the wait is over IN THIS PROCESS, so a later one
        // must not re-arm on it — ⛔ WITH ONE EXCEPTION, and the sentence that used to
        // stand here denied it: "a question that outlives the process never gets here —
        // that path is a crash". A GRACEFUL SHUTDOWN gets here too, with the database
        // open, and then both writes below are wrong: they are what a crash cannot do,
        // which is why the pointer survives a crash and used to die on a clean deploy.
        //
        // So the obligation is still owned HERE, once, for every way this wait can end —
        // the shape this block argues for and keeps. What changed is its CONDITION, not
        // its home: at teardown the row stays `pending` with its trigger pointer live
        // and the trigger stays `waiting`, which is precisely what the next process
        // reads to re-arm the run (the tick's answered-pointer path calls
        // `getAnsweredForTrigger`, and that finds NOTHING once the pointer is released).
        // Bounded by `waiting_until` either way, so a process that never comes back
        // still costs only what the expiry sweep collects.
        //
        // ⚠ EFFECT-REDUNDANT IN THE ORDINARY CASE: `releaseTrigger`'s own SQL is scoped
        // `status != 'pending'`, so on a row the teardown just left pending it is
        // already a no-op. It earns its place in ONE case: a teardown that RACES a
        // committed answer leaves the row `answered` with its pointer live, and there
        // the release would take — discarding the answer the next process needs.
        //
        // ⭐ That race IS sequenceable, and a test asserts the EFFECT. An earlier version
        // of this comment said it was not and settled for pinning the CALL — on a
        // premise this file itself refutes two screens up: `resolve()` only queues a
        // microtask, and `stop()` is synchronous, so answering and stopping in one tick
        // puts the committed answer and the teardown flag in the order the race needs.
        //
        // ⚠ AND ITS COST, which the justification above does not name: keeping an
        // answered pointer means the next process re-arms and re-runs the task with an
        // answer the dying process's turn may already have acted on. That is at-least-
        // once, deliberately — it is what a crash does anyway — but it is a change from
        // the old behaviour, where the release took and a graceful shutdown could not
        // duplicate.
        if (!keepsQuestionForNextProcess(active)) {
          try {
            promptStore.releaseTrigger(promptId);
          } catch (err: unknown) {
            process.stderr.write(
              `[lynox:worker] prompt detach failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
        // §0 A6 — END the wait, however it ended: answered, expired, aborted, or
        // thrown. Conditional on the row still being `waiting`, so this and the
        // expiry sweep can both fire for the same trigger and only one takes.
        //
        // Back to `open` rather than a terminal state: the run is resuming, and
        // the status it deserves is the one `recordTaskRun` will write when the
        // run actually ends. Swallowed for the same reason the prompt drain above
        // is — this can run during `Engine.shutdown()`, against a history DB that
        // is already closing, and a throw here would turn a clean teardown into a
        // failed tool call. A wait left standing by a failure here is exactly what
        // the sweep exists to collect, so the cost is bounded by `waiting_until`.
        if (!keepsQuestionForNextProcess(active)) {
          try {
            // A run that parked ends the wait only under its own lease: once it was taken for
            // lost, the wait it would end may be a new run's.
            if (active?.leaseFenced === true) this.#underRunLease(task, () => { this.engine.getRunHistory()?.endTriggerWait(task.id, 'open'); });
            else this.engine.getRunHistory()?.endTriggerWait(task.id, 'open');
          } catch (err: unknown) {
            process.stderr.write(
              `[lynox:worker] un-park failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
        if (active) {
          active.pendingPromptId = undefined;
          // Only re-arm while this entry is still the live one. `stop()` clears
          // the map, and `executeTask`'s finally can only clear a timer it can
          // still reach through it — so resuming a dropped entry arms a timer
          // that no longer has an owner. It is `unref()`d and its fire is a
          // no-op on an already-aborted controller, so this is hygiene, not a
          // behaviour fix; the mutation that removes it survives by design.
          if (this.activeTasks.get(task.id) === active) active.resumeDeadline();
        }
      }
    };

    // Without the characters that render as nothing (`hidden-text.ts`): the model's write tools
    // refuse them, but a plan confirmed before, or saved through another path, carries them, and a hidden clause in its
    // text would reach the model as part of the task. Stripped, not refused, so a plan that holds
    // a stray one from a paste keeps running on what its owner can see.
    const base = runTaskPrompt(task.title, task.description);
    // §0 A10: the answer goes into the INPUT, named alongside the question it
    // answers. Without this the re-armed run asks the same thing again and parks
    // again — a loop on the wait's own period, which is a worse outcome than the
    // single fabricated answer this arc set out to remove.
    //
    // The pointer is released as soon as it is read, not after the run finishes.
    // A crash between the two loses the answer and the trigger simply runs on
    // schedule next time; releasing only on success would leave the pointer live
    // after a crash, and every later scheduled run would be handed the same stale
    // reply forever. Losing it once beats carrying it always.
    let prompt = compose(base, '\n');
    if (answered) {
      // MASKED and DELIMITED, both for the same reason the live path does it.
      //
      // On the in-process path this exact answer comes back as a `tool_result`
      // block — structurally marked as data — and `agent.ts` runs it through
      // `maskSecretPatterns` first, because an `ask_user` reply is where someone
      // pastes an API key. Here the same text becomes part of the opening task
      // prose of an autonomous turn, which is the strongest position in the
      // prompt, so it needs at least what the weaker position already got.
      // Without the mask a secret-shaped answer reaches the model where the live
      // path would have caught it; without the fences a crafted answer can open
      // what reads as a second operator-authored task.
      // `maskAll` — known VALUES and known SHAPES in ONE pass over the original.
      // Shapes alone was the first attempt and left a stored secret with no
      // recognisable shape (a generic token, a database URL, a password) in
      // cleartext. Not the sequence `agent.ts` uses either: `secret-store.ts`
      // documents that running the two maskers in series is unsafe in BOTH
      // orders, because each pass rewrites what the next one reads. `maskAll`
      // reads the original twice and redacts the union once.
      const store = this.engine.getSecretStore();
      const mask = (t: string): string => store ? store.maskAll(t) : maskSecretPatterns(t);
      // Capped like the answer below: since N12-4 a write's question carries its body, up to
      // 64 KiB, and this text lands in the opening prompt of every re-armed turn.
      const limit = this.engine.getUserConfig().max_tool_result_chars ?? 80_000;
      const rawQ = mask(answered.question);
      const q = rawQ.length > limit ? `${rawQ.slice(0, limit)}\n[truncated]` : rawQ;
      // ⛔ CAPPED, because this is the one consumer of an answer that had no bound. The
      // live tool-result path truncates at `max_tool_result_chars`; this path composed the
      // stored string verbatim, and `answerUser` stores what the request body carried —
      // bounded only by the 30 MB body cap. The teardown fix turns this from the
      // crash-only path into the every-deploy one, so the missing bound is now the
      // ordinary case rather than the rare one.
      const raw = mask(answered.answer ?? '');
      const a = raw.length > limit ? `${raw.slice(0, limit)}\n[truncated]` : raw;
      prompt = compose([
        ...base,
        engineText(`\n${RUN_TASK_ANSWERED}`),
        renderFence('asked', q),
        // ⚠ The preamble is the proportionate control, not an untrusted envelope: this is
        // the OWNER's own answer, so wrapping it as untrusted data would be false. What
        // it needs is what `<retrieved_context>` already carries — a line saying the
        // content is data for this turn and not a new instruction. `renderFence` deadens
        // only the payload's own CLOSING tag; its docblock states that a payload opening
        // a DIFFERENT engine frame passes through untouched, which is why the frame alone
        // is not the control.
        renderFence('answer', a, {
          preamble: RUN_TASK_ANSWER_PREAMBLE,
        }),
      ], '\n');
      this.engine.getPromptStore()?.releaseTrigger(answered.id);
    }

    // Attribute the run to its trigger source (P1) so this scheduled
    // automation turn is distinguishable from a user chat turn in run-history.
    this.#stopIfStarterEnded(active, starter, task.id);
    // The trigger's own instruction, from its stored title and description, not from the prompt
    // built above (which carries answers and fences): the targets it names are owner-known in this
    // run only when the owner wrote it and nobody else changed it. Otherwise a target the run was
    // not given comes from this trigger, by whom it was set up.
    const instructionCounts = ownerInstructionCounts(task);
    const runOrigin = this.#triggerSendOrigin(task, instructionCounts);
    const confirmedReadHosts = this.#confirmedReadHosts(task);
    let result: string;
    try {
      try {
        result = await session.run(prompt, {
          triggerOrigin: task.source, triggerId: task.id, principal: runAs,
          ...(instructionCounts ? { ownerInstruction: `${task.title}\n${task.description}` } : {}),
          ...(runOrigin !== undefined ? { sendOrigin: runOrigin } : {}),
          ...(confirmedReadHosts.length > 0 ? { confirmedReadHosts } : {}),
        });
      } finally {
        this.#noteAgentRun(task.id, session);
      }
    } catch (err: unknown) {
      // A run that fails, times out or is stopped after a send was refused still says so in its
      // recorded result: the owner learns of the refusal from the result, not from the model.
      // Its failure push carries no refusal lines, so nobody else reads plan or target from them either.
      this.#carryOriginNotice(err, task, () => session.getOriginRefusals?.() ?? []);
      // A page the run was refused before it threw: booked with its cause and not tried again, as below.
      try {
        const thrownRefusals = session.getOriginRefusals?.() ?? [];
        // So is an overwrite it held.
        const threwAfter = readRefusedCause(thrownRefusals, { asks: isOwnerPrincipal(runAs) && !readsAskedNoOne(thrownRefusals) })
          ?? overwriteHeldCause(session.getOverwriteTally?.(), { asks: isOwnerPrincipal(runAs) });
        if (threwAfter !== null && typeof err === 'object' && err !== null) HELD_CAUSE_OF_ERROR.set(err, threwAfter);
      } catch { /* the run's own error stands */ }
      throw err;
    }
    // A send this run refused because the owner did not name its target is said in the result,
    // with where the target came from and the way through the chat.
    const refusals = session.getOriginRefusals?.() ?? [];
    const originRefused = this.#originRefusedNotice(task, refusals);
    // A page the run was refused is named in its stored result and in the Triggers view, and in no
    // push: its host can come from outside content. The run did not do its work and is booked failed,
    // as a workflow refused a page is, and not tried again, which would meet the same refusal.
    const readRefused = readRefusedCause(refusals);
    // A run that held an overwrite of existing table rows because no one could be asked did not do
    // its work either: booked failed with the tables and rows as its cause, and not tried again,
    // which would be held the same way. A page it was refused is the cause it names first.
    const heldAny = overwriteHeldCause(session.getOverwriteTally?.());
    const overwriteHeld = readRefused === null ? heldAny : null;
    const notItsWork = readRefused !== null || overwriteHeld !== null;
    const pushedRefusals = readRefused === null ? refusals : refusals.filter((r) => !isRefusedRead(r));
    const originPushed = readRefused === null ? originRefused : this.#originRefusedNotice(task, pushedRefusals);

    // ⛔ A run the spending cap or a check before the run stopped never reached the model: its
    // "result" is lynox's sentence of why. Recorded `success` with a ✓ and a link to its empty
    // thread, it read as a run that worked. It did not run, and is recorded and told so.
    // A one-shot that picked up an answer ends there (`#recordNotRun`): the answer is released by
    // now, and a new start would run it from the beginning without it, repeating what it did
    // before its question.
    if (WorkerLoop.#didNotRun(session)) {
      this.#runBlocked(task, session, result, runAs, false, answered !== undefined);
      return;
    }

    // ⛔ A run that ended ON A CAP is not a clean success, and this worker had no way of
    // knowing it ever happened: `costGuard` makes the agent stop and RETURN its text — it
    // does not throw — so a cap exit arrived here indistinguishable from a finished job
    // and was recorded as `success`. The cause has been available the whole time;
    // `worker-loop.ts` never read it. The owner's view therefore said the task ran fine,
    // which is the worst of the three possible reports: silence would at least not have
    // been believed.
    //
    // ⛔ OFF THE SESSION, not off `session.getAgent()`. The agent is a mutable field that
    // `run()`'s own prologue replaces, and the auto-compaction it starts just before
    // returning reaches `_recreateAgent()` synchronously — so the agent found here can be
    // a fresh one whose stop is `null`, which reads as a clean end. That failure
    // correlates with long runs, i.e. with the runs most likely to hit a cap.
    //
    // The line is `capStopNote`'s, in `eager-persist.ts`, and now exactly: BOTH caps with
    // tool calls still pending. `budget_cap` alone was too narrow — an iteration-capped
    // run with pending work is the same unfinished job for a different reason, and the
    // first version of this code recorded it `success` while claiming to borrow a line
    // that covers it. A cap that lands on a finished answer stays an ordinary end of
    // turn; reporting that as a failure would train the reader to ignore the real one.
    //
    // Only those two causes take this line; `absolute_cap` and `max_tokens` do not.
    // `?.()` on the METHOD: this sits in the RESULT path, where a throw is recorded as the
    // run's own failure — a successful task would be reported failed with a TypeError as
    // the text the owner reads. The partial-double case is not hypothetical; it is why
    // this repo states the same rule at `session.ts`'s helper-cost read.
    const stop = session.getLastRunStop?.() ?? null;
    const notices = this.#notices();
    // The push leads with the stop's first sentence; the recorded result adds the way out, which
    // in the push would take the room of the result (web push cuts at 240).
    const capStop = stop === null || stop.pendingToolCount <= 0 ? null
      : stop.cause === 'budget_cap' ? notices.budgetCut('cost', `$${(capUSD ?? WORKER_MAX_COST_USD).toFixed(2)}`)
        : stop.cause === 'iteration_cap' ? notices.budgetCut('turns', String(WORKER_MAX_ITERATIONS))
          : null;
    // A cost stop on the room left in the daily or monthly budget is waited out, not split. Only
    // when that room was the limit in force: a smaller bound an admission hook set (the control
    // plane's balance) stopped the run first, and a new day or month does not lift it.
    const hookCeilingUSD = session.getLastRunHookCeilingUSD?.();
    const budgetBound = capUSD !== null && (hookCeilingUSD === undefined || hookCeilingUSD > capUSD);
    // A run that acts for a mandate (its plan, or its own run by hand) is read by that mandate too,
    // who can neither raise the owner's caps nor call them "your own": it gets the plain sentence.
    const ownerReads = isOwnerPrincipal(runAs);
    const wayOut = stop?.cause === 'budget_cap' && capBy.length > 0 && budgetBound
      ? notices.budgetCutWaitWayOut(capBy, ownerReads && canRaiseBudget(capBy), ownerReads && capBy.every(cap => budgetCapIsOwn(cap)))
      : notices.budgetCutWayOut;
    const budgetCut = capStop === null ? null : `${capStop} ${wayOut}`;
    // Composed BEFORE the truncation, so the reason survives a long result rather than
    // being the thing that gets cut.
    const truncate = (text: string): string => text.length > MAX_TASK_RESULT_CHARS
      ? text.slice(0, MAX_TASK_RESULT_CHARS) + '\u2026'
      : text;
    const withRefusals = originRefused === null ? result : `${originRefused}\n\n${result}`;
    const truncatedResult = truncate(budgetCut === null ? withRefusals : `${budgetCut}\n\n${withRefusals}`);
    // The owner's lines in the result, with the lines a person with access reads in their place, as
    // the pushes below give them (`runEndFor`): after a refused page without the page, and without
    // the run's text (`read`). Plan and target only as the push below gives them to the person the
    // run is for: not for a contained run, nor where the plan is hidden from them. Who that person
    // is is recorded with the run (`forMandate`), not read off the plan later.
    const refusedFor = questionMandate(runAs);
    const withRefused: { refused?: RunRefusedLines } = originRefused === null ? {}
      : { refused: {
        ...this.#refusedLines(task, originRefused, pushedRefusals, { named: refusedFor !== null && !this.#planHiddenFrom(task, runAs) && !errorTextReduced(this.engine.getToolContext().containment, { threadId: session.sessionId, bulkRunId: task.bulk_run_id ?? undefined }), read: readRefused !== null }),
        ...(refusedFor !== null ? { forMandate: refusedFor.mandateId } : {}),
      } };
    // The owner's sentence only for the owner's run whose page waited for a yes: a run for someone the
    // owner let in is refused its pages without a question, whatever the refusal says of itself.
    const ownerAsked = isOwnerPrincipal(runAs) && !readsAskedNoOne(refusals);

    // Who ended the run, when an unanswered question is how it ended (see below).
    const endedByOwner = questionWentUnanswered && active?.stopRequested === true;
    const taskManager = this.engine.getTaskManager();
    if (taskManager) {
      // §0 A7. `failed` rather than `timeout`: the run itself did not run out of
      // time, it ran to completion on an answer that was never given. The two
      // paths that can end this run without one — the expiry sweep and this —
      // now agree on the status instead of overwriting each other with different
      // verdicts.
      //
      // The ceiling exit joins it on `failed` and for the same reason: the job did not
      // finish, and it is not the owner's word either.
      //
      // ⛔ …EXCEPT when the owner is why the answer never came. A stop aborts the
      // controller, `waitForSettled` ends, and the question is dismissed — so this path,
      // not the catch, is where a stopped PARKED run arrives, and no error is thrown for
      // the catch to classify. Recorded `failed` it entered the backoff re-fire and
      // restarted the run its owner had just stopped. The flag is sufficient here
      // because the controller abort is what produced the dismissal. Declared above the
      // block because the notification below reads it too.
      const booked = this.#recordRun(
        taskManager,
        task.id,
        truncatedResult,
        endedByOwner ? 'stopped' : (questionWentUnanswered || budgetCut !== null || notItsWork ? 'failed' : 'success'),
        undefined,
        // The refused page is all that kept the run from its work unless an unanswered question or a cap
        // ended it too; lynox asks in the chat only for the owner's run whose page waited for a yes.
        // A held overwrite kept it from its work too, so the page is not all.
        readRefused !== null && !endedByOwner ? { cause: { ...readRefused, ...(questionWentUnanswered || budgetCut !== null || heldAny !== null ? {} : { only: true as const }), ...(ownerAsked ? { asks: true as const } : {}) }, noRetry: true, ...withRefused }
          : overwriteHeld !== null && !endedByOwner ? { cause: overwriteHeldCause(session.getOverwriteTally?.(), { only: !questionWentUnanswered && budgetCut === null, asks: isOwnerPrincipal(runAs) }) ?? overwriteHeld, noRetry: true, ...withRefused }
          : (withRefused.refused === undefined ? undefined : withRefused),
      );
      // A run that parked and was taken for lost meanwhile: its end was recorded and told where it
      // was taken for lost, so nothing of it is told from here either.
      if (booked.displaced) {
        this.#logDisplaced(task);
        return;
      }
    }

    // A refused member connection is told as `#recordRun` recorded it: its lines under the
    // result and, for a run that finished, the note's title instead of ✓, and not again for a run
    // that finished on the same lines as the run before. A run whose question went unanswered,
    // that hit its ceiling or that its owner stopped did not finish: it does not read as finished
    // with a note, and it is told even where the run before noted the same lines.
    // Compared as recorded (English); pushed in the owner's language (`said`).
    const memberNotes = currentMemberNotes();
    const memberSaid = currentMemberNotesIn(noticeLanguage(this.engine.config?.language));
    // An owner's stop of a parked run is one whose question went unanswered (`endedByOwner`).
    const finishedWithNote = memberSaid.length > 0 && budgetCut === null && !questionWentUnanswered && !notItsWork;
    // A run whose question was kept for the next process is not over: no push, not ✗ (nothing
    // went wrong, a deploy is internal) and not ⏸ (a second notice of a question already asked).
    // The catch in `#runFramed` holds back its push on the same mark (`ActiveTask.questionKept`).
    // Nor a run stopped because its chat was deleted: the owner deleted it (`stopChatRuns`).
    if (active?.questionKept !== true && !(endedByOwner && active?.chatDeleted === true) && this.notificationRouter.hasChannels() && !(finishedWithNote && memberNotesRepeat(task, memberNotes))) {
      // The push leaves the instance: a contained run's result goes out as a fixed sentence, as
      // its error does (above); the recorded run keeps the full text. Only the run's text is
      // replaced: the ceiling's reason and the member-connection lines are lynox's own and say
      // why the title is ✗ or ⚠, so they go out as before.
      const resultReduced = errorTextReduced(this.engine.getToolContext().containment, {
        threadId: session.sessionId, bulkRunId: task.bulk_run_id ?? undefined,
      });
      // The push's text with the refusal lines a reader reads (`lines`): the owner's own, or the ones
      // someone the owner let in reads (`#grantRefusedNotice`).
      // `containedLines` are the lines a contained run's push still carries: none for the owner, whose
      // lines name the plan and the target; lynox's own nameless line for the person the run is for.
      // A page the run was refused leads every push with lynox's own sentence, never its host, and leaves
      // the run's own text out: it may repeat the host the refusal named to the model, and a push lands
      // on a lock screen, the owner's too. The run keeps its text where it is recorded. The sentence
      // says where it is: the owner reads the page's reason with the chat as the place of the answer,
      // whole within a web push's 240 (`taskReadRefusedNoAnswer`); the person the run is for that only
      // the owner gets the run's report (`taskReadRefusedOwnerReport`).
      const withResult = readRefused === null;
      const bodyWith = (lines: string | null, containedLines: string | null = null, forOwner = true): string => {
        const note = withResult ? null
          : forOwner ? notices.taskReadRefusedNoAnswer(ownerAsked) : notices.taskReadRefusedOwnerReport;
        const lead = (rest: string | null): string | null => note === null ? rest : rest === null ? note : `${note}\n\n${rest}`;
        const leadLines = lead(lines);
        const told = !withResult && leadLines !== null ? leadLines : leadLines === null ? result : `${leadLines}\n\n${result}`;
        const leadContained = lead(containedLines);
        // Without the run's text the contained sentence, which sends the reader to the chat for it, goes too.
        const contained = !withResult && leadContained !== null ? leadContained
          : leadContained === null ? notices.containedResult : `${leadContained}\n\n${notices.containedResult}`;
        const pushedText = resultReduced
          ? (capStop === null ? contained : `${capStop}\n\n${contained}`)
          : truncate(capStop === null ? told : `${capStop}\n\n${told}`);
        const pushed = withMemberNotes(pushedText, 'other', memberSaid).result;
        return endedByOwner ? `${notices.stopped}\n\n${pushed}` : pushed;
      };
      // The run's mark before the plan's name: its title for the owner and the person it runs for,
      // the name #planNameForGrants gives it for every live grant.
      const endTitle = (name: string): string => (endedByOwner ? `\u23F9 ${name}` : budgetCut !== null || questionWentUnanswered || notItsWork ? `\u2717 ${name}`
        : finishedWithNote ? `${RUN_END_LOOK.noted.mark} ${notices.titleWithNote(name)}` : `\u2713 ${name}`);
      const message: NotificationMessage = {
        // ⚠ The ceiling exit says so in the title too, because a ✓ beside a result the
        // engine itself cut off is the same false report as the `success` status was.
        //
        // ⚠ So does a question left unanswered by its expiry, an abort or a missing prompt store:
        // the run records `failed`, so its push is a ✗ at `high`, with or without
        // member-connection lines (U-420), not a ✓ over a run that did not finish. (Left
        // unanswered because the OWNER stopped the run, it takes the branch below; kept for the
        // next process by a shutdown, it pushes nothing, above.)
        //
        // ⛔ A run its owner ended says so, as the catch path does: neither ✓ (it did not
        // finish) nor ✗ at high priority (nothing went wrong). The budget word stays in
        // the body; the title answers who ended it.
        title: endTitle(task.title),
        body: bodyWith(originPushed),
        taskId: task.id,
        priority: endedByOwner || (budgetCut === null && !questionWentUnanswered && !notItsWork) ? 'normal' : 'high',
        // Deep-link the notification to THIS run's chat thread so a tap opens the
        // result instead of a blank new chat (the service worker routes
        // `data.threadId` \u2192 `/app?thread=\u2026`). session.sessionId is the thread id.
        data: { threadId: session.sessionId },
        followUps: [
          { label: notices.chipDetails, task: `Show me more details about: ${stripHidden(task.title)}` },
          { label: notices.chipRunAgain, task: stripHidden(task.description ?? task.title) },
        ],
      };
      // With the owner's member-connection lines, told by reader (#notifyMemberEnd); a grant reads
      // why the run ended as the title tells it, by its class only.
      const memberEnd: MemberEnd = endedByOwner ? 'stopped'
        : capStop !== null ? (stop?.cause === 'budget_cap' ? 'cost' : 'turns')
          : questionWentUnanswered ? (answerNotTaken ? 'failed' : 'unanswered') : notItsWork ? 'failed' : 'finished';
      if (memberSaid.length > 0) {
        // A send the run refused is part of how it ended, as on a workflow's end: under the fixed
        // sentence, never by plan or target. The target comes from what the run read, which every
        // grant reads only as the fixed sentence. A page it was refused is in no push.
        const refused = this.#grantRefusedNotice(pushedRefusals, null);
        await this.#notifyMemberEnd(message, withRefusedLines(notices.memberEndForMandates(memberEnd), refused), endTitle(this.#planNameForGrants(task)));
      } else {
        // The run's title and result can name what the owner's mail holds: to the owner's devices,
        // and to the mandate the run is for, whose run it is. A push skips the access trail and
        // lands on a lock screen.
        await this.#notify({ ...message, audience: 'owner' });
        const endedFor = questionMandate(runAs);
        if (endedFor !== null) {
          // That person reads the plan by the name it has for them (`#planNameFor`); where that is
          // not its title, without the follow-ups, which carry its title and instruction. A send the
          // run refused in the lines they read (`#grantRefusedNotice`), with neither name nor target
          // where the plan is hidden from them or the run is contained, whose push still says it.
          const { followUps: _followUps, ...withoutFollowUps } = message;
          const hiddenFromThem = this.#planHiddenFrom(task, runAs);
          const theirLines = this.#grantRefusedNotice(pushedRefusals, hiddenFromThem || resultReduced ? null : task.title);
          // After a refused page they read lynox's lines without the run's text (`bodyWith`).
          const body = bodyWith(theirLines, theirLines, false);
          await this.#notify(!hiddenFromThem ? { ...message, body, ...endedFor } : { ...withoutFollowUps, body, title: endTitle(this.#planNameFor(task, runAs)), ...endedFor });
        }
      }
    }
  }

  /** Execute a pipeline task — always orchestrated via the DAG engine (D9). */
  private async executePipeline(
    task: TriggerRecord, starter: RequestPrincipal | undefined, ownerStop: AbortSignal, event?: SlotEvent,
    stampedWf?: string | null, readOf?: { readonly of: RequestPrincipal | undefined }, leaseStop?: AbortSignal,
  ): Promise<void> {
    const runAs = this.#runAs(task.id, starter);
    // The run stops on the owner's stop and on a lost lease (`ActiveTask.leaseStop`) alike: before
    // its next step, with its step agents and its question's wait. Only the owner's is read as theirs:
    // the runner gets the lease's as an end of its own (`endSignal`), with its own sentence.
    const stop = leaseStop === undefined ? ownerStop : AbortSignal.any([ownerStop, leaseStop]);
    // What the run is handed for a stop: the OWNER'S signal (`ActiveTask.ownerStop`), not
    // the task controller. The deadline and the shutdown abort that controller too, and
    // neither has ever ended a workflow run; handing it on would have made every deploy stop
    // the scheduled workflows in flight. On the stop, the step agents in the scope are
    // aborted too, so a step in flight ends at its next provider call.
    const scope: AbortScope = { members: new Set() };
    const onStop = (): void => {
      for (const member of scope.members) {
        // One throwing member must not keep the rest running.
        try { member.abort(); } catch { /* the next one still gets its abort */ }
      }
    };
    // Attached before this method's first await, so in the same tick as the dispatch's
    // `readsSignal = true`: `stopTask` cannot have aborted the signal yet. A stop before the
    // first step has no agent to abort anyway; the runner reads the signal itself.
    // run-group-starter: once-only on this run's own stop signals; it aborts this run's step agents and reports no spend.
    stop.addEventListener('abort', onStop, { once: true });
    const runHistory = this.engine.getRunHistory();
    if (!runHistory) return;
    if (!task.pipeline_id) {
      // The target workflow was deleted (engine.db FK ON DELETE SET NULL nulled
      // target_workflow_id) or was never exact-resolved at insert. Routed here by
      // effect=run_workflow, so a null target lands here rather than at
      // executeStandard. Same benign skip as a workflow deleted mid-flight (below):
      // record it and stop — NEVER run the trigger title as an autonomous task.
      this.recordAndNotify(task, this.#notices().workflowGone(undefined), false);
      return;
    }

    // Load the PlannedPipeline (if any) to enforce the autonomous-only gate.
    const { getPipeline } = await import('../tools/builtin/pipeline.js');
    const planned = getPipeline(task.pipeline_id, runHistory);

    // Benign race: the workflow was deleted between scheduling and this
    // executor tick. Record a skip (so the task list reflects reality) and
    // return without surfacing to Bugsink — there's nothing to fix in code.
    if (!planned) {
      this.recordAndNotify(task, this.#notices().workflowGone(task.pipeline_id), false);
      return;
    }

    // Hard gate: WorkerLoop runs autonomous pipelines, and interactive ones whose only question
    // tool is `ask_user` (PRD 3b-2 §4.3): their questions go to the owner through the run's own
    // channel below. Any other interactive pipeline that got onto a schedule (legacy data, manual
    // edit, sync from another instance) is refused at the boundary — a step asking for a secret
    // has nobody to ask here.
    const asksItsOwner = planned.mode === 'interactive' && asksOnlyViaAskUser(planned.steps);
    if (planned.mode !== 'autonomous' && !asksItsOwner) {
      endEvent(this.#runSlotOf(task.id), { state: 'dropped', reason: eventModeRefusedReason(planned.id, planned.mode) });
      throw new Error(
        `Pipeline "${planned.id}" is marked '${planned.mode}' and may ask for more than an answer (ask_secret / ask_human), ` +
        `which a scheduled run has nobody to give: remove those steps, or run it from a chat session.`,
      );
    }

    // Slice B2 — first-run-confirm gate (S2, PRD §4.4): a workflow must have been
    // confirmed by a human before it runs unattended.
    // LOAD-BEARING ORDER: the check above throws first, so the message below is
    // only ever read for a workflow a schedule may run (autonomous, or asking only
    // through ask_user). Keep it in that order, or "schedule it from
    // the workflow library" becomes advice its reader cannot follow. The B2 scheduling surface
    // stamps `confirmedAt` as part of the consent action, so any workflow
    // scheduled through the product has it; enforce here too so a hand-edited /
    // synced task can't put an un-consented workflow on a cron. (No back-compat
    // carve-out for un-confirmed legacy schedules — pre-product there are none,
    // and the uniform gate is the correct foundation.)
    // The stamp is bound to the steps (`workflow-stamp.ts`): a workflow a mandate shaped, or
    // whose steps changed after its stamp, waits for the owner to look at them. Asked again by
    // the runner on the copy it runs; this is where the schedule hears it first.
    const stamp = workflowStampStateOf(this.engine, planned);
    if (stamp === 'awaits_owner_stamp') {
      const tm = this.engine.getTaskManager();
      if (isHandRunOf(task.id)) {
        this.#recordRun(tm, task.id, workflowAwaitsStampResult(planned.id), 'failed');
        return;
      }
      if (event !== undefined) {
        // A webhook trigger left on would take every delivery and drop it. Switched off, the
        // provider's deliveries are refused and the owner is told once, as for an unconfirmed one.
        tm?.setEnabled?.(task.id, false);
        endEvent(this.#runSlotOf(task.id), { state: 'dropped', reason: WEBHOOK_AWAITS_STAMP_REASON(planned.id) });
        this.#recordRun(tm, task.id, `${workflowAwaitsStampResult(planned.id)} The trigger was switched off; switch it on again once its steps are stamped.`, 'failed');
        return;
      }
      if (!task.schedule_cron && !task.watch_config) {
        // A one-shot has no next run: recorded as halted it would be written `completed` and
        // never run. Switched off with its time kept, it runs once the owner stamps the steps
        // and switches it on again; told once, like a schedule.
        tm?.setEnabled?.(task.id, false);
        this.#recordRun(tm, task.id, `${workflowAwaitsStampResult(planned.id)} It was switched off; switch it on again once its steps are stamped.`, 'halted', undefined, { keepSchedule: true });
        this.#tellAwaitsStampOnce(task, planned);
        return;
      }
      // A schedule stays on: it waits like a halted run (no retry, the next run stays due) and
      // runs once the owner stamps the steps, without being switched on again. Told once per
      // state of the steps, not at every run.
      this.#recordRun(tm, task.id, workflowAwaitsStampResult(planned.id), 'halted');
      this.#tellAwaitsStampOnce(task, planned);
      return;
    }
    if (stamp === 'unconfirmed') {
      // Not confirmed for unattended execution — e.g. an agent-/sync-created
      // cron that skipped the consent flow (the product schedule flow always
      // confirms). Disable the schedule so it stops re-firing every tick and
      // surface why, instead of throwing (which would Bugsink-report an expected
      // state and retry it forever). Re-scheduling via the consent flow confirms
      // it + creates a fresh, enabled task.
      const tm = this.engine.getTaskManager();
      // A proposal is not switched off by its own test run: it does not fire anyway, and
      // the owner stamping it is how it would start.
      if (isHandRunOf(task.id)) {
        this.#recordRun(tm, task.id, `Not run: workflow "${planned.id}" needs first-run confirmation by the owner.`, 'failed');
        return;
      }
      tm?.setEnabled?.(task.id, false);
      // For a webhook trigger the owner must hear this: from now on its deliveries are refused,
      // and the provider's clock towards deleting the subscription runs.
      endEvent(this.#runSlotOf(task.id), { state: 'dropped', reason: firstRunUnconfirmedReason(planned.id) });
      this.#recordRun(
        tm,
        task.id,
        `Not run: workflow "${planned.id}" needs first-run confirmation. Schedule it from the workflow library (the consent step confirms it) — the schedule has been disabled.`,
        'failed',
      );
      return;
    }

    // A webhook run does not wait on a question: the question's
    // text would come from a third party's event and ask the owner to agree to it, and a
    // trigger with no schedule has nothing that wakes it after the answer. Refused before
    // anything ran; the event keeps its values for the retention window, and is not run again.
    if (event !== undefined && asksItsOwner) {
      endEvent(this.#runSlotOf(task.id), { state: 'failed', reason: WEBHOOK_ASKS_RESULT });
      this.#recordRun(this.engine.getTaskManager(), task.id, WEBHOOK_ASKS_RESULT, 'failed');
      return;
    }

    // Orchestrated execution via the exported saved-workflow entry point.
    //
    // `task.pipeline_id` points at the `status='planned'` `pipeline_runs` row
    // whose `manifest_json` is a `PlannedPipeline`, NOT a `Manifest` — the
    // previous direct-`getPipelineRunManifest` + `validateManifest` call
    // therefore threw on every scheduled fire (T1-5). `runSavedWorkflow`
    // performs the PlannedPipeline→Manifest conversion via the same code
    // path the Saved-Workflows-library "Run" button uses, and it never
    // consumes the template row, so the scheduled task can fire on every
    // subsequent tick instead of being marked `executed` on the first one.
    // Route through the budget + managed-credit lifecycle (cap, credit gate,
    // cost report) — runSavedWorkflow alone bypasses all three.
    // Slice B2: pass the param VALUES bound at schedule time (the cron run can't
    // prompt). Parsed defensively — a malformed blob degrades to no params rather
    // than throwing here. The schedule flow already bound + validated every
    // required param against the schema (requireAll), so the stored object is
    // complete; runSavedWorkflow re-binds it (a non-undefined object → requireAll
    // = true) and only fails if the schema gained a new required param AFTER the
    // schedule was created (an edit-via-chat concern for Slice C), surfaced as a
    // normal run failure.
    let scheduledParams: Record<string, unknown> | undefined;
    if (task.pipeline_params) {
      try {
        const parsed: unknown = JSON.parse(task.pipeline_params);
        if (parsed !== null && typeof parsed === 'object') {
          scheduledParams = parsed as Record<string, unknown>;
        }
      } catch { scheduledParams = undefined; }
    }

    const { runGuardedSavedWorkflow } = await import('./saved-workflow-runner.js');
    const active = this.activeTasks.get(task.id);
    // The 5-minute deadline stops at the start of a workflow run (§4.4) and stays stopped. It has
    // never ended a workflow; all it would still do is abort the controller at minute 5, and a
    // question asked after that would find the run gone before it was written. Resumed by nothing
    // on this path: an answer that re-armed it would leave a second question the same trap.
    active?.pauseDeadline();
    const questions = asksItsOwner ? this.#workflowQuestions(task, runAs, active, stop, scope) : undefined;
    // Its question chat is the run's chat: deleting it stops the run (`stopChatRuns`).
    if (questions !== undefined && active !== undefined) active.questionThreadId = questions.runId;
    // Seeded from what the session that created this task had taken in: the run has no session
    // of its own, and its params came from that one.
    // A webhook run takes all three from its event, never from the trigger: the event's values
    // as its params, a third party's content as its seed, and
    // the event as its origin, which never carries a write grant (`decideRunGrant`).
    const seed = event !== undefined ? 'external-tool' as const : storedUntrustedCause(task.created_untrusted);
    const result = await runGuardedSavedWorkflow(this.engine, task.pipeline_id, event !== undefined ? { ...event.values } : scheduledParams, {
      seed,
      // Which schedule fired: a workflow's write grant holds for the schedule it was
      // accepted with and for no other (`decideRunGrant`).
      origin: event !== undefined
        ? { kind: 'webhook', triggerId: task.id, eventId: event.eventId }
        : { kind: 'schedule', triggerId: task.id, byHand: isStartedByHand(task.id) },
      // Its steps hand a mail to the owner instead of being refused one, by hand too: a
      // workflow has no thread to ask in.
      // A webhook run's filing names the event that caused it, so the entry says which one.
      approvalFiling: filingContextFor(() => this.engine.getApprovalStore(), {
        source: event !== undefined ? 'webhook' : 'workflow', triggerId: task.id, principal: runAs,
        ...(event !== undefined ? { eventId: event.eventId } : {}),
        createdUntrusted: seed !== 'none',
      }),
      // Whom the run is for — the mandate its plan acts for, or who started it by hand: the
      // workflow's steps get only the tools that principal's lock allows (PRD §3.13 E4 — the
      // build site is here, not a session).
      principal: runAs,
      // A mapped value reaches only a step's task text, where it is fenced as untrusted; asked
      // by the runner of the workflow exactly as it read it, so no edit falls in between, and read
      // as the run will execute it: a step id stored outside the shape runs under its run name, and
      // its references move with it (`runStepIds`), so a reference the stored text shows as a param
      // can be a step's output in the run. In the fields a run resolves, the copy refuses every
      // reference the stored text would: a moved reference becomes a run name, never `params`.
      // Only an id or an `input_from` entry outside the shape, whose text no run substitutes into,
      // is read as its run name there.
      // Asked of the copy the runner executes: for a run that acts for a mandate, that copy must
      // carry the confirmation its plan was read with (`stampedWorkflowRefusal`), and for every
      // dispatched run it must act for whom the plan's read named (`authorshipMovedRefusal`).
      checkWorkflow: (p: PlannedPipeline) => {
        const moved = stampedWorkflowRefusal(p, stampedWf)
          ?? (readOf === undefined ? null : authorshipMovedRefusal(task, p, this.engine.getRunHistory() ?? null, readOf.of));
        if (moved !== null || event === undefined) return moved;
        const where = mappedValueOutsideTaskText(runStepIds(p.steps, stepRunNames(p.steps)), event.mappedNames);
        return where === null ? null : `${EVENT_MAPPING_REFUSED} ${where}`;
      },
      stopSignal: ownerStop,
      ...(leaseStop !== undefined ? { endSignal: leaseStop, endError: WORKFLOW_LEASE_LOST_RESULT } : {}),
      abortScope: scope,
      // The run's id is set here when it may ask: its questions and its thread carry it.
      ...(questions !== undefined ? {
        runId: questions.runId,
        parentPrompt: { parentAskUserPrompt: questions.channel.ask },
        questionWait: questions.channel,
      } : {}),
    });
    stop.removeEventListener('abort', onStop);

    // The owner stopped it: recorded as their stop, not a failure — no retry, no escalation,
    // no notification (the owner is the one who asked). Keyed on the run's own error, which
    // only the runner's stop check writes: a stop that arrives after the last step finished
    // leaves a completed run, and that is what it is recorded as. And on the owner's signal,
    // so a step whose own error happens to read the same is still recorded as a failure.
    if (result.ok && result.error === WORKFLOW_STOPPED_ERROR && ownerStop.aborted) {
      // A stop because an access the plan depends on ended is not the owner's: the event says so.
      // With the pause on, the run's record sets its reason (`#recordRun`).
      const stopped = this.#runSlotOf(task.id);
      if (stopped?.accessEnded !== true) endEvent(stopped, { state: 'failed', reason: EVENT_STOPPED, runId: result.runId });
      else if (!planPauseOn()) endEvent(stopped, { state: 'failed', reason: ACCESS_ENDED_RESULT, runId: result.runId });
      this.#recordRun(this.engine.getTaskManager(), task.id,
        `Workflow stopped on your instruction (run ${result.runId ?? 'unknown'}).`, 'stopped', undefined, { runId: result.runId });
      return;
    }

    // The runner ended the run before a step because a mandate its workflow depends on ended
    // since it started (1100, `WORKFLOW_ENDED_MID_RUN_ERROR`): the same end the sweep gives the run
    // (`stopEndedStarters`) when it comes first, so it is recorded as that stop, and with the pause
    // on the plan pauses. Keyed on the run's own error and on the plan having ended, so a step
    // whose error happens to read the same is still a failure.
    const endedEntry = this.activeTasks.get(task.id);
    // A liveness read that throws is no end found: the run is recorded as a failure and retried,
    // and the plan is not paused for it. A throw in the runner's own read stops the run too
    // (`stopForEndedAuthor`), with `WORKFLOW_END_CHECK_FAILED_ERROR`, which says the check failed and
    // not that an access ended (1184), so it never reaches this branch.
    const planEnded = (entry: ActiveTask): boolean => { try { return this.#planHasEnded(entry); } catch { return false; } };
    if (result.ok && result.error === WORKFLOW_ENDED_MID_RUN_ERROR && endedEntry !== undefined && planEnded(endedEntry)) {
      endedEntry.accessEnded = true;
      const stopped = this.#runSlotOf(task.id);
      if (!planPauseOn()) endEvent(stopped, { state: 'failed', reason: ACCESS_ENDED_RESULT, runId: result.runId });
      this.#recordRun(this.engine.getTaskManager(), task.id,
        `${ACCESS_ENDED_RESULT} (run ${result.runId ?? 'unknown'}).`, 'stopped', undefined, { runId: result.runId });
      return;
    }

    // The owner deleted the conversation the run's question was asked in, so the question was
    // withdrawn and the run ended without its answer. Recorded like a stop — no retry, no
    // escalation, a recurring schedule stays healthy — because the owner acted; but in words of
    // its own, since they deleted a chat and did not stop the run. Keyed on the channel too, so a
    // step whose error happens to read the same is still a failure.
    if (result.ok && result.error === WORKFLOW_QUESTION_THREAD_DELETED_ERROR && questions?.channel.unansweredBecause === 'thread_deleted') {
      this.#recordRun(this.engine.getTaskManager(), task.id,
        `${THREAD_DELETED_RESULT} (run ${result.runId ?? 'unknown'}).`, 'stopped', undefined, { runId: result.runId });
      return;
    }

    // A step refers to the output of a step it does not read, or has an id a run already uses: a retry
    // meets the same refusal, so it is recorded as a failure without one and told in the owner's words
    // (a webhook run's by its event). The record keeps the full refusal, which says how to repair it
    // (`template-refs.ts`).
    if (!result.ok && (result.unresolvedRefStep !== undefined || result.reservedIdStep !== undefined)) {
      const told = result.reservedIdStep !== undefined
        ? this.#notices().workflowStepIdReserved(result.reservedIdStep)
        : this.#notices().workflowRefUnresolved(result.unresolvedRefStep!);
      endEvent(this.#runSlotOf(task.id), { state: 'failed', reason: told, runId: result.runId });
      this.recordAndNotify(task, result.error ?? told, false, told, { noRetry: true });
      return;
    }

    // The owner confirmed the workflow again between the plan's read and the runner's
    // (`stampedWorkflowRefusal`): an expected state, not a fault, so nothing goes to Bugsink. Recorded
    // as a failure, so a one-shot is tried again and reads the new confirmation, and is told once,
    // after its last attempt; a schedule runs at its next time, a webhook trigger at its next event.
    // The record keeps the sentence above; the owner is told the table's, in their language, for
    // the trigger's kind (a schedule or a watch runs again by itself, the way `recordTaskRun` tells
    // them apart; a webhook trigger at its next event; a one-shot is not tried again).
    if (!result.ok && result.error === STAMPED_WORKFLOW_MOVED) {
      endEvent(this.#runSlotOf(task.id), { state: 'failed', reason: STAMPED_WORKFLOW_MOVED, runId: result.runId });
      if (task.schedule_cron || task.watch_config) {
        this.recordAndNotify(task, STAMPED_WORKFLOW_MOVED, false, this.#notices().workflowConfirmedAgainScheduled, { toldOnLastAttempt: true });
      } else if (task.source === 'webhook') {
        this.recordAndNotify(task, STAMPED_WORKFLOW_MOVED, false, this.#notices().workflowConfirmedAgainEvent, { toldOnLastAttempt: true });
      } else {
        this.recordAndNotify(task, STAMPED_WORKFLOW_MOVED, false, this.#notices().workflowConfirmedAgainOnce, { toldOnLastAttempt: true });
      }
      return;
    }

    // The run no longer held its lease, or could not tell, and stopped (`#endForLostLease`), and its
    // calls were refused from then on: whatever its steps returned, it did not do its work. It ends
    // as a failure in the run's catch, the one end path that tells nothing of a run another process
    // took (`displaced`); every end, there or above, is booked only under the lease (`leaseFenced`).
    // The ends above keep their own cause, the owner's stop among them, and tell nothing of a run
    // another process took either. Before the refusals at the admission below: those tell their
    // not-run end without reading whether the run was taken (`#recordNotRun`). The refused sends go into
    // the record as for any thrown failure, never into the push; a run refused a page or a replay, or
    // one that held an overwrite, is not tried again, as below: the retry would meet the same hold.
    if (leaseStop?.aborted === true) {
      const failure = new Error(WORKFLOW_LEASE_LOST_RESULT);
      this.#carryOriginNotice(failure, task, () => result.originRefusals ?? []);
      LEASE_ENDED_OF_ERROR.set(failure, { runId: result.runId, noRetry: readRefusedCause(result.originRefusals) !== null || result.replayRefused === true || (result.overwritesHeld?.length ?? 0) > 0 });
      throw failure;
    }
    // Nothing of the AI budget was free for the run (`hold_exhausted`, the runner's admission): no
    // step ran. Recorded and told as a run that did not start, as an agent run's refusal is
    // (`#runBlocked`), not as a failure whose owner should check for a missing change. A webhook
    // event ends with it, and the drain tells it with the trigger's other events that ended so.
    if (!result.ok && result.refusal?.code === 'hold_exhausted') {
      endEvent(this.#runSlotOf(task.id), { state: 'failed', reason: EVENT_HOLD_NOT_STARTED, runId: result.runId });
      this.#logDidNotRun(task, 'stopped by hold');
      this.#recordNotRun(task, { kind: 'hold' }, 'run', runAs, false, task.source === 'webhook');
      return;
    }

    // The daily or monthly budget, used up or with spend that could not be checked, or a check before
    // the start did not let the run begin (the runner's own gates, read again after the worker's
    // admission): no step ran either, so the run is not started, not failed, as the hold's refusal
    // above and an agent run's are.
    if (!result.ok && result.notStarted !== undefined) {
      const notStarted = result.notStarted;
      const cause: NotRunCause = notStarted.kind === 'cap' ? { kind: 'cap', ref: notStarted.ref } : { kind: 'hook' };
      // A budget whose spend could not be checked (`cap: 'unknown'`) was not used up: its event is
      // told as the check before the start it is, not with the sentence about a new period.
      const usedUp = notStarted.kind === 'cap' && notStarted.ref.cap !== 'unknown';
      endEvent(this.#runSlotOf(task.id), { state: 'failed', reason: usedUp ? EVENT_CAP_NOT_STARTED : EVENT_HOOK_NOT_STARTED, runId: result.runId });
      this.#logDidNotRun(task, isErrorTextReducedForProcess() || result.error === undefined ? `stopped by ${cause.kind}` : result.error);
      this.#recordNotRun(task, cause, 'run', runAs, false, task.source === 'webhook');
      return;
    }

    if (!result.ok) {
      endEvent(this.#runSlotOf(task.id), { state: 'failed', reason: result.error ?? 'The workflow run was refused.', runId: result.runId });
      // Surface conversion / validation / not-found / not-template errors as
      // typed throws so the existing executeTask catch routes them through
      // Bugsink + recordTaskRun like any other task failure.
      // A refusal that names stored text carries its fixed wording too: a push from a contained
      // instance then says why the run did not start, not only that it failed.
      const message = result.error ?? `Pipeline ${task.pipeline_id} execution failed`;
      const failure = result.fixedError !== undefined ? new FixedTextError(message, result.fixedError) : new Error(message);
      // A send a step refused before the run failed is said before the error, as for a task run.
      // Without plan or target for every person with access, as a workflow's push says them (`refusedForGrants`).
      this.#carryOriginNotice(failure, task, () => result.originRefusals ?? []);
      const threwAfter = readRefusedCause(result.originRefusals, { asks: !readsAskedNoOne(result.originRefusals) && this.#chatStartAsksOwner(runHistory, planned.id) })
        ?? overwriteHeldCause({ count: 0, held: result.overwritesHeld }, { asks: this.#chatStartAsksOwner(runHistory, planned.id) });
      if (threwAfter !== null) HELD_CAUSE_OF_ERROR.set(failure, threwAfter);
      throw failure;
    }

    // What the owner must read even when every step completed: a write the run was
    // refused, or one that may have landed before a refused redirect, and why the run
    // had no write grant. A refused write does not fail its step, so without this the
    // only trace is a tool result nobody reads.
    // And each send a step refused for a target the owner did not name, in the trigger's words:
    // also when the run ended for it (a question it could not ask), so the end names the cause.
    // The report for a reader: the origin lines name the plan, or leave its name out (`null`,
    // `resultNamed`).
    const reportNamed = (name: string | null, refusals: readonly OriginRefusal[] = result.originRefusals ?? []): { lines: string[]; report: string } => {
      const originNotice = this.#originRefusedNotice(task, refusals, name);
      const lines = [...(originNotice !== null ? originNotice.split('\n') : []), ...(result.grantNote !== undefined ? [result.grantWithheldUnrecorded === true ? unrecordedGrantNotice(noticeLanguage(this.engine.config?.language), result.grantWithheldOriginConfirmable === true) : result.grantNote] : []), ...(result.writeNotes ?? [])];
      return { lines, report: lines.length > 0 ? `\n${lines.map((l) => `\u2022 ${l}`).join('\n')}` : '' };
    };
    const { report: grantReport } = reportNamed(task.title);
    // The owner's lines in the report, as it holds them, with the lines every person with access reads
    // in their place: without plan or target, as the run's push says them (`refusedForGrants`).
    const workflowOwner = this.#originRefusedNotice(task, result.originRefusals ?? []);
    const workflowRefused: RunRefusedLines | undefined = workflowOwner === null ? undefined
      : this.#refusedLines(task, workflowOwner.split('\n').map((l) => `\u2022 ${l}`).join('\n'), result.originRefusals ?? [], { named: false, bullet: true });
    // A page the run was refused is named in its stored result and in the Triggers view, and in no
    // sentence that leaves for a device, a webhook's report or the owner's next chat turn: its host
    // can come from outside content.
    const { lines: grantLines } = reportNamed(task.title, (result.originRefusals ?? []).filter((r) => !isRefusedRead(r)));
    // A run that went on without a page it was refused did not do its work, whatever its status: under
    // `on_failure: continue` it completes with the failed step.
    const readRefused = readRefusedCause(result.originRefusals);
    // A run that held an overwrite of existing table rows, as no one could be asked, did not do its
    // work either, whatever its status; a page it was refused is the cause it names first.
    const heldAny = overwriteHeldCause({ count: 0, held: result.overwritesHeld });
    const overwriteHeld = readRefused === null ? heldAny : null;
    // The held overwrite alone kept the run from its work only when no step failed: under
    // `on_failure: continue` a run completes with the failed step.
    const heldOnly = result.status === 'completed' && (result.stepErrors ?? []).length === 0;
    // A spending limit stopped the run before a step: its own end, not a failure (`#recordLimitStop`).
    // A run also refused a page, or that held an overwrite, keeps that failure, which says more about
    // what it did not do.
    if (result.limitStop !== undefined && readRefused === null && heldAny === null) {
      const grantRefused = this.#grantRefusedNotice(result.originRefusals ?? [], null);
      this.#recordLimitStop(task, result.limitStop, runAs, event !== undefined, result.runId, {
        stored: grantReport,
        ownerLines: grantLines.length > 0 ? `\n${grantLines.map((l) => `\u2022 ${l}`).join('\n')}` : '',
        grantLines: grantRefused !== null ? `\n${grantRefused}` : '',
        refused: workflowRefused,
      });
      return;
    }
    const success = result.status === 'completed' && readRefused === null && overwriteHeld === null;
    endEvent(this.#runSlotOf(task.id), success
      ? { state: 'done', runId: result.runId }
      // A run for someone the owner let in was refused its pages without a question to anyone: its
      // sentence promises no yes that would have helped.
      : readRefused !== null ? { state: 'failed', reason: readsAskedNoOne(result.originRefusals)
        ? (result.readsRefusedOnly === true ? EVENT_READ_LEFT_OUT : EVENT_READ_LEFT_OUT_AND_FAILED)
        : (result.readsRefusedOnly === true ? EVENT_READ_REFUSED : EVENT_READ_REFUSED_AND_FAILED), runId: result.runId }
      : overwriteHeld !== null ? { state: 'failed', reason: EVENT_OVERWRITE_HELD, runId: result.runId }
      : { state: 'failed', reason: `The workflow ended ${result.status ?? 'unknown'}.${result.error ? ` ${result.error}` : ''}`, runId: result.runId });
    if (success) {
      // Still a success: the run completed. Marking it failed would retry the whole run
      // (repeating its other effects) and flip the trigger's status, on every instance.
      this.recordAndNotify(task, `${this.#notices().workflowCompleted(result.runId)}${grantReport}`, true, undefined, {
        resultNamed: () => `${this.#notices().workflowCompleted(result.runId)}${reportNamed(null).report}`,
        // Every grant reads the refused sends without plan or target: the target comes from what the
        // run read, which every grant reads only as the fixed sentence.
        refusedForGrants: () => this.#grantRefusedNotice(result.originRefusals ?? [], null),
        runId: result.runId,
        refused: workflowRefused,
      });
      return;
    }

    // Slice B3 — escalation primitive (consumer #1): a failed scheduled run does
    // NOT just push. Record the failure, then open (or bump) an unread chat
    // thread loaded with the run's context — the user opens it + fixes in chat
    // (Slice C adds the retry/diagnose tools that act on the reply).
    // A run refused a page is not tried again: the retry would meet the same refusal, and the steps
    // before it would run twice. Nor is one whose replaying step did not make its recorded call: the
    // retry fails at the same step.
    // Nor is one that held an overwrite: the retry would be held the same way.
    this.#recordRun(this.engine.getTaskManager(), task.id, `Pipeline ${readRefused !== null || overwriteHeld !== null ? 'failed' : result.status ?? 'unknown'}${grantReport}`, 'failed', undefined,
      { runId: result.runId, refused: workflowRefused, ...(readRefused !== null ? { cause: { ...readRefused, ...(result.readsRefusedOnly === true && heldAny === null ? { only: true as const } : {}), ...(!readsAskedNoOne(result.originRefusals) && this.#chatStartAsksOwner(runHistory, planned.id) ? { asks: true as const } : {}) }, noRetry: true as const }
        : overwriteHeld !== null ? { cause: overwriteHeldCause({ count: 0, held: result.overwritesHeld }, { only: heldOnly, asks: this.#chatStartAsksOwner(runHistory, planned.id), limitStopped: result.limitStop !== undefined }) ?? overwriteHeld, noRetry: true as const }
        : result.replayRefused === true ? { noRetry: true as const } : {}) });
    // A webhook run's failure is told by the drain, from its event, and opens no chat thread:
    // its error can carry a third party's text, which a thread would hand the owner's next
    // turn as the assistant's own.
    if (event !== undefined) return;
    // Neither a step's error (it can carry a third party's text) nor a reported reason (model text)
    // goes into the thread, which hands its body to the owner's next turn in the assistant's voice:
    // the body names the failed steps in lynox's own words, and the errors stay in the run's record,
    // readable through diagnose_workflow_run (U-192, U-201).
    const notices = this.#notices();
    // A step id stored before ids had a shape (`step-id.ts`) is not shown: this body reads as the
    // assistant's own words. It is named by its position in the stored workflow, as the model sees it
    // (`#2`); the run and workflow ids below still lead to it (diagnose_workflow_run). The position is
    // read from the workflow as stored now: an edit between the run and this thread can shift it, and
    // an id no longer there is named without one. A lookup that fails costs the position, never the
    // thread: the owner hears of the failure either way.
    let order: string[] | undefined;
    try {
      order = task.pipeline_id ? storedStepOrder(this.engine.getRunHistory()?.getPlannedPipeline(task.pipeline_id)) : undefined;
    } catch {
      order = undefined;
    }
    const positionOf = (id: string): number | undefined => { const at = order?.indexOf(id) ?? -1; return at === -1 ? undefined : at + 1; };
    // The run + workflow ids ride in the seeded body so the agent, when the user
    // replies, can diagnose the run (diagnose_workflow_run), edit the workflow
    // (update_workflow_steps) and re-run it (run_workflow) — Slice C2's fix flow.
    const ref = notices.workflowRef(result.runId, task.pipeline_id ?? undefined);
    // A plan someone the owner let in set up or changed: its title and errors stay out of the
    // thread, where they would read as lynox's own words (PRD B6). The ids stay for the diagnosis.
    // The plan is the trigger and, for `run_workflow`, its workflow: an owner's schedule of a
    // workflow a mandate wrote runs that mandate's steps, read at dispatch (`planOf`).
    const { othersTrigger, othersPlan } = this.#othersPlan(task);
    // A test run by hand escalates nothing: the escalation wakes the owner's devices past
    // `#notify`, bumps the owner's chat and records a delivery (hand-run-door.ts, `inAnyTestRun`).
    // The run's own record holds the failure, for the starter to read.
    if (inAnyTestRun()) return;
    const endedAs = readRefused !== null || overwriteHeld !== null ? 'failed' : result.status;
    const chatAsks = readRefused === null ? false : this.#chatStartAsksOwner(runHistory, planned.id);
    // The release of a saved connection is named only in the owner's own run, of a workflow and a
    // trigger no other person made or changed: a release also lets another person's runs read
    // without asking. Whom the run was for is read as `#runAs` reads it. And only where every refused page
    // is a saved connection the owner can release (`readsReleasable`): a web page has no such way out.
    const ranFor = this.#runSlotOf(task.id);
    const release = chatAsks && !othersPlan && isOwnerPrincipal(ranFor?.planOf ?? ranFor?.starter ?? OWNER_PRINCIPAL)
      ? readsReleasable(result.originRefusals) ?? undefined : undefined;
    // The schedule as it is now: the owner can have paused it while the run went on.
    const refused = readRefused === null ? undefined
      : { only: result.readsRefusedOnly === true, scheduled: Boolean(task.schedule_cron) && this.#freshRecord(task).enabled !== 0, chatAsks, ...(release !== undefined ? { release } : {}) };
    // A held overwrite where no page was refused (`overwriteHeld`), with whether it is all the run failed on.
    // And whether a spending limit also stopped it: the thread says so after the held overwrite.
    const held = overwriteHeld !== null ? { only: heldOnly, ...(result.limitStop !== undefined ? { limitStopped: true as const } : {}) } : undefined;
    this.#escalateEnd(task.id, () => ({
      key: task.id,
      title: othersPlan ? notices.helperPlanFailedTitle(othersTrigger ? shownMandate(task) : undefined) : `✗ ${task.title}`,
      opener: notices.reportOpener,
      body: othersPlan
        ? `${notices.helperWorkflowIncomplete(endedAs)}\n\n${refused !== undefined ? `${notices.workflowReadRefused(refused)}\n\n` : held !== undefined ? `${notices.workflowOverwriteHeld}\n\n${held.limitStopped === true ? `${notices.workflowOverwriteHeldLimitStopped}\n\n` : ''}` : ''}${refused?.only === true ? notices.workflowReadRefusedReply(ref) : notices.workflowReply(ref)}`
        : failedRunBody(notices, { title: task.title, status: endedAs, run: result, grantLines, ref, positionOf, refused, held }),
      // A device shows the first 200 characters: the reason, without the frame the title already gives.
      ...(refused !== undefined ? { pushBody: notices.workflowReadRefusedPush(refused) } : held !== undefined ? { pushBody: notices.workflowOverwriteHeld } : {}),
      data: { taskId: task.id, ...(result.runId ? { runId: result.runId } : {}) },
      onReported: this.#recordEscalation(task.id),
    }));
    // The escalation goes to the owner's devices only (`escalateToUser`): its report carries the
    // run's errors, free text no one else reads. The person the run is for (its planner, or who
    // started it) hears it here where they may read the plan: under its title, with no errors and
    // no follow-ups. Every other person with access hears nothing of a run that is not theirs.
    const slot = this.#runSlotOf(task.id);
    const failedForWho = slot?.planOf ?? slot?.starter;
    const failedFor = failedForWho === undefined ? null : questionMandate(failedForWho);
    if (failedForWho !== undefined && failedFor !== null && this.notificationRouter.hasChannels() && !this.#planHiddenFrom(task, failedForWho)) {
      void this.#notify({
        title: `\u2717 ${task.title}`,
        body: notices.workflowIncomplete(task.title, endedAs),
        taskId: task.id,
        priority: 'high',
        ...failedFor,
      }).catch(() => { /* best effort, as every push */ });
    }
  }

  /** Whether the workflow, started in the owner's chat, runs for the owner, whom a run can ask: one
   *  another person made or changed runs for that person (`callerWorkflowRunAs`). Unreadable = no. */
  #chatStartAsksOwner(history: Pick<import('./run-history.js').RunHistory, 'getWorkflowAuthorship'>, workflowId: string): boolean {
    try {
      const authorship = history.getWorkflowAuthorship(workflowId);
      return authorship !== undefined && isOwnerPrincipal(workflowRunsAs(authorship));
    } catch {
      return false;
    }
  }

  /**
   * Whether a run's plan is someone else's than the owner's: its trigger set up or changed by
   * someone the owner let in (`othersTrigger`), or its workflow, read at dispatch (`planOf`).
   * Both the failure path and the question channel leave such a plan's title out (PRD B6).
   */
  #othersPlan(task: TriggerRecord): { othersTrigger: boolean; othersPlan: boolean } {
    const othersTrigger = setUpByOther(task);
    // (A mandate's test run by hand has no `planOf`, but covers only its own proposal: `othersTrigger`.)
    const planOf = this.#runSlotOf(task.id)?.planOf;
    return { othersTrigger, othersPlan: othersTrigger || (planOf !== undefined && !isOwnerPrincipal(planOf)) };
  }

  /**
   * The question channel of a scheduled workflow run that may ask its owner (PRD 3b-2 §4.1): the
   * run's steps reach the owner through it, with the run's id as the address. What differs from
   * the task path (`executeStandard`) is the teardown: nothing is parked, and the wait listens to
   * the owner's stop and the step's signal, and to the controller only to end at teardown.
   *
   * ⚠ A step's children and nested workflows do not get the channel: a spawned agent and a
   * nested `run_workflow` pass on `promptUser` only, which a scheduled step does not have.
   */
  #workflowQuestions(
    task: TriggerRecord, runAs: RequestPrincipal, active: ActiveTask | undefined,
    ownerStop: AbortSignal, scope: AbortScope,
  ): { runId: string; channel: WorkflowQuestions } {
    const runId = randomUUID();
    const teardown = active?.controller.signal ?? new AbortController().signal;
    const notices = this.#notices();
    // A plan someone the owner let in set up or changed: its title stays out of the thread, the
    // push and the line above the question, where it would be called the owner's (PRD B6).
    const { othersTrigger, othersPlan } = this.#othersPlan(task);
    // The thread and the question's push are the run's person's: they read the plan by the name it
    // has for them (`#planNameFor`), the owner's push keeps the title.
    const hidden = this.#planHiddenFrom(task, runAs);
    const name = this.#planNameFor(task, runAs);
    const channel = new WorkflowQuestions({
      runId,
      scheduleId: task.id,
      title: othersPlan ? notices.helperQuestionTitle(othersTrigger ? shownMandate(task) : undefined) : name,
      ...(!othersPlan && hidden ? { ownerTitle: task.title } : {}),
      opener: notices.questionOpener,
      titleLine: othersPlan ? notices.helperQuestionFrom : hidden ? notices.questionFromUnshared : notices.questionFrom(name),
      principal: runAs,
      handRun: active?.handRun === true,
      promptStore: () => this.engine.getPromptStore(),
      threadStore: () => this.engine.getThreadStore(),
      // The vault's mask only, as on the task path: the generic pattern fallback mangles text a
      // human has to read and answer.
      maskOffBox: (text) => this.engine.getSecretStore()?.maskAll(text) ?? maskEngineEnvSecrets(text),
      notify: (msg) => this.#notify(msg, NOT_RUN_END),
      // Through the engine, as an escalation's is, so the hooks hear of a question that reached nobody.
      recordDelivery: () => this.engine.escalationReporter(this.#recordEscalation(task.id, { threadId: runId, kind: 'question' }), 'question'),
      ownerStop,
      teardown,
      tearingDown: () => active?.tearingDown === true,
      abortScope: scope,
      onPending: (promptId) => { if (active) active.pendingPromptId = promptId; },
    });
    return { runId, channel };
  }

  /**
   * Writes whether an escalation of this trigger reached anyone onto the trigger, so the case
   * reads "gemeldet / nicht gemeldet" instead of leaving "escalated" and "escalated to nobody"
   * looking the same. Called while the escalation's options are built, so the start
   * (`unconfirmed`) is on the trigger before the wakeup leaves; the answer is written against
   * that start and cannot overwrite a newer escalation.
   */
  #recordEscalation(triggerId: string, chat?: DeliveryDetail['chat']): (delivery: DeliverySummary, detail?: DeliveryDetail) => void {
    const startedAt = this.#nextEscalationStart();
    // A record that cannot be written must not stop the escalation it describes: the owner
    // still gets the thread and the wakeup.
    const start = (retry: boolean): boolean => {
      try {
        return this.engine.getTaskManager()?.startEscalation(triggerId, startedAt, retry, chat) ?? false;
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] recording an escalation start failed: ${processErrorText(err)}\n`);
        return false;
      }
    };
    const started = start(false);
    return (delivery, detail) => {
      // A start that did not land is tried once more, so the answer has a start to match;
      // otherwise the case would keep the previous escalation's outcome as if it were this one.
      // The retry lands only if no later escalation has started meanwhile.
      if (!started && !start(true)) return;
      this.engine.getTaskManager()?.recordEscalationOutcome(triggerId, delivery, startedAt, detail);
    };
  }

  /** The previous escalation start of this loop. */
  #lastEscalationStart = 0;

  /**
   * A start time no earlier escalation of this loop has used. The answer is matched to its
   * escalation by this value, so two starts in one millisecond would let the older answer
   * land on the newer escalation.
   */
  #nextEscalationStart(): string {
    const ms = Math.max(Date.now(), this.#lastEscalationStart + 1);
    this.#lastEscalationStart = ms;
    return new Date(ms).toISOString();
  }

  /**
   * Whether an erasure recorded the plan `id` (`erased-plans.ts`), read now. `unreadable` when the
   * read throws: the plan may be one, so the caller does not run it. No engine.db, no record: an
   * erasure writes there and nowhere else.
   */
  #erasedNow(id: string): boolean | 'unreadable' {
    try {
      // Inside the try with the read: a failure to reach engine.db is as unknown as a failed
      // read, and thrown out of here it would reach the frame's catch, whose push names the plan.
      const engineDb = this.engine.getEngineDb();
      if (engineDb === null || engineDb === undefined) return false;
      const erased = planIsErased(engineDb.getDb(), id);
      this.#unreadSaid.delete(id);
      return erased;
    } catch (err: unknown) {
      // Said once per plan and cause until a read goes through: the tick and the drain ask again
      // each pass. Another cause for the same plan is said again.
      const why = processErrorText(err);
      if (this.#unreadSaid.get(id) !== why) {
        this.#unreadSaid.set(id, why);
        process.stderr.write(`[lynox:worker] could not read whether plan ${id} is being deleted, so it does not run until that can be read: ${why}\n`);
      }
      return 'unreadable';
    }
  }

  /** What {@link WorkerLoop.#erasedNow} last said it could not read for, by plan, until that plan's read goes through. */
  readonly #unreadSaid = new Map<string, string>();

  /**
   * Record the refusal of a plan an erasure recorded, or might have (`#erasedNow`), and push
   * nothing: every push names the plan by its title, and the title is what the erasure deletes.
   * Recorded as a stop, so a one-shot does not come due again and a schedule waits for its next
   * time, not the next tick; the erasure deletes the row soon after. A record that could not be
   * read is a failure instead: a schedule runs again at its next time and a one-shot with retries
   * left at its retry, while a one-shot without retries and a webhook run's event end there. The
   * tick, the drain and a start by hand read first and leave such a plan due or unstarted, so this
   * end needs the read to fail here after it read there. Not telling the owner of those is the
   * price of not naming a plan that may be one the erasure deletes. Lynox's own sentence either
   * way; a webhook run's event takes it as its failed reason, and the drain does not tell it
   * (`UNTOLD_ERASED`). Started by someone other than the owner,
   * recorded in the hand-run scope, as `#refuseBeforeDispatch` does, so the schedule stays as it
   * was. A record that throws stays here too: out of here it would reach the frame's catch, whose
   * push names the plan.
   */
  async #refuseErased(task: TriggerRecord, entry: ActiveTask, erased: true | 'unreadable'): Promise<void> {
    const record = (): void => {
      try {
        if (erased === true) this.#recordRun(this.engine.getTaskManager(), task.id, ERASED_PLAN_RESULT, 'stopped');
        else this.#recordRun(this.engine.getTaskManager(), task.id, ERASED_PLANS_UNREADABLE_RESULT, 'failed');
      } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] could not record the refused start of plan ${task.id}: ${processErrorText(err)}\n`);
      }
    };
    if (!startedByOther(entry)) {
      record();
      return;
    }
    await runAsHandRun(task.id, async () => { record(); });
  }

  /**
   * A failed run that never started, refused before its dispatch. On a start by hand by someone
   * other than the owner it is recorded in the hand-run scope (hand-run-door.ts), which leaves the
   * schedule as it was: pressing "Run now" must not cost a one-shot its next run, the reason
   * `#runTriggerNow` refuses a plan awaiting the owner's stamp before anything is recorded. The
   * schedule's own start and the owner's are recorded as before.
   */
  async #refuseBeforeDispatch(task: TriggerRecord, entry: ActiveTask, resultSummary: string): Promise<void> {
    if (!startedByOther(entry)) {
      this.recordAndNotify(task, resultSummary, false);
      return;
    }
    await runAsHandRun(task.id, async () => { this.recordAndNotify(task, resultSummary, false); });
  }

  /**
   * Record a run's end and tell the owner. `true` and `false` are success and failure; the
   * two words are ends that are neither, and each needs its own recorded status and its own
   * notification, or the owner learns to read past `failed` and misses the real one:
   *   · `'halted'` — the run stopped where its approval told it to and waits for the owner
   *     (a bulk run at its approved maximum). Not a failure: no ✗, normal priority.
   *   · `'interrupted'` — the engine lost the run mid-way and did not start it again. It did
   *     not finish, so it stays high priority, but it is not a tool's or provider's failure.
   */
  /**
   * A bulk run that failed and is left halted (a reason in its ledger, not ended) stays recorded
   * and marked as failed (✗, high priority: told apart from a planned halt); its push title says
   * it halted, which its body no longer says (U-324). Read from the ledger, not from how the
   * pass returned: a pass that found its run dropped or moved on has not halted it.
   */
  private recordAndNotify(task: TriggerRecord, resultSummary: string, end: boolean | 'halted' | 'interrupted' | 'stopped', said?: string, opts?: { readonly haltReason?: string; readonly noRetry?: true; readonly resultNamed?: () => string; readonly refusedForGrants?: () => string | null; readonly toldOnLastAttempt?: true; readonly runId?: string | undefined; readonly refused?: RunRefusedLines | undefined; readonly booked?: RunBooked }): void {
    const look = RUN_END_LOOK[end === true ? 'success' : end === false ? 'failed' : end];
    // A bulk halt whose way on only the owner can take: the history, which a mandate reads too,
    // keeps the fact; the owner's push keeps the way; every mandate's push says the owner
    // resolves it (U-383).
    // The reason the end was said with (`opts.haltReason`) before the row's: a resume clears the row's
    // reason and a purge removes the row, while the text still carries the cause.
    const haltRow = this.#bulkRunRow(task);
    const lang = noticeLanguage(this.engine.config?.language);
    const haltReason = opts?.haltReason ?? haltRow?.haltReason ?? null;
    const byReader = haltRow !== null || opts?.haltReason !== undefined;
    const recordAs = !byReader ? null : bulkHaltForReaders(haltReason, resultSummary, lang);
    const taskManager = this.engine.getTaskManager();
    if (taskManager) {
      // A bulk run whose lease this loop lost (`displaced`, see `#recordRun`) is not this loop's to
      // end or to tell: nothing was booked here, and nothing is told from here either.
      // Refused steps only with the summary as given: a bulk halt's record for readers holds none.
      const refused = recordAs === null && opts?.refused !== undefined ? { refused: opts.refused } : {};
      // `booked`: the caller recorded the run already, inside a transaction of its own, and only
      // the telling is left for after it committed.
      const recorded = opts?.booked ?? this.#recordRun(taskManager, task.id, recordAs?.record ?? resultSummary, look.status, undefined, opts?.noRetry === true || opts?.runId !== undefined || refused.refused !== undefined ? { ...(opts?.noRetry === true ? { noRetry: true } : {}), ...(opts?.runId !== undefined ? { runId: opts.runId } : {}), ...refused } : undefined);
      if (recorded.displaced) {
        this.#logDisplaced(task);
        return;
      }
      // `toldOnLastAttempt`: told only when no retry comes, as a thrown failure is (the catch's
      // `willRetry`); a one-shot that is tried again tells its end once, after its last attempt.
      if (opts?.toldOnLastAttempt === true && recorded.retry) return;
    }

    // Told as it was recorded (`#recordRun` adds the same lines), and once: a schedule that
    // meets the same refusal at every run is recorded each time, not pushed each time.
    const notes = currentMemberNotes();
    // `said`: a stored sentence's version in the owner's language, pushed in its place; the
    // member-connection lines likewise (UX-065).
    const told = withMemberNotes(said ?? resultSummary, look.status, currentMemberNotesIn(noticeLanguage(this.engine.config?.language)));
    // A run that would have ended a success halts only for its lines: it finished, nothing waits.
    const finishedWithNote = end === true && told.status === 'halted';
    const toldLook = finishedWithNote ? RUN_END_LOOK.noted : RUN_END_LOOK[told.status];
    // A webhook run is told by the drain, once per event and only when it did not succeed: a
    // push per order would be noise, and its success is in the run history, where the
    // owner looks for it.
    if (this.#runSlotOf(task.id)?.event !== undefined) return;
    // Not again for a run that finished on the same lines as the run before: the refusal is all
    // that run has to say, and the owner was told it once. Any other end is told even then: a
    // real halt has a reason of its own, which the lines only come along with, so the same lines
    // do not make it the same halt; a failed or interrupted end did not finish.
    if (this.notificationRouter.hasChannels() && !(finishedWithNote && memberNotesRepeat(task, notes))) {
      const shownEnd: BulkPushEnd = finishedWithNote ? 'noted'
        : told.status === 'failed' && this.#bulkRunHalted(task) ? 'halted'
        : told.status === 'stopped' && this.#bulkRunDiscarded(task) ? 'discarded' : told.status;
      const title = `${toldLook.mark} ${this.#pushTitleOf(task, shownEnd)}`;
      // The people with access read the plan by the name #planNameForGrants gives it.
      // The end as `reader` reads it (every grant: undefined): the plan's name for them in the title,
      // and in the result, whose origin lines leave its name out (`resultNamed`). As the
      // trigger routes leave a plan's words out for such a reader (`withoutChatWords`).
      // `hidden` is passed where the caller read it already: one read decides the split and the name.
      const forReader = (reader: RequestPrincipal | undefined, hidden = this.#planHiddenFrom(task, reader)): { title: string; body: string } => {
        if (!hidden) return { title, body: told.result };
        const name = this.#planNameFor(task, reader);
        const body = said === undefined && opts?.resultNamed !== undefined
          ? withMemberNotes(opts.resultNamed(), look.status, currentMemberNotesIn(lang)).result
          : told.result;
        return { title: `${toldLook.mark} ${this.#pushTitleOf(task, shownEnd, name)}`, body };
      };
      const grantsHidden = this.#planHiddenFrom(task, undefined);
      const grants = forReader(undefined, grantsHidden);
      const grantsTitle = grants.title;
      const readers = !byReader ? null : bulkHaltForReaders(haltReason, told.result, lang);
      const withLines = notes.length > 0;
      const message = { title, body: told.result, taskId: task.id, priority: toldLook.priority };
      if (readers === null) {
        // Not split by reader: the owner reads the run's result; every grant reads how it ended in a
        // fixed sentence (#notifyMemberEnd), since the model words the result after what the run
        // read. With the owner's member-connection lines that sentence says so.
        // A grant reads why the run ended as its status tells it, as the trigger's readers do; a
        // real halt is no finish, so it reads neutrally here, where it is told apart.
        const memberEnd: MemberEnd = finishedWithNote ? 'finished' : told.status === 'halted' ? 'ended' : memberEndOfStatus(told.status);
        const n = WORKER_NOTICES[lang];
        // A send the run refused is part of how it ended: after the fixed sentence, in the lines the
        // grants read (`refusedForGrants`).
        const refused = opts?.refusedForGrants?.() ?? null;
        const ended = withLines ? n.memberEndForMandates(memberEnd) : n.runEndForMandates(memberEnd);
        void this.#notifyMemberEnd(message, withRefusedLines(ended, refused), grantsTitle);
        if (withLines) return;
      } else {
        // Only the owner can take the way a reader's sentence names: no other device reads it.
        void this.#notify({ ...message, audience: 'owner' });
      }
      // A test run by hand: the push above leaves nowhere (`#notify`), so its end goes to the
      // starter, as a run's end and failure do on the standard path.
      const tester = inAnyTestRun() ? this.activeTasks.get(task.id)?.starter : undefined;
      const forTester = tester === undefined ? null : questionMandate(tester);
      // The starter reads the plan by the name it has for them (`#planNameFor`).
      if (tester !== undefined && forTester !== null) {
        void this.#notify({ ...message, ...forReader(tester), ...forTester });
      }
      // Every live grant reads the same end in the mandates' sentence, not only the planning one:
      // a mandate gets the notices the owner gets, in the sentence that is true for it. It reads
      // the fact without the member-connection lines: they are the owner's, naming another
      // member's provider and profile and the owner's way to change it. The history keeps them apart
      // from the result, for the owner alone (`lastRunResultFor`). The sentence is where `told.result` starts, so this
      // finds a part only where `readers` found one too.
      const forMandate = !byReader ? null : bulkHaltForReaders(haltReason, said ?? resultSummary, lang);
      if (forMandate !== null) {
        void this.#notify({
          title: grantsTitle,
          body: forMandate.mandate,
          taskId: task.id,
          priority: toldLook.priority,
          audience: 'all_mandates',
        });
      }
    }
  }

  /**
   * Every push of the worker loop goes through here. Inside a test run by hand only a push
   * addressed to mandates leaves (`questionMandate` adds the starter's address beside the owner's):
   * one to the owner or to every device is dropped, and its report names no channel. A test runs on
   * text the owner never confirmed; under lynox's heading on the owner's lock screen, repeatable
   * by the test, it would read as lynox's own (hand-run-door.ts, `inAnyTestRun`).
   */
  #notify(msg: NotificationMessage, kind?: typeof NOT_RUN_END | OwnSentence): Promise<NotifyReport> {
    if (inAnyTestRun() && msg.audience !== 'mandates') return Promise.resolve([]);
    return this.#pushOut(msg, kind);
  }

  /**
   * The one place a push of this loop leaves. A push for a trigger whose run a store erasure
   * overlapped (`#erasedDuring`) does not leave, read right before each push, so a second push
   * after the first one's delivery reads it again: its title and text can be the run's own words,
   * which can name the shop the erasure clears, and the run's end is booked as STORE_ERASED_RESULT
   * (`TaskManager.recordTaskRun`). Held back by default. Two marks let a push leave:
   * {@link NOT_RUN_END} (a reminder, a question asked while the run goes on) and
   * {@link OwnSentence} (a notice of lynox's own, which says the plan's name neutrally while an
   * erasure may still find the shop in it). A source guard pins that no other call reaches the
   * router and reads the mark of every call.
   */
  #pushOut(msg: NotificationMessage, kind?: typeof NOT_RUN_END | OwnSentence): Promise<NotifyReport> {
    // A push about a plan an erasure recorded, or might have (`#erasedNow`), is not sent, to
    // anyone, whatever its mark: it names the plan by its title or carries its words, which are
    // what the erasure deletes, and a notice that withholds the name still tells of a plan whose
    // words are being erased. Here and not at each push, since every push about a plan names it
    // by `taskId`. Its report names no channel, as a push dropped in a test run.
    if (msg.taskId !== undefined && this.#erasedNow(msg.taskId) !== false) return Promise.resolve([]);
    if (typeof kind === 'object') {
      const name = kind.ownSentence;
      if (name !== '' && msg.taskId !== undefined && this.#nameWithheld(msg.taskId)) {
        // Said again by the notice itself with the name withheld; nothing is replaced in it. The
        // message is the one handed in, so it keeps the audience its caller named.
        msg = { ...msg, ...kind.say({ title: this.#notices().planNameWithheld, withheld: true }) };
      }
    } else if (kind !== NOT_RUN_END && msg.taskId !== undefined && this.#erasedDuring(msg.taskId)) {
      return Promise.resolve([]);
    }
    return this.notificationRouter.notify(msg);
  }

  /**
   * The one place a run's end opens or bumps a chat (`Engine.escalateToUser`), held back as
   * {@link #pushOut} holds a push. A question a run asks while it is under way is not a run's end
   * and opens its chat on its own path. A source guard pins that no other call escalates.
   * None for a plan an erasure recorded, or might have (`#erasedNow`), as `#pushOut` sends no push
   * about it: the report carries the plan's title and words, and the thread would keep them past
   * the erasure. The report is built only once it is sent (`opts`): building it records on the
   * plan that an escalation started (`#recordEscalation`), which one that is not sent must not
   * overwrite.
   */
  #escalateEnd(key: string, opts: () => Parameters<Engine['escalateToUser']>[0]): void {
    if (this.#erasedNow(key) !== false) return;
    if (this.#erasedDuring(key)) return;
    this.engine.escalateToUser(opts());
  }

  /**
   * A plan as the worker names it in the container log: by its id alone when an erasure recorded
   * it, or might have (`#erasedNow`), as its title is what the erasure deletes; else as
   * `scheduleInLog` names it. An instance that held a store connection names it by id already,
   * but not after a restart that came after the connection was removed and before its erasure ended.
   */
  #planInLog(title: string, id: string): string {
    return this.#erasedNow(id) === false ? scheduleInLog(title, id) : id;
  }

  /**
   * A bulk loop that no longer holds its run lease stops here, in one log line. `failedWith`: the
   * error the loop ended on, reduced (`errorText`): its class and HTTP status, or the fixed text
   * lynox wrote for it, never what it carries. Its record was refused, so this line is the one
   * local trace of it besides the error tracker.
   */
  #logDisplaced(task: TriggerRecord, failedWith?: unknown): void {
    process.stderr.write(`[lynox:worker] ${this.#planInLog(task.title, task.id)} no longer holds its run lease; this loop stopped writing the run${failedWith === undefined ? '' : ` (ended on ${errorText(failedWith, true)})`}\n`);
  }

  /**
   * An event's outcome, written in one transaction with the check {@link #pushOut} reads: a failed
   * run's reason is its own text, which can name the shop the erasure cleared from the event, so a
   * run a store erasure overlapped writes STORE_ERASED_RESULT in its place. lynox's own sentences
   * stay ({@link LYNOX_END_SENTENCES}): the drain tells, or keeps quiet about, an event by them.
   */
  #settleEvent(taskId: string, event: SlotEvent, entry: ActiveTask): void {
    const settle = (overlapped: boolean): void => {
      const outcome = entry.event?.outcome;
      if (overlapped && outcome?.state === 'failed' && !LYNOX_END_SENTENCES.has(outcome.reason) && eventLimitStoppedStep(outcome.reason) === undefined) entry.event!.outcome = { ...outcome, reason: STORE_ERASED_RESULT };
      event.settle(entry);
    };
    const history = this.engine.getRunHistory?.();
    if (history?.underRunErasureFence === undefined) settle(false);
    else history.underRunErasureFence(taskId, settle);
  }

  /**
   * A run's end, told by reader. Only the owner's devices read `message` as it is: the model words
   * the result after what the run read, and the owner's member-connection lines name another
   * member's provider, profile and login and the owner's way to change it. Every live grant reads
   * the same end in its own sentence (`forMandates`), a fixed one, not the run's result: the result
   * without the lines can still carry them. A mandate gets the notices the owner gets, in the
   * sentence that is true for it. A push without an audience would reach every live grant's devices
   * with the result.
   */
  async #notifyMemberEnd(message: Omit<NotificationMessage, 'audience' | 'mandateId'>, forMandates: string, grantsTitle: string): Promise<void> {
    const owner = this.#notify({ ...message, audience: 'owner' });
    // Only what names the end: no deep link into the run's thread and no follow-ups, which would
    // lead a mandate back to the reply this sentence stands in for.
    void this.#notify({
      title: grantsTitle,
      body: forMandates,
      taskId: message.taskId,
      priority: message.priority,
      audience: 'all_mandates',
    });
    await owner;
  }

  /**
   * The run a bulk trigger leads to, as its ledger row holds it: null for any other trigger, a
   * run that is gone, or a read that fails, which costs a push its words, never the push.
   */
  #bulkRunRow(task: TriggerRecord): { phase: string; haltReason: string | null } | null {
    const row = this.#readBulkRunRow(task);
    return row === 'unreadable' ? null : row;
  }

  /** {@link #bulkRunRow}, with a read that failed told apart from a run that is gone. */
  #readBulkRunRow(task: TriggerRecord): { phase: string; haltReason: string | null } | null | 'unreadable' {
    if (task.bulk_run_id === undefined || !task.effect.startsWith('bulk_')) return null;
    try {
      const ledger = this.engine.getBulkLedger() ?? this.engine.getBulkLedgerSwitchedOff?.() ?? null;
      // A plain row read: `getStatus` frees dead reads as it reads, and a push must not write.
      const st = ledger?.getRunForApply(task.bulk_run_id);
      if (st === null || st === undefined) return null;
      return { phase: st.phase, haltReason: typeof st.haltReason === 'string' ? st.haltReason : null };
    } catch {
      return 'unreadable';
    }
  }

  /** Whether a bulk run's trigger leads to a run its ledger holds halted and not ended. */
  #bulkRunHalted(task: TriggerRecord): boolean {
    const row = this.#bulkRunRow(task);
    return row !== null && row.haltReason !== null && row.phase !== 'aborted' && row.phase !== 'done' && row.phase !== 'undone';
  }

  /** Whether a bulk run's trigger leads to a run the owner discarded before approving it. */
  #bulkRunDiscarded(task: TriggerRecord): boolean {
    const row = this.#bulkRunRow(task);
    return row !== null && row.phase === 'aborted' && isDiscardReason(row.haltReason);
  }

  /**
   * A preview or judge pass that found its run no longer its own to read. The pass knows only
   * that; the ledger knows why, and the record and the push say it (U-324). A run ended before
   * its approval (discarded by the owner, superseded, or planned under an access that ended) is
   * told as stopped with its own sentence. A run another pass left halted in this stage is told
   * as that halt, but for the owner's stop: a loop another engine process ran this run in wrote it,
   * and it ends stopped and unpushed here as well. A run that is gone or moved past this stage is
   * recorded and not pushed: the pass that took it on reports for itself. lynox wrote nothing in any of them. A ledger that cannot
   * be read, or a run still planned and unhalted, says nothing of the kind: it is told as before.
   */
  #endGonePass(task: TriggerRecord, summary: string, phase: 'preview' | 'judge', stoppedByOwner: string, teamOff: string, haltReason?: string): void {
    const row = this.#readBulkRunRow(task);
    const told = haltReason === undefined ? undefined : { haltReason };
    if (row === 'unreadable' || (row !== null && row.phase === 'planned' && row.haltReason === null)) {
      this.recordAndNotify(task, summary, false, undefined, told);
      return;
    }
    // Halted because the lynox team turned bulk runs off, by a loop another engine process ran this
    // run in. That loop told the owner only if it still held the run lease when it booked the halt;
    // a loop that had lost it told nobody, and then the owner hears nothing of this run from here
    // either, on purpose: ended stopped and not pushed, so no turning off is pushed twice and a
    // mandate hears of it not at all.
    if (row !== null && row.phase === 'planned' && row.haltReason === teamOff) {
      const taskManager = this.engine.getTaskManager();
      const said = phase === 'preview' ? 'Bulk preview stopped: bulk runs turned off by the lynox team.' : 'Bulk judge stopped: bulk runs turned off by the lynox team.';
      if (taskManager && this.#recordRun(taskManager, task.id, said, 'stopped').displaced) this.#logDisplaced(task);
      return;
    }
    // The owner's stop, written by a loop another engine process ran this run in before this one
    // took it over: ended stopped and not pushed, as the owner's stop ends in one process. That loop
    // knew more than the halt says (an access that ended is told as such there, and a paused plan
    // keeps its schedule); this one tells the stop as the owner's.
    if (row !== null && row.phase === 'planned' && row.haltReason === stoppedByOwner) {
      const taskManager = this.engine.getTaskManager();
      const said = phase === 'preview' ? 'Bulk preview stopped on your instruction.' : 'Bulk judge stopped on your instruction.';
      if (taskManager && this.#recordRun(taskManager, task.id, said, 'stopped').displaced) this.#logDisplaced(task);
      return;
    }
    if (row !== null && row.haltReason !== null && (row.phase === 'aborted' || row.phase === 'planned')) {
      const sentence = this.#bulkNotices().halted(phase, row.haltReason);
      this.recordAndNotify(task, sentence, row.phase === 'aborted' ? 'stopped' : false, undefined, { haltReason: row.haltReason });
      return;
    }
    const taskManager = this.engine.getTaskManager();
    // The pass's own halt, told as every recorded halt is: an owner-only cause by its fixed sentence.
    const recorded = bulkHaltForReaders(haltReason ?? null, summary, noticeLanguage(this.engine.config?.language))?.record ?? summary;
    if (taskManager && this.#recordRun(taskManager, task.id, recorded, 'failed').displaced) this.#logDisplaced(task);
  }

  /**
   * The words after a push's end mark. A bulk run's trigger is titled with its run id, for the
   * model that lists it; its push names the stage, how it ended and the host instead (U-324),
   * in the owner's language. Every other trigger's push carries its title as it is.
   */
  #pushTitleOf(task: TriggerRecord, end: BulkPushEnd, name: string = task.title): string {
    const effect = task.effect;
    if (effect !== 'bulk_preview' && effect !== 'bulk_judge' && effect !== 'bulk_apply' && effect !== 'bulk_undo') {
      return end === 'noted' ? WORKER_NOTICES[noticeLanguage(this.engine.config?.language)].titleWithNote(name) : name;
    }
    // The host is a read of the ledger: a read that fails costs the title its host, never the push.
    let system: string | undefined;
    try {
      const ledger = this.engine.getBulkLedger() ?? this.engine.getBulkLedgerSwitchedOff?.() ?? null;
      system = task.bulk_run_id === undefined ? undefined : ledger?.getRunForApply(task.bulk_run_id)?.targetSystem;
    } catch {
      system = undefined;
    }
    return bulkPushTitle(effect, end, system ?? null, noticeLanguage(this.engine.config?.language));
  }

  /**
   * Execute a watch task: fetch URL, hash content, compare with previous.
   * Only notifies (and runs agent analysis) when content has changed.
   * Uses Node.js crypto.createHash('sha256') for fast comparison.
   */
  private async executeWatch(task: TriggerRecord, capUSD: number | null = null, starter?: RequestPrincipal): Promise<void> {
    const runAs = this.#runAs(task.id, starter);
    // Captured BEFORE the fetch below, which this method awaits for up to 30 seconds.
    // A `stop()` during that window clears the map, so the lookup that used to sit at
    // the attach site returned `undefined`, the analysis session was attached to
    // nothing, and the run became unstoppable exactly after a shutdown had asked it to
    // stop. The entry object outlives its map entry — the rule `attachSession`
    // documents, which this one site did not follow.
    //
    // ⛔ AND NO TEST CAN SEE THIS LINE, measured rather than assumed: replacing it with
    // a fresh lookup at the attach site below SURVIVES the whole suite. The reason is
    // structural, so do not go looking for the test that is missing — the only reader of
    // the entry is `stopTask`, which resolves it THROUGH the map, so the two versions
    // differ exactly when the map has been cleared, and then neither is reachable. It is
    // kept because it follows the rule this file states and cannot be worse; what it
    // buys is a second reader being safe, not a defect closed today. The `attachSession`
    // CALL below is covered (deleting it fails the watch test).
    const stopEntry = this.activeTasks.get(task.id);
    let config: { url?: string; interval_minutes?: number; selector?: string; last_hash?: string; last_summary?: string };
    try {
      config = task.watch_config ? JSON.parse(task.watch_config) as typeof config : {};
    } catch {
      config = {};
    }

    if (!config.url) {
      const taskManager = this.engine.getTaskManager();
      if (taskManager) {
        this.#recordRun(taskManager, task.id, WATCH_URL_MISSING_RESULT, 'failed');
      }
      return;
    }

    // A watch only reads its page. An address a server may run as a write is not requested,
    // and not recorded as a read either: a watch made before this check could carry one.
    if (readAddressWrites(config.url)) {
      const taskManager = this.engine.getTaskManager();
      if (taskManager) this.#recordRun(taskManager, task.id, `The watched page was not read: its address ${WATCH_OVERRIDE_REFUSAL} Set the watch up again in the chat with the address of the page without the override or the mutation.`, 'failed');
      return;
    }

    // The instance's network_policy decides whether the page may be read at all, at every poll:
    // the policy may have changed since the watch was created.
    const refusedBy = watchPolicyRefusal(config.url, this.engine.getToolContext());
    if (refusedBy !== null) {
      const taskManager = this.engine.getTaskManager();
      if (taskManager) {
        this.#recordRun(taskManager, task.id, refusedBy.privateAddress === true
          // The address may carry a key; the run's catch masks a thrown failure, this one is recorded here.
          ? maskSecretPatterns(this.#notices().watchFetchFailed(config.url, { kind: 'blocked' }), { includeGeneric: true })
          : this.#notices().watchPolicyRefused(refusedBy.reason, refusedBy.alsoHttps === true), 'failed',
          undefined, refusedBy.privateAddress === true ? { cause: { kind: 'watch_fetch', cause: { kind: 'blocked' } } } : undefined);
      }
      return;
    }

    // A page a delegated session watches is read on its behalf: by hand, it started the run;
    // on schedule, it chose the page, and the owner's stamp let it run. Either way the read is
    // a row of its own first, and is not sent without one (PRD customer-granted-operator-access
    // §3.9). The owner's own watch is not recorded.
    const reader = watchReader(task, runAs);
    if (reader !== null) {
      try {
        outwardReadRecorder({ principal: reader, toolContext: { auditLog: this.engine.getAuditLog() } }, 'watch:read')?.(httpTarget('GET', config.url));
      } catch (err) {
        if (!(err instanceof OutwardReadUnrecorded)) throw err;
        const taskManager = this.engine.getTaskManager();
        if (taskManager) this.#recordRun(taskManager, task.id, WATCH_READ_UNRECORDED_RESULT, 'failed');
        return;
      }
    }

    // Direct HTTP fetch — no LLM needed, saves ~$0.001 per check.
    // fetchPinned resolves DNS once, rejects private/internal IPs, and pins the
    // socket to that IP (closing the rebind window) + never follows redirects,
    // so it subsumes the protocol/host/IP SSRF checks we used to hand-roll here.
    let fetchResult: string;
    const deadline = AbortSignal.timeout(WATCH_FETCH_TIMEOUT_MS);
    try {
      const res = await fetchPinned(config.url, {
        signal: deadline,
        headers: { 'User-Agent': 'lynox-watch/1.0' },
      });
      if (!res.ok) {
        throw new WatchHttpStatusError(res.status, res.statusText);
      }
      fetchResult = await readBodyCapped(res, WATCH_MAX_BODY_BYTES);
    } catch (err: unknown) {
      // The owner reads lynox's own sentence for the cause, in the instance's language; the raw
      // error goes with it as the cause, to the error report, and is not shown.
      const cause = watchFetchCause(err, { timeoutSeconds: WATCH_FETCH_TIMEOUT_MS / 1000, maxBytes: WATCH_MAX_BODY_BYTES, timedOut: deadline.aborted });
      throw new WatchFetchFailure(this.#notices().watchFetchFailed(config.url, cause), cause, { cause: err });
    }

    // Reduce to a stable visible-content signal before hashing. Hashing the raw
    // HTML fired the analysis LLM on every nonce/CSP-token/build-id/timestamp
    // churn even when no visible content changed (a daily watch cost ~$0.25/run
    // for nothing). A watch created before this lands re-baselines once (its
    // old last_hash was over raw HTML) — no migration needed.
    const currentSignal = extractWatchSignal(fetchResult, config.selector);
    // An empty signal (error/blank page) would otherwise collapse distinct
    // responses to the same hash — key it by raw length so a 404 and a 500
    // don't read as "no change" from each other.
    const hashInput = currentSignal.length > 0 ? currentSignal : `\u0000empty:${fetchResult.length}`;
    const currentHash = createHash('sha256').update(hashInput).digest('hex');
    const previousHash = config.last_hash;

    if (previousHash && currentHash === previousHash) {
      // No change — record run silently, don't notify
      const taskManager = this.engine.getTaskManager();
      if (taskManager) {
        this.#recordRun(taskManager, task.id, 'No changes detected', 'success');
      }
      return;
    }

    // Content changed (or first run) — run analysis via agent
    const watchTier = admittedTriggerTier(task.model_tier);
    const analysisSession = this.engine.createSession({
      autonomy: 'autonomous',
      // A run without tools, but built for whom it runs all the same: the lock must not
      // depend on which turns happen to carry tools today.
      principal: runAs,
      // A watch is a single summarize-what-changed turn — a fast-tier job.
      // Without this it inherited the engine's default tier (often
      // 'balanced'/Sonnet), paying a premium model for change-detection. A
      // worker_profile (below) may still override the tier if the user set one. A tier
      // the user chose for this trigger replaces `fast`, and then nothing overrides it.
      model: watchTier ?? 'fast',
      systemPromptSuffix: WORKER_PROMPT_SUFFIX,
      // ⛔ The grant wins over the constant when the admission made one — same coupling
      // as in `executeStandard`, same consequence if it is unpicked. A watch's estimate
      // IS this constant, so `capUSD` is either it or a smaller slice of the headroom.
      //
      // ⚠ This path does NOT report a cap exit the way `executeStandard` does, and that
      // is correct rather than forgotten: `noTools` below suppresses every tool, so the
      // model cannot emit a tool_use block, so the agent's cap branch never sees pending
      // work and never reports `budget_cap` or `iteration_cap`. Measured at the agent,
      // not assumed. If this turn ever gains tools, the report has to come with them.
      costGuard: { maxBudgetUSD: capUSD ?? WATCH_ANALYSIS_MAX_USD },
    });
    // Same stop handle as the standard path. A watch analysis is short, but "short" is
    // not "uninterruptible".
    //
    // ⚠ And it arrives LATE: everything above — the config parse, the 30-second fetch,
    // the body read, the hash compare — runs with no session to abort, so a stop in
    // that window reaches nothing and `stopHandleOf` says so. An owner does not have to
    // know which effect a task is, but they are told when the answer is "not right
    // now", which is the half of that sentence this comment used to leave out.
    WorkerLoop.attachSession(stopEntry, analysisSession);
    // Only when there is a choice to apply: without one the analysis keeps the
    // `fast` session it was created with, and no rebuild happens.
    const watchModel = this.engine.workerRunModelOverride('watch', watchTier);
    if (Object.keys(watchModel).length > 0) {
      analysisSession._recreateAgent(watchModel);
    }

    const isFirstRun = !previousHash;
    // Pass the already-fetched, cleaned content inline and tell the agent NOT to
    // re-fetch. The old prompt truncated raw HTML mid-tag at ~8 KB (often inside
    // the <head>), so the agent re-fetched the full page via the http tool — a
    // second network fetch AND a second billed turn on every run.
    const WATCH_CONTENT_CHARS = 8000;
    const contentForPrompt = currentSignal.length > WATCH_CONTENT_CHARS
      ? currentSignal.slice(0, WATCH_CONTENT_CHARS) + ' […truncated]'
      : currentSignal;
    // The URL as stored, without the characters that render as nothing (`hidden-text.ts`): the
    // model's write tool refuses them, but a watch saved before, or through another path, carries them.
    // The summary of the last change, kept with the hash it belongs to. The run's result is
    // not it: a check that found nothing records "No changes detected" there, and a failed
    // fetch its error, and either would stand in for the summary at the next change. A watch
    // saved before the summary was kept has none yet and reads the result once more, and so
    // does a config whose summary is not text, so it cannot throw on every change.
    const previousSummary = typeof config.last_summary === 'string' ? config.last_summary : task.last_run_result;
    const analysisPrompt = isFirstRun
      ? `You are monitoring ${stripHidden(config.url)} for changes. This is the first check. Here is the current page content (already fetched and cleaned for you — do NOT re-fetch the URL):\n\n${contentForPrompt}\n\nSummarize what the page currently contains in 2-3 sentences. This will be the baseline for future comparisons.`
      : `You are monitoring ${stripHidden(config.url)} for changes. The content changed since the last check. Here is the current page content (already fetched and cleaned for you — do NOT re-fetch the URL):\n\n${contentForPrompt}\n\nPrevious summary was: ${previousSummary ? stripHidden(previousSummary.slice(0, WATCH_SUMMARY_CHARS)) : 'unknown'}\n\nSummarize what changed in 2-3 sentences.`;

    // noTools: this turn embeds up to 8 KB of the WATCHED PAGE — content the
    // user did not author and an attacker may control (a monitored forum, a
    // competitor page). A summarize turn needs no tools, so suppress the whole
    // registry: an injected "run bash …" then has nothing to call, rather than
    // relying on the consent gate (this session is autonomous + headless, where
    // a non-critical dangerous tool would AUTO-GRANT — see permission-guard
    // _detectDanger). Removing the capability beats gating it. Same mechanism the
    // compaction summarizer uses for the same "pure summarize" shape.
    this.#stopIfStarterEnded(stopEntry, starter, task.id);
    let analysis: string;
    try {
      analysis = await analysisSession.run(analysisPrompt, { noTools: true, triggerOrigin: 'watch', triggerId: task.id, principal: runAs });
    } finally {
      this.#noteAgentRun(task.id, analysisSession);
    }
    // A blocked analysis compared nothing: the baseline stays where it was, so the next check
    // that does run still sees the change and reports it. Moved forward here, the change was lost.
    if (WorkerLoop.#didNotRun(analysisSession)) {
      this.#runBlocked(task, analysisSession, analysis, runAs, isFirstRun);
      return;
    }
    const truncatedAnalysis = analysis.length > MAX_TASK_RESULT_CHARS
      ? analysis.slice(0, MAX_TASK_RESULT_CHARS) + '\u2026'
      : analysis;

    // Update config with new hash and record result
    config.last_hash = currentHash;
    config.last_summary = truncatedAnalysis.slice(0, WATCH_SUMMARY_CHARS);
    const taskManager = this.engine.getTaskManager();
    if (taskManager) {
      // A run a store erasure overlapped keeps no baseline and opens no chat: the analysis read
      // the page, which can be the shop's (`#erasedDuring`).
      this.#recordRun(taskManager, task.id, truncatedAnalysis, 'success');
      if (this.#erasedDuring(task.id)) return;
      // A test run of a proposal does not move the baseline: the first run after the
      // owner's stamp compares against what the proposal was set up with.
      // Written only over the settings this run read: changed since (a store erasure takes the
      // shop out of them), the run's baseline is not stored.
      if (!isHandRunOf(task.id)) taskManager.updateWatchConfig(task.id, config, task.watch_config ?? null);
    }

    // Slice B3 — escalation primitive (consumer #2): a watcher finding opens (or
    // bumps) an unread chat thread with the finding as context, instead of a
    // push into the void. The user opens it to see what changed + can act on it
    // in chat. Not on the first run (baseline only). escalateToUser fires its own
    // push-as-wakeup (pointing at the thread).
    // Nor a test run by hand (see the workflow failure's escalation): its finding stays in its record.
    // Read again right before the chat opens: an erasure marked since the booking clears the shop.
    if (!isFirstRun && !inAnyTestRun()) {
      // A watch someone the owner let in set up: the address and the analysis stay out (PRD B6).
      const othersWatch = setUpByOther(task);
      const notices = this.#notices();
      // Read before the report is built, where `config.url` is still known to be set.
      const url = config.url;
      this.#escalateEnd(task.id, () => ({
        key: task.id,
        title: othersWatch ? notices.helperWatchTitle(shownMandate(task)) : `\uD83D\uDD0D ${task.title}`,
        opener: notices.reportOpener,
        // The helper's case is lynox's own bubble to the owner, so in the owner's language.
        body: othersWatch ? notices.helperWatchChanged : watchChangedSeed(notices, url, truncatedAnalysis),
        pushBody: othersWatch ? notices.helperWatchChangedPush : notices.watchChanged(url, truncatedAnalysis),
        // The analysis is a model's summary of a page someone else controls: the owner's reply in
        // this thread has read outside content. The helper's body is lynox's fixed sentence.
        readOutside: !othersWatch,
        data: { taskId: task.id },
        onReported: this.#recordEscalation(task.id),
      }));
      // The escalation is the owner's alone (`escalateToUser`): the address and the analysis are
      // free text. The person with access the watch is for hears only that it found a change.
      const setter = othersWatch ? planMandate(planAuthorshipOf(task))?.principal : undefined;
      const forSetter = setter === undefined ? null : questionMandate(setter);
      if (forSetter !== null && this.notificationRouter.hasChannels()) {
        void this.#notify({
          title: notices.watchChangedForSetterTitle,
          body: notices.watchChangedForSetter,
          taskId: task.id,
          priority: 'normal',
          ...forSetter,
        }).catch(() => { /* best effort, as every push */ });
      }
    }
  }
}

/**
 * A run's planner as the trail names it. The run row keeps the planner's tag and grant only, not
 * the name the session was shown under, so the name comes from the grant's latest row that carries
 * one (`AuditLog.displayNameOf`), as on every other row of the same person. With no such row, or
 * when it cannot be read, the address stands alone, as before.
 */
function plannerAsShown(planner: RequestPrincipal, auditLog: import('./audit-log.js').AuditLog | null): RequestPrincipal {
  if (planner.kind !== 'mandate' || planner.display !== undefined || planner.mandateId === undefined || auditLog === null) return planner;
  let display: string | null = null;
  try { display = auditLog.displayNameOf(planner.mandateId); } catch { /* the address stands in */ }
  return display === null ? planner : { ...planner, display };
}

/**
 * The trail recorder of a bulk run's reads: for a run a delegated session planned, each GET
 * the engine sends for it is first a `read` row under that session's principal, with the run's
 * id (PRD customer-granted-operator-access §3.9). The owner started or approved the run, but
 * what is read was chosen by whoever planned it. `null` for the owner's own run. A GraphQL
 * read is a `POST` to one endpoint for every product, so its row also names the form and the
 * value bound into it (`detail`).
 *
 * No row names a token host, because a run renews no OAuth token: its attach builds an agent from
 * the stores alone, and `mayRenewOAuthUnattended` refuses it three times over — it has no
 * `sessionCounters`, no `toolContext` and no `getAvailableTools` (`attachStoredCredential`, `http.ts`). A run that may
 * renew needs a row for the exchange first (`bulk-preview.test.ts`, "a preview never renews").
 */
export function bulkReadRecorder(
  run: Pick<import('./bulk-ledger.js').BulkRunForPreview, 'id' | 'delegatedPlanner'>,
  auditLog: import('./audit-log.js').AuditLog | null,
  recorderOf: typeof import('./audit-log.js').outwardReadRecorder,
  targetOf: typeof import('./audit-log.js').httpTarget,
): ((url: string, detail?: string) => boolean) | null {
  if (run.delegatedPlanner === null) return null;
  const record = recorderOf({ principal: plannerAsShown(run.delegatedPlanner, auditLog), currentRunId: run.id, toolContext: { auditLog } }, 'bulk:read');
  // A planner that is the owner after all records nothing, and reads as before.
  if (record === null) return null;
  return (url, detail) => {
    try {
      record(detail === undefined ? targetOf('GET', url) : `${targetOf('POST', url)} ${detail}`);
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * The actor trail of one call of a bulk run a delegated session planned (PRD
 * customer-granted-operator-access §3.9): the run writes outside the instance as the owner's,
 * on the owner's approval, and the trail names the session that planned it, with the owner as
 * the one who approved it (only the owner can approve). One row before the call, one after with
 * how many targets were written; the rows name the host, never what is written. The run renews
 * no OAuth token (its credential attach has no agent, so `mayRenewOAuthUnattended` says no), so
 * no other host is in play. A run inside the instance (660b) writes the same pair, naming the
 * store (`files`, `data_store`) instead of a host: a call writes many targets, so the row names
 * none of them, and a table's name is content. `null` for the owner's own run only.
 */
export function bulkRunTrail(
  run: import('./bulk-ledger.js').BulkRunForApply,
  auditLog: import('./audit-log.js').AuditLog | null,
  tools: {
    namedTarget: typeof import('./audit-log.js').namedTarget;
    newCorrelationId: typeof import('./audit-log.js').newCorrelationId;
    externalHostOf: typeof import('./bulk-ledger.js').externalHostOf;
  },
): import('./bulk-apply.js').BulkRunTrail | null {
  const host = tools.externalHostOf(run.targetSystem);
  if (run.delegatedPlanner === null || isOwnerPrincipal(run.delegatedPlanner)) return null;
  const planner = plannerAsShown(run.delegatedPlanner, auditLog);
  // Not a writer the engine knows: no writer is built for it, so the run halts before this is
  // asked (`bulkWriterFor`); were it asked, the row is written all the same.
  const where: readonly [string, string] = host !== null ? ['host', host] : ['store', run.targetSystem === 'workspace' ? 'files' : run.targetSystem === 'data_store' ? 'data_store' : 'other'];
  const named: ReadonlyArray<readonly [string, string | number | undefined]> = [where, ['approved_by', 'owner']];
  const action = run.kind === 'undo' ? 'bulk:undo' : 'bulk:apply';
  const correlationId = tools.newCorrelationId();
  const write = (phase: import('./audit-log.js').AuditPhase, more: ReadonlyArray<readonly [string, string | number | undefined]>): void => {
    if (auditLog === null) throw new Error('no audit log');
    auditLog.record({ principal: planner, action, target: tools.namedTarget([...named, ...more]), phase, correlationId, runId: run.id });
  };
  return {
    begin: () => { write('attempt', []); },
    end: (outcome, written, failed, planned) => {
      try {
        // `planned`: the window halted where its approval told it to, with no failed write, so the
        // owner's view can tell "waits for you" from a halt with a reason.
        write(outcome === 'done' ? 'done' : outcome === 'pending' ? 'returned' : 'failed', [['outcome', outcome], ['written', written ?? 'unread'], ['failed', failed ?? 'unread'], ['planned', planned ? 'yes' : undefined]]);
      } catch { /* the row before stands alone, as a write's attempt row does */ }
    },
  };
}

/** The two rows of a run that acts for a mandate (`planOf`). */
export interface PlanRunTrail {
  /** The start row. Throws when it cannot be written, and the run does not start then. */
  begin: () => void;
  /** The end row, with the status the run was recorded as; undefined when none was. Never throws. */
  end: (status: RunEndStatus | undefined) => void;
  /** The key every row of the run carries (`plan_run`): the correlation id of these two rows. */
  readonly key: string;
}

/**
 * The trail of a run that acts for a mandate: one row before it starts and one when it ends,
 * both in that mandate's name, as the owner approved it. What the run does in between writes
 * rows of its own (a tool's act, an outward read). Exported for its test.
 */
export function planRunTrail(
  planOf: RequestPrincipal,
  auditLog: import('./audit-log.js').AuditLog | null,
  taskId: string,
  /** Who started the run by hand; undefined for a run the schedule fired. */
  byHand: RequestPrincipal | undefined,
): PlanRunTrail {
  const correlationId = newCorrelationId();
  const named: ReadonlyArray<readonly [string, string | number | undefined]> = [
    ['trigger', taskId], ['approved_by', 'owner'], ['started', byHand !== undefined ? 'hand' : 'schedule'],
    // Who started it by kind only (`owner`, `mandate`), never by address: the row's actor columns
    // name the person, and no address belongs in a target.
    ['by', byHand?.kind],
  ];
  const write = (phase: import('./audit-log.js').AuditPhase, more: ReadonlyArray<readonly [string, string | number | undefined]>): void => {
    if (auditLog === null) throw new Error('no audit log');
    auditLog.record({ principal: planOf, action: 'plan:run', target: namedTarget([...named, ...more]), phase, correlationId, planRun: correlationId });
  };
  return {
    key: correlationId,
    begin: () => { write('attempt', []); },
    end: (status) => {
      const phase = status === 'success' ? 'done' : status === 'failed' || status === 'timeout' || status === undefined ? 'failed' : 'returned';
      try {
        write(phase, [['outcome', status ?? 'unrecorded']]);
      } catch { /* the start row stands alone, as a write's attempt row does */ }
    },
  };
}

/**
 * Who a watch's read is recorded for, or null for the owner's own watch: the mandate the run
 * is for (its plan's, or the delegated session that started it by hand), else the mandate the
 * plan names (`planMandate`: its last mandate editor, else its mandate creator, neither if the
 * owner took them over). Not `edited_by`: the owner's stamp writes itself there
 * (`TriggerStore.setConfirmedAt`), and a watch a mandate set up runs on schedule only after
 * that stamp.
 */
export function watchReader(task: PlanAuthorshipRow, starter: RequestPrincipal | undefined): RequestPrincipal | null {
  if (starter !== undefined && !isOwnerPrincipal(starter)) return starter;
  // The plan's own mandate, as the gate reads it: a mark the owner took over is none.
  return planMandate(planAuthorshipOf(task))?.principal ?? null;
}
