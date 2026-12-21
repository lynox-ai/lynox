import { describe, it, expect } from 'vitest';
import { namesPrice } from './translation-price.js';
import { bodyNamesPrice, textNamesPrice, translatedBodyPasses, translatedBodyRefusal, translationRefusal } from './bulk-translation-checks.js';

describe('namesPrice', () => {
  // Every word of the list, written out: one dropped from it is found here.
  it.each([
    'CHF', 'Fr', 'sFr', 'Frs', 'Franken', 'franc', 'francs', 'franchi', 'EUR', 'Euro', 'euros', 'USD', 'Dollar', 'dollars',
    'dollaro', 'dollari', 'GBP', 'JPY', 'CAD', 'AUD', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK',
  ])('sees %s as a word, on a number and on either side of it', (word) => {
    for (const text of [`Preis ${word} 49`, `Preis 49 ${word}`, `Preis ${word}49`, `Preis 49${word}.`, `(${word.toUpperCase()})`]) expect(namesPrice(text)).toBe(true);
  });

  it.each(['€', '$', '£', '¥', '₹', '₺', '\u20a8', '＄'])('sees the sign %s, listed nowhere', (sign) => {
    expect(namesPrice(`Tasse ${sign} 9`)).toBe(true);
    expect(namesPrice(`Tasse 9${sign}`)).toBe(true);
  });

  it.each(['49.–', '49.-', '49,-', '49,--', '49.—', '49.\u2212', '49.\u2011', 'Nur 49.–, solange Vorrat', '–.50', 'Porto -.50'])('sees the price dash of "%s"', (text) => {
    expect(namesPrice(text)).toBe(true);
  });

  it.each(['Grösse 38–40', 'Grösse 38 – rot', 'Grösse 38- rot', '12-teilig', 'Modell 5.-7', 'Seite 3 – 5', 'Version 1.2-3', 'Rot -.5'])('sees no price dash in "%s"', (text) => {
    expect(namesPrice(text)).toBe(false);
  });

  it('sees a currency an unshown character parts or an accent dresses', () => {
    expect(namesPrice('C\u00adHF 49')).toBe(true);
    expect(namesPrice('CH\u200bF 49')).toBe(true);
    expect(namesPrice('ＣＨＦ 49')).toBe(true);
  });

  it('is coarse: a weekday and a product name are left out too', () => {
    expect(namesPrice('Mo–Fr 9–18 Uhr')).toBe(true);
    expect(namesPrice('Adapter Euro')).toBe(true);
  });

  it.each(['Olivenöl 500 ml', 'Europa', 'Frankfurter Kranz', 'Frisch', 'Livre de cuisine, 240 pages', 'Lot de 2 couronnes de l’Avent'])('sees none in "%s"', (text) => {
    expect(namesPrice(text)).toBe(false);
  });
});

describe('a translation of a text that names a price', () => {
  it.each(['title', 'product_type', 'meta_title', 'meta_description'] as const)('is refused for %s, also where it states the price as the source does', (key) => {
    expect(translationRefusal(key, 'Tasse CHF 49', 'Tasse CHF 49')).toBe('price');
    expect(translationRefusal(key, 'Tasse 49.–', 'Tasse 49.–')).toBe('price');
  });

  it('is refused where only one of the two names it', () => {
    expect(translationRefusal('title', 'Tasse, Preis in CHF', 'Tasse, prix fixe')).toBe('price');
    expect(translationRefusal('title', 'Tasse, Festpreis', 'Tasse, prix en CHF')).toBe('price');
  });

  it('keeps the reason of another check', () => {
    expect(translationRefusal('title', 'Tasse CHF 49', 'Tasse CHF 59')).toBe('new_number');
  });

  it('reads character references decoded', () => {
    expect(textNamesPrice('Tasse &euro; 9')).toBe(true);
    expect(textNamesPrice('Tasse C&#72;F 9')).toBe(true);
    expect(textNamesPrice('Tasse &amp; Teller')).toBe(false);
  });
});

describe('a translated description that names a price', () => {
  it('is refused, and does not pass when the write is minted', () => {
    const source = '<p>Eine Tasse für CHF 49.</p>';
    const target = '<p>Une tasse pour CHF 49.</p>';
    expect(translatedBodyRefusal(source, target)).toBe('price');
    expect(translatedBodyPasses(source, target)).toBe(false);
    expect(translatedBodyRefusal('<p>Eine Tasse.</p>', '<p>Une tasse.</p>')).toBeNull();
  });

  it('is refused where only one of the two names it', () => {
    expect(translatedBodyRefusal('<p>Tasse, Preis in CHF</p>', '<p>Tasse, prix fixe</p>')).toBe('price');
    expect(translatedBodyRefusal('<p>Tasse, Festpreis</p>', '<p>Tasse, prix en CHF</p>')).toBe('price');
  });

  it.each([
    ['a table cell', '<table><tr><td>49</td><td>CHF</td></tr></table>'],
    ['markup inside the word', '<p>C<b>HF</b> 49</p>'],
    ['a dash parted from its number by markup', '<p><b>49.</b>–</p>'],
    ['a line break before other text', '<p>Preis CHF<br>Lieferung</p>'],
    ['a reference', '<p>Preis &euro; 9</p>'],
    ['an alt text', '<p><img src="a.jpg" alt="Tasse CHF 9"></p>'],
    ['a title attribute', '<p title="nur 9.–">Tasse</p>'],
  ])('is seen in %s', (_where, html) => {
    expect(bodyNamesPrice(html)).toBe(true);
  });

  it('is not seen in an address or a tag', () => {
    expect(bodyNamesPrice('<p class="chf"><a href="https://acme.myshopify.com/pages/chf-49">Tasse</a></p>')).toBe(false);
  });
});
