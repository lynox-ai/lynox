import { describe, it, expect, vi, beforeEach } from 'vitest';

// Which data_store_insert a request carries is decided where the request is built: the one that
// names bulk_plan only when the same request offers bulk_plan.

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.process = mockProcess;
    this.answered = () => false;
    this.turnEnded = () => false;
    this.partial = () => ({ usage: undefined, content: [] });
  }),
}));

// A lock without bulk_plan does not exist today (a locked turn keeps both tools); this one is
// put in to show that the choice follows the lock as well as the user's disabled tools.
const lockSwap = vi.hoisted(() => ({ withoutBulkPlan: false }));
vi.mock('./mandate-tool-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./mandate-tool-lock.js')>();
  return {
    ...real,
    toolLockFor: (...args: Parameters<typeof real.toolLockFor>): ReturnType<typeof real.toolLockFor> => {
      const lock = real.toolLockFor(...args);
      if (lock === null || !lockSwap.withoutBulkPlan) return lock;
      return new Set([...lock].filter((n) => n !== 'bulk_plan'));
    },
  };
});

import { Agent } from './agent.js';
import { CP_ADMIN_PRINCIPAL } from './request-principal.js';
import { createToolContext } from './tool-context.js';
import { dataStoreInsertTool, dataStoreInsertBulkTool, dataStoreQueryTool, INSERT_BULK_ROUTING_NOTE } from '../tools/builtin/data-store.js';
import { bulkPlanTool } from '../tools/builtin/bulk.js';
import { wrapHandler } from '../tools/wrap-handler.js';
import type { ToolEntry } from '../types/index.js';

interface SentTool { name: string; description?: string }

beforeEach(() => {
  lockSwap.withoutBulkPlan = false;
  mockProcess.mockReset();
  mockProcess.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
});

function agentWith(tools: ToolEntry[], excludeTools?: string[]): Agent {
  return new Agent({
    name: 'test', model: 'claude-sonnet-4-6', provider: 'anthropic', tools,
    toolContext: createToolContext({ lazy_tools_enabled: false }),
    ...(excludeTools ? { excludeTools } : {}),
  });
}

function sentTools(agent: Agent, call = 0): SentTool[] {
  const stream = (agent as unknown as { client: { beta: { messages: { stream: { mock: { calls: unknown[][] } } } } } }).client.beta.messages.stream;
  return (stream.mock.calls[call]![0] as { tools: SentTool[] }).tools;
}

async function insertSent(tools: ToolEntry[], excludeTools?: string[]): Promise<SentTool | undefined> {
  const agent = agentWith(tools, excludeTools);
  await agent.send('hi');
  return sentTools(agent).find((t) => t.name === 'data_store_insert');
}

const insert = dataStoreInsertTool as ToolEntry;
const bulkPlan = bulkPlanTool as ToolEntry;
const query = dataStoreQueryTool as ToolEntry;

describe('a request carries the data_store_insert that matches its tools', () => {
  it('sends the bulk description when the request offers bulk_plan', async () => {
    expect((await insertSent([insert, bulkPlan, query]))?.description).toBe(dataStoreInsertBulkTool.definition.description);
  });

  it('sends the plain description when the run has no bulk_plan, even given the bulk entry', async () => {
    expect((await insertSent([dataStoreInsertBulkTool as ToolEntry, query]))?.description).toBe(dataStoreInsertTool.definition.description);
  });

  it('sends the plain description when bulk_plan is switched off for the run', async () => {
    const sent = await insertSent([insert, bulkPlan, query], ['bulk_plan']);
    expect(sent?.description).toBe(dataStoreInsertTool.definition.description);
    expect(sent?.description).not.toContain(INSERT_BULK_ROUTING_NOTE);
  });

  it('sends the bulk description for a wrapped entry', async () => {
    const wrapped = wrapHandler(insert, (_input, _agent, run) => run());
    expect(wrapped).not.toBe(insert);
    expect((await insertSent([wrapped, bulkPlan]))?.description).toBe(dataStoreInsertBulkTool.definition.description);
  });

  it('adds no data_store_insert to a request whose run has none, and leaves a foreign one under that name', async () => {
    expect(await insertSent([bulkPlan, query])).toBeUndefined();
    const foreign = { ...insert, definition: { ...insert.definition, description: 'own text' } } as ToolEntry;
    expect((await insertSent([foreign, bulkPlan]))?.description).toBe('own text');
  });

  it('sends byte-identical tools on two turns with the same tools', async () => {
    const agent = agentWith([insert, bulkPlan, query]);
    await agent.send('one');
    await agent.send('two');
    expect(JSON.stringify(sentTools(agent, 1))).toBe(JSON.stringify(sentTools(agent, 0)));
  });

  it('sends the bulk description on a locked turn whose lock keeps bulk_plan', async () => {
    const agent = agentWith([insert, bulkPlan, query]);
    agent.principal = CP_ADMIN_PRINCIPAL;
    await agent.send('hi');
    const sent = sentTools(agent);
    expect(sent.some((t) => t.name === 'bulk_plan')).toBe(true);
    expect(sent.find((t) => t.name === 'data_store_insert')?.description).toBe(dataStoreInsertBulkTool.definition.description);
  });

  it('sends the plain description on a locked turn whose lock holds bulk_plan back', async () => {
    lockSwap.withoutBulkPlan = true;
    const agent = agentWith([insert, bulkPlan, query]);
    agent.principal = CP_ADMIN_PRINCIPAL;
    await agent.send('hi');
    const sent = sentTools(agent);
    expect(sent.some((t) => t.name === 'bulk_plan')).toBe(false);
    expect(sent.find((t) => t.name === 'data_store_insert')?.description).toBe(dataStoreInsertTool.definition.description);
  });
});
