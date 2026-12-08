/**
 * The source check of a judged field the rule declares literal (`JudgeRule.literal`): a value the
 * judge writes there must stand in the context it read, word for word after normalising. A fact
 * such as a weight, a material or a colour is taken from the product's own data or not at all.
 *
 * What counts as standing there:
 * - Text: the context's texts with their markup removed, Unicode NFC, case folded and whitespace
 *   collapsed; the value, normalised the same way, occurs bounded by a non-letter, non-digit
 *   character (or an end) on both sides. "Holz" does not stand in "Holzkiste".
 * - A number: a number token of the context denotes the same value. A token is digits, optionally
 *   joined by single `.` or `,`. Without a separator it is an integer; with one separator followed
 *   by other than three digits it is a decimal, the separator read as the decimal point. One
 *   separator followed by exactly three digits ("1.000", "1,000") is a thousands group as often as a
 *   decimal, so it denotes nothing, and so does a token with more than one separator: an unclear
 *   number in the source writes nothing.
 * - A boolean never stands anywhere: it is not a word of the source.
 *
 * It never throws: the check runs after a paid call, and a value it cannot read is not found.
 */

import { parseFragment, defaultTreeAdapter, html as p5 } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;

/** Elements whose content is not text the reader sees. */
const NOT_TEXT = new Set(['script', 'style', 'template', 'noscript']);

function textOfMarkup(value: string): string {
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
      // A block's text is a word apart from the next block's.
      if ('childNodes' in n) {
        for (const c of n.childNodes) walk(c);
        out.push(' ');
      }
    };
    walk(root);
    return out.join('');
  } catch {
    return '';
  }
}

/** Every text of a context value: a text, or the texts in a list or record, recursively. */
function textsOf(value: unknown, depth = 0): string[] {
  if (depth > 8) return [];
  if (typeof value === 'string') return [textOfMarkup(value)];
  if (typeof value === 'number' && Number.isFinite(value)) return [String(value)];
  if (Array.isArray(value)) return value.flatMap((v) => textsOf(v, depth + 1));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((v) => textsOf(v, depth + 1));
  return [];
}

/** NFC, case folded, every run of whitespace one space, trimmed. */
export function normalizedText(value: string): string {
  return value.normalize('NFC').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

/** Whether `needle` occurs in `hay` bounded on both sides by a character that is not part of a word. */
function occursAsWords(hay: string, needle: string): boolean {
  if (needle === '') return false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : hay[at - 1]!;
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

/** The values the number tokens of `text` clearly denote. A sign is never read: a weight has none. */
function numbersIn(text: string): number[] {
  const out: number[] = [];
  // A token is not cut out of a longer run of digits and separators: "1.000,5" is one token.
  for (const m of text.matchAll(/(?<![\d.,])\d+(?:[.,]\d+)*(?![\d]|[.,]\d)/gu)) {
    const n = numberOfToken(m[0]);
    if (n !== null) out.push(n);
  }
  return out;
}

/** Whether `value`, written by the judge into a literal field, stands in `context` as the judge read it. */
export function standsInContext(value: unknown, context: Record<string, unknown>): boolean {
  const texts = Object.values(context).flatMap((v) => textsOf(v));
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false;
    return texts.some((t) => numbersIn(t).some((n) => n === value));
  }
  if (typeof value !== 'string') return false;
  const needle = normalizedText(textOfMarkup(value));
  if (needle === '') return false;
  return texts.some((t) => occursAsWords(normalizedText(t), needle));
}
