// What "change in chat" opens on the card of a mail a trigger's run filed for its owner's approval.
// A run that filed goes on in its own thread and writes its answer there; while it does, the card
// offers a new chat, and once it has ended, the run's own thread.
//
// Driven through a REAL LynoxHTTPApi with its Engine, Session, Agent, ThreadStore, ApprovalStore and
// run history, and a WorkerLoop; the card is read the way the page reads it, through
// GET /api/approvals. Only the provider is stubbed (its first turn calls the mail tool, its second
// answers in text), the mail tool is a stand-in that files at its consent step as the engine's own
// does, and the task manager and the notification router are stand-ins.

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

import type { Engine } from './engine.js';
import { WorkerLoop } from './worker-loop.js';
import { reloadConfig } from './config.js';
import { LynoxHTTPApi } from '../server/http-api.js';
import type { IAgent, ToolEntry, TriggerRecord } from '../types/index.js';
import type { NotificationRouter } from './notification-router.js';
import type { TaskManager } from './task-manager.js';

const SECRET = 'test-owner-token-not-real';
const AS_OWNER = { Authorization: `Bearer ${SECRET}` };
const ENV_KEYS = [
  'LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER',
  'LYNOX_FEATURE_APPROVAL_QUEUE', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP',
] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const apis: LynoxHTTPApi[] = [];
const loops: WorkerLoop[] = [];

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

async function boot(): Promise<{ engine: Engine; baseUrl: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-approval-chat-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  setEnv('LYNOX_FEATURE_APPROVAL_QUEUE', '1');
  setEnv('LYNOX_HTTP_SECRET', SECRET);
  setEnv('LYNOX_ALLOW_PLAIN_HTTP', 'true');
  reloadConfig();
  const api = new LynoxHTTPApi();
  apis.push(api);
  await api.init();
  await api.start(0);
  const port = (api as unknown as { boundPort: number | undefined }).boundPort;
  if (port === undefined) throw new Error('server is not bound');
  const engine = (api as unknown as { engine: Engine }).engine;
  return { engine, baseUrl: `http://127.0.0.1:${String(port)}` };
}

afterEach(async () => {
  for (const l of loops.splice(0)) l.stop();
  for (const a of apis.splice(0)) { try { await a.shutdown(); } catch { /* best effort */ } }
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

/** The thread the card's "change in chat" opens, as the page reads it from the route. */
async function cardChat(baseUrl: string, entryId: string): Promise<string | null | undefined> {
  const res = await fetch(`${baseUrl}/api/approvals?view=all`, { headers: AS_OWNER });
  expect(res.status).toBe(200);
  const body = await res.json() as { viewer: string; entries: Array<{ id: string; chatThreadId?: string | null }> };
  expect(body.viewer).toBe('owner');
  const card = body.entries.find((c) => c.id === entryId);
  expect(card).toBeDefined();
  return card!.chatThreadId;
}

/** What the run had done at the moment its mail was filed. */
interface AtFiling { entryId: string; threadId: string; cardChat: string | null | undefined; modelCalls: number; messages: number }

/** Named like the engine's mail tool, so the danger check treats it as one; it files from its handler. */
function filingMailTool(engine: Engine, baseUrl: string, atFiling: AtFiling[]): ToolEntry {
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
        const threadId = engine.getApprovalStore()!.get(outcome.id)!.origin!.threadId!;
        atFiling.push({
          entryId: outcome.id, threadId, cardChat: await cardChat(baseUrl, outcome.id), modelCalls: mockProcess.mock.calls.length,
          messages: engine.getThreadStore()!.getMessages(threadId, { apiOnly: true }).length,
        });
      }
      return outcome?.message ?? 'no fileApproval';
    },
  } as unknown as ToolEntry;
}

describe('"change in chat" on a mail a trigger\'s run filed for its owner\'s approval', { timeout: 60_000 }, () => {
  it('offers a new chat while the run still works in its thread, and the run\'s own thread once the run has ended', async () => {
    const { engine, baseUrl } = await boot();
    const atFiling: AtFiling[] = [];
    engine.registerTool(filingMailTool(engine, baseUrl, atFiling));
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
    // While the run still works in its thread, the card offers a new chat.
    expect(filed.cardChat).toBeNull();
    // The run went on after the filing: a second model call, and its answer in the same thread.
    expect(mockProcess).toHaveBeenCalledTimes(2);
    const after = engine.getThreadStore()!.getMessages(filed.threadId, { apiOnly: true });
    expect(after.length).toBeGreaterThan(filed.messages);
    const last = after[after.length - 1]!;
    expect(last.role).toBe('assistant');
    expect(last.content_json).toContain('The report is waiting for your approval.');
    // Once the run has ended, the same card opens the run's own thread.
    expect(await cardChat(baseUrl, filed.entryId)).toBe(filed.threadId);
  });

  it('offers a new chat on every card of a thread whose run history cannot be read, asks it once for that thread, and still lists the cards', async () => {
    const { engine, baseUrl } = await boot();
    engine.getThreadStore()!.createThread('th-shared', { title: 'Weekly report' });
    const fileOne = (subject: string): string => {
      const out = engine.getApprovalStore()!.file({
        filing: {
          kind: 'mail_send',
          payload: {
            accountId: 'acc-1', fromAddress: 'owner@example.com', to: [{ address: 'bob@example.com' }], cc: [], bcc: [],
            subject, bodyText: 'Hier der Bericht.', trackFollowup: null,
          },
        },
        origin: { source: 'task', triggerId: 'trg-files', runId: `run-${subject}`, rootRunId: `run-${subject}`, threadId: 'th-shared' },
        createdBy: 'owner', mandateId: null,
      });
      if (!out.ok) throw new Error(out.reason);
      return out.id;
    };
    const first = fileOne('Wochenbericht 1');
    const second = fileOne('Wochenbericht 2');
    // Control: with the history readable and no run in the thread, both cards continue it.
    expect(await cardChat(baseUrl, first)).toBe('th-shared');
    expect(await cardChat(baseUrl, second)).toBe('th-shared');

    const asked = vi.spyOn(engine.getRunHistory()!, 'hasActiveRunInSession').mockImplementation(() => {
      throw new Error('database is locked');
    });
    const res = await fetch(`${baseUrl}/api/approvals?view=all`, { headers: AS_OWNER });
    expect(res.status).toBe(200);
    const body = await res.json() as { entries: Array<{ id: string; chatThreadId?: string | null }> };
    expect(body.entries.find((c) => c.id === first)?.chatThreadId).toBeNull();
    expect(body.entries.find((c) => c.id === second)?.chatThreadId).toBeNull();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked).toHaveBeenCalledWith('th-shared');
  });
});
