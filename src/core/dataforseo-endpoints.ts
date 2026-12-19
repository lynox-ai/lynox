/**
 * The fixed list of DataForSEO endpoints a shop chat may ask, and how a request to one is built.
 *
 * Nothing here is chosen by the model. An endpoint is a key of `DATAFORSEO_ENDPOINTS`; the request
 * body is built from search terms, a location code and a language code, and from nothing else. Every
 * endpoint on the list takes search terms as its subject. An endpoint that takes a domain, a URL or a
 * company as its target (keywords for a site, ranked keywords, competitors, backlinks, on-page,
 * content or business data) is not on the list, and adding one is a decision of its own, not an edit
 * here.
 *
 * Fields the documentation offers but this module never sends: `tag` (free text the provider echoes
 * back), `filters` and `order_by` (expressions), `target`, `url`, `se_domain`, `search_param` and
 * `remove_from_url` (a domain or a URL), and `include_clickstream_data` (doubles the price).
 *
 * The text fields of a response (a SERP item's `title`, `url` and `description`) are written by
 * third parties. This module only drops fields; whoever shows a response to the model marks it as
 * untrusted.
 *
 * Sources, read 2026-12-14: the endpoint pages under https://docs.dataforseo.com/v3/ named in each
 * entry's `doc`, and the price pages named in `price.source`.
 */

/** The API host. A request built here goes to this host and no other. */
export const DATAFORSEO_HOST = 'api.dataforseo.com';

export type DataForSeoEndpointId =
  | 'search_volume'
  | 'serp_organic'
  | 'related_keywords'
  | 'keyword_suggestions'
  | 'keyword_ideas';

/** How an endpoint takes its terms: one term per task, or a list. */
type SeedShape =
  | { readonly kind: 'single'; readonly field: 'keyword'; readonly maxChars: number }
  | { readonly kind: 'list'; readonly field: 'keywords'; readonly maxTerms: number; readonly maxChars: number; readonly maxWords?: number };

export interface DataForSeoPrice {
  /** USD per task, live queue. */
  readonly perTaskUsd: number;
  /** USD per returned item, on top of the task price. 0 where the provider bills per task only. */
  readonly perItemUsd: number;
  readonly source: string;
  /** True where the price page applies a general rate to the endpoint without naming it. */
  readonly inferred: boolean;
}

export interface DataForSeoEndpoint {
  readonly path: string;
  readonly doc: string;
  readonly seed: SeedShape;
  /** Fixed settings the engine sends (numbers and switches); never taken from a caller. */
  readonly fixed: Readonly<Record<string, number | boolean>>;
  /** The item fields read from a response. Anything else in an item is dropped. */
  readonly itemFields: readonly string[];
  readonly price: DataForSeoPrice;
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const v of Object.values(value)) deepFreeze(v, seen);
    Object.freeze(value);
  }
  return value;
}

const LABS_PRICE_SOURCE = 'https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api';
/** Keyword Suggestions and Keyword Ideas carry the term and its data at the top of an item. */
const LABS_ITEM_FIELDS = ['keyword', 'keyword_info'] as const;
/** Billed items per Labs task: the engine always asks for this many and prices for this many. */
export const LABS_LIMIT = 100;

export const DATAFORSEO_ENDPOINTS: Readonly<Record<DataForSeoEndpointId, DataForSeoEndpoint>> = deepFreeze({
  search_volume: {
    path: '/v3/keywords_data/google_ads/search_volume/live',
    doc: 'https://docs.dataforseo.com/v3/keywords_data/google_ads/search_volume/live/',
    seed: { kind: 'list', field: 'keywords', maxTerms: 1000, maxChars: 80, maxWords: 10 },
    fixed: {},
    itemFields: ['keyword', 'search_volume', 'competition', 'competition_index', 'cpc', 'low_top_of_page_bid', 'high_top_of_page_bid', 'monthly_searches'],
    price: { perTaskUsd: 0.09, perItemUsd: 0, source: 'https://dataforseo.com/pricing/keywords-data/google-ads', inferred: false },
  },
  serp_organic: {
    path: '/v3/serp/google/organic/live/advanced',
    doc: 'https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/',
    seed: { kind: 'single', field: 'keyword', maxChars: 700 },
    // Ten results are one billed page; each further ten costs the base price again. A search
    // operator costs five times as much (see `SERP_OPERATOR_FACTOR`).
    fixed: { depth: 10 },
    itemFields: ['type', 'rank_group', 'rank_absolute', 'title', 'url', 'description', 'domain'],
    price: { perTaskUsd: 0.002, perItemUsd: 0, source: 'https://dataforseo.com/pricing/google-serp/google-organic-serp-api', inferred: false },
  },
  related_keywords: {
    path: '/v3/dataforseo_labs/google/related_keywords/live',
    doc: 'https://docs.dataforseo.com/v3/dataforseo_labs/google/related_keywords/live/',
    seed: { kind: 'single', field: 'keyword', maxChars: 700 },
    fixed: { depth: 1, limit: LABS_LIMIT },
    // Here the term and its data sit under `keyword_data`; only `depth` and `related_keywords` are
    // at the top of an item.
    itemFields: ['keyword_data', 'depth', 'related_keywords'],
    price: { perTaskUsd: 0.012, perItemUsd: 0.00012, source: LABS_PRICE_SOURCE, inferred: false },
  },
  keyword_suggestions: {
    path: '/v3/dataforseo_labs/google/keyword_suggestions/live',
    doc: 'https://docs.dataforseo.com/v3/dataforseo_labs/google/keyword_suggestions/live/',
    seed: { kind: 'single', field: 'keyword', maxChars: 700 },
    // The seed's own data comes back only with `include_seed_keyword`; without it the term the
    // owner chose has no numbers here. Whether the seed is billed as an item is not documented, so
    // the cost bound counts it as one (`maxDataForSeoTaskUsd`).
    fixed: { limit: LABS_LIMIT, include_seed_keyword: true },
    itemFields: [...LABS_ITEM_FIELDS],
    price: { perTaskUsd: 0.012, perItemUsd: 0.00012, source: LABS_PRICE_SOURCE, inferred: true },
  },
  keyword_ideas: {
    path: '/v3/dataforseo_labs/google/keyword_ideas/live',
    doc: 'https://docs.dataforseo.com/v3/dataforseo_labs/google/keyword_ideas/live/',
    seed: { kind: 'list', field: 'keywords', maxTerms: 200, maxChars: 700 },
    fixed: { limit: LABS_LIMIT },
    itemFields: [...LABS_ITEM_FIELDS],
    price: { perTaskUsd: 0.012, perItemUsd: 0.00012, source: LABS_PRICE_SOURCE, inferred: true },
  },
});

export interface DataForSeoTaskInput {
  readonly terms: readonly string[];
  readonly locationCode: number;
  readonly languageCode: string;
}

export type DataForSeoBuildResult =
  | { readonly ok: true; readonly url: string; readonly body: readonly [Readonly<Record<string, unknown>>] }
  | { readonly ok: false; readonly reason: string };

/** True when `id` names an endpoint on the list (an own key, so `__proto__` and the like are not). */
export function isDataForSeoEndpointId(id: string): id is DataForSeoEndpointId {
  return Object.hasOwn(DATAFORSEO_ENDPOINTS, id);
}

// Format characters (zero-width and direction marks) could hide a dot from the checks below.
const FORMAT_CHAR = /\p{Cf}/u;
// Combining marks are dropped before the address check, so a mark on a dot or in a TLD hides nothing.
const COMBINING_MARK = /\p{M}/gu;
// Dots that read as a dot, mapped before the address check so it names the right reason: middle dot,
// Syriac, one-dot leader, small, ideographic, fullwidth and halfwidth full stops (NFKC folds some of
// them already; the allowed set refuses the rest in any case).
const DOT_LOOKALIKE = /[\u00B7\u0701\u2024\uFE52\u3002\uFF0E\uFF61]/gu;
// A term that names a place on the web rather than a search: a scheme, an address, `www.`, a dotted
// host (any script, also before punctuation), a punycode label, an IPv4 address or `localhost`.
// Catalog text such as "Gr.XL" or "Art.Nr" is refused too: a refusal costs a term, a pass could
// carry an address. A dot in a number ("2.5 kg") and a slash in a size ("60/30") stay allowed, and
// so does a bare number, which is also a search term ("10000"); whether a term may be sent at all is
// decided by the catalog match of the caller, not here.
const WEB_TARGET = /:\/\/|@|(?:^|\s)www\.|[\p{L}\p{N}-]\.\p{L}{2,}(?![\p{L}\p{N}-])|\bxn--|\b\d{1,3}(?:\.\d{1,3}){3}\b|\blocalhost\b/iu;
// The characters a term may hold once folded: letters, marks, digits, the plain space and
// - ' & . , / + :. Everything else is refused, among it `%` (the provider decodes `%XX`), brackets,
// quotes, control characters and colon lookalikes NFKC does not fold. A list of what is allowed ends
// the class; a list of what is refused would only end the next shape of it.
const ALLOWED_TERM = /^[\p{L}\p{M}\p{N} \-'&.,/+:]+$/u;
// The search operators the SERP price page lists, plus `related` and `cache`, behind any non-letter
// and directly before the next word. The list only words the refusal; the cost bound does not rely
// on it (see `maxDataForSeoTaskUsd`). "Info: inkl. Versand" and "Artikel-ID: 4711" pass.
const SEARCH_OPERATOR = /(?<![\p{L}\p{N}])(?:site|inurl|intitle|intext|filetype|link|define|id|info|inanchor|allinurl|allintitle|allintext|allinanchor|related|cache)\s*:(?!\s)/iu;
/** The SERP price multiplier for one search operator. A term holds at most one colon, so at most one operator. */
export const SERP_OPERATOR_FACTOR = 5;
const LANGUAGE_CODE = /^[a-z]{2}$/;
const MAX_LOCATION_CODE = 9_999_999;

/**
 * The countries an owner may set for keyword searches, as DataForSEO location codes (2000 plus the
 * ISO 3166 numeric code). A closed list: the card names each of them, so nothing it cannot name is set.
 */
export const KEYWORD_LOCATION_CODES = [2040, 2056, 2250, 2276, 2380, 2438, 2442, 2528, 2724, 2756, 2826, 2840] as const;
/** The languages an owner may set for keyword searches. */
export const KEYWORD_LANGUAGE_CODES = ['de', 'en', 'es', 'fr', 'it', 'nl'] as const;
export type KeywordLocationCode = (typeof KEYWORD_LOCATION_CODES)[number];
export type KeywordLanguageCode = (typeof KEYWORD_LANGUAGE_CODES)[number];

/**
 * Whether `value` is keyword settings an owner may set: exactly a location code and a language code
 * from the lists above, nothing else. The config route refuses anything else, and the engine treats
 * a stored value that fails it (a code a later version no longer lists) as not set; the config
 * loader only checks the shape, so such a value never drops the rest of the stored config.
 */
export function isKeywordSettingsValue(value: unknown): value is { location_code: KeywordLocationCode; language_code: KeywordLanguageCode } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('location_code') || !keys.includes('language_code')) return false;
  const v = value as Record<string, unknown>;
  return (KEYWORD_LOCATION_CODES as readonly unknown[]).includes(v['location_code'])
    && (KEYWORD_LANGUAGE_CODES as readonly unknown[]).includes(v['language_code']);
}

/** The form every check reads: compatibility forms folded (fullwidth colon and digits, some dots). */
function normalizedTerm(term: string): string {
  return term.normalize('NFKC');
}

function termProblem(term: string, seed: SeedShape): string | null {
  if (term.length === 0) return 'an empty term';
  if (term.length > seed.maxChars) return `a term longer than ${seed.maxChars} characters`;
  if (seed.kind === 'list' && seed.maxWords !== undefined && term.split(/\s+/).length > seed.maxWords) {
    return `a term with more than ${seed.maxWords} words`;
  }
  if (FORMAT_CHAR.test(term)) return 'a term with invisible characters';
  const n = normalizedTerm(term);
  const forAddress = n.replace(COMBINING_MARK, '').replace(DOT_LOOKALIKE, '.').replace(/\s+\./g, '.');
  if (WEB_TARGET.test(forAddress)) return 'a term that names a web address';
  if (!ALLOWED_TERM.test(n)) return 'a term with a character outside the allowed set';
  if (n.split(':').length > 2) return 'a term with more than one colon';
  if (SEARCH_OPERATOR.test(n)) return 'a term with a search operator';
  return null;
}

/**
 * Build the one task a request to `id` carries. Returns a refusal instead of a body when the
 * endpoint, a term, the location or the language does not fit; nothing is trimmed silently.
 */
export function buildDataForSeoTask(id: string, input: DataForSeoTaskInput): DataForSeoBuildResult {
  if (!isDataForSeoEndpointId(id)) return { ok: false, reason: 'not an endpoint on the list' };
  const ep = DATAFORSEO_ENDPOINTS[id];
  const terms = input.terms.map((t) => t.trim());
  if (terms.length === 0) return { ok: false, reason: 'no terms' };
  if (ep.seed.kind === 'single' && terms.length !== 1) return { ok: false, reason: 'this endpoint takes one term per task' };
  if (ep.seed.kind === 'list' && terms.length > ep.seed.maxTerms) return { ok: false, reason: `more than ${ep.seed.maxTerms} terms` };
  for (const t of terms) {
    const problem = termProblem(t, ep.seed);
    if (problem !== null) return { ok: false, reason: problem };
  }
  if (!Number.isInteger(input.locationCode) || input.locationCode <= 0 || input.locationCode > MAX_LOCATION_CODE) {
    return { ok: false, reason: 'no valid location code' };
  }
  if (!LANGUAGE_CODE.test(input.languageCode)) return { ok: false, reason: 'no valid language code' };

  const task: Record<string, unknown> = {
    [ep.seed.field]: ep.seed.kind === 'single' ? terms[0] : terms,
    location_code: input.locationCode,
    language_code: input.languageCode,
    ...ep.fixed,
  };
  return { ok: true, url: `https://${DATAFORSEO_HOST}${ep.path}`, body: [Object.freeze(task)] };
}

/**
 * The most one task to `id` with `terms` can cost, from the fixed price table: the task price plus,
 * where the provider bills per item, the fixed number of items the engine asks for. A SERP term with
 * any colon is priced as an operator search, whether or not the operator list above knows it, so no
 * unlisted operator can push a bill past this bound. A term `buildDataForSeoTask` accepts holds at
 * most one colon, so one operator charge is the worst case. An id that is not on the list costs Infinity,
 * so a budget check against it closes.
 */
export function maxDataForSeoTaskUsd(id: string, terms: readonly string[]): number {
  if (!isDataForSeoEndpointId(id)) return Number.POSITIVE_INFINITY;
  const { price, fixed } = DATAFORSEO_ENDPOINTS[id];
  // A requested seed is counted as one more item: the price page does not say it is free.
  const limit = typeof fixed['limit'] === 'number' ? fixed['limit'] : 0;
  const seed = fixed['include_seed_keyword'] === true ? 1 : 0;
  const items = price.perItemUsd > 0 ? (limit + seed) * price.perItemUsd : 0;
  const operator = id === 'serp_organic' && terms.some((t) => normalizedTerm(t).includes(':'));
  return price.perTaskUsd * (operator ? SERP_OPERATOR_FACTOR : 1) + items;
}

/** Keep only the listed fields of one response item. */
export function pickDataForSeoItem(id: string, item: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isDataForSeoEndpointId(id)) return out;
  for (const f of DATAFORSEO_ENDPOINTS[id].itemFields) {
    if (Object.hasOwn(item, f)) out[f] = item[f];
  }
  return out;
}
