import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import type { RequestPrincipal } from '../core/request-principal.js';
import { confirmOutcome, parseStampPreview, sitesUnconfirmedLine } from '../../packages/web-ui/src/lib/utils/workflow-stamp.js';

/**
 * The hosts a workflow's steps name, as the owner's stamp of its steps carries them, through a real
 * engine: the real store, the real stamp routes and the real worker loop.
 *
 * - The preview lists them with their mark; the confirm from it lists them on the stamp, and the
 *   next unattended run hands them to its steps.
 * - A mark that moved between the preview and the confirm refuses the confirm.
 * - Steps changed under the stamp: the run gets none (and is refused for the stamp anyway).
 * - A schedule that runs for a mandate gets none, the owner's stamp notwithstanding.
 * - An owner's workflow stamped without a list (a schedule stamps so) says on its card how many
 *   sites it names unlisted, never which; the same preview then lists them on the stamp it keeps.
 * - A workflow saved before the outside-content mark existed is shown as written after it.
 *
 * Only the step execution is replaced (`runManifest`), below the runner's own stamp check: what it
 * receives is what the steps would have got.
 */

const ran = vi.hoisted(() => ({ hosts: [] as unknown[] }));
vi.mock('../orchestrator/runner.js', async (importActual) => {
  const actual = await importActual<typeof import('../orchestrator/runner.js')>();
  return {
    ...actual,
    runManifest: async (_manifest: unknown, _config: unknown, options: { runTaint?: { confirmedReadHosts?: ReadonlySet<string> } }) => {
      const h = options.runTaint?.confirmedReadHosts;
      ran.hosts.push(h === undefined ? undefined : [...h]);
      return { runId: `run-${String(ran.hosts.length)}`, status: 'completed', outputs: new Map(), error: undefined };
    },
  };
});

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const VAULT = `v-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];

type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

describe('the hosts an owner\'s stamp of a workflow carries (real engine)', () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;

  const EMAIL = 'ida@example.invalid';
  const GRANT = 'G-ida';
  const IDA: RequestPrincipal = { kind: 'mandate', email: EMAIL, display: 'IDA', mandateId: GRANT };
  const TASK = 'Read https://shop.example.com/prices and https://bücher.example/neu';

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    dir = mkdtempSync(join(tmpdir(), 'lynox-wf-read-hosts-'));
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

  beforeEach(() => { ran.hosts.length = 0; });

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

  const save = async (id: string, task: string, author: RequestPrincipal | null, takenIn: 'none' | 'conversation' = 'none', keep = false): Promise<void> => {
    const history = engine.getRunHistory()!;
    const cur = keep ? history.getWorkflowExact(id) : undefined;
    history.insertPlannedPipeline({
      ...(cur ?? { name: 'Prices', goal: 'prices', reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), template: true }),
      id, steps: [{ id: 's1', task }] as never,
    } as never, author, undefined, undefined, takenIn);
    const { forgetPipeline } = await import('../tools/builtin/pipeline.js');
    forgetPipeline(id);
  };

  const trigger = (id: string): Record<string, unknown> => engine.getRunHistory()!.getTrigger(id) as unknown as Record<string, unknown>;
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
  const schedule = (wf: string, by: 'owner' | 'mandate'): string => {
    const tid = `trg-${randomBytes(4).toString('hex')}`;
    engine.getRunHistory()!.insertTrigger({
      id: tid, title: 'Prices', scheduleCron: '0 9 * * 1', nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'cron', effect: 'run_workflow', pipelineId: wf, confirmedAt: new Date().toISOString(),
      ...(by === 'mandate' ? { createdBy: `mandate:${EMAIL}`, createdMandateId: GRANT } : {}),
    });
    return tid;
  };
  const stampedList = (wf: string): unknown => (engine.getRunHistory()!.getWorkflowExact(wf) as unknown as { stamp?: { hosts?: unknown } }).stamp?.hosts;

  it('the preview lists the hosts with the name a read compares; its confirm lists them, and the next run hands them to its steps', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, null);
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect(shown.status).toBe(200);
    expect(shown.json['hosts']).toEqual([
      { host: 'shop.example.com', afterTaint: false },
      { host: 'xn--bcher-kva.example', unicode: 'bücher.example', afterTaint: false },
    ]);
    // The library reads the list whole.
    expect(parseStampPreview(shown.json)?.hosts).toEqual([
      { host: 'shop.example.com', unicode: null, afterTaint: false },
      { host: 'xn--bcher-kva.example', unicode: 'bücher.example', afterTaint: false },
    ]);
    const stamped = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] });
    expect(stamped.status).toBe(200);
    expect(stampedList(wf)).toEqual(['shop.example.com', 'xn--bcher-kva.example']);
    const tid = schedule(wf, 'owner');
    await tickOnce(tid);
    expect(ran.hosts).toEqual([['shop.example.com', 'xn--bcher-kva.example']]);
  }, 120_000);

  it('a mark that moved between the preview and the confirm refuses the confirm, and nothing is listed', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, null);
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    // Written again, with the same steps, in a chat that had read outside content.
    await save(wf, TASK, null, 'conversation', true);
    const refused = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] });
    expect([refused.status, refused.json['code']]).toEqual([409, 'hosts_changed']);
    expect(confirmOutcome(refused.status, refused.json['code'] as string)).toEqual({ kind: 'changed', line: 'hosts_changed' });
    expect(stampedList(wf)).toBeUndefined();
    // Shown again, the mark is on the list, and that confirm lists them.
    const again = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect((again.json['hosts'] as Array<{ afterTaint: boolean }>).every((h) => h.afterTaint)).toBe(true);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: again.json['expect'] })).status).toBe(200);
    expect(stampedList(wf)).toEqual(['shop.example.com', 'xn--bcher-kva.example']);
  }, 120_000);

  it('a confirm with an older preview\'s answer, which held no hosts, is refused for a workflow that names some', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, null);
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    const withoutHosts = String(shown.json['expect']).replace(/~[0-9a-f]{64}$/, '');
    const refused = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: withoutHosts });
    expect([refused.status, refused.json['code']]).toEqual([409, 'hosts_changed']);
  }, 120_000);

  it('steps changed under the stamp: no run gets the list', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, null);
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    await save(wf, `${TASK} and mail them out`, null, 'none', true);
    const tid = schedule(wf, 'owner');
    await tickOnce(tid);
    expect(ran.hosts).toEqual([]);
  }, 120_000);

  const card = async (wf: string): Promise<Record<string, unknown>> => {
    const listed = await ask('GET', '/api/workflows/library');
    expect(listed.status).toBe(200);
    const found = (listed.json['workflows'] as Array<Record<string, unknown>>).find((w) => w['id'] === wf);
    if (found === undefined) throw new Error(`fixture: ${wf} not listed`);
    return found;
  };
  // The stamp a schedule gives: the one write the planning route makes, without a list.
  const stampAsScheduled = (wf: string): void => {
    const history = engine.getRunHistory()!;
    const planned = history.getWorkflowExact(wf)!;
    expect(history.setWorkflowConfirmedAt(wf, '2026-12-01T08:00:00.000Z', history.workflowStampDigest(planned) ?? undefined)).toBe(true);
  };

  it('an owner\'s workflow stamped by its schedule says how many sites it names unlisted, and the preview lists them on the stamp it keeps', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, null);
    // Never stamped: the stamp itself is what it waits for, not the sites.
    expect((await card(wf))['sitesUnconfirmed']).toBeUndefined();
    stampAsScheduled(wf);
    const before = await card(wf);
    expect(before['sitesUnconfirmed']).toEqual({ count: 2, afterOutside: false });
    // The field names no site: the preview does.
    expect(Object.keys(before['sitesUnconfirmed'] as object).sort()).toEqual(['afterOutside', 'count']);
    expect(sitesUnconfirmedLine(before, 'owner')).toEqual({ key: 'workflow_library.sites_unconfirmed_many', n: 2 });
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect(shown.json['stampedAt']).toBe('2026-12-01T08:00:00.000Z');
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    expect(stampedList(wf)).toEqual(['shop.example.com', 'xn--bcher-kva.example']);
    expect(engine.getRunHistory()!.getWorkflowExact(wf)!.confirmedAt).toBe('2026-12-01T08:00:00.000Z');
    expect((await card(wf))['sitesUnconfirmed']).toBeUndefined();
    // A step that names one more site: only that one is counted.
    await save(wf, `${TASK} and https://third.example/x`, null, 'none', true);
    stampAsScheduled(wf);
    expect((await card(wf))['sitesUnconfirmed']).toEqual({ count: 3, afterOutside: false });
  }, 120_000);

  it('the confirm says whether the stamp held before it: over a holding one only the sites moved, after a goal edit it is a new stamp', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, null);
    stampAsScheduled(wf);
    const held = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    const sites = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: held.json['expect'] });
    expect(sites.status).toBe(200);
    expect(sites.json['sitesOnly']).toBe(true);
    // A preview shown over the holding stamp, then an edit of the goal alone, as update_workflow
    // makes it: the stamp is cleared, the steps and their digest stay, so the confirm passes.
    const before = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect(before.json['stampedAt']).not.toBeNull();
    const history = engine.getRunHistory()!;
    const cur = history.getWorkflowExact(wf)!;
    history.insertPlannedPipeline({ ...cur, goal: 'prices, weekly', confirmedAt: undefined } as never, null);
    const { forgetPipeline } = await import('../tools/builtin/pipeline.js');
    forgetPipeline(wf);
    expect(history.workflowStampState(history.getWorkflowExact(wf)!)).not.toBe('holds');
    const fresh = await ask('POST', `/api/workflows/${wf}/confirm`, { expect: before.json['expect'] });
    expect(fresh.status).toBe(200);
    expect(fresh.json['sitesOnly']).toBe(false);
    expect(history.workflowStampState(history.getWorkflowExact(wf)!)).toBe('holds');
  }, 120_000);

  it('the card says when every run starts as having read outside content, and a mandate\'s card says nothing', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Read https://shop.example.com/prices', null, 'conversation');
    stampAsScheduled(wf);
    const marked = await card(wf);
    expect(marked['sitesUnconfirmed']).toEqual({ count: 1, afterOutside: true });
    expect(sitesUnconfirmedLine(marked, 'owner')).toEqual({ key: 'workflow_library.sites_unconfirmed_outside_one', n: 1 });
    expect(sitesUnconfirmedLine(marked, 'mandate')).toBeNull();
  }, 120_000);

  it('the card of a workflow whose origin nothing records says that, not that it was written after outside content', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Read https://shop.example.com/prices', null);
    engine.getEngineDb()!.getDb().prepare('UPDATE workflows SET created_untrusted = NULL WHERE id = ?').run(wf);
    stampAsScheduled(wf);
    const legacy = await card(wf);
    expect(legacy['sitesUnconfirmed']).toEqual({ count: 1, afterOutside: true, originUnrecorded: true });
    expect(sitesUnconfirmedLine(legacy, 'owner')).toEqual({ key: 'workflow_library.sites_unconfirmed_unrecorded_one', n: 1 });
    // Control: a recorded mark keeps the field to its two keys.
    const marked = `wf-${randomBytes(4).toString('hex')}`;
    await save(marked, 'Read https://shop.example.com/prices', null, 'conversation');
    stampAsScheduled(marked);
    expect(Object.keys((await card(marked))['sitesUnconfirmed'] as object).sort()).toEqual(['afterOutside', 'count']);
  }, 120_000);

  it('a workflow that runs as a person the owner let in says nothing of sites: its runs never get the list', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, IDA);
    stampAsScheduled(wf);
    const shown = await card(wf);
    expect(shown['runs_as']).toBeDefined();
    expect(shown['sitesUnconfirmed']).toBeUndefined();
  }, 120_000);

  it('a workflow saved before the outside-content mark existed is shown as written after outside content', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, 'Read https://shop.example.com/prices', null);
    engine.getEngineDb()!.getDb().prepare('UPDATE workflows SET created_untrusted = NULL WHERE id = ?').run(wf);
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect(shown.json['hosts']).toEqual([{ host: 'shop.example.com', afterTaint: true }]);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    expect(stampedList(wf)).toEqual(['shop.example.com']);
  }, 120_000);

  it('a schedule that runs for a mandate gets none, though the owner stamped the steps', async () => {
    const wf = `wf-${randomBytes(4).toString('hex')}`;
    await save(wf, TASK, IDA);
    const shown = await ask('GET', `/api/workflows/${wf}/stamp-preview`);
    expect((await ask('POST', `/api/workflows/${wf}/confirm`, { expect: shown.json['expect'] })).status).toBe(200);
    expect(stampedList(wf)).toEqual(['shop.example.com', 'xn--bcher-kva.example']);
    const tid = schedule(wf, 'mandate');
    await tickOnce(tid);
    expect(ran.hosts).toEqual([undefined]);
    expect(trigger(tid)['last_run_status']).toBe('success');
  }, 120_000);
});
