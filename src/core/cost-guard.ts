import type { CostGuardConfig, CostSnapshot } from '../types/index.js';
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import { getPricing } from './pricing.js';
import { isHeldReservation } from './session-budget.js';
import type { PersistentBudgetReservation } from '../types/index.js';

export class CostGuard {
  private readonly maxBudgetUSD: number;
  private readonly warnAtUSD: number;
  private readonly maxIterations: number;
  private pricePerM: { input: number; output: number; cacheWrite: number; cacheRead: number };
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheWriteTokens = 0;
  private cacheReadTokens = 0;
  /** Helper-call spend already priced on ITS model — see recordExternalCost. */
  private externalCostUSD = 0;
  /**
   * Dollars HELD for work that was admitted but has not reported its cost yet — a
   * spawned fan-out between dispatch and settle.
   *
   * ⛔ A separate accumulator from `externalCostUSD`, not a shortcut through it: a hold
   * has to be GIVEN BACK once the actual figure arrives, and booking it as spend would
   * mean subtracting spend later — which `recordExternalCost` deliberately refuses
   * (it ignores negatives, so a malformed figure cannot mint budget). Two accumulators
   * keep "already spent" and "promised" separable, and only the first outlives the run.
   */
  private reservedUSD = 0;
  /**
   * Upper bounds for helper calls that were aborted before their reply (aborted-call.ts).
   *
   * ⛔ Counted against the ceiling, and NOT in `snapshot().estimatedCostUSD`. The snapshot
   * is also what a spawned child's run is debited to the tenant with, and an aborted helper
   * call is never billed to the tenant. A bound in `externalCostUSD` would reach that debit.
   */
  private capOnlyUSD = 0;
  private iterations = 0;
  private warned = false;
  /**
   * A tighter dollar bound for the current run only, set at admission
   * ({@link setRunCeilingUSD}); `Infinity` when the run has none. Cleared by `reset()`, so
   * it never outlives the run it was set for.
   */
  private runCeilingUSD = Infinity;

  /** See `CostGuardConfig.heldAgainstCaps`. */
  private readonly heldAgainstCaps: PersistentBudgetReservation | undefined;

  constructor(config: CostGuardConfig, model: string) {
    this.maxBudgetUSD = config.maxBudgetUSD ?? Infinity;
    this.heldAgainstCaps = config.heldAgainstCaps;
    this.warnAtUSD = config.warnAtUSD ?? this.maxBudgetUSD * 0.8;
    this.maxIterations = config.maxIterations ?? 200;
    this.pricePerM = getPricing(model);
  }

  /**
   * Price from here on at another model's rates: the agent moved to a contained chat's floor model
   * (`Agent._applyContainedFloor`). Only ever upward, so tokens already counted on the cheaper
   * model are priced at the dearer one: the guard errs toward stopping early, never late.
   */
  repriceTo(model: string): void {
    const next = getPricing(model);
    this.pricePerM = {
      input: Math.max(this.pricePerM.input, next.input),
      output: Math.max(this.pricePerM.output, next.output),
      cacheWrite: Math.max(this.pricePerM.cacheWrite, next.cacheWrite),
      cacheRead: Math.max(this.pricePerM.cacheRead, next.cacheRead),
    };
  }

  /** Record a turn's usage. Returns true if budget is exceeded. */
  recordTurn(usage: BetaUsage): boolean {
    this.inputTokens += usage.input_tokens;
    this.cacheWriteTokens += usage.cache_creation_input_tokens ?? 0;
    this.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
    this.outputTokens += usage.output_tokens;
    this.iterations++;
    return this.isExceeded();
  }

  shouldWarn(): boolean {
    if (this.warned) return false;
    const cost = this.capCost();
    if (cost >= this.warnAtUSD) {
      this.warned = true;
      return true;
    }
    return false;
  }

  isExceeded(): boolean {
    const cost = this.capCost();
    const limit = this.limitUSD();
    // Fail closed on a non-finite cost (NaN from a malformed pricing override):
    // `NaN >= cap` is false and would silently disable the dollar ceiling. An
    // explicitly-disabled budget (Infinity) stays the user's opt-out.
    const costExceeded = Number.isFinite(cost)
      ? cost >= limit
      : limit !== Infinity;
    return costExceeded || this.iterations >= this.maxIterations;
  }

  /** True once the iteration cap is consumed. Lets the caller tell "out of turns"
   *  from "out of money" when `recordTurn` reports exceeded — the two need
   *  different words on the way out (a turn cap is raised with `max_turns`, a
   *  budget with `max_budget_usd`), and a stop that names the wrong one sends
   *  the caller to the wrong knob. */
  iterationCapReached(): boolean {
    return this.iterations >= this.maxIterations;
  }

  snapshot(): CostSnapshot {
    const cost = this.estimateCost();
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      estimatedCostUSD: cost,
      ownCostUSD: cost - this.externalCostUSD,
      iterationsUsed: this.iterations,
      budgetPercent: this.limitUSD() === Infinity ? 0 : Math.round((cost / this.limitUSD()) * 100),
    };
  }

  /**
   * Bound THIS run's spend to `usd` on top of the configured budget: the limit in force is
   * the smaller of the two until the next `reset()`. A NaN or negative amount counts as 0,
   * so a malformed bound stops the run instead of lifting the limit; `Infinity` sets none.
   * Several calls keep the smallest.
   */
  setRunCeilingUSD(usd: number): void {
    const bound = Number.isNaN(usd) || usd < 0 ? 0 : usd;
    this.runCeilingUSD = Math.min(this.runCeilingUSD, bound);
  }

  /**
   * Whether everything this run may spend is already held against the daily and monthly caps:
   * by a reservation the cap module issued and still holds, at least as large as the limit in
   * force. Work carved out of this run's budget (sub-agent shares) is then inside that hold.
   * ⚠ Up to one turn over, as any limit here: a turn is recorded before it is compared.
   */
  budgetHeldAgainstCaps(): boolean {
    const hold = this.heldAgainstCaps;
    return hold !== undefined && isHeldReservation(hold) && this.limitUSD() <= hold.reservedUSD;
  }

  /** Whether a run ceiling is set for the current run. */
  hasRunCeiling(): boolean {
    return this.runCeilingUSD !== Infinity;
  }

  /** The dollar limit in force: the configured budget, or the run's ceiling when smaller. */
  private limitUSD(): number {
    return Math.min(this.maxBudgetUSD, this.runCeilingUSD);
  }

  reset(): void {
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheWriteTokens = 0;
    this.cacheReadTokens = 0;
    this.externalCostUSD = 0;
    this.capOnlyUSD = 0;
    // A hold belongs to work that is in flight; a reset means there is none.
    this.reservedUSD = 0;
    this.iterations = 0;
    this.warned = false;
    this.runCeilingUSD = Infinity;
  }

  /**
   * Dollars still free under this run's ceiling, or `null` when it has none.
   *
   * ⛔ THREE STATES, TWO VALUES, and that is the decision this function exists to make.
   * `null` means "no ceiling". An UNKNOWN remainder returns **0** — nothing free — so a
   * caller asking "does this fit?" is refused rather than waved through. A previous
   * attempt at this function returned `Math.max(0, ceiling - spent)` without that
   * guard: `Math.max(0, NaN)` is `NaN`, every comparison against `NaN` is false, and
   * the caller was told yes. The non-finite input is reachable — `recordTurn` sums
   * `usage.*` unguarded and a pricing override can poison the estimate, which is the
   * same input `isExceeded` already fails closed for.
   *
   * Holds are subtracted, so two callers in the same instant cannot both be granted the
   * same room.
   */
  remainingBudgetUSD(): number | null {
    const limit = this.limitUSD();
    if (limit === Infinity) return null;
    // ⛔ BOTH inputs, not one. The first version of this guard checked the spend and not
    // the ceiling — so a non-finite-but-not-`Infinity` ceiling produced `NaN`, every
    // comparison against it was false, and a fan-out was admitted unbounded. The
    // docblock above claimed coverage this line did not have. Not reachable today (every
    // caller clamps or validates), which is exactly why it has to fail closed: the
    // reachability is a property of the callers, and callers change.
    if (!Number.isFinite(limit)) return 0;
    const spent = this.capCost();
    if (!Number.isFinite(spent)) return 0;
    return Math.max(0, limit - spent - this.reservedUSD);
  }

  /**
   * Hold `usd` against the ceiling for work about to start, and say whether it fit.
   *
   * ⛔ RESERVING, not reading, and the difference is the whole reason this exists. A
   * caller that merely READ the remainder could be one of several running in the same
   * instant — the agent dispatches up to ten tool calls in parallel — and each would
   * see the same room and claim it. Its neighbour `checkSessionBudget` has always
   * reserved on the spot for exactly this reason; the budget half of a fan-out did not,
   * and two concurrent batches each claimed the full remainder.
   *
   * Returns `false` holding NOTHING when it does not fit, so a refused caller has
   * nothing to give back. A non-positive or non-finite amount is a no-op that fits —
   * there is nothing to hold, and refusing it would turn a rounding artefact into an
   * error.
   */
  reserveExternalCost(usd: number): boolean {
    if (!Number.isFinite(usd) || usd <= 0) return true;
    const remaining = this.remainingBudgetUSD();
    if (remaining !== null && usd > remaining) return false;
    this.reservedUSD += usd;
    return true;
  }

  /**
   * Give back a hold taken by {@link reserveExternalCost} — once the work reported its
   * ACTUAL cost (booked separately via {@link recordExternalCost}), or when it never ran.
   *
   * Floored at 0, so a double release cannot mint budget. Same floor the worker's own
   * reservation accumulator keeps, and for the same reason: the release paths outnumber
   * the reserve path, so one of them running twice is a question of when, not if.
   */
  releaseExternalCost(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.reservedUSD = Math.max(0, this.reservedUSD - usd);
  }

  /**
   * Charge an already-priced amount against this run's ceiling.
   *
   * For a helper call the run makes on a DIFFERENT model than its own — the
   * follow-up-chip recovery runs on the `fast` tier. `recordTurn` cannot serve:
   * it books raw tokens against `pricePerM`, which is this guard's single model,
   * so an Opus run charging Haiku tokens at Opus rates trips its own ceiling
   * roughly twenty times too early (and inflates the iteration count with a turn
   * the model never took).
   *
   * Fails OPEN on a malformed amount — deliberately, and opposite to
   * `isExceeded`. Storing a NaN makes `estimateCost` non-finite, which
   * `isExceeded` reads as "over budget" and would end EVERY later turn of the
   * run. Dropping one unpriceable helper call understates the ceiling by cents;
   * the alternative kills the run.
   *
   * Contract: this spend counts in `snapshot().estimatedCostUSD`, the ceiling's figure, and
   * NOT in `snapshot().ownCostUSD`, the figure a spawned child is debited and recorded with.
   * Everything booked here was debited already, on managed hosting to the tenant (an in-run
   * helper call, a delegated child), so the child's debit does not repeat it. A delegated child also has a
   * run row of its own; an in-run helper call does not, so spawned children keep both of the
   * agent's own helper fallbacks off, or that spend would be missing from the runs table (pinned
   * in `spawn.test.ts`). A child's TOOLS still make helper calls (a rerank, a docs extraction, a
   * plan): those charge the child's guard here and debit themselves, and are not in the child's
   * run row, as they were not before they reached the guard.
   */
  recordExternalCost(usd: number): boolean {
    if (Number.isFinite(usd) && usd > 0) this.externalCostUSD += usd;
    return this.isExceeded();
  }

  /**
   * Book the upper bound of an aborted helper call against the ceiling only — see
   * {@link capOnlyUSD}. Returns true if the budget is now exceeded.
   */
  recordCapOnlyCost(usd: number): boolean {
    if (Number.isFinite(usd) && usd > 0) this.capOnlyUSD += usd;
    return this.isExceeded();
  }

  /**
   * The aborted-call bounds on their own ({@link capOnlyUSD}). Read-only. Read by `spawn.ts`,
   * which books a settled child's bounds onto the delegating run's ceiling: the child's
   * `snapshot()` leaves them out, and the delegating run's ceiling must still count them.
   */
  capOnlyCostUSD(): number {
    return this.capOnlyUSD;
  }

  /** What the ceiling is measured against: the spend plus the aborted-call bounds. */
  private capCost(): number {
    return this.estimateCost() + this.capOnlyUSD;
  }

  private estimateCost(): number {
    return (this.inputTokens / 1_000_000) * this.pricePerM.input
         + (this.outputTokens / 1_000_000) * this.pricePerM.output
         + (this.cacheWriteTokens / 1_000_000) * this.pricePerM.cacheWrite
         + (this.cacheReadTokens / 1_000_000) * this.pricePerM.cacheRead
         + this.externalCostUSD;
  }
}
