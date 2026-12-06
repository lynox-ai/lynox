// Which numbers and measures a bulk target's new text states that nothing the run read carries.
//
// A text the planner or the judge writes may state a fact the product does not have: a volume, a
// size, a share. The preview marks each number or measure of a changed text field that stands
// neither in the target's before-image nor in what the preview read of the target (its whole
// read, kept as the set of numbers it holds, never as text). Deterministic and plain: a mark says
// "lynox read this nowhere", not "this is wrong". A conversion ("1,5 l" written as "1500 ml") is
// marked too; the page says that such a mark may be right.
//
// Words (a material, a colour) are not read here: which word is a claim cannot be told without a
// list per language, and a mark that is mostly wrong teaches the owner to ignore the right one.

import { htmlTextsOfTree } from './bulk-html.js';
import { readWithinBounds } from './html-tree.js';

/** Units a measure may carry, lower case, longest first so `ml` is not read as `m`. Each maps to
 *  the form it is compared in. */
const UNITS: ReadonlyArray<readonly [string, string]> = [
  ['liter', 'l'], ['litre', 'l'], ['stück', 'stk'], ['stk', 'stk'], ['pcs', 'stk'],
  ['mah', 'mah'], ['kwh', 'kwh'], ['kw', 'kw'],
  ['ml', 'ml'], ['cl', 'cl'], ['dl', 'dl'], ['mm', 'mm'], ['cm', 'cm'], ['km', 'km'], ['kg', 'kg'], ['mg', 'mg'],
  ['°c', '°c'], ['%', '%'], ['l', 'l'], ['m', 'm'], ['g', 'g'], ['w', 'w'], ['v', 'v'],
];
const UNIT_FORM = new Map(UNITS);

/** A number: digits of any script, grouped by `.`, `,` or `'`; then, after blanks (a no-break space
 *  and its HTML references included), an optional unit. Not inside a word or a longer number: no
 *  letter, digit or separator before it, and no letter or digit after the number or its unit. */
const NUMBER_RE = new RegExp(
  String.raw`(?<![\p{L}\p{Nd}.,'])(\p{Nd}+(?:[.,']\p{Nd}+)*)` +
  String.raw`(?:(?:\s|&nbsp;|&#160;|&#x[aA]0;)*(${UNITS.map(([u]) => u).join('|')}))?` +
  String.raw`(?![\p{L}\p{Nd}])`,
  'giu',
);

/** A number or measure as it is compared: digits folded to ASCII, a comma as the decimal point, the
 *  grouping apostrophe dropped, the unit in its compared form (`""` for none). */
export interface NumberToken { value: string; unit: string }

/** Where a token stands in a text, by UTF-16 offset, end excluded. */
export interface TokenAt extends NumberToken { start: number; end: number }

function fold(digits: string): string {
  return digits.normalize('NFKC').replace(/'/g, '').replace(/,/g, '.');
}

/** The numbers and measures `text` holds, in order, where they stand. */
export function numbersIn(text: string): TokenAt[] {
  const out: TokenAt[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const unit = m[2] === undefined ? '' : UNIT_FORM.get(m[2].toLowerCase()) ?? '';
    out.push({ value: fold(m[1]!), unit, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** The key a token is kept and compared by: `value|unit`. */
export function tokenKey(t: NumberToken): string {
  return `${t.value}|${t.unit}`;
}

/** `text` with every `<…>` (a `<` without its `>` is text, as in "<20 CHF") and every character reference but a no-break space blanked out, length
 *  kept, so offsets still point into `text`. A reference is read by the parser instead
 *  ({@link keysOf}): `&#53;` is a 5 on the page, not the number 53. */
function outsideTags(text: string): string {
  return text
    .replace(/<[^<>]*>/g, (tag) => ' '.repeat(tag.length))
    .replace(/&(?!nbsp;|#160;|#x[aA]0;)[#\w]{1,32};/g, (ref) => ' '.repeat(ref.length));
}

/** The tokens of a text as a reader of the page meets them. An HTML text is read as the parser
 *  reads it (references resolved, so `&#53; l` counts as `5 l`), and as written outside its tags,
 *  so a value past the reading bounds still counts. */
function keysOf(text: string, html: boolean): Set<string> {
  const keys = new Set<string>();
  const add = (s: string): void => { for (const t of numbersIn(s)) keys.add(tokenKey(t)); };
  if (!html) { add(text); return keys; }
  add(outsideTags(text));
  // The parser's reading adds only a number written in a way the text outside the tags hides (a
  // reference): its text nodes split "<b>20</b> cm" in two, and that 20 is the 20 cm read above.
  const tree = readWithinBounds(text);
  if (tree === null) return keys;
  const seen = new Set([...keys].map((k) => k.slice(0, k.indexOf('|'))));
  for (const s of htmlTextsOfTree(tree)) for (const t of numbersIn(s)) if (!seen.has(t.value)) keys.add(tokenKey(t));
  return keys;
}

/** Parts of a field name that say its numbers are no measure of the product: an id, a date or time,
 *  a stock count. A number without a unit in such a field (an id 250, a time 09:30) would otherwise
 *  stand behind any measure of that value ("250 ml"), and a made-up measure would count as read.
 *  A heuristic over the names shops and APIs use; a number with a unit there still counts. */
export const NO_BARE_PARTS: readonly string[] = ['id', 'date', 'time', 'at', 'sku', 'stock', 'qty'];

/** Whether a field's numbers without a unit stand behind no measure ({@link NO_BARE_PARTS}). The
 *  name is split at `_`, `-`, blanks and camel case, so `product_id`, `createdAt` and `date_modified`
 *  match and `width` or `hidden` do not; `timestamp`, `datetime` and `stock_quantity` match by their
 *  first part. */
export function coversNoBare(name: string): boolean {
  const parts = name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z\d]+/);
  return parts.some((p) => NO_BARE_PARTS.includes(p) || p.startsWith('time') || p.startsWith('date') || p.endsWith('time'));
}

/** The most tokens kept of one read. Past it the rest is dropped: a number then counts as read
 *  nowhere and is marked, never the other way round. */
export const SOURCE_TOKENS_MAX = 4000;

/** Every number and measure a target's read holds, in any field, nested or not, as sorted keys.
 *  A string that may be HTML is read both as text and as markup; a JSON number counts without a
 *  unit. Kept beside the before-image as what the preview read, never as text. */
export function sourceTokensOf(read: unknown): string[] {
  const keys = new Set<string>();
  const walk = (v: unknown, depth: number, noBare: boolean): void => {
    if (keys.size >= SOURCE_TOKENS_MAX || depth > 32) return;
    if (typeof v === 'string') {
      for (const k of keysOf(v, /[<&]/.test(v))) if (!(noBare && k.endsWith('|'))) keys.add(k);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      if (!noBare) for (const t of numbersIn(String(v))) keys.add(tokenKey(t));
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1, noBare);
    } else if (v !== null && typeof v === 'object') {
      // A key is a name, not a value the product has: it carries nothing.
      for (const [k, x] of Object.entries(v)) walk(x, depth + 1, noBare || coversNoBare(k));
    }
  };
  walk(read, 0, false);
  return [...keys].sort().slice(0, SOURCE_TOKENS_MAX);
}

/** Whether a source of keys carries a token: the same value and unit, the value without a unit
 *  (a bare "40" in the data stands behind "40 cm"), or, for a token without one, the value under
 *  any unit. */
function carried(t: NumberToken, source: ReadonlySet<string>, bareValues: ReadonlySet<string>): boolean {
  if (source.has(tokenKey(t)) || source.has(`${t.value}|`)) return true;
  return t.unit === '' && bareValues.has(t.value);
}

/** Whether a field's value is read as markup: one of the run's HTML fields, or a value that holds
 *  a tag or a reference. The same on both sides, so a value left as it was never states a number
 *  its before-image did not. */
function isHtml(field: string, value: string, htmlFields: readonly string[]): boolean {
  return htmlFields.includes(field) || /[<&]/.test(value);
}

/** The most marked places one field names. The count is never cut. */
export const UNSOURCED_SPANS_MAX = 100;

/** One changed text field's numbers and measures read nowhere. `spans`: every place one stands in
 *  the value as the page shows it (UTF-16 offsets into the raw value, end excluded), repeated ones
 *  included, at most {@link UNSOURCED_SPANS_MAX}. `claims`: the distinct ones, `value|unit`. */
export interface FieldUnsourced {
  field: string;
  spans: [number, number][];
  claims: string[];
}

/**
 * Per changed text field of a target's after-state, the numbers and measures it states that
 * neither its before-image nor the target's read (`source`, from {@link sourceTokensOf}; null when
 * the run kept none) carry. A field the run leaves as it is, or one that is not text, is not read; nor
 * is one without a letter: a value that is only a number ("14.00") is a value the owner sets, not a
 * statement about the product. `field` is `''` for a target whose value is one text. `htmlFields`:
 * the run's HTML fields, read as markup.
 */
export function targetUnsourced(prior: unknown, after: unknown, source: readonly string[] | null, htmlFields: readonly string[] = []): FieldUnsourced[] {
  const known = new Set(source ?? []);
  // Every field of the before-image is a source for every field of the after-state: a size the old
  // description named may move into the new title.
  const priorFields = prior !== null && typeof prior === 'object' && !Array.isArray(prior)
    ? Object.entries(prior as Record<string, unknown>) : [['', prior] as const];
  for (const [f, v] of priorFields) {
    if (typeof v !== 'string') continue;
    for (const k of keysOf(v, isHtml(f, v, htmlFields))) if (!(coversNoBare(f) && k.endsWith('|'))) known.add(k);
  }
  const bare = new Set([...known].map((k) => k.slice(0, k.indexOf('|'))));
  const one = (field: string, before: unknown, next: unknown): FieldUnsourced[] => {
    if (typeof next !== 'string' || next === before || !/\p{L}/u.test(next)) return [];
    // Only a number that stands at a place of the text as the page shows it: one in an attribute
    // or written as a reference would be counted where no mark can stand.
    const found = numbersIn(isHtml(field, next, htmlFields) ? outsideTags(next) : next).filter((t) => !carried(t, known, bare));
    if (found.length === 0) return [];
    const claims = [...new Set(found.map(tokenKey))];
    const spans = found.slice(0, UNSOURCED_SPANS_MAX).map((t): [number, number] => [t.start, t.end]);
    return [{ field, spans, claims: claims.sort() }];
  };
  if (after === null || typeof after !== 'object' || Array.isArray(after)) return one('', prior, after);
  const was = prior !== null && typeof prior === 'object' && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
  return Object.keys(after).sort().flatMap((field) => one(field, was[field], (after as Record<string, unknown>)[field]));
}

/** How many distinct numbers and measures a target states that nothing it read carries: the
 *  number its chip shows, whatever the spans were cut to. */
export function unsourcedCount(fields: readonly FieldUnsourced[]): number {
  return new Set(fields.flatMap((f) => f.claims)).size;
}
