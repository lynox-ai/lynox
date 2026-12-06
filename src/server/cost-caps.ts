/**
 * The owner's own spending caps against the ceilings the environment sets, as the settings page
 * shows them and as `PUT /api/config` checks them. The cap that applies is the lower of the two
 * (`budgetCapsFromConfig`); here an own value above the ceiling, or not above 0, is refused
 * before it is stored, so the page never shows as saved a value that does not hold.
 */
import { COST_CAP_ENV, costCapState, type CostCapName } from '../core/engine-init.js';
import { isHostedInstance } from '../contract/vocab.js';
import type { LynoxUserConfig } from '../types/index.js';
import { defaultCapUSD } from '../core/session-budget.js';

export const COST_CAP_NAMES: readonly CostCapName[] = ['session', 'daily', 'monthly'];

export const COST_CAP_FIELDS: Readonly<Record<CostCapName, 'max_session_cost_usd' | 'max_daily_cost_usd' | 'max_monthly_cost_usd'>> = {
  session: 'max_session_cost_usd',
  daily: 'max_daily_cost_usd',
  monthly: 'max_monthly_cost_usd',
};

/** Who sets a ceiling: the plan on an instance the control plane runs, else the named variable. */
export type CeilingSource = { kind: 'plan' } | { kind: 'env'; variable: string };

/**
 * One cap as the settings page reads it: its ceiling (none without one) and who sets it, and,
 * without a ceiling, the fixed value that holds when the owner sets none.
 */
export interface CostCapView {
  ceiling_usd: number | null;
  source: 'plan' | 'env' | null;
  variable: string | null;
  default_usd: number | null;
}

export function ceilingSource(cap: CostCapName, tier: string | undefined): CeilingSource {
  return isHostedInstance(tier) ? { kind: 'plan' } : { kind: 'env', variable: COST_CAP_ENV[cap] };
}

/**
 * `config` is the effective one (every config file merged), `fileConfig` the owner's own file the
 * page edits. Without a ceiling the fixed value is named unless a value from another file (a
 * project's) applies instead: then the page could not say truly what holds, so it names nothing.
 */
export function costCapViews(config: LynoxUserConfig, tier: string | undefined, fileConfig: LynoxUserConfig = config): Record<CostCapName, CostCapView> {
  const view = (cap: CostCapName): CostCapView => {
    const { ceilingUSD } = costCapState(config, cap);
    const field = COST_CAP_FIELDS[cap];
    const fromOtherFile = config[field] !== undefined && config[field] !== fileConfig[field];
    if (ceilingUSD === undefined) return { ceiling_usd: null, source: null, variable: null, default_usd: fromOtherFile ? null : defaultCapUSD(cap) };
    const source = ceilingSource(cap, tier);
    return { ceiling_usd: ceilingUSD, source: source.kind, variable: source.kind === 'env' ? source.variable : null, default_usd: null };
  };
  return { session: view('session'), daily: view('daily'), monthly: view('monthly') };
}

/** An amount as the page and the refusals name it: always two decimals. */
function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/**
 * Why an own value cannot be stored, or null when it can. Not above 0: refused, an empty field is
 * how the ceiling is chosen. Above the ceiling: refused with the ceiling, never cut down quietly.
 */
export function costCapRefusal(cap: CostCapName, value: number, config: LynoxUserConfig, tier: string | undefined): string | null {
  if (!(value > 0)) return 'Enter an amount above 0, or leave the field empty.';
  const { ceilingUSD } = costCapState(config, cap);
  if (ceilingUSD === undefined || value <= ceilingUSD) return null;
  const source = ceilingSource(cap, tier);
  const ceiling = usd(ceilingUSD);
  const who = source.kind === 'plan' ? `the ${ceiling} your plan allows here` : `the ${ceiling} that the environment variable ${source.variable} allows here`;
  return `${usd(value)} is above ${who}. Enter at most ${ceiling}, or leave the field empty to use ${ceiling}.`;
}
