import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from '../../core/run-history.js';
import { EngineDb } from '../../core/engine-db.js';
import { TaskManager } from '../../core/task-manager.js';
import { taskListTool, taskUpdateTool } from './task.js';
import type { IAgent } from '../../types/index.js';
import { createToolContext } from '../../core/tool-context.js';
import { testAuditLog } from '../../../tests/helpers/audit-log.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { ThreadStore } from '../../core/thread-store.js';
import { Containment } from '../../core/containment.js';
import { WORKER_NOTICES } from '../../core/worker-notices.js';

/**
 * What a mandate's chat reads of the schedules another mandate set up or changed (`task_list`):
 * the schedule, without the values it binds — as the trigger list answers the same mandate.
 */

const IDA: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-IDA' };
const OLE: RequestPrincipal = { kind: 'mandate', email: 'ole@example.invalid', mandateId: 'G-OLE' };

describe('task_list shows a mandate another mandate\'s schedules without their values', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  const agent = (principal: RequestPrincipal): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.auditLog = testAuditLog().log;
    return { name: 't', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal } as IAgent;
  };
  const seed = (id: string, params: string, createdBy: string, createdMandateId?: string): void => {
    history.insertTrigger({
      id, title: `Plan ${id}`, source: 'cron', effect: 'run_workflow', scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z',
      pipelineParams: params, createdBy, ...(createdMandateId !== undefined ? { createdMandateId } : {}),
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-task-list-foreign-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    seed('t-owner', '{"region":"owner-value"}', 'owner');
    seed('t-ida', '{"region":"ida-value"}', 'mandate:ida@example.invalid', 'G-IDA');
    seed('t-ole', '{"region":"ole-value"}', 'mandate:ole@example.invalid', 'G-OLE');
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists every schedule to a mandate, with its own and the owner\'s values, and none of another mandate\'s', async () => {
    const out = await taskListTool.handler({}, agent(IDA));
    for (const title of ['Plan t-owner', 'Plan t-ida', 'Plan t-ole']) expect(out).toContain(title);
    expect(out).toContain('ida-value');
    expect(out).toContain('owner-value');
    expect(out).not.toContain('ole-value');
  });

  it('lists a mandate its own schedule with its values after another mandate changed it', async () => {
    tm.markEditedBy('t-ida', OLE, true);
    const out = await taskListTool.handler({}, agent(IDA));
    expect(out).toContain('ida-value');
    expect(out).not.toContain('ole-value');
  });

  it('reports a mandate\'s change or completion of another mandate\'s schedule without its values', async () => {
    const updated = await taskUpdateTool.handler({ task_id: 't-ole', title: 'Renamed by ida' }, agent(IDA));
    expect(updated).toContain('Task updated');
    expect(updated).toContain('Renamed by ida');
    expect(updated).not.toContain('ole-value');
    const completed = await taskUpdateTool.handler({ task_id: 't-ole', status: 'completed' }, agent(IDA));
    expect(completed).toContain('Task completed');
    expect(completed).not.toContain('ole-value');
    // The positive control: the schedule still holds its values, and the owner's report of a
    // change of the same schedule names them.
    const byOwner = await taskUpdateTool.handler({ task_id: 't-ole', title: 'Renamed by owner' }, agent(OWNER_PRINCIPAL));
    expect(byOwner).toContain('Task updated');
    expect(byOwner).toContain('ole-value');
  });

  it('lists every value to the owner', async () => {
    const out = await taskListTool.handler({}, agent(OWNER_PRINCIPAL));
    for (const value of ['owner-value', 'ida-value', 'ole-value']) expect(out).toContain(value);
  });
});

/**
 * What a chat of a person with access reads of a plan whose words come from a chat that person may
 * not read (`planChatUnreadable`): `task_list` and `task_update` name it as a push does, without its
 * title, its parameters, its last result or the page it watches, as the trigger list answers them.
 */
describe('task_list and task_update keep the words of a plan from a chat the reader may not read', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  let threads: ThreadStore;
  let containment: Containment;

  const agent = (principal: RequestPrincipal): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.threadStore = threads;
    ctx.containment = containment;
    ctx.auditLog = testAuditLog().log;
    return { name: 't', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal } as IAgent;
  };
  const plan = (id: string, chat: string, extra: { pipelineParams?: string; watchConfig?: string } = {}): void => {
    history.insertTrigger({
      id, title: `Words of ${id}`, description: `instruction of ${id}`, source: extra.watchConfig !== undefined ? 'watch' : 'cron', effect: 'run_agent',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: chat, ...extra,
    });
  };
  const NOTICE = WORKER_NOTICES.en.unsharedChatPlan;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-task-list-unread-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    threads = new ThreadStore(history.getDb());
    containment = new Containment(engine.getDb(), null);
    threads.createThread('c-owner-closed', { title: 'a', created_by: 'owner' });
    threads.createThread('c-open', { title: 'b', created_by: 'owner' });
    containment.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' });
    plan('t-closed', 'c-owner-closed', { pipelineParams: '{"region":"closed-value"}' });
    plan('t-watch', 'c-owner-closed', { watchConfig: JSON.stringify({ url: 'https://watched.example.invalid/private-page', selector: '#private-price', interval_minutes: 60 }) });
    plan('t-open', 'c-open');
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists a person with access such a plan by the notice, without its words, and a plan from an open chat whole', async () => {
    const out = await taskListTool.handler({}, agent(IDA));
    expect(out).not.toContain('Words of t-closed');
    expect(out).not.toContain('closed-value');
    expect(out).not.toContain('Words of t-watch');
    expect(out).not.toContain('watched.example.invalid');
    expect(out).not.toContain('#private-price');
    expect(out).toContain(`t-closed ${NOTICE}`);
    expect(out).toContain(`t-watch ${NOTICE}`);
    expect(out).toContain('Words of t-open');
  });

  it('lists every plan whole to the owner', async () => {
    const out = await taskListTool.handler({}, agent(OWNER_PRINCIPAL));
    for (const words of ['Words of t-closed', 'closed-value', 'Words of t-watch', 'Words of t-open']) expect(out).toContain(words);
    expect(out).not.toContain(NOTICE);
  });

  it('reports a person with access\'s change or completion of such a plan without its words; the owner\'s with them', async () => {
    const updated = await taskUpdateTool.handler({ task_id: 't-closed', schedule: '0 10 * * 1' }, agent(IDA));
    expect(updated).toContain('Task updated');
    expect(updated).toContain(NOTICE);
    expect(updated).not.toContain('Words of t-closed');
    expect(updated).not.toContain('closed-value');
    const completed = await taskUpdateTool.handler({ task_id: 't-closed', status: 'completed' }, agent(IDA));
    expect(completed).toContain('Task completed');
    expect(completed).toContain(NOTICE);
    expect(completed).not.toContain('Words of t-closed');
    const open = await taskUpdateTool.handler({ task_id: 't-open', schedule: '0 10 * * 1' }, agent(IDA));
    expect(open).toContain('Words of t-open');
    const byOwner = await taskUpdateTool.handler({ task_id: 't-watch', schedule: '0 10 * * 1' }, agent(OWNER_PRINCIPAL));
    expect(byOwner).toContain('Words of t-watch');
    expect(byOwner).not.toContain(NOTICE);
  });

  it('keeps the words from a person with access when the chat that wrote them is gone', async () => {
    threads.deleteThread('c-open');
    const out = await taskListTool.handler({}, agent(IDA));
    expect(out).not.toContain('Words of t-open');
    expect(out).toContain(`t-open ${NOTICE}`);
  });
});
