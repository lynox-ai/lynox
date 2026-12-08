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
 * The trigger list keeps the words of a plan written in a chat the reader may not read, or whose
 * workflow was written in or ran from one, by the rule GET /api/workflows leaves such runs out
 * by: what stays is that the plan exists, its schedule and its status. Through a real engine and
 * the real dispatcher.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };
type Row = Record<string, unknown> & { id: string };

const IDA = 'mandate:ida@example.invalid';
const saved: Record<string, string | undefined> = {};

describe('the trigger list and a plan written in, or whose workflow was written in or ran from, a chat the reader cannot read (real engine)', () => {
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
    // An open chat that is deleted once a plan was written in it.
    threads.createThread('c-gone', { title: 'd', created_by: 'owner' });
    containment.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' });
    containment.contain({ kind: 'thread', id: 'c-ida-closed' }, { kind: 'api', connectionId: 'shop-x' });

    // `chat`: the chat the workflow is written in, as the tools that save one from a chat pass it.
    const workflow = (id: string, template: boolean, chat?: string): void => {
      history.insertPlannedPipeline({
        id, name: `Name of ${id}`, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
        createdAt: '2026-01-01T00:00:00.000Z', template,
      }, { kind: 'owner' }, undefined, chat);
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
    // Written in the owner's contained chat, and ran only on its schedule: no run names a chat.
    workflow('wf-scheduled', false, 'c-owner-closed'); run('r-scheduled', 'wf-scheduled'); plan('p-scheduled', 'wf-scheduled');
    // Written in an open chat, and ran only on its schedule.
    workflow('wf-scheduled-open', false, 'c-open'); run('r-scheduled-open', 'wf-scheduled-open'); plan('p-scheduled-open', 'wf-scheduled-open');
    // Written in an open chat, then rewritten in the owner's contained chat; never ran.
    workflow('wf-rewritten', false, 'c-open'); workflow('wf-rewritten', false, 'c-owner-closed'); plan('p-rewritten', 'wf-rewritten');
    // Written in an open chat, then rewritten in the mandate's own contained chat.
    workflow('wf-rewritten-own', false, 'c-open'); workflow('wf-rewritten-own', false, 'c-ida-closed'); plan('p-rewritten-own', 'wf-rewritten-own');
    // Saved to the library, though written in the owner's contained chat.
    workflow('wf-saved-wrote', true, 'c-owner-closed'); plan('p-saved-wrote', 'wf-saved-wrote');
    // Its runs cannot be read.
    workflow('wf-fails', false); run('r-fails', 'wf-fails', 'c-open'); plan('p-fails', 'wf-fails');

    // Plans the write routes act on: one each for the person with access and for the owner.
    for (const id of ['w-enable', 'w-edit', 'w-done', 'o-enable', 'o-edit', 'o-done']) plan(id, 'wf-mixed');
    // Not a workflow's plan, though it names one.
    history.insertTrigger({
      id: 'p-agent', title: 'Agent plan', description: 'words of p-agent', source: 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: 'wf-mixed', createdBy: 'owner',
    });

    // Plans that run no workflow, each created in a chat, as `task_create` passes it.
    for (const [id, chat] of [['a-closed', 'c-owner-closed'], ['a-own', 'c-ida-closed'], ['a-open', 'c-open'], ['a-gone', 'c-gone']] as const) {
      history.insertTrigger({
        id, title: `Agent ${id}`, description: `words of ${id}`, source: 'cron', effect: 'run_agent',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: chat,
      });
    }
    threads.deleteThread('c-gone');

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
  const asOwner = (): Record<string, string> => ({ authorization: `Bearer ${SECRET}` });
  const shown = (row: Row): void => {
    expect(row['title']).toBe(`Name of ${String(row['pipeline_id'])}`);
    expect(row['title_workflow']).toBe(`Name of ${String(row['pipeline_id'])}`);
    expect(row['description']).toBe(`words of ${row.id}`);
    expect(row).not.toHaveProperty('chat_unreadable');
  };
  const agentShown = (row: Row): void => {
    expect(row['title']).toBe(`Agent ${row.id}`);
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
      for (const id of ['p-mixed', 'p-saved', 'p-own', 'p-open', 'p-scheduled', 'p-scheduled-open', 'p-rewritten', 'p-rewritten-own', 'p-saved-wrote', 'p-fails']) shown(rows.get(id)!);
      for (const id of ['a-closed', 'a-own', 'a-open', 'a-gone']) agentShown(rows.get(id)!);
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

  it('keeps from a person with access the words of a plan whose workflow was written in another person\'s contained chat and ran only on its schedule', async () => {
    const row = (await triggers(asMandate())).get('p-scheduled')!;
    hidden(row);
    expect(JSON.stringify(row)).not.toContain('Name of wf-scheduled');
  });

  it('gives a person with access a plan whose workflow was written in an open chat and ran only on its schedule whole', async () => {
    shown((await triggers(asMandate())).get('p-scheduled-open')!);
  });

  it('keeps from a person with access the words of a plan whose workflow was written in an open chat and rewritten in another person\'s contained chat', async () => {
    hidden((await triggers(asMandate())).get('p-rewritten')!);
  });

  it('gives a person with access a plan whose workflow was rewritten in their own contained chat whole', async () => {
    shown((await triggers(asMandate())).get('p-rewritten-own')!);
  });

  it('gives a person with access a plan on a saved workflow whole, though it was written in another person\'s contained chat', async () => {
    shown((await triggers(asMandate())).get('p-saved-wrote')!);
  });

  it('keeps from a person with access the title and words of a plan that runs no workflow, created in another person\'s contained chat', async () => {
    const row = (await triggers(asMandate())).get('a-closed')!;
    hidden(row);
    expect(JSON.stringify(row)).not.toContain('Agent a-closed');
    expect(JSON.stringify(row)).not.toContain('words of a-closed');
  });

  it('gives a person with access a plan that runs no workflow whole when it was created in their own contained chat or an open one', async () => {
    const rows = await triggers(asMandate());
    agentShown(rows.get('a-own')!);
    agentShown(rows.get('a-open')!);
  });

  it('keeps from a person with access the words of a plan created in a chat that was deleted; the owner reads them', async () => {
    hidden((await triggers(asMandate())).get('a-gone')!);
    agentShown((await triggers(asOwner())).get('a-gone')!);
  });

  it('removes the chats that wrote a plan with the plan: a new plan under the same id starts without them', async () => {
    const engine = (api as unknown as Inner).engine;
    const history = engine.getRunHistory()!;
    const raw = engine.getEngineDb()!.getDb();
    const recorded = (kind: string, id: string): unknown[] => raw.prepare('SELECT thread_id FROM content_chats WHERE kind = ? AND row_id = ?').all(kind, id);
    const agentPlan = (chat?: string): void => {
      history.insertTrigger({
        id: 'a-reuse', title: 'Agent a-reuse', description: 'words of a-reuse', source: 'cron', effect: 'run_agent',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', ...(chat !== undefined ? { contentChat: chat } : {}),
      });
    };
    agentPlan('c-owner-closed');
    expect(recorded('trigger', 'a-reuse')).toEqual([{ thread_id: 'c-owner-closed' }]);
    hidden((await triggers(asMandate())).get('a-reuse')!);
    expect(history.deleteTrigger('a-reuse')).toBe(true);
    expect(recorded('trigger', 'a-reuse')).toEqual([]);
    agentPlan();
    expect(recorded('trigger', 'a-reuse')).toEqual([]);
    agentShown((await triggers(asMandate())).get('a-reuse')!);
  });

  it('removes the chats that wrote a workflow with the workflow: a new workflow under the same id starts without them', async () => {
    const engine = (api as unknown as Inner).engine;
    const history = engine.getRunHistory()!;
    const raw = engine.getEngineDb()!.getDb();
    const recorded = (): unknown[] => raw.prepare("SELECT thread_id FROM content_chats WHERE kind = 'workflow' AND row_id = 'wf-reuse'").all();
    const save = (chat?: string): void => {
      history.insertPlannedPipeline({
        id: 'wf-reuse', name: 'Name of wf-reuse', goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
        createdAt: '2026-01-01T00:00:00.000Z', template: false,
      }, { kind: 'owner' }, undefined, chat);
    };
    const planOn = (id: string): void => {
      history.insertTrigger({
        id, title: 'Name of wf-reuse', description: `words of ${id}`, source: 'cron', effect: 'run_workflow',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: 'wf-reuse', createdBy: 'owner',
      });
    };
    save('c-owner-closed');
    planOn('p-reuse-1');
    expect(recorded()).toEqual([{ thread_id: 'c-owner-closed' }]);
    hidden((await triggers(asMandate())).get('p-reuse-1')!);
    expect(history.deletePlannedPipeline('wf-reuse')).toBe(true);
    expect(recorded()).toEqual([]);
    save();
    planOn('p-reuse-2');
    expect(recorded()).toEqual([]);
    shown((await triggers(asMandate())).get('p-reuse-2')!);
  });

  describe('a plan created from no chat whose workflow is gone', () => {
    const hist = (): NonNullable<ReturnType<Engine['getRunHistory']>> => (api as unknown as Inner).engine.getRunHistory()!;
    const save = (id: string, template: boolean, chat?: string): void => {
      hist().insertPlannedPipeline({
        id, name: `Name of ${id}`, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
        createdAt: '2026-01-01T00:00:00.000Z', template,
      }, { kind: 'owner' }, undefined, chat);
    };
    const ranFrom = (id: string, workflowId: string, chat: string): void => {
      hist().insertPipelineRun({ id, manifestName: workflowId, status: 'completed', manifestJson: '{}', workflowId, originThreadId: chat });
    };
    const planOn = (id: string, workflowId: string): void => {
      hist().insertTrigger({
        id, title: `Name of ${workflowId}`, description: `words of ${id}`, source: 'cron', effect: 'run_workflow',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: workflowId, createdBy: 'owner',
      });
    };
    const readsWhole = (row: Row, workflowId: string): void => {
      expect(row['title']).toBe(`Name of ${workflowId}`);
      expect(row['description']).toBe(`words of ${row.id}`);
      expect(row).not.toHaveProperty('chat_unreadable');
    };

    it('keeps its words from a person with access when the workflow, written in or run from another person\'s contained chat, is deleted; the owner reads them', async () => {
      save('wf-gone-wrote', false, 'c-owner-closed');
      planOn('p-gone-wrote', 'wf-gone-wrote');
      save('wf-gone-ran', false);
      ranFrom('r-gone-ran', 'wf-gone-ran', 'c-owner-closed');
      planOn('p-gone-ran', 'wf-gone-ran');
      expect(hist().deletePlannedPipeline('wf-gone-wrote')).toBe(true);
      expect(hist().deletePlannedPipeline('wf-gone-ran')).toBe(true);
      const rows = await triggers(asMandate());
      for (const [id, workflowId] of [['p-gone-wrote', 'wf-gone-wrote'], ['p-gone-ran', 'wf-gone-ran']] as const) {
        const row = rows.get(id)!;
        expect(row).not.toHaveProperty('pipeline_id');
        hidden(row);
        expect(JSON.stringify(row)).not.toContain(`Name of ${workflowId}`);
      }
      const owner = await triggers(asOwner());
      readsWhole(owner.get('p-gone-wrote')!, 'wf-gone-wrote');
      readsWhole(owner.get('p-gone-ran')!, 'wf-gone-ran');
    });

    it('keeps its words from a person with access when the deleted workflow\'s definition cannot be read, though it is marked saved', async () => {
      save('wf-gone-unread', false, 'c-owner-closed');
      planOn('p-gone-unread', 'wf-gone-unread');
      (api as unknown as Inner).engine.getEngineDb()!.getDb()
        .prepare("UPDATE workflows SET definition_json = '{', is_template = 1 WHERE id = 'wf-gone-unread'").run();
      // Before the delete the rule reads it as not saved, so its chat counts.
      hidden((await triggers(asMandate())).get('p-gone-unread')!);
      expect(hist().deletePlannedPipeline('wf-gone-unread')).toBe(true);
      hidden((await triggers(asMandate())).get('p-gone-unread')!);
    });

    it('keeps its words from a person with access when a one-shot drops the workflow, written in such a chat or run from one; the owner reads them', async () => {
      save('wf-drop-wrote', false, 'c-owner-closed');
      planOn('p-drop-wrote', 'wf-drop-wrote');
      save('wf-drop-ran', false);
      ranFrom('r-drop-ran', 'wf-drop-ran', 'c-owner-closed');
      planOn('p-drop-ran', 'wf-drop-ran');
      expect(hist().markPipelineExecuted('wf-drop-wrote')).toBe(true);
      expect(hist().markPipelineExecuted('wf-drop-ran')).toBe(true);
      const rows = await triggers(asMandate());
      for (const id of ['p-drop-wrote', 'p-drop-ran']) {
        expect(rows.get(id)).not.toHaveProperty('pipeline_id');
        hidden(rows.get(id)!);
      }
      const owner = await triggers(asOwner());
      readsWhole(owner.get('p-drop-wrote')!, 'wf-drop-wrote');
      readsWhole(owner.get('p-drop-ran')!, 'wf-drop-ran');
    });

    it('stays whole for a person with access when the workflow was written in and ran from an open chat, or was saved', async () => {
      save('wf-gone-open', false, 'c-open');
      ranFrom('r-gone-open', 'wf-gone-open', 'c-open');
      planOn('p-gone-open', 'wf-gone-open');
      save('wf-gone-saved', true, 'c-owner-closed');
      ranFrom('r-gone-saved', 'wf-gone-saved', 'c-owner-closed');
      planOn('p-gone-saved', 'wf-gone-saved');
      expect(hist().deletePlannedPipeline('wf-gone-open')).toBe(true);
      expect(hist().deletePlannedPipeline('wf-gone-saved')).toBe(true);
      const rows = await triggers(asMandate());
      readsWhole(rows.get('p-gone-open')!, 'wf-gone-open');
      readsWhole(rows.get('p-gone-saved')!, 'wf-gone-saved');
    });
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
