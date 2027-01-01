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
import { UNATTENDED_BLOCK_ANSWER } from '../../../core/prompt-store.js';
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
    const contactsOf = vi.fn(async () => found('Kunde "AG"'));
    const de = await prepareReply(registry, undefined, { uid: 1, body: 'Gern.' }, 'de', contactsOf);
    if (!de.ok) throw new Error(de.message);
    expect(contactsOf).toHaveBeenCalledWith(['max@kunde.example']);
    const shown = flattenPrompt(de.preview);
    expect(shown).toContain('**Absender der Mail:** bestätigt');
    expect(shown).toContain('**In bexio:** max@kunde.example steht bei Kontakt „Kunde \\"AG\\"“');
    expect(de.filing.original.senderCheck).toBe('confirmed');
    expect(de.filing.bexioContacts).toEqual([{ address: 'max@kunde.example', found: 'contact', names: ['Kunde "AG"'] }]);

    provider.fetch.mockResolvedValue(original(2));
    const en = await prepareReply(registry, undefined, { uid: 2, body: 'Sure.' }, 'en', async () => none);
    if (!en.ok) throw new Error(en.message);
    expect(flattenPrompt(en.preview)).toContain('**Sender of the mail:** not checkable');
    expect(flattenPrompt(en.preview)).toContain('**In bexio:** max@kunde.example is the address of no contact');
    expect(en.filing.bexioContacts).toEqual([{ address: 'max@kunde.example', found: 'none' }]);
  });

  it('shows no bexio line and stores no contact check with no bexio connected', async () => {
    provider.fetch.mockResolvedValue(original(3, { authentication: { dmarcPassFrom: 'other.example' } }));
    const prepared = await prepareReply(registry, undefined, { uid: 3, body: 'Sure.' }, 'en', async () => ({ connected: false }));
    if (!prepared.ok) throw new Error(prepared.message);
    expect(flattenPrompt(prepared.preview)).toContain('**Sender of the mail:** not confirmed');
    expect(flattenPrompt(prepared.preview)).not.toContain('In bexio');
    expect(prepared.filing.bexioContacts).toBeUndefined();
  });

  it('looks nothing up for a reply a check before it refuses', async () => {
    provider.fetch.mockResolvedValue(original(4, { isAutoReply: true }));
    const contactsOf = vi.fn(async () => none);
    const prepared = await prepareReply(registry, undefined, { uid: 4, body: 'Sure.' }, 'en', contactsOf);
    expect(prepared.ok).toBe(false);
    expect(contactsOf).not.toHaveBeenCalled();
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
    expect(out).toBe('mail_reply was not sent: the sender of the mail is not checkable; a recipient is the address of no bexio contact, and with bexio connected such a reply goes out only after a person approves it. Nobody is here to approve it in this run. Nothing was sent.');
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
