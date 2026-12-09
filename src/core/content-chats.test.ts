import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { TaskManager } from './task-manager.js';
import { readContentChats, recordContentChat } from './content-chats.js';
import { createToolContext } from './tool-context.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';
import { taskCreateTool, taskUpdateTool } from '../tools/builtin/task.js';
import { planTaskTool } from '../tools/builtin/plan-task.js';
import { _resetPipelineStore } from '../tools/builtin/pipeline.js';
import type { IAgent } from '../types/index.js';

vi.mock('./dag-planner.js', () => ({
  planDAG: vi.fn(),
  estimatePipelineCost: vi.fn().mockReturnValue({ steps: [], totalCostUsd: 0.02 }),
}));

/**
 * Which chats wrote into a saved plan or workflow (`content-chats.ts`): every write from a chat
 * adds the chat once, a write from no chat adds nothing, and deleting the row removes them.
 */

describe('the chats that wrote a plan or a workflow', () => {
  let dir: string;
  let engine: EngineDb;
  let history: RunHistory;
  let tm: TaskManager;
  const rows = (): unknown[] => engine.getDb().prepare('SELECT kind, row_id, thread_id FROM content_chats ORDER BY kind, row_id, thread_id').all();
  const workflow = (id: string, chat?: string, copiedFrom?: string): void => {
    history.insertPlannedPipeline({
      id, name: `Name of ${id}`, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
      createdAt: '2026-01-01T00:00:00.000Z', template: false,
    }, OWNER_PRINCIPAL, copiedFrom, chat);
  };
  const trigger = (id: string, chat?: string): void => {
    history.insertTrigger({
      id, title: `Plan ${id}`, source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      ...(chat !== undefined ? { contentChat: chat } : {}),
    });
  };
  const agent = (thread: { current?: string; origin?: string }): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.auditLog = testAuditLog().log;
    return {
      name: 't', model: 'm', memory: null, tools: [], onStream: null, toolContext: ctx, principal: OWNER_PRINCIPAL,
      ...(thread.current !== undefined ? { currentThreadId: thread.current } : {}),
      ...(thread.origin !== undefined ? { originThreadId: thread.origin } : {}),
    } as unknown as IAgent;
  };

  beforeEach(() => {
    _resetPipelineStore();
    dir = mkdtempSync(join(tmpdir(), 'lynox-content-chats-'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history = new RunHistory(join(dir, 'history.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
  });
  afterEach(() => {
    try { engine.close(); } catch { /* closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('the table', () => {
    it('exists, empty, on a database upgraded from the version before it', () => {
      const path = join(dir, 'old.db');
      new EngineDb(path, '').close();
      const raw = new Database(path);
      raw.exec('DROP TABLE content_chats; ALTER TABLE workflows DROP COLUMN created_untrusted; DELETE FROM schema_version WHERE version >= 86;');
      raw.close();
      const e = new EngineDb(path, '');
      try {
        expect((e.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(87);
        expect(e.getDb().prepare('SELECT * FROM content_chats').all()).toEqual([]);
      } finally {
        e.close();
      }
    });

    it('takes only a workflow or a trigger', () => {
      expect(() => engine.getDb().prepare("INSERT INTO content_chats (kind, row_id, thread_id) VALUES ('task', 'x', 'c')").run()).toThrow(/CHECK/);
    });

    it('records a chat once per row however often it writes, and no empty chat', () => {
      const db = engine.getDb();
      recordContentChat(db, 'trigger', 't1', 'c-1');
      recordContentChat(db, 'trigger', 't1', 'c-1');
      recordContentChat(db, 'trigger', 't1', undefined);
      recordContentChat(db, 'trigger', 't1', '');
      expect(rows()).toEqual([{ kind: 'trigger', row_id: 't1', thread_id: 'c-1' }]);
    });

    it('keeps a workflow\'s chats apart from those of a trigger under the same id', () => {
      const db = engine.getDb();
      recordContentChat(db, 'workflow', 'same', 'c-workflow');
      recordContentChat(db, 'trigger', 'same', 'c-trigger');
      expect(readContentChats(db, 'workflow', 'same')).toEqual(['c-workflow']);
      expect(readContentChats(db, 'trigger', 'same')).toEqual(['c-trigger']);
    });
  });

  describe('a workflow', () => {
    it('adds the chat of every save from a chat, once, and nothing for a save from no chat', () => {
      workflow('wf-1', 'c-a');
      workflow('wf-1', 'c-a');
      workflow('wf-1');
      expect(history.getContentChats('workflow', 'wf-1')).toEqual(['c-a']);
      workflow('wf-1', 'c-b');
      expect(history.getContentChats('workflow', 'wf-1')).toEqual(['c-a', 'c-b']);
      workflow('wf-2');
      expect(history.getContentChats('workflow', 'wf-2')).toEqual([]);
    });

    it('records a copy\'s chat under the copy\'s id, and leaves the source\'s chats with the source', () => {
      workflow('wf-src', 'c-src');
      workflow('wf-copy', 'c-copy', 'wf-src');
      expect(rows()).toEqual([
        { kind: 'workflow', row_id: 'wf-copy', thread_id: 'c-copy' },
        { kind: 'workflow', row_id: 'wf-src', thread_id: 'c-src' },
      ]);
    });

    it('removes its chats when it is deleted and when a one-shot ran it, and a new one under the same id starts without them', () => {
      workflow('wf-del', 'c-a');
      workflow('wf-ran', 'c-a');
      workflow('wf-keep', 'c-a');
      expect(history.deletePlannedPipeline('wf-del')).toBe(true);
      expect(history.markPipelineExecuted('wf-ran')).toBe(true);
      expect(rows()).toEqual([{ kind: 'workflow', row_id: 'wf-keep', thread_id: 'c-a' }]);
      workflow('wf-del');
      expect(history.getContentChats('workflow', 'wf-del')).toEqual([]);
    });
  });

  describe('a trigger', () => {
    it('records the chat it is created from, and nothing when created from no chat', () => {
      trigger('t-chat', 'c-a');
      trigger('t-none');
      expect(rows()).toEqual([{ kind: 'trigger', row_id: 't-chat', thread_id: 'c-a' }]);
    });

    it('adds the chat of an edit of its title or description, and nothing for another edit or one from no chat', () => {
      trigger('t-1', 'c-a');
      expect(history.updateTrigger('t-1', { scheduleCron: '0 10 * * 1', contentChat: 'c-sched' })).toBe(true);
      expect(history.updateTrigger('t-1', { title: 'New title' })).toBe(true);
      expect(history.getContentChats('trigger', 't-1')).toEqual(['c-a']);
      expect(history.updateTrigger('t-1', { description: 'New words', contentChat: 'c-b' })).toBe(true);
      expect(history.getContentChats('trigger', 't-1')).toEqual(['c-a', 'c-b']);
      // An edit of no row records nothing.
      expect(history.updateTrigger('t-missing', { title: 'x', contentChat: 'c-c' })).toBe(false);
      expect(history.getContentChats('trigger', 't-missing')).toEqual([]);
    });

    it('removes its chats when it is deleted, and a new one under the same id starts without them', () => {
      trigger('t-del', 'c-a');
      trigger('t-keep', 'c-a');
      expect(tm.deleteSchedule('t-del')).toBe(true);
      expect(rows()).toEqual([{ kind: 'trigger', row_id: 't-keep', thread_id: 'c-a' }]);
      trigger('t-del');
      expect(history.getContentChats('trigger', 't-del')).toEqual([]);
    });
  });

  describe('the tools that write from a chat', () => {
    it('task_create records the chat it runs in, and a sub-agent\'s chat it was spawned from', async () => {
      const out = await taskCreateTool.handler({ title: 'Weekly report', schedule: '0 9 * * 1', assignee: 'lynox' }, agent({ current: 'c-turn' }));
      expect(out).toContain('Scheduled task created');
      const spawned = await taskCreateTool.handler({ title: 'Daily check', schedule: '0 8 * * *', assignee: 'lynox' }, agent({ origin: 'c-parent' }));
      expect(spawned).toContain('Scheduled task created');
      expect((rows() as Array<{ kind: string; thread_id: string }>).map((r) => [r.kind, r.thread_id]).sort()).toEqual([['trigger', 'c-parent'], ['trigger', 'c-turn']]);
    });

    it('task_create from no chat records nothing', async () => {
      expect(await taskCreateTool.handler({ title: 'Weekly report', schedule: '0 9 * * 1', assignee: 'lynox' }, agent({}))).toContain('Scheduled task created');
      expect(rows()).toEqual([]);
    });

    it('task_update records the chat that rewrites the title, and not one that only moves the schedule', async () => {
      trigger('t-upd');
      expect(await taskUpdateTool.handler({ task_id: 't-upd', schedule: '0 7 * * *' }, agent({ current: 'c-sched' }))).toContain('Task updated');
      expect(rows()).toEqual([]);
      expect(await taskUpdateTool.handler({ task_id: 't-upd', title: 'Renamed' }, agent({ current: 'c-title' }))).toContain('Task updated');
      expect(rows()).toEqual([{ kind: 'trigger', row_id: 't-upd', thread_id: 'c-title' }]);
    });

    it('plan_task records the chat the workflow is planned in, and nothing from no chat', async () => {
      const planned = JSON.parse(await planTaskTool.handler({ summary: 'Planned here', phases: [{ name: 'One', steps: ['Do it'] }] }, { ...agent({ current: 'c-plan' }), promptUser: undefined } as IAgent)) as { workflow_id: string };
      expect(history.getContentChats('workflow', planned.workflow_id)).toEqual(['c-plan']);
      const chatless = JSON.parse(await planTaskTool.handler({ summary: 'Planned nowhere', phases: [{ name: 'One', steps: ['Do it'] }] }, { ...agent({}), promptUser: undefined } as IAgent)) as { workflow_id: string };
      expect(history.getContentChats('workflow', chatless.workflow_id)).toEqual([]);
    });

    it('plan_task keeps on the workflow what its chat had read, and nothing for a chat that read nothing', async () => {
      const plan = async (a: IAgent): Promise<string> => (JSON.parse(await planTaskTool.handler({ summary: 'Planned', phases: [{ name: 'One', steps: ['Do it'] }] }, { ...a, promptUser: undefined } as IAgent)) as { workflow_id: string }).workflow_id;
      expect(history.workflowTakenIn(await plan({ ...agent({ current: 'c-read' }), conversationLatch: { isSet: () => true } } as unknown as IAgent))).toBe('conversation');
      expect(history.workflowTakenIn(await plan(agent({ current: 'c-clean' })))).toBe('none');
    });

    it('every other tool that saves a workflow passes the chat it runs in', () => {
      // One call each, its arguments holding nested calls one level deep.
      const CALL = /insertPlannedPipeline\((?:[^()]|\([^()]*\))*\)/g;
      const src = (file: string): string => readFileSync(new URL(`../tools/builtin/${file}`, import.meta.url), 'utf8');
      // save_workflow, both ways: from an existing workflow and from what the session did.
      expect(src('process.ts').match(CALL)).toEqual([
        'insertPlannedPipeline(reusable, agent.principal, existing.id, chatThreadOf(agent), instructionTakenIn(agent, existing))',
        'insertPlannedPipeline(planned, agent.principal, undefined, chatThreadOf(agent), instructionTakenIn(agent))',
      ]);
      expect(src('import-workflow.ts').match(CALL)).toEqual(['insertPlannedPipeline(planned, agent.principal, undefined, chatThreadOf(agent), instructionTakenIn(agent))']);
      expect(src('update-workflow.ts').match(CALL)).toEqual(['insertPlannedPipeline(updated, agent.principal, undefined, chatThreadOf(agent), instructionTakenIn(agent))']);
    });
  });
});
