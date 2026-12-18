import { describe, it, expect } from 'vitest';
import type { FieldUnsourced } from './bulk-unsourced.js';
import { claimExcerpts, looksLikeAddress, namesMeasure, namesPicture, PICTURE_WORDS, numbersIn, placesOf, sourceTokensOf, targetUnsourced, MEASURE_WORDS, SOURCE_TOKENS_MAX, UNSOURCED_SPANS_MAX } from './bulk-unsourced.js';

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

describe('a unit or claim word written in other code points', () => {
  // Fullwidth "ml" (U+FF4D U+FF4C), the one-character "ml" sign (U+3396), a degree Celsius sign (U+2103).
  const FULLWIDTH_ML = '\uFF4D\uFF4C';
  const ML_SIGN = '\u3396';
  const CELSIUS = '\u2103';
  // One representative per class that cannot be read safely.
  const CYRILLIC_KG = '\u043Ag'; // Cyrillic k beside a Latin g
  const GREEK_IOTA_ML = 'm\u0399'; // Latin m beside a Greek capital iota
  const COTTON_CYRILLIC = '\u0412\u0430umwolle'; // Cyrillic B and a in "Baumwolle"
  const BIO_ARMENIAN = 'Bi\u0585'; // Armenian o
  const LEATHER_ZWSP = 'Le\u200Bder'; // zero-width space
  const LEATHER_CGJ = 'Le\u034Fder'; // combining grapheme joiner
  const LEATHER_VS = 'Lede\uFE0Fr'; // variation selector
  const WOOL_UPPER = '\u051COLLE'; // Cyrillic capital we beside Latin capitals

  it('reads a fullwidth unit and a sign that is one whole unit as the plain unit, marked over what the text has', () => {
    expect(keys(`500 ${FULLWIDTH_ML}, 250${ML_SIGN}, 20 ${CELSIUS}`)).toEqual(['500|ml', '250|ml', '20|\u00B0c']);
    const text = `ab 250${ML_SIGN} hier`;
    expect(numbersIn(text).map((t) => text.slice(t.start, t.end))).toEqual([`250${ML_SIGN}`]);
  });

  it('counter: a sign that folds to letters but is no unit stays no letter, so the number and unit beside it are read', () => {
    expect(keys('Kanne 250 ml\u2122')).toEqual(['250|ml']);
    expect(keys('\u2116500 ml')).toEqual(['500|ml']);
    expect(keys('Inhalt\u2122250 ml')).toEqual(['250|ml']);
    expect(keys('10 m\u00B2')).toEqual(['10|m']);
  });

  it('keeps a number whose unit mixes scripts or hides a character under a unit nothing carries', () => {
    expect(keys(`2 ${CYRILLIC_KG}, 250 ${GREEK_IOTA_ML}, 500\u200Bml, 7\u00ADcm`)).toEqual(['2|#x', '250|#x', '500|#x', '7|#x']);
    // A hidden character inside a number: neither part is read as a bare number.
    expect(keys('5\u200B00 ml')).toEqual(['5|#x', '00|#x']);
    const after = `Inhalt 2 ${CYRILLIC_KG}`;
    // A read that holds the same text carries none of it, nor does any bare 2.
    const out = targetUnsourced({ d: 'Inhalt' }, { d: after }, ['2|', '2|kg', '2|#x']);
    // The unit's letters stand as a word that cannot be read safely too: both are marked.
    expect(out.map((f) => f.claims)).toEqual([[`#x${CYRILLIC_KG}|#w`, '2|#x']]);
    expect(out[0]!.spans.map(([a, b]) => after.slice(a, b))).toEqual(['2', CYRILLIC_KG]);
    expect(distinct(out)).toBe(2);
  });

  it('marks and counts a fullwidth unit the read carries only as a bare number', () => {
    const after = `Inhalt 500 ${FULLWIDTH_ML}`;
    const out = targetUnsourced({ d: 'Inhalt' }, { d: after }, ['500|']);
    expect(out.map((f) => f.claims)).toEqual([['500|ml']]);
    expect(out[0]!.spans.map(([a, b]) => after.slice(a, b))).toEqual([`500 ${FULLWIDTH_ML}`]);
    expect(distinct(out)).toBe(1);
  });

  it('reads the fullwidth unit alike on the read side, so a read that has it carries the plain one', () => {
    expect(sourceTokensOf({ d: `Inhalt 500 ${FULLWIDTH_ML}` })).toContain('500|ml');
    expect(targetUnsourced({ d: 'Inhalt' }, { d: 'Inhalt 500 ml' }, sourceTokensOf({ d: `Inhalt 500 ${FULLWIDTH_ML}` }))).toEqual([]);
  });

  it('marks and counts a word that mixes scripts or hides a character, one per class, even where the read holds the same word', () => {
    for (const word of [COTTON_CYRILLIC, BIO_ARMENIAN, LEATHER_ZWSP, LEATHER_CGJ, LEATHER_VS, WOOL_UPPER]) {
      const after = `Shirt aus ${word}`;
      const out = targetUnsourced('Shirt', after, sourceTokensOf({ d: after }));
      expect(out.map((f) => f.claims)).toEqual([[`#x${word}|#w`]]);
      expect(out[0]!.spans.map(([a, b]) => after.slice(a, b))).toEqual([word]);
      expect(distinct(out)).toBe(1);
    }
  });

  it('lists two such words apart, each with its own words', () => {
    const after = `${COTTON_CYRILLIC} und ${LEATHER_ZWSP}`;
    const out = targetUnsourced('x', after, []);
    expect(distinct(out)).toBe(2);
    expect(claimExcerpts(after, false, out[0]!.claims).map((e) => e.excerpt)).toEqual([COTTON_CYRILLIC, LEATHER_ZWSP]);
  });

  it('counter: plain German, French and Italian words with accents, a soft hyphen, the micro sign and a Greek letter of its own are read as before', () => {
    const read = { d: 'Bio-Baumwolle, Edelstahl, \u00E9cologique, bi\u00F2logico, Stra\u00DFe, \u00F8l, 5 \u00B5g, \u03B2-Carotin' };
    const after = 'Bio-Baumwolle, Edel\u00ADstahl, \u00E9cologique, bi\u00F2logico, Stra\u00DFe, \u00F8l, 5 \u00B5g, \u03B2-Carotin';
    expect(targetUnsourced('x', after, sourceTokensOf(read))).toEqual([]);
    expect(keys(after)).toEqual(['5|']);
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
