/**
 * Resumable run event buffer — the live-gap bridge for chat-run resilience.
 *
 * `eager-persist` owns the DURABLE transcript (thread_messages); this buffer
 * only bridges the LIVE gap between the last persisted checkpoint and "now" so
 * a reconnecting client can replay-then-tail the in-flight activity instead of
 * going blind. It is **pure in-memory** (Decision D3): a process restart drops
 * it, the run is marked `interrupted`, and the client shows a Retry — there is
 * no SQLite event tail.
 *
 * Per-run, the buffer is a seq-numbered ring of `EmittedStreamEvent`s (the
 * rendered event stream — `text`/`tool_call`/`tool_result`/`spawn*`/…), fanned
 * out to N ephemeral subscribers. The `GET /api/runs/:runId/stream?since=<seq>`
 * endpoint replays events newer than `since`, then live-tails new appends.
 *
 * Secret safety (S1, D-S1): `append` is typed to the event union, and
 * `secret_prompt`/`ask_secret` prompts are NOT part of it — they travel a
 * separate value-free handler path and can never enter this buffer. The
 * type system is the guard; a unit test asserts the invariant holds.
 */

import type { EmittedStreamEvent } from '../types/tools.js';
import { principalHasEnded, type RequestPrincipal } from './request-principal.js';

/** One buffered, sequenced event. `seq` is a per-rendered-event counter (NOT
 * the persisted-row counter eager-persist uses — see PRD U9 seq-space note). */
export interface BufferedEvent {
  seq: number;
  event: EmittedStreamEvent;
}

type PipelineStart = Extract<EmittedStreamEvent, { type: 'pipeline_start' }>;
type PipelineProgress = Extract<EmittedStreamEvent, { type: 'pipeline_progress' }>;

/** A workflow run as its events have left it: its start, and the last event of each step. */
interface PipelineState {
  readonly start: PipelineStart;
  readonly startedAt: number;
  readonly steps: Map<string, { event: PipelineProgress; startedAt: number }>;
}

type EventSubscriber = (e: BufferedEvent) => void;
type EndSubscriber = () => void;

/** Who holds a live tail, and how to close it from the server (PRD
 *  customer-granted-operator-access §3.13 B8). */
export interface TailHolder {
  readonly principal: RequestPrincipal;
  /** Ends the tail's response. The subscription itself is dropped by the buffer. */
  readonly close: () => void;
}

/** Default ring capacity per run. A long multi-step run rarely renders more
 * than a few hundred events between eager-persist checkpoints; 1000 leaves
 * generous headroom while bounding memory (R3). Oldest entries drop first —
 * the durable transcript still covers anything that falls off the tail. */
export const DEFAULT_RUN_BUFFER_CAP = 1000;

/** How many workflow runs of one chat run keep their state for a re-attach. The oldest goes first. */
export const PIPELINE_STATE_CAP = 20;

export class RunBuffer {
  private _seq = 0;
  private readonly ring: BufferedEvent[] = [];
  private readonly cap: number;
  private readonly eventSubs = new Set<EventSubscriber>();
  private readonly endSubs = new Set<EndSubscriber>();
  private readonly pipelines = new Map<string, PipelineState>();
  private readonly holders = new Map<EventSubscriber, { holder: TailHolder; onEnd: EndSubscriber | undefined }>();
  private _ended = false;

  constructor(cap: number = DEFAULT_RUN_BUFFER_CAP) {
    this.cap = Math.max(1, cap);
  }

  /** Append an event, assign the next seq, fan out to live subscribers.
   * Returns the assigned seq (for `id:` lines + lastPersistedSeq checkpoints).
   * No-op-safe after `end()` — a late onStream event past completion is dropped
   * rather than resurrecting a closed buffer. */
  // Narrow in, narrow out: only core's own producers feed this, and a replay
  // that handed back the wide union was where a re-attaching client lost the
  // one field that says whether its turn is over.
  append(event: EmittedStreamEvent): number {
    if (this._ended) return this._seq;
    const seq = ++this._seq;
    const entry: BufferedEvent = { seq, event };
    this.ring.push(entry);
    if (this.ring.length > this.cap) this.ring.shift(); // drop oldest (R3)
    this._trackPipeline(event);
    for (const sub of this.eventSubs) {
      // One slow/throwing subscriber must never break the fan-out to others
      // or the run itself.
      try { sub(entry); } catch { /* subscriber-local failure, ignore */ }
    }
    return seq;
  }

  /** High-water seq — the executor records this at each eager-persist
   * checkpoint as `RunRecord.lastPersistedSeq` so replay can compare like
   * units (D-U1). */
  currentSeq(): number {
    return this._seq;
  }

  /** The oldest seq still retained (0 if empty). A subscriber whose `since`
   * is below this fell off the ring tail — the client rebuilds its base from
   * the persisted transcript, so this is a soft signal, not an error. */
  oldestSeq(): number {
    return this.ring[0]?.seq ?? 0;
  }

  /** Buffered events strictly newer than `since`. `since=0` replays the whole
   * retained ring; `since>=currentSeq` replays nothing (caller then live-tails). */
  replaySince(since: number): BufferedEvent[] {
    if (since <= 0) return [...this.ring];
    return this.ring.filter((e) => e.seq > since);
  }

  private _trackPipeline(event: EmittedStreamEvent): void {
    if (event.type === 'pipeline_start') {
      this.pipelines.delete(event.pipelineId);
      this.pipelines.set(event.pipelineId, { start: event, startedAt: Date.now(), steps: new Map() });
      if (this.pipelines.size > PIPELINE_STATE_CAP) {
        const oldest = this.pipelines.keys().next().value;
        if (oldest !== undefined) this.pipelines.delete(oldest);
      }
    } else if (event.type === 'pipeline_progress' && event.pipelineId !== undefined) {
      const steps = this.pipelines.get(event.pipelineId)?.steps;
      // A step's heartbeats repeat `started`: its time runs from the first one.
      steps?.set(event.stepId, { event, startedAt: steps.get(event.stepId)?.startedAt ?? Date.now() });
    }
  }

  /**
   * What a re-attaching client is sent before it follows the live tail: the state of every workflow
   * run, then the other events newer than `since`.
   *
   * The workflow events are no text of the transcript, so a client that took over the transcript
   * at `since` has nothing of a workflow that started before it. Their state stands in for all of
   * them, also for those newer than `since`: replayed as well, a step's old events would set back
   * what its last one says.
   */
  attachSince(since: number): { readonly pipelines: EmittedStreamEvent[]; readonly events: BufferedEvent[] } {
    const now = Date.now();
    const seconds = (from: number): number => Math.max(0, Math.round((now - from) / 1000));
    const pipelines: EmittedStreamEvent[] = [];
    for (const { start, startedAt, steps } of this.pipelines.values()) {
      pipelines.push({ ...start, elapsed: seconds(startedAt) });
      for (const step of steps.values()) {
        pipelines.push(step.event.status === 'started' ? { ...step.event, elapsed: seconds(step.startedAt) } : step.event);
      }
    }
    const tracked = (e: EmittedStreamEvent): boolean =>
      (e.type === 'pipeline_start' || e.type === 'pipeline_progress') && e.pipelineId !== undefined;
    return { pipelines, events: this.replaySince(since).filter((e) => !tracked(e.event)) };
  }

  /** Subscribe to future appends (and, optionally, run completion). Returns an
   * unsubscribe fn. The endpoint replays first, THEN subscribes, holding a
   * lock-free gap only as wide as one synchronous append (acceptable: the
   * replay+subscribe pair runs to completion before the next event loop tick). */
  subscribe(onEvent: EventSubscriber, onEnd?: EndSubscriber, holder?: TailHolder): () => void {
    if (this._ended) {
      // Already done — fire onEnd on the next tick so the caller can close.
      if (onEnd) queueMicrotask(onEnd);
      return () => {};
    }
    this.eventSubs.add(onEvent);
    if (onEnd) this.endSubs.add(onEnd);
    if (holder) this.holders.set(onEvent, { holder, onEnd });
    return () => {
      this.eventSubs.delete(onEvent);
      if (onEnd) this.endSubs.delete(onEnd);
      this.holders.delete(onEvent);
    };
  }

  /**
   * Close every tail whose holder's grant has ended (`principalHasEnded`): the subscription is
   * dropped and the holder's response closed. The run itself goes on; an owner's run that a
   * mandate was following is still the owner's. Returns how many tails were closed.
   */
  closeEndedTails(isLive: (mandateId: string) => boolean): number {
    let closed = 0;
    for (const [onEvent, { holder, onEnd }] of [...this.holders]) {
      if (!principalHasEnded(holder.principal, isLive)) continue;
      this.eventSubs.delete(onEvent);
      if (onEnd) this.endSubs.delete(onEnd);
      this.holders.delete(onEvent);
      try { holder.close(); } catch { /* subscriber-local failure, ignore */ }
      closed++;
    }
    return closed;
  }

  /** Mark the run complete: notify end-subscribers (so live tails close) and
   * stop accepting appends. The ring is retained until the manager removes the
   * buffer, so a subscriber that races completion still replays the tail. */
  end(): void {
    if (this._ended) return;
    this._ended = true;
    for (const sub of this.endSubs) {
      try { sub(); } catch { /* subscriber-local failure, ignore */ }
    }
    this.eventSubs.clear();
    this.endSubs.clear();
    this.holders.clear();
  }

  get ended(): boolean {
    return this._ended;
  }

  get subscriberCount(): number {
    return this.eventSubs.size;
  }
}

/**
 * Engine-owned registry of live run buffers, keyed by runId. Created alongside
 * the run, removed on terminal completion (the durable transcript persists
 * regardless). Lives on the Engine (not the request) so a headless run's
 * buffer outlives the SSE connection that started it.
 */
export class RunBufferManager {
  private readonly buffers = new Map<string, RunBuffer>();

  create(runId: string, cap?: number): RunBuffer {
    const buf = new RunBuffer(cap);
    this.buffers.set(runId, buf);
    return buf;
  }

  get(runId: string): RunBuffer | undefined {
    return this.buffers.get(runId);
  }

  /** Terminate + drop a run's buffer. Idempotent. */
  remove(runId: string): void {
    const buf = this.buffers.get(runId);
    if (!buf) return;
    buf.end();
    this.buffers.delete(runId);
  }

  get size(): number {
    return this.buffers.size;
  }

  /** {@link RunBuffer.closeEndedTails} over every live run. Returns how many tails were closed. */
  closeEndedTails(isLive: (mandateId: string) => boolean): number {
    let closed = 0;
    for (const buf of this.buffers.values()) closed += buf.closeEndedTails(isLive);
    return closed;
  }
}
