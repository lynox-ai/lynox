import { describe, expect, it } from 'vitest';
import { authenticationResults, listConfirmed, senderConfirmed, topAuthenticationResults } from './authentication-results.js';
import { TWO_LABEL_SUFFIXES } from './triage/rules.js';

const GMAIL = 'mx.google.com';
const real = [
  'mx.google.com;',
  '       dkim=pass header.i=@shop.example header.s=s1 header.b=AbCd;',
  '       spf=pass (google.com: domain of bounce@mail.shop.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=bounce@mail.shop.example;',
  '       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=shop.example',
].join('\r\n');

describe('authenticationResults', () => {
  it('reads the DMARC domain and the DKIM signing domains a server passed', () => {
    expect(authenticationResults(real, GMAIL)).toEqual({ dmarcPassFrom: 'shop.example', dkimPassDomains: ['shop.example'] });
  });

  it('reads nothing from a value another server wrote', () => {
    expect(authenticationResults(real.replace('mx.google.com;', 'mx.evil.example;'), GMAIL)).toBeUndefined();
    expect(authenticationResults(real.replace('mx.google.com;', 'mx.google.com.evil.example;'), GMAIL)).toBeUndefined();
  });

  it('reads the authserv-id with a version after it, and in any case', () => {
    expect(authenticationResults(real.replace('mx.google.com;', 'MX.Google.com 1;'), GMAIL)?.dmarcPassFrom).toBe('shop.example');
  });

  it('counts only a pass, not fail, none, neutral or a softfail', () => {
    for (const verdict of ['fail', 'softfail', 'none', 'neutral', 'temperror', 'permerror', 'policy']) {
      const text = `mx.google.com; dkim=${verdict} header.d=shop.example; dmarc=${verdict} header.from=shop.example`;
      expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
    }
  });

  it('takes nothing from a comment shaped like a result, and reads no value whose comment holds a semicolon', () => {
    expect(authenticationResults('mx.google.com; dmarc=fail (dmarc=pass header.from=bank.example) header.from=evil.example', GMAIL))
      .toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
    expect(authenticationResults('mx.google.com; dkim=none (; dkim=pass header.d=bank.example )', GMAIL)).toBeUndefined();
  });

  // The server writes the envelope sender into its own SPF comment, and the sender chooses it. RFC
  // 5322 reads a quote inside a comment as a plain character, so a chosen address can close the
  // comment and stand as a result of its own: such a value is not read at all.
  describe('a sender\'s text in the server\'s comment', () => {
    const spf = (mailFrom: string) => `spf=pass (google.com: domain of ${mailFrom} designates 192.0.2.1 as permitted sender) smtp.mailfrom=${mailFrom}`;
    const chains: Array<[string, string]> = [
      ['a quoted address that closes the comment and adds a DKIM pass', `mx.google.com; dkim=none; ${spf('"a);dkim=pass header.d=shop.example;x"@attacker.example')}; dmarc=fail (p=NONE) header.from=attacker.example`],
      ['a quoted address that adds a DMARC pass beside the real fail', `mx.google.com; dkim=none; ${spf('"a);dmarc=pass header.from=bank.example;x"@attacker.example')}; dmarc=fail (p=NONE) header.from=bank.example`],
      ['an unquoted address that closes and reopens the comment', `mx.google.com; dkim=none; ${spf('a);dkim=pass header.d=shop.example;(x@attacker.example')}; dmarc=fail (p=NONE) header.from=attacker.example`],
      ['a backslash that hides a closing parenthesis', 'mx.google.com; spf=pass (google.com: domain of a\\);dkim=pass header.d=shop.example;@attacker.example) smtp.mailfrom=x@attacker.example'],
      ['a parenthesis in a quoted string', 'mx.google.com; dkim=pass header.d=shop.example reason="a)"'],
      ['a comment left open', 'mx.google.com; dkim=pass header.d=shop.example (open'],
      ['a quoted string left open', 'mx.google.com; dkim=pass header.d=shop.example reason="open'],
    ];
    for (const [label, text] of chains) {
      it(`reads nothing of ${label}`, () => {
        expect(authenticationResults(text, GMAIL)).toBeUndefined();
      });
    }
    it('still reads the real form of the comment, with the address in it', () => {
      expect(authenticationResults(`mx.google.com; dkim=pass header.i=@shop.example; ${spf('bounce@mail.shop.example')}; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=shop.example`, GMAIL))
        .toEqual({ dmarcPassFrom: 'shop.example', dkimPassDomains: ['shop.example'] });
    });
  });

  it('counts a method reported as passed and as not passed as not passed', () => {
    expect(authenticationResults('mx.google.com; dmarc=fail header.from=bank.example; dmarc=pass header.from=bank.example', GMAIL)?.dmarcPassFrom).toBeUndefined();
    expect(authenticationResults('mx.google.com; dkim=none; dkim=pass header.d=bank.example', GMAIL)?.dkimPassDomains).toEqual([]);
    expect(authenticationResults('mx.google.com; dkim=fail header.d=bank.example; dmarc=pass header.from=shop.example', GMAIL)?.dmarcPassFrom, 'another method is read as it is').toBe('shop.example');
  });

  it('takes nothing from a quoted string, even one holding a semicolon', () => {
    const text = 'mx.google.com; dkim=fail reason="x; dkim=pass header.d=bank.example" header.d=evil.example';
    expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
  });

  it('reads every DKIM signature that passed', () => {
    const text = 'mx.google.com; dkim=pass header.d=shop.example; dkim=pass header.i=@esp.example';
    expect(authenticationResults(text, GMAIL)?.dkimPassDomains).toEqual(['shop.example', 'esp.example']);
  });

  it('counts a property named twice as not there', () => {
    const text = 'mx.google.com; dmarc=pass header.from=evil.example header.from=bank.example; dkim=pass header.d=evil.example header.d=bank.example';
    expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
  });

  it('counts two DMARC passes for different domains as no pass, and for one domain as that pass', () => {
    expect(authenticationResults('mx.google.com; dmarc=pass header.from=a.example; dmarc=pass header.from=b.example', GMAIL)?.dmarcPassFrom).toBeUndefined();
    expect(authenticationResults('mx.google.com; dmarc=pass header.from=a.example; dmarc=pass header.from=A.example', GMAIL)?.dmarcPassFrom).toBe('a.example');
  });

  it('takes no domain that is not a host name', () => {
    for (const from of ['bank', '"bank example"', 'bank..example', '-bank.example', 'bank.example\u200b']) {
      expect(authenticationResults(`mx.google.com; dmarc=pass header.from=${from}`, GMAIL)?.dmarcPassFrom).toBeUndefined();
    }
  });

  it('reads no value longer than a server writes', () => {
    expect(authenticationResults(`${real};${' '.repeat(9000)}`, GMAIL)).toBeUndefined();
  });

  it('reads a value with no result as no pass', () => {
    expect(authenticationResults('mx.google.com; none', GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
    expect(authenticationResults('', GMAIL)).toBeUndefined();
  });
});

describe('topAuthenticationResults', () => {
  it('reads the top value only, so a value the sender wrote below it says nothing', () => {
    const forged = 'mx.google.com; dmarc=pass header.from=bank.example; dkim=pass header.d=bank.example';
    const server = 'mx.google.com; dmarc=fail header.from=bank.example; dkim=none';
    expect(topAuthenticationResults([server, forged], GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
    expect(topAuthenticationResults([real, forged], GMAIL)?.dmarcPassFrom).toBe('shop.example');
  });

  it('reads nothing when the top value is from another server or there is none', () => {
    expect(topAuthenticationResults(['mx.evil.example; dmarc=pass header.from=bank.example', real], GMAIL)).toBeUndefined();
    expect(topAuthenticationResults([], GMAIL)).toBeUndefined();
  });
});

describe('senderConfirmed', () => {
  const passed = { dmarcPassFrom: 'shop.example', dkimPassDomains: [] };
  it('confirms the one From address of the domain DMARC passed for, in any case', () => {
    expect(senderConfirmed([{ address: 'Rechnung@Shop.Example' }], passed)).toBe(true);
  });
  it('confirms no other domain, no subdomain and no parent of it', () => {
    for (const address of ['a@other.example', 'a@mail.shop.example', 'a@example', 'a@hop.example']) {
      expect(senderConfirmed([{ address }], passed), address).toBe(false);
    }
  });
  it('confirms nothing for several From addresses, none, or no result read', () => {
    expect(senderConfirmed([{ address: 'a@shop.example' }, { address: 'b@shop.example' }], passed)).toBe(false);
    expect(senderConfirmed([], passed)).toBe(false);
    expect(senderConfirmed([{ address: 'a@shop.example' }], undefined)).toBe(false);
    expect(senderConfirmed([{ address: 'a@shop.example' }], { dmarcPassFrom: undefined, dkimPassDomains: ['shop.example'] })).toBe(false);
  });
});

describe('listConfirmed', () => {
  const signed = (...dkimPassDomains: string[]) => ({ dmarcPassFrom: undefined, dkimPassDomains });
  it('confirms a list-id signed by its own domain or a parent of it, in any case', () => {
    expect(listConfirmed('news.shop.example', signed('news.shop.example'), TWO_LABEL_SUFFIXES)).toBe(true);
    expect(listConfirmed('News.Shop.EXAMPLE', signed('shop.example'), TWO_LABEL_SUFFIXES)).toBe(true);
  });
  it('confirms no list-id that only ends in the signer as text, nor a child of the list', () => {
    expect(listConfirmed('news.shop.example', signed('hop.example'), TWO_LABEL_SUFFIXES)).toBe(false);
    expect(listConfirmed('news.shop.example', signed('a.news.shop.example'), TWO_LABEL_SUFFIXES)).toBe(false);
  });
  it('confirms nothing signed by a public suffix', () => {
    expect(listConfirmed('news.shop.co.uk', signed('co.uk'), TWO_LABEL_SUFFIXES)).toBe(false);
    expect(listConfirmed('news.shop.co.uk', signed('shop.co.uk'), TWO_LABEL_SUFFIXES)).toBe(true);
  });
  it('confirms nothing without a list-id or a result', () => {
    expect(listConfirmed(undefined, signed('shop.example'), TWO_LABEL_SUFFIXES)).toBe(false);
    expect(listConfirmed('news.shop.example', undefined, TWO_LABEL_SUFFIXES)).toBe(false);
  });
});
