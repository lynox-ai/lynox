import { describe, it, expect } from 'vitest';
import { parseCostCaps, parseCostCapDefaults, defaultLine, ceilingLine, capFieldError, staleOwnValue, staleLine, fillCapText, capUSD, type CostCapView } from './cost-caps.js';

const PLAN: CostCapView = { ceilingUSD: 25, source: 'plan', variable: null };
const ENV: CostCapView = { ceilingUSD: 25, source: 'env', variable: 'LYNOX_MAX_DAILY_COST_USD' };

describe('reading the ceilings from the wire', () => {
	it('keeps a plan ceiling and an env ceiling with its variable', () => {
		expect(parseCostCaps({
			session: { ceiling_usd: null, source: null, variable: null },
			daily: { ceiling_usd: 25, source: 'plan', variable: null },
			monthly: { ceiling_usd: 100, source: 'env', variable: 'LYNOX_MAX_MONTHLY_COST_USD' },
		})).toEqual({
			daily: { ceilingUSD: 25, source: 'plan', variable: null },
			monthly: { ceilingUSD: 100, source: 'env', variable: 'LYNOX_MAX_MONTHLY_COST_USD' },
		});
	});

	it('drops entries without a usable ceiling or source', () => {
		expect(parseCostCaps({
			session: { ceiling_usd: '25', source: 'plan' },
			daily: { ceiling_usd: -1, source: 'plan' },
			monthly: { ceiling_usd: Number.POSITIVE_INFINITY, source: 'plan' },
		})).toEqual({});
		expect(parseCostCaps({ daily: { ceiling_usd: 25, source: 'operator' } })).toEqual({});
		expect(parseCostCaps({ daily: null, monthly: 'x' })).toEqual({});
		expect(parseCostCaps(null)).toEqual({});
		expect(parseCostCaps(undefined)).toEqual({});
		expect(parseCostCaps('cost_caps')).toEqual({});
	});

	it('drops an env ceiling whose variable is missing or not made of capitals, digits and underscores', () => {
		for (const variable of [undefined, null, '', 'lynox_max', 'LYNOX MAX', 'LYNOX-MAX', '<b>X</b>', 'X;rm']) {
			expect(parseCostCaps({ daily: { ceiling_usd: 25, source: 'env', variable } })).toEqual({});
		}
	});
});

describe('the line under a field with a ceiling', () => {
	it('names the plan, with the ceiling in two decimals', () => {
		expect(ceilingLine(PLAN)).toEqual({ key: 'settings.workspace.limits.ceiling_plan', vars: { ceiling: '$25.00' } });
	});

	it('names the variable apart from the text, for the page to set as code', () => {
		expect(ceilingLine(ENV)).toEqual({ key: 'settings.workspace.limits.ceiling_env', vars: { ceiling: '$25.00' }, variable: 'LYNOX_MAX_DAILY_COST_USD' });
	});
});

describe('why a typed value cannot be saved', () => {
	it('an empty field is fine: the ceiling holds', () => {
		for (const value of [null, undefined, Number.NaN]) expect(capFieldError(value, PLAN)).toBeNull();
	});

	it('a value not above 0 is refused, with or without a ceiling', () => {
		expect(capFieldError(0, PLAN)).toEqual({ key: 'settings.workspace.limits.not_positive', vars: {} });
		expect(capFieldError(-3, undefined)).toEqual({ key: 'settings.workspace.limits.not_positive', vars: {} });
	});

	it('a value above the plan ceiling is refused with the value and the ceiling', () => {
		expect(capFieldError(30, PLAN)).toEqual({ key: 'settings.workspace.limits.over_plan', vars: { cap: '$30.00', ceiling: '$25.00' } });
	});

	it('a value above the env ceiling is refused with the variable', () => {
		expect(capFieldError(30, ENV)).toEqual({ key: 'settings.workspace.limits.over_env', vars: { cap: '$30.00', ceiling: '$25.00' }, variable: 'LYNOX_MAX_DAILY_COST_USD' });
	});

	it('a value at or below the ceiling, or without one, is fine', () => {
		expect(capFieldError(25, PLAN)).toBeNull();
		expect(capFieldError(0.5, ENV)).toBeNull();
		expect(capFieldError(1000, undefined)).toBeNull();
	});
});

describe('a stored value above its ceiling', () => {
	it('is stale only when it is above the ceiling', () => {
		expect(staleOwnValue(40, PLAN)).toBe(40);
		expect(staleOwnValue(25, PLAN)).toBeNull();
		expect(staleOwnValue(10, PLAN)).toBeNull();
		expect(staleOwnValue(40, undefined)).toBeNull();
		for (const own of [null, undefined, Number.NaN]) expect(staleOwnValue(own, PLAN)).toBeNull();
	});

	it('is named with the stored value and the ceiling, the plan or the variable', () => {
		expect(staleLine(40, PLAN)).toEqual({ key: 'settings.workspace.limits.stale_plan', vars: { own: '$40.00', ceiling: '$25.00' } });
		expect(staleLine(40, ENV)).toEqual({ key: 'settings.workspace.limits.stale_env', vars: { own: '$40.00', ceiling: '$25.00' }, variable: 'LYNOX_MAX_DAILY_COST_USD' });
	});
});

describe('filling a text', () => {
	it('fills every slot, also one named twice, and splits around the variable', () => {
		const text = capFieldError(30, ENV)!;
		expect(fillCapText('{cap} is above the {ceiling} that {var} allows. Enter at most {ceiling}.', text)).toEqual({
			before: '$30.00 is above the $25.00 that ',
			variable: 'LYNOX_MAX_DAILY_COST_USD',
			after: ' allows. Enter at most $25.00.',
		});
	});

	it('does not split a text without a variable', () => {
		expect(fillCapText('Your plan allows at most {ceiling} here.', ceilingLine(PLAN))).toEqual({
			before: 'Your plan allows at most $25.00 here.',
			variable: null,
			after: '',
		});
	});

	it('names amounts with two decimals', () => {
		expect(capUSD(5)).toBe('$5.00');
		expect(capUSD(12.5)).toBe('$12.50');
	});
});

describe('a stored value not above 0 under a ceiling', () => {
	it('does not apply: shown empty with its own line, naming the ceiling', () => {
		const plan = { ceilingUSD: 25, source: 'plan' as const, variable: null };
		expect(staleOwnValue(0, plan)).toBe(0);
		expect(staleOwnValue(-2, plan)).toBe(-2);
		expect(staleOwnValue(10, plan)).toBeNull();
		expect(staleLine(0, plan)).toEqual({ key: 'settings.workspace.limits.stale_nonpositive_plan', vars: { own: '$0.00', ceiling: '$25.00' } });
		const env = { ceilingUSD: 25, source: 'env' as const, variable: 'LYNOX_MAX_DAILY_COST_USD' };
		expect(staleLine(0, env)).toEqual({ key: 'settings.workspace.limits.stale_nonpositive_env', vars: { own: '$0.00', ceiling: '$25.00' }, variable: 'LYNOX_MAX_DAILY_COST_USD' });
	});
});

describe('a cap without a ceiling', () => {
	it('reads the fixed value that holds there, only where no ceiling is set', () => {
		expect(parseCostCapDefaults({
			session: { ceiling_usd: null, source: null, variable: null, default_usd: 50 },
			daily: { ceiling_usd: 25, source: 'plan', variable: null, default_usd: null },
			monthly: { ceiling_usd: null, source: null, variable: null, default_usd: 500 },
		})).toEqual({ session: 50, monthly: 500 });
		expect(parseCostCapDefaults({ daily: { ceiling_usd: null, default_usd: 'x' } })).toEqual({});
		expect(parseCostCapDefaults(null)).toEqual({});
		// A ceiling holds first: a fixed value sent beside one is not read.
		expect(parseCostCapDefaults({ daily: { ceiling_usd: 25, source: 'plan', variable: null, default_usd: 100 } })).toEqual({});
	});

	it('names that value in its line', () => {
		expect(defaultLine(100)).toEqual({ key: 'settings.workspace.limits.default_holds', vars: { default: '$100.00' } });
	});
});
