/**
 * The source check of a judged field the rule declares literal (`JudgeRule.literal`): a value the
 * judge writes there must stand in the context it read, word for word after normalising. A fact
 * such as a weight, a material or a colour is taken from the product's own data or not at all.
 *
 * What counts as standing there:
 * - Text: the context's texts with their markup removed, Unicode NFC, format characters (soft
 *   hyphen, zero-width space) removed, case folded and whitespace collapsed; the value, normalised
 *   the same way, occurs bounded by a non-letter, non-digit character (or an end) on both sides.
 *   "Holz" does not stand in "Holzkiste". The value itself must be plain text: it is written as
 *   the judge gave it, so a value with markup in it is never found, and nor is one without a
 *   letter or a digit, nor one with a format character. The context is read twice, every element
 *   joining its neighbours and every element a word apart, and the value must stand in both
 *   readings; struck-through text is not read. A text the context was cut in ends before its
 *   last, cut word. A value starting with a digit does not stand after a minus.
 * - A number: a number token of the context denotes the same value; a number value of the context
 *   is compared as it is. A token is digits, optionally joined by single `.`, `,`, `'`, `’` or a
 *   space-like grouping. Without a separator it is an integer; with one `.` or `,` followed by other
 *   than three digits it is a decimal, the separator read as the decimal point. One separator
 *   followed by exactly three digits ("1.000", "1,000"), any apostrophe or space grouping
 *   ("1'250", "1 000") and a token with more than one separator denote nothing: an unclear number
 *   in the source writes nothing. A minus directly before a token makes it negative; an exponent
 *   ("1.25e-7") denotes nothing.
 * - A boolean never stands anywhere: it is not a word of the source.
 *
 * It never throws: the check runs after a paid call, and a value it cannot read is not found.
 */

import { parseFragment, defaultTreeAdapter, html as p5 } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;

/** The mark a context text cut to its limit ends with, as sent to the judge. */
export const CONTEXT_CUT = '[…]';

/** Elements whose content is not text the reader sees, or not as valid: struck-through text is not. */
const NOT_TEXT = new Set(['script', 'style', 'template', 'noscript', 's', 'strike', 'del']);

/**
 * How an element's text meets the text around it: `join` reads every element as inside a line,
 * `split` every element as a word apart. Neither is right for every element ("12<sup>1</sup>" is
 * not 121, "Mitternachts<wbr>blau" is one word), so a value counts only if it stands in the
 * context read both ways: a wrong reading can only leave a value unwritten.
 */
type Reading = 'join' | 'split';

function textOfMarkup(value: string, reading: Reading): string {
  if (!value.includes('<') && !value.includes('&')) return value;
  try {
    const div = defaultTreeAdapter.createElement('div', p5.NS.HTML, []);
    const root = parseFragment(div, value, { scriptingEnabled: true });
    const out: string[] = [];
    const walk = (n: Node): void => {
      if (n.nodeName === '#text') {
        out.push((n as DefaultTreeAdapterTypes.TextNode).value);
        return;
      }
      if (NOT_TEXT.has(n.nodeName)) return;
      if (!('childNodes' in n)) return;
      const apart = reading === 'split' && n.nodeName !== '#document-fragment';
      if (apart) out.push(' ');
      for (const c of n.childNodes) walk(c);
      if (apart) out.push(' ');
    };
    walk(root);
    return out.join('');
  } catch {
    return '';
  }
}

/** A context text as far as it was read whole: a cut text loses its mark and its last, cut word. */
function uncut(text: string): string {
  if (!text.endsWith(CONTEXT_CUT)) return text;
  const kept = text.slice(0, -CONTEXT_CUT.length);
  return kept.replace(/\S*$/u, '');
}

/** Every text of a context value: a text, or the texts in a list or record, recursively. */
function textsOf(value: unknown, reading: Reading, depth = 0): string[] {
  if (depth > 8) return [];
  if (typeof value === 'string') return [textOfMarkup(uncut(value), reading)];
  if (Array.isArray(value)) return value.flatMap((v) => textsOf(v, reading, depth + 1));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((v) => textsOf(v, reading, depth + 1));
  return [];
}

/** Every number value of a context value, as it is. */
function numberValuesOf(value: unknown, depth = 0): number[] {
  if (depth > 8) return [];
  if (typeof value === 'number' && Number.isFinite(value)) return [value];
  if (Array.isArray(value)) return value.flatMap((v) => numberValuesOf(v, depth + 1));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((v) => numberValuesOf(v, depth + 1));
  return [];
}

/** NFC, format characters removed, case folded, every run of whitespace one space, trimmed. */
export function normalizedText(value: string): string {
  return value.normalize('NFC').replace(/\p{Cf}/gu, '').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

/** Whether `needle` occurs in `hay` bounded on both sides by a character that is not part of a word. */
function occursAsWords(hay: string, needle: string): boolean {
  if (needle === '') return false;
  const digitFirst = /^\d/u.test(needle);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : hay[at - 1]!;
    // "5 °C" does not stand in "-5 °C": a minus belongs to the number after it.
    if (digitFirst && (before === '-' || before === '\u2212')) continue;
    const after = hay.slice(at + needle.length, at + needle.length + 1);
    const opensBound = before === '' || !WORD_CHAR.test(before) || !WORD_CHAR.test(needle[0]!);
    const closesBound = after === '' || !WORD_CHAR.test(after) || !WORD_CHAR.test(needle[needle.length - 1]!);
    if (opensBound && closesBound) return true;
  }
  return false;
}

/**
 * The value a number token of the source denotes, or null when it is unclear (see the module's
 * comment). Exported for its tests.
 */
export function numberOfToken(token: string): number | null {
  if (!/^\d+(?:[.,]\d+)*$/u.test(token)) return null;
  const parts = token.split(/[.,]/u);
  if (parts.length === 1) return Number(parts[0]);
  if (parts.length > 2) return null;
  const fraction = parts[1]!;
  if (fraction.length === 3) return null;
  return Number(`${parts[0]!}.${fraction}`);
}

/**
 * A run of digits and separators, never cut out of a longer one: "1.000,5", "1'250" and "1 000"
 * are one token each. A space joins digits only before a group of exactly three. An exponent
 * after the run is part of it, so the run denotes nothing.
 */
const NUMBER_RUN = /(?<![\d.,'\u2019\u00A0\u2009\u202F])([-\u2212]?)(\d+(?:(?:[.,'\u2019\u00A0\u2009\u202F]| (?=\d{3}(?!\d)))\d+)*)(?![\d]|[.,'\u2019\u00A0\u2009\u202F]\d| \d{3}(?!\d))([eE][-+]?\d)?/gu;

/** The values the number tokens of `text` clearly denote. */
function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(NUMBER_RUN)) {
    if (m[3] !== undefined) continue;
    const n = numberOfToken(m[2]!);
    if (n !== null) out.push(m[1] === '' ? n : -n);
  }
  return out;
}

/** Whether `value`, written by the judge into a literal field, stands in `context` as the judge read it. */
export function standsInContext(value: unknown, context: Record<string, unknown>): boolean {
  const both = (found: (texts: string[]) => boolean): boolean =>
    (['join', 'split'] as const).every((reading) => found(Object.values(context).flatMap((v) => textsOf(v, reading))));
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false;
    if (numberValuesOf(context).some((n) => n === value)) return true;
    return both((texts) => texts.some((t) => numbersIn(t).some((n) => n === value)));
  }
  if (typeof value !== 'string') return false;
  // The value is written as given: it must be the plain text that is checked, without a hidden
  // character the check would remove.
  if (value.includes('<') || /\p{Cf}/u.test(value) || textOfMarkup(value, 'join') !== value) return false;
  const needle = normalizedText(value);
  if (!WORD_CHAR.test(needle)) return false;
  return both((texts) => texts.some((t) => occursAsWords(normalizedText(t), needle)));
}
