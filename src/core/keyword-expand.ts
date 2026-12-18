/**
 * The mechanics of a fan-out run (`keyword_expand`): which further terms a response of an expansion
 * endpoint brings back, and which terms the next round sends.
 *
 * A further term is text a third party wrote. It is taken only as the catalog match would build it
 * (`buildCatalogForm`), and only when that form is one a request may carry: anything else, a web
 * address among it, is dropped. What is kept is never shown to the model. It becomes a candidate on
 * the card, which only the owner sees, and it may be sent in a later round of the same run.
 *
 * The next round is picked by a rule the owner decided with the card, never by the model: decided
 * terms not sent yet come first, then candidates, either the most searched first (`top_volume`) or
 * only those sharing a word with a decided term (`word_match`). A tie goes by the canonical order of
 * catalog forms, so the same answers always give the same round.
 */
import { buildDataForSeoTask, LABS_LIMIT, type DataForSeoEndpointId } from './dataforseo-endpoints.js';
import type { KeywordCardParams, KeywordFanoutEndpoint, KeywordFanoutRule } from './keyword-cards.js';
import { buildCatalogForm, CATALOG_TERMS_MAX, compareCatalogForms, sendableCatalogForm } from './shop-catalog-terms.js';

/** Items read from one result; a longer list is read up to here. */
export const KEYWORD_EXPAND_MAX_ITEMS = 1000;

/**
 * Requests one round sends at most: the endpoints that take one term per request send one for each
 * term, and a round sends at most CATALOG_TERMS_MAX terms (the bound on `perRound`, keyword-cards.ts).
 * An endpoint that takes a list sends fewer.
 */
export const KEYWORD_EXPAND_ROUND_POSTS_MAX = CATALOG_TERMS_MAX;

/**
 * Terms a real answer holds at most: the `limit` every request of an expansion endpoint carries
 * (LABS_LIMIT, dataforseo-endpoints.ts) plus the seed itself, which keyword_suggestions returns as
 * an item with `include_seed_keyword` (related_keywords returns it at depth 0, which is not read).
 */
export const KEYWORD_EXPAND_ANSWER_TERMS_MAX = LABS_LIMIT + 1;

/**
 * Further terms read from all answers of one round together, known ones included. A round of real
 * answers stays below it; an answer longer than a real one can make a round reach it, and the round
 * takes no further terms after that.
 */
export const KEYWORD_EXPAND_ROUND_READ_MAX = KEYWORD_EXPAND_ROUND_POSTS_MAX * KEYWORD_EXPAND_ANSWER_TERMS_MAX;

/** A further term a response brought back, as the form a request may carry, with its monthly searches when the response gave a usable number. */
export interface ExpandFound {
  readonly form: string;
  readonly searchVolume: number | null;
}

function record(v: unknown): Readonly<Record<string, unknown>> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function own(o: Readonly<Record<string, unknown>> | null, key: string): unknown {
  return o !== null && Object.hasOwn(o, key) ? o[key] : undefined;
}

function list(v: unknown): readonly unknown[] {
  return Array.isArray(v) ? v.slice(0, KEYWORD_EXPAND_MAX_ITEMS) : [];
}

function volumeOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e12 ? v : null;
}

/**
 * `term` as the form a later round could send, or null: built like a catalog form, of the grammar a
 * built form has, and accepted by the request builder of `endpoint` (no web address, no operator).
 *
 * The term is asked as it came, too: building a form splits at dots, so a web address would come
 * out as plain words ("shop example com") that no longer look like one. A term the request builder
 * refuses as it came is dropped, whatever its form would be.
 */
export function expandFormOf(endpoint: DataForSeoEndpointId, term: unknown, where: Pick<KeywordCardParams, 'locationCode' | 'languageCode'>): string | null {
  if (typeof term !== 'string') return null;
  const ask = (t: string): boolean => buildDataForSeoTask(endpoint, { terms: [t], locationCode: where.locationCode, languageCode: where.languageCode }).ok;
  if (!ask(term)) return null;
  const form = buildCatalogForm(term);
  return sendableCatalogForm(form) && ask(form) ? form : null;
}

/**
 * The further terms one response of `endpoint` holds, each once, in the order they came. A response
 * that is not a successful answer holds none. The status checks of the numbers' parser have
 * already run on it; nothing here reads more than the term and its monthly searches.
 */
export function expandFoundIn(endpoint: KeywordFanoutEndpoint, response: unknown, where: Pick<KeywordCardParams, 'locationCode' | 'languageCode'>): ExpandFound[] {
  const task = record(list(own(record(response), 'tasks'))[0]);
  const res = record(list(own(task, 'result'))[0]);
  const found = new Map<string, number | null>();
  const take = (term: unknown, info: Readonly<Record<string, unknown>> | null): void => {
    const form = expandFormOf(endpoint, term, where);
    if (form === null) return;
    const volume = volumeOf(own(info, 'search_volume'));
    const before = found.get(form);
    if (before === undefined) found.set(form, volume);
    else if (volume !== null && (before === null || volume > before)) found.set(form, volume);
  };
  for (const item of list(own(res, 'items'))) {
    const it = record(item);
    if (endpoint === 'related_keywords') {
      // The seed itself comes back at depth 0; the related terms below it.
      const depth = own(it, 'depth');
      if (typeof depth !== 'number' || depth < 1) continue;
      const data = record(own(it, 'keyword_data'));
      take(own(data, 'keyword'), record(own(data, 'keyword_info')));
    } else {
      take(own(it, 'keyword'), record(own(it, 'keyword_info')));
    }
  }
  return [...found].map(([form, searchVolume]) => ({ form, searchVolume }));
}

/** The words of a built form: it holds lower case words joined by one space or one dash. */
function wordsOf(form: string): string[] {
  return form.split(/[ -]/u).filter((w) => w !== '');
}

export interface ExpandPickInput {
  readonly rule: KeywordFanoutRule;
  readonly perRound: number;
  /** The decided forms, in the card's order. */
  readonly decided: readonly string[];
  /** The candidates the card holds now, in the card's order. */
  readonly candidates: readonly string[];
  /** Every form a round of this run sent already. */
  readonly sent: ReadonlySet<string>;
  /** Monthly searches seen for a form in this run's answers. */
  readonly volume: ReadonlyMap<string, number | null>;
}

/**
 * The terms of the next round, at most `perRound`: decided terms not sent yet, in the card's order,
 * then candidates not sent yet, picked by the rule. Empty when nothing is left to send.
 */
export function pickExpandRound(input: ExpandPickInput): string[] {
  const out: string[] = [];
  for (const f of input.decided) {
    if (out.length >= input.perRound) return out;
    if (!input.sent.has(f)) out.push(f);
  }
  let pool = input.candidates.filter((f) => !input.sent.has(f) && !out.includes(f));
  if (input.rule === 'word_match') {
    const decidedWords = new Set(input.decided.flatMap(wordsOf));
    pool = pool.filter((f) => wordsOf(f).some((w) => decidedWords.has(w))).sort(compareCatalogForms);
  } else {
    const vol = (f: string): number => input.volume.get(f) ?? -1;
    pool = [...pool].sort((a, b) => vol(b) - vol(a) || compareCatalogForms(a, b));
  }
  for (const f of pool) {
    if (out.length >= input.perRound) break;
    out.push(f);
  }
  return out;
}
