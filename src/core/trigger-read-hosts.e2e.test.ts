import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TriggerRecord } from '../types/index.js';
import type { TaskManager } from './task-manager.js';
import type { NotificationRouter } from './notification-router.js';
import type { Engine } from './engine.js';
import type { PinnedTransportInput } from './network-guard.js';

/**
 * A scheduled agent run that nobody watches, of a plan set up in a chat that had read outside
 * content: its reads of hosts nobody named are held, and the hosts the owner was shown when
 * stamping the plan are read without asking, for reads only. Through a real engine, session,
 * worker loop and `http_request` with its gates; the model stream and the network below the
 * pinned transport are stubbed, so nothing leaves the test.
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

const endTurn = (text: string) => ({
  content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 },
});
const toolUse = (input: Record<string, unknown>) => ({
  content: [{ type: 'tool_use' as const, id: 'tu_1', name: 'http_request', input }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 10 },
});

const STAMP = '2026-11-01T00:00:00.000Z';

describe('an unattended run of a plan set up after outside content, and the hosts its stamp showed', { timeout: 60_000 }, () => {
  let dataDir = '';
  let prevDataDir: string | undefined;
  const engines: Engine[] = [];
  let sent: string[] = [];
  let restoreTransport: () => void = () => {};

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-read-hosts-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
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
    const engine = new Engine({ model: 'balanced', context: { id: 'read-hosts', name: 'read-hosts', source: 'cli', workspaceDir: '' } });
    engines.push(engine);
    await engine.init();
    return engine;
  }

  /** Inserts the plan into the real store, stamps it (with `hosts` when given) and returns the row. */
  function planIn(engine: Engine, createdUntrusted: string, hosts?: string[]): TriggerRecord {
    const history = engine.getRunHistory()!;
    history.insertTrigger({
      id: 'plan-prices', title: 'Prices', description: 'Read the prices on https://shop.example/prices', status: 'open', assignee: 'lynox',
      scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', source: 'cron', effect: 'run_agent',
      createdBy: 'owner', createdUntrusted, confirmedAt: STAMP, confirmedBy: 'owner',
    });
    if (hosts !== undefined) history.setTriggerConfirmedAt('plan-prices', STAMP, 'owner', undefined, hosts);
    return history.getTrigger('plan-prices')!;
  }

  /** Runs `plan` once through the worker loop, the model making `call` and then ending. */
  async function runOnce(engine: Engine, plan: TriggerRecord, call: Record<string, unknown>): Promise<string> {
    const { WorkerLoop } = await import('./worker-loop.js');
    mockProcess.mockResolvedValueOnce(toolUse(call)).mockResolvedValue(endTurn('Done.'));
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
    expect(mockProcess, 'positive control: the model was asked twice, for the call and after it').toHaveBeenCalledTimes(2);
    return recorded[0]!;
  }

  it('holds a GET to a host nobody named: it is not sent, and the result says so', async () => {
    const engine = await bootEngine();
    const result = await runOnce(engine, planIn(engine, 'conversation'), { url: 'https://other.example/data', method: 'GET' });
    expect(sent).toEqual([]);
    expect(result).toContain('other.example');
  });

  it('control: the same plan set up without outside content sends the same GET', async () => {
    const engine = await bootEngine();
    await runOnce(engine, planIn(engine, 'none'), { url: 'https://other.example/data', method: 'GET' });
    expect(sent).toEqual(['https://other.example/data']);
  });

  it('reads from a host the stamp showed without asking', async () => {
    const engine = await bootEngine();
    await runOnce(engine, planIn(engine, 'conversation', ['shop.example']), { url: 'https://shop.example/prices', method: 'GET' });
    expect(sent).toEqual(['https://shop.example/prices']);
  });

  it('control: without the stamp\'s hosts the same GET is held', async () => {
    const engine = await bootEngine();
    await runOnce(engine, planIn(engine, 'conversation'), { url: 'https://shop.example/prices', method: 'GET' });
    expect(sent).toEqual([]);
  });

  it('holds a GET to a host the stamp did not show', async () => {
    const engine = await bootEngine();
    await runOnce(engine, planIn(engine, 'conversation', ['shop.example']), { url: 'https://other.example/data', method: 'GET' });
    expect(sent).toEqual([]);
  });

  it('holds a POST to a host the stamp showed', async () => {
    const engine = await bootEngine();
    await runOnce(engine, planIn(engine, 'conversation', ['shop.example']), { url: 'https://shop.example/prices', method: 'POST', body: '{"a":1}' });
    expect(sent).toEqual([]);
  });

  it('holds a GET once the stamp the hosts were written with is no longer the one the run was leased with', async () => {
    const engine = await bootEngine();
    const leased = planIn(engine, 'conversation', ['shop.example']);
    // Stamped again since the lease, with the same hosts even: they go with a stamp the run was not leased with.
    engine.getRunHistory()!.setTriggerConfirmedAt('plan-prices', '2026-11-02T00:00:00.000Z', 'owner', undefined, ['shop.example']);
    await runOnce(engine, leased, { url: 'https://shop.example/prices', method: 'GET' });
    expect(sent).toEqual([]);
  });
});

describe('a session run given the stamp\'s hosts', { timeout: 60_000 }, () => {
  let dataDir = '';
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-read-hosts-session-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
    mockProcess.mockResolvedValue(endTurn('Done.'));
  });

  afterEach(async () => {
    if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
    else process.env['LYNOX_DATA_DIR'] = prevDataDir;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('hands them to the agent and to an agent rebuilt for the run, never into the hosts a shell command may reach; the next run without them has none', async () => {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: 'read-hosts-s', name: 'read-hosts-s', source: 'cli', workspaceDir: '' } });
    await engine.init();
    try {
      const session = engine.createSession({ seedTaint: true });
      // The shell's hosts as the agent reads them: the plan's instruction counts as the owner's and
      // names one host, so the reader must be there and read it before its answer counts.
      const shellHosts = (): string[] => {
        const ownerKnown = session.getAgent()?.ownerKnown;
        expect(ownerKnown?.typedHosts, 'positive control: the agent reads the owner\'s typed hosts').toBeTypeOf('function');
        const hosts = ownerKnown!.typedHosts!();
        expect(hosts, 'positive control: the host the owner typed is there').toContain('typed.example');
        return hosts;
      };
      await session.run('read the prices', { triggerId: 'plan-prices', ownerInstruction: 'read the prices on typed.example', confirmedReadHosts: ['shop.example'] });
      expect(session.getAgent()?.confirmedReadHosts?.has('shop.example')).toBe(true);
      expect(shellHosts()).not.toContain('shop.example');
      session._recreateAgent({});
      expect(session.getAgent()?.confirmedReadHosts?.has('shop.example'), 'a rebuilt agent keeps them').toBe(true);
      expect(shellHosts()).not.toContain('shop.example');
      await session.run('thanks');
      expect(session.getAgent()?.confirmedReadHosts).toBeUndefined();
    } finally {
      await engine.shutdown();
    }
  });
});
