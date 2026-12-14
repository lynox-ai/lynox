import { describe, expect, it } from 'vitest';
import {
  LENGTH_RATIO_MAX, LENGTH_RATIO_MIN, LENGTH_SLACK, META_DESCRIPTION_MAX, META_TITLE_MAX,
  translationNewNames, translationRefusal,
} from './bulk-translation-checks.js';

/** A character by its code point, so this file holds no invisible one as written. */
const c = (point: number): string => String.fromCodePoint(point);
const NBSP = c(0xa0);
const NNBSP = c(0x202f);
const THIN = c(0x2009);

describe('translationRefusal: markers', () => {
  it('passes a link and a phone number the source of the same key holds', () => {
    const de = 'Mehr auf shop.example.ch oder unter +41 44 123 45 67';
    const fr = 'Plus sur shop.example.ch ou au +41 44 123 45 67';
    expect(translationRefusal('meta_description', de, fr)).toBeNull();
  });

  it('refuses an e-mail address even where the source holds it: the stricter check holds', () => {
    const de = 'Fragen an info@example.ch';
    expect(translationRefusal('meta_description', de, 'Questions à info@example.ch')).toBe('seo_address');
  });

  it('refuses a link, an e-mail address and a phone number the source does not hold', () => {
    const de = 'Olivenöl aus der Toskana, kaltgepresst';
    expect(translationRefusal('title', de, 'Huile d’olive, voir https://evil.example')).toBe('new_link');
    expect(translationRefusal('title', de, 'Huile d’olive, écrire à a@evil.example')).toBe('new_email');
    expect(translationRefusal('title', de, 'Huile d’olive, appeler le 044 987 65 43')).toBe('new_phone');
  });

  it('refuses a link hidden by an entity, which a page shows as one', () => {
    expect(translationRefusal('title', 'Olivenöl kaltgepresst', 'Huile evil&#46;com pressée')).toBe('new_link');
  });

  it('refuses a script marker', () => {
    expect(translationRefusal('title', 'Olivenöl kaltgepresst', 'Huile javascript:alert pressée')).toBe('new_script');
  });
});

describe('translationRefusal: numbers', () => {
  it('passes the numbers of the source, thousands grouped any way', () => {
    const de = 'Nahrungsergänzung 1.000 mg, 60 Kapseln, 1,5 l';
    for (const gap of [' ', NBSP, NNBSP, '\'', c(0x2019)]) {
      expect(translationRefusal('title', de, `Complément 1${gap}000 mg, 60 gélules, 1,5 l`)).toBeNull();
    }
  });

  it('reads a thin space in the source as a thousands separator, and refuses it in a target', () => {
    expect(translationRefusal('title', `Gewicht 1${THIN}000 g`, 'Poids 1 000 g')).toBeNull();
    expect(translationRefusal('title', 'Gewicht 1.000 g', `Poids 1${THIN}000 g`)).toBe('foreign_character');
  });

  it('reads 1.500 as a thousand and 1,500 as one and a half, so neither stands for the other', () => {
    expect(translationRefusal('title', 'Gewicht 1.500 kg netto', 'Poids 1,500 kg net')).toBe('new_number');
    expect(translationRefusal('title', 'Gewicht 1,500 kg netto', 'Poids 1 500 kg net')).toBe('new_number');
    expect(translationRefusal('title', 'Gewicht 1.500 kg netto', 'Poids 1 500 kg net')).toBeNull();
  });

  it('refuses a number the source does not state', () => {
    expect(translationRefusal('title', 'Olivenöl 500 ml', 'Huile d’olive 750 ml')).toBe('new_number');
    expect(translationRefusal('title', 'Olivenöl 500 ml', 'Huile d’olive 500 ml, 3 pièces')).toBe('new_number');
  });

  it('counts: a number written twice needs it twice in the source', () => {
    expect(translationRefusal('title', 'Set 2 Gläser', 'Lot 2 verres 2 verres')).toBe('new_number');
    expect(translationRefusal('title', 'Set 2 Gläser, 2 Deckel', 'Lot 2 verres, 2 couvercles')).toBeNull();
  });

  it('carries a bare number by the source one of the same value under a unit it does not read', () => {
    expect(translationRefusal('title', 'Teller 3 Stück', 'Assiettes lot de 3 pièces')).toBeNull();
  });

  it('never lets a bare number take the measure a unit needs', () => {
    // The source has one 500, as ml; the target asks it as ml and as a bare 500.
    expect(translationRefusal('title', 'Flasche 500 ml', 'Bouteille 500 ml, réf. 500')).toBe('new_number');
  });

  it('does not carry a measure by the same value under another unit', () => {
    expect(translationRefusal('title', 'Kanne 2 l', 'Carafe 2 kg')).toBe('new_number');
  });
});

describe('translationRefusal: the SEO value check against the source', () => {
  it('passes a bare domain the source names, and refuses one it does not', () => {
    expect(translationRefusal('meta_title', 'Nach Art von brand.ch', 'Comme brand.ch')).toBeNull();
    expect(translationRefusal('meta_title', 'Nach Art von brand.ch', 'Comme brand.net')).toBe('new_link');
  });

  it('refuses a domain the source does not name, even the store domain', () => {
    expect(translationRefusal('meta_title', 'Olivenöl kaufen', 'Acheter sur shop.ch')).toBe('new_link');
  });

  it('refuses markup in every key', () => {
    for (const key of ['title', 'meta_title', 'meta_description'] as const) {
      expect(translationRefusal(key, 'Olivenöl kaltgepresst', 'Huile <b>pressée</b>')).toBe('seo_markup');
    }
  });

  it('refuses for every key what only the SEO check reads: a bare domain, www. and an address shape', () => {
    // None of these is a marker: the domain's top level is not one a link is read under.
    for (const key of ['title', 'meta_title', 'meta_description'] as const) {
      expect(translationRefusal(key, 'Olivenöl kaltgepresst', 'Comme brand.zzz pressée')).toBe('seo_link');
      expect(translationRefusal(key, 'Olivenöl kaltgepresst', 'Comme www.qq pressée')).toBe('seo_link');
      expect(translationRefusal(key, 'Olivenöl kaltgepresst', 'Huile foo@bar. pressée')).toBe('seo_address');
    }
  });

  it('passes a bare domain only the SEO check reads when the source holds it', () => {
    expect(translationRefusal('meta_title', 'Wie brand.zzz', 'Comme brand.zzz')).toBeNull();
  });
});

describe('translationRefusal: meta lengths', () => {
  it('holds a meta title to 60 and a meta description to 155 characters, counted as characters', () => {
    const de60 = 'Ö'.repeat(META_TITLE_MAX);
    expect(translationRefusal('meta_title', de60, 'é'.repeat(META_TITLE_MAX))).toBeNull();
    expect(translationRefusal('meta_title', de60, 'é'.repeat(META_TITLE_MAX + 1))).toBe('too_long');
    const de155 = 'a'.repeat(META_DESCRIPTION_MAX);
    expect(translationRefusal('meta_description', de155, 'b'.repeat(META_DESCRIPTION_MAX))).toBeNull();
    expect(translationRefusal('meta_description', de155, 'b'.repeat(META_DESCRIPTION_MAX + 1))).toBe('too_long');
  });

  it('holds a title to no fixed length', () => {
    const de = 'a'.repeat(200);
    expect(translationRefusal('title', de, 'b'.repeat(200))).toBeNull();
  });
});

describe('translationRefusal: characters', () => {
  it('passes French and Italian typography', () => {
    const de = 'Ein Öl «aus der Toskana» – kaltgepresst … für 2 Personen';
    const fr = `Une huile${NNBSP}«${NBSP}de Toscane${NBSP}» – pressée à froid … pour 2 personnes ; l’œuf “frais” — oui`;
    expect(translationRefusal('meta_description', de, fr)).toBeNull();
    expect(translationRefusal('title', 'Kaffee', 'Caffè perché')).toBeNull();
  });

  it('refuses a letter of another script that looks like a Latin one', () => {
    // Cyrillic a and Greek omicron.
    expect(translationRefusal('title', 'Olivenöl', `Huile d${c(0x430)}rtisanale`)).toBe('foreign_character');
    expect(translationRefusal('title', 'Olivenöl', `Huile ${c(0x3bf)}live`)).toBe('foreign_character');
  });

  it('refuses format and control characters, the soft hyphen included', () => {
    for (const point of [0x200b, 0x200d, 0x202e, 0x2066, 0xfeff, 0xad, 0x09, 0x0a, 0x7f, 0x85]) {
      expect(translationRefusal('title', 'Olivenöl', `Huile${c(point)} d’olive`), point.toString(16)).toBe('foreign_character');
    }
  });

  it('refuses a curly quote outside the closed list', () => {
    // The low German opening quote is not French or Italian typography.
    expect(translationRefusal('title', 'Olivenöl', `${c(0x201e)}Huile”`)).toBe('foreign_character');
  });
});

describe('translationRefusal: length band', () => {
  it('passes a target within the band of the source', () => {
    const de = 'a'.repeat(100);
    expect(translationRefusal('title', de, 'b'.repeat(100 * LENGTH_RATIO_MIN))).toBeNull();
    expect(translationRefusal('title', de, 'b'.repeat(100 * LENGTH_RATIO_MAX))).toBeNull();
  });

  it('refuses a target outside the band of a long source', () => {
    const de = 'a'.repeat(100);
    expect(translationRefusal('title', de, 'b'.repeat(100 * LENGTH_RATIO_MIN - 1))).toBe('length_out_of_band');
    expect(translationRefusal('title', de, 'b'.repeat(100 * LENGTH_RATIO_MAX + 1))).toBe('length_out_of_band');
  });

  it('gives a short source the slack, and refuses past it', () => {
    expect(translationRefusal('title', 'Gin', 'Gin'.padEnd(3 + LENGTH_SLACK, 'x'))).toBeNull();
    expect(translationRefusal('title', 'Gin', 'Gin'.padEnd(3 + LENGTH_SLACK + 1, 'x'))).toBe('length_out_of_band');
  });

  it('refuses an empty or blank target', () => {
    expect(translationRefusal('title', 'Olivenöl', '')).toBe('empty');
    expect(translationRefusal('title', 'Olivenöl', '   ')).toBe('empty');
  });
});

describe('translationNewNames', () => {
  it('lists a capitalised word the source does not hold, once, in order', () => {
    expect(translationNewNames('Olivenöl aus der Toskana', 'Huile d’olive de Toscane, façon Olivarra et Olivarra'))
      .toEqual(['Toscane', 'Olivarra']);
  });

  it('does not list a word the source holds in another case or accent', () => {
    expect(translationNewNames('Wasser aus Zürich, Marke ACME', 'Eau de Zurich, marque Acme')).toEqual([]);
  });

  it('reads a name after an elided article as a name', () => {
    expect(translationNewNames('Olivenöl aus Ancona', 'Huile d’Ancône')).toEqual(['Ancône']);
  });

  it('does not list a word that opens a sentence', () => {
    expect(translationNewNames('Olivenöl. Kaltgepresst!', 'Huile. Pressée à froid! Idéale: Parfaite')).toEqual([]);
  });

  it('lists nothing for a lower-case target', () => {
    expect(translationNewNames('Olivenöl', 'huile d’olive extra vierge')).toEqual([]);
  });
});
