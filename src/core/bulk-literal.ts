/**
 * The source check of a judged field the rule declares literal (`JudgeRule.literal`): a value the
 * judge writes there must stand in the context it read, word for word after normalising. A fact
 * such as a material or a colour is taken from the product's own data or not at all.
 *
 * Only plain text is a source. A context text with markup or an entity in it (`<` or `&`) is not
 * read at all: no reading of markup is right for every element ("Mitternachts<wbr>blau" is one
 * word), and a wrong reading must never confirm a value. A formatted description therefore
 * confirms nothing; the start view says so beside such a field. In the same way only a text, a
 * number or a list of those is read: a record, a list holding one, and a text sent as JSON are no
 * source.
 *
 * No number is checked, and no value with a digit in it: every reading of digits in running text
 * has one more reading it gets wrong (a date read as a decimal, a range, a size in fractions, a
 * code). A number field is refused as literal when the rule is planned (`bulk-judge-rule.ts`), and
 * a value with a digit, or a number, is never found here, so such a field keeps its value.
 *
 * What counts as standing there: the value and the context's plain texts go through one
 * normalisation (`normalizedText`: NFC, format characters such as a soft hyphen removed, whitespace
 * collapsed, a line break kept, case as written), and the value occurs in a text bounded on both
 * sides by a character that is not a letter, a digit or a mark (or an end), never across a line
 * break. "Holz" does not stand in "Holzkiste", "Eiche" not in "eiche". The value must be the plain
 * text that is written: one with `<` or `&`, a format character, whitespace other than single
 * spaces between words, one not already in NFC, one with a digit, or one whose first or last
 * character is not a letter or a mark is never found. A text the context was cut in ends before
 * its last, cut word. A boolean is never found.
 *
 * It never throws: the check runs after a paid call, and a value it cannot read is not found.
 */

/** The mark a context text cut to its limit ends with, as sent to the judge. */
export const CONTEXT_CUT = '[…]';

/** A context text as far as it was read whole: a cut text loses its mark and its last, cut word,
 *  also when the cut follows a space. A format character before the mark does not hide the cut. */
function uncut(text: string): string {
  const plain = text.replace(/\p{Cf}/gu, '');
  if (!plain.endsWith(CONTEXT_CUT)) return text;
  return plain.slice(0, -CONTEXT_CUT.length).trimEnd().replace(/\S*$/u, '');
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

/** NFC, format characters removed, every run of whitespace one space (or one line break, which a
 *  value never spans), trimmed; case as written. The value and the source both go through it. */
export function normalizedText(value: string): string {
  return value.normalize('NFC').replace(/\p{Cf}/gu, '')
    .replace(/\s*\n\s*/gu, '\n').replace(/[^\S\n]+/gu, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
/** A value's end: a letter or a mark, never a digit or a sign. */
const VALUE_END = /[\p{L}\p{M}]/u;

/** Whether `needle` occurs in `hay` bounded on both sides by a character that is not part of a word. */
function occursAsWords(hay: string, needle: string): boolean {
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const opensBound = at === 0 || !WORD_CHAR.test(hay[at - 1]!);
    const closesBound = end === hay.length || !WORD_CHAR.test(hay[end]!);
    if (opensBound && closesBound) return true;
  }
  return false;
}

/** Whether `value`, written by the judge into a literal field, stands in `context` as the judge read it. */
export function standsInContext(value: unknown, context: Record<string, unknown>): boolean {
  // No number is checked (see the module's comment): a number is never found.
  if (typeof value !== 'string') return false;
  // The value is written as given: it must be the plain text that is checked, without a hidden
  // character or whitespace the check would remove, without a digit, with a letter at each end.
  if (!isPlain(value) || value.normalize('NFC') !== value || /\p{Cf}/u.test(value) || /[^\S ]| {2}/u.test(value) || value.trim() !== value) return false;
  if (/\p{N}/u.test(value)) return false;
  const needle = normalizedText(value);
  if (!VALUE_END.test(needle[0] ?? '') || !VALUE_END.test(needle[needle.length - 1] ?? '')) return false;
  return textsOf(context).some((t) => occursAsWords(normalizedText(t), needle));
}
