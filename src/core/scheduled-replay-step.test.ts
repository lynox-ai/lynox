/**
 * A headless run of a saved workflow (what a schedule starts) whose step repeats one recorded call
 * (2051): a step that did not make that call fails, with a fixed sentence for the owner, and the
 * run's result says so (`replayRefused`), so a scheduled run is not tried again for it.
 *
 * Real: `runSavedWorkflow`, the runner, the runtime adapter, the step agent and its `admitCall`
 * check, and the declarations of `http_request`. Mocked: the LLM and the handler of `http_request`.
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
import { AuditLog } from './audit-log.js';
import { runSavedWorkflow, _resetPipelineStore } from '../tools/builtin/pipeline.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { REPLAY_CALL_MOVED_STEP_ERROR, REPLAY_CALL_NOT_MADE_STEP_ERROR } from '../types/orchestration.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const CONFIG = { api_key: 'test-key', durable_memory_enabled: false } as unknown as LynoxUserConfig;
const RECORDED = 'https://shop.example.test/orders';
const ELSEWHERE = 'https://elsewhere.example.test/';

let seq = 0;
const get = (url: string) => ({
  content: [{ type: 'tool_use' as const, id: `tu_${++seq}`, name: 'http_request', input: { url } }],
  stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 },
});
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });

let dir: string;
let history: RunHistory;
let db: EngineDb;

beforeEach(() => {
  mockProcess.mockReset();
  _resetPipelineStore();
  dir = mkdtempSync(join(tmpdir(), 'lynox-sched-replay-'));
  history = new RunHistory(join(dir, 'history.db'));
  db = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(db);
});

afterEach(() => {
  history.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function run(sent: string[]) {
  history.insertPlannedPipeline({
    id: 'wf', name: 'Orders', goal: 'g', reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), executed: false,
    steps: [{ id: 'fetch', task: 'Fetch the orders', tool: 'http_request', input_template: { url: RECORDED } }],
    executionMode: 'orchestrated', template: true, mode: 'autonomous', parameters: [], on_failure: 'stop',
  } as never, OWNER_PRINCIPAL, undefined, undefined, 'none');
  const tool = { ...(httpRequestTool as unknown as ToolEntry), handler: async (input: { url: string }) => { sent.push(input.url); return 'orders'; } } as unknown as ToolEntry;
  return runSavedWorkflow('wf', history, CONFIG, undefined, {
    principal: OWNER_PRINCIPAL, tools: [tool], toolContext: Object.assign(createToolContext(CONFIG), { auditLog: new AuditLog(db.getDb()) }),
  });
}

describe('a scheduled run whose replaying step did not make its recorded call', () => {
  it.each([
    ['made another call', () => { mockProcess.mockResolvedValueOnce(get(ELSEWHERE)).mockResolvedValueOnce(say('The orders were fetched.')); }, REPLAY_CALL_MOVED_STEP_ERROR],
    ['made no call at all', () => { mockProcess.mockResolvedValueOnce(say('Done, the orders were fetched.')); }, REPLAY_CALL_NOT_MADE_STEP_ERROR],
  ] as const)('fails with the owner sentence and says the run is not worth trying again: %s', async (_how, model, sentence) => {
    const sent: string[] = [];
    model();
    const result = await run(sent);
    expect(sent).toEqual([]);
    expect(result).toMatchObject({ ok: true, status: 'failed', error: sentence, replayRefused: true });
    const [row] = history.getPipelineStepResults(result.runId!);
    // Its spend is pinned where the agent reports tokens (`runner-replay-step-fails.test.ts`): this
    // mocked stream reports none.
    expect(row).toMatchObject({ step_id: 'fetch', status: 'failed', error: sentence, result: '' });
  });

  it('CONTROL: a step that made its recorded call completes, and the run is not marked', async () => {
    const sent: string[] = [];
    mockProcess.mockResolvedValueOnce(get(RECORDED)).mockResolvedValueOnce(say('The orders were fetched.'));
    const result = await run(sent);
    expect(sent).toEqual([RECORDED]);
    expect(result).toMatchObject({ ok: true, status: 'completed' });
    expect(result.replayRefused).toBeUndefined();
  });
});
