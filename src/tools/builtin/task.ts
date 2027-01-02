import { escalationRecordFor, type EscalationRecord } from '../../core/escalation-reader.js';
import type { ToolEntry, IAgent, TaskPriority, TaskStatus, TriggerRecord, TriggerStatus, MemoryScopeRef } from '../../types/index.js';
import type { RecordedRunOf, RunRefusedLines } from '../../types/pipeline.js';
import { newPlanRefusalKind, workflowStampState } from '../../core/workflow-stamp.js';
import { parseScopeString } from '../../core/scope-resolver.js';
import { detectInjectionAttempt } from '../../core/data-boundary.js';
import { findHiddenChar, hiddenCharRefusal, stripHidden } from '../../core/hidden-text.js';
import { logErrorChain } from '../../core/utils.js';
import { MODEL_TEXT_AUTHOR, OWNER_PRINCIPAL, UNKNOWN_RUN_TAG, isOwnerPrincipal, isRunTag, mandateIdOf, mandateNeedsOwnerStamp, principalTag, setUpByOther, shownMandate, type RequestPrincipal } from '../../core/request-principal.js';
import { ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT } from '../../core/erased-plans.js';
import { ACCESS_ENDED_PAUSED_RESULT, ACCESS_ENDED_RESULT, PLAN_ENDED_RESULT, isPaused, pausedDoneReaderOf, pausedDoneUpdateRefusal, pausedDoneWorkflow, pausedModelText, type PausedDoneWorkflowReader } from '../../core/plan-pause.js';
import { foreignWorkflowScheduleRefusalKind } from '../../core/plan-stamp.js';
import { hasMemberEnd, runEndShownAs } from '../../core/member-connection-notes.js';
import { noticeLanguage } from '../../core/notice-language.js';
import { CHAT_DELETED_RESULT, FOREIGN_ANSWER_STOPPED_ONE_SHOT, FOREIGN_ANSWER_STOPPED_SCHEDULED, MANDATE_ENDED_RESULT, MANDATE_UNSTAMPED_RESULT, PLAN_OF_ANOTHER_RESULT, PLAN_RUN_UNRECORDED_RESULT, WAIT_EXPIRED_RESULT, WATCH_READ_UNRECORDED_RESULT, WATCH_URL_MISSING_RESULT, WEBHOOK_ASKS_RESULT, WORKER_NOTICES, MEMBER_ENDS, endForMandates, type WorkerNotices } from '../../core/worker-notices.js';
import { BULK_NOTICES } from '../../core/bulk-notices.js';
import { BULK_HALT_REASONS } from '../../core/bulk-ledger.js';
import { withoutForeignMarks, workflowAuthorshipFor } from '../../core/foreign-marks.js';
import { otherRunTextBlock, setUpByPhrase, withheldRunTextNote, type OtherRun } from '../../core/other-run-text.js';
import type { NoticeLanguage } from '../../core/notice-language.js';
import type { BudgetCapName } from '../../core/session-budget.js';
import { planMakerOf } from './diagnose-workflow.js';
import { ifNonNull, ifReturned, ifTrue, withInstanceWrite } from '../../core/instance-trail.js';
import { createsTrigger, TriggerFieldsNotCarriedError, WATCH_OVERRIDE_REFUSAL, watchPolicyRefusal, type BeforeTriggerWrite } from '../../core/task-manager.js';
import { readAddressWrites } from '../../core/outbound-write.js';
import { carriesAddress, hostTargets } from '../../core/send-target.js';
import type { HostPolicyContext } from '../../core/network-guard.js';
import { extractSecretRefNames } from '../../core/secret-store.js';
import { madeFromChatOf, notePlanWordsRead, sourceChatsOf } from './private-thread.js';
import { chatsGone, chatsReaderCannotRead, planChatUnreadable, workflowHiddenFromReader, WORKFLOW_WORDS_NOT_SHARED_REFUSAL, type PlanEffect } from '../../core/plan-chat-words.js';
import { instructionTakenIn } from './taken-in.js';

// TaskManager accessed via agent.toolContext.taskManager

interface TaskCreateInput {
  title: string;
  description?: string | undefined;
  priority?: TaskPriority | undefined;
  assignee?: string | undefined;
  due_date?: string | undefined;
  run_at?: string | undefined;
  scope?: string | undefined;
  tags?: string[] | undefined;
  parent_task_id?: string | undefined;
  schedule?: string | undefined;
  watch_url?: string | undefined;
  watch_interval_minutes?: number | undefined;
  workflow_id?: string | undefined;
  params?: Record<string, unknown> | undefined;
}

interface TaskUpdateInput {
  task_id: string;
  status?: string | undefined;
  priority?: string | undefined;
  assignee?: string | undefined;
  due_date?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  run_at?: string | undefined;
  schedule?: string | undefined;
}

interface TaskListInput {
  scope?: string | undefined;
  status?: string | undefined;
  assignee?: string | undefined;
  due?: 'today' | 'week' | 'overdue' | undefined;
  limit?: number | undefined;
}

/** How much of a failed run's stored reason is rendered in the listing. */
const FAILURE_REASON_CHARS = 300;
/** The label of a recorded run that did not succeed; any word not listed reads FAILED. */
const ENDED_LABEL: ReadonlyMap<string, string> = new Map([
  ['stopped', 'STOPPED BY ITS OWNER'],
  ['halted', 'HALTED AS PLANNED, waiting for the owner to continue it'],
  ['interrupted', 'INTERRUPTED (the engine stopped mid-run; it was not resumed)'],
  // Not a failure to repair: the spending cap or a check before the run kept it from starting.
  ['not_run', 'DID NOT RUN (the spending cap or a check before the run did not let it start; nothing of it happened)'],
  // Not a failure to repair either: the steps before the limit did their work, the others did not run.
  ['limit_stopped', 'STOPPED AT A SPENDING LIMIT (the steps before it finished and kept their results; the others did not run; not a failure)'],
]);
/** The results of a stop lynox made, not the owner: an access that ended, an answer from another
 *  chat it would not take, the chat the run took place in deleted. Read by the whole stored sentence, as {@link engineRunResults} reads it;
 *  a bulk pass whose access ended before its approval is stored in the instance's language, so its
 *  sentence is built here from the same parts, for each language and each stage it can end in. */
const LYNOX_STOP_RESULTS: ReadonlySet<string> = new Set([
  PLAN_ENDED_RESULT, ACCESS_ENDED_RESULT, ACCESS_ENDED_PAUSED_RESULT, CHAT_DELETED_RESULT,
  FOREIGN_ANSWER_STOPPED_SCHEDULED, FOREIGN_ANSWER_STOPPED_ONE_SHOT, ERASED_PLAN_RESULT,
  ...Object.values(BULK_NOTICES).flatMap((say) => (['preview', 'judge'] as const).map((phase) => say.halted(phase, BULK_HALT_REASONS.mandateEnded))),
]);
/** The label of a recorded run's end: a stop is lynox's when its stored sentence is lynox's own. */
function endedLabel(status: string | undefined, result: string | undefined): string {
  if (status === 'stopped' && LYNOX_STOP_RESULTS.has(result ?? '')) return 'STOPPED BY LYNOX';
  return ENDED_LABEL.get(status ?? '') ?? 'FAILED';
}

/** How much of the stored parameter set is rendered. Shorter than the reason:
 *  it is a pointer to what was configured, not the configuration itself. */
const PARAMS_CHARS = 200;

/** Flattened wherever a stored value is rendered inside a one-per-line listing:
 *  a line break in it would invent a row, and the value comes from a provider. */
const UNSAFE_IN_LINE = /[\x00-\x1f\x7f\u0085\u2028\u2029]/g;

/** What separates the fields of the detail line. Named because the reason has to
 *  be stripped of it — a value that can contain the separator can invent a field. */
const FIELD_SEPARATOR = ' · ';

/** Flatten anything that could end a line or forge a field. */
// Also without the characters that render as nothing (`hidden-text.ts`): a stored field can carry
// text someone else wrote, and this line is read by the model.
// Line ends first, so each still reads as a space and not as nothing.
const clean = (v: string): string => stripHidden(v.replace(UNSAFE_IN_LINE, ' '));

/** Cut at a CODEPOINT boundary. `slice` counts UTF-16 units, so a provider whose
 *  error text puts an emoji across the limit leaves a lone surrogate in the
 *  model's context — the offset is chosen by the far end, not by us. */
const cut = (v: string, max: number): string => {
  const points = [...v];
  return points.length <= max ? v : `${points.slice(0, max).join('')}…`;
};

/**
 * The second line a scheduled trigger gets when the listing alone would mislead.
 *
 * WHY IT EXISTS. `status` said `open` for a schedule that had been switched off
 * in July and for one whose last run died at the provider, and said the same
 * thing for a healthy one. The record carries the difference — `enabled`,
 * `last_run_status`, `last_run_result`, `pipeline_id` all ride on
 * {@link TriggerRecord} and reached `listTriggers` — and this function dropped
 * every one of them. Measured on a real instance (2026-09-24): three schedules
 * in `failed`, three unrelated causes, all three stored, none reachable. Asked
 * to repair them, the model wrote that it could not reconstruct the
 * configuration and replaced all three with invented ones.
 *
 * Returns '' when there is nothing to add, so an ordinary TODO and a healthy
 * schedule render exactly as before.
 */
export function triggerDetailLine(t: {
  enabled?: number | undefined;
  last_run_status?: string | undefined;
  last_run_result?: string | undefined;
  last_run_at?: string | undefined;
  pipeline_id?: string | undefined;
  pipeline_params?: string | undefined;
  effect?: string | undefined;
  next_run_at?: string | undefined;
  status?: string | undefined;
  paused_at?: number | undefined;
  paused_for?: string | null | undefined;
  /** The owner's own line on a reminder that reached none of their devices (`reminderDeliveryLine`). */
  reminder_delivery?: string | undefined;
  /** The plan's words are kept from this reader (`forChatReader`): its last run's text is not
   *  shown and the line says nothing about it, not even that none was stored. */
  words_hidden?: boolean | undefined;
  /** `last_run_result` is lynox's own sentence and lines in place of the run's result
   *  (`runEndShownAs`): shown, never withheld as someone else's run text. */
  last_run_result_own?: true | undefined;
},
// Reads the workflow of a completed plan that keeps its pause, to say whether its takeover comes
// first (`pausedDoneWorkflow`). Without it the sentence names the condition instead.
reader?: PausedDoneWorkflowReader | null,
// Set when someone else set up or changed the plan (`otherRunOf`), with the language of the note
// that stands in for the stored result: that result is not shown at all (`withheldRunTextNote`).
// `lines`: lynox's lines on a connection the run could not use, which the owner reads in a fenced
// block of their own; `last_run_result` is then the bare result, without them.
otherRun?: { run: OtherRun; language: NoticeLanguage; lines: readonly string[] } | undefined): string {
  let withheld = false;
  let fenced: string | undefined;
  const parts: string[] = [];
  // A paused plan says so first; it has no next run while it is paused (`plan-pause.ts`).
  const paused = isPaused(t);
  if (paused) parts.push(`PAUSED — ${pausedModelText(t, reader)}`);
  // A reminder's run is recorded done whether or not it reached a device; the owner reads here,
  // ahead of everything else, that it did not.
  if (t.reminder_delivery !== undefined) parts.push(t.reminder_delivery);
  // `enabled` is a 0/1 column and ABSENT means enabled — the column defaults to
  // 1, so `=== 0` is the test, not falsiness. A todo has no such field at all.
  if (t.enabled === 0) parts.push('SCHEDULE OFF — it will not fire');
  // NOT a whitelist of failure words. The writer stores 'success', 'failed' and
  // 'timeout' (task-manager: "preserves the actual outcome ('failed' vs
  // 'timeout')"), and an earlier draft here checked for 'failed' or 'error' —
  // a word nothing writes — while missing 'timeout', a word something does. A
  // whitelist also fails in the wrong DIRECTION: a status added later would
  // render as healthy. Anything recorded that is not success is a run the
  // reader needs to see; absent means never run, which is not a failure.
  // …and it is the blacklist that stays correct when a WORD is added, which is what
  // happened: `'stopped'` is not a failure, and rendering it as one told the model that
  // a task the owner halted on purpose was broken. The branch is unchanged — anything
  // that is not `success` is a run the reader needs to see — and only the LABEL is
  // chosen below.
  //
  // ⚠ The reason for keeping the branch is the LABEL, not the note below it. An earlier
  // version of this comment argued that dropping the branch would also silence the "no
  // next run" note "whose reason holds for a stopped one-shot" — which is false here: a
  // stopped one-shot is written `stopped`, which that note excludes by name, so it is
  // unreachable for every stopped row either way.
  //
  // `halted` and `interrupted` are the same case again. A halt at the approved maximum is the
  // run doing what it was told and waiting for the owner; an interrupted run is one the
  // engine lost, which is not a broken schedule either. Read as FAILED, the model goes
  // looking for a cause to repair that is not there.
  const ended = t.last_run_status !== undefined && t.last_run_status !== 'success';
  if (ended) {
    const when = t.last_run_at ? ` (${clean(t.last_run_at).slice(0, 16)})` : '';
    // The FIELD SEPARATOR is neutralised inside the reason, not only line
    // breaks. `parts.join(' · ')` means a reason carrying ` · workflow X` reads
    // as another field — two workflow attributions on one line, at the moment
    // the reader is deciding which workflow a repair must preserve. It costs a
    // middle dot in a provider's prose and removes the ambiguity entirely.
    // A stop that paused the plan stored "paused until the owner takes it over". That half holds only
    // while the plan is paused and open: taken over or with the switch off it is not paused, and
    // completed it has no takeover (`pausedModelText`). Otherwise the stored sentence is read without
    // it; the stored value stays, the takeover reads it (`scheduleOf`, `stopResults` in `takeover-core.ts`).
    const stored = (!paused || t.status === 'completed') && t.last_run_result === ACCESS_ENDED_PAUSED_RESULT
      ? ACCESS_ENDED_RESULT
      : t.last_run_result;
    const raw = clean(stored ?? '').split(FIELD_SEPARATOR).join(' - ').trim();
    // Someone else's plan: its run's text is that person's or from outside, and none of it reaches
    // the model. A fence around it named whose it was and still drew offers to do what it asked;
    // what the context holds gets offered. The line says there is text and the note below says
    // whose and where the owner reads it. A sentence lynox itself stores stays here.
    // Decided on the bare result, lines or not: lynox's lines on a connection the run could not use
    // go in the fenced block below, without the result, so the owner still reads them.
    // A plan whose words are kept from this reader says only how its last run ended and when.
    const hiddenText = t.words_hidden === true;
    withheld = !hiddenText && otherRun !== undefined && raw.length > 0 && t.last_run_result_own !== true && !engineRunResults().has(stored ?? '');
    const reason = raw.length === 0 ? 'no reason was stored' : cut(raw, FAILURE_REASON_CHARS);
    const lines = hiddenText || otherRun === undefined ? [] : otherRun.lines;
    if (lines.length > 0) fenced = cut(clean(lines.map((l) => `• ${l}`).join('\n')).split(FIELD_SEPARATOR).join(' - ').trim(), FAILURE_REASON_CHARS);
    parts.push(`last run ${endedLabel(t.last_run_status, t.last_run_result)}${when}${hiddenText ? '' : `: ${withheld ? 'it recorded text that lynox does not repeat here, see the note below' : reason}`}${fenced !== undefined ? ' (lines about a connection the run could not use are in the block below)' : ''}`);
    // …and whether that failure was the last word. `last run FAILED` alone does
    // not say: a cron row keeps its next run through a failure and tries again, a
    // one-shot loses it (`task-manager.ts` nulls the column) and does not. That is
    // the question a reader has after seeing a failure, and nothing here answered it.
    //
    // The test is per ROW. It lives inside the failure branch so a row that never
    // ran cannot reach it — a reminder created without a schedule, or a schedule
    // dropped before it ever fired, is not a broken one. `waiting`, `completed` and
    // `stopped` are then excluded by name, because those rows DID run: a parked one
    // comes back when its answer lands (`worker-loop.ts` re-arms it), a triaged one is
    // finished, a stopped one ended where its owner, or lynox, ended it — telling the model it
    // "will not try again" there invites the repair of a stop.
    //
    // KNOWN RESIDUAL, pinned by a test rather than left to be found: a schedule that
    // ran, failed and was un-subscribed AFTERWARDS still gets the note. True there,
    // just louder than the situation calls for. `triggers.source` does separate the
    // two, but reading it alone would not serve — `deriveSourceEffect` stamps 'cron'
    // on every reminder and backup row too, so that carve-out would silence a
    // genuinely dead one.
    //
    // "on its own" is load-bearing: `runTriggerNow` consults neither this column nor
    // `enabled`, so Run-now still works. The sentence says what will not happen by
    // itself and promises no repair — a new time is necessary and not sufficient,
    // since `enabled` and `status` gate the row too.
    //
    // The `effect` test is defensive typing, not what keeps a TODO out: `TaskRecord`
    // carries no `last_run_status`, so the branch above already does. It guards a
    // hand-built object, not a store row.
    if (t.effect !== undefined && !t.next_run_at && !paused
      && t.status !== 'completed' && t.status !== 'waiting' && t.status !== 'stopped') {
      parts.push('NO NEXT RUN — it will not try again on its own');
    }
  }
  // The WORKFLOW ID IS NOT THE FIELD TO LEAN ON, and an earlier revision of
  // this comment claimed the opposite — "the thing a repair has to preserve".
  // `target_workflow_id` is `REFERENCES workflows(id) ON DELETE SET NULL`, so
  // deleting the workflow NULLS it: in the one cause that names a missing
  // workflow, the id is already gone by the time anyone reads the row. Measured
  // on a real instance — the schedule that reported "target workflow no longer
  // exists" had an empty id, and I first read that as "it never had one".
  //
  // `params_json` has no foreign key and SURVIVES. It is the stored
  // configuration — the thing that was actually lost when a repair rewrote
  // three schedules from scratch — so it is rendered too, and its absence is
  // reported rather than inferred: an empty id beside stored params is a fact
  // the reader can act on, not a conclusion this line should draw.
  //
  // Both are cleaned like every other rendered field. Neither is reachable with
  // a line break today, but each is safe because of an invariant enforced two
  // modules away for a different reason and written down nowhere near here.
  if (t.pipeline_id) parts.push(`workflow ${clean(t.pipeline_id)}`);
  // A schedule whose EFFECT is to run a workflow and which has none is broken
  // as a matter of its own record, not by inference: the WorkerLoop dispatches
  // on `effect`, so this one dispatches to a workflow that is not there.
  //
  // Keyed on the effect and NOT on stored params, which was the first attempt
  // and would have missed the real case. Checked against the instance that
  // started this: of its three failing schedules, exactly the one reporting
  // "target workflow no longer exists" has effect=run_workflow with an empty
  // id — its params are `{}`. The other two are effect=run_agent and need no
  // workflow at all, so a params-keyed test would have said nothing about the
  // broken one and something about the healthy ones.
  else if (t.effect === 'run_workflow') parts.push('NO WORKFLOW LINKED — it dispatches to one and has none');
  if (t.pipeline_params) parts.push(`params ${cut(clean(t.pipeline_params), PARAMS_CHARS)}`);
  if (parts.length === 0) return '';
  const below = otherRun === undefined ? ''
    : `${withheld ? `\n    ${withheldRunTextNote(otherRun.language, otherRun.run)}` : ''}${fenced !== undefined ? `\n${otherRunTextBlock(otherRunPhrase(otherRun.run), fenced)}` : ''}`;
  return `\n    ↳ ${parts.join(FIELD_SEPARATOR)}${below}`;
}

/** Which run the fenced block names, as it did before the text was withheld. */
function otherRunPhrase(run: OtherRun): string {
  if (run.of === 'trigger') return `the last run of a trigger ${setUpByPhrase(run.by)}`;
  if (run.of === 'workflow') return `the last run of a trigger whose workflow was ${setUpByPhrase(run.by)}`;
  return 'the last run of a trigger whose workflow\'s author cannot be read';
}

/** Every set of caps a stop's way out can name (`budgetCapsToWaitFor`): one, the other, or both. */
const BUDGET_WAIT_CAPS: readonly (readonly BudgetCapName[])[] = [['daily'], ['monthly'], ['daily', 'monthly']];

/**
 * The worker's notices that are functions. Each is either listed with every sentence it can
 * return, all fixed (out of a closed set, never a value from a run), or named as one that
 * puts in a value and so stays out of the results lynox shows freely. A new notice that is a
 * function must be put in one of the two; a test fails until it is.
 */
export const FIXED_NOTICE_SENTENCES: { readonly [K in keyof WorkerNotices]?: (notices: WorkerNotices) => readonly string[] } = {
  memberEndForMandates: (notices) => MEMBER_ENDS.map((end) => notices.memberEndForMandates(end)),
  runEndForMandates: (notices) => MEMBER_ENDS.map((end) => notices.runEndForMandates(end)),
  resumedRunNotContained: (notices) => [true, false].map((provisioned) => notices.resumedRunNotContained(provisioned)),
  budgetCutWaitWayOut: (notices) => BUDGET_WAIT_CAPS.flatMap((caps) => [true, false].flatMap((canRaise) => [false, true].map((own) => notices.budgetCutWaitWayOut(caps, canRaise, own)))),
};
/**
 * Notices named in {@link VALUE_NOTICES} with a form that puts in no value, listed with that form
 * alone: fixed text, shown freely. Every form with a value stays out. `workflowGone(undefined)`: the
 * skip of a plan whose workflow link is gone (`worker-loop.ts`), a run with no row of its own.
 */
export const VALUE_NOTICE_BARE_FORMS: { readonly [K in keyof WorkerNotices]?: (notices: WorkerNotices) => readonly string[] } = {
  workflowGone: (notices) => [notices.workflowGone(undefined)],
};
export const VALUE_NOTICES: ReadonlySet<keyof WorkerNotices> = new Set<keyof WorkerNotices>([
  'consentManyTitle', 'consentOneBody', 'failed', 'workflowRefUnresolved',
  'workflowStepIdReserved', 'stoppedWith', 'titleWithNote', 'workflowIncomplete',
  'helperPlanFailedTitle', 'helperWorkflowIncomplete', 'helperWatchTitle', 'questionFrom',
  'helperQuestionTitle', 'budgetCut', 'stepReported', 'stepReportedItem', 'unnamedStep',
  'stepReportedUnnamed', 'stepFailedUnnamed', 'stepDeclinedUnnamed', 'stepFailed',
  'stepFailedItem', 'stepDeclined', 'stepDeclinedItem', 'workflowRef', 'workflowReply',
  'workflowCompleted', 'workflowGone', 'eventReason', 'eventsNotRun', 'unknownEffect',
  'watchChanged', 'watchSeedLead', 'watchFetchFailed', 'watchFetchReason',
  'watchPolicyRefused',
  // A run that never started: the task's title, the budget's amounts, the times it names.
  // `hookBlocked` puts in nothing, but is only ever stored with its next step after it.
  'notRunTitle', 'capReached', 'ownCapReached', 'periodStarts', 'notRunRetryAt', 'capTooSmall', 'hookBlocked',
  'waitingForOthers', 'resetToday', 'resetTomorrow', 'resetOn', 'sinceOn',
  // A workflow's limit per run below its first step, and a run a spending limit stopped: the
  // amounts, the steps and the plan's title.
  'runLimitTooLow', 'limitStopLead', 'limitStopKept', 'limitStopTitle',
  // A run held by a locked tier: it names the tier.
  'slotLocked',
  // A workflow that was refused a page: said in its report and push, never stored as a result. The
  // first puts in nothing, the second the run and the workflow. A scheduled task refused a page: said
  // in its push only, never stored. The push of a workflow refused a page puts in nothing either.
  'workflowReadRefused', 'workflowReadRefusedPush', 'workflowReadRefusedReply', 'taskReadRefusedNoAnswer', 'taskReadRefusedOwnerReport',
  // A webhook trigger whose events keep failing: it puts in how many failed. Said in a push only.
  'webhookAlarm',
]);

/**
 * The results lynox itself stores on a plan's run: its own sentences, shown as they are. Only
 * fixed sentences, matched whole: every fixed notice of the worker in every language (it records
 * them in the instance's language, and one of another language is lynox's own just the same),
 * and the fixed English results. A notice that puts in a name, an id or any other value is not
 * here, so a result built from one stays in the block. Built on first use, after the modules it
 * reads have loaded.
 */
/**
 * The worker's sentences that are only ever part of a result, never one whole: the reason and the
 * next step of a run that did not start are stored joined. Kept out of {@link engineRunResults}, so
 * a run's own text that reads exactly like one of them is not shown as lynox's.
 */
export const FRAGMENT_NOTICES: ReadonlySet<keyof WorkerNotices> = new Set<keyof WorkerNotices>([
  'capUnverifiable', 'holdExhausted', 'capNextSelf', 'capRestart', 'capSupportIfStays',
  'notRunWaits', 'notRunWaitsCheck', 'notRunSkipped', 'notRunWatchNext', 'notRunWatchFirst',
  'notRunByHand', 'notRunEventNotAgain', 'notRunEndsAnswer', 'notRunEndsContent', 'waitingNext', 'contentRefused', 'contentNextTask',
  'contentNextWatch', 'logNamesReason',
  // The way out of an event's limit-stop reason, said inside it or left out of it.
  'eventLimitsWay',
  'eventLimitsSupport',
  // The way out a not-started event's reason ends on, said as stored or replaced.
  'eventRunLimitWay',
  // Stored only after the locked-tier notice of a one-shot it switched off.
  'slotLockedSwitchedOff',
  // Said in a push only, never stored: a run's own text that reads like it is not lynox's.
  'taskReadRefusedOwnerReport',
]);

let engineResults: ReadonlySet<string> | undefined;
export function engineRunResults(): ReadonlySet<string> {
  engineResults ??= new Set([
    ...Object.values(WORKER_NOTICES).flatMap((notices) => Object.entries(notices)
      .filter((e): e is [string, string] => typeof e[1] === 'string' && !FRAGMENT_NOTICES.has(e[0] as keyof WorkerNotices))
      .map(([, v]) => v)),
    ...Object.values(WORKER_NOTICES).flatMap((notices) => Object.values(FIXED_NOTICE_SENTENCES).flatMap((sentences) => sentences?.(notices) ?? [])),
    ...Object.values(WORKER_NOTICES).flatMap((notices) => Object.values(VALUE_NOTICE_BARE_FORMS).flatMap((sentences) => sentences?.(notices) ?? [])),
    ACCESS_ENDED_RESULT, ACCESS_ENDED_PAUSED_RESULT, PLAN_ENDED_RESULT, CHAT_DELETED_RESULT,
    MANDATE_UNSTAMPED_RESULT, PLAN_OF_ANOTHER_RESULT, PLAN_RUN_UNRECORDED_RESULT, WEBHOOK_ASKS_RESULT,
    WAIT_EXPIRED_RESULT, MANDATE_ENDED_RESULT, WATCH_URL_MISSING_RESULT, WATCH_READ_UNRECORDED_RESULT,
    FOREIGN_ANSWER_STOPPED_SCHEDULED, FOREIGN_ANSWER_STOPPED_ONE_SHOT,
    ERASED_PLAN_RESULT, ERASED_PLANS_UNREADABLE_RESULT,
  ]);
  return engineResults;
}

/**
 * Which run a trigger's stored result comes from, when someone other than the owner set up or
 * changed the plan: the trigger itself (`setUpByOther`, the test the failure escalation applies),
 * else the workflow it ran: first as the run's end recorded it (`last_run_of`, `runOfAtEnd`), then
 * as its record reads now (`planMakerOf`, the test the diagnosis applies). A workflow whose maker
 * cannot be read (no link left, no record, no reader, a read that failed) counts too, without a
 * person, unless the run's end recorded it as the owner's. `undefined` for the owner's plan, whose
 * line stays as it is.
 */
export function otherRunOf(
  t: { created_by?: string | null | undefined; mandate_editor?: string | null | undefined; pipeline_id?: string | undefined; effect?: string | undefined; last_run_of?: RecordedRunOf | undefined },
  workflowAuthorship?: ((id: string) => { createdBy?: string | null | undefined; mandateEditor?: string | null | undefined } | undefined) | undefined,
  // The reader's own tag: a plan they set up or last changed is their own (`own`).
  self?: string | undefined,
): OtherRun | undefined {
  // Where the owner reads the text: a trigger that runs a workflow records it there. Its effect says
  // so also after the workflow was deleted, when the link to it is gone, and so does its run's end.
  const runsWorkflow = t.effect === 'run_workflow' || (t.pipeline_id !== undefined && t.pipeline_id !== '') || t.last_run_of !== undefined;
  if (setUpByOther(t)) return { of: 'trigger', by: shownMandate(t), runsWorkflow, own: self !== undefined && (t.mandate_editor ?? t.created_by) === self };
  if (!runsWorkflow) return undefined;
  // The run's end could not read its workflow's maker: whatever the record says now, it is not shown.
  if (t.last_run_of === 'unreadable') return { of: 'unreadable', runsWorkflow };
  const id = t.pipeline_id ?? '';
  let read: { createdBy?: string | null | undefined; mandateEditor?: string | null | undefined } | undefined;
  const maker = id === '' || workflowAuthorship === undefined ? { kind: 'unknown' as const } : planMakerOf(() => (read = workflowAuthorship(id)));
  if (maker.kind === 'other') return { of: 'workflow', by: maker.by, runsWorkflow, own: self !== undefined && (read?.mandateEditor ?? read?.createdBy) === self };
  // Someone else's workflow when it ran, the owner's or unknown now (taken over, deleted): nobody named.
  if (t.last_run_of === 'workflow') return { of: 'workflow', runsWorkflow };
  // The owner's workflow when it ran, not someone else's now: their own text, also after the
  // workflow is deleted, loses its record, or the reader has no run history.
  if (t.last_run_of === 'owner') return undefined;
  // No end recorded whose it was (one from before this was recorded), and no record to read: a
  // workflow gone, missing or unread.
  if (maker.kind === 'unknown' || read === undefined) return { of: 'unreadable', runsWorkflow };
  return undefined;
}

/**
 * What a completed paused plan's line reads its workflow's case with (`pausedDoneWorkflow`). For a
 * person with access it also asks whether a new plan of theirs on that workflow would be refused,
 * by the rule `task_create` refuses by (U-489); for anyone, whether one would be refused for what
 * the workflow is (U-522).
 */
function doneReader(agent: IAgent): PausedDoneWorkflowReader | null {
  const principal = agent.principal;
  const history = agent.toolContext.runHistory;
  // Asked only at a completed paused workflow plan, as `owner` in taskReaderOf is: the owner may plan on any workflow.
  const owner = isOwnerPrincipal(principal);
  return pausedDoneReaderOf(history, agent.toolContext.mandateEnds,
    // As `task_create` refuses a new plan of theirs: first on a workflow written in a chat they may not read.
    (id) => (owner ? null
      : workflowHiddenFromReader(principal, { history, containment: agent.toolContext.containment ?? null, threads: agent.toolContext.threadStore }, id) ? 'chat_unreadable'
      : foreignWorkflowScheduleRefusalKind(principal, id, history)),
    // What the workflow is, by the rule `task_create` refuses by: in chat, a workflow that waits for
    // the owner's stamp is refused to anyone (U-522).
    (id) => {
      if (!history) return null;
      const planned = history.getWorkflowExact(id);
      return planned === undefined ? null : newPlanRefusalKind(planned, () => history.workflowStampState(planned), true);
    },
    owner);
}

/**
 * Whether `agent`'s reader may not read the words of plan `t` (`planChatUnreadable`): the rule
 * {@link forChatReader} lists by, and the one `task_update` refuses an edit of those words by. The
 * owner reads every plan; a to-do is no plan. Fail-closed: what cannot be read hides the words.
 */
function planWordsHiddenFrom(agent: IAgent, t: { id: string; title: string }): boolean {
  if (isOwnerPrincipal(agent.principal) || !('effect' in t) || !('source' in t)) return false;
  const plan = t as typeof t & { effect: TriggerRecord['effect']; pipeline_id?: string | undefined };
  const ctx = agent.toolContext;
  return planChatUnreadable(plan, ctx.runHistory, {
    unreadable: (chats) => chatsReaderCannotRead(agent.principal, ctx.runHistory, ctx.containment, ctx.threadStore, chats),
    gone: (chats) => chatsGone(ctx.threadStore, chats),
  });
}

/**
 * `t` as `agent` may read it: a plan whose words come from a chat that agent's reader may not read,
 * or from a chat that is gone (`planChatUnreadable`, the rule of the trigger routes and the worker
 * loop's pushes), is listed without them, as GET /api/triggers lists it (`withoutChatWords`): no
 * title (`unsharedChatPlan` names it instead, as a push does), no instruction, no parameters, no
 * last result (the line says only how its last run ended), no watched page. A completed paused
 * plan's hint keeps its case, as the route keeps it without the name: the hint never names the
 * workflow (`pausedDoneModelText`).
 * What stays is that it exists, its schedule and its status. The owner reads every plan whole; a
 * to-do is no plan and is returned as it is. Fail-closed: what cannot be read hides the words.
 * Within the run of a plan, a plan given whole is noted (`notePlanWordsRead`), so what the run
 * writes after that records the chats that decide whether its words show. Only the listing reaches
 * that note (`task_list`), so it is a listed one: chats, no mark (`notePlanWordsRead`). `noted`: the
 * caller noted it already, before a write ({@link notePlanBeforeWrite}).
 */
export function forChatReader<T extends { id: string; title: string }>(agent: IAgent, t: T, noted = false): T {
  if (!planWordsHiddenFrom(agent, t)) {
    if (!noted && 'effect' in t && 'source' in t) notePlanWordsRead(agent, t as typeof t & PlanEffect, /* listed */ true);
    return t;
  }
  // A stop sentence lynox stored itself is no chat's words, and the line reads who stopped the run
  // from it (`endedLabel`): blanked, a stop lynox made would read as the owner's.
  const stored = (t as { last_run_result?: unknown }).last_run_result;
  return {
    ...t,
    title: WORKER_NOTICES[agent.noticeLanguage ?? noticeLanguage(undefined)].unsharedChatPlan,
    description: '',
    pipeline_params: undefined,
    last_run_result: typeof stored === 'string' && LYNOX_STOP_RESULTS.has(stored) ? stored : undefined,
    last_run_member_notes: undefined,
    last_run_withheld: undefined,
    last_run_refused: undefined,
    watch_config: undefined,
    words_hidden: true,
  };
}

/** {@link formatTaskLine} for `t` as `agent` may read it ({@link forChatReader}). */
function formatTaskLineFor(
  agent: IAgent,
  t: Parameters<typeof formatTaskLine>[0] & { title: string },
  suffix = '',
  workflowReader?: PausedDoneWorkflowReader | null,
  noted = false,
): string {
  // The completed paused plan's hint is read with the same reader for a hidden plan: it gives the
  // case, so the model offers the right way out, and never the workflow's name.
  return formatTaskLine(forChatReader(agent, t, noted), taskReaderOf(agent), suffix, workflowReader);
}

/**
 * Within the run of a plan, notes plan `t` before a write that answers with it whole
 * ({@link forChatReader}): a note that fails refuses the write, rather than failing after it.
 * A plan this reader may not read is answered without its words and needs no note.
 */
function notePlanBeforeWrite(agent: IAgent, t: TriggerRecord | undefined): void {
  if (t !== undefined && !planWordsHiddenFrom(agent, t)) notePlanWordsRead(agent, t);
}

// Accepts both a TODO (TaskRecord: has priority + due_date) and an agent-trigger
// (TriggerRecord: neither) since v42 split them — priority/due_date are optional
// so a trigger renders without them.
function formatTaskLine(
  t: EscalationRecord & { id: string; title: string; status: string; assignee: string | null; scope_type: string; scope_id: string; priority?: string | undefined; due_date?: string | null | undefined; enabled?: number | undefined; last_run_status?: string | undefined; last_run_result?: string | undefined; last_run_member_notes?: readonly string[] | undefined; last_run_withheld?: true | undefined; last_run_refused?: RunRefusedLines | undefined; last_run_of?: RecordedRunOf | undefined; last_run_notes_migrated?: true | undefined; last_run_at?: string | undefined; pipeline_id?: string | undefined; pipeline_params?: string | undefined; effect?: string | undefined; next_run_at?: string | undefined; paused_at?: number | undefined; paused_for?: string | null | undefined; created_by?: string | null | undefined; mandate_editor?: string | null | undefined; words_hidden?: boolean | undefined },
  // Callers used to append their own suffix to the RESULT of this function.
  // That was harmless while the result was one line; with a detail line it put
  // "— next run: …" underneath "workflow <id>", where it reads as a property of
  // the workflow. The suffix belongs on the head line, so it is passed in
  // rather than concatenated on.
  reader: TaskReader,
  suffix = '',
  // Reads the workflow of a completed plan that keeps its pause (`triggerDetailLine`).
  workflowReader?: PausedDoneWorkflowReader | null,
): string {
  // Title, assignee, scope and due date as stored, without the characters that render as nothing
  // (`hidden-text.ts`): the model's write tools refuse them, but a plan saved before, or through
  // another path, carries them.
  const scope = t.scope_type === 'context' && !t.scope_id ? '' : ` (${t.scope_type}:${stripHidden(t.scope_id)})`;
  const due = t.due_date ? ` — due ${stripHidden(t.due_date)}` : '';
  const assign = t.assignee ? ` @${stripHidden(t.assignee)}` : '';
  const prio = t.priority ? `[${t.priority.toUpperCase()}] ` : '';
  // Whose plan the run's text comes from is read only for a run whose result the line shows.
  const ended = t.last_run_status !== undefined && t.last_run_status !== 'success';
  const delivery = t.effect === 'notify' ? reminderDeliveryLine(reader.escalation(t)) : undefined;
  const other = otherRunFor(t, reader, ended);
  // Someone else's run, read by the owner: its result bare, decided on alone; the lines a run end
  // wrote go in a block of their own (`otherRunFor`). Anyone else reads the end as `runEndShownAs`
  // gives it: where that is lynox's sentence and lines in place of the result, it is not withheld;
  // where it is the result with the owner's block replaced, or holds the named line after a refused
  // page (a recipient from what the run read), it is the run's text and is.
  const ownerOfOther = other !== undefined && reader.owner();
  const end = ownerOfOther || !hasMemberEnd(t) ? { text: t.last_run_result, own: false }
    : runEndShownAs(t, reader.principal, { forMandates: reader.forMandates(t), readRefusedReport: WORKER_NOTICES[reader.language].taskReadRefusedOwnerReport });
  return `${prio}${t.id} ${stripHidden(t.title)}${assign}${scope}${due} [${t.status}]${suffix}${triggerDetailLine({ ...t, ...(delivery !== undefined ? { reminder_delivery: delivery } : {}), last_run_result: end.text, ...(end.own ? { last_run_result_own: true as const } : {}) }, workflowReader, other)}`;
}

/**
 * What the owner reads on a reminder whose push reached none of their devices, from the record
 * {@link escalationRecordFor} hands them (anyone else gets none, so reads nothing here).
 * `undefined` for a reminder that was sent, or that has no record.
 */
export function reminderDeliveryLine(record: EscalationRecord | undefined): string | undefined {
  if (record?.last_escalation_at === undefined) return undefined;
  const when = ` (${clean(record.last_escalation_at).slice(0, 16)})`;
  switch (record.last_escalation_outcome) {
    case 'not_delivered':
      switch (record.last_escalation_case) {
        case 'no_subscription': return `REMINDER NOT DELIVERED${when}: none of the owner's devices is set up for push notifications, or their setup expired (Settings › Channels › Push notifications)`;
        case 'send_failed': return `REMINDER NOT DELIVERED${when}: the push service did not accept it or could not be reached`;
        default: return `REMINDER NOT DELIVERED${when}: none of the owner's devices received it`;
      }
    case 'no_channel': return `REMINDER NOT DELIVERED${when}: push notifications were not available on this instance`;
    case 'unconfirmed': return `REMINDER RAISED, SENDING NOT CONFIRMED${when}: whether it went out is not known`;
    default: return undefined;
  }
}

/**
 * Someone else's run as `triggerDetailLine` reads it. `lines`: the member-connection lines its end
 * wrote, for the owner alone (anyone else reads lynox's lines for them in place of the result,
 * through `runEndShownAs`); never v80's split, whose entry may hold the run's own text.
 */
function otherRunFor(t: Parameters<typeof otherRunOf>[0] & { last_run_member_notes?: readonly string[] | undefined; last_run_notes_migrated?: true | undefined }, reader: TaskReader, ended: boolean): { run: OtherRun; language: NoticeLanguage; lines: readonly string[] } | undefined {
  const run = ended ? otherRunOf(t, reader.workflowAuthorship, reader.self) : undefined;
  if (run === undefined) return undefined;
  const lines = reader.owner() && t.last_run_notes_migrated !== true ? t.last_run_member_notes ?? [] : [];
  return { run, language: reader.language, lines };
}

/**
 * Who reads a task line: the owner reads a last run's member-connection lines under its result;
 * anyone else, for a run that has them, the fixed sentence in its place, and their own lines in
 * place of the owner's on refused steps (`runEndShownAs`, as the trigger routes read it).
 */
interface TaskReader {
  readonly owner: () => boolean;
  /** Whose reading it is, for the person a run is for (`runIsFor`). */
  readonly principal: RequestPrincipal;
  /** A trigger's last wakeup as this reader may read it (`escalationRecordFor`). */
  readonly escalation: (t: EscalationRecord) => EscalationRecord | undefined;
  /** The sentence for the last run's end, by its stored status and whether it has lines (`endForMandates`). */
  readonly forMandates: (t: Parameters<typeof endForMandates>[1]) => string;
  /** The language of lynox's own sentences in the listing (`withheldRunTextNote`). */
  readonly language: NoticeLanguage;
  /** Who made a workflow, for a trigger that runs one (`otherRunOf`); absent without a run history. */
  readonly workflowAuthorship?: ((id: string) => { createdBy?: string | null | undefined; mandateEditor?: string | null | undefined } | undefined) | undefined;
  /** The reader's own tag (`otherRunOf`). The owner's never matches: a plan read here as another's carries a mandate's tag. */
  readonly self?: string | undefined;
}

/** Asked only for a row whose last run has lines. */
function taskReaderOf(agent: IAgent): TaskReader {
  return {
    owner: () => isOwnerPrincipal(agent.principal),
    principal: agent.principal,
    escalation: (t) => escalationRecordFor(t, agent.principal),
    forMandates: (t) => endForMandates(WORKER_NOTICES[agent.noticeLanguage ?? noticeLanguage(undefined)], t),
    language: agent.noticeLanguage ?? noticeLanguage(undefined),
    workflowAuthorship: workflowAuthorshipOf(agent),
    self: principalTag(agent.principal),
  };
}

/**
 * The run history's workflow record reader, when the context has one that reads it. A person with
 * access reads a workflow's marks as they read a trigger's (`workflowAuthorshipFor`): another
 * mandate's tag says only that a mandate made it, never which one.
 */
function workflowAuthorshipOf(agent: IAgent): TaskReader['workflowAuthorship'] {
  const history = agent.toolContext.runHistory;
  if (!history || typeof history.getWorkflowAuthorship !== 'function') return undefined;
  return (id) => workflowAuthorshipFor(history.getWorkflowAuthorship(id), agent.principal);
}

// Catches an LLM output failure mode where the model emits an escaped close-quote
// mid-string, causing the intended next JSON keys to land inside `description`
// (or `title`) as literal text (e.g. `...strategy.","schedule":"0 2 * * 4"`).
// Strict schema validation can't catch this — the JSON parses fine, the string
// just contains garbage.
//
// Pattern: close-quote + comma + open-quote + known task_create key + close-quote
// + colon + value-start. Value-start covers strings (`"`), arrays (`[`),
// numbers (`0-9`), and booleans (`t`/`f`) — `tags` smuggles as `","tags":[...]`
// so the value-side has to be permissive. Specific enough on the key-side to
// keep false positives away from legitimate prose. JSON keys are always
// double-quoted in real payloads, so the single-quote branch was dead weight.
const EMBEDDED_TASK_PARAMS_PATTERN =
  /"\s*,\s*"(schedule|priority|assignee|due_date|parent_task_id|watch_url|watch_interval_minutes|workflow_id|scope|tags|title)"\s*:\s*["[\dtf]/i;

function detectEmbeddedParams(field: string, value: string | undefined): string | null {
  if (!value) return null;
  const match = value.match(EMBEDDED_TASK_PARAMS_PATTERN);
  if (!match) return null;
  const paramName = match[1];
  return `Error: ${field} contains what looks like escaped JSON fragments of other task_create parameters (matched: "${paramName}"). These must be passed as separate top-level parameters, not embedded inside ${field}. Retry the call with schedule, priority, assignee, tags, etc. as their own fields.`;
}

/** The tag a write under the owner's principal records when the owner did not write the turn: the
 *  run's own (`trigger:<id>`, `workflow:<id>`), or the unknown run's tag, never the owner's. */
function runTagOf(agent: IAgent): string {
  return isRunTag(agent.writeAuthor) ? agent.writeAuthor! : UNKNOWN_RUN_TAG;
}

/**
 * The sentence a reported row owes the reader when the scheduler will NOT run it
 * yet.
 *
 * Drawn over the BEHAVIOUR, not over the branch: `getDue` holds back every
 * `run_agent` row with no `confirmed_at`, with no carve-out for how it was made
 * (`trigger-store.ts`). Each branch used to speak for itself — one said
 * "watching <url> every 60min", others reported a next run — and each was wrong
 * the same way for the same reason. One predicate, appended wherever a row is
 * reported, is the only shape that cannot drift apart again: a branch that
 * forgets it says nothing extra, and a row that is not held back gets no
 * sentence it does not deserve. A workflow trigger is NOT held back by this gate
 * (its consent sits on the workflow), and an edit that changes what a trigger
 * runs clears the stamp, so the update path needs it too.
 */
function pendingConsent(task: object, byOwner: boolean): string {
  // Takes the union both creators return (a TODO has neither field) and reads
  // the two fields the gate reads. Narrowed here rather than cast per call site:
  // a caller that has to shape its argument is a caller that can shape it wrong.
  const row = task as { effect?: unknown; confirmed_at?: string | undefined; created_by?: string | undefined; edited_by?: string | undefined };
  // Held back: an agent run nobody confirmed (`getDue`), or any row a mandate created or last
  // changed that the owner has not stamped, whatever its effect (`mandateNeedsOwnerStamp`, the
  // test the worker applies).
  const held = (row.effect === 'run_agent' && !row.confirmed_at) || ('effect' in row && mandateNeedsOwnerStamp(row));
  if (!held) return '';
  // Only the owner confirms (`POST /api/tasks/:id/confirm`): a mandate's session is told who does,
  // so it does not ask the person it works for to confirm what they cannot.
  return byOwner
    ? ' — it runs once you confirm it under Automation › Triggers.'
    : ' — it runs only after the owner of this lynox confirms it under Automation › Triggers. The person in this chat has delegated access and cannot confirm it: tell them the owner has to.';
}

/**
 * What a created row's report ends with: the consent it waits for, which names where it stands,
 * or else where the web UI lists it. The place is read off the row the store returned, not off
 * the branch that made it: a to-do assigned to lynox becomes a trigger (`createsTrigger`), and
 * only a trigger carries `effect`. The Automation hub lists triggers under Triggers
 * (`GET /api/triggers`) and to-dos under Tasks (`GET /api/tasks`).
 */
function createdNote(task: object, byOwner: boolean): string {
  const consent = pendingConsent(task, byOwner);
  if (consent !== '') return consent;
  return `. It is listed under Automation › ${'effect' in task ? 'Triggers' : 'Tasks'}.`;
}

/**
 * Where someone the owner let in reads what they get when a plan runs: the plan's card, which says it
 * per kind in fixed words (`triggers.grant_end.*`, TriggersView), never the model's retelling of it
 * (U-837, U-853). The report only points there, in their dialog language.
 */
export const GRANT_END_POINTER: Readonly<Record<'de' | 'en', string>> = Object.freeze({
  en: 'What you get when it runs is shown on its card under Automation › Triggers.',
  de: 'Was du bekommst, wenn er läuft, steht auf seiner Karte unter Automation › Trigger.',
});

/**
 * The line a created trigger's report ends with in the session of someone the owner let in. None in
 * the owner's, and none for a row whose card shows no such line (only a run or a workflow has one),
 * so the pointer never sends the person to a card that says nothing (U-853).
 */
function grantEndNote(agent: IAgent, task: object): string {
  if (isOwnerPrincipal(agent.principal)) return '';
  const effect = (task as { effect?: unknown }).effect;
  if (effect !== 'run_agent' && effect !== 'run_workflow') return '';
  return `\nTell the person in this chat: ${GRANT_END_POINTER[agent.dialogLanguage ?? 'en']}`;
}

/**
 * A row someone the owner let in set up waits for the owner's stamp: it runs once the owner confirms,
 * whenever that is, so its report names no run time (the time it would have run reads as a promise;
 * U-837). The owner confirms their own row, so their report keeps the time.
 */
function waitsForOwner(task: object, byOwner: boolean): boolean {
  return !byOwner && pendingConsent(task, false) !== '';
}

/**
 * The page a `task_create` call sets up a watch on, or `null`: the handler takes `workflow_id`
 * first, then `schedule`, and only then `watch_url`, so a call with one of those creates no watch.
 */
function watchedUrl(input: TaskCreateInput): string | null {
  if (input.workflow_id || input.schedule) return null;
  return input.watch_url ? input.watch_url : null;
}

/**
 * Why no watch is created on `url`, as the call's error, or `null`. A watch only reads its page,
 * unattended and again and again: an address a server may run as a write (`?_method=DELETE`, a
 * GraphQL mutation) would send that write on every check, and a page the network policy forbids
 * is not watched only to fail on every poll.
 */
function watchRefusal(url: string, ctx: HostPolicyContext): string | null {
  if (readAddressWrites(url)) return `Error: watch_url ${WATCH_OVERRIDE_REFUSAL} No watch was created. Pass the address of the page without the override or the mutation.`;
  const refusedBy = watchPolicyRefusal(url, ctx);
  if (refusedBy !== null) return `Error: watch_url not watched: ${refusedBy.why} No watch was created.${refusedBy.wayOut === '' ? '' : ` ${refusedBy.wayOut}`}`;
  return null;
}

export const taskCreateTool: ToolEntry<TaskCreateInput> = {
  undo: 'compensatable',
  // After content from outside, the page a watch reads goes through the origin check as a read: the
  // model chose its address, and once the owner confirms the watch under Automation → Triggers the
  // worker reads it unattended and again and again, so data in its path or host name would leave on
  // every check. It is checked like `http_request`'s GET, once, when the watch is created; its
  // question says how often the page is read, and that the yes does not confirm the watch
  // (`watchEveryMinutes`). A page a search listed needs no question (`readAddress`).
  // A watch the handler would refuse (`watchRefusal`) is refused before that question: a yes to
  // it could not create the watch. An address with a `secret:` reference is left to the handler,
  // which checks it with the reference resolved.
  refusesUnasked: (input, ctx) => {
    const url = watchedUrl(input);
    return url === null || extractSecretRefNames(url).length > 0 ? null : watchRefusal(url, ctx);
  },
  sendTargetsWhenLatched: (input) => {
    const url = watchedUrl(input);
    return url === null ? null : hostTargets(url);
  },
  readCarriesAddress: (input) => {
    const url = watchedUrl(input);
    return url !== null && carriesAddress(url);
  },
  readAddress: (input) => watchedUrl(input),
  readUrl: (input) => watchedUrl(input),
  definition: {
    name: 'task_create',
    description: 'Create a task for a concrete deliverable with a deadline or assignee. Not for general notes (use memory_store with status namespace). Only create tasks when the user requests it or a clear action item emerges.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Task title' },
        description: { type: 'string', description: 'Task description' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'], description: 'Priority level. Default: medium' },
        assignee: { type: 'string', description: 'Who is responsible: "user" (the human), "lynox" (the agent), or a custom name. Default: unassigned.' },
        due_date: { type: 'string', description: 'Soft deadline (YYYY-MM-DD). Does NOT trigger execution. For one-shot future execution use run_at.' },
        run_at: { type: 'string', description: 'ISO 8601 datetime for one-shot future execution, ALWAYS in UTC with a `Z` suffix (e.g. "2026-04-25T07:00:00Z" for 9am Europe/Zurich in summer). The user phrases requests in their LOCAL clock ("tomorrow 9am", "in 2 hours") — convert to UTC by adding the offset shown in the `[Now: …; user local …]` marker before writing. Without run_at, lynox-assignee tasks fire immediately. Mutually exclusive with schedule.' },
        scope: { type: 'string', description: 'Scope as "type:id" (e.g., "client:acme"). Default: current project scope.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags for categorization' },
        parent_task_id: { type: 'string', description: 'Parent task ID for subtasks' },
        schedule: { type: 'string', description: 'Cron schedule for recurring tasks, read in UTC (e.g. \'0 7 * * *\' runs daily at 07:00 UTC: 8am Europe/Zurich in winter, 9am in summer), or shorthand (\'30m\', \'1h\', \'6h\', \'1d\'). The user names hours in their LOCAL clock: convert by the offset in the `[Now: …; user local …]` marker before writing, and say that the local hour moves by one with daylight saving time. The next run in the answer is UTC as well. For a one-shot future task use run_at instead.' },
        watch_url: { type: 'string', description: 'URL to monitor for changes. Creates a watch task that checks periodically.' },
        watch_interval_minutes: { type: 'number', minimum: 5, description: 'How often to check the watched URL (in minutes). Default: 60. Minimum: 5.' },
        workflow_id: { type: 'string', description: 'ID of a stored workflow to execute on this schedule.' },
        params: { type: 'object', description: 'Values for the workflow\'s {{params.<name>}} placeholders, re-targeting THIS firing (needs workflow_id).' },
      },
      required: ['title'],
    },
  },
  handler: async (input: TaskCreateInput, agent: IAgent): Promise<string> => {
    const managerRef = agent.toolContext.taskManager;
    if (!managerRef) return 'Error: Task manager not available.';

    const embeddedErr = detectEmbeddedParams('description', input.description)
      ?? detectEmbeddedParams('title', input.title);
    if (embeddedErr) return embeddedErr;

    // No character that renders as nothing (`hidden-text.ts`), on every task, firing or not: a
    // plan copied from someone else's would bring its hidden instructions along, and the owner's
    // own plan needs no stamp. The injection scan below cannot catch it, as it folds them away.
    const hidden = findHiddenChar({
      title: input.title, description: input.description, tags: input.tags, params: input.params,
      assignee: input.assignee, scope: input.scope, watch_url: input.watch_url,
    });
    if (hidden) return `Error: ${hiddenCharRefusal('task', hidden)}`;

    // `params` only reaches a workflow run. Silently dropping it would look like
    // a successful batch schedule that in fact re-targets nothing.
    if (input.params !== undefined && !input.workflow_id) {
      return 'Error: `params` re-targets a stored workflow and only applies together with `workflow_id`. Pass the workflow to run, or drop `params`.';
    }

    // Injection defense-in-depth (triggers-consent / SEC leg): an agent that
    // ingested poisoned content (mail / web / doc) could be steered into SCHEDULING
    // a trigger whose instruction IS the attack, which then runs autonomously under
    // the weaker background guard. The consent gate stops it from RUNNING unattended
    // (agent-created run_agent triggers land unconfirmed); this additionally refuses
    // to CREATE a *firing* trigger whose title/description carries injection markers,
    // so a poisoned schedule never lands (and never presents a tempting "confirm" to
    // the human). Scoped to firing triggers (schedule / watch / run_at / lynox
    // auto-trigger) — a plain user-TODO fires nothing, so it isn't gated (no FP on a
    // legit "mail X to a@b.com" reminder). The human HTTP create route is NOT scanned
    // (the human is the trusted author + the confirmer).
    //
    // `workflow_id` joins the list because a pipeline task FIRES: createPipelineTask
    // forces `assignee: 'lynox'` internally, and a lynox-assignee task with no
    // run_at fires immediately — so a caller who passed neither assignee nor
    // schedule slipped past this scan while creating a firing trigger.
    const willFire = Boolean(input.schedule) || Boolean(input.watch_url)
      || Boolean(input.run_at) || input.assignee === 'lynox' || Boolean(input.workflow_id);
    if (willFire) {
      // `params` is scanned with the rest: its values are interpolated into the
      // step tasks of a workflow that then runs UNATTENDED, so it is the same
      // channel the title/description scan exists to close — an agent that
      // ingested poisoned content must not be able to steer a confirmed workflow
      // through its re-target values. The patterns are instruction- and
      // marker-shaped (the exfil one needs a URL verb clause, the mail one an
      // `@`), so an ordinary batch range or API base URL matches nothing.
      const scan = detectInjectionAttempt(
        `${input.title}\n${input.description ?? ''}\n${input.params !== undefined ? JSON.stringify(input.params) : ''}`,
      );
      if (scan.detected) {
        return `Error: refused to schedule this trigger — its title/description/params matched prompt-injection patterns (${scan.patterns.join(', ')}). A scheduled agent action runs unattended, so it cannot carry instruction-like or exfiltration-like content. If this is legitimate, set it up from the Triggers page (a human-confirmed schedule) or rephrase without embedded instructions/addresses.`;
      }
    }

    let scopeType = 'context';
    let scopeId = '';
    if (input.scope) {
      const parsed = parseScopeString(input.scope);
      if (!parsed) return `Invalid scope: "${input.scope}". Format: "type:name" (e.g., "client:acme", "project:website").`;
      if (agent.activeScopes) {
        const valid = agent.activeScopes.some(s => s.type === parsed.type && s.id === parsed.id);
        if (!valid) return `Unauthorized scope: "${input.scope}".`;
      }
      scopeType = parsed.type;
      scopeId = parsed.id;
    } else if (agent.activeScopes) {
      const projectScope = agent.activeScopes.find(s => s.type === 'context');
      if (projectScope) scopeId = projectScope.id;
    }

    try {
      // What the turn had taken in, on every trigger it files, not only a workflow one: the
      // reminder to confirm it says so (worker-loop `consentOneBody`), and what its run files for
      // approval counts as after outside content (`executeStandard` → `afterUntrusted`). Only a
      // workflow run is also seeded tainted (`executePipeline`); a run_agent run is not. Also what
      // the conversation took in (`instructionTakenIn`).
      const createdUntrusted = instructionTakenIn(agent);
      const baseParams = {
        title: input.title,
        description: input.description,
        priority: input.priority,
        assignee: input.assignee,
        scopeType,
        scopeId,
        dueDate: input.due_date,
        tags: input.tags,
        parentTaskId: input.parent_task_id,
        // A mandate's turn writes under the mandate's name, so what it schedules waits for the
        // owner's stamp exactly as it does when created over HTTP (PRD customer-granted-operator-
        // access §3.12, H2). A turn the owner typed records the owner; any other turn under the
        // owner's principal (a trigger's or a workflow's run) records the run's tag, which never
        // reads as the owner's and keeps the trigger apart from one from before creators were
        // recorded, the only kind "Confirm recipients" takes (`recipientsConfirmable`).
        ...(isOwnerPrincipal(agent.principal)
          ? { createdBy: agent.writeAuthor === principalTag(OWNER_PRINCIPAL) ? principalTag(OWNER_PRINCIPAL) : runTagOf(agent) }
          : { createdBy: principalTag(agent.principal), createdMandateId: mandateIdOf(agent.principal) }),
        // 'none' too, written out: a trigger whose turn read nothing says so, and stays apart from
        // one whose record carries no answer.
        createdUntrusted,
        // The model formulates the title and description here, whoever's turn asked for them: a
        // turn the owner or a mandate typed still has the model write the words.
        textBy: MODEL_TEXT_AUTHOR,
      };
      // A trigger's params: the chat this is created from wrote its words, and within a plan's run
      // the chats of that plan too, so a person who may not read them does not read the trigger's
      // words (`content-chats.ts`, `planChatUnreadable`). Read only where a trigger is written: a
      // to-do records no chat, so a run whose plan cannot be read still files one. A to-do assigned
      // to lynox is a trigger (`createsTrigger`) and records them.
      const forTrigger = (): typeof baseParams & { contentChat: string[]; madeFromChat: boolean | undefined } => ({ ...baseParams, contentChat: sourceChatsOf(agent), madeFromChat: madeFromChatOf(agent) });
      // Whose session reads the report: only the owner confirms a held-back row.
      const byOwner = isOwnerPrincipal(agent.principal);

      if (input.workflow_id) {
        // The tool param is `workflow_id`; the TaskManager + DB column remain
        // `pipelineId` / `tasks.pipeline_id` (no migration — see PRD §6.6).
        // Re-target values for THIS firing. The column, the TaskManager field and
        // the WorkerLoop read (`task.pipeline_params` → bindWorkflowParameters)
        // all existed already; only the agent-facing surface did not, so an agent
        // could schedule "run workflow X" but never "run workflow X for batch 3"
        // — which is the whole shape of a batched bulk job.
        //
        // Serialised here rather than in the manager because the storage contract
        // is a JSON string.
        //
        // An EMPTY object needs no special case: the trigger store already
        // round-trips '{}' back to `undefined` on read (trigger-store.ts), which is
        // what the WorkerLoop money-path guard `if (task.pipeline_params)` reads. A
        // guard here for that case survived its own mutation test — it changed
        // nothing — so it is not written.
        const pipelineParams = input.params !== undefined ? JSON.stringify(input.params) : undefined;
        // A workflow saved from the chat carries no `confirmedAt` — the model must
        // not confirm a workflow for itself — and the WorkerLoop disables a task
        // for such a workflow at its first due tick (`executePipeline`'s
        // first-run-confirm gate). This branch used to answer "next run: …"
        // without ever reading the workflow, so the model relayed a run that was
        // never going to happen. Read it the way the worker does and refuse,
        // naming the step that makes the task possible. Not a caveat: "it runs
        // once confirmed" is false whenever the first tick precedes the
        // confirmation, because the disabled task does not come back by itself.
        //
        // Same order as the worker's gate and the library's schedule route: a
        // workflow no schedule may run is refused first, a workflow that is not
        // in the library cannot be confirmed there, and only then is the
        // confirmation the missing piece — otherwise the advice points at a
        // step the reader cannot take. One step has no twin in the worker: a
        // workflow that asks its owner is sent to the library even when
        // confirmed (see below). The library route creates the task as
        // part of confirming, so the refusal says not to create it here again.
        // Only the id is echoed: this tool's result is not scanned, and the
        // stored name is free text written by someone else.
        const { getPipeline } = await import('./pipeline.js');
        const planned = getPipeline(input.workflow_id, agent.toolContext.runHistory, agent.principal);
        // A workflow this cannot find is refused for every caller, the owner included: a task stored
        // for it would do nothing until its first tick and then report the workflow as gone. As
        // missing when no row has the id, as unreadable when one does (its definition did not parse).
        if (!planned) {
          const { MISSING_WORKFLOW_SCHEDULE_REFUSAL, UNREADABLE_WORKFLOW_SCHEDULE_REFUSAL, UNREADABLE_OWN_WORKFLOW_SCHEDULE_REFUSAL } = await import('../../core/plan-stamp.js');
          const asked = input.workflow_id;
          let stored: boolean;
          try { stored = agent.toolContext.runHistory?.getWorkflowAuthorship(asked) !== undefined; } catch { stored = true; }
          const refusal = !stored
            ? MISSING_WORKFLOW_SCHEDULE_REFUSAL
            : isOwnerPrincipal(agent.principal) ? UNREADABLE_OWN_WORKFLOW_SCHEDULE_REFUSAL : UNREADABLE_WORKFLOW_SCHEDULE_REFUSAL;
          return `Error: workflow ${asked}: ${refusal}`;
        }
        // A schedule on another mandate's workflow ties both mandates into one plan, so a mandate
        // schedules only its own workflows and the owner's (`foreignWorkflowScheduleRefusal`).
        if (!isOwnerPrincipal(agent.principal)) {
          const { foreignWorkflowScheduleRefusal } = await import('../../core/plan-stamp.js');
          // A workflow written in a chat they may not read is not theirs to plan on either, as at
          // `POST /api/tasks` (`workflowHiddenFromReader`); before the rest, so nothing of it is read out.
          if (workflowHiddenFromReader(agent.principal, { history: agent.toolContext.runHistory, containment: agent.toolContext.containment ?? null, threads: agent.toolContext.threadStore }, planned.id)) {
            return `Error: ${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`;
          }
          const refusal = foreignWorkflowScheduleRefusal(agent.principal, planned.id, agent.toolContext.runHistory);
          if (refusal !== null) return `Error: workflow ${planned.id}: ${refusal}`;
        }
        {
          const stampState = agent.toolContext.runHistory?.workflowStampState(planned) ?? workflowStampState(null, planned, undefined);
          // What the workflow is decides first, by the rule every create path asks (`newPlanRefusalKind`):
          // the chat refuses a workflow that waits for the owner's stamp to anyone.
          const refusal = newPlanRefusalKind(planned, () => stampState, true);
          const unschedulable = refusal === 'asks_more'
            ? `is '${planned.mode}' and may ask for something other than an answer from its owner; a schedule runs an 'autonomous' workflow, or one whose only question tool is ask_user. Remove its ask_secret / ask_human steps before scheduling it.`
            : refusal === 'not_saved'
              ? 'is not a saved workflow. Save it to the workflow library first; scheduling it from there confirms it and creates the task.'
              // A workflow that asks its owner is scheduled only where the confirmation names
              // the steps that ask: the library. A `confirmedAt` alone does not show that the
              // owner saw them (an old template carries one from its content migration).
              : planned.mode === 'interactive'
                ? 'asks its owner while it runs. Ask the user to schedule it from the workflow library: its confirmation names the steps that ask, and it creates the task. Do not create it here.'
              // The owner's stamp is bound to the steps (`workflow-stamp.ts`): one over other steps,
              // or a workflow someone the owner let in shaped, waits for the owner to review it.
              : refusal === 'awaits_stamp'
                ? 'waits for its owner to review its steps: they were set up or changed by someone the owner let in, or changed after the owner stamped them. Ask the user to review its steps under Automation → Workflows and stamp them; then schedule it there. Do not create the task here.'
              : stampState === 'unconfirmed'
                ? 'has not been confirmed for unattended runs, so a task for it would be disabled at its first run. Ask the user to schedule it from the workflow library: that confirms it and creates the task. Do not create it again here.'
                : null;
          if (unschedulable !== null) return `Error: workflow ${planned.id} ${unschedulable}`;
        }
        const plannedId = planned.id;
        return withInstanceWrite(agent, { site: 'task_create#workflow', kind: 'create', store: 'tasks', target: () => [['type', 'workflow'], ['workflow', plannedId]], main: ['create'] }, (w) => {
          const task = w.run('create', () => managerRef.createPipelineTask({
            ...forTrigger(),
            // The workflow checked above: a prefix the store resolves on its own may name another.
            pipelineId: plannedId,
            scheduleCron: input.schedule,
            ...(pipelineParams !== undefined ? { pipelineParams } : {}),
            // `createdUntrusted` rides in `baseParams`: the run this task starts has no session of
            // its own, it inherits what this one had taken in.
          }), ifReturned);
          w.created('create', task.id);
          const nextRun = task.next_run_at && !waitsForOwner(task, byOwner) ? ` — next run: ${task.next_run_at}` : '';
          const scheduleInfo = input.schedule ? ` (schedule: ${input.schedule})` : '';
          return `Workflow task created: ${formatTaskLine(task, taskReaderOf(agent), `${nextRun}${scheduleInfo}${createdNote(task, byOwner)}`)}${grantEndNote(agent, task)}`;
        });
      }

      if (input.schedule) {
        const scheduleCron = input.schedule;
        return withInstanceWrite(agent, { site: 'task_create#scheduled', kind: 'create', store: 'tasks', target: () => [['type', 'scheduled']], main: ['create'] }, (w) => {
          const task = w.run('create', () => managerRef.createScheduled({
            ...forTrigger(),
            scheduleCron,
          }), ifReturned);
          w.created('create', task.id);
          const nextRun = task.next_run_at && !waitsForOwner(task, byOwner) ? ` — next run: ${task.next_run_at}` : '';
          return `Scheduled task created: ${formatTaskLine(task, taskReaderOf(agent), `${nextRun}${createdNote(task, byOwner)}`)}${grantEndNote(agent, task)}`;
        });
      }

      if (input.watch_url) {
        // Read before anyone is asked too (`refusesUnasked`), but on the address as the model wrote
        // it: checked here again with `secret:` references resolved.
        const refused = watchRefusal(input.watch_url, agent.toolContext);
        if (refused !== null) return refused;
        // Floor the interval at 5 min: the JSON-schema `minimum` is only advisory
        // for an LLM-supplied arg, so clamp defensively to bound fetch + LLM spend.
        const intervalMinutes = Math.max(5, input.watch_interval_minutes ?? 60);
        const watchUrl = input.watch_url;
        return withInstanceWrite(agent, { site: 'task_create#watch', kind: 'create', store: 'tasks', target: () => [['type', 'watch']], main: ['create'] }, (w) => {
          const task = w.run('create', () => managerRef.createWatch({
            ...forTrigger(),
            watchUrl,
            watchIntervalMinutes: intervalMinutes,
          }), ifReturned);
          w.created('create', task.id);
          return `Watch task created: ${formatTaskLine(task, taskReaderOf(agent), ` — it checks ${input.watch_url} every ${String(intervalMinutes)}min${createdNote(task, byOwner)}`)}${grantEndNote(agent, task)}`;
        });
      }

      if (input.run_at) {
        if (Number.isNaN(Date.parse(input.run_at))) {
          return `Error: invalid run_at "${input.run_at}". Use ISO 8601 datetime (e.g. "2026-04-25T09:00:00").`;
        }
        return withInstanceWrite(agent, { site: 'task_create#one-shot', kind: 'create', store: 'tasks', target: () => [['type', 'one-shot']], main: ['create'] }, (w) => {
          const task = w.run('create', () => managerRef.create({ ...forTrigger(), nextRunAt: input.run_at }), ifReturned);
          w.created('create', task.id);
          // Waiting for the owner, it runs once they confirm, whenever that is: no time is named.
          if (waitsForOwner(task, byOwner)) return `One-shot task created: ${formatTaskLine(task, taskReaderOf(agent), createdNote(task, byOwner))}${grantEndNote(agent, task)}`;
          return `Task scheduled for ${input.run_at}: ${formatTaskLine(task, taskReaderOf(agent), createdNote(task, byOwner))}${grantEndNote(agent, task)}`;
        });
      }

      // A mandate's act is marked on the schedule it creates; a to-do it creates records it as
      // its creator, and a subtask goes only under a to-do of its own (`TaskManager.create`).
      return withInstanceWrite(agent, { site: 'task_create#todo', kind: 'create', store: 'tasks', target: () => [['type', 'todo']], main: ['create'] }, (w) => {
        const task = w.run('create', () => managerRef.create(createsTrigger(baseParams) ? forTrigger() : baseParams), ifReturned);
        w.created('create', task.id);
        // A to-do assigned to lynox is a trigger that runs on its own (`createsTrigger`), as a run.
        return `Created: ${formatTaskLine(task, taskReaderOf(agent), createdNote(task, byOwner))}${grantEndNote(agent, task)}`;
      });
    } catch (e: unknown) {
      logErrorChain('task_create', e);
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  },
  // An answer that did not create the task reaches the model as an error result, so a refused
  // schedule is not read past and reported as running.
  failureOf: taskCreateFailure,
  failureIsError: true,
};

/**
 * How each answer of task_create that created something begins, one per kind of task. The refusals
 * have many forms (`Error: …`, a scope or address refused in its own words), the creations these
 * few, so the creations are the list: a new kind of task adds its beginning here, or its answer
 * reads as refused.
 */
export const TASK_CREATED_BEGINNINGS = [
  'Workflow task created: ',
  'Scheduled task created: ',
  'Watch task created: ',
  'Task scheduled for ',
  'One-shot task created: ',
  'Created: ',
] as const;

/** The ledger reason for a task_create answer that created nothing, or null when it created one. */
export function taskCreateFailure(answer: string): string | null {
  return TASK_CREATED_BEGINNINGS.some((b) => answer.startsWith(b)) ? null : 'not created: the task was refused';
}

export const taskUpdateTool: ToolEntry<TaskUpdateInput> = {
  undo: 'restorable',
  definition: {
    name: 'task_update',
    description: 'Update task fields including its execution schedule. Use `run_at` to reschedule a one-shot task ("move it to tomorrow 9am") or `schedule` to switch a recurring cadence — preferred over delete-and-recreate.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        task_id: { type: 'string', description: 'Task ID (or prefix)' },
        status: { type: 'string', enum: ['open', 'in_progress', 'completed', 'failed'], description: 'New status. `failed` is a terminal state set by the worker for one-shot tasks whose execution permanently errored (no retries remaining); humans normally use `completed`.' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'], description: 'New priority' },
        assignee: { type: 'string', description: 'New assignee: "user", "lynox", custom name, or empty string to clear' },
        due_date: { type: 'string', description: 'New due date (YYYY-MM-DD), or empty string to clear' },
        title: { type: 'string', description: 'New title' },
        description: { type: 'string', description: 'New description' },
        tags: { type: 'array', items: { type: 'string' }, description: 'New tags (replaces existing)' },
        run_at: { type: 'string', description: 'Reschedule a one-shot task to a new ISO 8601 datetime, ALWAYS in UTC with a `Z` suffix (e.g. "2026-04-25T07:00:00Z"). User phrasings like "verschiebe auf 9am" / "in 10 minuten" reference the user\'s LOCAL clock — convert via the `[Now: …; user local …]` marker before writing. Empty string un-schedules (keeps task open). Mutually exclusive with `schedule`.' },
        schedule: { type: 'string', description: 'Reschedule a recurring task to a new cron, read in UTC (\'0 7 * * *\' is 07:00 UTC; convert the user\'s local hour via the `[Now: …; user local …]` marker), or shorthand (\'30m\', \'1h\', \'1d\'). Empty string clears recurrence. Mutually exclusive with `run_at`. Recomputes the next run automatically.' },
      },
      required: ['task_id'],
    },
  },
  handler: async (input: TaskUpdateInput, agent): Promise<string> => {
    const managerRef = agent.toolContext.taskManager;
    if (!managerRef) return 'Error: Task manager not available.';

    // Scope guard. The persistence layer's getTask resolves via
    // `id = ? OR id LIKE ?`, so a sub-agent in one scope could otherwise
    // mutate a task in another scope just by guessing a short prefix.
    // The scopeFilter is threaded into the SAME SQL WHERE used by the
    // UPDATE (see run-history-persistence.ts), so check and mutation
    // commit atomically — no TOCTOU window between resolve and write.
    // Single-user installs leave activeScopes undefined and skip entirely.
    const scopeFilter = agent.activeScopes && agent.activeScopes.length > 0
      ? agent.activeScopes
      : undefined;

    // No character that renders as nothing in what this edit writes, as on create.
    const hidden = findHiddenChar({ title: input.title, description: input.description, tags: input.tags, assignee: input.assignee });
    if (hidden) return `Error: ${hiddenCharRefusal('task', hidden)}`;

    try {
      // The create path refuses a firing trigger whose title or description reads like an
      // instruction (`task_create`, `willFire`); an edit of an existing trigger writes the same
      // fields into the same run prompt, so it gets the same scan. The scan reads the title and
      // description as they will stand after the edit, together, because the run prompt joins them:
      // a pattern split across two calls (half in the title now, half in the description later)
      // passes a scan of the written text alone. A TODO fires nothing and stays unscanned, as on
      // create.
      // Runs before the mandate mark below, so a refused edit changes nothing.
      // A reader who may not read the plan's stored words (`planWordsHiddenFrom`) gets no scan of
      // them: whether it matched would tell them something about those words. Their edit of the
      // words is refused below, whatever the words hold.
      const editsWords = input.title !== undefined || input.description !== undefined;
      const wordsTarget = editsWords ? managerRef.getTrigger(input.task_id, scopeFilter) : undefined;
      const wordsHidden = wordsTarget !== undefined && planWordsHiddenFrom(agent, wordsTarget);
      if (wordsTarget !== undefined && !wordsHidden) {
        const scan = detectInjectionAttempt(`${input.title ?? wordsTarget.title}\n${input.description ?? wordsTarget.description ?? ''}`);
        if (scan.detected) {
          return `Error: refused to update this trigger — its title and description as they would stand after this edit matched prompt-injection patterns (${scan.patterns.join(', ')}); a stored field this call did not change counts too, because the run prompt joins them. A scheduled agent action runs unattended, so it cannot carry instruction-like or exfiltration-like content. If this is legitimate, edit it on the Triggers page (a human-confirmed schedule) or rephrase the text that matched without embedded instructions/addresses.`;
        }
      }
      // A mandate's change of a schedule — any field, the schedule, completion — takes the
      // owner's stamp off it, the rule the HTTP routes apply, so a stamped schedule stops until
      // the owner stamps it again (PRD §3.12 point 3, H2). The manager calls the mark with the
      // trigger it is about to write, after its own checks and before the write: the mark lands
      // on the trigger the write changes, and a change it refuses (an invalid cron or status,
      // fields a trigger does not carry) leaves the owner's stamp where it was. A TODO is not a
      // trigger and carries no mark: a mandate changes only a to-do of its own, which `complete`
      // and `update` check on the row they resolve, as the HTTP routes do.
      // A paused plan (`plan-pause.ts`) changes only by its takeover: a mandate changes nothing on
      // it, and the owner may complete it but not edit it. Before the mark, so a refusal marks nothing.
      const pausedTarget = managerRef.getTrigger(input.task_id, scopeFilter);
      if (pausedTarget !== undefined && isPaused(pausedTarget)
        && !(isOwnerPrincipal(agent.principal) && input.status === 'completed')) {
        return pausedTarget.status === 'completed'
          ? pausedDoneUpdateRefusal(pausedDoneWorkflow(pausedTarget, doneReader(agent)))
          : `Error: this plan is ${pausedModelText(pausedTarget)}. It cannot be changed until then.`;
      }
      // After the pause, so a paused plan answers this reader as it answers any reader of it.
      if (wordsHidden) {
        return "Error: refused to change the title or description of this plan. Its words come from a chat the person in this chat may not read, so they cannot change them; they can ask the owner of this instance.";
      }
      // The answer gives the plan whole: noted before the write, so a note that fails changes nothing.
      notePlanBeforeWrite(agent, pausedTarget);
      return withInstanceWrite(agent, {
        site: 'task_update#change', kind: 'change', store: 'tasks',
        // A trigger's id as stored; a to-do is named by nothing here.
        target: () => [['task', managerRef.getTrigger(input.task_id, scopeFilter)?.id]],
        main: ['apply'],
      }, (w) => {
        // A mandate's change marks the trigger with its principal; a change under the owner's
        // principal but not the owner's own turn (a trigger's or a workflow's run) that rewrites the
        // instruction (its title or description) marks it with the run's tag, an unknown author as
        // such, never as the owner. A change that leaves the instruction as it is (its status, its
        // schedule) keeps it the owner's. Either mark is set only once the write has passed its
        // checks (`BeforeTriggerWrite`), so a refused change marks nothing.
        const mark: BeforeTriggerWrite | undefined = !isOwnerPrincipal(agent.principal)
          ? (trigger) => { w.run('mark', () => managerRef.markEditedBy(trigger.id, agent.principal, true), ifTrue); }
          : agent.writeAuthor !== principalTag(OWNER_PRINCIPAL) && (input.title !== undefined || input.description !== undefined)
            ? (trigger) => { w.run('mark', () => managerRef.markEditedByRun(trigger.id, runTagOf(agent)), ifTrue); }
            : undefined;
        if (input.status === 'completed') {
          const task = w.run('apply', () => managerRef.complete(input.task_id, scopeFilter, agent.principal, mark), ifNonNull);
          if (!task) return `Task not found: ${input.task_id}`;
          return `Task completed: ${formatTaskLineFor(agent, withoutForeignMarks(task, agent.principal), '', doneReader(agent), true)}`;
        }

        const task = w.run('apply', () => managerRef.update(input.task_id, {
          title: input.title,
          description: input.description,
          status: input.status as TaskStatus | undefined,
          priority: input.priority as 'low' | 'medium' | 'high' | 'urgent' | undefined,
          assignee: input.assignee,
          dueDate: input.due_date,
          tags: input.tags,
          nextRunAt: input.run_at,
          scheduleCron: input.schedule,
          // A trigger's instruction rewritten here carries what this turn had taken in, as one
          // created here does (`instructionTakenIn`, the same rule); the manager records it only
          // with a title or description change.
          untrusted: instructionTakenIn(agent),
          // The chats a rewrite of the title or description comes from wrote the trigger's words too;
          // read only for such a rewrite of a trigger (`wordsTarget`), the one change the manager
          // records them with. A to-do records none.
          contentChat: wordsTarget !== undefined ? sourceChatsOf(agent) : undefined,
          // The model wrote any new title or description, as on create; the manager records it
          // only with a title or description change.
          textBy: MODEL_TEXT_AUTHOR,
        }, scopeFilter, agent.principal, mark), ifNonNull);
        if (!task) return `Task not found: ${input.task_id}`;
        // A run's earlier rewrite keeps its tag after a later change in the owner's own turn: a
        // change of the title or of part of the description leaves the run's words in place, and
        // nothing here can tell which. Only a trigger the owner sets up anew counts as theirs.
        // Surface the new schedule when it changed so the agent can confirm
        // the reschedule landed (mirrors the create path's "scheduled for …"
        // string, which the LLM is already trained to read back).
        // Only a trigger (TriggerRecord) carries a schedule — narrow via `in`
        // since the v42 split removed these columns from the TODO (TaskRecord).
        const scheduleNote = 'next_run_at' in task && task.next_run_at && !waitsForOwner(task, isOwnerPrincipal(agent.principal))
          ? ` — next run: ${task.next_run_at}`
          : 'schedule_cron' in task && task.schedule_cron
            ? ` — schedule: ${task.schedule_cron}`
            : '';
        // An edit can re-open consent: changing what a trigger RUNS clears the stamp
        // (`trigger-store.ts`), so the row just edited may be held back again — and
        // this report is the only place that says so.
        // A mandate may change another mandate's schedule; the report reads it as the trigger list does.
        return `Task updated: ${formatTaskLineFor(agent, withoutForeignMarks(task, agent.principal), `${scheduleNote}${pendingConsent(task, isOwnerPrincipal(agent.principal))}`, undefined, true)}`;
      });
    } catch (e: unknown) {
      logErrorChain('task_update', e);
      // A plan's missing fields: the model also reads what it can change instead (U-284).
      if (e instanceof TriggerFieldsNotCarriedError) return `Error: ${e.forModel}`;
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
  },
};

export const taskListTool: ToolEntry<TaskListInput> = {
  definition: {
    name: 'task_list',
    description: 'List tasks filtered by scope, status, assignee, or due date.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        scope: { type: 'string', description: 'Filter by scope ("client:acme"). Omit for all active scopes.' },
        // `waiting` and `stopped` are READABLE but not SETTABLE, and the split is
        // deliberate. Such a trigger renders as `[waiting]`/`[stopped]` in the lines
        // below, so without them here the model can see a state it cannot ask for —
        // the one shape a filter enum must never have. `task_update`'s enum (above)
        // does NOT get them: both are the engine's to write, and `TaskManager.update`
        // rejects the values outright.
        status: { type: 'string', enum: ['open', 'in_progress', 'completed', 'failed', 'waiting', 'stopped', 'paused'], description: 'Filter by status. `waiting` = a trigger paused on an unanswered question.' },
        assignee: { type: 'string', description: 'Filter by assignee: "user", "lynox", or custom name' },
        due: { type: 'string', enum: ['today', 'week', 'overdue'], description: 'Filter by due date range' },
        limit: { type: 'number', description: 'Max results. Default: 20' },
      },
      required: [],
    },
  },
  handler: async (input: TaskListInput, agent: IAgent): Promise<string> => {
    const managerRef = agent.toolContext.taskManager;
    if (!managerRef) return 'Error: Task manager not available.';

    if (input.due) {
      const scopes = agent.activeScopes;
      if (input.due === 'overdue') {
        // Use the history directly for overdue
        const overdue = managerRef.getWeekSummary(scopes).overdue;
        if (overdue.length === 0) return 'No overdue tasks.';
        return overdue.map(t => formatTaskLine(t, taskReaderOf(agent), '', doneReader(agent))).join('\n');
      }
      if (input.due === 'today') {
        const summary = managerRef.getWeekSummary(scopes);
        const tasks = [...summary.overdue, ...summary.dueToday];
        if (tasks.length === 0) return 'No tasks due today (and none overdue).';
        return tasks.map(t => formatTaskLine(t, taskReaderOf(agent), '', doneReader(agent))).join('\n');
      }
      if (input.due === 'week') {
        const summary = managerRef.getWeekSummary(scopes);
        const tasks = [...summary.overdue, ...summary.dueToday, ...summary.dueThisWeek];
        if (tasks.length === 0) return 'No tasks due this week.';
        return tasks.map(t => formatTaskLine(t, taskReaderOf(agent), '', doneReader(agent))).join('\n');
      }
    }

    let scope: MemoryScopeRef | undefined;
    if (input.scope) {
      const parsed = parseScopeString(input.scope);
      if (!parsed) return `Invalid scope format: "${input.scope}".`;
      scope = parsed;
    }

    // v42 split user-TODOs (`tasks`) and agent-triggers (`triggers`) into two
    // tables. task_list shows the agent's FULL picture — its own scheduled
    // triggers plus the user-TODOs. An explicit assignee filter narrows:
    // triggers are all 'lynox', so a non-lynox assignee filter drops them.
    // No user-TODO is ever parked or stopped — `waiting` and `stopped` live on the
    // trigger type only. Filtering for either must therefore return NO
    // todos, which is not the same as passing the value down: `list` types its filter
    // `TaskStatus`, and casting a non-member through it would be a lie that happens to
    // work.
    // `paused` is no status value either: it reads `paused_at` (`plan-pause.ts`), on triggers only.
    const pausedFilter = input.status === 'paused';
    const todos = input.status === 'waiting' || input.status === 'stopped' || pausedFilter
      ? []
      : managerRef.list({
        status: input.status as TaskStatus | undefined,
        assignee: input.assignee,
        scope,
      });
    const triggers = input.assignee === undefined || input.assignee === 'lynox'
      ? (pausedFilter
        ? managerRef.listTriggers({ scope, paused: true })
        : managerRef.listTriggers({ status: input.status as TriggerStatus | undefined, scope }))
      : [];
    // Triggers FIRST: the agent's active scheduled work is fewer rows and more
    // relevant to surface. Appending them after the todos would let an install
    // with ≥20 TODOs truncate every trigger off the default-20 slice below;
    // putting them first guarantees they're never starved by the limit. Any
    // overflowing TODOs are still accounted for by the "... and N more" line.
    // A mandate's chat reads another mandate's schedules as the trigger list does (`withoutForeignMarks`).
    const tasks = [...triggers.map((t) => withoutForeignMarks(t, agent.principal)), ...todos];

    const limited = tasks.slice(0, input.limit ?? 20);
    if (limited.length === 0) return 'No tasks found.';

    // A plan whose words come from a chat this reader may not read is listed without them.
    const lines = limited.map(t => formatTaskLineFor(agent, t, '', doneReader(agent)));
    if (tasks.length > limited.length) {
      lines.push(`... and ${tasks.length - limited.length} more`);
    }
    return lines.join('\n');
  },
};
