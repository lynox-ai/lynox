/**
 * The one-time door a mandate's hand run goes through (PRD customer-granted-operator-
 * access §3.12 point 6).
 *
 * A schedule a mandate set up or changed waits for the owner's stamp, and both dispatch
 * backstops refuse it until then. The person who set it up may still test it by hand —
 * once, at once, under their own name. That run passes the backstops on a MARKER, never
 * on a principal: anything in-process can attach a principal to a call, and a principal
 * is no evidence that a person pressed a button. A marker is.
 *
 * What makes it one:
 * - Only a request mints one. The minter is handed out exactly ONCE per door, and the HTTP
 *   layer takes it and keeps it in a private field. A second claim throws, so a caller
 *   that comes later cannot mint; one that came first leaves the HTTP door without a
 *   minter, which refuses every hand run — the closed direction.
 * - A marker is an object identity, kept in a private map. A look-alike object is not a
 *   marker; nothing is persisted, so nothing survives the process.
 * - It is bound to one trigger id and consumed by the first dispatch that checks it. A
 *   second run with the same marker is refused.
 * - It covers only a proposal whose last party is the principal it was minted for
 *   (`handRunCovers` in worker-loop.ts).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerRunScope } from './detached-context.js';
import type { RequestPrincipal } from './request-principal.js';

declare const handRunMarkerBrand: unique symbol;

/**
 * The effects whose run can be a test by hand: an agent run or a workflow. A reminder's run is a
 * notification on the owner's devices and a backup's run is a backup on the owner's disk, so
 * their test would be the real result. Not listed means refused: a new effect starts closed. The
 * list holds only before the owner's stamp: the HTTP route refuses an unstamped proposal before
 * it mints a marker, and `handRunCovers` refuses at the dispatch.
 */
export const HAND_TEST_EFFECTS: ReadonlySet<string> = new Set(['run_agent', 'run_workflow']);

/** Opaque. Its only meaning is its identity in the door that minted it. */
export interface HandRunMarker { readonly [handRunMarkerBrand]: true }

/** What the door knows about a marker it issued. */
export interface HandRunGrant {
  readonly triggerId: string;
  readonly principal: RequestPrincipal;
}

export type HandRunMinter = (triggerId: string, principal: RequestPrincipal) => HandRunMarker;

/**
 * A test run leaves the proposal's schedule as it found it: status, next run, retry count,
 * the enabled switch, a watch's baseline. Whether a run IS a test is decided ONCE, at
 * dispatch, and carried by the run in this scope — never re-derived when a result is
 * written. Re-deriving it then, from the row or from where the call came from, gives the
 * wrong answer as soon as the stamp changes while the run is under way: the owner stamping
 * during a test, or a mandate's edit clearing the stamp during an ordinary run.
 *
 * Entering the scope passes no check. It only withholds schedule writes for one trigger,
 * so a caller that enters it gains nothing it could use to run anything.
 */
const handRunScope = new AsyncLocalStorage<string>();
registerRunScope(handRunScope);

export function runAsHandRun<T>(triggerId: string, fn: () => Promise<T>): Promise<T> {
  return handRunScope.run(triggerId, fn);
}

/** Whether the current run is a test run by hand of this trigger, as decided at dispatch, or a
 * start by hand refused before its dispatch (worker-loop.ts, `#refuseBeforeDispatch`): either
 * way the schedule is left as it was. */
export function isHandRunOf(triggerId: string): boolean {
  return handRunScope.getStore() === triggerId;
}

/**
 * A test run by hand, as decided at dispatch: set only around the run of a proposal the door let
 * through (worker-loop.ts, `runAsTestRun` beside `runAsHandRun`). Its own scope, not the hand-run
 * one: that one also wraps a refusal recorded for a start by another person (a mandate's start of
 * a STAMPED plan included), whose notices still reach the owner.
 */
const testRunScope = new AsyncLocalStorage<string>();
registerRunScope(testRunScope);

export function runAsTestRun<T>(triggerId: string, fn: () => Promise<T>): Promise<T> {
  return testRunScope.run(triggerId, fn);
}

/**
 * Whether the code running now belongs to ANY test run by hand. What leaves a test is the
 * starter's only: no push reaches the owner or every device from inside it (worker-loop.ts,
 * `#notify`, and the escalations it skips), and its question is put to the starter alone. The
 * owner never confirmed the text a test runs on, so the owner's lock screen is not where its
 * words may land.
 */
export function inAnyTestRun(): boolean {
  return testRunScope.getStore() !== undefined;
}

/**
 * Whether a run was started through "Run now" (`runTriggerNow`) — by the owner, a mandate, or a
 * script holding an API token — rather than by its schedule's tick. WIDER than {@link isHandRunOf}: that one is only a
 * mandate's test run of a proposal; this one is every start by hand, the owner's included.
 * Read for the record of how a run under a grant was started (`started_via`); it passes and
 * withholds nothing.
 */
const startedByHandScope = new AsyncLocalStorage<string>();
registerRunScope(startedByHandScope);

export function runAsStartedByHand<T>(triggerId: string, fn: () => Promise<T>): Promise<T> {
  return startedByHandScope.run(triggerId, fn);
}

export function isStartedByHand(triggerId: string): boolean {
  return startedByHandScope.getStore() === triggerId;
}

export class HandRunDoor {
  readonly #issued = new Map<object, HandRunGrant>();
  #minterClaimed = false;

  /** The minter, exactly once. A second call throws. */
  claimMinter(): HandRunMinter {
    if (this.#minterClaimed) throw new Error('The hand-run minter has already been claimed.');
    this.#minterClaimed = true;
    return (triggerId, principal) => {
      const marker = Object.freeze({}) as HandRunMarker;
      this.#issued.set(marker, Object.freeze({ triggerId, principal }));
      return marker;
    };
  }

  /** The grant of `marker` when it is live and bound to `triggerId`, without using it up. */
  peek(marker: HandRunMarker | undefined, triggerId: string): HandRunGrant | null {
    if (marker === undefined) return null;
    const grant = this.#issued.get(marker);
    return grant !== undefined && grant.triggerId === triggerId ? grant : null;
  }

  /**
   * Use the marker up. Returns its grant when it was live and bound to `triggerId`, and
   * null otherwise. A marker bound to another trigger is NOT consumed by a mismatch, but
   * it does not pass either.
   */
  consume(marker: HandRunMarker | undefined, triggerId: string): HandRunGrant | null {
    if (marker === undefined) return null;
    const grant = this.#issued.get(marker);
    if (grant === undefined || grant.triggerId !== triggerId) return null;
    this.#issued.delete(marker);
    return grant;
  }

  /** Drop a marker that will not be dispatched (the run was refused for another reason). */
  revoke(marker: HandRunMarker | undefined): void {
    if (marker !== undefined) this.#issued.delete(marker);
  }
}
