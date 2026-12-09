import { describe, it, expect, vi } from 'vitest';
import type { ToolEntry } from '../../types/index.js';

/**
 * What `web_research` adds to the link targets of its conversation: the result addresses of a
 * search, and the address a read was answered from after its redirects, never the one asked for.
 * The real tool and handler run; the search provider and the page fetch are replaced.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../../core/stream.js', () => ({ StreamProcessor: vi.fn() }));

let readFails = false;
vi.mock('./content-extractor.js', () => ({
  extractContent: async (url: string) => {
    if (readFails) throw new Error('HTTP 404 Not Found');
    return { title: 't', url, finalUrl: 'https://landed.example/final', content: 'page', wordCount: 1, truncated: false };
  },
}));

import { Agent } from '../../core/agent.js';
import { AllowedTargets } from '../../core/allowed-targets.js';
import { OwnerKnownTargets } from '../../core/owner-known-targets.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import { createWebSearchTool } from './web-search-tool.js';
import type { SearchProvider } from './search-provider.js';

type Result = { content: unknown; is_error?: boolean };
type Exec = { _executeOneInner(tc: unknown): Promise<Result> };

const provider = {
  name: 'p',
  search: vi.fn<SearchProvider['search']>().mockResolvedValue([
    { title: 'a', url: 'https://listed.example/a', snippet: 's' },
  ]),
} as unknown as SearchProvider;

function agent(targets: AllowedTargets): Agent {
  return new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en',
    tools: [createWebSearchTool(provider) as ToolEntry],
    promptUser: async () => 'allow',
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['nothing named'] }),
    conversationLatch: ConversationLatch.detached(),
    allowedTargets: targets,
  } as ConstructorParameters<typeof Agent>[0]);
}

const call = (a: Agent, input: unknown): Promise<Result> =>
  (a as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'web_research', input });

describe('web_research and the link targets of its conversation', () => {
  it('a read adds the address it was answered from, not the one it asked for, and shows it', async () => {
    readFails = false;
    const targets = new AllowedTargets();
    const r = await call(agent(targets), { action: 'read', url: 'https://asked.example/r' });
    expect(targets.entries()).toEqual([{ address: 'https://landed.example/final', source: 'read' }]);
    expect(String(r.content)).toContain('Source: https://landed.example/final');
  });

  it('a read that failed adds nothing', async () => {
    readFails = true;
    const targets = new AllowedTargets();
    await call(agent(targets), { action: 'read', url: 'https://asked.example/r' });
    expect(targets.entries()).toEqual([]);
  });

  it('a search adds its result addresses as listed', async () => {
    const targets = new AllowedTargets();
    await call(agent(targets), { action: 'search', query: 'gold' });
    expect(targets.entries()).toEqual([{ address: 'https://listed.example/a', source: 'listed' }]);
  });
});
