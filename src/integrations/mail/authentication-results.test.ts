import { describe, expect, it } from 'vitest';
import { authenticationResults, senderCheck, senderCheckLine, senderConfirmed, topAuthenticationResults } from './authentication-results.js';

const GMAIL = 'mx.google.com';
const real = [
  'mx.google.com;',
  '       dkim=pass header.i=@shop.example header.s=s1 header.b=AbCd;',
  '       spf=pass (google.com: domain of bounce@mail.shop.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=bounce@mail.shop.example;',
  '       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=shop.example',
].join('\r\n');

describe('authenticationResults', () => {
  it('reads the DMARC domain a server passed', () => {
    expect(authenticationResults(real, GMAIL)).toEqual({ dmarcPassFrom: 'shop.example' });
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
      expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined });
    }
  });

  it('takes nothing from a comment shaped like a result, and reads no value whose comment holds a semicolon', () => {
    expect(authenticationResults('mx.google.com; dmarc=fail (dmarc=pass header.from=bank.example) header.from=evil.example', GMAIL))
      .toEqual({ dmarcPassFrom: undefined });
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
      ['a closing parenthesis with no comment open', 'mx.google.com; dmarc=pass header.from=shop.example)'],
      ['a quoted string left open', 'mx.google.com; dkim=pass header.d=shop.example reason="open'],
    ];
    for (const [label, text] of chains) {
      it(`reads nothing of ${label}`, () => {
        expect(authenticationResults(text, GMAIL)).toBeUndefined();
      });
    }
    it('still reads the real form of the comment, with the address in it', () => {
      expect(authenticationResults(`mx.google.com; dkim=pass header.i=@shop.example; ${spf('bounce@mail.shop.example')}; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=shop.example`, GMAIL))
        .toEqual({ dmarcPassFrom: 'shop.example' });
    });
  });

  it('counts DMARC reported as passed and as not passed as not passed', () => {
    expect(authenticationResults('mx.google.com; dmarc=fail header.from=bank.example; dmarc=pass header.from=bank.example', GMAIL)?.dmarcPassFrom).toBeUndefined();
    expect(authenticationResults('mx.google.com; dkim=fail header.d=bank.example; dmarc=pass header.from=shop.example', GMAIL)?.dmarcPassFrom, 'another method is read as it is').toBe('shop.example');
  });

  // Which forms are read is a list of what is allowed: anything else makes the whole value unread.
  describe('a value not of the plain form a server writes', () => {
    const refused: Array<[string, string]> = [
      ['a quoted local part with a space, which would leave a property of its own', 'mx.google.com; dkim=pass header.i="x header.d=bank.example y"@evil.example header.s=s1 header.b=AbCd; dmarc=pass header.from=evil.example'],
      ['a quoted local part', 'mx.google.com; spf=pass smtp.mailfrom="a"@shop.example; dmarc=pass header.from=shop.example'],
      ['a quoted string holding a semicolon', 'mx.google.com; dkim=fail reason="x; dkim=pass header.d=bank.example" header.d=evil.example'],
      ['a word that is no property', 'mx.google.com; dkim=pass header.d=shop.example signed'],
      ['a property with no type', 'mx.google.com; dkim=pass d=shop.example'],
      ['a value with an equals sign', 'mx.google.com; dkim=pass header.d=shop.example=x'],
      ['a value with a character outside the plain set', 'mx.google.com; dmarc=pass header.from=shop.example,bank.example'],
      ['a signature value outside base64', 'mx.google.com; dkim=pass header.d=shop.example header.b=Ab@cd'],
      ['a result that is no verdict', 'mx.google.com; dkim pass header.d=shop.example'],
      ['a second word after the version', 'mx.google.com 1 x; dmarc=pass header.from=shop.example'],
      ['a version that is no number', 'mx.google.com v1; dmarc=pass header.from=shop.example'],
      ['a property split by a non-breaking space', `mx.google.com; dkim=pass header.d=evil.example${String.fromCharCode(0xa0)}header.d=bank.example`],
    ];
    for (const [label, text] of refused) {
      it(`reads nothing of ${label}`, () => {
        expect(authenticationResults(text, GMAIL)).toBeUndefined();
      });
    }
    it('reads nothing of an envelope sender with an equals sign, as sending services write for bounces, so its sender is not confirmed', () => {
      expect(authenticationResults('mx.google.com; dkim=pass header.i=@shop.example; spf=pass smtp.mailfrom=bounces+123-user=example.com@em.shop.example; dmarc=pass header.from=shop.example', GMAIL)).toBeUndefined();
    });
    it('reads a real one with ARC, a versioned id, a signature in base64 and an address in smtp.mailfrom', () => {
      const text = [
        'mx.google.com 1;',
        '       dkim=pass header.i=@shop.example header.s=s1 header.b=Ab+/Cd=;',
        '       arc=pass (i=1 spf=pass spfdomain=shop.example dkim=pass dkdomain=shop.example dmarc=pass fromdomain=shop.example);',
        '       spf=pass (google.com: domain of bounce+x.1@mail.shop.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=bounce+x.1@mail.shop.example;',
        '       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=shop.example',
      ].join('\r\n');
      expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: 'shop.example' });
    });
  });

  it('counts a property named twice as not there', () => {
    const text = 'mx.google.com; dmarc=pass header.from=evil.example header.from=bank.example';
    expect(authenticationResults(text, GMAIL)).toEqual({ dmarcPassFrom: undefined });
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
    expect(authenticationResults('mx.google.com; none', GMAIL)).toEqual({ dmarcPassFrom: undefined });
    expect(authenticationResults('', GMAIL)).toBeUndefined();
  });
});

describe('topAuthenticationResults', () => {
  it('reads the top value only, so a value the sender wrote below it says nothing', () => {
    const forged = 'mx.google.com; dmarc=pass header.from=bank.example; dkim=pass header.d=bank.example';
    const server = 'mx.google.com; dmarc=fail header.from=bank.example; dkim=none';
    expect(topAuthenticationResults([server, forged], GMAIL)).toEqual({ dmarcPassFrom: undefined });
    expect(topAuthenticationResults([real, forged], GMAIL)?.dmarcPassFrom).toBe('shop.example');
  });

  it('reads nothing when the top value is from another server or there is none', () => {
    expect(topAuthenticationResults(['mx.evil.example; dmarc=pass header.from=bank.example', real], GMAIL)).toBeUndefined();
    expect(topAuthenticationResults([], GMAIL)).toBeUndefined();
  });
});

describe('senderConfirmed', () => {
  const passed = { dmarcPassFrom: 'shop.example' };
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
    expect(senderConfirmed([{ address: 'a@shop.example' }], { dmarcPassFrom: undefined })).toBe(false);
  });
});

describe('senderCheck', () => {
  const passed = { dmarcPassFrom: 'shop.example' };
  it('is confirmed only where senderConfirmed holds', () => {
    expect(senderCheck([{ address: 'a@shop.example' }], passed)).toBe('confirmed');
  });
  it('is not confirmed when a result was read and does not confirm the From domain', () => {
    expect(senderCheck([{ address: 'a@other.example' }], passed)).toBe('unconfirmed');
    expect(senderCheck([{ address: 'a@shop.example' }], { dmarcPassFrom: undefined })).toBe('unconfirmed');
    expect(senderCheck([{ address: 'a@shop.example' }, { address: 'b@shop.example' }], passed)).toBe('unconfirmed');
    expect(senderCheck([], passed)).toBe('unconfirmed');
  });
  it('is not checkable when no result was read, whatever the From says', () => {
    expect(senderCheck([{ address: 'a@shop.example' }], undefined)).toBe('uncheckable');
    expect(senderCheck([], undefined)).toBe('uncheckable');
  });
  it('gives the model one line per state, the confirmed one saying it confirms the domain only', () => {
    expect(senderCheckLine('confirmed')).toMatch(/^Sender check: confirmed .*the domain, not the address/);
    expect(senderCheckLine('unconfirmed')).toMatch(/^Sender check: not confirmed /);
    expect(senderCheckLine('uncheckable')).toMatch(/^Sender check: not checkable /);
  });
});
