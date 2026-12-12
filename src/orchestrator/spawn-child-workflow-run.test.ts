/**
 * The workflow run a sub-agent of a step ran in, found from the rows the runner writes. The runner
 * is real (its `pipeline_runs` rows, its `pipeline_step` rows, a nested run under its own id); only
 * the inline step is stubbed, and the stub writes the sub-agent's row with the call `spawn_agent`
 * makes (`spawn.ts`, `insertRun` with the parent agent's run id). A real `spawn_agent` needs a model
 * behind its agent, so it is not driven here.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The run history the stub writes the sub-agent's row into, and the rows it wrote.
const stub: { history: import('../core/run-history.js').RunHistory | undefined; children: string[] } = { history: undefined, children: [] };
const mockSpawnInline = vi.fn(async (...args: unknown[]) => {
  // `spawnInline(step, context, config, tools, autonomy, toolContext, prompt, tz, memory, contract, stepRunId, …)`:
  // the step agent's `currentRunId` is `stepRunId`.
  const stepRunId = args[10] as string | undefined;
  const h = stub.history;
  if (h !== undefined && stepRunId !== undefined) {
    // As `spawn.ts` writes it for a step agent of a run with no chat: no thread of its own.
    stub.children.push(h.insertRun({
      sessionId: '',
      taskText: 'look it up',
      modelTier: 'balanced',
      modelId: 'm',
      provider: 'anthropic',
      runType: 'single',
      spawnParentId: stepRunId,
      spawnDepth: 2,
    }));
  }
  return { result: 'inline-r', tokensIn: 10, tokensOut: 5, durationMs: 3 };
});
vi.mock('./runtime-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime-adapter.js')>();
  return { ...actual, spawnInline: (...args: unknown[]) => mockSpawnInline(...args) };
});

import { runManifest } from './runner.js';
import { RunHistory } from '../core/run-history.js';
import { workflowRunOfSpawnChild } from '../core/allowed-targets.js';
import type { Manifest } from '../types/orchestration.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';

const CONFIG: LynoxUserConfig = { api_key: 'test-key' };
const tools = [{ definition: { name: 'read_file', description: '', input_schema: { type: 'object' } }, handler: async () => 'x' }] as unknown as ToolEntry[];
const BASE = { manifest_version: '1.0', name: 'flow', triggered_by: 'test', context: {}, gate_points: [], on_failure: 'stop' } as const;
const STEP: Manifest = { ...BASE, agents: [{ id: 'step-1', agent: 'step-1', runtime: 'inline', task: 'do it' }] } as unknown as Manifest;
const NESTED: Manifest = { ...BASE, agents: [{ id: 'outer', agent: 'outer', runtime: 'pipeline', pipeline: [{ id: 'inner', task: 'do inner' }] }] } as unknown as Manifest;

let dirs: string[] = [];
function tmpHistory(): RunHistory {
  const d = mkdtempSync(join(tmpdir(), 'lynox-spawn-child-run-'));
  dirs.push(d);
  const h = new RunHistory(join(d, 'history.db'));
  stub.history = h;
  stub.children = [];
  return h;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  stub.history = undefined;
  mockSpawnInline.mockClear();
});

const resolve = (h: RunHistory, child: string): string | undefined =>
  workflowRunOfSpawnChild(h.getSpawnLink(child)!, (id) => h.getSpawnLink(id), (id) => h.getPipelineRunParent(id));

describe('the workflow run of a sub-agent, from the rows the runner writes', () => {
  it('is the run of the step the sub-agent was spawned from', async () => {
    const h = tmpHistory();
    try {
      const state = await runManifest(STEP, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: tools, runHistory: h });
      expect(state.status).toBe('completed');
      expect(stub.children).toHaveLength(1);
      expect(resolve(h, stub.children[0]!)).toBe(state.runId);
    } finally { h.close(); }
  }, 60_000);

  it('for a step of a nested run is the outermost run, not the nested run\'s own id', async () => {
    const h = tmpHistory();
    try {
      const state = await runManifest(NESTED, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: tools, runHistory: h });
      expect(state.status).toBe('completed');
      expect(stub.children).toHaveLength(1);
      // The step the sub-agent ran in names the nested run, which names the outer run.
      const step = h.getSpawnLink(h.getSpawnLink(stub.children[0]!)!.spawn_parent_id!)!;
      expect(step.spawn_parent_id).not.toBe(state.runId);
      expect(h.getPipelineRunParent(step.spawn_parent_id!)).toBe(state.runId);
      expect(resolve(h, stub.children[0]!)).toBe(state.runId);
    } finally { h.close(); }
  }, 60_000);
});
