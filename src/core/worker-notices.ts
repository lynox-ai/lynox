/**
 * The worker's own sentences, in each language a notice can take ({@link noticeLanguage}).
 *
 * Every sentence the worker pushes in its own words lives here, keyed by language, so one rule
 * picks the language and no call site carries a fixed string. A sentence that is still English
 * at a call site is listed in `worker-notices.test.ts`; that list only shrinks.
 *
 * What a sentence quotes — a task title, an error, a run's result, an id — is put in as it came.
 * The German wording is ux U-099, U-105 and Rest-P.
 *
 * What stays English: a sentence the worker STORES as an event's reason or a plan's result and
 * compares later (the constants below, `PLAN_ENDED_RESULT` and `ACCESS_ENDED_RESULT`). It is
 * translated only when it is said ({@link WorkerNotices.eventReason}), so a row stored in English
 * before, or by an instance in the other language, is said in the owner's language too.
 */
import type { LimitStopRunCause, NotRunNext } from './not-run-cause.js';
import type { NoticeLanguage } from './notice-language.js';
import type { BudgetCapName, CapWay } from './session-budget.js';
import type { WatchFetchCause } from './watch-fetch-cause.js';
import { watchPolicyWordsDe, watchPolicyWordsEn, type WatchPolicyReason, type WatchPolicyWords } from './watch-policy-reason.js';
import type { ShownMandate } from './request-principal.js';
import { RUN_QUESTION_OPENER, RUN_REPORT_OPENER, type BudgetNoteRef } from './render-projection.js';
import { ACCESS_ENDED_PAUSED_RESULT, ACCESS_ENDED_RESULT, PLAN_ENDED_RESULT } from './plan-pause.js';
import { ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT } from './erased-plans.js';
import { isProvisionedInstance } from './wire-capture.js';
import { MAX_WAITING_EVENTS, QUEUE_FULL_REASON, SHOP_MISMATCH_REASON } from '../server/webhook-receiver.js';
import { PUSH_BODY_MAX } from './escalation.js';

/** An event whose run did not complete, in English; the worker also compares a sentence to it. */
export const EVENT_RUN_FAILED_EN = 'An event\'s run did not complete. lynox does not run this event again; later events run as usual. If it should have changed something, check whether that change is missing and make it by hand or ask lynox in a chat.';
/** The stored English sentences of an event or a plan that did not run; each is compared or kept as a key. */
export const EVENT_TRIGGER_NOT_LIVE = 'Its trigger does not accept events, so these events are not run. Look at the trigger under Automation.';
export const EVENT_SHOP_MOVED = 'The event came from another shop than the one the trigger\'s connection now serves, so it was not run.';
export const EVENT_VALUES_UNREADABLE = 'The event\'s values could not be read with this instance\'s key, so it was not run, and it will not run later.';
/** Why a mandate's trigger the owner has not confirmed did not run. Stored as an event's reason, so
 *  it stays as it was; only its German names where to confirm (ux Rest-P E4). */
export const MANDATE_UNSTAMPED_RESULT = 'This schedule was set up or changed by someone you let in, and runs only after you confirm it — skipped.';
export const EVENT_MAPPING_REFUSED = 'Not run: in this workflow, a value from the event decides what a step runs with, not only what its task says. Change the workflow so event values appear only in a step\'s task text, or ask lynox in a chat to find the step. Later events run once that is changed; this one does not run again.';
export const EVENT_OUTCOME_UNKNOWN = 'An event was being run when the engine stopped. It may have run, and it is not run again by itself. Check whether it took effect before you do the same by hand.';
/** Why an event's run failed whose workflow was refused a page, and in the second one failed on something
 *  else too: no chat holds more of it. Neither names a host (`workflowReadRefused`). */
export const EVENT_READ_REFUSED = 'An event\'s run failed: it did not read a page that needed a yes (see Automation › Triggers). lynox does not run this event again. Check whether a change is missing. Later events can fail the same way.';
export const EVENT_READ_REFUSED_AND_FAILED = 'An event\'s run failed: it did not read a page that needed a yes (see Automation › Triggers), and it also reported a failure. lynox does not run this event again. Check whether a change is missing.';
/** Why an event's run failed whose workflow held an overwrite of existing table rows, as no one could be
 *  asked. Names no table: the card does (`overwrite_held`). */
export const EVENT_OVERWRITE_HELD = 'An event\'s run failed: it did not write rows whose overwrite needed a yes (see Automation › Triggers). lynox does not run this event again. Check whether a change is missing. Later events can fail the same way.';
/** The same two for a run that acts for someone the owner let in: lynox refuses that person's page without
 *  asking anyone, so no yes would have let it through. Own sentences, so a stored event keeps its words. */
export const EVENT_READ_LEFT_OUT = 'An event\'s run failed: lynox left out a page the run wanted to read (see Automation → Triggers). lynox does not run this event again. Check whether a change is missing. Later events can fail the same way.';
export const EVENT_READ_LEFT_OUT_AND_FAILED = 'An event\'s run failed: lynox left out a page the run wanted to read (see Automation → Triggers), and the run also reported a failure. lynox does not run this event again. Check whether a change is missing.';
/** Why a webhook run of a workflow that asks its owner did not start. */
export const WEBHOOK_ASKS_RESULT = 'Not run: this workflow asks you a question while it runs, and a run started by a webhook event cannot wait for an answer. Change the workflow so it does not ask; later events then run, this one does not run again.';
/**
 * Why a webhook event's workflow run did not start: nothing of the AI budget was free for it. Said
 * by the drain inside `eventsNotRun`, together with every other event of the trigger it stopped, so
 * it opens in lower case in English.
 */
export const EVENT_HOLD_NOT_STARTED = 'none of the AI budget was free. lynox does not make up for it. Make any change by hand or in a chat. Budget frees up when another task ends, with a credit pack or in the next billing period.';
/** As {@link EVENT_HOLD_NOT_STARTED}, for a run the daily or monthly budget, used up, did not let start. */
export const EVENT_CAP_NOT_STARTED = 'the daily or monthly AI budget was used up. lynox does not make up for it. Make any change by hand or in a chat. Later events run again the next day or the next month.';
/** As {@link EVENT_HOLD_NOT_STARTED}, for a run a check before the start did not let begin. */
export const EVENT_HOOK_NOT_STARTED = 'a check before the start did not let the run begin. lynox does not make up for it. Make any change by hand or in a chat.';
/** As {@link EVENT_HOLD_NOT_STARTED}, for a run whose limit per run was below what its first step needs. */
/** The way out {@link EVENT_RUN_LIMIT_NOT_STARTED} ends on, as stored; said by where the limit comes from (`eventReasonSaid`). */
const EVENT_RUN_LIMIT_WAY_EN = 'You can change the limit under Settings → Limits, in the field “Per conversation or run”.';
const EVENT_RUN_LIMIT_WAY_DE = 'Ändern lässt sich die Grenze unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.';
export const EVENT_RUN_LIMIT_NOT_STARTED = `the limit per run was too low for this workflow's first step, so it did nothing. lynox does not make up this run. ${EVENT_RUN_LIMIT_WAY_EN}`;
/** The reasons a webhook event's workflow run did not start for; the drain tells them grouped. */
export const EVENT_NOT_STARTED_REASONS: ReadonlySet<string> = new Set([EVENT_HOLD_NOT_STARTED, EVENT_CAP_NOT_STARTED, EVENT_HOOK_NOT_STARTED, EVENT_RUN_LIMIT_NOT_STARTED]);
/** What an event's limit-stop reason says after the step: the rest of the sentence, fixed. */
/** The way out a limit-stop reason names. Left out where the held line under it names the way (`shownEventReason`). */
const EVENT_LIMITS_WAY_EN = 'You can change the limits under Settings → Limits.';
const EVENT_LIMITS_WAY_DE = 'Ändern lassen sich die Limits unter Einstellungen → Limits.';
const EVENT_LIMIT_STOPPED_REST = `. The finished steps keep their result. lynox does not make up the remaining steps of this event. ${EVENT_LIMITS_WAY_EN} The trigger stays on.`;
const EVENT_LIMIT_STOPPED_HEAD = 'A run for an event stopped at a spending limit after ';
/**
 * Why an event's workflow run ended before all its steps: a spending limit stopped it after step
 * `n` (`after some steps` without one). Not a failure; told by the run's own push, never with the
 * limit's message. The trigger stays on: a webhook trigger's status is not written by a run's end.
 */
export function eventLimitStopped(stepsDone?: number): string {
  return `${EVENT_LIMIT_STOPPED_HEAD}${stepsDone === undefined ? 'some steps' : `step ${String(stepsDone)}`}${EVENT_LIMIT_STOPPED_REST}`;
}
/** The reason without a step number. */
export const EVENT_LIMIT_STOPPED = eventLimitStopped();
/** The step a stored limit-stop reason names: a number, null for `after some steps`, undefined for any other reason. */
export function eventLimitStoppedStep(stored: string): number | null | undefined {
  if (stored === EVENT_LIMIT_STOPPED) return null;
  const m = /^A run for an event stopped at a spending limit after step ([1-9][0-9]{0,4})\. /.exec(stored);
  if (m === null || stored !== eventLimitStopped(Number(m[1]))) return undefined;
  return Number(m[1]);
}
/** The fixed result of a mandate's start by hand of a plan that acts for another mandate. */
export const PLAN_OF_ANOTHER_RESULT = 'Not run: this plan acts for another person with delegated access, so only the owner may start it by hand.';
/** The fixed result of a plan's run that did not start because its start could not be recorded. */
export const PLAN_RUN_UNRECORDED_RESULT = 'Not run: this plan acts for someone you let in, and its start cannot be recorded in the instance\'s log right now.';
/**
 * A run whose answered question came from a deleted contained conversation, and whose new one
 * could not be contained (ux U-089). The way on depends on who runs the instance.
 */
export const RESUMED_RUN_NOT_CONTAINED = 'This run\'s chat was marked as holding data from a connected shop and was deleted before your answer came. lynox could not mark the new chat the same way, so the run did not continue and your answer was not used. Run the task again.';
/** What a swept run's result reads as. It is a RESULT, not a status: the status
 *  the sweep writes is `failed`, and this is the line a human sees next to it. */
export const WAIT_EXPIRED_RESULT = 'The run asked a question and the wait ran out before an answer arrived.';
/**
 * What a run reads as that was stopped because the chat it ran in, or asked its question in, was
 * deleted (`WorkerLoop.stopChatRuns`). One sentence for a task and a workflow run.
 */
export const CHAT_DELETED_RESULT = 'Stopped because the chat this run took place in was deleted.';
export const EVENT_STOPPED = 'An event\'s run was stopped on your instruction. It does not run again.';
/** A failed event's reasons that are lynox's own sentences, and so may be said (in the owner's language). */
export const OWN_FAILURE_REASONS: ReadonlySet<string> = new Set([EVENT_LIMIT_STOPPED, EVENT_VALUES_UNREADABLE, EVENT_READ_REFUSED, EVENT_READ_REFUSED_AND_FAILED, EVENT_READ_LEFT_OUT, EVENT_READ_LEFT_OUT_AND_FAILED, EVENT_OVERWRITE_HELD, EVENT_STOPPED, WEBHOOK_ASKS_RESULT, ACCESS_ENDED_RESULT, CHAT_DELETED_RESULT]);
/**
 * lynox's own sentences for how a run ended, on the trigger and on a webhook event. They carry
 * nothing the run read, and other paths compare with them (the drain's push, a plan's takeover,
 * the once-only notice of an ended plan), so a run a store erasure overlapped keeps them where its
 * own words give way to STORE_ERASED_RESULT (`TaskManager.recordTaskRun`, `WorkerLoop#settleEvent`).
 */
export const LYNOX_END_SENTENCES: ReadonlySet<string> = new Set([
  PLAN_ENDED_RESULT, ACCESS_ENDED_RESULT, ACCESS_ENDED_PAUSED_RESULT, CHAT_DELETED_RESULT, WAIT_EXPIRED_RESULT,
  ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT, EVENT_VALUES_UNREADABLE, WEBHOOK_ASKS_RESULT, EVENT_STOPPED, EVENT_LIMIT_STOPPED,
]);
/** A run whose question was asked under a delegated access that ended before the answer. */
export const MANDATE_ENDED_RESULT = 'The run asked a question under a delegated access, and that access ended before the run could continue.';
/** What a run records that only an answer from another chat made due, and that does not take it (U-484). */
export const FOREIGN_ANSWER_RESULT = 'The run did not continue: its question had been asked in another chat, and this task now runs under a delegated access, so it does not take an answer from there.';
/** Said after {@link FOREIGN_ANSWER_RESULT} for a trigger with a schedule of its own (a cron or a watch). */
export const FOREIGN_ANSWER_NEXT_RUN = 'The next scheduled run asks again if it needs to.';
/** Said after {@link FOREIGN_ANSWER_RESULT} for a one-shot, which ends with this run (U-484 N2). */
export const FOREIGN_ANSWER_ONE_SHOT = 'It does not run again on its own. Starting it again reruns the steps before the question too; check first what they already did.';
/** The two results {@link FOREIGN_ANSWER_RESULT} is stored as, whole: lynox's own, shown unfenced. */
export const FOREIGN_ANSWER_STOPPED_SCHEDULED = `${FOREIGN_ANSWER_RESULT} ${FOREIGN_ANSWER_NEXT_RUN}`;
export const FOREIGN_ANSWER_STOPPED_ONE_SHOT = `${FOREIGN_ANSWER_RESULT} ${FOREIGN_ANSWER_ONE_SHOT}`;
/** A watch whose stored config names no page. */
export const WATCH_URL_MISSING_RESULT = 'Watch task missing URL in config';
/** A watch read on someone's behalf that could not be recorded first. */
export const WATCH_READ_UNRECORDED_RESULT = 'The watched page was not read: the read cannot be recorded in the instance\'s log right now.';
/** What a dropped event with no stored reason is told with. */
export const NO_REASON_RECORDED = 'no reason recorded';

/**
 * A webhook trigger switched off because its workflow needs first-run confirmation: the event's
 * stored reason, with the workflow's id in it. The writer and the reader below share these two
 * parts, so the reader recognises exactly what the writer stores.
 */
const FIRST_RUN_HEAD = 'Workflow "';
const FIRST_RUN_TAIL = '" needs first-run confirmation, so this trigger was switched off and refuses deliveries. Schedule it from the workflow library to confirm it, then switch the trigger on again.';
export function firstRunUnconfirmedReason(workflowId: string): string {
  return `${FIRST_RUN_HEAD}${workflowId}${FIRST_RUN_TAIL}`;
}
/** The workflow id of a stored {@link firstRunUnconfirmedReason}, or undefined for any other text. */
function firstRunUnconfirmedId(stored: string): string | undefined {
  if (stored.length <= FIRST_RUN_HEAD.length + FIRST_RUN_TAIL.length) return undefined;
  if (!stored.startsWith(FIRST_RUN_HEAD) || !stored.endsWith(FIRST_RUN_TAIL)) return undefined;
  return stored.slice(FIRST_RUN_HEAD.length, stored.length - FIRST_RUN_TAIL.length);
}
/**
 * A webhook trigger switched off because its workflow waits for the owner to review its steps
 * (`workflow-stamp.ts`): the event's stored reason, with the workflow's id in it. Writer and
 * reader share the parts, as above.
 */
const AWAITS_STAMP_HEAD = 'Workflow "';
const AWAITS_STAMP_TAIL = '" waits for its owner to review its steps, so this trigger was switched off and refuses deliveries. Review its steps under Automation → Workflows and stamp them, then switch the trigger on again.';
export function webhookAwaitsStampReason(workflowId: string): string {
  return `${AWAITS_STAMP_HEAD}${workflowId}${AWAITS_STAMP_TAIL}`;
}
/** The workflow id of a stored {@link webhookAwaitsStampReason}, or undefined for any other text. */
function webhookAwaitsStampId(stored: string): string | undefined {
  if (stored.length <= AWAITS_STAMP_HEAD.length + AWAITS_STAMP_TAIL.length) return undefined;
  if (!stored.startsWith(AWAITS_STAMP_HEAD) || !stored.endsWith(AWAITS_STAMP_TAIL)) return undefined;
  return stored.slice(AWAITS_STAMP_HEAD.length, stored.length - AWAITS_STAMP_TAIL.length);
}
/**
 * An event run by a workflow whose mode lets it ask for more than an answer: the event's stored
 * reason, with the workflow's id and mode in it. Writer and reader share the parts, as above; the
 * mode is one of the planner's words and never holds `MODE_MID`, so the reader splits at its last
 * occurrence and an id that holds it is still read whole.
 */
const MODE_HEAD = 'Workflow "';
const MODE_MID = '" is marked \'';
const MODE_TAIL = '\' and may ask for more than an answer, which a run started by an event has nobody to give.';
export function eventModeRefusedReason(workflowId: string, mode: string): string {
  return `${MODE_HEAD}${workflowId}${MODE_MID}${mode}${MODE_TAIL}`;
}
/** The workflow id of a stored {@link eventModeRefusedReason}, or undefined for any other text. */
function eventModeRefusedId(stored: string): string | undefined {
  if (!stored.startsWith(MODE_HEAD) || !stored.endsWith(MODE_TAIL)) return undefined;
  const inner = stored.slice(MODE_HEAD.length, stored.length - MODE_TAIL.length);
  const mid = inner.lastIndexOf(MODE_MID);
  return mid > 0 ? inner.slice(0, mid) : undefined;
}
/** A workflow id is not bounded where it comes from (a task's pipeline id can come from the API or a
 *  sync), so a German sentence names at most this many of its UTF-16 units (ux Rest-P W18), cut
 *  between characters so no half of a surrogate pair is left. */
export const SAID_WORKFLOW_ID_MAX = 36;
function saidWorkflowId(id: string): string {
  if (id.length <= SAID_WORKFLOW_ID_MAX) return id;
  let kept = '';
  for (const char of id) {
    if (kept.length + char.length > SAID_WORKFLOW_ID_MAX) break;
    kept += char;
  }
  return `${kept}…`;
}

export type { ShownMandate };

/**
 * How a run that noted the owner's member-connection lines ended, as a grant is told it: the class
 * of the end only, never its error text or a number from the owner's context (U-411 N).
 */
export type MemberEnd = 'finished' | 'stopped' | 'cost' | 'turns' | 'unanswered' | 'failed' | 'timeout' | 'interrupted' | 'ended';
export const MEMBER_ENDS: readonly MemberEnd[] = ['finished', 'stopped', 'cost', 'turns', 'unanswered', 'failed', 'timeout', 'interrupted', 'ended'];

/**
 * The end as a run's stored status tells it, for a reader of the trigger's last run. Only a status
 * named here has a reason; any other, a later one too, reads `ended`, never as finished. The status
 * does not tell a ceiling or an unanswered question from a failure, so each reads as failed, as the
 * status beside it does. A stop reads without who stopped it: the owner, a mandate, an access that
 * ended and switched-off bulk runs all store `stopped`.
 *
 * `halted` reads `ended`: a run that finished with lines is stored `halted`, as a real halt is, and
 * the list cannot tell them apart; "finished" would say too much of a halt (U-411 N5). The push
 * tells them apart. ⚠ `interrupted` has a sentence of its own, though no run with lines is recorded
 * interrupted today (a restart records it outside the run): a caller that reaches it with lines
 * needs that sentence checked first.
 */
export function memberEndOfStatus(status: string | null | undefined): MemberEnd {
  switch (status) {
    case 'success': return 'finished';
    case 'stopped': return 'stopped';
    case 'failed': return 'failed';
    case 'timeout': return 'timeout';
    case 'interrupted': return 'interrupted';
    default: return 'ended';
  }
}

/**
 * What anyone but the owner reads in place of a last run's result that has member-connection lines,
 * or the mark that it may hold some (`lastRunResultFor`). With lines the sentence says a connection
 * was refused; with only the mark it does not. The mark has two sources: the v112 migration, where
 * the result may hold a list of its own in the same form (a failed workflow's grant notes, a bulk
 * halt's counts) and no refusal at all; and a store erasure that took the lines (`clearTriggers`),
 * where a refusal was certain. Both read the sentence that only says the result is the owner's: for
 * the second it says less than it could, never something false, and the mark carries nothing to
 * tell the two apart.
 */
export function endForMandates(n: WorkerNotices, t: { last_run_status?: string | null | undefined; last_run_member_notes?: readonly string[] | undefined }): string {
  const end = memberEndOfStatus(t.last_run_status);
  return (t.last_run_member_notes ?? []).length > 0 ? n.memberEndForMandates(end) : n.runEndForMandates(end);
}

/** A moment as a notice says it ({@link resetAt}): today, tomorrow or on a date, at a time with its zone. */
export type ResetAt =
  | { readonly day: 'today'; readonly time: string }
  | { readonly day: 'tomorrow'; readonly time: string }
  | { readonly day: 'on'; readonly date: string; readonly time: string };

/** The tiers as the settings page names them (web-ui `llm.tier.*`). */
const TIER_EN: Readonly<Record<string, string>> = { fast: 'Fast', balanced: 'Balanced', deep: 'Deep' };
const TIER_DE: Readonly<Record<string, string>> = { fast: 'Schnell', balanced: 'Ausgewogen', deep: 'Tief' };

export interface WorkerNotices {
  /** The summary of more than a few triggers waiting for confirmation. */
  consentManyTitle(count: number): string;
  readonly consentManyBody: string;
  readonly consentOneTitle: string;
  /** `title` is already cleaned by `reminderTitle`. */
  /** `title` null: the plan's name is withheld, and the sentence names it as {@link planNameWithheldInSentence}. */
  consentOneBody(title: string | null, setUpAfterOutsideContent: boolean): string;
  /** A run that failed or was stopped, with the error as it came. */
  failed(message: string): string;
  /** A saved workflow that did not run because step `step` (1-based) refers to the output of a step
   *  it does not read (`template-refs.ts`). The owner reads it, so no tool name and no stored text. */
  workflowRefUnresolved(step: number): string;
  /** A saved workflow that did not run because step `step` (1-based) has an id a run already uses
   *  (`params`; `step-id.ts`). The owner reads it, so no tool name and no stored text. */
  workflowStepIdReserved(step: number): string;
  /** A saved workflow run that did not start because the owner confirmed the workflow again while it
   *  was starting (`STAMPED_WORKFLOW_MOVED`, `plan-stamp.ts`), told once no retry comes: for a
   *  trigger with a schedule or a watch (its next run reads the new confirmation), … */
  workflowConfirmedAgainScheduled: string;
  /** … for a one-shot, told after its last attempt (it is not tried again), … */
  workflowConfirmedAgainOnce: string;
  /** … and for a webhook trigger started by hand (a run of an event is told by the drain). */
  workflowConfirmedAgainEvent: string;
  stoppedWith(message: string): string;
  /** The first line of a run the owner ended; the run's own text follows after a blank line. */
  readonly stopped: string;
  /**
   * The labels of a notice's follow-ups. No channel shows a notice's follow-ups today (web push
   * and the escalation mail drop them), so their tasks stay English model text; once a channel
   * shows them, a task the user sees as their own message is localized too and gets an eval
   * (ux U-099).
   */
  /**
   * Every grant's push of a run's end that noted the owner's member-connection lines: a fixed
   * sentence in place of the run's result, which the model words after a refusal that names
   * another member, their provider and the owner's way (U-411). True for every mandate, so no
   * "only the owner": a mandate under a later access can connect its own connection again. The
   * reason the run ended leads, as its class only (`MemberEnd`, U-411 N3).
   */
  memberEndForMandates(end: MemberEnd): string;
  /**
   * Every grant's push of a run's end without member-connection lines: the same fixed beginning
   * (`MemberEnd`) in place of the run's result, which the model words after what the run read, and
   * that only the owner's devices read. Also what a grant reads in the listing and on the trigger
   * routes in place of a result with only the mark that it may hold such lines (`endForMandates`).
   */
  runEndForMandates(end: MemberEnd): string;
  /**
   * The push title of a run that finished and noted member-connection lines, after its ⚠: the run
   * is over and nothing waits, so the title must not say it is paused (U-420). The note leads: it
   * alone tells this end from an interrupted one, and a phone cuts a title at its end. The note
   * itself is in the body. Owner and mandates alike.
   */
  readonly titleWithNote: (name: string) => string;
  /**
   * The name a run's push gives a plan in place of its title, on the devices of the people with
   * access, where the plan's workflow ran from a chat not all of them may read (`planChatUnreadable`).
   * Short: a lock screen cuts a title, and it stands after the run's mark and after `titleWithNote`.
   * The owner keeps the title; so does a person a push goes to alone (the run's planner, starter or
   * the one it asks) where they may read that chat.
   */
  readonly unsharedChatPlan: string;
  readonly chipRunAgain: string;
  readonly chipRetry: string;
  readonly chipExplain: string;
  readonly chipDetails: string;
  /** What a contained run's push says instead of its result or question (ux U-088). */
  readonly containedResult: string;
  readonly containedQuestion: string;
  /** The question a mail lists under the body, which already gives the reason. */
  readonly containedQuestionInquiry: string;
  /** The first sentence of a scheduled workflow that did not complete. */
  workflowIncomplete(title: string, status: string | undefined): string;
  /**
   * The escalation of a plan someone the owner let in set up or changed (PRD
   * customer-granted-operator-access B6): its title, errors, address and analysis are that
   * person's or a page's text, and the thread they land in reads as lynox's own words to the owner.
   * So lynox says what happened in its own words and leaves them out; the ids stay, so the agent
   * can read the run with the owner (`diagnose_workflow_run`, an external-content read).
   */
  /** `by` names the mandate when its address may be shown: who set the plan up, or who changed it. */
  helperPlanFailedTitle(by: ShownMandate | undefined): string;
  helperWorkflowIncomplete(status: string | undefined): string;
  helperWatchTitle(by: ShownMandate | undefined): string;
  /** The thread's seed (model context, English) and the push (the owner's, localized). */
  readonly helperWatchChanged: string;
  readonly helperWatchChangedPush: string;
  /** The push to the person with access who set up a watch, when it reports a change: the page's address and the analysis stay the owner's. */
  readonly watchChangedForSetterTitle: string;
  readonly watchChangedForSetter: string;
  /**
   * The `user` turn that opens an escalation thread and a workflow's question thread. The model
   * reads it as the owner's own words, so it names no title: a title may have been written by
   * someone else, and goes into the assistant's turn, quoted.
   */
  readonly reportOpener: string;
  readonly questionOpener: string;
  /** The line above a scheduled workflow's question in its thread, the title quoted. */
  questionFrom(title: string): string;
  /**
   * A question from a plan someone the owner let in set up or changed (PRD B6): the thread's and
   * the push's title, and the line above the question, in lynox's words. The plan's title stays
   * out, as on the failure path: it is that person's text, and here it would be called the owner's.
   */
  helperQuestionTitle(by: ShownMandate | undefined): string;
  readonly helperQuestionFrom: string;
  /**
   * The line above a question in the thread of the person a run is for, where the plan's workflow
   * comes from a chat that person may not read (`unsharedChatPlan` names it for them): the name is
   * left out, not put in quotes as if it were the workflow's.
   */
  readonly questionFromUnshared: string;
  /**
   * A run that ended by throwing, pushed to the person it ran for where they may not read the plan's
   * chat: no name, no error (it can carry the chat's words). Stopped: the stop, and where the push
   * leaves its result out, that sentence.
   */
  readonly failedUnshared: string;
  readonly stoppedUnshared: string;
  readonly resultLeftOutUnshared: string;
  readonly errorLabel: string;
  /** The heading over the step lines; each line says what happened to its step (U-201). */
  readonly affectedStepsLabel: string;
  readonly writesLabel: string;
  /**
   * A step that reported it could not complete its task (`fail_step`), in lynox's own words: its
   * reason is model text and stays out of the thread (U-192). `stepReported` is the run's error
   * line, `stepReportedItem` its line under the failed steps, and `reportedReasonWhere` follows once
   * when a step reported. The id goes in as the thread shows any id (`escalateToUser` strips what
   * renders as nothing from the whole body).
   */
  stepReported(stepId: string): string;
  stepReportedItem(stepId: string): string;
  readonly reportedReasonWhere: string;
  /** What stands in for a step id outside the allowed shape (`step-id.ts`): an id stored before the
   *  limit is not shown in the thread, where it would read as the assistant's own words (U-314). The
   *  step is named by its position in the workflow, counted from 1 as `#2` is; `undefined` where no
   *  position is known. */
  unnamedStep(position: number | undefined): string;
  /** `stepReported`, `stepFailed` and `stepDeclined` for a step named by `unnamedStep`, which is a
   *  name and not quoted. */
  stepReportedUnnamed(position: number | undefined): string;
  stepFailedUnnamed(position: number | undefined): string;
  stepDeclinedUnnamed(position: number | undefined): string;
  /** `reportedReasonWhere` when more than one step reported. */
  readonly reportedReasonsWhere: string;
  /**
   * A step that failed without reporting it: its error can carry a third party's text (a service's
   * answer), so it stays out of the thread too and is named in lynox's own words (U-201).
   * `stepFailed` is the run's error line when that step's error is the run's, `stepFailedItem` its
   * line under the failed steps, `runFailed` a run error no step recorded and lynox did not write.
   * After the steps, once: `errorWhere` (one error), `errorsWhere` (more), or
   * `errorsAndReasonWhere` when steps also reported (then not `reportedReasonWhere`).
   */
  stepFailed(stepId: string): string;
  stepFailedItem(stepId: string): string;
  /** The run's error line for a step its approver declined with a reason: the reason, a person's text, stays out. */
  stepDeclined(stepId: string): string;
  /** A declined step's line under the affected steps, with or without a reason. */
  stepDeclinedItem(stepId: string): string;
  readonly runFailed: string;
  readonly errorWhere: string;
  readonly errorsWhere: string;
  readonly errorsAndReasonWhere: string;
  /** `errorsAndReasonWhere` when more than one step reported. */
  readonly errorsAndReasonsWhere: string;
  /** After a decline with a reason and no other error; `errorsAndDeclinedWhere` with other errors. */
  readonly declinedWhere: string;
  readonly errorsAndDeclinedWhere: string;
  /**
   * A run that stopped at its cost ceiling (`value` like `$0.50`) or turn limit (`value` the
   * count) with work still pending: the sentence the push leads with.
   */
  budgetCut(kind: 'cost' | 'turns', value: string): string;
  /**
   * What follows it in the recorded result, which the push opens: no setting raises either limit
   * for one plan, so the way out is a smaller task. Not in the push, where it would take the
   * room of the result (web push cuts at 240; ux U-099).
   */
  readonly budgetCutWayOut: string;
  /**
   * The way out when the room left in the daily or monthly AI budget set the run's grant:
   * waiting helps there, splitting does not. `caps` names the caps recorded spend left too
   * short (both when both are); `canRaise`: the owner can raise it under Settings → Limits (not on a plan
   * the control plane runs, and not where an environment variable set the cap).
   */
  budgetCutWaitWayOut(caps: readonly BudgetCapName[], canRaise: boolean, /** Every cap named is the owner's own value, and the owner reads it. */ own?: boolean): string;
  /** The ids the agent needs to diagnose the run when the owner replies. */
  workflowRef(runId: string | undefined, workflowId: string | undefined): string;
  workflowReply(ref: string): string;
  /** Why a scheduled workflow failed that was refused a page. Names no host: it goes to devices and into
   *  the owner's next chat turn. The Triggers view names it. `only`: that
   *  is all the run failed on, as far as it can tell; else the notice says there was another failure.
   *  `scheduled`: its schedule is on, so it runs again and is told again. `chatAsks`: started in the
   *  owner's chat, the workflow runs for them, so they can be asked; one another person made or changed
   *  runs for that person there too, and asks no one. `release`: the run was the owner's own, for a
   *  workflow and a trigger no other person made or changed, and every page it was refused is a saved
   *  connection the owner can release (`readsReleasable`); `'one'` for one host, `'many'` for more, which may sit in more than one step, so the plural speaks of the workflow. Only
   *  then does the notice name the release, since a release also lets another person's runs read without
   *  asking, and a web page has no such way out. Left out, it is not named. */
  workflowReadRefused(at: { readonly only: boolean; readonly scheduled: boolean; readonly chatAsks: boolean; readonly release?: 'one' | 'many' }): string;
  /** The push of {@link workflowReadRefused}: a push is cut at 200 characters (`PUSH_BODY_MAX`,
   *  escalation.ts), so it says only that a page was not read and where the way out is, the notice in lynox. */
  workflowReadRefusedPush(at: { readonly only: boolean; readonly chatAsks: boolean }): string;
  /** In place of `workflowReply` where that is all the run failed on. */
  workflowReadRefusedReply(ref: string): string;
  /** Why a workflow failed that held an overwrite of existing table rows, as no one could be asked.
   *  Names no table: it goes to devices; the Triggers view names them. */
  workflowOverwriteHeld: string;
  /** Added after `workflowOverwriteHeld` in the thread when a spending limit also stopped the run: the
   *  held overwrite is the cause it names, and without this the owner would think the other steps ran. */
  workflowOverwriteHeldLimitStopped: string;
  /** Why a scheduled task of its own failed that was refused a page, in the owner's push, which leaves the run's
   *  own text out (it may repeat the refused page's host): the reason, and that the answer is in the chat, so
   *  the push is not a sentence without a result. Names no host. Fits a web push whole (its body is cut at 240).
   *  `ownerAsked`: the run is the owner's, whose yes it needed and could not ask for; else it acts for someone
   *  the owner let in, and lynox refuses that page without asking anyone. */
  taskReadRefusedNoAnswer(ownerAsked: boolean): string;
  /** In place of `taskReadRefusedNoAnswer` in the push to the person a run acts for, which leaves the run's report
   *  out: it says why, and points them nowhere they may not see. */
  readonly taskReadRefusedOwnerReport: string;
  /** The title of a standalone reminder. */
  readonly reminderTitle: string;
  /** A run the engine's restart cut off; recorded and pushed (ux U-099 A). */
  readonly interrupted: string;
  /** An unconfirmed agent trigger that reached dispatch anyway (U-099 B). */
  readonly confirmationSkipped: string;
  /** A scheduled workflow that completed; the write notes follow as they came (U-099 C). */
  workflowCompleted(runId: string | undefined): string;
  /** A schedule whose workflow is gone, with or without its id (U-099 D). */
  workflowGone(workflowId: string | undefined): string;
  /** An event whose run did not complete, with the way on (ux U-105 W1). */
  readonly eventRunFailed: string;
  /**
   * A stored English reason of an event, as it is said (ux Rest-P rule 1): lynox's own sentence in
   * this language, the stored text as it is where there is none. English says it as stored.
   */
  eventReason(stored: string): string;
  /** The sentence of a limit-stop reason that names Settings → Limits, as {@link eventReason} says it. */
  readonly eventLimitsWay: string;
  /** What an event's limit-stop reason says in place of {@link eventLimitsWay} when the control plane set the limit that stopped it. */
  readonly eventLimitsSupport: string;
  /** The sentence {@link EVENT_RUN_LIMIT_NOT_STARTED} ends on, as {@link eventReason} says it: the field of the limit per run. */
  readonly eventRunLimitWay: string;
  /** One or more dropped events of a trigger, with the reason as {@link eventReason} says it. */
  eventsNotRun(count: number, why: string): string;
  /** An event that was running when the engine stopped (E3). */
  readonly eventOutcomeUnknown: string;
  /**
   * The failure alarm of a webhook trigger (`webhook-alarm.ts`), as a push: the first sentence of
   * the alarm and where the rest is. A push body is cut at {@link PUSH_BODY_MAX}, so the repeats,
   * the way out and what Shopify may do are said on the trigger's page. Numbers only,
   * never a delivery's content, a header or the address. Only the owner sets up a webhook trigger,
   * so only the owner is told and the sentence speaks to the owner.
   */
  webhookAlarm(failures: number): string;
  /** A mandate's schedule the owner has not confirmed (E4). */
  readonly mandateUnstamped: string;
  /** A schedule whose workflow's authors could not be read (E5). */
  readonly planAuthorsUnreadable: string;
  /** A schedule a mandate whose access ended shaped (E6); stored as `PLAN_ENDED_RESULT`. */
  readonly planEnded: string;
  /** A mandate's start by hand of another's plan (E7). */
  readonly planOfAnother: string;
  /** A mandate's plan whose start cannot be recorded (E8). */
  readonly planRunUnrecorded: string;
  /** A trigger effect the engine does not know, quoted (E9). */
  unknownEffect(effect: string): string;
  /** A run that would call a model while a saved tier holds a model this engine does not know. */
  slotLocked(tier: string): string;
  /** Said after {@link slotLocked} for a one-shot, which is switched off with its time kept. */
  readonly slotLockedSwitchedOff: string;
  /** A resumed run whose new chat could not be contained (W14). */
  resumedRunNotContained(provisioned: boolean): string;
  /**
   * A watched page that changed, with the analysis (E15): the push. The analysis is marked as the
   * page's summary that lynox did not check (U-499), and the push is cut in the analysis, never in
   * that sentence.
   */
  watchChanged(url: string, analysis: string): string;
  /**
   * The first line of a watch's thread (`watchChangedSeed`): where the report comes from, the
   * address and the mark on the summary. It is the thread's first visible line, so it names the
   * watch: the engine's opener above it does not render.
   */
  watchSeedLead(url: string): string;
  /** A watched page that could not be read, with the cause in lynox's own words: the run's failed result and its notice. */
  watchFetchFailed(url: string, cause: WatchFetchCause): string;
  /** The same reason and what happens next, without the lead that names the page (the trigger card shows the page). */
  watchFetchReason(cause: WatchFetchCause): string;
  /** A watch the network policy keeps from its page, at the poll: why, and what the owner or the operator can do. */
  watchPolicyRefused(reason: WatchPolicyReason, alsoHttps: boolean): string;
  /**
   * A run that never started ({@link notRunReason}): the title of its notice, with the task's
   * title as it came, and the sentences of its body.
   */
  notRunTitle(title: string): string;
  /** The name a notice of lynox's own gives a plan while a store erasure may still find the shop in its title. */
  readonly planNameWithheld: string;
  /** The same, where a sentence names the plan as its object (the confirmation reminder's “Review …”), U-771. */
  readonly planNameWithheldInSentence: string;
  /** A dropped event's reason that is not one of lynox's own sentences, said in its place (U-771); the reason stays on the event, which no view shows. */
  readonly eventReasonWithheld: string;
  /** The same on the trigger's page, where a line of the event list stands in place of the reason, not a message. */
  readonly eventReasonWithheldOnPage: string;
  /** The budget reached, its amount and the spend against it. */
  capReached(cap: 'daily' | 'monthly', limit: string, spent: string): string;
  /** The owner's own budget, set below the ceiling, reached: named as the owner's own. */
  ownCapReached(cap: 'daily' | 'monthly', limit: string, spent: string): string;
  /** Where the owner changes an own budget: on every tier that offers it. */
  readonly ownCapNext: string;
  /** When the budget's period starts anew ({@link resetAt}): a new day, or a new month. */
  periodStarts(cap: 'daily' | 'monthly', at: ResetAt): string;
  readonly capUnverifiable: string;
  /**
   * Where the owner changes the budget: only on a self-hosted instance. On one the control plane
   * runs, its budget comes from the instance's environment, which wins over the limits page.
   */
  readonly capNextSelf: string;
  /** The step when spend cannot be checked: on a self-hosted instance, and on a hosted one. */
  readonly capRestart: string;
  readonly capSupportIfStays: string;
  /** A check before the run (a run hook) refused it; its own reason goes to the log, not here. */
  hookBlocked(managed: boolean): string;
  /** The limit per run is below what a workflow's first step needs; the way out follows (`runLimitWay`). */
  runLimitTooLow(limit: string, need: string): string;
  /**
   * A workflow run a spending limit stopped after step `n` of `total` ({@link limitStopCard}): the
   * sentence before the way out, for the limit per run (`run`), the daily or the monthly budget.
   */
  limitStopLead(limit: 'run' | 'daily' | 'monthly', n: number, total: number, cap: string): string;
  /** What the run had cost by then, and that the finished steps keep their results. */
  limitStopKept(n: number, spent: string): string;
  /** Where the owner changes the limit per run. */
  readonly limitStopRunNext: string;
  /** The title of the push for such a run: the plan's title as it came, and the step it stopped after. */
  limitStopTitle(title: string, n: number): string;
  /** Nothing of the AI budget was free for the run: the chat's note without its lead, its second
   *  sentence for a run in the background, where the owner does not continue anything. */
  readonly holdExhausted: string;
  /**
   * What becomes of the trigger: it stays due (until the budget allows, or a start is possible
   * after a check before the run or the content check), its next time runs, or a watch's next check.
   */
  readonly notRunWaits: string;
  readonly notRunWaitsCheck: string;
  readonly notRunSkipped: string;
  readonly notRunWatchNext: string;
  /** A watch's first check, which has no last one to compare against. */
  readonly notRunWatchFirst: string;
  /** A one-shot due again later; `when` as {@link resetWhen} says it. */
  notRunRetryAt(when: string): string;
  /** A run started by hand: its schedule stays as it was, and the owner starts it again. */
  readonly notRunByHand: string;
  /** A webhook event's run stopped inside it: the event is not run again, and the way out. */
  readonly notRunEventNotAgain: string;
  /** A one-shot stopped inside its run after it picked up an answer: it ends, as a new start would not carry the answer. */
  readonly notRunEndsAnswer: string;
  /** A one-shot the content check stopped inside its run: it ends, as the same text would be refused again. */
  readonly notRunEndsContent: string;
  /**
   * Recorded spend leaves less under a cap than a run of this kind is given: `need` is what it
   * reserves (`atLeast` false: "up to") or the least a run is started with (`atLeast` true).
   */
  capTooSmall(cap: 'daily' | 'monthly', limit: string, left: string, need: string, atLeast: boolean): string;
  /** Only other runs in flight hold the rest of the cap, and have since `since`. */
  waitingForOthers(since: string): string;
  /** The close of a wait for other runs: no advice, as nothing tells a hung run from a long one. */
  readonly waitingNext: string;
  /** The content check did not pass the run's task (or a watched page) to the model. */
  readonly contentRefused: string;
  readonly contentNextTask: string;
  readonly contentNextWatch: string;
  /** Where a self-hosted owner finds the reason a check gave: the instance's own log. */
  readonly logNamesReason: string;
  /** A time after a preposition ("Next try …", "seit …"): today, tomorrow or on a date, each with its zone. */
  resetToday(time: string): string;
  resetTomorrow(time: string): string;
  resetOn(date: string, time: string): string;
  /** A past date after "since" ("Waiting since June 12 at …"): English takes no "on" there. */
  sinceOn(date: string, time: string): string;
}

/** The sentence that marks a watch's analysis as the page's, unchecked (U-499). */
const WATCH_SUMMARY_MARK = { en: 'Summary of the page, not checked by lynox:', de: 'Zusammenfassung der Seite, nicht von lynox geprüft:' } as const;

/** Every character Unicode counts as a line break: CR, LF, VT, FF, NEL, U+2028 and U+2029. */
const LINE_BREAK = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/;
const LINE_BREAKS = /[\r\n\v\f\u0085\u2028\u2029]+/g;

/** A watch's address on one line: a stored address can carry a line break, which `new URL()` drops. */
function addressLine(url: string): string {
  return url.replace(LINE_BREAKS, ' ');
}

/** The first `n` UTF-16 units of `s`, without leaving half of a character that takes two. */
function cutAt(s: string, n: number): string {
  const cut = s.slice(0, Math.max(0, n));
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The seed of a watch's escalation thread, in the notices' language: model context, which the
 * owner also reads as lynox's bubble. The analysis is a model's summary of a page someone else controls, so it stands
 * below a sentence that says so, as a quote: every line of it starts with `> `, an empty one is
 * `>`, so no line of the page's summary reads as lynox's own words (U-499). Line breaks at the
 * end are left out, so the quote does not end in an empty line.
 */
export function watchChangedSeed(notices: Pick<WorkerNotices, 'watchSeedLead'>, url: string, analysis: string): string {
  const quoted = analysis.replace(/[\s\u0085]+$/u, '').split(LINE_BREAK)
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n');
  return `${notices.watchSeedLead(url)}\n\n${quoted}`;
}

/**
 * A watch's push: the lead and the marking sentence whole, then as much of the analysis as fits
 * the push (`PUSH_BODY_MAX`). Only when the whole does not fit is anything cut: first an address
 * too long to leave the analysis a few characters, then the analysis; never the sentence.
 */
function watchChangedPush(url: string, analysis: string, lead: (url: string) => string, mark: string): string {
  const headOf = (u: string): string => `${lead(u)} ${mark}\n\n`;
  const line = addressLine(url);
  let head = headOf(line);
  if (head.length + analysis.length <= PUSH_BODY_MAX) return `${head}${analysis}`;
  const room = PUSH_BODY_MAX - 1;
  // Leave the analysis at least a few characters: a push that is only the lead says nothing new.
  const keep = 20;
  if (head.length > room - keep) {
    const over = head.length - (room - keep);
    head = headOf(`${cutAt(line, line.length - over - 1)}…`);
  }
  const full = `${head}${analysis}`;
  return full.length <= PUSH_BODY_MAX ? full : `${cutAt(full, room)}…`;
}

/**
 * A title as it goes between quotes in a turn the model reads: without the characters that close
 * a quote or start a line, so a title cannot end its quote and go on as the turn's own words.
 * A line is started by every character Unicode counts as a line break: CR, LF, VT, FF, NEL,
 * U+2028 and U+2029.
 * A title is set by the model or a delegated session and may carry text someone else wrote.
 */
export function inQuotes(title: string): string {
  return title.replace(/["\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033\uFF02]/g, "'").replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ');
}

/** The workflow statuses a notice names; any other, `unknown` included, is left out rather than quoted raw. */
const NAMED_WORKFLOW_STATUS: ReadonlySet<string> = new Set(['failed', 'rejected']);
const DE_WORKFLOW_STATUS: Readonly<Record<string, string>> = Object.freeze({
  failed: 'fehlgeschlagen',
  rejected: 'abgelehnt',
});

/** The sentence a check before the run and the content check share for the instance's log. */
const EN_LOG_NAMES_REASON = 'The lynox server log names the reason.';
const DE_LOG_NAMES_REASON = 'Den Grund nennt das lynox-Server-Log.';

/** How a run ended, as its class only (`MemberEnd`): the start of every grant's fixed run-end sentence. */
const EN_RUN_ENDS: Readonly<Record<MemberEnd, string>> = Object.freeze({
  finished: 'The run finished.',
  stopped: 'The run was stopped.',
  cost: 'The run reached its cost ceiling and stopped.',
  turns: 'The run reached its turn limit and stopped.',
  unanswered: 'A question of the run went unanswered, so it ended.',
  failed: 'The run failed.',
  timeout: 'The run exceeded its time limit and was cut off.',
  interrupted: 'The run was interrupted.',
  ended: 'The run ended.',
});
const DE_RUN_ENDS: Readonly<Record<MemberEnd, string>> = Object.freeze({
  finished: 'Der Lauf ist fertig.',
  stopped: 'Der Lauf wurde gestoppt.',
  cost: 'Der Lauf hat seine Kostengrenze erreicht und ist angehalten.',
  turns: 'Der Lauf hat sein Rundenlimit erreicht und ist angehalten.',
  unanswered: 'Eine Frage des Laufs blieb unbeantwortet, darum ist er beendet.',
  failed: 'Der Lauf ist fehlgeschlagen.',
  timeout: 'Der Lauf hat sein Zeitlimit überschritten und wurde abgebrochen.',
  interrupted: 'Der Lauf wurde unterbrochen.',
  ended: 'Der Lauf ist beendet.',
});

/** The plan named as a sentence's object while its name is withheld (U-771). */
const EN_WITHHELD_IN_SENTENCE = 'the plan (name hidden for now)';
const DE_WITHHELD_IN_SENTENCE = 'den Plan (Name vorerst verborgen)';

/** Where the owner changes the limit per run: the field's label in the limits settings. */
const EN_RUN_LIMIT_NEXT = 'You can change it under Settings → Limits, in the field “Per conversation or run”.';
const DE_RUN_LIMIT_NEXT = 'Ändern lässt sie sich unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.';

const EN: WorkerNotices = Object.freeze({
  consentManyTitle: (count: number) => `⏸ ${String(count)} scheduled actions are waiting for your confirmation`,
  consentManyBody: 'They came due and have not run. Review each one under Automation › Triggers before you confirm it.',
  consentOneTitle: '⏸ A scheduled action is waiting for your confirmation',
  consentOneBody: (title: string | null, outside: boolean) =>
    `It came due and has not run.${outside ? ' It was set up after reading content from outside.' : ''} Review ${title === null ? EN_WITHHELD_IN_SENTENCE : `“${title}”`} under Automation › Triggers before you confirm it.`,
  failed: (message: string) => `Task failed: ${message}`,
  workflowRefUnresolved: (step: number) => `Step ${String(step)} of this workflow uses the result of a step it does not read, so the workflow did not run. Ask lynox in a chat to fix that step.`,
  workflowStepIdReserved: (step: number) => `Step ${String(step)} of this workflow has a name lynox uses for something else, so the workflow did not run, and it will not run until that step is renamed or removed. Ask lynox in a chat to rename that step.`,
  workflowConfirmedAgainScheduled: 'This workflow was confirmed again while a run was starting, so that run did not start. The next scheduled run uses the new confirmation. You don\'t need to do anything.',
  workflowConfirmedAgainOnce: 'This workflow was confirmed again while a run was starting, so that run did not start, and it will not be tried again. The owner of this instance can schedule it again.',
  workflowConfirmedAgainEvent: 'This workflow was confirmed again while a run was starting, so that run did not start. The next event starts it with the new confirmation.',
  stoppedWith: (message: string) => `Stopped on your instruction: ${message}`,
  stopped: 'Stopped on your instruction.',
  memberEndForMandates: (end: MemberEnd) => `${EN_RUN_ENDS[end]} It was not allowed to use one of the connections, so its result may be incomplete. Contact the owner of this instance.`,
  runEndForMandates: (end: MemberEnd) => `${EN_RUN_ENDS[end]} Only the owner of this instance gets the result.`,
  titleWithNote: (name: string) => `With a note: ${name}`,
  unsharedChatPlan: 'Plan from an unshared chat',
  chipRunAgain: 'Run again',
  chipRetry: 'Retry',
  chipExplain: 'Explain',
  chipDetails: 'Details',
  containedResult: 'This run may have read data from your connected shop, so this notification leaves out its result. Open the chat to read it.',
  containedQuestion: 'A question is waiting in the chat. This run may have read data from your connected shop, so this notification leaves out the question and its options. Open the chat to answer it.',
  containedQuestionInquiry: 'A question is waiting in the chat.',
  workflowIncomplete: (title: string, status: string | undefined) =>
    `Your scheduled workflow "${inQuotes(title)}" didn't complete${status !== undefined && NAMED_WORKFLOW_STATUS.has(status) ? ` (status: ${status})` : ''}.`,
  helperPlanFailedTitle: (by: ShownMandate | undefined) => by === undefined
    ? '✗ A plan someone you let in set up did not complete'
    : by.changed ? `✗ A plan changed by ${by.address} did not complete` : `✗ A plan set up by ${by.address} did not complete`,
  helperWorkflowIncomplete: (status: string | undefined) =>
    `A scheduled workflow that someone you let in set up or changed didn't complete${status !== undefined && NAMED_WORKFLOW_STATUS.has(status) ? ` (status: ${status})` : ''}. Its name and its errors are left out here, because they can contain text from that person or from outside.`,
  helperWatchTitle: (by: ShownMandate | undefined) => by === undefined
    ? '🔍 A page someone you let in set a watch on has changed'
    : by.changed ? `🔍 A watch changed by ${by.address} reports a changed page` : `🔍 A page ${by.address} set a watch on has changed`,
  helperWatchChanged: 'A page that someone you let in set a watch on has changed. Its address and the summary are left out here, because that person chose the page. The watch is under Automation → Triggers.',
  helperWatchChangedPush: 'A page that someone you let in set a watch on has changed. Its address and the summary are left out here, because that person chose the page. The watch is under Automation → Triggers.',
  watchChangedForSetterTitle: '\uD83D\uDD0D Watched page changed',
  watchChangedForSetter: 'A page you set a watch on has changed. Only the owner of this instance gets its address and the summary.',
  reportOpener: RUN_REPORT_OPENER.en,
  questionOpener: RUN_QUESTION_OPENER.en,
  questionFrom: (title: string) => `From your scheduled workflow "${inQuotes(title)}":`,
  helperQuestionTitle: (by: ShownMandate | undefined) => by === undefined
    ? 'A plan someone you let in set up has a question'
    : by.changed ? `A plan changed by ${by.address} has a question` : `A plan set up by ${by.address} has a question`,
  helperQuestionFrom: 'From a scheduled workflow that someone you let in set up or changed. Its name is left out here, because it can contain text from that person:',
  questionFromUnshared: 'From one of your scheduled workflows. It comes from a chat that is not shared with you, so its name is left out here:',
  failedUnshared: 'The run failed. Its error is left out here, because it can come from a chat that is not shared with you.',
  stoppedUnshared: 'The run was stopped.',
  resultLeftOutUnshared: 'Its result is left out here, because it can come from a chat that is not shared with you.',
  budgetCut: (kind: 'cost' | 'turns', value: string) =>
    `Stopped at the ${kind === 'cost' ? `cost ceiling of ${value}` : `turn limit of ${value}`} with work still pending.`,
  budgetCutWayOut: 'Running it again can stop at the same point. Ask lynox in the chat to split the task into smaller plans.',
  budgetCutWaitWayOut: (caps: readonly BudgetCapName[], canRaise: boolean, own = false) => {
    // One named budget: a raised cap holds for the next run, so the sentence says to start again now.
    const raiseNow = canRaise ? ', or raise it under Settings → Limits and start it again now.' : '.';
    if (caps.length === 1 && caps[0] === 'daily') return `${own ? 'Your own daily budget' : 'The daily AI budget'} was nearly used up. Start the run again tomorrow${raiseNow}`;
    if (caps.length === 1 && caps[0] === 'monthly') return `${own ? 'Your own monthly budget' : 'The monthly AI budget'} was nearly used up. Start the run again next month${raiseNow}`;
    const raise = canRaise ? ', or once you raise it under Settings → Limits.' : '.';
    return `${own ? 'Your own daily or monthly budget' : 'The daily or monthly AI budget'} was nearly used up. Start the run again once the budget allows it: the daily budget the next day, the monthly budget the next month${raise}`;
  },
  errorLabel: 'Error:',
  affectedStepsLabel: 'Affected steps:',
  writesLabel: 'Writes:',
  stepReported: (stepId: string) => `Step "${stepId}" reported that it could not complete its task.`,
  stepReportedItem: (stepId: string) => `- ${stepId}: reported that it could not complete its task.`,
  reportedReasonWhere: 'You can ask here for the reason the step gave; it is kept in the run\'s record.',
  unnamedStep: (position: number | undefined) => (position === undefined ? 'A step' : `Step ${String(position)}`),
  stepReportedUnnamed: (position: number | undefined) => `${position === undefined ? 'A step' : `Step ${String(position)}`} reported that it could not complete its task.`,
  stepFailedUnnamed: (position: number | undefined) => `${position === undefined ? 'A step' : `Step ${String(position)}`} failed.`,
  stepDeclinedUnnamed: (position: number | undefined) => `${position === undefined ? 'A step' : `Step ${String(position)}`} was declined at its approval.`,
  reportedReasonsWhere: 'You can ask here for the reasons the steps gave; they are kept in the run\'s record.',
  stepFailed: (stepId: string) => `Step "${stepId}" failed.`,
  stepFailedItem: (stepId: string) => `- ${stepId}: failed.`,
  stepDeclined: (stepId: string) => `Step "${stepId}" was declined at its approval.`,
  stepDeclinedItem: (stepId: string) => `- ${stepId}: was declined at its approval.`,
  runFailed: 'The run failed.',
  errorWhere: 'You can ask here for the error; it is kept in the run\'s record.',
  errorsWhere: 'You can ask here for the errors; they are kept in the run\'s record.',
  errorsAndReasonWhere: 'You can ask here for the errors and for the reason a step gave; both are kept in the run\'s record.',
  errorsAndReasonsWhere: 'You can ask here for the errors and for the reasons the steps gave; both are kept in the run\'s record.',
  declinedWhere: 'You can ask here for the reason it was declined; it is kept in the run\'s record.',
  errorsAndDeclinedWhere: 'You can ask here for the errors and the reasons for declining; they are kept in the run\'s record.',
  workflowRef: (runId: string | undefined, workflowId: string | undefined) => runId
    ? `(run ${runId}${workflowId ? ` · workflow ${workflowId}` : ''})`
    : (workflowId ? `(workflow ${workflowId})` : ''),
  workflowReadRefused: ({ only, scheduled, chatAsks, release }: { readonly only: boolean; readonly scheduled: boolean; readonly chatAsks: boolean; readonly release?: 'one' | 'many' }) => (chatAsks
    ? 'A step did not read a page. lynox needed your yes for that, and this run could not ask you. lynox asks like this when a workflow, or the chat it was made in, has read content from outside, even if the address is in the workflow.\n\nWhich website the page is on is shown under Automation › Triggers.'
    : 'A step did not read a page. lynox left it out because the workflow, or the chat it was made in, has read content from outside. This also applies if the address is in the workflow. For this workflow lynox does not ask, not even in the chat.\n\nWhich website the page is on is shown under Automation › Triggers.')
    + (scheduled ? ` There you can also pause the schedule. Until the workflow leaves the page out${chatAsks && release !== undefined ? ' or lynox may read it' : ''}, you get this message after every such run.` : '')
    // Only in the owner's own run: a release lets another person's runs read without asking too.
    + (chatAsks && release === 'one' ? '\n\nThe step reads through a saved API connection you set up. You can release it under Settings → API connections with “Allow reading without asking”. Later runs then read through it without asking.' : '')
    + (chatAsks && release === 'many' ? '\n\nThe workflow reads through saved API connections you set up. You can release them under Settings → API connections with “Allow reading without asking”. Later runs then read through them without asking.' : '')
    + (chatAsks ? ' If you start the workflow in the chat, lynox can ask you. A yes there does not count for the scheduled runs.' : '')
    + (only ? '' : '\n\nThe run also reported a failure, which can be about this page or about something else.'),
  workflowReadRefusedPush: ({ only, chatAsks }: { readonly only: boolean; readonly chatAsks: boolean }) => (chatAsks
    ? 'A step did not read a page: lynox needed your yes, and this run could not ask you.'
    : 'A step did not read a page. lynox left it out.')
    + (only ? '' : ' There was also an error.')
    + ' What you can do is in the notice in lynox.',
  workflowOverwriteHeld: 'A step did not overwrite existing table rows. That needed your yes, and this run could not ask you. The tables are listed under Automation → Triggers.',
  workflowOverwriteHeldLimitStopped: 'A spending limit also stopped the run. lynox does not make up the remaining steps. You can change the limits under Settings → Limits.',
  workflowReadRefusedReply: (ref: string) => `Reply here if you want to change the workflow, for example so that it leaves this page out. I have this run loaded${ref ? ` ${ref}` : ''}.`,
  taskReadRefusedOwnerReport: 'The run did not read a page. In runs for a person with access, lynox reads no page that would need a yes, and does not ask for one. That is why only the owner of this instance gets this run\'s report.',
  taskReadRefusedNoAnswer: (ownerAsked: boolean) => ownerAsked
    ? 'The run did not read a page: it needed your yes, and a scheduled run cannot ask. Its answer is in the chat, not here, as it can name the page. To have the page read, ask lynox in the chat.'
    : 'The run did not read a page: in runs for a person with access, lynox reads no page that would need a yes. Its answer is in the chat, not here, as it can name the page.',
  workflowReply: (ref: string) => `Reply here and I'll help you fix it. I have this run loaded${ref ? ` ${ref}` : ''}.`,
  reminderTitle: 'Reminder',
  interrupted: 'lynox restarted while this run was in progress. It is recorded as interrupted and does not continue by itself, so that nothing it already did happens twice. Check what it already did, and start it again if needed.',
  confirmationSkipped: 'This scheduled action needs your confirmation before it runs without you. It was skipped. Confirm it under Automation › Triggers.',
  workflowCompleted: (runId: string | undefined) => `Workflow completed (run ${runId ?? 'unknown'})`,
  workflowGone: (workflowId: string | undefined) =>
    `${workflowId !== undefined ? `Workflow ${workflowId} no longer exists` : 'This plan\'s workflow no longer exists'}, so the run was skipped. Delete the plan under Automation › Triggers if you no longer need it.`,
  eventRunFailed: EVENT_RUN_FAILED_EN,
  eventReason: (stored: string) => stored,
  eventLimitsWay: EVENT_LIMITS_WAY_EN,
  eventLimitsSupport: 'The limit is set for this instance. To change it, write to support@lynox.ai.',
  eventRunLimitWay: EVENT_RUN_LIMIT_WAY_EN,
  eventsNotRun: (count: number, why: string) => count === 1 ? `An event was not run: ${why}` : `${String(count)} events were not run: ${why}`,
  eventOutcomeUnknown: EVENT_OUTCOME_UNKNOWN,
  webhookAlarm: (failures: number) =>
    `Within one hour, ${failures === 1 ? '1 delivery' : `${String(failures)} deliveries`} failed the signature check and no new delivery passed it. More under Automation → Triggers.`,

  mandateUnstamped: MANDATE_UNSTAMPED_RESULT,
  planAuthorsUnreadable: 'Could not read who set up the workflow this schedule runs, so it did not run.',
  planEnded: PLAN_ENDED_RESULT,
  planOfAnother: PLAN_OF_ANOTHER_RESULT,
  planRunUnrecorded: PLAN_RUN_UNRECORDED_RESULT,
  unknownEffect: (effect: string) => `Unknown trigger effect '${effect}' — skipped`,
  slotLockedSwitchedOff: 'This trigger was switched off. Switch it on again under Automation → Triggers once that tier has a model.',
  slotLocked: (tier: string) => `Not run: the ${TIER_EN[tier] ?? tier} tier has a saved model that this version of lynox does not know. Nothing runs until you choose "Custom" under Settings → LLM Provider → Model per tier and pick a model for that tier.`,
  resumedRunNotContained: (provisioned: boolean) => provisioned
    ? `${RESUMED_RUN_NOT_CONTAINED} If it stops the same way again, write to support@lynox.ai.`
    : `${RESUMED_RUN_NOT_CONTAINED} If it stops the same way again, the lynox server log names the cause.`,
  watchChanged: (url: string, analysis: string) => watchChangedPush(url, analysis, (u) => `${u} changed.`, WATCH_SUMMARY_MARK.en),
  watchSeedLead: (url: string) => `A page you set a watch on has changed: ${addressLine(url)}. ${WATCH_SUMMARY_MARK.en}`,
  watchFetchFailed: (url: string, cause: WatchFetchCause) => `The watched page ${url} could not be read: ${watchFetchReasonEn(cause)}`,
  watchFetchReason: (cause: WatchFetchCause) => watchFetchReasonEn(cause),
  watchPolicyRefused: (reason: WatchPolicyReason, alsoHttps: boolean) => withWayOut('The watched page was not read:', watchPolicyWordsEn(reason, alsoHttps)),
  notRunTitle: (title: string) => `${title} did not run`,
  runLimitTooLow: (limit: string, need: string) => `The limit per run of ${limit} is too low for the first step of this workflow (up to ${need}).`,
  limitStopLead: (limit: 'run' | 'daily' | 'monthly', n: number, total: number, cap: string) =>
    `Stopped after step ${String(n)} of ${String(total)}: the next step would have gone over ${limit === 'run' ? 'the limit per run' : limit === 'daily' ? 'the daily budget' : 'the monthly budget'} of ${cap}.`,
  limitStopKept: (n: number, spent: string) => `Up to then the run cost ${spent}. The result of step ${String(n)} is kept, lynox does not catch up on the other steps.`,
  limitStopRunNext: EN_RUN_LIMIT_NEXT,
  limitStopTitle: (title: string, n: number) => `${title} stopped at the limit after step ${String(n)}`,
  planNameWithheld: 'A plan (name hidden for now)',
  planNameWithheldInSentence: EN_WITHHELD_IN_SENTENCE,
  eventReasonWithheld: 'this message does not show the reason.',
  eventReasonWithheldOnPage: 'lynox does not show the reason here, because it can contain text from outside lynox.',
  capReached: (cap: 'daily' | 'monthly', limit: string, spent: string) => cap === 'daily'
    ? `The daily budget of ${limit} is reached (today ${spent}).`
    : `The monthly budget of ${limit} is reached (this month ${spent}).`,
  periodStarts: (cap: 'daily' | 'monthly', at: ResetAt) => `A new ${cap === 'daily' ? 'day' : 'month'} starts ${
    at.day === 'today' ? `today at ${at.time}` : at.day === 'tomorrow' ? `tomorrow at ${at.time}` : `on ${at.date} at ${at.time}`}.`,
  capUnverifiable: 'lynox can\'t check spending right now, so it starts no run.',
  holdExhausted: 'Nothing is left of the AI budget for this run right now. If another task is running, some may be free again once it has finished; otherwise buy a credit pack or wait for your next billing period.',
  capNextSelf: 'You can change the limit under Settings → Limits.',
  ownCapReached: (cap: 'daily' | 'monthly', limit: string, spent: string) => cap === 'daily'
    ? `Your own daily budget of ${limit} is reached; today ${spent}.`
    : `Your own monthly budget of ${limit} is reached; this month ${spent}.`,
  ownCapNext: 'You can change it under Settings → Limits.',
  capRestart: 'Restart lynox.',
  capSupportIfStays: 'If it stays, write to support@lynox.ai.',
  hookBlocked: (managed: boolean) => managed
    ? 'A check before the start did not let the run begin. If it stays, write to support@lynox.ai.'
    : `A check before the start did not let the run begin. ${EN_LOG_NAMES_REASON}`,
  notRunWaits: 'The run stays due and starts as soon as the budget allows.',
  notRunWaitsCheck: 'The run stays due and starts as soon as a start is possible.',
  notRunSkipped: 'This time is skipped; the next one runs as scheduled.',
  notRunWatchNext: 'The next check runs as scheduled and reports what changed since the last one.',
  notRunWatchFirst: 'The first check runs at the next time as scheduled.',
  notRunRetryAt: (when: string) => `Next try ${when}.`,
  notRunByHand: 'The schedule stays as it was. Start again by hand as soon as a start is possible.',
  notRunEventNotAgain: 'lynox does not run this event again; later events run as usual. If it should have changed something, make that change by hand or ask lynox in a chat.',
  notRunEndsAnswer: 'The task ends here because the answer to its question no longer reached the run. Tap “Run now” once the reason above no longer applies. The task then starts from the beginning and asks its question again.',
  notRunEndsContent: 'lynox does not try again, because the same text would be refused again. Once you have changed it, tap “Run now”.',
  capTooSmall: (cap: 'daily' | 'monthly', limit: string, left: string, need: string, atLeast: boolean) => cap === 'daily'
    ? `Only ${left} of the daily budget of ${limit} is left today, too little for a run of this kind (${atLeast ? 'at least' : 'up to'} ${need}).`
    : `Only ${left} of the monthly budget of ${limit} is left this month, too little for a run of this kind (${atLeast ? 'at least' : 'up to'} ${need}).`,
  waitingForOthers: (since: string) => `Waiting since ${since} for other runs, which hold the rest of the budget.`,
  waitingNext: 'Runs once the other runs end.',
  contentRefused: 'The content check did not pass the task on to the model.',
  contentNextTask: 'Check the task\'s text under Automation → Triggers.',
  contentNextWatch: 'The content of the watched page was refused.',
  logNamesReason: EN_LOG_NAMES_REASON,
  resetToday: (time: string) => `today at ${time}`,
  resetTomorrow: (time: string) => `tomorrow at ${time}`,
  resetOn: (date: string, time: string) => `on ${date} at ${time}`,
  sinceOn: (date: string, time: string) => `${date} at ${time}`,
});

/** A resumed run whose new chat could not be contained, in English (ux U-089). */
export function resumedRunNotContained(provisioned: boolean = isProvisionedInstance()): string {
  return EN.resumedRunNotContained(provisioned);
}

/**
 * The German sentence for each stored English reason of an event (ux Rest-P). Built on first use,
 * not at load, like `bulk-notices.ts`'s table: the constants of `plan-pause.ts` are read then.
 */
let deEventReasons: Readonly<Record<string, string>> | undefined;
function deEventReason(stored: string): string {
  const own = deEventReasonTable()[stored];
  if (own !== undefined) return own;
  const limitStep = eventLimitStoppedStep(stored);
  if (limitStep !== undefined) {
    return `Ein Lauf zu einem Ereignis hat ${limitStep === null ? 'nach einigen Schritten' : `nach Schritt ${String(limitStep)}`} an einem Ausgabenlimit angehalten. Die fertigen Schritte behalten ihr Ergebnis. Die übrigen Schritte dieses Ereignisses holt lynox nicht nach. ${EVENT_LIMITS_WAY_DE} Der Trigger bleibt an.`;
  }
  const workflowId = firstRunUnconfirmedId(stored);
  if (workflowId !== undefined) {
    return `Workflow „${saidWorkflowId(workflowId)}“ ist vor dem ersten Lauf noch nicht bestätigt; der Auslöser ist darum aus. Plane den Workflow in der Bibliothek ein und schalte den Auslöser wieder ein.`;
  }
  const stampId = webhookAwaitsStampId(stored);
  if (stampId !== undefined) {
    return `Workflow „${saidWorkflowId(stampId)}“ wartet darauf, dass du seine Schritte prüfst; der Auslöser ist darum aus. Prüf die Schritte unter Automation → Workflows, bestätige sie und schalte den Auslöser wieder ein.`;
  }
  const modeId = eventModeRefusedId(stored);
  if (modeId !== undefined) {
    return `Workflow „${saidWorkflowId(modeId)}“ kann mehr als eine Antwort brauchen, und bei einem Lauf durch ein Ereignis gibt sie niemand. Bitte lynox im Chat, ihn ohne Rückfragen umzubauen.`;
  }
  return stored;
}

/**
 * Whether an event's stored reason is one of lynox's own sentences (with at most a workflow's
 * generated id in it), and so may be told: any other text can be a run's or a third party's.
 */
export function isOwnEventReason(stored: string): boolean {
  return deEventReasonTable()[stored] !== undefined || eventLimitStoppedStep(stored) !== undefined || firstRunUnconfirmedId(stored) !== undefined
    || webhookAwaitsStampId(stored) !== undefined || eventModeRefusedId(stored) !== undefined;
}

/**
 * Whether the owner may start an ended event again by hand: a failed one that kept its values,
 * unless the owner stopped its run, which said it does not run again, or deleted the chat it ran in,
 * or its values cannot be read with this instance's key, so it would only fail again.
 */
export function eventRunsAgain(state: 'failed' | 'dropped', stored: string | null, hasValues: boolean): boolean {
  return state === 'failed' && hasValues && stored !== EVENT_STOPPED && stored !== CHAT_DELETED_RESULT && stored !== EVENT_VALUES_UNREADABLE;
}

/**
 * The period cap that holds back a start by hand of an event a spending limit ended: the month's
 * while it is reached (it outlasts the day's), else the day's, else none. While it is reached a new
 * run does not begin (the runner refuses it before its first step), so the page says when the event
 * can be started again instead of offering a start that does nothing. An event any other reason
 * ended is not held here, and neither is one the limit per run stopped while no period cap is
 * reached: that limit has no period to wait for, and its start by hand is told however it ends
 * (`WorkerLoop.startedByHand`).
 */
export function eventRerunHeldBy(stored: string | null, reached: { readonly daily: boolean; readonly monthly: boolean }): 'daily' | 'monthly' | null {
  if (stored === null || (stored !== EVENT_CAP_NOT_STARTED && eventLimitStoppedStep(stored) === undefined)) return null;
  if (reached.monthly) return 'monthly';
  if (reached.daily) return 'daily';
  return null;
}

/**
 * Whether an event's stored reason names a change to the workflow before it can run: its workflow
 * used an event value outside a step's task text, or asks a question. A start by hand reads the
 * workflow as it is then, so the page says the event can be started once that is changed.
 */
export function eventRunsAgainAfterChange(stored: string | null): boolean {
  return stored !== null && (stored.startsWith(EVENT_MAPPING_REFUSED) || stored === WEBHOOK_ASKS_RESULT);
}

/**
 * Which limit an event's stored reason says held it back, for the line under it on the trigger's
 * page: `run` when only the limit per run can let it through (that limit never lets it through
 * again by itself, only a change to it does), `period` for a spending limit that can (a daily or
 * monthly cap, or a limit stop whose kind was not recorded), null for any other reason. An event
 * that no budget was free for is not named here: that is not a limit of the owner's.
 */
export function eventRetryLimit(stored: string | null, limitKind: 'run' | 'daily' | 'monthly' | null): 'period' | 'run' | null {
  if (stored === null) return null;
  if (stored === EVENT_RUN_LIMIT_NOT_STARTED) return 'run';
  if (stored === EVENT_CAP_NOT_STARTED) return 'period';
  if (eventLimitStoppedStep(stored) === undefined) return null;
  return limitKind === 'run' ? 'run' : 'period';
}

/**
 * Whether a start by hand of an event runs steps again that had already finished: a run a limit
 * stopped after a named step. A start by hand begins at step 1 (`InboundEventStore.requeueFailed`
 * keeps no point to resume from), so those steps run again.
 */
export function eventRerunRepeatsSteps(stored: string | null): boolean {
  return stored !== null && typeof eventLimitStoppedStep(stored) === 'number';
}

/**
 * A stored reason of lynox's own as {@link WorkerNotices.eventReason} says it. A run the limit per
 * run did not let start names the field as stored where the owner changes that limit there; support
 * where the plan sets it, and no way out where the environment does (`capWay`). Any other reason is
 * said as it is.
 */
export function eventReasonSaid(notices: WorkerNotices, stored: string, runLimitWayOut: CapWay | undefined): string {
  const said = notices.eventReason(stored);
  if (stored !== EVENT_RUN_LIMIT_NOT_STARTED || runLimitWayOut === undefined || runLimitWayOut === 'settings') return said;
  return said.replace(` ${notices.eventRunLimitWay}`, runLimitWayOut === 'support' ? ` ${notices.eventLimitsSupport}` : '');
}

/**
 * An ended event's stored reason as the trigger's page shows it, by the rule the push follows:
 * lynox's own sentences in the owner's language, a mapping refusal by its sentence only, and any
 * other text, which can hold a run's error with a third party's words, not at all. A failed run
 * then reads as the run that did not complete, a dropped event as a reason not shown.
 */
export function shownEventReason(notices: WorkerNotices, state: 'failed' | 'dropped', stored: string | null, opts?: { limitsWay?: 'settings' | 'support' | 'none' }): string | null {
  if (stored === null) return null;
  // A drop, and a run that did not start, as the push groups them: any of lynox's own sentences.
  if (state === 'dropped' || EVENT_NOT_STARTED_REASONS.has(stored)) {
    return isOwnEventReason(stored) ? eventReasonSaid(notices, stored, opts?.limitsWay) : notices.eventReasonWithheldOnPage;
  }
  // A spending limit's stop, after a numbered step or without one: the parser takes only the exact
  // sentence. Its way out is the caller's (`limitsWay`): the settings, as stored; support, where the
  // control plane set the limit; or none, where nothing on the instance changes it, or where the line
  // under a held event already names it, so the block neither says it twice nor contradicts it.
  // Before the fixed set below, which holds the form without a step too.
  if (eventLimitStoppedStep(stored) !== undefined) {
    const said = notices.eventReason(stored);
    const way = opts?.limitsWay ?? 'settings';
    if (way === 'settings') return said;
    return said.replace(` ${notices.eventLimitsWay}`, way === 'support' ? ` ${notices.eventLimitsSupport}` : '');
  }
  // A failed run: only the fixed set, since a run's error can be shaped like any pattern sentence.
  if (OWN_FAILURE_REASONS.has(stored)) return notices.eventReason(stored);
  if (stored.startsWith(EVENT_MAPPING_REFUSED)) return notices.eventReason(EVENT_MAPPING_REFUSED);
  return notices.eventReason(EVENT_RUN_FAILED_EN);
}

function deEventReasonTable(): Readonly<Record<string, string>> {
  return deEventReasons ??= Object.freeze({
    [NO_REASON_RECORDED]: 'kein Grund festgehalten',
    [EVENT_RUN_FAILED_EN]: DE_EVENT_RUN_FAILED,
    [EVENT_TRIGGER_NOT_LIVE]: 'Sein Auslöser nimmt keine Ereignisse an, darum laufen sie nicht. Sieh dir den Auslöser unter Automation → Trigger an.',
    [EVENT_SHOP_MOVED]: 'Das Ereignis kam von einem anderen Shop als dem, mit dem der Auslöser jetzt verbunden ist; darum lief es nicht.',
    [EVENT_VALUES_UNREADABLE]: 'Die Werte des Ereignisses liessen sich mit dem Schlüssel dieser Instanz nicht lesen; es lief nicht und läuft auch später nicht.',
    [EVENT_MAPPING_REFUSED]: 'Nicht ausgeführt: Ein Wert aus dem Ereignis bestimmt in diesem Workflow, womit ein Schritt läuft; erlaubt ist er nur im Aufgabentext. Ändere den Workflow oder bitte lynox im Chat, den Schritt zu finden. Dieses Ereignis läuft nicht mehr.',
    [EVENT_READ_REFUSED]: 'Ein Lauf zu einem Ereignis ist gescheitert: Er las eine Seite nicht, für die ein Ja nötig war (siehe Automation → Trigger). lynox wiederholt ihn nicht. Prüf, ob eine Änderung fehlt. Spätere Ereignisse können genauso scheitern.',
    [EVENT_READ_REFUSED_AND_FAILED]: 'Ein Lauf zu einem Ereignis ist gescheitert: Er las eine Seite nicht, für die ein Ja nötig war (siehe Automation → Trigger), und meldete ausserdem einen Fehler. lynox wiederholt ihn nicht. Prüf, ob eine Änderung fehlt.',
    [EVENT_READ_LEFT_OUT]: 'Ein Lauf zu einem Ereignis ist gescheitert: lynox hat eine Seite ausgelassen, die der Lauf lesen wollte (siehe Automation → Trigger). lynox wiederholt ihn nicht. Prüf, ob eine Änderung fehlt. Spätere Ereignisse können genauso scheitern.',
    [EVENT_READ_LEFT_OUT_AND_FAILED]: 'Ein Lauf zu einem Ereignis ist gescheitert: lynox hat eine Seite ausgelassen, die der Lauf lesen wollte (siehe Automation → Trigger), und der Lauf meldete ausserdem einen Fehler. lynox wiederholt ihn nicht. Prüf, ob eine Änderung fehlt.',
    [EVENT_OVERWRITE_HELD]: 'Ein Lauf zu einem Ereignis ist gescheitert: Er schrieb Zeilen nicht, für deren Überschreiben ein Ja nötig war (siehe Automation → Trigger). lynox wiederholt ihn nicht. Prüf, ob eine Änderung fehlt. Spätere Ereignisse können genauso scheitern.',
    [EVENT_HOLD_NOT_STARTED]: 'Kein KI-Budget war frei. lynox holt nichts nach. Ändere Nötiges selbst oder im Chat. Budget wird frei, wenn eine andere Aufgabe endet, mit einem Credit-Pack oder ab der nächsten Abrechnungsperiode.',
    [EVENT_CAP_NOT_STARTED]: 'Das tägliche oder monatliche KI-Budget war aufgebraucht. lynox holt nichts nach. Ändere Nötiges selbst oder im Chat. Spätere Ereignisse laufen wieder am nächsten Tag beziehungsweise im nächsten Monat.',
    [EVENT_HOOK_NOT_STARTED]: 'Eine Prüfung vor dem Start hat den Lauf nicht zugelassen. lynox holt nichts nach. Ändere Nötiges selbst oder im Chat.',
    [EVENT_RUN_LIMIT_NOT_STARTED]: `Die Grenze pro Lauf reichte nicht für den ersten Schritt dieses Workflows, darum hat er nichts getan. lynox holt diesen Lauf nicht nach. ${EVENT_RUN_LIMIT_WAY_DE}`,
    [WEBHOOK_ASKS_RESULT]: 'Nicht ausgeführt: Dieser Workflow stellt beim Laufen eine Frage, und ein Lauf durch ein Webhook-Ereignis kann nicht auf eine Antwort warten. Ändere den Workflow, damit er nicht fragt; dann laufen spätere Ereignisse, dieses nicht mehr.',
    [ACCESS_ENDED_RESULT]: 'Mittendrin angehalten: Der Zugang einer Person, die diesen Plan eingerichtet oder geändert hat, ist beendet.',
    [ACCESS_ENDED_PAUSED_RESULT]: 'Mittendrin angehalten: Der Zugang einer Person, die diesen Plan eingerichtet oder geändert hat, ist beendet. Der Plan ist pausiert, bis der Inhaber dieser Instanz ihn unter Automation → Trigger mit „Übernehmen“ übernimmt.',
    [CHAT_DELETED_RESULT]: 'Angehalten, weil der Chat, in dem dieser Lauf stattfand, gelöscht wurde.',
    [MANDATE_UNSTAMPED_RESULT]: DE_MANDATE_UNSTAMPED,
    [PLAN_ENDED_RESULT]: DE_PLAN_ENDED,
    // Stored by the webhook receiver when it does not keep a delivery.
    [QUEUE_FULL_REASON]: `Der Auslöser hatte schon ${String(MAX_WAITING_EVENTS)} Ereignisse in der Warteschlange; was darüber hinaus kam, hat lynox nicht aufbewahrt. Prüf, ob dabei Änderungen fehlen.`,
    [SHOP_MISMATCH_REASON]: 'Die Lieferung nennt einen anderen Shop als die Verbindung des Auslösers. Prüf unter Automation → Trigger, mit welchem Shop er verbunden ist.',
  });
}

const DE_EVENT_RUN_FAILED = 'Der Lauf zu einem Ereignis wurde nicht fertig. lynox führt dieses Ereignis nicht noch einmal aus; spätere Ereignisse laufen wie gewohnt. Sollte es etwas ändern, prüf, ob das fehlt, und erledige es von Hand oder bitte lynox im Chat darum.';
const DE_MANDATE_UNSTAMPED = 'Diesen Zeitplan hat jemand eingerichtet oder geändert, dem du Zugang gegeben hast. Er läuft erst nach deiner Bestätigung unter Automation → Trigger; übersprungen.';
const DE_PLAN_ENDED = 'Diesen Zeitplan oder seinen Workflow hat jemand eingerichtet oder geändert, dessen Zugang beendet ist; darum läuft er nicht.';
const DE_RESUMED_RUN_NOT_CONTAINED = 'Der Chat dieses Laufs wurde vor deiner Antwort gelöscht; lynox konnte den neuen nicht gleich schützen. Deine Antwort blieb ungenutzt. Starte die Aufgabe neu.';

const DE: WorkerNotices = Object.freeze({
  consentManyTitle: (count: number) => `⏸ ${String(count)} geplante Aktionen warten auf deine Bestätigung`,
  consentManyBody: 'Sie waren fällig und sind nicht gelaufen. Prüf jede unter Automation → Trigger, bevor du sie bestätigst.',
  consentOneTitle: '⏸ Eine geplante Aktion wartet auf deine Bestätigung',
  consentOneBody: (title: string | null, outside: boolean) =>
    `Fällig, aber nicht gelaufen.${outside ? ' Eingerichtet, nachdem ein Lauf Inhalte von aussen gelesen hatte.' : ''} Prüf ${title === null ? DE_WITHHELD_IN_SENTENCE : `„${title}“`} unter Automation → Trigger, bevor du bestätigst.`,
  failed: (message: string) => `Aufgabe fehlgeschlagen: ${message}`,
  workflowRefUnresolved: (step: number) => `Schritt ${String(step)} dieses Workflows nutzt das Ergebnis eines Schritts, den er nicht liest. Darum lief der Workflow nicht. Bitte lynox im Chat, diesen Schritt zu reparieren.`,
  workflowStepIdReserved: (step: number) => `Schritt ${String(step)} dieses Workflows trägt einen Namen, den lynox für etwas anderes braucht. Darum lief der Workflow nicht, und er läuft erst wieder, wenn der Schritt anders heisst oder entfernt ist. Bitte lynox im Chat, diesen Schritt umzubenennen.`,
  workflowConfirmedAgainScheduled: 'Dieser Workflow wurde neu bestätigt, während ein Lauf startete. Darum ist dieser Lauf nicht gestartet. Der nächste geplante Lauf nutzt die neue Bestätigung. Du musst nichts tun.',
  workflowConfirmedAgainOnce: 'Dieser Workflow wurde neu bestätigt, während ein Lauf startete. Darum ist dieser Lauf nicht gestartet, und er wird nicht wiederholt. Neu einplanen kann ihn der Inhaber dieser Instanz.',
  workflowConfirmedAgainEvent: 'Dieser Workflow wurde neu bestätigt, während ein Lauf startete. Darum ist dieser Lauf nicht gestartet. Das nächste Ereignis startet ihn mit der neuen Bestätigung.',
  stoppedWith: (message: string) => `Auf deine Anweisung gestoppt: ${message}`,
  stopped: 'Auf deine Anweisung gestoppt.',
  memberEndForMandates: (end: MemberEnd) => `${DE_RUN_ENDS[end]} Eine Verbindung durfte er nicht nutzen, darum kann sein Ergebnis unvollständig sein. Wende dich an den Inhaber dieser Instanz.`,
  runEndForMandates: (end: MemberEnd) => `${DE_RUN_ENDS[end]} Das Ergebnis bekommt nur der Inhaber dieser Instanz.`,
  titleWithNote: (name: string) => `Mit Hinweis: ${name}`,
  unsharedChatPlan: 'Plan aus einem nicht geteilten Chat',
  chipRunAgain: 'Erneut ausführen',
  chipRetry: 'Erneut versuchen',
  chipExplain: 'Erklären',
  chipDetails: 'Details',
  containedResult: 'Dieser Lauf hat möglicherweise Daten aus deinem verbundenen Shop gelesen, deshalb lässt diese Benachrichtigung sein Ergebnis weg. Öffne den Chat, um es zu lesen.',
  containedQuestion: 'Im Chat wartet eine Frage. Dieser Lauf hat möglicherweise Daten aus deinem verbundenen Shop gelesen, deshalb lässt diese Benachrichtigung die Frage und ihre Antwortmöglichkeiten weg. Öffne den Chat, um sie zu beantworten.',
  containedQuestionInquiry: 'Im Chat wartet eine Frage.',
  workflowIncomplete: (title: string, status: string | undefined) => {
    const named = status !== undefined ? DE_WORKFLOW_STATUS[status] : undefined;
    return `Dein geplanter Workflow „${inQuotes(title)}“ ist nicht fertig geworden${named !== undefined ? ` (Status: ${named})` : ''}.`;
  },
  helperPlanFailedTitle: (by: ShownMandate | undefined) => by === undefined
    ? '✗ Ein Plan von jemandem, dem du Zugang gegeben hast, ist nicht fertig geworden'
    : by.changed ? `✗ Ein Plan, den ${by.address} geändert hat, ist nicht fertig geworden` : `✗ Ein Plan von ${by.address} ist nicht fertig geworden`,
  helperWorkflowIncomplete: (status: string | undefined) => {
    const named = status !== undefined ? DE_WORKFLOW_STATUS[status] : undefined;
    return `Ein geplanter Workflow, den jemand, dem du Zugang gegeben hast, eingerichtet oder geändert hat, ist nicht fertig geworden${named !== undefined ? ` (Status: ${named})` : ''}. Name und Fehler stehen hier nicht, weil sie Text dieser Person oder von aussen enthalten können.`;
  },
  helperWatchTitle: (by: ShownMandate | undefined) => by === undefined
    ? '🔍 Eine Seite, die jemand beobachten lässt, dem du Zugang gegeben hast, hat sich geändert'
    : by.changed ? `🔍 Eine Beobachtung, die ${by.address} geändert hat, meldet eine Änderung` : `🔍 Eine Seite, die ${by.address} beobachten lässt, hat sich geändert`,
  helperWatchChanged: 'Eine Seite, die jemand beobachten lässt, dem du Zugang gegeben hast, hat sich geändert. Adresse und Zusammenfassung stehen hier nicht, weil diese Person die Seite gewählt hat. Die Beobachtung findest du unter Automation → Trigger.',
  helperWatchChangedPush: 'Eine Seite, die jemand beobachten lässt, dem du Zugang gegeben hast, hat sich geändert. Adresse und Zusammenfassung stehen hier nicht, weil diese Person die Seite gewählt hat. Die Beobachtung findest du unter Automation → Trigger.',
  watchChangedForSetterTitle: '\uD83D\uDD0D Beobachtete Seite geändert',
  watchChangedForSetter: 'Eine Seite, die du beobachten lässt, hat sich geändert. Adresse und Zusammenfassung bekommt nur der Inhaber dieser Instanz.',
  reportOpener: RUN_REPORT_OPENER.de,
  questionOpener: RUN_QUESTION_OPENER.de,
  questionFrom: (title: string) => `Aus deinem geplanten Workflow „${inQuotes(title)}“:`,
  helperQuestionTitle: (by: ShownMandate | undefined) => by === undefined
    ? 'Ein Plan von jemandem, dem du Zugang gegeben hast, hat eine Frage'
    : by.changed ? `Ein Plan, den ${by.address} geändert hat, hat eine Frage` : `Ein Plan von ${by.address} hat eine Frage`,
  helperQuestionFrom: 'Aus einem geplanten Workflow, den jemand, dem du Zugang gegeben hast, eingerichtet oder geändert hat. Der Name des Workflows steht hier nicht, weil er Text dieser Person enthalten kann:',
  questionFromUnshared: 'Aus einem deiner geplanten Workflows. Er stammt aus einem Chat, der nicht mit dir geteilt ist, darum steht sein Name hier nicht:',
  failedUnshared: 'Der Lauf ist fehlgeschlagen. Die Fehlermeldung steht hier nicht, weil sie aus einem Chat stammen kann, der nicht mit dir geteilt ist.',
  stoppedUnshared: 'Der Lauf wurde gestoppt.',
  resultLeftOutUnshared: 'Sein Ergebnis steht hier nicht, weil es aus einem Chat stammen kann, der nicht mit dir geteilt ist.',
  budgetCut: (kind: 'cost' | 'turns', value: string) =>
    `${kind === 'cost' ? `Gestoppt an der Kostengrenze (${value})` : `Gestoppt am Rundenlimit (${value})`}, obwohl noch Arbeit offen war.`,
  budgetCutWayOut: 'Ein Neustart kann wieder an derselben Stelle stoppen. Bitte lynox im Chat, die Aufgabe in kleinere Pläne aufzuteilen.',
  budgetCutWaitWayOut: (caps: readonly BudgetCapName[], canRaise: boolean, own = false) => {
    const raiseNow = canRaise ? ', oder heb es unter Einstellungen → Limits an und starte ihn gleich neu.' : '.';
    if (caps.length === 1 && caps[0] === 'daily') return `${own ? 'Dein eigenes Tagesbudget' : 'Das Tagesbudget für KI'} war fast aufgebraucht. Starte den Lauf morgen neu${raiseNow}`;
    if (caps.length === 1 && caps[0] === 'monthly') return `${own ? 'Dein eigenes Monatsbudget' : 'Das Monatsbudget für KI'} war fast aufgebraucht. Starte den Lauf im nächsten Monat neu${raiseNow}`;
    const raise = canRaise ? ', oder wenn du es unter Einstellungen → Limits anhebst.' : '.';
    return `${own ? 'Dein eigenes Tages- oder Monatsbudget' : 'Das Tages- oder Monatsbudget für KI'} war fast aufgebraucht. Starte den Lauf neu, sobald es wieder reicht: das Tagesbudget am nächsten Tag, das Monatsbudget im nächsten Monat${raise}`;
  },
  errorLabel: 'Fehler:',
  affectedStepsLabel: 'Betroffene Schritte:',
  writesLabel: 'Schreibvorgänge:',
  stepReported: (stepId: string) => `Schritt „${stepId}“ hat gemeldet, dass er seine Aufgabe nicht erfüllen konnte.`,
  stepReportedItem: (stepId: string) => `- ${stepId}: hat gemeldet, dass er seine Aufgabe nicht erfüllen konnte.`,
  reportedReasonWhere: 'Den Grund, den der Schritt angegeben hat, kannst du hier erfragen; er steht im Protokoll des Laufs.',
  unnamedStep: (position: number | undefined) => (position === undefined ? 'Ein Schritt' : `Schritt ${String(position)}`),
  stepReportedUnnamed: (position: number | undefined) => `${position === undefined ? 'Ein Schritt' : `Schritt ${String(position)}`} hat gemeldet, dass er seine Aufgabe nicht erfüllen konnte.`,
  stepFailedUnnamed: (position: number | undefined) => `${position === undefined ? 'Ein Schritt' : `Schritt ${String(position)}`} ist fehlgeschlagen.`,
  stepDeclinedUnnamed: (position: number | undefined) => `${position === undefined ? 'Ein Schritt' : `Schritt ${String(position)}`} wurde bei der Freigabe abgelehnt.`,
  reportedReasonsWhere: 'Die Gründe, die die Schritte angegeben haben, kannst du hier erfragen; sie stehen im Protokoll des Laufs.',
  stepFailed: (stepId: string) => `Schritt „${stepId}“ ist fehlgeschlagen.`,
  stepFailedItem: (stepId: string) => `- ${stepId}: ist fehlgeschlagen.`,
  stepDeclined: (stepId: string) => `Schritt „${stepId}“ wurde bei der Freigabe abgelehnt.`,
  stepDeclinedItem: (stepId: string) => `- ${stepId}: wurde bei der Freigabe abgelehnt.`,
  runFailed: 'Der Lauf ist fehlgeschlagen.',
  errorWhere: 'Den Fehler kannst du hier erfragen; er steht im Protokoll des Laufs.',
  errorsWhere: 'Die Fehler kannst du hier erfragen; sie stehen im Protokoll des Laufs.',
  errorsAndReasonWhere: 'Die Fehler und den Grund, den ein Schritt angegeben hat, kannst du hier erfragen; beides steht im Protokoll des Laufs.',
  errorsAndReasonsWhere: 'Die Fehler und die Gründe, die die Schritte angegeben haben, kannst du hier erfragen; beides steht im Protokoll des Laufs.',
  declinedWhere: 'Den Grund der Ablehnung kannst du hier erfragen; er steht im Protokoll des Laufs.',
  errorsAndDeclinedWhere: 'Fehler und Ablehnungsgründe kannst du hier erfragen; sie stehen im Protokoll des Laufs.',
  workflowRef: (runId: string | undefined, workflowId: string | undefined) => runId
    ? `(Lauf ${runId}${workflowId ? ` · Workflow ${workflowId}` : ''})`
    : (workflowId ? `(Workflow ${workflowId})` : ''),
  workflowReadRefused: ({ only, scheduled, chatAsks, release }: { readonly only: boolean; readonly scheduled: boolean; readonly chatAsks: boolean; readonly release?: 'one' | 'many' }) => (chatAsks
    ? 'Ein Schritt hat eine Seite nicht gelesen. Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen. lynox fragt so, wenn ein Workflow oder der Chat, in dem er entstand, Inhalt von aussen gelesen hat, auch wenn die Adresse im Workflow steht.\n\nVon welcher Website die Seite ist, steht unter Automation → Trigger.'
    : 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen, weil der Workflow oder der Chat, in dem er entstand, Inhalt von aussen gelesen hat. Das gilt auch, wenn die Adresse im Workflow steht. Bei diesem Workflow fragt lynox nicht nach, auch nicht im Chat.\n\nVon welcher Website die Seite ist, steht unter Automation → Trigger.')
    + (scheduled ? ` Dort kannst du den Zeitplan auch pausieren. Bis der Workflow die Seite auslässt${chatAsks && release !== undefined ? ' oder lynox sie lesen darf' : ''}, kommt diese Meldung nach jedem solchen Lauf.` : '')
    // Only in the owner's own run: a release lets another person's runs read without asking too.
    + (chatAsks && release === 'one' ? '\n\nDer Schritt liest über eine gespeicherte API-Verbindung, die du eingerichtet hast. Du kannst sie unter Einstellungen → API-Verbindungen mit „Lesen ohne Rückfrage erlauben“ freigeben. Dann lesen spätere Läufe über sie ohne Rückfrage.' : '')
    + (chatAsks && release === 'many' ? '\n\nDer Workflow liest dabei über gespeicherte API-Verbindungen, die du eingerichtet hast. Du kannst sie unter Einstellungen → API-Verbindungen mit „Lesen ohne Rückfrage erlauben“ freigeben. Dann lesen spätere Läufe über sie ohne Rückfrage.' : '')
    + (chatAsks ? ' Startest du den Workflow im Chat, kann lynox dich fragen. Ein Ja dort gilt nicht für die geplanten Läufe.' : '')
    + (only ? '' : '\n\nDer Lauf hat ausserdem einen Fehler gemeldet. Der Fehler kann an dieser Seite liegen oder an etwas anderem.'),
  workflowReadRefusedPush: ({ only, chatAsks }: { readonly only: boolean; readonly chatAsks: boolean }) => (chatAsks
    ? 'Ein Schritt hat eine Seite nicht gelesen: Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen.'
    : 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen.')
    + (only ? '' : ' Dazu kam ein Fehler.')
    + ' Was du tun kannst, steht in der Meldung in lynox.',
  workflowOverwriteHeld: 'Ein Schritt hat bestehende Tabellenzeilen nicht überschrieben. Dafür war dein Ja nötig, und dieser Lauf konnte dich nicht fragen. Welche Tabellen es sind, steht unter Automation → Trigger.',
  workflowOverwriteHeldLimitStopped: 'Ausserdem hat ein Ausgabenlimit den Lauf angehalten. Die übrigen Schritte holt lynox nicht nach. Ändern lassen sich die Limits unter Einstellungen → Limits.',
  workflowReadRefusedReply: (ref: string) => `Antworte hier, wenn du den Workflow ändern willst, etwa so, dass er diese Seite auslässt. Ich habe diesen Lauf geladen${ref ? ` ${ref}` : ''}.`,
  taskReadRefusedOwnerReport: 'Der Lauf hat eine Seite nicht gelesen. In Läufen für eine Person mit Zugang liest lynox keine Seite, für die es ein Ja bräuchte, und fragt auch nicht danach. Den Bericht dieses Laufs bekommt deshalb nur der Inhaber dieser Instanz.',
  taskReadRefusedNoAnswer: (ownerAsked: boolean) => ownerAsked
    ? 'Der Lauf hat eine Seite nicht gelesen: Er brauchte dein Ja, und ein geplanter Lauf kann nicht fragen. Seine Antwort steht im Chat, nicht hier, weil sie die Seite nennen kann. Soll die Seite gelesen werden, bitte lynox im Chat darum.'
    : 'Der Lauf hat eine Seite nicht gelesen: In Läufen für eine Person mit Zugang liest lynox keine Seite, die ein Ja bräuchte. Seine Antwort steht im Chat, nicht hier, weil sie die Seite nennen kann.',
  workflowReply: (ref: string) => `Antworte hier, dann helfe ich dir, ihn zu reparieren. Ich habe diesen Lauf geladen${ref ? ` ${ref}` : ''}.`,
  reminderTitle: 'Erinnerung',
  interrupted: 'lynox wurde während dieses Laufs neu gestartet. Er gilt als unterbrochen und läuft nicht von selbst weiter, damit Erledigtes nicht doppelt geschieht. Prüf, was schon erledigt ist, und starte ihn bei Bedarf neu.',
  confirmationSkipped: 'Diese geplante Aktion braucht deine Bestätigung, bevor sie ohne dich läuft. Sie wurde übersprungen. Bestätige sie unter Automation → Trigger.',
  workflowCompleted: (runId: string | undefined) => `Workflow abgeschlossen (Lauf ${runId ?? 'unbekannt'})`,
  workflowGone: (workflowId: string | undefined) =>
    `${workflowId !== undefined ? `Workflow ${workflowId} existiert` : 'Der Workflow dieses Plans existiert'} nicht mehr, deshalb wurde der Lauf übersprungen. Lösch den Plan unter Automation → Trigger, wenn du ihn nicht mehr brauchst.`,
  eventRunFailed: DE_EVENT_RUN_FAILED,
  eventReason: deEventReason,
  eventLimitsWay: EVENT_LIMITS_WAY_DE,
  eventLimitsSupport: 'Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai.',
  eventRunLimitWay: EVENT_RUN_LIMIT_WAY_DE,
  eventsNotRun: (count: number, why: string) => count === 1 ? `Ein Ereignis wurde nicht ausgeführt: ${why}` : `${String(count)} Ereignisse wurden nicht ausgeführt: ${why}`,
  eventOutcomeUnknown: 'Ein Ereignis lief gerade, als die Engine anhielt. Es kann gewirkt haben und läuft nicht von selbst noch einmal. Prüf, ob es gewirkt hat, bevor du dasselbe von Hand tust.',
  webhookAlarm: (failures: number) =>
    `Innerhalb einer Stunde ist ${failures === 1 ? 'bei 1 Lieferung' : `bei ${String(failures)} Lieferungen`} die Signaturprüfung fehlgeschlagen, und keine neue Lieferung hat sie bestanden. Mehr unter Automation → Trigger.`,

  mandateUnstamped: DE_MANDATE_UNSTAMPED,
  planAuthorsUnreadable: 'Wer den Workflow dieses Zeitplans eingerichtet hat, liess sich nicht lesen; darum lief er nicht.',
  planEnded: DE_PLAN_ENDED,
  planOfAnother: 'Nicht ausgeführt: Dieser Plan handelt für eine andere Person mit Zugang. Von Hand starten darf ihn nur der Inhaber.',
  planRunUnrecorded: 'Nicht ausgeführt: Dieser Plan handelt für jemanden, dem du Zugang gegeben hast, und sein Start lässt sich gerade nicht im Protokoll der Instanz festhalten.',
  unknownEffect: (effect: string) => `Unbekannte Wirkung „${effect}“ im Auslöser; übersprungen.`,
  slotLockedSwitchedOff: 'Dieser Auslöser wurde ausgeschaltet. Schalte ihn unter Automation → Trigger wieder ein, sobald die Stufe ein Modell hat.',
  slotLocked: (tier: string) => `Nicht ausgeführt: Für die Stufe „${TIER_DE[tier] ?? tier}“ ist ein Modell gespeichert, das diese Version von lynox nicht kennt. Bis du unter Einstellungen → LLM-Provider → Modell pro Stufe „Eigene“ und ein Modell für diese Stufe wählst, läuft nichts.`,
  resumedRunNotContained: (provisioned: boolean) => provisioned
    ? `${DE_RESUMED_RUN_NOT_CONTAINED} Wiederholt es sich, schreib an support@lynox.ai.`
    : `${DE_RESUMED_RUN_NOT_CONTAINED} Wiederholt es sich, nennt das lynox-Server-Log den Grund.`,
  watchChanged: (url: string, analysis: string) => watchChangedPush(url, analysis, (u) => `${u} hat sich geändert.`, WATCH_SUMMARY_MARK.de),
  watchSeedLead: (url: string) => `Eine Seite, die du beobachten lässt, hat sich geändert: ${addressLine(url)}. ${WATCH_SUMMARY_MARK.de}`,
  watchFetchFailed: (url: string, cause: WatchFetchCause) => `Die beobachtete Seite ${url} liess sich nicht lesen: ${watchFetchReasonDe(cause)}`,
  watchFetchReason: (cause: WatchFetchCause) => watchFetchReasonDe(cause),
  watchPolicyRefused: (reason: WatchPolicyReason, alsoHttps: boolean) => withWayOut('Die beobachtete Seite wurde nicht gelesen:', watchPolicyWordsDe(reason, alsoHttps)),
  notRunTitle: (title: string) => `${title} ist nicht gelaufen`,
  runLimitTooLow: (limit: string, need: string) => `Die Grenze pro Lauf von ${limit} reicht nicht für den ersten Schritt dieses Workflows (bis zu ${need}).`,
  limitStopLead: (limit: 'run' | 'daily' | 'monthly', n: number, total: number, cap: string) =>
    `Nach Schritt ${String(n)} von ${String(total)} angehalten: Der nächste Schritt hätte ${limit === 'run' ? 'die Grenze pro Lauf' : limit === 'daily' ? 'das Tagesbudget' : 'das Monatsbudget'} von ${cap} überschritten.`,
  limitStopKept: (n: number, spent: string) => `Bis dahin hat der Lauf ${spent} gekostet. Das Ergebnis von Schritt ${String(n)} bleibt erhalten, die übrigen Schritte holt lynox nicht nach.`,
  limitStopRunNext: DE_RUN_LIMIT_NEXT,
  limitStopTitle: (title: string, n: number) => `${title} nach Schritt ${String(n)} am Limit angehalten`,
  planNameWithheld: 'Ein Plan (Name vorerst verborgen)',
  planNameWithheldInSentence: DE_WITHHELD_IN_SENTENCE,
  eventReasonWithheld: 'Diese Meldung zeigt den Grund nicht.',
  eventReasonWithheldOnPage: 'Den Grund zeigt lynox hier nicht, weil er Text von ausserhalb von lynox enthalten kann.',
  capReached: (cap: 'daily' | 'monthly', limit: string, spent: string) => cap === 'daily'
    ? `Das Tagesbudget von ${limit} ist erreicht (heute ${spent}).`
    : `Das Monatsbudget von ${limit} ist erreicht (diesen Monat ${spent}).`,
  // The time leads: "Morgen um 01:00 MEZ beginnt ein neuer Tag."
  periodStarts: (cap: 'daily' | 'monthly', at: ResetAt) => `${
    at.day === 'today' ? `Heute um ${at.time}` : at.day === 'tomorrow' ? `Morgen um ${at.time}` : `Am ${at.date} um ${at.time}`} beginnt ein neuer ${cap === 'daily' ? 'Tag' : 'Monat'}.`,
  capUnverifiable: 'lynox kann die Ausgaben gerade nicht prüfen und startet deshalb keinen Lauf.',
  holdExhausted: 'Für diesen Lauf ist vom KI-Budget gerade nichts mehr frei. Läuft gerade eine andere Aufgabe, kann nach ihrem Ende wieder etwas frei sein; sonst kauf ein Credit-Pack oder warte auf die nächste Abrechnungsperiode.',
  capNextSelf: 'Du kannst das Limit unter Einstellungen → Limits ändern.',
  ownCapReached: (cap: 'daily' | 'monthly', limit: string, spent: string) => cap === 'daily'
    ? `Dein eigenes Tagesbudget von ${limit} ist erreicht, heute ${spent}.`
    : `Dein eigenes Monatsbudget von ${limit} ist erreicht, diesen Monat ${spent}.`,
  ownCapNext: 'Ändern lässt es sich unter Einstellungen → Limits.',
  capRestart: 'Starte lynox neu.',
  capSupportIfStays: 'Bleibt das, schreib an support@lynox.ai.',
  hookBlocked: (managed: boolean) => managed
    ? 'Eine Prüfung vor dem Start hat den Lauf nicht zugelassen. Bleibt das, schreib an support@lynox.ai.'
    : `Eine Prüfung vor dem Start hat den Lauf nicht zugelassen. ${DE_LOG_NAMES_REASON}`,
  // "Der Lauf" as the subject: a task, a watch („Beobachtung“) and a trigger take different genders.
  notRunWaits: 'Der Lauf bleibt fällig und startet, sobald das Budget es zulässt.',
  notRunWaitsCheck: 'Der Lauf bleibt fällig und startet, sobald ein Start möglich ist.',
  notRunSkipped: 'Dieser Termin entfällt; der nächste läuft wie geplant.',
  notRunWatchNext: 'Die nächste Prüfung läuft wie geplant und meldet, was sich seit der letzten geändert hat.',
  notRunWatchFirst: 'Die erste Prüfung läuft wie geplant zum nächsten Termin.',
  // "Neuer Versuch ab dem 1. Juli": the slot follows "ab", as in `capReached`.
  notRunRetryAt: (when: string) => `Neuer Versuch ab ${when}.`,
  notRunByHand: 'Der Zeitplan bleibt, wie er war. Von Hand neu starten, sobald ein Start möglich ist.',
  notRunEventNotAgain: 'lynox führt dieses Ereignis nicht noch einmal aus; spätere Ereignisse laufen wie gewohnt. Sollte es etwas ändern, mach das von Hand oder bitte lynox in einem Chat darum.',
  notRunEndsAnswer: 'Die Aufgabe endet hier, weil die Antwort auf ihre Frage nicht mehr in den Lauf kam. Tippe auf „Jetzt ausführen“, sobald der Grund oben nicht mehr gilt. Die Aufgabe beginnt dann von vorn und stellt ihre Frage noch einmal.',
  notRunEndsContent: 'lynox versucht es nicht noch einmal, weil derselbe Text wieder abgelehnt würde. Hast du ihn geändert, tippe auf „Jetzt ausführen“.',
  capTooSmall: (cap: 'daily' | 'monthly', limit: string, left: string, need: string, atLeast: boolean) => cap === 'daily'
    ? `Vom Tagesbudget von ${limit} ist heute nur noch ${left} übrig, zu wenig für einen Lauf dieser Art (${atLeast ? 'mindestens' : 'bis zu'} ${need}).`
    : `Vom Monatsbudget von ${limit} ist diesen Monat nur noch ${left} übrig, zu wenig für einen Lauf dieser Art (${atLeast ? 'mindestens' : 'bis zu'} ${need}).`,
  waitingForOthers: (since: string) => `Wartet seit ${since} auf andere Läufe, die den Rest des Budgets belegen.`,
  waitingNext: 'Läuft, sobald die anderen Läufe enden.',
  contentRefused: 'Die Inhaltsprüfung hat den Auftrag nicht ans Modell weitergegeben.',
  contentNextTask: 'Prüf den Text des Auftrags unter Automation → Trigger.',
  contentNextWatch: 'Abgelehnt wurde der Inhalt der beobachteten Seite.',
  logNamesReason: DE_LOG_NAMES_REASON,
  resetToday: (time: string) => `heute um ${time}`,
  resetTomorrow: (time: string) => `morgen um ${time}`,
  // "ab dem 1. Dezember", not "ab am": the slot follows "ab".
  resetOn: (date: string, time: string) => `dem ${date} um ${time}`,
  sinceOn: (date: string, time: string) => `dem ${date} um ${time}`,
});

/** A cause no new attempt changes: the owner has to change the watch's address or delete it. */
function watchFetchPermanent(cause: WatchFetchCause): boolean {
  return cause.kind === 'blocked' || cause.kind === 'refused' || cause.kind === 'too-large' || (cause.kind === 'http' && (cause.status === 404 || cause.status === 410));
}

/** A redirect: a watch does not follow one, so the page is never read until the address changes. */
function isRedirect(cause: WatchFetchCause): boolean {
  return cause.kind === 'http' && (cause.status === 301 || cause.status === 302 || cause.status === 303 || cause.status === 307 || cause.status === 308);
}

/** The word for the HTTP statuses an owner meets most, or none. */
function httpStatusWord(status: number, language: NoticeLanguage): string | undefined {
  const words: Readonly<Record<number, readonly [string, string]>> = {
    401: ['sign-in required', 'Anmeldung nötig'],
    403: ['access denied', 'Zugriff verweigert'],
    404: ['not found', 'nicht gefunden'],
    410: ['gone', 'entfernt'],
    301: ['redirected', 'weitergeleitet'],
    302: ['redirected', 'weitergeleitet'],
    303: ['redirected', 'weitergeleitet'],
    307: ['redirected', 'weitergeleitet'],
    308: ['redirected', 'weitergeleitet'],
    429: ['too many requests', 'zu viele Anfragen'],
  };
  const pair = words[status] ?? (status >= 500 && status <= 599 ? ['server error', 'Fehler beim Server'] as const : undefined);
  return pair === undefined ? undefined : pair[language === 'de' ? 1 : 0];
}

/** A lead, the reason, and the way out when there is one. */
function withWayOut(lead: string, words: WatchPolicyWords): string {
  return `${lead} ${words.why}${words.wayOut === '' ? '' : ` ${words.wayOut}`}`;
}

/** Why a watched page could not be read, in English: one sentence per cause, then what happens next. */
function watchFetchReasonEn(cause: WatchFetchCause): string {
  const reason = ((): string => {
    switch (cause.kind) {
      case 'blocked': return 'The address leads into a private or internal network, which a watch does not read.';
      case 'refused': return 'lynox does not read pages at this address.';
      case 'unresolved': return 'The host name does not resolve.';
      case 'tls': return "The server's certificate could not be verified. It may be misconfigured, or the connection may be intercepted.";
      case 'unreachable': return 'The server did not accept the connection.';
      case 'timeout': return `The server did not answer within ${String(cause.seconds)} seconds.`;
      case 'http': {
        const word = httpStatusWord(cause.status, 'en');
        return `The server answered with HTTP status ${String(cause.status)}${word === undefined ? '' : ` (${word})`}.`;
      }
      case 'too-large': return `The page is larger than the ${String(cause.megabytes)} MB a watch reads.`;
      case 'other': return 'The page could not be loaded.';
    }
  })();
  if (isRedirect(cause)) return `${reason} A watch does not follow a redirect. Open the address in a browser and enter the address you end up at, or delete the watch.`;
  return `${reason} ${watchFetchPermanent(cause) ? 'Trying again will not change that. Change the watch\'s address or delete the watch.' : 'The watch checks the page again next time.'}`;
}

/** Why a watched page could not be read, in German: one sentence per cause, then what happens next. */
function watchFetchReasonDe(cause: WatchFetchCause): string {
  const reason = ((): string => {
    switch (cause.kind) {
      case 'blocked': return 'Die Adresse führt in ein privates oder internes Netz, das eine Beobachtung nicht liest.';
      case 'refused': return 'lynox liest Seiten an dieser Adresse nicht.';
      case 'unresolved': return 'Der Hostname lässt sich nicht auflösen.';
      case 'tls': return 'Das Zertifikat des Servers liess sich nicht prüfen. Es könnte falsch eingerichtet oder die Verbindung abgefangen sein.';
      case 'unreachable': return 'Der Server hat die Verbindung nicht angenommen.';
      case 'timeout': return `Der Server hat nicht innerhalb von ${String(cause.seconds)} Sekunden geantwortet.`;
      case 'http': {
        const word = httpStatusWord(cause.status, 'de');
        return `Der Server hat mit HTTP-Status ${String(cause.status)}${word === undefined ? '' : ` (${word})`} geantwortet.`;
      }
      case 'too-large': return `Die Seite ist grösser als die ${String(cause.megabytes)} MB, die eine Beobachtung liest.`;
      case 'other': return 'Die Seite liess sich nicht laden.';
    }
  })();
  if (isRedirect(cause)) return `${reason} Eine Beobachtung folgt keiner Weiterleitung. Öffne die Adresse im Browser und trage die Adresse ein, bei der du landest, oder lösche die Beobachtung.`;
  return `${reason} ${watchFetchPermanent(cause) ? 'Daran ändert ein neuer Versuch nichts. Ändere die Adresse der Beobachtung oder lösche sie.' : 'Die Beobachtung prüft die Seite beim nächsten Mal wieder.'}`;
}

export const WORKER_NOTICES: Readonly<Record<NoticeLanguage, WorkerNotices>> = Object.freeze({ en: EN, de: DE });

/**
 * An amount in the notice: always two decimals, so `$1.00` stands next to `$1.20`. An amount above
 * nothing but below a cent says so, instead of the `$0.00` two decimals round it to.
 */
export function usd(amount: number, lang: NoticeLanguage): string {
  if (amount > 0 && amount < 0.01) return lang === 'de' ? 'unter $0.01' : 'less than $0.01';
  return `$${amount.toFixed(2)}`;
}

/**
 * When a cap opens again: the daily cap at the next midnight UTC, the monthly cap at midnight
 * UTC on the first of the next month — the boundaries spend is summed by.
 */
export function capResetAt(cap: 'daily' | 'monthly', now: Date): Date {
  return cap === 'daily'
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/**
 * A moment as the notice says it: today, tomorrow or a date, at a time that names its zone. The
 * engine does not know the reader's zone, so the time carries the instance's own (`timeZone` for
 * tests) and says which one it is.
 */
export function resetAt(at: Date, now: Date, lang: NoticeLanguage, timeZone?: string): ResetAt {
  const zone = timeZone === undefined ? {} : { timeZone };
  const time = at.toLocaleTimeString(lang === 'de' ? 'de-DE' : 'en-US', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short', ...zone });
  const day = (d: Date): string => d.toLocaleDateString('en-CA', zone);
  const today = day(now);
  // The next calendar day from today's date in that zone, not now + 24 h: a day of a clock
  // change is 23 or 25 hours long.
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  if (day(at) === today) return { day: 'today', time };
  if (day(at) === tomorrow) return { day: 'tomorrow', time };
  const date = at.toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-US', { day: 'numeric', month: 'long', ...zone });
  return { day: 'on', date, time };
}

/** {@link resetAt} after a preposition that looks ahead: "Next try tomorrow at …". After "since": {@link sinceWhen}. */
export function resetWhen(at: Date, now: Date, lang: NoticeLanguage, timeZone?: string): string {
  const n = WORKER_NOTICES[lang];
  const r = resetAt(at, now, lang, timeZone);
  return r.day === 'today' ? n.resetToday(r.time) : r.day === 'tomorrow' ? n.resetTomorrow(r.time) : n.resetOn(r.date, r.time);
}

/**
 * The sentence after the reason of a one-shot that never started inside its run: when it is due
 * again, or why it ends. The notice and the Triggers card say it from the same stored step.
 */
export function notRunNextSentence(lang: NoticeLanguage, next: NotRunNext, now: Date, timeZone?: string): string {
  const n = WORKER_NOTICES[lang];
  if (next.kind === 'retry') return n.notRunRetryAt(resetWhen(new Date(next.atMs), now, lang, timeZone));
  return next.why === 'answer' ? n.notRunEndsAnswer : n.notRunEndsContent;
}

/** {@link resetAt} after "since": a moment that has passed, so today or a date ("since June 12 at …"). */
export function sinceWhen(at: Date, now: Date, lang: NoticeLanguage, timeZone?: string): string {
  const n = WORKER_NOTICES[lang];
  const r = resetAt(at, now, lang, timeZone);
  return r.day === 'today' ? n.resetToday(r.time) : r.day === 'tomorrow' ? n.resetTomorrow(r.time) : n.sinceOn(r.date, r.time);
}

/** What the notice of a run that never started needs to know about the instance. */
export interface NotRunContext {
  /** The control plane supplies the model key: support is the way for a check before the run. */
  readonly managed: boolean;
  /** No control plane at all: a step can say "restart lynox", and the owner sets the budget. */
  readonly selfHosted: boolean;
  readonly now: Date;
  /** For tests; the worker passes none and gets the instance's zone. */
  readonly timeZone?: string | undefined;
  /** The run is a watch's check: a refused content is the watched page's. */
  readonly watch?: boolean | undefined;
}

/**
 * Why a background run did not start:
 * - `cap`: a cap recorded spend reached, or spend that cannot be checked (the session's or the
 *   admission's {@link BudgetNoteRef});
 * - `too_small`: recorded spend leaves less under a cap than a run of this kind needs, `needUSD`
 *   (up to, or `atLeast`);
 * - `waiting`: only other runs in flight have held the rest of the cap, since `since`;
 * - `hook`: a check before the run (a run hook) refused it;
 * - `content`: the content check did not pass the task to the model;
 * - `run_limit`: the limit per run is below what a workflow's first step needs (`needUSD`, the
 *   runner's estimate), so the runner stopped it before that step.
 */
export type NotRunCause =
  | { readonly kind: 'cap'; readonly ref: BudgetNoteRef }
  | { readonly kind: 'too_small'; readonly cap: 'daily' | 'monthly'; readonly limitUSD: number; readonly spentUSD: number; readonly needUSD: number; readonly atLeast: boolean; readonly own?: boolean }
  | { readonly kind: 'waiting'; readonly since: Date }
  | { readonly kind: 'hook' }
  | { readonly kind: 'hold' }
  | { readonly kind: 'content' }
  | { readonly kind: 'run_limit'; readonly limitUSD: number; readonly needUSD: number; readonly way?: CapWay };

/**
 * Where the owner changes the limit per run, by where it comes from (`capWay`): the field under
 * Settings → Limits, support where the plan of an instance lynox hosts sets it, and nothing where
 * the operator of a self-hosted one set a ceiling through the environment. A cause stored before
 * the way was kept names the field, as it did.
 */
export function runLimitWay(n: WorkerNotices, way: CapWay | undefined): string {
  if (way === 'support') return n.eventLimitsSupport;
  if (way === 'none') return '';
  return n.limitStopRunNext;
}

/**
 * Why a background run did not start, and what the owner can do: the budget with its amount, the
 * spend, when its period starts anew and, on a self-hosted instance or for a cap the owner set,
 * where to change it — or lynox's own sentence for a check before the run or the content check,
 * without their text, which may be a third party's.
 */
export function notRunReason(lang: NoticeLanguage, cause: NotRunCause, ctx: NotRunContext): string {
  const n = WORKER_NOTICES[lang];
  const step = ctx.selfHosted ? ` ${n.capNextSelf}` : '';
  const ifStays = ctx.selfHosted ? n.capRestart : n.capSupportIfStays;
  // An own cap changes on the limits page, on every tier, a managed plan included.
  const ownStep = ` ${n.ownCapNext}`;
  switch (cause.kind) {
    case 'hook': return n.hookBlocked(ctx.managed);
    case 'hold': return n.holdExhausted;
    case 'run_limit': {
      const lead = n.runLimitTooLow(usd(cause.limitUSD, lang), usd(cause.needUSD, lang));
      const way = runLimitWay(n, cause.way);
      return way === '' ? lead : `${lead} ${way}`;
    }
    // The check's reason is in the instance's log, which only a self-hosted owner reads.
    case 'content': return `${n.contentRefused} ${ctx.watch === true ? n.contentNextWatch : n.contentNextTask}${ctx.selfHosted ? ` ${n.logNamesReason}` : ''}`;
    case 'waiting': return `${n.waitingForOthers(sinceWhen(cause.since, ctx.now, lang, ctx.timeZone))} ${n.waitingNext}`;
    case 'too_small': {
      const starts = n.periodStarts(cause.cap, resetAt(capResetAt(cause.cap, ctx.now), ctx.now, lang, ctx.timeZone));
      const left = usd(Math.max(0, cause.limitUSD - cause.spentUSD), lang);
      return `${n.capTooSmall(cause.cap, usd(cause.limitUSD, lang), left, usd(cause.needUSD, lang), cause.atLeast)} ${starts}${cause.own === true ? ownStep : step}`;
    }
    case 'cap': {
      const ref = cause.ref;
      if (ref.cap === 'unknown' || ref.limitUSD === undefined || ref.spentUSD === undefined) return `${n.capUnverifiable} ${ifStays}`;
      const starts = n.periodStarts(ref.cap, resetAt(capResetAt(ref.cap, ctx.now), ctx.now, lang, ctx.timeZone));
      if (ref.own === true) return `${n.ownCapReached(ref.cap, usd(ref.limitUSD, lang), usd(ref.spentUSD, lang))} ${starts}${ownStep}`;
      return `${n.capReached(ref.cap, usd(ref.limitUSD, lang), usd(ref.spentUSD, lang))} ${starts}${step}`;
    }
  }
}

/**
 * The way out of a workflow run a spending limit stopped ({@link limitStopCard}): for the limit per
 * run, where it comes from says it ({@link runLimitWay}); for the daily or monthly budget, when its period starts anew (left out once it has
 * passed) and, for a budget the owner set or on a self-hosted instance, where to change it, as a
 * cap's not-run sentence says it.
 */
export function limitStopWayOut(lang: NoticeLanguage, stop: LimitStopRunCause, now: Date, timeZone?: string): string {
  const n = WORKER_NOTICES[lang];
  if (stop.limit === 'run') return runLimitWay(n, stop.way);
  const starts = stop.resetAtMs !== undefined && stop.resetAtMs > now.getTime()
    ? n.periodStarts(stop.limit, resetAt(new Date(stop.resetAtMs), now, lang, timeZone)) : '';
  const step = stop.own ? n.ownCapNext : stop.selfHosted ? n.capNextSelf : '';
  return [starts, step].filter((part) => part !== '').join(' ');
}

/** A workflow run a spending limit stopped after step `stepsDone`: what happened, what it cost, what is kept, the way out. */
export function limitStopCard(lang: NoticeLanguage, stop: LimitStopRunCause, now: Date, timeZone?: string): string {
  const n = WORKER_NOTICES[lang];
  const way = limitStopWayOut(lang, stop, now, timeZone);
  const said = `${n.limitStopLead(stop.limit, stop.stepsDone, stop.stepsTotal, usd(stop.capUSD, lang))} ${n.limitStopKept(stop.stepsDone, usd(stop.spentUSD, lang))}`;
  return way === '' ? said : `${said} ${way}`;
}

/** The push of such a run: its title (without the mark) and its body, the card's first sentence and the way out. */
export function limitStopPush(lang: NoticeLanguage, stop: LimitStopRunCause, title: string, now: Date, timeZone?: string): { title: string; body: string } {
  const n = WORKER_NOTICES[lang];
  const way = limitStopWayOut(lang, stop, now, timeZone);
  const lead = n.limitStopLead(stop.limit, stop.stepsDone, stop.stepsTotal, usd(stop.capUSD, lang));
  return { title: n.limitStopTitle(title, stop.stepsDone), body: way === '' ? lead : `${lead} ${way}` };
}
