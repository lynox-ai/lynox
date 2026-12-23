import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi, pausedDoneReaderFor, pausedDoneWorkflowField } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import type { IAgent } from '../types/index.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';
import { WORKFLOW_WORDS_NOT_SHARED_REFUSAL } from '../core/plan-chat-words.js';
import { resolveChatContext } from '../core/chat-context.js';
import { saveWorkflowTool } from '../tools/builtin/process.js';
import { exportWorkflowTool } from '../tools/builtin/export-workflow.js';
import { updateWorkflowTool } from '../tools/builtin/update-workflow.js';
import { _resetPipelineStore, runWorkflowTool } from '../tools/builtin/pipeline.js';
import { taskCreateTool } from '../tools/builtin/task.js';
import { runAsRunOfPlan, runReadChats } from '../core/plan-run-context.js';
import { PAUSED_DONE_CHAT_UNREADABLE_API, pausedDoneModelText, pausedDoneRefusedApi, pausedDoneWorkflow, setPlanPauseForTests } from '../core/plan-pause.js';

/**
 * A saved workflow is judged by the chats that wrote it, as a plan is: a person with access who may
 * not read one of them, or where one is gone, gets it without its words wherever it would be shown,
 * exported, changed or scheduled. The chats its runs started from do not count for a saved one.
 * Saving a workflow as a new saved one carries every chat that hid the source. Through a real engine.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT', 'LYNOX_DURABLE_MEMORY_ENABLED'];
type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };
type LibraryRow = Record<string, unknown> & { id: string };

const IDA = 'mandate:ida@example.invalid';
const IDA_PRINCIPAL: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'TEST-MANDATE-IDA' };
const saved: Record<string, string | undefined> = {};

describe('a saved workflow and a person with access who may not read the chat that wrote it (real engine)', () => {
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let mandateCookie: string;
  let engine: Engine;

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_FEATURE_WORKFLOW_REVIEWED_GRANT'] = 'true';
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    dir = mkdtempSync(join(tmpdir(), 'lynox-saved-wf-reader-'));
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
    if (m === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;

    engine = (api as unknown as Inner).engine;
    const history = engine.getRunHistory()!;
    const threads = engine.getThreadStore()!;
    const containment = engine.getToolContext().containment!;
    // The owner's contained chat, the mandate's own contained chat, an open chat, and one deleted below.
    threads.createThread('c-owner-closed', { title: 'a', created_by: 'owner' });
    threads.createThread('c-ida-closed', { title: 'b', created_by: IDA });
    threads.createThread('c-open', { title: 'c', created_by: 'owner' });
    threads.createThread('c-gone', { title: 'd', created_by: 'owner' });
    threads.createThread('c-ida-gone', { title: 'e', created_by: IDA });
    // Open chats the owner's chats become contained in after a workflow from them was saved.
    for (const id of ['c-later-wrote', 'c-later-ran', 'c-later-from']) threads.createThread(id, { title: id, created_by: 'owner' });
    containment.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');
    containment.contain({ kind: 'thread', id: 'c-ida-closed' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');

    const workflow = (id: string, template: boolean, chat?: string): void => {
      history.insertPlannedPipeline({
        id, name: `Name of ${id}`, goal: `Goal of ${id}`, steps: [{ id: 's1', task: `Task of ${id}` }], reasoning: '', estimatedCost: 0,
        createdAt: '2026-01-01T00:00:00.000Z', template, mode: 'autonomous',
        parameters: [{ name: 'month', description: `Param of ${id}`, type: 'string', default: '2026-01' }],
      } as never, { kind: 'owner' }, undefined, chat);
    };
    const run = (id: string, workflowId: string, originThreadId: string): void => {
      history.insertPipelineRun({ id, manifestName: workflowId, status: 'completed', manifestJson: '{}', workflowId, originThreadId });
    };
    // Saved, written in the owner's contained chat.
    workflow('wf-wrote-closed', true, 'c-owner-closed');
    // Saved, written in an open chat, though it ran from the owner's contained chat.
    workflow('wf-ran-closed', true, 'c-open'); run('r-ran-closed', 'wf-ran-closed', 'c-owner-closed');
    // Saved, written in the mandate's own contained chat.
    workflow('wf-wrote-own', true, 'c-ida-closed');
    // Saved, written in a chat that is gone.
    workflow('wf-wrote-gone', true, 'c-gone');
    threads.deleteThread('c-gone');
    // Saved, written in the mandate's own chat, which the mandate deleted since.
    workflow('wf-own-gone', true, 'c-ida-gone');
    threads.deleteThread('c-ida-gone');
    // Saved from no chat.
    workflow('wf-plain', true);
    // Saved from no chat; changed below within the run of a plan that read another workflow first.
    workflow('wf-target', true);
    workflow('wf-target-outside', true);
    // The plan that run belongs to, written in an open chat.
    history.insertTrigger({
      id: 'p-edits', title: 'Edits', description: 'words of p-edits', source: 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: 'c-open',
    });
    // Saved, written in the owner's contained chat, and scheduled: an edit without "confirm" is refused.
    // Due far in the future: the engine's worker would otherwise run it on a tick, find it unconfirmed
    // and switch the plan off, and a plan switched off no longer counts as a schedule.
    workflow('wf-scheduled-closed', true, 'c-owner-closed');
    history.insertTrigger({
      id: 'p-runs-scheduled', title: 'Runs it', description: 'words of p-runs-scheduled', source: 'cron', effect: 'run_workflow',
      pipelineId: 'wf-scheduled-closed', scheduleCron: '0 9 * * 1', nextRunAt: '2099-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: 'c-open',
    });
    // Saved, written in the owner's contained chat, and interactive: a run with nobody to ask is refused.
    history.insertPlannedPipeline({
      id: 'wf-interactive-closed', name: 'Name of wf-interactive-closed', goal: 'Goal of wf-interactive-closed',
      steps: [{ id: 's1', task: 'Task of wf-interactive-closed' }], reasoning: '', estimatedCost: 0,
      createdAt: '2026-01-01T00:00:00.000Z', template: true, mode: 'interactive',
    } as never, { kind: 'owner' }, undefined, 'c-owner-closed');

    // Sources to save as new saved workflows. A save is refused where a chat the source ran from is
    // contained (`promoteRefusal`), so these chats are open at the save and contained after it.
    workflow('src-wrote-closed', false, 'c-owner-closed');
    workflow('src-wrote-later', false, 'c-later-wrote');
    workflow('src-ran-later', false, 'c-open'); run('r-src-ran-later', 'src-ran-later', 'c-later-ran');
    workflow('src-open', false, 'c-open'); run('r-src-open', 'src-open', 'c-open');
    workflow('src-saved-from-later', false, 'c-open');
  }, 120_000);

  afterAll(async () => {
    _resetPipelineStore();
    await api?.shutdown();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    reloadConfig();
  });

  const asMandate = (): Record<string, string> => ({ cookie: `lynox_session=${mandateCookie}` });
  const asOwner = (): Record<string, string> => ({ authorization: `Bearer ${SECRET}` });
  const library = async (headers: Record<string, string>): Promise<Map<string, LibraryRow>> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}/api/workflows/library`, { headers });
    expect(res.status).toBe(200);
    const body = await res.json() as { workflows: LibraryRow[] };
    return new Map(body.workflows.map((w) => [w.id, w]));
  };
  const post = async (path: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const whole = (row: LibraryRow): void => {
    expect(row['name']).toBe(`Name of ${row.id}`);
    expect(row['description']).toBe(`Goal of ${row.id}`);
    expect(JSON.stringify(row['steps'])).toContain(`Task of ${row.id}`);
    expect(row).not.toHaveProperty('chat_unreadable');
  };
  const wordless = (row: LibraryRow): void => {
    expect(row['chat_unreadable']).toBe(true);
    // Nothing the chat wrote: not its name, goal, steps or parameters.
    expect(JSON.stringify(row)).not.toContain(`of ${row.id}`);
    expect(row['steps']).toEqual([]);
    expect(row['parameters']).toEqual([]);
    expect(row).not.toHaveProperty('capabilityContract');
    // What stays: that it exists, and how many steps it has.
    expect(row['step_count']).toBe(1);
  };
  const agentOf = (principal: RequestPrincipal, thread: string): IAgent =>
    ({ principal, currentThreadId: thread, toolContext: engine.getToolContext() }) as unknown as IAgent;

  describe('the library', () => {
    it('lists a saved workflow written in another person\'s contained chat, or in a chat that is gone, without its words', async () => {
      const rows = await library(asMandate());
      wordless(rows.get('wf-wrote-closed')!);
      wordless(rows.get('wf-wrote-gone')!);
    });

    it('lists whole a saved workflow that only ran from such a chat, one written in their own contained chat, and one from no chat', async () => {
      const rows = await library(asMandate());
      whole(rows.get('wf-ran-closed')!);
      whole(rows.get('wf-wrote-own')!);
      whole(rows.get('wf-plain')!);
    });

    it('lists without its words a saved workflow written in their own chat that they deleted since: a chat that is gone hides from everyone but the owner', async () => {
      wordless((await library(asMandate())).get('wf-own-gone')!);
    });

    it('control: the owner reads every saved workflow whole', async () => {
      const rows = await library(asOwner());
      for (const id of ['wf-wrote-closed', 'wf-wrote-gone', 'wf-own-gone', 'wf-ran-closed', 'wf-wrote-own', 'wf-plain']) whole(rows.get(id)!);
    });
  });

  describe('scheduling it, and the preview of a schedule\'s grant', () => {
    it('refuses a person with access, with its own code, before anything of it is bound', async () => {
      const task = await post('/api/tasks', asMandate(), { pipelineId: 'wf-wrote-closed', scheduleCron: '0 9 1 * *' });
      expect(task.status).toBe(403);
      expect(task.body).toEqual({ error: WORKFLOW_WORDS_NOT_SHARED_REFUSAL, code: 'chat_unreadable_workflow' });
      const preview = await post('/api/workflows/wf-wrote-closed/grant-preview', asMandate(), { scheduleCron: '0 9 1 * *' });
      expect(preview.status).toBe(403);
      expect(preview.body).toEqual({ error: WORKFLOW_WORDS_NOT_SHARED_REFUSAL, code: 'chat_unreadable_workflow' });
      expect(engine.getRunHistory()!.getTriggersByPipelineId('wf-wrote-closed')).toEqual([]);
    });

    it('refuses a person with access a plan on it from chat too (task_create), before the plan is created', async () => {
      const out = await taskCreateTool.handler({ title: 'Monthly', workflow_id: 'wf-wrote-closed', schedule: '0 9 1 * *' } as never, agentOf(IDA_PRINCIPAL, 'c-open'));
      expect(out).toBe(`Error: ${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`);
      expect(engine.getRunHistory()!.getTriggersByPipelineId('wf-wrote-closed')).toEqual([]);
    });

    it('control: task_create does not refuse it so for a workflow that only ran from such a chat', async () => {
      const out = await taskCreateTool.handler({ title: 'Monthly', workflow_id: 'wf-ran-closed', schedule: '0 9 1 * *' } as never, agentOf(IDA_PRINCIPAL, 'c-open'));
      expect(out).not.toContain(WORKFLOW_WORDS_NOT_SHARED_REFUSAL);
    });

    it('a completed paused plan on it does not send them to a new plan, and names no workflow', () => {
      const restore = setPlanPauseForTests(true);
      try {
        const reader = pausedDoneReaderFor(engine.getRunHistory(), engine.getMandateEnds(), IDA_PRINCIPAL,
          (id) => (api as unknown as { _runWorkflowUnreadable(p: RequestPrincipal, id: string): boolean })._runWorkflowUnreadable(IDA_PRINCIPAL, id));
        const plan = { effect: 'run_workflow', pipeline_id: 'wf-wrote-closed' } as const;
        const c = pausedDoneWorkflow(plan, reader);
        expect(c).toEqual({ kind: 'chat_unreadable', workflowId: 'wf-wrote-closed', name: null });
        expect(pausedDoneRefusedApi(c)).toBe(PAUSED_DONE_CHAT_UNREADABLE_API);
        expect(pausedDoneModelText(c)).not.toContain('offer to set up a new plan');
        expect(pausedDoneModelText(c)).toContain('only the owner may schedule a new plan');
        // The list's case: its own, with no name.
        const row = { ...plan, id: 'p-paused', status: 'completed', paused_at: 1 } as never;
        expect(pausedDoneWorkflowField(row, reader)).toEqual({ paused_done_workflow: { name: null, refused: 'chat_unreadable' } });
        // Control: a workflow that only ran from such a chat keeps its own case.
        expect(pausedDoneWorkflow({ effect: 'run_workflow', pipeline_id: 'wf-ran-closed' }, reader).kind).not.toBe('chat_unreadable');
      } finally {
        restore();
      }
    });

    it('control: does not refuse it so for a workflow that only ran from such a chat, nor for the owner', async () => {
      for (const [headers, id] of [[asMandate(), 'wf-ran-closed'], [asOwner(), 'wf-wrote-closed']] as const) {
        const preview = await post(`/api/workflows/${id}/grant-preview`, headers, { scheduleCron: '0 9 1 * *' });
        expect(preview.body['code']).not.toBe('chat_unreadable_workflow');
        expect(preview.status).not.toBe(403);
      }
    });
  });

  describe('the tools that show, export or change it', () => {
    it('refuses a person with access the export, the edit and the chat that loads it, and quotes nothing of it', async () => {
      const agent = agentOf(IDA_PRINCIPAL, 'c-open');
      const exported = await exportWorkflowTool.handler({ workflow_id: 'wf-wrote-closed' }, agent);
      expect(exported).toBe(`Error: ${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`);
      const edited = await updateWorkflowTool.handler({ workflow_id: 'wf-wrote-closed', goal: 'new goal' }, agent);
      expect(edited).toBe(`Error: ${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`);
      expect(engine.getRunHistory()!.getWorkflowExact('wf-wrote-closed')?.goal).toBe('Goal of wf-wrote-closed');
      const tc = engine.getToolContext();
      const loaded = resolveChatContext(engine.getRunHistory(), { kind: 'workflow', id: 'wf-wrote-closed' }, null, { threadId: 'c-open', containment: tc.containment, threadStore: tc.threadStore ?? null, principal: IDA_PRINCIPAL });
      expect(loaded).toBe(`[Loaded saved workflow — id: wf-wrote-closed]\n${WORKFLOW_WORDS_NOT_SHARED_REFUSAL}`);
    });

    it('control: gives them a workflow that only ran from such a chat, and gives the owner every one', async () => {
      const tc = engine.getToolContext();
      for (const [principal, id] of [[IDA_PRINCIPAL, 'wf-ran-closed'], [OWNER_PRINCIPAL, 'wf-wrote-closed']] as const) {
        const exported = await exportWorkflowTool.handler({ workflow_id: id }, agentOf(principal, 'c-open'));
        expect(exported).toContain(`Task of ${id}`);
        const loaded = resolveChatContext(engine.getRunHistory(), { kind: 'workflow', id }, null, { threadId: 'c-open', containment: tc.containment, threadStore: tc.threadStore ?? null, principal });
        expect(loaded).toContain(`Task of ${id}`);
      }
    });
  });

  describe('within the run of a plan', () => {
    it('notes the chats that wrote a saved workflow whose words the run is given, so what it writes after carries them', async () => {
      const read = await runAsRunOfPlan('p-reads', async () => {
        const out = await exportWorkflowTool.handler({ workflow_id: 'wf-ran-closed' }, agentOf(OWNER_PRINCIPAL, 'c-open'));
        expect(out).toContain('Task of wf-ran-closed');
        return runReadChats();
      });
      // Its writing chat; not the chat it ran from, which does not decide for a saved workflow.
      expect(read).toEqual(['c-open']);
      // The owner's plan run exports a workflow from the owner's contained chat, then changes another:
      // the change records that chat as one that wrote it, so a person with access no longer reads it.
      const history = engine.getRunHistory()!;
      expect((await library(asMandate())).get('wf-target')).not.toHaveProperty('chat_unreadable');
      const edited = await runAsRunOfPlan('p-edits', async () => {
        expect(await exportWorkflowTool.handler({ workflow_id: 'wf-wrote-closed' }, agentOf(OWNER_PRINCIPAL, 'c-open'))).toContain('Task of wf-wrote-closed');
        const out = await updateWorkflowTool.handler({ workflow_id: 'wf-target', goal: 'Goal of wf-target, changed' }, agentOf(OWNER_PRINCIPAL, 'c-open'));
        expect(out).not.toMatch(/^Error/);
        return runReadChats();
      });
      expect(edited).toEqual(['c-owner-closed']);
      expect(history.getContentChats('workflow', 'wf-target')).toContain('c-owner-closed');
      expect((await library(asMandate())).get('wf-target')!['chat_unreadable']).toBe(true);
    });

    it('notes the chats that wrote the workflow a person with access changes in a run, and the change goes through', async () => {
      const edited = await runAsRunOfPlan('p-edits', async () => {
        const out = await updateWorkflowTool.handler({ workflow_id: 'wf-wrote-own', goal: 'Goal of wf-wrote-own, changed' }, agentOf(IDA_PRINCIPAL, 'c-open'));
        expect(out).not.toMatch(/^Error/);
        return runReadChats();
      });
      expect(edited).toEqual(['c-ida-closed']);
      expect(engine.getRunHistory()!.getWorkflowExact('wf-wrote-own')?.goal).toBe('Goal of wf-wrote-own, changed');
    });

    it('notes nothing for an export refused because the workflow is not saved; the export of a saved one notes its chats', async () => {
      const refused = await runAsRunOfPlan('p-reads', async () => {
        expect(await exportWorkflowTool.handler({ workflow_id: 'src-wrote-closed' }, agentOf(OWNER_PRINCIPAL, 'c-open'))).toMatch(/^Error: "src-wrote-closed" is a one-shot run/);
        return runReadChats();
      });
      expect(refused).toEqual([]);
      const given = await runAsRunOfPlan('p-reads', async () => {
        expect(await exportWorkflowTool.handler({ workflow_id: 'wf-wrote-closed' }, agentOf(OWNER_PRINCIPAL, 'c-open'))).toContain('Task of wf-wrote-closed');
        return runReadChats();
      });
      expect(given).toEqual(['c-owner-closed']);
    });

    it('notes nothing for an edit of a scheduled workflow refused for want of "confirm"; the confirmed edit notes its chats', async () => {
      const refused = await runAsRunOfPlan('p-edits', async () => {
        expect(await updateWorkflowTool.handler({ workflow_id: 'wf-scheduled-closed', goal: 'Goal of wf-scheduled-closed, changed' }, agentOf(OWNER_PRINCIPAL, 'c-open'))).toMatch(/^⚠️ This workflow is scheduled/);
        return runReadChats();
      });
      expect(refused).toEqual([]);
      const edited = await runAsRunOfPlan('p-edits', async () => {
        expect(await updateWorkflowTool.handler({ workflow_id: 'wf-scheduled-closed', goal: 'Goal of wf-scheduled-closed, changed', confirm: true }, agentOf(OWNER_PRINCIPAL, 'c-open'))).not.toMatch(/^(Error|⚠️)/);
        return runReadChats();
      });
      expect(edited).toEqual(['c-owner-closed']);
    });

    it('notes nothing for a run of an interactive workflow refused for want of anyone to ask', async () => {
      const agent = { ...agentOf(OWNER_PRINCIPAL, 'c-open'), hasRunCostCeiling: () => false, getAvailableTools: () => [exportWorkflowTool] } as unknown as IAgent;
      const refused = await runAsRunOfPlan('p-reads', async () => {
        expect(await runWorkflowTool.handler({ workflow_id: 'wf-interactive-closed' }, agent)).toMatch(/^Error: Workflow "wf-interactive-closed" is interactive/);
        return runReadChats();
      });
      expect(refused).toEqual([]);
    });

    it('control: outside the run of a plan nothing is noted, so a change after an export records only its own chat', async () => {
      expect(await exportWorkflowTool.handler({ workflow_id: 'wf-wrote-closed' }, agentOf(OWNER_PRINCIPAL, 'c-open'))).toContain('Task of wf-wrote-closed');
      const out = await updateWorkflowTool.handler({ workflow_id: 'wf-target-outside', goal: 'Goal of wf-target-outside, changed' }, agentOf(OWNER_PRINCIPAL, 'c-open'));
      expect(out).not.toMatch(/^Error/);
      expect(engine.getRunHistory()!.getContentChats('workflow', 'wf-target-outside')).toEqual(['c-open']);
      expect((await library(asMandate())).get('wf-target-outside')).not.toHaveProperty('chat_unreadable');
    });
  });

  describe('saving a workflow as a new saved one', () => {
    // The owner saves each; afterwards a person with access sees the copy hidden wherever they saw the source hidden.
    const saveAs = async (source: string, thread: string): Promise<string> => {
      const out = await saveWorkflowTool.handler({ name: `Copy of ${source}`, workflow_id: source }, agentOf(OWNER_PRINCIPAL, thread));
      const id = (JSON.parse(out) as { workflow_id?: string }).workflow_id;
      if (id === undefined) throw new Error(`not saved: ${out}`);
      return id;
    };

    const contain = (id: string): void => { engine.getToolContext().containment!.contain({ kind: 'thread', id }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com'); };

    it('carries the chats that wrote the source', async () => {
      const copy = await saveAs('src-wrote-closed', 'c-open');
      expect((await library(asMandate())).get(copy)!['chat_unreadable']).toBe(true);
      const later = await saveAs('src-wrote-later', 'c-open');
      expect((await library(asMandate())).get(later)).not.toHaveProperty('chat_unreadable');
      contain('c-later-wrote');
      expect((await library(asMandate())).get(later)!['chat_unreadable']).toBe(true);
    });

    it('carries the chats the source ran from (a source is never saved: save_workflow copies only one that is not)', async () => {
      const copy = await saveAs('src-ran-later', 'c-open');
      expect((await library(asMandate())).get(copy)).not.toHaveProperty('chat_unreadable');
      contain('c-later-ran');
      expect((await library(asMandate())).get(copy)!['chat_unreadable']).toBe(true);
    });

    it('carries the chat it is saved from', async () => {
      const copy = await saveAs('src-saved-from-later', 'c-later-from');
      expect((await library(asMandate())).get(copy)).not.toHaveProperty('chat_unreadable');
      contain('c-later-from');
      expect((await library(asMandate())).get(copy)!['chat_unreadable']).toBe(true);
    });

    it('control: a copy of a source written in and run from open chats, saved from one, reads whole', async () => {
      const rows = new Map<string, string>();
      rows.set('open', await saveAs('src-open', 'c-open'));
      const list = await library(asMandate());
      for (const id of rows.values()) expect(list.get(id)).not.toHaveProperty('chat_unreadable');
      // The owner reads every copy whole.
      const owner = await library(asOwner());
      for (const id of rows.values()) expect(owner.get(id)).not.toHaveProperty('chat_unreadable');
    });
  });
});
