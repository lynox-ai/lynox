import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Engine } from './engine.js';
import type { IAgent } from '../types/index.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { ThreadStore } from './thread-store.js';
import { Containment } from './containment.js';
import { MandateEnds } from './mandate-ends.js';
import { createToolContext, type ToolContext } from './tool-context.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { currentRunOfPlan, runAsRunOfPlan } from './plan-run-context.js';
import { containedPlanRows } from './contained-gap-sinks.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';

/**
 * A saved workflow run through the guarded runner (`runGuardedSavedWorkflow`), outside a plan's run
 * and within one: what its steps create carries the workflow's chats and its maker. The runner's
 * run itself is replaced by a step that creates a plan with `task_create`, as a step agent with no
 * chat of its own does, so no model runs; everything around it is the real runner.
 */

const step = vi.hoisted(() => ({ body: undefined as (() => Promise<void>) | undefined, calls: 0 }));
vi.mock('../tools/builtin/pipeline.js', async (importActual) => ({
  ...(await importActual<typeof import('../tools/builtin/pipeline.js')>()),
  runSavedWorkflow: async () => {
    step.calls++;
    await step.body?.();
    return { ok: true, runId: `run-${String(step.calls)}`, status: 'completed', costUsd: 0 };
  },
}));

const { runGuardedSavedWorkflow, WORKFLOW_RUN_WORDS_UNNOTED, _resetTenantInvariantForTests } = await import('./saved-workflow-runner.js');
const { taskCreateTool } = await import('../tools/builtin/task.js');

describe('a saved workflow run carries the chats and the maker of its workflow into what its steps create', () => {
  let dir: string;
  let history: RunHistory;
  let engineDb: EngineDb;
  let ctx: ToolContext;
  let engine: Engine;

  const workflow = (id: string, chat: string | undefined, madeFromChat: boolean): void => {
    history.insertPlannedPipeline({
      id, name: `Workflow ${id}`, goal: 'g', steps: [{ id: 's1', task: 'do it' }], reasoning: '', estimatedCost: 0,
      createdAt: '2026-01-01T00:00:00.000Z', template: true,
    }, OWNER_PRINCIPAL, undefined, chat, 'none', madeFromChat);
  };
  /** The step: creates a plan titled `title` as a step agent, and records whose run it was part of. */
  const createsPlan = (title: string, seen: { runOfPlan?: string | undefined }): void => {
    step.body = async () => {
      seen.runOfPlan = currentRunOfPlan();
      const agent = { name: 'step', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal: OWNER_PRINCIPAL } as unknown as IAgent;
      expect(await taskCreateTool.handler({ title, description: `instruction of ${title}`, schedule: '0 9 * * 2' }, agent)).toContain('Scheduled task created');
    };
  };
  const created = (title: string): string => {
    const id = history.getTriggers().find((t) => t.title === title)?.id;
    if (id === undefined) throw new Error(`no plan titled ${title}`);
    return id;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-workflow-run-marks-'));
    history = new RunHistory(join(dir, 'h.db'));
    engineDb = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engineDb);
    ctx = createToolContext({});
    ctx.taskManager = new TaskManager(history);
    ctx.runHistory = history;
    ctx.threadStore = new ThreadStore(history.getDb());
    ctx.containment = new Containment(engineDb.getDb(), null);
    ctx.mandateEnds = new MandateEnds(engineDb.getDb());
    ctx.auditLog = testAuditLog().log;
    engine = {
      config: { language: 'en' },
      getHooks: () => [],
      getContext: () => null,
      getUserConfig: () => ({ default_tier: 'balanced' }),
      getRunHistory: () => history,
      getToolContext: () => ctx,
      getMemory: () => null,
      getEngineDb: () => engineDb,
      getTaskManager: () => ctx.taskManager,
    } as unknown as Engine;
    step.body = undefined;
    step.calls = 0;
    _resetTenantInvariantForTests();
    workflow('wf-chat', 'c-wf', true);
    workflow('wf-owner', undefined, false);
  });
  afterEach(() => {
    try { engineDb.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('outside a plan\'s run, records the chats of a workflow a chat made on the plan its step creates and marks it, names no plan, and the erasure of that chat deletes it', async () => {
    const seen: { runOfPlan?: string | undefined } = {};
    createsPlan('Created by a library run', seen);
    const result = await runGuardedSavedWorkflow(engine, 'wf-chat', undefined, { principal: OWNER_PRINCIPAL });
    expect(result.ok).toBe(true);
    expect(step.calls).toBe(1);
    expect(seen.runOfPlan).toBeUndefined();
    const id = created('Created by a library run');
    expect(history.getContentChats('trigger', id)).toEqual(['c-wf']);
    expect(history.triggerMadeFromChat(id)).toBe(true);
    expect(containedPlanRows(engineDb.getDb(), ['c-wf']).only).toContainEqual({ kind: 'trigger', id });
  });

  it('CONTROL: outside a plan\'s run, the plan a step of the owner\'s workflow creates records no chat and carries no mark', async () => {
    createsPlan('Created by a run of the owner workflow', {});
    expect((await runGuardedSavedWorkflow(engine, 'wf-owner', undefined, { principal: OWNER_PRINCIPAL })).ok).toBe(true);
    const id = created('Created by a run of the owner workflow');
    expect(history.getContentChats('trigger', id)).toEqual([]);
    expect(history.triggerMadeFromChat(id)).toBe(false);
  });

  it('CONTROL: a run that ended carries nothing on: what is created after it, outside any run, records no chat and carries no mark', async () => {
    createsPlan('Created by a library run before', {});
    await runGuardedSavedWorkflow(engine, 'wf-chat', undefined, { principal: OWNER_PRINCIPAL });
    const agent = { name: 'step', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal: OWNER_PRINCIPAL } as unknown as IAgent;
    await taskCreateTool.handler({ title: 'Created after the run', description: 'later', schedule: '0 9 * * 2' }, agent);
    const id = created('Created after the run');
    expect(history.getContentChats('trigger', id)).toEqual([]);
    expect(history.triggerMadeFromChat(id)).toBe(false);
  });

  it('within the run of a plan, keeps that plan as the run\'s plan, and marks what a step of the chat-made workflow it runs creates', async () => {
    history.insertTrigger({
      id: 't-owner-wf', title: 'Owner plan on the chat-made workflow', source: 'cron', effect: 'run_workflow', pipelineId: 'wf-chat',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner',
    });
    const seen: { runOfPlan?: string | undefined } = {};
    createsPlan('Created by a scheduled run', seen);
    const result = await runAsRunOfPlan('t-owner-wf', () => runGuardedSavedWorkflow(engine, 'wf-chat', undefined, { principal: OWNER_PRINCIPAL }));
    expect(result.ok).toBe(true);
    expect(seen.runOfPlan).toBe('t-owner-wf');
    const id = created('Created by a scheduled run');
    expect(history.getContentChats('trigger', id)).toEqual(['c-wf']);
    expect(history.triggerMadeFromChat(id)).toBe(true);
    expect(containedPlanRows(engineDb.getDb(), ['c-wf']).only).toContainEqual({ kind: 'trigger', id });
  });

  it('refuses to start a run outside a plan\'s run when who made its workflow cannot be read, before any step', async () => {
    createsPlan('Never created', {});
    const spy = vi.spyOn(history, 'workflowMadeFromChat').mockImplementation(() => { throw new Error('disk I/O error'); });
    try {
      const result = await runGuardedSavedWorkflow(engine, 'wf-chat', undefined, { principal: OWNER_PRINCIPAL });
      expect(result).toEqual({ ok: false, error: WORKFLOW_RUN_WORDS_UNNOTED });
      expect(step.calls).toBe(0);
      expect(history.getTriggers().some((t) => t.title === 'Never created')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses to start a run outside a plan\'s run when the chats of its workflow cannot be read, before any step', async () => {
    const spy = vi.spyOn(history, 'getContentChats').mockImplementation(() => { throw new Error('disk I/O error'); });
    try {
      expect(await runGuardedSavedWorkflow(engine, 'wf-chat', undefined, { principal: OWNER_PRINCIPAL })).toEqual({ ok: false, error: WORKFLOW_RUN_WORDS_UNNOTED });
      expect(step.calls).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});
