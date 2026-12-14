/**
 * The checks a translated product text passes before a bulk run may write it.
 *
 * A translation run writes a model's French or Italian text beside the store's German one. The
 * German text is the source: a translation states nothing it does not. Each check reads only its
 * arguments, never throws, and answers per key whether the target is refused:
 * - every link, e-mail address, phone number and script marker of the target stands in the
 *   source of the same key, hidden ones included (`markersOf`);
 * - every number of the target stands in the source, counted: a number written twice needs two
 *   in the source, a measure needs the same unit, a number without one a number without one or a
 *   count (`6 Stück` as `lot de 6 assiettes`).
 *   Thousands separators, the decimal comma, trailing decimal zeros and the French, Italian and
 *   German spellings of a unit are read alike on both sides. Every run of digits counts too,
 *   wherever it stands (`CHF19.90`, `2x500`, `m²`), so a number glued to a word is no hidden one;
 * - a character reference (`&#x37;`, `&#xbd`, `&amp;`), with or without its `;`, stands in the
 *   target only as the source writes it, character for character: a page may show it as the
 *   character it names;
 * - the SEO value check (`checkSeoText`) holds for the target, with the source as the value it
 *   replaces, so a domain the source names is no new one; it refuses any e-mail address;
 * - a meta title holds at most 60 characters, a meta description at most 155;
 * - the target holds only Latin letters (Basic Latin, Latin-1, Latin Extended-A) and the
 *   punctuation French and Italian typography uses, or a character the source holds itself
 *   (`€`, `™`): no letter of another script that looks like a Latin one, and never a control or
 *   format character, the source's own included. A superscript or a vulgar fraction needs the
 *   source to hold it;
 * - the source holds text, and the target's length stays within a band of the source's.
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
  | 'character_reference'
  | 'seo_link' | 'seo_address' | 'seo_markup'
  | 'too_long'
  | 'foreign_character'
  | 'length_out_of_band'
  | 'empty'
  | 'empty_source';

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
const TYPOGRAPHY = new Set(['\u202f', '\u2018', '\u2019', '\u201c', '\u201d', '\u2013', '\u2014', '\u2026']);

/** Latin-1 characters that are a number: the superscripts one to three and the vulgar fractions. */
const NUMBER_SIGNS = new Set([0xb2, 0xb3, 0xb9, 0xbc, 0xbd, 0xbe]);

/** Whether a character may stand in any target: printable Basic Latin, Latin-1 but its controls,
 *  the soft hyphen (a format character a page does not show) and {@link NUMBER_SIGNS}, Latin
 *  Extended-A, and {@link TYPOGRAPHY}. */
function allowedChar(ch: string): boolean {
  const point = ch.codePointAt(0)!;
  if (point >= 0x20 && point <= 0x7e) return true;
  if (point >= 0xa0 && point <= 0xff) return point !== 0xad && !NUMBER_SIGNS.has(point);
  if (point >= 0x100 && point <= 0x17f) return true;
  return TYPOGRAPHY.has(ch);
}

/** Characters no target holds, whatever the source does: controls, format characters (the
 *  direction marks and overrides among them), line and paragraph separators. */
const NEVER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** What a page may read as a character reference: `&#`, `&#x` or `&` and a name, with or without
 *  the `;` a browser does not need. Compared as written, never decoded. */
const CHARACTER_REFERENCE = /&(?:#x?[\da-z]*|[a-z][a-z\d]*);?/giu;

/** Characters between digits that group thousands, after NFKC (which reads every no-break and
 *  thin space as a space): a space, an apostrophe (straight or curly). */
const GROUP_GAP = /(?<=\p{Nd})[ '\u2019](?=\p{Nd}{3}(?!\p{Nd}))/gu;

/** A number grouped by `.` in threes, then nothing of a number or a decimal comma: `1.000`,
 *  `12.500.000` and the `1.290` of `1.290,00` are thousands; `1.5`, `1.50` and `1.000.5` are not. */
const DOT_GROUPED = /(?<![\p{Nd}.,])\p{Nd}{1,3}(?:\.\p{Nd}{3})+(?=,\p{Nd}|(?![\p{Nd}]|[.,]\p{Nd}))/gu;

/** A decimal number standing alone, comma or point: compared without its trailing zeros, so `1,50`
 *  and `1,5` are one value and `1,0` is `1`. A number with a second separator (`1.000.5`) is no
 *  decimal and keeps its digits. */
const DECIMAL = /(?<![\p{Nd}.,])(\p{Nd}+)[.,](\p{Nd}+)(?![\p{Nd}]|[.,]\p{Nd})/gu;

/** Where a number touches a word: after a letter, or after a letter and a dot (`2x500`, `CHF19.90`,
 *  `réf.4711`). A gap there lets a number glued to a word be read with its unit. */
const GLUED = /(?<=\p{L}\.?)(?=\p{Nd})/gu;

/**
 * The spellings of a unit that `numbersIn` does not read, in French, Italian and German, each
 * with the unit it is read as. A closed list: a unit it does not hold leaves its number bare, and
 * a bare number is carried only by a bare one.
 */
export const UNIT_SPELLINGS: Readonly<Record<string, string>> = Object.freeze({
  litre: 'l', litres: 'l', litro: 'l', litri: 'l',
  millilitre: 'ml', millilitres: 'ml', millilitro: 'ml', millilitri: 'ml', milliliter: 'ml',
  centilitre: 'cl', centilitres: 'cl', centilitro: 'cl', centilitri: 'cl', zentiliter: 'cl',
  'décilitre': 'dl', 'décilitres': 'dl', decilitro: 'dl', decilitri: 'dl', deziliter: 'dl',
  gramme: 'g', grammes: 'g', grammo: 'g', grammi: 'g', gramm: 'g',
  kilogramme: 'kg', kilogrammes: 'kg', chilogrammo: 'kg', chilogrammi: 'kg', kilogramm: 'kg',
  milligramme: 'mg', milligrammes: 'mg', milligrammo: 'mg', milligrammi: 'mg', milligramm: 'mg',
  'mètre': 'm', 'mètres': 'm', metro: 'm', metri: 'm', meter: 'm',
  'centimètre': 'cm', 'centimètres': 'cm', centimetro: 'cm', centimetri: 'cm', zentimeter: 'cm',
  'millimètre': 'mm', 'millimètres': 'mm', millimetro: 'mm', millimetri: 'mm', millimeter: 'mm',
  'kilomètre': 'km', 'kilomètres': 'km', chilometro: 'km', chilometri: 'km', kilometer: 'km',
  'pièce': 'stk', 'pièces': 'stk', pezzo: 'stk', pezzi: 'stk',
  gr: 'g', lt: 'l', pz: 'stk', kilo: 'kg', kilos: 'kg',
});

/** A number and a spelling of {@link UNIT_SPELLINGS} after it, longest spelling first. */
const SPELLED_UNIT = new RegExp(
  String.raw`(\p{Nd}\s?)(${Object.keys(UNIT_SPELLINGS).sort((a, b) => b.length - a.length).join('|')})(?![\p{L}\p{Nd}])`,
  'giu',
);

/** A text as its numbers are compared: NFKC (`²` is `2`, `½` is `1⁄2`), a gap where a number
 *  touches a word, thousands separators dropped, decimals without trailing zeros, a spelled unit
 *  as the unit `numbersIn` reads. */
function numberText(text: string): string {
  return text.normalize('NFKC')
    .replace(GLUED, ' ')
    .replace(GROUP_GAP, '')
    .replace(DOT_GROUPED, (m) => m.replace(/\./g, ''))
    .replace(DECIMAL, (_m, whole: string, part: string) => {
      const kept = part.replace(/0+$/u, '');
      return kept === '' ? whole : `${whole}.${kept}`;
    })
    .replace(SPELLED_UNIT, (_m, number: string, spelled: string) => `${number}${UNIT_SPELLINGS[spelled.toLowerCase()] ?? spelled}`);
}

/** Every key of `wanted` stands in `held` as often. A key `fallback` names may take, once the
 *  others are matched, the key it names instead. */
function contained(held: readonly string[], wanted: readonly string[], fallback: (k: string) => string | null = () => null): boolean {
  const left = new Map<string, number>();
  for (const k of held) left.set(k, (left.get(k) ?? 0) + 1);
  const rest: string[] = [];
  for (const k of wanted) {
    const n = left.get(k) ?? 0;
    if (n === 0) rest.push(k);
    else left.set(k, n - 1);
  }
  for (const k of rest) {
    const other = fallback(k);
    const n = other === null ? 0 : left.get(other) ?? 0;
    if (n === 0) return false;
    left.set(other!, n - 1);
  }
  return true;
}

/** The count a bare number may stand for: "6 Stück" rendered "lot de 6 assiettes" drops the count
 *  word, not the number. A measure never stands for a bare number. */
function countOf(key: string): string | null {
  return key.endsWith('|') ? `${key}stk` : null;
}

function tokensOf(text: string): string[] {
  return numbersIn(text).map((t: TokenAt) => `${t.value}|${t.unit}`);
}

function digitRunsOf(text: string): string[] {
  return text.match(/\p{Nd}+/gu) ?? [];
}

/**
 * Whether every number of `target` stands in `source`, counted: each number and measure as
 * `numbersIn` reads it, value and unit alike (a number without a unit only by one without), and
 * each run of digits wherever it stands.
 */
function numbersCarried(source: string, target: string): boolean {
  const from = numberText(source);
  const to = numberText(target);
  return contained(tokensOf(from), tokensOf(to), countOf) && contained(digitRunsOf(from), digitRunsOf(to));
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
  if (source.trim() === '') return 'empty_source';
  if (target.trim() === '') return 'empty';
  const own = new Set(Array.from(source));
  for (const ch of target) {
    if (NEVER.test(ch) || !(allowedChar(ch) || own.has(ch))) return 'foreign_character';
  }
  const had = markersOf(source);
  for (const [kind, found] of markersOf(target)) {
    for (const marker of found) {
      if (!had.get(kind)!.has(marker)) return MARKER_REFUSAL[kind];
    }
  }
  // After the markers, so a link a reference hides is refused as the link it is.
  const references = new Set(Array.from(source.matchAll(CHARACTER_REFERENCE), (m) => m[0]));
  for (const m of target.matchAll(CHARACTER_REFERENCE)) {
    if (!references.has(m[0])) return 'character_reference';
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
 *
 * A word that opens the text or a sentence is never listed: a translation renders the source's
 * first word ("Olivenöl" as "Huile"), so nearly every first word would be one, and a brand the
 * source already puts first is no new name. What is left is a name made up and put first; the
 * back-translation, read on its own, and the review of every row before a translation run is
 * released are what show it.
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
