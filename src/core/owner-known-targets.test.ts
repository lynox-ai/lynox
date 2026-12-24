import { describe, expect, it } from 'vitest';
import { OwnerKnownTargets, targetsInText, type OwnerKnownReader } from './owner-known-targets.js';
import type { RowSource } from './data-store.js';
import type { SendTarget } from './send-target.js';

/**
 * Whether the owner named a send target: read from the conversation's sources at check time,
 * matched as exact normalized tokens, and never known because a source failed.
 */

const mail = (value: string): SendTarget => ({ kind: 'mail', value });
const host = (value: string): SendTarget => ({ kind: 'host', value });
const typed = (...texts: string[]): OwnerKnownTargets => OwnerKnownTargets.of({ ownerTexts: () => texts });
const ownerContact: RowSource = { writtenBy: 'owner', untrusted: false, grants: [] };

describe('targets in the owner\'s words are exact tokens', () => {
  it('an address is not a part of another, and a host is neither a suffix nor a subdomain', () => {
    const reader = typed('Bitte an max@firma.ch und firma.ch schicken.');
    expect(reader.known(mail('max@firma.ch'))).toBe('known');
    expect(reader.known(mail('x@firma.ch'))).toBe('foreign');
    expect(reader.known(mail('ax@firma.ch'))).toBe('foreign');
    expect(reader.known(host('firma.ch'))).toBe('known');
    expect(reader.known(host('a.ch'))).toBe('foreign');
    expect(reader.known(host('x.firma.ch'))).toBe('foreign');
    expect(reader.known(host('evil-firma.ch'))).toBe('foreign');
  });

  it('a host named only inside an address does not count as a host', () => {
    expect(typed('mail anna@firma.ch').known(host('firma.ch'))).toBe('foreign');
  });

  it('reads the host of a URL, and of a bare name, in the ASCII form of an international domain', () => {
    expect(typed('post to https://api.müller.ch/v1').known(host('api.xn--mller-kva.ch'))).toBe('known');
    expect(typed('müller.ch').known(host('xn--mller-kva.ch'))).toBe('known');
    expect(typed('xn--mller-kva.ch').known(host('xn--mller-kva.ch'))).toBe('known');
    expect(typed('Anna@Müller.CH').known(mail('anna@xn--mller-kva.ch'))).toBe('known');
  });

  it('drops a sentence\'s trailing punctuation, not a token\'s own characters', () => {
    expect(targetsInText('an anna@firma.ch, dann https://api.firma.ch/x.').mail).toEqual(new Set(['anna@firma.ch']));
    expect(targetsInText('an anna@firma.ch, dann https://api.firma.ch/x.').host).toEqual(new Set(['api.firma.ch']));
  });
});

describe('the sources', () => {
  it('knows nothing without a source: unknown is foreign', () => {
    expect(OwnerKnownTargets.none().known(mail('anna@firma.ch'))).toBe('foreign');
    expect(OwnerKnownTargets.of({}).known(host('firma.ch'))).toBe('foreign');
  });

  it('a contact counts only when the owner wrote it last and no write to it came after outside content', () => {
    const reader = (origin: RowSource | null): OwnerKnownReader => OwnerKnownTargets.of({ contactOrigin: () => origin });
    expect(reader(ownerContact).known(mail('anna@firma.ch'))).toBe('known');
    expect(reader({ ...ownerContact, writtenBy: 'mandate:h@x.ch' }).known(mail('anna@firma.ch'))).toBe('foreign');
    expect(reader({ ...ownerContact, writtenBy: 'trigger:t-1' }).known(mail('anna@firma.ch'))).toBe('foreign');
    expect(reader({ ...ownerContact, writtenBy: null }).known(mail('anna@firma.ch'))).toBe('foreign');
    expect(reader({ ...ownerContact, untrusted: true }).known(mail('anna@firma.ch'))).toBe('foreign');
    expect(reader(null).known(mail('anna@firma.ch'))).toBe('foreign');
    // A contact is an address, never a host.
    expect(reader(ownerContact).known(host('firma.ch'))).toBe('foreign');
  });

  it('a recipient of an owner-known send counts', () => {
    const reader = OwnerKnownTargets.of({ sentToOwnerKnown: (a) => a === 'anna@firma.ch' });
    expect(reader.known(mail('anna@firma.ch'))).toBe('known');
    expect(reader.known(mail('bob@firma.ch'))).toBe('foreign');
  });

  it('a trigger\'s instruction counts for the reader made with it, and for no other', () => {
    const base = OwnerKnownTargets.of({});
    const run = base.withInstruction('Bericht jeden Montag an buchhaltung@firma.ch');
    expect(run.known(mail('buchhaltung@firma.ch'))).toBe('known');
    expect(base.known(mail('buchhaltung@firma.ch'))).toBe('foreign');
    expect(run.withInstruction(undefined).known(mail('buchhaltung@firma.ch'))).toBe('foreign');
  });
});

describe('a source that cannot be read never makes a target known', () => {
  const boom = (): never => { throw new Error('store closed'); };

  it.each([
    ['thread', OwnerKnownTargets.of({ ownerTexts: boom })],
    ['contacts', OwnerKnownTargets.of({ contactOrigin: boom })],
    ['sent log', OwnerKnownTargets.of({ sentToOwnerKnown: boom })],
  ])('%s throws: unreadable, not known', (_name, reader) => {
    expect(reader.known(mail('anna@firma.ch'))).toBe('unreadable');
  });

  it('another source that knows the target still answers known', () => {
    const reader = OwnerKnownTargets.of({ ownerTexts: () => ['anna@firma.ch'], contactOrigin: boom });
    expect(reader.known(mail('anna@firma.ch'))).toBe('known');
  });
});

describe('the reader has no way to add a target', () => {
  it('exposes known(), typedHosts(), typedAddress() and nothing that writes', () => {
    const reader: OwnerKnownReader = typed('anna@firma.ch');
    const members = Object.getOwnPropertyNames(Object.getPrototypeOf(reader)).filter((n) => n !== 'constructor').sort();
    // `typedHosts`, `typedAddress` and `namedInInstruction` read the same sources as `known`; nothing
    // they return feeds back into them.
    expect(members).toEqual(['known', 'namedInInstruction', 'typedAddress', 'typedHosts', 'withInstruction']);
    // `withInstruction` returns a new reader; the one it was called on is unchanged.
    (reader as OwnerKnownTargets).withInstruction('bob@firma.ch');
    expect(reader.known(mail('bob@firma.ch'))).toBe('foreign');
  });
});

describe('an address the owner wrote out in full', () => {
  it('is found in the owner\'s words or the counted instruction as sent, not a longer or shorter one', () => {
    const r = OwnerKnownTargets.of({ ownerTexts: () => ['lies https://docs.example/list?page=2 bitte'] });
    expect(r.typedAddress('https://docs.example/list?page=2')).toBe(true);
    expect(r.typedAddress('https://docs.example/list?page=2&u=x')).toBe(false);
    expect(r.typedAddress('https://docs.example/list?page=3')).toBe(false);
    // A cut-off start of what was written is not what was written.
    expect(r.typedAddress('https://docs.example/list?page=')).toBe(false);
    // Nor where the cut falls before punctuation inside the address.
    const ids = OwnerKnownTargets.of({ ownerTexts: () => ['lies https://shop.example/a?ids=1,2,3 und https://shop.example/b?t=10:30.'] });
    expect(ids.typedAddress('https://shop.example/a?ids=1')).toBe(false);
    expect(ids.typedAddress('https://shop.example/b?t=10')).toBe(false);
    expect(ids.typedAddress('https://shop.example/a?ids=1,2,3')).toBe(true);
    expect(ids.typedAddress('https://shop.example/b?t=10:30')).toBe(true);
    expect(OwnerKnownTargets.of({ ownerTexts: () => ['(siehe https://docs.example/a?x=1).'] }).typedAddress('https://docs.example/a?x=1')).toBe(true);
    expect(r.typedAddress('')).toBe(false);
    expect(r.withInstruction('report https://api.example/v1?since=7').typedAddress('https://api.example/v1?since=7')).toBe(true);
  });

  it('is never found when the owner\'s words cannot be read', () => {
    const r = OwnerKnownTargets.of({ ownerTexts: () => { throw new Error('gone'); } });
    expect(r.typedAddress('https://docs.example/list?page=2')).toBe(false);
  });
});

describe('the hosts the owner typed, for the shell', () => {
  it('lists the hosts of URLs and bare hosts in the owner\'s words and the counted instruction, not mail domains', () => {
    const r = OwnerKnownTargets.of({ ownerTexts: () => ['lies https://Shop.Example/preise und docs.example', 'schreib an a@mail.example'] })
      .withInstruction('prüf status.example');
    expect(r.typedHosts().sort()).toEqual(['docs.example', 'shop.example', 'status.example']);
  });

  it('names nothing from a thread it cannot read, and keeps the instruction', () => {
    const r = OwnerKnownTargets.of({ ownerTexts: () => { throw new Error('locked'); } }).withInstruction('status.example');
    expect(r.typedHosts()).toEqual(['status.example']);
    expect(OwnerKnownTargets.none().typedHosts()).toEqual([]);
  });
});

describe('a document ID in the owner\'s words', () => {
  const doc = (value: string): SendTarget => ({ kind: 'document', value });
  const ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';

  it('is known as a bare token, exactly: not a part of another ID, and not in another case', () => {
    expect(typed(`schreib in ${ID}, bitte`).known(doc(ID))).toBe('known');
    expect(typed(`schreib in ${ID}x`).known(doc(ID))).toBe('foreign');
    expect(typed(`schreib in ${ID.slice(1)}`).known(doc(ID))).toBe('foreign');
    expect(typed(`schreib in ${ID.toLowerCase()}`).known(doc(ID))).toBe('foreign');
  });

  it('is known from the address of a document and of a spreadsheet on docs.google.com, and the host of that address stays known', () => {
    for (const path of ['document', 'spreadsheets']) {
      const text = `hier: https://docs.google.com/${path}/d/${ID}/edit#gid=0.`;
      expect(targetsInText(text).document).toEqual(new Set([ID]));
      expect(typed(text).known(doc(ID))).toBe('known');
      expect(typed(text).known(host('docs.google.com'))).toBe('known');
    }
    // With nothing after the ID, and without the scheme (then read as a bare token).
    expect(typed(`https://docs.google.com/document/d/${ID}`).known(doc(ID))).toBe('known');
    expect(typed(`docs.google.com/spreadsheets/d/${ID}/edit`).known(doc(ID))).toBe('known');
  });

  it('is known from the other forms Google writes: an account index, a Workspace domain, and a Drive file', () => {
    for (const url of [
      `https://docs.google.com/document/u/0/d/${ID}/edit`,
      `https://docs.google.com/spreadsheets/u/1/d/${ID}/edit#gid=0`,
      `https://docs.google.com/a/firma.ch/document/d/${ID}/edit`,
      `https://docs.google.com/a/firma.ch/spreadsheets/d/${ID}`,
      `https://drive.google.com/file/d/${ID}/view?usp=sharing`,
    ]) {
      expect(targetsInText(`siehe ${url}`).document, url).toEqual(new Set([ID]));
      expect(typed(url).known(doc(ID)), url).toBe('known');
    }
  });

  it('each form counts only on Google\'s own host for it', () => {
    expect(targetsInText(`https://drive.google.com/document/d/${ID}/edit`).document).toEqual(new Set());
    expect(targetsInText(`https://docs.google.com/file/d/${ID}/view`).document).toEqual(new Set());
    expect(targetsInText(`https://evil.example/a/firma.ch/document/d/${ID}/edit`).document).toEqual(new Set());
    expect(targetsInText(`https://evil.example/file/d/${ID}/view`).document).toEqual(new Set());
    expect(targetsInText(`https://docs.google.com/document/u/x/d/${ID}/edit`).document).toEqual(new Set());
  });

  it('is not read from the path of another host\'s address, nor from another path on docs.google.com', () => {
    expect(targetsInText(`https://evil.example/document/d/${ID}/edit`).document).toEqual(new Set());
    expect(targetsInText(`https://docs.google.com/forms/d/${ID}/edit`).document).toEqual(new Set());
    expect(targetsInText(`https://docs.google.com.evil.example/document/d/${ID}/edit`).document).toEqual(new Set());
  });

  it('a contact or an earlier send never makes a document known', () => {
    const reader = OwnerKnownTargets.of({ contactOrigin: () => ownerContact, sentToOwnerKnown: () => true });
    expect(reader.known(doc(ID))).toBe('foreign');
  });

  it('the trigger instruction that counts names a document too', () => {
    expect(OwnerKnownTargets.none().withInstruction(`append the summary to ${ID}`).known(doc(ID))).toBe('known');
  });
});
