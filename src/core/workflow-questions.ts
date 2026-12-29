import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import type { PromptMeta, PromptText, PromptUserFn } from '../types/index.js';
import type { AbortScope } from '../types/config.js';
import type { PromptStore } from './prompt-store.js';
import { promptOriginOf, UnattendedBlockError, UNATTENDED_BLOCK_ANSWER } from './prompt-store.js';
import { principalTag, type RequestPrincipal } from './request-principal.js';
import type { ThreadStore } from './thread-store.js';
import type { NotificationMessage, NotifyReport, DeliveryDetail, DeliverySummary } from './notification-router.js';
import { deliveryCase, inquiryOptions, summarizeDelivery } from './notification-router.js';
import { flattenPrompt, offBoxPrompt, promptSegments } from './prompt-value.js';
import { stripHidden } from './hidden-text.js';
import { processErrorText } from './error-egress.js';

/** Why a run lacks an answer it asked for. */
export type UnansweredBecause = 'expired' | 'not_asked' | 'thread_deleted';

/** What the runner reads off a scheduled workflow run that may ask its owner (PRD 3b-2 §4.5, G5). */
/**
 * A run's question goes to the owner's devices, who can answer any run's question, and, for a run a
 * mandate's plan or hand started, to that mandate's own: this is that second address, or null. No
 * other grant's device: the model words its question after what the run met, which can be another
 * member's connection refused, naming that member's provider and profile and the owner's way to
 * take it over.
 */
export function questionMandate(runFor: RequestPrincipal): { audience: 'mandates'; mandateId: string } | null {
  return runFor.kind === 'mandate' && runFor.mandateId !== undefined ? { audience: 'mandates', mandateId: runFor.mandateId } : null;
}

export interface WorkflowQuestionWait {
  /** The run lacks an answer it asked for, so it halts: a question went unanswered until its TTL
   *  ran out, could not be put to the owner at all, or was withdrawn because the owner deleted
   *  the thread it was asked in. */
  readonly unanswered: boolean;
  /** Which of the three, for the run's error. `undefined` while nothing is missing. */
  readonly unansweredBecause: UnansweredBecause | undefined;
  /** Milliseconds this run has spent waiting for an answer, so the wall clock leaves them out. */
  pausedMs(now?: number): number;
}

export interface WorkflowQuestionDeps {
  /** The run's id. The question's session and the run's thread carry it. */
  runId: string;
  /** The schedule that fired the run, named on the notification. */
  scheduleId: string;
  /** The schedule's title: the thread's title and the notification's. Not a turn of its own:
   *  someone else may have written it. */
  title: string;
  /** The `user` turn that opens the thread: a fixed sentence of the engine's, which the model
   *  reads as the owner's own words. */
  opener: string;
  /** The line that names the schedule above each question in the thread, the title quoted. */
  titleLine: string;
  /** The schedule's title on the owner's push, where the person the run is for reads it by another
   *  name (`title`): the thread is theirs, the owner reads every plan by its title. */
  ownerTitle?: string | undefined;
  /** Who started the run, stamped on the prompt row (tag and, for a mandate, its grant) and the thread (tag). */
  principal: RequestPrincipal;
  handRun: boolean;
  /** Read when a question is asked, not when the run starts: both stores can come and go
   *  with the engine's init. */
  promptStore: () => PromptStore | null;
  threadStore: () => ThreadStore | null;
  /** Masks what is known to be a secret, for the copy that leaves the box. */
  maskOffBox: (text: string) => string;
  notify: (msg: NotificationMessage) => Promise<NotifyReport>;
  /** Starts the delivery record on the schedule and returns the writer of its outcome. */
  recordDelivery: () => (delivery: DeliverySummary, detail?: DeliveryDetail) => void;
  /** The owner's stop. */
  ownerStop: AbortSignal;
  /** The task controller: aborted at teardown, and by the owner's stop too. */
  teardown: AbortSignal;
  /** Whether the process is tearing the run down (`ActiveTask.tearingDown`). */
  tearingDown: () => boolean;
  /** The run's scope. An unanswered question aborts it, so every step in flight ends. */
  abortScope: AbortScope;
  /** Tells the run entry which question is open, so a stop reports `wait`. */
  onPending: (promptId: string | undefined) => void;
}

/** The answer slot's marker for "nobody answered". It is an answer the model reads, not an end:
 *  where the run must stop, the scope abort or the step's own aborted signal ends it. */
const DISMISSED_ANSWER = '__dismissed__';

/** A promise that never settles: what a step gets when the process is tearing its run down. */
const neverSettles = (): Promise<string> => new Promise<string>(() => { /* the run stands until the process ends */ });

/**
 * The question channel of a scheduled workflow run (PRD 3b-2 §4.1–§4.7): the steps' `ask_user`
 * reaches the owner through here.
 *
 * Unlike the task path (`executeStandard`) the question carries no `trigger_id` and nothing is
 * parked: a run that waits survives only in this process (G1 (a)), so no re-arm or expiry sweep
 * may reach it.
 *
 * The run gets one thread, named by its run id, which is also the session id of its questions:
 * the owner opens it from the thread list, and the store's "one open question per session" index
 * becomes "one open question per run". Steps of a parallel phase take turns here, so the second
 * question waits for the first to settle instead of failing on that index.
 */
export class WorkflowQuestions implements WorkflowQuestionWait {
  readonly #deps: WorkflowQuestionDeps;
  #unansweredBecause: UnansweredBecause | undefined;
  #pausedMs = 0;
  #waitingSince: number | undefined;
  #threadReady = false;
  /** The turn the next question waits for. */
  #turn: Promise<void> = Promise.resolve();

  constructor(deps: WorkflowQuestionDeps) {
    this.#deps = deps;
  }

  get unanswered(): boolean { return this.#unansweredBecause !== undefined; }
  get unansweredBecause(): UnansweredBecause | undefined { return this.#unansweredBecause; }

  pausedMs(now: number = Date.now()): number {
    return this.#pausedMs + (this.#waitingSince !== undefined ? now - this.#waitingSince : 0);
  }

  /** The `parentAskUserPrompt` the run's steps get. */
  readonly ask: PromptUserFn = async (question, options, meta) => {
    const previous = this.#turn;
    let release!: () => void;
    this.#turn = new Promise<void>((resolve) => { release = resolve; });
    try {
      await previous;
      return await this.#askNow(question, options, meta);
    } finally {
      release();
    }
  };

  async #askNow(rawQuestion: string | PromptText, options: string[] | undefined, meta: PromptMeta | undefined): Promise<string> {
    const deps = this.#deps;
    // Before anything is written: a run that is already over must not leave a question behind,
    // or push one at its owner. A step that waited its turn behind a question that went
    // unanswered ends here too, with no row of its own (§4.5).
    const early = this.#causeOfEnd(meta?.signal);
    if (early === 'teardown') return neverSettles();
    if (early !== undefined) return DISMISSED_ANSWER;
    const store = deps.promptStore();
    // No store, no question: the run stops rather than let the step go on without its answer.
    if (!store) return this.#endUnanswered('not_asked');
    // The owner deleted the run's thread, the only place to answer a question. Deleting it
    // withdrew what was waiting then (`withdrawForDeletedThread`); a question asked after that
    // ends the run the same way, instead of waiting out a TTL nobody can answer within.
    if (this.#threadDeleted()) return this.#endUnanswered('thread_deleted');

    const question = flattenPrompt(rawQuestion);
    const segments = promptSegments(rawQuestion);
    const storedSegments = segments.some((s) => s.kind === 'value') ? segments : undefined;
    const offBoxText = flattenPrompt(offBoxPrompt(rawQuestion));
    // No `trigger_id`: neither the re-arm nor the expiry sweep may find this question (§4.4).
    let promptId: string;
    try {
      // Read later, from a notification, by someone who did not watch the run.
      promptId = store.insertQuestion({ blocked: meta?.blocked === true, attended: false }, deps.runId, question, options, undefined, storedSegments, promptOriginOf(meta), undefined, {
        principal: deps.principal,
        handRun: deps.handRun,
      }, meta?.consent, meta?.consentAction, meta?.consentLanguage, meta?.consentDoor);
    } catch (err: unknown) {
      // A blocked question (where a send target comes from, a guard's hard block) is refused before
      // it is stored. The run ends there, visibly, as a question it could not ask: a step that
      // went on without the answer could end the run succeeded with the owner told nothing. The
      // asker still gets the unattended answer, so a send check reports where its target came
      // from (`onOriginRefused`), which the run's result then names.
      if (err instanceof UnattendedBlockError) {
        this.#endUnanswered('not_asked');
        return UNATTENDED_BLOCK_ANSWER;
      }
      // A database the engine already closed is the teardown, as after the wait.
      if (!store.isOpen()) return neverSettles();
      // Otherwise the question could not be put to the owner — e.g. a question of the owner's
      // own chat in the run's thread holds the session's one open slot. The run still stops: a
      // failed call would leave the step free to guess and the run to end succeeded with the
      // owner told nothing. Nobody waited, so the run says so rather than "expired".
      process.stderr.write(`[lynox:worker] asking a workflow question failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return this.#endUnanswered('not_asked');
    }
    // Written only once the question exists, so the thread never shows one nobody can answer.
    this.#writeToThread(offBoxText);
    deps.onPending(promptId);
    this.#waitingSince = Date.now();
    this.#notify(deps.maskOffBox(offBoxText), options, promptId);

    const signals = [deps.ownerStop, deps.teardown, ...(meta?.signal !== undefined ? [meta.signal] : [])];
    try {
      const outcome = await store.waitForSettled(promptId, AbortSignal.any(signals));
      if (outcome.status === 'answered') return outcome.row.answer ?? DISMISSED_ANSWER;
      // The cause is read here, after the wait, and never in a settled listener: at shutdown
      // `expireUnparked` settles this wait as `expired` BEFORE `stop()` marks the teardown, and a
      // deploy read as a TTL would record the run failed and escalate it (§4.8). The row says
      // which it was, whatever the order — read only when the run itself says nothing, so a
      // teardown that already closed the database is not a query that throws.
      const cause = this.#causeOfEnd(meta?.signal) ?? this.#causeFromRow(store, promptId);
      if (cause === 'teardown') return neverSettles();
      if (cause === 'ttl') return this.#endUnanswered('expired');
      if (cause === 'thread_deleted') return this.#endUnanswered('thread_deleted');
      // A stop or a withdrawal: the question goes, so an answer given later finds it closed.
      try { store.expirePrompt(promptId, 'run_stopped'); } catch (err: unknown) {
        process.stderr.write(`[lynox:worker] withdrawing a workflow question failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      return DISMISSED_ANSWER;
    } catch (err: unknown) {
      // A read of the row failed and the wait was refused (`waitForSettled`). A teardown keeps
      // the question for the next process, as after the wait: marked on the run, or a database
      // the engine already closed. A stop or a withdrawal is not read here: their signals end
      // the wait before any read, and a refused wait cannot be aborted afterwards.
      if (this.#causeOfEnd(meta?.signal) === 'teardown' || !store.isOpen()) return neverSettles();
      // Otherwise the question goes: left pending it stays answerable with nobody reading the
      // answer, and holds the slot for its TTL. And the run ends as one whose question could not
      // be put, as at the insert above: a failed call would leave the step free to guess and the
      // run to end succeeded with the owner told nothing.
      process.stderr.write(`[lynox:worker] waiting on a workflow question failed: ${processErrorText(err)}\n`);
      try { store.expirePrompt(promptId, 'run_stopped'); } catch (expireErr: unknown) {
        process.stderr.write(`[lynox:worker] closing a workflow question after its wait failed: ${processErrorText(expireErr)}\n`);
      }
      return this.#endUnanswered('not_asked');
    } finally {
      if (this.#waitingSince !== undefined) this.#pausedMs += Date.now() - this.#waitingSince;
      this.#waitingSince = undefined;
      deps.onPending(undefined);
    }
  }

  /** Whether the run's thread was deleted. A store that cannot answer says no: the question is then asked as before. */
  #threadDeleted(): boolean {
    try { return this.#deps.threadStore()?.isDeleted(this.#deps.runId) === true; } catch { return false; }
  }

  /** The run goes on no further: no later step runs, and every step in flight ends (§4.5). */
  #endUnanswered(because: UnansweredBecause): string {
    this.#unansweredBecause = because;
    for (const member of this.#deps.abortScope.members) {
      try { member.abort(); } catch { /* the next one still gets its abort */ }
    }
    return DISMISSED_ANSWER;
  }

  /**
   * Why an expired question expired, when nothing on the run says so: the shutdown's sweep
   * (`process_restarted`), the owner deleting the thread it was asked in (`thread_deleted`), or
   * its TTL. A database the engine already closed is a teardown too.
   * Any other failed read ends the run unanswered — bounded and safe for the steps after it,
   * where a step left waiting would hold the run until the process ends.
   */
  #causeFromRow(store: PromptStore, promptId: string): 'teardown' | 'ttl' | 'thread_deleted' {
    try {
      const reason = store.getById(promptId)?.closed_reason;
      if (reason === 'thread_deleted') return 'thread_deleted';
      return reason === 'process_restarted' ? 'teardown' : 'ttl';
    } catch {
      return store.isOpen() ? 'ttl' : 'teardown';
    }
  }

  /**
   * Why the wait ended, or would, read off the run rather than off the store (§4.5): the store
   * reports a TTL and a withdrawal alike. The owner's stop comes first, so a stop that meets a
   * teardown still ends the run as stopped. `undefined` = nothing has ended it.
   */
  #causeOfEnd(stepSignal: AbortSignal | undefined): 'stop' | 'teardown' | 'withdrawn' | 'ttl' | undefined {
    const deps = this.#deps;
    if (deps.ownerStop.aborted) return 'stop';
    if (deps.tearingDown() || deps.teardown.aborted) return 'teardown';
    if (stepSignal?.aborted === true) return 'withdrawn';
    if (this.#unansweredBecause !== undefined) return 'ttl';
    return undefined;
  }

  /**
   * The question as a message in the run's thread, which is created with the first one. Without
   * a message a thread does not appear in the list. A thread that cannot be written costs the
   * owner the list entry, not the question: the notification and the stored row still reach them.
   */
  #writeToThread(text: string): void {
    const threads = this.#deps.threadStore();
    if (!threads) return;
    const id = this.#deps.runId;
    try {
      if (!this.#threadReady) {
        threads.createThread(id, { title: stripHidden(this.#deps.title), created_by: principalTag(this.#deps.principal) });
        this.#threadReady = true;
      }
      // A resumable conversation starts with a user turn and alternates, as an escalation
      // thread does (`escalation.ts`).
      const last = threads.getMessages(id, { apiOnly: true }).at(-1)?.role ?? null;
      // The turns the model reads when the owner answers, without the characters that render as
      // nothing (`hidden-text.ts`). The schedule's title may have been written by someone else, so
      // it is no `user` turn, which speaks with the owner's voice: that turn is the engine's
      // opener, and the title is quoted above the question.
      const seeds: BetaMessageParam[] = [];
      if (last === null || last === 'assistant') seeds.push({ role: 'user', content: [{ type: 'text', text: this.#deps.opener }] });
      seeds.push({ role: 'assistant', content: [{ type: 'text', text: stripHidden(`${this.#deps.titleLine}\n\n${text}`) }] });
      const count = threads.getThread(id)?.message_count ?? 0;
      threads.appendMessages(id, seeds, threads.getNextSeq(id), { message_count: count + seeds.length });
      threads.updateThread(id, { is_unread: true });
    } catch (err: unknown) {
      process.stderr.write(`[lynox:worker] writing a workflow question to its thread failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /**
   * The question to whoever can answer it (`questionMandate`), with whether it reached the owner
   * written on the schedule (§4.7): the owner's push is the one a fallback mail stands in for.
   */
  #notify(offBoxQuestion: string, options: string[] | undefined, promptId: string): void {
    const deps = this.#deps;
    const message = {
      title: `❓ ${deps.title}`,
      body: offBoxQuestion,
      taskId: deps.scheduleId,
      priority: 'high' as const,
      data: { threadId: deps.runId, promptId },
      // The options leave the box too (the mail channel lists them), so they are masked like the body.
      inquiry: { question: offBoxQuestion, options: inquiryOptions(options)?.map((o) => deps.maskOffBox(o)) },
    };
    // A test run's question is its starter's alone (hand-run-door.ts, `inAnyTestRun`): no push to
    // the owner and no delivery recorded, which would mail the owner that it reached nobody.
    if (!deps.handRun) {
      const record = deps.recordDelivery();
      void deps.notify({ ...message, title: `\u2753 ${deps.ownerTitle ?? deps.title}`, audience: 'owner' }).then((report) => { record(summarizeDelivery(report), { case: deliveryCase(report) }); }).catch((err: unknown) => {
        process.stderr.write(`[lynox:worker] recording a workflow question's delivery failed: ${err instanceof Error ? err.message : String(err)}\n`);
      });
    }
    const mandate = questionMandate(deps.principal);
    if (mandate !== null) void deps.notify({ ...message, ...mandate }).catch(() => { /* best effort, as every push */ });
  }
}
