import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi, withoutChatWords } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';

/**
 * The trigger list keeps the words of a plan whose workflow ran from a chat the reader may not
 * read, by the rule GET /api/workflows leaves such runs out by: what stays is that the plan
 * exists, its schedule and its status. Through a real engine and the real dispatcher.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };
type Row = Record<string, unknown> & { id: string };

const IDA = 'mandate:ida@example.invalid';
const saved: Record<string, string | undefined> = {};

describe('the trigger list and a plan whose workflow ran from a chat the reader cannot read (real engine)', () => {
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let ownerCookie: string;
  let mandateCookie: string;
  let failRunsOf: string | null = null;

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    dir = mkdtempSync(join(tmpdir(), 'lynox-trigger-unreadable-'));
    process.env['LYNOX_DATA_DIR'] = dir;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as Inner).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-IDA',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    ownerCookie = o;

    const engine = (api as unknown as Inner).engine;
    const history = engine.getRunHistory()!;
    const threads = engine.getThreadStore()!;
    const containment = engine.getToolContext().containment!;
    // The owner's contained chat, the mandate's own contained chat, and an open chat.
    threads.createThread('c-owner-closed', { title: 'a', created_by: 'owner' });
    threads.createThread('c-ida-closed', { title: 'b', created_by: IDA });
    threads.createThread('c-open', { title: 'c', created_by: 'owner' });
    containment.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' });
    containment.contain({ kind: 'thread', id: 'c-ida-closed' }, { kind: 'api', connectionId: 'shop-x' });

    const workflow = (id: string, template: boolean): void => {
      history.insertPlannedPipeline({
        id, name: `Name of ${id}`, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
        createdAt: '2026-01-01T00:00:00.000Z', template,
      }, { kind: 'owner' });
    };
    const run = (id: string, workflowId: string, originThreadId?: string): void => {
      history.insertPipelineRun({
        id, manifestName: workflowId, status: 'completed', manifestJson: '{}', workflowId,
        ...(originThreadId !== undefined ? { originThreadId } : {}),
      });
    };
    const plan = (id: string, workflowId: string): void => {
      history.insertTrigger({
        id, title: `Name of ${workflowId}`, description: `words of ${id}`, source: 'cron', effect: 'run_workflow',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: workflowId, createdBy: 'owner',
      });
    };
    // One run from an open chat and one from the owner's contained chat.
    workflow('wf-mixed', false); run('r-mixed-open', 'wf-mixed', 'c-open'); run('r-mixed-closed', 'wf-mixed', 'c-owner-closed'); plan('p-mixed', 'wf-mixed');
    // Saved to the library, though it ran from the owner's contained chat.
    workflow('wf-saved', true); run('r-saved', 'wf-saved', 'c-owner-closed'); plan('p-saved', 'wf-saved');
    // Ran from the mandate's own contained chat.
    workflow('wf-own', false); run('r-own', 'wf-own', 'c-ida-closed'); plan('p-own', 'wf-own');
    // Ran only from an open chat.
    workflow('wf-open', false); run('r-open', 'wf-open', 'c-open'); plan('p-open', 'wf-open');
    // Ran only on its schedule: no run names a chat.
    workflow('wf-scheduled', false); run('r-scheduled', 'wf-scheduled'); plan('p-scheduled', 'wf-scheduled');
    // Its runs cannot be read.
    workflow('wf-fails', false); run('r-fails', 'wf-fails', 'c-open'); plan('p-fails', 'wf-fails');

    // Plans the write routes act on: one each for the person with access and for the owner.
    for (const id of ['w-enable', 'w-edit', 'w-done', 'o-enable', 'o-edit', 'o-done']) plan(id, 'wf-mixed');
    // Not a workflow's plan, though it names one.
    history.insertTrigger({
      id: 'p-agent', title: 'Agent plan', description: 'words of p-agent', source: 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: 'wf-mixed', createdBy: 'owner',
    });

    const read = history.getWorkflowOriginChats.bind(history);
    history.getWorkflowOriginChats = (id: string) => {
      if (id === failRunsOf) throw new Error('run list read failed');
      return read(id);
    };
  }, 120_000);

  afterAll(async () => {
    await api?.shutdown();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    reloadConfig();
  });

  const triggers = async (headers: Record<string, string>): Promise<Map<string, Row>> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}/api/triggers`, { headers });
    expect(res.status).toBe(200);
    const body = await res.json() as { triggers: Row[] };
    return new Map(body.triggers.map((t) => [t.id, t]));
  };
  const asMandate = (): Record<string, string> => ({ cookie: `lynox_session=${mandateCookie}` });
  const shown = (row: Row): void => {
    expect(row['title']).toBe(`Name of ${String(row['pipeline_id'])}`);
    expect(row['title_workflow']).toBe(`Name of ${String(row['pipeline_id'])}`);
    expect(row['description']).toBe(`words of ${row.id}`);
    expect(row).not.toHaveProperty('chat_unreadable');
  };
  const hidden = (row: Row): void => {
    expect(row['chat_unreadable']).toBe(true);
    expect(row['title']).toBe('');
    expect(row).not.toHaveProperty('title_workflow');
    expect(row).not.toHaveProperty('description');
    expect(row).not.toHaveProperty('pipeline_params');
    // What stays: that it exists, its schedule and its status.
    expect(row).toMatchObject({ schedule_cron: '0 9 * * 1', status: 'open' });
  };

  it('control: the owner reads every plan whole, by cookie and by bearer', async () => {
    for (const headers of [{ cookie: `lynox_session=${ownerCookie}` }, { authorization: `Bearer ${SECRET}` }]) {
      const rows = await triggers(headers);
      for (const id of ['p-mixed', 'p-saved', 'p-own', 'p-open', 'p-scheduled', 'p-fails']) shown(rows.get(id)!);
    }
  });

  it('keeps from a person with access the words of a plan whose workflow ran from another person\'s contained chat, also when it ran from an open chat too', async () => {
    hidden((await triggers(asMandate())).get('p-mixed')!);
  });

  it('gives a person with access a plan on a saved workflow whole, wherever it ran from', async () => {
    shown((await triggers(asMandate())).get('p-saved')!);
  });

  it('gives a person with access a plan whose workflow ran from their own contained chat, or from an open chat only', async () => {
    const rows = await triggers(asMandate());
    shown(rows.get('p-own')!);
    shown(rows.get('p-open')!);
  });

  it('gives a person with access a plan whose workflow ran only on its schedule whole: no run names the chat it was planned in', async () => {
    shown((await triggers(asMandate())).get('p-scheduled')!);
  });

  it('gives a person with access a plan that is not a workflow\'s whole, though it names a workflow', async () => {
    const row = (await triggers(asMandate())).get('p-agent')!;
    expect(row['title']).toBe('Agent plan');
    expect(row['description']).toBe('words of p-agent');
    expect(row).not.toHaveProperty('chat_unreadable');
  });

  // The routes that write a plan answer with its row: the same row the list gives the reader.
  const write = async (method: string, path: string, body: Record<string, unknown> | null, headers: Record<string, string>): Promise<Row> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method, headers: { ...headers, 'content-type': 'application/json' }, ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status).toBe(200);
    return await res.json() as Row;
  };
  const asOwner = (): Record<string, string> => ({ authorization: `Bearer ${SECRET}` });
  const whole = (row: Row, id: string): void => {
    expect(row['title']).toBe('Name of wf-mixed');
    expect(row['description']).toBe(`words of ${id}`);
    expect(row).not.toHaveProperty('chat_unreadable');
  };
  const without = (row: Row): void => {
    expect(row['chat_unreadable']).toBe(true);
    expect(row['title']).toBe('');
    expect(row).not.toHaveProperty('description');
    expect(row).not.toHaveProperty('pipeline_params');
  };

  it('answers a person with access who switches such a plan off without its words; the owner with them', async () => {
    without(await write('PATCH', '/api/tasks/w-enable', { enabled: false }, asMandate()));
    whole(await write('PATCH', '/api/tasks/o-enable', { enabled: false }, asOwner()), 'o-enable');
  });

  it('answers a person with access who changes such a plan without its words; the owner with them', async () => {
    without(await write('PATCH', '/api/tasks/w-edit', { scheduleCron: '0 10 * * 1' }, asMandate()));
    whole(await write('PATCH', '/api/tasks/o-edit', { scheduleCron: '0 10 * * 1' }, asOwner()), 'o-edit');
  });

  it('answers a person with access who completes such a plan without its words; the owner with them', async () => {
    without(await write('POST', '/api/tasks/w-done/complete', null, asMandate()));
    whole(await write('POST', '/api/tasks/o-done/complete', null, asOwner()), 'o-done');
  });

  it('keeps the words when the runs of the workflow cannot be read', async () => {
    failRunsOf = 'wf-fails';
    try {
      hidden((await triggers(asMandate())).get('p-fails')!);
      // The owner is not asked: the owner reads every chat.
      shown((await triggers({ authorization: `Bearer ${SECRET}` })).get('p-fails')!);
    } finally {
      failRunsOf = null;
    }
    shown((await triggers(asMandate())).get('p-fails')!);
  });
});

describe('withoutChatWords', () => {
  const row = {
    id: 'p', title: 'Name', title_workflow: 'Name', description: 'words', pipeline_params: '{"a":1}', last_run_result: 'result',
    schedule_cron: '0 9 * * 1', status: 'completed',
  };

  it('leaves the title empty, drops the words and says why', () => {
    expect(withoutChatWords(row)).toEqual({ id: 'p', title: '', schedule_cron: '0 9 * * 1', status: 'completed', chat_unreadable: true });
  });

  it('gives a completed plan\'s hint without the name and keeps its case, and keeps a hint that names no workflow', () => {
    expect(withoutChatWords({ ...row, paused_done_workflow: { name: 'Name' } }).paused_done_workflow).toEqual({ name: null });
    expect(withoutChatWords({ ...row, paused_done_workflow: { name: 'Name', refused: 'not_saved' } }).paused_done_workflow).toEqual({ name: null, refused: 'not_saved' });
    expect(withoutChatWords({ ...row, paused_done_workflow: { name: 'Name', refused: 'foreign' } }).paused_done_workflow).toEqual({ name: null, refused: 'foreign' });
    expect(withoutChatWords({ ...row, paused_done_workflow: null }).paused_done_workflow).toBeNull();
    expect(withoutChatWords(row)).not.toHaveProperty('paused_done_workflow');
  });
});
