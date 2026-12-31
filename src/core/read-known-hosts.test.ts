import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolEntry, PromptText } from '../types/index.js';
import type { OriginRefusal } from './origin-notices.js';

/**
 * A connected API's host counts for reads after foreign content when the owner chose it: the
 * exact `base_url` host of a profile the owner accepted at a save or saved in a tool batch that
 * began before any foreign content. Never for a send, never for a profile a mandate wrote.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('./stream.js', () => ({ StreamProcessor: vi.fn() }));
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) },
}));
let lynoxDir: string;
vi.mock('./config.js', async (orig) => ({ ...(await orig<object>()), getLynoxDir: () => lynoxDir }));

import { Agent } from './agent.js';
import { ApiStore, keepsEndpointMark, type ApiProfile } from './api-store.js';
import { OwnerKnownTargets } from './owner-known-targets.js';
import { ConversationLatch } from './conversation-latch.js';
import { flattenPrompt } from './prompt-value.js';
import { createToolContext } from './tool-context.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import { apiSetupTool } from '../tools/builtin/api-setup.js';
import { bindingsAsMigrated } from '../../tests/helpers/vault-bindings.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';

const COMPLETE = {
  rate_limit: { requests_per_minute: 60 },
  endpoints: [{ method: 'GET', path: '/items', description: 'List items' }],
  guidelines: ['Read only'],
  avoid: ['No writes'],
} as const;

function profile(id: string, baseUrl: string, extra: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: id, base_url: baseUrl, description: 'An API', auth: { type: 'none' }, ...COMPLETE, ...extra } as ApiProfile;
}

describe('ApiStore.readKnownHosts', () => {
  it('counts the exact host of a profile saved clean, and nothing else: an acceptance without a conversation mark counts nowhere', () => {
    const store = new ApiStore();
    store.register(profile('clean', 'https://api.clean.example/v1', { owner_clean_host: 'api.clean.example' }));
    store.register(profile('acked', 'https://api.acked.example/v1', { custom_endpoint_ack: { accepted: true, hosts: ['api.acked.example'], accepted_at: '2026-11-20T00:00:00Z' } }));
    store.register(profile('plain', 'https://api.plain.example/v1'));
    store.register(profile('moved', 'https://api.moved.example/v1', { owner_clean_host: 'api.old.example' }));
    store.register(profile('mandate', 'https://api.mandate.example/v1', { owner_clean_host: 'api.mandate.example', created_by: 'mandate:helper@example.com' }));
    store.register(profile('ackother', 'https://api.ackother.example/v1', { custom_endpoint_ack: { accepted: true, hosts: ['auth.ackother.example'], accepted_at: '2026-11-20T00:00:00Z' } }));
    expect([...store.readKnownHosts()].sort()).toEqual(['api.clean.example']);
    expect([...store.readKnownHosts('thread-a')].sort()).toEqual(['api.clean.example']);
  });

  it('counts no stamp nor chat acceptance on a connection whose token endpoint a person with access chose, until the owner sets their own', () => {
    const marked = { owner_clean_host: 'api.adopted.example', custom_endpoint_ack: { accepted: true as const, hosts: ['api.adopted.example'], accepted_at: '2026-12-19T00:00:00Z', after_foreign_thread: 'thread-a' } };
    const adopted = new ApiStore();
    adopted.register(profile('adopted', 'https://api.adopted.example/v1', { ...marked, endpoint_from_mandate: true }));
    expect(adopted.readKnownHosts().has('api.adopted.example')).toBe(false);
    expect(adopted.readKnownHosts('thread-a').has('api.adopted.example')).toBe(false);
    // Control: the same profile without the mark counts.
    const own = new ApiStore();
    own.register(profile('adopted', 'https://api.adopted.example/v1', marked));
    expect(own.readKnownHosts().has('api.adopted.example')).toBe(true);
    expect(own.readKnownHosts('thread-a').has('api.adopted.example')).toBe(true);
  });

  it('counts an acceptance given after foreign content only in the conversation it was given in, and one from before that mark nowhere', () => {
    const ack = (extra: object) => ({ custom_endpoint_ack: { accepted: true as const, hosts: ['api.bound.example'], accepted_at: '2026-12-19T00:00:00Z', ...extra } });
    const bound = new ApiStore();
    bound.register(profile('bound', 'https://api.bound.example/v1', ack({ after_foreign_thread: 'thread-a' })));
    expect(bound.readKnownHosts('thread-a').has('api.bound.example')).toBe(true);
    expect(bound.readKnownHosts('thread-b').has('api.bound.example')).toBe(false);
    expect(bound.readKnownHosts().has('api.bound.example')).toBe(false);
    expect(bound.readKnownHosts('').has('api.bound.example')).toBe(false);

    const nowhere = new ApiStore();
    nowhere.register(profile('bound', 'https://api.bound.example/v1', ack({ after_foreign_thread: '' })));
    expect(nowhere.readKnownHosts('').has('api.bound.example')).toBe(false);
    expect(nowhere.readKnownHosts('thread-a').has('api.bound.example')).toBe(false);

    const unmarked = new ApiStore();
    unmarked.register(profile('bound', 'https://api.bound.example/v1', ack({})));
    expect(unmarked.readKnownHosts('thread-b').has('api.bound.example')).toBe(false);
    expect(unmarked.readKnownHosts().has('api.bound.example')).toBe(false);
    expect(unmarked.readKnownHosts('').has('api.bound.example')).toBe(false);

    // A stamp from a clean save still counts everywhere, whatever the acceptance is bound to.
    const stamped = new ApiStore();
    stamped.register(profile('bound', 'https://api.bound.example/v1', { ...ack({ after_foreign_thread: 'thread-a' }), owner_clean_host: 'api.bound.example' }));
    expect(stamped.readKnownHosts('thread-b').has('api.bound.example')).toBe(true);
  });
});

describe('api_setup stamps a save the owner made in a batch that began clean', () => {
  beforeEach(() => { lynoxDir = mkdtempSync(join(tmpdir(), 'lynox-read-known-')); });
  afterEach(() => { rmSync(lynoxDir, { recursive: true, force: true }); });

  function agentFor(store: ApiStore, tainted: boolean, run: { writeAuthor?: string; sendOrigin?: unknown; currentThreadId?: string; dialogLanguage?: 'en' | 'de'; principal?: unknown } = { writeAuthor: 'owner' }, asked: string[] = []) {
    return {
      principal: OWNER_PRINCIPAL,
      batchStartedTainted: () => tainted,
      heldProviderSearch: () => false,
      ...run,
      sessionCounters: { httpRequests: 0 },
      promptUser: async (q: string | PromptText) => { asked.push(flattenPrompt(q)); return 'allow'; },
      secretStore: { resolve: (): string | null => null, listNames: (): string[] => [] },
      toolContext: { ...createToolContext({}), auditLog: testAuditLog().log, apiStore: store, vaultNameBindings: bindingsAsMigrated(store) },
    } as never;
  }

  it('a batch that began clean stamps the host; one that began after foreign content does not, and drops a stamp the input carries', async () => {
    const store = new ApiStore();
    const clean = await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, false)) as string;
    expect(clean).toContain('Created API profile');
    expect(store.get('crm')?.owner_clean_host).toBe('api.crm.example');
    expect(store.readKnownHosts().has('api.crm.example')).toBe(true);

    const forged = await apiSetupTool.handler({ action: 'update', profile: profile('crm', 'https://api.crm.example/v1', { owner_clean_host: 'api.crm.example' }) }, agentFor(store, true, { writeAuthor: 'owner', currentThreadId: 'thread-a' })) as string;
    expect(forged).toContain('API profile');
    expect(store.get('crm')?.owner_clean_host).toBeUndefined();
    // The acceptance the owner answered at this save counts, but in this conversation only: it was
    // given after foreign content, and it is persisted for the whole engine.
    expect(store.get('crm')?.custom_endpoint_ack?.accepted).toBe(true);
    expect(store.get('crm')?.custom_endpoint_ack?.after_foreign_thread).toBe('thread-a');
    expect(store.readKnownHosts('thread-a').has('api.crm.example')).toBe(true);
    expect(store.readKnownHosts('thread-b').has('api.crm.example')).toBe(false);
    expect(store.readKnownHosts().has('api.crm.example')).toBe(false);
  });

  const CHAT_ONLY_EN = 'Your acceptance counts only in this chat. In other chats that have read content from outside lynox, lynox asks you before it reads from api.crm.example, and scheduled runs that read such content, or were set up in a chat that did, leave that read out.\n\nAccept and save this connection?';
  const CHAT_ONLY_DE = 'Deine Annahme gilt nur in diesem Chat. In anderen Chats, die Inhalt von aussen gelesen haben, fragt lynox dich, bevor es von api.crm.example liest, und geplante Läufe, die solchen Inhalt gelesen haben oder in einem Chat damit eingerichtet wurden, lassen dieses Lesen aus.\n\nDiese Verbindung annehmen und speichern?';

  const NO_CHAT_EN = 'Accepting saves this connection, but it lets no chat read from api.crm.example without asking once that chat has read content from outside lynox. lynox then asks you each time, and scheduled runs that read such content, or were set up in a chat that did, leave that read out.\n\nAccept and save this connection?';
  const NO_CHAT_DE = 'Annehmen speichert diese Verbindung, erlaubt aber keinem Chat, ohne Rückfrage von api.crm.example zu lesen, sobald er Inhalt von aussen gelesen hat. lynox fragt dich dann jedes Mal, und geplante Läufe, die solchen Inhalt gelesen haben oder in einem Chat damit eingerichtet wurden, lassen dieses Lesen aus.\n\nDiese Verbindung annehmen und speichern?';

  for (const [language, sentence, noChat] of [['en', CHAT_ONLY_EN, NO_CHAT_EN], ['de', CHAT_ONLY_DE, NO_CHAT_DE]] as const) {
    for (const [label, thread] of [['without a conversation', {}], ['with an empty conversation id', { currentThreadId: '' }]] as const) {
      it(`the save question says, in ${language}, that a save ${label} counts in no chat, and records it so`, async () => {
        const store = new ApiStore(); const asked: string[] = [];
        await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, true, { writeAuthor: 'owner', dialogLanguage: language, ...thread }, asked));
        expect(asked).toHaveLength(1);
        expect(asked[0]).toContain(noChat);
        expect(asked[0]).not.toContain(sentence.split('.')[0]);
        expect(store.get('crm')?.custom_endpoint_ack?.after_foreign_thread).toBe('');
        expect(store.readKnownHosts('thread-a').has('api.crm.example')).toBe(false);
        expect(store.readKnownHosts('').has('api.crm.example')).toBe(false);
      });
    }

    it(`the save question says the acceptance counts in this chat only, in ${language}, exactly when it will`, async () => {
      const tainted = new ApiStore(); const askedTainted: string[] = [];
      await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(tainted, true, { writeAuthor: 'owner', currentThreadId: 'thread-a', dialogLanguage: language }, askedTainted));
      expect(askedTainted).toHaveLength(1);
      expect(askedTainted[0]).toContain(sentence);
      expect(askedTainted[0]).not.toContain(noChat.split(',')[0]);
      expect(tainted.get('crm')?.custom_endpoint_ack?.after_foreign_thread).toBe('thread-a');

      const clean = new ApiStore(); const askedClean: string[] = [];
      await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(clean, false, { writeAuthor: 'owner', currentThreadId: 'thread-a', dialogLanguage: language }, askedClean));
      expect(askedClean).toHaveLength(1);
      expect(askedClean[0]).not.toContain(sentence.split('.')[0]);
      expect(askedClean[0]).not.toContain(noChat.split(',')[0]);
      expect(clean.get('crm')?.custom_endpoint_ack?.accepted).toBe(true);
      expect(clean.get('crm')?.custom_endpoint_ack?.after_foreign_thread).toBeUndefined();
      expect(clean.readKnownHosts('thread-b').has('api.crm.example')).toBe(true);
    });

    // A profile a mandate saves never counts for a read after outside content, in its own chat
    // either (`readKnownHosts` skips it), so its question never says it counts in this chat (U-824).
    it(`in a mandate's chat the save question, in ${language}, says no chat reads without asking`, async () => {
      const store = new ApiStore(); const asked: string[] = [];
      const mandate = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'TEST-MANDATE-1' };
      await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, true, { writeAuthor: 'owner', currentThreadId: 'thread-a', dialogLanguage: language, principal: mandate }, asked));
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(noChat);
      expect(asked[0]).not.toContain(sentence.split('.')[0]);
      expect(store.get('crm')?.created_by, 'positive control: the mandate wrote it').toMatch(/^mandate:/);
      expect(store.readKnownHosts('thread-a').has('api.crm.example')).toBe(false);
    });
  }

  // A connection the owner adopted keeps the token endpoint a mandate chose until the owner sets
  // their own; `readKnownHosts` counts nothing on it, so a save neither stamps it nor says it counts.
  for (const [language, sentence, noChat] of Array.of(['en', CHAT_ONLY_EN, NO_CHAT_EN] as const, ['de', CHAT_ONLY_DE, NO_CHAT_DE] as const)) {
    it(`on an adopted connection whose token endpoint a mandate chose, the save question, in ${language}, says no chat reads without asking`, async () => {
      const store = new ApiStore(); const asked: string[] = [];
      store.register(profile('crm', 'https://api.crm.example/v1', { endpoint_from_mandate: true }));
      await apiSetupTool.handler({ action: 'update', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, true, { writeAuthor: 'owner', currentThreadId: 'thread-a', dialogLanguage: language }, asked));
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(noChat);
      expect(asked[0]).not.toContain(sentence.split('.')[0]);
      expect(store.get('crm')?.endpoint_from_mandate, 'positive control: the mark stays').toBe(true);
      expect(store.readKnownHosts('thread-a').has('api.crm.example')).toBe(false);
    });
  }

  it('a save in the owner\'s clean batch does not stamp an adopted connection whose token endpoint a mandate chose', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { endpoint_from_mandate: true }));
    await apiSetupTool.handler({ action: 'update', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, false));
    expect(store.get('crm')?.endpoint_from_mandate, 'positive control: the mark stays').toBe(true);
    expect(store.get('crm')?.owner_clean_host).toBeUndefined();
  });

  // The save that adopts a mandate's connection: the store marks it as it saves it, so the save
  // neither stamps it nor says the acceptance counts in this chat.
  it('the save that adopts a mandate\'s connection with its endpoint says no chat reads without asking, and stamps nothing in a clean batch', async () => {
    const tainted = new ApiStore(); const asked: string[] = [];
    tainted.register(profile('crm', 'https://api.crm.example/v1', { created_by: 'mandate:helper@example.invalid' }));
    await apiSetupTool.handler({ action: 'update', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(tainted, true, { writeAuthor: 'owner', currentThreadId: 'thread-a' }, asked));
    expect(tainted.get('crm')?.created_by, 'positive control: the owner adopted it').toBeUndefined();
    expect(tainted.get('crm')?.endpoint_from_mandate, 'positive control: the store marked it').toBe(true);
    expect(asked.some((q) => q.includes(NO_CHAT_EN))).toBe(true);
    expect(asked.some((q) => q.includes(CHAT_ONLY_EN.split('.')[0]!))).toBe(false);
    expect(tainted.readKnownHosts('thread-a').has('api.crm.example')).toBe(false);

    const clean = new ApiStore();
    clean.register(profile('crm', 'https://api.crm.example/v1', { created_by: 'mandate:helper@example.invalid' }));
    await apiSetupTool.handler({ action: 'update', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(clean, false));
    expect(clean.get('crm')?.endpoint_from_mandate, 'positive control: the store marked it').toBe(true);
    expect(clean.get('crm')?.owner_clean_host).toBeUndefined();
  });

  it('keepsEndpointMark: the mark stays with the token endpoint and goes with a new one, as the store saves it', () => {
    const oauth = (tokenUrl: string) => ({ auth: { type: 'oauth2', oauth: { token_url: tokenUrl } } } as Partial<ApiProfile>);
    const stored = profile('crm', 'https://api.crm.example/v1', { ...oauth('https://auth.mandate.example/token'), endpoint_from_mandate: true });
    const unmarked = profile('crm', 'https://api.crm.example/v1', oauth('https://auth.mandate.example/token'));
    expect(keepsEndpointMark(stored, profile('crm', 'https://api.crm.example/v1', oauth('https://auth.mandate.example/token')), false)).toBe(true);
    expect(keepsEndpointMark(stored, profile('crm', 'https://api.crm.example/v1', oauth('https://auth.owner.example/token')), false)).toBe(false);
    expect(keepsEndpointMark(unmarked, profile('crm', 'https://api.crm.example/v1', oauth('https://auth.mandate.example/token')), true)).toBe(true);
    expect(keepsEndpointMark(unmarked, profile('crm', 'https://api.crm.example/v1', oauth('https://auth.owner.example/token')), true)).toBe(false);
    expect(keepsEndpointMark(unmarked, unmarked, false), 'CONTROL: no mark, no adoption').toBe(false);
    expect(keepsEndpointMark(undefined, unmarked, true), 'CONTROL: nothing stored').toBe(false);
  });

  it('CONTROL: the same clean save stamps a connection that carries no such mark', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1'));
    await apiSetupTool.handler({ action: 'update', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, false));
    expect(store.get('crm')?.owner_clean_host).toBe('api.crm.example');
    expect(store.readKnownHosts().has('api.crm.example')).toBe(true);
  });

  it('an acceptance given after foreign content outside any conversation counts nowhere, and a mark in the input is not taken', async () => {
    const store = new ApiStore();
    const forgedMark = { custom_endpoint_ack: { accepted: true as const, hosts: ['api.crm.example'], accepted_at: '2026-12-19T00:00:00Z', after_foreign_thread: 'thread-a' } };
    await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1', forgedMark) }, agentFor(store, true));
    expect(store.get('crm')?.custom_endpoint_ack?.after_foreign_thread).toBe('');
    expect(store.readKnownHosts('').has('api.crm.example')).toBe(false);
    expect(store.readKnownHosts('thread-a').has('api.crm.example')).toBe(false);
  });

  it('a mark in the input is not taken by a save in the owner\'s clean batch either', async () => {
    const store = new ApiStore();
    const forgedMark = { custom_endpoint_ack: { accepted: true as const, hosts: ['api.crm.example'], accepted_at: '2026-12-19T00:00:00Z', after_foreign_thread: 'thread-x' } };
    await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1', forgedMark) }, agentFor(store, false, { writeAuthor: 'owner', currentThreadId: 'thread-a' }));
    expect(store.get('crm')?.custom_endpoint_ack?.accepted).toBe(true);
    expect(store.get('crm')?.custom_endpoint_ack?.after_foreign_thread).toBeUndefined();
  });

  it('CONTROL: a save whose base_url host is a listed sub-processor asks without the sentence, though the batch is not clean', async () => {
    const store = new ApiStore(); const asked: string[] = [];
    // Its token endpoint lies outside the list, so the save is asked about and an acceptance is
    // recorded; the read a later call checks is the base_url host, which the acceptance does not name.
    const vetted = profile('vetted', 'https://api.anthropic.com/v1', {
      auth: { type: 'oauth2', vault_keys: ['V_ID', 'V_SECRET'], oauth: { grant_type: 'client_credentials', token_url: 'https://auth.vetted-token.example/token', client_id_key: 'V_ID', client_secret_key: 'V_SECRET' } },
    } as Partial<ApiProfile>);
    await apiSetupTool.handler({ action: 'create', profile: vetted }, agentFor(store, true, { writeAuthor: 'owner', currentThreadId: 'thread-a' }, asked));
    const saveQuestion = asked.filter((q) => q.includes('Accept and save this connection?'));
    expect(saveQuestion, 'the save is asked about').toHaveLength(1);
    expect(saveQuestion[0]).toContain('auth.vetted-token.example');
    for (const q of asked) expect(q).not.toContain('Your acceptance counts only in this chat');
    expect(store.get('vetted')?.custom_endpoint_ack?.hosts).toEqual(['auth.vetted-token.example']);
  });

  for (const missing of ['batchStartedTainted', 'heldProviderSearch'] as const) {
    it(`an agent without ${missing} does not stamp`, async () => {
      const store = new ApiStore();
      const agent = { ...(agentFor(store, false) as object), [missing]: undefined } as never;
      const out = await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agent) as string;
      expect(out).toContain('Created API profile');
      expect(store.get('crm')?.owner_clean_host).toBeUndefined();
    });
  }

  for (const [label, run] of [
    ["a trigger's run", { writeAuthor: 'trigger:t1' }],
    ["a workflow's run", { writeAuthor: 'workflow:w1' }],
    ['a run whose author is not known', {}],
    ['a sub-agent of the owner\'s chat', { writeAuthor: 'owner', sendOrigin: { kind: 'childAgent' } }],
  ] as const) {
    it(`a clean save in ${label} under the owner's principal does not stamp`, async () => {
      const store = new ApiStore();
      const out = await apiSetupTool.handler({ action: 'create', profile: profile('crm', 'https://api.crm.example/v1') }, agentFor(store, false, run)) as string;
      expect(out).toContain('Created API profile');
      expect(store.get('crm')?.owner_clean_host).toBeUndefined();
    });
  }
});

type Result = { content: unknown; is_error?: boolean };
type Exec = { _executeOneInner(tc: unknown): Promise<Result> };

function http(): ToolEntry & { sent: string[] } {
  const sent: string[] = [];
  return {
    ...(httpRequestTool as unknown as ToolEntry),
    sent,
    handler: async (input: { url: string }) => { sent.push(input.url); return 'ok'; },
  } as unknown as ToolEntry & { sent: string[] };
}

function agentWith(tool: ToolEntry, store: ApiStore, asked: string[], lang: 'en' | 'de' = 'en', thread?: string): Agent {
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: lang,
    tools: [tool],
    promptUser: async (q: string | PromptText) => { asked.push(flattenPrompt(q)); return 'deny'; },
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
    conversationLatch: ConversationLatch.detached(),
    toolContext: { ...createToolContext({}), apiStore: store },
  } as ConstructorParameters<typeof Agent>[0]);
  agent.restoreConversationTaint();
  if (thread !== undefined) agent.currentThreadId = thread;
  return agent;
}

const call = (agent: Agent, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `h${Math.random()}`, name: 'http_request', input });

describe('a GET to a connected API after foreign content', () => {
  const store = new ApiStore();
  store.register(profile('crm', 'https://api.crm.example/v1', { owner_clean_host: 'api.crm.example' }));
  store.register(profile('old', 'https://api.old.example/v1'));

  it('to the host of a profile the owner saved clean is sent without a question', async () => {
    const tool = http(); const asked: string[] = [];
    await call(agentWith(tool, store, asked), { url: 'https://api.crm.example/v1/items?page=2' });
    expect(asked).toEqual([]);
    expect(tool.sent).toEqual(['https://api.crm.example/v1/items?page=2']);
  });

  it('to a subdomain of that host is asked about: the host counts exactly', async () => {
    const tool = http(); const asked: string[] = [];
    await call(agentWith(tool, store, asked), { url: 'https://x.api.crm.example/v1/items' });
    expect(asked).toHaveLength(1);
    expect(tool.sent).toEqual([]);
  });

  it('a write to that host is still asked about: a profile never makes a send target known', async () => {
    const tool = http(); const asked: string[] = [];
    await call(agentWith(tool, store, asked), { url: 'https://api.crm.example/v1/items', method: 'POST', body: '{"a":1}' });
    expect(asked).toHaveLength(1);
    expect(tool.sent).toEqual([]);
  });

  for (const lang of ['en', 'de'] as const) {
    it(`to the host of a profile without stamp or acceptance is asked about in ${lang} word for word as a host no profile names, with no advice to save the connection again`, async () => {
      const toolOld = http(); const askedOld: string[] = [];
      await call(agentWith(toolOld, store, askedOld, lang), { url: 'https://api.old.example/p' });
      const toolElse = http(); const askedElse: string[] = [];
      await call(agentWith(toolElse, store, askedElse, lang), { url: 'https://elsewhere.example/p' });
      expect(askedOld).toHaveLength(1);
      expect(askedElse).toHaveLength(1);
      expect(askedOld[0]).toMatch(lang === 'de' ? /^Seite auf „api\.old\.example“ lesen\? / : /^Read the page on "api\.old\.example"\? /);
      expect(askedOld[0]!.replaceAll('api.old.example', 'elsewhere.example')).toBe(askedElse[0]);
      expect(askedOld[0]).not.toMatch(/saved connection|save that connection|gespeicherten Verbindung|noch einmal zu speichern/);
      expect(toolOld.sent).toEqual([]);
    });
  }
});

describe('a GET after foreign content to a host the owner accepted in another conversation', () => {
  const store = new ApiStore();
  store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { accepted: true, hosts: ['api.crm.example'], accepted_at: '2026-12-19T00:00:00Z', after_foreign_thread: 'thread-a' } }));

  it('is sent without a question in the conversation the acceptance was given in', async () => {
    const tool = http(); const asked: string[] = [];
    await call(agentWith(tool, store, asked, 'en', 'thread-a'), { url: 'https://api.crm.example/v1/items' });
    expect(asked).toEqual([]);
    expect(tool.sent).toEqual(['https://api.crm.example/v1/items']);
  });

  it('a sub-agent started from that conversation does not count it: it asks the person, through the chat it came from', async () => {
    const tool = http(); const asked: string[] = [];
    const child = agentWith(tool, store, asked, 'en');
    child.originThreadId = 'thread-a';
    await call(child, { url: 'https://api.crm.example/v1/items' });
    expect(asked).toHaveLength(1);
    expect(tool.sent).toEqual([]);
  });

  it('is asked about in any other conversation, and in a run without one', async () => {
    for (const thread of ['thread-b', undefined]) {
      const tool = http(); const asked: string[] = [];
      await call(agentWith(tool, store, asked, 'en', thread), { url: 'https://api.crm.example/v1/items' });
      expect(asked).toHaveLength(1);
      expect(tool.sent).toEqual([]);
    }
  });
});

describe('a GET after foreign content to a host accepted before acceptances were bound to a conversation', () => {
  const unmarkedAck = { custom_endpoint_ack: { accepted: true as const, hosts: ['api.crm.example'], accepted_at: '2026-11-20T00:00:00Z' } };
  const legacy = new ApiStore();
  legacy.register(profile('crm', 'https://api.crm.example/v1', unmarkedAck));
  // The same acceptance on a profile saved in the owner's clean batch: such a save writes it
  // without a mark and stamps the host.
  const clean = new ApiStore();
  clean.register(profile('crm', 'https://api.crm.example/v1', { ...unmarkedAck, owner_clean_host: 'api.crm.example' }));

  it('is asked about in every conversation and in a run without one', async () => {
    for (const thread of ['thread-a', 'thread-b', undefined]) {
      const tool = http(); const asked: string[] = [];
      await call(agentWith(tool, legacy, asked, 'en', thread), { url: 'https://api.crm.example/v1/items' });
      expect(asked, String(thread)).toHaveLength(1);
      expect(tool.sent, String(thread)).toEqual([]);
    }
  });

  it('CONTROL: saved in the owner\'s clean batch, it is sent without a question in every conversation and in a run without one', async () => {
    for (const thread of ['thread-a', 'thread-b', undefined]) {
      const tool = http(); const asked: string[] = [];
      await call(agentWith(tool, clean, asked, 'en', thread), { url: 'https://api.crm.example/v1/items' });
      expect(asked, String(thread)).toEqual([]);
      expect(tool.sent, String(thread)).toEqual(['https://api.crm.example/v1/items']);
    }
  });
});

/** An agent like {@link agentWith}, with no latch armed yet and, when `unattended`, no one to ask. */
function freshAgent(tool: ToolEntry, store: ApiStore, asked: string[], unattended = false): Agent {
  return new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en',
    tools: [tool],
    ...(unattended ? {} : { promptUser: async (q: string | PromptText) => { asked.push(flattenPrompt(q)); return 'deny'; } }),
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
    conversationLatch: ConversationLatch.detached(),
    toolContext: { ...createToolContext({}), apiStore: store },
  } as ConstructorParameters<typeof Agent>[0]);
}

describe('ApiStore.savedButNotKnown', () => {
  const unmarked = { accepted: true as const, hosts: ['api.crm.example'], accepted_at: '2026-11-20T00:00:00Z' };
  it('holds for a saved connection whose acceptance has no mark', () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: unmarked }));
    expect(store.savedButNotKnown('api.crm.example')).toBe(true);
  });
  it('does not hold when the host counts anyway: the same connection was also saved clean', () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: unmarked, owner_clean_host: 'api.crm.example' }));
    expect(store.savedButNotKnown('api.crm.example')).toBe(false);
  });
  it('does not hold for an acceptance bound to a chat: lynox can check that mark', () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { ...unmarked, after_foreign_thread: 'thread-b' } }));
    expect(store.savedButNotKnown('api.crm.example', 'thread-a')).toBe(false);
  });
  it('holds for an empty mark (a sub-agent\'s save), which counts in no conversation', () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { ...unmarked, after_foreign_thread: '' } }));
    expect(store.readKnownHosts('').has('api.crm.example'), 'positive control: counts nowhere').toBe(false);
    expect(store.savedButNotKnown('api.crm.example', 'thread-a')).toBe(true);
  });
  it('holds for a mark that is not text, which this version cannot check', () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { ...unmarked, after_foreign_thread: 7 } } as unknown as Partial<ApiProfile>));
    expect(store.savedButNotKnown('api.crm.example', 'thread-a')).toBe(true);
  });
  it('does not hold for a profile a mandate wrote', () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: unmarked, created_by: 'mandate:helper@example.com' }));
    expect(store.savedButNotKnown('api.crm.example')).toBe(false);
  });
});

describe('a run nobody watches that continues in the thread where an acceptance was given', () => {
  // A scheduled run that continues after an answered question runs in the earlier run's thread,
  // which the owner can open as a chat. An acceptance given in that chat counts there, not in the run.
  it('does not count that acceptance: the read is refused', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { accepted: true, hosts: ['api.crm.example'], accepted_at: '2026-11-20T00:00:00Z', after_foreign_thread: 'thread-a' } }));
    const tool = http();
    const agent = new Agent({
      name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', autonomy: 'autonomous',
      tools: [tool], ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
      conversationLatch: ConversationLatch.detached(),
      toolContext: { ...createToolContext({}), apiStore: store },
    } as ConstructorParameters<typeof Agent>[0]);
    agent.restoreConversationTaint();
    agent.currentThreadId = 'thread-a';
    await call(agent, { url: 'https://api.crm.example/v1/items' });
    expect(tool.sent, 'not read in the run').toEqual([]);
    // CONTROL: the same autonomous run reads a host the owner saved clean, so the refusal above is
    // the bound acceptance not counting, not a gate that refuses every autonomous read.
    store.register(profile('shop', 'https://api.shop.example/v1', { owner_clean_host: 'api.shop.example' }));
    await call(agent, { url: 'https://api.shop.example/v1/items' });
    expect(tool.sent).toEqual(['https://api.shop.example/v1/items']);
    // CONTROL: the same thread, attended, counts it (the chat where it was given).
    const chatTool = http(); const asked: string[] = [];
    const chat = agentWith(chatTool, store, asked, 'en', 'thread-a');
    await call(chat, { url: 'https://api.crm.example/v1/items' });
    expect(chatTool.sent).toEqual(['https://api.crm.example/v1/items']);
    expect(asked).toEqual([]);
  });
});

describe('a read after foreign content from a connection whose acceptance does not count after it', () => {
  const unmarkedAck = { custom_endpoint_ack: { accepted: true as const, hosts: ['api.crm.example'], accepted_at: '2026-11-20T00:00:00Z' } };
  const store = new ApiStore();
  store.register(profile('crm', 'https://api.crm.example/v1', unmarkedAck));
  // U-810 and U-824: the exact sentences, for a run nobody watches. The owner's run names the
  // settings button; where the owner cannot allow the connection there, no way is named.
  const SAVED_HEAD = 'Add that the connection to "api.crm.example" is saved, but after content from outside, a run reads from a saved connection only if lynox could check that the owner saved it, and for this connection it could not.';
  const ALLOWABLE = `${SAVED_HEAD} Add that the owner can allow it in Settings → API connections with "Allow reading without asking" ("Lesen ohne Rückfrage erlauben" in German) on this connection, and that later runs then read from it without asking. Suggest no other way.`;
  const SAVED = `${SAVED_HEAD} Do not suggest a way to change this, and do not name one, not even asking in the chat or changing the schedule.`;

  it('in the owner\'s run nobody watches, the refusal says the connection is saved and names the settings button as the only way', async () => {
    const tool = http(); const asked: string[] = [];
    const agent = freshAgent(tool, store, asked, true);
    agent.restoreConversationTaint();
    const r = await call(agent, { url: 'https://api.crm.example/v1/items' });
    const text = String(r.content);
    expect(tool.sent).toEqual([]);
    expect(text).toContain(ALLOWABLE);
    expect(text, 'the way out of a host nobody chose is not offered').not.toContain('the owner can ask lynox in the chat');
    expect(text, 'the read verb, as for every read').toContain('Not read');
  });

  /** A run of someone the owner let in, nobody watching (a workflow they made or changed). */
  function mandateRun(tool: ReturnType<typeof http>, apiStore: ApiStore): Agent {
    const agent = new Agent({
      name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', autonomy: 'autonomous',
      principal: { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'TEST-MANDATE-1' },
      tools: [tool], ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
      conversationLatch: ConversationLatch.detached(),
      // A read of someone the owner let in goes out only once it is recorded (the actor trail).
      toolContext: { ...createToolContext({}), auditLog: testAuditLog().log, apiStore },
    } as ConstructorParameters<typeof Agent>[0]);
    agent.restoreConversationTaint();
    return agent;
  }
  // The sentence for someone the owner let in: the owner is the one who acts.
  const OWNER_MAY_ALLOW = 'Add that the owner can also allow it in Settings → API connections with "Allow reading without asking" ("Lesen ohne Rückfrage erlauben" in German) on this connection, and that later runs and chats, this user\'s included, then read from it without asking.';

  it('in a mandate\'s run nobody watches, the refusal sends the user to the owner and names the owner\'s setting, which counts in this run too', async () => {
    const tool = http();
    const text = String((await call(mandateRun(tool, store), { url: 'https://api.crm.example/v1/items' })).content);
    expect(tool.sent).toEqual([]);
    // A mandate's session has a refusal of its own, which sends the user to the owner.
    expect(text).toContain('Only the owner can read this, from their own chat.');
    expect(text).toContain(OWNER_MAY_ALLOW);
    expect(text, 'the owner\'s own paragraph is not this one').not.toContain('is saved, but after content from outside');
  });

  it('a mandate\'s run nobody watches reads, without asking, from a connection the owner allowed in the settings', async () => {
    const released = new ApiStore();
    // What the settings button stamps (`POST /api/api-profiles/:id/release`).
    released.register(profile('crm', 'https://api.crm.example/v1', { ...unmarkedAck, owner_clean_host: 'api.crm.example' }));
    const tool = http();
    const r = await call(mandateRun(tool, released), { url: 'https://api.crm.example/v1/items' });
    expect(tool.sent).toEqual(['https://api.crm.example/v1/items']);
    expect(String(r.content)).not.toContain('Not read');
  });

  it('CONTROL: for a connection a person with access set up, the mandate\'s refusal names no setting: the owner cannot allow it', async () => {
    const theirs = new ApiStore();
    theirs.register(profile('crm', 'https://api.crm.example/v1', { ...unmarkedAck, created_by: 'mandate:helper@example.invalid' }));
    expect(theirs.ownerMayAllowReads('api.crm.example'), 'positive control: no button for it').toBe(false);
    const tool = http();
    const text = String((await call(mandateRun(tool, theirs), { url: 'https://api.crm.example/v1/items' })).content);
    expect(tool.sent).toEqual([]);
    expect(text).toContain('Only the owner can read this, from their own chat.');
    expect(text).not.toContain('Allow reading without asking');
  });

  it('on a host with a connection of the owner\'s and one a person with access set up, the refusal names the setting, and the owner\'s allowing then lets the read through', async () => {
    const shared = new ApiStore();
    shared.register(profile('crm', 'https://api.crm.example/v1', unmarkedAck));
    shared.register(profile('helper', 'https://api.crm.example/v2', { created_by: 'mandate:helper@example.invalid' }));
    const tool = http();
    const text = String((await call(mandateRun(tool, shared), { url: 'https://api.crm.example/v1/items' })).content);
    expect(tool.sent).toEqual([]);
    expect(text).toContain(OWNER_MAY_ALLOW);
    // What the settings button stamps on the owner's connection makes the sentence true.
    shared.register(profile('crm', 'https://api.crm.example/v1', { ...unmarkedAck, owner_clean_host: 'api.crm.example' }));
    const after = http();
    await call(mandateRun(after, shared), { url: 'https://api.crm.example/v1/items' });
    expect(after.sent).toEqual(['https://api.crm.example/v1/items']);
  });

  it('for a connection whose token endpoint a person with access chose, the owner\'s run names no way: it has no button', async () => {
    const adopted = new ApiStore();
    adopted.register(profile('crm', 'https://api.crm.example/v1', { ...unmarkedAck, endpoint_from_mandate: true }));
    expect(adopted.savedButNotKnown('api.crm.example'), 'positive control: it is the saved case').toBe(true);
    const tool = http(); const asked: string[] = [];
    const agent = freshAgent(tool, adopted, asked, true);
    agent.restoreConversationTaint();
    const text = String((await call(agent, { url: 'https://api.crm.example/v1/items' })).content);
    expect(tool.sent).toEqual([]);
    expect(text).toContain(SAVED);
  });

  it('CONTROL: for a host no connection holds, the refusal keeps the way out through the chat', async () => {
    const tool = http(); const asked: string[] = [];
    const agent = freshAgent(tool, store, asked, true);
    agent.restoreConversationTaint();
    const text = String((await call(agent, { url: 'https://elsewhere.example/p' })).content);
    expect(text).toContain('the owner can ask lynox in the chat');
    expect(text).not.toContain('is saved, but after content from outside');
  });

  it('CONTROL: a write to the saved host keeps the way out through the chat: the sentence is about reads', async () => {
    const tool = http(); const asked: string[] = [];
    const agent = freshAgent(tool, store, asked, true);
    agent.restoreConversationTaint();
    const text = String((await call(agent, { url: 'https://api.crm.example/v1/items', method: 'POST', body: '{}' })).content);
    expect(tool.sent).toEqual([]);
    expect(text).toContain('the owner can ask lynox in the chat');
    expect(text).not.toContain('is saved, but after content from outside');
  });

  it('CONTROL: an acceptance bound to a chat is not this case: lynox can check it, so the sentence does not say it could not, and names the setting with its own reason', async () => {
    const bound = new ApiStore();
    bound.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { ...unmarkedAck.custom_endpoint_ack, after_foreign_thread: 'thread-a' } }));
    const tool = http(); const asked: string[] = [];
    const agent = freshAgent(tool, bound, asked, true);
    agent.restoreConversationTaint();
    const text = String((await call(agent, { url: 'https://api.crm.example/v1/items' })).content);
    expect(tool.sent).toEqual([]);
    expect(text).not.toContain('could check that the owner saved it');
    expect(text).toContain('a run reads from a saved connection only if the owner allowed reading from it without asking. Add that the owner can allow it in Settings');
  });

  it('in a chat, the question is the one for any host, with no added paragraph', async () => {
    const tool = http(); const asked: string[] = [];
    const agent = freshAgent(tool, store, asked);
    agent.restoreConversationTaint();
    await call(agent, { url: 'https://api.crm.example/v1/items' });
    const toolElse = http(); const askedElse: string[] = [];
    const other = freshAgent(toolElse, store, askedElse);
    other.restoreConversationTaint();
    await call(other, { url: 'https://elsewhere.example/v1/items' });
    expect(asked).toHaveLength(1);
    expect(askedElse).toHaveLength(1);
    expect(asked[0]!.replaceAll('api.crm.example', 'H')).toBe(askedElse[0]!.replaceAll('elsewhere.example', 'H'));
  });
});


// What a run nobody watches hands on with a refused page: the worker names the release of saved
// connections only where every refused page is one the owner can release (`readsReleasable`).
describe('the refusal handed on by a run nobody watches marks a page the owner can release', () => {
  const unmarkedAck = { custom_endpoint_ack: { accepted: true as const, hosts: ['api.crm.example'], accepted_at: '2026-11-20T00:00:00Z' } };

  function unattended(tool: ToolEntry, store: ApiStore, refusals: OriginRefusal[], principal?: unknown): Agent {
    const agent = new Agent({
      name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', autonomy: 'autonomous',
      ...(principal !== undefined ? { principal } : {}),
      tools: [tool], ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
      conversationLatch: ConversationLatch.detached(),
      onOriginRefused: (r: OriginRefusal) => { refusals.push(r); },
      toolContext: { ...createToolContext({}), auditLog: testAuditLog().log, apiStore: store },
    } as ConstructorParameters<typeof Agent>[0]);
    agent.restoreConversationTaint();
    return agent;
  }

  it('in the owner\'s run: a saved connection the owner can allow is marked', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', unmarkedAck));
    const refusals: OriginRefusal[] = [];
    const tool = http();
    await call(unattended(tool, store, refusals), { url: 'https://api.crm.example/v1/items' });
    expect(tool.sent).toEqual([]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.releasable).toBe(true);
  });

  it('in the owner\'s run: a connection whose acceptance is bound to another chat is marked as well', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { custom_endpoint_ack: { ...unmarkedAck.custom_endpoint_ack, after_foreign_thread: 'thread-elsewhere' } }));
    const refusals: OriginRefusal[] = [];
    await call(unattended(http(), store, refusals), { url: 'https://api.crm.example/v1/items' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.releasable).toBe(true);
  });

  // A refusal for the data its address carries is not lifted by releasing the connection.
  it('a read of a releasable connection whose address carries data is not marked', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', unmarkedAck));
    const refusals: OriginRefusal[] = [];
    const tool = http();
    await call(unattended(tool, store, refusals), { url: 'https://api.crm.example/v1/items/QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5eg' });
    expect(tool.sent).toEqual([]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.releasable).toBeUndefined();
  });

  it('a web page no connection names is not marked', async () => {
    const refusals: OriginRefusal[] = [];
    await call(unattended(http(), new ApiStore(), refusals), { url: 'https://news.example.org/today' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.releasable).toBeUndefined();
  });

  it('a connection whose token endpoint a person with access chose is not marked: the owner cannot allow it', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', { ...unmarkedAck, endpoint_from_mandate: true }));
    const refusals: OriginRefusal[] = [];
    await call(unattended(http(), store, refusals), { url: 'https://api.crm.example/v1/items' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.releasable).toBeUndefined();
  });

  it('in the run of a person with access, the same connection is not marked', async () => {
    const store = new ApiStore();
    store.register(profile('crm', 'https://api.crm.example/v1', unmarkedAck));
    const refusals: OriginRefusal[] = [];
    await call(unattended(http(), store, refusals, { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'TEST-MANDATE-1' }), { url: 'https://api.crm.example/v1/items' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.releasable).toBeUndefined();
  });
});
