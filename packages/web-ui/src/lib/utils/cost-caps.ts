/**
 * The spending caps' ceilings as `/api/config` sends them (`cost_caps`), and what the limits page
 * says about each field: the line under it (the ceiling, and that an own value holds only below
 * it), the placeholder (the ceiling), and why a typed value cannot be saved. The engine refuses
 * the same values on save; this lets the page say it at the field, in the page's language.
 */

export type CostCapName = 'session' | 'daily' | 'monthly';

/** One cap's ceiling and who sets it: the plan, or the named environment variable. */
export interface CostCapView {
	ceilingUSD: number;
	source: 'plan' | 'env';
	variable: string | null;
}

export type CostCaps = Partial<Record<CostCapName, CostCapView>>;
/** Per cap without a ceiling: the fixed value that holds when the owner sets none. */
export type CostCapDefaults = Partial<Record<CostCapName, number>>;

/** A text key with the values for its slots. `{var}` is left in the text for the page to set as code. */
export interface CapText {
	key: string;
	vars: Record<string, string>;
	variable?: string;
}

const NAMES: readonly CostCapName[] = ['session', 'daily', 'monthly'];

/** `cost_caps` read from the wire; a cap without a usable ceiling is left out. */
export function parseCostCaps(v: unknown): CostCaps {
	const caps: CostCaps = {};
	if (typeof v !== 'object' || v === null) return caps;
	for (const name of NAMES) {
		const r = (v as Record<string, unknown>)[name];
		if (typeof r !== 'object' || r === null) continue;
		const c = r as Record<string, unknown>;
		const ceiling = c['ceiling_usd'];
		if (typeof ceiling !== 'number' || !Number.isFinite(ceiling) || ceiling < 0) continue;
		if (c['source'] === 'plan') caps[name] = { ceilingUSD: ceiling, source: 'plan', variable: null };
		else if (c['source'] === 'env' && typeof c['variable'] === 'string' && /^[A-Z0-9_]+$/.test(c['variable'])) {
			caps[name] = { ceilingUSD: ceiling, source: 'env', variable: c['variable'] };
		}
	}
	return caps;
}

/** `cost_caps` default values read from the wire: only for a cap without a ceiling. */
export function parseCostCapDefaults(v: unknown): CostCapDefaults {
	const defaults: CostCapDefaults = {};
	if (typeof v !== 'object' || v === null) return defaults;
	for (const name of NAMES) {
		const r = (v as Record<string, unknown>)[name];
		if (typeof r !== 'object' || r === null) continue;
		const c = r as Record<string, unknown>;
		const d = c['default_usd'];
		if (c['ceiling_usd'] === null && typeof d === 'number' && Number.isFinite(d) && d > 0) defaults[name] = d;
	}
	return defaults;
}

/** The line under a field without a ceiling: the value that holds when none is set. */
export function defaultLine(defaultUSD: number): CapText {
	return { key: 'settings.workspace.limits.default_holds', vars: { default: capUSD(defaultUSD) } };
}

/** An amount as the page names it: always two decimals. */
export function capUSD(amount: number): string {
	return `$${amount.toFixed(2)}`;
}

/** The line under a field with a ceiling. */
export function ceilingLine(view: CostCapView): CapText {
	const vars = { ceiling: capUSD(view.ceilingUSD) };
	return view.source === 'plan'
		? { key: 'settings.workspace.limits.ceiling_plan', vars }
		: { key: 'settings.workspace.limits.ceiling_env', vars, variable: view.variable ?? '' };
}

/**
 * Why a typed value cannot be saved, or null. Empty is fine (the ceiling holds); not above 0 and
 * above the ceiling are refused, with the ceiling named.
 */
export function capFieldError(value: number | null | undefined, view: CostCapView | undefined): CapText | null {
	if (value === null || value === undefined || Number.isNaN(value)) return null;
	if (!(value > 0)) return { key: 'settings.workspace.limits.not_positive', vars: {} };
	if (view === undefined || value <= view.ceilingUSD) return null;
	const vars = { cap: capUSD(value), ceiling: capUSD(view.ceilingUSD) };
	return view.source === 'plan'
		? { key: 'settings.workspace.limits.over_plan', vars }
		: { key: 'settings.workspace.limits.over_env', vars, variable: view.variable ?? '' };
}

/**
 * A stored own value that does not apply under a ceiling: above it (stored before the ceiling held
 * it; the lower one holds), or not above 0 (the engine takes it as no value there).
 * The page shows the field empty, with this line, and the next save removes the stored value.
 * Null when the stored value holds or there is none.
 */
export function staleOwnValue(own: number | null | undefined, view: CostCapView | undefined): number | null {
	if (own === null || own === undefined || Number.isNaN(own) || view === undefined) return null;
	// Not above 0 under a ceiling: the engine takes it as no value, so it does not apply either.
	return own > view.ceilingUSD || !(own > 0) ? own : null;
}

export function staleLine(own: number, view: CostCapView): CapText {
	const vars = { own: capUSD(own), ceiling: capUSD(view.ceilingUSD) };
	if (!(own > 0)) {
		return view.source === 'plan'
			? { key: 'settings.workspace.limits.stale_nonpositive_plan', vars }
			: { key: 'settings.workspace.limits.stale_nonpositive_env', vars, variable: view.variable ?? '' };
	}
	return view.source === 'plan'
		? { key: 'settings.workspace.limits.stale_plan', vars }
		: { key: 'settings.workspace.limits.stale_env', vars, variable: view.variable ?? '' };
}

/** A text with its slots filled, split around `{var}` so the page can set the variable as code. */
export function fillCapText(template: string, text: CapText): { before: string; variable: string | null; after: string } {
	let filled = template;
	for (const [k, v] of Object.entries(text.vars)) filled = filled.split(`{${k}}`).join(v);
	const at = text.variable === undefined ? -1 : filled.indexOf('{var}');
	if (at < 0) return { before: filled, variable: null, after: '' };
	return { before: filled.slice(0, at), variable: text.variable ?? '', after: filled.slice(at + '{var}'.length) };
}
