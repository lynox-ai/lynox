import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Only the step spawns are stubbed: everything the runner does around them — the budget checks
// before a step, the step's cost, the booking on every way it ends — is real.
const mockSpawnInline = vi.fn();
const mockSpawnViaAgent = vi.fn();
vi.mock('./runtime-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime-adapter.js')>();
  return {
    ...actual,
    spawnInline: (...args: unknown[]) => mockSpawnInline(...args),
    spawnViaAgent: (...args: unknown[]) => mockSpawnViaAgent(...args),
  };
});

import { runManifest, retryManifest } from './runner.js';
import { withStepSpend, stepSpendOnThrow } from './runtime-adapter.js';
import { RunHistory } from '../core/run-history.js';
import { configurePersistentBudget, resetPersistentBudget, checkPersistentBudget } from '../core/session-budget.js';
import type { Manifest, GateAdapter, GateDecision } from '../types/orchestration.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';

const CONFIG: LynoxUserConfig = { api_key: 'test-key' };
const TOOLS = [{ definition: { name: 'read_file', description: '', input_schema: { type: 'object' } }, handler: async () => 'x' }] as unknown as ToolEntry[];
/** Enough tokens that a step costs well over a cent on any priced model. */
const SPENT = { result: 'done', tokensIn: 200_000, tokensOut: 20_000, durationMs: 1 };

function inlineManifest(ids: string[], extra: Partial<Manifest> = {}): Manifest {
  return {
    manifest_version: '1.0', name: 'spend-flow', triggered_by: 'test', context: {},
    agents: ids.map((id) => ({ id, agent: id, runtime: 'inline' as const, task: `Do ${id}` })),
    gate_points: [], on_failure: 'stop', ...extra,
  };
}

let dir: string;
let h: RunHistory;
const db = (): import('better-sqlite3').Database => (h as unknown as { db: import('better-sqlite3').Database }).db;
const today = (): number => h.getCostByDay(2).find((d) => d.day === new Date().toISOString().slice(0, 10))?.cost_usd ?? 0;
const stepRowCosts = (runId: string): number[] =>
  (db().prepare(`SELECT cost_usd FROM runs WHERE spawn_parent_id = ? AND run_type = 'pipeline_step' ORDER BY created_at`).all(runId) as Array<{ cost_usd: number }>).map((r) => r.cost_usd);
const ledger = (runId: string): number[] =>
  (db().prepare('SELECT cost_usd FROM bulk_cost_days WHERE run_id = ? ORDER BY id').all(runId) as Array<{ cost_usd: number }>).map((r) => r.cost_usd);
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runner-step-spend-'));
  h = new RunHistory(join(dir, 'history.db'));
  mockSpawnInline.mockReset();
  mockSpawnInline.mockResolvedValue(SPENT);
  mockSpawnViaAgent.mockReset();
  mockSpawnViaAgent.mockResolvedValue(SPENT);
});

// A named agent's definition, read from disk by the runner before its step runs.
let agentsDir = '';
beforeAll(() => {
  agentsDir = mkdtempSync(join(tmpdir(), 'step-spend-agents-'));
  writeFileSync(join(agentsDir, 'package.json'), '{"type":"module"}');
  mkdirSync(join(agentsDir, 'named-agent'));
  writeFileSync(join(agentsDir, 'named-agent', 'index.js'),
    "export default { name: 'named-agent', version: '1', defaultTier: 'balanced', systemPrompt: 'x', tools: [] };\n");
});
afterAll(() => rmSync(agentsDir, { recursive: true, force: true }));

afterEach(() => {
  resetPersistentBudget();
  h.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a workflow step\'s spend counts against the daily and monthly limits', () => {
  it('books each step once: the day\'s spend is exactly what the steps cost, and the run itself carries none', async () => {
    const state = await runManifest(inlineManifest(['s1', 's2']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(state.status).toBe('completed');
    const steps = stepRowCosts(state.runId);
    expect(steps).toHaveLength(2);
    expect(steps.every((c) => c > 0)).toBe(true);
    // One ledger row per step, with the step's own cost…
    expect(ledger(state.runId)).toEqual(steps);
    // …and that is all the day counts: no other row of this run carries spend that is summed too,
    // so adding an aggregate for the run later would show up here as twice the steps' cost.
    expect(today()).toBeCloseTo(sum(steps), 10);
    const others = db().prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE run_type != 'pipeline_step'`).get() as { c: number };
    expect(others.c).toBe(0);
  });

  it('books a step that failed after its model answered', async () => {
    mockSpawnInline.mockResolvedValueOnce({ ...SPENT, reportedFailure: 'could not' });
    const state = await runManifest(inlineManifest(['s1', 's2']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(state.status).toBe('failed');
    expect(ledger(state.runId)).toHaveLength(1);
    expect(ledger(state.runId)[0]).toBeGreaterThan(0);
    expect(today()).toBeCloseTo(ledger(state.runId)[0]!, 10);
  });

  it('books a step the owner rejected at its gate', async () => {
    const rejecting: GateAdapter = {
      submit: async () => 'approval-id',
      waitForDecision: async (): Promise<GateDecision> => ({ status: 'rejected', reason: 'no' }),
    };
    const state = await runManifest(inlineManifest(['s1', 's2'], { gate_points: ['s1'] }), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h, gateAdapter: rejecting });
    expect(state.status).toBe('rejected');
    expect(ledger(state.runId)).toHaveLength(1);
    expect(ledger(state.runId)[0]).toBeGreaterThan(0);
  });

  it('a retry books only the steps it runs again, not the ones it takes over', async () => {
    mockSpawnInline.mockResolvedValueOnce(SPENT).mockResolvedValueOnce({ ...SPENT, reportedFailure: 'could not' });
    const manifest = inlineManifest(['s1', 's2']);
    const first = await runManifest(manifest, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(first.status).toBe('failed');
    const afterFirst = today();
    mockSpawnInline.mockResolvedValue(SPENT);
    const retried = await retryManifest(manifest, first, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(retried.status).toBe('completed');
    // s1 is taken over unchanged and books nothing; s2 ran again and books once.
    expect(ledger(retried.runId)).toHaveLength(1);
    expect(today()).toBeCloseTo(afterFirst + ledger(retried.runId)[0]!, 10);
  });

  it('books a step whose spawn threw after its model answered (a timeout, a stop, a provider error)', async () => {
    mockSpawnInline.mockRejectedValueOnce(withStepSpend(new Error('Step "s1" timed out after 10ms'), SPENT.tokensIn, SPENT.tokensOut));
    const state = await runManifest(inlineManifest(['s1']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(state.status).toBe('failed');
    const steps = stepRowCosts(state.runId);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toBeGreaterThan(0);
    expect(ledger(state.runId)).toEqual(steps);
    expect(today()).toBeCloseTo(steps[0]!, 10);
  });

  it('books the upper bound of a call cut off mid-stream, on top of the turns that answered', async () => {
    // A timeout set just below the first answer: no turn answered, only the cut call's bound.
    mockSpawnInline.mockRejectedValueOnce(withStepSpend(new Error('Step "s1" timed out after 10ms'), 0, 0, 0.05));
    const state = await runManifest(inlineManifest(['s1']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(state.status).toBe('failed');
    expect(ledger(state.runId)).toEqual([0.05]);
    expect(stepRowCosts(state.runId)).toEqual([0.05]);
  });

  it('says on stderr when a step\'s spend could not be booked, and the run still ends as it would', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(h, 'recordStepSpend').mockImplementation(() => { throw new Error('disk full'); });
    try {
      const state = await runManifest(inlineManifest(['s1']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
      expect(state.status).toBe('completed');
      const lines = write.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes('could not be booked') && l.includes(state.runId))).toBe(true);
      expect(lines.some((l) => l.includes('disk full'))).toBe(false);
    } finally {
      write.mockRestore();
    }
  });

  it('books nothing for a step that threw before its model answered', async () => {
    mockSpawnInline.mockRejectedValueOnce(new Error('aborted'));
    const state = await runManifest(inlineManifest(['s1']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(state.status).toBe('failed');
    expect(ledger(state.runId)).toEqual([]);
  });
});

describe('the spend a thrown spawn carries', () => {
  it('is marked only when the agent spent something, and keeps the error as it was', () => {
    const err = new Error('stopped');
    expect(withStepSpend(err, 0, 0)).toBe(err);
    expect(stepSpendOnThrow(err)).toBeUndefined();
    expect(withStepSpend(err, 3, 4)).toBe(err);
    expect(stepSpendOnThrow(err)).toEqual({ tokensIn: 3, tokensOut: 4, stoppedCallUsd: 0 });
    const cut = new Error('cut');
    expect(withStepSpend(cut, 0, 0, 0.02)).toBe(cut);
    expect(stepSpendOnThrow(cut)).toEqual({ tokensIn: 0, tokensOut: 0, stoppedCallUsd: 0.02 });
    expect(err.message).toBe('stopped');
    expect(stepSpendOnThrow('a string')).toBeUndefined();
  });
});

describe('a booked step\'s spend in the history', () => {
  it('counts as spend in every aggregate, by its model, and never as a run or a turn', () => {
    h.recordStepSpend({ runId: 'r1', modelId: 'claude-sonnet-4-6', tokensIn: 100, tokensOut: 50, costUsd: 0.25 });
    expect(today()).toBeCloseTo(0.25, 10);
    const stats = h.getStats();
    expect(stats.total_cost_usd).toBeCloseTo(0.25, 10);
    expect(stats.total_runs).toBe(0);
    expect(stats.user_turn_runs).toBe(0);
    expect(h.getCostByModel()).toEqual([expect.objectContaining({ model_id: 'claude-sonnet-4-6', cost_usd: 0.25, run_count: 0 })]);
    const day = h.getCostByDay(2)[0]!;
    expect(day.run_count).toBe(0);
    expect(day.user_turns).toBe(0);
  });
});

describe('the daily and monthly limits are checked before every step', () => {
  it('a step\'s spend stops the next step of the same run once the daily limit is reached, whatever on_failure says', async () => {
    // A cap below one step's cost: step 1 runs (the run was admitted), its booked spend reaches
    // the cap, and steps 2 and 3 do not start.
    configurePersistentBudget({ costProvider: h, dailyCapUSD: 0.01 });
    const state = await runManifest(inlineManifest(['s1', 's2', 's3'], { on_failure: 'continue' }), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/daily/i);
    expect(state.outputs.get('s1')?.result).toBe('done');
    expect(state.outputs.has('s3')).toBe(false);
    expect(ledger(state.runId)).toHaveLength(1);
  });

  it('a named agent\'s step is checked the same way', async () => {
    configurePersistentBudget({ costProvider: h, dailyCapUSD: 0.01 });
    const manifest: Manifest = {
      ...inlineManifest([]),
      agents: [
        { id: 'a1', agent: 'named-agent', runtime: 'agent' as const },
        { id: 'a2', agent: 'named-agent', runtime: 'agent' as const },
      ],
    };
    const state = await runManifest(manifest, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h, agentsDir });
    expect(mockSpawnViaAgent).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/daily/i);
    expect(ledger(state.runId)).toHaveLength(1);
  });

  it('the monthly limit stops the next step the same way', async () => {
    configurePersistentBudget({ costProvider: h, monthlyCapUSD: 0.01 });
    const state = await runManifest(inlineManifest(['s1', 's2']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(mockSpawnInline).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/monthly/i);
  });

  it('another workflow\'s booked spend stops a step before it starts', async () => {
    configurePersistentBudget({ costProvider: h, dailyCapUSD: 1 });
    h.recordStepSpend({ runId: 'another-run', modelId: 'm', tokensIn: 1, tokensOut: 1, costUsd: 1.5 });
    expect(checkPersistentBudget().allowed).toBe(false);
    const state = await runManifest(inlineManifest(['s1']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(mockSpawnInline).not.toHaveBeenCalled();
    expect(state.status).toBe('failed');
    expect(ledger(state.runId)).toEqual([]);
  });

  it('under the limit every step runs', async () => {
    configurePersistentBudget({ costProvider: h, dailyCapUSD: 1000 });
    const state = await runManifest(inlineManifest(['s1', 's2']), CONFIG, { source: { kind: 'adhoc' as const }, parentTools: TOOLS, runHistory: h });
    expect(mockSpawnInline).toHaveBeenCalledTimes(2);
    expect(state.status).toBe('completed');
  });
});
