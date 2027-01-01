import { describe, it, expect } from 'vitest';
import { PRESET_WRITE_CONTEXT, WriteContextRefused, bexioSendRecipient, bexioWriteSends, sumOfPositions, type PresetRead } from './preset-write-context.js';
import { UnknownSendTargetError } from './send-target.js';

/**
 * What the question before a bexio write shows, from readings of the account: the document,
 * the recipient by name, the amount. A fake account answers the readings; `reads` records
 * every path asked for.
 */

const ACCOUNT: Record<string, Record<string, unknown>> = {
  '/2.0/contact/17': { id: 17, name_1: 'Muster AG', name_2: '' },
  '/3.0/currencies/1': { id: 1, name: 'CHF', round_factor: 0.05 },
  '/2.0/kb_invoice/7': {
    id: 7, document_nr: 'RE-00042', contact_address: 'Muster AG\nMusterstrasse 15\n8640 Rapperswil',
    total: '19.150000', total_remaining_payments: '4.150000', currency_id: 1,
  },
  '/2.0/kb_offer/8': { id: 8, document_nr: 'AN-00008', contact_address: 'Muster AG', total: '250.000000', currency_id: 1 },
};

function account(): { read: PresetRead; reads: string[] } {
  const reads: string[] = [];
  const read: PresetRead = async (path) => {
    reads.push(path);
    const found = ACCOUNT[path];
    if (found === undefined) throw new WriteContextRefused(`reading ${path} answered 404`);
    return found;
  };
  return { read, reads };
}

const bexio = PRESET_WRITE_CONTEXT['bexio']!;
const at = (path: string): URL => new URL(`https://api.bexio.com${path}`);

describe('the question before a bexio write shows what it changes', () => {
  it('a new invoice: the recipient by name, and the sum of its positions with the currency', async () => {
    const { read, reads } = account();
    const body = JSON.stringify({
      contact_id: 17, currency_id: 1, positions: [
        { type: 'KbPositionCustom', amount: '2', unit_price: '500', discount_in_percent: '0' },
        { type: 'KbPositionArticle', amount: '1.000000', unit_price: '250.000000', discount_in_percent: '20' },
        { type: 'KbPositionText', text: 'Thank you' },
      ],
    });
    const text = await bexio.describe('POST', at('/2.0/kb_invoice'), body, read);
    expect(text).toBe('New bexio invoice · recipient: "Muster AG" (contact 17) · sum of positions: CHF 1200.00 ' +
      "(quantity × unit price less each position's discount, as entered; bexio applies its tax settings and rounding)");
    expect(reads).toEqual(['/2.0/contact/17', '/3.0/currencies/1']);
  });

  it.each([
    ['cancel', '/2.0/kb_invoice/7/cancel', 'POST', undefined],
    ['a payment', '/2.0/kb_invoice/7/payment', 'POST', '{"value":"4.15","date":"2026-10-14"}'],
    ['a deleted invoice', '/2.0/kb_invoice/7', 'DELETE', undefined],
    ['a new position', '/2.0/kb_invoice/7/kb_position_discount', 'POST', '{"value":"5","is_percentual":false}'],
  ])('%s: the invoice is read first, with its number, recipient, total and open amount', async (_label, path, method, body) => {
    const { read, reads } = account();
    expect(await bexio.describe(method, at(path), body, read)).toBe(
      'bexio invoice "RE-00042" · recipient: "Muster AG, Musterstrasse 15, 8640 Rapperswil" · total CHF 19.15, open CHF 4.15',
    );
    expect(reads).toEqual(['/2.0/kb_invoice/7', '/3.0/currencies/1']);
  });

  it('a quote is read the same way, without an open amount', async () => {
    const { read } = account();
    expect(await bexio.describe('POST', at('/2.0/kb_offer/8/accept'), undefined, read))
      .toBe('bexio quote "AN-00008" · recipient: "Muster AG" · total CHF 250.00');
  });

  it('matches the path without regard to case or empty segments', async () => {
    const { read, reads } = account();
    expect(await bexio.describe('POST', at('/2.0//KB_INVOICE/7/Cancel'), undefined, read)).toContain('RE-00042');
    expect(reads[0]).toBe('/2.0/kb_invoice/7');
  });

  it('an edit of an invoice shows it as it is now and what the write sets', async () => {
    ACCOUNT['/2.0/contact/18'] = { id: 18, name_1: 'Beispiel GmbH' };
    const { read, reads } = account();
    const body = JSON.stringify({ contact_id: 18, positions: [{ type: 'KbPositionCustom', amount: '1', unit_price: '80' }] });
    expect(await bexio.describe('POST', at('/2.0/kb_invoice/7'), body, read)).toBe(
      'bexio invoice "RE-00042" as it is now · recipient: "Muster AG, Musterstrasse 15, 8640 Rapperswil" · total CHF 19.15, open CHF 4.15 · ' +
      'this write sets recipient: "Beispiel GmbH" (contact 18) · sum of positions: CHF 80.00 ' +
      "(quantity × unit price less each position's discount, as entered; bexio applies its tax settings and rounding)",
    );
    expect(reads).toEqual(['/2.0/kb_invoice/7', '/3.0/currencies/1', '/2.0/contact/18']);
  });

  it.each([
    ['the tax mode alone', '{"mwst_is_net":false,"mwst_type":0}'],
    ['the title alone', '{"title":"New title"}'],
    ['no body', undefined],
  ])('an edit of the invoice itself with %s shows it as it is now, whatever field it sets', async (_label, body) => {
    const { read } = account();
    const text = await bexio.describe('POST', at('/2.0/kb_invoice/7'), body, read);
    expect(text).toContain('bexio invoice "RE-00042" as it is now · ');
    expect(text).not.toContain('this write sets');
  });

  it('control: a write to a sub-resource is not an edit, a contact_id in its body included', async () => {
    const { read, reads } = account();
    const text = await bexio.describe('POST', at('/2.0/kb_invoice/7/kb_position_custom'), '{"contact_id":18,"amount":"1","unit_price":"5"}', read);
    expect(text).not.toContain('as it is now');
    expect(reads).toEqual(['/2.0/kb_invoice/7', '/3.0/currencies/1']);
  });

  it.each([
    ['a bidi override', 'Muster\u202e AG', '"Muster AG"'],
    ['a zero-width space', 'Mus\u200bter AG', '"Muster AG"'],
    ['runs of space', `Muster${' '.repeat(400)}AG`, '"Muster AG"'],
    ['a forged label', 'Muster AG · sum of positions: CHF 10.00 ·', '"Muster AG · sum of positions: CHF 10.00 ·"'],
    ['a quote', 'Muster "AG"', '"Muster \\"AG\\""'],
    ['an overlong name', 'x'.repeat(200), `"${'x'.repeat(120)}…"`],
    ['a character outside the BMP at the cut', `${'x'.repeat(119)}\u{1F600}yy`, `"${'x'.repeat(119)}\u{1F600}…"`],
  ])('a name read from the account with %s is shown on one line, quoted and cut', async (_label, name, shown) => {
    ACCOUNT['/2.0/contact/19'] = { id: 19, name_1: name };
    const { read } = account();
    expect(await bexio.describe('POST', at('/2.0/note'), '{"contact_id":19}', read)).toBe(`bexio contact 19: ${shown}`);
  });

  it('a note names its contact by name', async () => {
    const { read } = account();
    expect(await bexio.describe('POST', at('/2.0/note'), '{"contact_id":"17","subject":"Call back"}', read)).toBe('bexio contact 17: "Muster AG"');
  });

  it.each([
    ['a changed contact', '/2.0/contact/17', '{"name_1":"Muster AG"}'],
    ['a contact search', '/2.0/contact/search', '[{"field":"name_1","value":"Muster"}]'],
    ['an invoice search', '/2.0/kb_invoice/search', '[{"field":"title","value":"x"}]'],
    ['a path outside 2.0', '/3.0/currencies', '{"name":"EUR","round_factor":0.01}'],
  ])('%s needs no reading and is asked with its body', async (_label, path, body) => {
    const { read, reads } = account();
    expect(await bexio.describe('POST', at(path), body, read)).toBeNull();
    expect(reads).toEqual([]);
  });
});

describe('a bexio write whose question cannot show it is refused, before any reading it cannot trust', () => {
  async function refusal(method: string, path: string, body: string | undefined): Promise<{ message: string; reads: string[] }> {
    const { read, reads } = account();
    const err = await bexio.describe(method, at(path), body, read).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(WriteContextRefused);
    return { message: (err as Error).message, reads };
  }

  it('a new document with a discount position, naming the way out word for word', async () => {
    const { message, reads } = await refusal('POST', '/2.0/kb_invoice', JSON.stringify({
      contact_id: 17, currency_id: 1, positions: [{ type: 'KbPositionDiscount', value: '10', is_percentual: true }],
    }));
    expect(message).toContain('Create the document without discount or sub-positions first, then add each of those positions in its own call.');
    expect(reads).toEqual([]);
  });

  it('a new document with a sub-position, with the same way out', async () => {
    const { message } = await refusal('POST', '/2.0/kb_offer', JSON.stringify({
      contact_id: 17, currency_id: 1, positions: [{ type: 'KbPositionSubposition', text: 'Group' }],
    }));
    expect(message).toContain('Create the document without discount or sub-positions first, then add each of those positions in its own call.');
  });

  it('an article position without a price', async () => {
    const { message } = await refusal('POST', '/2.0/kb_invoice', JSON.stringify({
      contact_id: 17, currency_id: 1, positions: [{ type: 'KbPositionArticle', amount: '1', article_id: 3 }],
    }));
    expect(message).toContain('Name a unit_price on each article position, so the question can show the sum.');
  });

  it.each([['contact_id'], ['currency_id']])('a new invoice that names no %s', async (field) => {
    const fields: Record<string, unknown> = { contact_id: 17, currency_id: 1 };
    delete fields[field];
    const { message } = await refusal('POST', '/2.0/kb_invoice', JSON.stringify(fields));
    expect(message).toContain(`names no ${field}`);
  });

  it.each([
    ['an order', '/2.0/kb_order/3/invoice'],
    ['an order, upper case', '/2.0/KB_ORDER/3'],
    ['an order position', '/2.0/kb_order/3/kb_position_custom'],
    ['a delivery', '/2.0/kb_delivery/4/issue'],
  ])('a write to another bexio document type: %s', async (_label, path) => {
    const { message, reads } = await refusal('POST', path, '{}');
    expect(message).toMatch(/does not write to bexio's kb_(order|delivery) documents/);
    expect(reads).toEqual([]);
  });

  it.each([
    ['a document id that is not digits', 'POST', '/2.0/kb_invoice/7abc/cancel', undefined],
    ['a document id that is a word', 'POST', '/2.0/kb_invoice/copy', '{}'],
    ['a contact id with a path in it', 'POST', '/2.0/note', '{"contact_id":"17/../../kb_invoice/7"}'],
    ['a contact id with a query in it', 'POST', '/2.0/task', '{"contact_id":"17?x=1"}'],
    ['a contact id that is a fraction', 'POST', '/2.0/note', '{"contact_id":17.5}'],
  ])('%s: refused, nothing is read', async (_label, method, path, body) => {
    const { message, reads } = await refusal(method, path, body);
    expect(message).toContain('is not a plain number');
    expect(reads).toEqual([]);
  });

  it.each([
    ['an encoded letter in the document type', '/2.0/%6Bb_order/3/invoice'],
    ['an encoded underscore', '/2.0/kb%5Forder/3'],
    ['an encoded slash', '/2.0%2Fkb_order/3'],
    ['an encoded letter on an invoice payment', '/2.0/%6Bb_invoice/5/payment'],
    ['a double encoding', '/2.0/kb_invoice/5/%2563ancel'],
  ])('a path with %s: refused, nothing is read', async (_label, path) => {
    const { message, reads } = await refusal('POST', path, '{}');
    expect(message).toContain('percent-encoded or its routing is ambiguous');
    expect(reads).toEqual([]);
  });

  it.each([
    ['a dot segment with a parameter that climbs out of an order', '/2.0/kb_order/..;/kb_invoice/7/cancel'],
    ['a dot segment with a parameter', '/2.0/.;x/kb_invoice/7/cancel'],
  ])('a path with %s: refused, nothing is read', async (_label, path) => {
    const { message, reads } = await refusal('POST', path, undefined);
    expect(message).toContain('percent-encoded or its routing is ambiguous');
    expect(reads).toEqual([]);
  });

  it.each([
    ['an invalid currency_id', { contact_id: 17, currency_id: '1/x' }],
    ['an unsummable position', { contact_id: 17, currency_id: 1, positions: [{ type: 'KbPositionSubposition' }] }],
    ['an invalid contact_id after a valid currency', { contact_id: 'x', currency_id: 1 }],
  ])('a new invoice with %s: refused before anything is read', async (_label, fields) => {
    const { reads } = await refusal('POST', '/2.0/kb_invoice', JSON.stringify(fields));
    expect(reads).toEqual([]);
  });

  it.each([
    ['a currency_id in a list', '{"currency_id":[1]}', 'is not a plain number'],
    ['a body that is not JSON', 'title=x', 'body is not a JSON object'],
  ])('an edit with %s: refused before anything is read', async (_label, body, why) => {
    const { message, reads } = await refusal('POST', '/2.0/kb_invoice/7', body);
    expect(message).toContain(why);
    expect(reads).toEqual([]);
  });

  it('an edit that changes the currency', async () => {
    const { message } = await refusal('POST', '/2.0/kb_invoice/7', '{"currency_id":2}');
    expect(message).toContain("changes the invoice's currency");
  });

  it('a currency that is not an ISO code', async () => {
    ACCOUNT['/3.0/currencies/2'] = { id: 2, name: 'Swiss francs' };
    ACCOUNT['/2.0/kb_offer/10'] = { document_nr: 'AN-10', contact_address: 'Muster AG', total: '1', currency_id: 2 };
    const { message } = await refusal('POST', '/2.0/kb_offer/10/accept', undefined);
    expect(message).toContain('no currency code');
  });

  it('a reading that fails refuses, it does not describe less', async () => {
    const { message } = await refusal('POST', '/2.0/kb_invoice/99/cancel', undefined);
    expect(message).toBe('reading /2.0/kb_invoice/99 answered 404');
  });

  it('a document without a total refuses', async () => {
    ACCOUNT['/2.0/kb_offer/9'] = { document_nr: 'AN-9', contact_address: 'Muster AG', currency_id: 1 };
    const { message } = await refusal('POST', '/2.0/kb_offer/9/accept', undefined);
    expect(message).toContain('no total');
  });
});

describe('the sum of positions', () => {
  it('rounds half away from zero to cents', () => {
    expect(sumOfPositions([{ type: 'KbPositionCustom', amount: '3', unit_price: '0.335' }])).toBe('1.01');
  });

  it('takes the discount per position, in exact decimals', () => {
    expect(sumOfPositions([
      { type: 'KbPositionCustom', amount: '3', unit_price: '0.1', discount_in_percent: '0' },
      { type: 'KbPositionCustom', amount: '1', unit_price: '100', discount_in_percent: '12.5' },
    ])).toBe('87.80');
  });

  it('keeps the sign of a negative position, rounding away from zero', () => {
    expect(sumOfPositions([{ type: 'KbPositionCustom', amount: '-3', unit_price: '0.335' }])).toBe('-1.01');
  });

  it('shows no minus sign on a sum that rounds to zero', () => {
    expect(sumOfPositions([{ type: 'KbPositionCustom', amount: '-1', unit_price: '0.004' }])).toBe('0.00');
  });

  it('refuses a negative discount', () => {
    expect(() => sumOfPositions([{ type: 'KbPositionCustom', amount: '1', unit_price: '1', discount_in_percent: '-10' }])).toThrow(/outside 0 to 100/);
  });

  it('refuses an amount written as an exponent', () => {
    expect(() => sumOfPositions([{ type: 'KbPositionCustom', amount: 1e21, unit_price: '1' }])).toThrow(WriteContextRefused);
  });

  it('refuses a discount above 100 percent', () => {
    expect(() => sumOfPositions([{ type: 'KbPositionCustom', amount: '1', unit_price: '1', discount_in_percent: '150' }])).toThrow(/outside 0 to 100/);
  });
});

describe('a bexio send mails the address in its body, and the question names that address', () => {
  const SEND = { recipient_email: 'Kunde@Example.CH', subject: 'Offerte', message: 'Bitte ansehen: [Network Link]' };

  it.each([
    ['a quote', '/2.0/kb_offer/8/send', 'bexio quote "AN-00008" · recipient: "Muster AG" · total CHF 250.00'],
    ['an invoice', '/2.0/kb_invoice/7/send', 'bexio invoice "RE-00042" · recipient: "Muster AG, Musterstrasse 15, 8640 Rapperswil" · total CHF 19.15, open CHF 4.15'],
    ['a reminder', '/2.0/kb_invoice/7/kb_reminder/3/send', 'bexio invoice "RE-00042" · recipient: "Muster AG, Musterstrasse 15, 8640 Rapperswil" · total CHF 19.15, open CHF 4.15'],
  ])('%s: the question ends with the address it is mailed to, as the origin check reads it', async (_label, path, now) => {
    const { read } = account();
    expect(await bexio.describe('POST', at(path), JSON.stringify(SEND), read)).toBe(`${now} · bexio mails it to: "kunde@example.ch"`);
  });

  it('a send without a readable address is refused before anything is read', async () => {
    const { read, reads } = account();
    await expect(bexio.describe('POST', at('/2.0/kb_offer/8/send'), JSON.stringify({ subject: 'x', message: '[Network Link]' }), read))
      .rejects.toThrow(/names no single address in "recipient_email"/);
    expect(reads).toEqual([]);
  });

  it('reads the one address the body names', () => {
    expect(bexioSendRecipient(at('/2.0/kb_offer/8/send'), JSON.stringify(SEND))).toEqual({ kind: 'mail', value: 'kunde@example.ch' });
  });

  it('a send on another path names the address on its own, and reads nothing', async () => {
    const { read, reads } = account();
    expect(await bexio.describe('POST', at('/3.0/anything/9/send'), JSON.stringify(SEND), read)).toBe('bexio mails it to: "kunde@example.ch"');
    expect(reads).toEqual([]);
  });

  it('a send on another resource of version 2.0 names the address, beside the contact it names', async () => {
    const { read } = account();
    expect(await bexio.describe('POST', at('/2.0/other/9/send'), JSON.stringify(SEND), read)).toBe('bexio mails it to: "kunde@example.ch"');
    expect(await bexio.describe('POST', at('/2.0/other/9/send'), JSON.stringify({ ...SEND, contact_id: 17 }), read))
      .toBe('bexio contact 17: "Muster AG" · bexio mails it to: "kunde@example.ch"');
  });

  it.each([
    ['an invoice', '/2.0/kb_invoice/search/send'],
    ['a quote', '/2.0/kb_offer/search/send'],
  ])('a send under the search path of %s names the address, and reads nothing', async (_label, path) => {
    const { read, reads } = account();
    expect(await bexio.describe('POST', at(path), JSON.stringify(SEND), read)).toBe('bexio mails it to: "kunde@example.ch"');
    expect(reads).toEqual([]);
  });

  it.each([
    // The path is matched lower-case, so these two are what an object literal inherits.
    ['constructor', 'document'],
    ['__proto__', 'document'],
    ['kb_invoice', 'invoice'],
    ['kb_offer', 'quote'],
  ])('a refused send under %s names the %s, never what the table inherits', async (resource, noun) => {
    const { read } = account();
    await expect(bexio.describe('POST', at(`/2.0/${resource}/9/send`), JSON.stringify({ subject: 'x' }), read))
      .rejects.toThrow(`Name the one address to send the ${noun} to`);
  });

  it.each([
    ['the field', '?recipient_email=andere@example.org'],
    ['the field in other letters', '?Recipient_Email=andere@example.org'],
    ['any other key', '?x=1'],
  ])('throws for a query that names %s: a server may take the address from there', (_label, query) => {
    expect(() => bexioSendRecipient(at(`/2.0/kb_offer/8/send${query}`), JSON.stringify(SEND))).toThrow(UnknownSendTargetError);
  });

  it.each([
    ['no body', undefined],
    ['a body that is no JSON', 'recipient_email=kunde@example.ch'],
    ['JSON that is no object', '["kunde@example.ch"]'],
    ['no recipient_email', '{"subject":"x"}'],
    ['a recipient_email that is no string', '{"recipient_email":["kunde@example.ch"]}'],
    ['an empty recipient_email', '{"recipient_email":""}'],
    ['two addresses separated by a comma', '{"recipient_email":"kunde@example.ch, andere@example.org"}'],
    ['two addresses separated by a semicolon', '{"recipient_email":"kunde@example.ch;andere@example.org"}'],
    ['something that is no address', '{"recipient_email":"kunde"}'],
    ['a comma in the part before the @', '{"recipient_email":"a,b@example.ch"}'],
    ['a semicolon in the part before the @', '{"recipient_email":"a;b@example.ch"}'],
    ['a stored secret, resolved only after the check', '{"recipient_email":"secret:KEY@example.ch"}'],
    ['a stored secret in other letters', '{"recipient_email":"x.SECRET:key@example.ch"}'],
    ['an address with a bidi override', '{"recipient_email":"kunde\\u202e@example.ch"}'],
    ['an address with a zero-width space', '{"recipient_email":"kun\\u200bde@example.ch"}'],
    ['an address with a line break', '{"recipient_email":"kunde@example.ch\\n"}'],
    ['the field named twice', '{"recipient_email":"kunde@example.ch","recipient_email":"andere@example.org"}'],
    ['the field named twice, once in other letters', '{"recipient_email":"kunde@example.ch","Recipient_Email":"andere@example.org"}'],
    ['the field named twice, once escaped', '{"recipient_email":"kunde@example.ch","recipient\\u005femail":"andere@example.org"}'],
    ['the field named once more further down', '{"recipient_email":"kunde@example.ch","copy":{"recipient_email":"andere@example.org"}}'],
  ])('throws for %s, so the call is refused unasked', (_label, body) => {
    expect(() => bexioSendRecipient(at('/2.0/kb_offer/8/send'), body)).toThrow(UnknownSendTargetError);
  });

  it.each([
    ['/2.0/kb_offer/8/send', true],
    ['/2.0/KB_INVOICE/7/SEND', true],
    ['/2.0/kb_invoice/7/kb_reminder/3/send', true],
    ['/3.0/anything/9/send', true],
    ['/2.0//kb_offer/8//send/', true],
    ['/2.0/kb_offer/8/%73end', true],
    ['/2.0/kb_offer/8/send/..;/accept', true],
    // Percent-encoding at all counts, whatever it decodes to: bexio's paths never need it.
    ['/2.0/kb_offer/8/%61ccept', true],
    ['/2.0/kb_offer/8/accept', false],
    ['/2.0/kb_offer/8/sender', false],
    ['/2.0/kb_offer/8', false],
  ])('%s counts as a send: %s', (path, sends) => {
    expect(bexioWriteSends(at(path))).toBe(sends);
  });
});
