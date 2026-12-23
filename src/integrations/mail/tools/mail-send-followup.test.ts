/**
 * What mail_send's answer says of a follow-up after a send: a follow-up reminds the owner's
 * devices alone (`followupDuePush`), so a mandate's session is told to say so to the person it
 * works for; the owner's session is not, and nor is a session whose follow-up was not registered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgent } from '../../../types/index.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../../core/request-principal.js';

const sent = vi.hoisted(() => ({ followupId: 'f-1' as string | null }));

vi.mock('../send-core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../send-core.js')>();
  return {
    ...actual,
    sendMail: vi.fn(async () => ({ ok: true, result: { messageId: 'm-1', accepted: ['bob@example.com'], rejected: [] }, followupId: sent.followupId })),
  };
});

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../../../core/stream.js', () => ({ StreamProcessor: vi.fn() }));

const { createMailSendTool } = await import('./mail-send.js');
const { InMemoryMailRegistry } = await import('./registry.js');
const { Agent } = await import('../../../core/agent.js');

const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'TEST-GRANT-EVA' };
const SENTENCE = '\nTell the person in this chat: Only the owner of this instance gets this follow-up as a push.';

function agentOf(principal: RequestPrincipal, dialogLanguage?: 'de' | 'en'): IAgent {
  return { principal, promptUser: async () => 'send', ...(dialogLanguage ? { dialogLanguage } : {}) } as unknown as IAgent;
}

async function send(agent: IAgent, followup = true): Promise<string> {
  const input = { to: 'bob@example.com', subject: 's', body: 'b', ...(followup ? { track_followup: { reminder_in_days: 1, reason: 'r' } } : {}) };
  return String(await createMailSendTool(new InMemoryMailRegistry()).handler(input, agent));
}

describe('mail_send: what its answer says of a follow-up after the send', () => {
  beforeEach(() => { sent.followupId = 'f-1'; });

  it('tells a mandate\'s session that only the owner gets the follow-up as a push', async () => {
    const out = await send(agentOf(MANDATE));
    expect(out).toContain('Follow-up registered: f-1');
    expect(out.endsWith(SENTENCE)).toBe(true);
  });

  it('says it in the language of the dialog', async () => {
    const out = await send(agentOf(MANDATE, 'de'));
    expect(out.endsWith('\nTell the person in this chat: Dieses Follow-up bekommt nur der Inhaber dieser Instanz als Push.')).toBe(true);
  });

  it('says it in the page language of the run, the one the person reads, before the instance\'s', async () => {
    const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', systemPrompt: 'S', principal: MANDATE, language: 'de', runLanguage: 'en' });
    agent.promptUser = async () => 'send';
    expect((await send(agent)).endsWith(SENTENCE)).toBe(true);
    agent.runLanguage = undefined;
    expect((await send(agent)).endsWith('\nTell the person in this chat: Dieses Follow-up bekommt nur der Inhaber dieser Instanz als Push.')).toBe(true);
  });

  it('says nothing of it to the owner\'s session', async () => {
    const out = await send(agentOf(OWNER_PRINCIPAL));
    expect(out).toContain('Follow-up registered: f-1');
    expect(out).not.toContain('Tell the person in this chat');
  });

  it('says nothing of it where no follow-up was asked for or none was registered', async () => {
    expect(await send(agentOf(MANDATE), false)).not.toContain('Tell the person in this chat');
    sent.followupId = null;
    const out = await send(agentOf(MANDATE));
    expect(out).toContain('follow-up registration failed');
    expect(out).not.toContain('Tell the person in this chat');
  });
});
