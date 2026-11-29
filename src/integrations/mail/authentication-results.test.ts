import { describe, expect, it } from 'vitest';
import { authenticationResults, topAuthenticationResults } from './authentication-results.js';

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

  it('takes nothing from a comment, even one shaped like a result', () => {
    const text = 'mx.google.com; dmarc=fail (dmarc=pass header.from=bank.example) header.from=evil.example; dkim=none (; dkim=pass header.d=bank.example )';
    expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
  });

  it('takes nothing from a quoted string, even one holding a semicolon', () => {
    const text = 'mx.google.com; dkim=fail reason="x; dkim=pass header.d=bank.example" header.d=evil.example';
    expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined, dkimPassDomains: [] });
  });

  it('reads every DKIM signature that passed, and none that did not', () => {
    const text = 'mx.google.com; dkim=pass header.d=shop.example; dkim=pass header.i=@esp.example; dkim=fail header.d=bank.example';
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
