// Pure helper for the eager-persist hook fired by the agent loop. Without
// this checkpoint, a container restart or OOM kill mid-loop drops every
// turn since the last completed run-end (2026-05-18 production incident).
// Extracted from `Session._persistMessages` so the contract is unit-testable.

import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import type { DisplayNoteInput, ThreadStore } from './thread-store.js';
import { buildDisplayNoteContent, sanitizeNoteDetail, type BudgetNoteRef } from './render-projection.js';
import { getErrorMessage } from './utils.js';
import type { SendStopCause } from './agent.js';
import { isInputRequired } from './input-required.js';
import { continuationLoopDetail, isRunStopCode, loopBreakDetail } from './run-stop.js';

export interface EagerPersistInput {
  /** `null` mirrors `engine.getThreadStore()`'s return type — engine has no
   *  thread store wired (e.g. CLI-mode without persistence). */
  threadStore: ThreadStore | null;
  sessionId: string;
  /** The genuinely-NEW tail of the agent buffer — `agent.getUnpersistedTail()`.
   *  This is the delta computed by IDENTITY (a persisted high-water-mark that
   *  the agent shifts in lock-step with truncation), NOT by slicing against a
   *  disk-row count. The count-floor slice silently dropped post-compaction /
   *  post-resume assistant turns because after those events the buffer is no
   *  longer a prefix-superset of disk (data-loss in long, compacted chats —
   *  prod export 2026-06-06). */
  delta: BetaMessageParam[];
  /** Called with the number of rows actually appended once the write commits,
   *  so the agent can advance its persisted mark. Not called on noop/error. */
  onPersisted?: ((count: number) => void) | undefined;
  /** The chat client's key of the run's message (`ChatRunIdempotency`), with the question it
   *  belongs on (`Agent.currentUserTurn`). The question is in the delta only when the Session
   *  could not write it ahead of the run; then its row carries the key, and no other row does. */
  clientKey?: string | undefined;
  keyOn?: BetaMessageParam | null | undefined;
}

export type EagerPersistOutcome =
  | { kind: 'noop'; reason: 'no-threadstore' | 'no-new-messages' }
  | { kind: 'appended'; deltaLength: number; newTotal: number }
  | { kind: 'error'; error: Error };

/**
 * `ThreadStore.appendMessages` for an agent delta, with the client's key on the question it
 * belongs on (`keyOn`, by identity), which gets it only if it is in the delta. Without a question
 * there is no key at all: a key without `keyOn` would go on every row of the call.
 */
export function appendDelta(
  threadStore: ThreadStore,
  sessionId: string,
  delta: BetaMessageParam[],
  startSeq: number,
  threadUpdates: Parameters<ThreadStore['appendMessages']>[3],
  clientKey: string | undefined,
  keyOn: BetaMessageParam | null | undefined,
): void {
  if (clientKey === undefined || keyOn === null || keyOn === undefined) {
    threadStore.appendMessages(sessionId, delta, startSeq, threadUpdates);
    return;
  }
  threadStore.appendMessages(sessionId, delta, startSeq, threadUpdates, undefined, undefined, clientKey, keyOn);
}

/**
 * Append the agent buffer's unpersisted tail into the ThreadStore. The delta is
 * computed by the agent BY IDENTITY (its persisted high-water-mark), so this
 * helper no longer guesses "what is new" from a row-count floor — the floor
 * assumption ("buffer is a prefix-superset of disk") is false after compaction
 * or a long-thread resume, which is exactly when assistant turns were dropped.
 *
 * Idempotent across the eager-checkpoint + end-of-run double-fire: once the
 * first call advances the agent's mark, the second sees an empty delta and
 * no-ops. Returns an outcome enum instead of throwing — callers are
 * fire-and-forget by contract, but a typed outcome makes the helper testable.
 */
export function persistAgentMessages(input: EagerPersistInput): EagerPersistOutcome {
  const { threadStore, sessionId, delta, onPersisted } = input;
  if (!threadStore) return { kind: 'noop', reason: 'no-threadstore' };

  try {
    if (delta.length === 0) {
      return { kind: 'noop', reason: 'no-new-messages' };
    }

    // message_count tracks ALL rows (API + B-full display-only); new seqs start
    // at MAX(seq)+1 (crash-safe, deletion-safe) so they sort after any
    // interleaved display note AND after the full pre-compaction history that
    // stays on disk. Combined append + message_count rollup in one transaction
    // — one fsync under WAL per checkpoint.
    const totalCount = threadStore.getMessageCount(sessionId);
    const seqFloor = threadStore.getNextSeq(sessionId);
    appendDelta(threadStore, sessionId, delta, seqFloor, {
      message_count: totalCount + delta.length,
    }, input.clientKey, input.keyOn);
    onPersisted?.(delta.length);
    return { kind: 'appended', deltaLength: delta.length, newTotal: totalCount + delta.length };
  } catch (err) {
    return { kind: 'error', error: err instanceof Error ? err : new Error(String(err)) };
  }
}

export interface FailedTurnDisplayInput {
  threadStore: ThreadStore | null;
  sessionId: string;
  /** ThreadStore message count captured BEFORE the run — the seq floor of the
   *  failed run's footprint. */
  startSeq: number;
  /** The failed turn's original user content (string or multimodal blocks). */
  task: unknown;
  /** The error that aborted the run. */
  error: unknown;
  /** Display-note code for the appended assistant note. Defaults to
   *  `'provider_error'` (a genuine failure). An intentional interruption (user
   *  stop / wall-clock backstop / takeover) passes `'run_interrupted'` so the UI
   *  renders a calm note instead of a scary error banner, and no raw provider
   *  detail is shown. */
  noteCode?: string | undefined;
  /** An internal run (compaction) has no user-facing turn. When true, flip the
   *  run's footprint display-only (so a partially-persisted internal prompt can
   *  never re-enter the model context) but append NO visible note — synthesizing
   *  one would surface the internal compaction prompt as a user message in the
   *  thread (a system prompt leaking into the visible history). */
  internal?: boolean | undefined;
  /** The chat client's key of the turn's message (`ChatRunIdempotency`), carried by the user row
   *  this writes when the durable write of the message had failed, so the client recognises its
   *  message there too. Without `kept` only: a kept stop writes the question with `kept.clientKey`. */
  clientKey?: string | undefined;
  /** A stop (`run_interrupted` / `tool_loop_break` / `thinking_loop` / `continuation_loop` / `tool_call_imitation`) whose completed prefix the
   *  agent KEPT in its context (`Agent.takeInterruptKeep`). The disk then keeps
   *  the same prefix: only the rows after it turn display-only, the kept messages
   *  not yet on disk are written as API rows, and the note is flagged so a reload
   *  puts the stop back (run-stop.ts `hydrateApiMessages`). Absent → the whole
   *  run's footprint turns display-only, as for any other failure. */
  kept?: {
    /** Messages of the run still in the context, the question included. */
    count: number;
    /** API rows of this run written before the question (`Agent.takeInterruptKeep`). */
    before?: number | undefined;
    /** `agent.getUnpersistedTail()` after the cut. */
    unpersisted: BetaMessageParam[];
    onPersisted?: ((count: number) => void) | undefined;
    /** The run's question with its client key (`Agent.currentUserTurn`), as one pair: the
     *  question is in `unpersisted` when it was not written ahead of the run, and then its row
     *  carries the key (`appendDelta`). */
    keyOn?: BetaMessageParam | null | undefined;
    /** The key of that pair; without it the question is written without a key. */
    clientKey?: string | undefined;
  } | undefined;
}

export type FailedTurnDisplayOutcome =
  | { kind: 'noop'; reason: 'no-threadstore' }
  | { kind: 'persisted'; appended: number; flipped: number }
  | { kind: 'error'; error: Error };

/**
 * B-full: persist a failed turn as DISPLAY-ONLY rows so it survives reload
 * without lingering in the model's API context. Mirrors the agent's in-memory
 * rollback on disk: (1) flip any rows this run eager-persisted to display-only,
 * (2) ensure the failed user message survives in display history (only if it
 * wasn't already persisted + flipped), (3) append a structured, localizable
 * failure note. Extracted from `Session.run`'s catch so both `hadUserMessage`
 * branches are unit-testable. Fire-and-forget by contract; returns an outcome
 * enum for tests only.
 */
export function persistFailedTurnDisplay(input: FailedTurnDisplayInput): FailedTurnDisplayOutcome {
  const { threadStore, sessionId, startSeq, task, error } = input;
  const noteCode = input.noteCode ?? 'provider_error';
  if (!threadStore) return { kind: 'noop', reason: 'no-threadstore' };
  const kept = input.internal !== true && isRunStopCode(noteCode) ? input.kept : undefined;
  try {
    if (kept !== undefined) {
      // Order matters for the seq layout: the kept rows already on disk stay, the
      // unfinished rest flips, the kept rows not yet written follow as API rows, and
      // the note comes last, so on a reload the API row right before it is the end
      // of the kept prefix (`hydrateApiMessages`).
      const flipped = threadStore.markDisplayOnlyAfterApiRows(sessionId, startSeq, kept.count, kept.before ?? 0);
      let written = 0;
      if (kept.unpersisted.length > 0) {
        appendDelta(threadStore, sessionId, kept.unpersisted, threadStore.getNextSeq(sessionId), {
          message_count: threadStore.getMessageCount(sessionId) + kept.unpersisted.length,
        }, kept.clientKey, kept.keyOn);
        written = kept.unpersisted.length;
        kept.onPersisted?.(written);
      }
      const loopKey = (error as { loopKey?: unknown }).loopKey;
      const loopPrefix = (error as { loopPrefix?: unknown }).loopPrefix;
      const note = buildDisplayNoteContent(
        noteCode,
        noteCode === 'tool_loop_break' && typeof loopKey === 'string' ? loopBreakDetail(loopKey)
          : noteCode === 'continuation_loop' && typeof loopPrefix === 'string' ? continuationLoopDetail(loopPrefix)
          : undefined,
        true,
      );
      const totalCount = threadStore.getMessageCount(sessionId);
      threadStore.appendDisplayNotes(sessionId, [{ role: 'assistant', content: note }], threadStore.getNextSeq(sessionId));
      threadStore.updateThread(sessionId, { message_count: totalCount + 1 });
      return { kind: 'persisted', appended: written + 1, flipped: flipped.marked };
    }
    const footprint = threadStore.markDisplayOnlyFrom(sessionId, startSeq);
    if (input.internal === true) {
      // A failed internal (compaction) run leaves no visible trace: its footprint
      // is neutralized from the model context above, and we append no note — a
      // synthesized user note would leak the internal compaction prompt into the
      // user's thread. The caller keeps the full history and retries next turn.
      return { kind: 'persisted', appended: 0, flipped: footprint.marked };
    }
    const notes: DisplayNoteInput[] = [];
    if (!footprint.hadUserMessage) notes.push({ role: 'user', content: task, ...(input.clientKey !== undefined ? { clientKey: input.clientKey } : {}) });
    // An intentional interruption shows a calm note with no raw provider detail;
    // a genuine failure keeps the sanitized provider-error snippet for debugging;
    // a hard loop break names the stuck call (ToolLoopBreakError.loopKey carries
    // `tool\x00input` — read duck-typed to keep this module free of an agent
    // import) so the user sees WHICH call was repeated, not just that one was.
    const loopKey = (error as { loopKey?: unknown }).loopKey;
    const loopPrefix = (error as { loopPrefix?: unknown }).loopPrefix;
    const loopDetail = typeof loopKey === 'string'
      ? `repeated call: ${loopKey.split('\x00').join(' ')}`
      : typeof loopPrefix === 'string' && loopPrefix.trim().length > 0
        ? `repeated truncated response: ${loopPrefix.slice(0, 140)}…`
        : undefined;
    notes.push({
      role: 'assistant',
      // `input_required` names the question that could not be asked — what the reader
      // needs to answer it some other way. Masked by the agent before it got here.
      content: noteCode === 'input_required' && isInputRequired(error)
        ? buildDisplayNoteContent('input_required', sanitizeNoteDetail(error.question))
        : noteCode === 'provider_error'
        ? buildDisplayNoteContent('provider_error', sanitizeNoteDetail(getErrorMessage(error)))
        : (noteCode === 'tool_loop_break' || noteCode === 'continuation_loop') && loopDetail !== undefined
          ? buildDisplayNoteContent(noteCode, sanitizeNoteDetail(loopDetail))
          : buildDisplayNoteContent(noteCode),
    });
    const totalCount = threadStore.getMessageCount(sessionId);
    threadStore.appendDisplayNotes(sessionId, notes, threadStore.getNextSeq(sessionId));
    threadStore.updateThread(sessionId, { message_count: totalCount + notes.length });
    return { kind: 'persisted', appended: notes.length, flipped: footprint.marked };
  } catch (err) {
    return { kind: 'error', error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/**
 * Persist a visible, display-only marker recording that the conversation was
 * compacted (history summarized to free context). Without it, compaction is
 * invisible on reload/export — the user sees the agent silently "lose" the
 * earlier conversation (lynox marktanalyse transcript, 2026-06-03). The marker
 * is display_only=1 so it renders as a banner but never re-enters API context.
 * Returns whether a marker was appended (tests inspect it; Session ignores it).
 */
export function persistCompactionMarker(
  threadStore: ThreadStore | null,
  sessionId: string,
): boolean {
  if (!threadStore) return false;
  try {
    const totalCount = threadStore.getMessageCount(sessionId);
    threadStore.appendDisplayNotes(
      sessionId,
      [{ role: 'assistant', content: buildDisplayNoteContent('context_compacted') }],
      threadStore.getNextSeq(sessionId),
    );
    threadStore.updateThread(sessionId, { message_count: totalCount + 1 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep a message that never reached the model, and the sentence saying why, in the thread as
 * display-only rows: the content check refused it (`content_refused`), the daily/monthly budget
 * or a run hook blocked the run (`run_blocked`), or nothing of the AI budget was free for it
 * (`hold_exhausted`, the note the live chat shows for that). The run ends before the model is called and before
 * the user's turn is stored, so without these rows a reload shows neither what the person wrote nor
 * why nothing came. display_only keeps both out of the model's context: the next turn does not read
 * the refused request, nor the refusal as something it said.
 *
 * The message is stored as written, as an ordinary turn would be (text, or the blocks of a message
 * with attachments). The sentence goes in the note's `detail`, the words the chat showed when the
 * run ended — for a blocked run the reason without its `Run blocked: ` prefix, as the live note
 * shows it: under the note's fixed text, as its detail line, never as its body. Returns whether the
 * rows were written; a write that fails leaves the thread as it was, and the run still ends with
 * its sentence.
 */
export function persistRefusedTurn(
  threadStore: ThreadStore | null,
  sessionId: string,
  task: string | unknown[],
  sentence: string,
  code: RefusedTurnNoteCode = CONTENT_REFUSED_NOTE,
  budget?: BudgetNoteRef,
  /** The chat client's key of the message (`ChatRunIdempotency`): the refused turn has no run to
   *  carry it, so its user row does, and the client recognises the message by it. */
  clientKey?: string | undefined,
): boolean {
  if (!threadStore) return false;
  try {
    const totalCount = threadStore.getMessageCount(sessionId);
    threadStore.appendDisplayNotes(
      sessionId,
      [
        { role: 'user', content: task, ...(clientKey !== undefined ? { clientKey } : {}) },
        { role: 'assistant', content: withBudget(buildDisplayNoteContent(code, sanitizeNoteDetail(sentence)), budget) },
      ],
      threadStore.getNextSeq(sessionId),
    );
    threadStore.updateThread(sessionId, { message_count: totalCount + 2 });
    return true;
  } catch {
    return false;
  }
}

/** A blocked run's note carries which cap it reached, so the chat can word it (see `BudgetNoteRef`). */
function withBudget(content: ReturnType<typeof buildDisplayNoteContent>, budget: BudgetNoteRef | undefined): ReturnType<typeof buildDisplayNoteContent> {
  if (budget === undefined) return content;
  for (const marker of Object.values(content)) marker.budget = { ...budget };
  return content;
}

/** The note code of a message the content check refused. */
export const CONTENT_REFUSED_NOTE = 'content_refused';

/** A run that ended with a sentence of lynox's own rather than a model reply, by why: the content
 *  check refused the request, or the budget or a run hook blocked it before the model. Sent as
 *  `done.notice`; the chat shows the sentence as a lynox note, not as the AI model's words. */
export type EngineNoticeCode = typeof CONTENT_REFUSED_NOTE | 'run_blocked';

/** The note a kept refused turn carries. Wider than `EngineNoticeCode`: a run refused because
 *  nothing of the AI budget is free is a `run_blocked` notice, but the live chat shows it as a
 *  `hold_exhausted` note, so that is the note a reload shows too. */
export type RefusedTurnNoteCode = EngineNoticeCode | 'hold_exhausted' | 'provider_switch_held';

/** What `Agent.getLastStop()` reports, narrowed to what the note decision needs. */
export interface CapStopLike {
  readonly cause: SendStopCause;
  readonly pendingTools: readonly string[];
  readonly pendingToolCount: number;
}

/**
 * The display note a cap-stopped turn owes the thread, or null.
 *
 * WHY THIS EXISTS. `Agent._finishOnCap` appends its explanation to the value
 * `send()` RETURNS — and nothing persists that. The assistant turns were already
 * written per iteration by the eager checkpoint, so the thread keeps every
 * repetition and loses the sentence explaining them. Measured on a prod export
 * 2026-09-24: twenty identical turns, the marker present in the run record and
 * in ZERO of the 213 message rows. The reporter saw the repetitions and no
 * reason, which was the whole complaint.
 *
 * Only a cap that fired WITH tool calls still pending earns a note. A cap that
 * lands on a finished answer is an ordinary end of turn — `_finishOnCap` itself
 * says so and returns the bare text — and announcing it would train the reader
 * to ignore the banner.
 *
 * An internal (compaction) run is silent for the same reason the failure path
 * is: its footprint is neutralized and a note would surface machinery the user
 * never asked for.
 */
export function capStopNote(
  stop: CapStopLike | null,
  opts: { isInternalRun: boolean },
): { code: string; detail: string | undefined } | null {
  if (opts.isInternalRun || stop === null) return null;
  if (stop.pendingToolCount <= 0) return null;
  const code = stop.cause === 'iteration_cap' ? 'turn_limit'
    : stop.cause === 'budget_cap' ? 'cost_budget'
      : null;
  if (code === null) return null;
  // The tool NAMES come from `safeToolNames` upstream (charset-gated), so the
  // detail carries no model-authored text into the banner. It still goes
  // through `sanitizeNoteDetail`, for the LENGTH — and the honest figure is
  // bounded, not unbounded: `MAX_REPORTED_TOOL_NAMES` is 8 and the charset gate
  // allows 64 chars each, so the worst case is 541 characters. Ordinary builtin
  // names never reach 300; eight MCP-length names (`mcp__…__create_event`) do.
  // `buildDisplayNoteContent` passes `detail` straight through, so the cap lives
  // here or nowhere.
  const detail = stop.pendingTools.length > 0
    ? sanitizeNoteDetail(`still calling: ${stop.pendingTools.join(', ')}`)
    : undefined;
  return { code, detail };
}
