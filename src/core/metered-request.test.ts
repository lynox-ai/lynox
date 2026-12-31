import { afterEach, describe, it, expect, vi } from 'vitest';

import type { Engine, LynoxHooks } from './engine.js';
import type { SessionCounters } from '../types/index.js';
import { fireBeforeRunGate, reportMeteredCost, debitInRunHelperCost } from './metered-request.js';
import { openRunGroup } from './run-group.js';
import { RunAdmissionRefusedError, SINGLE_CALL_WORST_CASE_CENTS } from './run-admission.js';
import { budgetRefusal, checkPersistentBudget, configurePersistentBudget, resetPersistentBudget } from './session-budget.js';

function makeCounters(): SessionCounters {
  return {
    httpRequests: 0,
    writeBytes: 0,
    costUSD: 0,
  };
}

/** Minimal Engine stub exposing only what the metered helpers read. */
function makeEngine(hooks: LynoxHooks[]): Engine {
  return {
    getHooks: () => hooks,
    getContext: () => null,
  } as unknown as Engine;
}

describe('fireBeforeRunGate — pre-run credit gate', () => {
  it('returns blockedReason=null with a run id when no hooks are registered (self-host)', async () => {
    const result = await fireBeforeRunGate(makeEngine([]), 'fast');
    expect(result.blockedReason).toBeNull();
    expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('passes the gate when onBeforeRun does not throw', async () => {
    const onBeforeRun = vi.fn();
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    expect(result.blockedReason).toBeNull();
    expect(onBeforeRun).toHaveBeenCalledOnce();
    // The run id passed to the hook is the same one returned to the caller, so
    // the later debit can be deduped against it on the control plane.
    const [runIdArg, ctxArg] = onBeforeRun.mock.calls[0]!;
    expect(runIdArg).toBe(result.runId);
    expect((ctxArg as { modelTier: string }).modelTier).toBe('fast');
  });

  it('blocks (returns the reason) when an onBeforeRun hook throws — credit exhausted', async () => {
    const onBeforeRun = vi.fn().mockRejectedValue(new Error('AI budget for this period reached.'));
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    expect(result.blockedReason).toBe('AI budget for this period reached.');
    expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('blocks on a stale-control-plane throw (fail-closed)', async () => {
    const onBeforeRun = vi.fn(() => { throw new Error('Managed control plane temporarily unreachable'); });
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    expect(result.blockedReason).toContain('control plane temporarily unreachable');
  });

  it('coerces a non-Error throw to a string reason', async () => {
    const onBeforeRun = vi.fn().mockRejectedValue('plain string boom');
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    expect(result.blockedReason).toBe('plain string boom');
  });
});

describe('fireBeforeRunGate — a single call under a balance-bounded admission', () => {
  it('states the call\'s worst case to the hooks: the caller\'s, or the conservative default', async () => {
    // Kills: a gate that leaves `maxCostCents` unset (the hook would reserve the whole balance).
    const onBeforeRun = vi.fn();
    await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast', { maxCostCents: 3 });
    expect((onBeforeRun.mock.calls[0]![1] as { maxCostCents?: number }).maxCostCents).toBe(SINGLE_CALL_WORST_CASE_CENTS);
    expect((onBeforeRun.mock.calls[1]![1] as { maxCostCents?: number }).maxCostCents).toBe(3);
  });

  it('gives back what a hook set aside right after the check', async () => {
    // Kills: a gate that ignores the admission (the reservation would block every later run).
    const release = vi.fn();
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun: () => ({ maxCostCents: 10, release }) }]), 'fast');
    expect(result.blockedReason).toBeNull();
    expect(release).toHaveBeenCalledOnce();
  });

  it('a later hook refusing gives back what an earlier one set aside', async () => {
    // Kills: a refusal path that returns without releasing the hooks before it.
    const release = vi.fn();
    const result = await fireBeforeRunGate(makeEngine([
      { onBeforeRun: () => ({ maxCostCents: 10, release }) },
      { onBeforeRun: () => { throw new Error('refused'); } },
    ]), 'fast');
    expect(result.blockedReason).toBe('refused');
    expect(release).toHaveBeenCalledOnce();
  });

  it('says whether a refusal was one within the balance', async () => {
    // Kills: a flag set on every refusal (a credit-exhausted title would then be retried).
    const held = await fireBeforeRunGate(makeEngine([{ onBeforeRun: () => { throw new RunAdmissionRefusedError('held'); } }]), 'fast');
    const plain = await fireBeforeRunGate(makeEngine([{ onBeforeRun: () => { throw new Error('exhausted'); } }]), 'fast');
    expect(held.refusedWithinBalance).toBe(true);
    expect(plain.refusedWithinBalance).toBe(false);
  });
});

describe('fireBeforeRunGate — the instance\'s spending caps', () => {
  const today = new Date().toISOString().slice(0, 10);
  const spentToday = (usd: number) => ({ getCostByDay: () => [{ day: today, cost_usd: usd, run_count: 1 }] });

  afterEach(() => { resetPersistentBudget(); });

  it('blocks at a reached daily cap before any hook runs, and says it was the cap', async () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 5, monthlyCapUSD: 500 });
    const onBeforeRun = vi.fn();
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    expect(result.blockedReason).toBe('Daily budget of $5.00 reached, today $5.00.');
    expect(result.capReached).toBe('daily');
    expect(onBeforeRun).not.toHaveBeenCalled();
  });

  it('blocks at a reached monthly cap', async () => {
    configurePersistentBudget({ costProvider: spentToday(20), dailyCapUSD: 100, monthlyCapUSD: 20 });
    const result = await fireBeforeRunGate(makeEngine([]), 'fast');
    expect(result.blockedReason).toBe('Monthly budget of $20.00 reached, this month $20.00.');
    expect(result.capReached).toBe('monthly');
  });

  it('checks the caps without a host (self-host, BYOK), and passes under them', async () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 5, monthlyCapUSD: 500 });
    const blocked = await fireBeforeRunGate(null, 'fast');
    expect(blocked.blockedReason).toBe('Daily budget of $5.00 reached, today $5.00.');
    expect(blocked.capReached).toBe('daily');

    configurePersistentBudget({ costProvider: spentToday(4.99), dailyCapUSD: 5, monthlyCapUSD: 500 });
    const passed = await fireBeforeRunGate(null, 'fast');
    expect(passed.blockedReason).toBeNull();
    expect(passed.capReached).toBeNull();
  });

  it('says a reached cap in the language the caller names, and changes nothing else', async () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 5, monthlyCapUSD: 500 });
    const check = checkPersistentBudget();
    const de = await fireBeforeRunGate(null, 'fast', { language: 'de' });
    expect(de.blockedReason).toBe('Tagesbudget von $5.00 erreicht, heute $5.00.');
    expect(de.blockedReason).toBe(budgetRefusal(check, 'de'));
    expect(de.capReached).toBe('daily');
    expect(de.refusedWithinBalance).toBe(false);
    const en = await fireBeforeRunGate(null, 'fast', { language: 'en' });
    expect(en.blockedReason).toBe('Daily budget of $5.00 reached, today $5.00.');
    expect(en.blockedReason).toBe(budgetRefusal(check, 'en'));
    // The check's own reason, which the server log keeps, stays English.
    expect(check.reason).toBe('Daily budget of $5.00 reached, today $5.00.');
  });

  it('says a cap it cannot check in the caller\'s language, with nothing from the log but the fixed sentence', async () => {
    // A cap set and no recorded spend to hold it against: the history did not open.
    configurePersistentBudget({ dailyCapUSD: 5 });
    const check = checkPersistentBudget();
    expect(check.cap).toBe('unknown');
    const de = await fireBeforeRunGate(null, 'fast', { language: 'de' });
    expect(de.blockedReason).toBe(budgetRefusal(check, 'de'));
    expect(de.blockedReason).toContain('Die Verlaufsdatenbank (history.db) hat sich beim Start nicht geöffnet');
    expect(de.capReached).toBe('unknown');
    const en = await fireBeforeRunGate(null, 'fast', { language: 'en' });
    expect(en.blockedReason).toBe(check.reason);
  });

  it('under the caps the hooks still decide, and a hook block is not the cap', async () => {
    configurePersistentBudget({ costProvider: spentToday(1), dailyCapUSD: 5, monthlyCapUSD: 500 });
    const onBeforeRun = vi.fn().mockRejectedValue(new Error('AI budget for this period reached.'));
    const result = await fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast');
    expect(onBeforeRun).toHaveBeenCalledOnce();
    expect(result.blockedReason).toBe('AI budget for this period reached.');
    expect(result.capReached).toBeNull();
  });
});

describe('fireBeforeRunGate — a call lynox pays for from the setup pot', () => {
  const today = new Date().toISOString().slice(0, 10);
  const spentToday = (usd: number) => ({ getCostByDay: () => [{ day: today, cost_usd: usd, run_count: 1 }] });
  const funding = (funds: boolean): Pick<LynoxHooks, 'fundsPot'> => ({ fundsPot: (pot) => funds && pot === 'setup' });

  afterEach(() => { resetPersistentBudget(); });

  it('at a local cap of 0 a call on the pot is admitted, and a call on the customer\'s budget is still refused', async () => {
    // Both directions of the rule: the caps are the customer's, and lynox's money does not face them.
    // Kills: a pot call that checks the caps, and a gate that skips them for every call.
    configurePersistentBudget({ costProvider: spentToday(0), dailyCapUSD: 0, monthlyCapUSD: 0 });
    const onBeforeRun = vi.fn();
    const engine = makeEngine([{ ...funding(true), onBeforeRun }]);
    const own = await fireBeforeRunGate(engine, 'fast', { maxCostCents: 5 });
    expect(own.blockedReason).toBe('Daily budget of $0.00 reached, today $0.00.');
    expect(own.pot).toBeNull();
    const onPot = await fireBeforeRunGate(engine, 'fast', { maxCostCents: 5, pot: 'setup' });
    expect(onPot.blockedReason).toBeNull();
    expect(onPot.capReached).toBeNull();
    expect(onPot.pot).toBe('setup');
    // The hooks still decide on the pot, told which pot and the call's worst case.
    expect(onBeforeRun).toHaveBeenCalledOnce();
    expect(onBeforeRun.mock.calls[0]![1]).toMatchObject({ pot: 'setup', maxCostCents: 5 });
  });

  it('on an instance no hook funds, a call asking for the pot is the customer\'s and faces the caps', async () => {
    // Own key or self-hosted: the money is the customer's, so the caps hold. Kills: trusting the caller's ask.
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 5, monthlyCapUSD: 500 });
    for (const engine of [makeEngine([funding(false)]), makeEngine([]), null]) {
      const result = await fireBeforeRunGate(engine, 'fast', { pot: 'setup' });
      expect(result.blockedReason).toBe('Daily budget of $5.00 reached, today $5.00.');
      expect(result.pot).toBeNull();
    }
    resetPersistentBudget();
    const onBeforeRun = vi.fn();
    const passed = await fireBeforeRunGate(makeEngine([{ ...funding(false), onBeforeRun }]), 'fast', { pot: 'setup' });
    expect(passed.pot).toBeNull();
    expect(onBeforeRun.mock.calls[0]![1]).not.toHaveProperty('pot');
  });

  it('a hook that throws when asked about the pot does not fund it', async () => {
    configurePersistentBudget({ costProvider: spentToday(5), dailyCapUSD: 5, monthlyCapUSD: 500 });
    const engine = makeEngine([{ fundsPot: () => { throw new Error('boom'); } }]);
    const result = await fireBeforeRunGate(engine, 'fast', { pot: 'setup' });
    expect(result.pot).toBeNull();
    expect(result.capReached).toBe('daily');
  });

  it('a pot call keeps what its admission holds; any other call gives it back at once', async () => {
    // Kills: a gate that releases the pot hold at admission (calls side by side would all be
    // admitted on the same remainder), and one that keeps a balance call's hold.
    const release = vi.fn();
    const engine = makeEngine([{ ...funding(true), onBeforeRun: () => ({ release }) }]);
    await fireBeforeRunGate(engine, 'fast', { maxCostCents: 5, pot: 'setup' });
    expect(release).not.toHaveBeenCalled();
    await fireBeforeRunGate(engine, 'fast', { maxCostCents: 5 });
    expect(release).toHaveBeenCalledOnce();
  });

  it('a later hook refusing a pot call gives back what the pot admission held', async () => {
    // Kills: a pot hold kept for a call that never runs.
    const release = vi.fn();
    const engine = makeEngine([
      { ...funding(true), onBeforeRun: () => ({ release }) },
      { onBeforeRun: () => { throw new Error('later refusal'); } },
    ]);
    const result = await fireBeforeRunGate(engine, 'fast', { maxCostCents: 5, pot: 'setup' });
    expect(result.blockedReason).toBe('later refusal');
    expect(release).toHaveBeenCalledOnce();
  });

  it('a hook refusing the pot call blocks it, and the result still names the pot', async () => {
    const engine = makeEngine([{ ...funding(true), onBeforeRun: () => { throw new Error('pot spent'); } }]);
    const result = await fireBeforeRunGate(engine, 'fast', { maxCostCents: 5, pot: 'setup' });
    expect(result.blockedReason).toBe('pot spent');
    expect(result.pot).toBe('setup');
  });
});

describe('reportMeteredCost — post-run debit', () => {
  it('fires onAfterRun with the run id, cost, and tier label on a billable run', () => {
    const onAfterRun = vi.fn();
    reportMeteredCost(makeEngine([{ onAfterRun }]), 'run-42', 0.1234, 'fast');
    expect(onAfterRun).toHaveBeenCalledOnce();
    const [runIdArg, costArg, ctxArg] = onAfterRun.mock.calls[0]!;
    expect(runIdArg).toBe('run-42');
    expect(costArg).toBe(0.1234);
    expect((ctxArg as { modelTier: string }).modelTier).toBe('fast');
  });

  it('skips the debit for a zero-cost run (no hook call)', () => {
    const onAfterRun = vi.fn();
    reportMeteredCost(makeEngine([{ onAfterRun }]), 'run-0', 0, 'fast');
    expect(onAfterRun).not.toHaveBeenCalled();
  });

  it('skips the debit for a negative cost', () => {
    const onAfterRun = vi.fn();
    reportMeteredCost(makeEngine([{ onAfterRun }]), 'run-neg', -1, 'fast');
    expect(onAfterRun).not.toHaveBeenCalled();
  });

  it('is a no-op on self-host (no hooks registered)', () => {
    // No throw, nothing to assert beyond "does not blow up".
    expect(() => reportMeteredCost(makeEngine([]), 'run-x', 5, 'fast')).not.toThrow();
  });

  it('swallows a throwing onAfterRun so a billing hiccup never breaks the response', () => {
    const onAfterRun = vi.fn(() => { throw new Error('flush failed'); });
    const onAfterRun2 = vi.fn();
    // A throwing hook must NOT prevent the remaining hooks from firing, and must
    // not propagate to the caller.
    expect(() => reportMeteredCost(makeEngine([{ onAfterRun }, { onAfterRun: onAfterRun2 }]), 'run-9', 1, 'fast')).not.toThrow();
    expect(onAfterRun2).toHaveBeenCalledOnce();
  });

  it('carries the run group of the code that reports, and none outside a run', () => {
    const onAfterRun = vi.fn();
    const engine = makeEngine([{ onAfterRun }]);
    openRunGroup('group-a', () => reportMeteredCost(engine, 'helper-1', 0.5, 'fast'));
    reportMeteredCost(engine, 'outside-1', 0.5, 'fast');
    expect((onAfterRun.mock.calls[0]![2] as { runGroupId?: string }).runGroupId).toBe('group-a');
    expect(onAfterRun.mock.calls[1]![2]).not.toHaveProperty('runGroupId');
  });

  it('the gate does not carry the group: the cap per group is not an admission rule', async () => {
    const onBeforeRun = vi.fn();
    await openRunGroup('group-a', () => fireBeforeRunGate(makeEngine([{ onBeforeRun }]), 'fast'));
    expect(onBeforeRun.mock.calls[0]![1]).not.toHaveProperty('runGroupId');
  });
});

describe('reportMeteredCost — a call on the setup pot', () => {
  it('hands the pot on to the hooks, and a call without one reports as before', () => {
    // Kills: dropping the pot between the gate and the report (the call would be booked on the balance).
    const onAfterRun = vi.fn();
    const engine = makeEngine([{ onAfterRun }]);
    reportMeteredCost(engine, 'run-p', 0.07, 'fast', 'setup');
    reportMeteredCost(engine, 'run-b', 0.03, 'fast');
    reportMeteredCost(engine, 'run-n', 0.03, 'fast', null);
    expect(onAfterRun.mock.calls[0]![2]).toMatchObject({ pot: 'setup' });
    expect(onAfterRun.mock.calls[1]![2]).not.toHaveProperty('pot');
    expect(onAfterRun.mock.calls[2]![2]).not.toHaveProperty('pot');
  });
});

describe('debitInRunHelperCost — in-run helper spend accounting', () => {
  it('records the local session cost AND fires the CP debit on a fresh run id', () => {
    const onAfterRun = vi.fn();
    const counters = makeCounters();
    debitInRunHelperCost(makeEngine([{ onAfterRun }]), counters, 0.002, 'fast');
    // Local session cap sees it...
    expect(counters.costUSD).toBeCloseTo(0.002, 6);
    // ...and the tenant balance is debited on a fresh (uuid) run id.
    expect(onAfterRun).toHaveBeenCalledOnce();
    const [runIdArg, costArg, ctxArg] = onAfterRun.mock.calls[0]!;
    expect(runIdArg).toMatch(/^[0-9a-f-]{36}$/);
    expect(costArg).toBeCloseTo(0.002, 6);
    expect((ctxArg as { modelTier: string }).modelTier).toBe('fast');
  });

  it('still records the local cost but skips the CP debit on self-host (null host)', () => {
    const counters = makeCounters();
    expect(() => debitInRunHelperCost(null, counters, 0.5, 'fast')).not.toThrow();
    expect(counters.costUSD).toBe(0.5);
  });

  it('is a clean no-op for zero / negative / NaN / undefined cost (no counter poisoning)', () => {
    const onAfterRun = vi.fn();
    const counters = makeCounters();
    for (const bad of [0, -1, NaN, undefined as unknown as number]) {
      debitInRunHelperCost(makeEngine([{ onAfterRun }]), counters, bad, 'fast');
    }
    expect(counters.costUSD).toBe(0);
    expect(onAfterRun).not.toHaveBeenCalled();
  });
});
