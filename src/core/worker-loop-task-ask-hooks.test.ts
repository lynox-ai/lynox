/**
 * A scheduled task's question (`executeStandard`) reports whether its push reached anyone the way
 * a scheduled workflow's question does (`worker-loop-workflow-ask.test.ts`): written on the
 * trigger, and through `Engine.escalationReporter` to the hooks, so the managed hook can ask the
 * control plane to mail the owner. The engine is booted for real with the control plane's
 * environment, so the hook is the one `init()` registers; a test that handed a hook in itself
 * would stay green with the wiring line deleted.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { PromptStore } from './prompt-store.js';
import { EngineDb } from './engine-db.js';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig, LynoxUserConfig, TriggerRecord } from '../types/index.js';
import type { NotificationRouter, NotificationMessage, DeliverySummary } from './notification-router.js';
import type { TaskManager } from './task-manager.js';
import type { Session } from './session.js';

const SESSION_ID = 'thread-task-question';
const ENV_KEYS = [
  'LYNOX_DATA_DIR', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_INSTANCE_ID',
  'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_HTTP_SECRET', 'LYNOX_VAULT_KEY',
] as const;

const dirs: string[] = [];
const engines: Engine[] = [];
const closers: Array<() => void> = [];
const saved = new Map<string, string | undefined>();

afterEach(async () => {
  for (const c of closers.splice(0)) { try { c(); } catch { /* already gone */ } }
  for (const e of engines.splice(0)) { try { await e.shutdown(); } catch { /* best effort */ } }
  vi.unstubAllGlobals();
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  saved.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  reloadConfig();
  // The hook shuts down real engines; under load that has taken longer than the default 10 s,
  // so it gets the same 30 s the tests below get.
}, 30_000);

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function bootManaged(): Promise<{ engine: Engine; fetchSpy: ReturnType<typeof vi.fn> }> {
  const env: Record<string, string> = {
    LYNOX_DATA_DIR: tempDir('lynox-task-question-cp-'), LYNOX_BILLING_TIER: 'hosted',
    LYNOX_MANAGED_INSTANCE_ID: 'inst-tq', LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.test',
    LYNOX_HTTP_SECRET: 'tq-secret',
    // A hosted instance starts only on the vault key the platform delivers in the environment.
    LYNOX_VAULT_KEY: 'A'.repeat(64),
  };
  for (const k of ENV_KEYS) {
    if (!saved.has(k)) saved.set(k, process.env[k]);
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  }
  const fetchSpy = vi.fn().mockImplementation(() =>
    Promise.resolve({ ok: true, json: async () => ({ allowed: true, spend_gate: 'unfunded' }) }));
  vi.stubGlobal('fetch', fetchSpy);
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  return { engine, fetchSpy };
}

const escalationPosts = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.filter(([url]) => String(url).endsWith('/escalation'));

/** Whether `ok` holds within ~2 s. Returns rather than throws, so the assertion sits in the test. */
async function settles(ok: () => boolean): Promise<boolean> {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  return ok();
}

const TASK: TriggerRecord = {
  id: 'task-q', title: 'Weekly order check', description: 'Check the open orders',
  status: 'open', assignee: 'lynox', scope_type: 'context', scope_id: '',
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  schedule_cron: '0 9 * * *', next_run_at: '2026-01-01T09:00:00.000Z',
  source: 'cron', effect: 'run_agent', confirmed_at: '2026-01-01T00:00:00.000Z',
};

/** Starts the task, whose agent turn asks its owner and parks; resolves once the question is pushed. */
async function askingTask(o: { reporter: Engine['escalationReporter']; pushOutcome: 'delivered' | 'failed' | 'no_recipient'; task?: TriggerRecord; outcomeFor?: (msg: NotificationMessage) => 'delivered' | 'no_recipient'; question?: string; options?: string[] }): Promise<{
  outcomes: Array<[string, DeliverySummary]>;
  starts: string[];
  notified: NotificationMessage[];
  startChats: unknown[];
  details: unknown[];
}> {
  const dir = tempDir('lynox-task-question-');
  const history = new RunHistory(join(dir, 'history.db'));
  closers.push(() => { history.close(); });
  // A plan a mandate shaped writes on its trigger as it runs; the owner's own does not need this.
  if (o.task !== undefined) {
    const engineDb = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engineDb);
    closers.push(() => { engineDb.close(); });
  }
  const promptStore = new PromptStore(history.getDb());
  const outcomes: Array<[string, DeliverySummary]> = [];
  const starts: string[] = [];
  const startChats: unknown[] = [];
  const details: unknown[] = [];
  const task = o.task ?? TASK;
  const taskManager = {
    getDueTriggers: vi.fn(() => [task]),
    getExpiredWaitingTriggers: vi.fn(() => []),
    getWaitingTriggers: vi.fn(() => []),
    getAwaitingConsentUnreminded: vi.fn(() => []),
    endWait: vi.fn(() => false),
    claimLease: vi.fn(() => 'claimed'),
    renewLease: vi.fn(() => true),
    releaseLease: vi.fn(),
    getTrigger: vi.fn((id: string) => (id === task.id ? task : undefined)),
    recordTaskRun: vi.fn(),
    setEnabled: vi.fn(() => true),
    startEscalation: vi.fn((id: string, _at: string, _retry: boolean, chat?: unknown) => { starts.push(id); startChats.push(chat); return true; }),
    recordEscalationOutcome: vi.fn((id: string, outcome: DeliverySummary, _startedAt: string, detail?: unknown) => { outcomes.push([id, outcome]); details.push(detail); return true; }),
  } as unknown as TaskManager;
  const session = {
    sessionId: SESSION_ID, _recreateAgent: vi.fn(), getAgent: () => null, getLastRunStop: () => null,
    promptUser: undefined as ((q: string, opts?: string[]) => Promise<string>) | undefined,
    run: vi.fn(async () => {
      await session.promptUser!(o.question ?? 'Which supplier?', o.options ?? ['A', 'B']);
      return 'Done.';
    }),
  };
  const engine = {
    getTaskManager: vi.fn(() => taskManager),
    createSession: vi.fn(() => session as unknown as Session),
    getThreadStore: vi.fn(() => ({ isDeleted: () => false })),
    getPromptStore: vi.fn(() => promptStore),
    getRunHistory: vi.fn(() => history),
    getUserConfig: vi.fn(() => ({})), escalateToUser: vi.fn(() => null), workerRunModelOverride: vi.fn(() => ({})),
    escalationReporter: o.reporter,
    getSecretStore: vi.fn(() => null),
    getMandateEnds: vi.fn(() => ({ isLive: () => true })),
    getAuditLog: vi.fn(() => ({ record: vi.fn() })),
    getToolContext: vi.fn(() => ({ containment: null })),
    getEngineDb: vi.fn(() => null),
  } as unknown as Engine;
  const notified: NotificationMessage[] = [];
  const router = {
    hasChannels: () => true,
    notify: vi.fn(async (msg: NotificationMessage) => { notified.push(msg); return [{ channel: 'push', outcome: o.outcomeFor?.(msg) ?? o.pushOutcome }]; }),
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.unshift(() => { loop.stop(); });
  await loop.tick();
  if (!await settles(() => notified.some((m) => m.inquiry !== undefined))) throw new Error('the task never pushed its question');
  return { outcomes, starts, notified, startChats, details };
}

describe('a scheduled task question that leaves the box, on an engine without a store', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('carries no env secret in the question or its options', async () => {
    // Made up and without a credential shape: only the env value set can mask it.
    const canary = 'zQ7offboxcanaryPq9Lm2Xv4';
    vi.stubEnv('LYNOX_VAULT_KEY', canary);
    const h = await askingTask({
      reporter: (() => undefined) as unknown as Engine['escalationReporter'],
      pushOutcome: 'delivered',
      question: `Use the key ${canary}?`, options: [`yes ${canary}`, 'no'],
    });
    const pushed = JSON.stringify(h.notified.map((m) => m.inquiry));
    expect(pushed).toContain('Use the key');
    expect(pushed).not.toContain(canary);
  });
});

// Each case boots a managed engine: about 1 s alone, but one of six runs on a loaded machine
// passed the 10 s default.
describe('a scheduled task question on an instance the control plane runs', { timeout: 30_000 }, () => {
  it('one whose push reached nobody is written on the trigger and reported to the control plane', async () => {
    const { engine, fetchSpy } = await bootManaged();
    const h = await askingTask({ reporter: engine.escalationReporter.bind(engine), pushOutcome: 'failed' });
    expect(await settles(() => h.outcomes.length > 0)).toBe(true);
    expect(h.starts).toEqual([TASK.id]);
    expect(h.outcomes).toEqual([[TASK.id, 'not_delivered']]);
    expect(h.details).toEqual([{ case: 'send_failed' }]);
    expect(await settles(() => escalationPosts(fetchSpy).length > 0)).toBe(true);
    const posts = escalationPosts(fetchSpy);
    expect(posts).toHaveLength(1);
    expect(String(posts[0]![0])).toBe('https://cp.test/internal/usage/inst-tq/escalation');
  });

  // No device of the owner's set up: the trigger says so, links the question's chat, and the
  // control plane still hears of it, since that mail is then the owner's only way to learn of it.
  it('one whose push had nobody to deliver to is written as no_subscription with its chat, and still reported to the control plane', async () => {
    const { engine, fetchSpy } = await bootManaged();
    const h = await askingTask({ reporter: engine.escalationReporter.bind(engine), pushOutcome: 'no_recipient' });
    expect(await settles(() => h.outcomes.length > 0)).toBe(true);
    expect(h.startChats).toEqual([{ threadId: SESSION_ID, kind: 'question' }]);
    expect(h.outcomes).toEqual([[TASK.id, 'not_delivered']]);
    expect(h.details).toEqual([{ case: 'no_subscription' }]);
    expect(await settles(() => escalationPosts(fetchSpy).length > 0)).toBe(true);
    expect(escalationPosts(fetchSpy)).toHaveLength(1);
  });

  // The trigger view tells the owner that none of their devices received it: true here as well.
  // The owner's push is the one written and reported: a mandate's device that took its own copy
  // does not stand in for the owner's.
  it('one whose push reached only the run\'s mandate\'s device is written as the owner having none and reported to the control plane', async () => {
    const { engine, fetchSpy } = await bootManaged();
    const h = await askingTask({
      reporter: engine.escalationReporter.bind(engine), pushOutcome: 'no_recipient', task: { ...TASK, created_by: 'mandate:eva@kanzlei.example', created_mandate_id: 'TEST-GRANT-EVA', confirmed_by: 'owner' },
      outcomeFor: (msg) => (msg.audience === 'mandates' ? 'delivered' : 'no_recipient'),
    });
    expect(await settles(() => h.outcomes.length > 0)).toBe(true);
    expect(h.outcomes).toEqual([[TASK.id, 'not_delivered']]);
    expect(h.details).toEqual([{ case: 'no_subscription' }]);
    // The run is the mandate's: its own copy went out, and was not the one recorded.
    expect(await settles(() => h.notified.length > 1)).toBe(true);
    expect(h.notified.map((m) => [m.audience, m.mandateId])).toEqual([['owner', undefined], ['mandates', 'TEST-GRANT-EVA']]);
    expect(await settles(() => escalationPosts(fetchSpy).length > 0)).toBe(true);
    expect(escalationPosts(fetchSpy)).toHaveLength(1);
  });

  it('one whose push reached the owner is written on the trigger and reported to no one', async () => {
    const { engine, fetchSpy } = await bootManaged();
    const h = await askingTask({ reporter: engine.escalationReporter.bind(engine), pushOutcome: 'delivered' });
    expect(await settles(() => h.outcomes.length > 0)).toBe(true);
    expect(h.outcomes).toEqual([[TASK.id, 'delivered']]);
    // The hook has heard of the delivery by now: it runs right after the record, synchronously.
    expect(escalationPosts(fetchSpy)).toHaveLength(0);
  });

  it('one that reached nobody after the owner switched the mail off is written on the trigger and reported to no one', async () => {
    const { engine, fetchSpy } = await bootManaged();
    (engine as unknown as { userConfig: LynoxUserConfig }).userConfig = { ...engine.getUserConfig(), escalation_mail: false };
    const h = await askingTask({ reporter: engine.escalationReporter.bind(engine), pushOutcome: 'failed' });
    expect(await settles(() => h.outcomes.length > 0)).toBe(true);
    expect(h.outcomes).toEqual([[TASK.id, 'not_delivered']]);
    // Same timing as above: with the switch on, the POST would be visible by now.
    expect(escalationPosts(fetchSpy)).toHaveLength(0);
  });
});

// The model words a run's question after what the run met, which can be another member's connection
// refused: no device of a grant the run is not for may read it.
describe('a scheduled task question goes to whoever can answer it', { timeout: 30_000 }, () => {
  it('pushes the owner\'s run\'s question to the owner\'s devices only', async () => {
    const { engine } = await bootManaged();
    const h = await askingTask({ reporter: engine.escalationReporter.bind(engine), pushOutcome: 'delivered' });
    expect(h.notified.map((m) => [m.audience, m.mandateId])).toEqual([['owner', undefined]]);
  });

  it('pushes a mandate\'s plan\'s question to the owner\'s devices and to that mandate\'s, the same question on both', async () => {
    const { engine } = await bootManaged();
    const h = await askingTask({ reporter: engine.escalationReporter.bind(engine), pushOutcome: 'delivered', task: { ...TASK, created_by: 'mandate:eva@kanzlei.example', created_mandate_id: 'TEST-GRANT-EVA', confirmed_by: 'owner' } });
    expect(await settles(() => h.notified.length > 1)).toBe(true);
    expect(h.notified.map((m) => [m.audience, m.mandateId])).toEqual([['owner', undefined], ['mandates', 'TEST-GRANT-EVA']]);
    expect(h.notified[1]!.body).toBe(h.notified[0]!.body);
    expect(h.notified[1]!.inquiry).toEqual(h.notified[0]!.inquiry);
  });
});
