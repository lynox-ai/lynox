import { OWNER_PRINCIPAL } from '../core/request-principal.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IAgent, LynoxUserConfig } from '../types/index.js';

/**
 * The existing table rows one workflow run overwrites are counted across all its steps: every
 * step agent has counters of its own, but the run hands each the same tally. Driven through the
 * real `run_workflow` handler and the real runner, with REAL step agents and the real
 * `data_store_insert` on a real data store; only the LLM is scripted (as in
 * changeset-workflow-steps.test.ts). No one can be asked in the run, so a step over the threshold
 * writes nothing.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();
vi.mock('../core/stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { runWorkflowTool, _resetPipelineStore } from '../tools/builtin/pipeline.js';
import { dataStoreInsertTool } from '../tools/builtin/data-store.js';
import { DataStore } from '../core/data-store.js';
import { createToolContext } from '../core/tool-context.js';

const endTurn = (text: string) => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } });
const toolUse = (id: string, name: string, input: unknown) => ({ content: [{ type: 'tool_use' as const, id, name, input }], stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 50 } });

const config: LynoxUserConfig = { api_key: 'test-key', durable_memory_enabled: false };
const SCOPE = { type: 'global' as const, id: '' };

let dir: string;
let ds: DataStore;
const results: string[] = [];

const observedInsert = {
  ...dataStoreInsertTool,
  handler: async (input: never, agent: IAgent) => {
    const out = String(await dataStoreInsertTool.handler(input, agent));
    results.push(out);
    return out;
  },
};

const OWNER_HISTORY = new Proxy({
  getWorkflowAuthorship: () => ({ createdBy: null, createdMandateId: null, mandateEditor: null, mandateEditorId: null, mandateEditedAt: null, createdAt: '2026-10-12 12:00:00' }),
} as Record<string, unknown>, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : () => undefined) }) as unknown as NonNullable<ReturnType<typeof createToolContext>['runHistory']>;

function parent(): IAgent {
  const ctx = createToolContext(config);
  ctx.runHistory = OWNER_HISTORY;
  ctx.tools = [observedInsert as never];
  ctx.dataStore = ds;
  return {
    toolContext: ctx,
    principal: OWNER_PRINCIPAL,
    getAvailableTools: () => ctx.tools,
    hasRunCostCeiling: () => false,
    userTimezone: 'UTC',
    noteUntrustedData: vi.fn(),
  } as unknown as IAgent;
}

const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ sku: `sku-${from + i}`, status: 'new' }));

describe('a workflow run counts the rows its steps overwrite into one tally', () => {
  beforeEach(() => {
    mockProcess.mockReset();
    _resetPipelineStore();
    results.length = 0;
    dir = mkdtempSync(join(tmpdir(), 'wf-overwrite-tally-'));
    ds = new DataStore(join(dir, 'ds.db'));
    ds.createCollection({ name: 'products', scope: SCOPE, columns: [{ name: 'sku', type: 'string' }, { name: 'status', type: 'string' }], uniqueKey: ['sku'] }, { kind: 'owner' });
    ds.insertRecords({ collection: 'products', records: Array.from({ length: 200 }, (_, i) => ({ sku: `sku-${i}`, status: 'old' })), stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
  });
  afterEach(() => {
    ds.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('started in the chat, the step over the threshold asks the owner and writes on a yes', async () => {
    const asked: unknown[] = [];
    const p = parent() as unknown as Record<string, unknown>;
    p['promptUser'] = vi.fn(async (q: unknown) => { asked.push(q); return 'allow'; });
    mockProcess
      .mockImplementationOnce(() => Promise.resolve(toolUse('tu-a', 'data_store_insert', { collection: 'products', records: rows(0, 60) })))
      .mockImplementationOnce(() => Promise.resolve(endTurn('A done.')))
      .mockImplementationOnce(() => Promise.resolve(toolUse('tu-b', 'data_store_insert', { collection: 'products', records: rows(60, 120) })))
      .mockImplementationOnce(() => Promise.resolve(endTurn('B done.')));
    await runWorkflowTool.handler({
      name: 'overwrite-probe',
      steps: [
        { id: 'a', task: 'Update the first rows.', tools: ['data_store_insert'] },
        { id: 'b', task: 'Update the next rows.', tools: ['data_store_insert'], input_from: ['a'] },
      ],
    } as never, p as unknown as IAgent);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0])).toContain('This would overwrite 60 existing rows in the table ');
    expect(JSON.stringify(asked[0])).toContain('This run has already overwritten 60 existing rows.');
    expect(results[1]).toContain('updated 60');
    expect(ds.queryRecords({ collection: 'products', filter: { status: 'new' }, limit: 1000, reader: { kind: 'owner' } }).total).toBe(120);
  });

  it('two steps of 60 each: the second is held', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockProcess
      .mockImplementationOnce(() => Promise.resolve(toolUse('tu-a', 'data_store_insert', { collection: 'products', records: rows(0, 60) })))
      .mockImplementationOnce(() => Promise.resolve(endTurn('A done.')))
      .mockImplementationOnce(() => Promise.resolve(toolUse('tu-b', 'data_store_insert', { collection: 'products', records: rows(60, 120) })))
      .mockImplementationOnce(() => Promise.resolve(endTurn('B done.')));
    await runWorkflowTool.handler({
      name: 'overwrite-probe',
      steps: [
        { id: 'a', task: 'Update the first rows.', tools: ['data_store_insert'] },
        { id: 'b', task: 'Update the next rows.', tools: ['data_store_insert'], input_from: ['a'] },
      ],
    } as never, parent());
    expect(results).toHaveLength(2);
    expect(results[0]).toContain('updated 60');
    expect(results[1]).toMatch(/^Blocked: nothing was written to "products"/);
    const changed = ds.queryRecords({ collection: 'products', filter: { status: 'new' }, limit: 1000, reader: { kind: 'owner' } }).total;
    expect(changed).toBe(60);
  });
});
