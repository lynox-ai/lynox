import { describe, it, expect } from 'vitest';
import { expandFormOf, expandFoundIn, pickExpandRound } from './keyword-expand.js';

const WHERE = { locationCode: 2756, languageCode: 'de' };
const labs = (items: unknown[]) => ({ status_code: 20000, tasks: [{ status_code: 20000, result: [{ items }] }] });

describe('expandFormOf', () => {
  it('builds a further term as a catalog form', () => {
    expect(expandFormOf('keyword_suggestions', '  Duft-Kerze  Rot ', WHERE)).toBe('duft-kerze rot');
  });

  it('drops a web address, also one that would build into plain words', () => {
    for (const t of ['shop.example.com', 'https://acme.myshopify.com/x', 'www.acme.ch']) expect(expandFormOf('keyword_suggestions', t, WHERE)).toBeNull();
  });

  it('drops a search operator, an empty term and anything that is not text', () => {
    for (const t of ['site:acme.ch kerze', '', '   ', 42, null, { keyword: 'x' }]) expect(expandFormOf('keyword_suggestions', t, WHERE)).toBeNull();
  });
});

describe('expandFoundIn', () => {
  it('reads related terms below the seed only, each once, with the highest monthly searches seen', () => {
    const response = labs([
      { depth: 0, keyword_data: { keyword: 'kerze', keyword_info: { search_volume: 1 } } },
      { depth: 1, keyword_data: { keyword: 'Teelicht', keyword_info: { search_volume: 9 } } },
      { depth: 1, keyword_data: { keyword: 'teelicht', keyword_info: { search_volume: 30 } } },
      { depth: 1, keyword_data: { keyword: 'duftkerze', keyword_info: { search_volume: 'many' } } },
    ]);
    expect(expandFoundIn('related_keywords', response, WHERE)).toEqual([
      { form: 'teelicht', searchVolume: 30 },
      { form: 'duftkerze', searchVolume: null },
    ]);
  });

  it('reads the terms of a suggestion or idea list, and nothing from an answer of another shape', () => {
    expect(expandFoundIn('keyword_ideas', labs([{ keyword: 'Lampe Rot', keyword_info: { search_volume: 4 } }]), WHERE)).toEqual([{ form: 'lampe rot', searchVolume: 4 }]);
    expect(expandFoundIn('keyword_ideas', { tasks: 'x' }, WHERE)).toEqual([]);
    expect(expandFoundIn('keyword_ideas', null, WHERE)).toEqual([]);
  });
});

describe('pickExpandRound', () => {
  const base = { perRound: 2, decided: ['kerze', 'lampe'], candidates: [] as string[], sent: new Set<string>(), volume: new Map<string, number | null>() };

  it('sends the decided terms first, in the card\'s order', () => {
    expect(pickExpandRound({ ...base, rule: 'top_volume', perRound: 1 })).toEqual(['kerze']);
    expect(pickExpandRound({ ...base, rule: 'top_volume', sent: new Set(['kerze']), candidates: ['zz'], volume: new Map([['zz', 5]]) })).toEqual(['lampe', 'zz']);
  });

  it('picks candidates by monthly searches, unknown last, a tie in canonical order', () => {
    const volume = new Map<string, number | null>([['b', 10], ['a', 10], ['c', 99], ['d', null]]);
    expect(pickExpandRound({ ...base, rule: 'top_volume', perRound: 3, sent: new Set(['kerze', 'lampe']), candidates: ['d', 'b', 'a', 'c'], volume })).toEqual(['c', 'a', 'b']);
  });

  it('under word_match takes only candidates sharing a word with a decided term, however much the others are searched', () => {
    const volume = new Map<string, number | null>([['teelicht', 1e9], ['kerze weiss', 1], ['duft-lampe', 1]]);
    expect(pickExpandRound({ ...base, rule: 'word_match', perRound: 5, sent: new Set(['kerze', 'lampe']), candidates: ['teelicht', 'kerze weiss', 'duft-lampe'], volume })).toEqual(['duft-lampe', 'kerze weiss']);
  });

  it('gives nothing once every term was sent', () => {
    expect(pickExpandRound({ ...base, rule: 'top_volume', sent: new Set(['kerze', 'lampe', 'x']), candidates: ['x'] })).toEqual([]);
  });
});
