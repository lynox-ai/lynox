import { describe, it, expect, vi } from 'vitest';
import type { ToolEntry, SecretStoreLike } from '../types/index.js';

/**
 * The schema check on a tool's input reports back to the model which properties it did not
 * accept. It reads the input as the model wrote it, before stored values are filled in, and its
 * report is masked like every other tool result. Only the LLM is mocked; the vault is a stub with
 * one consented name whose value is a placeholder.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('./stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from './agent.js';

type Exec = { _executeOneInner(tc: unknown): Promise<{ content: unknown; is_error?: boolean }> };

const VALUE = 'placeholder-stored-value-0000-wxyz';
const MASKED = '***wxyz';

/** A tool with one declared property, which records what its handler received. */
function lookup(): ToolEntry & { calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    definition: { name: 'lookup', description: 'lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
    handler: async (input: unknown) => { calls.push(input as Record<string, unknown>); return 'done'; },
  } as unknown as ToolEntry & { calls: Array<Record<string, unknown>> };
}

/** A vault with one consented name, TOKEN, whose value is {@link VALUE}; it masks that value. */
function vault(): SecretStoreLike {
  return {
    getMasked: () => MASKED, resolve: () => VALUE, listNames: () => ['TOKEN'], containsSecret: () => false,
    maskSecrets: (t: string) => t.split(VALUE).join(MASKED), recordConsent: () => {}, hasConsent: () => true,
    isExpired: () => false, findUnresolvedSecretRefs: () => [],
    extractSecretNames: (input: unknown) => (JSON.stringify(input).includes('secret:TOKEN') ? ['TOKEN'] : []),
    resolveSecretRefs: (input: unknown) => JSON.parse(JSON.stringify(input).split('secret:TOKEN').join(VALUE)) as unknown,
  } as unknown as SecretStoreLike;
}

function setup(): { agent: Agent; tool: ReturnType<typeof lookup> } {
  const tool = lookup();
  const agent = new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', tools: [tool], secretStore: vault() });
  return { agent, tool };
}

const call = (agent: Agent, input: Record<string, unknown>) =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'lookup', input });

describe('the schema check on a tool input reports what the model wrote', () => {
  it('names a property it did not accept as the model wrote it, and the tool does not run', async () => {
    const { agent, tool } = setup();
    const result = await call(agent, { q: 'a', 'secret:TOKEN': 'b' });
    expect(result.is_error).toBe(true);
    const text = String(result.content);
    expect(text).toContain('Input validation failed for tool "lookup"');
    expect(text).toContain('secret:TOKEN: unknown property');
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain(MASKED);
    expect(tool.calls).toEqual([]);
  });

  it('masks a stored value that appears in its report', async () => {
    const { agent, tool } = setup();
    const result = await call(agent, { q: 'a', [VALUE]: 'b' });
    expect(result.is_error).toBe(true);
    const text = String(result.content);
    expect(text).toContain(`${MASKED}: unknown property`);
    expect(text).not.toContain(VALUE);
    expect(tool.calls).toEqual([]);
  });

  it('CONTROL: a valid input still reaches the tool with the stored value filled in', async () => {
    const { agent, tool } = setup();
    const result = await call(agent, { q: 'secret:TOKEN' });
    expect(result.is_error).toBeFalsy();
    expect(tool.calls).toEqual([{ q: VALUE }]);
  });
});
