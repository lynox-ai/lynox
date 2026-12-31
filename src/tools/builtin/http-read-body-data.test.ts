import { describe, it, expect, vi } from 'vitest';
import type { ToolEntry, PromptMeta, PromptText } from '../../types/index.js';
import type { OriginRefusal } from '../../core/origin-notices.js';

/**
 * `http_request` after outside content: a provider's search sent as a `POST` (`presetReadPost`) is a
 * read, and its body, as the model wrote it, is read for data by the same shapes as a read's address
 * and headers (`bodyCarriesData`). A match is asked about whatever the host, with its own reason. The
 * declarations under test are the tool's own; the handler is replaced by one that records the call,
 * so no request leaves the test.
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
import { httpRequestTool } from './http.js';

type Result = { content: unknown; is_error?: boolean };
type Exec = { _executeOneInner(tc: unknown): Promise<Result> };
type Sent = { url: string; body: string | undefined };

// A value of the kind the check is for.
const RUN = 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ';
const SEARCH = 'https://api.bexio.com/2.0/contact/search';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const SHOWN_RUN = `${RUN.slice(0, 12)}…(${String(RUN.length)} characters)`;
const SHOWN_RUN_DE = `${RUN.slice(0, 12)}…(${String(RUN.length)} Zeichen)`;

const search = (value: string): string => JSON.stringify([{ field: 'name_1', value, criteria: 'like' }]);

/** The real tool's declarations; its handler records the call. */
function http(): ToolEntry & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    ...(httpRequestTool as unknown as ToolEntry),
    sent,
    handler: async (input: { url: string; body?: string }) => {
      sent.push({ url: input.url, body: input.body });
      return 'ok';
    },
  } as unknown as ToolEntry & { sent: Sent[] };
}

function asker(answer: string): { fn: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>; asked: string[] } {
  const asked: string[] = [];
  return { asked, fn: async (q) => { asked.push(flattenPrompt(q)); return answer; } };
}

function connected(): ApiStore {
  const store = new ApiStore();
  store.register({
    id: 'bexio', name: 'bexio', base_url: 'https://api.bexio.com/2.0', description: 'bexio',
    auth: { type: 'bearer', vault_key: 'BEXIO_TOKEN' },
    rate_limit: { requests_per_minute: 60 }, endpoints: [{ method: 'POST', path: '/contact/search', description: 'Search contacts' }],
    guidelines: ['Read only'], avoid: ['No writes'], owner_clean_host: 'api.bexio.com',
  } as unknown as ApiProfile);
  return store;
}

/** An agent after outside content whose context holds a connected API nobody named in the chat. */
function agentOf(tool: ToolEntry, promptUser: ((q: string | PromptText, o?: string[]) => Promise<string>) | undefined, lang: 'en' | 'de' = 'en', mandate = false): Agent {
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: lang,
    tools: [tool], promptUser,
    toolContext: { ...createToolContext({}), networkPolicy: 'allow-all', apiStore: connected() },
    ...(mandate ? { principal: { kind: 'mandate', email: 'helper@example.ch' } } : {}),
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
    conversationLatch: ConversationLatch.detached(),
  } as ConstructorParameters<typeof Agent>[0]);
  agent.restoreConversationTaint();
  return agent;
}

const call = (agent: Agent, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `b${Math.random()}`, name: 'http_request', input });

const post = (body: string, url = SEARCH): Record<string, unknown> => ({ url, method: 'POST', headers: JSON_HEADERS, body });

describe('http_request search POST after outside content: data in the body', () => {
  it('a search for a short name asks nothing and is sent', async () => {
    const tool = http();
    const ask = asker('deny');
    await call(agentOf(tool, ask.fn), post(search('Muster')));
    expect(ask.asked).toEqual([]);
    expect(tool.sent).toEqual([{ url: SEARCH, body: search('Muster') }]);
  });

  it('a search value with a long encoded run is asked about, shows the body cut, and a no sends nothing', async () => {
    const tool = http();
    const ask = asker('deny');
    const result = await call(agentOf(tool, ask.fn), post(search(RUN)));
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('The text this request sends along holds a long run of encoded characters.');
    expect(ask.asked[0]).toContain('lynox asks about such requests every time');
    expect(ask.asked[0]).toContain(`The text sent along, with credentials masked and long values shortened: “${search(RUN).replace(RUN, SHOWN_RUN)}”. `);
    expect(ask.asked[0]).not.toContain(RUN);
    expect(tool.sent).toEqual([]);
    expect(String(result.content)).toContain('whose request body may carry data from this conversation');
    expect(String(result.content)).toContain('because its request body may carry data');
    expect(String(result.content)).not.toMatch(/encoded|long|length|characters/i);
  });

  it('a run split by escapes in the body as sent is still found in the value JSON reads', async () => {
    const tool = http();
    const ask = asker('deny');
    // Every tenth character escaped: no run of 64 in the text as sent.
    const escaped = [...RUN].map((c, i) => (i % 10 === 5 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('');
    const body = `[{"field":"name_1","value":"${escaped}","criteria":"like"}]`;
    expect(JSON.parse(body)).toEqual(JSON.parse(search(RUN)));
    expect(/[A-Za-z0-9+/=]{64,}/.test(body)).toBe(false);
    await call(agentOf(tool, ask.fn), post(body));
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('The text this request sends along holds a long run of encoded characters.');
    expect(tool.sent).toEqual([]);
  });

  it('a body over the length bound is asked about as long, and a yes sends it', async () => {
    const tool = http();
    const ask = asker('allow');
    const body = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ field: 'name_1', value: `Muster ${String(i)}`, criteria: 'like' })));
    expect(body.length).toBeGreaterThan(500);
    await call(agentOf(tool, ask.fn), post(body));
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('The text this request sends along is unusually long.');
    expect(tool.sent).toHaveLength(1);
  });

  it('a long query on a search is asked about for the address, in the owner\'s run too', async () => {
    const tool = http();
    const ask = asker('deny');
    const query = Array.from({ length: 20 }, (_, i) => `k${String(i)}=${'abcdefghij'.repeat(3)}`).join('&');
    expect(query.length).toBeGreaterThan(500);
    await call(agentOf(tool, ask.fn), post(search('Muster'), `${SEARCH}?${query}`));
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]).toContain('The path or the part after the “?” of this address is unusually long.');
    expect(tool.sent).toEqual([]);
  });

  it('in a run nobody watches, it is refused with the reason, and the run\'s owner is told the reason is the body', async () => {
    const tool = http();
    const agent = agentOf(tool, undefined);
    const told: OriginRefusal[] = [];
    agent.onOriginRefused = (r) => { told.push(r); };
    const result = await call(agent, post(search(RUN)));
    expect(tool.sent).toEqual([]);
    expect(String(result.content)).toContain('the body of the request for the page on');
    expect(String(result.content)).toContain('This run has no reader');
    expect(String(result.content)).toContain('because its request body may carry data');
    expect(told).toHaveLength(1);
    expect(told[0]!.reason).toBe('bodyData');
  });

  it('in a session of someone the owner let in, it is refused with the reason, not asked; a short search goes on as a read', async () => {
    const tool = http();
    const ask = asker('allow');
    const agent = agentOf(tool, ask.fn, 'en', true);
    const result = await call(agent, post(search(RUN)));
    expect(ask.asked).toEqual([]);
    expect(tool.sent).toEqual([]);
    expect(String(result.content)).toContain('the body of the request for the page on');
    expect(String(result.content)).toContain('In this session lynox does not make such a read after content from outside and cannot ask.');
    expect(String(result.content)).toContain('because its request body may carry data');
    // A short search passes the origin check and reaches the read log, which this test has none of:
    // the session's read is refused there as unrecorded, as any read of theirs would be.
    const short = await call(agent, post(search('Muster')));
    expect(String(short.content)).toContain('this read cannot be recorded');
    expect(String(short.content)).not.toContain('request body');
  });

  it('in German the question says it and shows the body', async () => {
    const tool = http();
    const ask = asker('deny');
    await call(agentOf(tool, ask.fn, 'de'), post(search(RUN)));
    expect(ask.asked[0]).toContain('Im Text, den diese Anfrage mitschickt, steht eine lange Folge codierter Zeichen.');
    expect(ask.asked[0]).toContain('fragt lynox bei solchen Anfragen jedes Mal');
    expect(ask.asked[0]).toContain(`Der mitgeschickte Text, Zugangsdaten verdeckt und lange Werte gekürzt: „${search(RUN).replace(RUN, SHOWN_RUN_DE)}“. `);
  });
});
