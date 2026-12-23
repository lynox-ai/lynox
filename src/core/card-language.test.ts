/**
 * A confirmation is one language, the language of the page the person reads.
 *
 * The Web UI's chat says its language with each run (`page_language`). The agent's questions to a
 * person follow it (`runLanguage` → `dialogLanguage`); without it they keep the instance's. A
 * consent asked by the agent says which language it is worded in (`consentLanguage`), and the
 * store keeps that with the consent marker, so the page draws the card's buttons and its other
 * words in the same language, also after a reload or a switch of the page's language.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('./stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from './agent.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { consentMeta } from './consent-ask.js';
import { pageLanguageOf, questionLanguage } from './notice-language.js';
import { PromptStore, consentLanguageOfPayload, consentOfPayload } from './prompt-store.js';
import { newRunTaint } from '../orchestrator/runtime-adapter.js';
import { RunHistory } from './run-history.js';
import type { PromptMeta } from '../types/index.js';

const agentWith = (language: string, runLanguage?: 'de' | 'en'): Agent =>
  new Agent({ name: 'test', model: 'claude-sonnet-4-6', systemPrompt: 'S', principal: OWNER_PRINCIPAL, language, ...(runLanguage !== undefined ? { runLanguage } : {}) });

describe('the agent asks in the page language of its run', () => {
  it('takes the run\'s page language over the instance\'s, and the instance\'s without one', () => {
    expect(agentWith('de').dialogLanguage).toBe('de');
    expect(agentWith('de', 'en').dialogLanguage).toBe('en');
    expect(agentWith('en', 'de').dialogLanguage).toBe('de');
  });

  it('follows a run language set later, and falls back when the next run has none', () => {
    const agent = agentWith('de');
    agent.runLanguage = 'en';
    expect(agent.dialogLanguage).toBe('en');
    agent.runLanguage = undefined;
    expect(agent.dialogLanguage).toBe('de');
  });

  it('marks a consent it asks with the language it is worded in, and nothing else', async () => {
    const seen: Array<PromptMeta | undefined> = [];
    const agent = agentWith('de', 'en');
    agent.promptUser = async (_q, _o, meta) => { seen.push(meta); return 'cancel'; };
    await agent.promptUser!('q', ['send', 'cancel'], consentMeta('send'));
    await agent.promptUser!('a question of the model', ['a', 'b']);
    expect(seen[0]?.consent).toBe('send');
    expect(seen[0]?.consentLanguage).toBe('en');
    // A model's question is no consent, and gets no language marker the page could read as one.
    expect(seen[1]?.consentLanguage).toBeUndefined();
    expect(seen[1]?.consent).toBeUndefined();
  });

  it('keeps the language a caller already set: a child\'s question forwarded through its parent', async () => {
    const seen: Array<PromptMeta | undefined> = [];
    const parent = agentWith('de', 'en');
    parent.promptUser = async (_q, _o, meta) => { seen.push(meta); return 'cancel'; };
    await parent.promptUser!('q', ['allow', 'deny'], consentMeta('guard', { consentLanguage: 'de' }));
    expect(seen[0]?.consentLanguage).toBe('de');
  });
});

describe('the agent\'s own warnings in a card', () => {
  it('follow the page language of the run before the notice language', () => {
    const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', systemPrompt: 'S', principal: OWNER_PRINCIPAL, language: 'de', noticeLanguage: 'de', runLanguage: 'en' });
    const own = (): string => (agent as unknown as { _noticeLanguage(): string })._noticeLanguage();
    expect(own()).toBe('en');
    agent.runLanguage = undefined;
    expect(own()).toBe('de');
  });
});

describe('questionLanguage and pageLanguageOf', () => {
  it('puts the page language before the notice language', () => {
    expect(questionLanguage({ runLanguage: 'en', noticeLanguage: 'de' })).toBe('en');
    expect(questionLanguage({ noticeLanguage: 'de' })).toBe('de');
    expect(questionLanguage({ runLanguage: 'de' })).toBe('de');
  });

  it('reads only a language the engine has words for', () => {
    expect(pageLanguageOf('de')).toBe('de');
    expect(pageLanguageOf('en')).toBe('en');
    for (const other of ['fr', 'DE', 'de-CH', '', 1, null, undefined, { de: true }]) expect(pageLanguageOf(other)).toBeUndefined();
  });

  it('carries the calling run\'s page language into a workflow\'s steps', () => {
    expect(newRunTaint({ runLanguage: 'en', noticeLanguage: 'de' } as never).runLanguage).toBe('en');
    expect(newRunTaint({ noticeLanguage: 'de' } as never).runLanguage).toBeUndefined();
  });
});

describe('the store keeps a consent\'s language with its marker', () => {
  let history: RunHistory;
  let db: Database.Database;
  let store: PromptStore;
  beforeEach(() => {
    history = new RunHistory(':memory:');
    db = history.getDb();
    store = new PromptStore(db);
  });
  afterEach(() => history.close());

  const payloadOf = (id: string): string | null => (db.prepare('SELECT payload_json FROM pending_prompts WHERE id = ?').get(id) as { payload_json: string | null }).payload_json;

  it('stores the language with a consent and reads it back', () => {
    const id = store.insertAskUser('s1', 'Send?', ['send', 'cancel'], false, undefined, undefined, undefined, undefined, 'send', undefined, 'en');
    expect(consentOfPayload(payloadOf(id))).toBe('send');
    expect(consentLanguageOfPayload(payloadOf(id))).toBe('en');
  });

  it('stores nothing for a question that is no consent, even when a language is passed', () => {
    const id = store.insertAskUser('s2', 'Which one?', ['a', 'b'], false, undefined, undefined, undefined, undefined, undefined, undefined, 'de');
    expect(payloadOf(id)).toBeNull();
  });

  it('reads no language from a consent stored without one, or from a payload that is no consent', () => {
    const id = store.insertAskUser('s3', 'Send?', ['send', 'cancel'], false, undefined, undefined, undefined, undefined, 'send');
    expect(consentLanguageOfPayload(payloadOf(id))).toBeUndefined();
    expect(consentLanguageOfPayload('{"kind":"consent","consent":"send","lang":"fr"}')).toBeUndefined();
    expect(consentLanguageOfPayload('{"kind":"other","consent":"send","lang":"de"}')).toBeUndefined();
    expect(consentLanguageOfPayload('{"lang":"de"}')).toBeUndefined();
    expect(consentLanguageOfPayload(null)).toBeUndefined();
  });
});
