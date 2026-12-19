import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolEntry, PromptText } from '../../types/index.js';

// After a web_research search, only the addresses the search listed as results pass the origin
// check without a question (`SearchResultAddresses`). A link inside a result's excerpt, relative or
// written out, is text from outside: a read built from it asks first. The real tool and agent run;
// the search provider, the page fetch and the model are replaced.

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
const mockProcess = vi.fn();
vi.mock('../../core/stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) },
}));

const fetched: string[] = [];
vi.mock('./content-extractor.js', () => ({
  extractContent: async (url: string) => {
    fetched.push(url);
    return {
      title: 'VAT', url, finalUrl: url,
      content: 'To register: [register for VAT](/de/vat-register) or https://www.tax-office.example/de/vat-register',
      wordCount: 5, truncated: false,
    };
  },
}));

import { Agent } from '../../core/agent.js';
import { OwnerKnownTargets } from '../../core/owner-known-targets.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import { ConversationGrants } from '../../core/conversation-grants.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import { createToolContext } from '../../core/tool-context.js';
import { createWebSearchTool } from './web-search-tool.js';
import type { SearchProvider } from './search-provider.js';

const LISTED = 'https://www.tax-office.example/de/vat';
const EXCERPT = 'https://www.tax-office.example/de/vat-register';

const provider = {
  name: 'p',
  search: vi.fn<SearchProvider['search']>().mockResolvedValue([
    { title: 'VAT', url: LISTED, snippet: 'Businesses must register: /de/vat-register' },
  ]),
} as unknown as SearchProvider;

const usage = { input_tokens: 1, output_tokens: 1 };
const calling = (id: string, input: unknown) => ({ content: [{ type: 'tool_use', id, name: 'web_research', input }], stop_reason: 'tool_use', usage });
const endTurn = { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage };

function agent(asked: string[]): Agent {
  return new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en',
    tools: [createWebSearchTool(provider) as ToolEntry],
    promptUser: async (q: string | PromptText) => { asked.push(flattenPrompt(q)); return 'deny'; },
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['How do I register for VAT?'] }),
    conversationLatch: ConversationLatch.detached(),
    conversationGrants: ConversationGrants.detached(),
    toolContext: createToolContext({}),
  } as ConstructorParameters<typeof Agent>[0]);
}

/** What the model was handed as the search's result: the excerpt it built the address from. */
function searchResultSeen(a: Agent): string {
  return JSON.stringify(a.getMessages().flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === 'tool_result' && b.tool_use_id === 't1'));
}

const ORIGIN_QUESTION = /^Read the page on "www\.tax-office\.example"\? This conversation contains content from outside, and you haven't named "www\.tax-office\.example"\. /;

describe('a read built from a link in a search excerpt', () => {
  beforeEach(() => { fetched.length = 0; mockProcess.mockReset(); });

  it('asks before reading an address that only an excerpt holds', async () => {
    const asked: string[] = [];
    mockProcess
      .mockResolvedValueOnce(calling('t1', { action: 'search', query: 'vat register' }))
      .mockResolvedValueOnce(calling('t2', { action: 'read', url: EXCERPT }))
      .mockResolvedValueOnce(endTurn);
    const a = agent(asked);
    await a.send('How do I register for VAT?');
    expect(searchResultSeen(a)).toContain('/de/vat-register');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(ORIGIN_QUESTION);
    expect(fetched.filter((u) => u === EXCERPT)).toEqual([]);
  });

  it('CONTROL: a read of the listed result address passes without a question', async () => {
    const asked: string[] = [];
    mockProcess
      .mockResolvedValueOnce(calling('t1', { action: 'search', query: 'vat register' }))
      .mockResolvedValueOnce(calling('t2', { action: 'read', url: LISTED }))
      .mockResolvedValueOnce(endTurn);
    await agent(asked).send('How do I register for VAT?');
    expect(asked).toEqual([]);
    // Fetched twice: once by the search's enrichment of its results, once by the read.
    expect(fetched.filter((u) => u === LISTED)).toHaveLength(2);
  });

  it('asks in a later turn too, once a search armed the conversation', async () => {
    const asked: string[] = [];
    const a = agent(asked);
    mockProcess
      .mockResolvedValueOnce(calling('t1', { action: 'search', query: 'vat register' }))
      .mockResolvedValueOnce(endTurn)
      .mockResolvedValueOnce(calling('t2', { action: 'read', url: EXCERPT }))
      .mockResolvedValueOnce(endTurn);
    await a.send('How do I register for VAT?');
    await a.send('Read the registration page.');
    expect(searchResultSeen(a)).toContain('/de/vat-register');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(ORIGIN_QUESTION);
    expect(fetched.filter((u) => u === EXCERPT)).toEqual([]);
  });
});
