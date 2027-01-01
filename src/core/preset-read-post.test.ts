import { describe, it, expect } from 'vitest';
import { searchPostHeaders } from './preset-read-post.js';

// The guard and the refusal note read a search POST's headers through `searchPostHeaders`: as
// written when every value is text, otherwise none, so neither reads a value the tool would not.
describe('searchPostHeaders', () => {
  it('gives the headers as written when every value is text', () => {
    const headers = { 'Content-Type': 'application/json', Accept: '*/*' };
    expect(searchPostHeaders(headers)).toEqual(headers);
  });

  it.each([
    ['a value in a list', { 'Content-Type': ['application/json'] }],
    ['a number beside a text value', { 'Content-Type': 'application/json', Accept: 1 }],
    ['an object as a value', { 'Content-Type': { type: 'application/json' } }],
    ['null as a value', { 'Content-Type': null }],
    ['headers as a list', [['Content-Type', 'application/json']]],
    ['headers as a list of text', ['application/json']],
    ['no headers', undefined],
    ['null headers', null],
    ['headers as text', 'Content-Type: application/json'],
  ])('gives no headers for %s', (_label, headers) => {
    expect(searchPostHeaders(headers)).toBeUndefined();
  });
});
