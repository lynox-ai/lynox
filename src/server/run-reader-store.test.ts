import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi, CONTAINED_THREAD_CODE } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { ToolContext } from '../core/tool-context.js';
import type { RunHistory } from '../core/run-history.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';

/**
 * The workflow run routes and the run history read by a person with access, on a booted engine
 * with its real run history: what the store returns is what the filters judge. A workflow that ran
 * from the owner's contained chat carries that chat's words into every run of it, a scheduled one
 * too (it names no chat), and into the run records its steps wrote (they name the run as their
 * chat). Such a run, its records and its statistics are left out or refused for that person; a
 * workflow from an open chat lists as before. Only the owner finds a run by the start of its id.
 */
describe('workflow runs and their records, read by a person with access (real store)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY'];
  const saved: Record<string, string | undefined> = {};
  const EVA: RequestPrincipal = { kind: 'mandate', email: 'eva@firm.example', mandateId: 'grant-eva' };
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;
  let who: RequestPrincipal = OWNER_PRINCIPAL;
  // The run records the steps of each scheduled run wrote.
  let schedStep = '';
  let openStep = '';
  // The run records of a run a step of the hidden scheduled run started, and of a run whose parent
  // is not recorded: both name their run as their chat.
  let nestedStep = '';
  let orphanStep = '';

  type Engine = { getToolContext: () => ToolContext; getRunHistory: () => RunHistory | null };
  const engine = (): Engine & Record<string, unknown> => (api as unknown as { engine: Engine & Record<string, unknown> }).engine;

  async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${SECRET}` } });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* not json */ }
    return { status: res.status, body };
  }
  const as = async <T>(p: RequestPrincipal, f: () => Promise<T>): Promise<T> => { who = p; try { return await f(); } finally { who = OWNER_PRINCIPAL; } };

  const SHOP_RUN = '5a1b2c3d-0000-4000-8000-000000000001';
  const SCHED_RUN = '6b2c3d4e-0000-4000-8000-000000000002';
  const OPEN_RUN = '7c3d4e5f-0000-4000-8000-000000000003';
  const OPEN_SCHED_RUN = '8d4e5f60-0000-4000-8000-000000000004';
  const NESTED_RUN = '9e5f6071-0000-4000-8000-000000000005';
  const ORPHAN_RUN = 'af607182-0000-4000-8000-000000000006';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-run-reader-store-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    api.setPrincipalResolverForTesting(() => who);
    engine()['getMandateEnds'] = () => ({ record: (): void => {}, isLive: (): boolean => true });
    engine().getToolContext().containment!.contain({ kind: 'thread', id: 't-shop' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');

    const history = engine().getRunHistory()!;
    history.insertPlannedPipeline({ id: 'flow-shop', name: 'Offer for Jane', goal: '', steps: [{ id: 'write', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-12-01T00:00:00.000Z' }, null);
    history.insertPlannedPipeline({ id: 'flow-open', name: 'Weekly report', goal: '', steps: [{ id: 'sum', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-12-01T00:00:00.000Z' }, null);
    history.insertPipelineRun({ id: SHOP_RUN, manifestName: 'Offer for Jane', status: 'completed', manifestJson: '{}', workflowId: 'flow-shop', originThreadId: 't-shop' });
    history.insertPipelineRun({ id: SCHED_RUN, manifestName: 'Offer for Jane', status: 'completed', manifestJson: '{}', workflowId: 'flow-shop' });
    history.insertPipelineRun({ id: OPEN_RUN, manifestName: 'Weekly report', status: 'completed', manifestJson: '{}', workflowId: 'flow-open', originThreadId: 't-open' });
    history.insertPipelineRun({ id: OPEN_SCHED_RUN, manifestName: 'Weekly report', status: 'completed', manifestJson: '{}', workflowId: 'flow-open' });
    history.insertPipelineStepResult({ pipelineRunId: SCHED_RUN, stepId: 'zebra-step', status: 'completed', costUsd: 0.01 });
    history.insertPipelineStepResult({ pipelineRunId: OPEN_SCHED_RUN, stepId: 'robin-step', status: 'completed', costUsd: 0.01 });
    // What a step writes: a run record whose chat is the workflow run, its task the step's.
    schedStep = history.insertRun({ sessionId: SCHED_RUN, taskText: 'Write the offer, zebrafinch', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step' });
    openStep = history.insertRun({ sessionId: OPEN_SCHED_RUN, taskText: 'Sum the week, hummingbird', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step' });
    history.insertToolCall({ runId: schedStep, toolName: 'http_request', inputJson: '{}', outputJson: 'Jane Roe', durationMs: 1, sequenceOrder: 0 });
    // A run a step of the scheduled run started: it names its parent, and neither a workflow nor a chat.
    history.insertPipelineRun({ id: NESTED_RUN, manifestName: 'Draft the offer', status: 'completed', manifestJson: '{}', parentRunId: SCHED_RUN });
    history.insertPipelineRun({ id: ORPHAN_RUN, manifestName: 'Draft the offer', status: 'completed', manifestJson: '{}', parentRunId: 'a-run-not-recorded' });
    nestedStep = history.insertRun({ sessionId: NESTED_RUN, taskText: 'Draft the offer, kingfisher', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step' });
    orphanStep = history.insertRun({ sessionId: ORPHAN_RUN, taskText: 'Draft the offer, nightjar', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step' });
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  it('GET /api/workflows leaves out the runs of a workflow from another person\'s contained chat, the scheduled one too', async () => {
    const ids = (p: RequestPrincipal): Promise<string[]> => as(p, async () => ((await get('/api/workflows')).body['runs'] as Array<{ id: string }>).map((r) => r.id).sort());
    expect(await ids(EVA)).toEqual([OPEN_RUN, OPEN_SCHED_RUN].sort());
    expect(await ids(OWNER_PRINCIPAL)).toEqual([SHOP_RUN, SCHED_RUN, OPEN_RUN, OPEN_SCHED_RUN].sort());
  }, 60_000);

  it('GET /api/workflows/:id and /:id/steps refuse that scheduled run, and show the scheduled run of a workflow from an open chat', async () => {
    await as(EVA, async () => {
      for (const path of [`/api/workflows/${SCHED_RUN}`, `/api/workflows/${SCHED_RUN}/steps`]) {
        const { status, body } = await get(path);
        expect([status, body['code']], path).toEqual([403, CONTAINED_THREAD_CODE]);
      }
      expect((await get(`/api/workflows/${OPEN_SCHED_RUN}`)).status).toBe(200);
      expect((await get(`/api/workflows/${OPEN_SCHED_RUN}/steps`)).status).toBe(200);
    });
  }, 60_000);

  it('the workflow stats leave out the steps and names of that workflow\'s scheduled run for a person with access', async () => {
    const steps = (p: RequestPrincipal): Promise<string[]> => as(p, async () => ((await get('/api/workflows/stats/steps')).body['stats'] as Array<{ step_id: string }>).map((s) => s.step_id).sort());
    const names = (p: RequestPrincipal): Promise<string[]> => as(p, async () => ((await get('/api/workflows/stats/cost')).body['stats'] as Array<{ manifest_name: string }>).map((s) => s.manifest_name).sort());
    expect(await steps(EVA)).toEqual(['robin-step']);
    expect(await steps(OWNER_PRINCIPAL)).toEqual(['robin-step', 'zebra-step']);
    expect(await names(EVA)).toEqual(['Weekly report']);
    expect(await names(OWNER_PRINCIPAL)).toEqual(['Offer for Jane', 'Weekly report']);
  }, 60_000);

  it('GET /api/history/runs/:id, /:id/tool-calls and ?sessionId refuse the run records of that scheduled run; those of an open one read', async () => {
    await as(EVA, async () => {
      for (const path of [`/api/history/runs/${schedStep}`, `/api/history/runs/${schedStep}/tool-calls`, `/api/history/runs?sessionId=${SCHED_RUN}`]) {
        const { status, body } = await get(path);
        expect([status, body['code']], path).toEqual([403, CONTAINED_THREAD_CODE]);
      }
      expect((await get(`/api/history/runs/${openStep}`)).status).toBe(200);
      expect((await get(`/api/history/runs/${openStep}/tool-calls`)).status).toBe(200);
      expect(((await get(`/api/history/runs?sessionId=${OPEN_SCHED_RUN}`)).body['runs'] as unknown[]).length).toBe(1);
    });
    expect((await get(`/api/history/runs/${schedStep}`)).status).toBe(200);
  }, 60_000);

  it('GET /api/history/runs?q= finds no word that only the step of that scheduled run wrote for a person with access; the owner finds it', async () => {
    const hits = (p: RequestPrincipal, q: string): Promise<string[]> => as(p, async () => ((await get(`/api/history/runs?q=${q}`)).body['runs'] as Array<{ id: string }>).map((r) => r.id));
    expect(await hits(EVA, 'zebrafinch')).toEqual([]);
    expect(await hits(OWNER_PRINCIPAL, 'zebrafinch')).toEqual([schedStep]);
    expect(await hits(EVA, 'hummingbird')).toEqual([openStep]);
  }, 60_000);

  it('refuses a person with access a run a step of that scheduled run started, and a run whose parent is not recorded: GET /api/workflows/:id and /:id/steps', async () => {
    await as(EVA, async () => {
      for (const id of [NESTED_RUN, ORPHAN_RUN]) {
        for (const path of [`/api/workflows/${id}`, `/api/workflows/${id}/steps`]) {
          const { status, body } = await get(path);
          expect([status, body['code']], path).toEqual([403, CONTAINED_THREAD_CODE]);
        }
      }
    });
    // The owner reads both.
    for (const id of [NESTED_RUN, ORPHAN_RUN]) {
      expect((await get(`/api/workflows/${id}`)).status, id).toBe(200);
      expect((await get(`/api/workflows/${id}/steps`)).status, id).toBe(200);
    }
  }, 60_000);

  it('refuses a person with access the run records of those two runs: GET /api/history/runs/:id, /:id/tool-calls and ?sessionId; the owner reads them', async () => {
    await as(EVA, async () => {
      for (const [run, step] of [[NESTED_RUN, nestedStep], [ORPHAN_RUN, orphanStep]] as const) {
        for (const path of [`/api/history/runs/${step}`, `/api/history/runs/${step}/tool-calls`, `/api/history/runs?sessionId=${run}`]) {
          const { status, body } = await get(path);
          expect([status, body['code']], path).toEqual([403, CONTAINED_THREAD_CODE]);
        }
      }
    });
    expect((await get(`/api/history/runs/${nestedStep}`)).status).toBe(200);
    expect(((await get(`/api/history/runs?sessionId=${NESTED_RUN}`)).body['runs'] as Array<{ id: string }>).map((r) => r.id)).toEqual([nestedStep]);
    expect(((await get(`/api/history/runs?sessionId=${ORPHAN_RUN}`)).body['runs'] as Array<{ id: string }>).map((r) => r.id)).toEqual([orphanStep]);
  }, 60_000);

  it('GET /api/history/runs?q= finds no word that only the steps of those two runs wrote for a person with access; the owner finds them', async () => {
    const hits = (p: RequestPrincipal, q: string): Promise<string[]> => as(p, async () => ((await get(`/api/history/runs?q=${q}`)).body['runs'] as Array<{ id: string }>).map((r) => r.id));
    expect(await hits(EVA, 'kingfisher')).toEqual([]);
    expect(await hits(EVA, 'nightjar')).toEqual([]);
    expect(await hits(OWNER_PRINCIPAL, 'kingfisher')).toEqual([nestedStep]);
    expect(await hits(OWNER_PRINCIPAL, 'nightjar')).toEqual([orphanStep]);
  }, 60_000);

  it('GET /api/history/runs/:id finds no run by the start of its id, nor by `_`, for a person with access; the owner by the start', async () => {
    await as(EVA, async () => {
      for (const start of [openStep.slice(0, 6), openStep.slice(0, 1), '_']) {
        expect((await get(`/api/history/runs/${start}`)).status, start).toBe(404);
      }
    });
    expect((await get(`/api/history/runs/${openStep.slice(0, 6)}`)).body['id']).toBe(openStep);
  }, 60_000);

  // The owner's lookup by the start of an id: `%` and `_` in it are characters, not wildcards, and
  // the run with exactly the id named answers before a longer one that starts with it.
  it('the owner\'s lookup by the start of an id reads `%` and `_` as characters, and the exact id first', () => {
    const history = engine().getRunHistory()!;
    for (const id of ['%', '_', '\\', '%%', '_%']) expect(history.getRun(id), id).toBeUndefined();
    // A `_` after the start of a run's id matches no other character: no run's id has one there.
    const underscored = history.insertRun({ sessionId: 't-open', taskText: 'x', modelTier: 'balanced', modelId: 'm' });
    const withUnderscore = `${underscored.slice(0, 4)}_`;
    expect(history.getRun(withUnderscore), withUnderscore).toBeUndefined();
    // Exactly this id before a longer one recorded earlier that starts with it.
    const short = openStep.slice(0, 8);
    const db = (history as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
    db.prepare("INSERT INTO runs (id, session_id, task_text, response_text, model_tier, model_id, status) VALUES (?, 't-open', 'short', '', 'balanced', 'm', 'completed')").run(short);
    expect(history.getRun(short)?.id).toBe(short);
    expect(history.getRun(short, OWNER_PRINCIPAL)?.id).toBe(short);
    expect(history.getRun(openStep.slice(0, 6))?.id).toMatch(new RegExp(`^${openStep.slice(0, 6)}`));
  });

  it('a workflow written in another person\'s contained chat keeps its run from a person with access after the owner deletes it, though it ran from an open chat', async () => {
    const history = engine().getRunHistory()!;
    const WRITTEN_RUN = 'b0718293-0000-4000-8000-000000000007';
    history.insertPlannedPipeline({ id: 'flow-written', name: 'Quote for Jane', goal: '', steps: [{ id: 'quote', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-12-01T00:00:00.000Z' }, null, undefined, 't-shop');
    history.insertPipelineRun({ id: WRITTEN_RUN, manifestName: 'Quote for Jane', status: 'completed', manifestJson: '{}', workflowId: 'flow-written', originThreadId: 't-open' });
    const seen = async (p: RequestPrincipal): Promise<[number, boolean]> => as(p, async () => [
      (await get(`/api/workflows/${WRITTEN_RUN}`)).status,
      ((await get('/api/workflows')).body['runs'] as Array<{ id: string }>).some((r) => r.id === WRITTEN_RUN),
    ]);
    expect(await seen(EVA)).toEqual([403, false]);
    expect(history.deletePlannedPipeline('flow-written')).toBe(true);
    expect(history.getWorkflowExact('flow-written')).toBeUndefined();
    expect(await seen(EVA)).toEqual([403, false]);
    expect(await seen(OWNER_PRINCIPAL)).toEqual([200, true]);
  }, 60_000);

  it('GET /api/history/runs names the outermost workflow run a sub-agent of a step ran in, only to a reader who may read that run', async () => {
    const history = engine().getRunHistory()!;
    // As the runner records a step (its workflow run as chat and parent) and spawn_agent a sub-agent
    // (the chat it ran for, or none, and the run that spawned it as parent).
    const step = (run: string): string => history.insertRun({ sessionId: run, taskText: 'a step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: run });
    const sub = (chat: string, parent: string, task: string, depth = 1): string => history.insertRun({ sessionId: chat, taskText: task, modelTier: 'balanced', modelId: 'm', spawnParentId: parent, spawnDepth: depth });
    const schedStepRow = step(SCHED_RUN);
    const nestedStepRow = step(NESTED_RUN);
    const openStepRow = step(OPEN_RUN);
    const headless = sub('', schedStepRow, 'Check the rates, lapwing');
    const ofSub = sub('', headless, 'Check one rate, lapwing', 2);
    const nested = sub('', nestedStepRow, 'Check the rates, plover');
    const inOpenChat = sub('t-open', openStepRow, 'Sum the rates, dunlin');
    const openChatHiddenRun = sub('t-open', schedStepRow, 'Sum the rates, curlew');
    const plain = history.insertRun({ sessionId: 't-open', taskText: 'Plain question, curlew', modelTier: 'balanced', modelId: 'm' });
    const SHOP = { id: SCHED_RUN, name: 'Offer for Jane' };
    const WEEKLY = { id: OPEN_RUN, name: 'Weekly report' };
    const listed = (p: RequestPrincipal, query = 'limit=500'): Promise<Map<string, unknown>> => as(p, async () =>
      new Map(((await get(`/api/history/runs?${query}`)).body['runs'] as Array<{ id: string; workflow_run?: unknown }>).map((r) => [r.id, r.workflow_run])));

    const owner = await listed(OWNER_PRINCIPAL);
    expect([headless, ofSub, nested, inOpenChat, openChatHiddenRun, plain].map((id) => owner.get(id)))
      .toEqual([SHOP, SHOP, SHOP, WEEKLY, SHOP, undefined]);
    expect(owner.has(schedStepRow)).toBe(false);

    // A sub-agent that names no chat is not listed for a person with access; one of a chat they may
    // read is, with its run named only when they may read that run too.
    const eva = await listed(EVA);
    expect([headless, ofSub, nested].map((id) => eva.has(id))).toEqual([false, false, false]);
    expect([inOpenChat, openChatHiddenRun, plain].map((id) => [eva.has(id), eva.get(id)]))
      .toEqual([[true, WEEKLY], [true, undefined], [true, undefined]]);

    // A search names the run too.
    expect((await listed(OWNER_PRINCIPAL, 'q=lapwing')).get(headless)).toEqual(SHOP);
    expect((await listed(EVA, 'q=curlew')).get(openChatHiddenRun)).toBeUndefined();
  }, 60_000);
});
