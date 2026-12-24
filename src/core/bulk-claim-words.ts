// Which words of a bulk target's new text make a claim about the product: a material, an origin,
// a seal or test, a quality or sustainability claim, a property such as "waterproof".
//
// A fixed list, German and English, read deterministically: a word is a claim when it starts with
// one of a stem's forms (so every inflection counts: "hochwertig", "hochwertiger", "hochwertigen"),
// or, for a stem marked `inner`, when the form stands anywhere in it (a German compound: "Bio-
// Baumwolle", "Edelstahlbecher", "federleicht"). A stem's forms in both languages share one id, so
// "Baumwolle" read in the product data carries "cotton" in the new text. Hyphens inside a word are
// dropped before it is read, so "bpa-frei" and "BPA-frei" are one word. The list errs towards
// marking: a mark says "lynox read this nowhere", never "this is wrong", and the owner checks it.
// A word is read a second time by its plain letters ("végan", or "bio" with a Cyrillic letter in it):
// that reading only adds claims, and each stays told apart from one the word itself states.

import { LOOKALIKE_LETTERS } from './lookalike-letters.js';

/** One claim stem: the id it is compared and kept by, the lower-case forms a word starts with, and
 *  `not`, parts of a word that make it no such claim ("Glasur" is no glass); one written with a
 *  leading `^` only where the word starts with it ("wollen" is no wool, "Schafwollen" would be). */
export interface ClaimStem {
  readonly id: string;
  readonly forms: readonly string[];
  /** A form may stand inside a word too, not only at its start. Only for forms of four letters or more. */
  readonly inner?: boolean;
  readonly not?: readonly string[];
  /** The words, whole and by their plain letters, that name the stem only once their accents are gone
   *  ("école" is no eco claim). It rules out one part of a word at most: "éco-lessive" stays one. */
  readonly plainNot?: RegExp;
}

/** French words that begin with "éco" and speak of no ecology: school, bark, listening, Scotland and the
 *  like, each with its forms. A word missing here is marked, the harmless direction. */
const NO_ECO = new RegExp(`^eco(?:${[
  'le', 'liere?', 'lage', 'ut(?:e|er|es|ee|ez|ant|eur|euse)', 'ul(?:e|er|ee|ement|ant)', 'urt(?:e|er|ee)', 'uvillon',
  'rc(?:e|er|ee|age)', 'rch(?:e|er|ee|ure|ant)', 'rn(?:e|er|ee|ure)', 'ss(?:e|er|ee|ais|aise)', 'p(?:e|er|ee|age)', 'incon',
  'eur(?:e|er|ee|ant|ante|ement)', 't', 'ndui(?:re|t|te|sant)',
].join('|')})s?$`);
/** German words for shrubs ("Gehölz"), not for wood. */
const NO_WOOD = /^(?:zier|laub|nadel|obst)?geholz(?:e|en|es)?(?:schere|schnitt)?$/;

export const CLAIM_STEMS: readonly ClaimStem[] = [
  // Quality
  { id: 'premium', forms: ['premium', 'hochwertig', 'highquality', 'erstklassig', 'firstclass', 'topqualität', 'spitzenqualität', 'luxus', 'luxur', 'luxuriös', 'exklusiv', 'exclusive'] },
  { id: 'durable', forms: ['langlebig', 'longlasting', 'durable', 'strapazierfähig', 'robust', 'sturdy', 'unverwüstlich', 'widerstandsfähig', 'hardwearing'] },
  { id: 'handmade', forms: ['handgefertigt', 'handgemacht', 'handarbeit', 'handmade', 'handcrafted'] },
  // Sustainability
  { id: 'sustainable', forms: ['nachhaltig', 'sustainab'], inner: true },
  { id: 'eco', forms: ['umweltfreundlich', 'ökologisch', 'öko', 'eco', 'environmentallyfriendly'], not: ['ökonom', 'econom', 'ecommerce'], plainNot: NO_ECO },
  { id: 'organic', forms: ['bio', 'organic'], not: ['biograf', 'biography', 'biologischabbaubar'] },
  { id: 'recycled', forms: ['recycel', 'recycl', 'wiederverwert', 'upcycl'], inner: true },
  { id: 'climate', forms: ['klimaneutral', 'klimapositiv', 'klimafreundlich', 'co2neutral', 'carbonneutral', 'climateneutral'], inner: true },
  { id: 'vegan', forms: ['vegan'] },
  { id: 'fairtrade', forms: ['fairtrade'] },
  { id: 'biodegradable', forms: ['kompostierbar', 'biodegradable', 'compostable'] },
  { id: 'plastic_free', forms: ['plastikfrei', 'plasticfree', 'kunststofffrei', 'bpafrei', 'bpafree'], inner: true },
  // Material
  { id: 'cotton', forms: ['baumwoll', 'cotton'], inner: true },
  { id: 'linen', forms: ['leinen', 'linen'], inner: true, not: ['klein', 'kristallin'] },
  { id: 'wool', forms: ['wolle', 'wool', 'merino', 'schurwoll'], inner: true, not: ['baumwoll', '^wollen'] },
  { id: 'silk', forms: ['seide', 'silk'] },
  { id: 'leather', forms: ['leder', 'leather'], inner: true },
  { id: 'stainless_steel', forms: ['edelstahl', 'stainless'], inner: true },
  { id: 'wood', forms: ['holz', 'wood'], inner: true, plainNot: NO_WOOD },
  { id: 'bamboo', forms: ['bambus', 'bamboo'], inner: true },
  { id: 'glass', forms: ['glas'], inner: true, not: ['glasur', 'glasier', 'glaze'] },
  { id: 'ceramic', forms: ['keramik', 'ceramic', 'porzellan', 'porcelain', 'steingut', 'stoneware'], inner: true },
  { id: 'copper', forms: ['kupfer', 'copper'] },
  { id: 'brass', forms: ['messing', 'brass'], not: ['brassica'] },
  { id: 'aluminium', forms: ['alumin'] },
  { id: 'titanium', forms: ['titan'] },
  { id: 'silicone', forms: ['silikon', 'silicone'] },
  { id: 'cashmere', forms: ['kaschmir', 'cashmere'] },
  { id: 'plastic', forms: ['kunststoff', 'plastik', 'plastic'], not: ['kunststofffrei', 'plastikfrei', 'plasticfree'] },
  // Origin, by the country: a language's name ("Französisch", "Italienisch") says more often
  // which languages a manual has than where the product comes from.
  { id: 'swiss', forms: ['schweiz', 'swiss', 'switzerland'] },
  { id: 'germany', forms: ['deutschland', 'germany'] },
  { id: 'italy', forms: ['italien', 'italy'], not: ['italienisch'] },
  { id: 'austria', forms: ['österreich', 'austria'] },
  { id: 'france', forms: ['frankreich', 'france'] },
  { id: 'japan', forms: ['japan'], not: ['japanisch'] },
  { id: 'europe', forms: ['europa', 'europäisch', 'europe', 'european'] },
  { id: 'regional', forms: ['regional'] },
  // Seals, tests, guarantees
  { id: 'certified', forms: ['zertifizier', 'certifi'], inner: true },
  { id: 'tested', forms: ['geprüft', 'getestet', 'tested', 'tüv', 'testsieger'], inner: true },
  { id: 'dermatological', forms: ['dermatolog', 'hypoallergen', 'hautfreundlich'] },
  { id: 'patented', forms: ['patent'] },
  { id: 'guarantee', forms: ['garantie', 'guarantee', 'warranty'] },
  { id: 'seal', forms: ['fsc', 'gots', 'oekotex', 'ecocert', 'demeter', 'bioland', 'naturland'] },
  // Properties
  { id: 'waterproof', forms: ['wasserdicht', 'wasserfest', 'wasserabweisend', 'waterproof', 'waterresistant', 'waterrepellent'] },
  { id: 'breathable', forms: ['atmungsaktiv', 'breathable'] },
  { id: 'dishwasher_safe', forms: ['spülmaschinen', 'dishwasher'] },
  // Not "leicht" alone: it says "easy" as often as "light" ("leicht zu reinigen").
  { id: 'lightweight', forms: ['lightweight', 'ultralight', 'ultraleicht', 'federleicht', 'leichtgewicht'] },
  { id: 'scratch_resistant', forms: ['kratzfest', 'scratchresistant', 'scratchproof'] },
  { id: 'non_slip', forms: ['rutschfest', 'rutschhemmend', 'nonslip', 'antislip'] },
  { id: 'unbreakable', forms: ['bruchsicher', 'bruchfest', 'unzerbrechlich', 'shatterproof', 'unbreakable'] },
  { id: 'heat_resistant', forms: ['hitzebeständig', 'hitzefest', 'heatresistant', 'ofenfest', 'ovensafe', 'backofengeeignet'] },
  { id: 'food_safe', forms: ['lebensmittelecht', 'foodsafe', 'foodgrade'] },
];

/** The unit a claim word is kept and compared under, beside the numbers' units (`bulk-unsourced.ts`). */
export const CLAIM_UNIT = '#w';

/** What joins the parts of one word: a hyphen or dash (`-`, `\u2010`, `\u2013`, and the fullwidth and
 *  small forms) and the minus sign `\u2212`. Each reads as nothing in the whole word. The dashes that
 *  stand between two words as punctuation (em dash, horizontal bar, the two- and three-em dashes, the
 *  small and vertical em dashes, the wave dashes) part words instead. */
const JOINER = String.raw`(?![\u2014\u2015\u2e3a\u2e3b\ufe31\ufe32\ufe58\u301c\u3030])[\p{Pd}\u2212]`;
const JOINERS = new RegExp(JOINER, 'gu');

/** A word as it is read: letters, marks and digits, joined by single joiners ({@link JOINERS}). */
const WORD_RE = new RegExp(String.raw`[\p{L}\p{M}][\p{L}\p{M}\p{Nd}]*(?:${JOINER}[\p{L}\p{M}\p{Nd}]+)*`, 'gu');

/**
 * Characters that take no room on the page: a reader sees the letters around one as one word, so the
 * marks read past it. Every one of them is a hidden character (`hidden-chars.ts`); a hidden character
 * not listed here may show as a blank or a break and is read as a blank (`bulk-unsourced.ts`).
 */
export const ZERO_WIDTH = /[\u00ad\u034f\u061c\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff0-\ufffb\u{13430}-\u{1343f}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;
const ZERO_WIDTHS = new RegExp(ZERO_WIDTH.source, 'gu');

/** The plain Latin letter each look-alike letter is taken for. */
const LOOKALIKES: ReadonlyMap<string, string> = new Map(
  Object.entries(LOOKALIKE_LETTERS).flatMap(([to, from]) => [...from].map((c): [string, string] => [c, to])),
);

/** The plain Latin letter `c` is taken for, if any. A small Cyrillic letter drawn as its capital reads as
 *  the capital does (the small ka, em, te). Not so a Greek one: its small mu is the micro sign of a unit. */
function latinOf(c: string): string | undefined {
  return LOOKALIKES.get(c) ?? (/^\p{Script=Cyrillic}$/u.test(c) ? LOOKALIKES.get(c.toUpperCase()) : undefined);
}

/** Whether `c` is a letter of another script or form a reader takes for a plain Latin one. */
export function isLookalike(c: string): boolean {
  return [...c.normalize('NFKD')].some((x) => latinOf(x) !== undefined);
}

/** `text` with each letter that looks like a plain Latin one read as it, its accents kept, before its
 *  case is folded (a capital may look like one where the small letter does not); every other
 *  character as it stands. Past three marks on one letter the rest is left out. */
function latinLetters(text: string): string {
  let out = '';
  for (const c of text.replace(/(\p{Mn}{3})\p{Mn}+/gu, '$1').normalize('NFKD')) out += latinOf(c) ?? c;
  return out.normalize('NFC');
}

/** `text` by its plain letters: as {@link latinLetters}, without accents and other marks. */
export function plainLetters(text: string): string {
  // The marks that stand apart go first: sorting a long run of them is what costs.
  return latinLetters(text.replace(/\p{Mn}/gu, '')).normalize('NFD').replace(/\p{Mn}/gu, '').normalize('NFC');
}

/** A form stands inside a word only where it is this long: a shorter one would be found by chance. */
const INNER_MIN = 4;

/** Whether one of the stem's `not` parts stands in `w` (read as {@link claimIdsOf} reads a word). */
function ruledOut(stem: ClaimStem, w: string): boolean {
  return stem.not?.some((n) => (n.startsWith('^') ? w.startsWith(n.slice(1)) : w.includes(n))) === true;
}

/** The stems as a word read by its plain letters is compared with them. A form of three letters that has
 *  an accent ("öko", "tüv") is left out: without it, it begins too many other words. */
const PLAIN_STEMS: readonly ClaimStem[] = CLAIM_STEMS.map((s) => ({
  ...s, forms: s.forms.map((f) => [f, plainLetters(f)] as const).filter(([f, p]) => p === f || p.length >= INNER_MIN).map(([, p]) => p),
  ...(s.not === undefined ? {} : { not: s.not.map(plainLetters) }),
}));

/** The stems of `stems` that `w` names on its own, in list order. */
function stemsOf(w: string, stems: readonly ClaimStem[]): ClaimStem[] {
  return stems.filter((stem) => !ruledOut(stem, w)
    && stem.forms.some((f) => w.startsWith(f) || (stem.inner === true && f.length >= INNER_MIN && w.includes(f))));
}

/** For each place of `w`, how many places before it a `not` part of the stem covers (a running
 *  count, one longer than `w`): a span `[a, b)` holds one where the counts at `a` and `b` differ. */
function notCovers(stem: ClaimStem, w: string): Int32Array {
  const covered = new Uint8Array(w.length);
  for (const n of stem.not ?? []) {
    const f = n.startsWith('^') ? n.slice(1) : n;
    if (f === '') continue;
    for (let at = w.indexOf(f); at >= 0; at = n.startsWith('^') ? -1 : w.indexOf(f, at + 1)) {
      if (n.startsWith('^') && at !== 0) break;
      covered.fill(1, at, at + f.length);
    }
  }
  const count = new Int32Array(w.length + 1);
  for (let i = 0; i < w.length; i++) count[i + 1] = count[i]! + covered[i]!;
  return count;
}

/**
 * The ids of the claim stems one word names, in list order. `word` as the text has it. A word whose
 * parts are joined ({@link JOINERS}) names what the whole names and what each part names, so a dash
 * cannot hide a claim ("Extra-Bio", "Made-in-Germany"); a part's stem counts only where no `not` part
 * the whole word holds covers that part, so "Plastik-frei" names no plastic and "Bio-graf" no organic
 * claim, while "Schurwolle-Baumwolle" still names wool.
 */
export function claimIdsOf(word: string): string[] {
  return idsIn(asWritten(word), CLAIM_STEMS);
}

/** The ids `word` names only by its plain letters, beyond {@link claimIdsOf}: with its look-alike
 *  letters read as Latin ones, and without its accents too. `own`: what that names, read once. */
export function plainClaimIdsOf(word: string, own: readonly string[] = claimIdsOf(word)): string[] {
  if (!/[^\x00-\x7f]/.test(word)) return [];
  const ids = new Set([...idsIn(asLatin(word), CLAIM_STEMS), ...idsIn(asPlain(word), PLAIN_STEMS, true)]);
  return CLAIM_STEMS.filter((s) => ids.has(s.id) && !own.includes(s.id)).map((s) => s.id);
}

/** A word, or a part of one, as it is compared with the stems. */
function asWritten(word: string): string {
  return word.normalize('NFKC').toLowerCase().replace(ZERO_WIDTHS, '');
}

/** The same with its look-alike letters read as Latin ones ({@link latinLetters}). */
function asLatin(word: string): string {
  return latinLetters(word).toLowerCase().replace(ZERO_WIDTHS, '');
}

/** The same by its plain letters ({@link plainLetters}). */
function asPlain(word: string): string {
  return plainLetters(word).toLowerCase().replace(ZERO_WIDTHS, '');
}

/** The ids of `stems` a word names, read as `folded` ({@link claimIdsOf}). `plain`: without the words
 *  of {@link ClaimStem.plainNot}: such a part names nothing, nor does the whole word that holds it. */
function idsIn(folded: string, stems: readonly ClaimStem[], plain = false): string[] {
  const w = folded.replace(JOINERS, '');
  const parts = folded.split(JOINERS);
  const left = (stem: ClaimStem, ps: readonly string[]): boolean => plain && stem.plainNot !== undefined && ps.some((p) => stem.plainNot!.test(p));
  const ids = new Set(stemsOf(w, stems).filter((s) => !left(s, parts)).map((s) => s.id));
  if (parts.length > 1) {
    // Each stem's covered places are counted once for the whole word, so a long word costs its
    // length, not its length for each part.
    const covers = new Map<ClaimStem, Int32Array>();
    let at = 0;
    for (const p of parts) {
      for (const stem of p === '' ? [] : stemsOf(p, stems)) {
        if (ids.has(stem.id) || left(stem, [p])) continue;
        let count = covers.get(stem);
        if (count === undefined) { count = notCovers(stem, w); covers.set(stem, count); }
        if (count[at + p.length] === count[at]) ids.add(stem.id);
      }
      at += p.length;
    }
  }
  return stems.filter((s) => ids.has(s.id)).map((s) => s.id);
}

/**
 * Where in `word` (as the text has it, UTF-16 offsets, end excluded) the form stands that names
 * the stem `id`: the place a reader is shown for it. Read as {@link claimIdsOf} reads the word,
 * a character with its marks at a time, a form at the start of the word or of one of its parts;
 * where that reading finds no form, by the word's plain letters; null where neither does.
 */
export function stemSpanIn(word: string, id: string): [number, number] | null {
  return spanBy(word, id, CLAIM_STEMS, asWritten) ?? spanBy(word, id, CLAIM_STEMS, asLatin) ?? spanBy(word, id, PLAIN_STEMS, asPlain);
}

function spanBy(word: string, id: string, stems: readonly ClaimStem[], read: (c: string) => string): [number, number] | null {
  const stem = stems.find((s) => s.id === id);
  if (stem === undefined) return null;
  let w = '';
  const from: number[] = [];
  const to: number[] = [];
  /** Where in `w` a part of the word starts. */
  const starts = [0];
  // A character with the marks that follow it, read together: `u` and a combining diaeresis are the
  // `ü` the whole word's reading has.
  for (const m of word.matchAll(/\P{M}\p{M}*|\p{M}+/gsu)) {
    const c = m[0];
    const i = m.index;
    const n = read(c);
    const r = n.replace(JOINERS, '');
    if (r !== n) starts.push(w.length + r.length);
    for (let k = 0; k < r.length; k++) { from.push(i); to.push(i + c.length); }
    w += r;
  }
  for (const f of stem.forms) {
    let at = w.startsWith(f) ? 0 : stem.inner === true && f.length >= INNER_MIN ? w.indexOf(f) : -1;
    if (at < 0) at = starts.find((s) => w.startsWith(f, s)) ?? -1;
    if (at >= 0) return [from[at]!, to[at + f.length - 1]!];
  }
  return null;
}

/** One claim word where it stands in a text: the stem's id as `value`, {@link CLAIM_UNIT} as `unit`,
 *  UTF-16 offsets, end excluded. A word that names two stems ("Bio-Baumwolle") stands twice. `plain`:
 *  the word names it only by its plain letters ({@link plainClaimIdsOf}). */
export function claimWordsIn(text: string): { value: string; unit: string; start: number; end: number; plain?: true }[] {
  const out: { value: string; unit: string; start: number; end: number; plain?: true }[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const own = claimIdsOf(m[0]);
    for (const id of own) out.push({ value: id, unit: CLAIM_UNIT, start: m.index, end: m.index + m[0].length });
    for (const id of plainClaimIdsOf(m[0], own)) out.push({ value: id, unit: CLAIM_UNIT, start: m.index, end: m.index + m[0].length, plain: true });
  }
  return out;
}
