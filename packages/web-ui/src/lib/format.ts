/**
 * Shared formatting utilities for consistent display across all dashboards.
 */

/** Model pricing per 1M tokens (USD). Mirrors core/src/core/pricing.ts. */
const MODEL_PRICING: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
	// cacheWrite = input×2 (1h TTL, AGENT_CACHE_TTL); cacheRead = input×0.1, except the
	// 5.5 models, whose cache reads are 0.05× input.
	// Values kept in lockstep with MODEL_CAPABILITIES in core/src/types/models.ts.
	'claude-opus-4-6':           { input: 5,    output: 25,  cacheWrite: 10,    cacheRead: 0.50 },
	'claude-opus-5-5':           { input: 4,    output: 20,  cacheWrite: 8,     cacheRead: 0.20 },
	'claude-sonnet-4-6':         { input: 3,    output: 15,  cacheWrite: 6,     cacheRead: 0.30 },
	'claude-sonnet-5':           { input: 2,    output: 10,  cacheWrite: 4,     cacheRead: 0.20 },
	'claude-sonnet-5-5':         { input: 2,    output: 10,  cacheWrite: 4,     cacheRead: 0.10 },
	'claude-haiku-4-5-20251001': { input: 1,    output: 5,   cacheWrite: 2,     cacheRead: 0.10 },
};

const FALLBACK_PRICING = MODEL_PRICING['claude-sonnet-4-6']!;

export function getModelPricing(model: string | null | undefined) {
	if (!model) return FALLBACK_PRICING;
	// Own entries only: `MODEL_PRICING['toString']` would otherwise be a function.
	return Object.hasOwn(MODEL_PRICING, model) ? MODEL_PRICING[model]! : FALLBACK_PRICING;
}

/**
 * Estimate cost in USD from token usage and model.
 * input_tokens should NOT include cache tokens (matches Anthropic API semantics).
 */
export function estimateCost(
	model: string | null | undefined,
	usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number },
): number {
	const p = getModelPricing(model);
	return (usage.input_tokens / 1_000_000) * p.input
		+ (usage.output_tokens / 1_000_000) * p.output
		+ ((usage.cache_creation_input_tokens ?? 0) / 1_000_000) * p.cacheWrite
		+ ((usage.cache_read_input_tokens ?? 0) / 1_000_000) * p.cacheRead;
}

/**
 * Smart cost formatting — canonical SSoT (PRD-IA-V2 P1-PR-B).
 * Float-USD input. Used everywhere a precise per-run / per-step / per-day cost
 * is rendered (HistoryView, ActivityOverview, WorkflowsView, StatusBar, ColdStartBanner, …).
 *
 * - null/0 → '-' (no-data sentinel)
 * - < $0.01 → '$0.0042' (4 decimals — preserves migration-estimate sub-cent precision)
 * - ≥ $0.01 → '$0.12' / '$1.23' (2 decimals)
 *
 * For integer-cents input (Dashboard / budget contexts where sub-cent precision
 * is already lost on the wire), see `formatCostCents`.
 */
export function formatCost(usd: number | null | undefined): string {
	if ((usd === null || usd === undefined) || usd === 0) return '-';
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(2)}`;
}

/**
 * A known dollar amount with its number in the page's language: the sign stays `$`, the digits
 * follow the language (DE `0,0076 $`, EN `$0.0076`). Four places below a cent, two from a cent on.
 */
export function formatUsdIn(usd: number, lang: 'de' | 'en'): string {
	const places = usd !== 0 && Math.abs(usd) < 0.01 ? 4 : 2;
	return new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-US', {
		style: 'currency',
		currency: 'USD',
		currencyDisplay: 'narrowSymbol',
		minimumFractionDigits: places,
		maximumFractionDigits: places,
	}).format(usd);
}

/** A cost as a page in that language shows it: `-` where there is none, else as `formatUsdIn`. */
export function formatCostIn(usd: number | null | undefined, lang: 'de' | 'en'): string {
	if (usd === null || usd === undefined || usd === 0) return '-';
	return formatUsdIn(usd, lang);
}

/** A count with the digit groups of the page's language (DE `57.701`, EN `57,701`). */
export function formatCountIn(n: number, lang: 'de' | 'en'): string {
	return new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-US').format(n);
}

/** Milliseconds as seconds with one place, in the page's language (DE `2,4`, EN `2.4`), without the unit. */
export function formatSecondsIn(ms: number, lang: 'de' | 'en'): string {
	return new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-US', {
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	}).format(ms / 1000);
}

/** A duration in the page's language: `-` where there is none, else ms, s or min (DE `15,3 s`, `1,0 min`; EN `15.3 s`). */
export function formatDurationIn(ms: number | null | undefined, lang: 'de' | 'en'): string {
	if (ms === null || ms === undefined || ms === 0) return '-';
	if (ms < 1000) return `${formatCountIn(Math.round(ms), lang)} ms`;
	if (ms < 60_000) return `${formatSecondsIn(ms, lang)} s`;
	return `${formatSecondsIn(ms / 60, lang)} min`;
}

/**
 * Cost formatting for integer-cents input (Dashboard / budget contexts).
 * Sub-integer-cent precision is lost on the wire, so we render '< $0.01'
 * instead of '$0.00' to signal "non-zero but rounded".
 *
 * - null/undefined → '-' (no-data)
 * - 0 → '$0.00' (real zero — explicit, not a sentinel)
 * - 0 < c < 1 → '< $0.01' (sub-cent rounded value)
 * - ≥ 1 cent → '$X.YY'
 */
export function formatCostCents(cents: number | null | undefined): string {
	if (cents === null || cents === undefined) return '-';
	if (cents === 0) return '$0.00';
	if (cents < 1) return '< $0.01';
	const d = Math.floor(cents / 100);
	const r = (cents % 100).toString().padStart(2, '0');
	return `$${d}.${r}`;
}

/** Duration formatting: ms → human-readable. */
export function formatDuration(ms: number | null | undefined): string {
	if ((ms === null || ms === undefined) || ms === 0) return '-';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${(ms / 60_000).toFixed(1)}m`;
}

/** Shorten model IDs for display: strip provider prefix + date suffix. */
export function shortModel(id: string): string {
	return id.replace(/^(anthropic|openai|google)[./]/, '').replace(/-\d{8}$/, '');
}
