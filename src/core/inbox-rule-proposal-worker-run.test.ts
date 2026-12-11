// A rule the agent proposes in a run nobody watches: it waits for the owner, carries the id of
// the run that proposed it, and files no mail until the owner confirms it through the owner's
// confirm route.
//
// Driven through a REAL HTTP API with its own REAL Engine (mail context, inbox runtime with its
// classifier hook, queue, runner and rule check, run history, tool registry), a REAL WorkerLoop on
// that engine, the REAL `inbox_rule_propose` as the engine registers it, and the REAL route
// POST /api/inbox/rules/:id/confirm, called with the owner's token and with a mandate's session.
// Stubbed: the model provider — the agent's turns (first calls `inbox_rule_propose`, then answers
// in text) and the inbox's calls (the classifier always answers "requires_user"; the rule check
// names the rule it is asked about); the mail account's provider (a stand-in in the engine's mail
// registry, so nothing connects to a mail server); and the worker's task manager and notification
// router.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockProcess, mockCreate } = vi.hoisted(() => ({ mockProcess: vi.fn(), mockCreate: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: () => ({}) } };
    // The inbox's calls (classifier and rule check) go through `messages.create`.
    messages = { create: mockCreate };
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
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';
import type { TriggerRecord } from '../types/index.js';
import type { NotificationRouter } from './notification-router.js';
import type { TaskManager } from './task-manager.js';
import type { MailAccountConfig, MailEnvelope, MailProvider } from '../integrations/mail/provider.js';
import type { InboxRuntime } from '../integrations/inbox/bootstrap.js';

const SECRET = 'test-owner-token-not-real';
const ENV_KEYS = [
  'LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER',
  'LYNOX_FEATURE_UNIFIED_INBOX', 'LYNOX_FEATURE_INBOX_USER_RULES', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP',
  'LYNOX_INBOX_LLM_REGION', 'LYNOX_DURABLE_MEMORY_ENABLED',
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
const MANDATE_LOGIN = {
  kind: 'mandate' as const, email: 'recipient@example.invalid', display: 'TEST-DISPLAY',
  mandate_id: 'TEST-MANDATE-1', mandate_expires_at: '2100-01-01T00:00:00.000Z',
};

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

/** What the inbox's model calls answer: the rule check names the rule called `ruleName`, the classifier says "requires_user". */
function answerInboxCalls(ruleName: string): void {
  mockCreate.mockImplementation(async (req: unknown) => {
    const wire = JSON.stringify(req);
    if (wire.includes('Regel-Abgleicher')) {
      const label = new RegExp(`Regel (R\\d+) \\| Name: ${ruleName} \\|`).exec(wire)?.[1] ?? null;
      return { content: [{ type: 'text', text: JSON.stringify({ rule_id: label }) }], usage: { input_tokens: 10, output_tokens: 5 } };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({ bucket: 'requires_user', confidence: 0.9, one_line_why_de: 'Bitte ansehen.' }) }],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  });
}

/** The rule-check calls the inbox made so far. */
function ruleChecks(): number {
  return mockCreate.mock.calls.filter((c) => JSON.stringify(c[0]).includes('Regel-Abgleicher')).length;
}

interface Booted { engine: Engine; runtime: InboxRuntime; baseUrl: string }

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-rule-proposal-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  setEnv('LYNOX_FEATURE_UNIFIED_INBOX', '1');
  setEnv('LYNOX_HTTP_SECRET', SECRET);
  setEnv('LYNOX_ALLOW_PLAIN_HTTP', 'true');
  // A mandate signs in only where durable knowledge is on; with it off, its request is refused at
  // sign-in, before any route is reached.
  setEnv('LYNOX_DURABLE_MEMORY_ENABLED', '1');
  reloadConfig();
  const api = new LynoxHTTPApi();
  apis.push(api);
  await api.init();
  await api.start(0);
  const port = (api as unknown as { boundPort: number | undefined }).boundPort;
  if (port === undefined) throw new Error('server is not bound');
  const engine = (api as unknown as { engine: Engine }).engine;

  // One mail account in the engine's own mail context.
  const mailCtx = engine.getMailContext();
  expect(mailCtx).not.toBeNull();
  engine.getMailStateDb()!.upsertAccount(ACCOUNT);
  mailCtx!.registry.add(standInProvider());
  const runtime = engine.getInboxRuntime();
  expect(runtime).not.toBeNull();
  // The tool the run calls is the one the engine registered, backed by the runtime's proposer.
  expect(mailCtx!.hooks.inboxRuleProposer).toBe(runtime!.inboxRuleProposer);
  return { engine, runtime: runtime!, baseUrl: `http://127.0.0.1:${String(port)}` };
}

afterEach(async () => {
  for (const l of loops.splice(0)) l.stop();
  for (const a of apis.splice(0)) { try { await a.shutdown(); } catch { /* best effort */ } }
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  reloadConfig();
  mockProcess.mockReset();
  mockCreate.mockReset();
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
    cc: [], replyTo: [], subject: 'Zweite Mahnung', date: new Date(), flags: [],
    snippet: 'Ihre Rechnung ist seit 30 Tagen offen.', hasAttachments: false, attachmentCount: 0, sizeBytes: 0, isAutoReply: false,
  };
}

/**
 * One run of a trigger nobody watches: the model calls `inbox_rule_propose` with `input`, then
 * answers. Resolves with the id of the run that called the tool, as the run history recorded it,
 * and its trigger origin; `tick` is the worker's tick, to be awaited before the test ends.
 */
async function unattendedRunProposes(engine: Engine, input: Record<string, string>): Promise<{ runId: string; origin: string | null; tick: Promise<void> }> {
  mockProcess
    .mockResolvedValueOnce({
      content: [{ type: 'tool_use' as const, id: 'tu-rule', name: 'inbox_rule_propose', input }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 100, output_tokens: 50 },
    })
    .mockResolvedValueOnce({
      content: [{ type: 'text' as const, text: 'A rule waits for your confirmation.' }],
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
  const tick = loop.tick();
  await waitUntil('the run to end', () => recorded);
  expect(mockProcess).toHaveBeenCalledTimes(2);

  const history = engine.getRunHistory()!;
  const proposing = history.getRecentRuns(100)
    .filter((r) => history.getRunToolCalls(r.id).some((c) => c.tool_name === 'inbox_rule_propose'));
  expect(proposing).toHaveLength(1);
  const run = proposing[0]!;
  return { runId: run.id, origin: (run as unknown as { trigger_origin: string | null }).trigger_origin, tick };
}

function confirmThroughRoute(baseUrl: string, ruleId: string, auth: Record<string, string>): Promise<Response> {
  return fetch(`${baseUrl}/api/inbox/rules/${encodeURIComponent(ruleId)}/confirm`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: '{}',
  });
}
const AS_OWNER = { Authorization: `Bearer ${SECRET}` };

describe('a rule an unattended run proposes', { timeout: 60_000 }, () => {
  it('waits unconfirmed with the run\'s id, files no mail, is refused to a mandate, and files mail once the owner confirms it through the route', async () => {
    const { engine, runtime, baseUrl } = await boot();
    answerInboxCalls('Shop');

    const { runId, origin, tick } = await unattendedRunProposes(engine, { account: ACCOUNT.id, matcher_kind: 'from', matcher_value: SENDER, name: 'Shop' });
    // The run that proposed it is the trigger's run.
    expect(origin).toBe('cron');

    // Waits: one rule, from the agent, unconfirmed, with this run's id, for requires_user.
    const state = runtime.state;
    const rules = state.listRulesForAccount(ACCOUNT.id);
    expect(rules).toHaveLength(1);
    const rule = rules[0]!;
    expect(rule).toMatchObject({
      matcherKind: 'from', matcherValue: SENDER, name: 'Shop', bucket: 'requires_user', source: 'agent', runId,
    });
    expect(rule.confirmedAt ?? null).toBeNull();
    const filedByRule = () => state.listItems({ limit: 200 }).filter((i) => i.matchedRuleId === rule.id);

    // Files no mail: a matching mail goes to the classifier, not to the rule.
    expect(await runtime.hook(ACCOUNT.id, envelope(1, 'imap:thread-1'))).toBe('enqueued');
    expect(filedByRule()).toHaveLength(0);

    // A mandate cannot confirm it: refused, still waiting, still files nothing.
    const mandate = webUiLoginSession(SECRET, MANDATE_LOGIN)!.token;
    const refused = await confirmThroughRoute(baseUrl, rule.id, { cookie: `lynox_session=${mandate}` });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe('Only the owner of this instance can confirm an inbox rule.');
    expect(state.listRulesForAccount(ACCOUNT.id)[0]!.confirmedAt ?? null).toBeNull();
    expect(await runtime.hook(ACCOUNT.id, envelope(2, 'imap:thread-2'))).toBe('enqueued');
    expect(filedByRule()).toHaveLength(0);

    // The owner confirms it through the route.
    const res = await confirmThroughRoute(baseUrl, rule.id, AS_OWNER);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe(rule.id);
    expect(state.listRulesForAccount(ACCOUNT.id)[0]!.confirmedAt).toBeInstanceOf(Date);

    // Then files it: the next matching mail is filed by the rule, for the owner to look at.
    expect(await runtime.hook(ACCOUNT.id, envelope(3, 'imap:thread-3'))).toBe('rule_applied');
    expect(filedByRule()).toHaveLength(1);
    expect(filedByRule()[0]).toMatchObject({ threadKey: 'imap:thread-3', bucket: 'requires_user', matchedRuleId: rule.id });
    await tick;
  });

  it('as a description, waits unconfirmed with the run\'s id, is not checked against mail, and files mail once the owner confirms it through the route', async () => {
    const { engine, runtime, baseUrl } = await boot();
    answerInboxCalls('Mahnungen');

    const { runId, origin, tick } = await unattendedRunProposes(engine, {
      account: ACCOUNT.id, matcher_kind: 'matches_description', matcher_value: 'Mahnungen von Lieferanten', name: 'Mahnungen',
    });
    expect(origin).toBe('cron');

    const state = runtime.state;
    const rules = state.listRulesForAccount(ACCOUNT.id);
    expect(rules).toHaveLength(1);
    const rule = rules[0]!;
    expect(rule).toMatchObject({
      matcherKind: 'matches_description', matcherValue: 'Mahnungen von Lieferanten', name: 'Mahnungen',
      bucket: 'requires_user', source: 'agent', runId,
    });
    expect(rule.confirmedAt ?? null).toBeNull();
    const itemOf = (threadKey: string) => state.listItems({ limit: 200 }).find((i) => i.threadKey === threadKey);

    // Not checked against mail: the runner asks no rule check, and the classifier files the mail.
    expect(await runtime.hook(ACCOUNT.id, envelope(1, 'imap:thread-1'))).toBe('enqueued');
    await waitUntil('the first mail to be classified', () => itemOf('imap:thread-1') !== undefined);
    expect(ruleChecks()).toBe(0);
    expect(itemOf('imap:thread-1')!.matchedRuleId).toBeUndefined();

    // The owner confirms it through the route.
    const res = await confirmThroughRoute(baseUrl, rule.id, AS_OWNER);
    expect(res.status).toBe(200);
    expect(state.listRulesForAccount(ACCOUNT.id)[0]!.confirmedAt).toBeInstanceOf(Date);

    // Then files it: the rule check names it, and the item says the rule filed it.
    expect(await runtime.hook(ACCOUNT.id, envelope(2, 'imap:thread-2'))).toBe('enqueued');
    await waitUntil('the second mail to be classified', () => itemOf('imap:thread-2') !== undefined);
    expect(ruleChecks()).toBe(1);
    expect(itemOf('imap:thread-2')).toMatchObject({ bucket: 'requires_user', matchedRuleId: rule.id });
    await tick;
  });
});
