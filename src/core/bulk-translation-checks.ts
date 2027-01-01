/**
 * The checks a translated product text passes before a bulk run may write it.
 *
 * A translation run writes a model's French or Italian text beside the store's German one. The
 * German text is the source: a translation states nothing it does not. Each check reads only its
 * arguments, never throws, and answers per key whether the target is refused:
 * - every link, e-mail address, phone number and script marker of the target stands in the
 *   source of the same key, hidden ones included (`markersOf`);
 * - every number of the target stands in the source, counted, as one reading of both texts gives
 *   it: a value or a word a number stands in (`XR500`, `2x500`), with its unit. A number written
 *   twice needs two in the source, a measure the same unit (`m²` is no `m`, `µg` no `mg`), a
 *   number without a unit one without or a count (`6 Stück` as `lot de 6 assiettes`). Thousands
 *   separators, the decimal comma, trailing decimal zeros, character references and the German,
 *   French and Italian words for a unit are read alike on both sides. Every run of digits counts
 *   too, after NFKC, as a check behind the reading. What this reading leaves to the back-translation
 *   and the review of every row: a number written as a word (`douze`), and a measure word longer
 *   than three letters the unit table does not hold, which reads as the thing counted;
 * - neither text names a price (`namesPrice`), whatever the other checks say of it;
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
import { checkSeoText } from './seo-text.js';
import { defaultTreeAdapter, type DefaultTreeAdapterTypes } from 'parse5';
import { BLOCK_ELEMENTS, parseHtmlFragment, readWithinBounds, withinReadingBounds } from './html-tree.js';
import { TRANSLATION_BLOCKS } from './bulk-html.js';
import { namesPrice } from './translation-price.js';

/** The product fields a translation run writes. */
export type TranslationKey = 'title' | 'meta_title' | 'meta_description';

/** Whether `key` is one of the texts these checks know. A key they do not know is checked by none of them. */
export function isTranslationKey(key: string): key is TranslationKey {
  return key === 'title' || key === 'meta_title' || key === 'meta_description';
}

/** Why a target is refused. */
export type TranslationRefusal =
  | 'new_link' | 'new_email' | 'new_phone' | 'new_script'
  | 'new_number'
  | 'price'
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

/**
 * The words a unit is written as, in German, French and Italian, each with the unit it is read as.
 * A closed list, each unit in every form it takes after a number: singular, plural and the German
 * dative (`mit 40 Zentimetern`). `Grad` has one form as a measure; `Grade` and `Graden` are levels
 * and stay out. A word after a number that the list does not hold is a unit of its own, as written,
 * when it is short or holds a sign (`µ`, `°`, `%`, a digit); a longer word (`assiettes`, `Gläser`)
 * names what is counted, not a measure. Keys are lower case, after NFKC (`m²` is `m2`). A word of
 * up to three letters is a symbol, and its case is part of it (`mW` is no `MW`): it reads as the
 * table says only written all lower or all upper case, or as {@link CASED_UNITS} lists it.
 * The words that scale a number (`mille`, `Millionen`) are units too, so `5 mille` is no `5`.
 */
export const UNIT_WORDS: Readonly<Record<string, string>> = Object.freeze({
  l: 'l', lt: 'l', liter: 'l', litern: 'l', litre: 'l', litres: 'l', litro: 'l', litri: 'l',
  ml: 'ml', milliliter: 'ml', millilitern: 'ml', millilitre: 'ml', millilitres: 'ml', millilitro: 'ml', millilitri: 'ml',
  cl: 'cl', zentiliter: 'cl', zentilitern: 'cl', centilitre: 'cl', centilitres: 'cl', centilitro: 'cl', centilitri: 'cl',
  dl: 'dl', deziliter: 'dl', dezilitern: 'dl', 'd\u00e9cilitre': 'dl', 'd\u00e9cilitres': 'dl', decilitro: 'dl', decilitri: 'dl',
  g: 'g', gr: 'g', gramm: 'g', grammen: 'g', gramme: 'g', grammes: 'g', grammo: 'g', grammi: 'g',
  kg: 'kg', kilo: 'kg', kilos: 'kg', kilogramm: 'kg', kilogrammen: 'kg', kilogramme: 'kg', kilogrammes: 'kg', chilogrammo: 'kg', chilogrammi: 'kg',
  mg: 'mg', milligramm: 'mg', milligrammen: 'mg', milligramme: 'mg', milligrammes: 'mg', milligrammo: 'mg', milligrammi: 'mg',
  '\u03bcg': '\u00b5g', mcg: '\u00b5g', mikrogramm: '\u00b5g', mikrogramme: '\u00b5g', mikrogrammen: '\u00b5g', microgramme: '\u00b5g', microgrammes: '\u00b5g', microgrammo: '\u00b5g', microgrammi: '\u00b5g',
  m: 'm', meter: 'm', metern: 'm', 'm\u00e8tre': 'm', 'm\u00e8tres': 'm', metro: 'm', metri: 'm',
  cm: 'cm', zentimeter: 'cm', zentimetern: 'cm', 'centim\u00e8tre': 'cm', 'centim\u00e8tres': 'cm', centimetro: 'cm', centimetri: 'cm',
  mm: 'mm', millimeter: 'mm', millimetern: 'mm', 'millim\u00e8tre': 'mm', 'millim\u00e8tres': 'mm', millimetro: 'mm', millimetri: 'mm',
  km: 'km', kilometer: 'km', kilometern: 'km', 'kilom\u00e8tre': 'km', 'kilom\u00e8tres': 'km', chilometro: 'km', chilometri: 'km',
  m2: 'm2', qm: 'm2', mq: 'm2', m3: 'm3', cm2: 'cm2', cm3: 'cm3', mm2: 'mm2', mm3: 'mm3', km2: 'km2',
  stk: 'stk', 'st\u00fcck': 'stk', 'st\u00fccke': 'stk', 'st\u00fccken': 'stk', pcs: 'stk', pce: 'stk', 'pi\u00e8ce': 'stk', 'pi\u00e8ces': 'stk', pezzo: 'stk', pezzi: 'stk', pz: 'stk',
  zoll: 'in', pouce: 'in', pouces: 'in', pollice: 'in', pollici: 'in', '"': 'in',
  oz: 'oz', unze: 'oz', unzen: 'oz', once: 'oz', onces: 'oz', oncia: 'oz',
  ie: 'ie', ui: 'ie', iu: 'ie',
  '\u00b0c': '\u00b0c', '%': '%', mah: 'mah', kwh: 'kwh', kw: 'kw',
  w: 'w', watt: 'w', watts: 'w', v: 'v', volt: 'v', volts: 'v', amp: 'A', amps: 'A', ampere: 'A', amperes: 'A', 'amp\u00e8re': 'A', 'amp\u00e8res': 'A',
  kcal: 'kcal', kalorie: 'kcal', kalorien: 'kcal', caloria: 'kcal', calorie: 'kcal', calories: 'kcal',
  j: 'j', joule: 'j', joules: 'j', kj: 'kj', kilojoule: 'kj', kilojoules: 'kj', lm: 'lm', lumen: 'lm', lumens: 'lm', mmol: 'mmol',
  '\u00b0': '\u00b0', grad: '\u00b0', 'degr\u00e9': '\u00b0', 'degr\u00e9s': '\u00b0', grado: '\u00b0', gradi: '\u00b0',
  t: 't', tonne: 't', tonnen: 't', tonnes: 't', tonnellata: 't', tonnellate: 't',
  in: 'in', inch: 'in', inches: 'in',
  'unit\u00e9': 'ie', 'unit\u00e9s': 'ie', 'unit\u00e0': 'ie',
  '\u03bcl': '\u00b5l', mikroliter: '\u00b5l', mikrolitern: '\u00b5l', microlitre: '\u00b5l', microlitres: '\u00b5l', microlitro: '\u00b5l', microlitri: '\u00b5l',
  prozent: '%', prozente: '%', prozenten: '%', percent: '%', percento: '%', pourcent: '%',
  chilo: 'kg', chili: 'kg', hg: 'hg', etto: 'hg', etti: 'hg', lb: 'lb', lbs: 'lb', livre: 'lb', livres: 'lb', libbra: 'lb', libbre: 'lb',
  tausend: 'e3', mille: 'e3', mila: 'e3',
  million: 'e6', millions: 'e6', millionen: 'e6', milione: 'e6', milioni: 'e6',
  milliard: 'e9', milliards: 'e9', milliarde: 'e9', milliarden: 'e9', miliardo: 'e9', miliardi: 'e9',
  chf: 'chf', fr: 'chf', sfr: 'chf', eur: '\u20ac', euro: '\u20ac', euros: '\u20ac', '\u20ac': '\u20ac', usd: '$', '$': '$', gbp: '\u00a3', '\u00a3': '\u00a3',
});

/**
 * Short words that follow a number without naming its unit ("2 et 3", "6 de", "5 und"): articles,
 * conjunctions and prepositions of German, French and Italian. A closed list; a short word it does
 * not hold is read as a unit, the strict direction.
 */
export const NUMBER_STOPWORDS: ReadonlySet<string> = new Set([
  '\u00e0', 'au', 'aux', 'de', 'du', 'des', 'en', 'et', 'la', 'le', 'les', 'ou', 'un', 'une', 'par', 'sur',
  'a', 'ad', 'al', 'da', 'di', 'del', 'e', 'ed', 'il', 'lo', 'gli', 'i', 'o', 'per', 'su', 'una', 'con',
  'am', 'an', 'auf', 'aus', 'bei', 'bis', 'das', 'dem', 'den', 'der', 'die', 'ein', 'im', 'je', 'mit', 'und', 'von', 'zu', 'zum', 'zur', 'f\u00fcr',
]);

/** Symbols written in mixed case, each with the unit it is read as. */
export const CASED_UNITS: Readonly<Record<string, string>> = Object.freeze({
  A: 'A', mL: 'ml', cL: 'cl', dL: 'dl', Ml: 'ml', Cl: 'cl', Dl: 'dl', kWh: 'kwh', kW: 'kw', mAh: 'mah', kJ: 'kj',
  Kg: 'kg', Km: 'km', Lt: 'l', Gr: 'g', Stk: 'stk', Pcs: 'stk', Pce: 'stk', Pz: 'stk', Fr: 'chf', Sfr: 'chf', Chf: 'chf', Eur: '\u20ac',
});

/** A unit written before its number (`CHF 19.90`, `€ 5`), read as the unit after it would be. */
const CURRENCY_BEFORE = new Set(['chf', 'fr', 'sfr', 'eur', 'euro', '\u20ac', 'usd', '$', 'gbp', '\u00a3']);

/** The units that are a currency: one before its number is read as its unit, and a measure after
 *  it (`CHF/kg`) is part of it. */
const CURRENCY_UNITS = new Set(['chf', '\u20ac', '$', '\u00a3']);

/** The units that scale their number: a measure of the table after one is part of the unit
 *  (`5 mille litres`); any other word after it is what is counted (`5 Millionen Mal`). */
const SCALE_UNITS = new Set(['e3', 'e6', 'e9']);
const MEASURES: ReadonlySet<string> = new Set(Object.values(UNIT_WORDS));

/** What French and Italian put between a scale word and what it scales: `2 millions de litres`,
 *  `1 million d'unités`, `2 milioni di pezzi`. German puts nothing there (`2 Millionen Liter`). */
const SCALE_LINK = /^[ \u00a0\u202f\u2009]+(?:d[ei][ \u00a0\u202f\u2009]|d['\u2019])/iu;

/** Words that make the measure after a currency one per (`CHF 24.90 pro kg`, `12 € le kg`). */
const PER_WORDS = new Set(['pro', 'je', 'par', 'le', 'la', '\u00e0', 'per', 'al']);

/** Signs that are a unit on their own after a number. */
const UNIT_SIGNS = new Set(['%', '\u20ac', '$', '\u00a3', '"']);

/** Characters that may stand inside a number between digits: the decimal and grouping marks. */
const MARKS = new Set(['.', ',', '\'', '\u2019']);
/** Characters that group thousands between a digit and three more: spaces of every width. */
const GAPS = new Set([' ', '\u00a0', '\u202f', '\u2009']);
/** Characters that may stand between a number and its unit, or a currency and its number. */
const WINDOW = new Set([...GAPS, '-', '/', '(', '[']);
/** Signs a value may carry: the hyphen-minus, the plus, the plus-minus, the en dash French
 *  typography writes for a minus, and the minus sign. */
const SIGNS = new Set(['-', '+', '\u00b1', '\u2013', '\u2212']);
/** Signs a word may stand right before: a hyphen after a word joins it (`USB-3`), these never do. */
const DASH_SIGNS = new Set(['\u2013', '\u2212']);

const isDigit = (ch: string | undefined): boolean => ch !== undefined && /^\p{Nd}$/u.test(ch);
const isNumberChar = (ch: string | undefined): boolean => ch !== undefined && /^\p{N}$/u.test(ch);
const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /^[\p{L}\p{N}]$/u.test(ch);

/** What a page may read as a character reference: `&#`, `&#x` or `&` and a name, with or without
 *  the `;` a browser does not need. Compared as written, never decoded for that comparison. */
const CHARACTER_REFERENCE = /&(?:#x?[\da-z]*|[a-z][a-z\d]*);?/giu;

/** The named references a number may be written with, decoded for reading numbers only. */
const NAMED: Readonly<Record<string, string>> = {
  amp: '&', nbsp: '\u00a0', frac12: '\u00bd', half: '\u00bd', frac14: '\u00bc', frac34: '\u00be',
  sup1: '\u00b9', sup2: '\u00b2', sup3: '\u00b3', micro: '\u00b5', deg: '\u00b0', euro: '\u20ac', times: '\u00d7',
};

/** A text with its character references decoded, for reading its numbers. A reference that names
 *  nothing this knows stays as written. */
function decoded(text: string): string {
  return text.replace(CHARACTER_REFERENCE, (ref) => {
    const body = ref.replace(/^&|;$/gu, '');
    let point: number | null = null;
    if (/^#x[\da-f]+$/iu.test(body)) point = Number.parseInt(body.slice(2), 16);
    else if (/^#\d+$/u.test(body)) point = Number.parseInt(body.slice(1), 10);
    else return ownValue(NAMED, body) ?? ref;
    return point !== null && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ref;
  });
}

/** A table's own value for a key; a key a plain object inherits (`constructor`, `__proto__`) names nothing. */
function ownValue(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** The unit a word after a number names, `''` for none. A longer word is read in any case; a
 *  symbol (up to three letters, or holding a sign) keeps its case. */
function unitOf(word: string): string {
  const w = word.normalize('NFKC');
  const lower = w.toLowerCase();
  if (Array.from(w).length > 3 && !/[\u00b5\u03bc\u00b0%\p{N}]/u.test(w)) return ownValue(UNIT_WORDS, lower) ?? '';
  if (w === lower && NUMBER_STOPWORDS.has(w)) return '';
  const known = ownValue(CASED_UNITS, w) ?? (w === lower || w === w.toUpperCase() ? ownValue(UNIT_WORDS, lower) : undefined);
  return known ?? w;
}

/**
 * A number's value as it is compared: grouping marks dropped, the decimal mark a point, trailing
 * decimal zeros dropped. With both `.` and `,` the last is the decimal mark; one `.` before three
 * digits groups (`1.500` is fifteen hundred), one `,` is a decimal mark (`1,500` is one and a half).
 * Marks in any other pattern (`1.000.5`) are kept as written.
 */
function valueOf(core: string): string {
  // A grouping mark stands only before three digits that end a group (`1'500`, never `1'5`).
  if (/[ '\u00a0\u202f\u2009\u2019](?!\p{Nd}{3}(?!\p{Nd}))/u.test(core)) return core;
  let s = core.replace(/[ '\u00a0\u202f\u2009\u2019]/gu, '');
  const dots = s.split('.').length - 1;
  const commas = s.split(',').length - 1;
  const grouped = (mark: string): boolean => s.split(mark).slice(1).every((part) => part.length === 3);
  if (dots > 0 && commas > 0) {
    const decimal = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ',';
    const group = decimal === '.' ? ',' : '.';
    const head = s.slice(0, s.lastIndexOf(decimal));
    if (head.split(decimal).length > 1) return s;
    s = `${head.split(group).join('')}.${s.slice(s.lastIndexOf(decimal) + 1)}`;
  } else if (dots > 0) {
    if (dots > 1 || s.split('.')[1]!.length === 3) {
      if (!grouped('.')) return s;
      s = s.split('.').join('');
    }
  } else if (commas > 0) {
    if (commas > 1) return grouped(',') ? s.split(',').join('') : s;
    // One `,` before exactly three digits may group (`1,000`) or not (`1,500 kg`): kept as written.
    if (s.split(',')[1]!.length === 3) return s;
    s = s.replace(',', '.');
  }
  if (!s.includes('.')) return s;
  const [whole, part] = s.split('.') as [string, string];
  const kept = part.replace(/0+$/u, '');
  return kept === '' ? whole : `${whole}.${kept}`;
}

/** One number a text states: its value, or a word it stands in as written (`xr500`, `2x500`),
 *  with the unit after it (`''` for none), and where it stands. */
interface NumberToken { key: string; start: number; end: number }

/**
 * The numbers a text states, in one pass over the text as written. A word that holds a digit is
 * one number: a value (`1 000,50`), a value with its unit glued on (`500ml`, `500mcg`), a currency
 * and its value (`CHF19.90`), or else a word the number stands in, kept whole and compared as
 * written (`XR500`, `2x500`): never a bare number besides. The unit is the word or sign after it,
 * with any spaces and at most three of `-`, `/`, `(`, `[` between (`500-mg`, `60 (UI)`); a unit
 * after a `/` is a measure per (`24.90/kg` is no `24.90 kg`). A currency before the number, as far
 * away, is its unit and wins over one after it, and a measure per after a currency is part of it
 * (`€ 12 / kg` is `12 €/kg`, as is `12 € le kg`). A currency that a mark parts from the number
 * before it, with the next number right after it, belongs to that next number (`3 - CHF 12`), and so
 * does `in` (`2-in-1`). A currency or a scale word takes the measure after it along (`CHF 2
 * Millionen`, `5 mille kilos`).
 * A sign right before a value is part of it unless a number stands before it (`10-20 cm` is two
 * numbers); a `-` or `+` also not when a word touches it (`USB-3`). A `.` or `,` right before a value
 * with no word or number before it is its decimal mark (`,5 l` is half a litre).
 */
function numberTokensOf(text: string): NumberToken[] {
  const out: NumberToken[] = [];
  const chars = Array.from(text);
  const at = (i: number): string | undefined => chars[i];
  let previousWord = '';
  let previousEnd = -2;

  /** Where the window after `from` ends: any spaces, and at most three of `-`, `/`, `(`, `[`. */
  const windowEnd = (from: number): { end: number; per: boolean; marks: number } => {
    let k = from;
    let marks = 0;
    let per = false;
    while (k < chars.length) {
      const c = at(k)!;
      if (GAPS.has(c)) { k += 1; continue; }
      if (WINDOW.has(c) && marks < 3) {
        if (c === '/') per = true;
        marks += 1;
        k += 1;
        continue;
      }
      break;
    }
    return { end: k, per, marks };
  };

  /** Whether a number starts right after `from`, across spaces only. */
  const numberNext = (from: number): boolean => {
    let k = from;
    while (GAPS.has(at(k) ?? '')) k += 1;
    if (SIGNS.has(at(k) ?? '')) k += 1;
    return isDigit(at(k));
  };

  /** Whether a number starts right after `from`, across the window or a sign. */
  const numberFollows = (from: number): boolean => {
    let k = windowEnd(from).end;
    if (SIGNS.has(at(k) ?? '')) k += 1;
    return isDigit(at(k));
  };

  /** Whether the word read last is a currency standing right before `start`, across the window. */
  const currencyBefore = (start: number): boolean => {
    if (!CURRENCY_BEFORE.has(previousWord) || previousEnd < 0) return false;
    let marks = 0;
    for (let k = previousEnd; k < start; k += 1) {
      const c = at(k)!;
      if (GAPS.has(c)) continue;
      if (!(WINDOW.has(c) || SIGNS.has(c)) || ++marks > 3) return false;
    }
    return true;
  };

  /** The unit after `from`, across the window: a sign, `°` and its letters, or a word (`pour cent`
   *  and `per cento` as one), with whether a `/` stood before it. */
  const unitAfter = (from: number, afterCurrency = false): { unit: string; end: number; per: boolean } | null => {
    const { end: k, per: slash, marks } = windowEnd(from);
    let per = slash;
    const next = at(k);
    let unit = '';
    let end = k;
    let joins = false;
    if (next !== undefined && UNIT_SIGNS.has(next)) {
      unit = UNIT_WORDS[next]!;
      end = k + 1;
    } else if (next === '\u00b0') {
      end = k + 1;
      while (/^\p{L}$/u.test(at(end) ?? '')) end += 1;
      unit = unitOf(chars.slice(k, end).join(''));
    } else if (/^\p{L}$/u.test(next ?? '')) {
      while (isWordChar(at(end))) end += 1;
      const word = chars.slice(k, end).join('').toLowerCase();
      joins = word === 'in';
      if (word === 'pour' || word === 'per') {
        let e = end;
        while (GAPS.has(at(e) ?? '')) e += 1;
        const w = e;
        while (isWordChar(at(e))) e += 1;
        const second = chars.slice(w, e).join('').toLowerCase();
        if (e > end && (second === 'cent' || second === 'cento')) {
          unit = '%';
          end = e;
        }
      }
      if (unit === '' && afterCurrency && PER_WORDS.has(word)) {
        let e = end;
        while (GAPS.has(at(e) ?? '')) e += 1;
        const w = e;
        while (isWordChar(at(e))) e += 1;
        const measure = e > w ? unitOf(chars.slice(w, e).join('')) : '';
        if (MEASURES.has(measure) && !CURRENCY_UNITS.has(measure)) {
          unit = measure;
          per = true;
          end = e;
        }
      }
      if (unit === '') unit = unitOf(chars.slice(k, end).join(''));
    }
    if (unit === '') return null;
    // A currency that a mark parts from the number before it and that the next number follows across
    // spaces belongs to that number (`3 - CHF 12`); `in` with a number after it joins (`2-in-1`).
    if (CURRENCY_UNITS.has(unit) && marks > 0 && numberNext(end)) return null;
    if (joins && numberFollows(end)) return null;
    return { unit: per ? `/${unit}` : unit, end, per };
  };

  let i = 0;
  while (i < chars.length) {
    const ch = at(i)!;
    if (!isWordChar(ch)) {
      if (UNIT_SIGNS.has(ch)) {
        previousWord = ch;
        previousEnd = i + 1;
      }
      i += 1;
      continue;
    }
    // A word: letters and digits, with a mark between two digits, or a gap before three digits that
    // end a number.
    let j = i;
    let numeric = true;
    while (j < chars.length) {
      const c = at(j);
      if (isWordChar(c)) {
        if (!isNumberChar(c)) numeric = false;
        j += 1;
        continue;
      }
      if (c !== undefined && MARKS.has(c) && isNumberChar(at(j - 1)) && isNumberChar(at(j + 1))) { j += 2; continue; }
      if (numeric && c !== undefined && GAPS.has(c) && isDigit(at(j - 1)) && isDigit(at(j + 1)) && isDigit(at(j + 2)) && isDigit(at(j + 3))
        && !isWordChar(at(j + 4))) { j += 4; continue; }
      break;
    }
    const word = chars.slice(i, j).join('');
    const start = i;
    i = j;
    if (!/\p{N}/u.test(word)) {
      previousWord = word.normalize('NFKC').toLowerCase();
      previousEnd = j;
      continue;
    }
    // A sign or a decimal mark right before the value, with no number before it across gaps (a
    // range), and no word touching it unless the sign is a dash that never joins words.
    const before = at(start - 1);
    let sign = '';
    let lead = false;
    if (isDigit(at(start)) && before !== undefined && (!isWordChar(at(start - 2)) || DASH_SIGNS.has(before))) {
      let p = start - 2;
      while (p >= 0 && GAPS.has(at(p)!)) p -= 1;
      if (!isNumberChar(at(p))) {
        if (SIGNS.has(before)) sign = DASH_SIGNS.has(before) ? '-' : before;
        else if ((before === '.' || before === ',') && !isWordChar(at(start - 2))) lead = true;
      }
    }
    const value = (t: string): string => {
      if (!lead) return sign + valueOf(t);
      if (!/^\p{Nd}+$/u.test(t)) return `${sign}${before!}${t}`;
      const part = t.replace(/0+$/u, '');
      return part === '' ? `${sign}0` : `${sign}0.${part}`;
    };
    let core: string;
    let unit = '';
    const glued = /^(\p{N}[\p{N}.,'\u2019 \u00a0\u202f\u2009]*?)(\p{L}+)$/u.exec(word);
    const currency = /^(chf|sfr|fr|eur|usd|gbp)(\p{Nd}[\p{Nd}.,'\u2019]*)$/iu.exec(word);
    if (/^[\p{N}.,'\u2019 \u00a0\u202f\u2009]+$/u.test(word)) {
      core = value(word);
    } else if (glued !== null && unitOf(glued[2]!) !== '') {
      core = value(glued[1]!);
      unit = unitOf(glued[2]!);
    } else if (currency !== null) {
      core = valueOf(currency[2]!);
      unit = UNIT_WORDS[currency[1]!.toLowerCase()]!;
    } else {
      core = `#${word.toLowerCase()}`;
    }
    if (unit === '' && currencyBefore(start)) unit = UNIT_WORDS[previousWord]!;
    if (unit === '') {
      const after = unitAfter(i);
      if (after !== null) {
        unit = after.unit;
        i = after.end;
      }
    }
    // A currency or a scale word takes along the measure after it (`CHF 2 Millionen`, `5 mille
    // litres`, `5 Millionen CHF`, `2 millions de litres`), or a measure per (`€ 12 / kg`, `CHF 24.90 pro kg`).
    if (CURRENCY_UNITS.has(unit) || SCALE_UNITS.has(unit)) {
      const link = SCALE_UNITS.has(unit) ? SCALE_LINK.exec(chars.slice(i, i + 8).join(''))?.[0].length ?? 0 : 0;
      const after = unitAfter(i + link, CURRENCY_UNITS.has(unit));
      if (after !== null && (after.per
        || (MEASURES.has(after.unit) && !(CURRENCY_UNITS.has(unit) && CURRENCY_UNITS.has(after.unit))))) {
        unit = after.per ? `${unit}${after.unit}` : `${unit} ${after.unit}`;
        i = after.end;
      }
    }
    out.push({ key: `${core}|${unit}`, start, end: i });
    previousWord = '';
    previousEnd = -2;
  }
  return out;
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

/** The count a number without a unit may stand for: "6 Stück" rendered "lot de 6 assiettes" drops
 *  the count word, not the number. A measure never stands for a number without a unit. */
function countOf(key: string): string | null {
  return key.endsWith('|') ? `${key}stk` : null;
}

/** Every run of digits a text holds after NFKC (`½` is `1⁄2`, `²` is `2`), the numbers it states
 *  read as their values: a check behind the tokens that a digit the reading missed is still counted. */
function digitRunsOf(text: string, tokens: readonly NumberToken[]): string[] {
  const chars = Array.from(text);
  for (const t of tokens) for (let i = t.start; i < t.end; i += 1) chars[i] = ' ';
  const rest = `${chars.join('')} ${tokens.map((t) => t.key).join(' ')}`;
  return rest.normalize('NFKC').match(/\p{Nd}+/gu) ?? [];
}

/**
 * Whether every number of `target` stands in `source`, counted: each as its value or word and its
 * unit (a number without a unit only by one without, or by a count), and each run of digits.
 * Character references are read as what a page shows.
 */
function numbersCarried(source: string, target: string): boolean {
  return numbersCarriedIn(decoded(source), decoded(target));
}

/** {@link numbersCarried} on texts already decoded, as a reader sees them: decoding them again would
 *  read a written `&#53;` as the digit it names. */
function numbersCarriedIn(from: string, to: string): boolean {
  const held = numberTokensOf(from);
  const wanted = numberTokensOf(to);
  return contained(held.map((t) => t.key), wanted.map((t) => t.key), countOf)
    && contained(digitRunsOf(from, held), digitRunsOf(to, wanted));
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
  const references = Array.from(source.matchAll(CHARACTER_REFERENCE), (m) => m[0]);
  if (!contained(references, Array.from(target.matchAll(CHARACTER_REFERENCE), (m) => m[0]))) return 'character_reference';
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
  // Last, so a text another check refuses keeps that reason.
  return textNamesPrice(source) || textNamesPrice(target) ? 'price' : null;
}

/** Whether a title or a meta text names a price, read as written and with every character reference
 *  decoded as a page does that sets it in unescaped; a `<` in it opens no tag here. */
export function textNamesPrice(text: string): boolean {
  return namesPrice(text) || bodyNamesPrice(text.replaceAll('<', '&lt;'));
}

/** Where a description's text parts into blocks: the skeleton a translation keeps, and every
 *  other block element. */
const TEXT_BLOCKS: ReadonlySet<string> = new Set([...BLOCK_ELEMENTS, ...TRANSLATION_BLOCKS]);

/**
 * The ways a description's text is read for what it states. A line break and a cell's edge are read
 * three ways, because each way hides something another shows: `parted`, a line break parts the words
 * on its two sides and a cell is a block of its own (a host split at a break cannot hide behind a
 * dot rule); `spaced`, a line break is a space (a number keeps its unit across it); `joined`, a line
 * break and a cell's edge part nothing (a host split there reads whole). A block element parts the
 * text on every reading.
 */
const BODY_READINGS = ['parted', 'spaced', 'joined'] as const;
type BodyReading = typeof BODY_READINGS[number];

/** The text of a description on `reading`, block by block, and the text of its `alt` and `title`
 *  attributes: text nodes with their references decoded, a template left out, its own attributes
 *  with its content, white space between blocks not counted. A block with no text is no block. */
function bodyTextOf(value: string, reading: BodyReading): { blocks: string[]; attributes: string[] } {
  const blocks: string[] = [];
  const attributes: string[] = [];
  const parts = reading === 'joined' ? BLOCK_ELEMENTS : TEXT_BLOCKS;
  const lineBreak = reading === 'parted' ? '\n' : reading === 'spaced' ? ' ' : '';
  let current = '';
  const flush = (): void => {
    if (current.trim() !== '') blocks.push(current);
    current = '';
  };
  const visit = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
    for (const node of defaultTreeAdapter.getChildNodes(parent)) {
      if (defaultTreeAdapter.isTextNode(node)) current += node.value;
      else if (defaultTreeAdapter.isElementNode(node)) {
        if (node.tagName === 'template') continue;
        for (const a of node.attrs) if (a.name === 'alt' || a.name === 'title') attributes.push(a.value);
        if (node.tagName === 'br') {
          current += lineBreak;
          continue;
        }
        const block = parts.has(node.tagName);
        if (block) flush();
        visit(node);
        if (block) flush();
      }
    }
  };
  visit(parseHtmlFragment(value));
  flush();
  return { blocks, attributes };
}

/**
 * Why the translated description `target` of the German description `source` may not be written,
 * read on its text, or null: the markup is {@link checkTranslatedMarkup}'s, checked before this, so
 * the two hold the same blocks in the same order. On the text of all blocks, a link, an address or a
 * number the source does not state, and in the text and the `alt` and `title` attributes a character
 * the source does not hold and no target may (white space between blocks aside); on each block, the
 * length band against the source's block of the same place, so a dropped paragraph shows. No SEO
 * check and no length bound: it is no SEO text. References are read decoded, as the reader sees them.
 *
 * Invariant: links, addresses and numbers are compared on every one of {@link BODY_READINGS}, source
 * and target read the same way, and a refusal on any one reading refuses. A reading only adds
 * refusals; none vouches for what another refuses.
 */
export function translatedBodyRefusal(source: string, target: string): TranslationRefusal | null {
  const from = bodyTextOf(source, 'parted');
  const to = bodyTextOf(target, 'parted');
  const fromText = from.blocks.join('\n');
  const toText = to.blocks.join('\n');
  if (fromText.trim() === '') return 'empty_source';
  if (toText.trim() === '') return 'empty';
  const spaced = (text: string): string => text.replace(/[\t\n\f\r]/g, ' ');
  const own = new Set(Array.from(spaced([fromText, ...from.attributes].join(' '))));
  for (const ch of spaced([toText, ...to.attributes].join(' '))) {
    if (NEVER.test(ch) || !(allowedChar(ch) || own.has(ch))) return 'foreign_character';
  }
  const readings = BODY_READINGS.map((reading) => [
    bodyTextOf(source, reading).blocks.join('\n'),
    bodyTextOf(target, reading).blocks.join('\n'),
  ] as const);
  for (const [fromRead, toRead] of readings) {
    const had = markersOf(fromRead);
    for (const [kind, found] of markersOf(toRead)) {
      for (const marker of found) {
        if (!had.get(kind)!.has(marker)) return MARKER_REFUSAL[kind];
      }
    }
  }
  for (const [fromRead, toRead] of readings) {
    if (!numbersCarriedIn(fromRead, toRead)) return 'new_number';
  }
  if (from.blocks.length !== to.blocks.length) return 'length_out_of_band';
  for (let i = 0; i < from.blocks.length; i++) {
    const m = length(from.blocks[i]!.trim());
    const n = length(to.blocks[i]!.trim());
    const low = Math.min(m * LENGTH_RATIO_MIN, m - LENGTH_SLACK);
    const high = Math.max(m * LENGTH_RATIO_MAX, m + LENGTH_SLACK);
    if (n < low || n > high) return 'length_out_of_band';
  }
  return bodyNamesPrice(source) || bodyNamesPrice(target) ? 'price' : null;
}

/** Where {@link bodyNamesPrice} reads an element's edge as a blank, one reading per entry; nothing
 *  elsewhere. The first two are the readings of {@link BODY_READINGS}, so a price is seen wherever
 *  they show one; the others add the cases beside them. */
const PRICE_EDGES: readonly ((tag: string, empty: boolean) => boolean)[] = [
  // A line and a cell each their own: `C<span></span>HF<br>Lieferung`.
  (tag) => tag === 'br' || TEXT_BLOCKS.has(tag),
  // A row and a broken line in one: `49.</td><td>–`, `49.<br>–`.
  (tag) => BLOCK_ELEMENTS.has(tag),
  // An element without child nodes parts too, and every text block, a cell as well as a paragraph:
  // `C<b>HF</b><img>Lieferung`.
  (tag, empty) => empty || TEXT_BLOCKS.has(tag),
  // Every element parts: `<span>49 CHF</span>Lieferung`.
  () => true,
  // None does.
  () => false,
];

/**
 * Whether a description names a price, in an `alt` or `title` attribute or in its text, a template
 * left out, its own attributes with its content: seen on any one reading of {@link PRICE_EDGES}.
 * One parse, and none past the reading bounds: such a description is not read here and fails the
 * markup check.
 */
export function bodyNamesPrice(value: string): boolean {
  const tree = readWithinBounds(value);
  if (tree === null) return false;
  const read = PRICE_EDGES.map(() => '');
  const add = (part: (edge: (typeof PRICE_EDGES)[number]) => string): void => {
    PRICE_EDGES.forEach((edge, i) => { read[i] += part(edge); });
  };
  const visit = (parent: Parameters<typeof defaultTreeAdapter.getChildNodes>[0]): void => {
    for (const node of defaultTreeAdapter.getChildNodes(parent)) {
      if (defaultTreeAdapter.isTextNode(node)) add(() => node.value);
      else if (defaultTreeAdapter.isElementNode(node) && node.tagName !== 'template') {
        for (const a of node.attrs) if (a.name === 'alt' || a.name === 'title') read.push(a.value);
        const empty = defaultTreeAdapter.getChildNodes(node).length === 0;
        const edges = (edge: (typeof PRICE_EDGES)[number]): string => (edge(node.tagName, empty) ? ' ' : '');
        add(edges);
        visit(node);
        add(edges);
      }
    }
  };
  visit(tree);
  return read.some(namesPrice);
}

/**
 * Whether a translated body passes {@link translatedBodyRefusal}, asked only within the reading
 * bounds: that check parses both texts and reads each element's attributes, copies included. A
 * text beyond the bounds does not pass. For a caller that has not asked the markup check first.
 */
export function translatedBodyPasses(source: string, target: string): boolean {
  return withinReadingBounds(source) && withinReadingBounds(target) && translatedBodyRefusal(source, target) === null;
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
