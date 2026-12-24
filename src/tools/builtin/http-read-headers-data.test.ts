import { describe, it, expect, vi } from 'vitest';
import type { ToolEntry, PromptMeta, PromptText } from '../../types/index.js';
import type { OriginRefusal } from '../../core/origin-notices.js';

/**
 * `http_request` GET after outside content, to a host lynox knows: its headers, as the model wrote
 * them, are read for data with the same check as its address (`headersCarryData`), and a match is
 * asked about whatever the host. A connected API's credential, which the handler attaches after the
 * check, is never read, nor the value behind a `secret:` reference. The declarations under test are
 * the tool's own; the handler is replaced by one that records the call, so no request leaves the test.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../../core/stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from '../../core/agent.js';
import { ApiStore, type ApiProfile } from '../../core/api-store.js';
import { OwnerKnownTargets } from '../../core/owner-known-targets.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import { createToolContext } from '../../core/tool-context.js';
import { SecretStore } from '../../core/secret-store.js';
import { httpRequestTool } from './http.js';

type Result = { content: unknown; is_error?: boolean };
type Exec = { _executeOneInner(tc: unknown): Promise<Result> };
type Sent = { url: string; headers: Record<string, string>; fromModel: Record<string, string> };

// A value of the kind the check is for.
const RUN = 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ';
// The credential a connected API's profile holds: the handler attaches it, after the check.
const PROFILE_TOKEN = `Bearer ${'Zm9yIHRoZSBwcm9maWxlIG9ubHkgYW5kIG5ldmVyIHNlZW4gYnkgdGhlIGNoZWNr'.repeat(2)}`;

/** The real tool's declarations; its handler attaches the profile's credential and records the call. */
function http(): ToolEntry & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    ...(httpRequestTool as unknown as ToolEntry),
    sent,
    handler: async (input: { url: string; headers?: Record<string, string> }) => {
      sent.push({ url: input.url, headers: { ...(input.headers ?? {}), Authorization: PROFILE_TOKEN }, fromModel: { ...(input.headers ?? {}) } });
      return 'ok';
    },
  } as unknown as ToolEntry & { sent: Sent[] };
}

function asker(answer: string): { fn: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>; asked: string[]; options: string[][] } {
  const asked: string[] = [];
  const options: string[][] = [];
  return { asked, options, fn: async (q, o) => { asked.push(flattenPrompt(q)); options.push(o ?? []); return answer; } };
}

function connected(): ApiStore {
  const store = new ApiStore();
  store.register({
    id: 'shop', name: 'shop', base_url: 'https://api.shop.example/v1', description: 'An API',
    auth: { type: 'bearer', vault_key: 'SHOP_TOKEN' },
    rate_limit: { requests_per_minute: 60 }, endpoints: [{ method: 'GET', path: '/items', description: 'List items' }],
    guidelines: ['Read only'], avoid: ['No writes'], owner_clean_host: 'api.shop.example',
  } as unknown as ApiProfile);
  return store;
}

/** An agent after outside content whose context holds a connected API nobody named in the chat. */
function agentOf(tool: ToolEntry, promptUser: ((q: string | PromptText, o?: string[]) => Promise<string>) | undefined, lang: 'en' | 'de' = 'en', mandate = false, secretStore?: SecretStore): Agent {
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: lang,
    tools: [tool], promptUser,
    toolContext: { ...createToolContext({}), networkPolicy: 'allow-all', apiStore: connected() },
    ...(mandate ? { principal: { kind: 'mandate', email: 'helper@example.ch' } } : {}),
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
    conversationLatch: ConversationLatch.detached(),
    ...(secretStore !== undefined ? { secretStore } : {}),
  } as ConstructorParameters<typeof Agent>[0]);
  agent.restoreConversationTaint();
  return agent;
}

/** Gives the agent's context a policy it carries, as an engine boot does (no `isPolicyUnread` mark). */
function withFloor(agent: Agent): Agent {
  Object.assign(agent.toolContext, { networkPolicy: 'guarded', allowedHosts: new Set(['floor.example']), allowedWildcards: [] });
  delete (agent.toolContext as unknown as Record<symbol, unknown>)[Symbol.for('lynox.toolContext.policyUnread')];
  return agent;
}

const call = (agent: Agent, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `h${Math.random()}`, name: 'http_request', input });

const URL_ITEMS = 'https://api.shop.example/v1/items';
const SHOWN_RUN = `${RUN.slice(0, 12)}…(${String(RUN.length)} characters)`;
const SHOWN_RUN_DE = `${RUN.slice(0, 12)}…(${String(RUN.length)} Zeichen)`;

describe('http_request GET after outside content: data in the headers of a known host', () => {
  it('the credential the handler attaches from the connected API is not read beside the model\'s own header: no question', async () => {
    const tool = http();
    const ask = asker('deny');
    await call(agentOf(tool, ask.fn), { url: URL_ITEMS, headers: { Accept: 'application/json' } });
    expect(ask.asked).toEqual([]);
    expect(tool.sent).toHaveLength(1);
    expect(tool.sent[0]!.fromModel).toEqual({ Accept: 'application/json' });
    expect(tool.sent[0]!.headers.Authorization).toBe(PROFILE_TOKEN);
  });

  it('a token the model writes into a header itself is asked about, with one button, and nothing is sent', async () => {
    const tool = http();
    const ask = asker('deny');
    const result = await call(agentOf(tool, ask.fn), { url: URL_ITEMS, headers: { 'X-Note': RUN } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('A header of this request holds a long run of encoded characters.');
    expect(ask.asked[0]).toContain('lynox asks about such requests every time');
    expect(ask.asked[0]).toContain(`The header, with credentials masked and long values shortened: "X-Note: ${SHOWN_RUN}". `);
    expect(ask.asked[0]).not.toContain(RUN);
    expect(ask.options[0]).toHaveLength(2);
    expect(tool.sent).toEqual([]);
    // The model is told the headers may carry data, never which shape was caught.
    expect(String(result.content)).toContain('whose headers may carry data from this conversation');
    expect(String(result.content)).toContain('because its headers may carry data');
    expect(String(result.content)).not.toMatch(/encoded|long|length|characters/i);
  });

  it('a header that names a stored secret is read as written, not as the value behind it: no question', async () => {
    vi.stubEnv('LYNOX_SECRET_SHOP_TOKEN', `${RUN}${RUN}`);
    try {
      const store = new SecretStore();
      store.recordConsent('SHOP_TOKEN');
      const tool = http();
      // The vault's own question about sending a stored secret to this host is answered yes; any
      // other question is one this test counts.
      const asked: string[] = [];
      const fn = async (q: string | PromptText): Promise<string> => {
        const text = flattenPrompt(q);
        if (text.includes('wants to send secret')) return 'allow';
        asked.push(text);
        return 'deny';
      };
      await call(agentOf(tool, fn, 'en', false, store), { url: URL_ITEMS, headers: { 'X-Api-Key': 'secret:SHOP_TOKEN' } });
      expect(asked).toEqual([]);
      expect(tool.sent).toHaveLength(1);
      // The handler got the value behind the name: it was resolved, after the check.
      expect(tool.sent[0]!.fromModel['X-Api-Key']).toBe(`${RUN}${RUN}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('CONTROL: the version, content and cache headers of ordinary API reads ask nothing', async () => {
    const tool = http();
    const ask = asker('deny');
    const agent = agentOf(tool, ask.fn);
    await call(agent, { url: URL_ITEMS, headers: { 'X-Shopify-API-Version': '2024-10', Accept: 'application/json' } });
    await call(agent, { url: URL_ITEMS, headers: { 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json', 'If-None-Match': `"${'0123456789abcdef'.repeat(2)}01234567"` } });
    expect(ask.asked).toEqual([]);
    expect(tool.sent).toHaveLength(2);
  });

  it('header values that carry data together are asked about, and a yes sends them', async () => {
    const tool = http();
    const ask = asker('allow');
    const headers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`X-Part-${String(i)}`, 'plain words only '.repeat(3)]));
    await call(agentOf(tool, ask.fn), { url: URL_ITEMS, headers });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('A header of this request is unusually long.');
    expect(ask.asked[0]).toContain('The headers, with credentials masked and long values shortened: "X-Part-0: ');
    expect(tool.sent).toHaveLength(1);
  });

  it('a bearer value the credential mask hides is asked about, and the question shows how long it is', async () => {
    const tool = http();
    const ask = asker('deny');
    const value = `Bearer ${RUN}`;
    await call(agentOf(tool, ask.fn), { url: URL_ITEMS, headers: { Authorization: value } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).not.toContain(RUN);
    expect(ask.asked[0]).toMatch(new RegExp(`"Authorization: [^"]*…\\(${String(value.length)} characters\\)"`));
    expect(tool.sent).toEqual([]);
  });

  it('a question asked for the address shows the headers too, and keeps the address\'s reason', async () => {
    const tool = http();
    const ask = asker('deny');
    await call(agentOf(tool, ask.fn), { url: `https://api.shop.example/v1/${RUN}`, headers: { 'X-Note': RUN } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('of this address holds a long run of encoded characters');
    expect(ask.asked[0]).toContain(`The address, with credentials masked and long values shortened: "api.shop.example/v1/${SHOWN_RUN}". `);
    expect(ask.asked[0]).toContain(`The header, with credentials masked and long values shortened: "X-Note: ${SHOWN_RUN}". `);
  });

  it('a question for an address that carries another one shows the headers too', async () => {
    const tool = http();
    const ask = asker('deny');
    await call(agentOf(tool, ask.fn), { url: 'https://api.shop.example/v1/fetch?u=https://other.example/x', headers: { 'X-Note': 'plain' } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('This address carries another address');
    expect(ask.asked[0]).toContain('The header, with credentials masked and long values shortened: "X-Note: plain". ');
  });

  it('a host of the operator floor is known, and still asked about when a header carries data', async () => {
    const tool = http();
    const ask = asker('deny');
    const agent = withFloor(agentOf(tool, ask.fn));
    await call(agent, { url: 'https://floor.example/status', headers: { Accept: 'application/json' } });
    expect(ask.asked).toEqual([]);
    await call(agent, { url: 'https://floor.example/status', headers: { 'X-Trace': RUN } });
    expect(ask.asked).toHaveLength(1);
    expect(tool.sent.map((s) => s.url)).toEqual(['https://floor.example/status']);
  });

  it('a credential in a header is masked in the question', async () => {
    const tool = http();
    const ask = asker('deny');
    // Under the length a value is cut at, so only the mask can hide it.
    const token = `ghp_${'A1b2C3d4E5'.repeat(2)}`;
    await call(agentOf(tool, ask.fn), { url: URL_ITEMS, headers: { 'X-Token': token, 'X-Note': RUN } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).not.toContain(token);
    expect(ask.asked[0]).toContain('X-Token: ***');
  });

  it('in a run nobody watches, it is refused with the reason, and the run\'s owner is told the reason is the headers', async () => {
    const tool = http();
    const agent = agentOf(tool, undefined);
    const told: OriginRefusal[] = [];
    agent.onOriginRefused = (r) => { told.push(r); };
    const result = await call(agent, { url: URL_ITEMS, headers: { 'X-Note': RUN } });
    expect(tool.sent).toEqual([]);
    expect(String(result.content)).toContain('the headers of the request for the page on');
    expect(String(result.content)).toContain('This run has no reader');
    expect(String(result.content)).not.toMatch(/encoded|long|length|characters/i);
    expect(told).toHaveLength(1);
    expect(told[0]!.reason).toBe('headerData');
    // Control: data in the address keeps its own reason.
    await call(agent, { url: `https://api.shop.example/v1/${RUN}` });
    expect(told).toHaveLength(2);
    expect(told[1]!.reason).toBe('data');
  });

  it('in a session of someone the owner let in, it is refused with the reason, not asked', async () => {
    const tool = http();
    const ask = asker('allow');
    const agent = agentOf(tool, ask.fn, 'en', true);
    const result = await call(agent, { url: URL_ITEMS, headers: { 'X-Note': RUN } });
    expect(ask.asked).toEqual([]);
    expect(tool.sent).toEqual([]);
    expect(String(result.content)).toContain('In this session lynox does not make such a read after content from outside and cannot ask.');
    expect(String(result.content)).toContain('because its headers may carry data');
  });

  it('in a session of someone the owner let in, with no reader, the run\'s owner is told the reason is the headers', async () => {
    const tool = http();
    const agent = agentOf(tool, undefined, 'en', true);
    const told: OriginRefusal[] = [];
    agent.onOriginRefused = (r) => { told.push(r); };
    await call(agent, { url: URL_ITEMS, headers: { 'X-Note': RUN } });
    expect(told).toHaveLength(1);
    expect(told[0]!.asksNoOne).toBe(true);
    expect(told[0]!.reason).toBe('headerData');
  });

  it('when a guard refuses the call unasked, the run\'s owner is told the reason is the headers', async () => {
    const tool = http();
    const agent = agentOf(tool, undefined);
    const told: OriginRefusal[] = [];
    agent.onOriginRefused = (r) => { told.push(r); };
    const check = (agent as unknown as { _checkSendOrigin(tc: unknown, tool: ToolEntry, filing: boolean, guardRefuses: boolean, taintedBefore: boolean): Promise<unknown> })._checkSendOrigin.bind(agent);
    await check({ type: 'tool_use', id: 'g1', name: 'http_request', input: { url: URL_ITEMS, headers: { 'X-Note': RUN } } }, tool, false, true, true);
    expect(told).toHaveLength(1);
    expect(told[0]!.reason).toBe('headerData');
  });

  it('in German the question says it and shows the headers', async () => {
    const tool = http();
    const ask = asker('deny');
    await call(agentOf(tool, ask.fn, 'de'), { url: URL_ITEMS, headers: { 'X-Note': RUN } });
    expect(ask.asked[0]).toContain('In einem Header dieser Anfrage steht eine lange Folge codierter Zeichen.');
    expect(ask.asked[0]).toContain('fragt lynox bei solchen Anfragen jedes Mal');
    expect(ask.asked[0]).toContain(`Der Header, Zugangsdaten verdeckt und lange Werte gekürzt: „X-Note: ${SHOWN_RUN_DE}“. `);
  });
});
