// Which numbers and measures a bulk target's new text states that nothing the run read carries.
//
// A text the planner or the judge writes may state a fact the product does not have: a volume, a
// size, a share. The preview marks each number or measure of a changed text field that stands
// neither in the target's before-image nor in what the preview read of the target (its whole
// read, kept as the set of numbers it holds, never as text). Deterministic and plain: a mark says
// "lynox read this nowhere", not "this is wrong". A conversion ("1,5 l" written as "1500 ml") is
// marked too; the page says that such a mark may be right.
//
// Words are read the same way, from a fixed list of claim stems (`bulk-claim-words.ts`): a material,
// an origin, a seal, a quality or sustainability claim the new text makes and nothing read carries
// in any of the stem's forms. A colour or a name is not on the list.
//
// Words and units are also read by their plain letters (an accent the list does not have dropped, a
// Cyrillic or Greek letter taken for the Latin one it looks like). Such a claim only adds marks: a read that states it the same
// way carries it, and it never carries one the new text states outright.

import { createHash } from 'node:crypto';
import { DecodingMode, EntityDecoder, htmlDecodeTree, replaceCodePoint } from 'entities/decode';
import { CLAIM_UNIT, claimWordsIn, isLookalike, plainLetters, stemSpanIn, ZERO_WIDTH } from './bulk-claim-words.js';
import { UNIT_WORDS } from './bulk-translation-checks.js';
import { printCodePoint } from './hidden-chars.js';

/** Units a measure may carry, lower case. Each maps to the form it is compared in. */
const OWN_UNITS: ReadonlyArray<readonly [string, string]> = [
  ['liter', 'l'], ['litre', 'l'], ['stück', 'stk'], ['stk', 'stk'], ['pcs', 'stk'],
  ['mah', 'mah'], ['kwh', 'kwh'], ['kw', 'kw'],
  ['ml', 'ml'], ['cl', 'cl'], ['dl', 'dl'], ['mm', 'mm'], ['cm', 'cm'], ['km', 'km'], ['kg', 'kg'], ['mg', 'mg'],
  ['°c', '°c'], ['%', '%'], ['l', 'l'], ['m', 'm'], ['g', 'g'], ['w', 'w'], ['v', 'v'],
];

/** Words of the unit table of the translation checks that are no plain unit word in a product text:
 *  "3 chili" is a spice, "2 livres" are books. */
const UNIT_WORDS_AMBIGUOUS: ReadonlySet<string> = new Set(['chili', 'livre', 'livres']);
/** Forms of that table that scale or price a number: no measure of the product. */
const NO_MEASURE: ReadonlySet<string> = new Set(['e3', 'e6', 'e9', 'chf', '\u20ac', '$', '\u00a3']);

/**
 * Every spelling a unit is read in, lower case, longest first so `ml` is not read as `m`: the own
 * units; the unit words of five letters or more and the micro forms of the translation checks'
 * table (`UNIT_WORDS`), one list for both, so "500 Milliliter" and "5 \u00b5g" are measures and
 * not a bare number any equal value carries; and the signs that are a unit in one character (`\u3396`,
 * `\u2103`), each as the unit it folds to. A sign is matched as it stands, so the bounds of numbers
 * and words stay those of the text.
 */
const UNITS: ReadonlyArray<readonly [string, string]> = (() => {
  const all = new Map<string, string>(OWN_UNITS);
  for (const [word, unit] of Object.entries(UNIT_WORDS)) {
    if (all.has(word) || NO_MEASURE.has(unit) || UNIT_WORDS_AMBIGUOUS.has(word) || !/^\p{L}+$/u.test(word)) continue;
    const micro = unit.startsWith('\u00b5');
    if (word.length >= 5 || micro) all.set(word, unit);
    // The micro sign and the Greek mu are two characters a reader cannot tell apart.
    if (micro && word.includes('\u03bc')) all.set(word.replace('\u03bc', '\u00b5'), unit);
  }
  for (const [from, to] of [[0x2100, 0x214f], [0x3380, 0x33ff]] as const) {
    for (let cp = from; cp <= to; cp++) {
      const sign = String.fromCodePoint(cp);
      if (/\p{L}/u.test(sign)) continue;
      const unit = all.get(sign.normalize('NFKC').toLowerCase());
      if (unit !== undefined) all.set(sign, unit);
    }
  }
  return [...all].sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1));
})();
/** Each spelling a unit is read in ({@link UNITS}) with the form it is compared in. */
export const UNIT_FORM: ReadonlyMap<string, string> = new Map(UNITS);
/** The spellings as one alternation of the number pattern, each as it stands. */
const UNIT_ALTERNATION = UNITS.map(([u]) => u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

/** A number: digits of any script, grouped by `.`, `,` or `'`; then, after blanks (a no-break space
 *  and its HTML references included), an optional unit. Not inside a word or a longer number: no
 *  letter, digit or separator before it, and no letter or digit after the number or its unit. */
const NUMBER_RE = new RegExp(
  String.raw`(?<![\p{L}\p{Nd}.,'])(\p{Nd}+(?:[.,']\p{Nd}+)*)` +
  // Across a line break too: in HTML "500<newline>ml" reads as "500 ml", and a bare "500" would pass
  // as carried by any 500 the run read.
  String.raw`(?:(?:\s|&nbsp;|&#160;|&#x[aA]0;)*(${UNIT_ALTERNATION}))?` +
  String.raw`(?![\p{L}\p{Nd}])`,
  'giu',
);

/** A number or measure as it is compared: digits folded to ASCII, a comma as the decimal point, the
 *  grouping apostrophe dropped, the unit in its compared form (`""` for none). */
export interface NumberToken { value: string; unit: string }

/** Where a token stands in a text, by UTF-16 offset, end excluded. `plain`: it stands there only by
 *  the text's plain letters (`plainLetters`). */
export interface TokenAt extends NumberToken { start: number; end: number; plain?: true }

/** The most characters a number's value is kept in as it stands ({@link fold}). */
export const VALUE_MAX = 32;

function fold(digits: string): string {
  const v = digits.normalize('NFKC').replace(/'/g, '').replace(/,/g, '.');
  if (v.length <= VALUE_MAX) return v;
  // A longer value is kept by its start and a hash of the whole: bounded, and two values that differ
  // stay apart, so one never carries the other.
  return `${v.slice(0, 16)}\u2026${createHash('sha256').update(v).digest('hex').slice(0, 32)}`;
}

/** `text` with each letter that folds (NFKC) to plain Latin letters folded to them (a fullwidth or a
 *  mathematical "ml"); every other character as it stands, so that a letter stays a letter and a
 *  sign stays no letter, and the bounds of words and numbers are those of the raw text. Each folded
 *  UTF-16 unit keeps the raw place it came from. */
function unitsFolded(text: string): { folded: string; from: number[]; to: number[] } {
  let folded = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const c of text) {
    const f = c.normalize('NFKC');
    const r = f !== c && /^\p{L}$/u.test(c) && /^[A-Za-z]+$/.test(f) ? f : c;
    folded += r;
    for (let k = 0; k < r.length; k++) { from.push(i); to.push(i + c.length); }
    i += c.length;
  }
  return { folded, from, to };
}

/** `text` with each letter as its plain Latin ones where it has them ({@link plainLetters}) and no
 *  accents, each kept unit with its raw place; every other character as it stands. */
function unitsPlain(text: string): { folded: string; from: number[]; to: number[] } {
  let folded = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const c of text) {
    if (c <= '\x7f') { folded += c; from.push(i); to.push(++i); continue; }
    const p = /^\p{L}$/u.test(c) ? plainLetters(c) : c;
    const r = /^\p{Mn}$/u.test(c) ? '' : /^[A-Za-z]+$/.test(p) ? p : c;
    folded += r;
    for (let k = 0; k < r.length; k++) { from.push(i); to.push(i + c.length); }
    i += c.length;
  }
  return { folded, from, to };
}

/** The numbers and measures `text` holds, in order, where they stand; then the measures it holds
 *  only by its plain letters ("500 ml" with a Cyrillic letter). */
export function numbersIn(text: string): TokenAt[] {
  const own = unitsFolded(text);
  const out = numbersOf(own);
  if (!/[^\x00-\x7f]/.test(text)) return out;
  const plain = unitsPlain(text);
  if (plain.folded === own.folded) return out;
  // Measures only, and only past the unit the text as it stands has: the plain letters may also spoil
  // one ("365 Stück") or read another in its place (the capital mu of a microgram as an em).
  const measured = new Map(out.filter((t) => t.unit !== '').map((t) => [t.start, t.end]));
  for (const t of numbersOf(plain)) if (t.unit !== '' && t.end > (measured.get(t.start) ?? 0)) out.push({ ...t, plain: true });
  return out;
}

function numbersOf({ folded, from, to }: { folded: string; from: number[]; to: number[] }): TokenAt[] {
  const out: TokenAt[] = [];
  for (const m of folded.matchAll(NUMBER_RE)) {
    const unit = m[2] === undefined ? '' : UNIT_FORM.get(m[2].toLowerCase()) ?? '';
    out.push({ value: fold(m[1]!), unit, start: from[m.index]!, end: to[m.index + m[0].length - 1]! });
  }
  return out;
}

/** The key a token is kept and compared by: `value|unit`. */
export function tokenKey(t: NumberToken): string {
  return `${t.value}|${t.unit}`;
}

/** What a source's key ends with where the read states the claim only by its plain letters. */
const PLAIN = '#p';

/** The key a source keeps a token by: one stated only by plain letters apart, so it carries a claim
 *  stated the same way and no other. */
function sourceKey(t: TokenAt): string {
  return t.plain ? `${tokenKey(t)}${PLAIN}` : tokenKey(t);
}

/** The values a source of keys holds, those stated only by plain letters left out. */
function valuesOf(keys: Iterable<string>): Set<string> {
  return new Set([...keys].filter((k) => !k.endsWith(PLAIN)).map((k) => k.slice(0, k.indexOf('|'))));
}

/** The numbers, measures and claim words `text` holds, by where they stand. A claim word is kept
 *  as its stem's id under the unit `#w`, never as the word the text has. */
function claimsIn(text: string): TokenAt[] {
  return [...numbersIn(text), ...claimWordsIn(text)].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Named references a product text uses for a character that may stand in a number or beside it;
 *  any other named one reads as a blank, never as a digit. */
const NAMED_REFS: Readonly<Record<string, string>> = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", deg: '°', frac12: '½', times: '×' };

// Leading zeros as a browser reads them (`&#x0000035;` is a 5).
const REF_RE = /&(#0*\d{1,7}|#[xX]0*[\da-fA-F]{1,6}|[A-Za-z][A-Za-z\d]{1,31});/y;

/**
 * The numbers, measures and claim words a new text holds where a reader of the page may meet them,
 * each at its place in the raw text (UTF-16 offsets, end excluded): the union of every reading the
 * page may show ({@link readingsOf}), so a claim one reading finds is never lost to another. This
 * side is the one whose claims are marked; a read is read once, as {@link readOnce} reads it.
 */
export function placesOf(text: string, html: boolean, alsoText = false): TokenAt[] {
  const all: TokenAt[] = [];
  const seen = new Set<string>();
  for (const reading of readingsOf(text, html, alsoText)) {
    for (const t of placesIn(text, reading)) {
      const k = `${tokenKey(t)}@${String(t.start)}:${String(t.end)}`;
      if (!seen.has(k)) { seen.add(k); all.push(t); }
    }
  }
  return all.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** How a text is read ({@link shownOf}): as it stands; as markup with every tag as one blank and the
 *  references the marks have always known (`markup`, the reading a read is checked in); as markup
 *  with every reference as a browser reads it (`decoded`); or that with a tag inside a line as
 *  nothing (`joined`). */
type Reading = 'text' | 'markup' | 'decoded' | 'joined';

/**
 * The readings of a new text: markup is read as a read is ({@link readOnce}); where it holds a
 * reference, with every reference as a browser reads it too (`&Ouml;sterreich`); where it holds a tag
 * inside a line, with that tag as nothing too, as the page joins `B<a>io` to "Bio". `alsoText`: a
 * plain field read as markup only because it holds a `<` or `&` ({@link readsAsText}) is read as it
 * stands too, as a shop may show it escaped. Every reading after the first only adds marks.
 */
function readingsOf(text: string, html: boolean, alsoText: boolean): Reading[] {
  if (!html) return ['text'];
  const out: Reading[] = ['markup'];
  if (text.includes('&')) out.push('decoded');
  if (joinsSomewhere(text)) out.push('joined');
  if (alsoText) out.push('text');
  return out;
}

/** The numbers, measures and claim words one reading of a text holds, at their raw places. In
 *  markup tags and character references read as {@link shownOf} reads them in that reading, a
 *  reference spanning its whole raw text: `&#50;&#53;&#48; ml` is the 250 ml the page shows, marked
 *  where it is written. A hidden character reads as {@link readAs} reads it; every other
 *  character as it stands. */
function placesIn(text: string, reading: Reading): TokenAt[] {
  return readIn(text, reading).tokens.map(({ t }) => t);
}

/** One reading of a text: the text it shows, and its tokens at their raw places, each with its span
 *  in the shown text (`at`). */
function readIn(text: string, reading: Reading): { shown: string; tokens: { t: TokenAt; at: [number, number] }[] } {
  const page = reading === 'text' ? null : shownOf(text, reading);
  const shown = page?.shown ?? text;
  const read = readable(shown);
  return {
    shown,
    tokens: claimsIn(read.read).map((t) => {
      const [a, b] = read.place(t.start, t.end);
      return { t: page === null ? { ...t, start: a, end: b } : { ...t, start: page.from[a]!, end: page.to[b - 1]! }, at: [a, b] };
    }),
  };
}

/** Hidden characters (`hidden-chars.ts`: default-ignorable, control and format characters, the line
 *  and paragraph separators, noncharacters and the braille blank), tab, line feed and carriage
 *  return left out: those are text. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}\u2800]/u;

/**
 * How the marks read one character of a text a reader sees: `''` for one that takes no room on the
 * page ({@link ZERO_WIDTH}), so the letters or digits around it read as one word or number, as the
 * page shows them; `' '` for any other hidden character ({@link UNSEEN}), which may show as a blank
 * or a break; the character itself for every other one.
 */
export function readAs(c: string): string {
  if (!UNSEEN.test(c)) return c;
  return ZERO_WIDTH.test(c) ? '' : ' ';
}

/** A text as the marks read it ({@link readAs}), and for a span of that reading the span of the text
 *  it was read from (UTF-16 offsets, end excluded). A text without a hidden character reads as it is. */
function readable(text: string): { read: string; place: (start: number, end: number) => [number, number] } {
  if (!UNSEEN.test(text)) return { read: text, place: (a, b) => [a, b] };
  let read = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const c of text) {
    const r = readAs(c);
    for (let k = 0; k < r.length; k++) { from.push(i); to.push(i + c.length); }
    read += r;
    i += c.length;
  }
  return { read, place: (a, b) => [from[a]!, to[b - 1]!] };
}

/** A tag where the page has one: `<` followed by a letter, `/`, `!` or `?`, up to its first `>`. A
 *  `<` before a digit or a blank is text ("<5 % Zucker", "Flasche <500 ml>"). A comment ends here at
 *  its first `>` (a browser ends it at `-->`), and one holding a `<` is no tag: the rest reads as
 *  text, so its numbers are marked, the harmless direction. */
const TAG_RE = /<[A-Za-z/!?][^<>]*>/y;

/** The name of an element's tag, lower case; none for a comment or a declaration. */
const TAG_NAME_RE = /^<\/?([A-Za-z][A-Za-z\d-]*)/;

/** Elements the page shows apart from the text around them: a block, a line break, a cell, an item
 *  of a list, a picture or a control. Any other tag (`<a>`, `<b>`, `<span>`, `<abbr>`, an unknown
 *  one, a comment) may stand inside a word the page shows whole. */
const PARTS_TEXT: ReadonlySet<string> = new Set([
  'address', 'article', 'aside', 'audio', 'blockquote', 'br', 'canvas', 'caption', 'dd', 'details', 'dialog', 'div', 'dl',
  'dt', 'embed', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr',
  'iframe', 'img', 'input', 'li', 'main', 'nav', 'object', 'ol', 'option', 'p', 'picture', 'pre', 'section', 'select',
  'summary', 'svg', 'table', 'tbody', 'td', 'textarea', 'tfoot', 'th', 'thead', 'tr', 'ul', 'video',
]);

/** Whether a tag may stand inside a word the page shows whole ({@link PARTS_TEXT}). */
function joins(tag: string): boolean {
  const name = TAG_NAME_RE.exec(tag)?.[1]?.toLowerCase();
  return name === undefined || !PARTS_TEXT.has(name);
}

/** Whether markup holds a tag that may stand inside a word ({@link joins}). */
function joinsSomewhere(text: string): boolean {
  for (let i = text.indexOf('<'); i >= 0; i = text.indexOf('<', i + 1)) {
    TAG_RE.lastIndex = i;
    const m = TAG_RE.exec(text);
    if (m !== null && joins(m[0])) return true;
  }
  return false;
}

/** One decoder for every reference: a browser's own table, names without `;` read where a browser
 *  reads them (`&Oumlko`, `&#49&#50`). */
let refCodes: number[] = [];
const REFS = new EntityDecoder(htmlDecodeTree, (cp) => { refCodes.push(cp); });

/** The reference at `at` (a `&`) as a browser reads it in text: the characters it shows and the raw
 *  characters it spans; null where a browser shows the `&` as it stands. */
function referenceAt(text: string, at: number): { shown: string; length: number } | null {
  refCodes = [];
  REFS.startEntity(DecodingMode.Legacy);
  let length = REFS.write(text, at + 1);
  if (length < 0) length = REFS.end();
  if (length <= 0 || refCodes.length === 0) return null;
  return { shown: String.fromCodePoint(...refCodes), length };
}

/** Markup as a reader of the page meets it, with each shown unit's raw place: a tag as one blank, or
 *  in the `joined` reading one that may stand inside a word ({@link joins}) as nothing; a reference
 *  in the `markup` reading as the marks have always read it ({@link NAMED_REFS}, a valid number,
 *  otherwise one blank), in the others as the characters a browser shows for it ({@link referenceAt}). */
function shownOf(text: string, reading: Exclude<Reading, 'text'>): { shown: string; from: number[]; to: number[] } {
  const join = reading === 'joined';
  let shown = '';
  const from: number[] = [];
  const to: number[] = [];
  const put = (c: string, a: number, b: number): void => { for (const u of c) { shown += u; for (let k = 0; k < u.length; k++) { from.push(a); to.push(b); } } };
  for (let i = 0; i < text.length;) {
    if (text[i] === '<') {
      TAG_RE.lastIndex = i;
      const m = TAG_RE.exec(text);
      if (m !== null) { put(join && joins(m[0]) ? '' : ' ', i, i + m[0].length); i += m[0].length; continue; }
    } else if (text[i] === '&' && reading !== 'markup') {
      const ref = referenceAt(text, i);
      if (ref !== null) { put(ref.shown, i, i + ref.length); i += ref.length; continue; }
    } else if (text[i] === '&') {
      REF_RE.lastIndex = i;
      const m = REF_RE.exec(text);
      if (m !== null) {
        const name = m[1]!;
        const cp = name.startsWith('#x') || name.startsWith('#X') ? parseInt(name.slice(2), 16) : name.startsWith('#') ? parseInt(name.slice(1), 10) : -1;
        // A number as a browser reads it: one of 128 to 159 names the character of Windows-1252
        // (`&#150;` is a dash); one a browser shows as a replacement sign reads as a blank.
        const c = cp >= 0 ? (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(replaceCodePoint(cp)) : ' ') : (Object.hasOwn(NAMED_REFS, name) ? NAMED_REFS[name]! : ' ');
        put(c, i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    put(text[i]!, i, i + 1);
    i++;
  }
  return { shown, from, to };
}

/** The most characters of a claim's excerpt ({@link claimExcerpts}). */
export const CLAIM_EXCERPT_MAX = 120;

/**
 * Each claim of `places` ({@link unsourcedPlaces}) with the words the text shows for it, at the first
 * place it is marked for: a claim may also stand where a read carries it, and those words are not the
 * new ones. Markup read as the page shows it, blanks folded to one, at most {@link CLAIM_EXCERPT_MAX}
 * characters: a long claim word keeps the form that names its stem whole, a number its start and end.
 * Digits a reader may take for others (`５００`, `٥٠٠`) carry the number the claim was read as.
 * A claim the text does not hold at its place is left out.
 */
export function claimExcerpts(text: string, html: boolean, places: readonly TokenAt[], alsoText = false): { id: string; excerpt: string }[] {
  const want = new Map<string, string>();
  for (const t of places) if (!want.has(tokenKey(t))) want.set(tokenKey(t), placeKey(t));
  const out: { id: string; excerpt: string }[] = [];
  // Each claim in the first reading that holds it at its place ({@link readingsOf}), in the words that
  // reading shows.
  for (const reading of readingsOf(text, html, alsoText)) {
    if (want.size === 0) break;
    const { shown, tokens } = readIn(text, reading);
    for (const { t, at } of tokens) {
      const id = tokenKey(t);
      if (want.get(id) !== placeKey(t)) continue;
      want.delete(id);
      const raw = shown.slice(...at);
      let excerpt = t.unit === CLAIM_UNIT ? wordExcerpt(raw, t.value) : bounded(raw.replace(/[\t\n\v\f\r\p{Zs}]+/gu, ' ').replace(/^ | $/g, ''));
      if (t.unit !== CLAIM_UNIT && /[^\P{Nd}0-9]/u.test(excerpt)) excerpt = `${excerpt} (${id.replace('|', ' ').trim()})`;
      out.push({ id, excerpt: `${printed(excerpt)}${t.plain && outOfPlace(raw, shown, at) ? lookalikesOf(raw) : ''}` });
    }
  }
  return out;
}

/** Where a token stands, as one key. */
function placeKey(t: TokenAt): string {
  return `${String(t.start)}:${String(t.end)}`;
}

const LATIN_LETTER = /\p{Script=Latin}/u;
/** A letter of another script; one of no script (the micro sign) is neither. */
const FOREIGN_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/** Whether the letters of a claim that only look Latin do not belong where they stand: the claim mixes
 *  them with Latin ones, or stands wholly in another script in a text whose other letters are all
 *  Latin. Text written in that script (`40 см` in a Russian one, or alone) names them right. */
function outOfPlace(raw: string, shown: string, at: readonly [number, number]): boolean {
  if (LATIN_LETTER.test(raw)) return true;
  const before = shown.slice(0, at[0]);
  const after = shown.slice(at[1]);
  return !FOREIGN_LETTER.test(before) && !FOREIGN_LETTER.test(after) && (LATIN_LETTER.test(before) || LATIN_LETTER.test(after));
}

/** The most hidden characters an excerpt prints ({@link printed}). */
const EXCERPT_HIDDEN_MAX = 8;

/** An excerpt with each hidden character it holds printed as its code point (`\u27e8U+200B\u27e9`),
 *  as the bulk pages print one, so the reader sees what the marks read past; past
 *  {@link EXCERPT_HIDDEN_MAX} of them the rest are left out and counted. */
function printed(excerpt: string): string {
  let n = 0;
  let out = '';
  for (const c of excerpt) {
    const hidden = UNSEEN.test(c);
    if (hidden) n++;
    if (!hidden || n <= EXCERPT_HIDDEN_MAX) out += printCodePoint(c, hidden);
  }
  return n > EXCERPT_HIDDEN_MAX ? `${out} (+${String(n - EXCERPT_HIDDEN_MAX)})` : out;
}

/** The most look-alike letters an excerpt names ({@link lookalikesOf}). */
const EXCERPT_LOOKALIKES_MAX = 3;

/** The letters of a claim that only look like Latin ones, each once as its code point, as a hidden
 *  character is printed ({@link printed}): the reader cannot see them in the words. */
function lookalikesOf(raw: string): string {
  const cs = [...new Set(raw)].filter(isLookalike);
  if (cs.length === 0) return '';
  return ` ${cs.slice(0, EXCERPT_LOOKALIKES_MAX).map((c) => printCodePoint(c, true)).join(' ')}${cs.length > EXCERPT_LOOKALIKES_MAX ? ` (+${String(cs.length - EXCERPT_LOOKALIKES_MAX)})` : ''}`;
}

/** A text past {@link CLAIM_EXCERPT_MAX}, kept at its start and its end (a number's unit stays). */
function bounded(text: string): string {
  const cs = [...text];
  if (cs.length <= CLAIM_EXCERPT_MAX) return text;
  const half = Math.floor((CLAIM_EXCERPT_MAX - 1) / 2);
  return `${cs.slice(0, half).join('')}…${cs.slice(cs.length - (CLAIM_EXCERPT_MAX - 1 - half)).join('')}`;
}

/** A claim word as the list shows it: whole up to {@link CLAIM_EXCERPT_MAX}; past it, the form that
 *  names the stem whole, with as much of the word around it as fits, cut with `…`. */
function wordExcerpt(word: string, id: string): string {
  const cs = [...word];
  if (cs.length <= CLAIM_EXCERPT_MAX) return word;
  const at = stemSpanIn(word, id);
  // No place found for the form: the word cut at its ends, with the claim it was marked for.
  if (at === null) return `${bounded(word)} (${id})`;
  // Code-point positions of the form in the word.
  const a = [...word.slice(0, at[0])].length;
  const b = a + [...word.slice(at[0], at[1])].length;
  const room = Math.max(0, CLAIM_EXCERPT_MAX - 2 - (b - a));
  const from = Math.max(0, a - Math.floor(room / 2));
  const end = Math.min(cs.length, b + (room - (a - from)));
  const start = Math.max(0, Math.min(from, end - (CLAIM_EXCERPT_MAX - 2)));
  // A form whose last letter carries more marks than the bound: cut in the marks, the letters stay.
  const stop = Math.min(end, start + CLAIM_EXCERPT_MAX - 2);
  return `${start > 0 ? '…' : ''}${cs.slice(start, stop).join('')}${stop < cs.length ? '…' : ''}`;
}

/** The keys a read carries: markup read once, every tag as one blank ({@link placesIn}). Reading it
 *  joined as well would let a read carry a word the page shows apart. */
function readOnce(text: string, html: boolean): Set<string> {
  return new Set(placesIn(text, html ? 'markup' : 'text').map(sourceKey));
}

/** Words that name a measure in a field's name, as shops and APIs name such fields. A number without
 *  a unit stands behind a measure ("22" behind "22 cm") only when it comes from a field so named, or
 *  from inside one (`dimensions.height`): elsewhere a bare number is an id, a count, a position or a
 *  time, and taking it as a measure would let a made-up "250 ml" count as read. A field this list
 *  misses only marks more, the harmless direction. */
export const MEASURE_WORDS: readonly string[] = [
  'weight', 'height', 'width', 'length', 'depth', 'size', 'volume', 'capacity', 'dimension', 'diameter',
  'gewicht', 'höhe', 'breite', 'länge',
];

/** Words that name a picture in a field's name. A picture's width or height is no measure of the
 *  product (`images[].width: 1000` stands behind no "1000 g"): inside such a field no field names a
 *  measure. Each word is a prefix of a name's part (`galler` for gallery and galleries). A word too many on {@link MEASURE_WORDS} marks fewer, so neither "content" nor "inhalt"
 *  stands there: in many sources that field is the description itself. */
export const PICTURE_WORDS: readonly string[] = ['image', 'media', 'thumbnail', 'galler', 'picture', 'photo'];

/** Whether a field's name names a picture ({@link PICTURE_WORDS}), by its parts as {@link namesMeasure} splits them. */
export function namesPicture(name: string): boolean {
  return partsOf(name).some((p) => PICTURE_WORDS.some((w) => p.startsWith(w)));
}

function partsOf(name: string): string[] {
  return name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().split(/[^\p{L}\d]+/u);
}

/** Whether a field's name names a measure ({@link MEASURE_WORDS}): one of its parts (split at `_`,
 *  `-`, blanks and camel case) starts with such a word, so `dimensions`, `package_weight` and
 *  `volumeMl` do and `product_id`, `position` or `sizzle` do not. */
export function namesMeasure(name: string): boolean {
  return partsOf(name).some((p) => MEASURE_WORDS.some((w) => p.startsWith(w)));
}

/** A value that is an address, a path or a file name ("kanne-300x300.jpg"): its numbers are part of
 *  a name and carry nothing. Only a value that is one: a text with a blank or a tag in it is read as
 *  text, so a description that holds an image's address still carries its own numbers and words. */
export function looksLikeAddress(value: string): boolean {
  if (/[\s<]/.test(value.trim())) return false;
  return /^\s*(?:[a-z][a-z\d+.-]*:\/\/|\/|www\.)/i.test(value) || /\.(?:jpe?g|png|gif|webp|avif|svg|pdf|html?|php)(?:[?#]|\s*$)/i.test(value);
}

/** The key of a number without a unit read in a field that names a measure: it stands behind that
 *  value under any unit. A bare number read anywhere else is kept as `value|` and stands only behind
 *  the same bare number. */
const MEASURE_UNIT = '*';

/** The keys a value adds to a source: none from an address, and a bare number as a measure only
 *  where the field names one. */
function sourceKeysOf(value: string, html: boolean, measure: boolean): string[] {
  if (looksLikeAddress(value)) return [];
  return [...readOnce(value, html)].map((k) => measure && k.endsWith('|') ? `${k}${MEASURE_UNIT}` : k);
}

/** The most tokens kept of one read. Past it the rest is dropped: a number then counts as read
 *  nowhere and is marked, never the other way round. */
export const SOURCE_TOKENS_MAX = 4000;

/** Every number and measure a target's read holds, in any field, nested or not, as sorted keys.
 *  A string that holds a `<` or `&` is read as markup, once ({@link readOnce}); a JSON number counts
 *  without a unit. Kept beside the before-image as what the preview read, never as text. */
export function sourceTokensOf(read: unknown): string[] {
  const keys = new Set<string>();
  const walk = (v: unknown, depth: number, measure: boolean, picture = false): void => {
    if (keys.size >= SOURCE_TOKENS_MAX || depth > 32) return;
    if (typeof v === 'string') {
      for (const k of sourceKeysOf(v, /[<&]/.test(v), measure)) keys.add(k);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      for (const k of sourceKeysOf(String(v), false, measure)) keys.add(k);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1, measure, picture);
    } else if (v !== null && typeof v === 'object') {
      // A key is a name, not a value the product has: it carries nothing.
      for (const [k, x] of Object.entries(v)) {
        const inPicture = picture || namesPicture(k);
        walk(x, depth + 1, !inPicture && (measure || namesMeasure(k)), inPicture);
      }
    }
  };
  walk(read, 0, false);
  return [...keys].sort().slice(0, SOURCE_TOKENS_MAX);
}

/** Whether a source of keys carries a token: the same value and unit; the value read bare in a field
 *  that names a measure (a "40" in `height` stands behind "40 cm"); or, for a token without a unit,
 *  the same value read anywhere. */
function carried(t: TokenAt, source: ReadonlySet<string>, values: ReadonlySet<string>): boolean {
  if (source.has(tokenKey(t)) || source.has(sourceKey(t)) || source.has(`${t.value}|${MEASURE_UNIT}`)) return true;
  return t.unit === '' && values.has(t.value);
}

/** Whether a field's value is read as markup: one of the run's HTML fields, or a value that holds
 *  a tag or a reference. The same on both sides, so a value left as it was never states a number
 *  its before-image did not. */
export function isHtml(field: string, value: string, htmlFields: readonly string[]): boolean {
  return htmlFields.includes(field) || /[<&]/.test(value);
}

/** Whether a new value read as markup is read as it stands too: a field that is none of the run's
 *  HTML fields and is read as markup only because it holds a `<` or `&` ({@link isHtml}). */
export function readsAsText(field: string, value: string, htmlFields: readonly string[]): boolean {
  return !htmlFields.includes(field) && /[<&]/.test(value);
}

/** The most marked places one field names. The count is never cut. */
export const UNSOURCED_SPANS_MAX = 100;

/** One changed text field's numbers, measures and claim words read nowhere. `spans`: every place
 *  one stands in the value as the page shows it (UTF-16 offsets into the raw value, end excluded),
 *  repeated ones included, at most {@link UNSOURCED_SPANS_MAX}. `words`: those of `spans` that are a
 *  claim word, which the page marks in a shape of their own; absent where there is none. `claims`:
 *  the distinct ones, `value|unit`. */
export interface FieldUnsourced {
  field: string;
  spans: [number, number][];
  words?: [number, number][] | undefined;
  claims: string[];
}

/** One changed text field's tokens read nowhere, each at its place, in the order they stand. */
export interface FieldPlaces {
  field: string;
  places: TokenAt[];
}

/** The places of a field ({@link unsourcedPlaces}) as the page and the count take them. */
export function fieldUnsourced({ field, places }: FieldPlaces): FieldUnsourced {
  const claims = [...new Set(places.map(tokenKey))];
  // A word that names two stems stands twice at one place: one place, marked once.
  const placed = places.filter((t, i) => i === 0 || placeKey(t) !== placeKey(places[i - 1]!)).slice(0, UNSOURCED_SPANS_MAX);
  const spans = placed.map((t): [number, number] => [t.start, t.end]);
  const words = placed.filter((t) => t.unit === CLAIM_UNIT).map((t): [number, number] => [t.start, t.end]);
  return { field, spans, ...(words.length > 0 ? { words } : {}), claims: claims.sort() };
}

/** {@link unsourcedPlaces} as the page and the count take them. */
export function targetUnsourced(prior: unknown, after: unknown, source: readonly string[] | null, htmlFields: readonly string[] = []): FieldUnsourced[] {
  return unsourcedPlaces(prior, after, source, htmlFields).map(fieldUnsourced);
}

/**
 * Per changed text field of a target's after-state, the numbers and measures it states that
 * neither its before-image nor the target's read (`source`, from {@link sourceTokensOf}; null when
 * the run kept none) carry. A field the run leaves as it is, or one that is not text, is not read; nor
 * is one without a letter: a value that is only a number ("14.00") is a value the owner sets, not a
 * statement about the product. `field` is `''` for a target whose value is one text. `htmlFields`:
 * the run's HTML fields, read as markup.
 */
export function unsourcedPlaces(prior: unknown, after: unknown, source: readonly string[] | null, htmlFields: readonly string[] = []): FieldPlaces[] {
  const known = new Set(source ?? []);
  // Every field of the before-image is a source for every field of the after-state: a size the old
  // description named may move into the new title.
  const priorFields = prior !== null && typeof prior === 'object' && !Array.isArray(prior)
    ? Object.entries(prior as Record<string, unknown>) : [['', prior] as const];
  for (const [f, v] of priorFields) {
    if (typeof v !== 'string') continue;
    for (const k of sourceKeysOf(v, isHtml(f, v, htmlFields), namesMeasure(f) && !namesPicture(f))) known.add(k);
  }
  const values = valuesOf(known);
  // A reading the marks add on the new side ({@link readingsOf}) is compared with the same reading of
  // the before-image too, so a word a tag splits in both, or a reference left as it was, states
  // nothing new. The read side's own reading stays the one it is checked against in every reading.
  const extra = (reading: Exclude<Reading, 'markup'>): { known: Set<string>; values: Set<string> } => {
    const more = new Set(known);
    for (const [f, v] of priorFields) {
      if (typeof v !== 'string' || looksLikeAddress(v) || !isHtml(f, v, htmlFields)) continue;
      // Every HTML value is read in the browser's readings: without a reference or a tag inside a
      // line they read as the first reading does, so they carry nothing more than the page shows.
      if (reading === 'text' && !readsAsText(f, v, htmlFields)) continue;
      const measure = namesMeasure(f) && !namesPicture(f);
      for (const t of placesIn(v, reading)) more.add(measure && t.unit === '' ? `${tokenKey(t)}${MEASURE_UNIT}` : sourceKey(t));
    }
    return { known: more, values: valuesOf(more) };
  };
  // The text reading of a value read as markup is an added reading; of a plain value, the only one.
  const base = { known, values };
  const added = new Map<Reading, { known: Set<string>; values: Set<string> }>();
  const sourceFor = (reading: Reading, alsoText: boolean): { known: Set<string>; values: Set<string> } => {
    if (reading === 'markup' || (reading === 'text' && !alsoText)) return base;
    let s = added.get(reading);
    if (s === undefined) { s = extra(reading); added.set(reading, s); }
    return s;
  };
  const one = (field: string, before: unknown, next: unknown): FieldPlaces[] => {
    if (typeof next !== 'string' || next === before || !/\p{L}/u.test(next)) return [];
    // A number as the page shows it, at its place: one in an attribute is no part of the text, and
    // one written as references is marked over them.
    // A claim word only where the run kept what it read: compared with the old text alone, nearly
    // every word a new text adds would be marked, and a mark that is mostly wrong is learnt away.
    const html = isHtml(field, next, htmlFields);
    const alsoText = readsAsText(field, next, htmlFields);
    const seen = new Set<string>();
    const all = readingsOf(next, html, alsoText).flatMap((reading) => {
      const from = sourceFor(reading, alsoText);
      return placesIn(next, reading).filter((t) => {
        if ((source === null && t.unit === CLAIM_UNIT) || carried(t, from.known, from.values)) return false;
        const k = `${tokenKey(t)}@${String(t.start)}:${String(t.end)}`;
        return !seen.has(k) && (seen.add(k), true);
      });
    }).sort((a, b) => a.start - b.start || a.end - b.end);
    // A measure read by its plain letters stands for the same number read bare at its place.
    const at = (t: TokenAt): string => `${t.value}@${String(t.start)}`;
    const measured = new Set(all.filter((t) => t.plain && t.unit !== CLAIM_UNIT).map(at));
    const found = all.filter((t) => t.unit !== '' || !measured.has(at(t)));
    return found.length === 0 ? [] : [{ field, places: found }];
  };
  if (after === null || typeof after !== 'object' || Array.isArray(after)) return one('', prior, after);
  const was = prior !== null && typeof prior === 'object' && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
  return Object.keys(after).sort().flatMap((field) => one(field, was[field], (after as Record<string, unknown>)[field]));
}

