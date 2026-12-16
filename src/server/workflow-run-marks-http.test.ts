import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { withOwnerStamp } from '../core/workflow-stamp.js';
import { OWNER_PRINCIPAL } from '../core/request-principal.js';
import { currentRunOfPlan } from '../core/plan-run-context.js';
import { containedPlanRows } from '../core/contained-gap-sinks.js';
import type { Engine } from '../core/engine.js';
import type { IAgent } from '../types/index.js';
import type { PlannedPipeline } from '../types/pipeline.js';

/**
 * The library's Run (POST /api/workflows/:id/run) of a saved workflow, through a real engine, the
 * real route and the real guarded runner: what a step of that run creates carries the chats of the
 * workflow and, where a chat made it, the mark a store connection's erasure deletes by. Only the
 * runner's run of the steps is replaced, by one step that creates a plan with `task_create` as a
 * step agent with no chat of its own, so no model runs.
 */

const step = vi.hoisted(() => ({ title: undefined as string | undefined, runOfPlan: [] as Array<string | undefined>, engine: undefined as unknown }));
vi.mock('../tools/builtin/pipeline.js', async (importActual) => {
  const actual = await importActual<typeof import('../tools/builtin/pipeline.js')>();
  const { taskCreateTool } = await import('../tools/builtin/task.js');
  return {
    ...actual,
    runSavedWorkflow: async () => {
      step.runOfPlan.push(currentRunOfPlan());
      const title = step.title;
      if (title !== undefined) {
        const engine = step.engine as Engine;
        const agent = { name: 'step', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: engine.getToolContext(), principal: OWNER_PRINCIPAL } as unknown as IAgent;
        const out = await taskCreateTool.handler({ title, description: `instruction of ${title}`, schedule: '0 9 * * 2' }, agent);
        if (!out.includes('Scheduled task created')) throw new Error(`the step created no plan: ${out}`);
      }
      return { ok: true, runId: `run-${randomBytes(4).toString('hex')}`, status: 'completed', costUsd: 0 };
    },
  };
});

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MANAGED_INSTANCE_ID'];

describe('POST /api/workflows/:id/run carries the workflow\'s chats and maker into what its steps create (real engine)', () => {
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let base: string;
  let engine: Engine;
  let dir: string | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-wf-run-marks-http-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    for (const k of ['LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MANAGED_INSTANCE_ID']) delete process.env[k];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    engine = (api as unknown as { engine: Engine }).engine;
    step.engine = engine;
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

  beforeEach(() => { step.title = undefined; step.runOfPlan.length = 0; });

  const history = (): NonNullable<ReturnType<Engine['getRunHistory']>> => {
    const h = engine.getRunHistory();
    if (h === null) throw new Error('fixture: no history');
    return h;
  };
  /** A saved workflow the owner stamped, written by `chat` and made by a chat when `madeFromChat`. */
  const workflow = (id: string, chat: string | undefined, madeFromChat: boolean): void => {
    const plain = { id, name: `Workflow ${id}`, goal: 'g', steps: [{ id: 's1', task: 'Summarise the week' }], reasoning: '', estimatedCost: 0, createdAt: '2026-01-01T00:00:00.000Z', template: true, mode: 'autonomous' } as PlannedPipeline;
    const stamped = withOwnerStamp(engine.getEngineDb()!, plain, new Date().toISOString());
    history().insertPlannedPipeline(stamped, OWNER_PRINCIPAL, undefined, chat, 'none', madeFromChat);
  };
  const run = async (id: string): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = await fetch(`${base}/api/workflows/${id}/run`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };
  const created = (title: string): string => {
    const id = history().getTriggers().find((t) => t.title === title)?.id;
    if (id === undefined) throw new Error(`no plan titled ${title}`);
    return id;
  };

  it('a step of a workflow a chat made creates a plan that records the workflow\'s chats and the mark, outside any plan\'s run, and the erasure of that chat deletes it', async () => {
    workflow('wf-http-chat', 'c-wf-http', true);
    step.title = 'Created by the library run';
    const res = await run('wf-http-chat');
    expect([res.status, res.json['ran']]).toEqual([200, true]);
    expect(step.runOfPlan).toEqual([undefined]);
    const id = created('Created by the library run');
    expect(history().getContentChats('trigger', id)).toEqual(['c-wf-http']);
    expect(history().triggerMadeFromChat(id)).toBe(true);
    expect(containedPlanRows(engine.getEngineDb()!.getDb(), ['c-wf-http']).only).toContainEqual({ kind: 'trigger', id });
  });

  it('CONTROL: a step of the owner\'s workflow creates a plan with no chat and no mark', async () => {
    workflow('wf-http-owner', undefined, false);
    step.title = 'Created by a run of the owner workflow';
    const res = await run('wf-http-owner');
    expect([res.status, res.json['ran']]).toEqual([200, true]);
    const id = created('Created by a run of the owner workflow');
    expect(history().getContentChats('trigger', id)).toEqual([]);
    expect(history().triggerMadeFromChat(id)).toBe(false);
  });

  it('refuses the run, before any step, when who made the workflow cannot be read', async () => {
    workflow('wf-http-unread', 'c-wf-unread', true);
    const spy = vi.spyOn(history(), 'workflowMadeFromChat').mockImplementation(() => { throw new Error('disk I/O error'); });
    try {
      const res = await run('wf-http-unread');
      expect(res.status).toBe(400);
      expect(String(res.json['error'])).toContain('chats it comes from cannot be read');
      expect(step.runOfPlan).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
