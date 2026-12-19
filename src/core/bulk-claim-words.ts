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

/** A form stands inside a word only where it is this long: a shorter one would be found by chance. */
const INNER_MIN = 4;

/** Whether one of the stem's `not` parts stands in `w` (read as {@link claimIdsOf} reads a word). */
function ruledOut(stem: ClaimStem, w: string): boolean {
  return stem.not?.some((n) => (n.startsWith('^') ? w.startsWith(n.slice(1)) : w.includes(n))) === true;
}

/** The stems `w` names on its own, in list order. */
function stemsOf(w: string): ClaimStem[] {
  return CLAIM_STEMS.filter((stem) => !ruledOut(stem, w)
    && stem.forms.some((f) => w.startsWith(f) || (stem.inner === true && f.length >= INNER_MIN && w.includes(f))));
}

/**
 * Where the `not` parts of a stem stand in `w`, the joined word whose parts start at the places
 * `bounds` marks (with its end). A not-part inside one part, or one that ends where a part ends
 * ("Plastik-frei", "Bio-graf"), rules out every part it covers: `count`, a running count of such
 * places, one longer than `w`. One that reaches over a joiner and ends inside a part rules out only
 * the parts it reaches into from before ("Baum-wolle"), never the part it starts in ("Glas-Urne"
 * is glass, not "glasur"): `reached` marks the places such a one covers after its first.
 */
function notCovers(stem: ClaimStem, w: string, bounds: Uint8Array): { count: Int32Array; reached: Uint8Array } {
  const covered = new Uint8Array(w.length);
  const reached = new Uint8Array(w.length + 1);
  const inner = new Int32Array(w.length + 1);
  for (let i = 1; i < w.length; i++) inner[i + 1] = inner[i]! + bounds[i]!;
  for (const n of stem.not ?? []) {
    const anchored = n.startsWith('^');
    const f = anchored ? n.slice(1) : n;
    if (f === '') continue;
    for (let at = w.indexOf(f); at >= 0 && (!anchored || at === 0); at = anchored ? -1 : w.indexOf(f, at + 1)) {
      const end = at + f.length;
      const crosses = inner[end]! - inner[at + 1]! > 0;
      if (!crosses || bounds[end] === 1) covered.fill(1, at, end);
      else reached.fill(1, at + 1, end);
    }
  }
  const count = new Int32Array(w.length + 1);
  for (let i = 0; i < w.length; i++) count[i + 1] = count[i]! + covered[i]!;
  return { count, reached };
}

/**
 * The ids of the claim stems one word names, in list order. `word` as the text has it. A word whose
 * parts are joined ({@link JOINERS}) names what the whole names and what each part names, so a dash
 * cannot hide a claim ("Extra-Bio", "Made-in-Germany"); a part's stem counts unless a `not` part of
 * the whole word rules that part out ({@link notCovers}), so "Plastik-frei" names no plastic and
 * "Bio-graf" no organic claim, while "Schurwolle-Baumwolle" still names wool and "Glas-Urne" glass.
 */
export function claimIdsOf(word: string): string[] {
  const folded = word.normalize('NFKC').toLowerCase().replace(ZERO_WIDTHS, '');
  const w = folded.replace(JOINERS, '');
  const ids = new Set(stemsOf(w).map((s) => s.id));
  const parts = folded.split(JOINERS);
  if (parts.length > 1) {
    const bounds = new Uint8Array(w.length + 1);
    let at = 0;
    for (const p of parts) { bounds[at] = 1; at += p.length; }
    bounds[w.length] = 1;
    // Each stem's not-parts are placed once for the whole word, so a long word costs its length,
    // not its length for each part.
    const covers = new Map<ClaimStem, { count: Int32Array; reached: Uint8Array }>();
    at = 0;
    for (const p of parts) {
      for (const stem of p === '' ? [] : stemsOf(p)) {
        if (ids.has(stem.id)) continue;
        let c = covers.get(stem);
        if (c === undefined) { c = notCovers(stem, w, bounds); covers.set(stem, c); }
        if (c.count[at + p.length] === c.count[at] && c.reached[at] !== 1) ids.add(stem.id);
      }
      at += p.length;
    }
  }
  return CLAIM_STEMS.filter((s) => ids.has(s.id)).map((s) => s.id);
}

/**
 * Where in `word` (as the text has it, UTF-16 offsets, end excluded) the form stands that names
 * the stem `id`: the place a reader is shown for it. Read as {@link claimIdsOf} reads the word,
 * a character with its marks at a time, a form at the start of the word or of one of its parts;
 * null where that reading finds no form.
 */
export function stemSpanIn(word: string, id: string): [number, number] | null {
  const stem = CLAIM_STEMS.find((s) => s.id === id);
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
    const n = c.normalize('NFKC').toLowerCase().replace(ZERO_WIDTHS, '');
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
 *  UTF-16 offsets, end excluded. A word that names two stems ("Bio-Baumwolle") stands twice. */
export function claimWordsIn(text: string): { value: string; unit: string; start: number; end: number }[] {
  const out: { value: string; unit: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    for (const id of claimIdsOf(m[0])) out.push({ value: id, unit: CLAIM_UNIT, start: m.index, end: m.index + m[0].length });
  }
  return out;
}
