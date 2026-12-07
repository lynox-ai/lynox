import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi, TAKEOVER_REFUSALS, asksShown } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { PLAN_PAUSE_DEFAULT, setPlanPauseForTests, writePause } from '../core/plan-pause.js';
import type { Engine } from '../core/engine.js';
import { MandateEnds } from '../core/mandate-ends.js';

/**
 * The plan pause (`plan-pause.ts`) through a real engine and the real dispatcher: the switch is
 * held to the takeover route, the routes refuse a paused plan before anything marks it, and the
 * boot sweep pauses a plan whose mandate ended while the engine was down.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
const VAULT = `v-${randomBytes(12).toString('hex')}`;
const ENDED = 'This schedule, or the workflow it runs, was set up or changed by someone whose access has ended, so it does not run.';

type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

async function up(dir: string): Promise<{ api: LynoxHTTPApi; base: string; engine: Engine }> {
  process.env['LYNOX_DATA_DIR'] = dir;
  reloadConfig();
  const api = new LynoxHTTPApi();
  await api.init();
  await api.start(0);
  const addr = (api as unknown as Inner).server?.address();
  if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
  return { api, base: `http://127.0.0.1:${String(addr.port)}`, engine: (api as unknown as Inner).engine };
}

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV) saved[k] = process.env[k];
  process.env['LYNOX_HTTP_SECRET'] = SECRET;
  process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
  process.env['LYNOX_VAULT_KEY'] = VAULT;
  // A mandate is let in only on the durable memory tools (660a-2), as on the fleet.
  process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
  delete process.env['LYNOX_BILLING_TIER'];
  delete process.env['LYNOX_MANAGED_MODE'];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('the pause is held to its takeover (real engine)', () => {
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;
  let mandateCookie: string;
  let restore: () => void = () => undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-pause-http-'));
    ({ api, base, engine } = await up(dir));
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-PAUSE',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    ownerCookie = o;
  }, 120_000);
  afterAll(async () => {
    await api?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => { restore = setPlanPauseForTests(true); });
  afterEach(() => { restore(); });

  const ask = async (method: string, path: string, cookie: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie: `lynox_session=${cookie}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };

  const db = (): import('better-sqlite3').Database => engine.getEngineDb()!.getDb();
  let n = 0;
  /** A stamped plan the mandate of the cookie created, paused. */
  const pausedPlan = (): string => {
    const id = `paused-${String(++n)}`;
    engine.getRunHistory()!.insertTrigger({
      id, title: 'Weekly', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'mandate:ida@example.invalid', createdMandateId: 'TEST-MANDATE-PAUSE',
    });
    db().prepare('UPDATE triggers SET paused_at = 1 WHERE id = ?').run(id);
    return id;
  };
  const marks = (id: string): unknown => db().prepare('SELECT edited_by, mandate_editor FROM triggers WHERE id = ?').get(id);

  it('the default is on only with its way out: the takeover route is registered (asked of the running router), and the view has the button', async () => {
    const id = pausedPlan();
    const res = await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, { expect: 'x' });
    // A route that exists answers anything but the dispatcher's own 404 for no route; a renamed
    // route counts as missing, and then the default has to stay off.
    const registered = !(res.status === 404 && res.json['error'] === 'Not found' && res.json['code'] === undefined);
    expect(registered).toBe(true);
    expect(PLAN_PAUSE_DEFAULT && !registered).toBe(false);
    // The button at a paused plan, rendered: the view's own test mounts TriggersView with a paused
    // plan and finds it. It is named here so that removing it fails this test too.
    const view = readFileSync(new URL('../../packages/web-ui/src/lib/components/triggersview-takeover.svelte.test.ts', import.meta.url), 'utf8');
    expect(view).toContain("it('shows for the owner at a paused plan'");
    expect(view).toContain("expect(button()?.textContent?.trim()).toBe('Übernehmen');");
    expect(PLAN_PAUSE_DEFAULT).toBe(true);
  });

  it('the takeover\'s refusals, exactly as ux wrote them (U-037, the API\'s fallback)', () => {
    expect(TAKEOVER_REFUSALS).toEqual({
      not_available: { status: 409, message: 'Taking over a plan is not available yet.' },
      bulk: { status: 409, message: "You don't need to take over a bulk run: no helper set it up." },
      nothing_to_take_over: { status: 409, message: 'This plan does not need to be taken over any more.' },
      unreadable: { status: 409, message: 'lynox cannot read who set up the workflow of this plan, so it cannot take the plan over. You can complete or delete it. The plan stays paused.' },
      running: { status: 409, message: 'A run of this plan, or of another plan that uses the same workflow, has not finished yet. Try again in a few minutes. The plan stays paused.' },
      changed: { status: 409, message: 'The plan changed while you were looking at it. Look at it again, then take it over. The plan stays paused.' },
      prompts: { status: 503, message: "lynox cannot close the plan's open questions right now, so it did not take the plan over. It stays paused. Try again in a few minutes." },
      unrecorded: { status: 503, message: 'The takeover cannot be recorded in the instance log right now, so lynox did not take the plan over; it stays paused. Try again in a few minutes.' },
    });
  });

  it('with the pause off, both takeover routes answer not_available before anything is read or written', async () => {
    const id = pausedPlan();
    const before = db().prepare('SELECT * FROM triggers WHERE id = ?').get(id);
    restore();
    restore = setPlanPauseForTests(false);
    const spy = vi.spyOn(engine.getRunHistory()!, 'getTrigger');
    const post = await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, { expect: 'x' });
    const get = await ask('GET', `/api/triggers/${id}/takeover-preview`, ownerCookie);
    const reads = spy.mock.calls.length;
    spy.mockRestore();
    expect([post.status, post.json['code'], get.status, get.json['code']]).toEqual([409, 'not_available', 409, 'not_available']);
    expect(reads).toBe(0);
    expect(db().prepare('SELECT * FROM triggers WHERE id = ?').get(id)).toEqual(before);
  });

  it('without the store of access ends, neither shows the preview nor takes the plan over, and nothing is written', async () => {
    const id = pausedPlan();
    const before = db().prepare('SELECT * FROM triggers WHERE id = ?').get(id);
    // CONTROL: with the store the preview is there.
    expect((await ask('GET', `/api/triggers/${id}/takeover-preview`, ownerCookie)).status).toBe(200);
    const saved = engine.getMandateEnds.bind(engine);
    for (const missing of [null, undefined]) {
      Object.assign(engine, { getMandateEnds: () => missing });
      try {
        // Without it every person would read as ended: a live person's plan would say their access ended.
        expect((await ask('GET', `/api/triggers/${id}/takeover-preview`, ownerCookie)).status).toBe(503);
        expect((await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, { expect: 'x' })).status).toBe(503);
      } finally {
        Object.assign(engine, { getMandateEnds: saved });
      }
    }
    expect(db().prepare('SELECT * FROM triggers WHERE id = ?').get(id)).toEqual(before);
  });

  it('only the owner takes a plan over or sees its preview', async () => {
    const id = pausedPlan();
    const post = await ask('POST', `/api/triggers/${id}/takeover`, mandateCookie, { expect: 'x' });
    const get = await ask('GET', `/api/triggers/${id}/takeover-preview`, mandateCookie);
    expect([post.status, get.status]).toEqual([403, 403]);
    expect((db().prepare('SELECT paused_at FROM triggers WHERE id = ?').get(id) as { paused_at: number | null }).paused_at).toBe(1);
  });

  it('the owner takes a paused plan over from its preview; without the digest, or with another, nothing changes', async () => {
    const id = pausedPlan();
    const missing = await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, {});
    const wrong = await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, { expect: 'not-the-digest' });
    expect([missing.status, wrong.status, wrong.json['code']]).toEqual([400, 409, 'changed']);
    expect((db().prepare('SELECT paused_at FROM triggers WHERE id = ?').get(id) as { paused_at: number | null }).paused_at).toBe(1);
    const preview = await ask('GET', `/api/triggers/${id}/takeover-preview`, ownerCookie);
    expect([preview.status, preview.json['refusal'], preview.json['runsAs']]).toEqual([200, null, 'owner']);
    const taken = await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, { expect: preview.json['expect'] });
    expect([taken.status, taken.json['paused'], taken.json['runsAs']]).toEqual([200, false, 'owner']);
    const row = db().prepare('SELECT paused_at, paused_for, covered_created_by, covered_created_id, edited_by, confirmed_by FROM triggers WHERE id = ?').get(id);
    expect(row).toEqual({
      paused_at: null, paused_for: null, covered_created_by: 'mandate:ida@example.invalid', covered_created_id: 'TEST-MANDATE-PAUSE',
      edited_by: 'owner', confirmed_by: 'owner',
    });
    const audit = db().prepare("SELECT actor_kind, target FROM audit_log WHERE action = 'plan.takeover'").all();
    expect(audit).toContainEqual({ actor_kind: 'owner', target: `trigger=${id} mandates=TEST-MANDATE-PAUSE` });
    const again = await ask('POST', `/api/triggers/${id}/takeover`, ownerCookie, { expect: preview.json['expect'] });
    expect([again.status, again.json['code']]).toEqual([409, 'nothing_to_take_over']);
  });

  it('Run now on a paused plan answers 409 with its own code', async () => {
    const id = pausedPlan();
    const res = await ask('POST', `/api/triggers/${id}/run`, ownerCookie);
    expect([res.status, res.json['code'], res.json['error']]).toEqual([409, 'paused', 'paused because an access ended; it needs to be taken over']);
  });

  it('a person with access cannot test her unconfirmed reminder or backup by hand: its run is its real result; once the owner confirmed it, she may start it', async () => {
    const proposal = (id: string, effect: string, confirmed: boolean): void => {
      engine.getRunHistory()!.insertTrigger({
        id, title: 'Weekly', source: 'cron', effect, scheduleCron: '0 9 * * 1', nextRunAt: '2027-01-04T08:00:00.000Z',
        ...(confirmed ? { confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner' } : {}),
        createdBy: 'mandate:ida@example.invalid', createdMandateId: 'TEST-MANDATE-PAUSE',
      });
    };
    const lastRun = (id: string): unknown => db().prepare('SELECT last_run_at, last_run_status FROM triggers WHERE id = ?').get(id);
    try {
      for (const [id, effect] of [['hand-notify', 'notify'], ['hand-backup', 'backup'], ['hand-bulk', 'bulk_apply']] as const) {
        proposal(id, effect, false);
        const run = await ask('POST', `/api/triggers/${id}/run`, mandateCookie);
        expect([id, run.status, run.json['code'], run.json['error']]).toEqual([id, 403, 'no_hand_test', 'This schedule cannot be tested by hand before the owner confirms it: its run would be its real result, not a test.']);
        // Refused before anything ran or was recorded.
        expect(lastRun(id)).toEqual({ last_run_at: null, last_run_status: null });
      }
      // COUNTER-TEST: the same reminder once the owner confirmed it is hers to start, like any confirmed plan.
      proposal('hand-notify-ok', 'notify', true);
      const ok = await ask('POST', '/api/triggers/hand-notify-ok/run', mandateCookie);
      expect([ok.status, ok.json['started']]).toEqual([202, true]);
      // It runs: wait for its end, so the cleanup below does not race the run.
      await vi.waitFor(() => { expect((lastRun('hand-notify-ok') as { last_run_at: unknown }).last_run_at).not.toBeNull(); }, { timeout: 10_000 });
    } finally {
      db().prepare("DELETE FROM triggers WHERE id LIKE 'hand-%'").run();
    }
  });

  it('a completed plan that keeps its pause is refused with its own sentence, without the takeover; an open one keeps it (U-275)', async () => {
    // A notify plan runs no workflow: no workflow sentence (U-275 N6).
    const DONE = 'completed and paused because an access ended; it cannot be taken over or run again. Create a new plan to run it again.';
    const OPEN = 'paused because an access ended; it needs to be taken over';
    const donePlan = (): string => {
      const id = pausedPlan();
      db().prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(id);
      return id;
    };
    const run = await ask('POST', `/api/triggers/${donePlan()}/run`, ownerCookie);
    expect([run.status, run.json['code'], run.json['error']]).toEqual([409, 'paused', DONE]);
    const edit = await ask('PATCH', `/api/tasks/${donePlan()}`, ownerCookie, { title: 'Renamed' });
    expect([edit.status, edit.json['code'], edit.json['error']]).toEqual([409, 'paused', DONE]);
    const helper = await ask('PATCH', `/api/tasks/${donePlan()}`, mandateCookie, { title: 'Renamed' });
    expect([helper.status, helper.json['error']]).toEqual([409, DONE]);
    const sw = await ask('PATCH', `/api/tasks/${donePlan()}`, ownerCookie, { enabled: true });
    expect([sw.status, sw.json['paused'], sw.json['note']]).toEqual([200, true, DONE]);
    const open = await ask('POST', `/api/triggers/${pausedPlan()}/run`, ownerCookie);
    expect([open.status, open.json['error']], 'control: an open paused plan still names the takeover').toEqual([409, OPEN]);
  });

  it('a completed paused workflow plan says whether its workflow is taken over first, in the refusal and the list, and names it to the view only (U-275 N6)', async () => {
    const who = { kind: 'mandate' as const, email: 'uma@example.invalid', mandateId: 'TEST-MANDATE-DONE-WF' };
    const history = engine.getRunHistory()!;
    const nowS = Math.floor(Date.now() / 1000);
    const ENDED = [{ mandateId: who.mandateId, email: who.email, reason: 'expired' as const, endsAt: nowS - 3600, roles: ['workflow-created' as const], closedPrompt: false }];
    const wf = (id: string, by: typeof who | null): void => {
      history.insertPlannedPipeline({
        id, name: `FX-${id}`, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-01-01T00:00:00.000Z', template: true,
      }, by);
    };
    const done = (id: string, workflow: string): string => {
      history.insertTrigger({
        id, title: 'Runs it', source: 'cron', effect: 'run_workflow', pipelineId: workflow, scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
        confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
      });
      writePause(db(), id, ENDED);
      db().prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(id);
      return id;
    };
    const BASE = 'completed and paused because an access ended; it cannot be taken over or run again. Create a new plan to run it again.';
    const ITS = ' Its workflow was created or last changed by someone whose access has ended: the owner first takes over that workflow, under "Workflows" with "Take over workflow".';
    const row = async (id: string, cookie = ownerCookie): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/triggers', cookie)).json['triggers'] as Array<Record<string, unknown>>).find((r) => r['id'] === id);
    wf('wf-done-a', who);
    wf('wf-done-own', null);
    try {
      const a = done('done-wf-a', 'wf-done-a');
      const run = await ask('POST', `/api/triggers/${a}/run`, ownerCookie);
      expect([run.status, run.json['code'], run.json['error']]).toEqual([409, 'paused', BASE + ITS]);
      // The model and the API never carry the workflow's name; the list gives it to the view.
      expect(String(run.json['error'])).not.toContain('FX-');
      expect((await row(a))?.['paused_done_workflow']).toEqual({ name: 'FX-wf-done-a' });
      expect((await row(a, mandateCookie))?.['paused_done_workflow']).toEqual({ name: 'FX-wf-done-a' });
      // The owner's own workflow: nothing to take over first.
      const own = done('done-wf-own', 'wf-done-own');
      expect((await ask('POST', `/api/triggers/${own}/run`, ownerCookie)).json['error']).toBe(BASE);
      expect((await row(own))?.['paused_done_workflow']).toBeNull();
      // After the owner took the workflow over, neither says it any more. Taken over through its route:
      // the takeover stamps the steps, so a new plan on it is not refused for a missing review either.
      const preview = await ask('GET', '/api/workflows/wf-done-a/takeover-preview', ownerCookie);
      expect([preview.status, preview.json['refusal']]).toEqual([200, null]);
      expect((await ask('POST', '/api/workflows/wf-done-a/takeover', ownerCookie, { expect: preview.json['expect'] })).status).toBe(200);
      expect((await ask('POST', `/api/triggers/${a}/run`, ownerCookie)).json['error']).toBe(BASE);
      expect((await row(a))?.['paused_done_workflow']).toBeNull();
      // CONTROL: an open paused plan and a completed plan without a pause carry no such field.
      const open = pausedPlan();
      expect(await row(open)).not.toHaveProperty('paused_done_workflow');
    } finally {
      db().prepare("DELETE FROM triggers WHERE id LIKE 'done-wf-%'").run();
    }
  });

  it('a person with access reads, in the refusal and the list, that a new plan on another live person\'s workflow is not hers to make; the owner the new plan (U-489)', async () => {
    const otto = { kind: 'mandate' as const, email: 'otto@example.invalid', mandateId: 'TEST-MANDATE-OTTO' };
    const history = engine.getRunHistory()!;
    const nowS = Math.floor(Date.now() / 1000);
    // Otto's access is live.
    engine.getMandateEnds()!.record({ ...otto, mandateExp: nowS + 3600 }, nowS - 60);
    history.insertPlannedPipeline({
      id: 'wf-otto', name: 'FX-otto', goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-01-01T00:00:00.000Z', template: true,
    }, otto);
    history.insertTrigger({
      id: 'done-wf-otto', title: 'Runs it', source: 'cron', effect: 'run_workflow', pipelineId: 'wf-otto', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    });
    writePause(db(), 'done-wf-otto', [{ mandateId: 'TEST-MANDATE-GONE', email: 'gone@example.invalid', reason: 'expired', endsAt: nowS - 3600, roles: ['created'], closedPrompt: false }]);
    db().prepare("UPDATE triggers SET status = 'completed' WHERE id = 'done-wf-otto'").run();
    const row = async (cookie: string): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/triggers', cookie)).json['triggers'] as Array<Record<string, unknown>>).find((r) => r['id'] === 'done-wf-otto');
    try {
      expect((await row(mandateCookie))?.['paused_done_workflow']).toEqual({ name: 'FX-otto', refused: 'foreign' });
      const res = await ask('PATCH', '/api/tasks/done-wf-otto', mandateCookie, { title: 'Renamed' });
      expect([res.status, res.json['code'], res.json['error']]).toEqual([409, 'paused',
        'completed and paused because an access ended; it cannot be taken over or run again. Its workflow was set up or last changed by another person with access, so you cannot create a new plan on it; to run it again, ask the owner to create one, or have lynox write a workflow of your own for this task in chat.']);
      expect(String(res.json['error'])).not.toContain('FX-');
      // Run now is the owner's at a plan someone else set up: she is refused before the pause is read.
      const run = await ask('POST', '/api/triggers/done-wf-otto/run', mandateCookie);
      expect([run.status, run.json['error']]).toEqual([403, 'Only the owner of this instance can start a schedule by hand that someone else set up.']);
      // What she reads is what happens: a new plan of hers on that workflow is refused.
      const create = await ask('POST', '/api/tasks', mandateCookie, { title: 'Again', scheduleCron: '0 9 * * 1', pipelineId: 'wf-otto' });
      expect([create.status, create.json['code']]).toEqual([403, 'foreign_workflow']);
      // Marks that cannot be read: refused to her as unreadable, in the list and the answer.
      const spy = vi.spyOn(history, 'getWorkflowAuthorship').mockReturnValue(undefined);
      try {
        expect((await row(mandateCookie))?.['paused_done_workflow']).toEqual({ name: 'FX-otto', refused: 'unreadable' });
        const unread = await ask('PATCH', '/api/tasks/done-wf-otto', mandateCookie, { title: 'Renamed' });
        expect([unread.status, unread.json['code'], unread.json['error']]).toEqual([409, 'paused',
          'completed and paused because an access ended; it cannot be taken over or run again. lynox cannot read who set up its workflow, so only the owner may create a new plan on it; to run it again, ask them to, or have lynox write a workflow of your own for this task in chat.']);
        const again = await ask('POST', '/api/tasks', mandateCookie, { title: 'Again', scheduleCron: '0 9 * * 1', pipelineId: 'wf-otto' });
        expect([again.status, again.json['code']]).toEqual([403, 'unreadable_workflow']);
      } finally {
        spy.mockRestore();
      }
      // CONTROL: the owner may plan on any workflow, once its steps are stamped: one another person set
      // up waits for the owner's review first, which the owner reads instead (U-522).
      expect(history.setWorkflowConfirmedAt('wf-otto', '2026-01-02T00:00:00.000Z')).toBe(true);
      expect((await row(ownerCookie))?.['paused_done_workflow']).toBeNull();
      expect((await ask('POST', '/api/triggers/done-wf-otto/run', ownerCookie)).json['error']).toBe('completed and paused because an access ended; it cannot be taken over or run again. Create a new plan to run it again.');
    } finally {
      db().prepare("DELETE FROM triggers WHERE id = 'done-wf-otto'").run();
    }
  });

  it('a completed paused plan on a workflow a new plan would be refused on, for what it is, reads that way for the owner and a person with access, as POST /api/tasks refuses it (U-522)', async () => {
    const history = engine.getRunHistory()!;
    const nowS = Math.floor(Date.now() / 1000);
    // A person with access of her own, live, who set up one of the workflows.
    const eve = { kind: 'mandate' as const, email: 'eve@example.invalid', mandateId: 'TEST-MANDATE-EVE' };
    engine.getMandateEnds()!.record({ ...eve, mandateExp: nowS + 3600 }, nowS - 60);
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const eveCookie = loginSession(SECRET, {
      kind: 'mandate', email: eve.email, display: 'EVE', mandate_id: eve.mandateId, mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    if (eveCookie === undefined) throw new Error('fixture: no cookie');
    const wf = (id: string, by: typeof eve | null, opts: { template?: boolean; asks?: boolean } = {}): void => {
      history.insertPlannedPipeline({
        id, name: `FX-${id}`, goal: 'g', steps: [opts.asks === true ? { id: 's1', task: 't', tools: ['ask_secret'] } : { id: 's1', task: 't' }],
        reasoning: '', estimatedCost: 0, createdAt: '2026-01-01T00:00:00.000Z', template: opts.template ?? true,
      }, by);
    };
    const done = (id: string, workflow: string): string => {
      history.insertTrigger({
        id, title: 'Runs it', source: 'cron', effect: 'run_workflow', pipelineId: workflow, scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
        confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
      });
      writePause(db(), id, [{ mandateId: 'TEST-MANDATE-GONE', email: 'gone@example.invalid', reason: 'expired', endsAt: nowS - 3600, roles: ['created'], closedPrompt: false }]);
      db().prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(id);
      return id;
    };
    const row = async (id: string, cookie: string): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/triggers', cookie)).json['triggers'] as Array<Record<string, unknown>>).find((r) => r['id'] === id);
    // What the owner reads at Run now, a person with access at a change: the refusal of the paused plan.
    const ownerReads = async (id: string): Promise<unknown> => (await ask('POST', `/api/triggers/${id}/run`, ownerCookie)).json['error'];
    const eveReads = async (id: string): Promise<unknown> => {
      const res = await ask('PATCH', `/api/tasks/${id}`, eveCookie, { title: 'Renamed' });
      expect([res.status, res.json['code']]).toEqual([409, 'paused']);
      return res.json['error'];
    };
    const create = (cookie: string, pipelineId: string): Promise<{ status: number; json: Record<string, unknown> }> =>
      ask('POST', '/api/tasks', cookie, { title: 'Again', scheduleCron: '0 9 * * 1', pipelineId });
    const API = 'completed and paused because an access ended; it cannot be taken over or run again.';
    const BASE = `${API} Create a new plan to run it again.`;
    wf('wf-ns', null, { template: false });
    wf('wf-nsa', null, { template: false, asks: true });
    wf('wf-ask', null, { asks: true });
    wf('wf-eve', eve);
    wf('wf-ok', null);
    try {
      // Not saved in the library: for anyone, and POST /api/tasks finds no such workflow.
      const ns = done('done-u522-ns', 'wf-ns');
      for (const cookie of [ownerCookie, eveCookie]) expect((await row(ns, cookie))?.['paused_done_workflow']).toEqual({ name: 'FX-wf-ns', refused: 'not_saved' });
      const NOT_SAVED = `${API} Its workflow is not saved in the workflow library, so no new plan can be created on it; to run it again, ask lynox in chat to save it to the library, then create a new plan.`;
      expect(await ownerReads(ns)).toBe(NOT_SAVED);
      expect(await eveReads(ns)).toBe(NOT_SAVED);
      for (const cookie of [ownerCookie, eveCookie]) expect([(await create(cookie, 'wf-ns')).status]).toEqual([404]);
      // Not saved and asking for more: the page finds it missing first, so it says not saved.
      const nsa = done('done-u522-nsa', 'wf-nsa');
      expect((await row(nsa, ownerCookie))?.['paused_done_workflow']).toEqual({ name: 'FX-wf-nsa', refused: 'not_saved' });
      expect([(await create(ownerCookie, 'wf-nsa')).status]).toEqual([404]);
      // Asks for more than an answer: for anyone, each with their own way; POST /api/tasks refuses it.
      const ak = done('done-u522-ask', 'wf-ask');
      for (const cookie of [ownerCookie, eveCookie]) expect((await row(ak, cookie))?.['paused_done_workflow']).toEqual({ name: 'FX-wf-ask', refused: 'asks_more' });
      expect(await ownerReads(ak)).toBe(`${API} Its workflow may ask for more than an answer from you while it runs. That only works in chat, so no plan can run it on a schedule; to run it again, start it in chat when you need it, or have lynox change it in chat so a plan can run it, then create a new plan.`);
      expect(await eveReads(ak)).toBe(`${API} Its workflow may ask for more than an answer from the owner while it runs. That only works in chat, so no plan can run it on a schedule; to run it again, start it in chat when you need it, or ask the owner to have lynox change it so a plan can run it; after that you can create a new plan.`);
      for (const cookie of [ownerCookie, eveCookie]) expect([(await create(cookie, 'wf-ask')).status]).toEqual([400]);
      // Waits for the owner's review of its steps: the owner reads it, and POST /api/tasks refuses it to
      // the owner; the page creates the plan for the person with access, so she reads the new plan.
      const ev = done('done-u522-eve', 'wf-eve');
      expect((await row(ev, ownerCookie))?.['paused_done_workflow']).toEqual({ name: 'FX-wf-eve', refused: 'awaits_stamp' });
      expect(await ownerReads(ev)).toBe(`${API} Its workflow is waiting for you to review its steps, so no new plan can be created on it yet; to run it again, review and confirm them under Automation → Workflows with "Review steps", then create a new plan.`);
      const ownerCreate = await create(ownerCookie, 'wf-eve');
      expect([ownerCreate.status, ownerCreate.json['code']]).toEqual([409, 'workflow_awaits_stamp']);
      expect((await row(ev, eveCookie))?.['paused_done_workflow']).toBeNull();
      expect(await eveReads(ev)).toBe(BASE);
      expect((await create(eveCookie, 'wf-eve')).status).toBe(201);
      // CONTROL: a saved workflow a schedule may run, its steps the owner's own: the new plan, as before.
      const ok = done('done-u522-ok', 'wf-ok');
      expect((await row(ok, ownerCookie))?.['paused_done_workflow']).toBeNull();
      expect(await ownerReads(ok)).toBe(BASE);
      expect((await create(ownerCookie, 'wf-ok')).status).toBe(201);
    } finally {
      db().prepare("DELETE FROM triggers WHERE id LIKE 'done-u522-%' OR target_workflow_id IN ('wf-ns', 'wf-nsa', 'wf-ask', 'wf-eve', 'wf-ok')").run();
    }
  }, 30_000);

  it("a mandate's change, completion and delete are refused before anything marks the plan", async () => {
    for (const [method, path, body] of [
      ['PATCH', '', { title: 'Renamed' }], ['PATCH', '', { enabled: false }], ['POST', '/complete', undefined], ['DELETE', '', undefined],
    ] as const) {
      const id = pausedPlan();
      const res = await ask(method, `/api/tasks/${id}${path}`, mandateCookie, body);
      expect([method, path, res.status, res.json['code']]).toEqual([method, path, 409, 'paused']);
      expect(marks(id)).toEqual({ edited_by: null, mandate_editor: null });
    }
  });

  it('the owner may switch it, complete it and delete it, but not edit or stamp it', async () => {
    const edit = await ask('PATCH', `/api/tasks/${pausedPlan()}`, ownerCookie, { title: 'Renamed' });
    expect([edit.status, edit.json['code']]).toEqual([409, 'paused']);
    const stamp = await ask('POST', `/api/tasks/${pausedPlan()}/confirm`, ownerCookie, {});
    expect([stamp.status, stamp.json['code']]).toEqual([409, 'paused']);
    const sw = await ask('PATCH', `/api/tasks/${pausedPlan()}`, ownerCookie, { enabled: true });
    expect([sw.status, sw.json['paused'], sw.json['note']]).toEqual([200, true, 'paused because an access ended; it needs to be taken over']);
    expect((await ask('POST', `/api/tasks/${pausedPlan()}/complete`, ownerCookie)).status).toBe(200);
    expect((await ask('DELETE', `/api/tasks/${pausedPlan()}`, ownerCookie)).status).toBe(200);
  });

  it('a stamp leaves what the plan\'s creator had taken in as it was: a helper\'s edit and the owner\'s confirm keep it', async () => {
    const id = `tainted-${String(++n)}`;
    engine.getRunHistory()!.insertTrigger({
      id, title: 'Weekly', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      createdBy: 'mandate:ida@example.invalid', createdMandateId: 'TEST-MANDATE-PAUSE', createdUntrusted: 'external-tool',
    });
    const taint = (): unknown => (db().prepare('SELECT created_untrusted FROM triggers WHERE id = ?').get(id) as { created_untrusted: unknown }).created_untrusted;
    expect((await ask('PATCH', `/api/tasks/${id}`, mandateCookie, { title: 'Weekly, again' })).status).toBe(200);
    expect(taint()).toBe('external-tool');
    const shown = await ask('GET', `/api/tasks/${id}/stamp-preview`, ownerCookie);
    expect(shown.status).toBe(200);
    const stamp = await ask('POST', `/api/tasks/${id}/confirm`, ownerCookie, { expect: shown.json['expect'] });
    expect([stamp.status, typeof stamp.json['confirmed_at']]).toEqual([200, 'string']);
    expect(taint()).toBe('external-tool');
  });

  it('a workflow\'s stamp counts no person a person erasure took the address of among those who answer', () => {
    expect(asksShown([{ kind: 'mandate', email: '~TEST-MANDATE-PAUSE', mandateId: 'TEST-MANDATE-PAUSE' }])).toBeNull();
    expect(asksShown([{ kind: 'mandate', email: '~TEST-MANDATE-PAUSE', mandateId: 'TEST-MANDATE-PAUSE' }, { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G2' }])).toEqual({ count: 1, name: 'ida@example.invalid' });
    expect(asksShown([{ kind: 'mandate', email: 'ida@example.invalid', mandateId: 'TEST-MANDATE-PAUSE' }])).toEqual({ count: 1, name: 'ida@example.invalid' });
  });

  it('the stamp preview counts no person a person erasure took the address of as answering, and the confirm takes the same value', async () => {
    // The grant is live once its session has been seen.
    await ask('GET', '/api/triggers', mandateCookie);
    const id = `erased-asks-${String(++n)}`;
    engine.getRunHistory()!.insertTrigger({
      id, title: 'Weekly', source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      createdBy: 'mandate:~TEST-MANDATE-PAUSE', createdMandateId: 'TEST-MANDATE-PAUSE',
    });
    const shown = await ask('GET', `/api/tasks/${id}/stamp-preview`, ownerCookie);
    expect(shown.status).toBe(200);
    expect(shown.json['asks'] ?? null).toBeNull();
    expect(JSON.stringify(shown.json)).not.toContain('~');
    const stamp = await ask('POST', `/api/tasks/${id}/confirm`, ownerCookie, { expect: shown.json['expect'] });
    expect([stamp.status, typeof stamp.json['confirmed_at']]).toEqual([200, 'string']);
  });

  it('the list shows a plan as paused, and filters on it', async () => {
    const id = pausedPlan();
    const all = await ask('GET', '/api/triggers', ownerCookie);
    const mine = (all.json['triggers'] as Array<{ id: string; paused: boolean }>).find((t) => t.id === id);
    expect(mine?.paused).toBe(true);
    const only = await ask('GET', '/api/triggers?status=paused', ownerCookie);
    const ids = (only.json['triggers'] as Array<{ id: string }>).map((t) => t.id);
    expect(ids).toContain(id);
    expect(ids.every((x) => x.startsWith('paused-'))).toBe(true);
  });

  it('the list names a person a person erasure took the address of by no address and no pseudonym', async () => {
    const id = pausedPlan();
    db().prepare('UPDATE triggers SET paused_for = ? WHERE id = ?').run(JSON.stringify([
      { mandateId: 'TEST-MANDATE-PAUSE', email: '~TEST-MANDATE-PAUSE', reason: 'revoked', endsAt: 1, roles: ['created'], closedPrompt: false },
    ]), id);
    db().prepare("UPDATE triggers SET created_by = 'mandate:~TEST-MANDATE-PAUSE', mandate_editor = 'mandate:~TEST-MANDATE-PAUSE' WHERE id = ?").run(id);
    const list = await ask('GET', '/api/triggers', ownerCookie);
    const owner = (list.json['triggers'] as Array<Record<string, unknown>>).find((t) => t['id'] === id);
    expect(owner?.['paused_who']).toEqual(['']);
    expect(owner?.['paused_ended']).toEqual([{ email: '', reason: 'revoked', ends_at: '1970-01-01T00:00:01.000Z', warned: false }]);
    expect(JSON.stringify(owner)).not.toContain('~');
    // The marks keep their prefix: the view still knows a person with access set the plan up.
    expect([owner?.['created_by'], owner?.['mandate_editor']]).toEqual(['mandate:', 'mandate:']);
  });

  it('the list tells the owner whose access ended, a helper only that it is paused, and neither the stored columns', async () => {
    const id = pausedPlan();
    db().prepare('UPDATE triggers SET paused_for = ? WHERE id = ?').run(JSON.stringify([
      { mandateId: 'TEST-MANDATE-PAUSE', email: 'ida@example.invalid', reason: 'revoked', endsAt: 1, roles: ['created'], closedPrompt: false },
    ]), id);
    const rowOf = async (cookie: string): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/triggers', cookie)).json['triggers'] as Array<Record<string, unknown>>).find((t) => t['id'] === id);
    const owner = await rowOf(ownerCookie);
    expect(owner?.['paused']).toBe(true);
    expect(owner?.['paused_who']).toEqual(['ida@example.invalid']);
    // How and when, for the notice the view says in full (the push shortens the name).
    expect(owner?.['paused_ended']).toEqual([{ email: 'ida@example.invalid', reason: 'revoked', ends_at: '1970-01-01T00:00:01.000Z', warned: false }]);
    const helper = await rowOf(mandateCookie);
    expect(helper?.['paused']).toBe(true);
    expect(helper).not.toHaveProperty('paused_who');
    expect(helper).not.toHaveProperty('paused_ended');
    // An end the owner was warned of says so (641c-2b writes `warned`).
    db().prepare('UPDATE triggers SET paused_for = ? WHERE id = ?').run(JSON.stringify([
      { mandateId: 'TEST-MANDATE-PAUSE', email: 'ida@example.invalid', reason: 'expired', endsAt: 1, roles: ['created'], closedPrompt: false, warned: true },
    ]), id);
    expect((await rowOf(ownerCookie))?.['paused_ended']).toEqual([{ email: 'ida@example.invalid', reason: 'expired', ends_at: '1970-01-01T00:00:01.000Z', warned: true }]);
    for (const row of [owner, helper]) {
      for (const col of ['paused_at', 'paused_due_at', 'paused_for']) expect(row).not.toHaveProperty(col);
    }
    // Switching it answers the same row shape.
    const sw = await ask('PATCH', `/api/tasks/${id}`, ownerCookie, { enabled: true });
    expect(sw.json).not.toHaveProperty('paused_for');
    expect(sw.json['paused_who']).toEqual(['ida@example.invalid']);
  });

  it('the list tells the owner whether a wakeup reached them, and a helper nothing of it, with the pause on and off', async () => {
    const id = pausedPlan();
    db().prepare("UPDATE triggers SET last_escalation_at = '2026-10-27T08:00:00.000Z', last_escalation_outcome = 'not_delivered' WHERE id = ?").run(id);
    const rowOf = async (cookie: string): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/triggers', cookie)).json['triggers'] as Array<Record<string, unknown>>).find((t) => t['id'] === id);
    for (const on of [true, false]) {
      restore();
      restore = setPlanPauseForTests(on);
      const owner = await rowOf(ownerCookie);
      expect([on, owner?.['last_escalation_at'], owner?.['last_escalation_outcome']]).toEqual([on, '2026-10-27T08:00:00.000Z', 'not_delivered']);
      const helper = await rowOf(mandateCookie);
      expect(helper?.['id']).toBe(id);
      expect(helper).not.toHaveProperty('last_escalation_at');
      expect(helper).not.toHaveProperty('last_escalation_outcome');
    }
  });

  it('the list gives the owner why a wakeup reached nobody and its chat while that chat stands and holds a message, and a helper neither', async () => {
    const id = pausedPlan();
    const threadId = `question-chat-${id}`;
    const threads = engine.getThreadStore()!;
    threads.createThread(threadId, { title: 'Weekly' });
    db().prepare("UPDATE triggers SET last_escalation_at = '2026-10-27T08:00:00.000Z', last_escalation_outcome = 'not_delivered', last_escalation_case = 'no_subscription', last_escalation_thread_id = ?, last_escalation_chat_kind = 'question' WHERE id = ?").run(threadId, id);
    const rowOf = async (cookie: string): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/triggers', cookie)).json['triggers'] as Array<Record<string, unknown>>).find((t) => t['id'] === id);
    // The thread stands but nothing was written into it: no link to an empty chat.
    const empty = await rowOf(ownerCookie);
    expect([empty?.['last_escalation_case'], empty?.['last_escalation_kind']]).toEqual(['no_subscription', 'question']);
    expect(empty).not.toHaveProperty('last_escalation_chat');
    threads.appendMessages(threadId, [{ role: 'assistant', content: [{ type: 'text', text: 'Which supplier?' }] }], threads.getNextSeq(threadId));
    const owner = await rowOf(ownerCookie);
    expect([owner?.['last_escalation_case'], owner?.['last_escalation_chat'], owner?.['last_escalation_kind']]).toEqual(['no_subscription', { threadId, kind: 'question' }, 'question']);
    const helper = await rowOf(mandateCookie);
    expect(helper?.['id']).toBe(id);
    expect(helper).not.toHaveProperty('last_escalation_case');
    expect(helper).not.toHaveProperty('last_escalation_chat');
    expect(helper).not.toHaveProperty('last_escalation_kind');
    // The chat is deleted: the case and whether it was a question stay, the link goes.
    engine.getThreadStore()!.deleteThread(threadId);
    const after = await rowOf(ownerCookie);
    expect([after?.['last_escalation_case'], after?.['last_escalation_kind']]).toEqual(['no_subscription', 'question']);
    expect(after).not.toHaveProperty('last_escalation_chat');
  });

  it('a change or completion of a plan that is not paused answers the escalation fields to the owner only', async () => {
    const escalatedPlan = (): string => {
      const id = `escalated-${String(++n)}`;
      engine.getRunHistory()!.insertTrigger({
        id, title: 'Weekly', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
        confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'mandate:ida@example.invalid', createdMandateId: 'TEST-MANDATE-PAUSE',
      });
      db().prepare("UPDATE triggers SET last_escalation_at = '2026-10-27T08:00:00.000Z', last_escalation_outcome = 'not_delivered', last_escalation_case = 'send_failed', last_escalation_thread_id = 'escalation-x', last_escalation_chat_kind = 'alert' WHERE id = ?").run(id);
      return id;
    };
    const owner = await ask('PATCH', `/api/tasks/${escalatedPlan()}`, ownerCookie, { title: 'Renamed' });
    expect([owner.status, owner.json['last_escalation_at'], owner.json['last_escalation_outcome'], owner.json['last_escalation_case'], owner.json['last_escalation_kind']])
      .toEqual([200, '2026-10-27T08:00:00.000Z', 'not_delivered', 'send_failed', 'alert']);
    // This answer does not look the chat up, so it names none.
    expect(owner.json).not.toHaveProperty('last_escalation_chat');
    for (const [method, path, body] of [['PATCH', '', { title: 'Renamed' }], ['POST', '/complete', undefined]] as const) {
      const id = escalatedPlan();
      const helper = await ask(method, `/api/tasks/${id}${path}`, mandateCookie, body);
      expect([method, path, helper.status, helper.json['id']]).toEqual([method, path, 200, id]);
      expect(helper.json).not.toHaveProperty('last_escalation_at');
      expect(helper.json).not.toHaveProperty('last_escalation_outcome');
      expect(helper.json).not.toHaveProperty('last_escalation_case');
      expect(helper.json).not.toHaveProperty('last_escalation_chat');
      expect(helper.json).not.toHaveProperty('last_escalation_kind');
    }
  });

  it('the list says who reads it, the owner or a helper', async () => {
    expect((await ask('GET', '/api/triggers', ownerCookie)).json['viewer']).toBe('owner');
    expect((await ask('GET', '/api/triggers', mandateCookie)).json['viewer']).toBe('mandate');
  });

  it('the count of paused plans is for the owner, and leaves out a completed plan', async () => {
    const count = async (cookie: string): Promise<unknown> => (await ask('GET', '/api/triggers/paused-count', cookie)).json['count'];
    const before = await count(ownerCookie);
    expect(typeof before).toBe('number');
    const id = pausedPlan();
    expect(await count(ownerCookie)).toBe((before as number) + 1);
    db().prepare("UPDATE triggers SET status = 'completed' WHERE id = ?").run(id);
    expect(await count(ownerCookie)).toBe(before);
    // A helper is not told how many plans are paused (some may be another's).
    const helper = await ask('GET', '/api/triggers/paused-count', mandateCookie);
    expect([helper.status, helper.json['viewer'], helper.json['count']]).toEqual([200, 'mandate', null]);
  });

  it('the paused filter is applied before the list is cut at a hundred rows', async () => {
    const id = pausedPlan();
    db().prepare("UPDATE triggers SET next_run_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    for (let i = 0; i < 101; i++) {
      engine.getRunHistory()!.insertTrigger({
        id: `early-${String(i)}`, title: 'Early', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
        confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
      });
    }
    try {
      const all = await ask('GET', '/api/triggers', ownerCookie);
      // The unfiltered list is cut before the plan: filtering it afterwards would miss it.
      expect((all.json['triggers'] as Array<{ id: string }>).map((t) => t.id)).not.toContain(id);
      const only = await ask('GET', '/api/triggers?status=paused', ownerCookie);
      expect((only.json['triggers'] as Array<{ id: string }>).map((t) => t.id)).toContain(id);
    } finally {
      db().prepare("DELETE FROM triggers WHERE id LIKE 'early-%'").run();
    }
  });

  it("a mandate's request that extends its ended grant pauses its plan before the extension commits", async () => {
    const nowS = Math.floor(Date.now() / 1000);
    engine.getRunHistory()!.insertTrigger({
      id: 'extended', title: 'Extended', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'mandate:eva@example.invalid', createdMandateId: 'TEST-MANDATE-EXT',
    });
    // The grant had ended, as an earlier login recorded it.
    db().prepare('INSERT INTO mandate_ends (mandate_id, ends_at, issued_at) VALUES (?, ?, ?)').run('TEST-MANDATE-EXT', nowS - 3600, nowS - 7200);
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const eva = loginSession(SECRET, {
      kind: 'mandate', email: 'eva@example.invalid', display: 'EVA', mandate_id: 'TEST-MANDATE-EXT',
      mandate_expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    })?.token;
    if (eva === undefined) throw new Error('fixture: no cookie');
    await ask('GET', '/api/triggers', eva);
    expect(engine.getMandateEnds()!.isLive('TEST-MANDATE-EXT')).toBe(true);
    const row = db().prepare('SELECT paused_at, paused_for FROM triggers WHERE id = ?').get('extended') as { paused_at: number | null; paused_for: string };
    expect(row.paused_at).not.toBeNull();
    expect(JSON.parse(row.paused_for)).toMatchObject([{ mandateId: 'TEST-MANDATE-EXT', reason: 'expired', endsAt: nowS - 3600 }]);
  });

  it('with the switch off nothing is refused for a pause and nothing shows one', async () => {
    restore();
    restore = () => undefined;
    const off = setPlanPauseForTests(false);
    try {
      const id = pausedPlan();
      db().prepare('UPDATE triggers SET paused_for = ? WHERE id = ?').run(JSON.stringify([
        { mandateId: 'TEST-MANDATE-PAUSE', email: 'ida@example.invalid', reason: 'revoked', endsAt: 1, roles: ['created'], closedPrompt: false },
      ]), id);
      const all = await ask('GET', '/api/triggers', ownerCookie);
      // Off, the row carries no `paused` at all: the list is main's.
      expect((all.json['triggers'] as Array<{ id: string; paused?: boolean }>).find((t) => t.id === id)).not.toHaveProperty('paused');
      // Nor what is stored about it: after a time with the switch on and back, `paused_for` stays in the row.
      expect((all.json['triggers'] as Array<{ id: string }>).find((t) => t.id === id)).not.toHaveProperty('paused_for');
      const edit = await ask('PATCH', `/api/tasks/${id}`, ownerCookie, { title: 'Renamed' });
      expect(edit.status).toBe(200);
      // Every answer that sends the row back leaves the stored columns out, a helper's edit as well.
      const stored = ['paused_at', 'paused_due_at', 'paused_for'];
      const helperEdit = await ask('PATCH', `/api/tasks/${id}`, mandateCookie, { title: 'Again' });
      const shown = await ask('GET', `/api/tasks/${id}/stamp-preview`, ownerCookie);
      const stamp = await ask('POST', `/api/tasks/${id}/confirm`, ownerCookie, { expect: shown.json['expect'] });
      const done = await ask('POST', `/api/tasks/${id}/complete`, mandateCookie);
      for (const [what, r] of [['owner edit', edit], ['helper edit', helperEdit], ['confirm', stamp], ['complete', done]] as const) {
        expect([what, r.status, r.json['id']]).toEqual([what, 200, id]);
        for (const col of stored) expect(r.json, `${what} ${col}`).not.toHaveProperty(col);
      }
    } finally { off(); }
  });

  it("the library counts, at an ended mandate's workflow, the paused plans whose takeover moves it to the owner (UX-053)", async () => {
    // A mandate of its own, so ending it touches no other case here.
    const who = { kind: 'mandate' as const, email: 'ole@example.invalid', mandateId: 'TEST-MANDATE-COVER' };
    const history = engine.getRunHistory()!;
    history.insertPlannedPipeline({
      id: 'wf-cover', name: 'Cover', goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
      createdAt: '2026-01-01T00:00:00.000Z', template: true,
    }, who);
    // Made well before the pause: a mark in the pause's own second counts as after it.
    db().prepare("UPDATE workflows SET created_at = '2026-01-01 00:00:00' WHERE id = 'wf-cover'").run();
    const nowS = Math.floor(Date.now() / 1000);
    engine.getMandateEnds()!.record({ kind: 'mandate', email: who.email, mandateId: who.mandateId, mandateExp: nowS - 3600 }, nowS - 7200);
    const runs = (id: string): void => {
      history.insertTrigger({
        id, title: 'Runs it', source: 'cron', effect: 'run_workflow', pipelineId: 'wf-cover', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
        confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: `mandate:${who.email}`, createdMandateId: who.mandateId,
      });
    };
    const pause = (id: string): void => {
      writePause(db(), id, [{ mandateId: who.mandateId, email: who.email, reason: 'expired', endsAt: nowS - 3600, roles: ['created'], closedPrompt: false }]);
    };
    const card = async (): Promise<Record<string, unknown> | undefined> =>
      ((await ask('GET', '/api/workflows/library', ownerCookie)).json['workflows'] as Array<Record<string, unknown>>).find((w) => w['id'] === 'wf-cover');
    runs('cover-1');
    runs('cover-2');
    try {
      // No plan paused yet: nothing a takeover would move.
      expect((await card())?.['runs_as']).toEqual({ person: who.email, ended: true, covered_by_takeover: 0 });
      pause('cover-1');
      expect((await card())?.['runs_as']).toEqual({ person: who.email, ended: true, covered_by_takeover: 1 });
      pause('cover-2');
      expect((await card())?.['runs_as']).toEqual({ person: who.email, ended: true, covered_by_takeover: 2 });
    } finally {
      db().prepare("DELETE FROM triggers WHERE id LIKE 'cover-%'").run();
    }
  });
});

describe('the boot sweep (real engine)', () => {
  it("pauses a plan the gate stopped before the upgrade, whose mandate ended before the boot, before the worker starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-pause-boot-'));
    try {
      // First boot, switch off: the plan and its mandate's ended grant are written, as the earlier gate left them.
      const first = await up(dir);
      first.engine.getRunHistory()!.insertTrigger({
        id: 'stock', title: 'Stock', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
        confirmedAt: '2026-01-01T00:00:00.000Z', createdBy: 'mandate:old@example.invalid', createdMandateId: 'G-OLD',
      });
      first.engine.getEngineDb()!.getDb().prepare("UPDATE triggers SET status = 'stopped', last_run_status = 'stopped', last_run_result = ? WHERE id = 'stock'").run(ENDED);
      first.engine.getMandateEnds()!.record({ kind: 'mandate', email: 'old@example.invalid', mandateId: 'G-OLD', mandateExp: Math.floor(Date.now() / 1000) - 3600 }, Math.floor(Date.now() / 1000) - 7200);
      // A question of the plan still open: the sweep ends it, it is not released for an answer.
      const asked = first.engine.getPromptStore()!.insertAskUser('s-stock', 'Go on?', undefined, undefined, undefined, undefined, 'stock');
      await first.api.shutdown();

      const restore = setPlanPauseForTests(true);
      try {
        const second = await up(dir);
        try {
          const row = second.engine.getEngineDb()!.getDb().prepare('SELECT paused_at, paused_for FROM triggers WHERE id = ?').get('stock') as { paused_at: number | null; paused_for: string | null };
          expect(row.paused_at).not.toBeNull();
          expect(row.paused_for).toContain('old@example.invalid');
          expect(second.engine.getPromptStore()!.getById(asked)?.status).toBe('expired');
        } finally { await second.api.shutdown(); }
      } finally { restore(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});

describe('the boot sweep, switched off and failing (real engine)', () => {
  /** Two boots on one file; between them a plan and its mandate's ended grant are written. */
  async function seeded(dir: string): Promise<void> {
    const first = await up(dir);
    first.engine.getRunHistory()!.insertTrigger({
      id: 'stock', title: 'Stock', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      confirmedAt: '2026-01-01T00:00:00.000Z', createdBy: 'mandate:old@example.invalid', createdMandateId: 'G-OLD',
    });
    first.engine.getMandateEnds()!.record({ kind: 'mandate', email: 'old@example.invalid', mandateId: 'G-OLD', mandateExp: Math.floor(Date.now() / 1000) - 3600 }, Math.floor(Date.now() / 1000) - 7200);
    await first.api.shutdown();
  }
  const pausedAt = (engine: Engine): number | null =>
    (engine.getEngineDb()!.getDb().prepare('SELECT paused_at FROM triggers WHERE id = ?').get('stock') as { paused_at: number | null }).paused_at;

  it('switched off, a boot with an ended grant on file pauses nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-pause-boot-off-'));
    try {
      await seeded(dir);
      const restore = setPlanPauseForTests(false);
      try {
        const second = await up(dir);
        try {
          expect(pausedAt(second.engine)).toBeNull();
          // The same file pauses on a boot with the switch on: the plan was one the sweep would take.
          restore();
          await second.api.shutdown();
          const on = setPlanPauseForTests(true);
          try {
            const third = await up(dir);
            try { expect(pausedAt(third.engine)).not.toBeNull(); } finally { await third.api.shutdown(); }
          } finally { on(); }
        } catch (err) { await second.api.shutdown().catch(() => undefined); throw err; }
      } finally { restore(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);

  it('a sweep that throws at boot is said on stderr and the engine still starts and answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-pause-boot-throw-'));
    try {
      await seeded(dir);
      const restore = setPlanPauseForTests(true);
      const endRow = vi.spyOn(MandateEnds.prototype, 'endRow').mockImplementation(() => { throw new Error('disk I/O error'); });
      const err = vi.spyOn(process.stderr, 'write');
      try {
        const second = await up(dir);
        try {
          endRow.mockRestore();
          expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('pausing plans of ended mandates failed');
          expect(pausedAt(second.engine)).toBeNull();
          const health = await fetch(`${second.base}/api/health`);
          expect(health.status).toBe(200);
        } finally { await second.api.shutdown(); }
      } finally { endRow.mockRestore(); err.mockRestore(); restore(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);
});

describe('the workflow library with an unreadable definition (real engine)', () => {
  it('answers 200 and lists the readable workflows when one stored definition is not valid JSON, and says the left-out one on stderr by its id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-library-unreadable-'));
    const warn = vi.spyOn(console, 'warn');
    try {
      const { api, base, engine } = await up(dir);
      try {
        const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
        const owner = loginSession(SECRET, null)?.token;
        if (owner === undefined) throw new Error('fixture: no cookie');
        const history = engine.getRunHistory()!;
        const wf = (id: string, name: string): void => history.insertPlannedPipeline({
          id, name, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
          createdAt: '2026-01-01T00:00:00.000Z', template: true,
        }, null);
        wf('wf-good', 'Readable');
        wf('wf-bad', 'Unreadable');
        engine.getEngineDb()!.getDb().prepare("UPDATE workflows SET definition_json = '{\"steps\": [\"FX-blob' WHERE id = 'wf-bad'").run();
        (api as unknown as Inner).rateCounts.clear();
        const res = await fetch(`${base}/api/workflows/library`, { headers: { cookie: `lynox_session=${owner}` } });
        expect(res.status).toBe(200);
        const ids = ((await res.json()) as { workflows: Array<{ id: string }> }).workflows.map((w) => w.id);
        expect(ids).toContain('wf-good');
        expect(ids).not.toContain('wf-bad');
        const said = warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes('wf-bad'));
        expect(said).toEqual(['[lynox:http] workflow wf-bad not readable, left out of the library']);
        expect(warn.mock.calls.flat().join(' ')).not.toContain('FX-blob');
      } finally {
        await api.shutdown();
      }
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
