/**
 * A headless run of a saved workflow (what a schedule starts) whose second step would overwrite more
 * existing table rows than a run may without the owner's yes. Nobody is there to ask, so the step
 * writes nothing, and the run's result carries the held call for its stored cause.
 *
 * Real: `runSavedWorkflow`, the runner, the runtime adapter, the step agents, `data_store_insert`
 * and the data store. Mocked: the LLM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: () => ({}) } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const { mockProcess } = vi.hoisted(() => ({ mockProcess: vi.fn() }));
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolContext } from './tool-context.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { DataStore } from './data-store.js';
import { runSavedWorkflow, _resetPipelineStore } from '../tools/builtin/pipeline.js';
import { dataStoreInsertTool } from '../tools/builtin/data-store.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';
import { OWNER_PRINCIPAL } from './request-principal.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const CONFIG = { api_key: 'test-key', durable_memory_enabled: false } as unknown as LynoxUserConfig;
let seq = 0;
const insert = (from: number, to: number) => ({
  content: [{ type: 'tool_use' as const, id: `tu_${++seq}`, name: 'data_store_insert', input: { collection: 'products', records: Array.from({ length: to - from }, (_, i) => ({ sku: `sku-${from + i}`, status: 'new' })) } }],
  stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 },
});
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });

let dir: string;
let history: RunHistory;
let db: EngineDb;
let ds: DataStore;

beforeEach(() => {
  mockProcess.mockReset();
  _resetPipelineStore();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  dir = mkdtempSync(join(tmpdir(), 'lynox-sched-overwrite-'));
  history = new RunHistory(join(dir, 'history.db'));
  db = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(db);
  ds = new DataStore(join(dir, 'ds.db'));
  const scope = { type: 'global' as const, id: '' };
  ds.createCollection({ name: 'products', scope, columns: [{ name: 'sku', type: 'string' }, { name: 'status', type: 'string' }], uniqueKey: ['sku'] }, { kind: 'owner' });
  ds.insertRecords({ collection: 'products', records: Array.from({ length: 200 }, (_, i) => ({ sku: `sku-${i}`, status: 'old' })), stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
});

afterEach(() => {
  vi.restoreAllMocks();
  ds.close();
  history.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function run() {
  history.insertPlannedPipeline({
    id: 'wf', name: 'Sync', goal: 'g', reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), executed: false,
    steps: [
      { id: 'a', task: 'Update the first rows', tools: ['data_store_insert'] },
      { id: 'b', task: 'Update the next rows', tools: ['data_store_insert'], input_from: ['a'] },
    ],
    executionMode: 'orchestrated', template: true, mode: 'autonomous', parameters: [], on_failure: 'stop',
  } as never, OWNER_PRINCIPAL, undefined, undefined, 'none');
  const toolContext = Object.assign(createToolContext(CONFIG), { dataStore: ds });
  return runSavedWorkflow('wf', history, CONFIG, undefined, { principal: OWNER_PRINCIPAL, tools: [dataStoreInsertTool as unknown as ToolEntry], toolContext });
}

describe('a run nobody watches whose steps together overwrite too many rows', () => {
  it('holds the second step and carries the held call in its result', async () => {
    mockProcess
      .mockResolvedValueOnce(insert(0, 60)).mockResolvedValueOnce(say('A done.'))
      .mockResolvedValueOnce(insert(60, 120)).mockResolvedValueOnce(say('B done.'));
    const result = await run();
    expect(result).toMatchObject({ ok: true, status: 'completed', overwritesHeld: [{ table: 'products', rows: 60 }] });
    expect(ds.queryRecords({ collection: 'products', filter: { status: 'new' }, limit: 1000, reader: { kind: 'owner' } }).total).toBe(60);
  });

  it('CONTROL: a run under the threshold holds nothing', async () => {
    mockProcess
      .mockResolvedValueOnce(insert(0, 40)).mockResolvedValueOnce(say('A done.'))
      .mockResolvedValueOnce(insert(40, 80)).mockResolvedValueOnce(say('B done.'));
    const result = await run();
    expect(result).toMatchObject({ ok: true, status: 'completed' });
    expect(result).not.toHaveProperty('overwritesHeld');
  });
});
