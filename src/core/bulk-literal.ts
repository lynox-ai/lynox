/**
 * The source check of a judged field the rule declares literal (`JudgeRule.literal`): a value the
 * judge writes there must stand in the context it read, word for word after normalising. A fact
 * such as a weight, a material or a colour is taken from the product's own data or not at all.
 *
 * Only plain text is a source. A context text with markup or an entity in it (`<` or `&`) is not
 * read at all: no reading of markup is right for every element ("12<sup>1</sup>" is not 121,
 * "Mitternachts<wbr>blau" is one word), and a wrong reading must never confirm a value. A formatted
 * description therefore confirms nothing; the start view says so beside such a field. In the same
 * way only a text, a number or a list of those is read: a record, a list holding one, and a text
 * sent as JSON are no source.
 *
 * What counts as standing there. The context's plain texts and the value go through one
 * normalisation (`normalizedText`: NFC, format characters such as a soft hyphen removed, whitespace
 * collapsed, a line break kept, case as written) and the source is cut into tokens at whitespace
 * (`sourceTokens`). A token's core is what is left once the outer marks one list allows are taken
 * off: before, an opening bracket or quote or a currency sign; after, a punctuation mark, a closing
 * bracket or quote, a unit mark (`%`, `°`, primes) or a currency sign. Every other character
 * belongs to the core. A number-like core next to another number-like core or a lone dash on the
 * same line, with no outer mark between them ("1 250", "38 40 42", "10 - 15"), is joined and
 * stands for nothing.
 * - Text: the value occurs in the normalised source bounded by a non-letter, non-digit character
 *   (or an end) on both sides, never across a line break ("Holz" does not stand in "Holzkiste",
 *   "500 MW" not in "500 mW"). A digit at its edge must be a token core's edge as well, of a core
 *   that is not joined ("5 kg" does not stand in "2,5 kg", nor "12" in "12:30"). The value must be
 *   the plain text that is written: one with `<` or `&`, a format character, whitespace other than
 *   single spaces between words, one not already in NFC, or one whose first or last character is
 *   not a letter or a digit is never found. A text the context was cut in ends before its last,
 *   cut word and any digits, separators and spaces before it.
 * - A number: a token core that is a number token and not joined denotes the same value; a number
 *   value of the context is compared as it is. A number token is digits, optionally joined by
 *   single `.` or `,`, with a minus or dash as its first character for a sign. Without a separator
 *   it is an integer; with one followed by other than three digits a decimal, the separator read as
 *   the decimal point. One separator followed by exactly three digits ("1.000", "1,000"), more than
 *   one separator, an apostrophe or anything else in the core ("1'250", "1.25e-7", "A1250X",
 *   "10-15", "1¼", "SKU:1250", "500g") denote nothing: an unclear number writes nothing.
 * - A boolean never stands anywhere: it is not a word of the source.
 *
 * It never throws: the check runs after a paid call, and a value it cannot read is not found.
 */

/** The mark a context text cut to its limit ends with, as sent to the judge. */
export const CONTEXT_CUT = '[…]';

/** A context text as far as it was read whole: a cut text loses its mark, its last, cut word and
 *  any digits, separators and spaces before that, which may be the head of a cut number ("1 2[…]"
 *  of "1 250"). A format character before the mark does not hide the cut. */
function uncut(text: string): string {
  const plain = text.replace(/\p{Cf}/gu, '');
  if (!plain.endsWith(CONTEXT_CUT)) return text;
  return plain.slice(0, -CONTEXT_CUT.length).trimEnd().replace(/\S*$/u, '')
    .replace(/[\d\s.,'\u2019\-\u2212\u2013]*$/u, '');
}

/** A text the check reads: plain, without markup or an entity. */
function isPlain(text: string): boolean {
  return !text.includes('<') && !text.includes('&');
}

/**
 * A context value the check reads, in the same fail-closed form as markup: a text, a number, or a
 * list of those (tags). A record, a list holding one, and a text sent as JSON (`{…}`, `[…]`) are
 * no source: reading them would be a reading of their own, with its own way of going wrong.
 */
function scalarsOf(value: unknown): unknown[] {
  // A list counts only if every element is a text or a number (a list in a list, or a record in
  // it, makes none of it a source); each element is then its own source, through the same check.
  if (Array.isArray(value)) return value.every((v) => typeof v === 'string' || typeof v === 'number') ? value.flatMap((v) => scalarsOf(v)) : [];
  if (typeof value === 'string' && /^\s*[[{]/u.test(value)) return [];
  return typeof value === 'string' || typeof value === 'number' ? [value] : [];
}

/** Every plain text of the context. */
function textsOf(context: Record<string, unknown>): string[] {
  return Object.values(context).flatMap((v) => scalarsOf(v)).flatMap((v) => (typeof v === 'string' && isPlain(v) ? [uncut(v)] : []));
}

/** Every number value of the context, as it is. */
function numberValuesOf(context: Record<string, unknown>): number[] {
  return Object.values(context).flatMap((v) => scalarsOf(v)).flatMap((v) => (typeof v === 'number' && Number.isFinite(v) ? [v] : []));
}

/** NFC, format characters removed, every run of whitespace one space (or one line break, which a
 *  value never spans), trimmed; case as written. */
export function normalizedText(value: string): string {
  return value.normalize('NFC').replace(/\p{Cf}/gu, '')
    .replace(/\s*\n\s*/gu, '\n').replace(/[^\S\n]+/gu, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const DIGIT = /\d/u;

/** The outer marks a token's core is taken out of; nothing else bounds a number. */
export const OUTER_MARKS = {
  before: /[([{"'\u2018\u201A\u201C\u201E\u00AB\u2039\p{Sc}]/u,
  after: /[.,;:!?)\]}"'\u2018\u2019\u201D\u201C\u00BB\u203A%\u2030\u00B0\u2032\u2033\p{Sc}]/u,
} as const;
/** A core that is digits and separators with an optional sign: it joins a neighbour of its kind. */
const NUMBER_LIKE = /^[-\u2212\u2013]?\d[\d.,'\u2019]*$/u;
/** A lone dash between two number-like cores joins them as well. */
const LONE_DASH = /^[-\u2212\u2013\u2014]$/u;
const NUMBER_TOKEN = /^([-\u2212\u2013]?)(\d+(?:[.,]\d+)*)$/u;

/** A token of the normalised source: where its core starts and ends, and whether it is joined. */
export interface SourceToken {
  readonly core: string;
  readonly coreStart: number;
  readonly coreEnd: number;
  readonly joined: boolean;
}

/** The normalised source text and its tokens (see the module's comment). One function for both
 *  paths, so a number token and a text value's digit edge cannot be bounded differently. */
export function sourceTokens(source: string): { text: string; tokens: SourceToken[] } {
  const text = normalizedText(source);
  const raw: { core: string; coreStart: number; coreEnd: number; line: number; lead: boolean; trail: boolean }[] = [];
  let line = 0;
  for (const m of text.matchAll(/[^ \n]+|\n/gu)) {
    if (m[0] === '\n') {
      line += 1;
      continue;
    }
    let a = 0;
    let b = m[0].length;
    while (a < b && OUTER_MARKS.before.test(m[0][a]!)) a += 1;
    while (b > a && OUTER_MARKS.after.test(m[0][b - 1]!)) b -= 1;
    raw.push({ core: m[0].slice(a, b), coreStart: m.index + a, coreEnd: m.index + b, line, lead: a > 0, trail: b < m[0].length });
  }
  const joined = raw.map(() => false);
  for (let i = 0; i + 1 < raw.length; i += 1) {
    const x = raw[i]!;
    const y = raw[i + 1]!;
    if (x.line !== y.line || x.trail || y.lead) continue;
    const xNumber = NUMBER_LIKE.test(x.core);
    const yNumber = NUMBER_LIKE.test(y.core);
    if (xNumber && (yNumber || LONE_DASH.test(y.core))) joined[i] = true;
    if (yNumber && (xNumber || LONE_DASH.test(x.core))) joined[i + 1] = true;
  }
  return { text, tokens: raw.map((t, i) => ({ core: t.core, coreStart: t.coreStart, coreEnd: t.coreEnd, joined: joined[i]! })) };
}

/** Whether `needle` occurs in the normalised source bounded on both sides by a character that is
 *  not part of a word, and with a digit at its edge only at an unjoined token core's edge. */
function occursAsWords(source: { text: string; tokens: SourceToken[] }, needle: string): boolean {
  const hay = source.text;
  if (needle === '') return false;
  const digitFirst = DIGIT.test(needle[0]!);
  const digitLast = DIGIT.test(needle[needle.length - 1]!);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    if (digitFirst && !source.tokens.some((t) => t.coreStart === at && !t.joined)) continue;
    if (digitLast && !source.tokens.some((t) => t.coreEnd === end && !t.joined)) continue;
    const before = at === 0 ? '' : hay[at - 1]!;
    const after = hay.slice(end, end + 1);
    const opensBound = before === '' || !WORD_CHAR.test(before);
    const closesBound = after === '' || !WORD_CHAR.test(after);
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

/** The values the unjoined number tokens of `text` clearly denote. */
function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const t of sourceTokens(text).tokens) {
    if (t.joined) continue;
    const m = NUMBER_TOKEN.exec(t.core);
    if (m === null) continue;
    const n = numberOfToken(m[2]!);
    if (n !== null) out.push(m[1] === '' ? n : -n);
  }
  return out;
}

/** Whether `value`, written by the judge into a literal field, stands in `context` as the judge read it. */
export function standsInContext(value: unknown, context: Record<string, unknown>): boolean {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false;
    if (numberValuesOf(context).some((n) => n === value)) return true;
    return textsOf(context).some((t) => numbersIn(t).some((n) => n === value));
  }
  if (typeof value !== 'string') return false;
  // The value is written as given: it must be the plain text that is checked, without a hidden
  // character or whitespace the check would remove, and with a letter or a digit at each end.
  if (!isPlain(value) || value.normalize('NFC') !== value || /\p{Cf}/u.test(value) || /[^\S ]| {2}/u.test(value) || value.trim() !== value) return false;
  const needle = normalizedText(value);
  if (!WORD_CHAR.test(needle[0] ?? '') || !WORD_CHAR.test(needle[needle.length - 1] ?? '')) return false;
  return textsOf(context).some((t) => occursAsWords(sourceTokens(t), needle));
}
