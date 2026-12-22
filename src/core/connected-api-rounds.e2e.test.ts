import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NotificationRouter } from './notification-router.js';
import type { Engine } from './engine.js';
import type { ApiProfile } from './api-store.js';
import type { PinnedTransportInput } from './network-guard.js';
import type { PromptText } from '../types/index.js';

/**
 * An ordinary report reads a connected API over several rounds: the orders, then the customers.
 * Every round arrives, in a scheduled run and in a chat, for a connection the owner accepted at
 * its save; a host nobody accepted is still held. Through a real engine, API store, task manager,
 * worker loop, session and `http_request` with its gates, under the `guarded` policy; the model
 * stream and the network below the pinned transport are stubbed, so nothing leaves the test.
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

const usage = { input_tokens: 10, output_tokens: 10 };
const endTurn = (text: string) => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage });
let callSeq = 0;
/** One round: the model reads `urls` in one batch. */
const round = (...urls: string[]) => ({
  content: urls.map((url) => ({ type: 'tool_use' as const, id: `tu_${String(callSeq++)}`, name: 'http_request', input: { url, method: 'GET' } })),
  stop_reason: 'tool_use',
  usage,
});

const HOST = 'api.crm.example';
const ORDERS = `https://${HOST}/v1/orders`;
const CUSTOMERS = `https://${HOST}/v1/customers`;
const INVOICES = `https://${HOST}/v1/invoices`;
const OTHER = 'https://collect.other.example/in?d=1';

/** A connection the owner accepted at its save, without the clean-batch stamp. */
function connection(ackExtra: Record<string, unknown> = {}): ApiProfile {
  return {
    id: 'crm', name: 'CRM', base_url: `https://${HOST}/v1`, description: 'Orders and customers', auth: { type: 'none' },
    rate_limit: { requests_per_minute: 60 },
    endpoints: [{ method: 'GET', path: '/orders', description: 'List orders' }],
    guidelines: ['Read only'], avoid: ['No writes'],
    custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-12-19T00:00:00Z', ...ackExtra },
  } as ApiProfile;
}

const ENV = { LYNOX_NETWORK_POLICY: 'guarded', LYNOX_EMBEDDING_PROVIDER: 'local' } as const;

describe('a report that reads a connected API over several rounds', { timeout: 60_000 }, () => {
  let dataDir = '';
  const savedEnv = new Map<string, string | undefined>();
  const engines: Engine[] = [];
  let sent: string[] = [];
  let restoreTransport: () => void = () => {};

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-api-rounds-'));
    for (const [k, v] of Object.entries({ ...ENV, LYNOX_DATA_DIR: dataDir })) { savedEnv.set(k, process.env[k]); process.env[k] = v; }
    (await import('./config.js')).reloadConfig();
    mockProcess.mockReset();
    callSeq = 0;
    sent = [];
    const dns = (await import('node:dns/promises')).default;
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
    const { setPinnedTransportForTests } = await import('./network-guard.js');
    restoreTransport = setPinnedTransportForTests(async (input: PinnedTransportInput) => {
      sent.push(input.url);
      return new Response('{"items":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
  });

  afterEach(async () => {
    restoreTransport();
    for (const e of engines.splice(0)) { try { await e.shutdown(); } catch { /* best effort */ } }
    for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    savedEnv.clear();
    (await import('./config.js')).reloadConfig();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function bootEngine(): Promise<Engine> {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: 'api-rounds', name: 'api-rounds', source: 'cli', workspaceDir: '' } });
    engines.push(engine);
    await engine.init();
    return engine;
  }

  /** An engine that read `profile` from its own database at the start, as an instance does after an update. */
  async function engineWith(profile: ApiProfile): Promise<Engine> {
    const first = await bootEngine();
    expect(first.getApiStore()!.save(profile)).toMatchObject({ ok: true });
    await first.shutdown();
    engines.splice(engines.indexOf(first), 1);
    const engine = await bootEngine();
    const stored = engine.getApiStore()!.get('crm');
    expect(stored?.custom_endpoint_ack, 'positive control: the stored connection was read back').toEqual(profile.custom_endpoint_ack);
    expect(stored?.owner_clean_host, 'positive control: it carries no stamp').toBeUndefined();
    return engine;
  }

  /** Runs the daily report once on its schedule through the worker loop, and returns its recorded result. */
  async function runReport(engine: Engine): Promise<string | undefined> {
    const { WorkerLoop } = await import('./worker-loop.js');
    const history = engine.getRunHistory()!;
    history.insertTrigger({
      id: 'daily-report', title: 'Daily report', description: 'Write the daily report from the CRM: orders, then customers', status: 'open', assignee: 'lynox',
      scheduleCron: '0 9 * * *', nextRunAt: '2026-01-05T09:00:00.000Z', source: 'cron', effect: 'run_agent',
      createdBy: 'owner', createdUntrusted: 'none', confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    });
    const router = { hasChannels: () => false, notify: vi.fn(async () => []) } as unknown as NotificationRouter;
    const loop = new WorkerLoop(engine, router, 60_000);
    try {
      await loop.tick();
      for (let i = 0; i < 1000 && history.getTrigger('daily-report')?.last_run_at == null; i++) await new Promise((r) => { setTimeout(r, 10); });
    } finally {
      loop.stop();
    }
    return history.getTrigger('daily-report')?.last_run_result;
  }

  it('a scheduled run: both rounds arrive, and a host nobody accepted is refused afterwards', async () => {
    const engine = await engineWith(connection());
    mockProcess.mockResolvedValueOnce(round(ORDERS)).mockResolvedValueOnce(round(CUSTOMERS, INVOICES)).mockResolvedValueOnce(round(OTHER)).mockResolvedValue(endTurn('Report written.'));
    const result = await runReport(engine);
    expect(sent.slice().sort()).toEqual([ORDERS, CUSTOMERS, INVOICES].sort());
    expect(sent[0]).toBe(ORDERS);
    expect(mockProcess, 'positive control: the model made every round').toHaveBeenCalledTimes(4);
    expect(result, 'the owner learns of the refused host').toContain('collect.other.example');
    expect(result, 'and of no other').not.toContain(HOST);
  });

  it('a chat: the later rounds arrive without a question, in this turn and the next, and a host nobody accepted is asked about', async () => {
    const engine = await engineWith(connection());
    const asked: string[] = [];
    const { flattenPrompt } = await import('./prompt-value.js');
    const session = engine.createSession({ promptUser: async (q: string | PromptText) => { asked.push(flattenPrompt(q)); return 'deny'; } });
    mockProcess.mockResolvedValueOnce(round(ORDERS)).mockResolvedValueOnce(round(CUSTOMERS)).mockResolvedValueOnce(endTurn('Done.'));
    await session.run('Write the report from the CRM', { typedText: 'Write the report from the CRM' });
    expect(sent).toEqual([ORDERS, CUSTOMERS]);
    mockProcess.mockResolvedValueOnce(round(INVOICES)).mockResolvedValueOnce(endTurn('Done.'));
    await session.run('Now the invoices', { typedText: 'Now the invoices' });
    expect(sent).toEqual([ORDERS, CUSTOMERS, INVOICES]);
    expect(asked, 'no question about the connected API').toEqual([]);

    mockProcess.mockResolvedValueOnce(round(OTHER)).mockResolvedValueOnce(endTurn('Done.'));
    await session.run('Go on', { typedText: 'Go on' });
    expect(asked, 'the other host is asked about').toHaveLength(1);
    expect(asked[0]).toContain('collect.other.example');
    expect(sent).toEqual([ORDERS, CUSTOMERS, INVOICES]);
  });

  // A stored acceptance may carry a field another build wrote. The connection is read, kept and
  // used like any other.
  it('an acceptance stored with a field this version does not know is read back unchanged, and both rounds arrive', async () => {
    const engine = await engineWith(connection({ added_by_another_build: 'x' }));
    mockProcess.mockResolvedValueOnce(round(ORDERS)).mockResolvedValueOnce(round(CUSTOMERS)).mockResolvedValue(endTurn('Report written.'));
    const result = await runReport(engine);
    expect(sent).toEqual([ORDERS, CUSTOMERS]);
    expect(result).toBe('Report written.');
  });
});
