import { describe, it, expect } from 'vitest';
import { CLAIM_STEMS, CLAIM_UNIT, claimIdsOf, claimWordsIn, isLookalike, plainClaimIdsOf, plainLetters, stemSpanIn } from './bulk-claim-words.js';
import { claimExcerpts, numbersIn, placesOf, tokenKey, sourceTokensOf, targetUnsourced, CLAIM_EXCERPT_MAX } from './bulk-unsourced.js';
import type { FieldUnsourced } from './bulk-unsourced.js';

/** How many distinct claims these fields name. */
const distinct = (fields: readonly FieldUnsourced[]): number => new Set(fields.flatMap((f) => f.claims)).size;

/** The marked words of a field, as the text has them. */
function marked(text: string, f: { spans: [number, number][] } | undefined): string[] {
  return (f?.spans ?? []).map(([a, b]) => text.slice(a, b));
}

/** The excerpts of `ids`, each at its first place in the text. */
const excerpts = (text: string, html: boolean, ids: readonly string[], alsoText = false): { id: string; excerpt: string }[] =>
  claimExcerpts(text, html, placesOf(text, html, alsoText).filter((t) => ids.includes(tokenKey(t))), alsoText);

describe('claimIdsOf', () => {
  it('names each stem by every one of its forms, in either case and with a hyphen inside', () => {
    for (const stem of CLAIM_STEMS) {
      for (const form of stem.forms) {
        expect(claimIdsOf(form), `${stem.id}: ${form}`).toContain(stem.id);
        expect(claimIdsOf(form.toUpperCase()), `${stem.id}: ${form} upper`).toContain(stem.id);
        if (form.length > 2) {
          const hyphened = `${form.slice(0, 2)}-${form.slice(2)}`;
          expect(claimIdsOf(hyphened), `${stem.id}: ${hyphened}`).toContain(stem.id);
        }
      }
    }
  });

  it('reads an inflected word by the stem it starts with', () => {
    expect(claimIdsOf('hochwertiger')).toEqual(['premium']);
    expect(claimIdsOf('Hochwertigen')).toEqual(['premium']);
    expect(claimIdsOf('nachhaltige')).toEqual(['sustainable']);
    expect(claimIdsOf('waterproofed')).toEqual(['waterproof']);
  });

  it('reads a compound by each stem inside it that may stand there', () => {
    expect(claimIdsOf('Bio-Baumwolle')).toEqual(['organic', 'cotton']);
    expect(claimIdsOf('Edelstahlbecher')).toEqual(['stainless_steel']);
    expect(claimIdsOf('federleicht')).toEqual(['lightweight']);
    expect(claimIdsOf('Trinkglas')).toEqual(['glass']);
    expect(claimIdsOf('Rindsleder')).toEqual(['leather']);
  });

  it('reads a short form only at the start of a word', () => {
    // `bio`, `öko` and `eco` are shorter than a form that may stand inside a word.
    expect(claimIdsOf('Mikrobiom')).toEqual([]);
    expect(claimIdsOf('Teleskop')).toEqual([]);
    expect(claimIdsOf('Bioladen')).toEqual(['organic']);
  });

  it('does not read a word that only contains a form by chance', () => {
    expect(claimIdsOf('vielleicht')).toEqual([]);
    expect(claimIdsOf('erleichtert')).toEqual([]);
    expect(claimIdsOf('Erleichterung')).toEqual([]);
    expect(claimIdsOf('federleichter')).toEqual(['lightweight']);
    expect(claimIdsOf('vergleicht')).toEqual([]);
    expect(claimIdsOf('Leichtsinn')).toEqual([]);
    expect(claimIdsOf('Baumwolle')).toEqual(['cotton']);
    expect(claimIdsOf('Glasur')).toEqual([]);
    expect(claimIdsOf('ökonomisch')).toEqual([]);
    expect(claimIdsOf('economy')).toEqual([]);
    expect(claimIdsOf('Biografie')).toEqual([]);
    expect(claimIdsOf('plastikfrei')).toEqual(['plastic_free']);
    // Measured on real product texts: these were the words found by chance.
    expect(claimIdsOf('kleinen')).toEqual([]);
    expect(claimIdsOf('kristallinen')).toEqual([]);
    expect(claimIdsOf('Leinentuch')).toEqual(['linen']);
    expect(claimIdsOf('wollen')).toEqual([]);
    expect(claimIdsOf('Schafschurwolle')).toEqual(['wool']);
    expect(claimIdsOf('kinderleicht')).toEqual([]);
    // "leicht" alone says "easy" as often as "light": not read.
    expect(claimIdsOf('leicht')).toEqual([]);
    expect(claimIdsOf('leichte')).toEqual([]);
    expect(claimIdsOf('Brassica')).toEqual([]);
    // A language's name is no origin: "Anleitung in Deutsch, Französisch, Italienisch".
    for (const w of ['Französisch', 'Italienisch', 'japanisch', 'French', 'Italian', 'Deutsch', 'Englisch']) expect(claimIdsOf(w), w).toEqual([]);
    expect(claimIdsOf('Italien')).toEqual(['italy']);
    expect(claimIdsOf('Frankreich')).toEqual(['france']);
  });

  it('reads no word that is on no stem', () => {
    for (const w of ['Kanne', 'blau', 'Becher', 'schön', 'praktisch', 'Liter', 'cup', 'blue']) expect(claimIdsOf(w), w).toEqual([]);
  });
});

describe('claimWordsIn', () => {
  it('names each claim word where it stands, the whole word with its hyphen, once per stem', () => {
    const text = 'Ein hochwertiger Becher aus Bio-Baumwolle.';
    const found = claimWordsIn(text);
    expect(found.map((t) => [t.value, t.unit, text.slice(t.start, t.end)])).toEqual([
      ['premium', CLAIM_UNIT, 'hochwertiger'],
      ['organic', CLAIM_UNIT, 'Bio-Baumwolle'],
      ['cotton', CLAIM_UNIT, 'Bio-Baumwolle'],
    ]);
  });

  it('reads a word in markup as the page shows it, at its place in the raw text', () => {
    const text = '<p>Aus <b>Edel&shy;stahl</b></p>';
    const words = placesOf(text, true).filter((t) => t.unit === CLAIM_UNIT);
    // A soft hyphen takes no room, so the page shows one word, marked over the reference.
    expect(words.map((t) => [t.value, text.slice(t.start, t.end)])).toEqual([['stainless_steel', 'Edel&shy;stahl']]);
    const plain = '<p>Aus <b>Edelstahl</b>, 1&nbsp;l</p>';
    const found = placesOf(plain, true);
    expect(found.map((t) => plain.slice(t.start, t.end))).toEqual(['Edelstahl', '1&nbsp;l']);
  });
});

describe('a claim word in the new text', () => {
  it('is marked when neither the before-image nor the read carries its stem in any form', () => {
    const after = 'Hochwertiger Becher, spülmaschinenfest.';
    const [f] = targetUnsourced('Becher', after, []);
    expect(marked(after, f)).toEqual(['Hochwertiger', 'spülmaschinenfest']);
    expect(f!.words).toEqual(f!.spans);
    expect(f!.claims).toEqual(['dishwasher_safe|#w', 'premium|#w']);
    expect(distinct([f!])).toBe(2);
  });

  it('is not marked where the run kept no read, while a number there still is', () => {
    const after = 'Hochwertiger Becher, 300 ml.';
    const [f] = targetUnsourced('Becher', after, null);
    expect(f!.claims).toEqual(['300|ml']);
    expect(marked(after, f)).toEqual(['300 ml']);
    expect(f!.words).toBeUndefined();
  });

  it('names a word apart from a number, and a word of two stems at one place once', () => {
    const after = 'Shirt aus Bio-Baumwolle, 200 g.';
    const [f] = targetUnsourced('Shirt', after, []);
    expect(marked(after, f)).toEqual(['Bio-Baumwolle', '200 g']);
    expect(f!.words!.map(([a, b]) => after.slice(a, b))).toEqual(['Bio-Baumwolle']);
    expect(f!.claims).toEqual(['200|g', 'cotton|#w', 'organic|#w']);
    expect(distinct([f!])).toBe(3);
  });

  it('is not marked when the read carries the stem in another form', () => {
    // The read says "hochwertige", the new text "hochwertiger": the same stem.
    const source = sourceTokensOf({ description: 'Eine hochwertige Verarbeitung.' });
    expect(source).toEqual(['premium|#w']);
    expect(targetUnsourced('Becher', 'Hochwertiger Becher.', source)).toEqual([]);
  });

  it('is not marked when the before-image carries the stem in another form', () => {
    expect(targetUnsourced({ title: 'Becher, nachhaltig' }, { title: 'Nachhaltiger Becher' }, [])).toEqual([]);
  });

  it('is carried across languages by its stem: "Baumwolle" read carries "cotton" written', () => {
    const source = sourceTokensOf({ attributes: [{ name: 'Material', options: ['Baumwolle'] }] });
    expect(targetUnsourced('Shirt', 'Cotton shirt', source)).toEqual([]);
  });

  it('marks a compound for the stem nothing carries, and not for the one the read carries', () => {
    const source = sourceTokensOf({ material: 'Baumwolle' });
    const after = 'Shirt aus Bio-Baumwolle';
    const [f] = targetUnsourced('Shirt', after, source);
    expect(f!.claims).toEqual(['organic|#w']);
    expect(marked(after, f)).toEqual(['Bio-Baumwolle']);
  });

  it('is carried by a word of a tag or a type the read holds, never by a field name', () => {
    expect(targetUnsourced('Becher', 'Veganer Becher', sourceTokensOf({ tags: ['vegan'] }))).toEqual([]);
    expect(marked('Veganer Becher', targetUnsourced('Becher', 'Veganer Becher', sourceTokensOf({ vegan: true }))[0])).toEqual(['Veganer']);
  });
});

describe('the words the list shows for a claim word', () => {
  it('shows a word up to the most whole', () => {
    expect(excerpts('Eine Kanne aus Bio-Baumwolle.', false, ['cotton|#w'])).toEqual([{ id: 'cotton|#w', excerpt: 'Bio-Baumwolle' }]);
    // 61 characters: past the old cut at 60, whole now, its form at the end.
    const word = `${'x'.repeat(52)}baumwolle`;
    expect([...word]).toHaveLength(61);
    expect(excerpts(`Aus ${word}.`, false, ['cotton|#w'])).toEqual([{ id: 'cotton|#w', excerpt: word }]);
  });

  it('keeps the form that names the stem whole in a word past the most, cut around it', () => {
    // 61 letters before the form: a cut at the start alone would show none of it.
    const word = `${'a'.repeat(CLAIM_EXCERPT_MAX + 1)}baumwolle${'b'.repeat(200)}`;
    const [e] = excerpts(`Aus ${word}.`, false, ['cotton|#w']);
    expect(e!.excerpt).toContain('baumwolle');
    expect([...e!.excerpt].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
    expect(e!.excerpt.startsWith('…')).toBe(true);
    expect(e!.excerpt.endsWith('…')).toBe(true);
  });

  it('keeps a form at the very end of a long word, and one at its start', () => {
    const end = excerpts(`${'x'.repeat(500)}recycelt`, false, ['recycled|#w'])[0]!.excerpt;
    expect(end.endsWith('recycelt')).toBe(true);
    expect([...end].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
    const start = excerpts(`Bio${'x'.repeat(500)}`, false, ['organic|#w'])[0]!.excerpt;
    expect(start.startsWith('Bio')).toBe(true);
    expect([...start].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
  });

  it('counter: a form whose last letter carries more marks than the bound stays within the most', () => {
    const word = `Patent${'\u0301'.repeat(300)}`;
    const [e] = excerpts(word, false, ['patented|#w']);
    expect([...e!.excerpt].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
    expect(e!.excerpt.startsWith('Patent')).toBe(true);
    expect(e!.excerpt.endsWith('…')).toBe(true);
  });

  it('counter: a form inside a word, its last letter carrying more marks than the bound, stays within the most', () => {
    const word = `xxxBaumwoll${'\u0303'.repeat(300)}`;
    const [e] = excerpts(word, false, ['cotton|#w']);
    expect([...e!.excerpt].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
    expect(e!.excerpt.startsWith('…Baumwoll')).toBe(true);
    expect(e!.excerpt.endsWith('…')).toBe(true);
  });

  it('finds the form in a word whose letters are written as a letter and a combining mark', () => {
    // `geprüft` with `u` and U+0308: the word is read as one with `ü`, and so is its form's place.
    const word = `${'x'.repeat(150)}gepru\u0308ft${'y'.repeat(150)}`;
    const [e] = excerpts(word, false, ['tested|#w']);
    expect(e!.excerpt).toContain('gepru\u0308ft');
    expect(e!.excerpt.startsWith('…') && e!.excerpt.endsWith('…')).toBe(true);
    expect([...e!.excerpt].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
  });

  it('counter: a word of ten thousand letters stays within the most', () => {
    const word = `${'q'.repeat(5000)}nachhaltig${'q'.repeat(5000)}`;
    const [e] = excerpts(word, false, ['sustainable|#w']);
    expect(e!.excerpt).toContain('nachhaltig');
    expect([...e!.excerpt].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
  });

  it('counter: a long number keeps its start and its unit', () => {
    const text = `Fasst ${'1'.repeat(300)} ml.`;
    const ids = numbersIn(text).map(tokenKey);
    expect(ids).toHaveLength(1);
    const [e] = excerpts(text, false, ids);
    expect([...e.excerpt].length).toBeLessThanOrEqual(CLAIM_EXCERPT_MAX);
    expect(e.excerpt.endsWith('ml')).toBe(true);
  });
});

describe('a claim word read by its plain letters', () => {
  it('names the claim its letters show without their accents', () => {
    for (const w of ['v\u00e9gan', 'v\u00e9ganes', 've\u0301gan', 'V\u00c9GAN']) expect([claimIdsOf(w), plainClaimIdsOf(w)], w).toEqual([[], ['vegan']]);
    expect(plainClaimIdsOf('\u00e9cologique')).toEqual(['eco']);
    expect(plainClaimIdsOf('r\u00e9gional')).toEqual(['regional']);
    expect(plainClaimIdsOf('europ\u00e9en')).toEqual(['europe']);
    // A stem that has accents of its own, written without them.
    expect(plainClaimIdsOf('gepr\u00fbft')).toEqual(['tested']);
  });

  it('names the claim a look-alike letter hides, in either case', () => {
    expect(plainClaimIdsOf('B\u0456o')).toEqual(['organic']);
    expect(plainClaimIdsOf('\u0412io')).toEqual(['organic']);
    // A Cyrillic capital that looks like a Latin one where its small letter does not.
    expect(plainClaimIdsOf('BAU\u041cWOLLE')).toEqual(['cotton']);
    expect(plainClaimIdsOf('\u041dOLZ')).toEqual(['wood']);
    // A small Cyrillic letter drawn as its capital.
    expect(plainClaimIdsOf('\u043aunststoff')).toEqual(['plastic']);
    expect(plainClaimIdsOf('b\u0131o')).toEqual(['organic']);
    expect(plainClaimIdsOf('Extra-\u0412io')).toEqual(['organic']);
  });

  it('adds nothing to a word that names the claim as written', () => {
    for (const w of ['Bio', '\u00d6ko', '\u00d6sterreich', 'gepr\u00fcft', 'vegan', 'Baumwolle']) expect(plainClaimIdsOf(w), w).toEqual([]);
    expect(claimIdsOf('\u00d6ko')).toEqual(['eco']);
  });

  it('leaves the words that name a claim only once their accents are gone, alone or beside a hyphen', () => {
    const none = [
      '\u00e9cole', '\u00e9coles', '\u00e9colier', '\u00e9coli\u00e8re', '\u00e9colage', '\u00e9coute', '\u00e9couteurs', '\u00e9couter', '\u00e9coulement', '\u00e9court\u00e9', '\u00e9couvillon',
      '\u00e9corce', '\u00e9corces', '\u00e9corch\u00e9', '\u00e9corn\u00e9', '\u00c9cosse', '\u00e9cossais', '\u00e9cossaise', '\u00e9cope', '\u00e9coin\u00e7on', '\u00e9coeurant', '\u00e9c\u0153urant', '\u00e9cot', '\u00e9conduire', '\u00e9conomie',
      'auto-\u00e9cole', 'Haute-\u00c9cosse', '\u00e9coute-b\u00e9b\u00e9', 'Geh\u00f6lz', 'Ziergeh\u00f6lze', 'Geh\u00f6lzschere', '\u00d6konom', 'Kle\u00efnen',
    ];
    for (const w of none) expect(plainClaimIdsOf(w), w).toEqual([]);
    const eco = [
      '\u00e9co-lessive', '\u00e9co-innovant', '\u00e9co-linge', '\u00e9co-lingettes', '\u00e9co-peinture', '\u00e9co-piles', '\u00e9co-LED', '\u00e9co-con\u00e7u', '\u00e9co-\u00e9cole',
      '\u00e9colessive', '\u00e9cologique', '\u00e9colo', '\u00e9coresponsable', '\u00e9cocon\u00e7u', '\u00e9colabel', '\u00e9cotaxe', '\u00e9cosyst\u00e8me', '\u00e9coproduit',
    ];
    for (const w of eco) expect(plainClaimIdsOf(w), w).toEqual(['eco']);
    expect(plainClaimIdsOf('H\u00f6lzern')).toEqual(['wood']);
    // As written, the accents alone never ruled a word out: these stay as they were.
    expect(claimIdsOf('ecole')).toEqual(['eco']);
  });

  it('reads a form of three letters only with its accent, its look-alike letters included', () => {
    // "around" in Russian, "surroundings" in Czech, a wood, a country.
    for (const w of ['\u043e\u043a\u043e\u043b\u043e', 'okol\u00ed', 'Okoum\u00e9', 'T\u00favalu', 't\u00fav']) expect(plainClaimIdsOf(w), w).toEqual([]);
    for (const w of ['\u00f6\u043ao', '\u04e7ko', '\u041e\u0308ko', '\u04e7ko-Tasche']) expect(plainClaimIdsOf(w), w).toEqual(['eco']);
    expect(claimIdsOf('\u00d6ko-Tasche')).toEqual(['eco']);
    expect(plainClaimIdsOf('\u0442\u00fcv')).toEqual(['tested']);
  });

  it('finds no claim in a line of accented words that name none', () => {
    const text = 'Gr\u00f6\u00dfe K\u00fcche fl\u00fcssig S\u00e4ge gro\u00dfz\u00fcgig \u2013 th\u00e9i\u00e8re \u00e0 caf\u00e9, bo\u00eete cr\u00e8me br\u00fbl\u00e9e \u2013 perch\u00e9 citt\u00e0 pi\u00f9 qualit\u00e0 \u2013 \u03b2-Carotin, \u03b1-Tocopherol, 5 \u00b5m, 3 \u03a9';
    expect(claimWordsIn(text)).toEqual([]);
  });

  it('takes a capital for the letter it looks like before its case is folded, beside an accent', () => {
    // A Greek capital mu looks like an M; the small one does not.
    expect(plainClaimIdsOf('\u039c\u00e9rino')).toEqual(['wool']);
  });

  it('rules a word out by a part whose own letter carries an accent', () => {
    expect(plainClaimIdsOf('umweltfreundlich\u00f6konomisch')).toEqual([]);
  });

  it('places the form in a word by its plain letters, so a word cut for the list keeps it', () => {
    expect(stemSpanIn('Extra-v\u00e9gan', 'vegan')).toEqual([6, 11]);
    expect(stemSpanIn('Extra-\u04e7ko', 'eco')).toEqual([6, 9]);
    expect(stemSpanIn('Tasse', 'vegan')).toBeNull();
    const long = `${'x'.repeat(150)}-v\u00e9gan-${'x'.repeat(150)}`;
    expect(excerpts(long, false, ['vegan|#w'])[0]!.excerpt).toMatch(/^\u2026x+-v\u00e9gan-x+\u2026$/);
  });

  it('reads a word whose letters carry thousands of marks by its letters', () => {
    expect(plainClaimIdsOf(`ve${'\u0301\u0323'.repeat(2000)}gan`)).toEqual(['vegan']);
  });

  it('reads letters plainly, and tells which only look Latin', () => {
    expect(plainLetters('\u00c9\u0410\u00f6 5 %')).toBe('Eao 5 %');
    expect(['\u0430', '\u043a', '\u0448', '\u0436', '\u03bc', '\u00e9', 'a', '5'].map(isLookalike)).toEqual([true, true, true, false, false, false, false, false]);
  });
});
