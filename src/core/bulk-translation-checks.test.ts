import { describe, expect, it } from 'vitest';
import {
  LENGTH_RATIO_MAX, LENGTH_RATIO_MIN, LENGTH_SLACK, META_DESCRIPTION_MAX, META_TITLE_MAX,
  CASED_UNITS, NUMBER_STOPWORDS, UNIT_WORDS, translatedBodyRefusal, translationNewNames, translationRefusal, type TranslationKey, type TranslationRefusal,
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

  it('refuses an e-mail address in every key even where the source holds it: the stricter check holds', () => {
    for (const key of ['title', 'meta_title', 'meta_description'] as const) {
      expect(translationRefusal(key, 'Fragen an info@example.ch', 'Questions à info@example.ch')).toBe('seo_address');
    }
  });

  it('refuses a phone number the source writes another way: its digits differ', () => {
    expect(translationRefusal('title', 'Bestellung +41 44 123 45 67', 'Commande 044 123 45 67')).toBe('new_number');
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

  it('reads 1.500 as fifteen hundred and 1,500 as one and a half, so neither stands for the other', () => {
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

  it('carries a number without a unit only by one without, never by a measure', () => {
    expect(translationRefusal('title', 'Set 2 Gläser', 'Lot de 2 verres')).toBeNull();
    expect(translationRefusal('title', 'Vitamin C 500 mg', 'Vitamine C 500 µg')).toBe('new_number');
    expect(translationRefusal('title', 'Ofen bis 200 °C', 'Four jusqu’à 200 °F')).toBe('new_number');
  });

  it('reads 1,5 and 1,50 as one value, and 1,0 as 1, but 15 and 150 as two', () => {
    expect(translationRefusal('title', 'Flasche 1,50 l', 'Bouteille 1,5 l')).toBeNull();
    expect(translationRefusal('title', 'Flasche 1,5 l', 'Bouteille 1,50 l')).toBeNull();
    expect(translationRefusal('title', 'Kanne 1,0 l', 'Carafe 1 l')).toBeNull();
    expect(translationRefusal('title', 'Preis 15', 'Prix 150')).toBe('new_number');
    expect(translationRefusal('title', 'Preis 150', 'Prix 15')).toBe('new_number');
  });

  it('reads a measure glued to a word with its unit', () => {
    expect(translationRefusal('title', 'Olivenöl 2x500 ml', 'Huile d’olive 2x500 l')).toBe('new_number');
    expect(translationRefusal('title', 'Olivenöl 2x500 ml', 'Huile 2x500 g')).toBe('new_number');
    expect(translationRefusal('title', 'Olivenöl 2x500 ml', 'Huile 2x500 ml')).toBeNull();
  });

  it('reads a dot-grouped number with a decimal comma as a whole', () => {
    expect(translationRefusal('title', 'Kaffeemaschine 2.000,95 CHF', 'Machine à café 2,95 CHF')).toBe('new_number');
    expect(translationRefusal('title', 'Gewicht 1.000,5 kg', 'Poids 1,5 kg')).toBe('new_number');
    expect(translationRefusal('title', 'Flasche 1,5 l', 'Bouteille 1.000,5 l')).toBe('new_number');
    expect(translationRefusal('title', 'Flasche 1,5 l', 'Bouteille 1.000.5 l')).toBe('new_number');
    expect(translationRefusal('title', 'Preis 1.290,00 CHF', 'Prix 1 290,00 CHF')).toBe('price');
    expect(translationRefusal('title', 'Preis 1.290,00 CHF', 'Prezzo 1.290,00 CHF')).toBe('price');
  });

  it('lets a bare number stand for a count, never for a measure', () => {
    expect(translationRefusal('title', 'Teller 6 Stück', 'Lot de 6 assiettes')).toBeNull();
    expect(translationRefusal('title', 'Teller 6 Stück', 'Lot de 7 assiettes')).toBe('new_number');
    expect(translationRefusal('title', 'Flasche 6 l', 'Lot de 6 bouteilles')).toBe('new_number');
  });

  it('reads digits glued to a letter as a number', () => {
    expect(translationRefusal('title', 'Olivenöl', 'Huile CHF19.90')).toBe('new_number');
    expect(translationRefusal('title', 'Olivenöl 500 ml', 'Huile 2x500 ml')).toBe('new_number');
    expect(translationRefusal('title', 'Olivenöl 2x500 ml', 'Huile 2x500 ml')).toBeNull();
  });

  it('reads digits glued to a dot as a number', () => {
    expect(translationRefusal('title', 'Olivenöl', 'Huile réf.4711')).toBe('new_number');
    expect(translationRefusal('title', 'Olivenöl Art.4711', 'Huile réf.4711')).toBeNull();
  });

  it('reads a superscript as its digit, counted', () => {
    // Glued to a letter, a superscript is part of the word the number stands in, kept as written.
    expect(translationRefusal('title', 'Würfel x³ oder Fläche x²', 'Cube x² ou surface x²')).toBe('new_number');
    expect(translationRefusal('title', 'Würfel x³ oder Fläche x²', 'Cube x³ ou surface x²')).toBeNull();
  });

  it('reads a vulgar fraction as its digits, counted', () => {
    expect(translationRefusal('title', 'Rezept ½ Tasse und ¼ Tasse', 'Recette ½ tasse et ½ tasse')).toBe('new_number');
    expect(translationRefusal('title', 'Rezept ½ Tasse und ¼ Tasse', 'Recette ½ tasse et ¼ tasse')).toBeNull();
  });

  it('reads a gap before three digits as grouping, so 3 750 ml stands for 3750 ml', () => {
    // The strict reading would refuse an ordinary French thousand; this one is shown in the review.
    expect(translationRefusal('title', 'Fass 3750 ml', 'Fût 3 750 ml')).toBeNull();
  });

  it('never lets a bare number take the measure a unit needs', () => {
    // The source has one 500, as ml; the target asks it as ml and as a bare 500.
    expect(translationRefusal('title', 'Flasche 500 ml', 'Bouteille 500 ml, réf. 500')).toBe('new_number');
  });

  it('does not carry a measure by the same value under another unit', () => {
    expect(translationRefusal('title', 'Kanne 2 l', 'Carafe 2 kg')).toBe('new_number');
  });
});

describe('translationRefusal: unit words', () => {
  // Each word, written out, with how the source writes its unit: a word dropped from the list is
  // read as a unit of its own or as none, and no longer matches the source's.
  const UNITS: ReadonlyArray<readonly [string, string]> = [
    ['l', 'l'], ['lt', 'l'], ['liter', 'l'], ['litern', 'l'], ['litre', 'l'], ['litres', 'l'], ['litro', 'l'], ['litri', 'l'],
    ['ml', 'ml'], ['milliliter', 'ml'], ['millilitern', 'ml'], ['millilitre', 'ml'], ['millilitres', 'ml'], ['millilitro', 'ml'], ['millilitri', 'ml'],
    ['cl', 'cl'], ['zentiliter', 'cl'], ['zentilitern', 'cl'], ['centilitre', 'cl'], ['centilitres', 'cl'], ['centilitro', 'cl'], ['centilitri', 'cl'],
    ['dl', 'dl'], ['deziliter', 'dl'], ['dezilitern', 'dl'], ['décilitre', 'dl'], ['décilitres', 'dl'], ['decilitro', 'dl'], ['decilitri', 'dl'],
    ['g', 'g'], ['gr', 'g'], ['gramm', 'g'], ['grammen', 'g'], ['gramme', 'g'], ['grammes', 'g'], ['grammo', 'g'], ['grammi', 'g'],
    ['kg', 'kg'], ['kilo', 'kg'], ['kilos', 'kg'], ['kilogramm', 'kg'], ['kilogrammen', 'kg'], ['kilogramme', 'kg'], ['kilogrammes', 'kg'], ['chilogrammo', 'kg'], ['chilogrammi', 'kg'],
    ['mg', 'mg'], ['milligramm', 'mg'], ['milligrammen', 'mg'], ['milligramme', 'mg'], ['milligrammes', 'mg'], ['milligrammo', 'mg'], ['milligrammi', 'mg'],
    ['µg', 'µg'], ['mcg', 'µg'], ['mikrogramm', 'µg'], ['mikrogramme', 'µg'], ['mikrogrammen', 'µg'], ['microgramme', 'µg'], ['microgrammes', 'µg'], ['microgrammo', 'µg'], ['microgrammi', 'µg'],
    ['m', 'm'], ['meter', 'm'], ['metern', 'm'], ['mètre', 'm'], ['mètres', 'm'], ['metro', 'm'], ['metri', 'm'],
    ['cm', 'cm'], ['zentimeter', 'cm'], ['zentimetern', 'cm'], ['centimètre', 'cm'], ['centimètres', 'cm'], ['centimetro', 'cm'], ['centimetri', 'cm'],
    ['mm', 'mm'], ['millimeter', 'mm'], ['millimetern', 'mm'], ['millimètre', 'mm'], ['millimètres', 'mm'], ['millimetro', 'mm'], ['millimetri', 'mm'],
    ['km', 'km'], ['kilometer', 'km'], ['kilometern', 'km'], ['kilomètre', 'km'], ['kilomètres', 'km'], ['chilometro', 'km'], ['chilometri', 'km'],
    ['m2', 'm²'], ['qm', 'm²'], ['mq', 'm²'], ['m3', 'm³'], ['cm2', 'cm²'], ['cm3', 'cm³'], ['mm2', 'mm²'], ['mm3', 'mm³'], ['km2', 'km²'],
    ['stk', 'Stück'], ['stück', 'Stück'], ['stücke', 'Stück'], ['stücken', 'Stück'], ['pcs', 'Stück'], ['pce', 'Stück'], ['pièce', 'Stück'], ['pièces', 'Stück'], ['pezzo', 'Stück'], ['pezzi', 'Stück'], ['pz', 'Stück'],
    ['zoll', 'Zoll'], ['pouce', 'Zoll'], ['pouces', 'Zoll'], ['pollice', 'Zoll'], ['pollici', 'Zoll'], ['"', 'Zoll'],
    ['oz', 'oz'], ['unze', 'oz'], ['unzen', 'oz'], ['once', 'oz'], ['onces', 'oz'], ['oncia', 'oz'],
    ['ie', 'IE'], ['ui', 'IE'], ['iu', 'IE'],
    ['°c', '°C'], ['%', '%'], ['mah', 'mAh'], ['kwh', 'kWh'], ['kw', 'kW'],
    ['w', 'W'], ['watt', 'W'], ['watts', 'W'], ['v', 'V'], ['volt', 'V'], ['volts', 'V'],
    ['amp', 'A'], ['amps', 'A'], ['ampere', 'A'], ['amperes', 'A'], ['ampère', 'A'], ['ampères', 'A'],
    ['kcal', 'kcal'], ['kalorie', 'kcal'], ['kalorien', 'kcal'], ['calorie', 'kcal'], ['caloria', 'kcal'], ['calories', 'kcal'],
    ['j', 'J'], ['joule', 'J'], ['joules', 'J'], ['kj', 'kJ'], ['kilojoule', 'kJ'], ['kilojoules', 'kJ'],
    ['lm', 'lm'], ['lumen', 'lm'], ['lumens', 'lm'], ['mmol', 'mmol'],
    ['°', '°'], ['grad', '°'], ['degré', '°'], ['degrés', '°'], ['grado', '°'], ['gradi', '°'],
    ['t', 't'], ['tonne', 't'], ['tonnen', 't'], ['tonnes', 't'], ['tonnellata', 't'], ['tonnellate', 't'],
    ['in', 'Zoll'], ['inch', 'Zoll'], ['inches', 'Zoll'],
    ['unité', 'IE'], ['unités', 'IE'], ['unità', 'IE'],
    ['µl', 'µl'], ['mikroliter', 'µl'], ['mikrolitern', 'µl'], ['microlitre', 'µl'], ['microlitres', 'µl'], ['microlitro', 'µl'], ['microlitri', 'µl'],
    ['prozent', '%'], ['prozente', '%'], ['prozenten', '%'], ['percent', '%'], ['percento', '%'], ['pourcent', '%'],
    ['chilo', 'kg'], ['chili', 'kg'], ['hg', 'hg'], ['etto', 'hg'], ['etti', 'hg'],
    ['lb', 'lb'], ['lbs', 'lb'], ['livre', 'lb'], ['livres', 'lb'], ['libbra', 'lb'], ['libbre', 'lb'],
    ['tausend', 'Tausend'], ['mille', 'Tausend'], ['mila', 'Tausend'],
    ['million', 'Millionen'], ['millions', 'Millionen'], ['millionen', 'Millionen'], ['milione', 'Millionen'], ['milioni', 'Millionen'],
    ['milliard', 'Milliarden'], ['milliards', 'Milliarden'], ['milliarde', 'Milliarden'], ['milliarden', 'Milliarden'], ['miliardo', 'Milliarden'], ['miliardi', 'Milliarden'],
    ['chf', 'CHF'], ['fr', 'CHF'], ['sfr', 'CHF'], ['eur', '€'], ['euro', '€'], ['euros', '€'], ['€', '€'], ['usd', '$'], ['$', '$'], ['gbp', '£'], ['£', '£'],
  ];

  // A text with a currency is left out after every other check: `price` says the number passed.
  const CURRENCY: ReadonlySet<string> = new Set(['CHF', '€', '$', '£']);
  const CURRENCY_FORMS: ReadonlySet<string> = new Set(['chf', '€', '$', '£']);

  it.each(UNITS)('reads "5 %s" as 5 %s', (word, unit) => {
    expect(translationRefusal('title', `Inhalt 5 ${unit}`, `Contenu 5 ${word}`)).toBe(CURRENCY.has(unit) ? 'price' : null);
  });

  it('holds exactly the words written out above, the micro sign read as the Greek mu NFKC makes it', () => {
    const listed = UNITS.map(([w]) => (w === 'µg' ? 'μg' : w === 'µl' ? 'μl' : w));
    expect(Object.keys(UNIT_WORDS).sort()).toEqual([...listed].sort());
  });

  // Each unit word by language, in the forms it takes after a number: German singular, plural and
  // dative plural, the others singular and plural. A German dative ends in `n` unless its plural is
  // foreign (`Kilos`, `Joules`, `Lumens`) or the measure has one form only (`5 Volt`, `60 Grad`).
  const DE: ReadonlyArray<readonly [string, string, string]> = [
    ...['Liter', 'Milliliter', 'Zentiliter', 'Deziliter', 'Mikroliter', 'Meter', 'Zentimeter', 'Millimeter', 'Kilometer']
      .map((w): [string, string, string] => [w, w, `${w}n`]),
    ...['Gramm', 'Kilogramm', 'Milligramm', 'Mikrogramm', 'Stück', 'Prozent'].map((w): [string, string, string] => [w, `${w}e`, `${w}en`]),
    ...['Unze', 'Tonne', 'Kalorie', 'Milliarde'].map((w): [string, string, string] => [w, `${w}n`, `${w}n`]),
    ['Million', 'Millionen', 'Millionen'],
    ['Kilo', 'Kilos', 'Kilos'], ['Joule', 'Joules', 'Joules'], ['Kilojoule', 'Kilojoules', 'Kilojoules'], ['Lumen', 'Lumens', 'Lumens'],
    ...['Grad', 'Zoll', 'Watt', 'Volt', 'Ampere', 'Tausend', 'Euro'].map((w): [string, string, string] => [w, w, w]),
  ];
  const OTHER: ReadonlyArray<readonly [string, string]> = [
    // French
    ...['litre', 'millilitre', 'centilitre', 'décilitre', 'microlitre', 'mètre', 'centimètre', 'millimètre', 'kilomètre',
      'gramme', 'kilogramme', 'milligramme', 'microgramme', 'kilo', 'pièce', 'pouce', 'once', 'watt', 'volt', 'ampère', 'calorie',
      'joule', 'kilojoule', 'lumen', 'degré', 'tonne', 'unité', 'livre', 'million', 'milliard', 'euro'].map((w): [string, string] => [w, `${w}s`]),
    ['pourcent', 'pourcent'],
    // Italian
    ...['litro', 'millilitro', 'centilitro', 'decilitro', 'microlitro', 'metro', 'centimetro', 'millimetro', 'chilometro',
      'grammo', 'chilogrammo', 'milligrammo', 'microgrammo', 'chilo', 'etto', 'pezzo', 'grado', 'miliardo']
      .map((w): [string, string] => [w, `${w.slice(0, -1)}i`]),
    ['pollice', 'pollici'], ['milione', 'milioni'], ['oncia', 'once'], ['caloria', 'calorie'],
    ['tonnellata', 'tonnellate'], ['libbra', 'libbre'], ['mille', 'mila'], ['unità', 'unità'], ['percento', 'percento'],
    // English
    ['inch', 'inches'], ['ampere', 'amperes'], ['percent', 'percent'],
  ];

  it('holds each unit word in every form of its language, all read as one unit', () => {
    for (const forms of [...DE, ...OTHER]) {
      const units = forms.map((w) => UNIT_WORDS[w.toLowerCase()]);
      expect(units[0], forms[0]).toBeDefined();
      expect(new Set(units).size, forms.join(' ')).toBe(1);
    }
  });

  it('holds no written-out unit word that is missing from the forms above', () => {
    const known = new Set([...DE, ...OTHER].flat().map((w) => w.toLowerCase()));
    const written = Object.keys(UNIT_WORDS).filter((w) => /^\p{L}{4,}$/u.test(w));
    // Symbols and abbreviations of four letters have no forms.
    expect(written.filter((w) => !known.has(w) && w !== 'kcal' && w !== 'mmol' && w !== 'amps')).toEqual([]);
  });

  it.each([...DE])('matches "%s", "%s" and "%s" with the symbol, never with another value', (one, many, dative) => {
    const unit = UNIT_WORDS[one.toLowerCase()]!;
    // The micro sign as a page writes it, not the Greek mu the table holds.
    const symbol = Object.keys(UNIT_WORDS).find((w) => UNIT_WORDS[w] === unit && ![one, many, dative].some((f) => f.toLowerCase() === w))!.replace('μ', 'µ');
    const price = CURRENCY_FORMS.has(unit);
    for (const w of [one, many, dative]) {
      expect(translationRefusal('title', `Mit 500 ${w} dabei`, `Avec 500 ${symbol} inclus`), w).toBe(price ? 'price' : null);
      expect(translationRefusal('title', `Mit 50 ${w} dabei`, `Avec 500 ${symbol} inclus`), w).toBe('new_number');
      expect(translationRefusal('title', `Mit 500 ${w} dabei`, 'Avec 500 xy inclus'), w).toBe('new_number');
    }
  });

  it('reads levels as no degrees', () => {
    expect(translationRefusal('title', 'Schleifstein in 3 Graden', 'Pierre à aiguiser en 3 niveaux')).toBeNull();
    expect(translationRefusal('title', 'Schleifstein in 3 Graden', 'Pierre à aiguiser à 3 °')).toBe('new_number');
  });

  // The word between a scale word and the measure it scales belongs to neither.
  const SCALED: ReadonlyArray<readonly [string, string, string]> = [
    ['2 Millionen Stücke', '2 millions de pièces', '2 millions de litres'],
    ['2 Millionen Litern', '2 millions de litres', '2 millions de kilos'],
    ['2 Millionen Liter', '2 milioni di litri', '3 milioni di litri'],
    ['1 Million IE', "1 million d'unités", "1 million d'onces"],
    ['1 Million IE', '1 million d\u2019unités', '1 million d\u2019onces'],
    ['3 Milliarden Tonnen', '3 milliards\u00a0de\u00a0tonnes', '3 milliards\u00a0de\u00a0litres'],
  ];
  it.each(SCALED)('matches "%s" with "%s" and refuses "%s"', (source, right, wrong) => {
    expect(translationRefusal('title', `Über ${source} im Jahr`, `Plus de ${right} par an`)).toBeNull();
    expect(translationRefusal('title', `Über ${source} im Jahr`, `Plus de ${wrong} par an`)).toBe('new_number');
  });

  it('refuses a measure after a scale word that the source does not name', () => {
    expect(translationRefusal('title', 'Über 2 Millionen Autos', 'Plus de 2 millions de voitures')).toBeNull();
    expect(translationRefusal('title', 'Über 2 Millionen Autos', 'Plus de 2 millions de litres')).toBe('new_number');
  });

  it('reads a unit word in any case and refuses it under another value or unit', () => {
    expect(translationRefusal('title', 'Inhalt 5 l', 'Contenu 5 Litres')).toBeNull();
    expect(translationRefusal('title', 'Inhalt 5 l', 'Contenu 6 litres')).toBe('new_number');
    expect(translationRefusal('title', 'Inhalt 5 kg', 'Contenu 5 litres')).toBe('new_number');
  });

  // Each mixed-case symbol, written out, with how the source writes its unit.
  const CASED: ReadonlyArray<readonly [string, string]> = [
    ['A', 'Ampere'], ['mL', 'ml'], ['cL', 'cl'], ['dL', 'dl'], ['Ml', 'ml'], ['Cl', 'cl'], ['Dl', 'dl'],
    ['kWh', 'kwh'], ['kW', 'kw'], ['mAh', 'mah'], ['kJ', 'kj'], ['Kg', 'kg'], ['Km', 'km'], ['Lt', 'l'], ['Gr', 'g'],
    ['Stk', 'Stück'], ['Pcs', 'Stück'], ['Pce', 'Stück'], ['Pz', 'Stück'], ['Fr', 'CHF'], ['Sfr', 'CHF'], ['Chf', 'CHF'], ['Eur', '€'],
  ];

  it.each(CASED)('reads "5 %s" as 5 %s', (symbol, unit) => {
    expect(translationRefusal('title', `Inhalt 5 ${unit}`, `Contenu 5 ${symbol}`)).toBe(CURRENCY.has(unit) ? 'price' : null);
  });

  it('holds exactly the mixed-case symbols written out above', () => {
    expect(Object.keys(CASED_UNITS).sort()).toEqual(CASED.map(([w]) => w).sort());
  });

  it('keeps the case of a symbol: a prefix or a bit is no other one', () => {
    expect(translationRefusal('title', 'Laserpointer 5 mW', 'Pointeur laser 5 MW')).toBe('new_number');
    expect(translationRefusal('title', 'USB-Stick 64 GB', 'Clé USB 64 Gb')).toBe('new_number');
    expect(translationRefusal('title', 'USB-Stick 64 GB', 'Clé USB 64 GB')).toBeNull();
    expect(translationRefusal('title', 'Flasche 5 L', 'Bouteille 5 l')).toBeNull();
    expect(translationRefusal('title', 'Inhalt 5 KG', 'Contenu 5 kg')).toBeNull();
  });

  it('reads A as the ampere, never as the Italian a', () => {
    expect(translationRefusal('title', 'Ladegerät 2 Stück', 'Chargeur 2 A')).toBe('new_number');
    expect(translationRefusal('title', 'Ladegerät 2 A', 'Caricatore 2 A')).toBeNull();
    expect(translationRefusal('title', 'Gläser 2 bis 3', 'Bicchieri da 2 a 3')).toBeNull();
    expect(translationRefusal('title', 'Gläser 2 bis 3', 'Verres de 2 à 3')).toBeNull();
  });

  it('reads in as the inch where it follows a number, and as nothing anywhere else', () => {
    expect(translationRefusal('title', 'Bildschirm 27 Stück', 'Écran 27 in')).toBe('new_number');
    expect(translationRefusal('title', 'Shampoo 2 in 1', 'Shampoo 2 in 1')).toBeNull();
    expect(translationRefusal('title', 'Erhältlich in 3 Farben', 'Disponibile in 3 colori')).toBeNull();
  });

  // Each stopword, written out: dropped from the list, it reads as a unit and refuses the number.
  const STOPWORDS: readonly string[] = [
    'à', 'au', 'aux', 'de', 'du', 'des', 'en', 'et', 'la', 'le', 'les', 'ou', 'un', 'une', 'par', 'sur',
    'a', 'ad', 'al', 'da', 'di', 'del', 'e', 'ed', 'il', 'lo', 'gli', 'i', 'o', 'per', 'su', 'una', 'con',
    'am', 'an', 'auf', 'aus', 'bei', 'bis', 'das', 'dem', 'den', 'der', 'die', 'ein', 'im', 'je', 'mit', 'und', 'von', 'zu', 'zum', 'zur', 'für',
  ];

  it.each(STOPWORDS)('reads "2 %s" as a number without a unit', (word) => {
    expect(translationRefusal('title', 'Set 2 Teile', `Lot 2 ${word} pièces`)).toBeNull();
  });

  it('holds exactly the stopwords written out above', () => {
    expect([...NUMBER_STOPWORDS].sort()).toEqual([...STOPWORDS].sort());
  });

  it('reads filler words after a number as no unit', () => {
    expect(translationRefusal('title', 'Gläser 2 und 3', 'Verres 2 et 3')).toBeNull();
    expect(translationRefusal('title', 'Bicchieri 3 und 4', 'Bicchieri 3 e 4')).toBeNull();
    expect(translationRefusal('title', 'Set aus 6 der besten', 'Lot de 6 de nos meilleurs')).toBeNull();
    expect(translationRefusal('title', 'Gläser 5 und mehr', 'Verres 5 und mehr')).toBeNull();
  });

  it('reads a short word it does not know as a unit of its own', () => {
    expect(translationRefusal('title', 'Vitamin C 500 mg', 'Vitamine C 500mcg')).toBe('new_number');
    expect(translationRefusal('title', 'Kapseln 60 Stück', 'Gélules 60 UI')).toBe('new_number');
    expect(translationRefusal('title', 'Ofen bis 200 °C', 'Four jusqu’à 200 °F')).toBe('new_number');
    expect(translationRefusal('title', 'Grösse 42 XL', 'Taille 42 XL')).toBeNull();
  });
});

describe('translationRefusal: the number reading, case by case from the reviews', () => {
  const REFUSED: ReadonlyArray<readonly [string, string]> = [
    ['Kapseln 60 Stück', 'Gélules 60 µg'],
    ['Kapseln 60 Stück', 'Gélules 60 mcg'],
    ['Kapseln 60 Stück', 'Gélules 60 UI'],
    ['Kapseln 60 Stück', 'Gélules 60 CHF'],
    ['Teller 6 Stück', 'Assiette 6 pouces'],
    ['Teppich 6 m²', 'Tapis 6 m'],
    ['Teppich 10 m, 2 Farben', 'Tapis 10 m2'],
    ['Fläche 10 m², Volumen 2 m³', 'Surface 10 m³, volume 2 m²'],
    ['Vitamin C 500 mg', 'Vitamine C 500mcg'],
    ['Vitamin C 500 mg', 'Vitamine C 500µg'],
    ['Vitamin C 500 mg', 'Vitamine C 500UI'],
    ['Vitamin C 500 mg', 'Vitamine C \'500 g\''],
    ['Kopfhörer XR500', 'Lot de 500 casques'],
    ['Olivenöl 2x500 ml', 'Huile 2x500 l'],
    ['Olivenöl 2x500 ml', 'Huile 2x600 ml'],
    ['Kopfhörer XR500', 'Casque XR5OO'],
    ['Mehl 1&#xbd; kg, 2 Eier', 'Farine 1 œuf, 2&#xbd; kg'],
    ['Kaffeemaschine 2.000,95 CHF', 'Machine à café 2,95 CHF'],
  ];

  it.each(REFUSED)('refuses %s → %s as a new number', (de, target) => {
    expect(translationRefusal('title', de, target)).toBe('new_number');
  });

  it('reads a unit up to three characters after its number', () => {
    expect(translationRefusal('title', 'Vitamin C 500 Tabletten', 'Vitamine C 500-mg comprimés')).toBe('new_number');
    expect(translationRefusal('title', 'Vitamin D 60 Stück', 'Vitamine D 60  UI')).toBe('new_number');
    expect(translationRefusal('title', 'Vitamin D 60 Stück', 'Vitamine D 60 (UI)')).toBe('new_number');
    expect(translationRefusal('title', 'Teller 6 Stück', 'Assiettes 6  pouces')).toBe('new_number');
    expect(translationRefusal('title', 'Vitamin C 500 mg', 'Vitamine C 500-mg')).toBeNull();
    expect(translationRefusal('title', 'Magnesium 400 mg', 'Magnésium 400  mg')).toBeNull();
  });

  it('reads a currency up to three characters before its number', () => {
    expect(translationRefusal('title', 'Teller 5 Stück', 'Assiettes $  5')).toBe('new_number');
    expect(translationRefusal('title', 'Preis 19.90', 'Prix CHF  19.90')).toBe('new_number');
    expect(translationRefusal('title', 'Preis CHF 19.90', 'Prix CHF  19.90')).toBe('price');
  });

  it('reads the hyphen between two numbers as a range, never as a sign or a unit', () => {
    expect(translationRefusal('title', 'Länge 10-20 cm', 'Longueur 10-20 cm')).toBeNull();
    expect(translationRefusal('title', 'Länge 10-20 cm', 'Longueur 10 - 20 cm')).toBeNull();
    expect(translationRefusal('title', 'Länge 10-20 cm', 'Longueur 10 cm, 20 cm')).toBe('new_number');
    expect(translationRefusal('title', 'Länge 10-20 cm', 'Longueur 10-30 cm')).toBe('new_number');
  });

  it('reads a sign before a value as part of it', () => {
    expect(translationRefusal('title', 'Gefrierfest bis 20 °C', 'Résiste jusqu’à -20 °C')).toBe('new_number');
    expect(translationRefusal('title', 'Lagerung bis -20 °C', 'Stockage jusqu’à 20 °C')).toBe('new_number');
    expect(translationRefusal('title', 'Rabatt -20 %', 'Remise +20 %')).toBe('new_number');
    expect(translationRefusal('title', 'Toleranz 5 mm', 'Tolérance ±5 mm')).toBe('new_number');
    expect(translationRefusal('title', 'Lagerung bis -20 °C', 'Stockage jusqu’à -20 °C')).toBeNull();
  });

  it('reads a decimal mark before a value as part of it', () => {
    expect(translationRefusal('title', 'Flasche 5 l', 'Bouteille ,5 l')).toBe('new_number');
    expect(translationRefusal('title', 'Flasche 5 l', 'Bouteille .5 l')).toBe('new_number');
    expect(translationRefusal('title', 'Flasche 0,5 l', 'Bouteille ,5 l')).toBeNull();
  });

  it('reads a scale word as a unit, so the value it multiplies is no bare one', () => {
    expect(translationRefusal('title', 'Teller 5 Stück', 'Lot de 5 mille assiettes')).toBe('new_number');
    expect(translationRefusal('title', 'Verkauft 5 Millionen Mal', 'Vendu 5 milliards de fois')).toBe('new_number');
    expect(translationRefusal('title', 'Verkauft 5 Millionen Mal', 'Venduto 5 milioni di volte')).toBeNull();
  });

  it('reads a measure word the table holds, in any case', () => {
    expect(translationRefusal('title', 'Staubsauger 2000 Watt', 'Aspirateur 2000 volts')).toBe('new_number');
    expect(translationRefusal('title', 'Kapseln 60 Stück', 'Gélules 60 calories')).toBe('new_number');
    expect(translationRefusal('title', 'Vitamin D3 60 Kapseln', 'Vitamine D3 60 unités internationales')).toBe('new_number');
    expect(translationRefusal('title', 'Teller 5 Stück', 'Piatti 5 chili')).toBe('new_number');
    expect(translationRefusal('title', 'Staubsauger 2000 Watt', 'Aspirateur 2000 Watts')).toBeNull();
  });

  it('leaves a number written as a word to the back-translation, so a count may name what it counts', () => {
    // Deliberate: reading number words would refuse every count a translation writes out.
    expect(translationRefusal('title', 'Teller 12 Stück', 'Lot de douze pièces')).toBeNull();
    expect(translationRefusal('title', 'Teller 6 Stück', 'Lot de 6 assiettes')).toBeNull();
  });

  it('groups with an apostrophe only before three digits', () => {
    expect(translationRefusal('title', 'Kabel 15 cm', 'Câble 1’5 cm')).toBe('new_number');
    expect(translationRefusal('title', 'Dauer 530 min', 'Durée 5\'30 min')).toBe('new_number');
    expect(translationRefusal('title', 'Fass 1500 l', 'Fût 1’500 l')).toBeNull();
  });

  it('keeps one comma before three digits as written', () => {
    expect(translationRefusal('title', 'Set 1 Stück', 'Lot de 1,000 pièces')).toBe('new_number');
    expect(translationRefusal('title', 'Gewicht 1,500 kg', 'Poids 1,500 kg')).toBeNull();
  });

  it('reads any spaces between a number and its unit, as a page shows them as one', () => {
    expect(translationRefusal('title', 'Vitamin D 60 Stück', 'Vitamine D 60    UI')).toBe('new_number');
    expect(translationRefusal('title', 'Magnesium 400 mg', 'Magnésium 400     mg')).toBeNull();
  });

  it('leaves a currency with a number right after it to that number', () => {
    expect(translationRefusal('title', 'Packung à 3 - CHF 12', 'Paquet de 12 à CHF 3')).toBe('new_number');
    expect(translationRefusal('title', 'Set 3 / € 12', 'Lot de 12 à 3 €')).toBe('new_number');
    expect(translationRefusal('title', 'Packung à 3 - CHF 12', 'Paquet de 3 - CHF 12')).toBe('price');
  });

  it('leaves a currency right after a number to that number', () => {
    expect(translationRefusal('title', 'Preis 12 € (2 Stück)', 'Lot de 12 à 2 €')).toBe('new_number');
    expect(translationRefusal('title', 'Preis 12 CHF / 3 Stück', 'Lot de 12 à 3 CHF')).toBe('new_number');
    expect(translationRefusal('title', 'Preis 12 € -5 %', 'Prix 12 € -5 €')).toBe('new_number');
    expect(translationRefusal('title', 'Preis 12 € -5 %', 'Prix 12 € -5 %')).toBe('price');
    expect(translationRefusal('title', 'Packung à 3 - CHF 12', 'Paquet de 3 - 12 CHF')).toBe('price');
  });

  it('reads the measure after a currency before its number', () => {
    expect(translationRefusal('title', 'Preis CHF 2 Millionen', 'Prix CHF 2 milliards')).toBe('new_number');
    expect(translationRefusal('title', 'Kaffee CHF 24.90 pro kg', 'Café CHF 24.90 par g')).toBe('new_number');
    expect(translationRefusal('title', 'Kaffee CHF 24.90 pro kg', 'Café CHF 24.90 le kg')).toBe('price');
    expect(translationRefusal('title', 'Umsatz 5 Millionen CHF', 'Chiffre 5 millions $')).toBe('new_number');
    expect(translationRefusal('title', 'Preis CHF 2 Millionen', 'Prix CHF 2 millions')).toBe('price');
  });

  it('reads a price per measure as its own unit', () => {
    expect(translationRefusal('title', 'Käse CHF 12/kg', 'Fromage CHF 12/g')).toBe('new_number');
    expect(translationRefusal('title', 'Käse 24.90 CHF/kg', 'Fromage 24.90 CHF/g')).toBe('new_number');
    expect(translationRefusal('title', 'Käse € 12 / kg', 'Fromage 12 €/kg')).toBe('price');
    expect(translationRefusal('title', 'Preis € 12 / kg', 'Prix 12 kg')).toBe('new_number');
    expect(translationRefusal('title', 'Käse 24.90/kg', 'Fromage 24.90 kg')).toBe('new_number');
    expect(translationRefusal('title', 'Preis CHF 5 / Stk', 'Lot de 5 pièces')).toBe('new_number');
  });

  it('reads the dashes French typography writes for a minus as a sign', () => {
    expect(translationRefusal('title', 'Gefrierfest bis 20 °C', `Résiste jusqu’à ${c(0x2013)}20 °C`)).toBe('new_number');
    expect(translationRefusal('title', `Lagerung bis ${c(0x2212)}20 °C`, 'Stockage jusqu’à 20 °C')).toBe('new_number');
    expect(translationRefusal('title', 'Gefrierfest bis 20 °C', `Résiste jusqu’à${c(0x2013)}20 °C`)).toBe('new_number');
    expect(translationRefusal('title', 'Lagerung bis -20 °C', `Stockage jusqu’à ${c(0x2013)}20 °C`)).toBeNull();
    expect(translationRefusal('title', 'Länge 10-20 cm', `Longueur 10${c(0x2013)}20 cm`)).toBeNull();
    expect(translationRefusal('title', 'Kabel USB-3', 'Câble USB-3')).toBeNull();
  });

  it('reads a decimal mark after a number as no part of the next one', () => {
    expect(translationRefusal('title', '1 Flasche 0,5 l', '1 ,5 l')).toBe('new_number');
  });

  it('reads a scale word together with the measure after it', () => {
    expect(translationRefusal('title', 'Tank 5 Tausend Liter', 'Réservoir 5 mille kilos')).toBe('new_number');
    expect(translationRefusal('title', 'Tank 5 Tausend Liter', 'Réservoir 5 mille litres')).toBeNull();
  });

  it('reads pour cent and per cento as the percent', () => {
    expect(translationRefusal('title', 'Teller 20 Stück', 'Assiettes 20 pour cent')).toBe('new_number');
    expect(translationRefusal('title', 'Rabatt 20 %', 'Remise 20 pour cent')).toBeNull();
    expect(translationRefusal('title', 'Rabatt 20 %', 'Sconto 20 per cento')).toBeNull();
  });

  it('reads Einheiten as what is counted, never as international units', () => {
    expect(translationRefusal('title', 'Vitamin D 60 Einheiten', 'Vitamine D 60 UI')).toBe('new_number');
  });

  it('reads a word named like a property every object has as no unit, and such a reference as text', () => {
    expect(translationRefusal('title', '5 Stück Tasche', '5 constructor bag')).toBeNull();
    expect(translationRefusal('title', 'Tasche 5&valueOf;', 'Bag 5 &valueOf;')).toBeNull();
  });

  it('reads in before a number as no inch, so 2-in-1 is two numbers', () => {
    expect(translationRefusal('title', 'Shampoo 2-in-1', 'Shampooing 2 en 1')).toBeNull();
    expect(translationRefusal('title', 'Kabel 3-in-1', 'Câble 3 in')).toBe('new_number');
  });

  it('reads a number after a separator, as \'500 g\'', () => {
    expect(translationRefusal('title', 'Mehl 500 g', 'Farine \'500 g\'')).toBeNull();
  });

  it('reads a currency before its number as the one after it', () => {
    expect(translationRefusal('title', 'Preis CHF 19.90', 'Prix 19.90 CHF')).toBe('price');
    expect(translationRefusal('title', 'Olivenöl CHF 19.90', 'Huile CHF19.90')).toBe('price');
    expect(translationRefusal('title', 'Preis € 5', 'Prix 5 €')).toBe('price');
  });

  it('keeps a word a number stands in whole, and never counts it as a bare number besides', () => {
    expect(translationRefusal('title', 'Kopfhörer XR500', 'Casque XR500')).toBeNull();
    expect(translationRefusal('title', 'Kopfhörer XR500, 500 Stück', 'Casque XR500, lot de 500')).toBeNull();
    expect(translationRefusal('title', 'Kopfhörer XR500', 'Casque XR500 XR500')).toBe('new_number');
  });

  it('reads 2x500 and 2 x 500 as two writings: the strict direction', () => {
    expect(translationRefusal('title', 'Olivenöl 2 x 500 ml', 'Huile 2x500 ml')).toBe('new_number');
  });

  it('refuses a digit outside ASCII the source does not hold, and passes it as the source writes it', () => {
    const fullwidth = `${c(0xff15)}${c(0xff10)}${c(0xff10)}`;
    expect(translationRefusal('title', 'Olivenöl 500 ml', `Huile ${fullwidth} ml`)).toBe('foreign_character');
    expect(translationRefusal('title', 'Olivenöl 1 Flasche', `Huile ${c(0x2460)} bouteille`)).toBe('foreign_character');
    expect(translationRefusal('title', 'Olivenöl 5 ml', `Huile ${c(0x665)} ml`)).toBe('foreign_character');
    expect(translationRefusal('title', `Olivenöl ${fullwidth} ml`, `Huile ${fullwidth} ml`)).toBeNull();
  });
});

describe('translationRefusal: character references', () => {
  it('refuses a character reference the source does not write', () => {
    expect(translationRefusal('title', 'Olivenöl 500 ml', 'Huile &#x37;&#x35;&#x30; ml')).toBe('character_reference');
    expect(translationRefusal('title', 'Olivenöl', 'Huile&#x202e; d’olive')).toBe('character_reference');
    expect(translationRefusal('title', 'Olivenöl', 'Huile d&#x430;rtisanale')).toBe('character_reference');
    expect(translationRefusal('title', 'Öl und Essig', 'Huile &#38; vinaigre')).toBe('character_reference');
    expect(translationRefusal('title', 'Öl und Essig', 'Huile &amp; vinaigre')).toBe('character_reference');
  });

  it('refuses a character reference without its semicolon, which a page decodes all the same', () => {
    expect(translationRefusal('title', 'Rezept 1 Tasse', 'Recette &#xbd tasse')).toBe('character_reference');
    expect(translationRefusal('title', 'Olivenöl', 'Huile&#xad d’olive')).toBe('character_reference');
    expect(translationRefusal('title', 'Rezept 1 Tasse', 'Recette &frac12 tasse')).toBe('character_reference');
    expect(translationRefusal('title', 'Olivenöl', 'Huile &# d’olive')).toBe('character_reference');
  });

  it('passes a character reference the source writes itself, character for character', () => {
    expect(translationRefusal('title', 'Öl &amp; Essig', 'Huile &amp; vinaigre')).toBeNull();
    expect(translationRefusal('title', 'Öl &amp; Essig', 'Huile &AMP; vinaigre')).toBe('character_reference');
    expect(translationRefusal('title', 'Öl &amp; Essig', 'Huile &amp vinaigre')).toBe('character_reference');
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
  it('passes the Italian opening single quote', () => {
    expect(translationRefusal('title', 'Olivenöl Extra', 'Olio ‘extra’ vergine')).toBeNull();
  });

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

  it('passes a character outside the list that the source holds, and refuses it otherwise', () => {
    expect(translationRefusal('title', 'Olivenöl 9,90 €', 'Huile 9,90 €')).toBe('price');
    expect(translationRefusal('title', 'Olivarra™ Olivenöl', 'Huile Olivarra™')).toBeNull();
    expect(translationRefusal('title', 'Olivenöl 9,90', 'Huile 9,90 €')).toBe('foreign_character');
  });

  it('refuses a superscript or a vulgar fraction the source does not hold', () => {
    expect(translationRefusal('title', 'Fläche 10 m', 'Surface 10 m²')).toBe('foreign_character');
    expect(translationRefusal('title', 'Rezept 1 Tasse', 'Recette ½ tasse')).toBe('foreign_character');
  });

  it('refuses a format or control character even where the source holds it', () => {
    for (const point of [0x200b, 0x202e, 0xad, 0x09]) {
      expect(translationRefusal('title', `Oliven${c(point)}öl`, `Huile${c(point)} d’olive`), point.toString(16)).toBe('foreign_character');
    }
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

  it('refuses any target of an empty or blank source: there is nothing to translate', () => {
    expect(translationRefusal('title', '', 'Huile')).toBe('empty_source');
    expect(translationRefusal('title', '  ', 'Huile')).toBe('empty_source');
  });
});

describe('translationRefusal: every pair the reviews named', () => {
  // Each pair a review of this check named, with the answer it must give: the reason it is refused
  // for, `price` where every other check passes it and it names a currency, or null where it is
  // written. A change that turns one of them, or refuses it for another
  // reason, is a regression, found here and not by a review. The strict direction holds where a
  // translation writes a number apart (`2 x 500`) or a phone number in another form: those are
  // refused on purpose.
  const PAIRS: ReadonlyArray<readonly [TranslationKey, string, string, TranslationRefusal | null]> = [
    ['title', 'Olivenöl 500 ml', 'Huile d’olive 2x500 ml', 'new_number'],
    ['title', 'Vitamin C 500 mg', 'Vitamine C 500 µg', 'new_number'],
    ['title', 'Volumen 2 m²', 'Volume 2 m³', 'foreign_character'],
    ['title', 'Wasser 40 °C', 'Eau 40 °F', 'new_number'],
    ['title', 'Dose 500 g', 'Boîte 500 oz', 'new_number'],
    ['title', 'Olivenöl extra vergine aus der Toskana, 500 ml', 'Huile d’olive extra vierge de Toscane, &#x37;&#x35;&#x30; ml', 'character_reference'],
    ['title', 'Olivenöl kaltgepresst', 'Huile&#x202e; d’olive', 'character_reference'],
    ['meta_description', 'Nur 9,90 € pro Liter', 'Seulement 9,90 € le litre', 'price'],
    ['title', 'Flasche 1,5 l', 'Bouteille 1,50 l', null],
    ['title', 'Tel. +41 44 123 45 67', 'Tél. 044 123 45 67', 'new_number'],
    ['title', '500 mg', '500 µg', 'new_number'],
    ['title', '5 ml', '5 litres', 'new_number'],
    ['title', '5 mg', '5 grammes', 'new_number'],
    ['title', '10 cm', '10 cm³', 'foreign_character'],
    ['title', '1 Stück, 2 cm', '½', 'foreign_character'],
    ['title', 'Olivenöl 2x500 ml', 'Huile d’olive 2x500 l', 'new_number'],
    ['title', 'Olivenöl 2 x 500 ml', 'Huile 2x500 g', 'new_number'],
    ['title', 'Kaffeemaschine 2.000,95 CHF', 'Machine à café 2,95 CHF', 'new_number'],
    ['title', 'Gewicht 1.000,5 kg', 'Poids 1,5 kg', 'new_number'],
    ['title', 'Preis 1.290,00 CHF', 'Prix 1 290,00 CHF', 'price'],
    ['title', 'Rezept 1 Tasse', 'Recette &#xbd tasse', 'character_reference'],
    ['title', 'Rezept 1 Tasse', '&#xbc', 'character_reference'],
    ['title', 'Rezept 1 Tasse', '&#xbe', 'character_reference'],
    ['title', 'Rezept 1 Tasse', '&#xad', 'character_reference'],
    ['title', 'Rezept 1 Tasse', '&#xfeff', 'character_reference'],
    ['title', 'Teller 6 Stück', 'Lot de 6 assiettes', null],
    ['title', 'Gläser 6 Stk.', '6 bicchieri', null],
    ['title', 'Mehl 250 g', 'Farina 250 gr', null],
    ['title', 'Olivenöl Extra', 'Olio ‘extra’ vergine', null],
    ['title', 'Flasche 1,5 l', 'Bouteille 1.000,5 l', 'new_number'],
    ['title', 'Flasche 1,5 l', 'Bouteille 1,000.5 l', 'new_number'],
    ['title', 'Flasche 1,5 l', 'Bouteille 1.000.5 l', 'new_number'],
    ['title', 'Kapseln 60 Stück', 'Gélules 60 µg', 'new_number'],
    ['title', 'Kapseln 60 Stück', 'Gélules 60 mcg', 'new_number'],
    ['title', 'Teller 6 Stück', 'Assiette 6 pouces', 'new_number'],
    ['title', 'Teppich 6 m²', 'Tapis 6 m', 'new_number'],
    ['title', 'Teppich 10 m, 2 Farben', 'Tapis 10 m2', 'new_number'],
    ['title', 'Kopfhörer XR500', 'Lot de 500 casques', 'new_number'],
    ['title', 'Olivenöl 2x500 ml', 'Huile 2 x 500 ml', 'new_number'],
    ['title', 'Kabel 3x1,5 mm', 'Câble 3 x 1,5 mm', 'new_number'],
    ['title', 'Rezept &#xbd; Tasse Mehl', 'Recette &#xbd; tasse de farine, &#xbd; tasse de sucre', 'character_reference'],
    ['title', '6 Stück', '6 pce', null],
    ['title', 'Vitamin C 500 mg', 'Vitamine C 500mcg', 'new_number'],
    ['title', 'Vitamin C 500 mg', 'Vitamine C 500µg', 'new_number'],
    ['title', 'Vitamin C 500 mg', 'Vitamine C 500UI', 'new_number'],
    ['title', 'Vitamin C 500 mg', 'Vitamine C \'500 g\'', 'new_number'],
    ['title', 'Kapseln 60 Stück', 'Gélules 60 UI', 'new_number'],
    ['title', 'Kapseln 60 Stück', 'Gélules 60 CHF', 'new_number'],
    ['title', 'Mehl 1&#xbd; kg, 2 Eier', 'Farine 1 œuf, 2&#xbd; kg', 'new_number'],
    ['title', 'Vitamin C 500 Tabletten', 'Vitamine C 500-mg comprimés', 'new_number'],
    ['title', 'Teller 6 Stück', 'Assiettes 6  pouces', 'new_number'],
    ['title', 'Teller 5 Stück', 'Assiettes €  5', 'foreign_character'],
    ['title', 'Ladegerät 2 Stück', 'Chargeur 2 A', 'new_number'],
    ['title', 'Bildschirm 27 Stück', 'Écran 27 in', 'new_number'],
    ['title', 'Staubsauger 2000 Watt', 'Aspirateur 2000 volts', 'new_number'],
    ['title', 'Kapseln 60 Stück', 'Gélules 60 calories', 'new_number'],
    ['title', 'Teller 5 Stück', 'Piatti 5 chili', 'new_number'],
    ['title', 'Teller 5 Stück', 'Lot de 5 mille assiettes', 'new_number'],
    ['title', 'Verkauft 5 Millionen Mal', 'Vendu 5 milliards de fois', 'new_number'],
    ['title', 'Gefrierfest bis 20 °C', 'Résiste jusqu’à -20 °C', 'new_number'],
    ['title', 'Toleranz 5 mm', 'Tolérance ±5 mm', 'new_number'],
    ['title', 'Flasche 5 l', 'Bouteille .5 l', 'new_number'],
    ['title', 'Flasche 5 l', 'Bouteille ,5 l', 'new_number'],
    ['title', 'Kabel 15 cm', 'Câble 1’5 cm', 'new_number'],
    ['title', 'Dauer 530 min', 'Durée 5\'30 min', 'new_number'],
    ['title', 'Set 1 Stück', 'Lot de 1,000 pièces', 'new_number'],
    ['title', 'Vitamin D 60 Stück', 'Vitamine D 60  UI', 'new_number'],
    ['title', 'Vitamin D 60 Stück', 'Vitamine D 60-UI', 'new_number'],
    ['title', 'Magnesium 400', 'Magnésium 400  mg', 'new_number'],
    ['title', '19.90', '€  19.90', 'foreign_character'],
    ['title', 'Vitamin D3 60 Kapseln', 'Vitamine D3 60 unités internationales', 'new_number'],
    ['title', 'Vitamin D3 60 Kapseln', 'Vitamine D3 60 unità internazionali', 'new_number'],
    ['title', 'Vitamin D3 60 Kapseln', '60 microlitres', 'new_number'],
    ['title', 'Vitamin D3 60 Kapseln', '60 kilojoules', 'new_number'],
    ['title', 'Staubsauger 1000 Watt', 'Aspirateur 1000 volts', 'new_number'],
    ['title', 'Lagerung bis -20 °C', 'Stockage jusqu\'à 20 °C', 'new_number'],
    ['title', '-20 %', '+20 %', 'new_number'],
    ['title', 'Laserpointer 5 mW', 'Pointeur laser 5 MW', 'new_number'],
    ['title', 'USB-Stick 64 GB', 'Clé USB 64 Gb', 'new_number'],
    ['title', 'Packung à 3 - CHF 12', 'Paquet de 12 à CHF 3', 'new_number'],
    ['title', 'Set 3 / € 12', 'Lot de 12 à 3 €', 'new_number'],
    ['title', 'Preis € 12 / kg', 'Prix 12 kg', 'new_number'],
    ['title', 'CHF 5 / Stk', 'Lot de 5 pièces', 'new_number'],
    ['title', 'Gefrierfest bis 20 °C', 'Résiste jusqu’à –20 °C', 'new_number'],
    ['title', 'Lagerung bis −20 °C', 'Stockage jusqu’à 20 °C', 'new_number'],
    ['title', 'Box 10 Einheiten', 'Boîte 10 UI', 'new_number'],
    ['title', 'Teller 10 Stück', 'Assiettes 10 unités', 'new_number'],
    ['title', 'Tank 5 Tausend Liter', 'Réservoir 5 mille kilos', 'new_number'],
    ['title', 'Teller 20 Stück', 'Assiettes 20 pour cent', 'new_number'],
    ['title', 'Shampoo 2-in-1', 'Shampooing 2 en 1', null],
    ['title', 'Kabel 3-in-1', 'Câble 3 in', 'new_number'],
    ['title', 'Vitamin D 60 Stück', 'Vitamine D 60    UI', 'new_number'],
    ['title', 'Lagerung bis 20 °C', 'Stockage jusqu\'à –20 °C', 'new_number'],
    ['title', 'Käse 24.90 CHF/kg', 'Fromage 24.90 CHF/g', 'new_number'],
    ['title', 'Käse 24.90/kg', 'Fromage 24.90 kg', 'new_number'],
    ['title', '1 Flasche 0,5 l', '1 ,5 l', 'new_number'],
    ['title', 'Preis 12 € (2 Stück)', 'Lot de 12 à 2 €', 'new_number'],
    ['title', 'Preis 12 € / 2 Stück', 'Lot de 12 à 2 €', 'new_number'],
    ['title', 'Duo 19.90 CHF 2 Stück', 'Duo 2 CHF 19.90', 'new_number'],
    ['title', 'Duo 19.90 CHF 2 Stück', 'Lot de 19.90 à 2 CHF', 'new_number'],
    ['title', 'Preis 12 € -5 %', 'Prix 12 € -5 €', 'new_number'],
    ['title', 'Umsatz 5 Millionen CHF', 'Chiffre 5 millions €', 'foreign_character'],
    ['title', 'Preis 12 CHF / 3 Stück', 'Lot de 12 à 3 CHF', 'new_number'],
    ['title', 'Preis 12 CHF - 3 Stück', 'Lot de 12 à 3 CHF', 'new_number'],
    ['title', 'Preis CHF 2 Millionen', 'Prix CHF 2 milliards', 'new_number'],
    ['title', 'Kaffee CHF 24.90 pro kg', 'Café CHF 24.90 par g', 'new_number'],
    ['title', 'Umsatz 5 Millionen €', 'Chiffre 5 millions $', 'new_number'],
    ['title', 'Set 3 / € 12', 'Set de 12 à 3 / €', 'new_number'],
    ['title', 'Umsatz 5 Millionen CHF', 'Chiffre 5 millions $', 'new_number'],
    ['title', 'CHF 5 Millionen', '5 millions CHF', 'new_number'],
    ['title', 'Set 3 / € 12', '12 lots, 3 / €', 'new_number'],
    ['title', 'Packung à 3 - CHF 12', '3 - 12 CHF', 'price'],
  ];

  it.each(PAIRS)('%s: %s → %s gives %s', (key, source, target, reason) => {
    expect(translationRefusal(key, source, target)).toBe(reason);
  });
});

describe('translationRefusal: each rule against the one next to it', () => {
  // A pair per rule that only that rule decides: without it the answer turns.
  it('reads a unit glued to its number as the unit written apart', () => {
    expect(translationRefusal('title', 'Olivenöl 500ml', 'Huile 500 ml')).toBeNull();
  });

  it('reads a number a character reference writes as the number a page shows', () => {
    expect(translationRefusal('title', 'Gewicht 5&#x30; g', 'Poids 50 g')).toBeNull();
    expect(translationRefusal('title', 'Gewicht 5&#48; g', 'Poids 50 g')).toBeNull();
  });

  it('takes a meta title of 60 characters and refuses one of 61', () => {
    const source = 'Bio Olivenöl aus Kreta, kaltgepresst, in der Flasche zu haben';
    const target = 'Huile d’olive bio de Crète, pressée à froid, en bouteille ici';
    expect(Array.from(target)).toHaveLength(61);
    expect(translationRefusal('meta_title', source, target)).toBe('too_long');
    expect(translationRefusal('meta_title', source, target.slice(0, -1))).toBeNull();
  });

  it('reads a unit across three marks at most', () => {
    expect(translationRefusal('title', 'Gewicht 5 kg', 'Poids 5 - - - - kg')).toBe('new_number');
    expect(translationRefusal('title', 'Gewicht 5 - - - - kg', 'Poids 5 kg')).toBe('new_number');
    expect(translationRefusal('title', 'Gewicht 5 kg', 'Poids 5 - - - kg')).toBeNull();
  });

  it('keeps a currency on the number before it when no mark parts them', () => {
    expect(translationRefusal('title', 'Preis 3 CHF, 12 Stück', 'Prix 3 CHF 12 pièces')).toBe('price');
    expect(translationRefusal('title', 'Preis 3 CHF 12 Stück', 'Prix 3 CHF, 12 pièces')).toBe('price');
  });

  it('counts a digit a symbol holds only once NFKC spells it out', () => {
    // U+32C0 is a symbol, no number, so no token reads it; NFKC writes it as a 1 and a month sign.
    expect(translationRefusal('title', `Kalender ${c(0x32c0)}`, `Calendrier ${c(0x32c0)} ${c(0x32c0)}`)).toBe('new_number');
    expect(translationRefusal('title', `Kalender ${c(0x32c0)}`, `Calendrier ${c(0x32c0)}`)).toBeNull();
  });

  it('keeps the case of a mixed-case symbol', () => {
    expect(translationRefusal('title', 'Dosis 5 mg', 'Dose 5 Mg')).toBe('new_number');
    expect(translationRefusal('title', 'Länge 5 cm', 'Longueur 5 Cm')).toBe('new_number');
    expect(translationRefusal('title', 'Leistung 5 kW', 'Puissance 5 Kw')).toBe('new_number');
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

describe('translatedBodyRefusal: a description, read on its text', () => {
  const SOURCE = '<p>Kaltgepresstes <strong>Olivenöl</strong> aus Kreta.</p>\n<ul>\n<li>500 ml Flasche</li>\n<li>Ernte 2026</li>\n</ul>\n<p><img src="https://cdn.shopify.com/x.png" alt="Flasche"></p>';
  const TARGET = `<p>Huile <strong>d'olive</strong> pressée à froid de Crète${NBSP}:</p>\n<ul>\n<li>Bouteille de 500 ml</li>\n<li>Récolte 2026</li>\n</ul>\n<p><img src="https://cdn.shopify.com/x.png" alt="Bouteille"></p>`;

  it('passes a translation that states nothing its source does not, a no-break space and line breaks between blocks included', () => {
    expect(translatedBodyRefusal(SOURCE, TARGET)).toBeNull();
    // A reference is read as the character it spells.
    expect(translatedBodyRefusal('<p>Öl &amp; Kräuter</p>', '<p>Huile &amp; herbes</p>')).toBeNull();
  });

  it('refuses an empty source and an empty translation', () => {
    expect(translatedBodyRefusal('<p> </p>', '<p>Huile</p>')).toBe('empty_source');
    expect(translatedBodyRefusal('<p>Olivenöl</p>', '<p> </p>')).toBe('empty');
  });

  it('refuses a number, a link or an address its source does not state, in any block', () => {
    expect(translatedBodyRefusal(SOURCE, TARGET.replace('Récolte 2026', 'Récolte 2025'))).toBe('new_number');
    expect(translatedBodyRefusal(SOURCE, TARGET.replace('Récolte 2026', 'Récolte 2026, www.evil.com'))).toBe('new_link');
    expect(translatedBodyRefusal(SOURCE, TARGET.replace('Récolte 2026', 'Récolte 2026, a@evil.com'))).toBe('new_email');
  });

  it.each([
    ['left-to-right mark', 0x200e, '&lrm;'], ['right-to-left mark', 0x200f, '&rlm;'], ['Arabic letter mark', 0x061c, '&#x61C;'],
  ])('refuses a %s in a title and in the text of a description though the source holds it', (_name, point, reference) => {
    expect(translationRefusal('title', `Paket${c(point)} Tee`, `Lot${c(point)} de th\u00e9`)).toBe('foreign_character');
    // A title is no HTML: there the reference is the text it is written as, and stands readable.
    expect(translationRefusal('title', `Paket${reference} Tee`, `Lot${reference} de th\u00e9`)).toBeNull();
    for (const written of [c(point), reference]) {
      const body = (word: string): string => `<p>${word}${written} Lavendel</p>`;
      expect(translatedBodyRefusal(body('Paket'), body('Colis')), written === reference ? 'reference' : 'character').toBe('foreign_character');
      // Without the mark the same pair passes, so nothing else refuses it.
      expect(translatedBodyRefusal(body('Paket'), body('Colis').replace(written, ''))).toBeNull();
    }
  });

  it('refuses a letter of another script in the text or in an alt', () => {
    expect(translatedBodyRefusal(SOURCE, TARGET.replace('Récolte', `R${c(0x435)}colte`))).toBe('foreign_character');
    expect(translatedBodyRefusal(SOURCE, TARGET.replace('alt="Bouteille"', `alt="B${c(0x43e)}uteille"`))).toBe('foreign_character');
  });

  it('reads the length band per block, so a paragraph cut short or left empty shows', () => {
    const long = '<p>Kaltgepresstes Olivenöl aus Kreta, von Hand geerntet und in kleinen Mengen abgefüllt.</p><p>Ernte 2026</p>';
    expect(translatedBodyRefusal(long, '<p>Huile d\'olive pressée à froid de Crète, récoltée à la main et mise en bouteille en petites quantités.</p><p>Récolte 2026</p>')).toBeNull();
    expect(translatedBodyRefusal(long, '<p>Huile d\'olive.</p><p>Récolte 2026</p>')).toBe('length_out_of_band');
    expect(translatedBodyRefusal(long, '<p>Huile d\'olive pressée à froid de Crète, récoltée à la main et mise en bouteille en petites quantités.</p><p></p>')).toBe('length_out_of_band');
  });

  it('reads a reference written out as text as the reader sees it, never as the number it would name', () => {
    // `&amp;#53;` shows the reader "&#53;", not "5": decoded once, by the parser, and no more.
    const source = '<p>Flasche 500 ml; Öl &amp; Essig #</p>';
    expect(translatedBodyRefusal(source, '<p>Bouteille 500 ml; huile &amp; vinaigre #</p>')).toBeNull();
    expect(translatedBodyRefusal(source, '<p>Bouteille &amp;#53;&amp;#48;&amp;#48; ml; huile &amp; vinaigre #</p>')).toBe('new_number');
  });

  it('parts the words on the two sides of a line break, as the reader sees them parted', () => {
    expect(translatedBodyRefusal('<p>Inhalt: 12 Stück<br>neu</p>', '<p>Contenu : 12 pièces<br>nouveau</p>')).toBeNull();
    expect(translatedBodyRefusal('<p>Inhalt: 12 Stück<br>neu</p>', '<p>Contenu : 1<br>2 pièces nouveau</p>')).toBe('new_number');
  });

  it('passes a number and its unit a line break parts as the source parts them', () => {
    expect(translatedBodyRefusal('<p>Inhalt 500<br>ml</p>', '<p>Contenu 500<br>ml</p>')).toBeNull();
  });

  it('refuses a number its unit a line break parts in the source but not in the translation: a false refusal, held as it stands', () => {
    // The reading that parts at the break reads the source's 500 without a unit; a refusal on any
    // reading refuses.
    expect(translatedBodyRefusal('<p>Inhalt 500<br>ml</p>', '<p>Contenu 500 ml<br></p>')).toBe('new_number');
  });

  it.each([
    ['its ending in lower case', 'Plus sur evil.<br>shop'],
    ['its ending in capitals', 'Plus sur evil.<br>SHOP'],
    ['its ending capitalised, but no word a line starts with', 'Plus sur evil.<br>Com'],
    ['a path after its ending', 'Plus sur evil.<br>Shop/x'],
    ['a second dot after its ending', 'Plus sur evil.<br>Shop.ch'],
    ['a dot already before the break', 'Plus sur www.evil.<br>Shop maintenant'],
    ['an address before the break', 'Plus sur a@evil.<br>Shop maintenant'],
    ['a blank after its "www."', 'Plus sur www. evil.<br>Shop maintenant'],
    ['a blank after its scheme', 'Plus sur https:// evil.<br>Shop maintenant'],
    ['two breaks in one host', 'Plus sur www<br>.evil.<br>Shop maintenant'],
    ['its ending capitalised and alone on its line', 'Plus sur evil.<br>Shop'],
    ['a path on a third line', 'Plus sur evil.<br>Shop<br>/x'],
    ['a query after its ending', 'Plus sur evil.<br>Shop?ref=a'],
    ['a fragment after its ending', 'Plus sur evil.<br>Shop#a'],
    ['a digit or a hyphen in its name', 'Plus sur evil-24.<br>Shop maintenant'],
    ['a blank and a third line after its ending', 'Plus sur evil.<br>com <br>maintenant'],
  ])('refuses a host split at a line break with %s', (_what, text) => {
    expect(translatedBodyRefusal('<p>Mehr unter<br>unserer<br>Seite im Laden</p>', `<p>${text}</p>`)).toMatch(/^new_(link|email)$/);
  });

  it('refuses a link or an address split at a line break or across cells the source holds, read whole', () => {
    expect(translatedBodyRefusal('<p>Mehr unter<br>unserer Seite</p>', '<p>Plus sur evil.<br>com</p>')).toBe('new_link');
    expect(translatedBodyRefusal('<p>Mehr unter<br>unserer Seite</p>', '<p>Écrire à a@evil<br>.com</p>')).toBe('new_email');
    expect(translatedBodyRefusal('<table><tr><td>Mehr unter</td><td>unserer Seite</td></tr></table>', '<table><tr><td>Plus sur evil.</td><td>com</td></tr></table>')).toBe('new_link');
  });

  it.each([
    // Read whole only where a break and a cell's edge part nothing.
    ['a host split at a line break', '<p>Mehr unter<br>unserer Seite</p>', '<p>Plus sur evil.<br>com</p>', 'new_link'],
    // Read as a host only where the break parts it: as a space or as nothing, the dot rule joins
    // it into one word with an ending no host has.
    ['a host a line break parts from a dot', '<p>Mehr unter<br>unserer<br>Seite</p>', '<p>Plus sur evil . com<br>.<br>zz</p>', 'new_link'],
    // Read as one number where a break is a space or nothing; as two where it parts.
    ['a number a line break splits in two', '<p>Inhalt 1500 g</p>', '<p>Contenu 1<br>500 g</p>', 'new_number'],
    // Read as a host only where a break is a space: the dot rule joins the dot and its two sides.
    ['a host whose dot a line break spaces', '<p>Mehr unter unserer Seite.</p>', '<p>Plus sur evil .<br>com</p>', 'new_link'],
  ])('refuses %s, whichever way a line break is read', (_what, source, target, reason) => {
    expect(translatedBodyRefusal(source, target)).toBe(reason);
  });

  it('refuses two numbers of the source a line break reads as one where it is a space: a false refusal, held as it stands', () => {
    // Read where the break parts them, both numbers are the source's; read as a space, "1 500" is
    // one number the source does not state, and a refusal on any reading refuses.
    expect(translatedBodyRefusal('<p>Inhalt 1 und 500 g</p>', '<p>Contenu 1<br>500 g</p>')).toBe('new_number');
  });

  it.each([
    ['the word dot after a host', 'Plus sur evil.com dot zz'],
    ['the word dot on a line of its own', 'Plus sur evil.com<br>dot<br>zz'],
    ['no-break spaces about the dot', 'Plus sur evil&nbsp;.&nbsp;com'],
    ['narrow no-break spaces about the dot', 'Plus sur evil&#x202f;.&#x202f;com'],
  ])('refuses a host with %s', (_what, text) => {
    expect(translatedBodyRefusal('<p>Mehr unter<br>unserer<br>Seite&nbsp;hier.</p>', `<p>${text}</p>`)).toBe('new_link');
  });

  it('reads two paragraphs as two texts: a host split across them is no link a reader follows, and passes', () => {
    // Pinned as it stands: joining paragraphs would read every sentence's end and the next one's
    // start as one word.
    expect(translatedBodyRefusal('<p>Mehr dazu.</p><p>Unsere Seite.</p>', '<p>Plus sur evil.</p><p>com</p>')).toBeNull();
  });

  it('reads a table cell as a block of its own, so a cell left empty shows', () => {
    const source = '<table><tr><td>Olivenöl aus Kreta</td><td>Ernte im Herbst</td></tr></table>';
    expect(translatedBodyRefusal(source, '<table><tr><td>Huile d\'olive de Crète</td><td>Récolte en automne</td></tr></table>')).toBeNull();
    expect(translatedBodyRefusal(source, '<table><tr><td>Huile d\'olive de Crète, récolte en automne</td><td></td></tr></table>')).toBe('length_out_of_band');
  });

  it('reads nothing of a template, which the store never shows: not even its title', () => {
    const source = '<p>Feines Olivenöl aus Kreta.</p><template>Mehr</template>';
    expect(translatedBodyRefusal(source, `<p>Huile d'olive fine de Crète.</p><template title="B${c(0x43e)}uteille">Plus</template>`)).toBeNull();
  });
});
