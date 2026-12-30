import { describe, it, expect } from 'vitest';
import { CONTEXT_CUT, literalMissReason, standsInContext } from './bulk-literal.js';

describe('standsInContext \u2014 a literal field\'s value against the plain text the judge read', () => {
  const ctx = {
    title: 'Snowboard Pro 158',
    descriptionHtml: 'Kern aus Eschenholz, Farbe: Mitternachtsblau. Gewicht 2,5 kg',
    tags: ['winter', 'Freeride'],
  };

  it('finds a text in the context whitespace aside, in the case it is written', () => {
    expect(standsInContext('Eschenholz', ctx)).toBe(true);
    expect(standsInContext('Kern aus Eschenholz', { body: 'Kern   aus\tEschenholz' })).toBe(true);
    expect(standsInContext('Kern aus Eschenholz', { body: 'Kern\u00A0aus\u2009Eschenholz' })).toBe(true);
    expect(standsInContext('Mitternachtsblau', ctx)).toBe(true);
    expect(standsInContext('Freeride', ctx)).toBe(true);
    expect(standsInContext('Snowboard Pro', ctx)).toBe(true);
  });

  it('does not find a value in another case', () => {
    expect(standsInContext('eschenholz', ctx)).toBe(false);
    expect(standsInContext('Mitternachtsblau', { body: 'MITTERNACHTSBLAU' })).toBe(false);
  });

  it('never finds a value not already in NFC, which would be written as given', () => {
    expect(standsInContext('\u212Aelvin', { unit: 'Kelvin' })).toBe(false);
    expect(standsInContext('Cafe\u0301', { body: 'Caf\u00E9' })).toBe(false);
    expect(standsInContext('Caf\u00E9', { body: 'Cafe\u0301' }), 'the source is normalised as the value is').toBe(true);
  });

  it('does not find a text inside a longer word, or not in the context at all', () => {
    expect(standsInContext('Eschen', ctx)).toBe(false);
    expect(standsInContext('Carbon', ctx)).toBe(false);
    expect(standsInContext('', ctx)).toBe(false);
    expect(standsInContext('Holz', { body: 'Holz-Kiste' }), 'a hyphen bounds a word').toBe(true);
  });

  it('never finds a number, a boolean, an object or a value that is not finite', () => {
    for (const body of ['Gewicht 2,5 kg', '2.5', 'Snowboard Pro 158']) {
      expect(standsInContext(2.5, { body }), body).toBe(false);
      expect(standsInContext(158, { body }), body).toBe(false);
    }
    expect(standsInContext(3, { sizes: [3, 4] })).toBe(false);
    expect(standsInContext(true, { body: 'true' })).toBe(false);
    expect(standsInContext({ a: 1 }, { body: '1' })).toBe(false);
    expect(standsInContext(Number.NaN, { body: 'NaN' })).toBe(false);
  });

  it('never finds a text value with a digit in it, wherever and however it stands', () => {
    for (const [value, body] of [['158', 'Snowboard Pro 158'], ['Snowboard Pro 158', 'Snowboard Pro 158'], ['2,5 kg', 'Gewicht 2,5 kg'],
      ['12.05', 'Lieferung ab 12.05.'], ['15 cm', 'Breite 10- 15 cm'], ['K12', 'Code K12'], ['Gr. 42', 'Gr. 42'],
      ['Version \u0661', 'Version \u0661'], ['Typ \u00B2', 'Typ \u00B2'], ['Teil \u00BC', 'Teil \u00BC'], ['Stufe \u2163', 'Stufe \u2163']] as const) {
      expect(standsInContext(value, { body }), `${value} in ${body}`).toBe(false);
    }
    for (const [value, body] of [['Kiste 12 Stueck', 'eine Kiste 12 Stueck'], ['Gr 42 XL', 'Gr 42 XL'], ['Typ A1B', 'Typ A1B'], ['Teil \u00BD Zoll', 'Teil \u00BD Zoll']] as const) {
      expect(standsInContext(value, { body }), `a digit inside: ${value}`).toBe(false);
    }
    expect(standsInContext('Snowboard Pro', ctx), 'the words beside a number are found').toBe(true);
  });

  it('never finds a value whose first or last character is not a letter or a mark', () => {
    for (const [value, body] of [['-Kiste', 'Holz-Kiste'], ['Holz-', 'Holz-Kiste'], ['(rot)', 'Farbe (rot)'], ['rot.', 'Farbe rot.'], ['"rot"', 'Farbe "rot"']] as const) {
      expect(standsInContext(value, { body }), `${value} in ${body}`).toBe(false);
    }
    expect(standsInContext('Holz-Kiste', { body: 'eine Holz-Kiste' }), 'an inner hyphen is written as it stands').toBe(true);
    expect(standsInContext('rot', { body: 'Farbe (rot).' })).toBe(true);
    expect(standsInContext('\u0939\u093F\u0902\u0926\u0940', { body: 'Sprache \u0939\u093F\u0902\u0926\u0940.' }), 'a value may end in a mark').toBe(true);
  });

  it('bounds a value by whole code points: a letter, digit or mark outside the basic plane binds it', () => {
    for (const [value, body] of [['Holz', 'Kern Holz\u{1D7D3}'], ['Holz', 'Kern Holz\u{1D400}'], ['Holz', 'Kern Holz\u{1D167}'],
      ['Eiche', 'Kern \u{1D7D3}Eiche'], ['Eiche', 'Kern \u{1D400}Eiche'], ['Eiche', 'Kern \u{1D167}Eiche']] as const) {
      expect(standsInContext(value, { body }), JSON.stringify(body)).toBe(false);
    }
    expect(standsInContext('Holz', { body: 'Kern Holz \u{1D400}' })).toBe(true);
    expect(standsInContext('rot', { body: 'a\uDC00rot' }), 'a lone half of a pair is no letter: it bounds').toBe(true);
    expect(standsInContext('rot', { body: 'a\uD835\uDC00rot' }), 'the whole pair is a letter: it binds').toBe(false);
    expect(standsInContext('Eiche', { body: '\u{1F333} Eiche' }), 'a symbol outside the basic plane bounds').toBe(true);
    expect(standsInContext('\u{1D400}Eiche', { body: 'Kern \u{1D400}Eiche' }), 'a letter outside the basic plane is a letter at the value\'s end').toBe(true);
    expect(standsInContext('\u{1D7D3}Eiche', { body: 'Kern \u{1D7D3}Eiche' }), 'a digit outside the basic plane is a digit').toBe(false);
  });
});

describe('standsInContext \u2014 only plain text is a source', () => {
  it('reads no context text with markup or an entity in it, whatever it shows', () => {
    expect(standsInContext('Eschenholz', { descriptionHtml: '<p>Kern aus Eschenholz</p>' })).toBe(false);
    expect(standsInContext('Mitternachts', { descriptionHtml: 'Mitternachts<wbr>blau' })).toBe(false);
    expect(standsInContext('Schwarz', { body: 'Schwarz &amp; Weiss' })).toBe(false);
  });

  it('still reads the plain fields beside a formatted one', () => {
    const c = { descriptionHtml: '<p>Kern aus Eiche</p>', tags: ['Eiche', 'Stuhl'] };
    expect(standsInContext('Eiche', c)).toBe(true);
    expect(standsInContext('Kern', c)).toBe(false);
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
  });

  it('does not take the last word of a cut text, nor its cut mark, as a word of the source', () => {
    expect(standsInContext('Mitternachts', { body: 'Farbe Mitternachts[…]' })).toBe(false);
    expect(standsInContext('Mitternachts', { body: 'Farbe Mitternachts \u200B[…]' }), 'a format character does not hide the cut').toBe(false);
    expect(standsInContext('Mitternachts', { body: 'Farbe Mitternachts […]' }), 'a cut right after a space may still sit in a word').toBe(false);
    expect(standsInContext('Farbe', { body: 'Farbe Mitternachts[…]' })).toBe(true);
    expect(standsInContext('Mitternachts', { body: 'Farbe Mitternachts und mehr' })).toBe(true);
  });
});

describe('standsInContext \u2014 only a text, or a list of texts and numbers, is a source, and only its texts', () => {
  it('reads a list of texts, such as tags', () => {
    expect(standsInContext('Eiche', { tags: ['Eiche', 'Stuhl'] })).toBe(true);
    expect(standsInContext('Eiche', { tags: [3, 'Eiche'] })).toBe(true);
  });

  it('reads each element of a list as a source of its own: no value across two elements', () => {
    expect(standsInContext('Eiche Stuhl', { tags: ['Eiche', 'Stuhl'] })).toBe(false);
  });

  it('reads no element of a list that is sent as JSON', () => {
    expect(standsInContext('rot', { tags: ['{"colour":"rot"}'] })).toBe(false);
    expect(standsInContext('Eiche', { tags: ['[1,5]', 'Eiche'] })).toBe(true);
  });

  it('reads no record, no list holding one, and no text sent as JSON', () => {
    expect(standsInContext('rot', { specs: '{"colour":"rot"}' })).toBe(false);
    expect(standsInContext('rot', { specs: '["rot"]' })).toBe(false);
    expect(standsInContext('rot', { specs: { colour: 'rot' } })).toBe(false);
    expect(standsInContext('rot', { options: [{ name: 'rot' }] })).toBe(false);
    expect(standsInContext('rot', { tags: ['rot', ['blau']] })).toBe(false);
    expect(standsInContext('nein', { specs: '{"a":"rot\\nein Stuhl"}' })).toBe(false);
  });

  it('does not find a value across a line break', () => {
    expect(standsInContext('rot blau', { body: 'Holz rot\nblau Stuhl' })).toBe(false);
    expect(standsInContext('rot blau', { body: 'Holz rot\r\nblau Stuhl' })).toBe(false);
    expect(standsInContext('blau Stuhl', { body: 'Holz rot\nblau Stuhl' })).toBe(true);
  });

  it('never finds a value the normalisation would change: what is compared is what is written', () => {
    for (const br of ['\n', '\u0085', '\u2028', '\u2029', '\r', '\v', '\f', '\r\n', '\t', '\u00A0']) {
      for (const body of ['Holz rot\nblau Stuhl', `Holz rot${br}blau Stuhl`, 'Holz rot blau Stuhl']) {
        expect(standsInContext(`rot${br}blau`, { body }), `${JSON.stringify(br)} in ${JSON.stringify(body)}`).toBe(false);
      }
    }
    expect(standsInContext('rot\u00ADblau', { body: 'Holz rotblau Stuhl' }), 'a format character').toBe(false);
    expect(standsInContext('rot\u200Dblau', { body: 'Holz rot\u200Dblau Stuhl' }), 'a format character, also where the source has it').toBe(false);
    expect(standsInContext('Cafe\u0301', { body: 'Caf\u00E9 Cafe\u0301' }), 'not in NFC').toBe(false);
    expect(standsInContext('rot blau', { body: 'Holz rot blau Stuhl' }), 'the same value in its normal form').toBe(true);
  });

  it('takes every kind of line break for a line break, never for a space', () => {
    for (const br of ['\r', '\v', '\f', '\u0085', '\u2028', '\u2029', ' \r ']) {
      expect(standsInContext('rot blau', { body: `Holz rot${br}blau Stuhl` }), JSON.stringify(br)).toBe(false);
      expect(standsInContext('blau Stuhl', { body: `Holz rot${br}blau Stuhl` }), JSON.stringify(br)).toBe(true);
    }
  });
});

describe('literalMissReason \u2014 why a literal value the check did not find was not found', () => {
  it('names a value that stands only in formatted text as standing in a text the check does not read', () => {
    const ctx = { descriptionHtml: '<p>Farbe: <b>Mitternachtsblau</b></p>', title: 'Snowboard Pro' };
    expect(standsInContext('Mitternachtsblau', ctx)).toBe(false);
    expect(literalMissReason('Mitternachtsblau', ctx)).toBe('source_unread');
    expect(literalMissReason('Eschenholz', { body: 'Kern aus Eschenholz &amp; Carbon' }), 'a text with an entity').toBe('source_unread');
  });

  it('names a value that stands only in a record, a list holding one, or a text sent as JSON the same way', () => {
    expect(literalMissReason('rot', { specs: { colour: 'rot' } })).toBe('source_unread');
    expect(literalMissReason('rot', { options: [{ name: 'rot' }] })).toBe('source_unread');
    expect(literalMissReason('rot', { specs: '{"colour":"rot"}' })).toBe('source_unread');
    expect(literalMissReason('rot', { tags: ['blau', '["rot"]'] })).toBe('source_unread');
  });

  it('names a value found nowhere as not found, also beside texts the check does not read', () => {
    expect(literalMissReason('Carbon', { body: 'Kern aus Eschenholz', specs: { colour: 'rot' } })).toBe('not_found');
    expect(literalMissReason('Carbon', {})).toBe('not_found');
  });

  it('does not take a part of a longer word in an unread text for the value', () => {
    expect(literalMissReason('Eschen', { descriptionHtml: '<p>Eschenholz</p>' })).toBe('not_found');
  });

  it('names a value the check reads in a plain text as not found where it stands there only in another case', () => {
    expect(literalMissReason('eschenholz', { body: 'Eschenholz', descriptionHtml: '<p>Eschenholz</p>' })).toBe('not_found');
  });

  it('never names a value that could not stand as a literal as unread: a number, a value with a format character, an empty text', () => {
    expect(literalMissReason(2.5, { specs: { weight: 2.5 } })).toBe('not_found');
    expect(literalMissReason('Eschen\u200Bholz', { descriptionHtml: '<p>Eschen\u200Bholz</p>' })).toBe('not_found');
    expect(literalMissReason('', { descriptionHtml: '<p></p>' })).toBe('not_found');
  });

  it('reads the text of formatted text and an alt or title, never a tag, another attribute, a comment, a script or a style', () => {
    expect(literalMissReason('strong', { descriptionHtml: '<strong>Eschenholz</strong>' })).toBe('not_found');
    expect(literalMissReason('blue', { descriptionHtml: '<p style="color: blue" data-note="blue">Eiche</p>' })).toBe('not_found');
    expect(literalMissReason('Esche', { descriptionHtml: '<p>Tisch <img src="t.jpg" alt="Esche"></p>' }), 'alt').toBe('source_unread');
    expect(literalMissReason('Nussbaum', { descriptionHtml: '<p><span title="Nussbaum">Holz</span></p>' }), 'title').toBe('source_unread');
    expect(literalMissReason('blue', { descriptionHtml: '<style>p { color: blue }</style><p>Eiche</p>' }), 'style').toBe('not_found');
    expect(literalMissReason('Esche', { descriptionHtml: '<script>var holz = "Esche";</script><p>Eiche</p>' }), 'script').toBe('not_found');
    expect(literalMissReason('Esche', { descriptionHtml: '<style>p {}</style><p>Esche</p>' }), 'text after a style').toBe('source_unread');
    expect(literalMissReason('Carbon', { descriptionHtml: '<p>Eiche<!-- Carbon --></p>' })).toBe('not_found');
    expect(literalMissReason('Eichenholz', { body: 'Kern aus Eichenholz &amp; Carbon' })).toBe('source_unread');
  });

  it('reads the texts of a record or a text sent as JSON, never a key, and a line break in them as one', () => {
    expect(literalMissReason('Farbe', { specs: { Farbe: 'rot' } })).toBe('not_found');
    expect(literalMissReason('Farbe', { specs: '{"Farbe":"rot"}' })).toBe('not_found');
    expect(literalMissReason('Esche', { specs: { pflege: 'Kern:\nEsche' } })).toBe('source_unread');
    expect(literalMissReason('Esche', { specs: '{"pflege":"Kern:\\tEsche"}' })).toBe('source_unread');
    expect(literalMissReason('Esche', { options: [{ values: [{ name: '<b>Esche</b>' }] }] }), 'markup in a record').toBe('source_unread');
  });

  it('reads a record sent cut to its limit by its texts, never a key, a line break as one', () => {
    // As the judge is sent a product with many variants: its JSON text, cut, the cut marked.
    const record = {
      pflege: 'Kern:\nEsche',
      options: [{ name: 'Farbe', values: ['Rot', 'Grün'] }],
      variants: Array.from({ length: 60 }, (_, i) => ({ id: `gid://shopify/ProductVariant/${i}`, Farbe: i % 2 ? 'Rot' : 'Grün', sku: `T-${i}`, title: `Tisch ${i}` })),
    };
    const sent = `${JSON.stringify(record).slice(0, 3990)}${CONTEXT_CUT}`;
    expect(() => JSON.parse(sent)).toThrow();
    expect(literalMissReason('Esche', { product: sent }), 'a value after a line break').toBe('source_unread');
    expect(literalMissReason('Farbe', { product: sent.replace('"name":"Farbe"', '"name":"Holz"') }), 'only a key').toBe('not_found');
    expect(literalMissReason('Grün', { product: sent }), 'a value').toBe('source_unread');
  });

  it('drops the cut word of the string a cut record ends in', () => {
    expect(literalMissReason('Esch', { product: `{"pflege":"Kern aus Esch${CONTEXT_CUT}` })).toBe('not_found');
    expect(literalMissReason('Kern', { product: `{"pflege":"Kern aus Esch${CONTEXT_CUT}` })).toBe('source_unread');
  });

  it('takes no key for a value where a cut record ends in or right after it', () => {
    expect(literalMissReason('Farbe', { product: `{"pflege":"Kern","Farbe"${CONTEXT_CUT}` }), 'cut right after a key').toBe('not_found');
    expect(literalMissReason('Farbe', { product: `{"pflege":"Kern","Farbe" ${CONTEXT_CUT}` }), 'and a space').toBe('not_found');
    expect(literalMissReason('Farbe', { product: `{"pflege":"Kern","Farbe und${CONTEXT_CUT}` }), 'cut in a key').toBe('not_found');
    expect(literalMissReason('Farbe', { product: `{"Farbe"${CONTEXT_CUT}` }), 'the first key').toBe('not_found');
    expect(literalMissReason('Farbe', { product: `{"o":[{"a":"b"},"Farbe"${CONTEXT_CUT}` }), 'after a record closed in a list').toBe('source_unread');
    expect(literalMissReason('Farbe', { product: `{"o":[{"a":"b"}],"Farbe"${CONTEXT_CUT}` }), 'after a list closed in a record').toBe('not_found');
    expect(literalMissReason('Esche', { product: `{"pflege":"Esche"${CONTEXT_CUT}` }), 'a value after a colon').toBe('source_unread');
    expect(literalMissReason('Esche', { product: `{"pflege": "Esche"${CONTEXT_CUT}` }), 'a value after a colon and a space').toBe('source_unread');
    expect(literalMissReason('Esche', { product: `{"holz":["Eiche","Esche"${CONTEXT_CUT}` }), 'a value in a list').toBe('source_unread');
    expect(literalMissReason('Esche', { product: `{"holz":["Eiche","Esche und${CONTEXT_CUT}` }), 'a cut value in a list').toBe('source_unread');
  });

  it('gives no reason from a text sent as JSON that does not parse, other than its words', () => {
    expect(literalMissReason('Esche', { specs: '{"a": Esche' })).toBe('source_unread');
    expect(literalMissReason('Carbon', { specs: '{"a": Esche' })).toBe('not_found');
  });

  it('reads a plain list of texts as the check does, so a value there is no unread source', () => {
    expect(literalMissReason('Eiche Stuhl', { tags: ['Eiche', 'Stuhl'] })).toBe('not_found');
  });
});
