import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TriggerRecord } from '../types/index.js';
import type { TaskManager } from './task-manager.js';
import type { NotificationRouter } from './notification-router.js';
import type { Engine } from './engine.js';
import type { PinnedTransportInput } from './network-guard.js';

// Booting and shutting down a whole engine runs past vitest's 10 s default on a loaded machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * A watch set up in a chat that had read outside content: nothing reads its page before the owner
 * confirms it, and after the confirmation the page is read. Through a real engine, trigger store,
 * task manager and worker loop; the model stream and the network below the pinned transport are
 * stubbed, so nothing leaves the test and every page read is counted.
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

const WATCHED = 'https://prices.shop.example/list';
const WATCH_ID = 'watch-prices';
const DUE = '2026-01-05T09:00:00.000Z';

describe('a watch set up after outside content, before and after the owner confirms it', { timeout: 60_000 }, () => {
  let dataDir = '';
  let prevDataDir: string | undefined;
  const engines: Engine[] = [];
  let sent: string[] = [];
  let restoreTransport: () => void = () => {};

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-watch-unconfirmed-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
    mockProcess.mockResolvedValue(endTurn('The page lists three prices.'));
    sent = [];
    const dns = (await import('node:dns/promises')).default;
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
    const { setPinnedTransportForTests } = await import('./network-guard.js');
    restoreTransport = setPinnedTransportForTests(async (input: PinnedTransportInput) => {
      sent.push(input.url);
      return new Response('<html><body><p>Prices: 1, 2, 3</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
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
    const engine = new Engine({ model: 'balanced', context: { id: 'watch-unconfirmed', name: 'watch-unconfirmed', source: 'cli', workspaceDir: '' } });
    engines.push(engine);
    await engine.init();
    return engine;
  }

  /** Creates the watch as the chat tool does after outside content: marked, without a stamp. */
  function watchIn(engine: Engine, url = WATCHED, id = WATCH_ID): TriggerRecord {
    const history = engine.getRunHistory()!;
    history.insertTrigger({
      id, title: 'Watch the price list', status: 'open', assignee: 'lynox',
      nextRunAt: DUE, source: 'watch', effect: 'run_agent',
      watchConfig: JSON.stringify({ url, interval_minutes: 60 }),
      createdUntrusted: 'conversation',
    });
    return history.getTrigger(id)!;
  }

  const router = (): NotificationRouter => ({ hasChannels: () => false, notify: vi.fn(async () => []) } as unknown as NotificationRouter);

  /**
   * One tick of a worker loop over the engine's own task manager, which is wrapped only to count:
   * the ids the tick's due list held and the ids it claimed a run lease for. The tick claims the
   * lease of every due trigger before it resolves, so after `await loop.tick()` a trigger it did
   * not claim was not started. With `until`, waits for the started run to end.
   */
  async function tickOnce(engine: Engine, until?: () => boolean): Promise<{ due: string[]; claimed: string[] }> {
    const { WorkerLoop } = await import('./worker-loop.js');
    const real = engine.getTaskManager()!;
    const due: string[] = [];
    const claimed: string[] = [];
    const manager = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'getDueTriggers') {
          return () => { const list = target.getDueTriggers(); due.push(...list.map((t) => t.id)); return list; };
        }
        if (prop === 'claimLease') {
          return (...args: Parameters<TaskManager['claimLease']>) => { claimed.push(args[0]); return target.claimLease(...args); };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const worker = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getTaskManager') return () => manager;
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const loop = new WorkerLoop(worker, router(), 60_000);
    try {
      await loop.tick();
      if (until !== undefined) for (let i = 0; i < 300 && !until(); i++) await new Promise((r) => { setTimeout(r, 10); });
    } finally {
      loop.stop();
    }
    return { due, claimed };
  }

  it('an unconfirmed watch is not due and one tick neither claims nor reads it; once the owner confirms it, it is due and the next tick claims it and reads its page', async () => {
    const engine = await bootEngine();
    const created = watchIn(engine);
    expect(created.confirmed_at ?? null, 'the watch landed without a stamp').toBeNull();
    expect(created.created_untrusted, 'the watch carries the mark of the chat it came from').toBe('conversation');
    const manager = engine.getTaskManager()!;

    expect(manager.getDueTriggers().map((t) => t.id)).not.toContain(WATCH_ID);
    const before = await tickOnce(engine);
    expect(before.due, 'the tick\'s due list left the watch out').not.toContain(WATCH_ID);
    expect(before.claimed, 'the tick claimed no run for the watch').toEqual([]);
    expect(sent, 'no page was read before the confirmation').toEqual([]);
    expect(mockProcess, 'no analysis ran before the confirmation').not.toHaveBeenCalled();

    manager.confirmTrigger(WATCH_ID, undefined, 'owner');
    expect(manager.getDueTriggers().map((t) => t.id)).toContain(WATCH_ID);
    const after = await tickOnce(engine, () => engine.getRunHistory()!.getTrigger(WATCH_ID)?.last_run_status != null);
    expect(after.claimed, 'positive control: the same counting sees the confirmed watch claimed').toEqual([WATCH_ID]);
    expect(sent, 'the confirmed watch read its page once').toEqual([WATCHED]);
  });

  /** Hands `watch` to one tick of a worker loop whose due list does not hold anything back, and
   *  returns what the run recorded. */
  async function dispatchPastDueList(engine: Engine, watch: TriggerRecord): Promise<string[]> {
    const { WorkerLoop } = await import('./worker-loop.js');
    const recorded: string[] = [];
    let dispatched = false;
    // A read path that does not hold the watch back: the worker's own check is all that is left.
    const manager = {
      getDueTriggers: () => (dispatched ? [] : (dispatched = true, [watch])),
      getExpiredWaitingTriggers: () => [], getWaitingTriggers: () => [], getAwaitingConsentUnreminded: () => [],
      endWait: () => false, claimLease: () => 'claimed', renewLease: () => true, releaseLease: () => {},
      getTrigger: (id: string) => (id === watch.id ? watch : undefined),
      recordTaskRun: (_id: string, result: string) => { recorded.push(result); return false; },
      setEnabled: () => true, updateTrigger: () => true, updateWatchConfig: () => true,
    } as unknown as TaskManager;
    const worker = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getTaskManager') return () => manager;
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const loop = new WorkerLoop(worker, router(), 60_000);
    try {
      await loop.tick();
      for (let i = 0; i < 300 && recorded.length === 0; i++) await new Promise((r) => { setTimeout(r, 10); });
    } finally {
      loop.stop();
    }
    return recorded;
  }

  it('an unconfirmed watch handed to the worker past the due list is not polled: its page is not read and the run says it needs the owner\'s confirmation', async () => {
    const engine = await bootEngine();
    const { WORKER_NOTICES } = await import('./worker-notices.js');
    const recorded = await dispatchPastDueList(engine, watchIn(engine));
    expect(sent).toEqual([]);
    expect(mockProcess).not.toHaveBeenCalled();
    expect(recorded).toEqual([WORKER_NOTICES.en.confirmationSkipped]);
  });

  it('control: the same watch, confirmed, handed the same way reads its page', async () => {
    const engine = await bootEngine();
    watchIn(engine);
    const confirmed = engine.getTaskManager()!.confirmTrigger(WATCH_ID, undefined, 'owner')!;
    await dispatchPastDueList(engine, confirmed);
    expect(sent).toEqual([WATCHED]);
  });

  it('what the owner confirms names the watched host, and a watch on another host is a different confirmation', async () => {
    const engine = await bootEngine();
    const { stampSubject, stampExpect } = await import('./plan-stamp.js');
    const watch = watchIn(engine);
    const other = watchIn(engine, 'https://collect.other.example/list', 'watch-other');
    const subject = stampSubject(watch, null);
    expect(subject.source).toBe('watch');
    expect(new URL((JSON.parse(subject.watch ?? '{}') as { url: string }).url).hostname).toBe('prices.shop.example');
    // Same trigger id, other address: the digest the owner's confirm is held to moves with the host.
    const repointed: TriggerRecord = { ...watch, watch_config: other.watch_config };
    expect(stampExpect(repointed, null, [])).not.toBe(stampExpect(watch, null, []));
  });
});
