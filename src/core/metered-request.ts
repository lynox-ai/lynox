import { randomUUID } from 'node:crypto';

import { currentRunGroup } from './run-group.js';
import { budgetRefusal, checkPersistentBudget, reachedCap, recordSessionCost } from './session-budget.js';
import type { NoticeLanguage } from './notice-language.js';
import type { CostPot, Engine, RunContext } from './engine.js';
import { fireAdmissionHooks, RunAdmissionRefusedError, SINGLE_CALL_WORST_CASE_CENTS } from './run-admission.js';
import type { ModelTier, SessionCounters } from '../types/index.js';

/**
 * Minimal engine surface these helpers need. Lets a non-`Session` caller that
 * does NOT hold the full Engine (e.g. the KG extractor inside KnowledgeLayer)
 * still gate + debit through the same lifecycle. `Engine` satisfies this, so
 * existing callers pass `engine` unchanged.
 */
export type HookHost = Pick<Engine, 'getHooks' | 'getContext'>;

/**
 * Gate + debit a metered request that does NOT flow through `Session.run()`.
 *
 * Voice TTS (`POST /api/speak`) and STT (`POST /api/transcribe`) proxy directly
 * to the provider on a lynox-supplied key (managed / managed_pro / managed_max pool key), but
 * — unlike an interactive chat turn or a saved-workflow run — they never fired
 * the managed-credit lifecycle. The consequences on a managed instance:
 *
 *   - No `onBeforeRun` gate: a credit-EXHAUSTED tenant (or one whose control
 *     plane is stale → fail-closed) could keep driving the pool key, bounded
 *     only by the global request rate limit.
 *   - No `onAfterRun` debit: the spend was written to the local RunHistory but
 *     never reported to the control plane, so it was never deducted from the
 *     customer's `costBalanceCents` balance.
 *
 * These two helpers fire the exact same hooks `Session.run()` and
 * `runGuardedSavedWorkflow()` use, so every metered path converges on one gate
 * + one debit. On a true self-hosted instance (no `LYNOX_BILLING_TIER` env) no
 * hooks are registered: the gate then checks only the instance's daily and
 * monthly spending caps, and the debit is a no-op. The managed hook is also registered on hosted/BYOK (any
 * billing tier set), but there the control plane reports `allowed: true` so the
 * gate passes, and the cost report is rejected as not-applicable so the debit
 * is a CP no-op — BYOK is never credit-gated or billed for voice. Only
 * managed / managed_pro / managed_max actually gate + debit.
 *
 * The managed hook keys billing off `LYNOX_MANAGED_INSTANCE_ID` (the container
 * == the tenant) and ignores the `RunContext` in `onBeforeRun`, so no tenant id
 * has to be threaded through. The `modelTier` is used only as the CP-side cost
 * label (same as the saved-workflow runner, which labels by the configured
 * tier); pass `'fast'` for a lightweight non-reasoning audio call.
 */

/** Result of the pre-run gate: a shared run id + the block reason (if any). */
export interface MeteredGateResult {
  /** Run id shared by the gate and the later cost report. The CP dedups
   *  debits on this id, so the same value MUST be passed to reportMeteredCost. */
  runId: string;
  /** Non-null when the run is blocked; the human-readable reason to surface. */
  blockedReason: string | null;
  /**
   * Which of the instance's own spending caps blocked it; null when none did (a hook
   * may still have). `unknown` when the cap check refused without either cap being
   * over its spend, so the caller does not name one.
   */
  capReached: 'daily' | 'monthly' | 'unknown' | null;
  /**
   * True when a hook refused because the balance cannot cover the call while runs are
   * admitted only within it ({@link RunAdmissionRefusedError}): a refusal that can lift as
   * soon as a running run gives its reservation back.
   */
  refusedWithinBalance: boolean;
  /**
   * The pot the call was admitted on, to pass on to {@link reportMeteredCost}: the pot the
   * caller asked for when a hook funds it, otherwise `null` (the customer's own budget).
   */
  pot: CostPot | null;
}

function buildRunContext(host: HookHost, runId: string, modelTier: ModelTier): RunContext {
  const context = host.getContext();
  return {
    runId,
    contextId: context?.id ?? '',
    modelTier,
    durationMs: 0,
    source: context?.source ?? 'cli',
  };
}

/**
 * The admission for a model call that does not flow through `Session.run()`.
 * Two checks, in the order `Session.run()` makes them:
 *
 *   1. The instance's daily and monthly spending caps (`checkPersistentBudget`),
 *      on every instance, self-hosted included. `host` plays no part in it, so a
 *      caller without a metered host still calls the gate, with `null`.
 *   2. Every registered `onBeforeRun` hook. A hook that throws means "blocked"
 *      (managed budget exhausted, or control plane stale → fail-closed).
 *
 * The caller must not make the call when `blockedReason` is non-null. Returns
 * the run id to thread into the matching `reportMeteredCost()` on the success path.
 *
 * A single call cannot be stopped part-way, so it is admitted on its worst case: the hooks
 * see it as `maxCostCents` (the caller's, or {@link SINGLE_CALL_WORST_CASE_CENTS}), and a hook
 * that admits only within the balance refuses the call unless that much is free. What a hook
 * sets aside for the check is given back at once; nothing is held while the call runs, except
 * on the pot, where the hook gives its hold back when the call reports.
 *
 * `language` is for a caller whose refusal a person or an API client reads next to a hook's
 * sentence, which comes in the instance's language: a reached cap then says it in that language
 * too. Without it the cap's reason stays English, as the server log has it.
 */
export async function fireBeforeRunGate(
  host: HookHost | null,
  modelTier: ModelTier,
  opts: { maxCostCents?: number | undefined; pot?: CostPot | undefined; language?: NoticeLanguage | undefined } = {},
): Promise<MeteredGateResult> {
  const runId = randomUUID();
  // A call lynox pays for is not the customer's spend: it is admitted on the pot alone, and
  // the instance's own daily and monthly caps do not refuse it. (That they do not count it
  // either is the caller's part: the caps add up what is written to the run history.) Only a hook that
  // states it funds the pot makes it one; on any other instance (self-hosted, own key) the
  // call is the customer's own money and goes through the caps like any other.
  const pot = opts.pot !== undefined && host !== null && fundsPot(host, opts.pot) ? opts.pot : null;
  if (pot === null) {
    const cap = checkPersistentBudget();
    if (!cap.allowed) {
      const blockedReason = opts.language !== undefined ? budgetRefusal(cap, opts.language) : cap.reason ?? 'Spending cap reached.';
      return { runId, blockedReason, capReached: reachedCap(cap), refusedWithinBalance: false, pot };
    }
  }
  if (host === null) return { runId, blockedReason: null, capReached: null, refusedWithinBalance: false, pot };
  const runContext: RunContext = {
    ...buildRunContext(host, runId, modelTier),
    maxCostCents: opts.maxCostCents ?? SINGLE_CALL_WORST_CASE_CENTS,
    ...(pot !== null ? { pot } : {}),
  };
  try {
    const admission = await fireAdmissionHooks(host.getHooks(), runId, runContext);
    // A call on the pot keeps what its admission holds until it reports: calls running side by
    // side must not all be admitted on the same remainder. Any other call holds nothing.
    // The rule for hooks: one that admits a call on the pot holds nothing but the pot, and gives
    // that back itself when the call reports. Nothing here releases a pot call's admission.
    if (pot === null) admission.release();
  } catch (err: unknown) {
    return {
      runId,
      blockedReason: err instanceof Error ? err.message : String(err),
      capReached: null,
      refusedWithinBalance: err instanceof RunAdmissionRefusedError,
      pot,
    };
  }
  return { runId, blockedReason: null, capReached: null, refusedWithinBalance: false, pot };
}

/** Whether a registered hook states that lynox pays for calls on `pot`; a hook that throws says no. */
function fundsPot(host: HookHost, pot: CostPot): boolean {
  for (const hook of host.getHooks()) {
    try {
      if (hook.fundsPot?.(pot) === true) return true;
    } catch { /* a hook that cannot say is not a statement */ }
  }
  return false;
}

/**
 * Run every registered `onAfterRun` hook so the spend is queued for the
 * control-plane debit. Skips zero/negative cost (mirrors the managed hook).
 * Hook errors are non-fatal — the managed flush retries on the next run — so a
 * billing hiccup never breaks the audio response to the client.
 * `pot` is the gate's {@link MeteredGateResult.pot}: the report then goes to that pot, never
 * to the customer's balance.
 */
export function reportMeteredCost(host: HookHost, runId: string, costUsd: number, modelTier: ModelTier, pot: CostPot | null = null): void {
  // `> 0` (not `<= 0`) so undefined/NaN — e.g. cost derived from a malformed
  // pricing override — is a clean no-op rather than debiting NaN cents (mirrors
  // debitInRunHelperCost below).
  if (!(costUsd > 0)) return;
  // The group is read here, at the report, and only here: the gate above does not use it.
  const runGroupId = currentRunGroup();
  const runContext: RunContext = {
    ...buildRunContext(host, runId, modelTier),
    ...(runGroupId !== null ? { runGroupId } : {}),
    ...(pot !== null ? { pot } : {}),
  };
  for (const hook of host.getHooks()) {
    if (hook.onAfterRun) {
      try {
        hook.onAfterRun(runId, costUsd, runContext);
      } catch { /* non-fatal — billing flush retries on the next run */ }
    }
  }
}

/**
 * Account for a pool-key spend made by an IN-RUN helper on a SEPARATE
 * `beta.messages.stream` (web-search rerank, plan_task DAG planning, api_setup
 * docs extraction, retrieval HyDE). Those tokens never flow through the agent's
 * stream, so the enclosing run's own token accounting — hence both the local
 * session budget AND the managed CP debit — would otherwise miss them.
 *
 * NO gate here: the enclosing run was already admitted by its `onBeforeRun`.
 * This only makes the marginal spend VISIBLE — to the local `$max_session_cost`
 * cap (`recordSessionCost`) and to the tenant balance (`reportMeteredCost` with
 * a fresh run id; the CP dedups on it). `host` is null on self-host / BYOK, so
 * the CP debit is skipped there while the local cap still tracks the spend.
 */
export function debitInRunHelperCost(
  host: HookHost | null,
  counters: SessionCounters,
  costUsd: number,
  modelTier: ModelTier,
): void {
  // `> 0` (not `<= 0`) so undefined/NaN — a helper whose usage was unavailable —
  // is a clean no-op rather than poisoning the counter with NaN.
  if (!(costUsd > 0)) return;
  recordSessionCost(counters, costUsd);
  if (host) reportMeteredCost(host, randomUUID(), costUsd, modelTier);
}
