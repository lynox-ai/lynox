import { describe, it, expect } from 'vitest';
import { CLAIM_STEMS, CLAIM_UNIT, claimIdsOf, claimWordsIn } from './bulk-claim-words.js';
import { placesOf, sourceTokensOf, targetUnsourced, unsourcedCount } from './bulk-unsourced.js';

/** The marked words of a field, as the text has them. */
function marked(text: string, f: { spans: [number, number][] } | undefined): string[] {
  return (f?.spans ?? []).map(([a, b]) => text.slice(a, b));
}

describe('claimIdsOf', () => {
  it('names each stem by every one of its forms, in either case and with a hyphen inside', () => {
    for (const stem of CLAIM_STEMS) {
      for (const form of stem.forms) {
        expect(claimIdsOf(form), `${stem.id}: ${form}`).toContain(stem.id);
        expect(claimIdsOf(form.toUpperCase()), `${stem.id}: ${form} upper`).toContain(stem.id);
        if (form.length > 2) {
          const hyphened = `${form.slice(0, 2)}-${form.slice(2)}`;
          expect(claimIdsOf(hyphened), `${stem.id}: ${hyphened}`).toContain(stem.id);
        }
      }
    }
  });

  it('reads an inflected word by the stem it starts with', () => {
    expect(claimIdsOf('hochwertiger')).toEqual(['premium']);
    expect(claimIdsOf('Hochwertigen')).toEqual(['premium']);
    expect(claimIdsOf('nachhaltige')).toEqual(['sustainable']);
    expect(claimIdsOf('waterproofed')).toEqual(['waterproof']);
  });

  it('reads a compound by each stem inside it that may stand there', () => {
    expect(claimIdsOf('Bio-Baumwolle')).toEqual(['organic', 'cotton']);
    expect(claimIdsOf('Edelstahlbecher')).toEqual(['stainless_steel']);
    expect(claimIdsOf('federleicht')).toEqual(['lightweight']);
    expect(claimIdsOf('Trinkglas')).toEqual(['glass']);
    expect(claimIdsOf('Rindsleder')).toEqual(['leather']);
  });

  it('reads a short form only at the start of a word', () => {
    // `bio`, `öko` and `eco` are shorter than a form that may stand inside a word.
    expect(claimIdsOf('Mikrobiom')).toEqual([]);
    expect(claimIdsOf('Teleskop')).toEqual([]);
    expect(claimIdsOf('Bioladen')).toEqual(['organic']);
  });

  it('does not read a word that only contains a form by chance', () => {
    expect(claimIdsOf('vielleicht')).toEqual([]);
    expect(claimIdsOf('erleichtert')).toEqual([]);
    expect(claimIdsOf('Erleichterung')).toEqual([]);
    expect(claimIdsOf('federleichter')).toEqual(['lightweight']);
    expect(claimIdsOf('vergleicht')).toEqual([]);
    expect(claimIdsOf('Leichtsinn')).toEqual([]);
    expect(claimIdsOf('Baumwolle')).toEqual(['cotton']);
    expect(claimIdsOf('Glasur')).toEqual([]);
    expect(claimIdsOf('ökonomisch')).toEqual([]);
    expect(claimIdsOf('economy')).toEqual([]);
    expect(claimIdsOf('Biografie')).toEqual([]);
    expect(claimIdsOf('plastikfrei')).toEqual(['plastic_free']);
    // Measured on real product texts: these were the words found by chance.
    expect(claimIdsOf('kleinen')).toEqual([]);
    expect(claimIdsOf('kristallinen')).toEqual([]);
    expect(claimIdsOf('Leinentuch')).toEqual(['linen']);
    expect(claimIdsOf('wollen')).toEqual([]);
    expect(claimIdsOf('Schafschurwolle')).toEqual(['wool']);
    expect(claimIdsOf('kinderleicht')).toEqual([]);
    // "leicht" alone says "easy" as often as "light": not read.
    expect(claimIdsOf('leicht')).toEqual([]);
    expect(claimIdsOf('leichte')).toEqual([]);
    expect(claimIdsOf('Brassica')).toEqual([]);
    // A language's name is no origin: "Anleitung in Deutsch, Französisch, Italienisch".
    for (const w of ['Französisch', 'Italienisch', 'japanisch', 'French', 'Italian', 'Deutsch', 'Englisch']) expect(claimIdsOf(w), w).toEqual([]);
    expect(claimIdsOf('Italien')).toEqual(['italy']);
    expect(claimIdsOf('Frankreich')).toEqual(['france']);
  });

  it('reads no word that is on no stem', () => {
    for (const w of ['Kanne', 'blau', 'Becher', 'schön', 'praktisch', 'Liter', 'cup', 'blue']) expect(claimIdsOf(w), w).toEqual([]);
  });
});

describe('claimWordsIn', () => {
  it('names each claim word where it stands, the whole word with its hyphen, once per stem', () => {
    const text = 'Ein hochwertiger Becher aus Bio-Baumwolle.';
    const found = claimWordsIn(text);
    expect(found.map((t) => [t.value, t.unit, text.slice(t.start, t.end)])).toEqual([
      ['premium', CLAIM_UNIT, 'hochwertiger'],
      ['organic', CLAIM_UNIT, 'Bio-Baumwolle'],
      ['cotton', CLAIM_UNIT, 'Bio-Baumwolle'],
    ]);
  });

  it('reads a word in markup as the page shows it, at its place in the raw text', () => {
    const text = '<p>Aus <b>Edel&shy;stahl</b></p>';
    const words = placesOf(text, true).filter((t) => t.unit === CLAIM_UNIT);
    // A tag reads as a blank, so "Edel" and "stahl" are two words, and neither is on a stem.
    expect(words).toEqual([]);
    const plain = '<p>Aus <b>Edelstahl</b>, 1&nbsp;l</p>';
    const found = placesOf(plain, true);
    expect(found.map((t) => plain.slice(t.start, t.end))).toEqual(['Edelstahl', '1&nbsp;l']);
  });
});

describe('a claim word in the new text', () => {
  it('is marked when neither the before-image nor the read carries its stem in any form', () => {
    const after = 'Hochwertiger Becher, spülmaschinenfest.';
    const [f] = targetUnsourced('Becher', after, []);
    expect(marked(after, f)).toEqual(['Hochwertiger', 'spülmaschinenfest']);
    expect(f!.words).toEqual(f!.spans);
    expect(f!.claims).toEqual(['dishwasher_safe|#w', 'premium|#w']);
    expect(unsourcedCount([f!])).toBe(2);
  });

  it('is not marked where the run kept no read, while a number there still is', () => {
    const after = 'Hochwertiger Becher, 300 ml.';
    const [f] = targetUnsourced('Becher', after, null);
    expect(f!.claims).toEqual(['300|ml']);
    expect(marked(after, f)).toEqual(['300 ml']);
    expect(f!.words).toBeUndefined();
  });

  it('names a word apart from a number, and a word of two stems at one place once', () => {
    const after = 'Shirt aus Bio-Baumwolle, 200 g.';
    const [f] = targetUnsourced('Shirt', after, []);
    expect(marked(after, f)).toEqual(['Bio-Baumwolle', '200 g']);
    expect(f!.words!.map(([a, b]) => after.slice(a, b))).toEqual(['Bio-Baumwolle']);
    expect(f!.claims).toEqual(['200|g', 'cotton|#w', 'organic|#w']);
    expect(unsourcedCount([f!])).toBe(3);
  });

  it('is not marked when the read carries the stem in another form', () => {
    // The read says "hochwertige", the new text "hochwertiger": the same stem.
    const source = sourceTokensOf({ description: 'Eine hochwertige Verarbeitung.' });
    expect(source).toEqual(['premium|#w']);
    expect(targetUnsourced('Becher', 'Hochwertiger Becher.', source)).toEqual([]);
  });

  it('is not marked when the before-image carries the stem in another form', () => {
    expect(targetUnsourced({ title: 'Becher, nachhaltig' }, { title: 'Nachhaltiger Becher' }, [])).toEqual([]);
  });

  it('is carried across languages by its stem: "Baumwolle" read carries "cotton" written', () => {
    const source = sourceTokensOf({ attributes: [{ name: 'Material', options: ['Baumwolle'] }] });
    expect(targetUnsourced('Shirt', 'Cotton shirt', source)).toEqual([]);
  });

  it('marks a compound for the stem nothing carries, and not for the one the read carries', () => {
    const source = sourceTokensOf({ material: 'Baumwolle' });
    const after = 'Shirt aus Bio-Baumwolle';
    const [f] = targetUnsourced('Shirt', after, source);
    expect(f!.claims).toEqual(['organic|#w']);
    expect(marked(after, f)).toEqual(['Bio-Baumwolle']);
  });

  it('is carried by a word of a tag or a type the read holds, never by a field name', () => {
    expect(targetUnsourced('Becher', 'Veganer Becher', sourceTokensOf({ tags: ['vegan'] }))).toEqual([]);
    expect(marked('Veganer Becher', targetUnsourced('Becher', 'Veganer Becher', sourceTokensOf({ vegan: true }))[0])).toEqual(['Veganer']);
  });
});
