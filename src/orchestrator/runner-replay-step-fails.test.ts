/**
 * A replaying step that did not make its recorded call fails, with a fixed sentence for the owner
 * as its error, and keeps what it cost (2051). Driven through `runManifest` and the real
 * `spawnInline`; only the agent is stubbed. Its `send` asks the held tool's `admitCall` for each
 * call, as `Agent._executeOneInner` does, and reports its tokens the way the real agent does: a
 * `turn_end` on the step's stream.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LynoxUserConfig, ToolEntry, StreamEvent } from '../types/index.js';
import type { Manifest, RunState } from '../types/orchestration.js';

const mockSend = vi.fn();

vi.mock('../core/agent.js', () => ({
  Agent: vi.fn().mockImplementation(function (this: { send: typeof mockSend; abort: ReturnType<typeof vi.fn> }) {
    this.send = mockSend;
    this.abort = vi.fn();
  }),
}));

import { Agent } from '../core/agent.js';
import { runManifest, retryManifest } from './runner.js';
import { RunHistory } from '../core/run-history.js';
import { REPLAY_CALL_MOVED_STEP_ERROR, REPLAY_CALL_NOT_MADE_STEP_ERROR, REPLAY_NO_CALL_STEP_ERROR } from '../types/orchestration.js';

const CONFIG = { api_key: 'test-key' } as unknown as LynoxUserConfig;
const TOOLS: ToolEntry[] = [{
  definition: { name: 'http_request', description: 'HTTP request', input_schema: { type: 'object' } } as ToolEntry['definition'],
  handler: async () => 'sent',
}];
const RECORDED = { url: 'https://shop.example.test/orders' };
const replay = (input_template: Record<string, unknown>): Manifest => ({
  manifest_version: '1.0', name: 'Orders', triggered_by: 'test', context: {}, gate_points: [], on_failure: 'stop',
  agents: [{ id: 'fetch', agent: 'fetch', runtime: 'inline', task: 'Fetch the orders', tool: 'http_request', input_template }],
} as unknown as Manifest);

/** The next spawn's agent tries `inputs` in order and reports 1200/300 tokens. */
function agentTries(...inputs: unknown[]): void {
  mockSend.mockImplementationOnce(async () => {
    const opts = vi.mocked(Agent).mock.calls.at(-1)![0] as unknown as { tools: ToolEntry[]; onStream?: (e: StreamEvent) => void };
    const tool = opts.tools.find(t => t.definition.name === 'http_request')!;
    for (const input of inputs) tool.admitCall?.(input);
    await new Promise((r) => { setTimeout(r, 25); });
    opts.onStream?.({ type: 'turn_end', usage: { input_tokens: 1200, output_tokens: 300 } } as unknown as StreamEvent);
    return 'The orders were fetched.';
  });
}

function withHistory<T>(fn: (h: RunHistory) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-replay-fails-'));
  const h = new RunHistory(join(dir, 'history.db'));
  return fn(h).finally(() => { h.close(); rmSync(dir, { recursive: true, force: true }); });
}
const run = (m: Manifest, h: RunHistory): Promise<RunState> =>
  runManifest(m, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, autonomy: 'autonomous', runHistory: h });

describe('a replaying step that did not make its recorded call (2051)', () => {
  beforeEach(() => { vi.clearAllMocks(); mockSend.mockReset(); });

  it('fails with the owner sentence as its error, and its row keeps the tokens and cost it used', async () => {
    await withHistory(async (h) => {
      agentTries({ url: 'https://elsewhere.example.test/' });
      const state = await run(replay(RECORDED), h);
      expect(state.status).toBe('failed');
      expect(state.error).toBe(REPLAY_CALL_MOVED_STEP_ERROR);
      const [row] = h.getPipelineStepResults(state.runId);
      expect(row).toMatchObject({ step_id: 'fetch', status: 'failed', error: REPLAY_CALL_MOVED_STEP_ERROR, result: '', tokens_in: 1200, tokens_out: 300 });
      expect(row!.cost_usd).toBeGreaterThan(0);
      expect(row!.duration_ms).toBeGreaterThanOrEqual(20);
      expect(state.replayRefused).toBe(true);
    });
  }, 60_000);

  it('a step that made the recorded call completes with its answer (control)', async () => {
    await withHistory(async (h) => {
      agentTries(RECORDED);
      const state = await run(replay(RECORDED), h);
      expect(state.status).toBe('completed');
      expect(h.getPipelineStepResults(state.runId)[0]).toMatchObject({ status: 'completed', error: null });
      expect(state.replayRefused).toBeUndefined();
    });
  }, 60_000);

  it('a step refused once and then let through completes', async () => {
    await withHistory(async (h) => {
      agentTries({ url: 'https://elsewhere.example.test/' }, RECORDED);
      const state = await run(replay(RECORDED), h);
      expect(state.status).toBe('completed');
    });
  }, 60_000);

  it('a step that made no call at all fails too, with its own owner sentence', async () => {
    await withHistory(async (h) => {
      agentTries();
      const state = await run(replay(RECORDED), h);
      expect(state).toMatchObject({ status: 'failed', error: REPLAY_CALL_NOT_MADE_STEP_ERROR, replayRefused: true });
      expect(h.getPipelineStepResults(state.runId)[0]).toMatchObject({ status: 'failed', error: REPLAY_CALL_NOT_MADE_STEP_ERROR, tokens_in: 1200 });
    });
  }, 60_000);

  it('a recording that holds no call fails before a model is asked', async () => {
    await withHistory(async (h) => {
      const state = await run(replay({}), h);
      expect(state.status).toBe('failed');
      expect(vi.mocked(Agent)).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
      expect(h.getPipelineStepResults(state.runId)[0]).toMatchObject({ status: 'failed', error: REPLAY_NO_CALL_STEP_ERROR, tokens_in: 0, cost_usd: 0 });
    });
  }, 60_000);

  it('a retry runs the step again from nothing: a refusal of the first run does not carry over', async () => {
    await withHistory(async (h) => {
      agentTries({ url: 'https://elsewhere.example.test/' });
      const first = await run(replay(RECORDED), h);
      expect(first.status).toBe('failed');
      agentTries(RECORDED);
      const second = await retryManifest(replay(RECORDED), first, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, autonomy: 'autonomous', runHistory: h });
      expect(second.status).toBe('completed');
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
  }, 60_000);
});
