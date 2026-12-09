import { describe, it, expect } from 'vitest';
import { normalizedText, numberOfToken, sourceTokens, standsInContext } from './bulk-literal.js';

describe('standsInContext — a literal field\'s value against the plain text the judge read', () => {
  const ctx = {
    title: 'Snowboard Pro 158',
    descriptionHtml: 'Kern aus Eschenholz, Farbe: Mitternachtsblau. Gewicht 2,5 kg',
    tags: ['winter', 'Freeride'],
  };

  it('finds a text in the context whitespace aside, in the case it is written', () => {
    expect(standsInContext('Eschenholz', ctx)).toBe(true);
    expect(standsInContext('Kern aus Eschenholz', { body: 'Kern   aus\tEschenholz' })).toBe(true);
    expect(standsInContext('Mitternachtsblau', ctx)).toBe(true);
    expect(standsInContext('Freeride', ctx)).toBe(true);
    expect(standsInContext('Snowboard Pro', ctx)).toBe(true);
  });

  it('does not find a value in another case: a unit or a code keeps its meaning', () => {
    expect(standsInContext('eschenholz', ctx)).toBe(false);
    expect(standsInContext('500 MW', { body: 'Leistung 500 mW' })).toBe(false);
    expect(standsInContext('5 MG', { body: 'Dosis 5 mg' })).toBe(false);
    expect(standsInContext('500 mW', { body: 'Leistung 500 mW' })).toBe(true);
  });

  it('never finds a value not already in NFC, which would be written as given', () => {
    expect(standsInContext('\u212A12', { code: 'K12' })).toBe(false);
    expect(standsInContext('20 \u2126', { body: 'Widerstand 20 \u03A9' })).toBe(false);
    expect(standsInContext('Cafe\u0301', { body: 'Caf\u00E9' })).toBe(false);
    expect(standsInContext('Caf\u00E9', { body: 'Cafe\u0301' })).toBe(true);
    expect(standsInContext('K12', { code: 'K12' })).toBe(true);
  });

  it('does not find a text inside a longer word, or not in the context at all', () => {
    expect(standsInContext('Eschen', ctx)).toBe(false);
    expect(standsInContext('Carbon', ctx)).toBe(false);
    expect(standsInContext('', ctx)).toBe(false);
  });

  it('finds a number as the same value, with a decimal comma or point', () => {
    expect(standsInContext(2.5, ctx)).toBe(true);
    expect(standsInContext(0.75, { body: 'Dicke 0.75 mm' })).toBe(true);
    expect(standsInContext(158, ctx)).toBe(true);
    expect(standsInContext(2.6, ctx)).toBe(false);
    expect(standsInContext(25, ctx)).toBe(false);
  });

  it('takes a token with more than one separator for nothing: "1.5.7" covers neither 1.5 nor 5.7', () => {
    const c = { body: 'Version 1.5.7' };
    expect(standsInContext(1.5, c)).toBe(false);
    expect(standsInContext(5.7, c)).toBe(false);
    expect(standsInContext(1.57, { body: 'Mass 1,57.5' })).toBe(false);
    expect(standsInContext(1.5, { body: 'Version 1.5' })).toBe(true);
  });

  it('takes a thousands group for nothing: "1.000" or "1,000" in the context covers neither 1, 1.0 nor 1000', () => {
    for (const written of ['Länge 1.000 mm', 'length 1,000 mm']) {
      const c = { body: written };
      expect(standsInContext(1, c)).toBe(false);
      expect(standsInContext(1.0, c)).toBe(false);
      expect(standsInContext(1000, c)).toBe(false);
    }
    expect(standsInContext(1000, { body: 'Länge 1000 mm' })).toBe(true);
    expect(standsInContext(1.25, { body: 'Länge 1,25 m' })).toBe(true);
  });

  it('reads no number out of a longer run of digits and separators', () => {
    expect(standsInContext(234.5, { body: 'Preis 1.234,5' })).toBe(false);
    expect(standsInContext(1, { body: 'Version 1.2.3' })).toBe(false);
    expect(standsInContext(2, { body: 'Version 1.2.3' })).toBe(false);
  });

  it('never finds a boolean, an object or a value that is not finite', () => {
    expect(standsInContext(true, { body: 'true' })).toBe(false);
    expect(standsInContext({ a: 1 }, { body: '1' })).toBe(false);
    expect(standsInContext(Number.NaN, { body: 'NaN' })).toBe(false);
  });
});

describe('standsInContext — only plain text is a source', () => {
  it('reads no context text with markup or an entity in it, whatever it shows', () => {
    expect(standsInContext('Eschenholz', { descriptionHtml: '<p>Kern aus Eschenholz</p>' })).toBe(false);
    expect(standsInContext(121, { descriptionHtml: 'Gewicht 12<sup>1</sup> kg, Art. 121<wbr>5' })).toBe(false);
    expect(standsInContext('Mitternachts', { descriptionHtml: 'Mitternachts<wbr>blau' })).toBe(false);
    expect(standsInContext('Schwarz', { body: 'Schwarz &amp; Weiss' })).toBe(false);
    expect(standsInContext(15, { body: 'Preis <del>20</del> 15' })).toBe(false);
  });

  it('still reads the plain fields beside a formatted one', () => {
    const c = { descriptionHtml: '<p>Gewicht 3 kg</p>', tags: ['Eiche', '3 kg'] };
    expect(standsInContext('Eiche', c)).toBe(true);
    expect(standsInContext(3, c)).toBe(true);
    expect(standsInContext(3, { descriptionHtml: '<p>Gewicht 3 kg</p>' })).toBe(false);
  });

  it('never finds a value with markup or an ampersand, which would be written as given', () => {
    const c = { body: 'Kern aus Eschenholz' };
    expect(standsInContext('Eschenholz', c)).toBe(true);
    expect(standsInContext('Eschenholz<!-- Carbon -->', c)).toBe(false);
    expect(standsInContext('<span title="Carbon">Eschenholz</span>', c)).toBe(false);
    expect(standsInContext('Eschen&shy;holz', c)).toBe(false);
  });

  it('never finds a value with a format character, or with whitespace other than single spaces', () => {
    const c = { body: 'Kern aus Eschen holz' };
    expect(standsInContext('Eschen holz', c)).toBe(true);
    expect(standsInContext('Eschen\u200Bholz', { body: 'Eschenholz' })).toBe(false);
    expect(standsInContext('Eschenholz\u202E', { body: 'Eschenholz' })).toBe(false);
    expect(standsInContext('Eschen  holz', c)).toBe(false);
    expect(standsInContext('Eschen\nholz', c)).toBe(false);
    expect(standsInContext('Eschen\u3000holz', c)).toBe(false);
    expect(standsInContext(' Eschen holz', c)).toBe(false);
  });

  it('does not split a word at a format character the source hides in it', () => {
    expect(standsInContext('Mitternachts', { body: 'Mitternachts\u200Bblau' })).toBe(false);
    expect(standsInContext('Mitternachtsblau', { body: 'Mitternachts\u200Bblau' })).toBe(true);
    expect(standsInContext(125, { body: 'Gewicht 12\u200B5 g' })).toBe(true);
    expect(standsInContext(12, { body: 'Gewicht 12\u200B5 g' })).toBe(false);
  });

  it('does not take the last word of a cut text, nor its cut mark, as a word of the source', () => {
    expect(standsInContext(12, { body: 'Gewicht 12[…]' })).toBe(false);
    expect(standsInContext(1, { body: 'Preis 1 […]' }), 'a cut right after a space may sit in "1 250"').toBe(false);
    expect(standsInContext(1, { body: 'Gewicht 1 2[…]' }), 'a cut inside "1 250" leaves no head').toBe(false);
    expect(standsInContext(1, { body: 'Gewicht 1\u202F2[…]' })).toBe(false);
    expect(standsInContext(1, { body: 'Preis 1 \u200B[…]' }), 'a format character does not hide the cut').toBe(false);
    expect(standsInContext('Gewicht', { body: 'Gewicht 1 2[…]' })).toBe(true);
    expect(standsInContext('1', { body: 'Preis 1\u202F[…]' })).toBe(false);
    expect(standsInContext('Preis', { body: 'Preis 1 […]' }), 'the word before the dropped token stays').toBe(true);
    expect(standsInContext('Mitternachts', { body: 'Farbe Mitternachts[…]' })).toBe(false);
    expect(standsInContext('Farbe', { body: 'Farbe Mitternachts[…]' })).toBe(true);
  });
});

describe('standsInContext — a number cut out of a longer one, as a text or a number', () => {
  it('reads no number out of an apostrophe or space grouping', () => {
    for (const written of ["Gewicht 1'250 g", 'Gewicht 1’250 g', 'Länge 1 000 mm', 'Länge 1\u202F000 mm', 'Länge 1\u00A0000 mm']) {
      const c = { body: written };
      for (const n of [1, 250, 0, 1000, 1250]) expect([written, n, standsInContext(n, c)]).toEqual([written, n, false]);
    }
  });

  it('does not find a text that starts or ends with a digit joined to more digits', () => {
    expect(standsInContext('5 kg', { body: 'Gewicht 2,5 kg' })).toBe(false);
    expect(standsInContext('Gewicht 2', { body: 'Gewicht 2,5 kg' })).toBe(false);
    expect(standsInContext('250 g', { body: "Gewicht 1'250 g" })).toBe(false);
    expect(standsInContext('250 g', { body: 'Gewicht 1 250 g' })).toBe(false);
    expect(standsInContext('2,5 kg', { body: 'Gewicht 2,5 kg' })).toBe(true);
  });

  it('does not find a text that starts with a digit right after a minus or dash', () => {
    expect(standsInContext('5 °C', { body: 'Einsatz bis -5 °C' })).toBe(false);
    expect(standsInContext('5 °C', { body: 'Einsatz bis \u20135 °C' })).toBe(false);
    expect(standsInContext('-5 °C', { body: 'Einsatz bis -5 °C' }), 'a text value starting with a sign is never found').toBe(false);
    expect(standsInContext(-5, { body: 'Einsatz bis -5 °C' }), 'the number still is').toBe(true);
  });

  it('compares a number value of the context as it is, reads a minus or dash, and no number from an exponent', () => {
    expect(standsInContext(0.125, { weight: 0.125 })).toBe(true);
    expect(standsInContext(5, { body: 'Einsatz bis -5 °C' })).toBe(false);
    expect(standsInContext(-5, { body: 'Einsatz bis -5 °C' })).toBe(true);
    expect(standsInContext(-5, { body: 'Einsatz bis \u20135 °C' })).toBe(true);
    expect(standsInContext(7, { body: 'Wert 1.25e-7' })).toBe(false);
    expect(standsInContext(1.25, { body: 'Wert 1.25e-7' })).toBe(false);
  });

  it('reads no number joined to a letter, nor one right after a dash that joins it to something', () => {
    for (const [n, body] of [[1250, 'Art. A1250X'], [3, 'Format MP3'], [4, 'Bild 4K'], [5, 'Mass 5x10'], [10, 'Mass 5x10'],
      [15, 'Breite 10-15 cm'], [12, 'am 2026-12-09'], [9, 'am 2026-12-09'], [5, 'Typ A-5'], [500, 'Packung 500g']] as const) {
      expect(standsInContext(n, { body }), `${String(n)} in ${body}`).toBe(false);
    }
    expect(standsInContext(500, { body: 'Packung 500 g' })).toBe(true);
    expect(standsInContext(-5, { body: 'Einsatz bis -5 °C' })).toBe(true);
    expect(standsInContext(10, { body: 'Breite 10-15 cm' }), 'nor the head of a span').toBe(false);
    expect(standsInContext(2026, { body: 'am 2026-12-09' })).toBe(false);
    expect(standsInContext(1250, { body: 'Code 1250-AB' })).toBe(false);
  });

  it('bounds a number only by what it allows, so any other joiner bounds nothing', () => {
    // Dashes and hyphens of every kind, an underscore, a colon, a plus, a times sign, a fraction,
    // a superscript and a full-width digit.
    for (const j of ['\u2010', '\u2011', '\u2012', '\u2014', '\uFE63', '\uFF0D', '_', ':', '+', '\u00D7', '\u00BC', '\u00B3', '\uFF11']) {
      expect(standsInContext(10, { body: `Mass 10${j}15 cm` }), `10 before ${j}`).toBe(false);
      expect(standsInContext(15, { body: `Mass 10${j}15 cm` }), `15 after ${j}`).toBe(false);
      expect(standsInContext(-15, { body: `Mass 10${j}15 cm` }), `-15 after ${j}`).toBe(false);
    }
    expect(standsInContext(5, { body: 'Einsatz bis \u20115 \u00B0C' }), 'a hyphen is no sign, and no bound').toBe(false);
    expect(standsInContext(1, { body: 'Anschluss 1\u00BC"' }), 'a fraction is part of the size').toBe(false);
    expect(standsInContext(1250, { body: 'SKU:1250' })).toBe(false);
    for (const body of ['Preis 12.', 'Preis (12)', 'Preis 12, sonst', 'Rabatt 12%', 'bei 12\u00B0', '\u201E12\u201C', 'Preis: 12;']) {
      expect(standsInContext(12, { body }), body).toBe(true);
    }
  });

  it('bounds a text value\'s digit edge with the same tokens as a number', () => {
    const probes = ['', ' ', '(', '"', '\u201E', '\u201A', '\u20AC', '$', '.', ',', ';', ':', ')', '%', '\u00B0', '-', '\u2011', '_', '+', '\u00D7', '\u00BC', 'x', 'A', '/', "'", '\n', '1', ' 3'];
    let found = 0;
    for (const b of probes) {
      for (const a of probes) {
        const body = `Mass ${b}12${a} cm`;
        const asNumber = standsInContext(12, { body });
        expect(standsInContext('12', { body }), `text ${JSON.stringify(body)}`).toBe(asNumber);
        if (asNumber) found += 1;
      }
    }
    // Not vacuous: the allowed marks bound, the rest does not.
    expect(found).toBeGreaterThan(50);
    expect(found).toBeLessThan(probes.length * probes.length / 2);
    expect(standsInContext(12, { body: 'Mass (12) cm' })).toBe(true);
    expect(standsInContext(12, { body: 'Mass +12+ cm' })).toBe(false);
  });

  it('puts the source and the value through the same normalisation', () => {
    for (const t of ['Kern\taus  Eschenholz', 'Preis\u00A012 \u20AC', 'Caf\u00E9\u00AD bar\r\nzwei']) {
      expect(sourceTokens(t).text).toBe(normalizedText(t));
    }
    expect(standsInContext('Kern aus Eschenholz', { body: 'Kern\taus  Eschenholz' })).toBe(true);
    expect(standsInContext(1, { body: 'Gewicht 1\u00A0250 g' }), 'a no-break space is whitespace, so 1 joins 250').toBe(false);
  });

  it('reads no number joined to a neighbour number or a lone dash on its line, and every number across a line break', () => {
    for (const [n, body] of [[38, 'Grössen 38 40 42'], [40, 'Grössen 38 40 42'], [1, 'Preis 1 25'], [1, 'Gewicht 1  250 g'], [250, 'Gewicht 1\t\t250 g'],
      [10, 'Breite 10 - 15 cm'], [15, 'Breite 10 \u2013 15 cm'], [10, 'Breite 10 -15 cm']] as const) {
      expect(standsInContext(n, { body }), `${String(n)} in ${JSON.stringify(body)}`).toBe(false);
      expect(standsInContext(String(n), { body }), `"${String(n)}" in ${JSON.stringify(body)}`).toBe(false);
    }
    expect(standsInContext(12, { body: 'Gewicht 12\n2 Jahre Garantie' })).toBe(true);
    expect(standsInContext(2, { body: 'Gewicht 12\n2 Jahre Garantie' })).toBe(true);
    expect(standsInContext('Gewicht 12', { body: 'Gewicht 12\n2 Jahre Garantie' })).toBe(true);
    expect(standsInContext(10, { body: 'Masse 10, 15' }), 'a punctuation mark between them bounds').toBe(true);
  });

  it('bounds a number by a currency sign and German quotes', () => {
    for (const body of ['Preis 12\u20AC', 'Preis \u20AC12', 'Preis $12.', 'Preis CHF 12.-', '\u201A12\u2018']) {
      expect(standsInContext(12, { body }), body).toBe(body !== 'Preis CHF 12.-');
    }
  });

  it('never finds a text value with a mark other than a letter or a digit at an end', () => {
    for (const [value, body] of [['+15', 'Mass 10+15'], [':30', 'um 12:30'], ['20\u00D7', 'Mass 20\u00D730'], ['12:', 'um 12:30'], ['_5', 'Typ A_5'], ['\u201015', 'Mass 10\u201015']] as const) {
      expect(standsInContext(value, { body }), `${value} in ${body}`).toBe(false);
    }
    expect(standsInContext('12', { body: 'um 12:30' }), 'a core is the whole token').toBe(false);
    expect(standsInContext('Holz', { body: 'Holz-Kiste' }), 'a letter edge is still bounded by a non-letter').toBe(true);
  });

  it('never finds a value without a letter or a digit', () => {
    expect(standsInContext('-', { body: 'A - B' })).toBe(false);
    expect(standsInContext('/', { body: 'A / B' })).toBe(false);
  });
});

describe('numberOfToken — what a number token of the source denotes', () => {
  it('reads an integer, and a decimal with one separator and other than three digits after it', () => {
    expect(numberOfToken('42')).toBe(42);
    expect(numberOfToken('2,5')).toBe(2.5);
    expect(numberOfToken('2.50')).toBe(2.5);
    expect(numberOfToken('0.1234')).toBe(0.1234);
  });

  it('reads nothing from a group of exactly three digits after one separator, or from more than one separator', () => {
    expect(numberOfToken('1.000')).toBeNull();
    expect(numberOfToken('1,000')).toBeNull();
    expect(numberOfToken('1.000.000')).toBeNull();
    expect(numberOfToken('1.234,5')).toBeNull();
    expect(numberOfToken("1'250")).toBeNull();
    expect(numberOfToken('abc')).toBeNull();
  });
});

describe('standsInContext — only a text, a number or a list of those is a source', () => {
  it('reads a list of texts or numbers, such as tags', () => {
    expect(standsInContext('Eiche', { tags: ['Eiche', 'Stuhl'] })).toBe(true);
    expect(standsInContext(3, { sizes: [3, 4] })).toBe(true);
  });

  it('reads each element of a list as a source of its own: no value across two elements', () => {
    expect(standsInContext(15, { tags: ['1', '5'] })).toBe(false);
    expect(standsInContext(1.5, { tags: ['1', '5'] })).toBe(false);
    expect(standsInContext('Eiche Stuhl', { tags: ['Eiche', 'Stuhl'] })).toBe(false);
    expect(standsInContext(5, { tags: ['1', '5'] })).toBe(true);
  });

  it('reads no element of a list that is sent as JSON', () => {
    expect(standsInContext('rot', { tags: ['{"colour":"rot"}'] })).toBe(false);
    expect(standsInContext(1.5, { tags: ['[1,5]'] })).toBe(false);
    expect(standsInContext('Eiche', { tags: ['[1,5]', 'Eiche'] })).toBe(true);
  });

  it('reads no record, no list holding one, and no text sent as JSON', () => {
    expect(standsInContext(1.5, { specs: '{"sizes":[1,5]}' })).toBe(false);
    expect(standsInContext(1.5, { specs: '[1,5]' })).toBe(false);
    expect(standsInContext('rot', { specs: { colour: 'rot' } })).toBe(false);
    expect(standsInContext(5, { specs: { weight: 5 } })).toBe(false);
    expect(standsInContext('rot', { options: [{ name: 'rot' }] })).toBe(false);
    expect(standsInContext('rot', { tags: ['rot', ['blau']] })).toBe(false);
    expect(standsInContext(3, { sizes: [3, [4]] })).toBe(false);
    expect(standsInContext('nein', { specs: '{"a":"rot\\nein Stuhl"}' })).toBe(false);
  });
});

describe('standsInContext — a value whose edge is a sign or separator, a fraction, a line break', () => {
  it('does not find a value cut out of a longer number at its sign or separator', () => {
    expect(standsInContext('-15 °C', { body: 'Einsatz 10-15 °C' })).toBe(false);
    expect(standsInContext('\u201315 °C', { body: 'Einsatz 10\u201315 °C' })).toBe(false);
    expect(standsInContext('.5 kg', { body: 'Gewicht 2.5 kg' })).toBe(false);
    expect(standsInContext('Gewicht 2,', { body: 'Gewicht 2,5 kg' })).toBe(false);
    expect(standsInContext('15 °C', { body: 'Einsatz bis 15 °C' })).toBe(true);
  });

  it('reads no number, and no text, out of a fraction', () => {
    expect(standsInContext('2 l', { body: 'Inhalt 1/2 l' })).toBe(false);
    expect(standsInContext(2, { body: 'Inhalt 1/2 l' })).toBe(false);
    expect(standsInContext(1, { body: 'Inhalt 1\u20442 l' })).toBe(false);
  });

  it('does not find a value across a line break', () => {
    expect(standsInContext('rot blau', { body: 'Holz rot\nblau Stuhl' })).toBe(false);
    expect(standsInContext('blau Stuhl', { body: 'Holz rot\nblau Stuhl' })).toBe(true);
  });
});
