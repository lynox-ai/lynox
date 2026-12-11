import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL, type RequestPrincipal, principalFromTag } from './request-principal.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager, setPipelineModeLookup, deriveSourceEffect, BulkTriggerLockedError, ForeignTodoError, TodoHasForeignSubtasksError, TriggerTierUnsupportedError, InvalidDueDateError, admittedTriggerTier, TriggerFieldsNotCarriedError, WebhookTriggerScheduleError, SCHEDULED_TITLE_PREFIX, titleIsWorkflowName } from './task-manager.js';
import { TriggerStore } from './trigger-store.js';
import { stampFromRow } from './plan-stamp.js';
import { runAsHandRun } from './hand-run-door.js';
import { taskUpdateTool } from '../tools/builtin/task.js';
import type { IAgent } from '../types/index.js';
import type { TriggerRecord } from '../types/index.js';

describe('deriveSourceEffect (create-path → clean axes; migration-remap twin)', () => {
  // MUST agree with the engine.db v3 migration remap so a trigger CREATED post-slice
  // matches the same trigger MIGRATED from a legacy task_type row.
  it('backup → (cron, backup); reminder → (cron, notify) — the deterministic money-boundary', () => {
    expect(deriveSourceEffect({ taskType: 'backup', scheduleCron: '0 3 * * *' })).toEqual({ source: 'cron', effect: 'backup' });
    // even without a schedule string, backup/reminder are cron-scheduled built-ins:
    expect(deriveSourceEffect({ taskType: 'backup' })).toEqual({ source: 'cron', effect: 'backup' });
    expect(deriveSourceEffect({ taskType: 'reminder', nextRunAt: '2026-07-02T09:00:00Z' })).toEqual({ source: 'cron', effect: 'notify' });
  });

  it('a bound workflow → run_workflow; source from the condition', () => {
    expect(deriveSourceEffect({ taskType: 'pipeline', pipelineId: 'wf-1', scheduleCron: '0 9 * * *' })).toEqual({ source: 'cron', effect: 'run_workflow' });
    expect(deriveSourceEffect({ taskType: 'pipeline', pipelineId: 'wf-1', watchConfig: '{"url":"x"}' })).toEqual({ source: 'watch', effect: 'run_workflow' });
    expect(deriveSourceEffect({ taskType: 'pipeline', pipelineId: 'wf-1' })).toEqual({ source: 'manual', effect: 'run_workflow' });
  });

  it('watch → (watch, run_agent); scheduled agent → (cron, run_agent); bare → (manual, run_agent)', () => {
    expect(deriveSourceEffect({ taskType: 'watch', watchConfig: '{"url":"y"}' })).toEqual({ source: 'watch', effect: 'run_agent' });
    expect(deriveSourceEffect({ taskType: 'scheduled', scheduleCron: '0 8 * * *' })).toEqual({ source: 'cron', effect: 'run_agent' });
    expect(deriveSourceEffect({})).toEqual({ source: 'manual', effect: 'run_agent' });
    // an unknown taskType is a plain agent run, source from its firing shape:
    expect(deriveSourceEffect({ taskType: 'zzz' })).toEqual({ source: 'manual', effect: 'run_agent' });
  });
});

describe('admittedTriggerTier', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('drops a stored tier on a managed pool tier and keeps it everywhere else', () => {
    for (const tier of ['managed', 'managed_pro', 'managed_max']) {
      vi.stubEnv('LYNOX_BILLING_TIER', tier);
      expect(admittedTriggerTier('deep'), tier).toBeUndefined();
    }
    vi.stubEnv('LYNOX_BILLING_TIER', 'hosted');
    expect(admittedTriggerTier('deep')).toBe('deep');
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    expect(admittedTriggerTier('fast')).toBe('fast');
    expect(admittedTriggerTier(undefined)).toBeUndefined();
  });
});

describe('TaskManager', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-task-test-'));
    history = new RunHistory(join(dir, 'test.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
  });

  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('create', () => {
    it('should create a task with defaults', () => {
      const task = tm.create({ title: 'Test task' });
      expect(task.title).toBe('Test task');
      expect(task.status).toBe('open');
      expect(task.priority).toBe('medium');
      expect(task.scope_type).toBe('context');
      expect(task.id).toHaveLength(8);
    });

    it('should create a task with all fields', () => {
      const task = tm.create({
        title: 'Full task',
        description: 'A detailed task',
        priority: 'high',
        assignee: 'user',
        scopeType: 'context',
        scopeId: 'acme',
        dueDate: '2026-04-01',
        tags: ['design', 'urgent'],
      });
      expect(task.title).toBe('Full task');
      expect(task.description).toBe('A detailed task');
      expect(task.priority).toBe('high');
      expect(task.assignee).toBe('user');
      expect(task.scope_type).toBe('context');
      expect(task.scope_id).toBe('acme');
      expect(task.due_date).toBe('2026-04-01');
      expect(JSON.parse(task.tags!)).toEqual(['design', 'urgent']);
    });

    it('should create a task with lynox assignee', () => {
      const task = tm.create({ title: 'Agent work', assignee: 'lynox' });
      expect(task.assignee).toBe('lynox');
    });

    it('should create a task with custom assignee', () => {
      const task = tm.create({ title: 'Delegated', assignee: 'maria' });
      expect(task.assignee).toBe('maria');
    });

    it('should create a task with null assignee by default', () => {
      const task = tm.create({ title: 'Unassigned' });
      expect(task.assignee).toBeNull();
    });

    it('should validate parent task exists', () => {
      expect(() => tm.create({ title: 'Sub', parentTaskId: 'nonexistent' }))
        .toThrow('Parent task not found');
    });

    it('should create subtasks', () => {
      const parent = tm.create({ title: 'Parent' });
      const child = tm.create({ title: 'Child', parentTaskId: parent.id });
      expect(child.parent_task_id).toBe(parent.id);
    });

    it('should reject invalid priority', () => {
      expect(() => tm.create({ title: 'Bad', priority: 'extreme' as never }))
        .toThrow('Invalid priority');
    });

    it('should reject invalid date format', () => {
      expect(() => tm.create({ title: 'Bad', dueDate: '01-03-2026' }))
        .toThrow('Invalid due_date format');
    });

    it('update checks a due date as create does, and stores it unchanged', () => {
      const t = tm.create({ title: 'Due' });
      expect(() => tm.update(t.id, { dueDate: '2026-1x-01' })).toThrow(InvalidDueDateError);
      expect(tm.getTask(t.id)?.due_date ?? null).toBeNull();
      tm.update(t.id, { dueDate: '2026-11-01' });
      expect(tm.getTask(t.id)?.due_date).toBe('2026-11-01');
    });
  });

  describe('createWatch — interval floor', () => {
    it('floors a sub-minute interval to 1 minute (tick granularity)', () => {
      const task = tm.createWatch({
        title: 'Hammer watch',
        watchUrl: 'https://example.com',
        watchIntervalMinutes: 0.1, // ~6s — a direct caller bypassing the tool's 5min floor
      });
      const cfg = JSON.parse(task.watch_config!) as { interval_minutes: number };
      expect(cfg.interval_minutes).toBe(1);
      // next_run_at must be at least a full minute out, never sub-tick.
      const delta = new Date(task.next_run_at!).getTime() - Date.now();
      expect(delta).toBeGreaterThanOrEqual(59_000);
    });

    it('leaves a normal interval unchanged', () => {
      const task = tm.createWatch({
        title: 'Hourly watch',
        watchUrl: 'https://example.com',
        watchIntervalMinutes: 60,
      });
      const cfg = JSON.parse(task.watch_config!) as { interval_minutes: number };
      expect(cfg.interval_minutes).toBe(60);
    });
  });

  describe('complete', () => {
    it('should complete a task', () => {
      const task = tm.create({ title: 'To complete' });
      const done = tm.complete(task.id);
      expect(done?.status).toBe('completed');
      expect(done?.completed_at).toBeTruthy();
    });

    it('should complete subtasks too', () => {
      const parent = tm.create({ title: 'Parent' });
      const child = tm.create({ title: 'Child', parentTaskId: parent.id });
      tm.complete(parent.id);
      const updatedChild = history.getTask(child.id);
      expect(updatedChild?.status).toBe('completed');
    });

    it('should return undefined for missing task', () => {
      expect(tm.complete('nope')).toBeUndefined();
    });
  });

  describe('reopen', () => {
    it('should reopen a completed task', () => {
      const task = tm.create({ title: 'Reopen me' });
      tm.complete(task.id);
      const reopened = tm.reopen(task.id);
      expect(reopened?.status).toBe('open');
      expect(reopened?.completed_at).toBeNull();
    });
  });

  describe('update', () => {
    it('stores the grant of the writer of a new text only from the principal that is that writer', () => {
      const a: RequestPrincipal = { kind: 'mandate', email: 'a@x.ch', mandateId: 'gA' };
      const t = tm.create({ title: 'Plan', scheduleCron: '0 9 * * 1', createdBy: 'mandate:a@x.ch', createdMandateId: 'gA' });
      const grant = (): unknown => (engine.getDb().prepare('SELECT text_by_mandate_id AS g FROM triggers WHERE id = ?').get(t.id) as { g: unknown }).g;
      tm.update(t.id, { title: 'Plan 2', textBy: 'mandate:a@x.ch' }, undefined, a);
      expect(grant()).toBe('gA');
      tm.update(t.id, { title: 'Plan 3', textBy: 'mandate:b@x.ch' }, undefined, a);
      expect(grant(), 'a writer the principal is not gets no grant of the principal').toBeNull();
      tm.update(t.id, { title: 'Plan 4', textBy: 'mandate:a@x.ch' });
      expect(grant(), 'no principal, no grant').toBeNull();
    });

    it('should update fields', () => {
      const task = tm.create({ title: 'Original' });
      const updated = tm.update(task.id, { title: 'Changed', priority: 'urgent' });
      expect(updated?.title).toBe('Changed');
      expect(updated?.priority).toBe('urgent');
    });

    it('should update assignee', () => {
      const task = tm.create({ title: 'Reassign me' });
      const updated = tm.update(task.id, { assignee: 'lynox' });
      expect(updated?.assignee).toBe('lynox');
    });

    it('should clear assignee with empty string', () => {
      const task = tm.create({ title: 'Clear me', assignee: 'user' });
      const updated = tm.update(task.id, { assignee: '' });
      expect(updated?.assignee).toBeNull();
    });

    it('should set completed_at when status changes to completed', () => {
      const task = tm.create({ title: 'Will complete' });
      const updated = tm.update(task.id, { status: 'completed' });
      expect(updated?.status).toBe('completed');
      expect(updated?.completed_at).toBeTruthy();
    });

    it('should clear completed_at when reopening via update', () => {
      const task = tm.create({ title: 'Will reopen' });
      tm.update(task.id, { status: 'completed' });
      const reopened = tm.update(task.id, { status: 'open' });
      expect(reopened?.completed_at).toBeNull();
    });

    it('should return undefined for missing task', () => {
      expect(tm.update('nope', { title: 'x' })).toBeUndefined();
    });

    it('sets, and with an empty value or null clears, a trigger\'s model tier', () => {
      const trigger = tm.create({ title: 'Nightly', taskType: 'scheduled', scheduleCron: '0 9 * * *' });
      expect(tm.getTrigger(trigger.id)?.model_tier).toBeUndefined();
      expect(tm.update(trigger.id, { modelTier: 'deep' })?.model_tier).toBe('deep');
      expect(tm.update(trigger.id, { modelTier: '' })?.model_tier).toBeUndefined();
      tm.update(trigger.id, { modelTier: 'fast' });
      expect(tm.update(trigger.id, { modelTier: null })?.model_tier).toBeUndefined();
    });

    it('refuses a tier on a trigger whose runs use no agent, and still lets it be cleared', () => {
      const reminder = tm.create({ title: 'Ping', taskType: 'reminder', scheduleCron: '0 9 * * *' });
      expect(tm.getTrigger(reminder.id)?.effect).toBe('notify');
      expect(() => tm.update(reminder.id, { modelTier: 'deep' })).toThrow(TriggerTierUnsupportedError);
      expect(tm.getTrigger(reminder.id)?.model_tier).toBeUndefined();
      expect(tm.update(reminder.id, { modelTier: null })?.model_tier).toBeUndefined();
    });

    it('calls the hook before the write only once every check passed: not for a refused tier, schedule on a webhook, cron, status, or fields a plan does not carry', () => {
      const hook = vi.fn();
      const reminder = tm.create({ title: 'Ping', taskType: 'reminder', scheduleCron: '0 9 * * *' });
      expect(() => tm.update(reminder.id, { modelTier: 'deep' }, undefined, undefined, hook)).toThrow(TriggerTierUnsupportedError);
      history.insertTrigger({ id: 'wh-hook', title: 'On delivery', source: 'webhook', effect: 'run_agent' });
      expect(() => tm.update('wh-hook', { scheduleCron: '0 9 * * *' }, undefined, undefined, hook)).toThrow(WebhookTriggerScheduleError);
      expect(() => tm.update(reminder.id, { scheduleCron: 'every now and then' }, undefined, undefined, hook)).toThrow('Invalid schedule');
      expect(() => tm.update(reminder.id, { status: 'done' as never }, undefined, undefined, hook)).toThrow('Invalid status');
      expect(() => tm.update(reminder.id, { priority: 'high' }, undefined, undefined, hook)).toThrow(TriggerFieldsNotCarriedError);
      expect(hook).not.toHaveBeenCalled();
    });

    it('tells the model a webhook plan takes no run time or schedule, where it names what a plan can change', () => {
      history.insertTrigger({ id: 'wh-fields', title: 'On delivery', source: 'webhook', effect: 'run_agent' });
      const reminder = tm.create({ title: 'Ping', taskType: 'reminder', scheduleCron: '0 9 * * *' });
      const refusalOf = (id: string): TriggerFieldsNotCarriedError => {
        try { tm.update(id, { priority: 'high' }); } catch (err: unknown) { if (err instanceof TriggerFieldsNotCarriedError) return err; }
        throw new Error('not refused');
      };
      expect(refusalOf('wh-fields').forModel).toContain('A scheduled plan can change title, description, status, assignee. ');
      expect(refusalOf(reminder.id).forModel).toContain('A scheduled plan can change title, description, status, assignee, run_at, schedule. ');
      // The API's sentence is the same for both.
      expect(refusalOf('wh-fields').message).toBe(refusalOf(reminder.id).message);
    });

    it('calls the hook while the stored row is still unchanged, and a hook that throws leaves it so', () => {
      const reminder = tm.create({ title: 'Ping', taskType: 'reminder', scheduleCron: '0 9 * * *' });
      // What the hook reads is the stored row at that moment, not the trigger it was handed.
      const seen: Array<[string | undefined, string | undefined]> = [];
      const hook = vi.fn(() => { const row = tm.getTrigger(reminder.id); seen.push([row?.title, row?.status]); });
      tm.update(reminder.id, { title: 'Ping, daily' }, undefined, undefined, hook);
      tm.complete(reminder.id, undefined, undefined, hook);
      expect(seen).toEqual([['Ping', 'open'], ['Ping, daily', 'open']]);
      expect(tm.getTrigger(reminder.id)).toMatchObject({ title: 'Ping, daily', status: 'completed' });
      const other = tm.create({ title: 'Pong', taskType: 'reminder', scheduleCron: '0 9 * * *' });
      const fails = (): void => { throw new Error('mark failed'); };
      expect(() => tm.update(other.id, { title: 'Pong, daily' }, undefined, undefined, fails)).toThrow('mark failed');
      expect(() => tm.complete(other.id, undefined, undefined, fails)).toThrow('mark failed');
      expect(tm.getTrigger(other.id)).toMatchObject({ title: 'Pong', status: 'open' });
    });

    it('refuses a model tier it does not know, legacy aliases included', () => {
      const trigger = tm.create({ title: 'Nightly', taskType: 'scheduled', scheduleCron: '0 9 * * *' });
      expect(() => tm.update(trigger.id, { modelTier: 'opus' as never })).toThrow('Invalid model_tier');
      expect(tm.getTrigger(trigger.id)?.model_tier).toBeUndefined();
    });

    it('should reject invalid status', () => {
      const task = tm.create({ title: 'Test' });
      expect(() => tm.update(task.id, { status: 'invalid' as never }))
        .toThrow('Invalid status');
    });

    // Sub-agents carry their parent's activeScopes; without an atomic
    // scope guard, a sub-agent in scope A could mutate a task in scope B
    // just by guessing a short id-prefix. The scopeFilter folds the
    // ownership check into the same SQL WHERE as the UPDATE so check +
    // mutation commit atomically.
    describe('scope filter', () => {
      it('refuses update when task scope is outside the filter', () => {
        const taskInA = tm.create({ title: 'A-side', scopeType: 'client', scopeId: 'acme' });
        const result = tm.update(
          taskInA.id,
          { title: 'pwned' },
          [{ type: 'client', id: 'other' }],
        );
        expect(result).toBeUndefined();
        // The row must remain untouched (no half-mutated state from a
        // cross-scope write).
        const row = history.getTask(taskInA.id);
        expect(row?.title).toBe('A-side');
      });

      it('allows update when task scope matches the filter', () => {
        const task = tm.create({ title: 'A-side', scopeType: 'client', scopeId: 'acme' });
        const updated = tm.update(
          task.id,
          { title: 'changed' },
          [{ type: 'client', id: 'acme' }],
        );
        expect(updated?.title).toBe('changed');
      });

      it('refuses complete when task scope is outside the filter', () => {
        const task = tm.create({ title: 'A-side', scopeType: 'client', scopeId: 'acme' });
        const result = tm.complete(task.id, [{ type: 'client', id: 'other' }]);
        expect(result).toBeUndefined();
        const row = history.getTask(task.id);
        expect(row?.status).toBe('open');
      });

      it('allows complete when task scope matches the filter', () => {
        const task = tm.create({ title: 'A-side', scopeType: 'client', scopeId: 'acme' });
        const done = tm.complete(task.id, [{ type: 'client', id: 'acme' }]);
        expect(done?.status).toBe('completed');
      });

      it('treats empty scopeFilter as no filter (single-user installs)', () => {
        const task = tm.create({ title: 'no-scope', scopeType: 'client', scopeId: 'acme' });
        const updated = tm.update(task.id, { title: 'changed' }, []);
        expect(updated?.title).toBe('changed');
      });

      it('matches when any of multiple active scopes covers the task', () => {
        const taskA = tm.create({ title: 'in A', scopeType: 'client', scopeId: 'acme' });
        const taskB = tm.create({ title: 'in B', scopeType: 'project', scopeId: 'site' });
        const filter = [
          { type: 'client', id: 'acme' },
          { type: 'project', id: 'site' },
        ];
        expect(tm.update(taskA.id, { title: 'a2' }, filter)?.title).toBe('a2');
        expect(tm.update(taskB.id, { title: 'b2' }, filter)?.title).toBe('b2');
      });
    });
  });

  describe('list', () => {
    it('should list all tasks', () => {
      tm.create({ title: 'A' });
      tm.create({ title: 'B' });
      const all = tm.list();
      expect(all).toHaveLength(2);
    });

    it('should filter by status', () => {
      tm.create({ title: 'Open' });
      const task = tm.create({ title: 'Done' });
      tm.complete(task.id);
      expect(tm.list({ status: 'open' })).toHaveLength(1);
      expect(tm.list({ status: 'completed' })).toHaveLength(1);
    });

    it('should filter by scope', () => {
      tm.create({ title: 'Context task', scopeType: 'context', scopeId: 'acme' });
      tm.create({ title: 'User task', scopeType: 'user', scopeId: 'xyz' });
      const results = tm.list({ scope: { type: 'context', id: 'acme' } });
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Context task');
    });

    it('should filter by assignee', () => {
      tm.create({ title: 'My task', assignee: 'user' });
      tm.create({ title: 'Agent task', assignee: 'lynox' });
      tm.create({ title: 'Unassigned' });
      // Post-v42 split: a USER-TODO (`tasks` table) is anything NOT routed to
      // the `triggers` table. assignee='user' and the unassigned row are TODOs;
      // assignee='lynox' is an AGENT-TRIGGER (it auto-fires), so it lands in
      // `triggers` and `tm.list` (the TODO query) no longer sees it.
      const userTasks = tm.list({ assignee: 'user' });
      expect(userTasks).toHaveLength(1);
      expect(userTasks[0]!.title).toBe('My task');
      // The lynox row is now a trigger — query the trigger side.
      expect(tm.list({ assignee: 'lynox' })).toHaveLength(0);
      const lynoxTriggers = tm.listTriggers();
      expect(lynoxTriggers).toHaveLength(1);
      expect(lynoxTriggers[0]!.title).toBe('Agent task');
    });
  });

  describe('getAssignedToLynox', () => {
    it('should return open tasks assigned to lynox', () => {
      tm.create({ title: 'Agent task 1', assignee: 'lynox' });
      tm.create({ title: 'Agent task 2', assignee: 'lynox' });
      tm.create({ title: 'User task', assignee: 'user' });
      const tasks = tm.getAssignedToLynox();
      expect(tasks).toHaveLength(2);
    });

    it('should exclude completed tasks', () => {
      const task = tm.create({ title: 'Done agent task', assignee: 'lynox' });
      tm.complete(task.id);
      tm.create({ title: 'Open agent task', assignee: 'lynox' });
      const tasks = tm.getAssignedToLynox();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.title).toBe('Open agent task');
    });

    it('should filter by scopes', () => {
      tm.create({ title: 'Context task', assignee: 'lynox', scopeType: 'context', scopeId: 'acme' });
      tm.create({ title: 'User task', assignee: 'lynox', scopeType: 'user', scopeId: 'xyz' });
      const tasks = tm.getAssignedToLynox([{ type: 'context', id: 'acme' }]);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.title).toBe('Context task');
    });
  });

  describe('getWeekSummary', () => {
    it('should categorize tasks correctly', () => {
      const today = new Date().toISOString().slice(0, 10);
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

      tm.create({ title: 'Overdue', dueDate: yesterday });
      tm.create({ title: 'Due today', dueDate: today });
      tm.create({ title: 'Due tomorrow', dueDate: tomorrow });
      const inProg = tm.create({ title: 'In progress' });
      tm.update(inProg.id, { status: 'in_progress' });

      const summary = tm.getWeekSummary();
      expect(summary.overdue).toHaveLength(1);
      expect(summary.dueToday).toHaveLength(1);
      expect(summary.inProgress).toHaveLength(1);
    });
  });

  describe('getBriefingSummary', () => {
    it('should return empty string when no tasks', () => {
      expect(tm.getBriefingSummary()).toBe('');
    });

    it('should include task_overview tags', () => {
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      tm.create({ title: 'Overdue task', dueDate: yesterday, priority: 'high' });
      const briefing = tm.getBriefingSummary();
      expect(briefing).toContain('<task_overview>');
      expect(briefing).toContain('</task_overview>');
      expect(briefing).toContain('overdue');
      expect(briefing).toContain('Overdue task');
    });

    it('should highlight lynox-assigned tasks', () => {
      tm.create({ title: 'Agent work', assignee: 'lynox' });
      const briefing = tm.getBriefingSummary();
      expect(briefing).toContain('assigned to you');
      expect(briefing).toContain('Agent work');
      expect(briefing).toContain('assigned to lynox');
    });

    it('should show assignee on overdue tasks', () => {
      // Post-v42 split: only USER-TODOs have a `due_date` (the overdue concept).
      // A non-lynox assignee keeps the row in the `tasks` table so it can be
      // overdue AND carry a visible assignee tag. (assignee='lynox' would route
      // it to `triggers`, which have no due_date and so are never "overdue".)
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      tm.create({ title: 'Overdue delegated', dueDate: yesterday, assignee: 'maria' });
      const briefing = tm.getBriefingSummary();
      expect(briefing).toContain('[maria]');
    });
  });

  describe('getUpcomingDeadlines', () => {
    it('should return tasks due within N days', () => {
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const farFuture = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      tm.create({ title: 'Soon', dueDate: tomorrow });
      tm.create({ title: 'Later', dueDate: farFuture });
      const upcoming = tm.getUpcomingDeadlines(undefined, 3);
      expect(upcoming).toHaveLength(1);
      expect(upcoming[0]!.title).toBe('Soon');
    });
  });

  describe('RunHistory CRUD', () => {
    it('should delete task and subtasks', () => {
      const parent = tm.create({ title: 'Parent' });
      tm.create({ title: 'Child', parentTaskId: parent.id });
      history.deleteTask(parent.id);
      expect(history.getTask(parent.id)).toBeUndefined();
      expect(history.getTasks({ parentTaskId: parent.id })).toHaveLength(0);
    });

    it('should get task by prefix', () => {
      const task = tm.create({ title: 'Prefix test' });
      const found = history.getTask(task.id.slice(0, 4));
      expect(found?.title).toBe('Prefix test');
    });

    it('should order by priority', () => {
      tm.create({ title: 'Low', priority: 'low' });
      tm.create({ title: 'Urgent', priority: 'urgent' });
      tm.create({ title: 'Medium' });
      const tasks = history.getTasks();
      expect(tasks[0]!.priority).toBe('urgent');
      expect(tasks[tasks.length - 1]!.priority).toBe('low');
    });
  });

  describe('scheduler refusal of non-autonomous pipelines', () => {
    afterEach(() => {
      setPipelineModeLookup(undefined);
    });

    it('rejects scheduling a cron task for an interactive pipeline', () => {
      setPipelineModeLookup(() => ({ mode: 'interactive', schedulable: false }));
      expect(() => tm.create({
        title: 'Daily run',
        pipelineId: 'pipe-1',
        scheduleCron: '0 9 * * *',
      })).toThrow(/only an 'autonomous' pipeline, or an interactive one whose only question tool is ask_user/);
    });

    it('accepts scheduling a cron task for an autonomous pipeline', () => {
      setPipelineModeLookup(() => ({ mode: 'autonomous', schedulable: true }));
      const task = tm.create({
        title: 'Daily run',
        pipelineId: 'pipe-1',
        scheduleCron: '0 9 * * *',
      });
      expect(task.title).toBe('Daily run');
      expect(task.schedule_cron).toBe('0 9 * * *');
    });

    it('accepts scheduling an interactive pipeline whose only question tool is ask_user (PRD 3b-2 §4.3)', () => {
      setPipelineModeLookup(() => ({ mode: 'interactive', schedulable: true }));
      const task = tm.create({ title: 'Asks the owner', pipelineId: 'pipe-1', scheduleCron: '0 9 * * *' });
      expect(task.schedule_cron).toBe('0 9 * * *');
    });

    it('does not block when no lookup is wired (defensive default)', () => {
      setPipelineModeLookup(undefined);
      expect(() => tm.create({
        title: 'Daily run',
        pipelineId: 'pipe-1',
        scheduleCron: '0 9 * * *',
      })).not.toThrow();
    });

    it('does not block tasks without a schedule', () => {
      setPipelineModeLookup(() => ({ mode: 'interactive', schedulable: false }));
      expect(() => tm.create({ title: 'Manual', pipelineId: 'pipe-1', assignee: 'user' })).not.toThrow();
    });

    it('rejects interactive pipeline with explicit nextRunAt', () => {
      setPipelineModeLookup(() => ({ mode: 'interactive', schedulable: false }));
      expect(() => tm.create({
        title: 'Schedule once',
        pipelineId: 'pipe-1',
        nextRunAt: new Date(Date.now() + 60_000).toISOString(),
      })).toThrow(/'autonomous'/);
    });

    it('rejects interactive pipeline auto-triggered via assignee=lynox', () => {
      setPipelineModeLookup(() => ({ mode: 'interactive', schedulable: false }));
      // No schedule supplied, but assignee=lynox sets nextRunAt=now under the hood.
      expect(() => tm.create({
        title: 'Auto run',
        pipelineId: 'pipe-1',
        assignee: 'lynox',
      })).toThrow(/'autonomous'/);
    });
  });

  describe("recordTaskRun — a STOP is terminal for a one-shot and harmless to a schedule", () => {
    it('writes `stopped` for a stopped one-shot — not `open` forever, not `failed`, not `completed`', () => {
      const task = tm.create({ title: 'Long import', assignee: 'lynox' }) as TriggerRecord;
      expect(task.status).toBe('open');

      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');

      const after = tm.getTrigger(task.id)!;
      // ⛔ The state this replaces was neither: `status` stayed `open` while
      // `next_run_at` was cleared, so the row was never due again and never closed —
      // and `task_list` reads exactly that pair as a schedule the model should repair.
      // Then it was `completed`, which says the work was done; nobody did it.
      expect(after.status).toBe('stopped');
      expect(after.next_run_at ?? null).toBeNull();
      expect(after.last_run_status).toBe('stopped');
    });

    it('leaves a RECURRING trigger alone — a stopped run keeps the cron `open` and scheduled', () => {
      const task = tm.create({
        title: 'Nightly report', assignee: 'lynox', scheduleCron: '0 3 * * *',
      }) as TriggerRecord;
      expect(tm.getTrigger(task.id)!.status).toBe('open');

      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');

      const after = tm.getTrigger(task.id)!;
      // The cron branch derives `status` from the latest run so a silently-failing
      // schedule surfaces. A stop must not reach that: it would mark a healthy cron
      // broken because one of its runs was halted — nor give it the one-shot's word.
      expect(after.status).toBe('open');
      // The schedule moves on, which is what makes a stop a stop and not a pause.
      expect(after.next_run_at ?? '').not.toBe('');
      expect(after.last_run_status).toBe('stopped');
    });

    it('a stopped one-shot is ended like `completed`: a new time does not make it due, nor a reminder', () => {
      // confirmedAt so the consent gate is not what holds it back.
      const confirmed = tm.create({ title: 'Import', assignee: 'lynox', confirmedAt: '2026-06-01T00:00:00.000Z' });
      const unconfirmed = tm.create({ title: 'Import, unconfirmed', assignee: 'lynox' });
      expect(tm.getDueTriggers().some(t => t.id === confirmed.id)).toBe(true);
      expect(history.getAwaitingConsentUnreminded().some(t => t.id === unconfirmed.id)).toBe(true);

      for (const t of [confirmed, unconfirmed]) {
        tm.recordTaskRun(t.id, 'run aborted by its owner', 'stopped');
        // `task_update run_at=…` writes the time and leaves the status: on a `completed`
        // row it never fires, and a stopped one must not either.
        tm.update(t.id, { nextRunAt: '2026-06-02T00:00:00.000Z' });
        expect(tm.getTrigger(t.id)!.status).toBe('stopped');
      }

      expect(tm.getDueTriggers().some(t => t.id === confirmed.id)).toBe(false);
      expect(history.getAwaitingConsentUnreminded().some(t => t.id === unconfirmed.id)).toBe(false);
    });

    it('a failed run of a stopped one-shot is not reported as retrying', () => {
      const task = tm.create({ title: 'Import', assignee: 'lynox', maxRetries: 3 });
      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');

      // Run-now does not read the status, so a stopped row can run again by hand; its
      // backoff would never be picked up, so it must not be reported as one.
      expect(tm.recordTaskRun(task.id, 'boom', 'failed')).toBe(false);
      expect(tm.getTrigger(task.id)!.status).toBe('stopped');
    });

    it('the briefing does not propose a stopped one-shot as work', () => {
      const task = tm.create({ title: 'Run the import', assignee: 'lynox' });
      expect(tm.getAssignedToLynox().some(t => t.id === task.id)).toBe(true);

      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');

      // The briefing proposes active work; proposing a stopped one undoes the stop.
      expect(tm.getTrigger(task.id)!.status).toBe('stopped');
      expect(tm.getAssignedToLynox().some(t => t.id === task.id)).toBe(false);
    });

    it('nobody sets `stopped` by hand, not even on a trigger', () => {
      const task = tm.create({ title: 'Run the import', assignee: 'lynox' });
      expect(() => tm.update(task.id, { status: 'stopped' as never })).toThrow('Invalid status');
      expect(tm.getTrigger(task.id)!.status).toBe('open');
    });

    it('a stop after the owner completed the trigger leaves it `completed`', () => {
      const task = tm.create({ title: 'Run the import', assignee: 'lynox' });
      tm.complete(task.id);
      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');
      expect(tm.getTrigger(task.id)!.status).toBe('completed');
    });

    it('a stopped one-shot given a schedule later does not come back on a run of it, like a completed one', () => {
      const task = tm.create({ title: 'Run the import', assignee: 'lynox' });
      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');
      tm.update(task.id, { scheduleCron: '0 3 * * *' });
      // Run-now does not read the status; the cron branch must not reopen what the stop ended.
      tm.recordTaskRun(task.id, 'ok', 'success');
      expect(tm.getTrigger(task.id)!.status).toBe('stopped');
    });

    it('leaves a PARKED trigger `waiting` — only the sweep or its own un-park ends a wait', () => {
      const task = tm.create({ title: 'Asked a question', assignee: 'lynox' }) as TriggerRecord;
      history.updateTrigger(task.id, { status: 'waiting' });

      tm.recordTaskRun(task.id, 'run aborted by its owner', 'stopped');

      // Two causes withhold the status here and they must not cancel out: the new
      // terminal write for a stopped one-shot is excluded for `waiting` BY NAME, or a
      // stop would close a wait whose answer may still arrive.
      expect(tm.getTrigger(task.id)!.status).toBe('waiting');
      expect(tm.getTrigger(task.id)!.last_run_status).toBe('stopped');
    });
  });

  // A run that halted where its approval told it to waits for the owner; one the engine lost
  // did not finish. Each keeps its own word, and each is scheduled like the end it resembles.
  describe('recordTaskRun — a planned halt is scheduled like a stop, an interrupted run like a failure', () => {
    it('a halted one-shot is `completed` and not retried, whatever its retries say', () => {
      const task = tm.create({ title: 'Bulk run', assignee: 'lynox', maxRetries: 3 }) as TriggerRecord;

      const retrying = tm.recordTaskRun(task.id, 'Bulk run halted: the approved maximum number of targets is reached.', 'halted');

      const after = tm.getTrigger(task.id)!;
      expect(retrying).toBe(false);
      expect(after.status).toBe('completed');
      expect(after.next_run_at ?? null).toBeNull();
      expect(after.retry_count ?? 0).toBe(0);
      expect(after.last_run_status).toBe('halted');
    });

    it('a halted run leaves a recurring trigger\'s status alone', () => {
      const task = tm.create({ title: 'Nightly', assignee: 'lynox', scheduleCron: '0 3 * * *' }) as TriggerRecord;
      const before = tm.getTrigger(task.id)!;

      tm.recordTaskRun(task.id, 'halted as planned', 'halted');

      const after = tm.getTrigger(task.id)!;
      expect(after.status).toBe(before.status);
      expect(after.last_run_status).toBe('halted');
    });

    it('an interrupted one-shot with retries left is retried, exactly like a failure', () => {
      const task = tm.create({ title: 'Report', assignee: 'lynox', maxRetries: 3 }) as TriggerRecord;

      const retrying = tm.recordTaskRun(task.id, 'The engine stopped while this run was in progress.', 'interrupted');

      const after = tm.getTrigger(task.id)!;
      expect(retrying).toBe(true);
      expect(after.retry_count).toBe(1);
      expect(after.next_run_at ?? '').not.toBe('');
      expect(after.last_run_status).toBe('interrupted');
    });

    it('an interrupted one-shot without retries ends `failed`, its own word kept for the owner', () => {
      const task = tm.create({ title: 'Report', assignee: 'lynox' }) as TriggerRecord;

      tm.recordTaskRun(task.id, 'The engine stopped while this run was in progress.', 'interrupted');

      const after = tm.getTrigger(task.id)!;
      expect(after.status).toBe('failed');
      expect(after.next_run_at ?? null).toBeNull();
      expect(after.last_run_status).toBe('interrupted');
    });
  });

  describe('recordTaskRun — a run that never started is neither a success nor a failure', () => {
    it('a one-shot keeps its time and stays due, with no retry counted', () => {
      const at = '2026-06-15T09:00:00.000Z';
      const task = tm.create({ title: 'Report', assignee: 'lynox', nextRunAt: at, maxRetries: 3 }) as TriggerRecord;

      const retrying = tm.recordTaskRun(task.id, 'The daily limit is reached.', 'not_run');

      const after = tm.getTrigger(task.id)!;
      expect(retrying).toBe(false);
      expect(after.status).toBe('open');
      expect(after.next_run_at).toBe(at);
      expect(after.retry_count ?? 0).toBe(0);
      expect(after.last_run_status).toBe('not_run');
      expect(after.last_run_result).toBe('The daily limit is reached.');
    });

    it('a one-shot is due again at the time the caller names, unless its schedule is kept for another reason', () => {
      const at = '2026-06-15T09:00:00.000Z';
      const later = '2026-06-16T00:00:00.000Z';
      const task = tm.create({ title: 'Report', assignee: 'lynox', nextRunAt: at }) as TriggerRecord;
      tm.recordTaskRun(task.id, 'The daily limit is reached.', 'not_run', { retryAt: later });
      expect(tm.getTrigger(task.id)!.next_run_at).toBe(later);
      expect(tm.getTrigger(task.id)!.status).toBe('open');

      const kept = tm.create({ title: 'Report', assignee: 'lynox', nextRunAt: at }) as TriggerRecord;
      tm.recordTaskRun(kept.id, 'x', 'not_run', { keepSchedule: true, retryAt: later });
      expect(tm.getTrigger(kept.id)!.next_run_at).toBe(at);
    });

    it('a cron moves on to its next time and keeps its status', () => {
      const task = tm.create({ title: 'Nightly', assignee: 'lynox', scheduleCron: '0 3 * * *' }) as TriggerRecord;
      const before = tm.getTrigger(task.id)!;

      tm.recordTaskRun(task.id, 'The daily limit is reached.', 'not_run');

      const after = tm.getTrigger(task.id)!;
      expect(after.status).toBe('open');
      expect(after.status).toBe(before.status);
      expect(Date.parse(after.next_run_at ?? '')).toBeGreaterThan(Date.now());
      expect(after.last_run_status).toBe('not_run');
    });

    it('a failing cron that did not run is not marked failed again, nor reopened as if it ran', () => {
      const task = tm.create({ title: 'Nightly', assignee: 'lynox', scheduleCron: '0 3 * * *' }) as TriggerRecord;
      tm.recordTaskRun(task.id, 'boom', 'failed');
      expect(tm.getTrigger(task.id)!.status).toBe('failed');

      tm.recordTaskRun(task.id, 'The daily limit is reached.', 'not_run');

      expect(tm.getTrigger(task.id)!.status).toBe('failed');
    });

    it('a watch moves on to its next interval', () => {
      const task = tm.createWatch({ title: 'Watch', watchUrl: 'https://example.test', watchIntervalMinutes: 60 });

      tm.recordTaskRun(task.id, 'The daily limit is reached.', 'not_run');

      const after = tm.getTrigger(task.id)!;
      expect(after.next_run_at ?? '').not.toBe('');
      expect(Date.parse(after.next_run_at!)).toBeGreaterThan(Date.now() + 59 * 60_000);
      expect(after.last_run_status).toBe('not_run');
    });
  });

  // T1-2 regression — see PRD-HN-LAUNCH-HARDENING §3.
  describe('recordTaskRun — one-shot failure terminates the task', () => {
    it("marks a one-shot task 'failed' and clears next_run_at when it permanently fails with no retries", () => {
      // Simulate the WorkerLoop path: a task assigned to lynox is created
      // with assignee='lynox' which auto-sets next_run_at = now so the
      // worker picks it up immediately.
      const task = tm.create({ title: 'Bad shell command', assignee: 'lynox' }) as TriggerRecord;
      expect(task.next_run_at).toBeTruthy();
      expect(task.status).toBe('open');

      tm.recordTaskRun(task.id, 'permission denied', 'failed');

      // assignee='lynox' routes the row to the `triggers` table (it auto-fires),
      // so read it back via getTrigger — getTask only sees user-TODOs now.
      const after = tm.getTrigger(task.id);
      expect(after).toBeDefined();
      expect(after!.status).toBe('failed');
      // The crux: next_run_at must be cleared, otherwise getDueTriggers
      // would re-select the trigger every worker tick.
      expect(after!.next_run_at ?? null).toBeNull();
      // last_run_status preserves the actual outcome for the UI footer.
      expect(after!.last_run_status).toBe('failed');
    });

    it("treats a 'timeout' on a one-shot task the same as 'failed'", () => {
      const task = tm.create({ title: 'Slow command', assignee: 'lynox' });
      tm.recordTaskRun(task.id, 'execution exceeded budget', 'timeout');

      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('failed');
      expect(after!.next_run_at ?? null).toBeNull();
      expect(after!.last_run_status).toBe('timeout');
    });

    it('a failed one-shot task is no longer selected by getDueTriggers', () => {
      // confirmedAt so it's due (isolates recordTaskRun termination, not the
      // separate run_agent consent gate).
      const task = tm.create({ title: 'Bad task', assignee: 'lynox', confirmedAt: '2026-06-01T00:00:00.000Z' });
      // Pre-condition: the trigger is due.
      expect(tm.getDueTriggers().some(t => t.id === task.id)).toBe(true);

      tm.recordTaskRun(task.id, 'boom', 'failed');

      // Post-condition: the trigger is gone from the worker's queue.
      expect(tm.getDueTriggers().some(t => t.id === task.id)).toBe(false);
    });

    it('a failed one-shot task is no longer counted as assigned to lynox', () => {
      const task = tm.create({ title: 'Bad task', assignee: 'lynox' });
      expect(tm.getAssignedToLynox().some(t => t.id === task.id)).toBe(true);

      tm.recordTaskRun(task.id, 'boom', 'failed');

      expect(tm.getAssignedToLynox().some(t => t.id === task.id)).toBe(false);
    });

    it('a one-shot task with retries remaining still backs off — does NOT short-circuit to failed', () => {
      const task = tm.create({
        title: 'Flaky task',
        assignee: 'lynox',
        maxRetries: 3,
      });
      // The return value is what the worker reads to decide whether to report the failure.
      expect(tm.recordTaskRun(task.id, 'transient error', 'failed')).toBe(true);

      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('open');           // not failed yet
      expect(after!.retry_count).toBe(1);
      expect(after!.next_run_at).toBeTruthy();      // scheduled for retry
      // Backoff regression guard: a future-dated next_run_at means the
      // task waits; a past-dated value would re-introduce the tight loop.
      expect(new Date(after!.next_run_at!).getTime()).toBeGreaterThan(Date.now());
      expect(after!.last_run_status).toBe('failed');
    });

    it.each([
      ['completed', (id: string) => { tm.complete(id); }],
      ['disabled', (id: string) => { tm.setEnabled(id, false); }],
      ['parked', (id: string) => { history.updateTrigger(id, { status: 'waiting' }); }],
      ['marked failed', (id: string) => { history.updateTrigger(id, { status: 'failed' }); }],
    ] as const)('a one-shot with retries left that was %s during its run reports no retry, since it is not due', (_how, change) => {
      const task = tm.create({ title: 'Flaky task', assignee: 'lynox', maxRetries: 3 });
      change(task.id);
      expect(tm.recordTaskRun(task.id, 'transient error', 'failed')).toBe(false);
    });

    it('a run a non-owner started by hand gets no retry, whatever the trigger\'s retries say (§3.12 point 6)', () => {
      const task = tm.create({ title: 'Flaky task', assignee: 'lynox', maxRetries: 3 });
      expect(tm.recordTaskRun(task.id, 'transient error', 'failed', { noRetry: true })).toBe(false);
      const after = tm.getTrigger(task.id);
      expect(after!.retry_count).toBe(0);
      expect(after!.status).toBe('failed');
      expect(after!.next_run_at).toBeFalsy();
    });

    it('a recurring cron task that fails surfaces status=failed but keeps a future next_run_at', () => {
      // New semantic (replaces the pre-2026-05-23 "stays open"):
      //   - status='failed' so the UI can show the cron task is unhealthy
      //   - next_run_at is still set (cron schedule, not status, drives
      //     re-runs — getDueTriggers was widened to keep cron rows in the
      //     queue even when status='failed')
      //   - A subsequent successful run auto-recovers status to 'open'
      //     (see "auto-recovers" test below)
      setPipelineModeLookup(() => ({ mode: 'autonomous', schedulable: true }));
      const task = tm.createScheduled({
        title: 'Hourly check',
        scheduleCron: '0 * * * *',
      });
      tm.recordTaskRun(task.id, 'transient error', 'failed');

      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('failed');         // surface the failure
      // Stricter than toBeTruthy: ensure the rescheduled timestamp is
      // genuinely in the future, so a regression that re-emits a stale
      // backdated next_run_at would fail this test.
      expect(new Date(after!.next_run_at!).getTime()).toBeGreaterThan(Date.now() - 1000);
      expect(after!.last_run_status).toBe('failed');
      setPipelineModeLookup(undefined);
    });

    it('a cron task with status=timeout also surfaces status=failed', () => {
      // The derivation `status === 'success' ? 'open' : 'failed'` lumps
      // 'timeout' into 'failed' (a timed-out probe is unhealthy from the
      // operator's perspective). Guards a future "only 'failed' triggers
      // the flip" optimization that would mask timeouts.
      setPipelineModeLookup(() => ({ mode: 'autonomous', schedulable: true }));
      const task = tm.createScheduled({
        title: 'Hourly check',
        scheduleCron: '0 * * * *',
      });
      tm.recordTaskRun(task.id, 'timed out', 'timeout');
      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('failed');
      expect(after!.last_run_status).toBe('timeout');
      setPipelineModeLookup(undefined);
    });

    it('a cron task that fails twice in a row stays status=failed (no flap)', () => {
      // Steady-state guard: a future "only flip status on transition"
      // optimization would mask chronic failures. Two failures in a row
      // must keep status pinned at 'failed' (not flap open/failed).
      setPipelineModeLookup(() => ({ mode: 'autonomous', schedulable: true }));
      const task = tm.createScheduled({
        title: 'Hourly check',
        scheduleCron: '0 * * * *',
      });
      tm.recordTaskRun(task.id, 'boom 1', 'failed');
      expect(tm.getTrigger(task.id)!.status).toBe('failed');
      tm.recordTaskRun(task.id, 'boom 2', 'failed');
      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('failed');
      expect(after!.last_run_status).toBe('failed');
      setPipelineModeLookup(undefined);
    });

    it('a cron task with status=failed is STILL picked up by getDueTriggers (recurrence survives)', () => {
      // Regression guard: if the getDueTriggers SELECT ever reverts to
      // excluding all status='failed' rows, a single transient failure
      // would permanently freeze a weekly cron — the exact bug this
      // sprint fixes.
      setPipelineModeLookup(() => ({ mode: 'autonomous', schedulable: true }));
      const task = tm.createScheduled({
        title: 'Hourly check',
        scheduleCron: '0 * * * *',
        confirmedAt: '2026-06-01T00:00:00.000Z', // confirmed → due; isolates the recurrence SELECT, not consent
      });
      tm.recordTaskRun(task.id, 'boom', 'failed');
      expect(tm.getTrigger(task.id)!.status).toBe('failed');

      // Backdate next_run_at via the history layer (tm.update would also
      // wipe schedule_cron because of the "schedule fields move as a
      // pair" rule). The point of this test is the getDueTriggers SELECT
      // shape, not the manager API. Schedule fields live on the `triggers`
      // table now, so backdate via updateTrigger.
      history.updateTrigger(task.id, { nextRunAt: '2020-01-01T00:00:00.000Z' });
      const due = tm.getDueTriggers();
      expect(due.some(t => t.id === task.id)).toBe(true);
      setPipelineModeLookup(undefined);
    });

    it('a cron task auto-recovers status=open on the next successful run', () => {
      // Self-healing: failed → success flips status back without
      // operator intervention. Matches the "derived from latest run"
      // design choice (Approach A in the PR description).
      setPipelineModeLookup(() => ({ mode: 'autonomous', schedulable: true }));
      const task = tm.createScheduled({
        title: 'Hourly check',
        scheduleCron: '0 * * * *',
      });
      tm.recordTaskRun(task.id, 'transient error', 'failed');
      expect(tm.getTrigger(task.id)!.status).toBe('failed');

      tm.recordTaskRun(task.id, 'all good', 'success');
      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('open');           // auto-recovered
      expect(after!.last_run_status).toBe('success');
      expect(after!.next_run_at).toBeTruthy();      // still scheduled
      setPipelineModeLookup(undefined);
    });

    it('a successful one-shot task is still marked completed (pre-existing happy path)', () => {
      const task = tm.create({ title: 'Good task', assignee: 'lynox' });
      tm.recordTaskRun(task.id, 'ok', 'success');

      const after = tm.getTrigger(task.id);
      expect(after!.status).toBe('completed');
      expect(after!.last_run_status).toBe('success');
    });
  });

  describe('Slice B2: scheduled-workflow params + kill-switch', () => {
    afterEach(() => setPipelineModeLookup(undefined));

    it('createPipelineTask round-trips the stored param values', () => {
      // The referenced workflow must exist in engine.db so the trigger's FK
      // (target_workflow_id → workflows) resolves — a pipeline trigger always
      // points at a saved workflow (created before it is scheduled).
      history.insertPlannedPipeline({
        id: 'wf-1', name: 'Monthly report', goal: 'report', steps: [],
        reasoning: '', estimatedCost: 0, createdAt: '2026-07-01T00:00:00.000Z', template: true,
      }, null);
      const task = tm.createPipelineTask({
        title: 'Monthly report',
        pipelineId: 'wf-1',
        scheduleCron: '0 9 1 * *',
        pipelineParams: JSON.stringify({ month: '2026-06' }),
      });
      // createPipelineTask produces an AGENT-TRIGGER — read it back via getTrigger.
      const stored = tm.getTrigger(task.id);
      expect(stored!.pipeline_params).toBe(JSON.stringify({ month: '2026-06' }));
      expect(stored!.pipeline_id).toBe('wf-1');
      // A fresh scheduled trigger is enabled by default (the column defaults to 1).
      expect(stored!.enabled).toBe(1);
    });

    it('setEnabled toggles the cron kill-switch without losing the schedule/params', () => {
      const task = tm.createPipelineTask({
        title: 'Toggle me', pipelineId: 'wf-2', scheduleCron: '0 9 * * *',
        pipelineParams: JSON.stringify({ a: 1 }),
      });
      expect(tm.setEnabled(task.id, false)).toBe(true);
      let stored = tm.getTrigger(task.id);
      expect(stored!.enabled).toBe(0);
      // schedule + params survive the disable.
      expect(stored!.schedule_cron).toBe('0 9 * * *');
      expect(stored!.pipeline_params).toBe(JSON.stringify({ a: 1 }));
      expect(tm.setEnabled(task.id, true)).toBe(true);
      stored = tm.getTrigger(task.id);
      expect(stored!.enabled).toBe(1);
    });

    it('setEnabled returns false for an unknown task', () => {
      expect(tm.setEnabled('does-not-exist', false)).toBe(false);
    });

    it('a disabled task is excluded from getDueTriggers and re-enabling restores it (reversible, no side effects)', () => {
      // A due one-shot scheduled AGENT-TRIGGER (past next_run_at, status open).
      // taskType='scheduled' + nextRunAt routes it to the `triggers` table.
      // Confirmed so the test isolates the enabled kill-switch, not the separate
      // run_agent consent gate (an unconfirmed run_agent trigger is never due).
      const t = tm.create({ title: 'Due', taskType: 'scheduled', nextRunAt: '2020-01-01T00:00:00.000Z', confirmedAt: '2026-06-01T00:00:00.000Z' });
      expect(tm.getDueTriggers().some((x) => x.id === t.id)).toBe(true);

      tm.setEnabled(t.id, false);
      expect(tm.getDueTriggers().some((x) => x.id === t.id)).toBe(false);
      // Crucially, the disable did NOT complete the one-shot — its status is
      // untouched, so re-enabling resurrects it (the bug the getDueTriggers-level
      // filter avoids vs. skipping after selection).
      expect(tm.getTrigger(t.id)!.status).toBe('open');

      tm.setEnabled(t.id, true);
      expect(tm.getDueTriggers().some((x) => x.id === t.id)).toBe(true);
    });
  });
});

describe('TaskManager — run_agent consent (triggers-consent)', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-task-consent-'));
    history = new RunHistory(join(dir, 'test.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
  });

  afterEach(() => {
    try { history.close(); } catch { /* already closed */ }
    try { engine.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  it('an unconfirmed run_agent trigger (agent path) is NOT due even past its next_run_at', () => {
    const t = tm.create({ title: 'Poll inbox', taskType: 'scheduled', nextRunAt: '2020-01-01T00:00:00.000Z' }) as TriggerRecord;
    expect(t.effect).toBe('run_agent');
    expect(t.confirmed_at).toBeUndefined();
    expect(tm.getDueTriggers().some((x) => x.id === t.id)).toBe(false);
  });

  it('createScheduled with confirmedAt (human HTTP path) lands confirmed AND due', () => {
    const t = tm.createScheduled({ title: 'Poll inbox', scheduleCron: '0 * * * *', confirmedAt: '2026-06-01T00:00:00.000Z' });
    expect(t.confirmed_at).toBe('2026-06-01T00:00:00.000Z');
    // confirm a past-due one to prove it reaches getDueTriggers.
    const due = tm.create({ title: 'Due now', taskType: 'scheduled', nextRunAt: '2020-01-01T00:00:00.000Z', confirmedAt: '2026-06-01T00:00:00.000Z' }) as TriggerRecord;
    expect(tm.getDueTriggers().some((x) => x.id === due.id)).toBe(true);
  });

  it('confirmTrigger stamps consent so the trigger becomes visible-confirmed', () => {
    const t = tm.createWatch({ title: 'Watch x', watchUrl: 'https://example.test' });
    expect(t.confirmed_at).toBeUndefined();
    const confirmed = tm.confirmTrigger(t.id);
    expect(confirmed?.confirmed_at).toBeTruthy();
    expect(tm.getTrigger(t.id)?.confirmed_at).toBeTruthy();
  });

  it('confirmTrigger writes the listed connections with the very stamp it writes, so a run reads them back, and none without', () => {
    const ENTRIES = [{ profile: 'crm-api', grant: 'grant-1', binding: 'b'.repeat(64) }];
    const t = tm.create({ title: 'Report', taskType: 'scheduled', nextRunAt: '2030-01-01T00:00:00.000Z', createdBy: 'mandate:eva@kanzlei.example' }) as TriggerRecord;
    const readBack = (wf: string | null): unknown => {
      const row = history.getTriggerStampConnections(t.id)!;
      return stampFromRow(row.stampConnections, row.confirmedAt, wf);
    };
    tm.confirmTrigger(t.id, undefined, 'owner', { wf: null, entries: ENTRIES });
    expect(history.getTriggerStampConnections(t.id)!.confirmedAt).toBe(tm.getTrigger(t.id)!.confirmed_at);
    expect(readBack(null)).toEqual(ENTRIES);
    expect(readBack('2026-10-07T00:00:00.000Z')).toBeNull();
    tm.confirmTrigger(t.id, undefined, 'owner', { wf: null, entries: [] });
    expect(history.getTriggerStampConnections(t.id)!.stampConnections).toBeNull();
    tm.confirmTrigger(t.id, undefined, 'owner', { wf: null, entries: ENTRIES });
    tm.confirmTrigger(t.id, undefined, 'owner');
    expect(history.getTriggerStampConnections(t.id)!.stampConnections).toBeNull();
  });

  it('through the real store: a mandate\'s change holds an owner schedule, the owner\'s stamp releases it, the owner\'s own change keeps it running', () => {
    const M = 'mandate:eva@kanzlei.example';
    const t = tm.create({ title: 'Daily notice', taskType: 'scheduled', nextRunAt: '2020-01-01T00:00:00.000Z', confirmedAt: '2026-06-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner' }) as TriggerRecord;
    const due = (): boolean => tm.getDueTriggers().some((x) => x.id === t.id);
    expect(due()).toBe(true);
    // The order the HTTP layer uses: mark, then the write itself.
    expect(tm.markEditedBy(t.id, principalFromTag(M), true)).toBe(true);
    tm.update(t.id, { nextRunAt: '2020-01-02T00:00:00.000Z' });
    expect(tm.getTrigger(t.id)!.edited_by).toBe(M);
    expect(due()).toBe(false);
    tm.confirmTrigger(t.id, undefined, 'owner');
    expect(due()).toBe(true);
    // The owner's own schedule change, unmarked: it stays due.
    tm.update(t.id, { nextRunAt: '2020-01-03T00:00:00.000Z' });
    expect(tm.getTrigger(t.id)!.confirmed_at).toBeTruthy();
    expect(due()).toBe(true);
  });

  describe('a test run by hand leaves the schedule as it found it (decided at dispatch, hand-run-door.ts)', () => {
    const M = 'mandate:eva@kanzlei.example';
    const oneShot = (): TriggerRecord => tm.create({
      title: 'Check the list once', taskType: 'scheduled', nextRunAt: '2030-01-01T00:00:00.000Z', createdBy: M, maxRetries: 2,
    }) as TriggerRecord;

    it('a success records the run and leaves status, next run and retries; the owner\'s stamp then lets it fire', async () => {
      const t = oneShot();
      await runAsHandRun(t.id, async () => { tm.recordTaskRun(t.id, 'Tested.', 'success'); });
      const after = tm.getTrigger(t.id)!;
      expect(after.status).toBe('open');
      expect(after.next_run_at).toBe('2030-01-01T00:00:00.000Z');
      expect(after.last_run_status).toBe('success');
      expect(after.last_run_result).toBe('Tested.');
      tm.confirmTrigger(t.id, undefined, 'owner');
      tm.update(t.id, { nextRunAt: '2020-01-01T00:00:00.000Z' });
      expect(tm.getDueTriggers().some((x) => x.id === t.id)).toBe(true);
    });

    it('a failure neither ends it nor arms a retry', async () => {
      const t = oneShot();
      await runAsHandRun(t.id, async () => { tm.recordTaskRun(t.id, 'boom', 'failed'); });
      const after = tm.getTrigger(t.id)!;
      expect(after.status).toBe('open');
      expect(after.next_run_at).toBe('2030-01-01T00:00:00.000Z');
      expect(after.retry_count ?? 0).toBe(0);
      expect(after.last_run_status).toBe('failed');
    });

    it('twin: the same writes outside a test run, or for another trigger, are recorded as before', async () => {
      const t = oneShot();
      const other = oneShot();
      await runAsHandRun(other.id, async () => { tm.recordTaskRun(t.id, 'Ran.', 'success'); });
      expect(tm.getTrigger(t.id)!.status).toBe('completed');
      const u = oneShot();
      tm.recordTaskRun(u.id, 'boom', 'failed');
      expect(tm.getTrigger(u.id)!.retry_count).toBe(1);
    });
  });

  it('through the real store: once the owner stamped a mandate\'s workflow schedule, the owner\'s own rename does not hold it again', () => {
    const t = tm.createPipelineTask({ title: 'Weekly report', pipelineId: 'wf-x', scheduleCron: '0 9 * * 1', createdBy: 'mandate:eva@kanzlei.example' });
    tm.update(t.id, { nextRunAt: '2020-01-01T00:00:00.000Z' });
    const due = (): boolean => tm.getDueTriggers().some((x) => x.id === t.id);
    expect(t.effect).toBe('run_workflow');
    expect(due()).toBe(false);
    tm.confirmTrigger(t.id, undefined, 'owner');
    expect(due()).toBe(true);
    // A rename is an instruction edit: the stamp goes, as before v20 …
    tm.update(t.id, { title: 'Weekly report, renamed' });
    expect(tm.getTrigger(t.id)!.confirmed_at).toBeUndefined();
    // … and a run_workflow schedule the owner changed stays due, as before v20.
    expect(due()).toBe(true);
  });

  it('confirmTrigger returns undefined for an unknown id', () => {
    expect(tm.confirmTrigger('nope')).toBeUndefined();
  });

  it('confirmTrigger respects the scope filter — cannot confirm an out-of-scope trigger', () => {
    const t = tm.create({
      title: 'scoped', taskType: 'scheduled', nextRunAt: '2020-01-01T00:00:00.000Z',
      scopeType: 'client', scopeId: 'acme',
    }) as TriggerRecord;
    // Wrong scope → the scope-filtered resolve read misses → no confirm.
    expect(tm.confirmTrigger(t.id, [{ type: 'client', id: 'other' }])).toBeUndefined();
    expect(tm.getTrigger(t.id)?.confirmed_at).toBeUndefined();
    // Right scope → confirmed.
    expect(tm.confirmTrigger(t.id, [{ type: 'client', id: 'acme' }])?.confirmed_at).toBeTruthy();
  });
});

describe('a bulk run\'s trigger', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  const id = 'bulk-run-1';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-task-bulk-'));
    history = new RunHistory(join(dir, 'test.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    new TriggerStore(engine).armBulkEffect({ runId: 'run-1', effect: 'bulk_apply', title: 'Bulk run', nextRunAt: '2026-09-30T10:00:00.000Z' });
  });

  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const row = (): Pick<TriggerRecord, 'status' | 'schedule_cron' | 'next_run_at' | 'enabled' | 'confirmed_at' | 'effect'> => {
    const t = tm.getTrigger(id)!;
    return { status: t.status, schedule_cron: t.schedule_cron, next_run_at: t.next_run_at, enabled: t.enabled, confirmed_at: t.confirmed_at, effect: t.effect };
  };

  it('cannot be edited, completed, reopened, disabled or confirmed through task paths', () => {
    const before = row();
    expect(before.effect).toBe('bulk_apply');
    expect(() => tm.update(id, { scheduleCron: '1h' })).toThrow(BulkTriggerLockedError);
    expect(() => tm.update(id, { status: 'completed' })).toThrow(BulkTriggerLockedError);
    expect(() => tm.update(id, { nextRunAt: '2030-01-01T00:00:00Z' })).toThrow(BulkTriggerLockedError);
    expect(() => tm.complete(id)).toThrow(BulkTriggerLockedError);
    expect(() => tm.reopen(id)).toThrow(BulkTriggerLockedError);
    expect(() => tm.setEnabled(id, false)).toThrow(BulkTriggerLockedError);
    expect(() => tm.confirmTrigger(id)).toThrow(BulkTriggerLockedError);
    expect(row()).toEqual(before);
  });

  it('a refused mandate edit leaves no mark, so the approved run is not held', () => {
    const before = row();
    expect(() => tm.markEditedBy(id, principalFromTag('mandate:eva@kanzlei.example'), true)).toThrow(BulkTriggerLockedError);
    expect(tm.getTrigger(id)!.edited_by).toBeUndefined();
    expect(row()).toEqual(before);
  });

  it('holds for a preview trigger too, whose id is its own', async () => {
    const previewId = new TriggerStore(engine).armBulkEffect({ runId: 'run-2', effect: 'bulk_preview', title: 'Bulk preview', nextRunAt: '2026-09-30T10:00:00.000Z' });
    expect(previewId).toBe('bulk-preview-run-2');
    const before = tm.getTrigger(previewId)!;
    expect(before.effect).toBe('bulk_preview');
    expect(() => tm.update(previewId, { scheduleCron: '1h' })).toThrow(BulkTriggerLockedError);
    expect(() => tm.setEnabled(previewId, false)).toThrow(BulkTriggerLockedError);
    expect(() => tm.complete(previewId)).toThrow(BulkTriggerLockedError);
    const agent = { toolContext: { taskManager: tm }, principal: OWNER_PRINCIPAL } as unknown as IAgent;
    expect(await taskUpdateTool.handler({ task_id: previewId, status: 'completed' }, agent)).toBe(`Error: ${new BulkTriggerLockedError().message}`);
    expect(tm.getTrigger(previewId)).toEqual(before);
  });

  it('cannot be deleted as a schedule, preview or write; any other schedule can', () => {
    const previewId = new TriggerStore(engine).armBulkEffect({ runId: 'run-2', effect: 'bulk_preview', title: 'Bulk preview', nextRunAt: '2026-09-30T10:00:00.000Z' });
    expect(() => tm.deleteSchedule(id)).toThrow(BulkTriggerLockedError);
    expect(() => tm.deleteSchedule(previewId)).toThrow(BulkTriggerLockedError);
    expect([tm.getTrigger(id)?.id, tm.getTrigger(previewId)?.id]).toEqual([id, previewId]);
    const other = tm.create({ title: 'Report', assignee: 'lynox', scheduleCron: '1d' });
    expect(tm.deleteSchedule(other.id)).toBe(true);
    expect(tm.getTrigger(other.id)).toBeUndefined();
    expect(tm.deleteSchedule('no-such-trigger')).toBe(false);
  });

  it('is refused to the model\'s task_update, which says why', async () => {
    const agent = { toolContext: { taskManager: tm }, principal: OWNER_PRINCIPAL } as unknown as IAgent;
    const before = row();
    for (const input of [{ task_id: id, schedule: '1h' }, { task_id: id, status: 'completed' }, { task_id: id, run_at: '2030-01-01T00:00:00Z' }]) {
      expect(await taskUpdateTool.handler(input, agent)).toBe(`Error: ${new BulkTriggerLockedError().message}`);
    }
    expect(row()).toEqual(before);
  });

  it('leaves every other trigger editable', () => {
    const other = tm.create({ title: 'Report', assignee: 'lynox', scheduleCron: '1d' });
    expect(tm.update(other.id, { scheduleCron: '1h' })).toBeDefined();
    expect(tm.setEnabled(other.id, false)).toBe(true);
    expect(tm.complete(other.id)?.status).toBe('completed');
    expect(tm.reopen(other.id)?.status).toBe('open');
    expect(tm.confirmTrigger(other.id)?.confirmed_at).toBeTruthy();
  });
});

// PRD customer-granted-operator-access §3.12 points 1 and 3, §3.13 N10b (H2c-2): a mandate
// reaches only the to-dos it created. Through the real stores, once with the to-do reads on
// history.db and once on the engine.db mirror (the subject-graph flag), since the ownership
// check reads whichever the flag selects.
describe.each([false, true])('a mandate\'s own to-dos (subject graph %s)', (graph) => {
  const M: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid' };
  const OTHER: RequestPrincipal = { kind: 'mandate', email: 'someone@example.invalid' };
  const TAG = 'mandate:helper@example.invalid';
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-own-todo-'));
    history = new RunHistory(join(dir, 'history.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine, graph);
    tm = new TaskManager(history);
  });
  afterEach(() => {
    engine.close();
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Every to-do row in both stores, for "nothing changed". */
  const snapshot = (): unknown => ({
    legacy: history.getDb().prepare('SELECT * FROM tasks ORDER BY id').all(),
    mirror: engine.getDb().prepare('SELECT * FROM tasks ORDER BY id').all(),
  });
  const createdBy = (id: string): unknown => ({
    legacy: (history.getDb().prepare('SELECT created_by FROM tasks WHERE id = ?').get(id) as { created_by: unknown } | undefined)?.created_by,
    mirror: (engine.getDb().prepare('SELECT created_by FROM tasks WHERE id = ?').get(id) as { created_by: unknown } | undefined)?.created_by,
  });
  const mine = (title = 'mine', parentTaskId?: string): string => tm.create({ title, createdBy: TAG, ...(parentTaskId ? { parentTaskId } : {}) }).id;
  const owners = (title = 'owner\'s', parentTaskId?: string): string => tm.create({ title, ...(parentTaskId ? { parentTaskId } : {}) }).id;

  it('records the mandate as the creator of its to-do, in both stores, and the owner as none', () => {
    const a = mine();
    const b = owners();
    expect(createdBy(a)).toEqual({ legacy: TAG, mirror: TAG });
    expect(createdBy(b)).toEqual({ legacy: null, mirror: null });
    expect(tm.getTask(a)!.created_by).toBe(TAG);
  });

  it('the owner\'s creating request records the owner; one that names nobody records nobody', () => {
    const id = tm.create({ title: 'by the owner', createdBy: 'owner' }).id;
    expect(createdBy(id)).toEqual({ legacy: 'owner', mirror: 'owner' });
    const none = tm.create({ title: 'by nobody named' }).id;
    expect(createdBy(none)).toEqual({ legacy: null, mirror: null });
  });

  describe('update', () => {
    it('lets a mandate change its own to-do', () => {
      const id = mine();
      expect(tm.update(id, { title: 'changed' }, undefined, M)?.title).toBe('changed');
    });

    it.each([
      ['the owner\'s', (): string => owners()],
      ['another mandate\'s', (): string => tm.create({ title: 'x', createdBy: 'mandate:someone@example.invalid' }).id],
    ])('refuses a mandate %s to-do, and changes nothing', (_l, make) => {
      const id = make();
      const before = snapshot();
      expect(() => tm.update(id, { title: 'changed', status: 'completed' }, undefined, M)).toThrow(
        new ForeignTodoError('change'),
      );
      expect(snapshot()).toEqual(before);
    });

    it('lets the owner change a mandate\'s to-do', () => {
      const id = mine();
      expect(tm.update(id, { title: 'changed' }, undefined, OWNER_PRINCIPAL)?.title).toBe('changed');
      expect(createdBy(id)).toEqual({ legacy: TAG, mirror: TAG });
    });

    it('refuses a mandate a legacy to-do with no creator: a row from before v58 is the owner\'s', () => {
      const id = owners();
      history.getDb().prepare('UPDATE tasks SET created_by = NULL WHERE id = ?').run(id);
      expect(() => tm.update(id, { title: 'x' }, undefined, M)).toThrow(ForeignTodoError);
    });

    it('leaves an unknown id unknown', () => {
      expect(tm.update('nope', { title: 'x' }, undefined, M)).toBeUndefined();
    });
  });

  describe('complete', () => {
    it('lets a mandate complete its own to-do, and takes along only its own subtasks', () => {
      const parent = mine();
      const ownSub = mine('own sub', parent);
      const ownerSub = owners('owner sub', parent);
      expect(tm.complete(parent, undefined, M)?.status).toBe('completed');
      expect(tm.getTask(ownSub)!.status).toBe('completed');
      expect(tm.getTask(ownerSub)!.status).toBe('open');
    });

    it('control: the owner\'s completion takes along every subtask, as before', () => {
      const parent = mine();
      const ownSub = mine('own sub', parent);
      const ownerSub = owners('owner sub', parent);
      expect(tm.complete(parent, undefined, OWNER_PRINCIPAL)?.status).toBe('completed');
      expect(tm.getTask(ownSub)!.status).toBe('completed');
      expect(tm.getTask(ownerSub)!.status).toBe('completed');
    });

    it('refuses a mandate the owner\'s to-do, and changes nothing', () => {
      const parent = owners();
      owners('sub', parent);
      const before = snapshot();
      expect(() => tm.complete(parent, undefined, M)).toThrow(new ForeignTodoError('complete'));
      expect(snapshot()).toEqual(before);
    });

    it('lets the owner complete a mandate\'s to-do', () => {
      expect(tm.complete(mine(), undefined, OWNER_PRINCIPAL)?.status).toBe('completed');
    });
  });

  describe('a subtask', () => {
    it('goes under a mandate\'s own to-do', () => {
      const parent = mine();
      const sub = mine('sub', parent);
      expect(tm.getTask(sub)!.parent_task_id).toBe(parent);
    });

    it.each([
      ['the owner\'s', (): string => owners()],
      ['another mandate\'s', (): string => tm.create({ title: 'x', createdBy: 'mandate:someone@example.invalid' }).id],
    ])('is refused under %s to-do, and nothing is created', (_l, make) => {
      const parent = make();
      const before = snapshot();
      expect(() => mine('sub', parent)).toThrow(new ForeignTodoError('add a subtask to'));
      expect(snapshot()).toEqual(before);
    });

    it('control: the owner adds one under a mandate\'s to-do', () => {
      const parent = mine();
      expect(tm.getTask(owners('sub', parent))!.parent_task_id).toBe(parent);
    });
  });

  describe('deleteTodo', () => {
    const gone = (id: string): boolean =>
      history.getDb().prepare('SELECT 1 FROM tasks WHERE id = ?').get(id) === undefined
      && engine.getDb().prepare('SELECT 1 FROM tasks WHERE id = ?').get(id) === undefined;

    it('deletes a mandate\'s own to-do with its own subtasks, from both stores', () => {
      const parent = mine();
      const sub = mine('sub', parent);
      expect(tm.deleteTodo(parent, M)).toBe(true);
      expect(gone(parent)).toBe(true);
      expect(gone(sub)).toBe(true);
    });

    it('refuses with 409 while a subtask of the owner\'s hangs under it, and changes no row, the to-do included', () => {
      const parent = mine();
      mine('own sub', parent);
      owners('owner sub', parent);
      const before = snapshot();
      expect(() => tm.deleteTodo(parent, M)).toThrow(TodoHasForeignSubtasksError);
      expect(snapshot()).toEqual(before);
    });

    it('says what can be done, since a subtask cannot be detached', () => {
      expect(new TodoHasForeignSubtasksError().message).toBe(
        'This to-do was not deleted: it has subtasks the owner of this instance added, and deleting it would delete them too. The owner can delete those subtasks, or this to-do; ask the owner.',
      );
    });

    it('sees an owner\'s subtask the engine.db mirror does not link, and the hundred-and-first', () => {
      const parent = mine();
      for (let i = 0; i < 100; i++) mine(`own ${String(i)}`, parent);
      const late = owners('owner sub', parent);
      // The mirror's parent link can be NULL for an older row; the delete removes by the legacy link.
      engine.getDb().prepare('UPDATE tasks SET parent_task_id = NULL WHERE id = ?').run(late);
      expect(() => tm.deleteTodo(parent, M)).toThrow(TodoHasForeignSubtasksError);
      expect(gone(late)).toBe(false);
    });

    it('refuses with 409 for a subtask of the owner\'s further down, and changes no row', () => {
      const parent = mine();
      const sub = mine('own sub', parent);
      owners('owner grandchild', sub);
      const before = snapshot();
      expect(() => tm.deleteTodo(parent, M)).toThrow(TodoHasForeignSubtasksError);
      expect(snapshot()).toEqual(before);
    });

    it('refuses a mandate the owner\'s to-do, and changes nothing', () => {
      const id = owners();
      const before = snapshot();
      expect(() => tm.deleteTodo(id, M)).toThrow(new ForeignTodoError('delete'));
      expect(snapshot()).toEqual(before);
    });

    it('deletes only by the exact id: a prefix finds nothing', () => {
      const id = mine();
      expect(tm.deleteTodo(id.slice(0, 4), M)).toBe(false);
      expect(gone(id)).toBe(false);
    });

    it('control: the owner deletes a mandate\'s to-do, with every subtask under it', () => {
      const parent = mine();
      const ownerSub = owners('owner sub', parent);
      expect(tm.deleteTodo(parent, OWNER_PRINCIPAL)).toBe(true);
      expect(gone(parent)).toBe(true);
      expect(gone(ownerSub)).toBe(true);
    });

    it('control: the engine (no principal) deletes a mandate\'s to-do with the owner\'s subtask under it', () => {
      const parent = mine();
      const ownerSub = owners('owner sub', parent);
      expect(tm.deleteTodo(parent)).toBe(true);
      expect(gone(parent)).toBe(true);
      expect(gone(ownerSub)).toBe(true);
    });

    it.each([
      ['the owner', OWNER_PRINCIPAL],
      ['the engine (no principal)', undefined],
    ] as const)('control: %s still clears a to-do the legacy table no longer holds from the mirror', (_l, by) => {
      const id = mine();
      history.getDb().prepare('DELETE FROM tasks WHERE id = ?').run(id);
      expect(engine.getDb().prepare('SELECT 1 FROM tasks WHERE id = ?').get(id)).toBeDefined();
      tm.deleteTodo(id, by);
      expect(engine.getDb().prepare('SELECT 1 FROM tasks WHERE id = ?').get(id)).toBeUndefined();
    });

    it('answers false for an unknown id', () => {
      expect(tm.deleteTodo('nope', M)).toBe(false);
      expect(tm.deleteTodo('nope', OTHER)).toBe(false);
    });
  });
});

describe('titleIsWorkflowName', () => {
  it('holds for the name alone and for the prefix with the name, and for nothing else', () => {
    expect(titleIsWorkflowName('Report', 'Report')).toBe(true);
    expect(titleIsWorkflowName(`${SCHEDULED_TITLE_PREFIX}Report`, 'Report')).toBe(true);
    expect(SCHEDULED_TITLE_PREFIX).toBe('Scheduled: ');
    // A title that starts with the prefix and goes on with anything but the name stays whole.
    expect(titleIsWorkflowName('Scheduled: Report now', 'Report')).toBe(false);
    expect(titleIsWorkflowName('Scheduled: Other', 'Report')).toBe(false);
    expect(titleIsWorkflowName('Scheduled:Report', 'Report')).toBe(false);
    expect(titleIsWorkflowName('Report ', 'Report')).toBe(false);
    expect(titleIsWorkflowName('Monthly', 'Report')).toBe(false);
    // A nameless workflow names nothing: neither an empty title nor the bare prefix is its name.
    expect(titleIsWorkflowName('', '')).toBe(false);
    expect(titleIsWorkflowName(SCHEDULED_TITLE_PREFIX, '')).toBe(false);
  });
});
