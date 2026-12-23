/**
 * The source check of a judged field the rule declares literal (`JudgeRule.literal`): a value the
 * judge writes there must stand in the context it read, word for word after normalising. A fact
 * such as a material or a colour is taken from the product's own data or not at all.
 *
 * Only plain text is a source. A context text with markup or an entity in it (`<` or `&`) is not
 * read at all: no reading of markup is right for every element ("Mitternachts<wbr>blau" is one
 * word), and a wrong reading must never confirm a value. A formatted description therefore
 * confirms nothing; the start view says so beside such a field. In the same way only a text, or
 * a list of texts and numbers, is read, and in that list only its texts: a number of the context,
 * a record, a list holding one, and a text sent as JSON are no source.
 *
 * No number is checked, and no value with a digit in it: every reading of digits in running text
 * has one more reading it gets wrong (a date read as a decimal, a range, a size in fractions, a
 * code). A number field is refused as literal when the rule is planned (`bulk-judge-rule.ts`), and
 * a value with a digit, or a number, is never found here, so such a field keeps its value.
 *
 * What counts as standing there: the value and the context's plain texts go through one
 * normalisation (`normalizedText`: NFC, format characters such as a soft hyphen removed, whitespace
 * collapsed, every kind of line break one line break, case as written), and the value occurs in a
 * text bounded on both sides by a character that is not a letter, a digit or a mark (or an end),
 * never across a line break. Every character is a code point, never a half of one: a letter or
 * digit outside the basic plane next to the value binds it as any other does. "Holz" does not
 * stand in "Holzkiste", "Eiche" not in "eiche". The value must be the plain text that is written,
 * already in its own normal form: one with `<` or `&`, one the normalisation would change (a
 * format character, whitespace other than single spaces between words, a line break of any kind,
 * not in NFC), one with a digit, or one whose first or last character is not a letter or a mark
 * is never found. A text the context was cut in ends before its last, cut word. A boolean is
 * never found.
 *
 * It never throws: the check runs after a paid call, and a value it cannot read is not found.
 */

import { readWithinBounds, walkHtml } from './html-tree.js';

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
 * list of those (tags); of them only the texts are compared (`textsOf`). A record, a list holding
 * one, and a text sent as JSON (`{…}`, `[…]`) are no source: reading them would be a
 * reading of their own, with its own way of going wrong.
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

/** A line break of any kind: a value never spans one. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/gu;

/** NFC, format characters removed, every line break one `\n`, every other run of whitespace one
 *  space, trimmed; case as written. The value and the source both go through it. */
export function normalizedText(value: string): string {
  return value.normalize('NFC').replace(/\p{Cf}/gu, '').replace(LINE_BREAK, '\n')
    .replace(/\s*\n\s*/gu, '\n').replace(/[^\S\n]+/gu, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
/** A value's end: a letter or a mark, never a digit or a sign. */
const VALUE_END = /[\p{L}\p{M}]/u;

/** The code point that ends right before `at`, whole even outside the basic plane. */
function codePointBefore(hay: string, at: number): string {
  const low = hay.charCodeAt(at - 1);
  const high = at >= 2 ? hay.charCodeAt(at - 2) : 0;
  const pair = low >= 0xDC00 && low <= 0xDFFF && high >= 0xD800 && high <= 0xDBFF;
  return String.fromCodePoint(hay.codePointAt(pair ? at - 2 : at - 1)!);
}

/** Whether `needle` occurs in `hay` bounded on both sides by a code point that is not part of a word. */
function occursAsWords(hay: string, needle: string): boolean {
  // An empty needle is found nowhere; `indexOf('')` would also never move past the end.
  if (needle === '') return false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const opensBound = at === 0 || !WORD_CHAR.test(codePointBefore(hay, at));
    const closesBound = end === hay.length || !WORD_CHAR.test(String.fromCodePoint(hay.codePointAt(end)!));
    if (opensBound && closesBound) return true;
  }
  return false;
}

/**
 * Whether `value` could ever be found as a literal field's value: plain text, its own normal form
 * (`normalizedText` leaves it as it is, so what is compared is what is written), on one line,
 * without a digit, and with a letter or a mark as its first and last code point. Planning refuses
 * a literal field none of whose choices could (`bulk-judge-rule.ts`).
 */
export function couldStandAsLiteral(value: string): boolean {
  if (!isPlain(value) || normalizedText(value) !== value || value.includes('\n')) return false;
  if (/\p{N}/u.test(value)) return false;
  const points = [...value];
  return VALUE_END.test(points[0] ?? '') && VALUE_END.test(points[points.length - 1] ?? '');
}

/** How deep a record or a text sent as JSON is read for {@link unreadTextsOf}. */
const UNREAD_DEPTH = 32;

/** Elements whose text is never shown. */
const UNSHOWN_ELEMENTS: ReadonlySet<string> = new Set(['script', 'style']);

/** Attributes whose value a reader is shown (an image's text, a hover title). */
const SHOWN_ATTRIBUTES: ReadonlySet<string> = new Set(['alt', 'title']);

const JSON_ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * The string values of a JSON text that does not parse, mostly one cut to its limit: each string
 * that is not a key (no `:` follows it), its escapes resolved. A string the cut ends in loses its
 * last, cut word, as a cut plain text does. Where the text ends in or right after a string, nothing
 * follows to show its role, so it counts as a value only where what precedes it shows one (a `:`,
 * or a list around it); otherwise it is left out. No full parse: a string with an escape it cannot
 * read, or a word outside a string, makes the whole text `null`, and the caller reads it raw.
 */
function cutJsonStrings(text: string): string[] | null {
  const plain = text.replace(/\p{Cf}/gu, '');
  const body = plain.endsWith(CONTEXT_CUT) ? plain.slice(0, -CONTEXT_CUT.length) : plain;
  const out: string[] = [];
  let outside = '';
  // What precedes a string: the last sign outside one, and the records and lists it stands in.
  let lastSign = '';
  const open: string[] = [];
  const isValueByWhatPrecedes = (): boolean => lastSign === ':' || open[open.length - 1] === '[';
  let i = 0;
  while (i < body.length) {
    if (body[i] !== '"') {
      const c = body[i]!;
      outside += c;
      if (c === '{' || c === '[') open.push(c);
      else if (c === '}' || c === ']') open.pop();
      if (!/\s/u.test(c)) lastSign = c;
      i += 1;
      continue;
    }
    let value = '';
    let j = i + 1;
    let closed = false;
    while (j < body.length) {
      const c = body[j]!;
      if (c === '"') { closed = true; break; }
      if (c !== '\\') { value += c; j += 1; continue; }
      const e = body[j + 1];
      if (e === undefined) break;
      if (e === 'u') {
        const hex = body.slice(j + 2, j + 6);
        if (hex.length < 4) break;
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) return null;
        value += String.fromCharCode(parseInt(hex, 16));
        j += 6;
        continue;
      }
      const resolved = JSON_ESCAPES[e];
      if (resolved === undefined) return null;
      value += resolved;
      j += 2;
    }
    if (!closed) {
      // The cut: the value ends in a word that may be cut.
      if (isValueByWhatPrecedes()) out.push(value.trimEnd().replace(/\S*$/u, ''));
      break;
    }
    let k = j + 1;
    while (k < body.length && /\s/u.test(body[k]!)) k += 1;
    if (k < body.length ? body[k] !== ':' : isValueByWhatPrecedes()) out.push(value);
    i = j + 1;
  }
  // A word outside a string (other than true, false, null): no JSON, so no reading of it is sure.
  return /\p{L}/u.test(outside.replace(/\b(?:true|false|null)\b/gu, '')) ? null : out;
}

/**
 * The texts of the context the check does not read, each as the words it shows: the text of a
 * text with markup or an entity, with an image's `alt` and an element's `title` (never a tag, any
 * other attribute, a comment, or a script's or style's text), and the texts in a record, in a list
 * holding one, and in a text sent as JSON, also one cut to its limit (never a key, and a line break
 * in them as a line break, not as its JSON escape). Read only to name why a value was not found
 * ({@link literalMissReason}), never to confirm one. Where a text cannot be read so, it is read
 * raw, which can only name a value unread, never found.
 */
function unreadTextsOf(context: Record<string, unknown>): string[] {
  const out: string[] = [];
  const shown = (text: string): void => {
    if (isPlain(text)) { out.push(uncut(text)); return; }
    const fragment = readWithinBounds(text);
    if (fragment === null) { out.push(text); return; }
    let unshownBelow: number | null = null;
    for (const node of walkHtml(fragment)) {
      if (unshownBelow !== null && node.depth > unshownBelow) continue;
      unshownBelow = null;
      if (node.kind === 'element') {
        if (UNSHOWN_ELEMENTS.has(node.name)) { unshownBelow = node.depth; continue; }
        for (const a of node.attrs) if (a.namespace === null && SHOWN_ATTRIBUTES.has(a.name)) out.push(a.value);
      } else if (node.kind === 'text') {
        out.push(node.value);
      }
    }
  };
  const leaves = (value: unknown, depth: number): void => {
    if (depth > UNREAD_DEPTH) return;
    if (typeof value === 'string') {
      if (/^\s*[[{]/u.test(value)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          const strings = cutJsonStrings(value);
          if (strings === null) out.push(value);
          else for (const t of strings) leaves(t, depth + 1);
          return;
        }
        leaves(parsed, depth + 1);
        return;
      }
      shown(value);
      return;
    }
    if (Array.isArray(value)) { for (const v of value) leaves(v, depth + 1); return; }
    if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) leaves(v, depth + 1);
  };
  const visit = (value: unknown): void => {
    // What the check reads (a plain text, a list of plain texts and numbers) is no unread source.
    if (typeof value === 'string') {
      if (!isPlain(value) || /^\s*[[{]/u.test(value)) leaves(value, 0);
      return;
    }
    if (Array.isArray(value) && value.every((v) => typeof v === 'string' || typeof v === 'number')) {
      value.forEach(visit);
      return;
    }
    leaves(value, 0);
  };
  try {
    Object.values(context).forEach(visit);
  } catch {
    return [];
  }
  return out;
}

/**
 * Why a literal field's value that does not stand in the context ({@link standsInContext}) was not
 * found: `source_unread` where its words occur in a text the check does not read (the text of
 * formatted text, a text in a record or one sent as JSON), else `not_found`. It names a reason for the owner and counts it;
 * it never makes a value found, and a value that could never stand as a literal is `not_found`.
 */
export function literalMissReason(value: unknown, context: Record<string, unknown>): 'not_found' | 'source_unread' {
  if (typeof value !== 'string' || !couldStandAsLiteral(value)) return 'not_found';
  const needle = normalizedText(value);
  return unreadTextsOf(context).some((t) => occursAsWords(normalizedText(t), needle)) ? 'source_unread' : 'not_found';
}

/** Whether `value`, written by the judge into a literal field, stands in `context` as the judge read it. */
export function standsInContext(value: unknown, context: Record<string, unknown>): boolean {
  // No number is checked (see the module's comment): a number is never found.
  // The value is written as given: it must be the plain text that is checked.
  if (typeof value !== 'string' || !couldStandAsLiteral(value)) return false;
  const needle = normalizedText(value);
  return textsOf(context).some((t) => occursAsWords(normalizedText(t), needle));
}
