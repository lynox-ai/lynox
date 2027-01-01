import { describe, expect, it } from 'vitest';
import { bexioContactSearchBody, bexioContactsWithAddress } from './bexio-contact.js';

describe('bexioContactSearchBody', () => {
  it('is the normalized address as the one criterion, compared with `=`', () => {
    expect(bexioContactSearchBody('mail', ' Max@Kunde.Example. ')).toBe('[{"field":"mail","value":"max@kunde.example","criteria":"="}]');
    expect(bexioContactSearchBody('mail_second', 'max@kunde.example')).toBe('[{"field":"mail_second","value":"max@kunde.example","criteria":"="}]');
  });
  it('carries nothing of a value that is not an address', () => {
    for (const raw of ['', 'no-at', 'a b@kunde.example']) expect(bexioContactSearchBody('mail', raw), raw).toBeNull();
  });
  it('keeps an address that looks like more criteria one value', () => {
    const body = bexioContactSearchBody('mail', '"},{"field":"name_1@x.example');
    expect(JSON.parse(body!)).toEqual([{ field: 'mail', value: '"},{"field":"name_1@x.example', criteria: '=' }]);
  });
});

describe('bexioContactsWithAddress', () => {
  it('names the contacts whose mail or second mail is the address, whole, first name before name', () => {
    expect(bexioContactsWithAddress('max@kunde.example', [
      { name_1: 'Muster', name_2: 'Max', mail: 'MAX@Kunde.example' },
      { name_1: 'Kunde AG', name_2: null, mail: 'info@kunde.example', mail_second: 'max@kunde.example' },
      { name_1: 'Lookalike', mail: 'max@kunde.example.evil' },
      { name_1: 'Prefix', mail: 'xmax@kunde.example' },
    ])).toEqual(['Max Muster', 'Kunde AG']);
  });
  it('is empty for an answer with no such contact', () => {
    expect(bexioContactsWithAddress('max@kunde.example', [])).toEqual([]);
  });
  it('cuts a long name', () => {
    const [name] = bexioContactsWithAddress('max@kunde.example', [{ name_1: 'x'.repeat(200), mail: 'max@kunde.example' }])!;
    expect([...name!].length).toBe(80);
    expect(name!.endsWith('…')).toBe(true);
  });
  it('does not read an answer that is not a list of objects, or a matching contact without a showable name', () => {
    for (const answer of [{}, null, 'x', [1], [[]], [{ name_1: '', mail: 'max@kunde.example' }], [{ name_1: 'A\nB', mail: 'max@kunde.example' }], [{ name_1: 'A\u200bB', mail: 'max@kunde.example' }]]) {
      expect(bexioContactsWithAddress('max@kunde.example', answer), JSON.stringify(answer)).toBeNull();
    }
  });
  it('reads nothing for a wanted value that is not an address', () => {
    expect(bexioContactsWithAddress('nope', [{ name_1: 'A', mail: 'nope' }])).toBeNull();
  });
});
