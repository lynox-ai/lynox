import { describe, it, expect } from 'vitest';
import { numbersIn, sourceTokensOf, targetUnsourced, unsourcedCount, SOURCE_TOKENS_MAX, UNSOURCED_SPANS_MAX } from './bulk-unsourced.js';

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

describe('sourceTokensOf', () => {
  it('reads every field of the read, nested ones, markup, and JSON numbers', () => {
    const read = {
      title: 'Kanne 1,3 l',
      descriptionHtml: '<p>Aus Glas, <b>20</b>&nbsp;cm hoch</p>',
      tags: ['750 ml'],
      dimensions: { length: '40', weight: 2 },
    };
    expect(sourceTokensOf(read)).toEqual(['1.3|l', '20|cm', '2|', '40|', '750|ml']);
  });

  it('keeps at most SOURCE_TOKENS_MAX tokens', () => {
    const many = Array.from({ length: SOURCE_TOKENS_MAX + 50 }, (_, i) => `${String(i)} cm`).join(' ');
    expect(sourceTokensOf({ d: many })).toHaveLength(SOURCE_TOKENS_MAX);
  });
});

describe('targetUnsourced', () => {
  it('marks a measure the new text states that neither the before-image nor the read carries', () => {
    const prior = { seo_description: 'Eine Kanne aus Glas.' };
    const after = { seo_description: 'Eine Kanne aus Glas, 1,5 l, 30 cm hoch.' };
    const out = targetUnsourced(prior, after, ['30|cm']);
    expect(out).toEqual([{ field: 'seo_description', spans: [[21, 26]], claims: ['1.5|l'] }]);
    expect(unsourcedCount(out)).toBe(1);
  });

  it('counter: marks nothing where every number of the new text stands in the source, in another spelling too', () => {
    const prior = { title: 'Kanne 1.5 l' };
    const after = { title: 'Kanne 1,5 Liter', body: 'Mit 750 ml Becher, 40 cm' };
    // 750 ml read in the tags, 40 without its unit in the data: both carried.
    expect(targetUnsourced(prior, after, ['40|', '750|ml'])).toEqual([]);
  });

  it('marks a number only the read could carry when the run kept no read', () => {
    const out = targetUnsourced({ t: 'Kanne' }, { t: 'Kanne, 750 ml' }, null);
    expect(out.map((f) => f.claims)).toEqual([['750|ml']]);
  });

  it('marks every place a claim stands, repeated ones too, and counts it once', () => {
    const out = targetUnsourced({ d: 'x' }, { d: '5 l hier, 5 l dort' }, []);
    expect(out[0]!.spans).toEqual([[0, 3], [10, 13]]);
    expect(unsourcedCount(out)).toBe(1);
  });

  it('cuts the places, never the count', () => {
    const text = Array.from({ length: UNSOURCED_SPANS_MAX + 10 }, (_, i) => `${String(i)} cm`).join(', ');
    const out = targetUnsourced({ d: 'x' }, { d: `Masse: ${text}` }, []);
    expect(out[0]!.spans).toHaveLength(UNSOURCED_SPANS_MAX);
    expect(unsourcedCount(out)).toBe(UNSOURCED_SPANS_MAX + 10);
  });

  it('reads an HTML field as the page shows it: a reference counts, a tag does not hold a place', () => {
    const out = targetUnsourced({ d: '<p>x</p>' }, { d: '<p width="80">Nur &#53; l</p>' }, [], ['d']);
    // `&#53; l` is a 5 l a reader sees: counted, though it stands where no plain digit marks it.
    expect(out[0]!.claims).toEqual(['5|l', '80|']);
    expect(out[0]!.spans).toEqual([]);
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
