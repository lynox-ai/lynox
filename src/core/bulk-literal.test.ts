import { describe, it, expect } from 'vitest';
import { numberOfToken, standsInContext } from './bulk-literal.js';

describe('standsInContext — a literal field\'s value against the context the judge read', () => {
  const ctx = {
    title: 'Snowboard Pro 158',
    descriptionHtml: '<p>Kern aus <strong>Eschenholz</strong>, Farbe: Mitternachtsblau.</p><p>Gewicht 2,5 kg</p><script>var x = "Titan";</script>',
    tags: ['winter', 'Freeride'],
  };

  it('finds a text in the context case and whitespace aside, with its markup removed', () => {
    expect(standsInContext('eschenholz', ctx)).toBe(true);
    expect(standsInContext('Mitternachtsblau', ctx)).toBe(true);
    expect(standsInContext('freeride', ctx)).toBe(true);
    expect(standsInContext('Snowboard  Pro', ctx)).toBe(true);
  });

  it('does not find a text inside a longer word, in a script, or not in the context at all', () => {
    expect(standsInContext('Eschen', ctx)).toBe(false);
    expect(standsInContext('Titan', ctx)).toBe(false);
    expect(standsInContext('Carbon', ctx)).toBe(false);
    expect(standsInContext('', ctx)).toBe(false);
  });

  it('finds a number as the same value, with a decimal comma or point', () => {
    expect(standsInContext(2.5, ctx)).toBe(true);
    expect(standsInContext(158, ctx)).toBe(true);
    expect(standsInContext(2.6, ctx)).toBe(false);
    expect(standsInContext(25, ctx)).toBe(false);
  });

  it('takes a thousands group for nothing: "1.000" or "1,000" in the context covers neither 1, 1.0 nor 1000', () => {
    for (const written of ['Länge 1.000 mm', 'length 1,000 mm']) {
      const c = { descriptionHtml: written };
      expect(standsInContext(1, c)).toBe(false);
      expect(standsInContext(1.0, c)).toBe(false);
      expect(standsInContext(1000, c)).toBe(false);
    }
    expect(standsInContext(1000, { descriptionHtml: 'Länge 1000 mm' })).toBe(true);
    expect(standsInContext(1.25, { descriptionHtml: 'Länge 1,25 m' })).toBe(true);
  });

  it('reads no number out of a longer run of digits and separators', () => {
    expect(standsInContext(234.5, { descriptionHtml: 'Preis 1.234,5' })).toBe(false);
    expect(standsInContext(1, { descriptionHtml: 'Version 1.2.3' })).toBe(false);
    expect(standsInContext(2, { descriptionHtml: 'Version 1.2.3' })).toBe(false);
  });

  it('never finds a boolean, an object or a value that is not finite', () => {
    expect(standsInContext(true, { descriptionHtml: 'true' })).toBe(false);
    expect(standsInContext({ a: 1 }, { descriptionHtml: '1' })).toBe(false);
    expect(standsInContext(Number.NaN, { descriptionHtml: 'NaN' })).toBe(false);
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
    expect(numberOfToken('abc')).toBeNull();
  });
});
