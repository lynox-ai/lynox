/**
 * A question chat (the chat a scheduled workflow asks its owner in) is out of reach of every
 * other chat's delete. Its workflow run is written by the runner and the chat by the question
 * channel, as the worker wires them, so the state the erasure walks is the one production makes:
 * such a run has no chat origin and no parent run, and `runManifest` refuses one that would.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { principalFromTag, OWNER_PRINCIPAL } from './request-principal.js';
import { DELETED_CHAT_RUNS, FALLBACK_MARKER, reachedRunHistory } from './connection-erasure.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { WorkflowQuestions } from './workflow-questions.js';
import { eraseThreads, registerThreadContentSinks, threadErasureIds } from './thread-erasure.js';
import { runManifest } from '../orchestrator/runner.js';
import type { Manifest } from '../types/orchestration.js';

const MARK = 'said-in-the-chat-5c1e';
const RUN_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

const MANIFEST: Manifest = {
  manifest_version: '1.0',
  name: 'weekly-offer',
  triggered_by: 'test',
  context: {},
  agents: [{ id: 'step-1', agent: 'agent-a', runtime: 'mock' }],
  gate_points: [],
  on_failure: 'stop',
};

let dir: string;
let history: RunHistory;
let threads: ThreadStore;
let prompts: PromptStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'question-chat-erasure-'));
  history = new RunHistory(join(dir, 'history.db'));
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
});

afterEach(() => {
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

function channel(): WorkflowQuestions {
  const never = new AbortController().signal;
  return new WorkflowQuestions({
    runId: RUN_ID,
    scheduleId: 'trg-weekly',
    title: 'Weekly offer',
    opener: 'My scheduled workflow has a question.',
    titleLine: 'From your scheduled workflow "Weekly offer":',
    principal: principalFromTag('owner'),
    handRun: false,
    promptStore: () => prompts,
    threadStore: () => threads,
    maskOffBox: (text) => text,
    notify: async () => [],
    recordDelivery: () => () => undefined,
    ownerStop: never,
    teardown: never,
    tearingDown: () => false,
    abortScope: { members: new Set() },
    onPending: () => undefined,
  });
}

const taskText = (id: string): string | undefined =>
  (history.getDb().prepare('SELECT task_text AS t FROM runs WHERE id = ?').get(id) as { t: string } | undefined)?.t;
const pipelineRow = (id: string): { origin_thread_id: string | null; parent_run_id: string | null } =>
  history.getDb().prepare('SELECT origin_thread_id, parent_run_id FROM pipeline_runs WHERE id = ?').get(id) as never;
function inDeletedChatRuns(id: string): boolean {
  try {
    return history.getDb().prepare(`SELECT 1 FROM ${DELETED_CHAT_RUNS} WHERE id = ?`).get(id) !== undefined;
  } catch { return false; }
}

describe('a question chat and another chat\'s delete', () => {
  it('a scheduled run asks in its own chat, the owner answers there, and deleting another chat that ran the same manifest leaves all of it', async () => {
    const q = channel();
    // The scheduled run: the runner writes its row, with the question channel handed in.
    const scheduled = await runManifest(MANIFEST, { api_key: 'test-key' }, {
      source: { kind: 'adhoc' as const }, parentTools: [], runHistory: history, runId: RUN_ID,
      questionWait: q, mockResponses: new Map([['agent-a', 'done']]),
    });
    expect(scheduled.status).toBe('completed');
    // Its step asks; the channel opens the question chat at the run's id.
    const answer = q.ask('Which list, A or B?', ['A', 'B'], { stepId: 'step-1', stepTask: 'pick', workflowName: 'Weekly offer' });
    await expect.poll(() => prompts.getPending(RUN_ID)).toBeDefined();
    const question = prompts.getPending(RUN_ID)!.id;
    expect(threads.getThread(RUN_ID)).toBeDefined();
    expect(pipelineRow(RUN_ID)).toEqual({ origin_thread_id: null, parent_run_id: null });
    // The owner talks on in the question chat.
    const turn = history.insertRun({ sessionId: RUN_ID, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });

    // Another chat ran the same manifest from the chat.
    threads.createThread('chat-a', { title: 'chat a' });
    const own = history.insertRun({ sessionId: 'chat-a', taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
    const fromChat = await runManifest(MANIFEST, { api_key: 'test-key' }, {
      source: { kind: 'adhoc' as const }, parentTools: [], runHistory: history,
      chatOrigin: { threadId: 'chat-a', skipsCapture: () => false, runId: own }, mockResponses: new Map([['agent-a', 'done']]),
    });
    expect(pipelineRow(fromChat.runId).origin_thread_id).toBe('chat-a');

    expect(reachedRunHistory(history.getDb(), ['chat-a']).pipelines).toEqual([fromChat.runId]);
    const ids = threadErasureIds(history.getDb(), ['chat-a']);
    expect(ids.threads).toEqual(['chat-a']);
    expect(ids.pipelines).not.toContain(RUN_ID);
    expect(ids.runs).not.toContain(turn);

    const r = new ContainedSinkRegistry();
    registerThreadContentSinks(r, {
      knowledgeLayer: () => null, durableStore: async () => null,
      threadStore: () => threads, promptStore: () => prompts, env: {},
    });
    const erased = await eraseThreads(r, { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), ['chat-a']),
    });
    expect(erased.ok).toBe(true);
    expect(threads.getThread('chat-a')).toBeUndefined();
    expect(taskText(own)).toBe(FALLBACK_MARKER);
    // The question chat, the owner's turn there and the question waiting there are all as they were.
    expect(threads.getThread(RUN_ID)).toBeDefined();
    expect(taskText(turn)).toBe(MARK);
    expect(prompts.getById(question)).toMatchObject({ status: 'pending' });
    expect(inDeletedChatRuns(fromChat.runId)).toBe(true);
    expect(inDeletedChatRuns(RUN_ID)).toBe(false);
    expect(inDeletedChatRuns(turn)).toBe(false);
    // A turn the owner adds after the delete is kept as written.
    const later = history.insertRun({ sessionId: RUN_ID, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
    expect(taskText(later)).toBe(MARK);

    prompts.answerUser(question, 'A', OWNER_PRINCIPAL);
    await expect(answer).resolves.toBe('A');
  });
});

describe('runManifest refuses a run that would ask its owner and be reached from a chat', () => {
  const base = { source: { kind: 'adhoc' as const }, parentTools: [], mockResponses: new Map([['agent-a', 'done']]) };

  it('with a chat origin', async () => {
    await expect(runManifest(MANIFEST, { api_key: 'test-key' }, {
      ...base, questionWait: channel(), chatOrigin: { threadId: 'chat-a', skipsCapture: () => false, runId: undefined },
    })).rejects.toThrow(/top-level run that no chat started/);
  });

  it('with a parent run', async () => {
    await expect(runManifest(MANIFEST, { api_key: 'test-key' }, {
      ...base, questionWait: channel(), parentRunId: '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f',
    })).rejects.toThrow(/top-level run that no chat started/);
  });

  it('nested', async () => {
    await expect(runManifest(MANIFEST, { api_key: 'test-key' }, {
      ...base, questionWait: channel(), depth: 1,
    })).rejects.toThrow(/top-level run that no chat started/);
  });

  it('CONTROL: a top-level run with the channel and nothing else runs', async () => {
    const state = await runManifest(MANIFEST, { api_key: 'test-key' }, { ...base, questionWait: channel() });
    expect(state.status).toBe('completed');
  });

  it('CONTROL: a run from a chat without the channel runs', async () => {
    const state = await runManifest(MANIFEST, { api_key: 'test-key' }, {
      ...base, chatOrigin: { threadId: 'chat-a', skipsCapture: () => false, runId: undefined },
    });
    expect(state.status).toBe('completed');
  });
});
