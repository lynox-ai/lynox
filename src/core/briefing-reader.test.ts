/**
 * The session briefing as a person with access reads it in their own chat. A plan on a workflow
 * that is not saved and ran from a chat that person may not read is named by the notice
 * (`unsharedChatPlan`), as `Engine.getTaskBriefing` names it, by the rule the trigger routes, the
 * task tools and the pushes follow (`planHiddenFromReader`). The owner reads every plan whole; a
 * plan from an open chat reads whole for everyone. `task_list` for the same reader is
 * `task-list-foreign.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { planHiddenFromReader } from './plan-chat-words.js';
import { WORKER_NOTICES } from './worker-notices.js';
import type { Containment } from './containment.js';

const EVA: RequestPrincipal = { kind: 'mandate', email: 'eva@firm.example', mandateId: 'grant-eva' };
const CONFIRMED = '2026-12-01T00:00:00.000Z';
const HIDDEN_TITLE = 'Offer for Jane Roe';
const OPEN_TITLE = 'Weekly report';
const HIDDEN_WORKFLOW = 'Offer workflow for Jane';
const NOTICE = WORKER_NOTICES.en.unsharedChatPlan;

describe('the briefing a person with access reads in their chat', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  let failing: boolean;
  const contained = new Set(['chat-owner']);
  const containment = {
    containedThreadIds: (ids: readonly string[]) => {
      if (failing) throw new Error('database is locked');
      return new Set(ids.filter((i) => contained.has(i)));
    },
    isContained: (key: { threadId?: string }) => key.threadId !== undefined && contained.has(key.threadId),
    threadStates: (ids: readonly string[]) => ({ contained: new Set(ids.filter((i) => contained.has(i))), unknown: new Set<string>() }),
    containFromThread: vi.fn(() => 1),
  } as unknown as Containment;
  const threads = { getThread: (id: string) => (id === 'chat-owner' || id === 'chat-open' ? { created_by: 'owner' } : undefined) };

  const workflow = (id: string, name: string, origin: string): void => {
    history.insertPlannedPipeline({ id, name, goal: '', steps: [{ id: 'write', task: 't' }], reasoning: '', estimatedCost: 0, createdAt: CONFIRMED }, null);
    history.insertPipelineRun({ id: `run-${id}`, manifestName: name, status: 'completed', manifestJson: '{}', workflowId: id, originThreadId: origin });
  };
  const plan = (title: string, pipelineId: string): void => {
    tm.create({ title, assignee: 'lynox', taskType: 'pipeline', pipelineId, scheduleCron: '0 9 * * *', confirmedAt: CONFIRMED } as never);
  };
  // As `Engine.getTaskBriefing` names a plan for a reader who is not the owner.
  const briefing = (principal: RequestPrincipal): string =>
    tm.getBriefingSummary(undefined, (t) => (planHiddenFromReader(principal, { history, containment, threads }, t) ? NOTICE : t.title));

  beforeEach(() => {
    failing = false;
    dir = mkdtempSync(join(tmpdir(), 'task-reader-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
    workflow('wf-hidden', HIDDEN_WORKFLOW, 'chat-owner');
    workflow('wf-open', 'Report workflow', 'chat-open');
    plan(HIDDEN_TITLE, 'wf-hidden');
    plan(OPEN_TITLE, 'wf-open');
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('the briefing names that plan neutrally for a person with access and whole for the owner', () => {
    const eva = briefing(EVA);
    expect(eva).toContain(`"${NOTICE}"`);
    expect(eva).not.toContain(HIDDEN_TITLE);
    expect(eva).toContain(OPEN_TITLE);
    const owner = briefing(OWNER_PRINCIPAL);
    expect(owner).toContain(HIDDEN_TITLE);
    expect(owner).toContain(OPEN_TITLE);
    expect(owner).not.toContain(NOTICE);
  });

  it('names every workflow plan by the notice for a person with access when the chats cannot be read', () => {
    failing = true;
    const eva = briefing(EVA);
    expect(eva).not.toContain(HIDDEN_TITLE);
    expect(eva).not.toContain(OPEN_TITLE);
    expect(eva.split(`"${NOTICE}"`).length - 1).toBe(2);
  });
});
