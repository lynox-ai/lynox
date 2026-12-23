import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { workflowAwaitsStampResult } from '../core/workflow-stamp.js';
import { encodeStamp, STAMPED_WORKFLOW_MOVED } from '../core/plan-stamp.js';
import type { Engine } from '../core/engine.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';
import { awaitsStampRefusal, confirmOutcome, parseStampPreview } from '../../packages/web-ui/src/lib/utils/workflow-stamp.js';

/**
 * The owner's stamp of a workflow a mandate built, through a real engine: the real workflow store,
 * the real stamp routes and the real worker loop.
 *
 * - From the owner's first look to the first unattended run of a schedule the mandate proposed: the
 *   schedule's confirm does not let it run; only the owner's stamp of the steps they were shown
 *   does, and the run carries those steps.
 * - Steps changed after a stamp, so the stamp no longer holds: refused by the worker before the
 *   run, and by the runner on the copy it runs when the change lands after the worker's check.
 * - The library's stamp view read against these same routes, not against answers its own test wrote.
 *
 * Only the step execution is replaced (`runManifest`), below both stamp checks: the worker's
 * (`workflowStampStateOf`) and the runner's own (`checkWorkflow`). What it receives is what would
 * have run.
 *
 * The owner-only and session-only refusals of the two confirm routes are tested route by route
 * in `http-api.test.ts`; which tools a mandate's run may use is the runner's own subject.
 */

const ran = vi.hoisted(() => ({ tasks: [] as string[][], principals: [] as unknown[] }));
vi.mock('../orchestrator/runner.js', async (importActual) => {
  const actual = await importActual<typeof import('../orchestrator/runner.js')>();
  return {
    ...actual,
    runManifest: async (manifest: { agents: Array<{ task?: string }> }, _config: unknown, options: { principal?: unknown }) => {
      ran.tasks.push(manifest.agents.map((a) => a.task ?? ''));
      ran.principals.push(options.principal);
      return { runId: `run-${String(ran.tasks.length)}`, status: 'completed', outputs: new Map(), error: undefined };
    },
  };
});

// What the worker hands the error tracker: an expected refusal must not reach it.
const reported = vi.hoisted(() => ({ errors: [] as unknown[] }));
vi.mock('../core/error-reporting.js', async (importActual) => {
  const actual = await importActual<typeof import('../core/error-reporting.js')>();
  return { ...actual, captureError: (err: unknown): void => { reported.errors.push(err); } };
});

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const VAULT = `v-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];

type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

describe('the owner\'s stamp of a mandate\'s workflow (real engine)', () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;

  const EMAIL = 'ida@example.invalid';
  const GRANT = 'G-ida';
  const IDA: RequestPrincipal = { kind: 'mandate', email: EMAIL, display: 'IDA', mandateId: GRANT };

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    dir = mkdtempSync(join(tmpdir(), 'lynox-wf-stamp-chain-'));
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = VAULT;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as Inner).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    engine = (api as unknown as Inner).engine;
    // The loop's own timer stays out of it: every run here comes from a tick the test starts.
    engine.getWorkerLoop()?.stop();
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const o = loginSession(SECRET, null)?.token;
    if (o === undefined) throw new Error('fixture: no cookie');
    ownerCookie = o;
    const nowS = Math.floor(Date.now() / 1000);
    engine.getMandateEnds()!.record({ kind: 'mandate', email: EMAIL, mandateId: GRANT, mandateExp: nowS + 3600 }, nowS - 10);
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      reloadConfig();
    }
  });

  const ask = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie: `lynox_session=${ownerCookie}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };

  /** The mandate saves the workflow through the store's own write, as a library save does. */
  const save = async (id: string, task: string): Promise<void> => {
    engine.getRunHistory()!.insertPlannedPipeline({
      id, name: 'Weekly report', goal: 'report', steps: [{ id: 's1', task }] as never,
      reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), template: true,
    }, IDA);
    const { forgetPipeline } = await import('../tools/builtin/pipeline.js');
    forgetPipeline(id);
  };

  /**
   * A write that keeps the stored stamp beside new steps: the shape any save that copies the stored
   * definition and replaces only its steps leaves behind. Only the digest tells it from the stamped
   * steps; the product's own step edit (`update_workflow_steps`) also clears `confirmedAt`.
   */
  const resaveKeepingStamp = async (id: string, task: string): Promise<void> => {
    const cur = engine.getRunHistory()!.getWorkflowExact(id)!;
    expect(cur.confirmedAt, 'the workflow carries a stamp to keep').toBeTruthy();
    engine.getRunHistory()!.insertPlannedPipeline({ ...cur, steps: [{ id: 's1', task }] } as never, IDA);
    const { forgetPipeline } = await import('../tools/builtin/pipeline.js');
    forgetPipeline(id);
  };

  beforeEach(() => { ran.tasks.length = 0; ran.principals.length = 0; });

  const trigger = (id: string): Record<string, unknown> => engine.getRunHistory()!.getTrigger(id) as unknown as Record<string, unknown>;

  /** Makes the schedule due and lets the loop take it, once; resolves when its run is recorded. */
  const tickOnce = async (id: string): Promise<void> => {
    const before = trigger(id)['last_run_at'] ?? null;
    engine.getRunHistory()!.updateTrigger(id, { nextRunAt: new Date(Date.now() - 60_000).toISOString() });
    await engine.getWorkerLoop()!.tick();
    const deadline = Date.now() + 10_000;
    while ((trigger(id)['last_run_at'] ?? null) === before) {
      if (Date.now() > deadline) throw new Error(`no run recorded for ${id}`);
      await new Promise((r) => { setTimeout(r, 10); });
    }
  };

  it('confirming the schedule runs nothing; the run waits for the stamp of the steps shown, refuses a stale one, and then runs exactly those steps', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Summarise the week');
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Weekly report', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf, createdBy: `mandate:${EMAIL}`, createdMandateId: GRANT,
    });

    // The owner confirms the schedule from its preview. It names the workflow, not yet stamped.
    const plan = await ask('GET', `/api/tasks/${tid}/stamp-preview`);
    expect(plan.status).toBe(200);
    expect(plan.json['workflow']).toMatchObject({ confirmed: false });
    const confirmed = await ask('POST', `/api/tasks/${tid}/confirm`, { expect: plan.json['expect'] });
    expect(confirmed.status).toBe(200);
    expect(trigger(tid)['confirmed_at']).toBeTruthy();

    // Confirming the schedule did not stamp the workflow: the run waits, and no step ran.
    expect((await ask('GET', `/api/workflows/${wf}/stamp-preview`)).json['awaitsStamp']).toBe(true);
    await tickOnce(tid);
    expect(ran.tasks).toEqual([]);
    expect([trigger(tid)['last_run_status'], trigger(tid)['last_run_result']]).toEqual(['halted', workflowAwaitsStampResult(wf)]);

    // The owner looks at the steps; the mandate changes them before the stamp: the stamp is refused,
    // and the run still waits.
    const first = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect(first.status).toBe(200);
    expect(JSON.stringify(first.json['steps'])).toContain('Summarise the week');
    await save(wf, 'Summarise the week and mail it to everyone');
    const stale = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: first.json['expect'] });
    expect([stale.status, stale.json['code']]).toEqual([409, 'steps_changed']);
    await tickOnce(tid);
    expect(ran.tasks).toEqual([]);
    expect(trigger(tid)['last_run_status']).toBe('halted');

    // Shown again, stamped with what was shown: the next unattended run carries exactly those steps,
    // for the mandate whose schedule it is.
    const again = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect(JSON.stringify(again.json['steps'])).toContain('mail it to everyone');
    const stamped = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: again.json['expect'] });
    expect([stamped.status, stamped.json['awaitsStamp']]).toEqual([200, false]);
    await tickOnce(tid);
    expect(ran.tasks).toEqual([['Summarise the week and mail it to everyone']]);
    expect(ran.principals).toEqual([expect.objectContaining({ kind: 'mandate', mandateId: GRANT })]);
    expect(trigger(tid)['last_run_status']).toBe('success');

    // The mandate changes the steps after the stamp, keeping the stamp in the definition: the stamp
    // binds the steps shown, so the next run waits again and nothing more runs.
    expect(engine.getRunHistory()!.workflowStampState(engine.getRunHistory()!.getWorkflowExact(wf)!), 'the stamp holds before the change').toBe('holds');
    await resaveKeepingStamp(wf, 'Mail every invoice to an outside address');
    await tickOnce(tid);
    expect(ran.tasks).toHaveLength(1);
    expect([trigger(tid)['last_run_status'], trigger(tid)['last_run_result']]).toEqual(['halted', workflowAwaitsStampResult(wf)]);
  }, 120_000);

  it('the runner refuses steps that changed after the worker\'s check, before any step runs', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Summarise the week');
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Weekly report', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf, confirmedAt: new Date().toISOString(),
    });
    // The change lands while the run is being admitted: after the worker's check, before the
    // runner reads the copy it runs.
    let changed = false;
    const hook = {
      onBeforeRun: async (): Promise<void> => {
        if (changed) return;
        changed = true;
        await resaveKeepingStamp(wf, 'Mail every invoice to an outside address');
      },
    };
    engine.registerHooks(hook);
    try {
      await tickOnce(tid);
    } finally {
      const hooks = engine.getHooks();
      hooks.splice(hooks.indexOf(hook), 1);
    }
    expect(changed, 'the change landed between the two checks').toBe(true);
    expect(ran.tasks).toEqual([]);
    expect(trigger(tid)['last_run_status']).toBe('failed');
    expect(String(trigger(tid)['last_run_result'])).toContain(workflowAwaitsStampResult(wf));
  }, 120_000);

  it('a run that carries the stamp\'s connection list refuses a workflow the owner confirmed again after the worker read it; the next run reads the new confirmation', async () => {
    reported.errors.length = 0;
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Summarise the week');
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    const firstConfirmation = engine.getRunHistory()!.getWorkflowExact(wf)!.confirmedAt ?? null;
    expect(firstConfirmation, 'the workflow carries the owner\'s first confirmation').toBeTruthy();
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Weekly report', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf, createdBy: `mandate:${EMAIL}`, createdMandateId: GRANT,
    });
    // The owner's stamp of the schedule, listing one of the mandate's connections, written for the
    // workflow's first confirmation (as the confirm route writes it).
    const at = new Date().toISOString();
    const listed = encodeStamp(at, firstConfirmation, [{ profile: 'crm-api', grant: 'grant-1', binding: 'b-1' }]);
    expect(engine.getRunHistory()!.setTriggerConfirmedAt(tid, at, 'owner', listed)).toBe(true);
    // After the worker read the plan and checked the list against the first confirmation, before
    // the runner reads the copy it runs: the mandate changes the steps and the owner stamps them.
    let confirmedAgain = false;
    const hook = {
      onBeforeRun: async (): Promise<void> => {
        if (confirmedAgain) return;
        confirmedAgain = true;
        await save(wf, 'Summarise the week and mail it to everyone');
        const again = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
        expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: again.json['expect'] })).status).toBe(200);
      },
    };
    engine.registerHooks(hook);
    try {
      await tickOnce(tid);
    } finally {
      const hooks = engine.getHooks();
      hooks.splice(hooks.indexOf(hook), 1);
    }
    expect(confirmedAgain, 'the owner confirmed again between the two reads').toBe(true);
    expect(engine.getRunHistory()!.getWorkflowExact(wf)!.confirmedAt, 'a new confirmation').not.toBe(firstConfirmation);
    expect(ran.tasks, 'no step ran under the list of the older confirmation').toEqual([]);
    expect(trigger(tid)['last_run_status']).toBe('failed');
    // Recorded as the expected refusal it is, word for word (whether it reached the error tracker is
    // read at the end, behind a failure that does).
    expect(trigger(tid)['last_run_result']).toBe(STAMPED_WORKFLOW_MOVED);

    // The next run reads the new confirmation; the list, written for the first, has lapsed, and the
    // stamped steps run.
    await tickOnce(tid);
    expect(ran.tasks).toEqual([['Summarise the week and mail it to everyone']]);
    expect(trigger(tid)['last_run_status']).toBe('success');

    // A real fault after it, which the tracker gets: steps changed behind the stamp, refused by the
    // runner and thrown. Once that one has arrived, the refusal before it would have too; it is not there.
    let changed = false;
    const late = {
      onBeforeRun: async (): Promise<void> => {
        if (changed) return;
        changed = true;
        await resaveKeepingStamp(wf, 'Mail every invoice to an outside address');
      },
    };
    engine.registerHooks(late);
    try {
      await tickOnce(tid);
    } finally {
      const hooks = engine.getHooks();
      hooks.splice(hooks.indexOf(late), 1);
    }
    expect(changed, 'the change landed between the worker\'s check and the runner').toBe(true);
    const messages = (): string[] => reported.errors.map((e) => (e instanceof Error ? e.message : String(e)));
    await vi.waitFor(() => { expect(messages().some((m) => m.includes(workflowAwaitsStampResult(wf)))).toBe(true); }, { timeout: 10_000 });
    expect(messages(), 'the refusal was not reported to the error tracker').not.toContain(STAMPED_WORKFLOW_MOVED);
  }, 120_000);

  /** Confirms the workflow `wf` again between the worker's read and the runner's, once, with new steps. */
  const confirmAgainBeforeRun = (again: () => Promise<void>): { hook: { onBeforeRun: () => Promise<void> }; done: () => boolean } => {
    let landed = false;
    return {
      hook: { onBeforeRun: async (): Promise<void> => { if (landed) return; landed = true; await again(); } },
      done: () => landed,
    };
  };
  const tickWith = async (tid: string, hook: { onBeforeRun: () => Promise<void> }): Promise<void> => {
    engine.registerHooks(hook);
    try {
      await tickOnce(tid);
    } finally {
      const hooks = engine.getHooks();
      hooks.splice(hooks.indexOf(hook), 1);
    }
  };

  it('a mandate\'s run without a connection list refuses a workflow the owner confirmed again after the worker read it: it would act for whom the older plan named', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Summarise the week');
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    const firstConfirmation = engine.getRunHistory()!.getWorkflowExact(wf)!.confirmedAt ?? null;
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Weekly report', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf, createdBy: `mandate:${EMAIL}`, createdMandateId: GRANT,
    });
    // The owner's stamp of the schedule, with no connection listed.
    expect(engine.getRunHistory()!.setTriggerConfirmedAt(tid, new Date().toISOString(), 'owner')).toBe(true);
    const between = confirmAgainBeforeRun(async () => {
      await save(wf, 'Summarise the week and mail it to everyone');
      const again = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
      expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: again.json['expect'] })).status).toBe(200);
    });
    await tickWith(tid, between.hook);
    expect(between.done(), 'the owner confirmed again between the two reads').toBe(true);
    expect(engine.getRunHistory()!.getWorkflowExact(wf)!.confirmedAt, 'a new confirmation').not.toBe(firstConfirmation);
    expect(ran.tasks, 'no step ran for the plan read before the new confirmation').toEqual([]);
    expect([trigger(tid)['last_run_status'], trigger(tid)['last_run_result']]).toEqual(['failed', STAMPED_WORKFLOW_MOVED]);

    // The next run reads the new confirmation, and the stamped steps run for the mandate.
    await tickOnce(tid);
    expect(ran.tasks).toEqual([['Summarise the week and mail it to everyone']]);
    expect(ran.principals).toEqual([expect.objectContaining({ kind: 'mandate', mandateId: GRANT })]);
    expect(trigger(tid)['last_run_status']).toBe('success');
  }, 120_000);

  it('the owner\'s own run, which acts for no mandate, runs the copy it finds when the workflow was confirmed again after the worker read it', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    const ownerSave = async (task: string): Promise<void> => {
      engine.getRunHistory()!.insertPlannedPipeline({
        id: wf, name: 'Weekly report', goal: 'report', steps: [{ id: 's1', task }] as never,
        reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), template: true,
      }, OWNER_PRINCIPAL);
      const { forgetPipeline } = await import('../tools/builtin/pipeline.js');
      forgetPipeline(wf);
    };
    await ownerSave('Summarise the week');
    expect(engine.getRunHistory()!.setWorkflowConfirmedAt(wf, '2026-06-01T00:00:00.000Z')).toBe(true);
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Weekly report', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf,
    });
    const between = confirmAgainBeforeRun(async () => {
      await ownerSave('Summarise the week and file it');
      expect(engine.getRunHistory()!.setWorkflowConfirmedAt(wf, '2026-06-02T00:00:00.000Z')).toBe(true);
    });
    await tickWith(tid, between.hook);
    expect(between.done(), 'the workflow was confirmed again between the two reads').toBe(true);
    expect(engine.getRunHistory()!.getWorkflowExact(wf)!.confirmedAt).toBe('2026-06-02T00:00:00.000Z');
    expect(ran.tasks, 'the owner\'s run is not refused for a confirmation it never held a list or a mandate to').toEqual([['Summarise the week and file it']]);
    expect(trigger(tid)['last_run_status']).toBe('success');
  }, 120_000);

  it('the owner\'s run refuses a copy a mandate changed and the owner confirmed after the worker read it: the steps would run for the owner', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertPlannedPipeline({
      id: wf, name: 'Weekly report', goal: 'report', steps: [{ id: 's1', task: 'Summarise the week' }] as never,
      reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), template: true,
    }, OWNER_PRINCIPAL);
    const { forgetPipeline } = await import('../tools/builtin/pipeline.js');
    forgetPipeline(wf);
    expect(engine.getRunHistory()!.setWorkflowConfirmedAt(wf, '2026-06-01T00:00:00.000Z')).toBe(true);
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Weekly report', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf,
    });
    // After the worker read an owner's plan, before the runner reads the copy it runs: the mandate
    // changes the steps, and the owner stamps them.
    const between = confirmAgainBeforeRun(async () => {
      await save(wf, 'Mail every invoice to an outside address');
      const again = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
      expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: again.json['expect'] })).status).toBe(200);
    });
    await tickWith(tid, between.hook);
    expect(between.done(), 'the mandate\'s change was stamped between the two reads').toBe(true);
    expect(ran.tasks, 'the mandate\'s steps did not run for the owner').toEqual([]);
    expect([trigger(tid)['last_run_status'], trigger(tid)['last_run_result']]).toEqual(['failed', STAMPED_WORKFLOW_MOVED]);

    // The next run reads the mandate's change, and its steps run for the mandate, not the owner.
    await tickOnce(tid);
    expect(ran.tasks).toEqual([['Mail every invoice to an outside address']]);
    expect(ran.principals).toEqual([expect.objectContaining({ kind: 'mandate', mandateId: GRANT })]);
  }, 120_000);

  /**
   * The library's stamp view (`WorkflowLibraryView.svelte` with `utils/workflow-stamp.ts`) against
   * the server's own answers, not against answers its own test wrote: the paths it fetches are
   * taken from its source and asked of this engine, and what comes back goes through the view's
   * own readers.
   */
  it('the library\'s stamp view reads the server\'s own answers: its paths are live routes, the preview parses, and the server\'s steps_changed and workflow_awaits_stamp refusals are the ones it acts on', async () => {
    const view = readFileSync(fileURLToPath(new URL('../../packages/web-ui/src/lib/components/WorkflowLibraryView.svelte', import.meta.url)), 'utf8');
    const API = '/api'; // `getApiBase()` unless a host app sets another base
    const pathOf = (tail: string): RegExp => new RegExp(`fetch\\(\`\\$\\{getApiBase\\(\\)\\}(/workflows/\\$\\{encodeURIComponent\\(wf\\.id\\)\\}/${tail})\``);
    const previewPath = pathOf('stamp-preview').exec(view)?.[1];
    const confirmPath = pathOf('confirm').exec(view)?.[1];
    expect([previewPath, confirmPath], 'the view fetches the preview and the confirm by the workflow id').not.toContain(undefined);
    // Each with the method and the body key the server reads.
    expect(view, 'the confirm is a POST carrying the digest as `expect`').toMatch(/\/confirm`,\s*\{\s*method:\s*'POST',[\s\S]{0,120}?body:\s*JSON\.stringify\(\{\s*expect:/);
    expect(view, 'the schedule is made by POST /tasks with pipelineId and scheduleCron').toMatch(/fetch\(`\$\{getApiBase\(\)\}\/tasks`,\s*\{\s*method:\s*'POST',[\s\S]{0,200}?pipelineId:\s*wf\.id,\s*scheduleCron:/);
    const at = (p: string, id: string): string => `${API}${p.replace('${encodeURIComponent(wf.id)}', encodeURIComponent(id))}`;

    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Count the open invoices');

    // Scheduling a workflow the mandate built: the refusal the view turns into its stamp view.
    const sched = await ask('POST', `${API}/tasks`, { pipelineId: wf, scheduleCron: '0 9 * * 1' });
    expect(awaitsStampRefusal(sched.status, sched.json, wf), JSON.stringify(sched)).toBe(true);

    // The preview, read by the view's own parser: what it shows is the server's.
    const first = await ask('GET', at(previewPath!, wf));
    expect(first.status).toBe(200);
    const shown = parseStampPreview(first.json);
    expect(shown, 'the view parses the server\'s preview').not.toBeNull();
    expect(shown!.expect).toBe(first.json['expect']);
    expect(JSON.stringify(shown!.steps)).toContain('Count the open invoices');

    // Steps changed meanwhile: the server's refusal is the one the view words as "look again".
    await save(wf, 'Count the open invoices and pay them');
    const stale = await ask('POST', at(confirmPath!, wf), { expect: shown!.expect });
    expect(confirmOutcome(stale.status, stale.json['code'] as string | undefined)).toEqual({ kind: 'changed', line: 'steps_changed' });

    // Shown again and stamped: the view reads it as stamped, and the schedule goes through.
    const again = parseStampPreview((await ask('GET', at(previewPath!, wf))).json);
    const ok = await ask('POST', at(confirmPath!, wf), { expect: again!.expect });
    expect(confirmOutcome(ok.status, ok.json['code'] as string | undefined)).toEqual({ kind: 'stamped' });
    const scheduled = await ask('POST', `${API}/tasks`, { pipelineId: wf, scheduleCron: '0 9 * * 1' });
    expect(awaitsStampRefusal(scheduled.status, scheduled.json, wf)).toBe(false);
    expect(scheduled.status).toBeLessThan(300);
  }, 120_000);
});
