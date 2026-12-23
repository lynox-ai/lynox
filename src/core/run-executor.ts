/**
 * Run executor — the dispatch + concurrency owner for chat runs (Tier 2).
 *
 * A chat run survives client disconnect (it finishes headless — PR-C) and its
 * activity is replayable (the run buffer — PR-D). This executor adds the two
 * remaining run-lifecycle concerns that must be **global to the engine**, not
 * bound to a request:
 *
 *   1. **Concurrency cap (D-S2, AC6):** at most `maxConcurrent` runs execute at
 *      once; the next dispatch is refused (the HTTP layer returns a typed
 *      "queue full" so the client can surface it). Bounds LLM-cost blast from
 *      many parallel headless runs and the buffer-memory growth (R3).
 *      A run that waits on its own question and has called no model for
 *      {@link RUN_IDLE_GRACE_MS} does not count against `maxConcurrent` (it holds
 *      its slot for up to a day otherwise). Every run still counts against the
 *      bound on held runs, `maxHeld` (`maxConcurrent` × (1 +
 *      {@link MAX_PARKED_RUNS_PER_SLOT})), so the bound on cost and memory grows
 *      by that factor: a run freed this way that starts calling the model again
 *      keeps running, above `maxConcurrent`. `maxHeld` is checked where the HTTP
 *      layer checks the cap, before a request's awaits, so it is bounded, not
 *      exact: requests in that window together can each start (http-api.ts says
 *      which window).
 *   2. **Abort registry (AC10):** a live run can be aborted by runId from any
 *      connection (`DELETE /api/runs/:runId`) or the stop button — the abort fn
 *      is the same `session.abort()` path the request used to own.
 *
 * Execution itself still runs in the HTTP handler (headless after disconnect,
 * per PR-C); the executor is the engine-owned accounting + cap + abort seam.
 * The lifecycle clock (30-min cap, heartbeat, orphan watchdog) stays anchored
 * where PR-C placed it — already correct for a headless run.
 */

import { principalHasEnded, principalTag, type RequestPrincipal } from './request-principal.js';
import type { PromptClosedReason } from './prompt-store.js';

/** Default max concurrent chat runs per engine (D-S2). Configurable via
 * `config.maxConcurrentRuns`. Five covers realistic multi-tab / parallel-thread
 * use while bounding cost + memory. */
export const DEFAULT_MAX_CONCURRENT_RUNS = 5;

/**
 * How long a run that waits on its own question must have called no model before its slot
 * counts as free. It covers the time a tool runs between two model calls of a child that is
 * still working; a tool that runs longer lets the run look free, and the bound on held runs is
 * what then holds. Estimated, not measured.
 */
export const RUN_IDLE_GRACE_MS = 60_000;

/**
 * How many runs may be held beyond `maxConcurrent`, as a multiple of it, while they wait on a
 * question and count as free. Estimated, not measured.
 */
export const MAX_PARKED_RUNS_PER_SLOT = 1;

/** What a run tells the cap about itself; both read anew on every check. */
export interface RunState {
  /** The run waits on a question it asked. */
  parked: () => boolean;
  /** The run waits on its question and has called no model for {@link RUN_IDLE_GRACE_MS}. */
  idle: () => boolean;
}

interface ActiveRun {
  runId: string;
  threadId: string;
  /** Ends the run; `reason` is what a question it left open tells an answer that comes too late. */
  abort: (reason: PromptClosedReason) => void;
  /** Who started the run: the request's principal, not the thread's creator. */
  starter: RequestPrincipal;
  /** Absent: the run always counts against the cap, as every run did before. */
  state: RunState | undefined;
}

export class RunExecutor {
  private readonly active = new Map<string, ActiveRun>();
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number = DEFAULT_MAX_CONCURRENT_RUNS) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  }

  get capacity(): number {
    return this.maxConcurrent;
  }

  get activeCount(): number {
    return this.active.size;
  }

  /** The bound on held runs, free ones included (bounded, not exact: see the class comment). */
  get maxHeld(): number {
    return this.maxConcurrent * (1 + MAX_PARKED_RUNS_PER_SLOT);
  }

  /** True when a fresh dispatch would exceed the cap — the HTTP layer checks
   * this BEFORE writing SSE headers and returns 429 "run queue full".
   * Full when the runs that count (every run that is not idle) reach
   * `maxConcurrent`, or when every held run together reaches `maxHeld`. */
  atCapacity(): boolean {
    if (this.active.size >= this.maxHeld) return true;
    let counting = 0;
    for (const run of this.active.values()) if (run.state?.idle() !== true) counting++;
    return counting >= this.maxConcurrent;
  }

  /** How many held runs of this starter wait on a question: what a refused dispatch may name. */
  parkedOf(starter: RequestPrincipal): number {
    const tag = principalTag(starter);
    let n = 0;
    for (const run of this.active.values()) if (run.state?.parked() === true && principalTag(run.starter) === tag) n++;
    return n;
  }

  /** Register a now-executing run with its abort handle. Idempotent per runId
   * (a re-acquire replaces the handle — e.g. a takeover rewiring abort). The
   * caller MUST have checked `atCapacity()` first; acquire itself does not gate
   * (so an in-flight run being re-registered never trips the cap). */
  acquire(runId: string, threadId: string, abort: (reason: PromptClosedReason) => void, starter: RequestPrincipal, state?: RunState): void {
    this.active.set(runId, { runId, threadId, abort, starter, state });
  }

  /** Drop a run from the active set (terminal completion). Idempotent. */
  release(runId: string): void {
    this.active.delete(runId);
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  /** Abort a live run by id. Returns false if no such run is active (the
   * caller maps that to 404 — no existence oracle beyond "is it live"). */
  abort(runId: string): boolean {
    const run = this.active.get(runId);
    if (!run) return false;
    try { run.abort('run_stopped'); } catch { /* abort is best-effort; the run unwinds itself */ }
    return true;
  }

  /**
   * Abort every live run whose starter's grant has ended (PRD customer-granted-operator-access
   * §3.13 B8; `principalHasEnded`). Keyed on who started the run, never on the thread: the
   * owner's run in a thread a mandate created stays. Returns how many were aborted.
   */
  abortEnded(isLive: (mandateId: string) => boolean): number {
    let aborted = 0;
    for (const run of [...this.active.values()]) {
      if (!principalHasEnded(run.starter, isLive)) continue;
      try { run.abort('mandate_ended'); } catch { /* abort is best-effort; the run unwinds itself */ }
      aborted++;
    }
    return aborted;
  }

  /**
   * Abort every live run in one of `threadIds`, through each run's own abort handle (a takeover's
   * included, which reaches its spawned children and steps). Answers the runIds aborted, so the
   * caller can wait until none of them {@link isActive}.
   */
  abortThreads(threadIds: readonly string[], reason: PromptClosedReason): string[] {
    const threads = new Set(threadIds);
    const aborted: string[] = [];
    for (const run of [...this.active.values()]) {
      if (!threads.has(run.threadId)) continue;
      try { run.abort(reason); } catch { /* abort is best-effort; the run unwinds itself */ }
      aborted.push(run.runId);
    }
    return aborted;
  }

  /** The runIds live in one of `threadIds`, without touching them. */
  activeIn(threadIds: readonly string[]): string[] {
    const threads = new Set(threadIds);
    return [...this.active.values()].filter((run) => threads.has(run.threadId)).map((run) => run.runId);
  }

  /** runIds currently executing (for diagnostics / tests). */
  activeRunIds(): string[] {
    return [...this.active.keys()];
  }
}
