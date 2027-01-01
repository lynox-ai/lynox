// The two checks a reply's card shows about the mail it answers: the receiving server's check of
// the sender, and whether each recipient stands in the connected bexio account as a contact. With
// bexio connected, a reply that fails either is a blocked question: a run nobody watches does not send it.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailEnvelope, MailFetchOptions, MailMessage, MailProvider, MailSendInput, MailSendResult } from '../provider.js';
import type { IAgent, PromptMeta, PromptText } from '../../../types/index.js';
import type { BexioContactLookup } from '../../../tools/builtin/http.js';
import { InMemoryMailRegistry } from './registry.js';
import { createMailReplyTool, prepareReply, replyChecksNotPassed } from './mail-reply.js';
import { resetMailRateLimits } from './rate-limit.js';
import { flattenPrompt } from '../../../core/prompt-value.js';
import { MAIL_DIALOG } from '../../../tools/dialog-text.js';
import { UNATTENDED_BLOCK_ANSWER } from '../../../core/prompt-store.js';
import { runInCallSlot } from '../../../core/call-connection.js';
import type { ApprovalFiling } from '../../../core/approval-store.js';
import type { MailReplyPayload } from '../../../core/approval-store.js';

const lookup = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../../../tools/builtin/http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../tools/builtin/http.js')>()),
  lookupBexioContacts: (...args: unknown[]) => lookup.fn(...args) as Promise<BexioContactLookup>,
}));

class FakeProvider implements MailProvider {
  readonly accountId = 'acc-1';
  readonly address = 'me@example.com';
  list = vi.fn(async () => []);
  fetch = vi.fn(async (_opts: MailFetchOptions): Promise<MailMessage> => { throw new Error('not configured'); });
  search = vi.fn(async () => []);
  send = vi.fn(async (_input: MailSendInput): Promise<MailSendResult> => ({ messageId: '<sent@x>', accepted: [], rejected: [] }));
  watch = vi.fn(async () => ({ stop: async () => {} }));
  close = vi.fn(async () => {});
}

function original(uid: number, over: Partial<MailEnvelope> = {}): MailMessage {
  const envelope: MailEnvelope = {
    uid, messageId: `<${String(uid)}@x>`, folder: 'INBOX', threadKey: `<${String(uid)}@x>`, inReplyTo: undefined,
    from: [{ address: 'max@kunde.example' }], to: [{ address: 'me@example.com' }], cc: [], replyTo: [],
    subject: 'Offene Rechnung', date: new Date('2027-01-01T10:00:00Z'), flags: [], snippet: '', hasAttachments: false,
    attachmentCount: 0, sizeBytes: 100, isAutoReply: false, ...over,
  };
  return { envelope, text: 'Bitte um die offenen Posten.', html: undefined, attachments: [], inReplyTo: undefined, references: undefined };
}

const CONFIRMED = { authentication: { dmarcPassFrom: 'kunde.example' } };
const found = (...names: string[]): BexioContactLookup => ({ connected: true, matches: new Map([['max@kunde.example', { kind: 'found', names }]]) });
const none: BexioContactLookup = { connected: true, matches: new Map([['max@kunde.example', { kind: 'none' }]]) };

let provider: FakeProvider;
let registry: InMemoryMailRegistry;
beforeEach(() => {
  provider = new FakeProvider();
  registry = new InMemoryMailRegistry();
  registry.add(provider);
  registry.setDefault(provider.accountId);
  resetMailRateLimits();
  lookup.fn.mockReset();
  lookup.fn.mockResolvedValue({ connected: false });
});

describe('the card of a reply', () => {
  it('names the sender check, and with bexio connected each recipient\'s contact, in the question\'s language', async () => {
    provider.fetch.mockResolvedValue(original(1, CONFIRMED));
    const de = await prepareReply(registry, undefined, { uid: 1, body: 'Gern.' }, 'de');
    if (!de.ok) throw new Error(de.message);
    expect(de.contactAddresses).toEqual(['max@kunde.example']);
    expect(flattenPrompt(de.preview)).toContain('**Absender der Mail:** Domain bestätigt (der empfangende Server hat die Domain des Absenders bestätigt, nicht die ganze Adresse)');
    expect(flattenPrompt(de.preview)).not.toContain('In bexio');
    const one = de.withContacts(found('Kunde "AG"'));
    expect(flattenPrompt(one.preview)).toContain('**In bexio:** max@kunde.example steht bei Kontakt „Kunde \\"AG\\"“');
    expect(one.filing.original.senderCheck).toBe('confirmed');
    expect(one.filing.bexioContacts).toEqual([{ address: 'max@kunde.example', found: 'contact', names: ['Kunde "AG"'] }]);
    expect(flattenPrompt(de.withContacts(found('Kunde AG', 'Max Muster')).preview)).toContain('**In bexio:** max@kunde.example steht bei den Kontakten „Kunde AG“, „Max Muster“');

    provider.fetch.mockResolvedValue(original(2));
    const en = await prepareReply(registry, undefined, { uid: 2, body: 'Sure.' }, 'en');
    if (!en.ok) throw new Error(en.message);
    expect(flattenPrompt(en.preview)).toContain('**Sender of the mail:** not checkable (there is no result of the receiving server\'s check for this mail)');
    const noContact = en.withContacts(none);
    expect(flattenPrompt(noContact.preview)).toContain('**In bexio:** max@kunde.example is not the address of any contact');
    expect(noContact.filing.bexioContacts).toEqual([{ address: 'max@kunde.example', found: 'none' }]);
    expect(flattenPrompt(en.withContacts(found('A', 'B')).preview)).toContain('**In bexio:** max@kunde.example is the address of contacts “A”, “B”');
    expect(flattenPrompt(en.withContacts({ connected: true, matches: new Map() }).preview)).toContain('**In bexio:** max@kunde.example could not be looked up');
  });

  it('shows no bexio line and stores no contact check with no bexio connected', async () => {
    provider.fetch.mockResolvedValue(original(3, { authentication: { dmarcPassFrom: 'other.example' } }));
    const prepared = await prepareReply(registry, undefined, { uid: 3, body: 'Sure.' }, 'en');
    if (!prepared.ok) throw new Error(prepared.message);
    const unchanged = prepared.withContacts({ connected: false });
    expect(flattenPrompt(unchanged.preview)).toContain('**Sender of the mail:** not confirmed (the receiving server does not confirm the sender\'s domain)');
    expect(flattenPrompt(unchanged.preview)).not.toContain('In bexio');
    expect(unchanged.filing.bexioContacts).toBeUndefined();
  });

  it('asks about each recipient once, when to and cc name the same address', async () => {
    provider.fetch.mockResolvedValue(original(5));
    const prepared = await prepareReply(registry, undefined, { uid: 5, body: 'Sure.', cc: 'MAX@kunde.example, anna@x.example' }, 'en');
    if (!prepared.ok) throw new Error(prepared.message);
    expect(prepared.contactAddresses).toEqual(['max@kunde.example', 'anna@x.example']);
  });
});

describe('the bexio line of a reply\'s card', () => {
  // Only the address and the contact names are values: the words around them are lynox's own
  // frame, and a frame word shown as a value would read as something the mail or bexio said.
  it.each([
    ['en', ['Kunde AG'], 'is the address of contact'],
    ['en', ['A', 'B'], 'is the address of contacts'],
    ['de', ['Kunde AG'], 'steht bei Kontakt'],
    ['de', ['A', 'B'], 'steht bei den Kontakten'],
  ] as const)('keeps the frame words in the frame (%s, %j)', async (lang, names, frame) => {
    provider.fetch.mockResolvedValue(original(30));
    const prepared = await prepareReply(registry, undefined, { uid: 30, body: 'Gern.' }, lang);
    if (!prepared.ok) throw new Error(prepared.message);
    const card = prepared.withContacts(found(...names)).preview;
    const values = card.segments.filter((g) => g.kind === 'value').map((g) => g.text);
    expect(values.some((v) => v.includes(frame.split(' ').pop()!))).toBe(false);
    expect(card.segments.filter((g) => g.kind === 'frame').map((g) => g.text).join('')).toContain(frame);
    for (const n of names) expect(values.join('\n')).toContain(n);
  });
});

describe('the chat card\'s check lines, word for word', () => {
  // The chat card has no colours: a line that blocks the question (bexio connected) starts with ⚠.
  const line = (p: PromptText): string => flattenPrompt(p);
  it.each([
    ['en', 'confirmed', false, '\n**Sender of the mail:** domain confirmed (the receiving server confirmed the sender\'s domain, not the whole address)'],
    ['en', 'confirmed', true, '\n**Sender of the mail:** domain confirmed (the receiving server confirmed the sender\'s domain, not the whole address)'],
    ['en', 'unconfirmed', false, '\n**Sender of the mail:** not confirmed (the receiving server does not confirm the sender\'s domain)'],
    ['en', 'unconfirmed', true, '\n⚠ **Sender of the mail:** not confirmed (the receiving server does not confirm the sender\'s domain)'],
    ['en', 'uncheckable', false, '\n**Sender of the mail:** not checkable (there is no result of the receiving server\'s check for this mail)'],
    ['en', 'uncheckable', true, '\n⚠ **Sender of the mail:** not checkable (there is no result of the receiving server\'s check for this mail)'],
    ['de', 'confirmed', false, '\n**Absender der Mail:** Domain bestätigt (der empfangende Server hat die Domain des Absenders bestätigt, nicht die ganze Adresse)'],
    ['de', 'confirmed', true, '\n**Absender der Mail:** Domain bestätigt (der empfangende Server hat die Domain des Absenders bestätigt, nicht die ganze Adresse)'],
    ['de', 'unconfirmed', false, '\n**Absender der Mail:** nicht bestätigt (der empfangende Server bestätigt die Domain des Absenders nicht)'],
    ['de', 'unconfirmed', true, '\n⚠ **Absender der Mail:** nicht bestätigt (der empfangende Server bestätigt die Domain des Absenders nicht)'],
    ['de', 'uncheckable', false, '\n**Absender der Mail:** nicht prüfbar (zu dieser Mail liegt kein Prüfergebnis des empfangenden Servers vor)'],
    ['de', 'uncheckable', true, '\n⚠ **Absender der Mail:** nicht prüfbar (zu dieser Mail liegt kein Prüfergebnis des empfangenden Servers vor)'],
  ] as const)('sender %s %s, blocks %s', (lang, check, blocks, text) => {
    expect(line(MAIL_DIALOG[lang].senderCheck(check, blocks))).toBe(text);
  });
  it.each([
    ['en', 'contact', ['“Kunde AG”'], '\n**In bexio:** a@x.example is the address of contact “Kunde AG”'],
    ['en', 'contact', ['“A”', '“B”'], '\n**In bexio:** a@x.example is the address of contacts “A”, “B”'],
    ['en', 'none', [], '\n⚠ **In bexio:** a@x.example is not the address of any contact'],
    ['en', 'unavailable', [], '\n⚠ **In bexio:** a@x.example could not be looked up'],
    ['de', 'contact', ['„Kunde AG“'], '\n**In bexio:** a@x.example steht bei Kontakt „Kunde AG“'],
    ['de', 'contact', ['„A“', '„B“'], '\n**In bexio:** a@x.example steht bei den Kontakten „A“, „B“'],
    ['de', 'none', [], '\n⚠ **In bexio:** a@x.example steht bei keinem Kontakt'],
    ['de', 'unavailable', [], '\n⚠ **In bexio:** a@x.example konnte nicht gesucht werden'],
  ] as const)('bexio %s %s %j', (lang, found, quoted, text) => {
    const names = quoted.map((q) => q.slice(1, -1));
    expect(line(MAIL_DIALOG[lang].bexioContact('a@x.example', found, names))).toBe(text);
  });
  it('marks the sender line on a reply\'s card only with bexio connected', async () => {
    provider.fetch.mockResolvedValue(original(31));
    const prepared = await prepareReply(registry, undefined, { uid: 31, body: 'Gern.' }, 'de');
    if (!prepared.ok) throw new Error(prepared.message);
    expect(flattenPrompt(prepared.withContacts({ connected: false }).preview)).toContain('\n**Absender der Mail:** nicht prüfbar');
    expect(flattenPrompt(prepared.withContacts({ connected: false }).preview)).not.toContain('⚠');
    expect(flattenPrompt(prepared.withContacts(found('Kunde AG')).preview)).toContain('\n⚠ **Absender der Mail:** nicht prüfbar');
  });
});

describe('when a reply looks its recipients up', () => {
  function asking(answer = 'cancel', principal: object = { kind: 'owner' }): IAgent {
    return { principal, ownerKnown: { known: () => 'known' }, promptUser: vi.fn(async () => answer) } as unknown as IAgent;
  }
  it('looks nothing up for a reply refused before the question', async () => {
    provider.fetch.mockResolvedValue(original(20, { isAutoReply: true }));
    await createMailReplyTool(registry).handler({ uid: 20, body: 'Gern.' }, asking());
    expect(lookup.fn, 'auto-reply').not.toHaveBeenCalled();
    provider.fetch.mockResolvedValue(original(21, { from: [{ address: 'max@' }] }));
    const r21 = await createMailReplyTool(registry).handler({ uid: 21, body: 'Gern.' }, asking());
    expect(r21).toMatch(/^Not sent: lynox could not read/);
    expect(lookup.fn, r21).not.toHaveBeenCalled();
    provider.fetch.mockResolvedValue(original(22));
    const mandate = { principal: { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'TEST-GRANT-EVA' }, ownerKnown: { known: () => 'foreign' }, promptUser: vi.fn(async () => 'send') } as unknown as IAgent;
    const refused = await createMailReplyTool(registry).handler({ uid: 22, body: 'Gern.' }, mandate);
    expect(refused).toMatch(/^Not sent: the owner of this instance did not name "max@kunde\.example"; /);
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it('files a reply with the contacts it found', async () => {
    provider.fetch.mockResolvedValue(original(23));
    lookup.fn.mockResolvedValue(none);
    const filed: ApprovalFiling[] = [];
    const agent = { principal: { kind: 'owner' }, fileApproval: vi.fn((f: ApprovalFiling) => { filed.push(f); return { ok: true, id: 'e-1', message: 'Queued.' }; }) } as unknown as IAgent;
    await runInCallSlot({ filing: true }, () => createMailReplyTool(registry).handler({ uid: 23, body: 'Gern.' }, agent));
    const f = filed[0];
    expect(f?.kind === 'mail_reply' ? f.payload.bexioContacts : 'not a reply').toEqual([{ address: 'max@kunde.example', found: 'none' }]);
  });
});

describe('which checks a reply did not pass', () => {
  const base = { original: { from: 'max@kunde.example', to: [], cc: [], subject: '', date: '' } } as unknown as MailReplyPayload;
  const with_ = (senderCheck: 'confirmed' | 'unconfirmed' | 'uncheckable' | undefined, bexioContacts: MailReplyPayload['bexioContacts']): MailReplyPayload =>
    ({ ...base, original: { ...base.original, ...(senderCheck !== undefined ? { senderCheck } : {}) }, ...(bexioContacts !== undefined ? { bexioContacts } : {}) });
  it('is none with no bexio connected, whatever the sender check', () => {
    expect(replyChecksNotPassed(with_('unconfirmed', undefined))).toEqual([]);
  });
  it('is none when the sender is confirmed and every recipient is a contact', () => {
    expect(replyChecksNotPassed(with_('confirmed', [{ address: 'a@b.example', found: 'contact', names: ['A'] }]))).toEqual([]);
  });
  it('names a sender that is not confirmed or not checkable, a missing check counting as not checkable', () => {
    const contact = [{ address: 'a@b.example', found: 'contact' as const, names: ['A'] }];
    expect(replyChecksNotPassed(with_('unconfirmed', contact))).toEqual(['the sender of the mail is not confirmed']);
    expect(replyChecksNotPassed(with_('uncheckable', contact))).toEqual(['the sender of the mail is not checkable']);
    expect(replyChecksNotPassed(with_(undefined, contact))).toEqual(['the sender of the mail is not checkable']);
  });
  it('names a recipient that is no contact or could not be looked up', () => {
    expect(replyChecksNotPassed(with_('confirmed', [{ address: 'a@b.example', found: 'none' }]))).toEqual(['a recipient is the address of no bexio contact']);
    expect(replyChecksNotPassed(with_('confirmed', [{ address: 'a@b.example', found: 'unavailable' }]))).toEqual(['a recipient could not be looked up in bexio']);
  });
});

describe('the question of a reply', () => {
  function agent(answer: string): { agent: IAgent; metas: (PromptMeta | undefined)[] } {
    const metas: (PromptMeta | undefined)[] = [];
    const promptUser = vi.fn(async (_q: PromptText, _o?: unknown, meta?: PromptMeta) => { metas.push(meta); return answer; });
    return { agent: { principal: { kind: 'owner' }, ownerKnown: { known: () => 'known' }, promptUser } as unknown as IAgent, metas };
  }

  it('is not blocked with bexio connected when the sender is confirmed and the recipient is a contact', async () => {
    provider.fetch.mockResolvedValue(original(10, CONFIRMED));
    lookup.fn.mockResolvedValue(found('Kunde AG'));
    const { agent: a, metas } = agent('send');
    await createMailReplyTool(registry).handler({ uid: 10, body: 'Gern.' }, a);
    expect(metas[0]?.blocked).toBeUndefined();
    expect(provider.send).toHaveBeenCalled();
  });

  it('is blocked with bexio connected when the sender is not confirmed, or the recipient is no contact', async () => {
    for (const [over, contacts] of [[{}, found('Kunde AG')], [CONFIRMED, none]] as const) {
      provider.fetch.mockResolvedValue(original(11, over));
      lookup.fn.mockResolvedValue(contacts);
      const { agent: a, metas } = agent('send');
      await createMailReplyTool(registry).handler({ uid: 11, body: 'Gern.' }, a);
      expect(metas[0]?.blocked).toBe(true);
      resetMailRateLimits();
    }
  });

  it('is not blocked with no bexio connected, the sender not checkable shown only', async () => {
    provider.fetch.mockResolvedValue(original(12));
    const { agent: a, metas } = agent('send');
    await createMailReplyTool(registry).handler({ uid: 12, body: 'Gern.' }, a);
    expect(metas[0]?.blocked).toBeUndefined();
  });

  it('is refused in a run nobody watches, naming what did not pass, and sends nothing', async () => {
    provider.fetch.mockResolvedValue(original(13));
    lookup.fn.mockResolvedValue(none);
    const { agent: a } = agent(UNATTENDED_BLOCK_ANSWER);
    const out = await createMailReplyTool(registry).handler({ uid: 13, body: 'Gern.' }, a);
    expect(out).toBe('mail_reply was not sent: the sender of the mail is not checkable and a recipient is the address of no bexio contact, and with bexio connected such a reply goes out only after a person approves it. Nobody is here to approve it in this run. Nothing was sent.');
    expect(provider.send).not.toHaveBeenCalled();
  });

  it('looks the recipients up through the calling agent', async () => {
    provider.fetch.mockResolvedValue(original(14, CONFIRMED));
    lookup.fn.mockResolvedValue(found('Kunde AG'));
    const { agent: a } = agent('cancel');
    await createMailReplyTool(registry).handler({ uid: 14, body: 'Gern.' }, a);
    expect(lookup.fn).toHaveBeenCalledWith(['max@kunde.example'], a);
  });
});
