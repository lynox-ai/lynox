// Which words of a bulk target's new text make a claim about the product: a material, an origin,
// a seal or test, a quality or sustainability claim, a property such as "waterproof".
//
// A fixed list, German and English, read deterministically: a word is a claim when it starts with
// one of a stem's forms (so every inflection counts: "hochwertig", "hochwertiger", "hochwertigen"),
// or, for a stem marked `inner`, when the form stands anywhere in it (a German compound: "Bio-
// Baumwolle", "Edelstahlbecher", "federleicht"). A stem's forms in both languages share one id, so
// "Baumwolle" read in the product data carries "cotton" in the new text. Hyphens and soft hyphens
// inside a word are dropped before it is read, so "bpa-frei" and "BPA-frei" are one word. A word
// that mixes scripts or hides a character is marked whatever it says (isUnreadable). The list errs
// towards marking: a mark says "lynox read this nowhere", never "this is wrong", and the owner checks it.

/** One claim stem: the id it is compared and kept by, the lower-case forms a word starts with, and
 *  `not`, parts of a word that make it no such claim ("Glasur" is no glass); one written with a
 *  leading `^` only where the word starts with it ("wollen" is no wool, "Schafwollen" would be). */
export interface ClaimStem {
  readonly id: string;
  readonly forms: readonly string[];
  /** A form may stand inside a word too, not only at its start. Only for forms of four letters or more. */
  readonly inner?: boolean;
  readonly not?: readonly string[];
}

export const CLAIM_STEMS: readonly ClaimStem[] = [
  // Quality
  { id: 'premium', forms: ['premium', 'hochwertig', 'highquality', 'erstklassig', 'firstclass', 'topqualität', 'spitzenqualität', 'luxus', 'luxur', 'luxuriös', 'exklusiv', 'exclusive'] },
  { id: 'durable', forms: ['langlebig', 'longlasting', 'durable', 'strapazierfähig', 'robust', 'sturdy', 'unverwüstlich', 'widerstandsfähig', 'hardwearing'] },
  { id: 'handmade', forms: ['handgefertigt', 'handgemacht', 'handarbeit', 'handmade', 'handcrafted'] },
  // Sustainability
  { id: 'sustainable', forms: ['nachhaltig', 'sustainab'], inner: true },
  { id: 'eco', forms: ['umweltfreundlich', 'ökologisch', 'öko', 'eco', 'environmentallyfriendly'], not: ['ökonom', 'econom', 'ecommerce'] },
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
  { id: 'wood', forms: ['holz', 'wood'], inner: true },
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

/** A word as it is read: letters, marks and digits, joined by single hyphens. A character a reader
 *  does not see (a soft hyphen, a zero-width space, a variation selector) stays inside the word, so
 *  it cannot split a claim word into two that name nothing. */
const WORD_RE = /[\p{L}\p{M}][\p{L}\p{M}\p{Nd}\p{DI}]*(?:-[\p{L}\p{M}\p{Nd}\p{DI}]+)*/gu;

/** What the id of a word that cannot be read safely ({@link isUnreadable}) starts with, followed by
 *  the word as the text has it, so two such words stand apart in the list; and the unit a number
 *  with such a unit is kept under. Either is marked and never carried by anything read, whatever
 *  stem or unit it may look like. */
export const UNREADABLE = '#x';

/** A letter of a script other than Latin; a sign shared by scripts (the micro sign) is none. */
const OTHER_SCRIPT_RE = /(?=\p{L})(?!\p{sc=Common})\P{sc=Latin}/u;
const LATIN_RE = /\p{sc=Latin}/u;

/**
 * Whether a word or unit cannot be read safely, so that a claim it may make is marked rather than
 * matched (fail closed): it holds a character a reader does not see (a soft hyphen only counts as
 * one inside a number's unit, see `bulk-unsourced.ts`), or a part between hyphens mixes Latin
 * letters with letters of another script, as a look-alike letter would ("Baumwolle" with a
 * Cyrillic a). Plain German, French, Italian or English words, accents and sharp s included, are
 * readable; so is a part wholly in another script ("beta-Carotin" written with a Greek beta).
 */
export function isUnreadable(word: string, softHyphenOk = true): boolean {
  const hidden = softHyphenOk ? word.replace(/\u00AD/g, '') : word;
  if (/\p{DI}/u.test(hidden)) return true;
  return word.split('-').some((part) => LATIN_RE.test(part) && OTHER_SCRIPT_RE.test(part));
}

/** A form stands inside a word only where it is this long: a shorter one would be found by chance. */
const INNER_MIN = 4;

/** The ids of the claim stems one word names, in list order. `word` as the text has it. */
export function claimIdsOf(word: string): string[] {
  const w = word.normalize('NFKC').toLowerCase().replace(/[-\u00AD]/g, '');
  const ids: string[] = [];
  for (const stem of CLAIM_STEMS) {
    if (stem.not?.some((n) => (n.startsWith('^') ? w.startsWith(n.slice(1)) : w.includes(n))) === true) continue;
    const hit = stem.forms.some((f) => w.startsWith(f) || (stem.inner === true && f.length >= INNER_MIN && w.includes(f)));
    if (hit) ids.push(stem.id);
  }
  return ids;
}

/**
 * Where in `word` (as the text has it, UTF-16 offsets, end excluded) the form stands that names
 * the stem `id`: the place a reader is shown for it. Read as {@link claimIdsOf} reads the word,
 * a character with its marks at a time; null where that reading finds no form.
 */
export function stemSpanIn(word: string, id: string): [number, number] | null {
  const stem = CLAIM_STEMS.find((s) => s.id === id);
  if (stem === undefined) return null;
  let w = '';
  const from: number[] = [];
  const to: number[] = [];
  // A character with the marks that follow it, read together: `u` and a combining diaeresis are the
  // `ü` the whole word's reading has.
  for (const m of word.matchAll(/\P{M}\p{M}*|\p{M}+/gsu)) {
    const c = m[0];
    const i = m.index;
    const r = c.normalize('NFKC').toLowerCase().replace(/[-\u00AD]/g, '');
    for (let k = 0; k < r.length; k++) { from.push(i); to.push(i + c.length); }
    w += r;
  }
  for (const f of stem.forms) {
    const at = w.startsWith(f) ? 0 : stem.inner === true && f.length >= INNER_MIN ? w.indexOf(f) : -1;
    if (at >= 0) return [from[at]!, to[at + f.length - 1]!];
  }
  return null;
}

/** One claim word where it stands in a text: the stem's id as `value`, {@link CLAIM_UNIT} as `unit`,
 *  UTF-16 offsets, end excluded. A word that names two stems ("Bio-Baumwolle") stands twice. */
export function claimWordsIn(text: string): { value: string; unit: string; start: number; end: number }[] {
  const out: { value: string; unit: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const at = { start: m.index, end: m.index + m[0].length };
    if (isUnreadable(m[0])) { out.push({ value: `${UNREADABLE}${m[0]}`, unit: CLAIM_UNIT, ...at }); continue; }
    for (const id of claimIdsOf(m[0])) out.push({ value: id, unit: CLAIM_UNIT, ...at });
  }
  return out;
}
