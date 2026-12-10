import { describe, it, expect, afterEach, vi } from 'vitest';
import { budgetCapsFromConfig, costCapState, COST_CAP_ENV } from './engine-init.js';
import type { LynoxUserConfig } from '../types/index.js';
import { defaultCapUSD } from './session-budget.js';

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
      // The monthly cap has its ceiling too: the plan's fixed default, where no variable sets one.
      expect(caps.setByEnv).toEqual(['daily', 'monthly']);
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
      setByEnv: ['daily', 'monthly'],
      ownCaps: ['daily'],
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

  it('ignores a ceiling that is not a positive number', () => {
    clearCeilings();
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', 'abc');
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '0');
    const caps = budgetCapsFromConfig({ max_daily_cost_usd: 40, max_monthly_cost_usd: 400 });
    expect(caps.dailyCapUSD).toBe(40);
    expect(caps.monthlyCapUSD).toBe(400);
    expect(caps.setByEnv).toEqual([]);
  });
});
