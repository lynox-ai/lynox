import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { ThreadStore } from '../core/thread-store.js';
import type { ToolContext } from '../core/tool-context.js';
import { Containment } from '../core/containment.js';

/**
 * The thread routes say whether a chat is contained (`contained`), so the UI can explain why
 * private mode stays on. Read from the same record the refusals read, fail-closed. On a booted
 * engine, because the record has to be wired where the routes look for it.
 */
type Engine = {
  getThreadStore: () => ThreadStore | null;
  getToolContext: () => ToolContext;
  getRunHistory: () => { insertPipelineRun: (p: { id: string; manifestName: string; status: string; manifestJson: string; originThreadId?: string }) => void } | null;
};

/**
 * `GET /api/threads/:id/messages` says whether the documents of the messages it delivers may show
 * in a frame (`frames`), read after the messages: a thread holds store data only once contained,
 * and stays contained. On a booted engine, where the record is wired.
 */
describe('GET /api/threads/:id/messages carries `frames`, read after the messages (real engine)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MANAGED_INSTANCE_ID'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;

  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;

  async function frames(threadId: string): Promise<unknown> {
    const res = await fetch(`${baseUrl}/api/threads/${threadId}/messages`, { headers: { Authorization: `Bearer ${SECRET}` } });
    expect(res.status).toBe(200);
    return ((await res.json()) as Record<string, unknown>)['frames'];
  }

  /** A thread with one exchange, as a chat leaves it. */
  function chat(id: string): void {
    const ts = engine().getThreadStore()!;
    ts.createThread(id, { title: id });
    ts.appendMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'show the page' }] },
      { role: 'assistant', content: [{ type: 'text', text: '```html\n<!DOCTYPE html><p>x</p>\n```' }] },
    ], ts.getNextSeq(id), { message_count: 2 });
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-frames-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    for (const k of ['LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MANAGED_INSTANCE_ID']) delete process.env[k];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  it('`ok` for a chat that read no store, `contained` for one that did', async () => {
    chat('f-free');
    chat('f-shop');
    engine().getToolContext().containment!.contain({ kind: 'thread', id: 'f-shop' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(await frames('f-free')).toBe('ok');
    expect(await frames('f-shop')).toBe('contained');
  });

  it('is read after the messages: a chat contained while they are read is `contained`', async () => {
    chat('f-race');
    const ts = engine().getThreadStore()!;
    const real = ts.getMessages.bind(ts);
    // The store read lands while the messages are being read: what they hold may come from it.
    const spy = vi.spyOn(ts, 'getMessages').mockImplementation((id, opts) => {
      const out = real(id, opts);
      if (id === 'f-race') engine().getToolContext().containment!.contain({ kind: 'thread', id: 'f-race' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
      return out;
    });
    try {
      expect(await frames('f-race')).toBe('contained');
    } finally {
      spy.mockRestore();
    }
  });

  it('`contained` when the record cannot be read', async () => {
    chat('f-unread');
    const ctx = engine().getToolContext();
    const real = ctx.containment;
    ctx.containment = new Containment({ prepare: () => { throw new Error('disk I/O error'); } } as never, null);
    try {
      expect(await frames('f-unread')).toBe('contained');
    } finally {
      ctx.containment = real;
    }
  });

  it('`code` when whether the thread is a run\'s cannot be read', async () => {
    chat('f-history-gone');
    const eng = engine() as unknown as Record<string, unknown>;
    const real = eng['getRunHistory'];
    eng['getRunHistory'] = () => ({ getPipelineRunOrigin: () => { throw new Error('history.db is gone'); } });
    try {
      expect(await frames('f-history-gone')).toBe('code');
    } finally {
      eng['getRunHistory'] = real;
    }
  });

  it('`code` for the threads the engine writes from runs: an escalation, a workflow run\'s questions', async () => {
    chat('escalation-task-1');
    chat('wf-run-1');
    engine().getRunHistory()!.insertPipelineRun({ id: 'wf-run-1', manifestName: 'w', status: 'running', manifestJson: '{}' });
    expect(await frames('escalation-task-1')).toBe('code');
    expect(await frames('wf-run-1')).toBe('code');
    // A run a chat started carries that chat as its origin; its questions are a run's all the same.
    chat('wf-run-2');
    engine().getRunHistory()!.insertPipelineRun({ id: 'wf-run-2', manifestName: 'w', status: 'running', manifestJson: '{}', originThreadId: 'f-origin' });
    expect(await frames('wf-run-2')).toBe('code');
    // CONTROL: a chat beside them.
    chat('f-plain');
    expect(await frames('f-plain')).toBe('ok');
  });
});
