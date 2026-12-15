import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from '../../core/run-history.js';
import { EngineDb } from '../../core/engine-db.js';
import { TaskManager } from '../../core/task-manager.js';
import { forChatReader, taskCreateTool, taskListTool, taskUpdateTool } from './task.js';
import { sourceChatsOf, RUN_WORDS_UNNOTED } from './private-thread.js';
import { diagnoseWorkflowTool } from './diagnose-workflow.js';
import type { IAgent } from '../../types/index.js';
import { createToolContext } from '../../core/tool-context.js';
import { testAuditLog } from '../../../tests/helpers/audit-log.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { ThreadStore } from '../../core/thread-store.js';
import { Containment } from '../../core/containment.js';
import { WORKER_NOTICES } from '../../core/worker-notices.js';
import { MandateEnds } from '../../core/mandate-ends.js';
import { runAsRunOfPlan } from '../../core/plan-run-context.js';

/**
 * What the run of a plan writes: a plan or workflow it saves carries the words of the plan it runs
 * from, so it records the chats that decide whether that plan shows its words, not the run's own
 * thread alone (`sourceChatsOf`). A person with access who may not read the plan does not read
 * what its run wrote either; the owner reads it whole.
 */

const IDA: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-IDA' };
const NOTICE = WORKER_NOTICES.en.unsharedChatPlan;

describe('what the run of a plan writes records the chats of that plan', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  let threads: ThreadStore;
  let containment: Containment;

  const agent = (principal: RequestPrincipal, thread?: string): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.threadStore = threads;
    ctx.containment = containment;
    ctx.mandateEnds = new MandateEnds(engine.getDb());
    ctx.auditLog = testAuditLog().log;
    return {
      name: 't', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal,
      ...(thread !== undefined ? { currentThreadId: thread } : {}),
    } as IAgent;
  };
  const plan = (id: string, chat: string): void => {
    history.insertTrigger({
      id, title: `Words of ${id}`, description: `instruction of ${id}`, source: 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: chat,
    });
  };
  /** The id of the plan `task_create` reports it created, found by its title. */
  const createdId = (out: string, title: string): string => {
    expect(out).toContain('Scheduled task created');
    const id = history.getTriggers().find((t) => t.title === title)?.id;
    if (id === undefined) throw new Error(`no plan titled ${title}: ${out}`);
    return id;
  };
  const writeIn = (planId: string | undefined, title: string, thread?: string): Promise<string> => {
    const run = (): Promise<string> => taskCreateTool.handler({ title, description: `instruction of ${title}`, schedule: '0 9 * * 2' }, agent(OWNER_PRINCIPAL, thread));
    return planId === undefined ? run() : runAsRunOfPlan(planId, run);
  };
  const lineOf = (list: string, id: string): string => list.split(/\n(?=\S)/).find((l) => l.startsWith(`${id} `)) ?? '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-plan-run-writes-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    threads = new ThreadStore(history.getDb());
    containment = new Containment(engine.getDb(), null);
    threads.createThread('c-owner-closed', { title: 'a', created_by: 'owner' });
    threads.createThread('c-open', { title: 'b', created_by: 'owner' });
    threads.createThread('c-run', { title: 'c', created_by: 'owner' });
    containment.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');
    plan('t-closed', 'c-owner-closed');
    plan('t-open', 'c-open');
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('hides a plan the run of a plan from a chat the reader may not read wrote, from that reader; the owner reads it whole', async () => {
    const id = createdId(await writeIn('t-closed', 'Written by the run', 'c-run'), 'Written by the run');
    expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-owner-closed', 'c-run']);
    const ida = lineOf(await taskListTool.handler({}, agent(IDA)), id);
    expect(ida).toContain(`${id} ${NOTICE}`);
    expect(ida).not.toContain('Written by the run');
    expect(lineOf(await taskListTool.handler({}, agent(OWNER_PRINCIPAL)), id)).toContain('Written by the run');
  });

  it('hides it too when the run writes from no chat of its own, as a workflow step does', async () => {
    const id = createdId(await writeIn('t-closed', 'Written by a step'), 'Written by a step');
    expect(history.getContentChats('trigger', id)).toEqual(['c-owner-closed']);
    expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain(`${id} ${NOTICE}`);
  });

  it('CONTROL: shows the reader a plan the run of a plan from a chat they may read wrote', async () => {
    const id = createdId(await writeIn('t-open', 'Written by the open run', 'c-run'), 'Written by the open run');
    expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-run']);
    expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain('Written by the open run');
  });

  /** In the run of `planId`, lists the plans as `reader`, then writes a plan with `title`. */
  const listThenWrite = (planId: string | undefined, reader: RequestPrincipal, title: string): Promise<{ list: string; id: string }> => {
    const run = async (): Promise<{ list: string; id: string }> => {
      const list = await taskListTool.handler({}, agent(reader, 'c-run'));
      const out = await taskCreateTool.handler({ title, description: 'Words of t-closed, copied', schedule: '0 9 * * 2' }, agent(reader, 'c-run'));
      return { list, id: createdId(out, title) };
    };
    return planId === undefined ? run() : runAsRunOfPlan(planId, run);
  };

  it('hides a plan the run of an open plan writes after it was given a hidden plan whole, from the reader that plan hides from; the owner reads it whole', async () => {
    const { list, id } = await listThenWrite('t-open', OWNER_PRINCIPAL, 'Copied by the run');
    expect(lineOf(list, 't-closed')).toContain('Words of t-closed');
    expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
    const ida = lineOf(await taskListTool.handler({}, agent(IDA)), id);
    expect(ida).toContain(`${id} ${NOTICE}`);
    expect(ida).not.toContain('Copied by the run');
    expect(lineOf(await taskListTool.handler({}, agent(OWNER_PRINCIPAL)), id)).toContain('Copied by the run');
  });

  it('CONTROL: notes nothing for a plan whose words the run was not given, so the plan it writes stays readable', async () => {
    const { list, id } = await listThenWrite('t-open', IDA, 'Written after a hidden line');
    expect(lineOf(list, 't-closed')).toContain(`t-closed ${NOTICE}`);
    expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-run']);
    expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain('Written after a hidden line');
  });

  it('CONTROL: notes nothing outside a plan\'s run, and a later run starts with nothing noted', async () => {
    const { id } = await listThenWrite(undefined, OWNER_PRINCIPAL, 'Copied in a chat');
    expect(history.getContentChats('trigger', id)).toEqual(['c-run']);
    await listThenWrite('t-open', OWNER_PRINCIPAL, 'Copied by a first run');
    const next = createdId(await writeIn('t-open', 'Written by a second run', 'c-run'), 'Written by a second run');
    expect([...history.getContentChats('trigger', next)].sort()).toEqual(['c-open', 'c-run']);
  });

  it('refuses to give a plan whole in a run whose plans cannot be judged, and gives it outside a run', () => {
    const blind = agent(OWNER_PRINCIPAL, 'c-run');
    blind.toolContext.runHistory = null;
    const t = { id: 't-closed', title: 'Words of t-closed', effect: 'run_agent' as const, source: 'cron' };
    expect(forChatReader(blind, t)).toBe(t);
    expect(() => runAsRunOfPlan('t-open', () => forChatReader(blind, t))).toThrow(/cannot be judged/);
  });

  it('notes a plan task_update answers with whole, and one task_complete answers with, so what the run writes after carries their chats', async () => {
    const after = (title: string): Promise<string> => taskCreateTool.handler({ title, description: 'copied', schedule: '0 9 * * 2' }, agent(OWNER_PRINCIPAL, 'c-run'));
    const updated = await runAsRunOfPlan('t-open', async () => {
      expect(await taskUpdateTool.handler({ task_id: 't-closed', schedule: '0 10 * * 1' }, agent(OWNER_PRINCIPAL, 'c-run'))).toContain('Words of t-closed');
      return createdId(await after('After an update'), 'After an update');
    });
    expect([...history.getContentChats('trigger', updated)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
    const completed = await runAsRunOfPlan('t-open', async () => {
      expect(await taskUpdateTool.handler({ task_id: 't-closed', status: 'completed' }, agent(OWNER_PRINCIPAL, 'c-run'))).toContain('Words of t-closed');
      return createdId(await after('After a completion'), 'After a completion');
    });
    expect([...history.getContentChats('trigger', completed)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
  });

  it('refuses a change in a run whose plans cannot be judged before it writes, so the plan stays as it was', async () => {
    const blind = agent(OWNER_PRINCIPAL, 'c-run');
    blind.toolContext.runHistory = null;
    const out = await runAsRunOfPlan('t-open', () => taskUpdateTool.handler({ task_id: 't-closed', schedule: '0 10 * * 1' }, blind));
    expect(out).toMatch(/cannot be judged/);
    expect(history.getTrigger('t-closed')?.schedule_cron).toBe('0 9 * * 1');
    const done = await runAsRunOfPlan('t-open', () => taskUpdateTool.handler({ task_id: 't-closed', status: 'completed' }, blind));
    expect(done).toMatch(/cannot be judged/);
    expect(history.getTrigger('t-closed')?.status).not.toBe('completed');
  });

  it('records the chat alone for a write outside a plan\'s run', async () => {
    const id = createdId(await writeIn(undefined, 'Written in a chat', 'c-run'), 'Written in a chat');
    expect(history.getContentChats('trigger', id)).toEqual(['c-run']);
  });

  it('refuses the write when the plan the run belongs to cannot be read, and creates nothing', async () => {
    const before = history.getTriggers().length;
    const out = await writeIn('t-gone', 'Written by a lost run', 'c-run').catch((e: unknown) => `threw: ${String(e)}`);
    expect(out).toMatch(/cannot be read/);
    expect(history.getTriggers()).toHaveLength(before);
  });

  it('records the chats on a to-do assigned to lynox, which is a plan, in a run and outside one', async () => {
    const inRun = await runAsRunOfPlan('t-closed', () => taskCreateTool.handler({ title: 'Assigned in the run', description: 'do it', assignee: 'lynox' }, agent(OWNER_PRINCIPAL, 'c-run')));
    expect(inRun).toContain('Assigned in the run');
    const id = history.getTriggers().find((t) => t.title === 'Assigned in the run')?.id ?? '';
    expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-owner-closed', 'c-run']);
    expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain(`${id} ${NOTICE}`);
    await taskCreateTool.handler({ title: 'Assigned in a chat', description: 'do it', assignee: 'lynox' }, agent(OWNER_PRINCIPAL, 'c-run'));
    const chatId = history.getTriggers().find((t) => t.title === 'Assigned in a chat')?.id ?? '';
    expect(history.getContentChats('trigger', chatId)).toEqual(['c-run']);
    const lost = await runAsRunOfPlan('t-gone', () => taskCreateTool.handler({ title: 'Assigned in a lost run', assignee: 'lynox' }, agent(OWNER_PRINCIPAL, 'c-run')))
      .catch((e: unknown) => `threw: ${String(e)}`);
    expect(lost).toMatch(/cannot be read/);
    expect(history.getTriggers().some((t) => t.title === 'Assigned in a lost run')).toBe(false);
  });

  it('CONTROL: still files a to-do and a change that leaves a plan\'s words as they are, in a run whose plan cannot be read', async () => {
    const todo = await runAsRunOfPlan('t-gone', () => taskCreateTool.handler({ title: 'Follow up' }, agent(OWNER_PRINCIPAL, 'c-run')));
    expect(todo).toContain('Created');
    const moved = await runAsRunOfPlan('t-gone', () => taskUpdateTool.handler({ task_id: 't-open', schedule: '0 10 * * 1' }, agent(OWNER_PRINCIPAL, 'c-run')));
    expect(moved).toContain('Task updated');
    const todoId = history.getDb().prepare('SELECT id FROM tasks WHERE title = ?').pluck().get('Follow up') as string | undefined;
    if (todoId === undefined) throw new Error('no to-do filed');
    expect(await runAsRunOfPlan('t-gone', () => taskUpdateTool.handler({ task_id: todoId, title: 'Follow up later' }, agent(OWNER_PRINCIPAL, 'c-run')))).toContain('Task updated');
    // A rewrite of the words is refused.
    const renamed = await runAsRunOfPlan('t-gone', () => taskUpdateTool.handler({ task_id: 't-open', title: 'Renamed' }, agent(OWNER_PRINCIPAL, 'c-run')))
      .catch((e: unknown) => `threw: ${String(e)}`);
    expect(renamed).toMatch(/cannot be read/);
    expect(history.getTriggers().find((t) => t.id === 't-open')?.title).toBe('Words of t-open');
  });

  describe('a workflow run the run of a plan reads with diagnose_workflow_run', () => {
    beforeEach(() => {
      // Started from a chat the reader may not read.
      history.insertPipelineRun({ id: 'r-closed-chat', manifestName: 'Run from the closed chat', status: 'failed', manifestJson: '{}', error: 'step one threw', originThreadId: 'c-owner-closed' });
      // Started from an open chat, of a saved workflow a chat the reader may not read wrote.
      history.insertPlannedPipeline({ id: 'wf-closed', name: 'Workflow from the closed chat', goal: '', steps: [{ id: 'write', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-12-01T00:00:00.000Z', template: true }, null, undefined, 'c-owner-closed');
      history.insertPipelineRun({ id: 'r-closed-workflow', manifestName: 'Workflow from the closed chat', status: 'failed', manifestJson: '{}', error: 'step one threw', workflowId: 'wf-closed', originThreadId: 'c-open' });
      // Started from an open chat, of no workflow.
      history.insertPipelineRun({ id: 'r-open', manifestName: 'Run from the open chat', status: 'failed', manifestJson: '{}', error: 'step one threw', originThreadId: 'c-open' });
      // Nested under the run of wf-closed, from an open chat, with no workflow of its own.
      history.insertPipelineRun({ id: 'r-nested', manifestName: 'Inner step', status: 'failed', manifestJson: '{}', error: 'inner step threw', parentRunId: 'r-closed-workflow', originThreadId: 'c-open' });
      // Under a parent run that is not recorded: its workflows cannot be found.
      history.insertPipelineRun({ id: 'r-orphan', manifestName: 'Inner step', status: 'failed', manifestJson: '{}', error: 'step one threw', parentRunId: 'a-run-not-recorded' });
    });
    /** In the run of `planId` (or outside one), diagnoses `runId` as the owner, then writes a plan with `title`. */
    const diagnoseThenWrite = (planId: string | undefined, runId: string, title: string): Promise<{ read: string; id: string }> => {
      const run = async (): Promise<{ read: string; id: string }> => {
        const read = await diagnoseWorkflowTool.handler({ run_id: runId }, agent(OWNER_PRINCIPAL, 'c-run'));
        const out = await taskCreateTool.handler({ title, description: 'What the run read, copied', schedule: '0 9 * * 2' }, agent(OWNER_PRINCIPAL, 'c-run'));
        return { read, id: createdId(out, title) };
      };
      return planId === undefined ? run() : runAsRunOfPlan(planId, run);
    };

    it('hides the plan an open plan\'s run writes after reading a run from a chat the reader may not read, from that reader; the owner reads it whole', async () => {
      const { read, id } = await diagnoseThenWrite('t-open', 'r-closed-chat', 'Written after the closed run');
      expect(read).toContain('step one threw');
      expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
      const ida = lineOf(await taskListTool.handler({}, agent(IDA)), id);
      expect(ida).toContain(`${id} ${NOTICE}`);
      expect(ida).not.toContain('Written after the closed run');
      expect(lineOf(await taskListTool.handler({}, agent(OWNER_PRINCIPAL)), id)).toContain('Written after the closed run');
    });

    it('hides it too for a run from an open chat of a workflow a chat the reader may not read wrote', async () => {
      const { read, id } = await diagnoseThenWrite('t-open', 'r-closed-workflow', 'Written after the closed workflow');
      expect(read).toContain('step one threw');
      expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
      expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain(`${id} ${NOTICE}`);
      expect(lineOf(await taskListTool.handler({}, agent(OWNER_PRINCIPAL)), id)).toContain('Written after the closed workflow');
    });

    it('notes the run a start of its id names, not the start: the plan written after hides from the reader', async () => {
      const { read, id } = await diagnoseThenWrite('t-open', 'r-closed-wo', 'Written after the closed workflow, by a start of its id');
      expect(read).toContain('step one threw');
      expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
      expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain(`${id} ${NOTICE}`);
    });

    it('notes the chats of the workflow above a nested run, which has none of its own', async () => {
      const { read, id } = await diagnoseThenWrite('t-open', 'r-nested', 'Written after the nested run');
      expect(read).toContain('inner step threw');
      expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-owner-closed', 'c-run']);
      expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain(`${id} ${NOTICE}`);
    });

    it('CONTROL: notes only the open chat of a run from one, so the plan written after stays readable', async () => {
      const { id } = await diagnoseThenWrite('t-open', 'r-open', 'Written after the open run');
      expect([...history.getContentChats('trigger', id)].sort()).toEqual(['c-open', 'c-run']);
      expect(lineOf(await taskListTool.handler({}, agent(IDA)), id)).toContain('Written after the open run');
    });

    it('CONTROL: notes nothing outside a plan\'s run', async () => {
      const { read, id } = await diagnoseThenWrite(undefined, 'r-closed-chat', 'Written in a chat after the closed run');
      expect(read).toContain('step one threw');
      expect(history.getContentChats('trigger', id)).toEqual(['c-run']);
    });

    it('refuses the record in a run where the workflows of the run cannot be found, and gives it outside a run', async () => {
      const inRun = await runAsRunOfPlan('t-open', () => diagnoseWorkflowTool.handler({ run_id: 'r-orphan' }, agent(OWNER_PRINCIPAL, 'c-run')));
      expect(inRun).toBe(RUN_WORDS_UNNOTED);
      expect(await diagnoseWorkflowTool.handler({ run_id: 'r-orphan' }, agent(OWNER_PRINCIPAL, 'c-run'))).toContain('step one threw');
    });
  });
});

describe('sourceChatsOf', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;

  const agentOf = (thread?: string): Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'> => {
    const ctx = createToolContext({});
    ctx.runHistory = history;
    return { toolContext: ctx, ...(thread !== undefined ? { currentThreadId: thread } : {}) };
  };
  const workflow = (id: string, chat: string, template = false): void => {
    history.insertPlannedPipeline({
      id, name: `Workflow ${id}`, goal: 'g', steps: [{ id: 's1', task: 'do it' }], reasoning: '', estimatedCost: 0,
      createdAt: '2026-01-01T00:00:00.000Z', ...(template ? { template: true } : {}),
    }, OWNER_PRINCIPAL, undefined, chat);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-write-chats-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds, within the run of a plan that runs a saved workflow, the chats that wrote the workflow and those its runs started from', () => {
    workflow('wf-1', 'c-workflow');
    history.insertPipelineRun({ id: 'run-1', manifestName: 'Workflow wf-1', status: 'completed', manifestJson: '{}', workflowId: 'wf-1', originThreadId: 'c-started' });
    history.insertTrigger({
      id: 't-wf', title: 'Runs wf-1', source: 'cron', effect: 'run_workflow', pipelineId: 'wf-1',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: 'c-plan',
    });
    expect(runAsRunOfPlan('t-wf', () => sourceChatsOf(agentOf('c-run'))).sort()).toEqual(['c-plan', 'c-run', 'c-started', 'c-workflow']);
  });

  it('adds the chats that wrote a saved workflow, and leaves out those its runs started from, which the rule does not judge', () => {
    workflow('wf-t', 'c-template', true);
    history.insertPipelineRun({ id: 'run-t', manifestName: 'Workflow wf-t', status: 'completed', manifestJson: '{}', workflowId: 'wf-t', originThreadId: 'c-anyone' });
    history.insertTrigger({
      id: 't-tpl', title: 'Runs wf-t', source: 'cron', effect: 'run_workflow', pipelineId: 'wf-t',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: 'c-plan',
    });
    expect(history.getWorkflowOriginChats('wf-t')).toEqual(['c-anyone']);
    expect(runAsRunOfPlan('t-tpl', () => sourceChatsOf(agentOf())).sort()).toEqual(['c-plan', 'c-template']);
  });

  it('is the agent\'s chat alone outside a plan\'s run', () => {
    expect(sourceChatsOf(agentOf('c-run'))).toEqual(['c-run']);
    expect(sourceChatsOf(agentOf())).toEqual([]);
  });
});
