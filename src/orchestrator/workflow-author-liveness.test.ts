import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IAgent, LynoxUserConfig, PlannedPipeline, ToolEntry } from '../types/index.js';
import type { WorkflowAuthorship } from '../core/workflow-store.js';
import { OWNER_PRINCIPAL } from '../core/request-principal.js';
import { runAsWorkerRun } from '../core/worker-run-start.js';
import { runAsRunOfPlan, runReadChats } from '../core/plan-run-context.js';

/**
 * A saved workflow a mandate made or last changed runs only while that mandate's grant is live,
 * whoever starts it: a chat's `run_workflow` by id and its retry, and `runSavedWorkflow`, which the
 * library's Run button, the HTTP run route and a schedule all go through. The check is at
 * `runManifest`; each caller only says what it runs (`run-source.ts`).
 *
 * Driven through the real `run_workflow` handler, the real `runSavedWorkflow` and the real runner;
 * only the LLM is scripted. "Ran" means a step agent reached the provider.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {
    status: number;
    error: unknown;
    headers: unknown;
    constructor(status: number, error: unknown, message: string | undefined, headers: unknown) {
      super(message ?? String(error));
      this.status = status;
      this.error = error;
      this.headers = headers;
      this.name = 'APIError';
    }
  }
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();

vi.mock('../core/stream.js', () => ({
  // The agent's name rides along (a step's agent is named after the step), so a test can tell
  // which step a turn belongs to when steps run side by side.
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: (s: unknown) => unknown }, _handler: unknown, name: string) {
    this.process = (s: unknown) => mockProcess(s, name);
  }),
}));

import { formatResult, runWorkflowTool, runSavedWorkflow, _resetPipelineStore, storePipeline } from '../tools/builtin/pipeline.js';
import { runManifest, retryManifest, stopForEndedAuthor } from './runner.js';
import {
  savedWorkflowSource, sourceRefusal, WORKFLOW_ENDED_REFUSAL, WORKFLOW_ENDED_MID_RUN, WORKFLOW_ENDED_MID_RUN_ERROR, WORKFLOW_END_CHECK_FAILED, WORKFLOW_END_CHECK_FAILED_ERROR, WORKFLOW_OF_ANOTHER_REFUSAL, WORKFLOW_UNREADABLE_REFUSAL, NESTED_AT_TOP_REFUSAL,
  WORKFLOW_ERASED_REFUSAL, WORKFLOW_ERASED_UNREAD_REFUSAL, WORKFLOW_ERASED_MID_RUN, WORKFLOW_ERASED_CHECK_FAILED, WORKFLOW_ERASED_MID_RUN_ERROR, WORKFLOW_ERASED_CHECK_FAILED_ERROR,
  type RunSource,
} from './run-source.js';
import { createToolContext } from '../core/tool-context.js';

function endTurnResponse(text: string) {
  return { content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } };
}

const config: LynoxUserConfig = { api_key: 'test-key', durable_memory_enabled: false };

const WF = 'wf-author-probe';
const B = 'mandate:bea@example.test';

const OWNERS: WorkflowAuthorship = { createdBy: null, createdMandateId: null, mandateEditor: null, mandateEditorId: null, mandateEditedAt: null, createdAt: '2026-10-19 12:00:00' };
const BEAS: WorkflowAuthorship = { ...OWNERS, createdBy: B, createdMandateId: 'grant-b' };
const EDITED_BY_BEA: WorkflowAuthorship = { ...OWNERS, mandateEditor: B, mandateEditorId: 'grant-b', mandateEditedAt: '2026-10-19 13:00:00' };

/** What the engine's stores answer in a test: the workflow's authorship row (or a read that throws),
 *  and which grants are live (`null` = no store of mandate ends). */
let authorship: WorkflowAuthorship | undefined | 'throws';
let live: Set<string> | null;
/** Set mid-run by a test: the store of mandate ends throws from then on. */
let liveThrows = false;
/** The chats recorded as having written the workflow. */
let wroteChats: string[] = [];
/** What the run wrote as its run row's end (`pipeline_runs`), in order. */
let runUpdates: Array<Record<string, unknown>> = [];
/** Whether a store connection's erasure recorded the workflow (`RunHistory.workflowIsErased`), or a read that throws. */
let erased: boolean | 'throws' = false;

function planned(): PlannedPipeline {
  return {
    id: WF, name: 'Report', goal: 'Write the report', steps: [{ id: 'write', task: 'Write the report.' }], reasoning: 'probe',
    estimatedCost: 0.01, createdAt: '2026-10-19T12:00:00.000Z', executed: false,
    executionMode: 'orchestrated', template: true, mode: 'autonomous',
  };
}

function engineContext(): ReturnType<typeof createToolContext> {
  const ctx = createToolContext(config);
  ctx.tools = [{
    definition: { name: 'note', description: 'note', input_schema: { type: 'object' as const, properties: {} } },
    handler: async () => 'noted',
  } as unknown as ToolEntry];
  // Everything else the run asks of the store answers nothing.
  ctx.runHistory = new Proxy({
    updatePipelineRun: (_id: string, u: Record<string, unknown>) => { runUpdates.push(u); },
    // The stored row a person with access's run is judged by: saved, so only the chats that wrote
    // it are read, and none is recorded here.
    getWorkflowExact: (id: string) => (id === WF ? planned() : undefined),
    getContentChats: (kind: string, id: string) => (kind === 'workflow' && id === WF ? wroteChats : []),
    getWorkflowAuthorship: (id: string) => {
      if (authorship === 'throws') throw new Error('engine.db is gone');
      return id === WF ? authorship : undefined;
    },
    workflowIsErased: (id: string) => {
      if (erased === 'throws') throw new Error('no such table: erased_workflows');
      return id === WF && erased;
    },
  } as Record<string, unknown>, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : () => undefined) }) as unknown as NonNullable<typeof ctx.runHistory>;
  ctx.mandateEnds = live === null ? null : { isLive: (id: string) => { if (liveThrows) throw new Error('engine.db is gone'); return live!.has(id); } };
  return ctx;
}

function chat(principal?: IAgent['principal']): IAgent {
  const ctx = engineContext();
  // A stored workflow run as a mandate writes its run row first (660b): without a log it would not
  // run. Since 1100 that is the owner's chat too, on a mandate's workflow.
  (ctx as unknown as Record<string, unknown>)['auditLog'] = { record: vi.fn() };
  return {
    toolContext: ctx,
    getAvailableTools: () => ctx.tools,
    hasRunCostCeiling: () => false,
    currentThreadId: 't-1',
    userTimezone: 'UTC',
    principal: principal ?? OWNER_PRINCIPAL,
    noteUntrustedData: vi.fn(),
    noteForeignContent: vi.fn(),
  } as unknown as IAgent;
}

function scriptStep(): void {
  mockProcess.mockImplementationOnce(() => Promise.resolve(endTurnResponse('Report written.')));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockProcess.mockReset();
  _resetPipelineStore();
  storePipeline(WF, planned());
  authorship = OWNERS;
  live = new Set(['grant-b']);
  liveThrows = false;
  wroteChats = [];
  runUpdates = [];
  erased = false;
});

describe("a saved workflow a mandate shaped runs only while that mandate's grant is live", () => {
  it("the owner's chat runs a workflow a live mandate made", async () => {
    authorship = BEAS;
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).not.toMatch(/^Error/);
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });

  it("the owner's chat does not run it once that mandate's grant ended, and no step reaches the provider", async () => {
    authorship = BEAS;
    live = new Set();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).toBe(`Error: Workflow execution failed: ${WORKFLOW_ENDED_REFUSAL}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it("another mandate's chat, live itself, does not run it either", async () => {
    authorship = BEAS;
    live = new Set(['grant-a']);
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat({ kind: 'mandate', email: 'ada@example.test', mandateId: 'grant-a' }));
    // Since 1100 refused before the runner: another mandate's workflow is not this mandate's to run.
    expect(out).toBe(`Error: ${WORKFLOW_OF_ANOTHER_REFUSAL}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it("within the run of a plan, notes the chats that wrote the workflow it runs, so what the run writes after carries them", async () => {
    wroteChats = ['c-wrote'];
    scriptStep();
    const read = await runAsRunOfPlan('p-runs', async () => {
      const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
      expect(out).not.toMatch(/^Error/);
      return runReadChats();
    });
    expect(read).toEqual(['c-wrote']);
  });

  it("the owner's workflow a mandate later changed depends on that mandate", async () => {
    authorship = EDITED_BY_BEA;
    live = new Set();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).toBe(`Error: Workflow execution failed: ${WORKFLOW_ENDED_REFUSAL}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it("the owner's own workflow runs whatever the grants, also with no store of mandate ends", async () => {
    live = null;
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).not.toMatch(/^Error/);
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });

  it("with no store of mandate ends, a mandate's workflow cannot be told live and does not run", async () => {
    authorship = BEAS;
    live = null;
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).toBe(`Error: Workflow execution failed: ${WORKFLOW_ENDED_REFUSAL}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it.each([
    ['has no authorship row', undefined],
    ['cannot be read', 'throws' as const],
  ])('a workflow whose authorship %s does not run', async (_label, a) => {
    authorship = a;
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).toBe(`Error: Workflow execution failed: ${WORKFLOW_UNREADABLE_REFUSAL}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('a retry, after the grant ended, does not re-run the failed step', async () => {
    authorship = BEAS;
    const parent = chat();
    mockProcess.mockImplementationOnce(() => Promise.reject(new Error('provider down')));
    await runWorkflowTool.handler({ workflow_id: WF }, parent);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    live!.delete('grant-b');
    const out = await runWorkflowTool.handler({ workflow_id: WF, retry: true }, parent);
    expect(out).toBe(`Error: Workflow retry failed: ${WORKFLOW_ENDED_REFUSAL}`);
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });

  it('a retry while the grant lives re-runs it (control)', async () => {
    authorship = BEAS;
    const parent = chat();
    mockProcess.mockImplementationOnce(() => Promise.reject(new Error('provider down')));
    await runWorkflowTool.handler({ workflow_id: WF }, parent);
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF, retry: true }, parent);
    expect(out).not.toMatch(/^Error/);
    expect(mockProcess).toHaveBeenCalledTimes(2);
  });

  // The start row says how the owner's run was started. A session of the owner's worker
  // run by its schedule is not a start by hand; the run and the retry write it the same way.
  it.each([[undefined, 'started=hand by=owner'], ['schedule', 'started=schedule by=owner']] as const)(
    'the start rows of a run and its retry under worker start %s say %s', async (start, words) => {
      authorship = BEAS;
      const parent = chat();
      const record = (parent.toolContext as unknown as { auditLog: { record: ReturnType<typeof vi.fn> } }).auditLog.record;
      const go = async (): Promise<void> => {
        mockProcess.mockImplementationOnce(() => Promise.reject(new Error('provider down')));
        await runWorkflowTool.handler({ workflow_id: WF }, parent);
        scriptStep();
        expect(await runWorkflowTool.handler({ workflow_id: WF, retry: true }, parent)).not.toMatch(/^Error/);
      };
      if (start === undefined) await go(); else await runAsWorkerRun(start, go);
      const starts = record.mock.calls.map((c: unknown[]) => c[0] as { action: string; phase: string; target: string })
        .filter((r) => r.action === 'workflow:run' && r.phase === 'attempt');
      expect(starts.map((r) => r.target)).toEqual([`one_shot=no ${words}`, `one_shot=no retry=yes ${words}`]);
    });

  it('steps a chat writes itself run as before: no saved workflow shaped them', async () => {
    authorship = undefined;
    live = new Set();
    scriptStep();
    const out = await runWorkflowTool.handler({ name: 'adhoc', steps: [{ id: 'write', task: 'Write the report.' }] }, chat());
    expect(out).not.toMatch(/^Error/);
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });
});

describe('runSavedWorkflow — the Run button, the HTTP run route and a schedule', () => {
  function runtime() {
    const ctx = engineContext();
    return { tools: ctx.tools, toolContext: ctx, principal: OWNER_PRINCIPAL };
  }

  it("does not run a mandate's workflow once its grant ended", async () => {
    authorship = BEAS;
    live = new Set();
    const ctx = engineContext();
    const result = await runSavedWorkflow(WF, ctx.runHistory, config, undefined, runtime());
    expect(result).toEqual({ ok: false, error: `Workflow execution failed: ${WORKFLOW_ENDED_REFUSAL}` });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('runs it while the grant lives', async () => {
    authorship = BEAS;
    scriptStep();
    const ctx = engineContext();
    const result = await runSavedWorkflow(WF, ctx.runHistory, config, undefined, runtime());
    expect(result).toMatchObject({ ok: true, status: 'completed' });
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });

  it('a caller without the engine context cannot tell a mandate live, so the workflow does not run', async () => {
    authorship = BEAS;
    const ctx = engineContext();
    const result = await runSavedWorkflow(WF, ctx.runHistory, config, undefined, { principal: OWNER_PRINCIPAL });
    expect(result).toEqual({ ok: false, error: `Workflow execution failed: ${WORKFLOW_ENDED_REFUSAL}` });
    expect(mockProcess).not.toHaveBeenCalled();
  });
});

describe('runManifest refuses a source that may not run, before the run exists', () => {
  const manifest = {
    manifest_version: '1.1' as const, name: 'probe', triggered_by: 'test', context: {},
    agents: [{ id: 'a', agent: 'a', runtime: 'mock' as const }], gate_points: [], on_failure: 'stop' as const,
  };
  const endedBea: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: () => false } };

  it('an ended author: no step runs, no hook fires', async () => {
    const onRunStart = vi.fn();
    const mockResponses = new Map([['a', 'ran']]);
    await expect(runManifest(manifest, config, { source: endedBea, mockResponses, hooks: { onRunStart } })).rejects.toThrow(WORKFLOW_ENDED_REFUSAL);
    expect(onRunStart).not.toHaveBeenCalled();
  });

  it('the same through retryManifest', async () => {
    const prev = { runId: 'r', manifestName: 'probe', status: 'failed' as const, outputs: new Map(), startedAt: new Date().toISOString() };
    await expect(retryManifest(manifest, prev as never, config, { source: endedBea, mockResponses: new Map([['a', 'ran']]) })).rejects.toThrow(WORKFLOW_ENDED_REFUSAL);
  });

  it('a nested source is refused at the top level and accepted below it', async () => {
    await expect(runManifest(manifest, config, { source: { kind: 'nested' }, mockResponses: new Map([['a', 'ran']]) })).rejects.toThrow(NESTED_AT_TOP_REFUSAL);
    expect(sourceRefusal({ kind: 'nested' }, 1)).toBeUndefined();
  });

  it('a caller that names no source is refused', async () => {
    await expect(runManifest(manifest, config, { mockResponses: new Map([['a', 'ran']]) } as never)).rejects.toThrow(/must say what it runs/);
    await expect(runManifest(manifest, config, undefined as never)).rejects.toThrow(/must say what it runs/);
  });

  it('a store of mandate ends that throws rejects the run instead of throwing out of runManifest', async () => {
    const broken: RunSource = { ...endedBea, ends: { isLive: () => { throw new Error('engine.db is closed'); } } };
    let call: Promise<unknown> | undefined;
    expect(() => { call = runManifest(manifest, config, { source: broken, mockResponses: new Map([['a', 'ran']]) }); }).not.toThrow();
    await expect(call).rejects.toThrow('engine.db is closed');
  });

  it("a live author's run goes ahead (control)", async () => {
    const state = await runManifest(manifest, config, { source: { ...endedBea, ends: { isLive: () => true } }, mockResponses: new Map([['a', 'ran']]) });
    expect(state.status).toBe('completed');
  });
});

describe('savedWorkflowSource — whom a saved workflow depends on', () => {
  const ends = { isLive: () => true };
  it.each([
    ["the owner's workflow: nobody", OWNERS, []],
    ['a mandate made it: that mandate, with its grant', BEAS, [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }]],
    ['a mandate changed it last: that mandate, with its grant', EDITED_BY_BEA, [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }]],
    ['a mark without a grant id: the mandate without one', { ...BEAS, createdMandateId: null }, [{ kind: 'mandate', email: 'bea@example.test' }]],
  ])('%s', (_label, a, authors) => {
    expect(savedWorkflowSource(WF, () => a, ends, null)).toEqual({ kind: 'saved', erased: null, workflowId: WF, authors, ends });
  });

  it('reads the authorship of exactly this id', () => {
    const read = vi.fn(() => OWNERS);
    savedWorkflowSource(WF, read, ends, null);
    expect(read).toHaveBeenCalledWith(WF);
  });

  it.each([
    ['no row', () => undefined],
    ['a read that throws', () => { throw new Error('gone'); }],
    ['no store to read', undefined],
  ])('unreadable for %s', (_label, read) => {
    expect(savedWorkflowSource(WF, read, ends, null)).toMatchObject({ authors: 'unreadable' });
  });

  it('a missing store of mandate ends is carried as none', () => {
    expect(savedWorkflowSource(WF, () => OWNERS, undefined, null)).toMatchObject({ ends: null });
  });

  it('a mandate without a grant id counts as ended, even with every grant live', () => {
    const src = savedWorkflowSource(WF, () => ({ ...BEAS, createdMandateId: null }), { isLive: () => true }, null);
    expect(sourceRefusal(src, 0)).toBe(WORKFLOW_ENDED_REFUSAL);
  });
});

// 1100: the check at the start is not the only one. A mandate whose access ends while the run is
// under way ends the run before its next step, whoever started it.
describe('an access that ends mid-run ends the run before its next step (1100)', () => {
  function twoSteps(): void {
    storePipeline(WF, { ...planned(), steps: [{ id: 'write', task: 'Write the report.' }, { id: 'send', task: 'Send the report.', input_from: ['write'] }] });
  }
  /** Step one's turn; `end` ends B's grant while it runs. */
  function scriptFirst(end: boolean): void {
    mockProcess.mockImplementationOnce(() => {
      if (end) live!.delete('grant-b');
      return Promise.resolve(endTurnResponse('Report written.'));
    });
  }

  it("the owner's chat: B's grant ends during step one, step two never reaches the provider", async () => {
    authorship = BEAS;
    twoSteps();
    scriptFirst(true);
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(out).toContain(WORKFLOW_ENDED_MID_RUN);
  });

  it('control: the grant stays live, both steps run', async () => {
    authorship = BEAS;
    twoSteps();
    scriptFirst(false);
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(mockProcess).toHaveBeenCalledTimes(2);
    expect(out).not.toContain(WORKFLOW_ENDED_MID_RUN);
  });

  it("the library's run (runSavedWorkflow): the same end", async () => {
    authorship = EDITED_BY_BEA;
    twoSteps();
    scriptFirst(true);
    scriptStep();
    const ctx = engineContext();
    // As the library's Run hands it: the mandate the workflow runs as (1055).
    const result = await runSavedWorkflow(WF, ctx.runHistory, config, undefined, { tools: ctx.tools, toolContext: ctx, principal: { kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' } });
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, status: 'failed', error: WORKFLOW_ENDED_MID_RUN_ERROR });
  });

  it("the run row's stored error says why the run stopped and holds no sentence to the model (1184)", async () => {
    authorship = EDITED_BY_BEA;
    twoSteps();
    scriptFirst(true);
    scriptStep();
    const ctx = engineContext();
    await runSavedWorkflow(WF, ctx.runHistory, config, undefined, { tools: ctx.tools, toolContext: ctx, principal: { kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' } });
    const stored = runUpdates.map((u) => u['error']).filter((e) => e !== undefined);
    expect(stored).toEqual([WORKFLOW_ENDED_MID_RUN_ERROR]);
    expect(String(stored[0])).not.toMatch(/tell the user|do not start it again/i);
  });

  it('the wording, as reviewed: the stored error speaks to the person (U-145), the model text is unchanged (U-122)', () => {
    expect(WORKFLOW_ENDED_MID_RUN_ERROR).toBe('The access of someone who set up or changed this workflow ended while it ran, so it stopped before its next step. '
      + 'Starting it again will not work. To finish the remaining steps, ask lynox in a chat to do them or to write a new workflow for them.');
    expect(WORKFLOW_ENDED_MID_RUN).toBe('The access of someone who set up or changed this workflow ended while it ran, so it stopped before its next step. '
      + 'The steps listed in this result ran; the others did not. Starting this workflow again is refused for the same reason, so do not start it again. '
      + 'If the remaining steps are still needed, tell the user they can describe them in chat and ask lynox to do them or to write a new workflow for them.');
    expect(WORKFLOW_END_CHECK_FAILED_ERROR).toBe('Could not check whether the access of everyone who set up or changed this workflow is still active, so it stopped before its next step. '
      + "No one's access is known to have ended. You can start it again, but the steps that already ran will run again, so first check that this does no harm.");
    expect(WORKFLOW_END_CHECK_FAILED).toBe('Could not check whether the access of everyone who set up or changed this workflow is still active, so it stopped before its next step. '
      + "No one's access is known to have ended. The steps listed in this result ran; the others did not. Do not say that anyone's access ended or name another cause. "
      + 'Tell the user they can start it again, and that the steps that already ran would then run again. Do not start it yourself unless they ask.');
  });

  it("the owner's chat still reads what to tell the user, as the result's endedBecause (1184)", async () => {
    authorship = BEAS;
    twoSteps();
    scriptFirst(true);
    scriptStep();
    const out = JSON.parse(await runWorkflowTool.handler({ workflow_id: WF }, chat()) as string) as Record<string, unknown>;
    expect(out['endedBecause']).toBe(WORKFLOW_ENDED_MID_RUN);
  });

  it('a store of ends that throws mid-run ends the run before its next step too', async () => {
    authorship = BEAS;
    twoSteps();
    mockProcess.mockImplementationOnce(() => { liveThrows = true; return Promise.resolve(endTurnResponse('Report written.')); });
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(mockProcess).toHaveBeenCalledTimes(1);
    // Stopped, but with its own cause: no end was found, so none is said (1184).
    expect((JSON.parse(out as string) as Record<string, unknown>)['endedBecause']).toBe(WORKFLOW_END_CHECK_FAILED);
    expect(out).not.toContain('ended while it ran');
  });

  it("control: the owner's own workflow does not depend on B and runs both steps when B's grant ends", async () => {
    authorship = OWNERS;
    twoSteps();
    scriptFirst(true);
    scriptStep();
    await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(mockProcess).toHaveBeenCalledTimes(2);
  });
});

// 1100: the check before a step keeps an end the run already has, as the owner's stop does.
describe('stopForEndedAuthor keeps a cause the run already ended on', () => {
  const ended: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: () => false } };
  const state = (status: 'running' | 'failed', error?: string) => ({ runId: 'r', status, outputs: new Map(), startedAt: new Date().toISOString(), ...(error ? { error } : {}) }) as unknown as Parameters<typeof stopForEndedAuthor>[1];

  it('a run that already failed on a step halts, and keeps that step\'s error', () => {
    const s = state('failed', 'step two: the API answered 500');
    expect(stopForEndedAuthor({ source: ended } as Parameters<typeof stopForEndedAuthor>[0], s)).toBe(true);
    expect(s.error).toBe('step two: the API answered 500');
  });

  it('CONTROL: a running run halts with the mid-run end as its error', () => {
    const s = state('running');
    expect(stopForEndedAuthor({ source: ended } as Parameters<typeof stopForEndedAuthor>[0], s)).toBe(true);
    expect([s.status, s.error]).toEqual(['failed', WORKFLOW_ENDED_MID_RUN_ERROR]);
  });

  it('a check that throws halts the running run with an error that does not say an access ended (1184)', () => {
    const s = state('running');
    const broken: RunSource = { ...ended, ends: { isLive: () => { throw new Error('engine.db is gone'); } } } as RunSource;
    expect(stopForEndedAuthor({ source: broken } as Parameters<typeof stopForEndedAuthor>[0], s)).toBe(true);
    expect([s.status, s.error]).toEqual(['failed', WORKFLOW_END_CHECK_FAILED_ERROR]);
  });
});

// 1184 (1): a `runtime: 'pipeline'` step's sub-run reads the access of the saved workflow that
// holds it before each of ITS steps, not only the outer run before each outer step.
describe('a sub-run stops before its next step when a maker\'s access ends during it (1184)', () => {
  const nestedManifest = {
    manifest_version: '1.1' as const, name: 'probe', triggered_by: 'test', context: {},
    agents: [{
      id: 'outer', agent: 'outer', runtime: 'pipeline' as const,
      pipeline: [{ id: 'inner-write', task: 'Write the report.' }, { id: 'inner-send', task: 'Send the report.', input_from: ['inner-write'] }],
    }],
    gate_points: [], on_failure: 'stop' as const,
  };
  function beaSource(liveSet: Set<string>): RunSource {
    return { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: (id) => liveSet.has(id) } };
  }

  it("B's grant ends during the sub-run's first step: its second never reaches the provider, and the run says why", async () => {
    const liveSet = new Set(['grant-b']);
    mockProcess.mockImplementationOnce(() => { liveSet.delete('grant-b'); return Promise.resolve(endTurnResponse('Report written.')); });
    mockProcess.mockImplementation(() => Promise.resolve(endTurnResponse('Report sent.')));
    const state = await runManifest(nestedManifest, config, { source: beaSource(liveSet) });
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect([state.status, state.error]).toEqual(['failed', WORKFLOW_ENDED_MID_RUN_ERROR]);
    // The result lists the step that ended, without the stored text written for the person: the
    // model reads why in `endedBecause` alone.
    const json = formatResult(state, 'probe');
    const out = JSON.parse(json) as { steps: Array<{ stepId: string; error?: string }>; endedBecause?: string };
    expect(out.steps.map(s => s.stepId)).toEqual(['outer']);
    expect(out.steps[0]!.error).toBeUndefined();
    expect(out.endedBecause).toBe(WORKFLOW_ENDED_MID_RUN);
    // The runner marks the record, so the entry reads the sentence for the model whatever the run's cause.
    expect(state.failedSteps?.map(r => r.endedForMakers)).toEqual([WORKFLOW_ENDED_MID_RUN_ERROR]);
    expect(json).not.toContain(WORKFLOW_ENDED_MID_RUN_ERROR);
  });

  it('control: the grant stays live, both sub-steps run', async () => {
    const liveSet = new Set(['grant-b']);
    mockProcess.mockImplementation(() => Promise.resolve(endTurnResponse('done')));
    const state = await runManifest(nestedManifest, config, { source: beaSource(liveSet) });
    expect(mockProcess).toHaveBeenCalledTimes(2);
    expect(state.status).toBe('completed');
  });

  it("the outer run ends with the sub-run's cause word for word, though a second read would succeed", async () => {
    // The read before the sub-run's second step throws once; a second read by the outer run
    // would succeed and could not tell what the sub-run stopped on.
    let throwOnce = false;
    const source: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }],
      ends: { isLive: () => { if (throwOnce) { throwOnce = false; throw new Error('engine.db busy'); } return true; } } };
    mockProcess.mockImplementationOnce(() => { throwOnce = true; return Promise.resolve(endTurnResponse('Report written.')); });
    mockProcess.mockImplementation(() => Promise.resolve(endTurnResponse('Report sent.')));
    const state = await runManifest({ ...nestedManifest, on_failure: 'continue' as const }, config, { source });
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect([state.status, state.error]).toEqual(['failed', WORKFLOW_END_CHECK_FAILED_ERROR]);
    const json = formatResult(state, 'probe');
    expect((JSON.parse(json) as { steps: Array<{ error?: string }> }).steps[0]!.error).toBeUndefined();
    expect(json).not.toContain(WORKFLOW_END_CHECK_FAILED_ERROR);
  });
});

// 1184, review r2: steps of one phase run side by side. A sibling that fails after a sub-run
// stopped the run for its makers' access does not replace that cause.
describe("a sibling's later failure keeps the access stop (1184)", () => {
  it.each(['stop', 'continue'] as const)('sub-run stops for the end, then a sibling in the same phase fails under %s: the run keeps the end', async (onFailure) => {
    const liveSet = new Set(['grant-b']);
    const source: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: (id) => liveSet.has(id) } };
    let siblingFailedAt = 0;
    let stopSeenAt = 0;
    // The sibling's turn is under way before the grant ends (so its own check before the step
    // passed), and fails only after the sub-run has stopped the run.
    let siblingStarted!: () => void;
    const started = new Promise<void>((r) => { siblingStarted = r; });
    mockProcess.mockImplementation(async (_s: unknown, name: string) => {
      if (name === 'inner-write') { await started; liveSet.delete('grant-b'); return endTurnResponse('Report written.'); }
      if (name === 'sibling') {
        siblingStarted();
        return new Promise((_r, reject) => setTimeout(() => { siblingFailedAt = Date.now(); reject(new Error('the API answered 500')); }, 300));
      }
      return endTurnResponse('done');
    });
    const manifest = {
      manifest_version: '1.1' as const, name: 'probe', triggered_by: 'test', context: {}, execution: 'parallel' as const,
      agents: [
        { id: 'outer', agent: 'outer', runtime: 'pipeline' as const,
          pipeline: [{ id: 'inner-write', task: 'Write the report.' }, { id: 'inner-send', task: 'Send the report.', input_from: ['inner-write'] }] },
        { id: 'sibling', agent: 'sibling', runtime: 'inline' as const, task: 'Post the summary.' },
      ],
      gate_points: [], on_failure: onFailure,
    };
    const state = await runManifest(manifest, config, { source, parentTools: [], hooks: { onError: (id: string) => { if (id === 'outer') stopSeenAt = Date.now(); } } });
    // The order the test is about: the sub-run's stop was recorded before the sibling failed.
    expect(stopSeenAt).toBeGreaterThan(0);
    expect(siblingFailedAt).toBeGreaterThan(stopSeenAt);
    expect([state.status, state.error]).toEqual(['failed', WORKFLOW_ENDED_MID_RUN_ERROR]);
    // Under continue the sibling's own failure is still recorded as its output (review r3).
    if (onFailure === 'continue') expect(state.outputs.get('sibling')?.error).toBe('the API answered 500');
  });
});

// A capped phase's pool hands out every step it holds. Once a sub-run ended the run
// for its makers' access, a sibling the pool hands out later does not start, even when a second
// read of the access would let it. Any other failure leaves the phase's steps to finish, except under
// `on_failure: 'stop'`, where the pool starts none it still holds once a step failed; a gate that
// was rejected or expired holds them under any `on_failure`.
describe("a capped phase starts no sibling after the run ended for its makers' access", () => {
  const cappedManifest = (onFailure: 'stop' | 'continue') => ({
    manifest_version: '1.1' as const, name: 'probe', triggered_by: 'test', context: {}, execution: 'parallel' as const,
    agents: [
      { id: 'outer', agent: 'outer', runtime: 'pipeline' as const,
        pipeline: [{ id: 'inner-write', task: 'Write the report.' }, { id: 'inner-send', task: 'Send the report.', input_from: ['inner-write'] }] },
      { id: 'sibling', agent: 'sibling', runtime: 'inline' as const, task: 'Post the summary.' },
    ],
    gate_points: [], on_failure: onFailure,
  });
  const called = (): string[] => mockProcess.mock.calls.map((c: unknown[]) => c[1] as string);

  it('the check before the sub-run\'s second step throws once: the sibling the pool hands out next never reaches the provider', async () => {
    let throwOnce = false;
    const source: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }],
      ends: { isLive: () => { if (throwOnce) { throwOnce = false; throw new Error('engine.db busy'); } return true; } } };
    mockProcess.mockImplementation((_s: unknown, name: string) => {
      if (name === 'inner-write') throwOnce = true;
      return Promise.resolve(endTurnResponse('done'));
    });
    const state = await runManifest(cappedManifest('continue'), config, { source, parentTools: [], limits: { maxParallelSteps: 1 } });
    expect(called()).toEqual(['inner-write']);
    expect([state.status, state.error]).toEqual(['failed', WORKFLOW_END_CHECK_FAILED_ERROR]);
  });

  it("control: a step that fails on its own under continue leaves the pool's next sibling to run", async () => {
    const source: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: () => true } };
    mockProcess.mockImplementation((_s: unknown, name: string) => name === 'inner-write'
      ? Promise.reject(new Error('the API answered 500'))
      : Promise.resolve(endTurnResponse('done')));
    const state = await runManifest(cappedManifest('continue'), config, { source, parentTools: [], limits: { maxParallelSteps: 1 } });
    expect(called()).toEqual(['inner-write', 'sibling']);
    expect(state.status).toBe('completed');
  });

  it("a step that fails on its own under stop: the pool starts no sibling it still holds, and the cause stays the sub-run's own failure", async () => {
    const source: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: () => true } };
    mockProcess.mockImplementation((_s: unknown, name: string) => name === 'inner-write'
      ? Promise.reject(new Error('the API answered 500'))
      : Promise.resolve(endTurnResponse('done')));
    const state = await runManifest(cappedManifest('stop'), config, { source, parentTools: [], limits: { maxParallelSteps: 1 } });
    expect(called()).toEqual(['inner-write']);
    expect(state.status).toBe('failed');
    expect(state.error).toContain('Nested pipeline "outer"');
  });
});

// 1184, review r1 L1: the check before a step is not repeated when a step fails. A step that fails
// on its own, under `on_failure: 'continue'`, leaves the run to finish as it did before.
describe("a step's own failure keeps its outcome (1184)", () => {
  it('the last step fails under continue while the read of the access would throw: the run completes', async () => {
    let reads = 0;
    const source: RunSource = { kind: 'saved', erased: null, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }],
      // Live for the start and the check before the step; any read after it throws.
      ends: { isLive: () => { reads++; if (reads > 2) throw new Error('engine.db busy'); return true; } } };
    mockProcess.mockImplementation(() => Promise.reject(new Error('the API answered 500')));
    const manifest = {
      manifest_version: '1.1' as const, name: 'probe', triggered_by: 'test', context: {},
      agents: [{ id: 'send', agent: 'send', runtime: 'inline' as const, task: 'Send the report.' }], gate_points: [], on_failure: 'continue' as const,
    };
    const state = await runManifest(manifest, config, { source, parentTools: [] });
    expect(mockProcess, 'the step reached the provider and failed there').toHaveBeenCalled();
    expect(state.status).toBe('completed');
    expect(state.error).toBeUndefined();
  });
});

// A saved workflow a store connection's erasure deletes (`erased_workflows`) runs from nowhere
// while its row is still there: not from a chat's run_workflow or its retry, not from the library's
// Run, the HTTP route or a plan's run (runSavedWorkflow), and a run going when the erasure records
// it stops before its next step, a sub-run's step too.
describe('a workflow a store erasure deletes does not run', () => {
  function twoSteps(): void {
    storePipeline(WF, { ...planned(), steps: [{ id: 'write', task: 'Write the report.' }, { id: 'send', task: 'Send the report.', input_from: ['write'] }] });
  }
  function runtime() {
    const ctx = engineContext();
    return { tools: ctx.tools, toolContext: ctx, principal: OWNER_PRINCIPAL };
  }

  it.each([
    ['recorded', true, WORKFLOW_ERASED_REFUSAL],
    ['not readable', 'throws', WORKFLOW_ERASED_UNREAD_REFUSAL],
  ] as const)('a chat\'s run_workflow: refused while the record is %s, and no step reaches the provider', async (_what, state, refusal) => {
    erased = state;
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).toBe(`Error: ${refusal}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('a chat\'s run_workflow inside the run of another plan: refused the same way', async () => {
    erased = true;
    const out = await runAsRunOfPlan('p-other', () => runWorkflowTool.handler({ workflow_id: WF }, chat()));
    expect(out).toBe(`Error: ${WORKFLOW_ERASED_REFUSAL}`);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('a retry after the erasure recorded it does not re-run the failed step', async () => {
    const parent = chat();
    mockProcess.mockImplementationOnce(() => Promise.reject(new Error('provider down')));
    await runWorkflowTool.handler({ workflow_id: WF }, parent);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    erased = true;
    const out = await runWorkflowTool.handler({ workflow_id: WF, retry: true }, parent);
    expect(out).toBe(`Error: ${WORKFLOW_ERASED_REFUSAL}`);
    expect(mockProcess).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['recorded', true, WORKFLOW_ERASED_REFUSAL],
    ['not readable', 'throws', WORKFLOW_ERASED_UNREAD_REFUSAL],
  ] as const)('runSavedWorkflow (the library, the HTTP route, a plan\'s run): refused while the record is %s', async (_what, state, refusal) => {
    erased = state;
    const ctx = engineContext();
    const result = await runSavedWorkflow(WF, ctx.runHistory, config, undefined, runtime());
    expect(result).toEqual({ ok: false, error: refusal });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('refused before its parameters bind, whose refusal would name them: run_workflow and runSavedWorkflow', async () => {
    storePipeline(WF, { ...planned(), parameters: [{ name: 'supplier-secret', description: 'x', type: 'string', source: 'user_input' }] });
    // Control: without the record, the binding refuses and names the parameter.
    const bound = await runWorkflowTool.handler({ workflow_id: WF, params: {} }, chat());
    expect(bound).toContain('supplier-secret');
    erased = true;
    expect(await runWorkflowTool.handler({ workflow_id: WF, params: {} }, chat())).toBe(`Error: ${WORKFLOW_ERASED_REFUSAL}`);
    const ctx = engineContext();
    expect(await runSavedWorkflow(WF, ctx.runHistory, config, {}, runtime())).toEqual({ ok: false, error: WORKFLOW_ERASED_REFUSAL });
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it.each([
    ['recorded', true, WORKFLOW_ERASED_MID_RUN_ERROR, WORKFLOW_ERASED_MID_RUN, WORKFLOW_ERASED_CHECK_FAILED],
    ['not readable', 'throws', WORKFLOW_ERASED_CHECK_FAILED_ERROR, WORKFLOW_ERASED_CHECK_FAILED, WORKFLOW_ERASED_MID_RUN],
  ] as const)('a run going when the record becomes %s stops before its next step: the chat is told its cause and not to start it again, and gets none of its words', async (_what, state, error, told, notTold) => {
    twoSteps();
    mockProcess.mockImplementationOnce(() => { erased = state; return Promise.resolve(endTurnResponse('Report written.')); });
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(out).toContain(told);
    expect(out).not.toContain(notTold);
    expect(out).not.toContain('Report written.');
    // Nor the workflow's name.
    expect(out).not.toContain('"Report"');
    expect(runUpdates.some((u) => u['error'] === error)).toBe(true);
  });

  it('a step that failed before the stop: its error text is withheld as well', async () => {
    // A run that goes on past a failed step: the next step's check finds the record.
    storePipeline(WF, { ...planned(), steps: [{ id: 'side', task: 'Look up the supplier.' }, { id: 'send', task: 'Send the report.', input_from: ['side'] }] });
    mockProcess.mockImplementationOnce(() => { erased = true; return Promise.reject(new Error('supplier Kunde-Geheim not found')); });
    const out = await runWorkflowTool.handler({ workflow_id: WF, on_failure: 'continue' }, chat());
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(out).toContain(WORKFLOW_ERASED_MID_RUN);
    expect(out).not.toContain('Kunde-Geheim');
  });

  it('the same for runSavedWorkflow, whatever its makers\' access says', async () => {
    authorship = BEAS;
    twoSteps();
    mockProcess.mockImplementationOnce(() => { erased = true; live!.delete('grant-b'); return Promise.resolve(endTurnResponse('Report written.')); });
    scriptStep();
    const ctx = engineContext();
    const result = await runSavedWorkflow(WF, ctx.runHistory, config, undefined, { tools: ctx.tools, toolContext: ctx, principal: { kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' } });
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, status: 'failed', error: WORKFLOW_ERASED_MID_RUN_ERROR });
  });

  it('a sub-run stops before its next step, and the run that holds it ends with that cause', async () => {
    let recorded = false;
    const source: RunSource = { kind: 'saved', erased: () => recorded, workflowId: WF, authors: [], ends: null };
    const nestedManifest = {
      manifest_version: '1.1' as const, name: 'probe', triggered_by: 'test', context: {},
      agents: [{
        id: 'outer', agent: 'outer', runtime: 'pipeline' as const,
        pipeline: [{ id: 'inner-write', task: 'Write the report.' }, { id: 'inner-send', task: 'Send the report.', input_from: ['inner-write'] }],
      }],
      gate_points: [], on_failure: 'stop' as const,
    };
    mockProcess.mockImplementationOnce(() => { recorded = true; return Promise.resolve(endTurnResponse('Report written.')); });
    mockProcess.mockImplementation(() => Promise.resolve(endTurnResponse('Report sent.')));
    const state = await runManifest(nestedManifest, config, { source });
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect([state.status, state.error]).toEqual(['failed', WORKFLOW_ERASED_MID_RUN_ERROR]);
  });

  it('control: a workflow no erasure recorded runs both steps', async () => {
    twoSteps();
    scriptStep();
    scriptStep();
    const out = await runWorkflowTool.handler({ workflow_id: WF }, chat());
    expect(out).not.toMatch(/^Error/);
    expect(mockProcess).toHaveBeenCalledTimes(2);
    expect(out).not.toContain(WORKFLOW_ERASED_MID_RUN);
    expect(out).toContain('Report written.');
  });

  it('sourceRefusal: the erasure is told before an ended access, and a source without a reader is not refused for it', () => {
    const ended: RunSource = { kind: 'saved', erased: () => true, workflowId: WF, authors: [{ kind: 'mandate', email: 'bea@example.test', mandateId: 'grant-b' }], ends: { isLive: () => false } };
    expect(sourceRefusal(ended, 0)).toBe(WORKFLOW_ERASED_REFUSAL);
    expect(sourceRefusal({ kind: 'saved', erased: null, workflowId: WF, authors: [], ends: null }, 0)).toBeUndefined();
  });
});
