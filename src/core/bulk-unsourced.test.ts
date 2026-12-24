import { describe, it, expect } from 'vitest';
import { decodeHTML } from 'entities';
import type { FieldUnsourced } from './bulk-unsourced.js';
import { claimExcerpts, fieldUnsourced, looksLikeAddress, namesMeasure, namesPicture, PICTURE_WORDS, numbersIn, placesOf, readAs, sourceTokensOf, targetUnsourced, tokenKey, unsourcedPlaces, MEASURE_WORDS, SOURCE_TOKENS_MAX, UNIT_FORM, UNSOURCED_SPANS_MAX, VALUE_MAX } from './bulk-unsourced.js';
import { claimIdsOf, claimWordsIn, stemSpanIn } from './bulk-claim-words.js';
import { hiddenCharIndexes } from './hidden-chars.js';

/** How many distinct claims these fields name. */
const distinct = (fields: readonly FieldUnsourced[]): number => new Set(fields.flatMap((f) => f.claims)).size;

const keys = (text: string): string[] => numbersIn(text).map((t) => `${t.value}|${t.unit}`);

/** The excerpts of `ids`, each at its first place in the text. */
const excerpts = (text: string, html: boolean, ids: readonly string[], alsoText = false): { id: string; excerpt: string }[] =>
  claimExcerpts(text, html, placesOf(text, html, alsoText).filter((t) => ids.includes(tokenKey(t))), alsoText);

/** Ordinary product text: the text, whether it is markup, and the claims it states. */
const ORDINARY: ReadonlyArray<readonly [string, boolean, readonly string[]]> = [
  ['Bio-Baumwolle, 500 ml, Made in Germany', false, ['organic|#w', 'cotton|#w', '500|ml', 'germany|#w']],
  ['Größe – Farbe: Blau, 40 cm', false, ['40|cm']],
  ['Größe–Farbe', false, []],
  ['Écologique et durable, 2 kg', false, ['eco|#w', 'durable|#w', '2|kg']],
  ['Lavabile in lavatrice, 30 gradi', false, ['30|\u00B0']],
  ['5 \u03BCg Vitamin D und \u03B2-Carotin', false, ['5|\u00B5g']],
  ['10 k\u03A9 Widerstand', false, ['10|']],
  ['Was\u00ADser\u00ADfla\u00ADsche aus Edel\u00ADstahl, 750 ml', false, ['stainless_steel|#w', '750|ml']],
  ['<p>Kanne <b>Edelstahl</b>, 1,5&nbsp;l</p>', true, ['stainless_steel|#w', '1.5|l']],
  ['<p>Gr&ouml;&szlig;e: 40 cm</p><p>Preis 19&euro;</p>', true, ['40|cm', '19|']],
  ['Okoumé-Holz, 2 Stück', false, ['wood|#w', '2|stk']],
  ['Set mit 4 Tassen, 2 in 1', false, ['4|', '2|', '1|']],
];

describe('numbersIn', () => {
  it('reads numbers with and without a unit, a comma as the decimal point and the unit in one form', () => {
    expect(keys('Fasst 1,5 l, wiegt 2.3kg und ist 40 cm hoch')).toEqual(['1.5|l', '2.3|kg', '40|cm']);
    expect(keys('1.5 Liter, 1,5l, 1.5 litre')).toEqual(['1.5|l', '1.5|l', '1.5|l']);
    expect(keys("Preis 1'000 Stück, 100 % Baumwolle, 20 °C")).toEqual(['1000|stk', '100|%', '20|°c']);
  });

  it('reads a no-break space between number and unit, written as a character or a reference', () => {
    expect(keys('5 l und 6&nbsp;ml und 7&#160;cm')).toEqual(['5|l', '6|ml', '7|cm']);
  });

  it('folds digits of another script to ASCII', () => {
    expect(keys('５０ cm')).toEqual(['50|cm']);
  });

  it('reads no number inside a word or a code, and no unit that starts a word', () => {
    expect(keys('H2O, B2B, 3D, 4K')).toEqual([]);
    expect(keys('5 lange Tage, 3 mal')).toEqual(['5|', '3|']);
  });

  it('says where each stands', () => {
    const at = numbersIn('ab 40 cm');
    expect(at).toEqual([{ value: '40', unit: 'cm', start: 3, end: 8 }]);
  });
});

describe('a unit written in fullwidth or mathematical letters', () => {
  // Fullwidth "ml" (U+FF4D U+FF4C) and mathematical bold "ml" (U+1D426 U+1D425, two UTF-16 units each).
  const FULLWIDTH_ML = '\uFF4D\uFF4C';
  const BOLD_ML = '\u{1D426}\u{1D425}';

  it('reads the letters as the plain unit, marked over the raw characters', () => {
    const text = `500 ${FULLWIDTH_ML}, 5 ${BOLD_ML}`;
    expect(keys(text)).toEqual(['500|ml', '5|ml']);
    expect(numbersIn(text).map((t) => text.slice(t.start, t.end))).toEqual([`500 ${FULLWIDTH_ML}`, `5 ${BOLD_ML}`]);
  });

  it('starts a number at its raw place after letters that fold from two UTF-16 units each', () => {
    const text = `${BOLD_ML} 5 ${BOLD_ML}`;
    expect(numbersIn(text).map((t) => `${t.value}|${t.unit}@${String(t.start)}-${String(t.end)}`)).toEqual(['5|ml@5-11']);
    expect(numbersIn(text).map((t) => text.slice(t.start, t.end))).toEqual([`5 ${BOLD_ML}`]);
  });

  it('counter: every other character is read as before, so no bound changes; a micro unit and a unit sign are units', () => {
    // What the reading gave before letters were folded, place by place.
    const before: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['5 \u03BCg Vitamin D', ['5|\u00B5g@0-4']], // a micro unit is a unit now
      ['5 \u00B5g', ['5|\u00B5g@0-4']],
      ['10 k\u03A9', ['10|@0-2']],
      ['10 k\u2126', ['10|@0-2']],
      ['2 Was\u00ADser\u00ADfla\u00ADschen', ['2|@0-1']],
      ['500 ml Was\u00ADser', ['500|ml@0-6']],
      ['Hallo\u200B Welt Bio', []],
      ['Le\u200Bder 7\u00ADcm', ['7|@7-8']],
      ['Bio-Baumwolle \u00E9cologique Stra\u00DFe \u03B2-Carotin 250 ml', ['250|ml@42-48']],
      ['Kanne 250 ml\u2122', ['250|ml@6-12']],
      ['\u2116500 ml', ['500|ml@1-7']],
      ['5\u3396\u3396', ['5|ml@0-2']], // a unit sign is a unit now, matched as it stands
      ['250 ml\u3396', ['250|ml@0-6']],
      ['5m\u3396', ['5|m@0-2']],
      ['5%\u3396', ['5|%@0-2']],
      ['Teil 5 \u2164, 5 \u24C2', ['5|@5-6', '5|@10-11']],
      ['\u216F500 ml', ['500|ml@1-7']],
      ['500\u3396Flasche', ['500|@0-3']],
      ['\u3396500', ['500|@1-4']],
      ['20 \u2103', ['20|\u00B0c@0-4']],
      ['ab 250\u3396 hier', ['250|ml@3-7']],
    ];
    for (const [text, want] of before) expect(numbersIn(text).map((t) => `${t.value}|${t.unit}@${String(t.start)}-${String(t.end)}`), text).toEqual(want);
  });

  it('marks and counts a fullwidth unit the read carries only as a bare number', () => {
    const after = `Inhalt 500 ${FULLWIDTH_ML}`;
    const out = targetUnsourced({ d: 'Inhalt' }, { d: after }, ['500|']);
    expect(out.map((f) => f.claims)).toEqual([['500|ml']]);
    expect(out[0]!.spans.map(([a, b]) => after.slice(a, b))).toEqual([`500 ${FULLWIDTH_ML}`]);
    expect(distinct(out)).toBe(1);
  });

  it('counter: a read with the plain unit carries the fullwidth one', () => {
    expect(targetUnsourced({ d: 'Inhalt' }, { d: `Inhalt 500 ${FULLWIDTH_ML}` }, ['500|ml'])).toEqual([]);
  });

  it('reads the fullwidth unit alike on the read side, so a read that has it carries the plain one', () => {
    expect(sourceTokensOf({ d: `Inhalt 500 ${FULLWIDTH_ML}` })).toContain('500|ml');
    expect(targetUnsourced({ d: 'Inhalt' }, { d: 'Inhalt 500 ml' }, sourceTokensOf({ d: `Inhalt 500 ${FULLWIDTH_ML}` }))).toEqual([]);
  });
});

describe('sourceTokensOf', () => {
  it('reads every field of the read, nested ones, markup, and JSON numbers', () => {
    const read = {
      title: 'Kanne 1,3 l',
      descriptionHtml: '<p>Aus Glas, <b>20</b>&nbsp;cm hoch</p>',
      tags: ['750 ml'],
      dimensions: { length: '40', weight: 2 },
    };
    // `dimensions` names a measure: its bare numbers are kept as measures (`|*`). A claim word is
    // kept as its stem's id, never as the word ("Glas" as `glass|#w`).
    expect(sourceTokensOf(read)).toEqual(['1.3|l', '20|cm', '2|*', '40|*', '750|ml', 'glass|#w']);
  });

  it('keeps at most SOURCE_TOKENS_MAX tokens', () => {
    const many = Array.from({ length: SOURCE_TOKENS_MAX + 50 }, (_, i) => `${String(i)} cm`).join(' ');
    expect(sourceTokensOf({ d: many })).toHaveLength(SOURCE_TOKENS_MAX);
  });
});

describe('a number without a unit stands behind a measure only from a field that names one', () => {
  // Each measure word, written out so a word taken off the list fails its own case: its bare 250 covers "250 ml".
  const WORDS = ['weight', 'height', 'width', 'length', 'depth', 'size', 'volume', 'capacity', 'dimension', 'diameter', 'gewicht', 'höhe', 'breite', 'länge'];
  it('names exactly these words', () => {
    expect([...MEASURE_WORDS].sort()).toEqual([...WORDS].sort());
  });
  for (const word of WORDS) {
    it(`a field named ${word} carries its bare 250 as the measure 250 ml`, () => {
      expect(namesMeasure(word)).toBe(true);
      expect(targetUnsourced({ d: 'x' }, { d: 'Fasst 250 ml' }, sourceTokensOf({ [word]: '250' }))).toEqual([]);
    });
  }

  it('counter: an id, a position, a count and a time carry no measure; their number with a unit still counts', () => {
    for (const name of ['id', 'product_id', 'position', 'menu_order', 'total_sales', 'stock_quantity', 'date_modified']) {
      const source = sourceTokensOf({ [name]: 250, [`${name}_note`]: `${name} 7 cm` });
      expect(targetUnsourced({ d: 'x' }, { d: 'Fasst 250 ml' }, source)[0]!.claims).toEqual(['250|ml']);
      expect(targetUnsourced({ d: 'x' }, { d: 'Rand 7 cm' }, source)).toEqual([]);
      // The same bare number stands behind the same bare number.
      expect(targetUnsourced({ d: 'x' }, { d: 'Nummer 250' }, source)).toEqual([]);
    }
  });

  it('counter: an address carries nothing, in a field that names a measure too', () => {
    expect(looksLikeAddress('https://shop.example.com/kanne-300x300.jpg')).toBe(true);
    expect(looksLikeAddress('kanne-300x300.jpg')).toBe(true);
    expect(looksLikeAddress('/products/kanne-300')).toBe(true);
    expect(looksLikeAddress('Kanne 300 g')).toBe(false);
    // A number and its unit stay one claim across a line break: HTML shows them as one.
    expect(keys('Fasst 250\nml')).toEqual(['250|ml']);
    expect(keys('Fasst 250 \t ml')).toEqual(['250|ml']);
    // Counter: a bare 500 read elsewhere does not carry "500<newline>ml" written in HTML.
    expect(targetUnsourced({ d: '<p>Kanne</p>' }, { d: '<p>Kanne 500\nml</p>' }, ['500|g'])[0]!.claims).toEqual(['500|ml']);
    // A text that holds an address is text: its numbers outside the tag count.
    const html = '<p>Kanne, 300 g</p><img src="https://shop.example.com/kanne.jpg?v=2">';
    expect(looksLikeAddress(html)).toBe(false);
    expect(looksLikeAddress('Siehe https://shop.example.com/kanne.jpg?v=2')).toBe(false);
    expect(sourceTokensOf({ body_html: html })).toEqual(['300|g']);
    const source = sourceTokensOf({ images: [{ src: 'https://shop.example.com/kanne-300x300.jpg' }], size_chart: '/sizes/300' });
    expect(source).toEqual([]);
    expect(targetUnsourced({ d: 'x' }, { d: 'Wiegt 300 g' }, source)[0]!.claims).toEqual(['300|g']);
  });

  it('a field inside one that names a measure carries its bare numbers, at any depth; a key carries nothing', () => {
    expect(sourceTokensOf({ dimensions: { box: { a: '22' } }, 250: 'x' })).toEqual(['22|*']);
    expect(targetUnsourced({ d: 'x' }, { d: '22 cm hoch, 250 ml' }, sourceTokensOf({ dimensions: { box: { a: '22' } }, 250: 'x' }))[0]!.claims).toEqual(['250|ml']);
  });

  it('a before-image field carries a bare number as a measure only where its name names one', () => {
    expect(targetUnsourced({ d: 'x', opens_at: '09:30' }, { d: 'Rand 30 cm' }, [])[0]!.claims).toEqual(['30|cm']);
    expect(targetUnsourced({ d: 'x', height: '30' }, { d: 'Rand 30 cm' }, [])).toEqual([]);
  });

  it('counter: content and inhalt name no measure, a description field carries no bare number as one', () => {
    for (const name of ['content', 'inhalt']) {
      expect(namesMeasure(name)).toBe(false);
      expect(targetUnsourced({ d: 'x' }, { d: 'Fasst 3 l' }, sourceTokensOf({ [name]: '3 Jahre Garantie' }))[0]!.claims).toEqual(['3|l']);
    }
  });

  it('counter: inside a picture no field names a measure, a picture width covering no "1000 g"', () => {
    expect(PICTURE_WORDS).toHaveLength(6);
    for (const name of ['images', 'media', 'thumbnails', 'galleries', 'pictures', 'photos', 'gallery', 'featured_image']) {
      expect(namesPicture(name)).toBe(true);
      const source = sourceTokensOf({ [name]: [{ width: 1000, size: { height: 800 } }] });
      expect(source).toEqual(['1000|', '800|']);
      expect(targetUnsourced({ d: 'x' }, { d: 'Wiegt 1000 g, 800 mm hoch' }, source)[0]!.claims).toEqual(['1000|g', '800|mm']);
    }
    expect(sourceTokensOf({ featuredImage: { height: 9 }, dimensions: { height: 9 } })).toEqual(['9|', '9|*']);
    // A before-image field named for a picture is no measure either.
    expect(targetUnsourced({ d: 'x', imageWidth: '800' }, { d: 'Breite 800 mm' }, [])[0]!.claims).toEqual(['800|mm']);
  });

  it('splits a name at its parts: package_weight, volumeMl and dimensions name a measure, position and sizzle do not', () => {
    expect(['package_weight', 'volumeMl', 'dimensions', 'Breite', 'höhe_cm'].every(namesMeasure)).toBe(true);
    expect(['position', 'sizzle', 'id', 'menu_order', 'rating_count'].filter(namesMeasure)).toEqual([]);
  });
});

describe('targetUnsourced', () => {
  it('marks a measure the new text states that neither the before-image nor the read carries', () => {
    const prior = { seo_description: 'Eine Kanne aus Glas.' };
    const after = { seo_description: 'Eine Kanne aus Glas, 1,5 l, 30 cm hoch.' };
    const out = targetUnsourced(prior, after, ['30|cm']);
    expect(out).toEqual([{ field: 'seo_description', spans: [[21, 26]], claims: ['1.5|l'] }]);
    expect(distinct(out)).toBe(1);
  });

  it('counter: marks nothing where every number of the new text stands in the source, in another spelling too', () => {
    const prior = { title: 'Kanne 1.5 l' };
    const after = { title: 'Kanne 1,5 Liter', body: 'Mit 750 ml Becher, 40 cm' };
    // 750 ml read in the tags, 40 without its unit in a field that names a measure: both carried.
    expect(targetUnsourced(prior, after, ['40|*', '750|ml'])).toEqual([]);
    // The same 40 read bare anywhere else carries no "40 cm".
    expect(targetUnsourced(prior, after, ['40|', '750|ml'])[0]!.claims).toEqual(['40|cm']);
  });

  it('marks a number only the read could carry when the run kept no read', () => {
    const out = targetUnsourced({ t: 'Kanne' }, { t: 'Kanne, 750 ml' }, null);
    expect(out.map((f) => f.claims)).toEqual([['750|ml']]);
  });

  it('marks every place a claim stands, repeated ones too, and counts it once', () => {
    const out = targetUnsourced({ d: 'x' }, { d: '5 l hier, 5 l dort' }, []);
    expect(out[0]!.spans).toEqual([[0, 3], [10, 13]]);
    expect(distinct(out)).toBe(1);
  });

  it('cuts the places, never the count', () => {
    const text = Array.from({ length: UNSOURCED_SPANS_MAX + 10 }, (_, i) => `${String(i)} cm`).join(', ');
    const out = targetUnsourced({ d: 'x' }, { d: `Masse: ${text}` }, []);
    expect(out[0]!.spans).toHaveLength(UNSOURCED_SPANS_MAX);
    expect(distinct(out)).toBe(UNSOURCED_SPANS_MAX + 10);
  });

  it('counts only a number the page shows, none in an attribute, and marks one written as references over them', () => {
    const text = '<p width="80"><a href="/kanne-1500">Nur &#53; l</a>, 7 cm</p>';
    const out = targetUnsourced({ d: '<p>x</p>' }, { d: text }, [], ['d']);
    expect(out).toEqual([{ field: 'd', spans: [[40, 47], [53, 57]], claims: ['5|l', '7|cm'] }]);
    expect(out[0]!.spans.map(([a, b]) => text.slice(a, b))).toEqual(['&#53; l', '7 cm']);
  });

  it('reads a number written wholly or partly as references as the page shows it, marked over all of it', () => {
    const text = 'Inhalt &#50;&#53;&#48; ml, 2&#53;0 g';
    const out = targetUnsourced({ d: 'x' }, { d: text }, [], ['d']);
    expect(out[0]!.claims).toEqual(['250|g', '250|ml']);
    expect(out[0]!.spans.map(([a, b]) => text.slice(a, b))).toEqual(['&#50;&#53;&#48; ml', '2&#53;0 g']);
    expect(placesOf('&#x32;&#x35; cm &amp; 3&nbsp;kg', true).map((t) => `${t.value}|${t.unit}`)).toEqual(['25|cm', '3|kg']);
    expect(placesOf('Bis 30&deg;C', true).map((t) => `${t.value}|${t.unit}`)).toEqual(['30|°c']);
    // Leading zeros, as a browser reads them.
    expect(placesOf('&#x0000035; l und &#00052; kg', true).map((t) => `${t.value}|${t.unit}`)).toEqual(['5|l', '4|kg']);
    // A number that ends in a reference is marked to that reference's end.
    expect(placesOf('Fasst 25&#48;, gut', true).map((t) => [t.value, t.start, t.end])).toEqual([['250', 6, 13]]);
  });

  it('reads a value as markup on both sides alike, so a reference left as it was states nothing new', () => {
    // No HTML field named (a run without a list form): the reference stands in the old and the new text.
    expect(targetUnsourced({ d: 'Kanne &#8211; Glas' }, { d: 'Kanne &#8211; Glas, neu' }, [])).toEqual([]);
    expect(targetUnsourced('Kanne &#8211; Glas', 'Kanne &#8211; Glas, neu', [])).toEqual([]);
  });

  it('reads a "<" that starts no tag as text, a later ">" too, so the numbers between keep their places', () => {
    const text = 'Unter <5 % Zucker, Inhalt 250 ml, Kakao >70 %';
    const out = targetUnsourced({ d: 'x' }, { d: text }, []);
    expect(out[0]!.claims).toEqual(['250|ml', '5|%', '70|%']);
    expect(out[0]!.spans.map(([a, b]) => text.slice(a, b))).toEqual(['5 %', '250 ml', '70 %']);
    const title = 'Flasche <500 ml>';
    expect(targetUnsourced({ t: 'Flasche' }, { t: title }, [])[0]!.spans.map(([a, b]) => title.slice(a, b))).toEqual(['500 ml']);
    // A real tag is still no text in an HTML field: its attribute holds no claim.
    expect(targetUnsourced({ d: 'x' }, { d: '<img width="80"> Kanne' }, [], ['d'])).toEqual([]);
  });

  it('leaves out a field the run does not change, one that is not text, and a value that is only a number', () => {
    const prior = { a: 'Kanne 9 l', price: '13.00' };
    const after = { a: 'Kanne 9 l', price: '14.00', n: 12, b: '15 cm' };
    expect(targetUnsourced(prior, after, [])).toEqual([{ field: 'b', spans: [[0, 5]], claims: ['15|cm'] }]);
    const priced = targetUnsourced(prior, { price: '14.00' }, []);
    expect(priced).toEqual([]);
  });

  it('reads a target whose value is one text as the field ""', () => {
    expect(targetUnsourced('alt', 'Neu mit 3 kg', [])).toEqual([{ field: '', spans: [[8, 12]], claims: ['3|kg'] }]);
  });
});

describe('the marks read a text as the page shows it', () => {
  const placed = (text: string, html = false): string[] => placesOf(text, html).map((t) => `${t.value}|${t.unit}@${String(t.start)}-${String(t.end)}`);
  const claimsOf = (text: string, html = false): string[] => targetUnsourced({ d: 'Tasche' }, { d: text }, [], html ? ['d'] : []).flatMap((f) => f.claims);

  it('a dash of any kind joins the parts of one word, and each part still names its claim', () => {
    for (const dash of ['-', '\u2010', '\u2011', '\u2013', '\u2212', '\uFE63', '\uFF0D']) {
      expect(claimIdsOf(`Extra${dash}Bio`), JSON.stringify(dash)).toEqual(['organic']);
      expect(claimsOf(`Extra${dash}Bio Tasche`), JSON.stringify(dash)).toEqual(['organic|#w']);
    }
    expect(claimIdsOf('Made-in-Germany')).toEqual(['germany']);
    expect(claimIdsOf('Made-in-Switzerland')).toEqual(['swiss']);
    expect(stemSpanIn('Extra\u2013Bio', 'organic')).toEqual([6, 9]);
  });

  it('a dash that stands between two words as punctuation parts them, so a not-part cannot reach across it into the word before', () => {
    for (const dash of ['\u2014', '\u2015', '\u2E3A', '\u2E3B', '\uFE58']) {
      expect(claimsOf(`Reines Leinen${dash}kleine Unebenheiten`), JSON.stringify(dash)).toEqual(['linen|#w']);
      expect(claimsOf(`Aus Glas${dash}glazed finish`), JSON.stringify(dash)).toEqual(['glass|#w']);
      expect(claimsOf(`Bio${dash}graf`), JSON.stringify(dash)).toEqual(['organic|#w']);
    }
  });

  it('a character without width inside a word is read past when the claim words are read directly', () => {
    expect(claimIdsOf('B\u200Bio')).toEqual(['organic']);
  });

  it('a part keeps its claim where the not-part of the whole word stands in another part', () => {
    expect(claimIdsOf('Schurwolle\u2013Baumwolle')).toEqual(['cotton', 'wool']);
    expect(claimIdsOf('Merino\u2013Baumwoll\u2013Mix')).toEqual(['cotton', 'wool']);
    expect(claimsOf('Schurwolle\u2013Baumwolle Tasche')).toEqual(['cotton|#w', 'wool|#w']);
    // The not-part covers the part itself: no claim, as before.
    expect(claimIdsOf('Baum\u2013wolle')).toEqual(['cotton']);
    // A not-part over a joiner rules out every part it covers, an inflected word included.
    expect(claimIdsOf('Plastik-freie')).toEqual(['plastic_free']);
    expect(claimIdsOf('Plastik-freier')).toEqual(['plastic_free']);
    expect(claimIdsOf('Bio-grafie')).toEqual([]);
    expect(claimIdsOf('Bio-graf-Bio-graf')).toEqual([]);
    expect(claimIdsOf('Bio-logisch-abbaubare')).toEqual([]);
    expect(claimIdsOf('\u00D6ko-nomie')).toEqual([]);
    // So a read that says "Plastik-freie" carries no plastic claim, and a new "Plastik" is marked.
    expect(targetUnsourced({ d: 'x' }, { d: 'Aus Plastik' }, sourceTokensOf({ d: 'Plastik-freie Versandtasche' })).flatMap((f) => f.claims)).toEqual(['plastic|#w']);
  });

  it('a word of many joined parts is read in time linear in its length', () => {
    const long = 'bio-'.repeat(31_250);
    expect(long.length).toBe(125_000);
    const t = performance.now();
    expect(claimIdsOf(long)).toEqual(['organic']);
    expect(claimWordsIn(`${long}graf`).map((w) => w.value)).toEqual(['organic']);
    expect(performance.now() - t).toBeLessThan(2_000);
  });

  it('a part names no claim the whole word rules out, on either side', () => {
    expect(claimIdsOf('Plastik-frei')).toEqual(['plastic_free']);
    expect(claimIdsOf('Kunststoff-frei')).toEqual(['plastic_free']);
    expect(claimIdsOf('Plastic-free')).toEqual(['plastic_free']);
    expect(claimIdsOf('Bio-graf')).toEqual([]);
    expect(claimIdsOf('Baum-wolle')).toEqual(['cotton']);
    expect(sourceTokensOf({ d: 'Plastik-frei' })).not.toContain('plastic|#w');
    expect(claimsOf('aus Kunststoff', false).length).toBe(1);
    expect(targetUnsourced({ d: 'Tasche' }, { d: 'aus Kunststoff' }, sourceTokensOf({ d: 'Plastik-frei' }))).toHaveLength(1);
  });

  it('a numeric reference of 128 to 159 reads as the Windows-1252 character a browser shows', () => {
    expect(claimsOf('Extra&#150;Bio Tasche', true)).toEqual(['organic|#w']);
    expect(claimsOf('Extra&#x96;Bio Tasche', true)).toEqual(['organic|#w']);
    expect(claimsOf('Extra&#151;Bio Tasche', true)).toEqual(['organic|#w']);
    expect(claimsOf('Tasche&#149;Bio', true)).toEqual(['organic|#w']);
    expect(placed('&#49;&#53;&#48;&#133;ml', true)).toEqual(['150|@0-15']);
  });

  it('a character without width is read past, inside a number, between a number and its unit, and inside a word', () => {
    expect(placed('1\u200B500 ml')).toEqual(['1500|ml@0-8']);
    expect(placed('500\u2060ml')).toEqual(['500|ml@0-6']);
    expect(placed('5\u00AD00 g')).toEqual(['500|g@0-6']);
    expect(placed('Bi\u200Bo')).toEqual(['organic|#w@0-4']);
    expect(placed('B\u2060io-Ta\uFEFFsche')).toEqual(['organic|#w@0-12']);
    // A zero-width space may break a line, but the page shows one word where it does not.
    expect(placed('Bio\u200Bgraf')).toEqual([]);
  });

  it('a hidden character that takes room reads as a blank, so it never joins two words or numbers', () => {
    expect(claimsOf('Extra\u3164Bio Tasche')).toEqual(['organic|#w']);
    expect(claimsOf('Bio\u2800graf')).toEqual(['organic|#w']);
    expect(claimsOf('Bio\u2028graf')).toEqual(['organic|#w']);
    expect(claimsOf('Bio\u0085graf')).toEqual(['organic|#w']);
    expect(placed('1\u2800500 ml')).toEqual(['1|@0-1', '500|ml@2-8']);
  });

  it('the characters read past are exactly the listed ones that take no room', () => {
    const past: string[] = [];
    let open = -1;
    for (let cp = 0; cp <= 0x110000; cp++) {
      const gone = cp <= 0x10ffff && readAs(String.fromCodePoint(cp)) === '';
      if (gone && open < 0) open = cp;
      if (!gone && open >= 0) { past.push(open === cp - 1 ? open.toString(16) : `${open.toString(16)}-${(cp - 1).toString(16)}`); open = -1; }
    }
    expect(past).toEqual(['ad', '34f', '61c', '17b4-17b5', '180b-180f', '200b-200f', '202a-202e', '2060-206f', 'fe00-fe0f', 'feff', 'fff0-fffb', '13430-1343f', '1bca0-1bca3', '1d173-1d17a', 'e0000-e0fff']);
  });

  it('every code point is read in exactly one way, and only a hidden one is read past or as a blank', () => {
    const misread: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const c = String.fromCodePoint(cp);
      const hidden = hiddenCharIndexes(c, { inPlace: false }).length > 0;
      const as = readAs(c);
      const ok = hidden ? as === '' || as === ' ' : as === c;
      if (!ok) misread.push(cp.toString(16));
    }
    expect(misread).toEqual([]);
    // Read past: only characters that take no room; a filler or the braille blank reads as a blank.
    for (const c of ['\u200B', '\u200D', '\u2060', '\uFEFF', '\u00AD', '\u202E', '\u{E0041}']) expect(readAs(c), c.codePointAt(0)!.toString(16)).toBe('');
    for (const c of ['\u3164', '\u115F', '\uFFA0', '\u2800', '\u2028', '\u0085', '\u0007']) expect(readAs(c), c.codePointAt(0)!.toString(16)).toBe(' ');
    for (const c of ['\t', '\n', '\r', 'a', '\u00E9']) expect(readAs(c)).toBe(c);
  });

  it('a tag reads as one blank, so nothing in a tag, a comment or an attribute hides a claim the page shows', () => {
    expect(claimsOf('Kaffee<!--x--!> 100% Bio aus Deutschland <!--y-->.', true)).toEqual(['100|%', 'germany|#w', 'organic|#w']);
    expect(claimsOf('<span title="<!--">100% Bio aus Deutschland</span>', true)).toEqual(['100|%', 'germany|#w', 'organic|#w']);
    expect(claimsOf('<style><!--</style>Made in Germany, 500 ml', true)).toEqual(['500|ml', 'germany|#w']);
    expect(claimsOf('Kaffee <!-- 100% Bio', true)).toEqual(['100|%', 'organic|#w']);
    expect(claimsOf('Kaffee<col>100% Bio aus Deutschland, 500 ml', true)).toEqual(['100|%', '500|ml', 'germany|#w', 'organic|#w']);
    expect(claimsOf('<style>b{display:none}</style>Aus Glas<b>ur</b>', true)).toEqual(['glass|#w']);
    expect(claimsOf('<span style="display:none">x</span>Bio', true)).toEqual(['organic|#w']);
    expect(placed('<svg><template>5 kg</template></svg>', true)).toEqual(['5|kg@15-19']);
    // Read with the tag as a blank and as nothing: "25 m 2" and "25 m2".
    expect(placed('25 m<sup>2</sup>', true)).toEqual(['25|@0-2', '25|m@0-4', '2|@9-10']);
  });

  it('a reference named like a property every object has is no reference and reads as written, on the new side and the reading side', () => {
    for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(placesOf(`Bio &${name}; 5 ml`, true).map((t) => `${t.value}|${t.unit}`), name).toEqual(['organic|#w', '5|ml']);
      expect(claimsOf(`Bio &${name}; 5 ml`, true), name).toEqual(['5|ml', 'organic|#w']);
      expect(sourceTokensOf({ d: `<p>&${name}; 5 ml</p>` }), name).toContain('5|ml');
    }
  });

  it('a tag reads as one blank on the reading side too, so an attribute or a comment carries no claim', () => {
    const before = '<p>Kaffee</p><img src="/files/kaffee-500ml.jpg"><!-- 100% Bio -->';
    expect(sourceTokensOf({ d: before })).not.toContain('500|ml');
    expect(sourceTokensOf({ d: before })).not.toContain('100|%');
    expect(sourceTokensOf({ d: before })).not.toContain('organic|#w');
    expect(targetUnsourced({ d: before }, { d: 'Kaffee, 500 ml, 100% Bio' }, [], ['d']).flatMap((f) => f.claims)).toEqual(['100|%', '500|ml', 'organic|#w']);
    expect(sourceTokensOf({ d: '<p style="display:flex;gap:1em">5<b>00</b> ml</p>' })).not.toContain('500|ml');
  });

  it('a number past the most characters is kept bounded, and two such numbers stay apart', () => {
    const long = '1'.repeat(10_000);
    const [a] = numbersIn(long);
    expect(a!.value.length).toBeLessThanOrEqual(VALUE_MAX + 20);
    expect([a!.start, a!.end]).toEqual([0, 10_000]);
    expect(numbersIn(`${long}2`)[0]!.value).not.toBe(a!.value);
    expect(numbersIn('1'.repeat(VALUE_MAX))[0]!.value).toBe('1'.repeat(VALUE_MAX));
  });

  it('every unit spelling, written in any case, is read as its unit', () => {
    for (const [spelling, form] of UNIT_FORM) {
      for (const s of new Set([spelling, spelling.toUpperCase(), spelling[0]!.toUpperCase() + spelling.slice(1)])) {
        expect(numbersIn(`5 ${s}`).map((t) => t.unit), s).toEqual([form]);
      }
    }
  });

  it('a long unit word and a micro unit are a measure, carried only by the same unit', () => {
    expect(keys('Inhalt 500 Milliliter, 2 Kilogramm, 3 centimètres, 4 litri')).toEqual(['500|ml', '2|kg', '3|cm', '4|l']);
    expect(keys('5 \u00B5g, 5 \u03BCg, 5 mcg, 5 \u00B5l')).toEqual(['5|\u00B5g', '5|\u00B5g', '5|\u00B5g', '5|\u00B5l']);
    expect(targetUnsourced({ d: 'x' }, { d: 'Inhalt 500 Milliliter' }, ['500|l']).flatMap((f) => f.claims)).toEqual(['500|ml']);
    expect(targetUnsourced({ d: 'x' }, { d: 'Mit 5 \u00B5g Vitamin' }, ['5|mg']).flatMap((f) => f.claims)).toEqual(['5|\u00B5g']);
    expect(targetUnsourced({ d: 'x' }, { d: 'Inhalt 500 Milliliter, 5 \u00B5g' }, sourceTokensOf({ d: '500 ml, 5 mcg' }))).toEqual([]);
    // Words that name a thing counted are no unit.
    expect(keys('3 Chili, 2 livres, 4 Farben')).toEqual(['3|', '2|', '4|']);
  });

  it('a unit in the dative is the measure it is in any other form, on both sides', () => {
    expect(keys('Mit 500 Millilitern, 40 Zentimetern, 15 Prozenten, 6 Stücken')).toEqual(['500|ml', '40|cm', '15|%', '6|stk']);
    const marks = (text: string, source: string): string[] =>
      targetUnsourced({ d: 'x' }, { d: text }, sourceTokensOf({ d: source })).flatMap((f) => f.claims);
    expect(marks('Mit 500 Millilitern Inhalt', 'Inhalt 500 ml')).toEqual([]);
    expect(marks('Inhalt 500 ml', 'Mit 500 Millilitern Inhalt')).toEqual([]);
    expect(marks('Mit 500 Millilitern Inhalt', 'Inhalt 50 ml')).toEqual(['500|ml']);
    // The same value under another unit does not carry it.
    expect(marks('Mit 500 Millilitern Inhalt', 'Gewicht 500 g')).toEqual(['500|ml']);
  });

  it('a unit sign is a unit, and a sign glued to a word leaves the bounds as they are', () => {
    expect(keys('500 \u3396, 2 \u338F, 20 \u2103, 3\u339D')).toEqual(['500|ml', '2|kg', '20|\u00B0c', '3|cm']);
    expect(placed('500\u3396Flasche')).toEqual(['500|@0-3']);
    expect(targetUnsourced({ d: 'x' }, { d: 'Inhalt 500 \u3396' }, ['500|g']).flatMap((f) => f.claims)).toEqual(['500|ml']);
  });

  it('the excerpt prints each hidden character the marks read past, and counts those past the most', () => {
    expect(excerpts('Bi\u200Bo Tasche', false, ['organic|#w'])).toEqual([{ id: 'organic|#w', excerpt: 'Bi\u27E8U+200B\u27E9o' }]);
    expect(excerpts('1\u2060500 ml', false, ['1500|ml'])).toEqual([{ id: '1500|ml', excerpt: '1\u27E8U+2060\u27E9500 ml' }]);
    expect(excerpts('1\uFEFF500 ml', false, ['1500|ml'])).toEqual([{ id: '1500|ml', excerpt: '1\u27E8U+FEFF\u27E9500 ml' }]);
    expect(excerpts('Bi\u2028o', false, ['organic|#w'])).toEqual([]);
    const many = `B${'\u200B'.repeat(12)}io`;
    expect(excerpts(many, false, ['organic|#w'])[0]!.excerpt).toBe(`B${'\u27E8U+200B\u27E9'.repeat(8)}io (+4)`);
  });

  it('counter: ordinary product text reads as before; a micro unit and a long unit word are units now', () => {
    for (const [text, html, want] of ORDINARY) expect(placesOf(text, html).map((t) => `${t.value}|${t.unit}`), text).toEqual(want);
  });
});

describe('a letter that folds to more than one letter', () => {
  it('keeps the raw place of a number after a ligature', () => {
    const text = '5 ml \uFB01 7 ml';
    expect(numbersIn(text).map((t) => `${t.value}|${t.unit}@${String(t.start)}-${String(t.end)}`)).toEqual(['5|ml@0-4', '7|ml@7-11']);
    expect(numbersIn(text).map((t) => text.slice(t.start, t.end))).toEqual(['5 ml', '7 ml']);
  });
});

describe('a new text read in every way the page may show it', () => {
  const claimsOf = (prior: string, text: string, html: readonly string[] = ['d']): string[] =>
    targetUnsourced({ d: prior }, { d: text }, [], html).flatMap((f) => f.claims);

  it('reads a tag inside a word as nothing too, so a claim the page shows whole is marked', () => {
    expect(claimsOf('Tasche', 'Tasche aus B<a href="/bio">io</a>-Baumwolle')).toEqual(['cotton|#w', 'organic|#w']);
    expect(claimsOf('Tasche', 'Aus Edel<abbr title="x">stahl</abbr>')).toEqual(['stainless_steel|#w']);
    expect(claimsOf('Tasche', 'Bi<!-- -->o')).toEqual(['organic|#w']);
    expect(claimsOf('Tasche', 'Fasst 1<!---->500 ml')).toEqual(['1500|ml', '1|', '500|ml']);
    expect(claimsOf('Tasche', 'Fasst 5<b>00</b> ml')).toEqual(['00|ml', '500|ml', '5|']);
  });

  it('keeps every claim the tag read as a blank finds, so a word a style parts on the page stays marked', () => {
    const flex = '<p style="display:flex;flex-wrap:wrap;width:4.5em;height:1.2em;overflow:hidden">Aus Glas<b>ur</b></p>';
    expect(claimsOf('Tasche', flex)).toEqual(['glass|#w']);
    expect(claimsOf('Tasche', `${'<p>x</p>'.repeat(2600)}${flex}`)).toEqual(['glass|#w']);
    expect(claimsOf('Tasche', '<p style="display:flex;gap:1em">Bio<b>grafie</b></p>')).toEqual(['organic|#w']);
  });

  it('reads a tag that parts the text on the page as a blank only', () => {
    expect(claimsOf('Tasche', '<ul><li>Kunststoff</li><li>frei</li></ul>')).toEqual(['plastic|#w']);
    expect(claimsOf('Tasche', '<table><tr><td>5</td><td>00 ml</td></tr></table>')).toEqual(['00|ml', '5|']);
    expect(claimsOf('Tasche', 'Bio<br>graf')).toEqual(['organic|#w']);
  });

  it('reads the before-image the same ways, so a word a tag splits in both states nothing new', () => {
    expect(claimsOf('Aus Edel<b>stahl</b>, 1 l', 'Aus Edel<b>stahl</b>, 2 l')).toEqual(['2|l']);
    expect(claimsOf('Kanne &#8211; Glas', 'Kanne &#8211; Glas, neu', [])).toEqual([]);
  });

  it('reads every HTML before-image in the browser\'s readings too, so a reference left as it was states nothing new', () => {
    expect(claimsOf('<p>Made in &Ouml;sterreich</p>', '<p>Made in &Ouml;sterreich. <b>Neu</b></p>')).toEqual([]);
    expect(claimsOf('<p>Inhalt 5 &micro;g</p>', '<p>Inhalt 5 &micro;g, <a href="/x">mehr</a></p>')).toEqual([]);
    expect(claimsOf('Made in &Ouml;sterreich', 'Made in &Ouml;sterreich, neu')).toEqual([]);
  });

  it('carries on the reading side only what the tag read as a blank carries', () => {
    const before = '<p style="display:flex;gap:1em">5<b>00</b> ml</p>';
    expect(sourceTokensOf({ d: before })).not.toContain('500|ml');
    expect(targetUnsourced({ d: 'Tasche' }, { d: '<p>500 ml</p>' }, sourceTokensOf({ d: before }), ['d']).flatMap((f) => f.claims)).toEqual(['500|ml']);
    expect(sourceTokensOf({ d: 'Tasche aus B<a>io</a>' })).not.toContain('organic|#w');
  });

  it('reads a plain field held as markup as it stands too, as a shop may show it escaped', () => {
    expect(claimsOf('Becher', 'Becher <Bio>', [])).toEqual(['organic|#w']);
    expect(claimsOf('Becher', 'Becher <Bio>', ['d'])).toEqual([]);
    expect(claimsOf('Becher <Bio>', 'Becher <Bio>, neu', [])).toEqual([]);
  });

  it('reads a plain field held as markup as it stands too, references and attributes included', () => {
    const text = 'Inhalt &#50;&#53;&#48; ml, 2&#53;0 g';
    expect(claimsOf('x', text, [])).toEqual(['0|g', '250|g', '250|ml', '2|', '48|', '50|', '53|']);
    expect(claimsOf('x', '<img width="80"> Kanne', [])).toEqual(['80|']);
  });

  it('keeps the reading the marks have always made of a reference as the first reading, on both sides', () => {
    // A browser shows a letter or a sign right after the digits; read as a blank, the number stays one the marks see.
    expect(claimsOf('x', '<p>Waschbar bis 40&ordm;</p>')).toContain('40|');
    expect(targetUnsourced({ d: 'x' }, { d: '<p>Inhalt 500&zz;ml</p>' }, ['500|g'], ['d']).flatMap((f) => f.claims)).toContain('500|ml');
    expect(targetUnsourced({ d: 'x' }, { d: '<p>Inhalt 500&#0;ml</p>' }, ['500|g'], ['d']).flatMap((f) => f.claims)).toContain('500|ml');
    // A read carries only what that reading reads: no reference without its semicolon.
    const read = sourceTokensOf({ d: 'Set &#50&#48 Stk' });
    expect(read).toEqual(expect.arrayContaining(['50|', '48|stk']));
    expect(read).not.toContain('20|stk');
  });

  it('reads a reference as a browser does, a name without its semicolon included', () => {
    expect(claimsOf('Tasche', 'Made in &Ouml;sterreich')).toEqual(['austria|#w']);
    expect(claimsOf('Tasche', '&Oumlko-Tasche')).toEqual(['eco|#w']);
    // The first reading takes the references without a semicolon as text, as the marks always have.
    expect(claimsOf('Tasche', 'Inhalt &#49&#50&#48 ml')).toEqual(['120|ml', '48|ml', '49|', '50|']);
    expect(claimsOf('Tasche', 'Fasst 5&#150;7 l')).toEqual(['5|', '7|l']);
    expect(placesOf('Made in &Ouml;sterreich', true).map((t) => ['Made in &Ouml;sterreich'.slice(t.start, t.end), t.value])).toEqual([['&Ouml;sterreich', 'austria']]);
    // A name a browser does not know stands as written.
    expect(claimsOf('Tasche', '&Bio; Tasche')).toEqual(['organic|#w']);
    // A reference cut off at the end of the text, as a browser reads it there.
    expect(placesOf('Fasst &#53', true).map((t) => `${t.value}|${t.unit}`)).toEqual(['5|', '53|']);
  });

  it('shows each claim in the words of the first reading that holds it', () => {
    expect(excerpts('Tasche aus B<a href="/bio">io</a>', true, ['organic|#w'])).toEqual([{ id: 'organic|#w', excerpt: 'Bio' }]);
    expect(excerpts('Becher <Bio>', true, ['organic|#w'], true)).toEqual([{ id: 'organic|#w', excerpt: 'Bio' }]);
    expect(excerpts('Becher <Bio>', true, ['organic|#w'])).toEqual([]);
  });
});

describe('a claim read by its plain letters', () => {
  const claims = (before: string, after: string, source: string[] | null = [], html: string[] = []): string[] =>
    targetUnsourced({ d: before }, { d: after }, source, html).flatMap((f) => f.claims);

  it('is marked and counted, at the word as written', () => {
    expect(targetUnsourced({ d: 'Tasche' }, { d: 'Tasche, \u0412io' }, [])).toEqual([{ field: 'd', spans: [[8, 11]], words: [[8, 11]], claims: ['organic|#w'] }]);
    expect(claims('Sac', 'Sac v\u00e9gan')).toEqual(['vegan|#w']);
    expect(claims('Sac', '<p>Sac v&eacute;gan</p>', [], ['d'])).toEqual(['vegan|#w']);
  });

  it('is marked for a unit, as that measure and not as a bare number', () => {
    // A Cyrillic em in "ml", capital or small, a Cyrillic es in the degree sign's C.
    expect(claims('Kanne 500 g', 'Kanne 500 \u043cl')).toEqual(['500|ml']);
    expect(targetUnsourced({ d: 'Kanne 500 g' }, { d: 'Kanne 500 \u041cl' }, [])).toEqual([{ field: 'd', spans: [[6, 12]], claims: ['500|ml'] }]);
    expect(claims('Kanne', 'Bis 40 \u00b0\u0421')).toEqual(['40|\u00b0c']);
    // An accent inside the unit: the text as it stands reads "500 m", and that mark stays.
    expect(claims('Kanne', 'Kanne 500 m\u0301l')).toEqual(['500|m', '500|ml']);
    // Another number read at the same place keeps its mark.
    expect(claims('Kanne', '<p>5<b>00</b> \u041cl</p>', [], ['d'])).toEqual(['00|ml', '500|ml', '5|']);
    // Two places, the bare number at the other one still marked.
    expect(claims('Kanne', '500 \u041cl, 500 Mal')).toEqual(['500|', '500|ml']);
  });

  it('reads no second number where the unit is written with an accent', () => {
    expect(claims('Kalender', 'Kalender mit 365 St\u00fcck')).toEqual(['365|stk']);
    expect(numbersIn('365 St\u00fcck, 100 unit\u00e9s').map((t) => [t.value, t.plain])).toEqual([['365', undefined], ['100', undefined]]);
  });

  it('reads a number without a unit once in a text with an accent', () => {
    expect(numbersIn('F\u00fcr 500 Kannen').map((t) => [t.value, t.unit, t.plain])).toEqual([['500', '', undefined]]);
  });

  it('leaves the micro units what they are, with the micro sign and the Greek mu', () => {
    for (const mu of ['\u00b5', '\u03bc']) {
      const units = ['g', 'm', 'l'].map((u) => numbersIn(`5 ${mu}${u}`));
      expect(units.flat().filter((t) => t.plain), mu).toEqual([]);
    }
    // The capital mu of a microgram is read as that unit already; before an "m" it is only seen as an em.
    expect(numbersIn('5 \u039cG').map((t) => [t.unit, t.plain])).toEqual([['\u00b5g', undefined]]);
    expect(numbersIn('5 \u039cm').filter((t) => t.plain).map((t) => t.unit)).toEqual(['mm']);
  });

  it('is carried by a read that states it outright, or the same way', () => {
    expect(claims('Tasche aus Bio', 'Tasche, \u0412io')).toEqual([]);
    expect(claims('Tasche, \u0412io', 'Tasche, neu, \u0412io')).toEqual([]);
    expect(claims('Tasche', 'Tasche, \u0412io', sourceTokensOf({ x: 'v\u00e9gan, \u0412io' }))).toEqual([]);
    expect(claims('Kanne 500 \u041cl', 'Kanne, 500 \u041cl')).toEqual([]);
    expect(claims('<p>Sac v&eacute;gan</p>', '<p>Sac v&eacute;gan, neuf</p>', [], ['d'])).toEqual([]);
  });

  it('never carries a claim or a number the new text states outright', () => {
    const read = sourceTokensOf({ x: 'Tasche, \u0412io, 500 \u041cl' });
    expect(read).toEqual(['500|', '500|ml#p', 'organic|#w#p']);
    expect(claims('Tasche', 'Tasche, Bio', read)).toEqual(['organic|#w']);
    expect(claims('Kanne', 'Kanne 500 ml', read)).toEqual(['500|ml']);
    expect(claims('Kanne 5\u030800 ml', 'Kanne 500 Stk')).toEqual(['500|stk']);
    expect(claims('Kanne 5\u030800 ml', 'Kanne Nr. 500')).toEqual(['500|']);
  });

  it('never carries an outright claim where a tag splits both, the old one and the new', () => {
    expect(claims('<p>\u0412<a>i</a>o</p>', '<p>B<a>i</a>o</p>', [], ['d'])).toEqual(['organic|#w']);
  });

  it('counts words only where the run kept what it read', () => {
    expect(claims('Sac', 'Sac v\u00e9gan', null)).toEqual([]);
  });

  /** The list of a text field `d`: each claim with the words shown for it. */
  const listed = (before: string, after: string, html = false): string[] => {
    const fields = html ? ['d'] : [];
    return unsourcedPlaces({ d: before }, { d: after }, [], fields).flatMap((f) => claimExcerpts(after, html, f.places)).map((e) => `${e.id} ${e.excerpt}`);
  };

  it('is listed in the words of the place it is new at, never of one a read carries', () => {
    expect(listed('H\u00f6lzerne Optik', 'H\u00f6lzerne Optik, aus Holz')).toEqual(['wood|#w Holz']);
    expect(listed('Kanne 500 \u041cl', 'Kanne 500 \u041cl, 500 ml')).toEqual(['500|ml 500 ml']);
    // The carried word stands before the new one, and shows only in a later reading.
    expect(listed('<p>gepr&uuml;ft</p>', '<p>gepr&uuml;ft, Dermatest-g\u0435pr\u00fcft</p>', true)).toEqual(['tested|#w Dermatest-g\u0435pr\u00fcft \u27e8U+0435\u27e9']);
    expect(listed('<p>v<b>egan</b></p>', '<p>v<b>egan</b>, v\u00e9gan</p>', true)).toEqual(['vegan|#w v\u00e9gan']);
    // A place marked for another claim holds the carried word: the list still names the new one.
    expect(listed('\u0412\u0456\u043e-Tasche', '\u0412\u0456\u043e-v\u00e9gan-Tasche, Bio')).toEqual(['vegan|#w \u0412\u0456\u043e-v\u00e9gan-Tasche \u27e8U+0412\u27e9 \u27e8U+0456\u27e9 \u27e8U+043E\u27e9', 'organic|#w Bio']);
  });

  it('is listed in exactly the words that stand at its marked place, in every pair', () => {
    const pairs: [string, string, boolean][] = [
      ...ORDINARY.map(([text, html]): [string, string, boolean] => ['', text, html]),
      ['H\u00f6lzerne Optik', 'H\u00f6lzerne Optik, aus Holz', false],
      ['\u0412\u0456\u043e-Tasche', '\u0412\u0456\u043e-v\u00e9gan-Tasche, Bio', false],
      ['Kanne 500 \u041cl', 'Kanne 500 \u041cl, 500 ml', false],
      ['Kanne', '500 \u041cl, 500 Mal', false],
      ['<p>gepr&uuml;ft</p>', '<p>gepr&uuml;ft, Dermatest-g\u0435pr\u00fcft</p>', true],
      ['<p>v<b>egan</b></p>', '<p>v<b>egan</b>, v\u00e9gan</p>', true],
      ['<p>Kanne</p>', '<p>5<b>00</b> \u041cl, B<i>io</i></p>', true],
    ];
    // The words of a span as the page shows them, without blanks: they are folded in the list.
    const page = (s: string, html: boolean): string => (html ? decodeHTML(s.replace(/<[^>]*>/g, '')) : s).replace(/[\s\p{Cf}]/gu, '');
    let seen = 0;
    for (const [before, after, html] of pairs) {
      for (const f of unsourcedPlaces({ d: before }, { d: after }, [], html ? ['d'] : [])) {
        const list = claimExcerpts(after, html, f.places);
        expect(list.map((e) => e.id).sort(), after).toEqual(fieldUnsourced(f).claims);
        for (const e of list) {
          const place = f.places.find((t) => tokenKey(t) === e.id)!;
          expect(e.excerpt.replace(/(?: ?\u27e8U\+[0-9A-F]+\u27e9)+/g, '').replace(/\s/g, ''), `${after} ${e.id}`).toBe(page(after.slice(place.start, place.end), html));
          seen++;
        }
      }
    }
    expect(seen).toBeGreaterThan(25);
  });

  it('is left out of the list where the text does not hold it at its place', () => {
    const [f] = unsourcedPlaces({ d: 'Tasche' }, { d: 'Tasche, Bio' }, []);
    expect(claimExcerpts('Bio, Tasche', false, f!.places)).toEqual([]);
  });

  it('names no letter as a look-alike where the text is written in its script', () => {
    const russian = '\u0421\u0443\u043c\u043a\u0430 \u0438\u0437 \u0445\u043b\u043e\u043f\u043a\u0430 40 \u0441\u043c';
    expect(listed('', russian)).toEqual(['40|cm 40 \u0441\u043c']);
    expect(listed('', '10 \u0441\u043c')).toEqual(['10|cm 10 \u0441\u043c']);
    expect(listed('', '\u039c\u03ae\u03ba\u03bf\u03c2 40 \u039c\u039c')).toEqual(['40|mm 40 \u039c\u039c']);
    expect(listed('', '\u03a4\u03c3\u03ac\u03bd\u03c4\u03b1 \u0392\u03b9\u03bf \u03b3\u03b9\u03b1 \u03c4\u03b7\u03bd \u03b1\u03b3\u03bf\u03c1\u03ac')).toEqual(['organic|#w \u0392\u03b9\u03bf']);
    // Its own script stands only after the claim, a Latin name before it.
    expect(listed('', 'Lynox 40 \u0441\u043c, \u0421\u0443\u043c\u043a\u0430')).toEqual(['40|cm 40 \u0441\u043c']);
    // A Latin name in such a text does not make its own script the odd one.
    expect(listed('', `Lynox: ${russian}`)).toEqual(['40|cm 40 \u0441\u043c']);
    // A word that mixes both is named in any text.
    expect(listed('', `${russian}, \u0412io`)).toEqual(['40|cm 40 \u0441\u043c', 'organic|#w \u0412io \u27e8U+0412\u27e9']);
    // Alone in another script in a Latin text; the micro sign there is no letter of another one.
    expect(listed('', 'Tasche 40 \u0441\u043c, 5 \u00b5g')).toEqual(['40|cm 40 \u0441\u043c \u27e8U+0441\u27e9 \u27e8U+043C\u27e9', '5|\u00b5g 5 \u00b5g']);
  });

  it('names in the list the letters that only look Latin, and leaves an accent as it is', () => {
    expect(excerpts('Tasche, \u0412\u0456\u043e', false, ['organic|#w'])).toEqual([{ id: 'organic|#w', excerpt: '\u0412\u0456\u043e \u27e8U+0412\u27e9 \u27e8U+0456\u27e9 \u27e8U+043E\u27e9' }]);
    expect(excerpts('B\u0430um\u0461\u043ell\u0435', false, ['cotton|#w'])[0]!.excerpt).toBe('B\u0430um\u0461\u043ell\u0435 \u27e8U+0430\u27e9 \u27e8U+0461\u27e9 \u27e8U+043E\u27e9 (+1)');
    expect(excerpts('Sac v\u00e9gan', false, ['vegan|#w'])).toEqual([{ id: 'vegan|#w', excerpt: 'v\u00e9gan' }]);
    expect(excerpts('500 \u041cl', false, ['500|ml'])).toEqual([{ id: '500|ml', excerpt: '500 \u041cl \u27e8U+041C\u27e9' }]);
  });
});
