// A rule the agent proposes in a run nobody watches: it waits for the owner, carries the id of
// the run that proposed it, and files no mail until the owner confirms it through the owner's
// confirm route.
//
// Driven through a REAL HTTP API with its own REAL Engine (mail context, inbox runtime, run
// history, tool registry), a REAL WorkerLoop on that engine, the REAL `inbox_rule_propose` as the
// engine registers it, the REAL classifier hook of the engine's inbox runtime, and the REAL route
// POST /api/inbox/rules/:id/confirm with the owner's token. Stubbed: the model provider (its first
// turn calls `inbox_rule_propose`, its second answers in text), the mail account's provider (a
// stand-in in the engine's mail registry, so nothing connects to a mail server), and the
// worker's task manager and notification router.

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
import type { TriggerRecord } from '../types/index.js';
import type { NotificationRouter } from './notification-router.js';
import type { TaskManager } from './task-manager.js';
import type { MailAccountConfig, MailEnvelope, MailProvider } from '../integrations/mail/provider.js';

const SECRET = 'test-owner-token-not-real';
const ENV_KEYS = [
  'LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER',
  'LYNOX_FEATURE_UNIFIED_INBOX', 'LYNOX_FEATURE_INBOX_USER_RULES', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP',
] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const apis: LynoxHTTPApi[] = [];
const loops: WorkerLoop[] = [];

const ACCOUNT: MailAccountConfig = {
  id: 'acct-1', displayName: 'Me', address: 'me@acme.example', preset: 'custom',
  imap: { host: 'imap.acme.example', port: 993, secure: true }, smtp: { host: 'smtp.acme.example', port: 465, secure: true },
  authType: 'imap', type: 'personal', isDefault: true,
};
const SENDER = 'news@shop.example';

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

async function boot(): Promise<{ api: LynoxHTTPApi; engine: Engine; baseUrl: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-rule-proposal-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  setEnv('LYNOX_FEATURE_UNIFIED_INBOX', '1');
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
  return { api, engine, baseUrl: `http://127.0.0.1:${String(port)}` };
}

afterEach(async () => {
  for (const l of loops.splice(0)) l.stop();
  for (const a of apis.splice(0)) { try { await a.shutdown(); } catch { /* best effort */ } }
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  reloadConfig();
  mockProcess.mockReset();
}, 60_000);

async function waitUntil(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    // run-group-starter: test wait
    await new Promise((r) => { setTimeout(r, 5); });
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The account's provider as the mail registry holds it; nothing here talks to a mail server. */
function standInProvider(): MailProvider {
  return {
    accountId: ACCOUNT.id,
    list: async () => [],
    close: async () => {},
  } as unknown as MailProvider;
}

function envelope(uid: number, threadKey: string): MailEnvelope {
  return {
    uid, messageId: `<m${String(uid)}@shop.example>`, folder: 'INBOX', threadKey, inReplyTo: undefined,
    from: [{ address: SENDER, name: 'Shop' }], to: [{ address: ACCOUNT.address }],
    cc: [], replyTo: [], subject: 'Neue Angebote', date: new Date(), flags: [],
    snippet: 'Diese Woche im Angebot.', hasAttachments: false, attachmentCount: 0, sizeBytes: 0, isAutoReply: false,
  };
}

describe('a rule an unattended run proposes', { timeout: 60_000 }, () => {
  it('waits unconfirmed with the run\'s id and files no mail until the owner confirms it through the route, then files it', async () => {
    const { engine, baseUrl } = await boot();

    // One mail account in the engine's own mail context.
    const mailCtx = engine.getMailContext();
    expect(mailCtx).not.toBeNull();
    engine.getMailStateDb()!.upsertAccount(ACCOUNT);
    mailCtx!.registry.add(standInProvider());
    const runtime = engine.getInboxRuntime();
    expect(runtime).not.toBeNull();
    // The tool the run calls is the one the engine registered, backed by the runtime's proposer.
    expect(mailCtx!.hooks.inboxRuleProposer).toBe(runtime!.inboxRuleProposer);

    mockProcess
      .mockResolvedValueOnce({
        content: [{
          type: 'tool_use' as const, id: 'tu-rule', name: 'inbox_rule_propose',
          input: { account: ACCOUNT.id, matcher_kind: 'from', matcher_value: SENDER, name: 'Shop' },
        }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 100, output_tokens: 50 },
      })
      .mockResolvedValueOnce({
        content: [{ type: 'text' as const, text: 'A rule for the shop mails waits for your confirmation.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 120, output_tokens: 20 },
      });

    const task = {
      id: 'trg-rule', title: 'Inbox tidy', description: 'Look at the inbox and propose rules where useful', status: 'open', assignee: 'lynox',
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
    expect(mockProcess).toHaveBeenCalledTimes(2);

    // The run that called the tool, as the run history recorded it.
    const history = engine.getRunHistory()!;
    const proposing = history.getRecentRuns(100)
      .filter((r) => history.getRunToolCalls(r.id).some((c) => c.tool_name === 'inbox_rule_propose'));
    expect(proposing).toHaveLength(1);
    const runId = proposing[0]!.id;

    // Waits: one rule, from the agent, unconfirmed, with this run's id, for requires_user.
    const state = runtime!.state;
    const rules = state.listRulesForAccount(ACCOUNT.id);
    expect(rules).toHaveLength(1);
    const rule = rules[0]!;
    expect(rule).toMatchObject({
      matcherKind: 'from', matcherValue: SENDER, name: 'Shop', bucket: 'requires_user', source: 'agent', runId,
    });
    expect(rule.confirmedAt ?? null).toBeNull();

    // Files no mail: a matching mail goes to the classifier, not to the rule.
    expect(await runtime!.hook(ACCOUNT.id, envelope(1, 'imap:thread-1'))).toBe('enqueued');
    expect(state.listItems({ limit: 200 }).filter((i) => i.matchedRuleId === rule.id)).toHaveLength(0);

    // The owner confirms it through the route.
    const res = await fetch(`${baseUrl}/api/inbox/rules/${encodeURIComponent(rule.id)}/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe(rule.id);
    expect(state.listRulesForAccount(ACCOUNT.id)[0]!.confirmedAt).toBeInstanceOf(Date);

    // Then files it: the next matching mail is filed by the rule, for the owner to look at.
    expect(await runtime!.hook(ACCOUNT.id, envelope(2, 'imap:thread-2'))).toBe('rule_applied');
    const filed = state.listItems({ limit: 200 }).filter((i) => i.matchedRuleId === rule.id);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ threadKey: 'imap:thread-2', bucket: 'requires_user', matchedRuleId: rule.id });
  });
});
