import { domainToASCII } from 'node:url';
import nodemailer from 'nodemailer';
import { describe, expect, it } from 'vitest';
import {
  documentTargets,
  hostTargets,
  isLiteralCalendarId,
  isLiteralDocumentId,
  mailTargets,
  normalizeHostName,
  normalizeHostTarget,
  normalizeMailTarget,
  UnknownSendTargetError,
} from './send-target.js';
import { InMemoryMailRegistry } from '../integrations/mail/tools/registry.js';
import { createMailSendTool } from '../integrations/mail/tools/mail-send.js';
import { createMailReplyTool } from '../integrations/mail/tools/mail-reply.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import { createDriveTool } from '../integrations/google/google-drive.js';
import { createCalendarTool } from '../integrations/google/google-calendar.js';
import { createDocsTool } from '../integrations/google/google-docs.js';
import { createSheetsTool } from '../integrations/google/google-sheets.js';

const values = (targets: readonly { value: string }[] | null | undefined): string[] | null =>
  targets == null ? null : targets.map((t) => t.value);

describe('send target normalization', () => {
  it('lower-cases a mail address and maps an international domain to punycode', () => {
    expect(normalizeMailTarget('  Anna@Müller.CH ')).toEqual({ kind: 'mail', value: 'anna@xn--mller-kva.ch' });
    expect(normalizeMailTarget('anna@xn--mller-kva.ch')).toEqual({ kind: 'mail', value: 'anna@xn--mller-kva.ch' });
  });

  it('drops a trailing dot on a mail domain and on a host', () => {
    expect(normalizeMailTarget('anna@firma.ch.')?.value).toBe('anna@firma.ch');
    expect(normalizeHostName('Firma.CH.')).toBe('firma.ch');
    expect(normalizeHostTarget('https://firma.ch./x')?.value).toBe('firma.ch');
  });

  it('maps an international host to punycode, from a URL and from a bare name alike', () => {
    expect(normalizeHostName('müller.ch')).toBe('xn--mller-kva.ch');
    expect(normalizeHostTarget('https://müller.ch/path')?.value).toBe('xn--mller-kva.ch');
    expect(normalizeHostTarget('https://XN--MLLER-KVA.ch/')?.value).toBe('xn--mller-kva.ch');
  });

  it('keeps distinct hosts distinct: no suffix, no subdomain folding', () => {
    expect(normalizeHostName('evil-firma.ch')).not.toBe(normalizeHostName('firma.ch'));
    expect(normalizeHostName('x.firma.ch')).not.toBe(normalizeHostName('firma.ch'));
    expect(normalizeMailTarget('max@firma.ch')?.value).not.toBe(normalizeMailTarget('x@firma.ch')?.value);
  });

  it('rejects what is not an address or a host', () => {
    expect(normalizeMailTarget('no-at-sign')).toBeNull();
    expect(normalizeMailTarget('@firma.ch')).toBeNull();
    expect(normalizeMailTarget('anna@')).toBeNull();
    expect(normalizeMailTarget('a b@firma.ch')).toBeNull();
    expect(normalizeHostName('')).toBeNull();
    expect(normalizeHostName('firma ch')).toBeNull();
    expect(normalizeHostTarget('not a url')).toBeNull();
  });

  it('treats a host built from a stored secret as unreadable', () => {
    expect(normalizeHostTarget('https://secret:HOST/x')).toBeNull();
    expect(() => hostTargets('https://secret:HOST/x')).toThrow(UnknownSendTargetError);
  });

  it('throws for the whole list when one address cannot be read', () => {
    expect(() => mailTargets(['anna@firma.ch', 'nonsense'])).toThrow(UnknownSendTargetError);
  });
});

describe('the checked mail domain is the one the mail library delivers to', () => {
  // `jsonTransport` builds the message and its envelope and sends nothing.
  const transport = nodemailer.createTransport({ jsonTransport: true });
  const delivered = async (address: string): Promise<string> => {
    const info = await transport.sendMail({ from: 'app@firma.ch', to: [{ name: '', address }], text: 't' });
    const [to, ...more] = info.envelope.to as string[];
    expect(more).toEqual([]);
    return to ?? '';
  };
  const domainOf = (address: string): string => domainToASCII(address.slice(address.lastIndexOf('@') + 1));

  // U+1E9E and U+03A3 are capitals whose lower case in JavaScript can differ from the mapping a
  // domain gets; how U+1E9E is mapped depends on the Node build, so no fixed value is expected.
  it.each([
    ['ASCII capitals', 'Anna@Firma.CH'],
    ['an umlaut', 'anna@M\u00dcLLER.ch'],
    ['U+1E9E', 'anna@stra\u1e9ee.de'],
    ['U+00DF', 'anna@stra\u00dfe.de'],
    ['U+03A3 before a digit', 'anna@\u0391\u0398\u0397\u039d\u0391\u03a31.gr'],
    ['U+03A3 before a hyphen', 'anna@\u0391\u03a3-shop.gr'],
    ['U+03C2 before a digit', 'anna@\u03b1\u03b8\u03b7\u03bd\u03b1\u03c21.gr'],
    ['a local part outside ASCII', 'j\u00f6rg@\u0391\u03a31.gr'],
    ['a punycode domain', 'anna@XN--MLLER-KVA.ch'],
  ])('%s', async (_name, address) => {
    const target = normalizeMailTarget(address);
    expect(target).not.toBeNull();
    expect(domainOf(target!.value)).toBe(domainOf(await delivered(address)));
  });

  it('keeps a domain with a final sigma apart from the one its capitals name', () => {
    const capitals = normalizeMailTarget('anna@\u0391\u0398\u0397\u039d\u0391\u03a31.gr')?.value;
    expect(capitals).toBe('anna@xn--1-ylbaxe5a6b.gr');
    expect(normalizeMailTarget('anna@\u03b1\u03b8\u03b7\u03bd\u03b1\u03c31.gr')?.value).toBe(capitals);
    expect(normalizeMailTarget('anna@\u03b1\u03b8\u03b7\u03bd\u03b1\u03c21.gr')?.value).not.toBe(capitals);
    expect(normalizeHostName('\u0391\u0398\u0397\u039d\u0391\u03a31.gr')).toBe('xn--1-ylbaxe5a6b.gr');
  });
});

describe('sendTargets on the sending tools', () => {
  const registry = new InMemoryMailRegistry();

  it('mail_send names every recipient in to, cc and bcc', () => {
    const tool = createMailSendTool(registry);
    const targets = tool.sendTargets?.({
      to: 'Anna <Anna@Firma.ch>, bob@firma.ch',
      cc: 'carla@müller.ch',
      bcc: 'dora@firma.ch',
      subject: 's',
      body: 'b',
    });
    expect(values(targets)).toEqual(['anna@firma.ch', 'bob@firma.ch', 'carla@xn--mller-kva.ch', 'dora@firma.ch']);
    expect(targets?.every((t) => t.kind === 'mail')).toBe(true);
  });

  it('mail_send drops a recipient with a line break, as its handler does', () => {
    const tool = createMailSendTool(registry);
    expect(values(tool.sendTargets?.({ to: 'anna@firma.ch, evil@x.ch\r\nBcc: z@y.ch', subject: 's', body: 'b' }))).toEqual(['anna@firma.ch']);
  });

  it('mail_reply names only the to and cc overrides', () => {
    const tool = createMailReplyTool(registry);
    expect(values(tool.sendTargets?.({ uid: 1, body: 'b' }))).toEqual([]);
    expect(values(tool.sendTargets?.({ uid: 1, body: 'b', to: 'Anna@Firma.ch', cc: 'bob@firma.ch' }))).toEqual(['anna@firma.ch', 'bob@firma.ch']);
  });

  it('http_request names the host of a write and nothing for a read', () => {
    const send = httpRequestTool.sendTargets;
    expect(values(send?.({ url: 'https://Api.Firma.ch/v1/x', method: 'POST', body: '{}' }))).toEqual(['api.firma.ch']);
    expect(send?.({ url: 'https://api.firma.ch/v1/x', method: 'POST', body: '{}' })?.[0]?.kind).toBe('host');
    expect(values(send?.({ url: 'https://api.firma.ch/v1/x', method: 'DELETE' }))).toEqual(['api.firma.ch']);
    expect(send?.({ url: 'https://api.firma.ch/v1/x' })).toBeNull();
    expect(send?.({ url: 'https://api.firma.ch/v1/x', method: 'GET' })).toBeNull();
  });

  it('http_request names the host when a GET carries a write override', () => {
    const send = httpRequestTool.sendTargets;
    expect(values(send?.({ url: 'https://api.firma.ch/x', method: 'GET', headers: { 'X-HTTP-Method-Override': 'DELETE' } }))).toEqual(['api.firma.ch']);
  });

  it('google_drive names the address a share sends to, and nothing for other actions', () => {
    const tool = createDriveTool(() => null);
    expect(values(tool.sendTargets?.({ action: 'share', file_id: 'f', email: 'Anna@Firma.ch' }))).toEqual(['anna@firma.ch']);
    // A share without an address is unreadable, never an empty list: nobody can see whom it goes to.
    expect(() => tool.sendTargets?.({ action: 'share', file_id: 'f' })).toThrow();
    expect(tool.sendTargets?.({ action: 'search', query: 'x' })).toBeNull();
    expect(tool.sendTargets?.({ action: 'move', file_id: 'f', target_folder_id: 'g' })).toBeNull();
  });

  it('google_calendar names the guests of a new event', () => {
    const tool = createCalendarTool(() => null);
    expect(values(tool.sendTargets?.({
      action: 'create_event', start: '2026-12-01T10:00:00', end: '2026-12-01T11:00:00', attendees: ['Anna@Firma.ch'],
    }))).toEqual(['anna@firma.ch']);
    expect(values(tool.sendTargets?.({ action: 'create_event', start: '2026-12-01T10:00:00', end: '2026-12-01T11:00:00' }))).toEqual([]);
  });

  it('google_calendar names guests given inside updates.attendees on an update', () => {
    const tool = createCalendarTool(() => null);
    expect(values(tool.sendTargets?.({
      action: 'update_event', event_id: 'e', updates: { attendees: [{ email: 'Anna@Firma.ch' }, 'bob@firma.ch'] },
    }))).toEqual(['anna@firma.ch', 'bob@firma.ch']);
    expect(values(tool.sendTargets?.({ action: 'update_event', event_id: 'e', attendees: ['carla@firma.ch'] }))).toEqual(['carla@firma.ch']);
    expect(tool.sendTargets?.({ action: 'list_events' })).toBeNull();
    expect(tool.sendTargets?.({ action: 'delete_event', event_id: 'e' })).toBeNull();
  });
});

describe('the document a write goes to', () => {
  const ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';

  it('is the ID as written, in the shape of a Google file ID', () => {
    expect(documentTargets(ID)).toEqual([{ kind: 'document', value: ID }]);
    expect(documentTargets('a_b-c0123456')).toEqual([{ kind: 'document', value: 'a_b-c0123456' }]);
  });

  it('anything else is unknown: empty, short, a space, a path, a URL, a line break, not a string', () => {
    for (const bad of [undefined, null, 1, '', 'short', ` ${ID}`, `${ID} `, `${ID}\n`, `../${ID}`, `${ID}/edit`, `https://docs.google.com/document/d/${ID}/edit`, `${ID}?x=1`]) {
      expect(() => documentTargets(bad), String(bad)).toThrow(UnknownSendTargetError);
    }
  });

  it('google_docs append and replace declare it as a write target; create and read declare none', () => {
    const tool = createDocsTool(() => null);
    expect(tool.writeTargetsWhenLatched?.({ action: 'append', document_id: ID, content: 'x' })).toEqual([{ kind: 'document', value: ID }]);
    expect(tool.writeTargetsWhenLatched?.({ action: 'replace', document_id: ID, find: 'a', replace_with: 'b' })).toEqual([{ kind: 'document', value: ID }]);
    expect(tool.writeTargetsWhenLatched?.({ action: 'create', title: 't', content: 'x' })).toBeNull();
    expect(tool.writeTargetsWhenLatched?.({ action: 'read', document_id: ID })).toBeNull();
    expect(() => tool.writeTargetsWhenLatched?.({ action: 'append', content: 'x' })).toThrow(UnknownSendTargetError);
    // A write, not a send and not a read: neither of the other fields.
    expect(tool.sendTargets).toBeUndefined();
    expect(tool.sendTargetsWhenLatched).toBeUndefined();
  });

  it('google_sheets write, append and format declare it as a write target; create, read and list declare none', () => {
    const tool = createSheetsTool(() => null);
    for (const action of ['write', 'append', 'format'] as const) {
      expect(tool.writeTargetsWhenLatched?.({ action, spreadsheet_id: ID }), action).toEqual([{ kind: 'document', value: ID }]);
      expect(() => tool.writeTargetsWhenLatched?.({ action, spreadsheet_id: 'x y' }), action).toThrow(UnknownSendTargetError);
    }
    for (const action of ['create', 'read', 'list'] as const) expect(tool.writeTargetsWhenLatched?.({ action, spreadsheet_id: ID }), action).toBeNull();
    expect(tool.sendTargets).toBeUndefined();
    expect(tool.sendTargetsWhenLatched).toBeUndefined();
  });
});

describe('literal target IDs', () => {
  it('takes an ID in its one form, and nothing that is not a string', () => {
    expect(isLiteralDocumentId('Sheet_0123456789abcdefghij')).toBe(true);
    expect(isLiteralCalendarId('team@group.calendar.google.com')).toBe(true);
    for (const none of [undefined, null, 7, {}]) {
      expect(isLiteralDocumentId(none)).toBe(false);
      expect(isLiteralCalendarId(none)).toBe(false);
    }
    expect(isLiteralCalendarId('primary')).toBe(false);
    expect(isLiteralCalendarId('Team@group.calendar.google.com')).toBe(false);
  });
});
