import { describe, it, expect, afterEach, vi } from 'vitest';
import { budgetCapsFromConfig, costCapState, COST_CAP_ENV } from './engine-init.js';
import type { LynoxUserConfig, SessionCounters } from '../types/index.js';
import { checkPersistentBudget, checkSessionBudget, configurePersistentBudget, defaultCapUSD, resetPersistentBudget } from './session-budget.js';

// Each spending cap holds at the lower of two values: the ceiling an environment variable sets
// and the owner's own value from the config. An own value can only take a cap down.

const CAPS = [
  { cap: 'session', env: 'LYNOX_MAX_SESSION_COST_USD', field: 'max_session_cost_usd', applied: 'sessionCapUSD' },
  { cap: 'daily', env: 'LYNOX_MAX_DAILY_COST_USD', field: 'max_daily_cost_usd', applied: 'dailyCapUSD' },
  { cap: 'monthly', env: 'LYNOX_MAX_MONTHLY_COST_USD', field: 'max_monthly_cost_usd', applied: 'monthlyCapUSD' },
] as const;

function clearCeilings(): void {
  for (const { env } of CAPS) vi.stubEnv(env, '');
  vi.stubEnv('LYNOX_BILLING_TIER', '');
  vi.stubEnv('LYNOX_MANAGED_MODE', '');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the spending cap that applies', () => {
  it('names the environment variable of each cap', () => {
    for (const { cap, env } of CAPS) expect(COST_CAP_ENV[cap]).toBe(env);
  });

  for (const { cap, env, field, applied } of CAPS) {
    describe(`the ${cap} cap`, () => {
      it('is the own value when it is below the ceiling', () => {
        clearCeilings();
        vi.stubEnv(env, '25');
        const config = { [field]: 10 } as LynoxUserConfig;
        expect(costCapState(config, cap)).toEqual({ ceilingUSD: 25, ownUSD: 10, appliesUSD: 10, ownHolds: true });
        expect(budgetCapsFromConfig(config)[applied]).toBe(10);
      });

      it('stays at the ceiling when the own value is above it, so an own value never raises the cap', () => {
        clearCeilings();
        vi.stubEnv(env, '25');
        const config = { [field]: 40 } as LynoxUserConfig;
        expect(costCapState(config, cap)).toEqual({ ceilingUSD: 25, ownUSD: 40, appliesUSD: 25, ownHolds: false });
        expect(budgetCapsFromConfig(config)[applied]).toBe(25);
      });

      it('is the ceiling when there is no own value', () => {
        clearCeilings();
        vi.stubEnv(env, '25');
        expect(costCapState({}, cap)).toEqual({ ceilingUSD: 25, ownUSD: undefined, appliesUSD: 25, ownHolds: false });
        expect(budgetCapsFromConfig({})[applied]).toBe(25);
      });

      it('is the own value alone when no environment variable sets a ceiling', () => {
        clearCeilings();
        const config = { [field]: 40 } as LynoxUserConfig;
        expect(costCapState(config, cap)).toEqual({ ceilingUSD: undefined, ownUSD: 40, appliesUSD: 40, ownHolds: true });
        expect(budgetCapsFromConfig(config)[applied]).toBe(40);
      });
    });
  }

  it('is the ceiling, not the own value, when the own value is higher (the config does not win)', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    const caps = budgetCapsFromConfig({ max_daily_cost_usd: 40 });
    expect(caps.dailyCapUSD).toBe(25);
    expect(caps.dailyCapUSD).not.toBe(40);
  });

  it('keeps an own value below the ceiling in force when the ceiling rises', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '50');
    const config: LynoxUserConfig = { max_monthly_cost_usd: 30 };
    expect(budgetCapsFromConfig(config).monthlyCapUSD).toBe(30);
    // A larger plan, or a bought credit pack, raises the ceiling the environment sets.
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '150');
    const after = budgetCapsFromConfig(config);
    expect(after.monthlyCapUSD).toBe(30);
    expect(after.ownCaps).toEqual(['monthly']);
  });

  it('under a ceiling, a carried-in own value not above 0 is no own value, so it does not stop every run', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapState({ max_daily_cost_usd: 0 }, 'daily')).toEqual({ ceilingUSD: 25, ownUSD: undefined, appliesUSD: 25, ownHolds: false });
    expect(costCapState({ max_daily_cost_usd: -3 }, 'daily').appliesUSD).toBe(25);
    expect(budgetCapsFromConfig({ max_daily_cost_usd: 0 }).ownCaps).toEqual([]);
  });

  it('without a ceiling, an own value of 0 keeps its meaning and holds the cap at 0', () => {
    clearCeilings();
    expect(budgetCapsFromConfig({ max_daily_cost_usd: 0 }).dailyCapUSD).toBe(0);
  });

  describe('on a managed plan', () => {
    function managedPlan(): void {
      clearCeilings();
      vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    }

    it('an own value above the plan\'s ceiling does not raise the cap', () => {
      managedPlan();
      vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
      expect(costCapState({ max_daily_cost_usd: 40 }, 'daily')).toEqual({ ceilingUSD: 25, ownUSD: 40, appliesUSD: 25, ownHolds: false });
      const caps = budgetCapsFromConfig({ max_daily_cost_usd: 40 });
      expect(caps.dailyCapUSD).toBe(25);
      expect(caps.ownCaps).toEqual([]);
    });

    it('an own value below the plan\'s ceiling holds and is the owner\'s own', () => {
      managedPlan();
      vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
      expect(costCapState({ max_daily_cost_usd: 10 }, 'daily')).toEqual({ ceilingUSD: 25, ownUSD: 10, appliesUSD: 10, ownHolds: true });
      const caps = budgetCapsFromConfig({ max_daily_cost_usd: 10 });
      expect(caps.dailyCapUSD).toBe(10);
      // The monthly cap and the limit per run have their ceiling too: the plan's fixed default, where no variable sets one.
      expect(caps.setByEnv).toEqual(['session', 'daily', 'monthly']);
      expect(caps.ownCaps).toEqual(['daily']);
    });

    for (const { cap, field, applied } of CAPS) {
      it(`without an environment ceiling the fixed default is the ${cap} ceiling, so an own value cannot lift the cap above it`, () => {
        managedPlan();
        const fixed = defaultCapUSD(cap);
        const above = { [field]: fixed * 10 } as LynoxUserConfig;
        expect(costCapState(above, cap)).toEqual({ ceilingUSD: fixed, ownUSD: fixed * 10, appliesUSD: fixed, ownHolds: false });
        expect(budgetCapsFromConfig(above)[applied]).toBe(fixed);
        const below = { [field]: 10 } as LynoxUserConfig;
        expect(costCapState(below, cap)).toEqual({ ceilingUSD: fixed, ownUSD: 10, appliesUSD: 10, ownHolds: true });
        expect(budgetCapsFromConfig(below)[applied]).toBe(10);
        expect(budgetCapsFromConfig({})[applied]).toBe(fixed);
      });
    }

    it('without an environment ceiling the daily cap is $100 with an own $1000, and $10 with an own $10', () => {
      managedPlan();
      expect(budgetCapsFromConfig({ max_daily_cost_usd: 1000 }).dailyCapUSD).toBe(100);
      const caps = budgetCapsFromConfig({ max_daily_cost_usd: 10 });
      expect(caps.dailyCapUSD).toBe(10);
      expect(caps.ownCaps).toEqual(['daily']);
    });

    it('an own value not above 0 is no own value', () => {
      managedPlan();
      expect(costCapState({ max_daily_cost_usd: 0 }, 'daily').appliesUSD).toBe(100);
      vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
      expect(costCapState({ max_daily_cost_usd: -3 }, 'daily')).toEqual({ ceilingUSD: 25, ownUSD: undefined, appliesUSD: 25, ownHolds: false });
    });

    it('the same rule holds on every managed tier, and the fixed default is no ceiling elsewhere', () => {
      for (const tier of ['managed', 'managed_pro', 'managed_max']) {
        clearCeilings();
        vi.stubEnv('LYNOX_BILLING_TIER', tier);
        expect(budgetCapsFromConfig({ max_monthly_cost_usd: 5000 }).monthlyCapUSD).toBe(defaultCapUSD('monthly'));
      }
      clearCeilings();
      vi.stubEnv('LYNOX_BILLING_TIER', 'hosted');
      expect(budgetCapsFromConfig({ max_monthly_cost_usd: 5000 }).monthlyCapUSD).toBe(5000);
    });
  });

  it('treats an own value that is not a number as no own value', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapState({ max_daily_cost_usd: Number.NaN }, 'daily').appliesUSD).toBe(25);
    expect(costCapState({ max_daily_cost_usd: null } as unknown as LynoxUserConfig, 'daily').appliesUSD).toBe(25);
  });

  it('records which caps have a ceiling and where the own value holds', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '100');
    vi.stubEnv('LYNOX_MAX_SESSION_COST_USD', '5');
    // Daily: own below the ceiling holds. Monthly: own above the ceiling does not.
    const caps = budgetCapsFromConfig({ max_daily_cost_usd: 10, max_monthly_cost_usd: 200, max_session_cost_usd: 2 });
    expect(caps).toEqual({
      sessionCapUSD: 2,
      dailyCapUSD: 10,
      monthlyCapUSD: 100,
      setByEnv: ['session', 'daily', 'monthly'],
      ownCaps: ['session', 'daily'],
    });
  });

  it('records no ceiling and every own value as holding without environment variables', () => {
    clearCeilings();
    const caps = budgetCapsFromConfig({ max_daily_cost_usd: 10, max_monthly_cost_usd: 200 });
    expect(caps.setByEnv).toEqual([]);
    expect(caps.ownCaps).toEqual(['daily', 'monthly']);
    expect(caps.sessionCapUSD).toBeUndefined();
  });

  it('records a ceiling but no own cap when only the environment sets the caps', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '100');
    const caps = budgetCapsFromConfig({});
    expect(caps.setByEnv).toEqual(['daily', 'monthly']);
    expect(caps.ownCaps).toEqual([]);
  });

  it('holds a ceiling that is set but not an amount above 0 at $0, not as no ceiling', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', 'abc');
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '0');
    const caps = budgetCapsFromConfig({ max_daily_cost_usd: 40, max_monthly_cost_usd: 400 });
    expect(caps.dailyCapUSD).toBe(0);
    expect(caps.monthlyCapUSD).toBe(0);
    expect(caps.setByEnv).toEqual(['daily', 'monthly']);
    expect(caps.ownCaps).toEqual([]);
  });
});

// A ceiling the environment sets but the engine cannot read as an amount must not lift the cap:
// it holds at $0, the run is refused with the cap named, and the server log names the variable.
describe('a ceiling that is set but cannot be read', () => {
  const UNREADABLE = ['0', '-5', '-.5', 'abc', '12abc', 'Infinity', '  0  ', '0x10', '0b11', '0o17', '1_000', '1e400', '.', '5e', 'e5', '5.5.5'];

  for (const { cap, env, field, applied } of CAPS) {
    for (const value of UNREADABLE) {
      it(`holds the ${cap} cap at $0 for ${JSON.stringify(value)}, over an own value and over the default`, () => {
        clearCeilings();
        vi.stubEnv(env, value);
        expect(costCapState({}, cap)).toEqual({ ceilingUSD: 0, ownUSD: undefined, appliesUSD: 0, ownHolds: false });
        const config = { [field]: 10 } as LynoxUserConfig;
        expect(costCapState(config, cap).appliesUSD).toBe(0);
        expect(budgetCapsFromConfig(config)[applied]).toBe(0);
        // On a managed plan the fixed default is not taken in its place either.
        vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
        expect(costCapState({}, cap).appliesUSD).toBe(0);
      });
    }

    for (const value of ['', '   ']) {
      it(`keeps no ceiling for the ${cap} cap when the variable is ${value === '' ? 'empty' : 'blank'}, as when it is unset`, () => {
        clearCeilings();
        vi.stubEnv(env, value);
        const config = { [field]: 40 } as LynoxUserConfig;
        expect(costCapState(config, cap)).toEqual({ ceilingUSD: undefined, ownUSD: 40, appliesUSD: 40, ownHolds: true });
        vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
        expect(costCapState({}, cap).appliesUSD).toBe(defaultCapUSD(cap));
      });
    }
  }

  // Every form a person writes for an amount, and every form String() gives a positive number.
  const AMOUNTS: ReadonlyArray<readonly [string, number]> = [
    ['25', 25], [' 25 ', 25], ['2.5', 2.5], ['.5', 0.5], ['5.', 5], ['+5', 5],
    ['1e3', 1000], ['1E3', 1000], ['1e-7', 1e-7], ['1e+21', 1e21], ['+.5e-2', 0.005],
  ];
  for (const [value, amount] of AMOUNTS) {
    it(`reads ${JSON.stringify(value)} as a ceiling of ${amount}`, () => {
      clearCeilings();
      vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', value);
      expect(costCapState({}, 'daily').ceilingUSD).toBe(amount);
    });
  }

  it('rejects a long run of digits that is no amount quickly, and holds it at $0', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', `${'1'.repeat(30_000)}x`);
    const started = performance.now();
    expect(costCapState({}, 'daily').ceilingUSD).toBe(0);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('names the variable and its value in the server log, once per value', () => {
    clearCeilings();
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', 'not-a-cap');
      budgetCapsFromConfig({});
      budgetCapsFromConfig({});
      const lines = writes.filter(w => w.includes('LYNOX_MAX_DAILY_COST_USD'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"not-a-cap"');
      expect(lines[0]).toContain('$0');
      expect(writes.some(w => w.includes('LYNOX_MAX_MONTHLY_COST_USD'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a run under a ceiling that cannot be read', () => {
  afterEach(() => {
    resetPersistentBudget();
  });

  for (const value of ['0', 'abc']) {
    it(`is refused with the daily cap named when LYNOX_MAX_DAILY_COST_USD=${value}`, () => {
      clearCeilings();
      vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', value);
      configurePersistentBudget({ costProvider: { getCostByDay: () => [] }, ...budgetCapsFromConfig({}) });
      const check = checkPersistentBudget();
      expect(check.allowed).toBe(false);
      expect(check.cap).toBe('daily');
      expect(check.reason).toBe('Daily budget of $0.00 reached, today $0.00.');
    });
  }

  it('refuses a session estimate above $0 when LYNOX_MAX_SESSION_COST_USD=0, naming the ceiling', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_SESSION_COST_USD', '0');
    configurePersistentBudget({ costProvider: { getCostByDay: () => [] }, ...budgetCapsFromConfig({}) });
    expect(() => checkSessionBudget({ costUSD: 0 } as SessionCounters, 0.01)).toThrow('Session cost ceiling ($0) would be exceeded.');
  });
});
