import { OWNER_PRINCIPAL } from './request-principal.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { Engine, LynoxHooks } from './engine.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import { withOwnerStamp, workflowStampState } from './workflow-stamp.js';

const { mockCheckPersistentBudget, mockRunSavedWorkflow, mockGetSessionCostCeiling } = vi.hoisted(() => ({
  mockCheckPersistentBudget: vi.fn(),
  mockRunSavedWorkflow: vi.fn(),
  mockGetSessionCostCeiling: vi.fn(() => 5),
}));

vi.mock('./session-budget.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-budget.js')>()),
  checkPersistentBudget: mockCheckPersistentBudget,
  getSessionCostCeiling: mockGetSessionCostCeiling,
}));
vi.mock('../tools/builtin/pipeline.js', () => ({ runSavedWorkflow: mockRunSavedWorkflow }));
const mockLockedTierSlots = vi.hoisted(() => vi.fn((): Array<{ tier: string; model_id: string }> => []));
vi.mock('./config.js', async (importActual) => ({
  ...(await importActual<typeof import('./config.js')>()),
  lockedTierSlots: mockLockedTierSlots,
}));

const { runGuardedSavedWorkflow, assertSingleTenantContext, _resetTenantInvariantForTests, workflowHoldRefusal } = await import('./saved-workflow-runner.js');
const { RunAdmissionRefusedError } = await import('./run-admission.js');

/**
 * A run history that holds no workflow: the runner notes the words of the workflow it runs before
 * its first step (`runCarryingWorkflowWords`), and these reads give nothing to note. A history that
 * cannot answer them refuses the run, which the tests below the lifecycle are not about.
 */
const EMPTY_HISTORY = {
  getContentChats: (): string[] => [],
  getWorkflowExact: (): undefined => undefined,
  getWorkflowOriginChats: (): string[] => [],
  workflowMadeFromChat: (): undefined => undefined,
};

function makeEngine(hooks: LynoxHooks[], language = 'en'): Engine {
  return {
    config: { language },
    getHooks: () => hooks,
    getContext: () => null,
    getUserConfig: () => ({ default_tier: 'balanced' }),
    getRunHistory: () => EMPTY_HISTORY,
    getToolContext: () => ({ tools: [] }),
    getMemory: () => null,
  } as unknown as Engine;
}

describe('runGuardedSavedWorkflow — a locked saved tier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'run-l', status: 'completed', costUsd: 0 });
    _resetTenantInvariantForTests();
  });

  it.each([
    ['locked: the run is refused before any step, naming the tier and the way out', true],
    ['not locked: the run goes on', false],
  ] as const)('%s', async (_what, locked) => {
    mockLockedTierSlots.mockReturnValue(locked ? [{ tier: 'deep', model_id: 'my-local-model' }] : []);
    const result = await runGuardedSavedWorkflow(makeEngine([]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    if (locked) {
      expect(mockRunSavedWorkflow).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/the Deep tier has a saved model, "my-local-model".*Settings → LLM Provider/);
    } else {
      expect(mockRunSavedWorkflow).toHaveBeenCalledTimes(1);
    }
    mockLockedTierSlots.mockReturnValue([]);
  });
});

describe('runGuardedSavedWorkflow — the headless pool is the engine set, on purpose', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'run-h', status: 'completed', costUsd: 0 });
    _resetTenantInvariantForTests();
  });

  it('hands the engine tool set to a scheduled run rather than narrowing it', async () => {
    // Pinned as a DECISION, not as an accident. A scheduled run has no session and therefore
    // no agent whose grant could bound it; narrowing here would take tools away from a cron
    // run that nothing promised to withhold. The set a role protects is "a child of a
    // session", not "everything that is not a root" — and without this assert, the next pass
    // over the grant routes would quietly bound this one too.
    const engineTools = [
      { definition: { name: 'read_file', description: 'r', input_schema: { type: 'object' as const, properties: {} } }, handler: vi.fn() },
      { definition: { name: 'bash', description: 'b', input_schema: { type: 'object' as const, properties: {} } }, handler: vi.fn() },
    ];
    const engine = {
      getHooks: () => [],
      getContext: () => null,
      getUserConfig: () => ({ default_tier: 'balanced' }),
      getRunHistory: () => EMPTY_HISTORY,
      getToolContext: () => ({ tools: engineTools }),
      getMemory: () => null,
    } as unknown as Engine;

    await runGuardedSavedWorkflow(engine, 'wf-headless', undefined, { principal: OWNER_PRINCIPAL });

    expect(mockRunSavedWorkflow).toHaveBeenCalledTimes(1);
    const opts = mockRunSavedWorkflow.mock.calls[0]![4] as { tools?: unknown[] };
    expect((opts.tools ?? []).length).toBe(2);
    expect(opts.tools).toBe(engineTools);
  });
});

describe('runGuardedSavedWorkflow — the stop seam', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'run-s', status: 'completed', costUsd: 0 });
    _resetTenantInvariantForTests();
  });

  it('hands the owner\'s stop signal and the abort scope to the run, by identity', async () => {
    const stop = new AbortController();
    const abortScope = { members: new Set<{ abort: () => void }>() };
    const end = new AbortController();
    await runGuardedSavedWorkflow(makeEngine([]), 'wf-stop', undefined, { principal: OWNER_PRINCIPAL, stopSignal: stop.signal, abortScope, endSignal: end.signal, endError: 'Ended so.' });
    const opts = mockRunSavedWorkflow.mock.calls[0]![4] as { stopSignal?: unknown; abortScope?: unknown; endSignal?: unknown; endError?: unknown };
    expect(opts.stopSignal).toBe(stop.signal);
    expect(opts.abortScope).toBe(abortScope);
    // And an end that is not the owner's, with its sentence (a scheduled run's lost lease).
    expect(opts.endSignal).toBe(end.signal);
    expect(opts.endError).toBe('Ended so.');
  });

  // A webhook run's params stay out of what its step agents read; every other run's do not.
  it('keeps the params from the step agents for a webhook run, and only for it', async () => {
    await runGuardedSavedWorkflow(makeEngine([]), 'wf-hook', { note: 'x' }, { principal: OWNER_PRINCIPAL, origin: { kind: 'webhook', triggerId: 't', eventId: 'e' } });
    await runGuardedSavedWorkflow(makeEngine([]), 'wf-cron', { note: 'x' }, { principal: OWNER_PRINCIPAL, origin: { kind: 'schedule', triggerId: 't' } as never });
    await runGuardedSavedWorkflow(makeEngine([]), 'wf-plain', { note: 'x' }, { principal: OWNER_PRINCIPAL });
    const kept = mockRunSavedWorkflow.mock.calls.map((c) => (c[4] as { paramsKeptFromSteps?: boolean }).paramsKeptFromSteps);
    expect(kept).toEqual([true, false, false]);
  });

  // The webhook run's mapping check reaches the runner, which asks it of the workflow it read.
  // The run's own check is the owner's stamp, asked of the copy the runner reads (after every
  // await of this path); the caller's check comes after it and only for a workflow that may run.
  it('asks the owner\'s stamp of the workflow as the runner reads it, then the caller\'s check', async () => {
    const hasher = { keyedHash: (parts: Iterable<string>) => [...parts].join('|'), hashIsKeyed: false };
    const engine = { ...makeEngine([]), getRunHistory: () => ({ ...EMPTY_HISTORY, workflowStampState: (p: PlannedPipeline) => workflowStampState(hasher, p, undefined) }) } as unknown as Engine;
    const callerSaw: PlannedPipeline[] = [];
    const checkWorkflow = (p: PlannedPipeline): string | null => { callerSaw.push(p); return 'caller says no'; };
    await runGuardedSavedWorkflow(engine, 'wf-check', undefined, { principal: OWNER_PRINCIPAL, checkWorkflow });
    const check = (mockRunSavedWorkflow.mock.calls[0]![4] as { checkWorkflow: (p: PlannedPipeline) => string | null }).checkWorkflow;
    const base = { id: 'wf-check', name: 'W', mode: 'autonomous', steps: [{ id: 's1', task: 'post the report' }], parameters: [] } as unknown as PlannedPipeline;
    const stamped = withOwnerStamp(hasher, base, '2026-10-29T00:00:00.000Z');
    // Stamped over these steps: the caller decides.
    expect(check(stamped)).toBe('caller says no');
    expect(callerSaw).toEqual([stamped]);
    // Never stamped: refused before the caller is asked.
    expect(check(base)).toMatch(/needs first-run confirmation/);
    // Stamped, then the steps changed: the stamp does not hold, the run waits for the owner.
    const edited = { ...stamped, steps: [{ id: 's1', task: 'post somewhere else' }] } as PlannedPipeline;
    expect(check(edited)).toMatch(/waits for its owner to review its steps/);
    expect(callerSaw).toHaveLength(1);
  });
});

describe('runGuardedSavedWorkflow — budget + managed-credit lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'run-9', status: 'completed', costUsd: 0.42 });
    _resetTenantInvariantForTests();
  });

  it('blocks when the persistent daily/monthly cap is exceeded — no run, no hooks', async () => {
    mockCheckPersistentBudget.mockReturnValue({ allowed: false, reason: 'Daily budget exceeded.' });
    const onBeforeRun = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([{ onBeforeRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result).toEqual({ ok: false, error: 'Daily budget exceeded.', notStarted: { kind: 'cap', ref: { cap: 'unknown' } } });
    expect(onBeforeRun).not.toHaveBeenCalled();
    expect(mockRunSavedWorkflow).not.toHaveBeenCalled();
  });

  it('blocks when an onBeforeRun credit gate throws — workflow never runs', async () => {
    const onBeforeRun = vi.fn().mockRejectedValue(new Error('Managed AI budget exhausted'));
    const onAfterRun = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([{ onBeforeRun, onAfterRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Run blocked: Managed AI budget exhausted');
    expect(result.notStarted).toEqual({ kind: 'hook' });
    expect(result.refusal).toBeUndefined();
    expect(mockRunSavedWorkflow).not.toHaveBeenCalled();
    expect(onAfterRun).not.toHaveBeenCalled();
  });

  it('a German instance says the refusal in German: the reached budget and the hook block\'s prefix', async () => {
    mockCheckPersistentBudget.mockReturnValue({ allowed: false, todayCostUSD: 5.12, monthCostUSD: 9, dailyLimitUSD: 5, monthlyLimitUSD: null, cap: 'daily', reason: 'x' });
    expect(await runGuardedSavedWorkflow(makeEngine([], 'de'), 'wf-1', undefined, { principal: OWNER_PRINCIPAL }))
      .toEqual({ ok: false, error: 'Tagesbudget von $5.00 erreicht, heute $5.12.', notStarted: { kind: 'cap', ref: { cap: 'daily', limitUSD: 5, spentUSD: 5.12 } } });
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    const onBeforeRun = vi.fn().mockRejectedValue(new Error('Das KI-Budget für diesen Zeitraum ist aufgebraucht.'));
    const result = await runGuardedSavedWorkflow(makeEngine([{ onBeforeRun }], 'de'), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result.error).toBe('Lauf blockiert: Das KI-Budget für diesen Zeitraum ist aufgebraucht.');
    expect(mockRunSavedWorkflow).not.toHaveBeenCalled();
  });

  it('runs and reports the cost via onAfterRun on the happy path', async () => {
    const onBeforeRun = vi.fn();
    const onAfterRun = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([{ onBeforeRun, onAfterRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result).toMatchObject({ ok: true, runId: 'run-9', status: 'completed' });
    expect(onBeforeRun).toHaveBeenCalledOnce();
    expect(mockRunSavedWorkflow).toHaveBeenCalledTimes(1);
    expect(mockRunSavedWorkflow.mock.calls[0]?.[0]).toBe('wf-1');
    // onAfterRun(runId, costUsd, context) — reports the run's actual cost.
    expect(onAfterRun).toHaveBeenCalledOnce();
    const [runIdArg, costArg, ctxArg] = onAfterRun.mock.calls[0]!;
    expect(runIdArg).toBe('run-9');
    expect(costArg).toBe(0.42);
    expect((ctxArg as { modelTier: string }).modelTier).toBe('balanced');
  });

  it('reports under the run id with no group of its own, so it shares the group its steps report in', async () => {
    // The steps report in the group `runManifest` opens with this run id; this report is keyed
    // by the same id and an absent group means "its own id". The context object is built
    // before the run with the gate's id, which must never become the group.
    const onAfterRun = vi.fn();
    await runGuardedSavedWorkflow(makeEngine([{ onAfterRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    const [runIdArg, , ctxArg] = onAfterRun.mock.calls[0]!;
    expect(runIdArg).toBe('run-9');
    expect(ctxArg).not.toHaveProperty('runGroupId');
  });

  it('skips the cost report for a zero-cost run', async () => {
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'run-0', status: 'completed', costUsd: 0 });
    const onAfterRun = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([{ onAfterRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result.ok).toBe(true);
    expect(onAfterRun).not.toHaveBeenCalled();
  });

  it('passes the underlying failure through (and still does not report a cost when none was incurred)', async () => {
    mockRunSavedWorkflow.mockResolvedValue({ ok: false, error: 'Workflow "wf-x" not found.' });
    const onAfterRun = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([{ onAfterRun }]), 'wf-x', undefined, { principal: OWNER_PRINCIPAL });
    expect(result).toEqual({ ok: false, error: 'Workflow "wf-x" not found.' });
    expect(onAfterRun).not.toHaveBeenCalled();
  });

  it('fans the cost report out to every onAfterRun hook', async () => {
    const a = vi.fn();
    const b = vi.fn();
    const result = await runGuardedSavedWorkflow(
      makeEngine([{ onBeforeRun: vi.fn() }, { onAfterRun: a }, { onAfterRun: b }]),
      'wf-1', undefined, { principal: OWNER_PRINCIPAL }
    );
    expect(result.ok).toBe(true);
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(a.mock.calls[0]?.[1]).toBe(0.42);
    expect(b.mock.calls[0]?.[1]).toBe(0.42);
  });

  it('treats an onAfterRun that throws as non-fatal and still fires the remaining hooks', async () => {
    const throwing = vi.fn(() => { throw new Error('billing flush failed'); });
    const after = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([{ onAfterRun: throwing }, { onAfterRun: after }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result).toMatchObject({ ok: true, runId: 'run-9' });
    expect(throwing).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
  });

  it('falls back to the generated runId when the run returns no runId', async () => {
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, status: 'completed', costUsd: 0.1 });
    const onAfterRun = vi.fn();
    await runGuardedSavedWorkflow(makeEngine([{ onAfterRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    const runIdArg = onAfterRun.mock.calls[0]?.[0] as string;
    expect(typeof runIdArg).toBe('string');
    expect(runIdArg.length).toBeGreaterThan(0);
  });

  it('hands the filing context through, and none when the caller gave none', async () => {
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'r', status: 'completed', costUsd: 0 });
    const approvalFiling = { source: 'workflow', triggerId: 'trg-1', store: {}, createdBy: 'owner', mandateId: null } as never;
    await runGuardedSavedWorkflow(makeEngine([]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL, approvalFiling });
    expect(mockRunSavedWorkflow.mock.calls.at(-1)![4]).toMatchObject({ approvalFiling });
    await runGuardedSavedWorkflow(makeEngine([]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL, origin: { kind: 'library', by: 'owner' } });
    expect((mockRunSavedWorkflow.mock.calls.at(-1)![4] as Record<string, unknown>)['approvalFiling']).toBeUndefined();
  });

  it('A2: surfaces stepErrors from the underlying run through to the caller', async () => {
    mockRunSavedWorkflow.mockResolvedValue({
      ok: true, runId: 'run-e', status: 'failed', costUsd: 0.03, error: 'step "b" failed',
      stepErrors: [{ stepId: 'b', error: 'boom', costUsd: 0.03 }],
    });
    const result = await runGuardedSavedWorkflow(makeEngine([{ onAfterRun: vi.fn() }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result.status).toBe('failed');
    expect(result.stepErrors).toEqual([{ stepId: 'b', error: 'boom', costUsd: 0.03 }]);
    expect(result.error).toBe('step "b" failed');
  });
});

describe('S6 tenant-isolation invariant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'r', status: 'completed', costUsd: 0 });
    _resetTenantInvariantForTests();
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
  });

  function engineForTenant(id: string): Engine {
    return {
      getHooks: () => [],
      getContext: () => ({ id }),
      getUserConfig: () => ({ default_tier: 'balanced' }),
      getRunHistory: () => EMPTY_HISTORY,
      getToolContext: () => ({ tools: [] }),
      getMemory: () => null,
    } as unknown as Engine;
  }

  it('assertSingleTenantContext records the first tenant and throws on a different one', () => {
    expect(() => assertSingleTenantContext('a')).not.toThrow();
    expect(() => assertSingleTenantContext('a')).not.toThrow();
    expect(() => assertSingleTenantContext('b')).toThrow(/Tenant-isolation invariant/);
  });

  it('runs for the first tenant, then REFUSES a second distinct tenant — the second workflow never executes', async () => {
    const first = await runGuardedSavedWorkflow(engineForTenant('tenant-a'), 'wf', undefined, { principal: OWNER_PRINCIPAL });
    expect(first.ok).toBe(true);

    const second = await runGuardedSavedWorkflow(engineForTenant('tenant-b'), 'wf', undefined, { principal: OWNER_PRINCIPAL });
    expect(second.ok).toBe(false);
    expect(second.error).toContain('Tenant-isolation invariant violated');
    // The wrong tenant's workflow MUST NOT have run.
    expect(mockRunSavedWorkflow).toHaveBeenCalledTimes(1);
  });

  it('allows repeated runs for the SAME tenant', async () => {
    expect((await runGuardedSavedWorkflow(engineForTenant('tenant-a'), 'wf', undefined, { principal: OWNER_PRINCIPAL })).ok).toBe(true);
    expect((await runGuardedSavedWorkflow(engineForTenant('tenant-a'), 'wf', undefined, { principal: OWNER_PRINCIPAL })).ok).toBe(true);
    expect(mockRunSavedWorkflow).toHaveBeenCalledTimes(2);
  });
});

describe('runGuardedSavedWorkflow — admission within the balance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckPersistentBudget.mockReturnValue({ allowed: true });
    mockGetSessionCostCeiling.mockReturnValue(5);
    mockRunSavedWorkflow.mockResolvedValue({ ok: true, runId: 'run-b', status: 'completed', costUsd: 0 });
    _resetTenantInvariantForTests();
  });

  /** A hook that admits only within `freeCents`, the way the managed hook does under a hold. */
  function balanceHook(freeCents: number, release: () => void): LynoxHooks {
    return {
      onBeforeRun: (_id, ctx) => {
        if (ctx.maxCostCents === undefined || ctx.maxCostCents > freeCents) {
          throw new RunAdmissionRefusedError('AI budget for this period reached.');
        }
        return { maxCostCents: ctx.maxCostCents, release };
      },
    };
  }

  it('asks admission for the session ceiling, in cents', async () => {
    // Kills: a workflow admitted without a stated worst case (it would take the whole balance).
    const onBeforeRun = vi.fn();
    await runGuardedSavedWorkflow(makeEngine([{ onBeforeRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect((onBeforeRun.mock.calls[0]![1] as { maxCostCents?: number }).maxCostCents).toBe(500);
  });

  it('refuses with the reason and the way out when less than the ceiling is free — the workflow never runs', async () => {
    // Kills: passing the hook's generic text through instead of the workflow's own sentence.
    const release = vi.fn();
    const result = await runGuardedSavedWorkflow(makeEngine([balanceHook(499, release)]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    const refusal = { code: 'hold_exhausted', cap: '$5' };
    expect(result).toEqual({ ok: false, error: `Run blocked: ${workflowHoldRefusal(5)}`, refusal });
    expect(result).toEqual({ ok: false, error: 'Run blocked: This workflow was not started: what is left of your AI budget is less than the $5 a workflow run may spend at most. Start it again after buying a credit pack or in your next billing period, or once a running task has finished.', refusal });
    expect(mockRunSavedWorkflow).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('names in the refusal the same amount the run was admitted on, cents included', async () => {
    // Kills: a sentence that reads the ceiling apart from the admission or not at all (a fixed
    // amount), and a formatter that drops the cents.
    mockGetSessionCostCeiling.mockReturnValueOnce(12.5);
    const onBeforeRun = vi.fn((_id: string, ctx: { maxCostCents?: number }) => {
      expect(ctx.maxCostCents).toBe(1250);
      throw new RunAdmissionRefusedError('AI budget for this period reached.');
    });
    const result = await runGuardedSavedWorkflow(makeEngine([{ onBeforeRun }]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(onBeforeRun).toHaveBeenCalledOnce();
    expect(result).toEqual({ ok: false, error: expect.stringContaining('is less than the $12.50 a workflow run may spend at most.'), refusal: { code: 'hold_exhausted', cap: '$12.50' } });
    expect(mockRunSavedWorkflow).not.toHaveBeenCalled();
  });

  it('holds the admission while the workflow runs and gives it back when it ends', async () => {
    // Kills: a release before the run (a second workflow could be admitted on the same balance).
    const release = vi.fn();
    mockRunSavedWorkflow.mockImplementationOnce(async () => {
      expect(release).not.toHaveBeenCalled();
      return { ok: true, runId: 'run-b', status: 'completed', costUsd: 0 };
    });
    const result = await runGuardedSavedWorkflow(makeEngine([balanceHook(500, release)]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL });
    expect(result.ok).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it('gives the admission back when the workflow throws', async () => {
    // Kills: a release only on the success path.
    const release = vi.fn();
    mockRunSavedWorkflow.mockRejectedValueOnce(new Error('runner boom'));
    await expect(runGuardedSavedWorkflow(makeEngine([balanceHook(500, release)]), 'wf-1', undefined, { principal: OWNER_PRINCIPAL })).rejects.toThrow('runner boom');
    expect(release).toHaveBeenCalledOnce();
  });
});
