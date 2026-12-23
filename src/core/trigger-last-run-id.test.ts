import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import type { TriggerRecord } from '../types/index.js';

/**
 * A trigger's `last_run_id` has one meaning: the `pipeline_runs` id of a workflow trigger's last
 * run, the id `diagnose_workflow_run` opens. A run with no workflow run of its own records none.
 */
describe('a trigger\'s last run id', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-last-run-id-'));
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

  const lastRunId = (id: string): string | null =>
    (engine.getDb().prepare('SELECT last_run_id FROM triggers WHERE id = ?').get(id) as { last_run_id: string | null }).last_run_id;

  it('names the workflow run a workflow trigger last started, and that run opens', () => {
    const t = tm.create({ title: 'Prices', assignee: 'lynox', scheduleCron: '0 9 * * *' }) as TriggerRecord;
    history.insertPipelineRun({ id: 'wf-run-1', manifestName: 'prices', status: 'completed', manifestJson: '{}' });
    tm.recordTaskRun(t.id, 'Workflow completed (run wf-run-1)', 'success', { runId: 'wf-run-1' });
    const id = lastRunId(t.id);
    expect(id).toBe('wf-run-1');
    expect(history.getPipelineRun(id!)?.id).toBe('wf-run-1');
  });

  it('comes back with the trigger the list reads, and goes again once a run names none', () => {
    const t = tm.create({ title: 'Prices', assignee: 'lynox', scheduleCron: '0 9 * * *' }) as TriggerRecord;
    tm.recordTaskRun(t.id, 'Workflow failed (run wf-run-2)', 'failed', { runId: 'wf-run-2' });
    expect(tm.listTriggers().find((r) => r.id === t.id)?.last_run_id).toBe('wf-run-2');
    tm.recordTaskRun(t.id, 'All done.', 'success');
    expect(tm.listTriggers().find((r) => r.id === t.id)?.last_run_id).toBeUndefined();
  });

  it('is cleared by a run that has no workflow run, and an agent run never writes one', () => {
    const t = tm.create({ title: 'Prices', assignee: 'lynox', scheduleCron: '0 9 * * *' }) as TriggerRecord;
    tm.recordTaskRun(t.id, 'Workflow completed (run wf-run-1)', 'success', { runId: 'wf-run-1' });
    // An agent run, or a run refused before it started: the trigger must not keep naming an
    // older run as if it were this one.
    tm.recordTaskRun(t.id, 'All done.', 'success');
    expect(lastRunId(t.id)).toBeNull();
    tm.recordTaskRun(t.id, 'did not run', 'not_run', { keepSchedule: true });
    expect(lastRunId(t.id)).toBeNull();
  });
});
