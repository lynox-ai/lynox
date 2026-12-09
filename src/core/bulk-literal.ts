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
 * What counts as standing there:
 * - Text: the context's plain texts, Unicode NFC, format characters (soft hyphen, zero-width space)
 *   removed and whitespace collapsed, case as written ("500 MW" does not stand in "500 mW"); the
 *   value occurs bounded by a non-letter,
 *   non-digit character (or an end) on both sides. "Holz" does not stand in "Holzkiste". A digit at
 *   the value's edge is not bounded by a minus or dash before it, nor by a separator that joins it
 *   to more digits ("5 kg" does not stand in "2,5 kg", nor "-15" in "10-15"); a value never spans
 *   a line break. The value itself must be the plain text
 *   that is written: one with `<` or `&`, a format character, or whitespace other than single
 *   spaces between words, or one not already in NFC, is never found, nor is one without a letter or
 *   a digit. A text the context was cut in ends before its last, cut word, also when the cut follows
 *   a space.
 * - A number: a number token of the context denotes the same value; a number value of the context
 *   is compared as it is. A token is digits, optionally joined by single `.`, `,`, `'`, `’` or a
 *   space-like grouping. Without a separator it is an integer; with one `.` or `,` followed by other
 *   than three digits it is a decimal, the separator read as the decimal point. One separator
 *   followed by exactly three digits ("1.000", "1,000"), any apostrophe or space grouping
 *   ("1'250", "1 000") and a token with more than one separator denote nothing: an unclear number
 *   in the source writes nothing. A minus or dash directly before a token makes it negative; an
 *   exponent ("1.25e-7") denotes nothing. A token joined to a letter ("A1250X", "4K", "5x10") or
 *   right after a dash that joins it to something before ("10-15", a date) denotes nothing.
 * - A boolean never stands anywhere: it is not a word of the source.
 *
 * It never throws: the check runs after a paid call, and a value it cannot read is not found.
 */

/** The mark a context text cut to its limit ends with, as sent to the judge. */
export const CONTEXT_CUT = '[…]';

/** A context text as far as it was read whole: a cut text loses its mark and its last, cut word. */
function uncut(text: string): string {
  if (!text.endsWith(CONTEXT_CUT)) return text;
  const kept = text.slice(0, -CONTEXT_CUT.length);
  // A cut right after whitespace may still sit in a number ("1 250"): the last token goes too.
  return kept.trimEnd().replace(/\S*$/u, '');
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

/** NFC, format characters removed, case folded, every run of whitespace one space (or one line
 *  break, which a value never spans), trimmed. */
export function normalizedText(value: string): string {
  return value.normalize('NFC').replace(/\p{Cf}/gu, '')
    .replace(/\s*\n\s*/gu, '\n').replace(/[^\S\n]+/gu, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

/** Separators that join digits into one number: a digit beside one, with a digit beyond, is part of it. */
const JOINS_DIGITS = /[.,'\u2019\u00A0\u2009\u202F/\u2044]/u;
const MINUS = /[-\u2212\u2013]/u;
const DIGIT = /\d/u;

/** Whether `needle` occurs in `hay` bounded on both sides by a character that is not part of a word. */
function occursAsWords(hay: string, needle: string): boolean {
  if (needle === '') return false;
  const digitFirst = DIGIT.test(needle[0]!);
  const digitLast = DIGIT.test(needle[needle.length - 1]!);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const before = at === 0 ? '' : hay[at - 1]!;
    const after = hay.slice(end, end + 1);
    // A number's edge: not after a minus, and not cut out of a longer number ("5" of "2,5",
    // "250" of "1 250", "2" of "2,5").
    if (digitFirst && (MINUS.test(before) || ((JOINS_DIGITS.test(before) || before === ' ') && DIGIT.test(hay[at - 2] ?? '')))) continue;
    if (digitLast && (JOINS_DIGITS.test(after) || after === ' ') && DIGIT.test(hay[end + 1] ?? '')) continue;
    // A value whose edge is itself a sign or separator ("-15" of "10-15", "2," of "2,5").
    if ((MINUS.test(needle[0]!) || JOINS_DIGITS.test(needle[0]!)) && DIGIT.test(needle[1] ?? '') && DIGIT.test(before)) continue;
    if (JOINS_DIGITS.test(needle[needle.length - 1]!) && DIGIT.test(needle[needle.length - 2] ?? '') && DIGIT.test(after)) continue;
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
const NUMBER_RUN = /(?<![\d\p{L}\p{M}.,'\u2019\u00A0\u2009\u202F/\u2044])([-\u2212\u2013]?)(\d+(?:(?:[.,'\u2019\u00A0\u2009\u202F]| (?=\d{3}(?!\d)))\d+)*)(?![\d]|[.,'\u2019\u00A0\u2009\u202F/\u2044]\d| \d{3}(?!\d))([eE][-+]?\d)?(?![\p{L}\p{M}])/gu;

/** The values the number tokens of `text` clearly denote. */
function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(NUMBER_RUN)) {
    if (m[3] !== undefined) continue;
    // Digits right after a dash the run did not take as a sign ("15" of "10-15", "12" of
    // "2026-12-09", "5" of "A-5") are the tail of something else.
    if (m[1] === '' && m.index > 0 && /[-\u2212\u2013]/u.test(text[m.index - 1]!)) continue;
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
    return textsOf(context).some((t) => numbersIn(t.replace(/\p{Cf}/gu, '')).some((n) => n === value));
  }
  if (typeof value !== 'string') return false;
  // The value is written as given: it must be the plain text that is checked, without a hidden
  // character or whitespace the check would remove.
  if (!isPlain(value) || value.normalize('NFC') !== value || /\p{Cf}/u.test(value) || /[^\S ]| {2}/u.test(value) || value.trim() !== value) return false;
  const needle = normalizedText(value);
  if (!WORD_CHAR.test(needle)) return false;
  return textsOf(context).some((t) => occursAsWords(normalizedText(t), needle));
}
