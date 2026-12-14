/**
 * The checks a translated product text passes before a bulk run may write it.
 *
 * A translation run writes a model's French or Italian text beside the store's German one. The
 * German text is the source: a translation states nothing it does not. Each check reads only its
 * arguments, never throws, and answers per key whether the target is refused:
 * - every link, e-mail address, phone number and script marker of the target stands in the
 *   source of the same key, hidden ones included (`markersOf`);
 * - every number of the target stands in the source, counted: a number written twice needs two
 *   in the source. Thousands separators and the decimal comma are read alike on both sides;
 * - the SEO value check (`checkSeoText`) holds for the target, with the source as the value it
 *   replaces, so a domain the source names is no new one; it refuses any e-mail address;
 * - a meta title holds at most 60 characters, a meta description at most 155;
 * - the target holds only Latin letters (Basic Latin, Latin-1, Latin Extended-A) and the
 *   punctuation French and Italian typography uses: no letter of another script that looks like
 *   a Latin one, no control or format character;
 * - the target's length stays within a band of the source's.
 * A new proper name is no refusal: {@link translationNewNames} lists the words a reviewer must see.
 */

import { markersOf, type MarkerKind } from './bulk-outliers.js';
import { numbersIn, type TokenAt } from './bulk-unsourced.js';
import { checkSeoText } from './seo-text.js';

/** The product fields a translation run writes. */
export type TranslationKey = 'title' | 'meta_title' | 'meta_description';

/** Why a target is refused. */
export type TranslationRefusal =
  | 'new_link' | 'new_email' | 'new_phone' | 'new_script'
  | 'new_number'
  | 'seo_link' | 'seo_address' | 'seo_markup'
  | 'too_long'
  | 'foreign_character'
  | 'length_out_of_band'
  | 'empty';

/** The most characters a meta title and a meta description hold, as search results show them. */
export const META_TITLE_MAX = 60;
export const META_DESCRIPTION_MAX = 155;

/**
 * The band the target's length stays in, as a share of the source's length, and the characters it
 * may differ by whatever the share (a three-letter title may become a ten-letter one). Set before a
 * store was measured: a measurement of real translations replaces them.
 */
export const LENGTH_RATIO_MIN = 0.5;
export const LENGTH_RATIO_MAX = 2.0;
export const LENGTH_SLACK = 12;

const MARKER_REFUSAL: Readonly<Record<MarkerKind, TranslationRefusal>> = {
  link: 'new_link', email: 'new_email', phone: 'new_phone', script: 'new_script',
};

/** The field `checkSeoText` reads for a key, under the product form whose fields these are. */
const SEO_FIELD_OF: Readonly<Record<TranslationKey, string>> = {
  title: 'title', meta_title: 'seo_title', meta_description: 'seo_description',
};

const SEO_REFUSAL = { link: 'seo_link', address: 'seo_address', markup: 'seo_markup' } as const;

/** Punctuation outside Latin-1 that French and Italian typography uses: the narrow no-break space,
 *  the curly single and double quotes, the en and em dash, the ellipsis. */
const TYPOGRAPHY = new Set(['\u202f', '\u2019', '\u201c', '\u201d', '\u2013', '\u2014', '\u2026']);

/** Whether a character may stand in a target: printable Basic Latin, Latin-1 but its controls and
 *  the soft hyphen (a format character a page does not show), Latin Extended-A, and {@link TYPOGRAPHY}. */
function allowedChar(ch: string): boolean {
  const point = ch.codePointAt(0)!;
  if (point >= 0x20 && point <= 0x7e) return true;
  if (point >= 0xa0 && point <= 0xff) return point !== 0xad;
  if (point >= 0x100 && point <= 0x17f) return true;
  return TYPOGRAPHY.has(ch);
}

/** Characters between digits that group thousands: a space, a no-break space, a narrow no-break
 *  space, a thin space, an apostrophe (straight or curly). */
const GROUP_GAP = /(?<=\p{Nd})[ \u00a0\u202f\u2009'\u2019](?=\p{Nd}{3}(?!\p{Nd}))/gu;

/** A number grouped by `.` in threes, and nothing of a number after it: `1.000` and `12.500.000`
 *  are thousands, `1.5`, `1.50` and `1.000,5` are not read here. */
const DOT_GROUPED = /(?<![\p{Nd}.,])\p{Nd}{1,3}(?:\.\p{Nd}{3})+(?![\p{Nd}]|[.,]\p{Nd})/gu;

/** The numbers a text states, thousands separators read alike: `1.000`, `1 000` and `1'000` are one
 *  thousand; `numbersIn` then reads a comma as the decimal point, so `1,500` is one and a half. */
function numbersOf(text: string): TokenAt[] {
  const ungrouped = text.normalize('NFKC').replace(GROUP_GAP, '').replace(DOT_GROUPED, (m) => m.replace(/\./g, ''));
  return numbersIn(ungrouped);
}

/**
 * Whether every number of `target` stands in `source`, counted. A number with a unit needs the same
 * value and unit; one without a unit is carried by any of the source's of the same value ("3 pièces"
 * for "3 Stück", a unit this does not know). Those with a unit are matched first, so a bare number
 * never takes the one a measure needs.
 */
function numbersCarried(source: string, target: string): boolean {
  const left = new Map<string, number>();
  for (const t of numbersOf(source)) left.set(`${t.value}|${t.unit}`, (left.get(`${t.value}|${t.unit}`) ?? 0) + 1);
  const wanted = numbersOf(target);
  for (const t of wanted.filter((w) => w.unit !== '')) {
    const key = `${t.value}|${t.unit}`;
    const n = left.get(key) ?? 0;
    if (n === 0) return false;
    left.set(key, n - 1);
  }
  for (const t of wanted.filter((w) => w.unit === '')) {
    const key = [...left.keys()].find((k) => k.startsWith(`${t.value}|`) && left.get(k)! > 0);
    if (key === undefined) return false;
    left.set(key, left.get(key)! - 1);
  }
  return true;
}

function length(text: string): number {
  return Array.from(text).length;
}

/**
 * Why the translation `target` of the German `source` may not be written to `key`, or null when it
 * may. Where two checks differ the stricter one holds: a domain stands in a target only where the
 * source names it, the store's own included; an e-mail address never does in any key, as in a
 * meta text the SEO check refuses one.
 */
export function translationRefusal(key: TranslationKey, source: string, target: string): TranslationRefusal | null {
  if (target.trim() === '') return 'empty';
  for (const ch of target) {
    if (!allowedChar(ch)) return 'foreign_character';
  }
  const had = markersOf(source);
  for (const [kind, found] of markersOf(target)) {
    for (const marker of found) {
      if (!had.get(kind)!.has(marker)) return MARKER_REFUSAL[kind];
    }
  }
  if (!numbersCarried(source, target)) return 'new_number';
  const seo = checkSeoText('shopify', SEO_FIELD_OF[key], target, source, []);
  if (!seo.ok) return SEO_REFUSAL[seo.kind];
  const n = length(target);
  if (key === 'meta_title' && n > META_TITLE_MAX) return 'too_long';
  if (key === 'meta_description' && n > META_DESCRIPTION_MAX) return 'too_long';
  const m = length(source);
  const low = Math.min(m * LENGTH_RATIO_MIN, m - LENGTH_SLACK);
  const high = Math.max(m * LENGTH_RATIO_MAX, m + LENGTH_SLACK);
  if (n < low || n > high) return 'length_out_of_band';
  return null;
}

/** A word as it is compared: lower case, without accents. */
function folded(word: string): string {
  return word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** The words of a text, with whether each starts a sentence (the text's start, or after `.`, `!`,
 *  `?`, `:` or `…`). An apostrophe ends a word, so the name in `d'Ancône` is
 *  `Ancône`, which opens no sentence. */
function wordsOf(text: string): { word: string; opens: boolean }[] {
  const out: { word: string; opens: boolean }[] = [];
  let opens = true;
  for (const m of text.matchAll(/[\p{L}\p{N}]+(?:[-][\p{L}\p{N}]+)*|[.!?:\u2026]/gu)) {
    const w = m[0];
    if (/^[.!?:\u2026]$/u.test(w)) {
      opens = true;
      continue;
    }
    out.push({ word: w, opens });
    opens = false;
  }
  return out;
}

/**
 * The words of `target` a reviewer must see: a word with a capital letter that does not open a
 * sentence and that `source` does not hold in any case or accent. A translation names what the
 * source names; a new name may be a competitor's brand or a place the product is not from. Each
 * once, in the order the target has them.
 */
export function translationNewNames(source: string, target: string): string[] {
  const held = new Set(wordsOf(source).map((w) => folded(w.word)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { word, opens } of wordsOf(target)) {
    if (opens || !/^\p{Lu}/u.test(word)) continue;
    const f = folded(word);
    if (held.has(f) || seen.has(f)) continue;
    seen.add(f);
    out.push(word);
  }
  return out;
}
