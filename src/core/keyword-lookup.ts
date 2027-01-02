/**
 * What one decided keyword card sends to DataForSEO, and the numbers that come back from it.
 *
 * The requests are planned from the card alone: its decided catalog forms, in the order the card
 * holds them, and its endpoint, location and language. Nothing a model wrote takes part. A list
 * endpoint gets the forms as one list (in chunks of what it takes); a single-term endpoint gets one
 * request per form. When any form or setting does not build, nothing is planned: a card is sent
 * whole or not at all.
 *
 * A response is text written by the provider and, for the SERP and the suggestion endpoints, by
 * whoever wrote the pages it lists. None of that text reaches the caller. What comes back is a row
 * per decided form, keyed by the form as the card holds it (our own string, not one from the
 * response), and holding only numbers: each read by its field name from a fixed list, kept only
 * when it is a finite number of the expected range, and otherwise left `null`. Strings in the
 * response are read at two places only, and only to compare, never to copy:
 *   - an item's term against the forms this request sent, to find which form a number belongs to;
 *   - a SERP item's domain against the shop's own domains, to find the shop's own position.
 * Neither comparison lets a string into the result; a term or domain that matches nothing drops
 * the item.
 */
import { DATAFORSEO_ENDPOINTS, buildDataForSeoTask, maxDataForSeoTaskUsd, type DataForSeoEndpointId } from './dataforseo-endpoints.js';
import type { KeywordCardParams } from './keyword-cards.js';

/** One request of a card: the forms it carries and what goes on the wire. */
export interface KeywordLookupPost {
  readonly forms: readonly string[];
  readonly url: string;
  readonly body: readonly [Readonly<Record<string, unknown>>];
}

export type KeywordLookupPlan =
  | { readonly ok: true; readonly endpoint: DataForSeoEndpointId; readonly posts: readonly KeywordLookupPost[]; readonly maxUsd: number }
  | { readonly ok: false; readonly reason: string };

/** Every request a decided card makes, or the reason none is made. */
export function planKeywordLookup(params: KeywordCardParams, forms: readonly string[]): KeywordLookupPlan {
  if (forms.length === 0) return { ok: false, reason: 'no terms' };
  const ep = DATAFORSEO_ENDPOINTS[params.endpoint];
  const groups: string[][] = [];
  if (ep.seed.kind === 'single') {
    for (const f of forms) groups.push([f]);
  } else {
    for (let i = 0; i < forms.length; i += ep.seed.maxTerms) groups.push(forms.slice(i, i + ep.seed.maxTerms));
  }
  const posts: KeywordLookupPost[] = [];
  let maxUsd = 0;
  for (const group of groups) {
    const built = buildDataForSeoTask(params.endpoint, { terms: group, locationCode: params.locationCode, languageCode: params.languageCode });
    if (!built.ok) return { ok: false, reason: built.reason };
    // The body carries the forms as built; `buildDataForSeoTask` trims, and a built form has no
    // outer space, so the wire form is the card's form. Checked, so a change there cannot split them.
    const sent = built.body[0][ep.seed.field];
    const sentForms = Array.isArray(sent) ? sent : [sent];
    if (sentForms.length !== group.length || sentForms.some((s, i) => s !== group[i])) return { ok: false, reason: 'a term would be sent in another form than the card holds' };
    posts.push({ forms: Object.freeze([...group]), url: built.url, body: built.body });
    maxUsd += maxDataForSeoTaskUsd(params.endpoint, group);
  }
  return { ok: true, endpoint: params.endpoint, posts: Object.freeze(posts), maxUsd };
}

/**
 * The currency of `cpc`, given with every result that carries the numbers, so the model does not
 * take it from the location: the provider states cost per click in US dollars for every location.
 */
export const KEYWORD_CPC_CURRENCY = 'USD';

/** The sentence every result with the numbers carries about their money fields. */
export const KEYWORD_MONEY_NOTE =
  'cpc is in US dollars (cpcCurrency), whatever the location: give it in USD and do not convert it. The provider names no currency for lowTopOfPageBid and highTopOfPageBid: give them without a currency, and say once that the provider names none.';

/** The numbers known for one decided form. `null` where the response held no usable number. */
export interface KeywordNumbers {
  /** The form as the card holds it. */
  readonly term: string;
  /** Monthly searches (average). */
  readonly searchVolume: number | null;
  /** Cost per click, in USD. */
  readonly cpc: number | null;
  /** Google Ads competition, 0–100 (search volume endpoint). */
  readonly competitionIndex: number | null;
  /** Competition, 0–1 (DataForSEO Labs endpoints). */
  readonly competition: number | null;
  /** Top-of-page bid range. The provider names no currency for these two. */
  readonly lowTopOfPageBid: number | null;
  readonly highTopOfPageBid: number | null;
  /** The shop's own best organic position among the first results, or `null` when it is not there. */
  readonly serpPosition: number | null;
  /** How many suggestions the provider has for the form (Labs single-term endpoints); the suggestions themselves are not kept. */
  readonly suggestionsTotal: number | null;
}

type NumberField = Exclude<keyof KeywordNumbers, 'term'>;

const NUMBER_FIELDS: readonly NumberField[] = [
  'searchVolume', 'cpc', 'competitionIndex', 'competition', 'lowTopOfPageBid', 'highTopOfPageBid', 'serpPosition', 'suggestionsTotal',
];

/** What a number may be, per field: anything else is not a number of that field and is dropped. */
const RANGE: Readonly<Record<NumberField, { readonly max: number; readonly integer: boolean }>> = {
  searchVolume: { max: 1e12, integer: true },
  cpc: { max: 1e6, integer: false },
  competitionIndex: { max: 100, integer: true },
  competition: { max: 1, integer: false },
  lowTopOfPageBid: { max: 1e6, integer: false },
  highTopOfPageBid: { max: 1e6, integer: false },
  serpPosition: { max: 1000, integer: true },
  suggestionsTotal: { max: 1e12, integer: true },
};

/** Items read from one result; a longer list is read up to here. */
export const KEYWORD_LOOKUP_MAX_ITEMS = 1000;

function emptyRow(term: string): Record<keyof KeywordNumbers, string | number | null> {
  const row: Record<keyof KeywordNumbers, string | number | null> = { term } as Record<keyof KeywordNumbers, string | number | null>;
  for (const f of NUMBER_FIELDS) row[f] = null;
  return row;
}

/** `v` as a number of `field`, or `null`. Strings, booleans, objects and out-of-range numbers are not numbers. */
function numberOf(field: NumberField, v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  const r = RANGE[field];
  if (v > r.max || (r.integer && !Number.isInteger(v))) return null;
  return v;
}

function record(v: unknown): Readonly<Record<string, unknown>> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function own(o: Readonly<Record<string, unknown>> | null, key: string): unknown {
  return o !== null && Object.hasOwn(o, key) ? o[key] : undefined;
}

function list(v: unknown): readonly unknown[] {
  return Array.isArray(v) ? v.slice(0, KEYWORD_LOOKUP_MAX_ITEMS) : [];
}

/** Copies the listed numbers of `from` into `row` (output field ← response field). A field already set is kept. */
function takeNumbers(row: Record<string, string | number | null>, from: Readonly<Record<string, unknown>> | null, map: Readonly<Partial<Record<NumberField, string>>>): void {
  for (const [out, src] of Object.entries(map) as Array<[NumberField, string]>) {
    if (row[out] !== null) continue;
    row[out] = numberOf(out, own(from, src));
  }
}

const ADS_NUMBERS = {
  searchVolume: 'search_volume', cpc: 'cpc', competitionIndex: 'competition_index',
  lowTopOfPageBid: 'low_top_of_page_bid', highTopOfPageBid: 'high_top_of_page_bid',
} as const;
const LABS_NUMBERS = {
  searchVolume: 'search_volume', cpc: 'cpc', competition: 'competition',
  lowTopOfPageBid: 'low_top_of_page_bid', highTopOfPageBid: 'high_top_of_page_bid',
} as const;

/** The host as compared: lower case, without a trailing dot and without a leading `www.`. */
function comparableHost(h: string): string {
  const lower = h.toLowerCase().replace(/\.$/, '');
  return lower.startsWith('www.') ? lower.slice(4) : lower;
}

/** Why a response gave no numbers; the provider's own message is not kept (it is text it wrote). */
export type KeywordLookupResponseError = 'not_json' | 'status' | 'no_task';

export type KeywordLookupParse =
  | { readonly ok: true; readonly rows: readonly KeywordNumbers[] }
  | { readonly ok: false; readonly error: KeywordLookupResponseError; readonly statusCode: number | null };

/** The provider's status of success, at the top and per task. */
const STATUS_OK = 20000;

/**
 * A provider status as reported: one of its five-digit codes, or null. Checked like every number of
 * the answer, so whoever writes the answer cannot pass an arbitrary number through it.
 */
function statusCodeOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 10000 && v <= 59999 ? v : null;
}

/**
 * The numbers one response holds for the forms its request sent. `ownDomains` are the shop's own
 * hosts, used for the SERP position only. A form the response says nothing usable about keeps a row
 * of `null`s, so every sent form has exactly one row, in the order it was sent.
 */
export function parseKeywordLookupResponse(endpoint: DataForSeoEndpointId, sentForms: readonly string[], response: unknown, ownDomains: readonly string[]): KeywordLookupParse {
  const top = record(response);
  if (top === null) return { ok: false, error: 'not_json', statusCode: null };
  const topStatus = own(top, 'status_code');
  if (topStatus !== STATUS_OK) return { ok: false, error: 'status', statusCode: statusCodeOf(topStatus) };
  const task = record(list(own(top, 'tasks'))[0]);
  if (task === null) return { ok: false, error: 'no_task', statusCode: null };
  const taskStatus = own(task, 'status_code');
  if (taskStatus !== STATUS_OK) return { ok: false, error: 'status', statusCode: statusCodeOf(taskStatus) };

  const rows = new Map<string, Record<string, string | number | null>>();
  for (const f of sentForms) rows.set(f, emptyRow(f));
  // The row of the form an item names: looked up by equality, so only a form we sent can match.
  const rowFor = (term: unknown): Record<string, string | number | null> | undefined => (typeof term === 'string' ? rows.get(term) : undefined);
  const results = list(own(task, 'result'));

  if (endpoint === 'search_volume') {
    for (const item of results) {
      const it = record(item);
      const row = rowFor(own(it, 'keyword'));
      if (row !== undefined) takeNumbers(row, it, ADS_NUMBERS);
    }
  } else if (endpoint === 'serp_organic') {
    // One form per request: the position belongs to it without reading any term from the answer.
    const row = rows.get(sentForms[0]!);
    const domains = new Set(ownDomains.map(comparableHost));
    let best: number | null = null;
    for (const item of list(own(record(results[0]), 'items'))) {
      const it = record(item);
      if (own(it, 'type') !== 'organic') continue;
      const domain = own(it, 'domain');
      if (typeof domain !== 'string' || !domains.has(comparableHost(domain))) continue;
      const pos = numberOf('serpPosition', own(it, 'rank_group'));
      if (pos !== null && pos >= 1 && (best === null || pos < best)) best = pos;
    }
    if (row !== undefined) row['serpPosition'] = best;
  } else if (endpoint === 'related_keywords') {
    const res = record(results[0]);
    const row = rows.get(sentForms[0]!);
    if (row !== undefined) {
      row['suggestionsTotal'] = numberOf('suggestionsTotal', own(res, 'total_count'));
      for (const item of list(own(res, 'items'))) {
        const it = record(item);
        if (own(it, 'depth') !== 0) continue;
        const data = record(own(it, 'keyword_data'));
        if (rowFor(own(data, 'keyword')) !== row) continue;
        takeNumbers(row, record(own(data, 'keyword_info')), LABS_NUMBERS);
      }
    }
  } else if (endpoint === 'keyword_suggestions') {
    const res = record(results[0]);
    const row = rows.get(sentForms[0]!);
    if (row !== undefined) {
      row['suggestionsTotal'] = numberOf('suggestionsTotal', own(res, 'total_count'));
      const seed = record(own(res, 'seed_keyword_data'));
      if (rowFor(own(seed, 'keyword')) === row) takeNumbers(row, record(own(seed, 'keyword_info')), LABS_NUMBERS);
    }
  } else {
    // keyword_ideas: a list of ideas for all seeds together; a seed has numbers only where it is itself an idea.
    for (const item of list(own(record(results[0]), 'items'))) {
      const it = record(item);
      const row = rowFor(own(it, 'keyword'));
      if (row !== undefined) takeNumbers(row, record(own(it, 'keyword_info')), LABS_NUMBERS);
    }
  }

  const out: KeywordNumbers[] = [];
  for (const f of sentForms) {
    const r = rows.get(f)!;
    const row = { term: f } as Record<string, string | number | null>;
    for (const nf of NUMBER_FIELDS) row[nf] = r[nf] ?? null;
    out.push(Object.freeze(row) as unknown as KeywordNumbers);
  }
  return { ok: true, rows: out };
}
