import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { ERASED_PLANS, erasedPlanIds, planIsErased, plansOfErasure, recordErasedPlanIds, recordErasedWorkflowIds, workflowIsErased, workflowsOfErasure } from './erased-plans.js';
import { WorkflowStore } from './workflow-store.js';

/**
 * The plans a store erasure deletes, in a table of their own (`erased_plans`), apart from the
 * erasure's progress record. The gates look a plan up there; an erasure whose plans are unknown
 * (`erased_plans_unknown`) holds every plan back that is not recorded.
 */

let dir: string;
let engine: EngineDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-erased-plans-'));
  engine = new EngineDb(join(dir, 'engine.db'));
});

afterEach(() => {
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

const db = (): Database.Database => engine.getDb();
const markUnknown = (erasureId: string): void => { db().prepare('INSERT INTO erased_plans_unknown (erasure_id) VALUES (?)').run(erasureId); };

describe('the record of erased plans', () => {
  it('keeps each erasure\'s plans, also a plan two erasures record; the union names each once', () => {
    recordErasedPlanIds(db(), 'er-1', ['p-2', 'p-1']);
    recordErasedPlanIds(db(), 'er-2', ['p-2', 'p-3']);
    recordErasedPlanIds(db(), 'er-1', ['p-1']);
    expect(plansOfErasure(db(), 'er-1')).toEqual(['p-1', 'p-2']);
    expect(plansOfErasure(db(), 'er-2')).toEqual(['p-2', 'p-3']);
    expect(plansOfErasure(db(), 'er-3')).toEqual([]);
    expect([...erasedPlanIds(db())].sort()).toEqual(['p-1', 'p-2', 'p-3']);
  });

  it('planIsErased: true for a recorded plan, false for another, and throws for another while an erasure\'s plans are unknown', () => {
    recordErasedPlanIds(db(), 'er-1', ['p-1']);
    expect(planIsErased(db(), 'p-1')).toBe(true);
    expect(planIsErased(db(), 'p-2')).toBe(false);
    markUnknown('er-2');
    expect(planIsErased(db(), 'p-1')).toBe(true);
    expect(() => planIsErased(db(), 'p-2')).toThrow('an erasure record of the plans it deletes does not read');
    // A mail or run that names no plan is not held back by it.
    expect(planIsErased(db(), '')).toBe(false);
    expect(planIsErased(db(), undefined)).toBe(false);
    // The mark adds no plan to what an erasure deletes.
    expect([...erasedPlanIds(db())]).toEqual(['p-1']);
  });

  it('no plan id can stand for the unknown mark: the mark is a table of its own, and an empty plan id is neither recorded nor stored', () => {
    recordErasedPlanIds(db(), 'er-1', ['', 'p-1']);
    expect(plansOfErasure(db(), 'er-1')).toEqual(['p-1']);
    expect(() => db().prepare("INSERT INTO erased_plans (erasure_id, plan_id) VALUES ('er-1', '')").run()).toThrow(/CHECK constraint failed/);
    // A plan whose id is an erasure's id is a plan like any other: it neither sets nor reads the mark.
    recordErasedPlanIds(db(), 'er-2', ['er-1']);
    expect(planIsErased(db(), 'p-2')).toBe(false);
    markUnknown('er-1');
    expect(planIsErased(db(), 'er-1')).toBe(true);
    expect(() => planIsErased(db(), 'p-2')).toThrow('does not read');
  });

  it('a progress record that does not read changes no answer of the gates', () => {
    db().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, sinks_json)
      VALUES ('er-1', 'api', 'shop-1', 'owner_remove', 'own_done', 5, 'running', '2026-10-21T08:00:00.000Z', '2026-11-20T08:00:00.000Z', '{"erased-plans":')`).run();
    recordErasedPlanIds(db(), 'er-1', ['p-1']);
    expect(planIsErased(db(), 'p-1')).toBe(true);
    expect(planIsErased(db(), 'p-2')).toBe(false);
  });
});

describe('the plans move from the erasures\' records into their own table (v106)', () => {
  /** An engine.db one version before v106 with `rows` as its erasures, then opened so v106 runs. */
  const migrated = (rows: ReadonlyArray<readonly [id: string, sinks: string]>): Database.Database => {
    engine.close();
    const path = join(dir, 'v105.db');
    new EngineDb(path, '').close();
    const raw = new Database(path);
    raw.exec('DROP TABLE erased_plans; DROP TABLE erased_plans_unknown; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; DELETE FROM schema_version WHERE version >= 106;');
    const insert = raw.prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, sinks_json)
      VALUES (?, 'api', ?, 'owner_remove', 'own_done', 5, 'done', '2026-10-21T08:00:00.000Z', '2026-11-20T08:00:00.000Z', ?)`);
    for (const [id, sinks] of rows) insert.run(id, `shop-${id}`, sinks);
    raw.close();
    engine = new EngineDb(path, '');
    return engine.getDb();
  };
  const step = (v: unknown): string => JSON.stringify({ approvals: { state: 'done', count: 0 }, [ERASED_PLANS]: v });
  const plans = (d: Database.Database): string[] =>
    (d.prepare('SELECT erasure_id || \':\' || plan_id AS p FROM erased_plans ORDER BY erasure_id, plan_id').all() as Array<{ p: string }>).map((r) => r.p);
  const unknown = (d: Database.Database): string[] =>
    (d.prepare('SELECT erasure_id AS e FROM erased_plans_unknown ORDER BY erasure_id').all() as Array<{ e: string }>).map((r) => r.e);

  const ROWS = [
    ['a-readable', step({ state: 'done', count: 2, held: ['p-1', 'p-2'] })],
    ['b-shared', step({ state: 'done', count: 1, held: ['p-2'] })],
    ['c-no-step', JSON.stringify({ approvals: { state: 'done', count: 0 } })],
    ['d-empty', '{}'],
    ['e-null-elsewhere', JSON.stringify({ approvals: null, [ERASED_PLANS]: { state: 'done', count: 1, held: ['p-3'] } })],
    ['f-non-string', step({ state: 'done', count: 2, held: ['p-4', 3] })],
    ['g-empty-id', step({ state: 'done', count: 2, held: ['p-5', ''] })],
    ['h-null-step', step(null)],
    ['i-string-step', step('done')],
    ['j-array-step', step(['p-6'])],
    ['k-no-held', step({ state: 'done', count: 1 })],
    ['l-held-not-list', step({ state: 'done', count: 1, held: 'p-7' })],
    ['m-unparseable', '{"erased-plans":'],
    ['n-array', '["p-8"]'],
    ['o-number', '7'],
  ] as const;

  it('copies the plans of every record whose step reads, also beside damage in another step, and the ids a damaged list holds; marks each record whose step does not read', () => {
    const d = migrated(ROWS);
    expect(plans(d)).toEqual(['a-readable:p-1', 'a-readable:p-2', 'b-shared:p-2', 'e-null-elsewhere:p-3', 'f-non-string:p-4', 'g-empty-id:p-5']);
    expect(unknown(d)).toEqual(['f-non-string', 'g-empty-id', 'h-null-step', 'i-string-step', 'j-array-step', 'k-no-held', 'l-held-not-list', 'm-unparseable', 'n-array', 'o-number']);
    // A plan of a record that did not read is held back by the mark; one it named is recorded, so
    // clearing the mark does not let it through.
    expect(planIsErased(d, 'p-1')).toBe(true);
    expect(planIsErased(d, 'p-4')).toBe(true);
    expect(() => planIsErased(d, 'p-9')).toThrow('does not read (erasure f-non-string)');
    expect((d.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(117);
    expect(d.prepare("SELECT name FROM sqlite_temp_master WHERE name = 'erased_plans_v106'").get()).toBeUndefined();
  });

  it('marks nothing where every record reads, and the gates then hold back only the recorded plans', () => {
    const d = migrated([ROWS[0], ROWS[2], ROWS[4]]);
    expect(unknown(d)).toEqual([]);
    expect(planIsErased(d, 'p-3')).toBe(true);
    expect(planIsErased(d, 'p-9')).toBe(false);
  });

  it('runs again over a table it already filled without a change (idempotent), and opens again without running', () => {
    const d = migrated(ROWS);
    const before = { plans: plans(d), unknown: unknown(d) };
    engine.close();
    const path = join(dir, 'v105.db');
    const raw = new Database(path);
    raw.exec('ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; DELETE FROM schema_version WHERE version >= 106;');
    raw.close();
    engine = new EngineDb(path, '');
    expect({ plans: plans(engine.getDb()), unknown: unknown(engine.getDb()) }).toEqual(before);
    engine.close();
    engine = new EngineDb(path, '');
    expect({ plans: plans(engine.getDb()), unknown: unknown(engine.getDb()) }).toEqual(before);
  });
});

describe('the record of erased workflows', () => {
  it('keeps each erasure\'s workflows; workflowIsErased is true for a recorded one only, and an empty id is never stored', () => {
    recordErasedWorkflowIds(db(), 'er-1', ['wf-2', '', 'wf-1']);
    recordErasedWorkflowIds(db(), 'er-2', ['wf-2']);
    expect(workflowsOfErasure(db(), 'er-1')).toEqual(['wf-1', 'wf-2']);
    expect(workflowsOfErasure(db(), 'er-2')).toEqual(['wf-2']);
    expect(workflowIsErased(db(), 'wf-1')).toBe(true);
    expect(workflowIsErased(db(), 'wf-3')).toBe(false);
    expect(workflowIsErased(db(), '')).toBe(false);
    expect(() => db().prepare("INSERT INTO erased_workflows (erasure_id, workflow_id) VALUES ('er-1', '')").run()).toThrow(/CHECK constraint failed/);
  });

  it('the two records do not hide each other: an erasure whose plans are unknown holds no workflow back, and a workflow record that does not read refuses while the plans read', () => {
    recordErasedPlanIds(db(), 'er-1', ['p-1']);
    recordErasedWorkflowIds(db(), 'er-1', ['wf-1']);
    markUnknown('er-2');
    // The plans' mark: every unrecorded plan is held, no workflow is.
    expect(() => planIsErased(db(), 'p-2')).toThrow();
    expect(workflowIsErased(db(), 'wf-2')).toBe(false);
    expect(workflowIsErased(db(), 'wf-1')).toBe(true);
    db().prepare('DELETE FROM erased_plans_unknown').run();
    // The workflows' record cannot be read: the workflow's read throws, the plans' still answers.
    db().exec('ALTER TABLE erased_workflows RENAME TO erased_workflows_gone');
    expect(() => workflowIsErased(db(), 'wf-2')).toThrow(/erased_workflows/);
    expect(planIsErased(db(), 'p-1')).toBe(true);
    expect(planIsErased(db(), 'p-2')).toBe(false);
    // And the other way round: the plans' record cannot be read, the workflows' still answers.
    db().exec('ALTER TABLE erased_workflows_gone RENAME TO erased_workflows; ALTER TABLE erased_plans RENAME TO erased_plans_gone');
    expect(workflowIsErased(db(), 'wf-1')).toBe(true);
    expect(() => planIsErased(db(), 'p-1')).toThrow(/erased_plans/);
  });

  it('the workflow store reads the same record (what a run reads through its run history)', () => {
    const store = new WorkflowStore(engine);
    recordErasedWorkflowIds(db(), 'er-1', ['wf-1']);
    expect(store.isErased('wf-1')).toBe(true);
    expect(store.isErased('wf-2')).toBe(false);
  });
});
