import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi, withoutChatWords } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import { Agent } from '../core/agent.js';
import { WORKER_NOTICES } from '../core/worker-notices.js';
import { noticeLanguage } from '../core/notice-language.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';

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
  // The list's one read of every workflow's runs fails, while each workflow's own read still works.
  let failListRead = false;
  const reads = { one: 0, list: 0 };
  const readOne = new Set<string>();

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
    containment.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');
    containment.contain({ kind: 'thread', id: 'c-ida-closed' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');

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
      reads.one += 1;
      readOne.add(id);
      if (id === failRunsOf) throw new Error('run list read failed');
      return read(id);
    };
    const readList = history.getWorkflowsOriginChats.bind(history);
    history.getWorkflowsOriginChats = (ids: readonly string[]) => {
      reads.list += 1;
      if (failListRead || (failRunsOf !== null && ids.includes(failRunsOf))) throw new Error('run list read failed');
      return readList(ids);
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

  it('the hosts of pages any run was refused go to the owner alone; a person with access who may read the plan reads the cause without them', async () => {
    const history = (api as unknown as Inner).engine.getRunHistory()!;
    const cause = JSON.stringify({ kind: 'read_refused', hosts: ['read.example.invalid'] });
    // A workflow plan's run: no `last_run_refused`, so no `read` mark either.
    const end = (status: string, lastRunCause: string | null): void => {
      for (const id of ['p-scheduled', 'p-scheduled-open']) history.updateTriggerRunResult(id, { lastRunAt: '2026-01-05T09:00:00.000Z', lastRunResult: 'r', lastRunStatus: status, lastRunCause } as never);
    };
    end('failed', cause);
    try {
      const reason = { kind: 'read_refused', hosts: ['read.example.invalid'] };
      // CONTROL: the owner reads the hosts on both plans.
      const owner = await triggers(asOwner());
      expect(owner.get('p-scheduled')!['blocked_reason']).toEqual(reason);
      expect(owner.get('p-scheduled-open')!['blocked_reason']).toEqual(reason);
      expect(history.getTrigger('p-scheduled-open')!.last_run_refused).toBeUndefined();
      const mandate = await triggers(asMandate());
      const open = mandate.get('p-scheduled-open')!;
      // They may read this plan, and still do not read the hosts: only that a page needed a yes.
      shown(open);
      expect(open['blocked_reason']).toEqual({ kind: 'read_refused' });
      expect(JSON.stringify(open)).not.toContain('read.example');
      const closed = mandate.get('p-scheduled')!;
      hidden(closed);
      expect(JSON.stringify(closed)).not.toContain('read.example');
      // Not even the cause without hosts, on a plan whose chat they may not read.
      expect(closed).not.toHaveProperty('blocked_reason');
    } finally {
      end('success', null);
    }
  });

  it('after a refused page an agent run\'s push left its text out of, the host goes to the owner alone', async () => {
    const history = (api as unknown as Inner).engine.getRunHistory()!;
    const cause = JSON.stringify({ kind: 'read_refused', hosts: ['read.example.invalid'] });
    const block = 'The trigger did not read the page on read.example.invalid.';
    const end = (status: string, lastRunCause: string | null, read: boolean): void => {
      history.updateTriggerRunResult('p-scheduled-open', {
        lastRunAt: '2026-01-05T09:00:00.000Z', lastRunResult: read ? `${block}\n\nr` : 'r', lastRunStatus: status, lastRunCause,
        ...(read ? { lastRunRefused: { owner: block, named: null, hidden: null, read: true } } : {}),
      } as never);
    };
    end('failed', cause, true);
    try {
      const owner = await triggers(asOwner());
      expect(owner.get('p-scheduled-open')!['blocked_reason']).toEqual({ kind: 'read_refused', hosts: ['read.example.invalid'] });
      const mandate = (await triggers(asMandate())).get('p-scheduled-open')!;
      expect(mandate['blocked_reason']).toEqual({ kind: 'read_refused' });
      expect(JSON.stringify(mandate)).not.toContain('read.example');
    } finally {
      end('success', null, false);
    }
  });

  it('whether lynox would ask stays with the owner; that the page alone ended the run reaches a person with access', async () => {
    const history = (api as unknown as Inner).engine.getRunHistory()!;
    const cause = JSON.stringify({ kind: 'read_refused', hosts: ['read.example.invalid'], more: 3, only: true, asks: true });
    const end = (status: string, lastRunCause: string | null): void => {
      for (const id of ['p-scheduled', 'p-scheduled-open']) history.updateTriggerRunResult(id, { lastRunAt: '2026-01-05T09:00:00.000Z', lastRunResult: 'r', lastRunStatus: status, lastRunCause } as never);
    };
    end('failed', cause);
    try {
      const owner = await triggers(asOwner());
      expect(owner.get('p-scheduled-open')!['blocked_reason']).toEqual({ kind: 'read_refused', hosts: ['read.example.invalid'], more: 3, only: true, asks: true });
      // A person with access reads no refused page's host, nor how many more, nor that lynox would ask.
      const mandate = (await triggers(asMandate())).get('p-scheduled-open')!;
      expect(mandate['blocked_reason']).toEqual({ kind: 'read_refused', only: true });
    } finally {
      end('success', null);
    }
  });

  it('whether a held overwrite alone ended the run, lynox would ask and a spending limit also stopped it stay with the owner, and its tables with who may read the chat', async () => {
    const history = (api as unknown as Inner).engine.getRunHistory()!;
    const cause = JSON.stringify({ kind: 'overwrite_held', tables: ['products'], more: 2, rows: 120, only: true, asks: true, limitStopped: true });
    const end = (status: string, lastRunCause: string | null): void => {
      for (const id of ['p-scheduled', 'p-scheduled-open']) history.updateTriggerRunResult(id, { lastRunAt: '2026-01-05T09:00:00.000Z', lastRunResult: 'r', lastRunStatus: status, lastRunCause } as never);
    };
    end('failed', cause);
    try {
      const owner = await triggers(asOwner());
      expect(owner.get('p-scheduled-open')!['blocked_reason']).toEqual({ kind: 'overwrite_held', tables: ['products'], more: 2, rows: 120, only: true, asks: true, limitStopped: true });
      const mandate = await triggers(asMandate());
      expect(mandate.get('p-scheduled-open')!['blocked_reason']).toEqual({ kind: 'overwrite_held', tables: ['products'], more: 2, rows: 120 });
      // A plan whose chat the person may not read names no table.
      expect(mandate.get('p-scheduled')?.['blocked_reason']).toBeUndefined();
    } finally {
      end('success', null);
    }
  });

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

  it('keeps from a person with access the words of a plan on a saved workflow that was written in another person\'s contained chat; the owner reads them', async () => {
    const row = (await triggers(asMandate())).get('p-saved-wrote')!;
    hidden(row);
    expect(JSON.stringify(row)).not.toContain('Name of wf-saved-wrote');
    shown((await triggers(asOwner())).get('p-saved-wrote')!);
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

  it('records no chat a PATCH body names: an edit over the task routes comes from no chat', async () => {
    const engine = (api as unknown as Inner).engine;
    const history = engine.getRunHistory()!;
    const raw = engine.getEngineDb()!.getDb();
    history.insertTrigger({
      id: 'a-patched', title: 'Agent a-patched', description: 'words of a-patched', source: 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner',
    });
    for (const [cookie, words] of [[mandateCookie, 'every Tuesday'], [ownerCookie, 'every Wednesday']] as const) {
      (api as unknown as Inner).rateCounts.clear();
      const res = await fetch(`${base}/api/tasks/a-patched`, {
        method: 'PATCH',
        headers: { cookie: `lynox_session=${cookie}`, 'content-type': 'application/json' },
        body: JSON.stringify({ description: words, contentChat: 'c-owner-closed' }),
      });
      expect(res.status, await res.text()).toBe(200);
      expect(history.getTrigger('a-patched')?.description, 'positive control: the text changed').toBe(words);
      expect(raw.prepare("SELECT thread_id FROM content_chats WHERE kind = 'trigger' AND row_id = 'a-patched'").all()).toEqual([]);
    }
    expect((await triggers(asMandate())).get('a-patched')).not.toHaveProperty('chat_unreadable');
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

  it('links a workflow plan to its failed last run only where the reader may read that run and it is there', async () => {
    const engine = (api as unknown as Inner).engine;
    const raw = engine.getEngineDb()!.getDb();
    const setRun = (id: string, runId: string | null, status: string | null): void => {
      raw.prepare('UPDATE triggers SET last_run_id = ?, last_run_status = ? WHERE id = ?').run(runId, status, id);
    };
    // An open chat's run; a run from another person's contained chat under a plan the reader reads
    // whole; a readable run under a plan whose words are kept from the reader; a run that is gone; a
    // run that did not fail; and an agent's plan, which never names a workflow run, given one anyway.
    const named: Array<[string, string, string]> = [
      ['p-open', 'r-open', 'failed'], ['p-own', 'r-mixed-closed', 'failed'], ['p-mixed', 'r-open', 'failed'],
      ['p-scheduled-open', 'r-gone', 'failed'], ['p-saved', 'r-saved', 'success'], ['a-open', 'r-open', 'failed'],
    ];
    for (const [id, runId, status] of named) setRun(id, runId, status);
    try {
      const owner = await triggers(asOwner());
      expect(owner.get('p-open')!['last_run_link']).toBe('r-open');
      expect(owner.get('p-own')!['last_run_link']).toBe('r-mixed-closed');
      expect(owner.get('p-mixed')!['last_run_link']).toBe('r-open');
      expect(owner.get('p-scheduled-open')).not.toHaveProperty('last_run_link');
      expect(owner.get('p-saved')).not.toHaveProperty('last_run_link');
      expect(owner.get('a-open')).not.toHaveProperty('last_run_link');

      const mandate = await triggers(asMandate());
      expect(mandate.get('p-open')!['last_run_link']).toBe('r-open');
      shown(mandate.get('p-own')!);
      expect(mandate.get('p-own')).not.toHaveProperty('last_run_link');
      // The run itself is one the reader may open; the plan's words are not, the link goes with them.
      hidden(mandate.get('p-mixed')!);
      expect(mandate.get('p-mixed')).not.toHaveProperty('last_run_link');

      // The stored id itself never leaves the engine; only the link does.
      for (const rows of [owner, mandate]) for (const row of rows.values()) expect(row).not.toHaveProperty('last_run_id');

      // A read of who may read the runs that fails gives a person with access no link at all.
      const history = engine.getRunHistory()!;
      const spy = vi.spyOn(history, 'getPipelineRunWorkflows').mockImplementation(() => { throw new Error('read failed'); });
      try {
        const failing = await triggers(asMandate());
        expect(spy, 'positive control: the read was asked').toHaveBeenCalled();
        for (const row of failing.values()) expect(row).not.toHaveProperty('last_run_link');
      } finally {
        spy.mockRestore();
      }
    } finally {
      for (const [id] of named) setRun(id, null, null);
    }
  });

  it('links an agent\'s plan to the model run its failed last run made only where the reader may read that run, and opens it there', async () => {
    const engine = (api as unknown as Inner).engine;
    const raw = engine.getEngineDb()!.getDb();
    const history = engine.getRunHistory()!;
    const setRun = (id: string, runId: string | null, status: string | null): void => {
      raw.prepare('UPDATE triggers SET last_agent_run_id = ?, last_run_status = ? WHERE id = ?').run(runId, status, id);
    };
    const runIn = (chat: string): string => history.insertRun({ sessionId: chat, taskText: 'task', modelTier: 'balanced', modelId: 'm', triggerOrigin: 'cron' });
    const inOpen = runIn('c-open');
    const inOwnerClosed = runIn('c-owner-closed');
    const noChat = runIn('');
    // An open chat's run under a plan the reader reads whole; another person's contained chat's run
    // under a plan the reader reads whole (their own chat's plan); the same run under a plan whose
    // words are kept from the reader; a run that is gone; a run that names no chat; a run that did
    // not fail.
    const named: Array<[string, string, string]> = [
      ['a-open', inOpen, 'failed'], ['a-own', inOwnerClosed, 'failed'], ['a-closed', inOwnerClosed, 'failed'],
      ['a-gone', 'run-gone', 'failed'], ['p-agent', noChat, 'failed'],
    ];
    for (const [id, runId, status] of named) setRun(id, runId, status);
    try {
      const owner = await triggers(asOwner());
      expect(owner.get('a-open')!['last_run_link']).toBe(inOpen);
      expect(owner.get('a-own')!['last_run_link']).toBe(inOwnerClosed);
      expect(owner.get('a-closed')!['last_run_link']).toBe(inOwnerClosed);
      expect(owner.get('a-gone')).not.toHaveProperty('last_run_link');
      expect(owner.get('p-agent')).not.toHaveProperty('last_run_link');

      const mandate = await triggers(asMandate());
      agentShown(mandate.get('a-open')!);
      expect(mandate.get('a-open')!['last_run_link']).toBe(inOpen);
      // The plan is theirs to read; the run is of a chat they may not read.
      agentShown(mandate.get('a-own')!);
      expect(mandate.get('a-own')).not.toHaveProperty('last_run_link');
      // The plan's words are kept from them: no link either.
      hidden(mandate.get('a-closed')!);
      expect(mandate.get('a-closed')).not.toHaveProperty('last_run_link');

      // The stored id itself never leaves the engine; only the link does.
      for (const rows of [owner, mandate]) for (const row of rows.values()) expect(row).not.toHaveProperty('last_agent_run_id');

      // The link opens where it leads, by the same reader: the run's own route reads it to the owner
      // and to the reader who was given the link, and refuses the run that reader was given none for.
      const runOf = async (id: string, headers: Record<string, string>): Promise<number> => {
        (api as unknown as Inner).rateCounts.clear();
        return (await fetch(`${base}/api/history/runs/${encodeURIComponent(id)}`, { headers })).status;
      };
      expect(await runOf(inOpen, asOwner())).toBe(200);
      expect(await runOf(inOwnerClosed, asOwner())).toBe(200);
      expect(await runOf(inOpen, asMandate())).toBe(200);
      expect(await runOf(inOwnerClosed, asMandate())).toBe(403);

      // A run that did not fail is not linked.
      setRun('a-open', inOpen, 'success');
      expect((await triggers(asOwner())).get('a-open')).not.toHaveProperty('last_run_link');
      setRun('a-open', inOpen, 'failed');

      // A read of the runs that fails gives nobody a link.
      const spy = vi.spyOn(history, 'getSpawnLink').mockImplementation(() => { throw new Error('read failed'); });
      try {
        for (const rows of [await triggers(asOwner()), await triggers(asMandate())]) {
          for (const row of rows.values()) expect(row).not.toHaveProperty('last_run_link');
        }
        expect(spy, 'positive control: the read was asked').toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }

      // The runs are found, but the read of who may read their chats fails: nobody gets a link,
      // not the owner either, rather than every chat counting as readable.
      const inner = api as unknown as { _unreadableChats: (...args: unknown[]) => Set<string> };
      const readers = vi.spyOn(inner, '_unreadableChats').mockImplementation(() => { throw new Error('read failed'); });
      try {
        for (const rows of [await triggers(asOwner()), await triggers(asMandate())]) {
          for (const id of ['a-open', 'a-own', 'a-closed']) expect(rows.get(id)).not.toHaveProperty('last_run_link');
        }
        expect(readers, 'positive control: the chats were asked about').toHaveBeenCalled();
      } finally {
        readers.mockRestore();
      }
      // And once it reads again, the owner's link is back.
      expect((await triggers(asOwner())).get('a-open')!['last_run_link']).toBe(inOpen);
    } finally {
      for (const [id] of named) setRun(id, null, null);
    }
  });

  describe('a plan whose workflow is deleted', () => {
    // Plans on a workflow carry its name as their title. Once the workflow is gone they name no
    // workflow any more, and keep the chats that wrote it and that it ran from as their own.
    const setUp = (): { history: NonNullable<ReturnType<Engine['getRunHistory']>>; recorded: (id: string) => string[] } => {
      const engine = (api as unknown as Inner).engine;
      const history = engine.getRunHistory()!;
      const raw = engine.getEngineDb()!.getDb();
      const recorded = (id: string): string[] => (raw.prepare("SELECT thread_id FROM content_chats WHERE kind = 'trigger' AND row_id = ? ORDER BY thread_id").all(id) as Array<{ thread_id: string }>).map((r) => r.thread_id);
      return { history, recorded };
    };
    const saveOn = (history: NonNullable<ReturnType<Engine['getRunHistory']>>, id: string, template: boolean, chat?: string): void => {
      history.insertPlannedPipeline({
        id, name: `Name of ${id}`, goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
        createdAt: '2026-01-01T00:00:00.000Z', template,
      }, { kind: 'owner' }, undefined, chat);
    };
    const planOn = (history: NonNullable<ReturnType<Engine['getRunHistory']>>, id: string, workflowId: string, chat?: string): void => {
      history.insertTrigger({
        id, title: `Name of ${workflowId}`, description: `words of ${id}`, source: 'cron', effect: 'run_workflow',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: workflowId, createdBy: 'owner',
        ...(chat !== undefined ? { contentChat: chat } : {}),
      });
    };
    const readWhole = (row: Row, workflowId: string): void => {
      expect(row['title']).toBe(`Name of ${workflowId}`);
      expect(row['description']).toBe(`words of ${row.id}`);
      expect(row).not.toHaveProperty('chat_unreadable');
    };

    it('keeps from a person with access the words of a plan whose deleted workflow was written in another person\'s contained chat; the owner reads them', async () => {
      const { history } = setUp();
      saveOn(history, 'wf-del-wrote', false, 'c-owner-closed');
      planOn(history, 'p-del-wrote', 'wf-del-wrote');
      hidden((await triggers(asMandate())).get('p-del-wrote')!);
      expect(history.deletePlannedPipeline('wf-del-wrote')).toBe(true);
      const row = (await triggers(asMandate())).get('p-del-wrote')!;
      // It names no workflow any more, and its title is still the deleted workflow's name.
      expect(row['pipeline_id']).toBeUndefined();
      hidden(row);
      expect(JSON.stringify(row)).not.toContain('Name of wf-del-wrote');
      readWhole((await triggers(asOwner())).get('p-del-wrote')!, 'wf-del-wrote');
    });

    it('keeps from a person with access the words of a plan whose deleted workflow ran from another person\'s contained chat', async () => {
      const { history, recorded } = setUp();
      saveOn(history, 'wf-del-ran', false);
      history.insertPipelineRun({ id: 'r-del-ran', manifestName: 'wf-del-ran', status: 'completed', manifestJson: '{}', workflowId: 'wf-del-ran', originThreadId: 'c-owner-closed' });
      planOn(history, 'p-del-ran', 'wf-del-ran');
      hidden((await triggers(asMandate())).get('p-del-ran')!);
      expect(history.deletePlannedPipeline('wf-del-ran')).toBe(true);
      expect(recorded('p-del-ran')).toEqual(['c-owner-closed']);
      hidden((await triggers(asMandate())).get('p-del-ran')!);
      readWhole((await triggers(asOwner())).get('p-del-ran')!, 'wf-del-ran');
    });

    it('keeps the chats on every plan of the deleted workflow, adds them to a plan\'s own, and records none twice', async () => {
      const { history, recorded } = setUp();
      saveOn(history, 'wf-del-two', false, 'c-owner-closed');
      planOn(history, 'p-del-two-a', 'wf-del-two');
      planOn(history, 'p-del-two-b', 'wf-del-two', 'c-open');
      planOn(history, 'p-del-two-c', 'wf-del-two', 'c-owner-closed');
      expect(history.deletePlannedPipeline('wf-del-two')).toBe(true);
      expect(recorded('p-del-two-a')).toEqual(['c-owner-closed']);
      expect(recorded('p-del-two-b')).toEqual(['c-open', 'c-owner-closed']);
      expect(recorded('p-del-two-c')).toEqual(['c-owner-closed']);
      const rows = await triggers(asMandate());
      for (const id of ['p-del-two-a', 'p-del-two-b', 'p-del-two-c']) hidden(rows.get(id)!);
      const owner = await triggers(asOwner());
      for (const id of ['p-del-two-a', 'p-del-two-b', 'p-del-two-c']) readWhole(owner.get(id)!, 'wf-del-two');
    });

    it('keeps the chats on the plans of a one-shot that ran', async () => {
      const { history, recorded } = setUp();
      saveOn(history, 'wf-del-once', false, 'c-owner-closed');
      planOn(history, 'p-del-once', 'wf-del-once');
      expect(history.markPipelineExecuted('wf-del-once')).toBe(true);
      expect(recorded('p-del-once')).toEqual(['c-owner-closed']);
      hidden((await triggers(asMandate())).get('p-del-once')!);
    });

    it('gives the plans of a deleted saved workflow the chats that wrote it and not those it ran from, and a plan of an open chat\'s workflow stays whole', async () => {
      const { history, recorded } = setUp();
      saveOn(history, 'wf-del-saved', true, 'c-owner-closed');
      planOn(history, 'p-del-saved', 'wf-del-saved');
      saveOn(history, 'wf-del-saved-ran', true, 'c-open');
      history.insertPipelineRun({ id: 'r-del-saved-ran', manifestName: 'wf-del-saved-ran', status: 'completed', manifestJson: '{}', workflowId: 'wf-del-saved-ran', originThreadId: 'c-owner-closed' });
      planOn(history, 'p-del-saved-ran', 'wf-del-saved-ran');
      saveOn(history, 'wf-del-open', false, 'c-open');
      planOn(history, 'p-del-open', 'wf-del-open');
      expect(history.deletePlannedPipeline('wf-del-saved')).toBe(true);
      expect(history.deletePlannedPipeline('wf-del-saved-ran')).toBe(true);
      expect(history.deletePlannedPipeline('wf-del-open')).toBe(true);
      expect(recorded('p-del-saved')).toEqual(['c-owner-closed']);
      expect(recorded('p-del-saved-ran')).toEqual(['c-open']);
      expect(recorded('p-del-open')).toEqual(['c-open']);
      const rows = await triggers(asMandate());
      hidden(rows.get('p-del-saved')!);
      readWhole(rows.get('p-del-saved-ran')!, 'wf-del-saved-ran');
      readWhole(rows.get('p-del-open')!, 'wf-del-open');
    });

    it('gives a plan that only names the deleted workflow none of its chats: it stays whole, a plan that runs it does not', async () => {
      const { history, recorded } = setUp();
      saveOn(history, 'wf-del-agent', false, 'c-owner-closed');
      history.insertPipelineRun({ id: 'r-del-agent', manifestName: 'wf-del-agent', status: 'completed', manifestJson: '{}', workflowId: 'wf-del-agent', originThreadId: 'c-owner-closed' });
      history.insertTrigger({
        id: 'p-del-agent', title: 'Agent p-del-agent', description: 'words of p-del-agent', source: 'cron', effect: 'run_agent',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: 'wf-del-agent', createdBy: 'owner',
      });
      planOn(history, 'p-del-agent-runs', 'wf-del-agent');
      agentShown((await triggers(asMandate())).get('p-del-agent')!);
      expect(history.deletePlannedPipeline('wf-del-agent')).toBe(true);
      expect(recorded('p-del-agent')).toEqual([]);
      expect(recorded('p-del-agent-runs')).toEqual(['c-owner-closed']);
      const rows = await triggers(asMandate());
      agentShown(rows.get('p-del-agent')!);
      hidden(rows.get('p-del-agent-runs')!);
    });

    it('deletes nothing when the runs of the workflow cannot be read: the plan keeps its workflow', async () => {
      const { history, recorded } = setUp();
      saveOn(history, 'wf-del-fails', false);
      planOn(history, 'p-del-fails', 'wf-del-fails');
      failRunsOf = 'wf-del-fails';
      try {
        expect(() => history.deletePlannedPipeline('wf-del-fails')).toThrow('run list read failed');
      } finally {
        failRunsOf = null;
      }
      expect(history.getWorkflowExact('wf-del-fails')).toBeDefined();
      expect(recorded('p-del-fails')).toEqual([]);
      expect((await triggers(asOwner())).get('p-del-fails')!['pipeline_id']).toBe('wf-del-fails');
    });
  });

  it('keeps from a person with access the page a plan watches when its words are kept; the owner reads it', async () => {
    const history = (api as unknown as Inner).engine.getRunHistory()!;
    history.insertTrigger({
      id: 'a-watch', title: 'Agent a-watch', description: 'words of a-watch', source: 'watch', effect: 'run_agent',
      watchConfig: JSON.stringify({ url: 'https://watched.example.invalid/private-page', selector: '#private-price', interval_minutes: 60 }),
      createdBy: 'owner', contentChat: 'c-owner-closed',
    });
    const row = (await triggers(asMandate())).get('a-watch')!;
    expect(row['chat_unreadable']).toBe(true);
    expect(row).not.toHaveProperty('watch_config');
    expect(JSON.stringify(row)).not.toContain('watched.example.invalid');
    expect(JSON.stringify(row)).not.toContain('#private-price');
    const owner = (await triggers(asOwner())).get('a-watch')!;
    expect(String(owner['watch_config'])).toContain('https://watched.example.invalid/private-page');
    expect(String(owner['watch_config'])).toContain('#private-price');
  });

  describe('the task overview a session starts with', () => {
    // Every session's first turn lists the open plans by title (`Engine.getTaskBriefing`): a
    // session built for a person with access names a plan whose words that person may not read by
    // the notice a push uses, as the trigger list and the task tools do. The overview reads the
    // engine's scopes, so these plans are made in the first of them.
    beforeAll(() => {
      const engine = (api as unknown as Inner).engine;
      const history = engine.getRunHistory()!;
      const scope = engine.getActiveScopes()[0];
      const inScope = scope === undefined ? {} : { scopeType: scope.type, scopeId: scope.id };
      for (const [id, chat] of [['b-closed', 'c-owner-closed'], ['b-gone', 'c-gone'], ['b-open', 'c-open'], ['b-own', 'c-ida-closed']] as const) {
        history.insertTrigger({
          id, title: `Briefed ${id}`, description: `words of ${id}`, source: 'cron', effect: 'run_agent',
          scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: chat, ...inScope,
        });
      }
      // A workflow's plan, whose workflow ran from the owner's contained chat.
      history.insertTrigger({
        id: 'b-mixed', title: 'Briefed b-mixed', description: 'words of b-mixed', source: 'cron', effect: 'run_workflow',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', pipelineId: 'wf-mixed', createdBy: 'owner', ...inScope,
      });
    });
    // The session's whole briefing, without the engine's static part: in this setup that part alone
    // is longer than the cut a session applies, which would cut the overview off.
    const briefingOf = (principal: RequestPrincipal): string => {
      const engine = (api as unknown as Inner).engine;
      const base = vi.spyOn(engine, 'getBriefing').mockReturnValue(undefined);
      try {
        return engine.createSession({ principal }).getBriefing() ?? '';
      } finally {
        base.mockRestore();
      }
    };
    const notice = (): string => WORKER_NOTICES[noticeLanguage((api as unknown as Inner).engine.config.language)].unsharedChatPlan;

    it('names a hidden plan by the notice in the session of a person with access, and a readable plan by its title', () => {
      const text = briefingOf({ kind: 'mandate', email: 'ida@example.invalid', mandateId: 'TEST-MANDATE-IDA' });
      for (const title of ['Briefed b-closed', 'Briefed b-gone', 'Briefed b-mixed']) expect(text).not.toContain(title);
      expect(text).toContain(`"${notice()}"`);
      for (const title of ['Briefed b-open', 'Briefed b-own']) expect(text).toContain(`"${title}"`);
    });

    it('names every plan by its title in the owner\'s session', () => {
      const text = briefingOf(OWNER_PRINCIPAL);
      for (const title of ['Briefed b-closed', 'Briefed b-gone', 'Briefed b-mixed', 'Briefed b-open', 'Briefed b-own']) expect(text).toContain(`"${title}"`);
      expect(text).not.toContain(notice());
    });

    // A session is kept and reused across runs (the session store), and the principal is per run:
    // a session opened for the owner may serve a first turn of a person with access. What the agent
    // folds into that turn is read where the model gets it, as the agent sends.
    describe('when the first turn is run by someone other than the person the session was built for', () => {
      const BASE = 'Base briefing of this instance';
      const ALL_TITLES = ['Briefed b-closed', 'Briefed b-gone', 'Briefed b-mixed', 'Briefed b-open', 'Briefed b-own'];
      const IDA_PRINCIPAL: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'TEST-MANDATE-IDA' };
      // The turn's context the agent puts beside the message, taken at the moment it sends.
      // `keepAgent`: the run keeps the agent the session was built with. Here a run rebuilds it for
      // its review of file changes; with that review off it does not.
      // `thenAs`: a second turn follows, run as this person, and its context is the one returned; the
      // first turn's is kept in `firstOfTwo`.
      let firstOfTwo: string | undefined;
      const firstTurnContext = async (threadId: string, createdBy: string, runAs: RequestPrincipal, builtFor?: RequestPrincipal, keepAgent = false, thenAs?: RequestPrincipal): Promise<string> => {
        const engine = (api as unknown as Inner).engine;
        engine.getThreadStore()!.createThread(threadId, { title: 't', created_by: createdBy });
        const base = vi.spyOn(engine, 'getBriefing').mockReturnValue(BASE);
        let session: ReturnType<Engine['createSession']>;
        try {
          // Built as the session store builds a session it resumes: without the principal of a turn,
          // unless one is named.
          session = engine.createSession(builtFor === undefined ? { sessionId: threadId } : { sessionId: threadId, principal: builtFor });
        } finally {
          base.mockRestore();
        }
        let seen: string | undefined;
        const send = vi.spyOn(Agent.prototype, 'send').mockImplementation(async function (this: Agent) {
          const blocks = (this as unknown as { _buildEphemeralContextBlocks(): Array<{ type: string; text?: string }> })._buildEphemeralContextBlocks();
          seen = blocks.map((b) => b.text ?? '').join('\n');
          return 'done';
        });
        const real = engine.getUserConfig();
        const config = keepAgent ? vi.spyOn(engine, 'getUserConfig').mockReturnValue({ ...real, changeset_review: false }) : undefined;
        const built = session.getAgent();
        try {
          await session.run('hello', { principal: runAs });
          if (keepAgent) expect(session.getAgent()).toBe(built);   // witness: no rebuild in this run
          if (thenAs !== undefined) {
            firstOfTwo = seen;
            seen = undefined;
            await session.run('and again', { principal: thenAs });
          }
        } finally {
          send.mockRestore();
          config?.mockRestore();
        }
        if (seen === undefined) throw new Error('fixture: the agent never sent');
        return seen;
      };

      it('gives a person with access no task overview built for the owner, and the rest of the briefing still', async () => {
        const ownerOverview = (api as unknown as Inner).engine.getTaskBriefing(undefined, OWNER_PRINCIPAL) ?? '';
        expect(ownerOverview).toContain('"Briefed b-closed"');   // witness: the session has an overview to drop
        const text = await firstTurnContext('c-session-ida', IDA, IDA_PRINCIPAL);
        expect(text).toContain(BASE);
        for (const title of ALL_TITLES) expect(text).not.toContain(title);
        expect(text).not.toContain(notice());
        expect(text).not.toContain(ownerOverview.split('\n')[0]!);
      });

      it('gives a person with access no task overview built for the owner when the run keeps the session\'s agent', async () => {
        const text = await firstTurnContext('c-session-ida-kept', IDA, IDA_PRINCIPAL, undefined, true);
        expect(text).toContain(BASE);
        for (const title of ALL_TITLES) expect(text).not.toContain(title);
        expect(text).not.toContain(notice());
      });

      it('gives a later turn no briefing at all, whoever runs it, once the first turn had it', async () => {
        for (const [threadId, then] of [['c-session-later-ida', IDA_PRINCIPAL], ['c-session-later-owner', OWNER_PRINCIPAL]] as const) {
          const text = await firstTurnContext(threadId, IDA, OWNER_PRINCIPAL, undefined, true, then);
          // Witness: the first turn had the briefing, the overview included.
          expect(firstOfTwo).toContain(BASE);
          expect(firstOfTwo).toContain('"Briefed b-closed"');
          expect(text).not.toContain(BASE);
          for (const title of ALL_TITLES) expect(text).not.toContain(title);
        }
      });

      it('gives the owner\'s own first turn the overview with every title', async () => {
        const text = await firstTurnContext('c-session-owner', 'owner', OWNER_PRINCIPAL);
        expect(text).toContain(BASE);
        for (const title of ALL_TITLES) expect(text).toContain(`"${title}"`);
      });

      it('gives a person with access the overview built for them in a session built for them', async () => {
        const text = await firstTurnContext('c-session-ida-own', IDA, IDA_PRINCIPAL, IDA_PRINCIPAL);
        expect(text).toContain(BASE);
        expect(text).toContain(`"${notice()}"`);
        for (const title of ['Briefed b-open', 'Briefed b-own']) expect(text).toContain(`"${title}"`);
        for (const title of ['Briefed b-closed', 'Briefed b-gone', 'Briefed b-mixed']) expect(text).not.toContain(title);
      });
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

  it('reads the chats the workflows ran from once for the list, not once for each plan; the owner\'s list reads none', async () => {
    reads.one = 0; reads.list = 0;
    const rows = await triggers(asMandate());
    expect(reads).toEqual({ one: 0, list: 1 });
    hidden(rows.get('p-mixed')!);
    shown(rows.get('p-open')!);
    reads.one = 0; reads.list = 0;
    await triggers(asOwner());
    expect(reads).toEqual({ one: 0, list: 0 });
  });

  it('gives a person with access the same list when the list\'s one read fails and each plan reads its own', async () => {
    const before = await triggers(asMandate());
    failListRead = true;
    try {
      reads.one = 0; readOne.clear();
      const after = await triggers(asMandate());
      // Each workflow of the fixtures above that is not saved is read on its own; a saved one is not.
      for (const wf of ['wf-mixed', 'wf-own', 'wf-open', 'wf-scheduled', 'wf-scheduled-open', 'wf-rewritten', 'wf-rewritten-own', 'wf-fails']) expect(readOne).toContain(wf);
      for (const wf of ['wf-saved', 'wf-saved-wrote']) expect(readOne).not.toContain(wf);
      expect([...after.entries()]).toEqual([...before.entries()]);
      hidden(after.get('p-mixed')!);
      shown(after.get('p-open')!);
    } finally {
      failListRead = false;
    }
  });
});

describe('withoutChatWords', () => {
  const row = {
    id: 'p', title: 'Name', title_workflow: 'Name', description: 'words', pipeline_params: '{"a":1}', last_run_result: 'result',
    watch_config: '{"url":"https://watched.example.invalid/","selector":"#x"}', bulk_host: 'shop.example.invalid', schedule_cron: '0 9 * * 1', status: 'completed',
  };

  it('leaves the title empty, drops the words, the watched page and the bulk run\'s host, and says why', () => {
    expect(withoutChatWords(row)).toEqual({ id: 'p', title: '', schedule_cron: '0 9 * * 1', status: 'completed', chat_unreadable: true });
  });

  it('gives a completed plan\'s hint without the name and keeps its case, and keeps a hint that names no workflow', () => {
    expect(withoutChatWords({ ...row, paused_done_workflow: { name: 'Name' } }).paused_done_workflow).toEqual({ name: null });
    expect(withoutChatWords({ ...row, paused_done_workflow: { name: 'Name', refused: 'not_saved' } }).paused_done_workflow).toEqual({ name: null, refused: 'not_saved' });
    expect(withoutChatWords({ ...row, paused_done_workflow: { name: 'Name', refused: 'foreign' } }).paused_done_workflow).toEqual({ name: null, refused: 'foreign' });
    expect(withoutChatWords({ ...row, paused_done_workflow: null }).paused_done_workflow).toBeNull();
    expect(withoutChatWords(row)).not.toHaveProperty('paused_done_workflow');
  });

  it('drops the reason a watch is held when it names the page\'s host, and keeps a reason that names none', () => {
    expect(withoutChatWords({ ...row, blocked_reason: { kind: 'watch_allow_list' as const, host: 'watched.example.invalid' } })).not.toHaveProperty('blocked_reason');
    expect(withoutChatWords({ ...row, blocked_reason: { kind: 'watch_deny_all' as const } }).blocked_reason).toEqual({ kind: 'watch_deny_all' });
    expect(withoutChatWords({ ...row, blocked_reason: { kind: 'watch_https' as const } }).blocked_reason).toEqual({ kind: 'watch_https' });
    expect(withoutChatWords({ ...row, blocked_reason: { kind: 'read_refused' as const, hosts: ['read.example.invalid'] } })).not.toHaveProperty('blocked_reason');
    // A kind the list does not know leaves too: it may carry a value.
    expect(withoutChatWords({ ...row, blocked_reason: { kind: 'later', host: 'later.example.invalid' } as never })).not.toHaveProperty('blocked_reason');
  });
});
