import { describe, it, expect, vi } from 'vitest';

// The run's own tool list decides which data_store_insert it gets: the one that names bulk_plan
// only when bulk_plan is in that list. Constructing the agent is enough; no turn is sent.

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

import { Agent } from './agent.js';
import { dataStoreInsertTool, dataStoreInsertBulkTool, dataStoreQueryTool } from '../tools/builtin/data-store.js';
import { bulkPlanTool } from '../tools/builtin/bulk.js';
import type { ToolEntry } from '../types/index.js';

const agentWith = (tools: ToolEntry[]): Agent => new Agent({ name: 'test', model: 'claude-sonnet-4-6', tools });
const insertOf = (agent: Agent): ToolEntry | undefined => agent.tools.find((t) => t.definition.name === 'data_store_insert');

describe('an agent matches data_store_insert to its own tools', () => {
  it('gives the bulk definition to a run that holds bulk_plan', () => {
    expect(insertOf(agentWith([dataStoreInsertTool as ToolEntry, bulkPlanTool as ToolEntry]))).toBe(dataStoreInsertBulkTool);
  });

  it('gives the plain definition to a run without bulk_plan, a workflow step or contained chat that did not name it', () => {
    expect(insertOf(agentWith([dataStoreInsertBulkTool as ToolEntry, dataStoreQueryTool as ToolEntry]))).toBe(dataStoreInsertTool);
  });

  it('adds no data_store_insert to a run that has none', () => {
    const agent = agentWith([bulkPlanTool as ToolEntry, dataStoreQueryTool as ToolEntry]);
    expect(insertOf(agent)).toBeUndefined();
    expect(agent.tools.map((t) => t.definition.name)).toEqual(['bulk_plan', 'data_store_query']);
  });
});
