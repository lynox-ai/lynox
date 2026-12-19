import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TriggerRecord, TriggerEffect, TriggerSource } from '../types/index.js';
import type { TaskManager } from './task-manager.js';
import type { NotificationRouter } from './notification-router.js';
import type { Engine } from './engine.js';
import type { PinnedTransportInput } from './network-guard.js';
import type { UntrustedCause } from './untrusted-signals.js';

// Booting and shutting down a whole engine runs past vitest's 10 s default on a loaded machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * A trigger set up in a clean chat and later edited in a chat that had read outside content:
 * its next run counts as after outside content, for every kind of trigger whose run starts an
 * agent from its words. An edit in a clean chat leaves the next run as it was. Through a real
 * engine, trigger store, task manager and worker loop; the model stream, the network below the
 * pinned transport, and the workflow runner below the worker's hand-over are stubbed.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class FakeAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: FakeAnthropic, Anthropic: FakeAnthropic, APIError };
});

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

const mockProcess = vi.fn();
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

// What the worker hands a scheduled workflow's run: the seed its step agents start with.
const workflowRuns = vi.hoisted(() => [] as Array<{ seed: unknown }>);
vi.mock('./saved-workflow-runner.js', async (importActual) => {
  const actual = await importActual<typeof import('./saved-workflow-runner.js')>();
  return {
    ...actual,
    runGuardedSavedWorkflow: async (_engine: unknown, _id: string, _params: unknown, opts: { seed?: unknown }) => {
      workflowRuns.push({ seed: opts.seed });
      return { ok: true, runId: 'wf-run', status: 'completed', costUsd: 0 };
    },
  };
});

const endTurn = (text: string) => ({
  content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 },
});
const toolUse = (input: Record<string, unknown>) => ({
  content: [{ type: 'tool_use' as const, id: 'tu_1', name: 'http_request', input }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 10 },
});

const TRIGGER_ID = 'plan-edited';
const WORKFLOW_ID = 'wf-prices';
const STAMP = '2026-11-01T00:00:00.000Z';
const NAMED = 'https://shop.example/prices';
const UNNAMED = 'https://other.example/data';

/** A kind of trigger whose run starts an agent from its words. */
interface Kind {
  readonly name: string;
  readonly effect: TriggerEffect;
  readonly source: TriggerSource;
  readonly cron?: string;
}

const PROMPT_KINDS: readonly Kind[] = [
  { name: 'a recurring prompt', effect: 'run_agent', source: 'cron', cron: '0 9 * * 1' },
  { name: 'a one-shot prompt', effect: 'run_agent', source: 'manual' },
];
const WORKFLOW_KINDS: readonly Kind[] = [
  { name: 'a recurring workflow', effect: 'run_workflow', source: 'cron', cron: '0 9 * * 1' },
  { name: 'a one-shot workflow', effect: 'run_workflow', source: 'manual' },
];

describe('a trigger set up clean and edited later: what its next run starts with', { timeout: 60_000 }, () => {
  let dataDir = '';
  let prevDataDir: string | undefined;
  const engines: Engine[] = [];
  let sent: string[] = [];
  let restoreTransport: () => void = () => {};

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-edit-taints-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
    workflowRuns.length = 0;
    sent = [];
    const dns = (await import('node:dns/promises')).default;
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
    const { setPinnedTransportForTests } = await import('./network-guard.js');
    restoreTransport = setPinnedTransportForTests(async (input: PinnedTransportInput) => {
      sent.push(input.url);
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
  });

  afterEach(async () => {
    restoreTransport();
    for (const e of engines.splice(0)) { try { await e.shutdown(); } catch { /* best effort */ } }
    if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
    else process.env['LYNOX_DATA_DIR'] = prevDataDir;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function bootEngine(): Promise<Engine> {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: 'edit-taints', name: 'edit-taints', source: 'cli', workspaceDir: '' } });
    engines.push(engine);
    await engine.init();
    return engine;
  }

  /** Sets the trigger up as a clean chat does, stamped by the owner, with the workflow it names. */
  async function setUpClean(engine: Engine, kind: Kind): Promise<void> {
    const history = engine.getRunHistory()!;
    if (kind.effect === 'run_workflow') {
      const { OWNER_PRINCIPAL } = await import('./request-principal.js');
      history.insertPlannedPipeline({
        id: WORKFLOW_ID, name: 'Prices', goal: 'Read the prices', steps: [{ id: 'read', task: 'Read the prices' }],
        reasoning: 'saved', estimatedCost: 0, createdAt: '2026-01-01T00:00:00.000Z', template: true,
      }, OWNER_PRINCIPAL);
      expect(history.setWorkflowConfirmedAt(WORKFLOW_ID, STAMP), 'the workflow is stamped').toBe(true);
    }
    history.insertTrigger({
      id: TRIGGER_ID, title: 'Prices', description: 'Read the prices on the shop', status: 'open', assignee: 'lynox',
      ...(kind.cron !== undefined ? { scheduleCron: kind.cron } : {}),
      nextRunAt: '2026-01-05T09:00:00.000Z', source: kind.source, effect: kind.effect,
      ...(kind.effect === 'run_workflow' ? { pipelineId: WORKFLOW_ID } : {}),
      createdBy: 'owner', createdUntrusted: 'none', confirmedAt: STAMP, confirmedBy: 'owner',
    });
  }

  /**
   * Edits the trigger's instruction in a chat that had taken in `turn`, then confirms it as the
   * owner's confirm does (with the hosts its preview shows), and returns the row the next run reads.
   */
  async function editThenConfirm(engine: Engine, turn: UntrustedCause): Promise<TriggerRecord> {
    const { stampHostsFor } = await import('./plan-stamp.js');
    const manager = engine.getTaskManager()!;
    manager.update(TRIGGER_ID, { description: `Read the prices on ${NAMED}`, untrusted: turn, textBy: 'lynox' });
    const edited = engine.getRunHistory()!.getTrigger(TRIGGER_ID)!;
    expect(edited.confirmed_at ?? null, 'the edit took the stamp off').toBeNull();
    return manager.confirmTrigger(TRIGGER_ID, undefined, 'owner', undefined, stampHostsFor(edited).map((h) => h.host))!;
  }

  /** Runs `plan` once through the worker loop; a prompt's agent makes `call` and then ends. */
  async function runOnce(engine: Engine, plan: TriggerRecord, call?: Record<string, unknown>): Promise<string> {
    const { WorkerLoop } = await import('./worker-loop.js');
    if (call !== undefined) mockProcess.mockResolvedValueOnce(toolUse(call));
    mockProcess.mockResolvedValue(endTurn('Done.'));
    let dispatched = false;
    const recorded: string[] = [];
    const manager = {
      getDueTriggers: () => (dispatched ? [] : (dispatched = true, [plan])),
      getExpiredWaitingTriggers: () => [], getWaitingTriggers: () => [], getAwaitingConsentUnreminded: () => [],
      endWait: () => false, claimLease: () => 'claimed', renewLease: () => true, releaseLease: () => {},
      getTrigger: (id: string) => (id === plan.id ? plan : undefined),
      recordTaskRun: (_id: string, result: string) => { recorded.push(result); return false; },
      setEnabled: () => true, updateTrigger: () => true,
    } as unknown as TaskManager;
    const worker = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getTaskManager') return () => manager;
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const router = { hasChannels: () => false, notify: vi.fn(async () => []) } as unknown as NotificationRouter;
    const loop = new WorkerLoop(worker, router, 60_000);
    try {
      await loop.tick();
      for (let i = 0; i < 500 && recorded.length === 0; i++) await new Promise((r) => { setTimeout(r, 10); });
    } finally {
      loop.stop();
    }
    expect(recorded, 'the run ended').toHaveLength(1);
    return recorded[0]!;
  }

  it.each(PROMPT_KINDS)('$name edited after outside content: the edit marks it, and its next run holds a GET to a host nobody named', async (kind) => {
    const engine = await bootEngine();
    await setUpClean(engine, kind);
    const plan = await editThenConfirm(engine, 'conversation');
    expect(plan.created_untrusted).toBe('conversation');
    const result = await runOnce(engine, plan, { url: UNNAMED, method: 'GET' });
    expect(mockProcess, 'the agent made the call and was asked again after it').toHaveBeenCalledTimes(2);
    expect(sent).toEqual([]);
    expect(result).toContain('other.example');
  });

  it.each(PROMPT_KINDS)('control: $name edited in a clean chat stays unmarked, and its next run sends a GET to the host the owner named', async (kind) => {
    const engine = await bootEngine();
    await setUpClean(engine, kind);
    const plan = await editThenConfirm(engine, 'none');
    expect(plan.created_untrusted ?? 'none').toBe('none');
    await runOnce(engine, plan, { url: NAMED, method: 'GET' });
    expect(mockProcess, 'the agent made the call and was asked again after it').toHaveBeenCalledTimes(2);
    expect(sent).toEqual([NAMED]);
  });

  // The same GET as in the marked case, to the same host nobody named: after a clean edit it goes
  // out, so the hold in the marked case comes from the mark and not from the host being unnamed.
  it.each(PROMPT_KINDS)('control: $name edited in a clean chat sends the same GET to the host nobody named', async (kind) => {
    const engine = await bootEngine();
    await setUpClean(engine, kind);
    const plan = await editThenConfirm(engine, 'none');
    expect(plan.created_untrusted ?? 'none').toBe('none');
    await runOnce(engine, plan, { url: UNNAMED, method: 'GET' });
    expect(mockProcess, 'the agent made the call and was asked again after it').toHaveBeenCalledTimes(2);
    expect(sent).toEqual([UNNAMED]);
  });

  it.each(WORKFLOW_KINDS)('$name edited after outside content: the edit marks it, and its next run is handed to the runner seeded as after outside content', async (kind) => {
    const engine = await bootEngine();
    await setUpClean(engine, kind);
    const plan = await editThenConfirm(engine, 'conversation');
    expect(plan.created_untrusted).toBe('conversation');
    await runOnce(engine, plan);
    expect(workflowRuns).toEqual([{ seed: 'conversation' }]);
  });

  it.each(WORKFLOW_KINDS)('control: $name edited in a clean chat is handed to the runner unseeded', async (kind) => {
    const engine = await bootEngine();
    await setUpClean(engine, kind);
    const plan = await editThenConfirm(engine, 'none');
    await runOnce(engine, plan);
    expect(workflowRuns).toEqual([{ seed: 'none' }]);
  });
});
