import { describe, it, expect } from 'vitest';
import { StreamProcessor } from './stream.js';
import { providerSearchResults } from './provider-search-results.js';

async function* stream(events: Array<Record<string, unknown>>) {
  for (const e of events) yield e;
  yield { type: 'message_stop' };
}

const result = (id: string, urls: string[]) => ({
  type: 'content_block_start',
  index: 2,
  content_block: {
    type: 'web_search_tool_result',
    tool_use_id: id,
    content: urls.map((url) => ({ type: 'web_search_result', url, title: 't', encrypted_content: 'x', page_age: null })),
  },
});

/** A provider search streamed as the API sends it: the input as JSON deltas, the result whole. */
function searchEvents(id: string, inputJson: string, urls: string[]): Array<Record<string, unknown>> {
  return [
    { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id, name: 'web_search', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: inputJson.slice(0, 5) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: inputJson.slice(5) } },
    { type: 'content_block_stop', index: 0 },
    { ...result(id, urls), index: 1 },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'See [x](https://written.example/p).' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1, input_tokens: 1 } },
  ];
}

async function run(events: Array<Record<string, unknown>>) {
  const seen: Array<{ type: string }> = [];
  const proc = new StreamProcessor((e) => { seen.push(e); }, 'test-agent');
  const reply = await proc.process(stream(events) as AsyncIterable<never>);
  return { reply, seen };
}

describe('the provider search in a streamed answer', () => {
  it('keeps what it searched for with its block, and lists the result addresses only', async () => {
    const { reply, seen } = await run(searchEvents('srv_1', '{"query":"gold price today"}', ['https://a.example/gold', 'https://b.example/x?y=1']));
    expect(providerSearchResults(reply.content)).toEqual([
      { query: 'gold price today', addresses: ['https://a.example/gold', 'https://b.example/x?y=1'] },
    ]);
    // Nothing is dispatched for a server tool.
    expect(seen.some((e) => e.type === 'tool_call')).toBe(false);
  });

  it('never counts an address the answer\'s text wrote', async () => {
    const { reply } = await run(searchEvents('srv_1', '{"query":"q"}', ['https://a.example/']));
    expect(providerSearchResults(reply.content).flatMap((s) => s.addresses)).not.toContain('https://written.example/p');
  });

  it('names no query when the input cannot be read, and still lists the results', async () => {
    const { reply, seen } = await run(searchEvents('srv_1', '{"query": broken', ['https://a.example/']));
    expect(providerSearchResults(reply.content)).toEqual([{ query: null, addresses: ['https://a.example/'] }]);
    expect(seen.some((e) => e.type === 'error')).toBe(false);
  });

  it('lists nothing from an error result', () => {
    expect(providerSearchResults([
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'q' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } },
    ] as never)).toEqual([]);
  });

  it('lists nothing from a result that answers no search of this answer, or answers another server tool', () => {
    expect(providerSearchResults([
      { type: 'server_tool_use', id: 'srv_2', name: 'web_fetch', input: { url: 'https://f.example/' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_2', content: [{ type: 'web_search_result', url: 'https://f.example/', title: 't', encrypted_content: 'x' }] },
      { type: 'web_search_tool_result', tool_use_id: 'srv_9', content: [{ type: 'web_search_result', url: 'https://g.example/', title: 't', encrypted_content: 'x' }] },
    ] as never)).toEqual([]);
  });

  it('takes only result entries, not another kind of entry that carries an address', () => {
    expect(providerSearchResults([
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'q' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [
        { type: 'web_search_result', url: 'https://a.example/', title: 't', encrypted_content: 'x' },
        { type: 'citation', url: 'https://injected.example/' },
      ] },
    ] as never)).toEqual([{ query: 'q', addresses: ['https://a.example/'] }]);
  });
});
