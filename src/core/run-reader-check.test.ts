/**
 * A workflow run read by a person with access, through the two ways a chat reads one: the
 * `diagnose_workflow_run` tool and a chat opened on the run (`resolveChatContext`, kind `run`). Such
 * a reader names a run by its whole id, and reads it only where they may read the chat it started
 * from and the chats its workflow ran from, as the workflow run routes refuse them. The owner reads
 * every run, by the start of its id too.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { resolveChatContext, type ChatContextReader } from './chat-context.js';
import { RUN_NOT_SHARED_REFUSAL, runUnreadableFor } from './plan-chat-words.js';
import { createToolContext } from './tool-context.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { diagnoseWorkflowTool } from '../tools/builtin/diagnose-workflow.js';
import type { IAgent, LynoxUserConfig } from '../types/index.js';
import type { Containment } from './containment.js';

const EVA: RequestPrincipal = { kind: 'mandate', email: 'eva@firm.example', mandateId: 'grant-eva' };
const NAME = 'Offer for the client';
// Ids that share no start, so a one-character start names exactly one of them.
const OWNERS_RUN = '7c0d3e5a-1b2f-4a6c-9d8e-0f1a2b3c4d5e';
const SCHEDULED_RUN = '2e9f8a7b-6c5d-4e3f-8a1b-9c0d1e2f3a4b';
const OPEN_RUN = 'b4a3c2d1-e0f9-4a8b-8c7d-6e5f4a3b2c1d';
// Runs from the owner's contained chat that only the chat they started from tells: one of no
// workflow, one of a saved workflow (everyone's, so its workflow does not hide it).
const BARE_RUN = 'd5e6f7a8-b9c0-4d1e-8f2a-3b4c5d6e7f80';
const SAVED_RUN = 'e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b';
// A run a step of the scheduled run started (it names its parent, no workflow and no chat), one
// whose parent is not recorded, and two that name each other as parent.
const NESTED_RUN = 'f0e1d2c3-b4a5-4968-8776-655443322110';
const ORPHAN_RUN = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
const CYCLE_A = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5f';
const CYCLE_B = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6a';

describe('a workflow run read by a person with access', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  const contained = new Set(['chat-owner']);
  const containment = {
    containedThreadIds: (ids: readonly string[]) => new Set(ids.filter((i) => contained.has(i))),
    isContained: (key: { threadId?: string }) => key.threadId !== undefined && contained.has(key.threadId),
    threadStates: (ids: readonly string[]) => ({ contained: new Set(ids.filter((i) => contained.has(i))), unknown: new Set<string>() }),
    containFromThread: vi.fn(() => 1),
  } as unknown as Containment;
  const threads = { getThread: (id: string) => (id === 'chat-owner' || id === 'chat-open' ? { created_by: 'owner' } : undefined), updateThread: vi.fn() };

  beforeEach(() => {
    // Shared by every test: a call one test made must not count in the next.
    vi.mocked(containment.containFromThread).mockClear();
    threads.updateThread.mockClear();
    dir = mkdtempSync(join(tmpdir(), 'run-reader-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    history.insertPlannedPipeline({ id: 'wf-owner', name: NAME, goal: '', steps: [{ id: 'write', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-12-01T00:00:00.000Z' }, null);
    // Run from the owner's contained chat; a later run of the same workflow its schedule started.
    history.insertPipelineRun({ id: OWNERS_RUN, manifestName: NAME, status: 'failed', manifestJson: '{}', error: 'step two threw', workflowId: 'wf-owner', originThreadId: 'chat-owner' });
    history.insertPipelineRun({ id: SCHEDULED_RUN, manifestName: NAME, status: 'failed', manifestJson: '{}', error: 'step two threw', workflowId: 'wf-owner' });
    history.insertPipelineRun({ id: OPEN_RUN, manifestName: 'Weekly report', status: 'failed', manifestJson: '{}', error: 'HTTP 400', originThreadId: 'chat-open' });
    history.insertPlannedPipeline({ id: 'wf-saved', name: 'Saved report', goal: '', steps: [{ id: 'write', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: '2026-12-01T00:00:00.000Z', template: true }, null);
    history.insertPipelineRun({ id: BARE_RUN, manifestName: NAME, status: 'failed', manifestJson: '{}', error: 'step two threw', originThreadId: 'chat-owner' });
    history.insertPipelineRun({ id: SAVED_RUN, manifestName: 'Saved report', status: 'failed', manifestJson: '{}', error: 'step two threw', workflowId: 'wf-saved', originThreadId: 'chat-owner' });
    history.insertPipelineRun({ id: NESTED_RUN, manifestName: 'Inner step', status: 'failed', manifestJson: '{}', error: 'step one threw', parentRunId: SCHEDULED_RUN });
    history.insertPipelineRun({ id: ORPHAN_RUN, manifestName: 'Inner step', status: 'failed', manifestJson: '{}', error: 'step one threw', parentRunId: 'a-run-not-recorded' });
    history.insertPipelineRun({ id: CYCLE_A, manifestName: 'Inner step', status: 'failed', manifestJson: '{}', error: 'step one threw', parentRunId: CYCLE_B });
    history.insertPipelineRun({ id: CYCLE_B, manifestName: 'Inner step', status: 'failed', manifestJson: '{}', error: 'step one threw', parentRunId: CYCLE_A });
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const diagnose = (principal: RequestPrincipal, runId: string): Promise<string> => {
    const toolContext = createToolContext({ api_key: 'k' } as LynoxUserConfig);
    toolContext.runHistory = history;
    toolContext.containment = containment;
    toolContext.threadStore = threads as never;
    const agent = { name: 't', model: 'm', memory: null, tools: [], onStream: null, currentRunId: 'r', currentThreadId: 'chat-eva', toolContext, principal } as unknown as IAgent;
    return diagnoseWorkflowTool.handler({ run_id: runId }, agent);
  };
  const opened = (principal: RequestPrincipal, runId: string): string | null => {
    const reader: ChatContextReader = { threadId: 'chat-eva', containment, threadStore: threads as never, principal };
    return resolveChatContext(history, { kind: 'run', id: runId }, null, reader);
  };

  it('judges a scheduled run of that workflow whose id holds a lone surrogate or a NUL unreadable for a person with access, not for the owner', () => {
    for (const id of [`${SCHEDULED_RUN}-\uD800`, `${SCHEDULED_RUN}-\u0000`]) {
      history.insertPipelineRun({ id, manifestName: NAME, status: 'failed', manifestJson: '{}', error: 'step two threw', workflowId: 'wf-owner' });
      expect(runUnreadableFor(EVA, { history, containment, threads: threads as never }, id), JSON.stringify(id)).toBe(true);
      expect(runUnreadableFor(OWNER_PRINCIPAL, { history, containment, threads: threads as never }, id)).toBe(false);
    }
  });

  // An id read back from the database cannot hold a lone surrogate, so only the NUL id reaches
  // the tool's own lookup with the character intact.
  it('refuses a person with access the diagnosis of a scheduled run of that workflow whose id holds a NUL', async () => {
    const id = `${SCHEDULED_RUN}-\u0000`;
    history.insertPipelineRun({ id, manifestName: NAME, status: 'failed', manifestJson: '{}', error: 'step two threw', workflowId: 'wf-owner' });
    expect(await diagnose(EVA, id)).toBe(`Error: ${RUN_NOT_SHARED_REFUSAL}`);
    expect(await diagnose(OWNER_PRINCIPAL, id)).toContain(`Run ${id}`);
  });

  it('finds no run by the start of its id, one character long, for a person with access', async () => {
    expect(await diagnose(EVA, OPEN_RUN.slice(0, 1))).toBe(`Error: Run "${OPEN_RUN.slice(0, 1)}" not found.`);
    expect(opened(EVA, OPEN_RUN.slice(0, 1))).toBeNull();
    // The owner's start still finds it.
    expect(await diagnose(OWNER_PRINCIPAL, OPEN_RUN.slice(0, 1))).toContain(`Run ${OPEN_RUN}`);
    expect(opened(OWNER_PRINCIPAL, OPEN_RUN.slice(0, 1))).toContain(`id: ${OPEN_RUN}`);
  });

  it('refuses a person with access a run from the owner\'s contained chat, by its whole id, and contains nothing', async () => {
    const diag = await diagnose(EVA, OWNERS_RUN);
    expect(diag).toBe(`Error: ${RUN_NOT_SHARED_REFUSAL}`);
    expect(opened(EVA, OWNERS_RUN)).toBe(`[Loaded workflow run — id: ${OWNERS_RUN}]\n${RUN_NOT_SHARED_REFUSAL}`);
    // Her chat is not contained for a run she may not read: nothing of it was read.
    expect(threads.updateThread).not.toHaveBeenCalled();
    expect(containment.containFromThread).not.toHaveBeenCalled();
  });

  it('refuses a person with access a scheduled run of a workflow that ran from the owner\'s contained chat', async () => {
    expect(await diagnose(EVA, SCHEDULED_RUN)).toBe(`Error: ${RUN_NOT_SHARED_REFUSAL}`);
    expect(opened(EVA, SCHEDULED_RUN)).toBe(`[Loaded workflow run — id: ${SCHEDULED_RUN}]\n${RUN_NOT_SHARED_REFUSAL}`);
  });

  it('refuses a person with access a run from the owner\'s contained chat by that chat alone: of no workflow, or of a saved one', async () => {
    for (const id of [BARE_RUN, SAVED_RUN]) {
      expect(await diagnose(EVA, id), id).toBe(`Error: ${RUN_NOT_SHARED_REFUSAL}`);
      expect(opened(EVA, id), id).toBe(`[Loaded workflow run — id: ${id}]\n${RUN_NOT_SHARED_REFUSAL}`);
    }
  });

  it('finds the owner the run with exactly the id named before a longer one that starts with it', () => {
    // Recorded after the longer one, so a lookup that takes the first match would answer that.
    const SHORT = OPEN_RUN.slice(0, 8);
    history.insertPipelineRun({ id: SHORT, manifestName: 'Short', status: 'failed', manifestJson: '{}', originThreadId: 'chat-open' });
    expect(history.getPipelineRun(SHORT)?.id).toBe(SHORT);
    expect(history.getPipelineRun(SHORT, OWNER_PRINCIPAL)?.id).toBe(SHORT);
    expect(history.getPipelineRun(OPEN_RUN.slice(0, 5), OWNER_PRINCIPAL)?.id).toMatch(/^b4a3c/);
  });

  it('refuses a person with access a run a step of that scheduled run started, contains nothing, and shows it to the owner', async () => {
    expect(await diagnose(EVA, NESTED_RUN)).toBe(`Error: ${RUN_NOT_SHARED_REFUSAL}`);
    expect(opened(EVA, NESTED_RUN)).toBe(`[Loaded workflow run — id: ${NESTED_RUN}]\n${RUN_NOT_SHARED_REFUSAL}`);
    expect(threads.updateThread).not.toHaveBeenCalled();
    expect(containment.containFromThread).not.toHaveBeenCalled();
    expect(await diagnose(OWNER_PRINCIPAL, NESTED_RUN)).toContain(`Run ${NESTED_RUN}`);
    expect(opened(OWNER_PRINCIPAL, NESTED_RUN)).toContain(`id: ${NESTED_RUN}`);
  });

  it('refuses a person with access a run whose parent is not recorded, and two runs that name each other as parent; the owner reads them', async () => {
    for (const id of [ORPHAN_RUN, CYCLE_A, CYCLE_B]) {
      expect(await diagnose(EVA, id), id).toBe(`Error: ${RUN_NOT_SHARED_REFUSAL}`);
      expect(opened(EVA, id), id).toBe(`[Loaded workflow run — id: ${id}]\n${RUN_NOT_SHARED_REFUSAL}`);
      expect(await diagnose(OWNER_PRINCIPAL, id), id).toContain(`Run ${id}`);
    }
  });

  it('counts a run it cannot judge as one a person with access may not read: a read that fails, or no run history', () => {
    const failing = {
      history: {
        getWorkflowExact: () => undefined, getWorkflowOriginChats: () => [],
        getPipelineRunOrigins: () => { throw new Error('database is locked'); },
        getPipelineRunWorkflows: (): Map<string, readonly string[] | null> => new Map(),
      },
      containment, threads,
    };
    expect(runUnreadableFor(EVA, failing, OPEN_RUN)).toBe(true);
    expect(runUnreadableFor(OWNER_PRINCIPAL, failing, OPEN_RUN)).toBe(false);
    expect(runUnreadableFor(EVA, { history: null, containment, threads }, OPEN_RUN)).toBe(true);
  });

  it('shows a person with access a run from an open chat, and the owner the scheduled run (control)', async () => {
    expect(await diagnose(EVA, OPEN_RUN)).toContain('workflow "Weekly report"');
    expect(opened(EVA, OPEN_RUN)).toContain('Workflow: "Weekly report"');
    expect(await diagnose(OWNER_PRINCIPAL, SCHEDULED_RUN)).toContain(`workflow "${NAME}"`);
    expect(opened(OWNER_PRINCIPAL, SCHEDULED_RUN)).toContain(`Workflow: "${NAME}"`);
  });
});
