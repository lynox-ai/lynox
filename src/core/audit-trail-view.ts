/**
 * The owner's view of the actor trail (`audit_log`, see audit-log.ts): the rows a person with
 * delegated access left, read back as entries the owner can follow.
 *
 * Read-only and separate from `AuditLog`, which stays write-only: this module is reached by the
 * owner's route only, never by a tool, so the trail still never reaches a model's context.
 *
 * Three kinds of entry:
 * - a run: a plan's run (its `plan:run` rows and every row keyed to it by `plan_run`), a stored
 *   workflow someone the owner let in ran from a chat (its `workflow:run` rows, keyed the same
 *   way), or a bulk run (its windows, the `bulk:apply` / `bulk:undo` row pairs of one `run_id`);
 * - a step: an `attempt` row and its outcome row, joined by `correlation_id`;
 * - an event: a row that stands alone (a read, an act that has no outcome row by design).
 *
 * A status is read from a source, never from the time that passed: the row pair itself, the run's
 * record in run history, an open question, or the bulk ledger. Where no source says, there is no
 * status rather than a guess.
 *
 * Only rows with `trail_form` are read. A row from before the view existed could name a person for
 * a read a plan made after that person's access had ended.
 */
import type Database from 'better-sqlite3';
import { ADDRESS_PLACEHOLDER, TRAIL_FORM } from './audit-log.js';
import { BULK_HALT_REASONS } from './bulk-ledger.js';

/** One row as the view reads it. */
export interface TrailRow {
  readonly id: number;
  readonly ts: string;
  readonly actor_kind: string;
  readonly actor_email: string | null;
  readonly actor_display: string | null;
  readonly mandate_id: string | null;
  readonly action: string;
  readonly target: string | null;
  readonly phase: string;
  readonly correlation_id: string;
  readonly run_id: string | null;
  readonly plan_run: string | null;
  /** On a day row (audit-retention.ts): how many polls it stands for. Null on every other row. */
  readonly poll_count?: number | null | undefined;
  /** On a day row: the last poll's time; `ts` is the first. */
  readonly poll_last?: string | null | undefined;
  /** On a mandate's write attempt to a Google file, folder or calendar: 1 when the owner had named
   *  it, 0 when not (`AuditEntry.targetNamed`). Null on every other row. */
  readonly target_named?: number | null | undefined;
}

/**
 * The eight states an entry can be in. `ended` is not `done`: a run the owner stopped, a run
 * whose access ended, and a tool call that returned a result all end without saying the act
 * happened (a tool that asks before it sends returns one when the answer was no). `review`: a
 * memory entry the step created is stored and waits for the owner's review, read from the
 * knowledge store (`knowledgeStatus`), never from the row.
 */
export type TrailStatus = 'running' | 'done' | 'halted' | 'ended' | 'refused' | 'failed' | 'interrupted' | 'review';

/** Who the entry is about, as the row names them; the row, not the mandate, so an ended access still reads. */
export interface TrailPerson {
  readonly email: string | null;
  readonly display: string | null;
  readonly mandateId: string | null;
}

/**
 * What a status alone does not say, for the line under it:
 * - `awaits-answer` / `awaits-approval`: the step waits for a person, a question or an approval;
 * - `question-open`: the step's run is not running and its session has a question open, which
 *   cannot be told to be this step's; it may still be answered, and the act still happen;
 * - `approval-expired` / `approval-rejected`: filed for approval and not sent, the entry
 *   expired or was rejected (by `decidedBy`, when the entry says who);
 * - `send-unknown`: filed for approval and approved, and the send may or may not have gone out;
 * - `no-result`: no source says how the step ended.
 */
export type TrailNote = 'awaits-answer' | 'awaits-approval' | 'question-open' | 'approval-expired' | 'approval-rejected' | 'send-unknown' | 'no-result';

/**
 * Every entry has an id that stays the same on every page it appears on: a page reads a run, a
 * step or a filed write whole even where its rows cross the page's edge, so the next page can
 * repeat it, and the view keeps the first.
 */
export interface TrailStep {
  readonly kind: 'step';
  readonly id: string;
  readonly action: string;
  readonly target: string | null;
  readonly at: string;
  readonly person: TrailPerson;
  /** Null when no source says: the result was not recorded and nothing tells whether it ran on. */
  readonly status: TrailStatus | null;
  readonly note?: TrailNote | undefined;
  /** Who rejected a filed write, from the approval entry: a principal tag, or null when it does not say. */
  readonly decidedBy?: string | null | undefined;
  /** The write went to a Google file, folder or calendar the owner had not named when it was tried. */
  readonly unnamed?: true | undefined;
}

export interface TrailEvent {
  readonly kind: 'event';
  readonly id: string;
  readonly action: string;
  readonly target: string | null;
  readonly phase: string;
  readonly at: string;
  readonly person: TrailPerson;
  /** A read on a route the web UI polls by itself (`INTERFACE_POLLS`); the view groups these. */
  readonly auto?: true | undefined;
  /**
   * A day row: the polls of one person, route and day, folded once the day was more than 30 days
   * past (audit-retention.ts). `count` reads, the first at `at`, the last at `until`.
   */
  readonly count?: number | undefined;
  readonly until?: string | undefined;
  /**
   * The name of what a read or a refused read was about (a chat's title, a mail's subject, a
   * workflow's name, a contact, a file), resolved when the view is read, never stored in the row
   * (`nameReads`). Absent when the object is gone or the route names none: then the route's id is all.
   * A bulk run's product read is named by the title its run stored for that product; an image read
   * of a Shopify image run by the title of its product its run's media list stored, with `image`.
   */
  readonly name?: string | undefined;
  /**
   * An image read of a Shopify image run: where the image sits among its product's images, as its
   * run stored it (`targetImagesOf`), so the view names it in the target list's words:
   * position, count where the list held all of them, and whether it hangs on other products too.
   * Numbers only, resolved like `name`, never stored in the row.
   */
  readonly image?: TrailImage | undefined;
  /** The bulk run a `bulk:read` row belongs to, so its product can be named; absent on every other row. */
  readonly runId?: string | undefined;
}

/**
 * The routes the web UI polls by itself, without the person doing anything, by the action
 * `_recordedMandateRead` writes for them (`GET <route template>`). A helper's open tab leaves about
 * 23 reads a minute on them (row 1034), and the owner's view groups them so the person's own steps stay
 * findable. Grouping here changes no row (D15). After 30 days, only the reads of `FOLDED_POLLS`
 * (audit-retention.ts) are folded into one row per day; the others on this list stay single rows.
 *
 * Decided here, from the route the engine dispatched, never from a mark the client sends. Listed
 * are only routes without a path parameter, whose answer holds no session's messages (the task list
 * does carry its tasks' titles and descriptions): a route that takes an id (`pending-prompt`) is
 * not listed. Grouping is by route, not by query (the row does not record these queries, and D15
 * stays as it is), so where the person opens the same route on purpose, that read is grouped too
 * (the Tasks view, the cost history, chat's own check for a running run); opening the group shows
 * it. A poll missing here is shown ungrouped, as before. `audit-trail-interface-polls.test.ts`
 * holds this list against the pollers in the web UI.
 */
export const INTERFACE_POLLS: ReadonlySet<string> = new Set([
  // threads.svelte.ts every 4 s (the nav's live-run marks), StatusBar.svelte every 30 s.
  'GET /api/runs/active',
  // StatusBar.svelte every 30 s.
  'GET /api/providers/status',
  // StatusBar.svelte every 30 s (`days=1`). Also the history views (`days=30`, `days=14`):
  // „faltet auch das selbst geöffnete Fenster; aufklappbar sichtbar; kein Session-Inhalt“
  // (sec-infra, 2026-10-28).
  'GET /api/history/cost/daily',
  // StatusBar.svelte every 30 s (`status=in_progress`). Also the Tasks view:
  // „faltet auch das selbst geöffnete Fenster; aufklappbar sichtbar; kein Session-Inhalt“
  // (sec-infra, 2026-10-28).
  'GET /api/tasks',
]);

/** Whether a row is a read on a route the web UI polls by itself. Writes and steps never are. */
export function isInterfacePoll(row: Pick<TrailRow, 'phase' | 'action'>): boolean {
  return row.phase === 'read' && (INTERFACE_POLLS.has(row.action) || INTERFACE_READS.has(row.action));
}

/**
 * Reads the web UI makes by itself that are not a timer of the status bar or the nav, so they are
 * not in `INTERFACE_POLLS` (which a test holds to the pollers exactly): whether secrets are set,
 * the inbox and approval counts, and the inbox's own loading loop. The view groups them with the
 * polls (U-306 B1(b) and C). Each answers with counts or states (secrets status also with the
 * configured endpoint and model id), never a name of the person's objects or their text, so a read
 * the person made on purpose that lands here hides nothing of theirs.
 *
 * Left out on purpose, although the interface also reads them by itself: the chat list (it carries
 * each chat's title and summary, and `limit`/`includeArchived` are not recorded, so a read of every
 * chat could not be told from the shell's load), the configuration, the plan list and Google's
 * status (each is also the first load of a view the person opens, and the configuration and the
 * plan list name things). They stay single lines. Grouping changes no row and hides nothing:
 * opening the group shows each read. After 30 days these stay single rows; only `FOLDED_POLLS`
 * (audit-retention.ts) folds into a day.
 */
export const INTERFACE_READS: ReadonlySet<string> = new Set([
  'GET /api/secrets/status',
  'GET /api/inbox/counts',
  'GET /api/approvals/count',
  'GET /api/inbox/cold-start',
]);

/** Targets a run wrote and failed: summed over its windows, a lower bound when one did not say. */
export interface TrailTargets {
  readonly written: number;
  readonly failed: number;
  /** A window's count is unknown, so the true numbers are these or more. */
  readonly atLeast: boolean;
}

export interface TrailPlanRun {
  readonly kind: 'plan';
  /** A plan's run, or a workflow run started in a chat (660b): that one has no trigger. */
  readonly run: 'plan' | 'workflow';
  readonly id: string;
  /** The run's key; null for a run whose rows carry none, which then has no steps under it. */
  readonly key: string | null;
  readonly trigger: string | null;
  readonly startedBy: 'schedule' | 'hand' | null;
  readonly at: string;
  readonly person: TrailPerson;
  readonly status: TrailStatus | null;
  /**
   * How many write steps the run made: its attempt rows. Not how many wrote; a step's own status
   * says that. Null for a run without a key: its steps cannot be counted, and no number stands in.
   */
  readonly writeSteps: number | null;
  readonly entries: ReadonlyArray<TrailStep | TrailEvent>;
}

export interface TrailBulkRun {
  readonly kind: 'bulk';
  readonly id: string;
  readonly runId: string;
  readonly action: string;
  readonly host: string | null;
  /** The store a run inside the instance writes (660b), null for a run outside it or a store the view does not know. */
  readonly store: 'files' | 'data_store' | null;
  readonly at: string;
  readonly person: TrailPerson;
  readonly status: TrailStatus | null;
  /** The last window halted where its approval told it to, with no failed write: it waits for the owner. */
  readonly planned: boolean;
  readonly windows: number;
  readonly targets: TrailTargets;
}

export type TrailEntry = TrailPlanRun | TrailBulkRun | TrailStep | TrailEvent;

/** What the view asks other stores, each a source of a status. */
export interface TrailSources {
  /** `runs.status` of a run in run history; undefined when there is no such run. */
  runStatus(runId: string): string | undefined;
  /**
   * Whether the run has a question open, asked at or after `since`. A question carries its session,
   * not its run, and a run's spawned and batch runs share its session: so only a run that is none of
   * them and has none is given one, and only when no later run of the session began before it.
   */
  questionOfRun(runId: string, since: string): boolean;
  /** Whether the run's session has any question open asked at or after `since`, whoever asked it. */
  questionInSession(runId: string, since: string): boolean;
  /** Whether the plan run with this trail key is the run of its trigger in flight in this process now. */
  planRunRunning(triggerId: string, key: string): boolean;
  /**
   * What a bulk run whose last window ended `pending` or `displaced`, or has no end row, stands at
   * in the ledger: `running` while it is open, so another window follows; `ended` or `halted` when
   * a check before its next window halted it, which writes no window of its own (`ended` for the
   * owner's stop);
   * `ended` too when the owner took the run back, which writes no window of the run's own;
   * `interrupted` when the ledger has no such run, or the run ended with no window saying how.
   */
  bulkRunAfterWindow(runId: string): 'running' | 'ended' | 'halted' | 'interrupted';
  /**
   * Whether the owner took the bulk run back. Read after a window that ended `halted`: the undo
   * writes no window of this run, so that window stays its last.
   */
  bulkRunTakenBack(runId: string): boolean;
  /** An approval entry's state and who decided it; undefined when there is no such entry. */
  approvalOf(id: string): { readonly status: string; readonly decidedBy: string | null } | undefined;
  /** A memory entry's `status` in the knowledge store; undefined when there is no such entry or no store. */
  knowledgeStatus(id: string): string | undefined;
}

/** The send rows an approval writes (approval-executor.ts): `approval <id>: …`. */
const APPROVAL_SEND = /^approval (\S+): /;
const APPROVAL_SEND_ACTIONS: ReadonlySet<string> = new Set(['mail_send:send', 'mail_reply:reply']);

/** The approval entry a send row belongs to, or undefined for any other row. */
function approvalOfSend(r: TrailRow): string | undefined {
  return APPROVAL_SEND_ACTIONS.has(r.action) && r.target !== null ? APPROVAL_SEND.exec(r.target)?.[1] : undefined;
}

/** The approval entry a step filed for, from its end row (`returned … approval=<id>`), or undefined. */
function approvalOfFiling(r: TrailRow): string | undefined {
  return r.phase === 'returned' ? targetPairs(r.target).get('approval') : undefined;
}

const BULK_ACTIONS: ReadonlySet<string> = new Set(['bulk:apply', 'bulk:undo']);
/** The action of a bulk run's read for a run a delegated session planned (`bulkReadRecorder`, worker-loop.ts). */
const BULK_READ = 'bulk:read';
/** The step of `remember` that creates a memory entry (knowledge.ts, `instanceAction`). */
const REMEMBER_CREATE = 'instance:remember#create:create';

/**
 * A `remember` step that returned and created an entry the store holds for review: `review`, not
 * `ended` (U-306 B4). The entry's id is the end row's `created=`, which the row carries only
 * when the step proved the write. Any other status of the entry, or none, leaves the step as is.
 */
function reviewOf(attempt: TrailRow, end: TrailRow, src: TrailSources): TrailStatus | undefined {
  if (attempt.action !== REMEMBER_CREATE || end.phase !== 'returned') return undefined;
  const id = targetPairs(end.target).get('created');
  return id !== undefined && src.knowledgeStatus(id) === 'pending_review' ? 'review' : undefined;
}
/** The rows of a run's own start and end: a plan's, or a workflow run's from a chat (660b). */
const RUN_ACTIONS: ReadonlySet<string> = new Set(['plan:run', 'workflow:run']);

/**
 * The pairs of a target written by `namedTarget`: `name=value` separated by spaces, each value
 * escaped where it could shape the row. An unparsable piece is skipped.
 */
export function targetPairs(target: string | null): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (target === null) return out;
  for (const piece of target.split(' ')) {
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    try { out.set(piece.slice(0, eq), decodeURIComponent(piece.slice(eq + 1))); } catch { /* not a pair */ }
  }
  return out;
}

const personOf = (r: TrailRow): TrailPerson => ({ email: r.actor_email, display: r.actor_display, mandateId: r.mandate_id });

/** A plan run's end, from the `outcome=` of its end row (a run end status, or `unrecorded`). */
function planEndStatus(outcome: string | undefined): TrailStatus {
  switch (outcome) {
    case 'success': return 'done';
    case 'failed': case 'timeout': return 'failed';
    case 'stopped': return 'ended';
    case 'halted': return 'halted';
    // The spending cap or a check before the run kept it from starting: nothing of it ran.
    case 'not_run': return 'refused';
    // A spending limit stopped it after some of its steps: it ended, it did not fail.
    case 'limit_stopped': return 'ended';
    // `interrupted`, `unrecorded` (the end is known to have come, not how) and anything else.
    default: return 'interrupted';
  }
}

/** The store a bulk run inside the instance names (`store=`), or null for any other value. */
function storeOf(value: string | undefined): 'files' | 'data_store' | null {
  return value === 'files' || value === 'data_store' ? value : null;
}

/** A bulk window's end, from its `outcome=`. `pending` and `displaced` are decided by the caller. */
function bulkEndStatus(outcome: string | undefined): TrailStatus {
  switch (outcome) {
    case 'done': return 'done';
    case 'halted': return 'halted';
    case 'refused': return 'refused';
    case 'stopped': return 'ended';
    case 'aborted': case 'error': return 'failed';
    default: return 'interrupted';
  }
}

/** A step's status from its outcome row's phase. */
function stepOutcomeStatus(phase: string): TrailStatus {
  switch (phase) {
    case 'done': return 'done';
    case 'refused': return 'refused';
    case 'failed': return 'failed';
    // `returned`: the tool returned a result, which is not to say the act happened.
    default: return 'ended';
  }
}

type Judged = { readonly status: TrailStatus | null; readonly note?: TrailNote; readonly decidedBy?: string | null };

/** The status of a step that has only its attempt row, from the sources. */
function openStepStatus(attempt: TrailRow, src: TrailSources): Judged {
  if (attempt.run_id === null) return { status: null, note: 'no-result' };
  const run = src.runStatus(attempt.run_id);
  if (run === undefined) return { status: null, note: 'no-result' };
  // An open question of this run: it waits, also after a restart swept the run (a parked question
  // outlives the process). A question that expired says nothing about a step.
  if (src.questionOfRun(attempt.run_id, attempt.ts)) return { status: 'running', note: 'awaits-answer' };
  if (run === 'running') return { status: 'running' };
  // Not running, and a question open in its session that may be this step's: not "interrupted",
  // which reads as over, while an answer could still let the act happen.
  if (src.questionInSession(attempt.run_id, attempt.ts)) return { status: null, note: 'question-open' };
  return { status: 'interrupted' };
}

/**
 * The status of a step filed for approval, paired with the entry by its id, never by the run: a run
 * that files four mails has four steps and four sends under one run id.
 *
 * The entry speaks first. A send's end row says `done` or `failed`, and `failed` also stands for a
 * send that may have gone out and for one that is tried again; the entry tells those apart. Its
 * send rows are read only when the entry is gone, and then only a `done` of the latest attempt.
 */
function filedStepStatus(id: string, sendRows: readonly TrailRow[] | undefined, src: TrailSources): Judged {
  const entry = src.approvalOf(id);
  if (entry === undefined) {
    const attempts = (sendRows ?? []).filter((r) => r.phase === 'attempt');
    const latest = attempts[attempts.length - 1];
    const end = latest === undefined ? undefined : sendRows!.find((r) => r.phase !== 'attempt' && r.correlation_id === latest.correlation_id);
    return end?.phase === 'done' ? { status: 'done' } : { status: null, note: 'no-result' };
  }
  switch (entry.status) {
    case 'pending': return { status: 'running', note: 'awaits-approval' };
    case 'approved': case 'executing': return { status: 'running' };
    case 'expired': return { status: 'ended', note: 'approval-expired' };
    // The owner's no, or the helper's: the same no as a tool that asked returning, so `ended`.
    case 'rejected': return { status: 'ended', note: 'approval-rejected', decidedBy: entry.decidedBy };
    case 'done': return { status: 'done' };
    case 'failed': return { status: 'failed' };
    case 'unknown': return { status: null, note: 'send-unknown' };
    default: return { status: null, note: 'no-result' };
  }
}

/** The counts of a window without its end row: not known, which is not zero. */
const UNKNOWN_COUNTS: ReadonlyMap<string, string> = new Map([['written', 'unread'], ['failed', 'unread']]);

function sumTargets(windows: ReadonlyArray<ReadonlyMap<string, string>>): TrailTargets {
  let written = 0;
  let failed = 0;
  let atLeast = false;
  for (const w of windows) {
    for (const [name, add] of [['written', (n: number) => { written += n; }], ['failed', (n: number) => { failed += n; }]] as const) {
      const text = w.get(name);
      const n = text !== undefined && /^\d+$/.test(text) ? Number(text) : Number.NaN;
      if (Number.isInteger(n)) add(n); else atLeast = true;
    }
  }
  return { written, failed, atLeast };
}

/** Steps and events of a list of rows, pairing each attempt with its outcome by correlation id. */
function stepsOf(rows: readonly TrailRow[], src: TrailSources, sends: ReadonlyMap<string, readonly TrailRow[]>, claimed: Set<number>): Array<TrailStep | TrailEvent> {
  const outcomes = new Map<string, TrailRow>();
  for (const r of rows) if (r.phase !== 'attempt' && r.phase !== 'read') outcomes.set(r.correlation_id, r);
  const out: Array<TrailStep | TrailEvent> = [];
  const used = new Set<number>();
  for (const r of rows) {
    if (used.has(r.id) || claimed.has(r.id)) continue;
    if (r.phase === 'attempt') {
      const end = outcomes.get(r.correlation_id);
      if (end !== undefined) used.add(end.id);
      const approval = end === undefined ? undefined : approvalOfFiling(end);
      let judged: Judged;
      if (approval !== undefined) {
        const send = sends.get(approval);
        for (const row of send ?? []) claimed.add(row.id);
        judged = filedStepStatus(approval, send, src);
      } else {
        judged = end !== undefined ? { status: reviewOf(r, end, src) ?? stepOutcomeStatus(end.phase) } : openStepStatus(r, src);
      }
      out.push({
        kind: 'step', id: `step:${r.correlation_id}`, action: r.action, target: r.target, at: r.ts, person: personOf(r), status: judged.status,
        ...(judged.note !== undefined ? { note: judged.note } : {}),
        ...(judged.decidedBy !== undefined ? { decidedBy: judged.decidedBy } : {}),
        ...(r.target_named === 0 ? { unnamed: true as const } : {}),
      });
    } else {
      out.push({
        kind: 'event', id: `event:${String(r.id)}`, action: r.action, target: r.target, phase: r.phase, at: r.ts, person: personOf(r),
        ...(isInterfacePoll(r) ? { auto: true as const } : {}),
        ...(typeof r.poll_count === 'number' ? { count: r.poll_count, until: r.poll_last ?? r.ts } : {}),
        ...(r.action === BULK_READ && r.run_id !== null ? { runId: r.run_id } : {}),
      });
    }
  }
  return out;
}

/**
 * The entries of a set of rows, newest first. Pure: everything outside the rows comes from `src`.
 * On a page that is not complete (`readTrailPage`), a run's steps may be cut, so no run counts them.
 * Rows are taken as given; the caller filters to the view's rows (`readTrailPage`).
 */
export function buildTrail(rows: readonly TrailRow[], src: TrailSources, opts: { readonly complete?: boolean } = {}): TrailEntry[] {
  const byKey = new Map<string, TrailRow[]>();
  const keylessPlan = new Map<string, TrailRow[]>();
  const bulk = new Map<string, TrailRow[]>();
  const loose: TrailRow[] = [];
  for (const r of rows) {
    if (r.plan_run !== null) {
      (byKey.get(r.plan_run) ?? byKey.set(r.plan_run, []).get(r.plan_run)!).push(r);
    } else if (r.action === 'plan:run') {
      (keylessPlan.get(r.correlation_id) ?? keylessPlan.set(r.correlation_id, []).get(r.correlation_id)!).push(r);
    } else if (BULK_ACTIONS.has(r.action) && r.run_id !== null) {
      (bulk.get(r.run_id) ?? bulk.set(r.run_id, []).get(r.run_id)!).push(r);
    } else {
      loose.push(r);
    }
  }
  const entries: Array<{ entry: TrailEntry; order: number }> = [];
  // The send rows an approval wrote, by entry id, so the step that filed it takes them.
  const sends = new Map<string, TrailRow[]>();
  for (const r of rows) {
    const id = approvalOfSend(r);
    if (id === undefined) continue;
    (sends.get(id) ?? sends.set(id, []).get(id)!).push(r);
  }
  const claimed = new Set<number>();

  const planEntry = (key: string | null, own: readonly TrailRow[], inner: readonly TrailRow[]): void => {
    const start = own.find((r) => r.phase === 'attempt') ?? own[0]!;
    const end = own.find((r) => r.phase !== 'attempt');
    const run = start.action === 'workflow:run' ? 'workflow' : 'plan';
    const head = targetPairs(start.target);
    const trigger = head.get('trigger') ?? null;
    const started = head.get('started');
    let status: TrailStatus | null;
    if (end !== undefined) status = planEndStatus(targetPairs(end.target).get('outcome'));
    // No end row: running if this very run is its trigger's run in flight. A run without a key
    // cannot be asked for, so no source says; nor for a workflow run, which has no trigger.
    else if (key === null || run === 'workflow') status = null;
    else status = trigger !== null && src.planRunRunning(trigger, key) ? 'running' : 'interrupted';
    // A run without a key is given no rows of its own (`inner` is empty), so it has no steps.
    const steps = stepsOf(inner, src, sends, claimed);
    entries.push({
      order: start.id,
      entry: {
        kind: 'plan', run, id: key === null ? `plan:c:${start.correlation_id}` : `plan:${key}`, key, trigger, startedBy: started === 'hand' || started === 'schedule' ? started : null,
        at: start.ts, person: personOf(start), status, writeSteps: key === null || opts.complete === false ? null : steps.filter((e) => e.kind === 'step').length, entries: steps,
      },
    });
  };
  for (const [key, group] of byKey) {
    const own = group.filter((r) => RUN_ACTIONS.has(r.action));
    // Rows keyed to a run whose own rows are not in this page: shown as they are, not as a run.
    if (own.length === 0) { loose.push(...group); continue; }
    planEntry(key, own, group.filter((r) => !RUN_ACTIONS.has(r.action)));
  }
  for (const own of keylessPlan.values()) planEntry(null, own, []);

  for (const [runId, group] of bulk) {
    const starts = group.filter((r) => r.phase === 'attempt');
    const ends = new Map(group.filter((r) => r.phase !== 'attempt').map((r) => [r.correlation_id, r] as const));
    const windows = starts.map((s) => ({ start: s, end: ends.get(s.correlation_id) }));
    const last = windows[windows.length - 1];
    const first = group[0]!;
    let status: TrailStatus | null = null;
    let planned = false;
    if (last !== undefined) {
      const pairs = last.end === undefined ? undefined : targetPairs(last.end.target);
      const outcome = pairs?.get('outcome');
      // A window that says nothing of how the run ends: it returned (`pending`), or its loop lost the
      // run's lease (`displaced`) to a loop that writes the run's next window, ends or halts the run
      // without one, or halts it before its writer. Either way the ledger says where the run stands.
      if (last.end === undefined || outcome === 'pending' || outcome === 'displaced') status = src.bulkRunAfterWindow(runId);
      // A run halted at its last window waits for the owner; once taken back, it waits no more.
      else if (outcome === 'halted' && src.bulkRunTakenBack(runId)) status = 'ended';
      else status = bulkEndStatus(outcome);
      // A planned halt waits for the owner only while the run still stands halted.
      planned = status === 'halted' && pairs?.get('planned') === 'yes';
    }
    entries.push({
      order: (windows[0]?.start ?? first).id,
      entry: {
        kind: 'bulk', id: `bulk:${runId}`, runId, action: first.action, host: targetPairs(first.target).get('host') ?? null,
        store: storeOf(targetPairs(first.target).get('store')),
        at: (windows[0]?.start ?? first).ts, person: personOf(first), status, planned,
        windows: windows.length,
        targets: sumTargets(windows.map((w) => (w.end === undefined ? UNKNOWN_COUNTS : targetPairs(w.end.target)))),
      },
    });
  }

  for (const s of stepsOf(loose, src, sends, claimed)) entries.push({ order: Number.NaN, entry: s });
  // Loose entries take the id of the row they start from, which `stepsOf` does not return:
  // order them by time instead, with the runs, newest first.
  return entries
    .map((e) => e.entry)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

const TRAIL_COLUMNS = 'SELECT id, ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id, run_id, plan_run, poll_count, poll_last, target_named FROM audit_log';
/** The view's rows: written since the view existed (`trail_form`) and by a person with delegated access. */
const TRAIL_ROWS = "trail_form = ? AND actor_kind = 'mandate'";
/** How often a page reaches out for the rest of its groups; each round can only add rows. */
const COMPLETION_ROUNDS = 6;
/**
 * The most rows a page holds with the rest of its groups. A bulk run that is re-armed for days or a
 * long plan run can hold thousands; past this the page says it is not complete, and stops.
 */
export const TRAIL_PAGE_MAX_ROWS = 5000;

const uniq = (values: ReadonlyArray<string | null | undefined>): string[] =>
  [...new Set(values.filter((v): v is string => v !== null && v !== undefined))];

/**
 * One page of the view's rows, newest first by id, and the cursor to the next one (`before`, the
 * oldest id of a full page; null on the last page).
 *
 * A page is cut by count, and the rows of one entry need not sit together: a plan run's rows are
 * spread over its whole run, a filed write's send comes later. So the page then takes the rest of
 * every group it holds, on either side of its edge: the rows of each plan run (`plan_run`), each
 * bulk run (`run_id`), each step (`correlation_id`), and the send rows and the filing step of each
 * approval entry it names. An entry is then never shown in part. The next page can show it again,
 * whole; the view keeps it once by its id.
 *
 * `complete` is false when a group could not be taken whole: the page reached
 * {@link TRAIL_PAGE_MAX_ROWS}, or the rounds ran out while it still grew. Its entries can then be
 * in part, and the view says so.
 */
export function readTrailPage(db: Database.Database, opts: { limit: number; beforeId?: number | undefined }): { rows: TrailRow[]; before: number | null; complete: boolean } {
  const page = db.prepare(`${TRAIL_COLUMNS} WHERE ${TRAIL_ROWS} AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`)
    .all(TRAIL_FORM, opts.beforeId ?? null, opts.beforeId ?? null, opts.limit) as TrailRow[];
  const before = page.length === opts.limit ? Math.min(...page.map((r) => r.id)) : null;
  const rows = new Map(page.map((r) => [r.id, r] as const));
  const rest = db.prepare(
    `${TRAIL_COLUMNS} WHERE ${TRAIL_ROWS} AND (
        plan_run IN (SELECT value FROM json_each(?))
        OR (action IN ('bulk:apply', 'bulk:undo') AND run_id IN (SELECT value FROM json_each(?)))
        OR correlation_id IN (SELECT value FROM json_each(?))
        OR (action IN ('mail_send:send', 'mail_reply:reply')
            AND EXISTS (SELECT 1 FROM json_each(?) j WHERE substr(target, 1, length('approval ' || j.value || ': ')) = 'approval ' || j.value || ': '))
        OR (action IN ('mail_send:send', 'mail_reply:reply') AND phase = 'returned'
            AND EXISTS (SELECT 1 FROM json_each(?) j WHERE substr(target, -length(' approval=' || j.value)) = ' approval=' || j.value)))
      -- Past the bound, a run's start and end and a bulk run's windows are kept before inner steps,
      -- so what is cut is a step, not the row a status is read from.
      ORDER BY CASE WHEN action IN ('plan:run', 'workflow:run', 'bulk:apply', 'bulk:undo') THEN 0 ELSE 1 END, id
      LIMIT ?`,
  );
  // Only the mail tools file for approval (mail-send.ts, mail-reply.ts), under these actions, so
  // both approval links are looked up by the (action, run_id) index.
  let complete = false;
  for (let round = 0; round < COMPLETION_ROUNDS; round++) {
    const held = [...rows.values()];
    const filed = uniq(held.map(approvalOfFiling));
    const sent = uniq(held.map(approvalOfSend));
    const found = rest.all(
      TRAIL_FORM,
      JSON.stringify(uniq(held.map((r) => r.plan_run))),
      JSON.stringify(uniq(held.filter((r) => BULK_ACTIONS.has(r.action)).map((r) => r.run_id))),
      JSON.stringify(uniq(held.map((r) => r.correlation_id))),
      JSON.stringify(filed),
      // The filing step's end row carries the id escaped (agent.ts); a send row carries it as is.
      JSON.stringify(sent.map((id) => encodeURIComponent(id))),
      TRAIL_PAGE_MAX_ROWS + 1,
    ) as TrailRow[];
    const held0 = rows.size;
    for (const r of found) rows.set(r.id, r);
    if (rows.size > TRAIL_PAGE_MAX_ROWS || found.length > TRAIL_PAGE_MAX_ROWS) break;
    if (rows.size === held0) { complete = true; break; }
  }
  return { rows: [...rows.values()].sort((a, b) => a.id - b.id), before, complete };
}

/** What {@link trailSources} reads from: the run history's database and three lookups. */
export interface TrailSourceDeps {
  /** run-history.db, or null when the engine runs without one: then no run says anything. */
  readonly historyDb: Database.Database | null;
  /** The engine database (`knowledge_entries`), or null: then no entry is said to wait for review. */
  readonly engineDb: Database.Database | null;
  /** The trail key of the plan run of a trigger in flight now (worker-loop.ts `runningPlanRun`). */
  readonly runningPlanRun: (triggerId: string) => string | undefined;
  /** A bulk run's phase and halt in the ledger; undefined when the ledger has no such run. */
  readonly bulkState: (runId: string) => { readonly phase: string; readonly haltReason: string | null } | undefined;
  readonly approval: (id: string) => { readonly status: string; readonly decidedBy: string | null } | undefined;
}

/** The engine stores {@link trailSourceDeps} reads, each possibly absent. */
export interface TrailStores {
  readonly historyDb: Database.Database | null;
  readonly engineDb: Database.Database | null;
  readonly worker: { runningPlanRun(taskId: string): string | undefined } | null;
  readonly ledger: { getStatus(runId: string): { readonly phase: string; readonly haltReason: string | null } | null } | null;
  readonly approvals: { get(id: string): { readonly status: string; readonly decidedBy: string | null } | undefined | null } | null;
}

/** The view's sources over the engine's stores, as the owner's route builds them. */
export function trailSourceDeps(stores: TrailStores): TrailSourceDeps {
  return {
    historyDb: stores.historyDb,
    engineDb: stores.engineDb,
    runningPlanRun: (id) => stores.worker?.runningPlanRun(id),
    bulkState: (id) => {
      const status = stores.ledger?.getStatus(id);
      return status ? { phase: status.phase, haltReason: status.haltReason } : undefined;
    },
    approval: (id) => {
      const entry = stores.approvals?.get(id);
      return entry ? { status: entry.status, decidedBy: entry.decidedBy } : undefined;
    },
  };
}

/** A bulk run's phases after which no window follows. */
const BULK_CLOSED: ReadonlySet<string> = new Set(['done', 'aborted', 'undone']);

/** The sources the owner's view reads statuses from, over the engine's stores. */
export function trailSources(deps: TrailSourceDeps): TrailSources {
  const run = deps.historyDb?.prepare('SELECT status FROM runs WHERE id = ?');
  // `created_at` is SQLite's `datetime('now')`, whole seconds; the row's time is an ISO string with
  // milliseconds. Cut to the second first, or a question asked in the same second reads as older.
  // `created_at` of both tables is `datetime('now')`. A run with a parent, or with children, shares
  // its session with them, so a question there cannot be told to be its own.
  const single = deps.historyDb?.prepare(
    `SELECT 1 FROM runs me WHERE me.id = ? AND me.spawn_parent_id IS NULL AND me.batch_parent_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM runs c WHERE c.spawn_parent_id = me.id OR c.batch_parent_id = me.id)`,
  );
  // Open: pending and not yet past its end. A question stays `pending` past `expires_at` until the
  // store's sweep marks it (prompt-store.ts `NOT_EXPIRED`); nobody can answer it then.
  const openSince = `p.status = 'pending' AND julianday(p.expires_at) > julianday('now') AND p.created_at >= strftime('%Y-%m-%d %H:%M:%S', ?)`;
  const ownQuestion = deps.historyDb?.prepare(
    `SELECT 1 FROM pending_prompts p JOIN runs me ON me.id = ? AND p.session_id = me.session_id
      WHERE ${openSince}
        AND NOT EXISTS (SELECT 1 FROM runs later WHERE later.session_id = me.session_id AND later.id <> me.id
                          AND later.spawn_parent_id IS NULL AND later.batch_parent_id IS NULL
                          AND later.rowid > me.rowid AND later.created_at <= p.created_at)
      LIMIT 1`,
  );
  // The table comes with the engine database's schema; should it be missing, no entry waits for review.
  let knowledge: Database.Statement | undefined;
  try { knowledge = deps.engineDb?.prepare('SELECT status FROM knowledge_entries WHERE id = ?'); } catch { knowledge = undefined; }
  const sessionQuestion = deps.historyDb?.prepare(
    `SELECT 1 FROM pending_prompts p JOIN runs me ON me.id = ? AND p.session_id = me.session_id WHERE ${openSince} LIMIT 1`,
  );
  return {
    runStatus: (runId) => (run?.get(runId) as { status: string } | undefined)?.status,
    questionOfRun: (runId, since) => single?.get(runId) !== undefined && ownQuestion?.get(runId, since) !== undefined,
    questionInSession: (runId, since) => sessionQuestion?.get(runId, since) !== undefined,
    planRunRunning: (triggerId, key) => deps.runningPlanRun(triggerId) === key,
    bulkRunAfterWindow: (runId) => {
      const state = deps.bulkState(runId);
      // Taken back by the owner: the undo is a run of its own and writes no window of this one.
      if (state?.phase === 'undone') return 'ended';
      if (state === undefined || BULK_CLOSED.has(state.phase)) return 'interrupted';
      // A halted run, approved or writing, writes no window until the owner resumes it (bulk-apply.ts
      // `applyRunEffect` refuses it). A check before the writer halts it without a window, so the
      // halt, not the last window, says where it stands. The atomic stops end the run (`aborted`)
      // within a window, whose end row says so.
      if (state.haltReason === null) return 'running';
      return state.haltReason === BULK_HALT_REASONS.stoppedByOwner ? 'ended' : 'halted';
    },
    bulkRunTakenBack: (runId) => deps.bulkState(runId)?.phase === 'undone',
    approvalOf: deps.approval,
    knowledgeStatus: (id) => (knowledge?.get(id) as { status: string } | undefined)?.status,
  };
}

/** Where an image a bulk read was about sits ({@link TrailEvent.image}). */
export interface TrailImage {
  readonly n: number;
  readonly of?: number | undefined;
  readonly shared?: true | undefined;
}

/** What {@link nameReads} asks for a name; undefined when the store has no such object, or no store. */
export interface TrailNames {
  /** An artifact's title. */
  artifact?(id: string): string | undefined;
  /** A knowledge entry's name (a person, an organisation, a project …), read at its footprint. */
  subject?(id: string): string | undefined;
  /**
   * Whether a contact of exactly this name is known to the CRM (a contact, a deal or an
   * interaction under it): existence only, nothing of it read. A contact read is named only then.
   */
  contact?(name: string): boolean;
  /** A chat's title. */
  thread(id: string): string | undefined;
  /** A mail's subject in the inbox. */
  mail(id: string): string | undefined;
  /** A workflow run, by its id or the start of it, with its full id and its name. */
  workflow(id: string): { readonly id: string; readonly name: string } | undefined;
  /** The title a bulk run's read stored for one of its targets, by run id and target key. For an
   *  image target of a Shopify image run, the title of its product its run's media list stored. */
  bulkTarget?(runId: string, key: string): string | undefined;
  /** Where an image target of a bulk run sits, by run id and target key; undefined for any other. */
  bulkImage?(runId: string, key: string): TrailImage | undefined;
}

/**
 * The bulk reads whose target is named: a product's own read and the read of its metafields, both
 * of one product whose title the run stored, and an image's read, by its product's title and its
 * place as its run's media list stored them. Their row is `POST <host><path> <form> <gid>`
 * (`graphqlRead`, bulk-external.ts); the list reads name no single product.
 */
const NAMED_BULK_FORMS: ReadonlySet<string> = new Set(['shopify_product_read', 'shopify_metafield_read', 'shopify_metafield_value_read', 'shopify_media_read']);

/**
 * The product key a bulk read's row names, or undefined for every other bulk read. A row whose
 * address did not parse (`POST <unparsed url> …`) has more words and names no product here; the
 * view still says which read it was.
 */
function bulkReadKey(target: string | null): string | undefined {
  if (target === null) return undefined;
  const words = target.split(' ');
  return words.length === 4 && words[0] === 'POST' && NAMED_BULK_FORMS.has(words[2]!) && words[3] !== '' ? words[3] : undefined;
}

/**
 * The product keys the bulk reads among `entries` name, by run: what one answer asks the ledger
 * for, so a run's stored titles are read for these keys only and not for every target it holds.
 */
export function bulkReadKeys(entries: readonly TrailEntry[]): ReadonlyMap<string, ReadonlySet<string>> {
  const byRun = new Map<string, Set<string>>();
  const add = (e: TrailStep | TrailEvent): void => {
    if (e.kind !== 'event' || e.action !== BULK_READ || e.runId === undefined) return;
    if (e.phase !== 'read' && e.phase !== 'refused') return;
    const key = bulkReadKey(e.target);
    if (key === undefined) return;
    let keys = byRun.get(e.runId);
    if (keys === undefined) { keys = new Set(); byRun.set(e.runId, keys); }
    keys.add(key);
  };
  for (const e of entries) {
    if (e.kind === 'plan') e.entries.forEach(add);
    else if (e.kind !== 'bulk') add(e);
  }
  return byRun;
}

/**
 * The routes whose read names one object, by the action the row carries, and where its id or name
 * sits in the row's target: a path segment (counted from the leading slash), or a query value.
 * A contact and a file are named in the target itself; the others (a chat, a mail, a workflow run,
 * an artifact, a knowledge entry at its footprint) are looked up.
 */
type NamedRead =
  | { readonly kind: 'thread' | 'mail' | 'workflow' | 'contact' | 'artifact' | 'subject'; readonly segment: number; readonly exact?: true }
  | { readonly kind: 'file'; readonly query: string };
// A route added here is written as sent by `readSegmentAsSent` unless it is a contact's: one whose
// handler undoes the escapes must be excepted there, or its reads go unnamed.
const NAMED_READS: ReadonlyMap<string, NamedRead> = new Map<string, NamedRead>([
  ['GET /api/threads/:id', { kind: 'thread', segment: 3 }],
  ['GET /api/threads/:id/messages', { kind: 'thread', segment: 3 }],
  ['GET /api/threads/:id/debug-export', { kind: 'thread', segment: 3 }],
  ['GET /api/threads/:id/keyword-cards', { kind: 'thread', segment: 3 }],
  ['GET /api/inbox/items/:id', { kind: 'mail', segment: 4 }],
  ['GET /api/inbox/items/:id/audit', { kind: 'mail', segment: 4 }],
  ['GET /api/inbox/items/:id/full', { kind: 'mail', segment: 4 }],
  ['GET /api/inbox/items/:id/thread', { kind: 'mail', segment: 4 }],
  ['GET /api/inbox/items/:id/context', { kind: 'mail', segment: 4 }],
  // Both run routes read a person with access's run by the exact id (a run whose id only starts so
  // is not read): named only then. The trail shows only their reads, never the owner's.
  ['GET /api/workflows/:id', { kind: 'workflow', segment: 3, exact: true }],
  ['GET /api/workflows/:id/steps', { kind: 'workflow', segment: 3, exact: true }],
  ['GET /api/crm/contacts/:name/interactions', { kind: 'contact', segment: 4 }],
  ['GET /api/crm/contacts/:name/deals', { kind: 'contact', segment: 4 }],
  ['GET /api/artifacts/:id', { kind: 'artifact', segment: 3 }],
  ['GET /api/subjects/:id/footprint', { kind: 'subject', segment: 3 }],
  ['GET /api/files/read', { kind: 'file', query: 'path' }],
  ['GET /api/files/download', { kind: 'file', query: 'path' }],
]);

/**
 * The path segment the view reads a named read's name or id from, whether it is written as sent or
 * undone (`requestPathTarget`'s `oneSegment`): a masked row keeps it as one segment. A HEAD as its GET.
 */
export function readSegmentNamed(action: string): number | undefined {
  const named = NAMED_READS.get(action.startsWith('HEAD ') ? `GET ${action.slice(5)}` : action);
  return named === undefined || named.kind === 'file' ? undefined : named.segment;
}

/** Every read the view names, as `METHOD /route` (the census in `access-trail-route.test.ts` reads it). */
export const NAMED_READ_ACTIONS: ReadonlySet<string> = new Set(NAMED_READS.keys());

/**
 * The path segment of a named read whose handler reads it as sent (`requestPathTarget`'s `asSent`):
 * the dispatcher hands a route its segment with the escapes left in, and every handler named here
 * looks the id up as it is, except a contact's, which undoes them (`GET /api/crm/contacts/:name/…`).
 * The row then names the id that was looked up, so an escaped id the handler did not find is not
 * named after the object its undone form would be. Undefined for any other action.
 */
export function readSegmentAsSent(action: string): number | undefined {
  // A HEAD runs the GET handler (the dispatcher's `dispatchMethod`), so it reads the segment as sent too.
  const named = NAMED_READS.get(action.startsWith('HEAD ') ? `GET ${action.slice(5)}` : action);
  return named === undefined || named.kind === 'file' || named.kind === 'contact' ? undefined : named.segment;
}

/** The longest name shown; a longer one is cut, so one subject cannot fill the line. */
export const TRAIL_NAME_MAX = 80;

/** A name as the view shows it: one line, no control or format characters, at most {@link TRAIL_NAME_MAX}. */
function shownName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const one = raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (one === '' || one === ADDRESS_PLACEHOLDER) return undefined;
  const chars = [...one];
  return chars.length <= TRAIL_NAME_MAX ? one : `${chars.slice(0, TRAIL_NAME_MAX - 1).join('')}…`;
}

const decoded = (s: string): string | undefined => {
  try { return decodeURIComponent(s); } catch { return undefined; }
};

/** Where the image one bulk read was about sits, as plain numbers, or undefined for any other read. */
function imageOf(action: string, target: string | null, names: TrailNames, runId?: string): TrailImage | undefined {
  if (action !== BULK_READ || runId === undefined || target?.split(' ')[2] !== 'shopify_media_read') return undefined;
  const key = bulkReadKey(target);
  if (key === undefined) return undefined;
  const got = names.bulkImage?.(runId, key);
  if (got === undefined || !Number.isSafeInteger(got.n) || got.n < 1) return undefined;
  return {
    n: got.n,
    ...(got.of !== undefined && Number.isSafeInteger(got.of) && got.of >= got.n ? { of: got.of } : {}),
    ...(got.shared === true ? { shared: true as const } : {}),
  };
}

/** The name of what one read was about, or undefined. */
function nameOf(action: string, target: string | null, names: TrailNames, runId?: string): string | undefined {
  if (action === BULK_READ) {
    const key = bulkReadKey(target);
    return key === undefined || runId === undefined ? undefined : shownName(names.bulkTarget?.(runId, key));
  }
  const named = NAMED_READS.get(action);
  if (named === undefined || target === null) return undefined;
  const q = target.indexOf('?');
  if (named.kind === 'file') {
    if (q < 0) return undefined;
    for (const pair of target.slice(q + 1).split('&')) {
      const eq = pair.indexOf('=');
      if (eq > 0 && pair.slice(0, eq) === named.query) return shownName(decoded(pair.slice(eq + 1)));
    }
    return undefined;
  }
  const piece = (q < 0 ? target : target.slice(0, q)).split('/')[named.segment];
  const key = piece === undefined || piece === '' ? undefined : decoded(piece);
  if (key === undefined) return undefined;
  switch (named.kind) {
    // Named by the name asked for only where the CRM knows a contact of exactly that name: its
    // lookup compares exactly, so a name that only shows like one (a hidden or combining character,
    // another normal form, a look-alike letter) names nothing.
    case 'contact': return names.contact?.(key) === true ? shownName(key) : undefined;
    case 'artifact': return shownName(names.artifact?.(key));
    case 'subject': return shownName(names.subject?.(key));
    case 'thread': return shownName(names.thread(key));
    case 'mail': return shownName(names.mail(key));
    case 'workflow': {
      const run = names.workflow(key);
      return run === undefined || (named.exact === true && run.id !== key) ? undefined : shownName(run.name);
    }
  }
}

/**
 * The entries with the name of what each read or refused read was about: looked up now, on the
 * owner's request, never written into a row, so a renamed object shows its name of
 * today and a deleted one none. A bulk run's product read is the exception: it is named by the
 * title its run stored when it read the product, not by the product's title in the shop today.
 * A lookup that throws names nothing. The reads under a run are named too; a step (a write)
 * never is.
 */
export function nameReads(entries: readonly TrailEntry[], names: TrailNames): TrailEntry[] {
  const safe: TrailNames = {
    artifact: (id) => { try { return names.artifact?.(id); } catch { return undefined; } },
    subject: (id) => { try { return names.subject?.(id); } catch { return undefined; } },
    thread: (id) => { try { return names.thread(id); } catch { return undefined; } },
    mail: (id) => { try { return names.mail(id); } catch { return undefined; } },
    workflow: (id) => { try { return names.workflow(id); } catch { return undefined; } },
    bulkTarget: (runId, key) => { try { return names.bulkTarget?.(runId, key); } catch { return undefined; } },
    bulkImage: (runId, key) => { try { return names.bulkImage?.(runId, key); } catch { return undefined; } },
    contact: (name) => { try { return names.contact?.(name) === true; } catch { return false; } },
  };
  const named = <E extends TrailStep | TrailEvent>(e: E): E => {
    if (e.kind !== 'event' || (e.phase !== 'read' && e.phase !== 'refused')) return e;
    const name = nameOf(e.action, e.target, safe, e.runId);
    const image = imageOf(e.action, e.target, safe, e.runId);
    return name === undefined && image === undefined ? e : { ...e, ...(name !== undefined ? { name } : {}), ...(image !== undefined ? { image } : {}) };
  };
  return entries.map((e) => (e.kind === 'plan' ? { ...e, entries: e.entries.map(named) } : e.kind === 'bulk' ? e : named(e)));
}
