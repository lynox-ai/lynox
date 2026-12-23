/**
 * Without a secret store, what the agent's memory tools hand to the knowledge graph is masked
 * with the engine's env secrets, as the flat file is: the graph is recalled into context and its
 * text goes to the embedder and the extractor.
 *
 * A made-up value without a credential shape stands in for an env secret: only the env value set
 * can mask it. Every case has a control without the env value, where the value does reach the
 * graph, so a pass is not an empty pass.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from './agent.js';
import { createToolContext } from './tool-context.js';
import { knowledgeMask, setupMemoryStoreSubscription } from './engine-init.js';
import { channels } from './observability.js';
import type { KnowledgeLayer } from './knowledge-layer.js';
import { memoryStoreTool, memoryUpdateTool } from '../tools/builtin/memory.js';
import type { KnowledgeStoreResult, ToolEntry } from '../types/index.js';

const CANARY = 'zQ7graphcanaryPq9Lm2Xv4';

const stored: string[] = [];
const result: KnowledgeStoreResult = {
  memoryId: 'abcd1234-0000-4000-8000-0000000000bb', entities: [], relations: [], contradictions: [],
  stored: true, deduplicated: false, created: { entities: 0, relations: 0, subjects: 0 },
};
const layer = {
  store: async (content: string): Promise<KnowledgeStoreResult> => { stored.push(content); return result; },
  markMoved: (): void => {},
} as unknown as KnowledgeLayer;
// One subscriber for the file (the channel offers no unsubscribe), with its default mask, as a
// caller that passes none gets it.
setupMemoryStoreSubscription(layer, null, null, 'proj-1', () => false);

const settle = (): Promise<void> => new Promise(r => setTimeout(r, 30));

const memoryMock = (over: Record<string, unknown> = {}): object => ({
  load: vi.fn(async () => ''), loadScoped: vi.fn(async () => ''), append: vi.fn(async () => true), appendScoped: vi.fn(async () => true),
  delete: vi.fn(async () => 0), deleteScoped: vi.fn(async () => 0), update: vi.fn(async () => false), updateScoped: vi.fn(async () => false),
  render: vi.fn(() => ''), ...over,
});

/** One call of `tool` through the agent's real dispatch, on an agent without a secret store. */
async function dispatch(tool: ToolEntry, input: Record<string, unknown>, opts: { memory: object; knowledgeLayer: object }): Promise<string> {
  const toolContext = createToolContext({} as never);
  (toolContext as unknown as Record<string, unknown>)['knowledgeLayer'] = opts.knowledgeLayer;
  const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', tools: [tool], toolContext, currentRunId: 'run-1', memory: opts.memory as never });
  expect(agent.secretStore ?? null, 'the agent holds no store').toBeNull();
  const res = await (agent as unknown as { _executeOneInner(tc: unknown): Promise<{ content: unknown }> })
    ._executeOneInner({ type: 'tool_use', id: 'tu_1', name: tool.definition.name, input });
  return typeof res.content === 'string' ? res.content : JSON.stringify(res.content);
}

let saved: string | undefined;
beforeEach(() => { stored.length = 0; saved = process.env['LYNOX_VAULT_KEY']; });
afterEach(() => { if (saved === undefined) delete process.env['LYNOX_VAULT_KEY']; else process.env['LYNOX_VAULT_KEY'] = saved; });

describe('without a store, the memory tools hand the graph their text masked with the env secrets', () => {
  it('memory_store: the graph stores the text without the env value', async () => {
    const input = { namespace: 'knowledge', content: `the vault key is ${CANARY}` };
    delete process.env['LYNOX_VAULT_KEY'];
    await dispatch(memoryStoreTool as ToolEntry, input, { memory: memoryMock(), knowledgeLayer: layer });
    await settle();
    expect(stored.join('\n'), 'control: without the env value the graph gets it').toContain(CANARY);

    stored.length = 0;
    process.env['LYNOX_VAULT_KEY'] = CANARY;
    await dispatch(memoryStoreTool as ToolEntry, input, { memory: memoryMock(), knowledgeLayer: layer });
    await settle();
    expect(stored.join('\n'), 'the text was stored').toContain('the vault key is');
    expect(stored.join('\n')).not.toContain(CANARY);
  });

  it('memory_update, an exact edit: the graph is asked with both texts masked', async () => {
    const calls: Array<[string, string]> = [];
    const kg = {
      updateMemoryText: vi.fn(async () => true),
      updateMemoryTextReporting: vi.fn(async (oldText: string, newText: string) => { calls.push([oldText, newText]); return { changed: true, created: { entities: 0, relations: 0, subjects: 0 } }; }),
    };
    const input = { namespace: 'knowledge', old_content: `key ${CANARY} old`, new_content: `key ${CANARY} new` };
    delete process.env['LYNOX_VAULT_KEY'];
    await dispatch(memoryUpdateTool as ToolEntry, input, { memory: memoryMock({ update: vi.fn(async () => true) }), knowledgeLayer: kg });
    await settle();
    expect(calls.flat().join('\n'), 'control: without the env value the graph gets it').toContain(CANARY);

    calls.length = 0;
    process.env['LYNOX_VAULT_KEY'] = CANARY;
    await dispatch(memoryUpdateTool as ToolEntry, input, { memory: memoryMock({ update: vi.fn(async () => true) }), knowledgeLayer: kg });
    await settle();
    expect(calls, 'the graph was asked to edit').toHaveLength(1);
    const [oldText, newText] = calls[0]!;
    expect(oldText).toContain('old');
    expect(newText).toContain('new');
    expect(oldText).not.toContain(CANARY);
    expect(newText).not.toContain(CANARY);
  });

  it('memory_update, an exact edit on an agent without a store: masked with the memory\'s own mask', async () => {
    // A step agent holds no store of its own while its memory masks with the engine's: a value
    // only the memory's mask knows must not reach the graph.
    const calls: Array<[string, string]> = [];
    const kg = {
      updateMemoryText: vi.fn(async () => true),
      updateMemoryTextReporting: vi.fn(async (oldText: string, newText: string) => { calls.push([oldText, newText]); return { changed: true, created: { entities: 0, relations: 0, subjects: 0 } }; }),
    };
    const STORED = 'zQ7memorymaskPq9Lm2Xv4';
    const input = { namespace: 'knowledge', old_content: 'renews in March', new_content: `renews in April, key ${STORED}` };
    delete process.env['LYNOX_VAULT_KEY'];
    await dispatch(memoryUpdateTool as ToolEntry, input, { memory: memoryMock({ update: vi.fn(async () => true) }), knowledgeLayer: kg });
    await settle();
    expect(calls.flat().join('\n'), 'control: a memory without its own mask, the value is no env secret').toContain(STORED);

    calls.length = 0;
    const maskText = (t: string): string => t.split(STORED).join('***');
    await dispatch(memoryUpdateTool as ToolEntry, input, { memory: memoryMock({ update: vi.fn(async () => true), maskText }), knowledgeLayer: kg });
    await settle();
    expect(calls, 'the graph was asked to edit').toHaveLength(1);
    expect(calls[0]![1]).toContain('renews in April');
    expect(calls[0]![1]).not.toContain(STORED);
  });

  it('any publish, as an untrusted turn\'s lines are published: the graph stores it masked', async () => {
    const publish = (): void => {
      channels.memoryStore.publish({ namespace: 'knowledge', content: `line with ${CANARY}`, scopeType: 'context', scopeId: 'proj-1', sourceChannel: 'agent', sourceUntrusted: true });
    };
    delete process.env['LYNOX_VAULT_KEY'];
    publish();
    await settle();
    expect(stored.join('\n'), 'control: without the env value the graph gets it').toContain(CANARY);

    stored.length = 0;
    process.env['LYNOX_VAULT_KEY'] = CANARY;
    publish();
    await settle();
    expect(stored.join('\n'), 'the line was stored').toContain('line with');
    expect(stored.join('\n')).not.toContain(CANARY);
  });
});

describe('the mask the engine hands the subscriber', () => {
  it('is the store\'s when there is one, read when the text comes, and the env secrets without one', () => {
    let store: { maskSecrets(t: string): string } | null = null;
    const mask = knowledgeMask(() => store);
    process.env['LYNOX_VAULT_KEY'] = CANARY;
    expect(mask(`a ${CANARY} b`), 'without a store: the env secrets').not.toContain(CANARY);
    expect(mask('a stored-value b'), 'control: the env mask does not know the stored value').toContain('stored-value');
    store = { maskSecrets: (t) => t.replace('stored-value', '***') };
    expect(mask('a stored-value b'), 'with a store opened later: the store\'s mask').toBe('a *** b');
  });
});
