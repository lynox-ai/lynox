import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { costCapRefusal, costCapViews } from './cost-caps.js';

const ENVS = ['LYNOX_MAX_SESSION_COST_USD', 'LYNOX_MAX_DAILY_COST_USD', 'LYNOX_MAX_MONTHLY_COST_USD'] as const;

beforeEach(() => {
  for (const env of ENVS) vi.stubEnv(env, '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('why an own spending cap cannot be stored', () => {
  it('above the ceiling of the plan: names the plan and the ceiling, word for word', () => {
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapRefusal('daily', 30, {}, 'hosted')).toBe(
      '$30.00 is above the $25.00 your plan allows here. Enter at most $25.00, or leave the field empty to use $25.00.',
    );
  });

  it('on a managed plan: names the plan, also where its ceiling is the fixed value, word for word', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapRefusal('daily', 30, {}, 'managed')).toBe(
      '$30.00 is above the $25.00 your plan allows here. Enter at most $25.00, or leave the field empty to use $25.00.',
    );
    expect(costCapRefusal('monthly', 600, {}, 'managed')).toBe(
      '$600.00 is above the $500.00 your plan allows here. Enter at most $500.00, or leave the field empty to use $500.00.',
    );
    expect(costCapRefusal('monthly', 400, {}, 'managed')).toBeNull();
  });

  it('above the ceiling of an environment variable: names the variable, word for word', () => {
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapRefusal('daily', 30, {}, undefined)).toBe(
      '$30.00 is above the $25.00 that the environment variable LYNOX_MAX_DAILY_COST_USD allows here. Enter at most $25.00, or leave the field empty to use $25.00.',
    );
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '99.5');
    expect(costCapRefusal('monthly', 120.25, {}, undefined)).toBe(
      '$120.25 is above the $99.50 that the environment variable LYNOX_MAX_MONTHLY_COST_USD allows here. Enter at most $99.50, or leave the field empty to use $99.50.',
    );
  });

  it('not above 0: asks for an amount above 0, with or without a ceiling', () => {
    const sentence = 'Enter an amount above 0, or leave the field empty.';
    expect(costCapRefusal('session', 0, {}, undefined)).toBe(sentence);
    expect(costCapRefusal('session', -5, {}, undefined)).toBe(sentence);
    vi.stubEnv('LYNOX_MAX_SESSION_COST_USD', '5');
    expect(costCapRefusal('session', 0, {}, 'hosted')).toBe(sentence);
    expect(costCapRefusal('session', Number.NaN, {}, 'hosted')).toBe(sentence);
  });

  it('at or below the ceiling: stored', () => {
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapRefusal('daily', 25, {}, 'hosted')).toBeNull();
    expect(costCapRefusal('daily', 10, {}, undefined)).toBeNull();
  });

  it('without a ceiling: any amount above 0 is stored', () => {
    expect(costCapRefusal('monthly', 100000, {}, undefined)).toBeNull();
    expect(costCapRefusal('monthly', 100000, {}, 'hosted')).toBeNull();
  });
});

describe('the ceilings the limits page reads', () => {
  it('names no ceiling and no source for a cap without one, and the fixed value that holds there', () => {
    expect(costCapViews({}, undefined, {})).toEqual({
      session: { ceiling_usd: null, source: null, variable: null, default_usd: 50 },
      daily: { ceiling_usd: null, source: null, variable: null, default_usd: 100 },
      monthly: { ceiling_usd: null, source: null, variable: null, default_usd: 500 },
    });
  });

  it('names the plan as the source on an instance the control plane runs', () => {
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapViews({ max_daily_cost_usd: 10 }, 'hosted', { max_daily_cost_usd: 10 })).toEqual({
      session: { ceiling_usd: null, source: null, variable: null, default_usd: 50 },
      daily: { ceiling_usd: 25, source: 'plan', variable: null, default_usd: null },
      monthly: { ceiling_usd: null, source: null, variable: null, default_usd: 500 },
    });
  });

  it('on a managed plan names the plan as the source of every cap, its fixed value where no variable sets one', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed_pro');
    vi.stubEnv('LYNOX_MAX_DAILY_COST_USD', '25');
    expect(costCapViews({}, 'managed_pro', {})).toEqual({
      session: { ceiling_usd: 50, source: 'plan', variable: null, default_usd: null },
      daily: { ceiling_usd: 25, source: 'plan', variable: null, default_usd: null },
      monthly: { ceiling_usd: 500, source: 'plan', variable: null, default_usd: null },
    });
  });

  it('names the environment variable as the source on a self-hosted instance', () => {
    vi.stubEnv('LYNOX_MAX_SESSION_COST_USD', '5');
    vi.stubEnv('LYNOX_MAX_MONTHLY_COST_USD', '100');
    expect(costCapViews({}, undefined, {})).toEqual({
      session: { ceiling_usd: 5, source: 'env', variable: 'LYNOX_MAX_SESSION_COST_USD', default_usd: null },
      daily: { ceiling_usd: null, source: null, variable: null, default_usd: 100 },
      monthly: { ceiling_usd: 100, source: 'env', variable: 'LYNOX_MAX_MONTHLY_COST_USD', default_usd: null },
    });
  });
});

describe('the fixed value of a cap without a ceiling', () => {
  it('is named beside an own value from the owner\'s file, but not where another file\'s value applies', () => {
    for (const env of ['LYNOX_MAX_SESSION_COST_USD', 'LYNOX_MAX_DAILY_COST_USD', 'LYNOX_MAX_MONTHLY_COST_USD']) vi.stubEnv(env, '');
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    // The owner's own file holds the value: the line about the fixed value stays true beside it.
    expect(costCapViews({ max_daily_cost_usd: 20 }, undefined, { max_daily_cost_usd: 20 }).daily.default_usd).toBe(100);
    // A project's file sets it, the owner's does not: the page cannot say what holds, so it names nothing.
    const views = costCapViews({ max_daily_cost_usd: 20 }, undefined, {});
    expect(views.daily.default_usd).toBeNull();
    expect(views.session.default_usd).toBe(50);
  });
});
