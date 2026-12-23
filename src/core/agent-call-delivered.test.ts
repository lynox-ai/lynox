import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_MAX_TOOL_RESULT_CHARS, type ToolEntry } from '../types/index.js';

// `onCallDelivered`: a handler learns what the model reads of its result, after the engine's last
// cut. `api_setup` view records an owner's read only from this text.

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { Agent } from './agent.js';
import { onCallDelivered } from './call-connection.js';
import { ToolSoftFailure } from './tool-soft-failure.js';

const endTurn = { content: [{ type: 'text' as const, text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
const call = (name: string) => ({
  content: [{ type: 'tool_use' as const, id: `tu_${name}`, name, input: {} }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 1, output_tokens: 1 },
});

function tool(name: string, result: () => string, seen: string[]): ToolEntry {
  return {
    definition: { name, description: name, input_schema: { type: 'object' as const, properties: {} } },
    handler: async () => {
      onCallDelivered((text) => { seen.push(text); });
      return result();
    },
  };
}

describe('onCallDelivered', () => {
  it('hands the reader the result after the cut to the tool-result limit, once', async () => {
    const seen: string[] = [];
    const long = `${'a '.repeat(DEFAULT_MAX_TOOL_RESULT_CHARS)}END-OF-RESULT`;
    mockProcess.mockResolvedValueOnce(call('probe')).mockResolvedValueOnce(endTurn);
    const agent = new Agent({ name: 't', model: 'claude-sonnet-4-6', tools: [tool('probe', () => long, seen)] });
    await agent.send('go');
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain('END-OF-RESULT');
    expect(seen[0]).toContain('[truncated — tool "probe" produced');
  });

  it('hands the reader a short result whole', async () => {
    const seen: string[] = [];
    mockProcess.mockResolvedValueOnce(call('probe')).mockResolvedValueOnce(endTurn);
    const agent = new Agent({ name: 't', model: 'claude-sonnet-4-6', tools: [tool('probe', () => 'all of it', seen)] });
    await agent.send('go');
    expect(seen).toEqual(['all of it']);
  });

  it('hands nothing for a call whose answer says it was not carried out', async () => {
    const seen: string[] = [];
    mockProcess.mockResolvedValueOnce(call('probe')).mockResolvedValueOnce(endTurn);
    const failing: ToolEntry = { ...tool('probe', () => 'Error: not done', seen), failureOf: (r: string) => (r.startsWith('Error:') ? 'not done' : null) };
    const agent = new Agent({ name: 't', model: 'claude-sonnet-4-6', tools: [failing] });
    await agent.send('go');
    expect(seen).toEqual([]);
  });

  it('hands nothing for a call that ended as a failure', async () => {
    const seen: string[] = [];
    mockProcess.mockResolvedValueOnce(call('probe')).mockResolvedValueOnce(endTurn);
    const agent = new Agent({ name: 't', model: 'claude-sonnet-4-6', tools: [tool('probe', () => { throw new ToolSoftFailure('refused', 'it was refused'); }, seen)] });
    await agent.send('go');
    expect(seen).toEqual([]);
  });
});
