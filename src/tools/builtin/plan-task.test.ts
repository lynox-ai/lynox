import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock planDAG for auto-planning tests
const mockPlanDAG = vi.fn();
vi.mock('../../core/dag-planner.js', () => ({
  planDAG: (...args: unknown[]) => mockPlanDAG(...args),
  estimatePipelineCost: vi.fn().mockReturnValue({ steps: [], totalCostUsd: 0.02 }),
}));

import { planTaskTool, phasesToPipelineSteps } from './plan-task.js';
import { _resetPipelineStore, getPipeline } from './pipeline.js';
import { createToolContext } from '../../core/tool-context.js';
import { RunHistory } from '../../core/run-history.js';
import { EngineDb } from '../../core/engine-db.js';
import { WorkflowStore } from '../../core/workflow-store.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { IAgent, LynoxUserConfig, PromptText } from '../../types/index.js';
import { flattenPrompt, promptSegments } from '../../core/prompt-value.js';
import { InputRequiredError } from '../../core/input-required.js';
import { testAuditLog } from '../../../tests/helpers/audit-log.js';
import { runInCallSlot, type CallSlot } from '../../core/call-connection.js';

const mockConfig: LynoxUserConfig = { api_key: 'test-key' };

function makeAgent(overrides: Partial<IAgent> = {}, userConfig: LynoxUserConfig = {}): IAgent {
  const toolContext = createToolContext(userConfig);
  // A mandate's writes leave rows in the actor trail and are refused without one.
  toolContext.auditLog = testAuditLog().log;
  return {
    name: 'test',
    model: 'test-model',
    memory: null,
    tools: [],
    onStream: null,
    toolContext,
    principal: OWNER_PRINCIPAL,
    ...overrides,
  } as unknown as IAgent;
}

beforeEach(() => {
  _resetPipelineStore();
  vi.clearAllMocks();
});

describe('planTaskTool', () => {
  // --- Core approval flow ---

  it('should auto-approve in non-interactive context', async () => {
    const agent = makeAgent({ promptUser: undefined });
    const result = await planTaskTool.handler(
      { summary: 'Test plan', steps: ['Step 1'] },
      agent,
    );
    expect(JSON.parse(result)).toEqual({ approved: true });
  });

  it('a prompt path that reaches nobody does NOT auto-approve: the plan is not approved, the run ends', async () => {
    // What an HTTP engine without its prompt store wires (http-api.ts): unlike the unwired
    // case above, nobody approved this plan, so it must not come back approved.
    const promptUser = vi.fn().mockRejectedValue(new InputRequiredError('Proceed with the plan?'));
    const agent = makeAgent({ promptUser });
    await expect(planTaskTool.handler(
      { summary: 'Test plan', phases: [{ name: 'Step A', steps: ['do'] }] },
      agent,
    )).rejects.toBeInstanceOf(InputRequiredError);
    expect(promptUser).toHaveBeenCalledTimes(1);
  });

  it('should return approved on Proceed', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      { summary: 'Test plan', steps: ['Step 1'] },
      agent,
    );
    const parsed = JSON.parse(result) as { approved: boolean };
    expect(parsed.approved).toBe(true);
    expect(promptUser).toHaveBeenCalledOnce();
  });

  it('approves on the proceed key only: a word typed in its place is the change asked for', async () => {
    for (const answer of ['y', 'yes', 'Y', 'YES', 'ja', 'Proceed', 'Ausführen', 'Run', ' proceed', 'PROCEED']) {
      const promptUser = vi.fn().mockResolvedValue(answer);
      const agent = makeAgent({ promptUser });
      const result = await planTaskTool.handler(
        { summary: 'Test', steps: ['Step'] },
        agent,
      );
      expect(JSON.parse(result), answer).toEqual({ approved: false, feedback: `The plan was not approved. Instead of answering with a button, the user wrote: ${answer}` });
    }
  });

  it('offers the plan keys, marked as the engine\'s own confirmation', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    await planTaskTool.handler({ summary: 'Test', steps: ['Step'] }, makeAgent({ promptUser }));
    expect(promptUser.mock.calls[0]![1]).toEqual(['proceed', 'adjust', 'cancel']);
    expect(promptUser.mock.calls[0]![2]).toMatchObject({ consent: 'plan' });
  });

  it('a cancel and a dismissal are not taken for feedback', async () => {
    const cancelled = JSON.parse(await planTaskTool.handler({ summary: 'Test', steps: ['Step'] }, makeAgent({ promptUser: vi.fn().mockResolvedValue('cancel') }))) as { feedback: string };
    expect(cancelled.feedback).toBe('User canceled the plan.');
    for (const unanswered of ['', '__dismissed__']) {
      const r = JSON.parse(await planTaskTool.handler({ summary: 'Test', steps: ['Step'] }, makeAgent({ promptUser: vi.fn().mockResolvedValue(unanswered) }))) as { approved: boolean; feedback: string };
      expect(r.approved).toBe(false);
      expect(r.feedback, JSON.stringify(unanswered)).toMatch(/The plan got no answer/);
    }
  });

  it('a plan question that got no answer approves nothing and says so, not the bare marker', async () => {
    const agent = makeAgent({ promptUser: vi.fn().mockResolvedValue('__dismissed__') });
    const result = await planTaskTool.handler({ summary: 'Test', steps: ['Step'] }, agent);
    const parsed = JSON.parse(result) as { approved: boolean; feedback: string };
    expect(parsed.approved).toBe(false);
    expect(result).not.toContain('__dismissed__');
    expect(parsed.feedback).toMatch(/The plan got no answer/);
    expect(parsed.feedback).toMatch(/do not carry out the plan or any part of it/);
    expect(parsed.feedback).toMatch(/it expired, or it could not be asked/);
    expect(parsed.feedback).toMatch(/Ask briefly what they want, or wait for their next message\./);
  });

  it('should return rejected on Cancel', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      { summary: 'Test', steps: ['Step'] },
      agent,
    );
    const parsed = JSON.parse(result) as { approved: boolean; feedback: string };
    expect(parsed.approved).toBe(false);
    expect(parsed.feedback).toContain('canceled');
  });

  it('should return feedback on Adjust', async () => {
    const promptUser = vi.fn().mockResolvedValue('adjust');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      { summary: 'Test', steps: ['Step'] },
      agent,
    );
    const parsed = JSON.parse(result) as { approved: boolean; feedback: string };
    expect(parsed.approved).toBe(false);
    expect(parsed.feedback).toContain('adjustments');
  });

  it('should return free-text as feedback', async () => {
    const promptUser = vi.fn().mockResolvedValue('Use PostgreSQL instead');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      { summary: 'Test', steps: ['Step'] },
      agent,
    );
    const parsed = JSON.parse(result) as { approved: boolean; feedback: string };
    expect(parsed.approved).toBe(false);
    expect(parsed.feedback).toBe('The plan was not approved. Instead of answering with a button, the user wrote: Use PostgreSQL instead');
  });

  // --- Business-friendly presentation ---

  it('should present phases as numbered steps', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });
    await planTaskTool.handler(
      {
        summary: 'Automate monthly sales report',
        phases: [
          { name: 'Pull sales data from CRM', steps: ['Export CSV'] },
          { name: 'Clean up date formats', steps: ['Parse dates'] },
          { name: 'Generate report', steps: ['Build charts'] },
        ],
      },
      agent,
    );

    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    expect(question).toContain('1. Pull sales data from CRM');
    expect(question).toContain('2. Clean up date formats');
    expect(question).toContain('3. Generate report');
    // No developer jargon
    expect(question).not.toContain('Phase');
    expect(question).not.toContain('[opus]');
    expect(question).not.toContain('[sonnet]');
    expect(question).not.toContain('Verify:');
  });

  it('should mark user steps with [your input needed]', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });
    await planTaskTool.handler(
      {
        summary: 'Data import',
        phases: [
          { name: 'Prepare schema', steps: ['Create tables'] },
          { name: 'Upload your CSV file', steps: ['Upload file'], assignee: 'user' },
          { name: 'Import and validate', steps: ['Parse data'] },
        ],
      },
      agent,
    );

    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    expect(question).toContain('1. Prepare schema');
    expect(question).toContain('2. Upload your CSV file [your input needed]');
    expect(question).toContain('3. Import and validate');
  });

  it('should show context findings', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser });
    await planTaskTool.handler(
      {
        summary: 'Optimize ad spend',
        context: {
          summary: 'Checked your Google Ads account',
          findings: ['3 campaigns active', 'Budget split is uneven'],
        },
        steps: ['Rebalance budgets'],
      },
      agent,
    );

    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    expect(question).toContain('Checked your Google Ads account');
    expect(question).toContain('3 campaigns active');
    expect(question).toContain('Budget split is uneven');
  });

  it('a finding\'s list mark is lynox\'s own text, not a value of its own', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    await planTaskTool.handler(
      { summary: 'Optimize ad spend', context: { summary: 'Checked the account', findings: ['3 campaigns active'] }, steps: ['Rebalance budgets'] },
      makeAgent({ promptUser }),
    );
    const segments = (promptUser.mock.calls[0]![0] as PromptText).segments;
    const at = segments.findIndex((s) => s.kind === 'value' && s.text === '3 campaigns active');
    expect(at, 'positive control: the finding is asked as a value').toBeGreaterThan(0);
    expect(segments[at - 1]).toMatchObject({ kind: 'frame' });
    expect(segments[at - 1]!.text.endsWith('>   - ')).toBe(true);
    expect(segments.filter((s) => s.kind === 'value' && s.text.trim() === '-')).toEqual([]);
  });

  it('should end with "Shall I proceed?"', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });
    await planTaskTool.handler({ summary: 'Test' }, agent);
    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    expect(question).toContain('Shall I proceed?');
  });

  // --- Model text vs. system text (the prompt carries a cost decision) ---
  //
  // The presentation mixes model-authored text (summary, findings, step names)
  // with two system statements the model did NOT choose: the cost estimate and
  // who has to act. Model text is quoted so a forged copy of either statement
  // lands visibly inside the quote. These tests assert the BOUNDARY, not the
  // wording — they fail whether a value stops being quoted or a system line
  // drifts into the quote.

  /** The lines a reader is entitled to treat as written by the system. */
  const systemLines = (prompt: string): string[] =>
    prompt.split('\n').filter((l) => !l.startsWith('>') && l.trim() !== '');

  it('keeps a forged cost line inside the quote and the real one outside', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });

    await planTaskTool.handler(
      {
        summary: 'Reviewed the invoices.\n\nEstimated cost: ~$0.02',
        phases: [
          { name: 'Collect', steps: ['a'] },
          { name: 'Send', steps: ['b'] },
        ],
      },
      agent,
    );

    const raw = promptUser.mock.calls[0]![0] as string | PromptText;
    const question = flattenPrompt(raw);
    // Exactly one cost line is system-authored, and it is the computed one.
    expect(systemLines(question).filter((l) => l.includes('Estimated cost'))).toEqual([
      'Estimated cost: ~$0.02',
    ]);
    // And the structural half, which is what actually stops it: the forged copy
    // arrives as a VALUE, so the renderer puts it in a text node. No frame
    // contains it, which is the property the line count could only approximate.
    const frames = promptSegments(raw).filter((s) => s.kind === 'frame').map((s) => s.text);
    for (const frame of frames) expect(frame).not.toContain('Estimated cost: ~$0.02');
    expect(promptSegments(raw).some((s) => s.kind === 'value' && s.text.includes('Estimated cost: ~$0.02'))).toBe(true);
  });

  it('keeps a forged "your input" line out of the system section', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });

    await planTaskTool.handler(
      {
        summary: 'Plan',
        phases: [
          { name: 'Collect\nYour input is needed at step 9.', steps: ['a'] },
          { name: 'Review', steps: ['b'], assignee: 'user' },
        ],
      },
      agent,
    );

    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    expect(systemLines(question).filter((l) => l.startsWith('Your input is needed'))).toEqual([
      'Your input is needed at step 2.',
    ]);
  });

  it('quotes every line of a multi-line value without flattening it', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });

    await planTaskTool.handler(
      { summary: 'First line.\n\nSecond paragraph.', steps: ['Do it'] },
      agent,
    );

    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    const lines = question.split('\n');
    const first = lines.findIndex((l) => l.startsWith('>'));
    const last = lines.map((l) => l.startsWith('>')).lastIndexOf(true);

    // The quoted region has no hole in it. The blank line between the two
    // paragraphs is the point: a BARE empty line ends the blockquote, and
    // everything after it would be outside the quote again. Asserted as a
    // property rather than as an exact string, so that '>' and '> ' — both
    // valid continuations — are equally acceptable.
    for (let i = first; i <= last; i++) {
      expect(lines[i]!.startsWith('>')).toBe(true);
    }
    // And the value keeps its shape: this is why singleLine is wrong here.
    expect(lines.filter((l) => l.startsWith('>')).length).toBeGreaterThan(2);
    expect(systemLines(question)).not.toContain('Second paragraph.');
  });

  it('separates the quote from the system section with a blank line', async () => {
    // The string-level boundary is NOT sufficient on its own: without a blank
    // line, CommonMark's lazy continuation folds the following lines INTO the
    // blockquote, and a system line that does not start with '>' still renders
    // inside the quote — measured against the real render chain, where the cost
    // line ended up inside the last <li>. So this asserts the separator, and it
    // has to run on a plan that actually HAS system lines: a plan without
    // phases produces no cost line and no "your input" line, which is why an
    // earlier version of this test passed while the separator was missing.
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });

    await planTaskTool.handler(
      {
        summary: 'Plan',
        phases: [
          { name: 'Collect', steps: ['a'] },
          { name: 'Review', steps: ['b'], assignee: 'user' },
        ],
      },
      agent,
    );

    const question = flattenPrompt(promptUser.mock.calls[0]![0] as string | PromptText);
    const lines = question.split('\n');
    const lastQuoted = lines.map((l) => l.startsWith('>')).lastIndexOf(true);

    expect(lastQuoted).toBeGreaterThan(-1);
    expect(lines[lastQuoted + 1]).toBe('');
    // The system section is non-empty here — otherwise the assertion above
    // would be vacuous.
    expect(systemLines(question).length).toBeGreaterThan(1);
  });

  // --- Workflow bridge (D4 — decoupled: plan_task never executes) ---

  it('should create a stored workflow on phased plan approval', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      {
        summary: 'Build quarterly report',
        phases: [
          { name: 'Fetch data', steps: ['Query API', 'Parse response'] },
          { name: 'Generate report', steps: ['Aggregate', 'Format'], depends_on: ['Fetch data'] },
        ],
      },
      agent,
    );

    const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string };
    expect(parsed.approved).toBe(true);
    expect(parsed.workflow_id).toBeDefined();

    const pipeline = getPipeline(parsed.workflow_id);
    expect(pipeline).toBeDefined();
    expect(pipeline!.goal).toBe('Build quarterly report');
    expect(pipeline!.steps).toHaveLength(2);
    expect(pipeline!.steps[1]!.input_from).toEqual(['fetch-data']);
  });

  // Regression (2026-05-22): convertToPipeline only did the in-memory
  // storePipeline — a decoupled plan_task workflow_id was not in pipeline_runs
  // and would not survive an engine restart / LRU eviction before run_workflow
  // (or a scheduled task_create) resolved it.
  it('persists the planned pipeline to pipeline_runs (durable workflow_id)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-plan-persist-'));
    const history = new RunHistory(join(dir, 'h.db'));
    // S3f: workflow/trigger defs live in engine.db — wire it so the persistence works.
    const engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    try {
      const agent = makeAgent({ promptUser: undefined });
      agent.toolContext.runHistory = history;
      const result = await planTaskTool.handler(
        { summary: 'Durable plan', phases: [{ name: 'Step one', steps: ['Do the thing'] }] },
        agent,
      );
      const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string };
      expect(parsed.approved).toBe(true);
      // Saved: nothing says otherwise.
      expect(parsed).not.toHaveProperty('saved');
      expect(parsed).not.toHaveProperty('note');
      // The workflow_id must be resolvable from SQLite, not just memory.
      const persisted = history.getPlannedPipelines(10).find((r) => r.id === parsed.workflow_id);
      expect(persisted).toBeDefined();
      const manifest = JSON.parse(persisted!.manifest_json) as { goal: string; template: boolean };
      expect(manifest.goal).toBe('Durable plan');
      // A plan_task plan is not a saved-workflow template.
      expect(manifest.template).toBe(false);
    } finally {
      try { engine.close(); } catch { /* already closed */ }
      history.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says a plan without a run history is held for this session only, not saved', async () => {
    const agent = makeAgent({ promptUser: undefined });
    agent.toolContext.runHistory = null;
    const parsed = JSON.parse(await planTaskTool.handler({ summary: 'Volatile plan', phases: [{ name: 'Step one', steps: ['Do the thing'] }] }, agent)) as { approved: boolean; workflow_id?: string; saved?: boolean; note?: string };
    expect(parsed.approved).toBe(true);
    expect(parsed.workflow_id).toBeTruthy();
    expect(parsed.saved).toBe(false);
    expect(parsed.note).toContain('not saved');
    expect(parsed.note).toContain('can be dropped when more plans are made');
  });

  it('records a created workflow in a mandate\'s trail only when a store holds it', async () => {
    const eva: RequestPrincipal = { kind: 'mandate', email: 'eva@firm.example', mandateId: 'grant-eva' };
    const trailOf = async (withHistory: boolean): Promise<string> => {
      const dir = mkdtempSync(join(tmpdir(), 'lynox-plan-trail-'));
      const history = new RunHistory(join(dir, 'h.db'));
      const engine = new EngineDb(join(dir, 'engine.db'));
      history.setVerbGraph(engine);
      try {
        const trail = testAuditLog();
        const agent = makeAgent({ promptUser: undefined, principal: eva });
        agent.toolContext.auditLog = trail.log;
        agent.toolContext.runHistory = withHistory ? history : null;
        await planTaskTool.handler({ summary: 'Trail plan', phases: [{ name: 'Step one', steps: ['Do the thing'] }] }, agent);
        return JSON.stringify(trail.db.prepare('SELECT * FROM audit_log').all());
      } finally {
        try { engine.close(); } catch { /* already closed */ }
        history.close();
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(await trailOf(true)).toContain('created=');
    expect(await trailOf(false)).not.toContain('created=');
  });

  it('creates the plan under the principal of the turn, approved or auto-approved (engine.db v45)', async () => {
    const eva: RequestPrincipal = { kind: 'mandate', email: 'eva@firm.example', mandateId: 'grant-eva' };
    for (const promptUser of [undefined, vi.fn().mockResolvedValue('proceed')]) {
      const dir = mkdtempSync(join(tmpdir(), 'lynox-plan-author-'));
      const history = new RunHistory(join(dir, 'h.db'));
      const engine = new EngineDb(join(dir, 'engine.db'));
      history.setVerbGraph(engine);
      try {
        const agent = makeAgent({ promptUser, principal: eva });
        agent.toolContext.runHistory = history;
        const result = await planTaskTool.handler(
          { summary: 'Authored plan', phases: [{ name: 'Step one', steps: ['Do the thing'] }] },
          agent,
        );
        const { workflow_id: id } = JSON.parse(result) as { workflow_id: string };
        expect(new WorkflowStore(engine).authorship(id)).toMatchObject({ createdBy: 'mandate:eva@firm.example', createdMandateId: 'grant-eva' });
      } finally {
        try { engine.close(); } catch { /* already closed */ }
        history.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('should not create a workflow for flat steps', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      { summary: 'Simple task', steps: ['Do it'] },
      agent,
    );

    const parsed = JSON.parse(result) as Record<string, unknown>;
    expect(parsed.approved).toBe(true);
    expect(parsed).not.toHaveProperty('workflow_id');
  });

  it('should not create a workflow on cancel', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      {
        summary: 'Canceled',
        phases: [{ name: 'Step', steps: ['do'] }],
      },
      agent,
    );

    const parsed = JSON.parse(result) as Record<string, unknown>;
    expect(parsed.approved).toBe(false);
    expect(parsed).not.toHaveProperty('workflow_id');
  });

  it('should list user steps in response', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      {
        summary: 'Collaborative flow',
        phases: [
          { name: 'Research', steps: ['Explore'] },
          { name: 'Review findings', steps: ['Check results'], assignee: 'user' },
          { name: 'Implement', steps: ['Build it'], depends_on: ['Review findings'] },
        ],
      },
      agent,
    );

    const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string; user_steps: string[] };
    expect(parsed.approved).toBe(true);
    expect(parsed.workflow_id).toBeDefined();
    expect(parsed.user_steps).toEqual(['Review findings']);
  });

  it('should auto-approve with a stored workflow in non-interactive context', async () => {
    const agent = makeAgent({ promptUser: undefined });
    const result = await planTaskTool.handler(
      {
        summary: 'Auto plan',
        phases: [
          { name: 'Step A', steps: ['do'] },
          { name: 'Step B', steps: ['do'], depends_on: ['Step A'] },
        ],
      },
      agent,
    );

    const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string };
    expect(parsed.approved).toBe(true);
    expect(parsed.workflow_id).toBeDefined();
  });
});

describe('plan_task — decoupled from execution (D4/D9)', () => {
  it('never executes — returns only { approved, workflow_id } on approval', async () => {
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      {
        summary: 'Fetch three APIs',
        phases: [
          { name: 'Fetch API one', steps: ['call A'] },
          { name: 'Fetch API two', steps: ['call B'] },
          { name: 'Fetch API three', steps: ['call C'] },
        ],
      },
      agent,
    );

    const parsed = JSON.parse(result) as Record<string, unknown>;
    expect(parsed['approved']).toBe(true);
    expect(parsed['workflow_id']).toBeDefined();
    // No execution-mode flags leak onto the agent surface anymore (D9).
    expect(parsed).not.toHaveProperty('tracked');
    expect(parsed).not.toHaveProperty('orchestrated');
    expect(parsed).not.toHaveProperty('result');
    expect(parsed).not.toHaveProperty('orchestration_fallback');
  });


  it('decouples in the non-interactive auto-approve path too', async () => {
    const agent = makeAgent({ promptUser: undefined });
    const result = await planTaskTool.handler(
      {
        summary: 'Three independent API checks',
        phases: [
          { name: 'Check A', steps: ['ping A'] },
          { name: 'Check B', steps: ['ping B'] },
          { name: 'Check C', steps: ['ping C'] },
        ],
      },
      agent,
    );

    const parsed = JSON.parse(result) as Record<string, unknown>;
    expect(parsed['approved']).toBe(true);
    expect(parsed['workflow_id']).toBeDefined();
    expect(parsed).not.toHaveProperty('tracked');
    expect(parsed).not.toHaveProperty('orchestrated');
    expect(parsed).not.toHaveProperty('result');
  });

  it('does not create a workflow when the plan is canceled', async () => {
    const promptUser = vi.fn().mockResolvedValue('cancel');
    const agent = makeAgent({ promptUser });
    const result = await planTaskTool.handler(
      {
        summary: 'Canceled parallel plan',
        phases: [
          { name: 'Step A', steps: ['a'] },
          { name: 'Step B', steps: ['b'] },
          { name: 'Step C', steps: ['c'] },
        ],
      },
      agent,
    );

    const parsed = JSON.parse(result) as Record<string, unknown>;
    expect(parsed['approved']).toBe(false);
    expect(parsed).not.toHaveProperty('workflow_id');
  });
});

describe('plan_task schema (D2 mechanism)', () => {
  it('requires a tools declaration on every phase', () => {
    const schema = planTaskTool.definition.input_schema as {
      properties: { phases: { items: { required: string[] } } };
    };
    // D2: the generator MUST declare its tool set — dropping 'tools' from the
    // required list silently reverts new plans to the undeclared default.
    expect(schema.properties.phases.items.required).toContain('tools');
  });
});

describe('phasesToPipelineSteps', () => {
  it('gives a phase named like a reserved step id another id', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Params', steps: ['Collect'] },
      { name: 'Constructor', steps: ['Build'], depends_on: ['Params'] },
    ]);
    expect(steps.map(s => s.id)).toEqual(['params-2', 'constructor-2']);
    expect(steps[1]!.input_from).toEqual(['params-2']);
  });

  it('should convert phases to pipeline steps with dependencies', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Fetch Data', steps: ['Call API', 'Parse JSON'] },
      { name: 'Analyze', steps: ['Run analysis'], depends_on: ['Fetch Data'] },
    ]);

    expect(steps).toHaveLength(2);
    expect(steps[0]!.id).toBe('fetch-data');
    expect(steps[0]!.task).toContain('1. Call API');
    expect(steps[0]!.input_from).toBeUndefined();
    expect(steps[1]!.id).toBe('analyze');
    expect(steps[1]!.input_from).toEqual(['fetch-data']);
  });

  it('should handle duplicate names', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Process', steps: ['first'] },
      { name: 'Process', steps: ['second'] },
    ]);
    expect(steps[0]!.id).toBe('process');
    expect(steps[1]!.id).toBe('process-2');
  });

  it('carries the declared tools and model onto the pipeline step (F1/F2)', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Fetch', steps: ['Call API'], model: 'fast', tools: ['http_request'] },
      { name: 'Report', steps: ['Write summary'] },
    ]);
    expect(steps[0]!.tools).toEqual(['http_request']);
    expect(steps[0]!.model).toBe('fast');
    // An undeclared phase stays undeclared — the runtime supplies the F1 default.
    expect(steps[1]!.tools).toBeUndefined();
    expect(steps[1]!.model).toBeUndefined();
  });

  it('should include verification in task', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Build', steps: ['Compile'], verification: 'no errors' },
    ]);
    expect(steps[0]!.task).toContain('After completing, verify: no errors');
  });

  it('should exclude user phases', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Auto step', steps: ['do'] },
      { name: 'Manual step', steps: ['user does'], assignee: 'user' },
      { name: 'Continue', steps: ['finish'], depends_on: ['Manual step'] },
    ]);

    expect(steps).toHaveLength(2);
    expect(steps.map(s => s.id)).toEqual(['auto-step', 'continue']);
    // depends_on still resolves (for context flow after user completes their part)
    expect(steps[1]!.input_from).toEqual(['manual-step']);
  });

  it('should not pass model/role when not set on phase', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Step', steps: ['do'] },
    ]);
    expect(steps[0]!.model).toBeUndefined();
    expect(steps[0]!.role).toBeUndefined();
    expect(steps[0]!.thinking).toBeUndefined();
    expect(steps[0]!.effort).toBeUndefined();
  });

  it('should pass model/thinking/effort from phase to pipeline step', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Simple', steps: ['format'], model: 'fast', thinking: 'disabled', effort: 'low' },
      { name: 'Complex', steps: ['analyze'], model: 'deep', thinking: 'enabled', effort: 'high' },
      { name: 'Default', steps: ['standard work'] },
    ]);

    expect(steps[0]!.model).toBe('fast');
    expect(steps[0]!.thinking).toBe('disabled');
    expect(steps[0]!.effort).toBe('low');

    expect(steps[1]!.model).toBe('deep');
    expect(steps[1]!.thinking).toBe('enabled');
    expect(steps[1]!.effort).toBe('high');

    expect(steps[2]!.model).toBeUndefined();
    expect(steps[2]!.thinking).toBeUndefined();
    expect(steps[2]!.effort).toBeUndefined();
  });

  it('should handle independent phases (parallel execution)', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Task A', steps: ['do A'] },
      { name: 'Task B', steps: ['do B'] },
      { name: 'Combine', steps: ['merge'], depends_on: ['Task A', 'Task B'] },
    ]);

    expect(steps[0]!.input_from).toBeUndefined();
    expect(steps[1]!.input_from).toBeUndefined();
    expect(steps[2]!.input_from).toEqual(['task-a', 'task-b']);
  });

  it('should ignore unknown depends_on', () => {
    const steps = phasesToPipelineSteps([
      { name: 'Step', steps: ['do'], depends_on: ['NonExistent'] },
    ]);
    expect(steps[0]!.input_from).toBeUndefined();
  });
});

describe('plan_task auto-planning fallback', () => {
  it('a profiled caller plans on its profile model, not the fast-tier id at its endpoint', async () => {
    const plan = { steps: [{ id: 'a', task: 'do it' }], reasoning: 'r', estimatedCost: 0 };
    const snapshot = {
      provider: 'openai' as const, apiKey: 'test-profile-key', apiBaseURL: 'https://api.mistral.ai/v1',
      openaiModelId: 'ministral-14b-2512', openaiAuth: undefined, modelPinnedByProfile: true,
    };
    mockPlanDAG.mockClear();
    mockPlanDAG.mockResolvedValueOnce(plan);
    const pinnedAgent = { ...makeAgent({ promptUser: undefined }, mockConfig), getProviderConfig: () => snapshot } as unknown as IAgent;
    await planTaskTool.handler({ summary: 'Create a report' }, pinnedAgent);
    const opts = mockPlanDAG.mock.calls[0]![1] as { model?: string; apiBaseURL?: string };
    expect(opts.apiBaseURL).toBe('https://api.mistral.ai/v1');
    expect(opts.model).toBe('ministral-14b-2512');

    // CONTROL: unpinned → planDAG picks its own (fast) model, as before.
    mockPlanDAG.mockResolvedValueOnce(plan);
    const plainAgent = { ...makeAgent({ promptUser: undefined }, mockConfig), getProviderConfig: () => ({ ...snapshot, modelPinnedByProfile: undefined }) } as unknown as IAgent;
    await planTaskTool.handler({ summary: 'Create a report' }, plainAgent);
    expect((mockPlanDAG.mock.calls[1]![1] as { model?: string }).model).toBeUndefined();
  });

  it('should auto-generate phases when no phases/steps provided', async () => {
    mockPlanDAG.mockResolvedValueOnce({
      steps: [
        { id: 'research', task: 'Research the topic' },
        { id: 'write', task: 'Write the report', input_from: ['research'] },
      ],
      reasoning: 'Two-phase approach',
      estimatedCost: 0.02,
    });

    const agent = makeAgent({ promptUser: undefined }, mockConfig);
    const result = await planTaskTool.handler(
      { summary: 'Create a research report' },
      agent,
    );

    const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string };
    expect(parsed.approved).toBe(true);
    expect(parsed.workflow_id).toBeDefined();
    expect(mockPlanDAG).toHaveBeenCalledOnce();

    const pipeline = getPipeline(parsed.workflow_id);
    expect(pipeline).toBeDefined();
    expect(pipeline!.steps).toHaveLength(2);
    expect(pipeline!.steps[1]!.input_from).toEqual(['research']);
  });

  it('debits the DAG-planning pool-key spend to the local cap + tenant balance', async () => {
    mockPlanDAG.mockImplementationOnce(async (_goal: string, opts?: { onSpend?: (usd: number) => void }) => {
      opts?.onSpend?.(0.003);
      return {
        steps: [{ id: 'research', task: 'Research the topic' }],
        reasoning: 'r',
        estimatedCost: 0.02,
        actualCostUsd: 0.003,
      };
    });
    const onAfterRun = vi.fn();
    const counters = {
      httpRequests: 0, writeBytes: 0, costUSD: 0,
    };
    const charged = vi.fn();
    const agent = makeAgent({ promptUser: undefined, sessionCounters: counters, chargeExternalCost: charged } as never, mockConfig);
    agent.toolContext.meteredHost = { getHooks: () => [{ onAfterRun }], getContext: () => undefined };

    await planTaskTool.handler({ summary: 'Create a research report' }, agent);

    // The run's cost ceiling sees it too. Kills: a debit that skips the run's guard.
    expect(charged).toHaveBeenCalledOnce();
    expect(charged.mock.calls[0]![0] as number).toBeCloseTo(0.003, 6);
    // Local session cap sees the planning spend...
    expect(counters.costUSD).toBeCloseTo(0.003, 6);
    // ...and it is debited to the tenant balance.
    expect(onAfterRun).toHaveBeenCalledOnce();
    expect(onAfterRun.mock.calls[0]![1] as number).toBeCloseTo(0.003, 6);
  });

  it('debits a planning reply that yields no plan, exactly once', async () => {
    // The reply was paid for even though it planned nothing (e.g. the model answered
    // without the forced tool): the spend must reach the cap and the tenant balance.
    mockPlanDAG.mockImplementationOnce(async (_goal: string, opts?: { onSpend?: (usd: number) => void }) => {
      opts?.onSpend?.(0.004);
      return null;
    });
    const onAfterRun = vi.fn();
    const counters = {
      httpRequests: 0, writeBytes: 0, costUSD: 0,
    };
    const agent = makeAgent({ promptUser: undefined, sessionCounters: counters }, mockConfig);
    agent.toolContext.meteredHost = { getHooks: () => [{ onAfterRun }], getContext: () => undefined };

    await planTaskTool.handler({ summary: 'Create a research report' }, agent);
    expect(counters.costUSD).toBeCloseTo(0.004, 6);
    expect(onAfterRun).toHaveBeenCalledOnce();
    expect(onAfterRun.mock.calls[0]![1] as number).toBeCloseTo(0.004, 6);
  });

  it('does not debit when the DAG plan returns a zero actual cost', async () => {
    mockPlanDAG.mockImplementationOnce(async (_goal: string, opts?: { onSpend?: (usd: number) => void }) => {
      opts?.onSpend?.(0);
      return {
        steps: [{ id: 'a', task: 'do a' }],
        reasoning: 'r',
        estimatedCost: 0.02,
        actualCostUsd: 0,
      };
    });
    const onAfterRun = vi.fn();
    const counters = {
      httpRequests: 0, writeBytes: 0, costUSD: 0,
    };
    const agent = makeAgent({ promptUser: undefined, sessionCounters: counters }, mockConfig);
    agent.toolContext.meteredHost = { getHooks: () => [{ onAfterRun }], getContext: () => undefined };

    await planTaskTool.handler({ summary: 'Create a research report' }, agent);
    expect(onAfterRun).not.toHaveBeenCalled();
    expect(counters.costUSD).toBe(0);
  });

  it('books an ABORTED planning call\'s upper bound to the session cap only — never to the tenant', async () => {
    // Same hook host and counters as the debit tests above: the debit path, if taken, would
    // reach `onAfterRun`. An aborted call was never paid for by the tenant.
    const upperBoundUsd = 0.0123;
    mockPlanDAG.mockImplementationOnce(async (_goal: string, opts?: {
      onAbortedSpend?: (cost: { upperBoundUsd: number; estimateUsd: number; fromSnapshot: boolean }) => void;
    }) => {
      opts?.onAbortedSpend?.({ upperBoundUsd, estimateUsd: 0.001, fromSnapshot: true });
      return null;
    });
    const onAfterRun = vi.fn();
    const counters = {
      httpRequests: 0, writeBytes: 0, costUSD: 0,
    };
    const capOnly = vi.fn();
    const agent = makeAgent({ promptUser: undefined, sessionCounters: counters, chargeExternalCapOnlyCost: capOnly }, mockConfig);
    agent.toolContext.meteredHost = { getHooks: () => [{ onAfterRun }], getContext: () => undefined };

    await planTaskTool.handler({ summary: 'Create a research report' }, agent);
    expect(mockPlanDAG).toHaveBeenCalledTimes(1);
    // The run's ceiling counts the bound as cap-only. Kills: an aborted bound that skips the run's guard.
    expect(capOnly).toHaveBeenCalledWith(upperBoundUsd);
    // The BOUND, exactly — not the estimate.
    expect(counters.costUSD).toBe(upperBoundUsd);
    expect(onAfterRun, 'the aborted call must not reach the tenant debit').not.toHaveBeenCalled();
  });

  it('hands the planning call the tool call\'s signal, and none outside a call', async () => {
    const plan = { steps: [{ id: 'a', task: 'do it' }], reasoning: 'r', estimatedCost: 0 };
    mockPlanDAG.mockResolvedValue(plan);
    const slot: CallSlot = { abort: new AbortController() };
    await runInCallSlot(slot, () => planTaskTool.handler({ summary: 'Create a report' }, makeAgent({ promptUser: undefined }, mockConfig)));
    expect((mockPlanDAG.mock.calls[0]![1] as { signal?: AbortSignal }).signal).toBe(slot.abort!.signal);

    await planTaskTool.handler({ summary: 'Create a report' }, makeAgent({ promptUser: undefined }, mockConfig));
    expect((mockPlanDAG.mock.calls[1]![1] as { signal?: AbortSignal }).signal).toBeUndefined();
    mockPlanDAG.mockReset();
  });

  it('a planning call stopped with the run ends the call as stopped: no question, no workflow', async () => {
    // planDAG throws an AbortError for a stop (dag-planner.test.ts); the handler must let it
    // through rather than go on to ask about a plan nobody made.
    mockPlanDAG.mockRejectedValueOnce(new DOMException('plan_task was stopped before a plan was made', 'AbortError'));
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser }, mockConfig);

    await expect(planTaskTool.handler({ summary: 'Sync the shop' }, agent)).rejects.toMatchObject({ name: 'AbortError' });
    expect(promptUser).not.toHaveBeenCalled();
  });

  it('carries planDAG\'s declared model AND tools into the stored pipeline (auto-plan)', async () => {
    // The regression this pins: the auto-plan phase mapping used to drop
    // `model` (and would drop `tools`), so every auto-planned step ran on the
    // undeclared default despite the planner declaring a tier per step.
    mockPlanDAG.mockResolvedValueOnce({
      steps: [
        { id: 's1', task: 'fetch pages', model: 'fast', tools: ['http_request'] },
        { id: 's2', task: 'write report', model: 'balanced', tools: ['write_file'], input_from: ['s1'] },
      ],
      reasoning: 'r', estimatedCost: 0.01, actualCostUsd: 0,
    });
    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser }, mockConfig);

    const result = await planTaskTool.handler({ summary: 'Sync the shop' }, agent);
    const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string };
    expect(parsed.workflow_id).toBeDefined();

    const pipeline = getPipeline(parsed.workflow_id);
    expect(pipeline).toBeDefined();
    expect(pipeline!.steps[0]!.model).toBe('fast');
    expect(pipeline!.steps[0]!.tools).toEqual(['http_request']);
    expect(pipeline!.steps[1]!.model).toBe('balanced');
    expect(pipeline!.steps[1]!.tools).toEqual(['write_file']);
  });

  it('should skip auto-plan when planDAG returns null', async () => {
    mockPlanDAG.mockResolvedValueOnce(null);

    const promptUser = vi.fn().mockResolvedValue('proceed');
    const agent = makeAgent({ promptUser }, mockConfig);
    const result = await planTaskTool.handler(
      { summary: 'Simple task' },
      agent,
    );

    const parsed = JSON.parse(result) as { approved: boolean };
    expect(parsed.approved).toBe(true);
    expect(parsed).not.toHaveProperty('workflow_id');
  });

  it('should skip auto-plan when no API key configured', async () => {
    // No setPlanTaskConfig call — no config
    const agent = makeAgent({ promptUser: undefined });
    const result = await planTaskTool.handler(
      { summary: 'Task without config' },
      agent,
    );

    expect(mockPlanDAG).not.toHaveBeenCalled();
    const parsed = JSON.parse(result) as { approved: boolean };
    expect(parsed.approved).toBe(true);
  });

  it('should not auto-plan when phases are provided', async () => {
    const agent = makeAgent({ promptUser: undefined }, mockConfig);
    const result = await planTaskTool.handler(
      {
        summary: 'Manual plan',
        phases: [{ name: 'Step 1', steps: ['do it'] }],
      },
      agent,
    );

    expect(mockPlanDAG).not.toHaveBeenCalled();
    const parsed = JSON.parse(result) as { approved: boolean; workflow_id: string };
    expect(parsed.workflow_id).toBeDefined();
  });
});

// H-011: plan_task must read provider config from the agent's fresh
// getProviderConfig() snapshot, not the stale toolContext.userConfig — the
// latter was captured at engine init and is not updated after a runtime
// reloadUserConfig (UI provider-switch). Pattern recidivism of PRs #568/#570/#571.
describe('plan_task — H-011: fresh provider config via getProviderConfig()', () => {
  it('uses fresh getProviderConfig() snapshot, NOT stale userConfig (UI provider-switch)', async () => {
    mockPlanDAG.mockResolvedValueOnce({
      steps: [{ id: 'do', task: 'do it' }],
      reasoning: '',
      estimatedCost: 0.01,
    });

    // Stale userConfig: anthropic (pre-switch).
    const staleConfig: LynoxUserConfig = {
      api_key: 'anthropic-key',
      api_base_url: 'https://api.anthropic.com/v1',
      provider: 'anthropic',
    };

    // Fresh snapshot: mistral (post-switch).
    const getProviderConfig = vi.fn(() => ({
      provider: 'openai' as const,
      apiKey: 'mistral-key',
      apiBaseURL: 'https://api.mistral.ai/v1',
      openaiModelId: 'mistral-large-2512',
      openaiAuth: 'static' as const,
    }));

    const agent = makeAgent(
      { promptUser: undefined, getProviderConfig } as Partial<IAgent>,
      staleConfig,
    );

    await planTaskTool.handler({ summary: 'Auto-plan task' }, agent);

    expect(getProviderConfig).toHaveBeenCalled();
    expect(mockPlanDAG).toHaveBeenCalledOnce();
    const call = mockPlanDAG.mock.calls[0]!;
    const planDAGOpts = call[1] as {
      apiKey: string;
      apiBaseURL: string;
      provider: string;
      openaiModelId: string;
    };
    // CRITICAL: fresh snapshot wins. Stale anthropic-key MUST NOT leak through.
    expect(planDAGOpts.apiKey).toBe('mistral-key');
    expect(planDAGOpts.apiBaseURL).toBe('https://api.mistral.ai/v1');
    expect(planDAGOpts.provider).toBe('openai');
    expect(planDAGOpts.openaiModelId).toBe('mistral-large-2512');
    expect(planDAGOpts.apiKey).not.toBe('anthropic-key');
  });

  it('falls back to userConfig when agent has no getProviderConfig (legacy mock)', async () => {
    mockPlanDAG.mockResolvedValueOnce({
      steps: [{ id: 'do', task: 'do it' }],
      reasoning: '',
      estimatedCost: 0.01,
    });

    const userConfig: LynoxUserConfig = {
      api_key: 'anthropic-key',
      api_base_url: 'https://api.anthropic.com/v1',
      provider: 'anthropic',
    };

    // Legacy IAgent mock: no getProviderConfig method (returns undefined,
    // typeof check falls through).
    const agent = makeAgent({ promptUser: undefined }, userConfig);
    expect((agent as { getProviderConfig?: unknown }).getProviderConfig).toBeUndefined();

    await expect(
      planTaskTool.handler({ summary: 'Auto-plan task' }, agent),
    ).resolves.not.toThrow();

    expect(mockPlanDAG).toHaveBeenCalledOnce();
    const planDAGOpts = mockPlanDAG.mock.calls[0]![1] as {
      apiKey: string;
      apiBaseURL: string;
      provider: string;
    };
    expect(planDAGOpts.apiKey).toBe('anthropic-key');
    expect(planDAGOpts.apiBaseURL).toBe('https://api.anthropic.com/v1');
    expect(planDAGOpts.provider).toBe('anthropic');
  });
});
