import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { TriggerStore, triggerRecordToRow, type TriggerRow } from './trigger-store.js';
import type { TriggerRecord } from '../types/pipeline.js';
import { OWNER_PRINCIPAL, mandateNeedsOwnerStamp, principalFromTag } from './request-principal.js';

describe('TriggerStore (Foundation Rework v2 — S3b)', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];

  function make(key = ''): { store: TriggerStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trg-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), key);
    engines.push(engine);
    return { store: new TriggerStore(engine), engine };
  }

  /** Seed a workflows row so a trigger's target_workflow_id FK can resolve. */
  function seedWorkflow(engine: EngineDb, id: string): void {
    engine.getDb().prepare(
      "INSERT INTO workflows (id, name, definition_json) VALUES (?, ?, '{}')",
    ).run(id, 'W');
  }

  function baseRow(over: Partial<TriggerRow> = {}): TriggerRow {
    return {
      id: 't1',
      title: 'Daily report',
      description: 'send it',
      source: 'cron',
      effect: 'run_agent',
      conditionJson: JSON.stringify({ schedule_cron: '0 9 * * *', watch_config: null }),
      paramsJson: '{"tone":"brief"}',
      status: 'open',
      enabled: true,
      retryCount: 0,
      ...over,
    };
  }

  afterEach(() => {
    // Close in afterEach (not at test-body end) so a mid-test throw still releases
    // the sqlite handle before rmSync — no leaked -wal/-shm or "database is locked".
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('upsert → get round-trips a trigger and maps enabled', () => {
    const { store } = make();
    store.upsert(baseRow());
    const got = store.get('t1');
    expect(got?.title).toBe('Daily report');
    expect(got?.source).toBe('cron');
    expect(got?.effect).toBe('run_agent');
    expect(got?.conditionJson).toBe(JSON.stringify({ schedule_cron: '0 9 * * *', watch_config: null }));
    expect(got?.paramsJson).toBe('{"tone":"brief"}');
    expect(got?.enabled).toBe(true);
    expect(got?.retryCount).toBe(0);
  });

  it('upsert ts (S3d backfill) preserves timestamps; no-ts defaults to now', () => {
    const { store, engine } = make();
    const ts = (id: string) => engine.getDb()
      .prepare('SELECT created_at, updated_at FROM triggers WHERE id = ?')
      .get(id) as { created_at: string; updated_at: string };

    store.upsert(baseRow({ id: 'bf' }), { createdAt: '2025-02-02T02:02:02Z', updatedAt: '2025-02-02T02:02:02Z' });
    expect(ts('bf')).toEqual({ created_at: '2025-02-02T02:02:02Z', updated_at: '2025-02-02T02:02:02Z' });

    store.upsert(baseRow({ id: 'nw' }));
    const now = ts('nw');
    expect(now.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(now.updated_at).toBe(now.created_at);

    // conflict paths: a no-ts re-upsert bumps updated_at to now; a with-ts re-upsert
    // restores it to the legacy ts (the backfill-idempotency path).
    store.upsert(baseRow({ id: 'bf' }));
    expect(ts('bf').updated_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    store.upsert(baseRow({ id: 'bf' }), { createdAt: '2025-02-02T02:02:02Z', updatedAt: '2025-02-02T02:02:02Z' });
    expect(ts('bf').updated_at).toBe('2025-02-02T02:02:02Z');
  });

  it('upsert is idempotent by id and preserves created_at across a re-projection', () => {
    const { store, engine } = make();
    store.upsert(baseRow({ title: 'v1' }));
    // Pin created_at to a sentinel BEFORE the re-projection: without it both upserts
    // land in the same wall-clock second, so a regression to INSERT OR REPLACE
    // (which re-defaults created_at) would still yield an identical timestamp and
    // the assertion could not fail — the sentinel makes it guard the invariant.
    engine.getDb().prepare("UPDATE triggers SET created_at = '2000-01-01 00:00:00' WHERE id = 't1'").run();
    store.upsert(baseRow({ title: 'v2', enabled: false }));
    const after = store.get('t1')!;
    expect(after.title).toBe('v2');
    expect(after.enabled).toBe(false);
    // ON CONFLICT DO UPDATE preserves created_at; INSERT OR REPLACE would re-default it.
    expect(after.createdAt).toBe('2000-01-01 00:00:00');
    expect(store.list()).toHaveLength(1);
  });

  it('FK-guard: target_workflow_id is kept when the referenced workflow exists', () => {
    const { store, engine } = make();
    seedWorkflow(engine, 'wf-1');
    store.upsert(baseRow({ targetWorkflowId: 'wf-1' }));
    expect(store.get('t1')?.targetWorkflowId).toBe('wf-1');
  });

  it('FK-guard: an orphan target_workflow_id is stored NULL, not thrown (pre-flag orphan)', () => {
    const { store } = make();
    // engine.db enforces foreign_keys=ON, so a target pointing at a not-yet-mirrored
    // workflow would REJECT the insert. The guard nulls it instead of throwing, so
    // the mirror degrades gracefully (S3d backfill re-links in dependency order).
    expect(() => store.upsert(baseRow({ targetWorkflowId: 'ghost' }))).not.toThrow();
    expect(store.get('t1')?.targetWorkflowId).toBeNull();
  });

  it('remove deletes by EXACT id only (never a prefix sibling)', () => {
    const { store } = make();
    store.upsert(baseRow({ id: 'run-1' }));
    store.upsert(baseRow({ id: 'run-12' }));
    expect(store.remove('run-1')).toBe(true);
    expect(store.get('run-1')).toBeUndefined();
    expect(store.get('run-12')).toBeDefined(); // exact-id delete — the sibling survives
    expect(store.remove('')).toBe(false);       // empty-id no-op
  });

  it('isAmbiguousId: exact wins, a unique prefix is fine, a shared prefix is ambiguous', () => {
    const { store } = make();
    store.upsert(baseRow({ id: 'run-1' }));
    store.upsert(baseRow({ id: 'run-12' }));
    store.upsert(baseRow({ id: 'job-7' }));
    expect(store.isAmbiguousId('run-1'), 'an exact row wins even when it is also a prefix').toBe(false);
    expect(store.isAmbiguousId('run'), 'two rows start with it').toBe(true);
    expect(store.isAmbiguousId('job'), 'one row starts with it').toBe(false);
    expect(store.isAmbiguousId('none'), 'no row at all is not ambiguous, just absent').toBe(false);
    expect(store.isAmbiguousId('')).toBe(false);
    // LIKE metacharacters in the id are literal, not wildcards.
    expect(store.isAmbiguousId('run_')).toBe(false);
  });

  it('list orders most-recently-touched first (updated_at DESC)', () => {
    const { store, engine } = make();
    store.upsert(baseRow({ id: 'a' }));
    store.upsert(baseRow({ id: 'b' }));
    // Force a distinct updated_at (via the shared connection) so it isn't a tie.
    engine.getDb().prepare("UPDATE triggers SET updated_at = datetime('now','+1 second') WHERE id = 'a'").run();
    expect(store.list().map(t => t.id)).toEqual(['a', 'b']);
  });

  it('re-projection does NOT clobber engine.db-only columns the mirror does not own', () => {
    const { store, engine } = make();
    store.upsert(baseRow());
    // Simulate a later slice (S3d/S4) populating a column S3b does not write.
    // last_run_id is a plain soft-ref (no FK), so no parent row is needed.
    engine.getDb().prepare("UPDATE triggers SET last_run_id = 'run-xyz' WHERE id = 't1'").run();
    store.upsert(baseRow({ title: 'changed' }));
    const raw = engine.getDb().prepare("SELECT last_run_id FROM triggers WHERE id = 't1'").get() as { last_run_id: string | null };
    expect(raw.last_run_id).toBe('run-xyz'); // untouched by the mirror upsert
  });

  it('a run end writes the run id it is given and clears the last one when given none', () => {
    const { store, engine } = make();
    store.upsert(baseRow());
    const lastRunId = (): string | null => (engine.getDb().prepare("SELECT last_run_id FROM triggers WHERE id = 't1'").get() as { last_run_id: string | null }).last_run_id;
    const end = { lastRunAt: '2026-12-15T10:00:00.000Z', lastRunResult: 'r', lastRunStatus: 'success', lastRunCause: null };
    store.updateRunResult('t1', { ...end, lastRunId: 'wf-run-1' });
    expect(lastRunId()).toBe('wf-run-1');
    // A run with no workflow run of its own (an agent run, one refused before it started) holds no
    // id, and the trigger must not keep pointing at an older run as if it were this one.
    store.updateRunResult('t1', end);
    expect(lastRunId()).toBeNull();
  });
});

describe('triggerRecordToRow (record → engine.db row mapping)', () => {
  function rec(over: Partial<TriggerRecord> = {}): TriggerRecord {
    return {
      id: 't1', title: 'T', description: 'd', status: 'open', assignee: 'lynox',
      scope_type: 'project', scope_id: 'proj-1', created_at: 'now', updated_at: 'now',
      source: 'manual', effect: 'run_agent',
      ...over,
    };
  }

  it('maps a scheduled workflow trigger faithfully (source/effect carried 1:1)', () => {
    const row = triggerRecordToRow(rec({
      source: 'cron', effect: 'run_workflow', schedule_cron: '0 9 * * *',
      pipeline_id: 'wf-9', pipeline_params: '{"x":1}', next_run_at: '2026-07-02',
      enabled: 1, retry_count: 2,
    }));
    expect(row.source).toBe('cron');            // clean source axis, carried through
    expect(row.effect).toBe('run_workflow');    // clean effect axis, carried through
    expect(row.targetWorkflowId).toBe('wf-9');  // pipeline_id → target_workflow_id (candidate)
    expect(row.paramsJson).toBe('{"x":1}');     // pipeline_params → params_json
    expect(row.nextRunAt).toBe('2026-07-02');
    expect(row.enabled).toBe(true);
    expect(row.retryCount).toBe(2);
    // scope fields relocate verbatim (they carry the customer-scoping axis;
    // StoredTrigger omits them, so assert on the mapper output directly).
    expect(row.scopeType).toBe('project');
    expect(row.scopeId).toBe('proj-1');
    // condition_json carries both raw condition columns
    expect(JSON.parse(row.conditionJson)).toEqual({ schedule_cron: '0 9 * * *', watch_config: null });
  });

  it('carries the creating mandate\'s grant beside its tag, and the editor columns not at all', () => {
    const row = triggerRecordToRow(rec({ created_by: 'mandate:eva@kanzlei.example', created_mandate_id: 'grant-a', mandate_editor: 'mandate:max@kanzlei.example', mandate_editor_id: 'grant-m' }));
    expect(row.createdBy).toBe('mandate:eva@kanzlei.example');
    expect(row.createdMandateId).toBe('grant-a');
    // Only markEditedBy writes the editor; a row written from a record never carries it.
    expect(Object.keys(row).filter((k) => /editor/i.test(k))).toEqual([]);
  });

  it('round-trips watch_config as a RAW string (no re-encode)', () => {
    const wc = '{"url":"https://x.test","selector":".price"}';
    const row = triggerRecordToRow(rec({ source: 'watch', effect: 'run_agent', watch_config: wc }));
    expect(row.source).toBe('watch');
    expect(row.effect).toBe('run_agent');
    expect(JSON.parse(row.conditionJson).watch_config).toBe(wc);
  });

  it('defaults: manual/run_agent; absent enabled → enabled; absent params → {}; absent pipeline_id → null', () => {
    const row = triggerRecordToRow(rec({}));
    expect(row.source).toBe('manual');
    expect(row.effect).toBe('run_agent');
    expect(row.enabled).toBe(true);       // undefined !== 0
    expect(row.paramsJson).toBe('{}');
    expect(row.targetWorkflowId).toBeNull();
    expect(row.retryCount).toBe(0);
  });

  it('enabled=0 maps to false (the cron kill-switch)', () => {
    expect(triggerRecordToRow(rec({ enabled: 0 })).enabled).toBe(false);
  });
});

describe('TriggerStore — what the creating session had taken in', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });
  function make(): TriggerStore {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgu-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return new TriggerStore(engine);
  }

  it('keeps the cause through write and read, and absent for a clean creator', () => {
    const store = make();
    store.insert({ id: 'u', title: 'x', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'marker' });
    store.insert({ id: 'c', title: 'y', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z' });
    const due = Object.fromEntries(store.getDue('2030-01-01T00:00:00.000Z').map((t) => [t.id, t.created_untrusted]));
    expect(due['u']).toBe('marker');
    expect(due['c']).toBeUndefined();
  });

  it('never clears a recorded cause when the row is written again without one', () => {
    const store = make();
    store.insert({ id: 'u', title: 'x', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'external-tool' });
    store.insert({ id: 'u', title: 'x again', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z' });
    expect(store.getDue('2030-01-01T00:00:00.000Z')[0]!.created_untrusted).toBe('external-tool');
  });

  it('never clears a recorded cause when the row is written again with the clean cause', () => {
    const store = make();
    store.insert({ id: 'u', title: 'x', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'external-tool' });
    store.insert({ id: 'u', title: 'x again', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'none' });
    expect(store.getDue('2030-01-01T00:00:00.000Z')[0]!.created_untrusted).toBe('external-tool');
  });

  it('keeps the clean cause a creator writes out, apart from a record that carries no answer', () => {
    const store = make();
    store.insert({ id: 'n', title: 'x', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'none' });
    store.insert({ id: 'c', title: 'y', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z' });
    const due = Object.fromEntries(store.getDue('2030-01-01T00:00:00.000Z').map((t) => [t.id, t.created_untrusted]));
    expect(due['n']).toBe('none');
    expect(due['c']).toBeUndefined();
  });

  it('an edit of the instruction only adds a mark: the clean cause written out never replaces one', () => {
    const store = make();
    store.insert({ id: 'm', title: 'x', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'conversation' });
    store.insert({ id: 'n', title: 'y', source: 'cron', effect: 'run_workflow', nextRunAt: '2020-01-01T00:00:00.000Z', createdUntrusted: 'none' });
    store.updateFields('m', { description: 'worded again', editedUntrusted: 'none' });
    store.updateFields('n', { description: 'worded again', editedUntrusted: 'none' });
    const read = (): Record<string, string | undefined> => Object.fromEntries(store.getDue('2030-01-01T00:00:00.000Z').map((t) => [t.id, t.created_untrusted]));
    expect(read()).toEqual({ m: 'conversation', n: 'none' });
    store.updateFields('n', { description: 'worded after reading', editedUntrusted: 'marker' });
    expect(read()).toEqual({ m: 'conversation', n: 'marker' });
  });
});

describe('TriggerStore — who wrote a trigger\'s text', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });
  function make(): { store: TriggerStore; textBy: (id: string) => string | null } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgt-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    const textBy = (id: string): string | null => (engine.getDb().prepare('SELECT text_by FROM triggers WHERE id = ?').get(id) as { text_by: string | null }).text_by;
    return { store: new TriggerStore(engine), textBy };
  }
  const plan = (store: TriggerStore): void => {
    store.insert({ id: 't', title: 'Report', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', textBy: 'owner' });
  };

  it('a title change without a writer clears the recorded one', () => {
    const { store, textBy } = make();
    plan(store);
    expect(textBy('t'), 'positive control: recorded at insert').toBe('owner');
    expect(store.updateFields('t', { title: 'Report v2' })).toBe(true);
    expect(store.getById('t')?.title).toBe('Report v2');
    expect(textBy('t')).toBeNull();
  });

  it('a title or description change with a writer records that writer', () => {
    const { store, textBy } = make();
    plan(store);
    store.updateFields('t', { title: 'Report v2', textBy: 'lynox' });
    expect(textBy('t')).toBe('lynox');
    store.updateFields('t', { description: 'every Monday', textBy: 'mandate:h@x.ch' });
    expect(textBy('t')).toBe('mandate:h@x.ch');
  });

  it('a change that leaves the text alone keeps the writer, also when a writer is passed', () => {
    const { store, textBy } = make();
    plan(store);
    expect(store.updateFields('t', { scheduleCron: '0 10 * * 1', status: 'in_progress', textBy: 'lynox' })).toBe(true);
    expect(store.getById('t'), 'positive control: the change landed').toMatchObject({ schedule_cron: '0 10 * * 1', status: 'in_progress' });
    expect(textBy('t')).toBe('owner');
  });

  it('a re-write of the same text without a writer (a re-armed bulk run) keeps the one recorded', () => {
    // The same title again: a re-arm or a backfill that carries the row's text over, not a new text.
    const { store, textBy } = make();
    const id = store.armBulkEffect({ runId: 'r1', effect: 'bulk_apply', title: 'Bulk', nextRunAt: '2026-01-01T00:00:00.000Z' });
    engines[0]!.getDb().prepare("UPDATE triggers SET text_by = 'owner' WHERE id = ?").run(id);
    expect(store.armBulkEffect({ runId: 'r1', effect: 'bulk_apply', title: 'Bulk', nextRunAt: '2026-02-01T00:00:00.000Z' })).toBe(id);
    expect(store.getById(id), 'positive control: the re-arm wrote the row').toMatchObject({ title: 'Bulk', next_run_at: '2026-02-01T00:00:00.000Z' });
    expect(textBy(id)).toBe('owner');
  });

  it('the grant id goes with a mandate writer only: written with it, cleared with it, kept with it', () => {
    const { store } = make();
    const grant = (id: string): string | null => (engines[0]!.getDb().prepare('SELECT text_by_mandate_id AS g FROM triggers WHERE id = ?').get(id) as { g: string | null }).g;
    store.insert({ id: 'm', title: 'A', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', textBy: 'mandate:h@x.ch', textMandateId: 'g1' });
    store.insert({ id: 'l', title: 'B', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', textBy: 'lynox', textMandateId: 'g1' });
    expect([grant('m'), grant('l')], 'an id beside no mandate names nobody').toEqual(['g1', null]);
    store.updateFields('m', { scheduleCron: '0 10 * * 1' });
    expect(grant('m'), 'a change that leaves the text alone keeps it').toBe('g1');
    store.updateFields('m', { title: 'A2', textBy: 'mandate:o@x.ch', textMandateId: 'g9' });
    expect(grant('m')).toBe('g9');
    store.updateFields('m', { title: 'A3', textBy: 'owner', textMandateId: 'g9' });
    expect(grant('m'), 'a new writer that is no mandate takes it away').toBeNull();
    store.updateFields('m', { title: 'A4' });
    expect(grant('m')).toBeNull();
  });

  it('a re-write without a writer keeps the grant beside the writer recorded, and one with a writer replaces both', () => {
    const { store } = make();
    const both = (id: string): unknown => engines[0]!.getDb().prepare('SELECT text_by, text_by_mandate_id FROM triggers WHERE id = ?').get(id);
    const id = store.armBulkEffect({ runId: 'r1', effect: 'bulk_apply', title: 'Bulk', nextRunAt: '2026-01-01T00:00:00.000Z' });
    engines[0]!.getDb().prepare("UPDATE triggers SET text_by = 'mandate:h@x.ch', text_by_mandate_id = 'g1' WHERE id = ?").run(id);
    store.armBulkEffect({ runId: 'r1', effect: 'bulk_apply', title: 'Bulk', nextRunAt: '2026-02-01T00:00:00.000Z' });
    expect(both(id)).toEqual({ text_by: 'mandate:h@x.ch', text_by_mandate_id: 'g1' });
    store.insert({ id: 't2', title: 'X', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', textBy: 'mandate:h@x.ch', textMandateId: 'g1' });
    store.insert({ id: 't2', title: 'X', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', textBy: 'owner' });
    expect(both('t2')).toEqual({ text_by: 'owner', text_by_mandate_id: null });
  });
});

describe('TriggerStore — the model tier a trigger runs at', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  const PAST = '2020-01-01T00:00:00.000Z';
  const CONFIRMED = '2026-06-01T00:00:00.000Z';
  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });
  function make(): { store: TriggerStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgt-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return { store: new TriggerStore(engine), engine };
  }
  const tierOf = (store: TriggerStore, id: string) => store.getDue('2030-01-01T00:00:00.000Z').find((t) => t.id === id)?.model_tier;

  it('a new trigger has no tier; a set tier reads back, and null clears it', () => {
    const { store } = make();
    store.insert({ id: 't', title: 'x', source: 'cron', effect: 'run_agent', nextRunAt: PAST, confirmedAt: CONFIRMED });
    expect(tierOf(store, 't')).toBeUndefined();
    expect(store.updateFields('t', { modelTier: 'deep' })).toBe(true);
    expect(tierOf(store, 't')).toBe('deep');
    expect(store.updateFields('t', { modelTier: null })).toBe(true);
    expect(tierOf(store, 't')).toBeUndefined();
  });

  it('a tier change keeps consent, as a schedule change does', () => {
    const { store } = make();
    store.insert({ id: 't', title: 'x', source: 'cron', effect: 'run_agent', nextRunAt: PAST, confirmedAt: CONFIRMED });
    store.updateFields('t', { modelTier: 'fast' });
    expect(store.get('t')?.confirmedAt).toBe(CONFIRMED);
  });

  it('a stored value is read through normalizeTier: a legacy alias maps, anything else is no choice', () => {
    const { store, engine } = make();
    store.insert({ id: 'a', title: 'x', source: 'cron', effect: 'run_agent', nextRunAt: PAST, confirmedAt: CONFIRMED });
    store.insert({ id: 'b', title: 'y', source: 'cron', effect: 'run_agent', nextRunAt: PAST, confirmedAt: CONFIRMED });
    engine.getDb().prepare("UPDATE triggers SET model_tier = 'opus' WHERE id = 'a'").run();
    engine.getDb().prepare("UPDATE triggers SET model_tier = 'gpt-9' WHERE id = 'b'").run();
    expect(tierOf(store, 'a')).toBe('deep');
    expect(tierOf(store, 'b')).toBeUndefined();
  });
});

describe('TriggerStore — run_agent consent gate (triggers-consent)', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  const PAST = '2020-01-01T00:00:00.000Z';
  const CONFIRMED = '2026-06-01T00:00:00.000Z';

  function make(): { store: TriggerStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgc-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return { store: new TriggerStore(engine), engine };
  }

  /** A run_agent trigger already due to fire (next_run_at in the past). */
  function dueRow(over: Partial<TriggerRow> = {}): TriggerRow {
    return {
      id: 't1', title: 'x', description: '', source: 'cron', effect: 'run_agent',
      conditionJson: JSON.stringify({ schedule_cron: '0 9 * * *', watch_config: null }),
      paramsJson: '{}', status: 'open', enabled: true, retryCount: 0,
      nextRunAt: PAST, ...over,
    };
  }

  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('migration adds the confirmed_at column; a fresh insert lands unconfirmed (fail-closed)', () => {
    const { store, engine } = make();
    const cols = (engine.getDb().prepare('PRAGMA table_info(triggers)').all() as Array<{ name: string }>)
      .map(c => c.name);
    expect(cols).toContain('confirmed_at');
    store.insert({ id: 'a', title: 'x', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * *', nextRunAt: PAST });
    expect(store.get('a')?.confirmedAt).toBeNull();
  });

  it('insert stamps confirmed_at when supplied (the human-consent path)', () => {
    const { store } = make();
    store.insert({ id: 'a', title: 'x', source: 'cron', effect: 'run_agent', nextRunAt: PAST, confirmedAt: CONFIRMED });
    expect(store.get('a')?.confirmedAt).toBe(CONFIRMED);
  });

  it('getDue EXCLUDES an unconfirmed run_agent trigger but INCLUDES a confirmed one', () => {
    const { store } = make();
    store.upsert(dueRow({ id: 'unconf', confirmedAt: null }));
    store.upsert(dueRow({ id: 'conf', confirmedAt: CONFIRMED }));
    const due = store.getDue();
    const ids = due.map(t => t.id);
    expect(ids).not.toContain('unconf');
    expect(ids).toContain('conf');
    expect(due.find(t => t.id === 'conf')?.confirmed_at).toBe(CONFIRMED);
  });

  it('getDue does NOT gate run_workflow / notify on confirmed_at', () => {
    const { store, engine } = make();
    engine.getDb().prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf', 'W', '{}')").run();
    store.upsert(dueRow({ id: 'wf1', effect: 'run_workflow', targetWorkflowId: 'wf', confirmedAt: null }));
    store.upsert(dueRow({ id: 'nt', effect: 'notify', confirmedAt: null }));
    expect(store.getDue().map(t => t.id)).toEqual(expect.arrayContaining(['wf1', 'nt']));
  });

  it('getDue gates a backup trigger on confirmed_at: only the Backups page\'s save stamps one', () => {
    const { store } = make();
    store.upsert(dueRow({ id: 'bk', effect: 'backup', confirmedAt: null }));
    store.upsert(dueRow({ id: 'bk-empty', effect: 'backup', confirmedAt: '' }));
    store.upsert(dueRow({ id: 'bk-ok', effect: 'backup', confirmedAt: CONFIRMED }));
    const due = store.getDue().map(t => t.id);
    expect(due).not.toContain('bk');
    expect(due).not.toContain('bk-empty');
    expect(due).toContain('bk-ok');
  });

  it('setConfirmedAt makes an unconfirmed trigger due in place (next_run_at preserved)', () => {
    const { store } = make();
    store.upsert(dueRow({ id: 'p', confirmedAt: null }));
    expect(store.getDue().map(t => t.id)).not.toContain('p');
    expect(store.setConfirmedAt('p', CONFIRMED)).toBe(true);
    const due = store.getDue();
    expect(due.map(t => t.id)).toContain('p');
    // next_run_at untouched — confirm-in-place, no reschedule mangling.
    expect(due.find(t => t.id === 'p')?.next_run_at).toBe(PAST);
  });

  it('editing the instruction (title/description) clears consent; schedule-only / status-only edits keep it', () => {
    const { store } = make();
    store.upsert(dueRow({ id: 'e', confirmedAt: CONFIRMED }));
    store.updateFields('e', { nextRunAt: PAST });        // reschedule only
    expect(store.get('e')?.confirmedAt).toBe(CONFIRMED);
    store.updateFields('e', { status: 'open' });          // status only
    expect(store.get('e')?.confirmedAt).toBe(CONFIRMED);
    store.updateFields('e', { title: 'repurposed instruction' }); // title edit
    expect(store.get('e')?.confirmedAt).toBeNull();
    // a description-only edit ALSO re-requires consent (the instruction changed).
    store.upsert(dueRow({ id: 'e2', confirmedAt: CONFIRMED }));
    store.updateFields('e2', { description: 'repurposed via description' });
    expect(store.get('e2')?.confirmedAt).toBeNull();
  });
});

describe('TriggerStore — mandate gate (PRD customer-granted-operator-access §3.12, §3.13)', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  const PAST = '2020-01-01T00:00:00.000Z';
  const STAMP = '2026-10-08T00:00:00.000Z';
  const MANDATE = 'mandate:eva@kanzlei.example';

  function make(): { store: TriggerStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgm-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    engine.getDb().prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf', 'W', '{}')").run();
    return { store: new TriggerStore(engine), engine };
  }

  /** A run_workflow schedule already due — the effect whose stamp lived on the workflow. */
  function insertWorkflowSchedule(store: TriggerStore, id: string, over: { createdBy?: string; createdMandateId?: string; confirmedAt?: string; confirmedBy?: string } = {}): void {
    store.insert({ id, title: 'x', source: 'cron', effect: 'run_workflow', scheduleCron: '0 9 * * *', nextRunAt: PAST, pipelineId: 'wf', ...over });
  }

  const dueIds = (store: TriggerStore): string[] => store.getDue().map(t => t.id);

  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('a workflow schedule a mandate created is not due until the owner stamps it', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 'm', { createdBy: MANDATE });
    expect(dueIds(store)).not.toContain('m');
    expect(store.setConfirmedAt('m', STAMP, 'owner')).toBe(true);
    expect(dueIds(store)).toContain('m');
  });

  it('writes the connections a stamp lists with the stamp, and drops them with any later stamp or its removal', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 's', { createdBy: MANDATE });
    expect(store.getStampConnections('s')).toEqual({ confirmedAt: null, stampConnections: null });
    store.setConfirmedAt('s', STAMP, 'owner', '{"listed":1}');
    expect(store.getStampConnections('s')).toEqual({ confirmedAt: STAMP, stampConnections: '{"listed":1}' });
    // A stamp written without a list leaves none behind, whatever the one before listed.
    store.setConfirmedAt('s', '2026-10-09T00:00:00.000Z', 'owner');
    expect(store.getStampConnections('s')).toEqual({ confirmedAt: '2026-10-09T00:00:00.000Z', stampConnections: null });
    store.setConfirmedAt('s', STAMP, 'owner', '{"listed":2}');
    // Taking the stamp away takes the list with it, even when a list is passed.
    store.setConfirmedAt('s', null, undefined, '{"listed":3}');
    expect(store.getStampConnections('s')).toEqual({ confirmedAt: null, stampConnections: null });
    expect(store.getStampConnections('missing')).toBeUndefined();
  });

  // An empty stamp is no stamp, on both sides: the due query reads '' as it reads NULL, as the
  // JS checks (`!confirmed_at`) do. Where they disagreed, '' would let a mandate's schedule run.
  it('reads an empty stamp as none: a mandate\'s schedule stamped \'\' is not due', () => {
    const { store, engine } = make();
    insertWorkflowSchedule(store, 'e', { createdBy: MANDATE, confirmedAt: STAMP, confirmedBy: 'owner' });
    expect(dueIds(store)).toContain('e');
    engine.getDb().prepare("UPDATE triggers SET confirmed_at = '' WHERE id = 'e'").run();
    expect(dueIds(store)).not.toContain('e');
    expect(mandateNeedsOwnerStamp(store.getById('e')!)).toBe(true);
  });

  it('reads an empty stamp as none for the run_agent consent gate as well', () => {
    const { store } = make();
    store.insert({ id: 'a', title: 'x', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * *', nextRunAt: PAST, confirmedAt: '' });
    store.insert({ id: 'b', title: 'x', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * *', nextRunAt: PAST, confirmedAt: STAMP });
    expect(dueIds(store)).toEqual(['b']);
  });

  it('a re-write with an empty stamp drops who stamped, as one with none does', () => {
    const { store } = make();
    const row = {
      id: 'u', title: 'x', description: '', source: 'cron' as const, effect: 'run_agent' as const,
      conditionJson: JSON.stringify({ schedule_cron: '0 9 * * *', watch_config: null }), paramsJson: '{}',
      status: 'open' as const, enabled: true, retryCount: 0,
    };
    store.upsert({ ...row, confirmedAt: STAMP, confirmedBy: 'owner' });
    expect(store.getById('u')!.confirmed_by).toBe('owner');
    store.upsert({ ...row, confirmedAt: '' });
    expect(store.getById('u')!.confirmed_by ?? null).toBeNull();
  });

  it('the owner path is unchanged: an owner-created and an untagged workflow schedule are due without a schedule stamp', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 'own', { createdBy: 'owner' });
    insertWorkflowSchedule(store, 'legacy'); // no tag: rows from before v20, or the agent tool
    expect(dueIds(store)).toEqual(expect.arrayContaining(['own', 'legacy']));
  });

  it('the gate covers every effect, not only run_workflow', () => {
    const { store } = make();
    for (const effect of ['notify', 'backup'] as const) {
      store.insert({ id: `m-${effect}`, title: 'x', source: 'cron', effect, scheduleCron: '0 9 * * *', nextRunAt: PAST, createdBy: MANDATE });
    }
    expect(dueIds(store)).not.toContain('m-notify');
    expect(dueIds(store)).not.toContain('m-backup');
  });

  it('a mandate change to an owner schedule clears its stamp and holds it until the owner stamps again', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 'own', { createdBy: 'owner', confirmedAt: STAMP, confirmedBy: 'owner' });
    expect(dueIds(store)).toContain('own');
    expect(store.markEditedBy('own', principalFromTag(MANDATE), true)).toBe(true);
    const row = store.getById('own')!;
    expect(row.edited_by).toBe(MANDATE);
    expect(row.confirmed_at).toBeUndefined();
    expect(row.confirmed_by).toBeUndefined();
    expect(dueIds(store)).not.toContain('own');
    store.setConfirmedAt('own', STAMP, 'owner');
    expect(dueIds(store)).toContain('own');
  });

  it('records who stamped, and drops it with the stamp', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 'w', { createdBy: MANDATE });
    store.setConfirmedAt('w', STAMP, 'owner');
    expect(store.getById('w')!.confirmed_by).toBe('owner');
    store.setConfirmedAt('w', null, 'owner');
    expect(store.getById('w')!.confirmed_by).toBeUndefined();
  });

  it('never replaces the creator when the row is written again', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 'c', { createdBy: MANDATE });
    // A re-projection of the same row, as the S3d backfill writes it, with no creator.
    const rec = store.getById('c')!;
    store.upsert({ ...triggerRecordToRow({ ...rec, created_by: undefined }) });
    expect(store.getById('c')!.created_by).toBe(MANDATE);
    // …and with a different creator.
    store.upsert({ ...triggerRecordToRow({ ...rec, created_by: 'owner' }) });
    expect(store.getById('c')!.created_by).toBe(MANDATE);
    expect(dueIds(store)).not.toContain('c');
  });

  it('the owner\'s stamp takes a mandate\'s schedule over: the owner\'s later rename does not hold it again', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 't', { createdBy: MANDATE });
    store.setConfirmedAt('t', STAMP, 'owner');
    expect(store.getById('t')!.edited_by).toBe('owner');
    // The owner renames it: the instruction changed, so the stamp goes (as before v20)…
    store.updateFields('t', { title: 'Renamed by the owner' });
    const row = store.getById('t')!;
    expect(row.confirmed_at).toBeUndefined();
    expect(row.confirmed_by).toBeUndefined();
    // …and a run_workflow schedule the owner changed stays due, as it did before v20.
    expect(dueIds(store)).toContain('t');
    // A mandate's change after that holds it again.
    store.markEditedBy('t', principalFromTag(MANDATE), true);
    expect(dueIds(store)).not.toContain('t');
  });

  it('keeps the creating mandate\'s grant with its tag, and an owner\'s or an untagged row keeps none', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 'm', { createdBy: MANDATE, createdMandateId: 'grant-a' });
    insertWorkflowSchedule(store, 'o', { createdBy: 'owner', createdMandateId: 'grant-a' });
    insertWorkflowSchedule(store, 'e', { createdMandateId: 'grant-a' });
    expect(store.getById('m')!.created_mandate_id).toBe('grant-a');
    expect(store.getById('o')!.created_mandate_id).toBeUndefined();
    expect(store.getById('e')!.created_mandate_id).toBeUndefined();
  });

  it('a re-write never lends another grant to the creator\'s tag, not even to one recorded without a grant', () => {
    const { store, engine } = make();
    insertWorkflowSchedule(store, 'g', { createdBy: MANDATE, createdMandateId: 'grant-a' });
    // A row from before v44: the creator's tag, and no grant.
    insertWorkflowSchedule(store, 'old', { createdBy: MANDATE });
    engine.getDb().prepare("UPDATE triggers SET created_mandate_id = NULL WHERE id = 'old'").run();
    for (const id of ['g', 'old']) {
      const rec = store.getById(id)!;
      store.upsert({ ...triggerRecordToRow({ ...rec, created_by: 'mandate:other@kanzlei.example', created_mandate_id: 'grant-b' }) });
    }
    expect(store.getById('g')).toMatchObject({ created_by: MANDATE, created_mandate_id: 'grant-a' });
    expect(store.getById('old')!.created_by).toBe(MANDATE);
    expect(store.getById('old')!.created_mandate_id).toBeUndefined();
  });

  it('keeps the last mandate that changed a trigger through the owner\'s stamp and the owner\'s own change', () => {
    const { store, engine } = make();
    insertWorkflowSchedule(store, 'k', { createdBy: 'owner', confirmedAt: STAMP, confirmedBy: 'owner' });
    expect(store.getById('k')!.mandate_edited_at).toBeUndefined();
    store.markEditedBy('k', { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'grant-e' }, true);
    expect(store.getById('k')).toMatchObject({ edited_by: MANDATE, mandate_editor: MANDATE, mandate_editor_id: 'grant-e' });
    // When the mandate changed it (v45): set by the mandate's change, moved into the past here so
    // that a write which set it again would show.
    expect(store.getById('k')!.mandate_edited_at).toEqual(expect.any(String));
    engine.getDb().prepare("UPDATE triggers SET mandate_edited_at = '2020-01-01 00:00:00' WHERE id = 'k'").run();
    store.setConfirmedAt('k', STAMP, 'owner');
    store.markEditedBy('k', OWNER_PRINCIPAL, false);
    store.markEditedBy('k', OWNER_PRINCIPAL, true);
    store.updateFields('k', { title: 'Renamed by the owner' });
    expect(store.getById('k')).toMatchObject({ edited_by: 'owner', mandate_editor: MANDATE, mandate_editor_id: 'grant-e', mandate_edited_at: '2020-01-01 00:00:00' });
    // A second mandate's change replaces it, grant and all, and a mandate with no grant leaves no grant.
    store.markEditedBy('k', { kind: 'mandate', email: 'max@kanzlei.example' }, true);
    expect(store.getById('k')).toMatchObject({ mandate_editor: 'mandate:max@kanzlei.example' });
    expect(store.getById('k')!.mandate_editor_id).toBeUndefined();
    expect(store.getById('k')!.mandate_edited_at).not.toBe('2020-01-01 00:00:00');
  });

  it('a re-write keeps the stamper with the stamp and drops it when the stamp goes', () => {
    const { store } = make();
    insertWorkflowSchedule(store, 's', { createdBy: MANDATE, confirmedAt: STAMP, confirmedBy: 'owner' });
    const rec = store.getById('s')!;
    // Written again with the stamp but no stamper: the recorded stamper stays.
    store.upsert({ ...triggerRecordToRow({ ...rec, confirmed_by: undefined }) });
    expect(store.getById('s')!.confirmed_by).toBe('owner');
    // Written again without the stamp: a stamper with no stamp would name a confirmation that is gone.
    store.upsert({ ...triggerRecordToRow({ ...rec, confirmed_at: undefined }) });
    expect(store.getById('s')!.confirmed_at).toBeUndefined();
    expect(store.getById('s')!.confirmed_by).toBeUndefined();
  });
});

describe('TriggerStore — isLive, the will-it-still-fire read beside getDue', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  const PAST = '2020-01-01T00:00:00.000Z';

  function make(): TriggerStore {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgl-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return new TriggerStore(engine);
  }

  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('agrees with getDue on every trigger that is due and free', () => {
    const store = make();
    const add = (id: string, over: Record<string, unknown> = {}): void => {
      store.insert({ id, title: 'x', source: 'manual', effect: 'notify', nextRunAt: PAST, ...over } as Parameters<TriggerStore['insert']>[0]);
    };
    add('open');
    add('completed'); store.updateFields('completed', { status: 'completed' });
    add('waiting'); store.updateFields('waiting', { status: 'waiting' });
    // A stopped one-shot whose time was set again (`task_update run_at`): ended like `completed`.
    add('stopped'); store.updateFields('stopped', { status: 'stopped' });
    add('failed-once'); store.updateFields('failed-once', { status: 'failed' });
    add('failed-cron', { source: 'cron', scheduleCron: '0 9 * * *' }); store.updateFields('failed-cron', { status: 'failed' });
    add('disabled'); store.setEnabled('disabled', false);
    add('unconfirmed-agent', { effect: 'run_agent' });
    add('mandate-unstamped', { createdBy: 'mandate:eva@kanzlei.example' });
    add('no-next', { nextRunAt: null });
    const due = new Set(store.getDue().map((t) => t.id));
    // Both answers per row, so a row where they part is named in the failure.
    const rows = ['open', 'completed', 'waiting', 'stopped', 'failed-once', 'failed-cron', 'disabled', 'unconfirmed-agent', 'mandate-unstamped', 'no-next']
      .map((id) => [id, store.isLive(id), due.has(id)]);
    expect(rows.filter(([, live, isDue]) => live !== isDue)).toEqual([]);
    expect(rows.filter(([, live]) => live).map(([id]) => id)).toEqual(['open', 'failed-cron']);
  });

  it('counts a trigger armed for later, and one a live lease holds, though neither is due now', () => {
    const store = make();
    const later = new Date(Date.now() + 60_000).toISOString();
    store.insert({ id: 'later', title: 'x', source: 'manual', effect: 'notify', nextRunAt: later });
    store.insert({ id: 'held', title: 'x', source: 'manual', effect: 'notify', nextRunAt: PAST });
    expect(store.claimLease('held', 'w', later, new Date().toISOString())).toBe('claimed');
    store.updateFields('held', { status: 'completed' });
    const due = store.getDue().map((t) => t.id);
    expect(due).toEqual([]);
    expect([store.isLive('later'), store.isLive('held'), store.isLive('gone')]).toEqual([true, true, false]);
  });
});

describe('TriggerStore — getById prefers the exact row', () => {
  it('returns the row with this id, not a longer one that starts with it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trgx-'));
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    try {
      const store = new TriggerStore(engine);
      // The longer id first, so a scan in insertion order meets it before the exact one.
      store.insert({ id: 'abc-longer', title: 'longer', source: 'manual', effect: 'notify' });
      store.insert({ id: 'abc', title: 'exact', source: 'manual', effect: 'notify' });
      expect(store.getById('abc')?.title).toBe('exact');
      expect(store.getById('abc-l')?.title).toBe('longer');
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the hosts an owner\'s stamp showed (confirmed_hosts)', () => {
  const STAMPED = '2026-11-01T00:00:00.000Z';
  function withStore(fn: (store: TriggerStore, engine: EngineDb) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trg-hosts-'));
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    try {
      const store = new TriggerStore(engine);
      store.insert({ id: 'h', title: 'Prices', description: 'read https://shop.example/prices', source: 'cron', effect: 'run_agent', createdUntrusted: 'conversation' });
      fn(store, engine);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const stamped = (store: TriggerStore): void => {
    store.setConfirmedAt('h', STAMPED, 'owner', undefined, ['shop.example']);
    expect(store.getConfirmedHosts('h'), 'positive control: the stamp carries the hosts').toEqual({ confirmedAt: STAMPED, confirmedHosts: ['shop.example'] });
  };

  it('a stamp written without hosts clears the hosts an earlier stamp carried', () => {
    withStore((store) => {
      stamped(store);
      store.setConfirmedAt('h', '2026-11-02T00:00:00.000Z', 'owner');
      expect(store.getConfirmedHosts('h')).toEqual({ confirmedAt: '2026-11-02T00:00:00.000Z', confirmedHosts: null });
    });
  });

  it('taking the stamp away takes the hosts with it, even when hosts are passed', () => {
    withStore((store) => {
      stamped(store);
      store.setConfirmedAt('h', null, undefined, undefined, ['shop.example']);
      expect(store.getConfirmedHosts('h')).toEqual({ confirmedAt: null, confirmedHosts: null });
    });
  });

  it.each([
    ['title', { title: 'Prices again' }],
    ['description', { description: 'read https://other.example/prices' }],
  ] as const)('an edit of the %s clears the hosts with the stamp', (_field, edit) => {
    withStore((store) => {
      stamped(store);
      expect(store.updateFields('h', edit)).toBe(true);
      expect(store.getConfirmedHosts('h')).toEqual({ confirmedAt: null, confirmedHosts: null });
    });
  });

  it('a schedule-only edit keeps the stamp and its hosts', () => {
    withStore((store) => {
      stamped(store);
      store.updateFields('h', { scheduleCron: '0 10 * * *' });
      expect(store.getConfirmedHosts('h')).toEqual({ confirmedAt: STAMPED, confirmedHosts: ['shop.example'] });
    });
  });

  it('a change by someone other than the owner clears the hosts with the stamp', () => {
    withStore((store) => {
      stamped(store);
      store.markEditedBy('h', { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'grant-e' }, true);
      expect(store.getConfirmedHosts('h')).toEqual({ confirmedAt: null, confirmedHosts: null });
    });
  });

  it('a re-write of the row clears the hosts, whatever stamp it writes', () => {
    withStore((store) => {
      stamped(store);
      store.upsert(triggerRecordToRow({ ...store.getById('h')!, confirmed_at: STAMPED }));
      expect(store.getConfirmedHosts('h')).toEqual({ confirmedAt: STAMPED, confirmedHosts: null });
    });
  });

  it('no trigger read hands out the hosts', () => {
    withStore((store) => {
      stamped(store);
      expect(store.getById('h')).not.toHaveProperty('confirmed_hosts');
      expect(JSON.stringify(store.getById('h'))).not.toContain('confirmed_hosts');
    });
  });

  it('no trigger list hands out the hosts, by field or by value', () => {
    withStore((store) => {
      stamped(store);
      const listed = store.listFiltered();
      expect(listed.map((t) => t.id), 'positive control: the stamped plan is listed').toEqual(['h']);
      expect(listed[0]!.confirmed_at, 'positive control: the stamp itself is read').toBe(STAMPED);
      expect(listed[0]).not.toHaveProperty('confirmed_hosts');
      // The hosts as stored: their value nowhere in the record, under any name.
      expect(Object.values(listed[0]!).filter((v) => typeof v === 'string' && v.includes('["shop.example"]'))).toEqual([]);
    });
  });
});
