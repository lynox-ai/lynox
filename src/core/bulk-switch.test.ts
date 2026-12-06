import { describe, it, expect, afterEach, vi } from 'vitest';
import { bulkRunsOffByOperator, bulkRunsOn, bulkRunsSource, bulkRunsTurnedOnBy } from './bulk-switch.js';

/**
 * Who decides whether bulk runs are on: on a managed
 * pool tier the control plane per instance, with the owner able only to turn them off; on every
 * other tier the owner's config alone.
 */
describe('bulkRunsOn', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const POOL = ['managed', 'managed_pro', 'managed_max'] as const;
  const OWNED = [undefined, '', 'hosted'] as const;

  it.each(POOL)('%s: the control plane opens it, and the config field left out keeps it open', (tier) => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '1');
    expect(bulkRunsOn({}, tier)).toBe(true);
    expect(bulkRunsOn({ bulk_runs_enabled: true }, tier)).toBe(true);
  });

  it.each(POOL)('%s: the owner turns it off in the config even with the control plane\'s flag on', (tier) => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '1');
    expect(bulkRunsOn({ bulk_runs_enabled: false }, tier)).toBe(false);
  });

  it.each(POOL)('%s: without the control plane\'s flag the owner\'s true opens nothing', (tier) => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '');
    expect(bulkRunsOn({ bulk_runs_enabled: true }, tier)).toBe(false);
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '0');
    expect(bulkRunsOn({ bulk_runs_enabled: true }, tier)).toBe(false);
  });

  it.each(OWNED)('tier %j: the flag has no effect, the config alone decides', (tier) => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '1');
    expect(bulkRunsOn({}, tier)).toBe(false);
    expect(bulkRunsOn({ bulk_runs_enabled: false }, tier)).toBe(false);
    expect(bulkRunsOn({ bulk_runs_enabled: true }, tier)).toBe(true);
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '');
    expect(bulkRunsOn({ bulk_runs_enabled: true }, tier)).toBe(true);
  });

  it('names who decides', () => {
    for (const tier of POOL) expect(bulkRunsSource(tier)).toBe('control-plane');
    for (const tier of OWNED) expect(bulkRunsSource(tier)).toBe('config');
  });

  it('names who can turn them on: the owner wherever turning them on takes effect', () => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '1');
    for (const tier of POOL) expect(bulkRunsTurnedOnBy(tier, true)).toBe('config');
    // A pool tier whose engine database did not open: turning them on would not take effect.
    for (const tier of POOL) expect(bulkRunsTurnedOnBy(tier, false)).toBe('control-plane');
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '');
    for (const tier of POOL) expect(bulkRunsTurnedOnBy(tier, true)).toBe('control-plane');
    for (const tier of OWNED) {
      expect(bulkRunsTurnedOnBy(tier, true)).toBe('config');
      expect(bulkRunsTurnedOnBy(tier, false)).toBe('config');
    }
  });
});

/** Who turned bulk runs off, for the reason a run they end on stores: the lynox team only on a
 *  pool tier without its flag, and only where the owner did not turn them off in the config. */
describe('bulkRunsOffByOperator', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['managed', 'managed_pro', 'managed_max'] as const)('%s without the flag: the lynox team, unless the owner turned them off', (tier) => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '');
    expect(bulkRunsOffByOperator({}, tier)).toBe(true);
    expect(bulkRunsOffByOperator({ bulk_runs_enabled: true }, tier)).toBe(true);
    expect(bulkRunsOffByOperator({ bulk_runs_enabled: false }, tier)).toBe(false);
  });

  it('a pool tier with the flag: not off by the lynox team', () => {
    vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', '1');
    expect(bulkRunsOffByOperator({}, 'managed')).toBe(false);
  });

  it.each([undefined, '', 'hosted'] as const)('tier %j: never the lynox team, flag or not', (tier) => {
    for (const flag of ['', '1']) {
      vi.stubEnv('LYNOX_FEATURE_BULK_RUNS', flag);
      expect(bulkRunsOffByOperator({}, tier)).toBe(false);
      expect(bulkRunsOffByOperator({ bulk_runs_enabled: false }, tier)).toBe(false);
    }
  });
});
