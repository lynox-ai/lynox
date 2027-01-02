import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Only the step spawns are stubbed: the budget checks before each step, the step's cost and the
// run's record are the runner's own.
const mockSpawnInline = vi.fn();
vi.mock('./runtime-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime-adapter.js')>();
  return { ...actual, spawnInline: (...args: unknown[]) => mockSpawnInline(...args) };
});

import { runManifest, resolveModelForCost } from './runner.js';
import { undeclaredInlineStepTier } from './runtime-adapter.js';
import { calculateCost } from '../core/pricing.js';
import { RunHistory } from '../core/run-history.js';
import { configurePersistentBudget, resetPersistentBudget } from '../core/session-budget.js';
import { formatResult, workflowRunOutcome } from '../tools/builtin/pipeline.js';
import { LIMIT_STOP_ERRORS, LIMIT_STOPPED_RUN, limitStopOf, type Manifest } from '../types/orchestration.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';

/**
 * A workflow run a spending limit stops before a step: the limit per run (the session ceiling) or
 * the daily or monthly budget. The run halts whatever `on_failure` says, keeps the steps before it,
 * and carries the stop as numbers (`limitStopOf`), never as the limit's English message.
 */

const CONFIG: LynoxUserConfig = { api_key: 'test-key' };
const TOOLS = [{ definition: { name: 'read_file', description: '', input_schema: { type: 'object' } }, handler: async () => 'x' }] as unknown as ToolEntry[];
/** A small step: well below the runner's estimate of a step. */
const SPENT = { result: 'done', tokensIn: 1_000, tokensOut: 100, durationMs: 1 };

function inlineManifest(ids: string[], extra: Partial<Manifest> = {}): Manifest {
  return {
    manifest_version: '1.0', name: 'limit-flow', triggered_by: 'test', context: {},
    agents: ids.map((id) => ({ id, agent: id, runtime: 'inline' as const, task: `Do ${id}` })),
    gate_points: [], on_failure: 'stop', ...extra,
  };
}

/** What the runner estimates an inline step of this test needs before it starts it. */
function stepEstimate(): number {
  const step = inlineManifest(['x']).agents[0]!;
  return calculateCost(resolveModelForCost(step, undeclaredInlineStepTier(step), CONFIG), { input_tokens: 40_000, output_tokens: 16_000 });
}
function stepCost(): number {
  const step = inlineManifest(['x']).agents[0]!;
  return calculateCost(resolveModelForCost(step, undeclaredInlineStepTier(step), CONFIG), { input_tokens: SPENT.tokensIn, output_tokens: SPENT.tokensOut });
}

let dir: string;
let h: RunHistory;
const db = (): import('better-sqlite3').Database => (h as unknown as { db: import('better-sqlite3').Database }).db;
const runRow = (id: string): { status: string; error: string | null } => db().prepare('SELECT status, error FROM pipeline_runs WHERE id = ?').get(id) as never;
const stepRows = (id: string): Array<{ step_id: string; status: string; error: string | null; result: string }> =>
  db().prepare('SELECT step_id, status, error, result FROM pipeline_step_results WHERE pipeline_run_id = ? ORDER BY id').all(id) as never;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runner-limit-stop-'));
  h = new RunHistory(join(dir, 'history.db'));
  mockSpawnInline.mockReset();
  mockSpawnInline.mockResolvedValue(SPENT);
});

afterEach(() => {
  resetPersistentBudget();
  h.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (manifest: Manifest) => runManifest(manifest, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });

describe('the limit per run stops a workflow before the step that would go over it', () => {
  it('halts after step 1 of 3 whatever on_failure says, keeps step 1, and records the stop as numbers', async () => {
    // Room for one step's estimate, not for a second on top of step 1's real cost.
    const cap = stepEstimate() + stepCost() / 2;
    configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
    const state = await run(inlineManifest(['s1', 's2', 's3'], { on_failure: 'continue' }));
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    expect(state.outputs.get('s1')?.result).toBe('done');
    expect(state.outputs.has('s3')).toBe(false);
    const stop = limitStopOf(state);
    expect(stop).toEqual({ limit: 'run', capUSD: cap, stepsDone: 1, stepsTotal: 3, spentUSD: stepCost(), nextStepUSD: stepEstimate() });
    expect(state.error).toBe(LIMIT_STOP_ERRORS.run);
    // The run's record is its own end, not failed, and no record carries the limit's English message.
    expect(runRow(state.runId)).toEqual({ status: LIMIT_STOPPED_RUN, error: LIMIT_STOP_ERRORS.run });
    const rows = stepRows(state.runId);
    expect(rows.map((r) => [r.step_id, r.status])).toEqual([['s1', 'completed'], ['s2', 'failed']]);
    expect(rows[0]!.result).toBe('done');
    expect(rows[1]!.error).toBe(LIMIT_STOP_ERRORS.run);
    expect(JSON.stringify(rows)).not.toMatch(/Session cost ceiling/);
  });

  it('before step 1 nothing ran: the stop counts no step done', async () => {
    const cap = stepEstimate() / 2;
    configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
    const state = await run(inlineManifest(['s1', 's2']));
    expect(mockSpawnInline).not.toHaveBeenCalled();
    expect(limitStopOf(state)).toEqual({ limit: 'run', capUSD: cap, stepsDone: 0, stepsTotal: 2, spentUSD: 0, nextStepUSD: stepEstimate() });
  });

  it('the calling model reads it as stopped at the limit after step n of total, with the result of step 1', async () => {
    const cap = stepEstimate() + stepCost() / 2;
    configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
    const state = await run(inlineManifest(['s1', 's2']));
    const read = JSON.parse(formatResult(state, 'Report')) as { status: string; stoppedAtLimit?: string; steps: Array<{ stepId: string; result: string }> };
    expect(read.status).toBe('stopped_at_limit');
    expect(read.stoppedAtLimit).toContain('after step 1 of 2');
    expect(read.stoppedAtLimit).toContain('the limit per run');
    expect(read.stoppedAtLimit).toContain(`$${cap.toFixed(2)}`);
    expect(read.stoppedAtLimit).toContain('This is not a failure');
    expect(read.stoppedAtLimit).not.toMatch(/Session cost ceiling/);
    expect(read.steps.find((s) => s.stepId === 's1')?.result).toBe('done');
  });

  it('the trail of a chat\'s run records the stop as its own end, not as failed', async () => {
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() + stepCost() / 2 });
    const state = await run(inlineManifest(['s1', 's2']));
    expect(workflowRunOutcome(state, false)).toBe('limit_stopped');
    // A person's refused connection still makes it failed, as for a completed run.
    expect(workflowRunOutcome(state, true)).toBe('failed');
  });

  it('control: under the limit every step runs and nothing is recorded as a stop', async () => {
    configurePersistentBudget({ costProvider: h, sessionCapUSD: 1000 });
    const state = await run(inlineManifest(['s1', 's2']));
    expect(state.status).toBe('completed');
    expect(limitStopOf(state)).toBeUndefined();
    expect(runRow(state.runId).status).toBe('completed');
    expect(JSON.parse(formatResult(state, 'Report')).status).toBe('completed');
    expect(workflowRunOutcome(state, false)).toBe('success');
  });
});

describe('the daily and monthly budget stop it the same way', () => {
  for (const cap of ['daily', 'monthly'] as const) {
    it(`the ${cap} budget, used up by step 1, stops before step 2 with its amount and what was spent against it`, async () => {
      configurePersistentBudget({ costProvider: h, ...(cap === 'daily' ? { dailyCapUSD: stepCost() / 2 } : { monthlyCapUSD: stepCost() / 2 }) });
      const state = await run(inlineManifest(['s1', 's2']));
      expect(mockSpawnInline).toHaveBeenCalledTimes(1);
      const stop = limitStopOf(state);
      expect(stop).toMatchObject({ limit: cap, capUSD: stepCost() / 2, stepsDone: 1, stepsTotal: 2 });
      expect(stop?.spentUSD).toBeCloseTo(stepCost(), 10);
      expect(stop?.periodSpentUSD).toBeCloseTo(stepCost(), 10);
      expect(state.error).toBe(LIMIT_STOP_ERRORS[cap]);
      expect(runRow(state.runId).status).toBe(LIMIT_STOPPED_RUN);
      expect(state.outputs.get('s1')?.result).toBe('done');
    });
  }
});

describe('a later cause replaces the stop', () => {
  it('limitStopOf holds the stop only while the run\'s error is still that stop', () => {
    const stop = { limit: 'run' as const, capUSD: 1, stepsDone: 1, stepsTotal: 2, spentUSD: 0.5 };
    expect(limitStopOf({ status: 'failed', error: LIMIT_STOP_ERRORS.run, limitStop: stop })).toBe(stop);
    expect(limitStopOf({ status: 'rejected', error: 'Rejected at gate', limitStop: stop })).toBeUndefined();
    expect(limitStopOf({ status: 'failed', error: LIMIT_STOP_ERRORS.daily, limitStop: stop })).toBeUndefined();
  });
});

describe('only a clean stop is its own end', () => {
  it('a step that failed under continue before the stop: the run ends failed, with the fixed sentence', async () => {
    const cap = stepEstimate() * 2 - stepCost() / 2;
    configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
    mockSpawnInline.mockReset();
    mockSpawnInline.mockResolvedValueOnce(SPENT).mockRejectedValueOnce(new Error('HTTP 500 from the shop')).mockResolvedValue(SPENT);
    const state = await run(inlineManifest(['s1', 's2', 's3', 's4'], { on_failure: 'continue' }));
    expect(limitStopOf(state)).toBeUndefined();
    expect(state.status).toBe('failed');
    expect(state.error).toBe(LIMIT_STOP_ERRORS.run);
    expect(runRow(state.runId)).toEqual({ status: 'failed', error: LIMIT_STOP_ERRORS.run });
    expect(stepRows(state.runId).map((r) => [r.step_id, r.status])).toContainEqual(['s2', 'failed']);
  });

  it('a step that ran and failed before a stop with no step done is no run that did not start', async () => {
    const cap = stepEstimate() + stepCost() / 2;
    configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
    mockSpawnInline.mockReset();
    mockSpawnInline.mockRejectedValueOnce(new Error('HTTP 500 from the shop')).mockResolvedValue(SPENT);
    const state = await run(inlineManifest(['s1', 's2'], { on_failure: 'continue' }));
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    expect(limitStopOf(state)).toBeUndefined();
    expect(state.status).toBe('failed');
    expect(state.error).toBe(LIMIT_STOP_ERRORS.run);
  });
});

describe('a parallel phase the limit stops', () => {
  const parallel = (ids: string[]): Manifest => ({ ...inlineManifest(ids), manifest_version: '1.1', execution: 'parallel' });
  /** A step that answers once the phase's other steps had their turn. */
  const later = (outcome: 'done' | 'fail') => () => new Promise((resolve, reject) => {
    setTimeout(() => { if (outcome === 'done') resolve(SPENT); else reject(new Error('HTTP 500 from the shop')); }, 20);
  });

  it('counts a sibling that finished after the stop as done, and its cost as spent', async () => {
    // Room for one step's estimate: the first sibling starts, the second meets the limit.
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() * 1.5 });
    mockSpawnInline.mockReset();
    mockSpawnInline.mockImplementation(later('done'));
    const state = await run(parallel(['s1', 's2']));
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    const stop = limitStopOf(state);
    expect(stop).toMatchObject({ limit: 'run', stepsDone: 1, stepsTotal: 2 });
    expect(stop?.spentUSD).toBeCloseTo(stepCost(), 10);
  });

  it('a sibling that failed beside the stop: the run ends failed, not stopped at the limit', async () => {
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() * 1.5 });
    mockSpawnInline.mockReset();
    mockSpawnInline.mockImplementation(later('fail'));
    const state = await run(parallel(['s1', 's2']));
    expect(limitStopOf(state)).toBeUndefined();
    expect(state.status).toBe('failed');
    expect(state.error).toBe(LIMIT_STOP_ERRORS.run);
    expect(runRow(state.runId).status).toBe('failed');
  });
});

describe('a nested workflow that meets the limit inside its step', () => {
  /** The outer run: a first step that runs a nested workflow of three steps, then one more step. */
  const nested = (onFailure: Manifest['on_failure']): Manifest => ({
    ...inlineManifest(['outer'], { on_failure: onFailure }),
    agents: [
      { id: 'outer', agent: 'outer', runtime: 'pipeline', pipeline: [{ id: 'a', task: 'Do a' }, { id: 'b', task: 'Do b' }, { id: 'c', task: 'Do c' }] },
      { id: 'after', agent: 'after', runtime: 'inline', task: 'Do after' },
    ],
  });
  /** A nested step that answers once its sibling had its turn at the limit. */
  const later = () => new Promise((resolve) => { setTimeout(() => resolve(SPENT), 20); });

  for (const onFailure of ['stop', 'continue'] as const) {
    it(`under ${onFailure}: a nested first step that did work stops the outer run at the limit, with that work and its spend counted`, async () => {
      // Room for one step's estimate: nested step a starts, its siblings meet the limit per run.
      const cap = stepEstimate() * 1.5;
      configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
      mockSpawnInline.mockReset();
      mockSpawnInline.mockImplementation(later);
      const state = await run(nested(onFailure));
      // Only nested step a ran; the outer run's next step did not start.
      expect(mockSpawnInline).toHaveBeenCalledTimes(1);
      expect(state.outputs.has('after')).toBe(false);
      const stop = limitStopOf(state);
      expect(stop).toEqual({ limit: 'run', capUSD: cap, stepsDone: 1, stepsTotal: 2, spentUSD: stepCost(), nextStepUSD: stepEstimate() });
      expect(state.error).toBe(LIMIT_STOP_ERRORS.run);
      expect(runRow(state.runId)).toEqual({ status: LIMIT_STOPPED_RUN, error: LIMIT_STOP_ERRORS.run });
      // The outer step's record says the stop in the fixed sentence, not as a nested failure.
      const outer = stepRows(state.runId).find((r) => r.step_id === 'outer');
      expect(outer?.status).toBe('failed');
      expect(outer?.error).toBe(LIMIT_STOP_ERRORS.run);
      // The calling model reads it as stopped after step 1 of 2, not as failed.
      const read = JSON.parse(formatResult(state, 'Report')) as { status: string; stoppedAtLimit?: string };
      expect(read.status).toBe('stopped_at_limit');
      expect(read.stoppedAtLimit).toContain('after step 1 of 2');
      expect(workflowRunOutcome(state, false)).toBe('limit_stopped');
    });
  }

  it('the daily budget, used up inside the nested step, stops the outer run with the nested spend counted', async () => {
    configurePersistentBudget({ costProvider: h, dailyCapUSD: stepCost() / 2 });
    const manifest: Manifest = { ...nested('stop'), agents: [
      { id: 'outer', agent: 'outer', runtime: 'pipeline', pipeline: [{ id: 'a', task: 'Do a' }, { id: 'b', task: 'Do b', input_from: ['a'] }] },
      { id: 'after', agent: 'after', runtime: 'inline', task: 'Do after' },
    ] };
    const state = await run(manifest);
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    const stop = limitStopOf(state);
    expect(stop).toMatchObject({ limit: 'daily', capUSD: stepCost() / 2, stepsDone: 1, stepsTotal: 2 });
    expect(stop?.spentUSD).toBeCloseTo(stepCost(), 10);
    expect(stop?.periodSpentUSD).toBeCloseTo(stepCost(), 10);
    expect(runRow(state.runId).status).toBe(LIMIT_STOPPED_RUN);
  });

  it('a nested workflow that completed before the stop counts as done, with what its steps spent', async () => {
    // Nested steps a then b fit; the outer run's next step meets the limit per run.
    const cap = stepEstimate() + stepCost() * 1.5;
    configurePersistentBudget({ costProvider: h, sessionCapUSD: cap });
    const manifest: Manifest = { ...nested('stop'), agents: [
      { id: 'outer', agent: 'outer', runtime: 'pipeline', pipeline: [{ id: 'a', task: 'Do a' }, { id: 'b', task: 'Do b', input_from: ['a'] }] },
      { id: 'after', agent: 'after', runtime: 'inline', task: 'Do after' },
    ] };
    const state = await run(manifest);
    expect(mockSpawnInline).toHaveBeenCalledTimes(2);
    const stop = limitStopOf(state);
    expect(stop).toMatchObject({ limit: 'run', capUSD: cap, stepsDone: 1, stepsTotal: 2 });
    expect(stop?.spentUSD).toBeCloseTo(stepCost() * 2, 10);
  });

  it('a nested step that did work counts although a sibling stopped the run first', async () => {
    // Two nested workflows side by side under one limit: the first nested step to start takes the
    // room, every other meets the limit at once, so the workflow without work stops the run first.
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() * 1.5 });
    mockSpawnInline.mockReset();
    mockSpawnInline.mockImplementation(later);
    const manifest: Manifest = { ...nested('stop'), manifest_version: '1.1', execution: 'parallel', agents: [
      { id: 'n1', agent: 'n1', runtime: 'pipeline', pipeline: [{ id: 'a', task: 'Do a' }, { id: 'b', task: 'Do b' }] },
      { id: 'n2', agent: 'n2', runtime: 'pipeline', pipeline: [{ id: 'c', task: 'Do c' }, { id: 'd', task: 'Do d' }] },
    ] };
    const state = await run(manifest);
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    const stop = limitStopOf(state);
    expect(stop).toMatchObject({ limit: 'run', stepsDone: 1, stepsTotal: 2 });
    expect(stop?.spentUSD).toBeCloseTo(stepCost(), 10);
  });

  it('a nested step that did work counts although the owner stopped the run before its end was read', async () => {
    // As above, and the owner stops the run while the nested step that took the room still runs:
    // the outer run reads the stop before anything else of that step, and its work still counts.
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() * 1.5 });
    const owner = new AbortController();
    mockSpawnInline.mockReset();
    mockSpawnInline.mockImplementation(() => { setTimeout(() => owner.abort(), 5); return later(); });
    const manifest: Manifest = { ...nested('stop'), manifest_version: '1.1', execution: 'parallel', agents: [
      { id: 'n1', agent: 'n1', runtime: 'pipeline', pipeline: [{ id: 'a', task: 'Do a' }, { id: 'b', task: 'Do b' }] },
      { id: 'n2', agent: 'n2', runtime: 'pipeline', pipeline: [{ id: 'c', task: 'Do c' }, { id: 'd', task: 'Do d' }] },
    ] };
    const state = await runManifest(manifest, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h, stopSignal: owner.signal });
    expect(owner.signal.aborted).toBe(true);
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    const stop = limitStopOf(state);
    expect(stop).toMatchObject({ limit: 'run', stepsDone: 1, stepsTotal: 2 });
    expect(stop?.spentUSD).toBeCloseTo(stepCost(), 10);
  });

  it('nothing of the nested workflow ran: the outer run stops with no step done and nothing spent', async () => {
    // The nested workflow's first step already meets the limit per run.
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() / 2 });
    const state = await run(nested('stop'));
    expect(mockSpawnInline).not.toHaveBeenCalled();
    expect(limitStopOf(state)).toEqual({ limit: 'run', capUSD: stepEstimate() / 2, stepsDone: 0, stepsTotal: 2, spentUSD: 0, nextStepUSD: stepEstimate() });
    expect(runRow(state.runId).status).toBe(LIMIT_STOPPED_RUN);
  });

  it('a nested step that failed beside the stop: the outer run ends failed, as a nested failure', async () => {
    configurePersistentBudget({ costProvider: h, sessionCapUSD: stepEstimate() * 1.5 });
    mockSpawnInline.mockReset();
    mockSpawnInline.mockImplementation(() => new Promise((_, reject) => { setTimeout(() => reject(new Error('HTTP 500 from the shop')), 20); }));
    const state = await run(nested('stop'));
    expect(state.status).toBe('failed');
    expect(limitStopOf(state)).toBeUndefined();
    expect(runRow(state.runId).status).toBe('failed');
    expect(stepRows(state.runId).find((r) => r.step_id === 'outer')?.error).toMatch(/^Nested pipeline "outer" /);
  });
});
