import { describe, it, expect } from 'vitest';
import type { FieldUnsourced } from './bulk-unsourced.js';
import { claimExcerpts, looksLikeAddress, namesMeasure, namesPicture, PICTURE_WORDS, numbersIn, placesOf, readAs, sourceTokensOf, targetUnsourced, MEASURE_WORDS, SOURCE_TOKENS_MAX, UNIT_FORM, UNSOURCED_SPANS_MAX, VALUE_MAX } from './bulk-unsourced.js';
import { claimIdsOf, claimWordsIn, stemSpanIn } from './bulk-claim-words.js';
import { hiddenCharIndexes } from './hidden-chars.js';

/** How many distinct claims these fields name. */
const distinct = (fields: readonly FieldUnsourced[]): number => new Set(fields.flatMap((f) => f.claims)).size;

const keys = (text: string): string[] => numbersIn(text).map((t) => `${t.value}|${t.unit}`);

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
    const out = targetUnsourced({ d: 'x' }, { d: text }, []);
    expect(out[0]!.claims).toEqual(['250|g', '250|ml']);
    expect(out[0]!.spans.map(([a, b]) => text.slice(a, b))).toEqual(['&#50;&#53;&#48; ml', '2&#53;0 g']);
    expect(placesOf('&#x32;&#x35; cm &amp; 3&nbsp;kg', true).map((t) => `${t.value}|${t.unit}`)).toEqual(['25|cm', '3|kg']);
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
    // A real tag is still no text: its attribute holds no claim.
    expect(targetUnsourced({ d: 'x' }, { d: '<img width="80"> Kanne' }, [])).toEqual([]);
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

  it('a dash that stands between two words as punctuation parts them, so one word cannot rule out the claim of the next', () => {
    for (const dash of ['\u2014', '\u2015', '\u2E3A', '\u2E3B', '\uFE58']) {
      expect(claimsOf(`Reines Leinen${dash}kleine Unebenheiten`), JSON.stringify(dash)).toEqual(['linen|#w']);
      expect(claimsOf(`Aus Glas${dash}glazed finish`), JSON.stringify(dash)).toEqual(['glass|#w']);
    }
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

  it('an inline tag without attributes reads as nothing; one with attributes, any other tag and a comment as the page shows them', () => {
    expect(placed('<b>500</b>ml', true)).toEqual(['500|ml@3-12']);
    expect(claimsOf('Bio<span>Baumwolle</span>', true)).toEqual(['cotton|#w', 'organic|#w']);
    // The page shows "Biograf": no claim, as on the page.
    expect(claimsOf('Bio<b>graf</b>', true)).toEqual([]);
    expect(claimsOf('Bio<strong style="display:none">graf</strong>', true)).toEqual(['organic|#w']);
    expect(claimsOf('Bio<b class="x">graf</b>', true)).toEqual(['organic|#w']);
    expect(placed('25 m<sup>2</sup>', true)).toEqual(['25|m@0-4', '2|@9-10']);
    expect(placed('1<!---->500 ml', true)).toEqual(['1500|ml@0-14']);
    expect(placed('1<!-- a > b -->500 ml', true)).toEqual(['1500|ml@0-21']);
    expect(placed('2 kg<!--> 5 g', true)).toEqual(['2|kg@0-4', '5|g@10-13']);
    expect(placed('7 cm<!-- offen', true)).toEqual(['7|cm@0-4']);
  });

  it('a comment hides only what a browser hides: it ends at --!>, never starts inside a tag or raw text, and one never ended is read', () => {
    expect(claimsOf('Kaffee<!--x--!> 100% Bio aus Deutschland <!--y-->.', true)).toEqual(['100|%', 'germany|#w', 'organic|#w']);
    expect(claimsOf('<span title="<!--">100% Bio aus Deutschland</span>', true)).toEqual(['100|%', 'germany|#w', 'organic|#w']);
    expect(claimsOf('<style><!--</style>Made in Germany, 500 ml', true)).toEqual(['500|ml', 'germany|#w']);
    expect(claimsOf('<textarea><!--</textarea>Made in Germany', true)).toEqual(['germany|#w']);
    expect(claimsOf('<title><!--</title>Made in Germany', true)).toEqual(['germany|#w']);
    expect(claimsOf('Kaffee <!-- 100% Bio', true)).toEqual(['100|%', 'organic|#w']);
    expect(claimsOf('Kaffee <!-- 100% Bio <br>', true)).toEqual(['100|%', 'organic|#w']);
    expect(claimsOf('Kaffee <!-- 100% Bio', false)).toEqual(['100|%', 'organic|#w']);
    expect(placed('1<!--x-->500 ml', true)).toEqual(['1500|ml@0-15']);
    expect(placed('1<?x>500 ml', true)).toEqual(['1500|ml@0-11']);
  });

  it('markup is parsed as a page holds it, inside a div, so a table tag drops no text after it', () => {
    expect(claimsOf('Kaffee<col>100% Bio aus Deutschland, 500 ml', true)).toEqual(['100|%', '500|ml', 'germany|#w', 'organic|#w']);
    expect(claimsOf('<col><p>100% Bio aus Deutschland</p><b>500 ml</b>', true)).toEqual(['100|%', '500|ml', 'germany|#w', 'organic|#w']);
    expect(claimsOf('Bio<col>Baumwolle', true)).toEqual(['cotton|#w', 'organic|#w']);
    expect(placed('<td>7 cm</td><caption>5 kg</caption>', true)).toEqual(['7|cm@4-8', '5|kg@22-26']);
  });

  it('svg and math elements are read in their own namespace, and none of them throws', () => {
    expect(placed('<svg><template>5 kg</template></svg>', true)).toEqual(['5|kg@15-19']);
    expect(placed('<math><template>7 cm</template></math>', true)).toEqual(['7|cm@16-20']);
    expect(placed('<template>3 l</template>', true)).toEqual(['3|l@10-13']);
    expect(claimsOf('<svg><text>5<mark>9</mark>00 ml</text></svg>', true)).not.toContain('5900|ml');
    expect(claimsOf('<svg><foreignObject><b>Bio</b>graf</foreignObject></svg>', true)).toEqual([]);
    expect(claimsOf('<math><annotation-xml encoding="text/html"><b>Bio</b></annotation-xml></math>', true)).toEqual(['organic|#w']);
  });

  it('a tag the parser drops inside text reads as main read it, so the text around it still joins', () => {
    expect(claimsOf('B</i>io', true)).toEqual(['organic|#w']);
    expect(claimsOf('Made in Ger</b>many', true)).toEqual(['germany|#w']);
    expect(placed('5</b>00 ml', true)).toEqual(['500|ml@0-10']);
    expect(claimsOf('B<body>io aus Glas', true)).toEqual(['glass|#w']);
    expect(placed('1<body>500 ml', true)).toEqual(['1|@0-1', '500|ml@7-13']);
  });

  it('markup past the reading bounds reads its tags as main read them, so no attribute or comment carries a claim', () => {
    const before = `${'<p>x</p>'.repeat(2_600)}<img src="/files/kaffee-500ml.jpg"><!-- 100% Bio -->`;
    expect(sourceTokensOf({ d: before })).not.toContain('500|ml');
    expect(sourceTokensOf({ d: before })).not.toContain('100|%');
    expect(sourceTokensOf({ d: before })).not.toContain('organic|#w');
    expect(targetUnsourced({ d: before }, { d: 'Kaffee, 500 ml, 100% Bio' }, [], ['d']).flatMap((f) => f.claims)).toEqual(['100|%', '500|ml', 'organic|#w']);
    const big = `${'<p>x</p>'.repeat(2_600)}Kaffee 5<b>00</b> ml, <i class="a">100</i>% Bi&ouml;`;
    expect(claimsOf(big, true)).toEqual(['100|%', '500|ml']);
  });

  it('markup past the reading bounds is read quickly and without a deep stack', () => {
    const deep = `${'<span>'.repeat(5_000)}100% Bio${'</span>'.repeat(5_000)}`;
    let t = performance.now();
    expect(claimsOf(deep, true)).toEqual(['100|%', 'organic|#w']);
    expect(performance.now() - t).toBeLessThan(2_000);
    const flat = `${'<i>x</i>'.repeat(40_000)} 100% Bio`;
    t = performance.now();
    expect(claimsOf(flat, true)).toEqual(['100|%', 'organic|#w']);
    expect(performance.now() - t).toBeLessThan(2_000);
    const within = `${'<i>x</i> '.repeat(20_000)}100% Bio`;
    t = performance.now();
    expect(claimsOf(within, true)).toEqual(['100|%', 'organic|#w']);
    expect(performance.now() - t).toBeLessThan(2_000);
  });

  it('with a style sheet in the value, every element reads as a blank, as the sheet may hide it', () => {
    expect(claimsOf('<style>b{display:none}</style>Inhalt 5<b>0</b>0 ml', true)).toEqual(['0|', '0|ml', '5|']);
    expect(claimsOf('<style>b{display:none}</style>Aus Glas<b>ur</b>', true)).toEqual(['glass|#w']);
    expect(claimsOf('<style>b{display:none}</style>500 ml<b>Flasche</b>', true)).toEqual(['500|ml']);
    expect(claimsOf('<link rel="stylesheet" href="x.css">Bio<b>graf</b>', true)).toEqual(['organic|#w']);
  });

  it('an element with attributes keeps its bounds at its end too, and so does every element inside a styled or hidden one', () => {
    expect(claimsOf('<span style="display:none">x</span>Bio', true)).toEqual(['organic|#w']);
    expect(claimsOf('<span style="display:block">Bio</span>graf', true)).toEqual(['organic|#w']);
    expect(claimsOf('<span class="a">Bio</span>graf', true)).toEqual(['organic|#w']);
    expect(claimsOf('<div style="display:none"><b>x</b></div>Bio', true)).toEqual(['organic|#w']);
    expect(claimsOf('<p hidden>Bio<b>graf</b></p>', true)).toEqual(['organic|#w']);
    // A stray end tag is dropped: the page shows "Biograf", read as main read it.
    expect(claimsOf('Bio</b>graf', true)).toEqual([]);
    expect(claimsOf('Bio</p>graf', true)).toEqual(['organic|#w']);
    expect(placed('<b><i>5</i></b>00 ml', true)).toEqual(['500|ml@6-20']);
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

  it('a unit sign is a unit, and a sign glued to a word leaves the bounds as they are', () => {
    expect(keys('500 \u3396, 2 \u338F, 20 \u2103, 3\u339D')).toEqual(['500|ml', '2|kg', '20|\u00B0c', '3|cm']);
    expect(placed('500\u3396Flasche')).toEqual(['500|@0-3']);
    expect(targetUnsourced({ d: 'x' }, { d: 'Inhalt 500 \u3396' }, ['500|g']).flatMap((f) => f.claims)).toEqual(['500|ml']);
  });

  it('the excerpt prints each hidden character the marks read past, and counts those past the most', () => {
    expect(claimExcerpts('Bi\u200Bo Tasche', false, ['organic|#w'])).toEqual([{ id: 'organic|#w', excerpt: 'Bi\u27E8U+200B\u27E9o' }]);
    expect(claimExcerpts('1\u2060500 ml', false, ['1500|ml'])).toEqual([{ id: '1500|ml', excerpt: '1\u27E8U+2060\u27E9500 ml' }]);
    expect(claimExcerpts('1\uFEFF500 ml', false, ['1500|ml'])).toEqual([{ id: '1500|ml', excerpt: '1\u27E8U+FEFF\u27E9500 ml' }]);
    expect(claimExcerpts('Bi\u2028o', false, ['organic|#w'])).toEqual([]);
    const many = `B${'\u200B'.repeat(12)}io`;
    expect(claimExcerpts(many, false, ['organic|#w'])[0]!.excerpt).toBe(`B${'\u27E8U+200B\u27E9'.repeat(8)}io (+4)`);
  });

  it('counter: ordinary product text reads as before; a micro unit and a long unit word are units now', () => {
    const ordinary: ReadonlyArray<readonly [string, boolean, readonly string[]]> = [
      ['Bio-Baumwolle, 500 ml, Made in Germany', false, ['organic|#w', 'cotton|#w', '500|ml', 'germany|#w']],
      ['Größe – Farbe: Blau, 40 cm', false, ['40|cm']],
      ['Größe–Farbe', false, []],
      ['Écologique et durable, 2 kg', false, ['durable|#w', '2|kg']],
      ['Lavabile in lavatrice, 30 gradi', false, ['30|\u00B0']],
      ['5 \u03BCg Vitamin D und \u03B2-Carotin', false, ['5|\u00B5g']],
      ['10 k\u03A9 Widerstand', false, ['10|']],
      ['Was\u00ADser\u00ADfla\u00ADsche aus Edel\u00ADstahl, 750 ml', false, ['stainless_steel|#w', '750|ml']],
      ['<p>Kanne <b>Edelstahl</b>, 1,5&nbsp;l</p>', true, ['stainless_steel|#w', '1.5|l']],
      ['<p>Gr&ouml;&szlig;e: 40 cm</p><p>Preis 19&euro;</p>', true, ['40|cm', '19|']],
      ['Okoumé-Holz, 2 Stück', false, ['wood|#w', '2|stk']],
      ['Set mit 4 Tassen, 2 in 1', false, ['4|', '2|', '1|']],
    ];
    for (const [text, html, want] of ordinary) expect(placesOf(text, html).map((t) => `${t.value}|${t.unit}`), text).toEqual(want);
  });
});

describe('a letter that folds to more than one letter', () => {
  it('keeps the raw place of a number after a ligature', () => {
    const text = '5 ml \uFB01 7 ml';
    expect(numbersIn(text).map((t) => `${t.value}|${t.unit}@${String(t.start)}-${String(t.end)}`)).toEqual(['5|ml@0-4', '7|ml@7-11']);
    expect(numbersIn(text).map((t) => text.slice(t.start, t.end))).toEqual(['5 ml', '7 ml']);
  });
});
