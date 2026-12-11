// === Provider search results ===
//
// The page addresses the provider's own web search listed as results in one answer. That search is
// never dispatched by the engine (`PROVIDER_SEARCH_TOOL`): it runs at the provider, and its results
// come back as blocks of the answer itself, a `server_tool_use` named `web_search` and a
// `web_search_tool_result` that answers it by id. Only the result entries count, never the answer's
// text or its citations: those the model wrote. An error result lists nothing.

import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';

/** One search of the provider in an answer: what it searched for, when that could be read, and the addresses it listed. */
export interface ProviderSearch {
  readonly query: string | null;
  readonly addresses: readonly string[];
}

export function providerSearchResults(content: readonly BetaContentBlock[]): ProviderSearch[] {
  const queries = new Map<string, string | null>();
  for (const block of content) {
    if (block.type !== 'server_tool_use' || block.name !== 'web_search') continue;
    const query = (block.input as { query?: unknown } | undefined)?.query;
    queries.set(block.id, typeof query === 'string' ? query : null);
  }
  const out: ProviderSearch[] = [];
  for (const block of content) {
    if (block.type !== 'web_search_tool_result') continue;
    // A result that answers no search of this answer is not the provider's listing.
    if (!queries.has(block.tool_use_id)) continue;
    if (!Array.isArray(block.content)) continue;
    const addresses = block.content
      .filter((entry) => entry.type === 'web_search_result' && typeof entry.url === 'string')
      .map((entry) => entry.url);
    out.push({ query: queries.get(block.tool_use_id) ?? null, addresses });
  }
  return out;
}
