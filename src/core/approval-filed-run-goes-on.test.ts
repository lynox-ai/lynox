// What a trigger's run does after it filed a mail for its owner's approval. The card of such a
// mail offers "change in chat", which opens the run's own thread (`approvalChatThread`); whether
// the run is still at work in that thread when the card appears decides whether that can meet a
// second session on it.
//
// Driven through a REAL Engine, Session, Agent, ThreadStore, ApprovalStore and WorkerLoop; only
// the provider is stubbed (its first turn calls the mail tool, its second answers in text), the
// mail tool is a stand-in that files at its consent step as the engine's own does, and the task
// manager and the notification router are stand-ins.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockProcess } = vi.hoisted(() => ({ mockProcess: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: () => ({}) } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { Engine } from './engine.js';
import { WorkerLoop } from './worker-loop.js';
import { reloadConfig } from './config.js';
import { approvalChatThread } from './approval-view.js';
import type { IAgent, LynoxConfig, ToolEntry, TriggerRecord } from '../types/index.js';
import type { NotificationRouter } from './notification-router.js';
import type { TaskManager } from './task-manager.js';

const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER', 'LYNOX_FEATURE_APPROVAL_QUEUE'] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const engines: Engine[] = [];
const loops: WorkerLoop[] = [];

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

async function boot(): Promise<Engine> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-filed-run-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  setEnv('LYNOX_FEATURE_APPROVAL_QUEUE', '1');
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  return engine;
}

afterEach(async () => {
  for (const l of loops.splice(0)) l.stop();
  for (const e of engines.splice(0)) { try { await e.shutdown(); } catch { /* best effort */ } }
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  reloadConfig();
  mockProcess.mockReset();
}, 30_000);

async function waitUntil(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    await new Promise((r) => { setTimeout(r, 5); });
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** What the run had done at the moment its mail was filed. */
interface AtFiling { entryId: string; threadId: string; cardChat: string | null; modelCalls: number; messages: number }

/** Named like the engine's mail tool, so the danger check treats it as one; it files from its handler. */
function filingMailTool(engine: Engine, atFiling: AtFiling[]): ToolEntry {
  return {
    definition: { name: 'mail_send', description: 'Send a mail.', input_schema: { type: 'object', properties: {}, additionalProperties: true } },
    requiresConfirmation: true,
    queueable: true,
    handler: async (_input: unknown, agent: IAgent) => {
      const outcome = agent.fileApproval?.({
        kind: 'mail_send',
        payload: {
          accountId: 'acc-1', fromAddress: 'owner@example.com', to: [{ address: 'bob@example.com' }], cc: [], bcc: [],
          subject: 'Wochenbericht', bodyText: 'Hier der Bericht.', trackFollowup: null,
        },
      });
      if (outcome?.ok === true) {
        const entry = engine.getApprovalStore()!.get(outcome.id)!;
        const threadId = entry.origin!.threadId!;
        const threads = engine.getThreadStore()!;
        // The thread the card's "change in chat" opens, as the approvals route reads it.
        const cardChat = approvalChatThread(entry, (id) => {
          const t = threads.getThread(id);
          return t === undefined ? undefined : { createdBy: t.created_by, contained: false };
        });
        atFiling.push({
          entryId: outcome.id, threadId, cardChat, modelCalls: mockProcess.mock.calls.length,
          messages: engine.getThreadStore()!.getMessages(threadId, { apiOnly: true }).length,
        });
      }
      return outcome?.message ?? 'no fileApproval';
    },
  } as unknown as ToolEntry;
}

describe('a trigger\'s run that filed a mail for its owner\'s approval', { timeout: 60_000 }, () => {
  it('is offered for change in chat in its own thread at the filing, and then calls the model again and writes its answer to that thread', async () => {
    const engine = await boot();
    const atFiling: AtFiling[] = [];
    engine.registerTool(filingMailTool(engine, atFiling));
    mockProcess
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use' as const, id: 'tu-mail', name: 'mail_send', input: { to: 'bob@example.com', subject: 'Wochenbericht', body: 'Hier der Bericht.' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 100, output_tokens: 50 },
      })
      .mockResolvedValueOnce({
        content: [{ type: 'text' as const, text: 'The report is waiting for your approval.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 120, output_tokens: 20 },
      });

    const task = {
      id: 'trg-files', title: 'Weekly report', description: 'Mail the weekly report to Bob', status: 'open', assignee: 'lynox',
      scope_type: 'context', scope_id: '', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      schedule_cron: '0 9 * * 1', next_run_at: '2026-01-01T09:00:00.000Z', source: 'cron', effect: 'run_agent',
      confirmed_at: '2026-01-01T00:00:00.000Z',
    } as unknown as TriggerRecord;
    let dispatched = false;
    let recorded = false;
    const manager = {
      getDueTriggers: () => (dispatched ? [] : (dispatched = true, [task])),
      getExpiredWaitingTriggers: () => [],
      getWaitingTriggers: () => [],
      getAwaitingConsentUnreminded: () => [],
      endWait: () => false,
      claimLease: () => 'claimed',
      renewLease: () => true,
      releaseLease: () => {},
      getTrigger: (id: string) => (id === task.id ? task : undefined),
      recordTaskRun: () => { recorded = true; return false; },
      setEnabled: () => true,
      startEscalation: () => true,
      recordEscalationOutcome: () => {},
    } as unknown as TaskManager;
    // The real engine for everything the run touches, except the task manager.
    const host = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getTaskManager') return () => manager;
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const router = {
      hasChannels: () => true,
      notify: vi.fn(async () => [{ channel: 'push', outcome: 'delivered' as const }]),
    } as unknown as NotificationRouter;

    const loop = new WorkerLoop(host, router, 60_000);
    loops.push(loop);
    void loop.tick();
    await waitUntil('the run to end', () => recorded);

    // The mail was filed once, from inside the run, on the model's first call.
    expect(atFiling).toHaveLength(1);
    const filed = atFiling[0]!;
    expect(filed.modelCalls).toBe(1);
    expect(engine.getApprovalStore()!.get(filed.entryId)!.origin!.triggerId).toBe('trg-files');
    // At that moment the card's "change in chat" already opens the run's own thread.
    expect(filed.cardChat).toBe(filed.threadId);
    // After the filing the run went on: a second model call, and its answer in the same thread.
    expect(mockProcess).toHaveBeenCalledTimes(2);
    const after = engine.getThreadStore()!.getMessages(filed.threadId, { apiOnly: true });
    expect(after.length).toBeGreaterThan(filed.messages);
    const last = after[after.length - 1]!;
    expect(last.role).toBe('assistant');
    expect(last.content_json).toContain('The report is waiting for your approval.');
  });
});
