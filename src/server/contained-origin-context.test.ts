import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// No endpoint is on the lock list in production (bulk-plan-unlocked.test.ts holds that); the
// Mistral API, the endpoint locked before, stands in for one here so the locked path stays tested.
vi.mock('../core/bulk-plan-model-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../core/bulk-plan-model-lock.js')>();
  const { isMistralHost } = await import('../types/models.js');
  return { ...real, bulkPlanLocked: (on: boolean, url: string | undefined): boolean => on && isMistralHost(url) };
});
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { ChatContextRef, ContainedWayOutState } from '../core/chat-context.js';

/**
 * The first run of a chat opened with "Plan in a new chat" names where it came from
 * (`context: { kind: 'contained-origin', id }`). The run route has to hand that reference to
 * the context resolver, which turns it into a fixed sentence; a kind the route does not take is
 * dropped without a word, and the agent would plan without being pointed at a bulk run. With the
 * reference goes the instance's state, so the sentence promises a bulk run only where one can run.
 * On a booted engine, with the resolver watched. The resolver is called before the provider key is
 * checked, so no model is needed.
 */
const seen: ChatContextRef[] = [];
const ways: Array<{ wayOut: ContainedWayOutState | undefined; text: string | null }> = [];
vi.mock('../core/chat-context.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../core/chat-context.js')>();
  return {
    ...orig,
    resolveChatContext: (...args: Parameters<typeof orig.resolveChatContext>) => {
      seen.push(args[1]);
      const text = orig.resolveChatContext(...args);
      if (args[1].kind === 'contained-origin') ways.push({ wayOut: args[3]?.wayOut, text });
      return text;
    },
  };
});

const { LynoxHTTPApi } = await import('./http-api.js');
const { originLineKeys, planLockLineShown } = await import('../../packages/web-ui/src/lib/stores/contained-way-out.js');
const { readContainedView, containedNoticeKeys } = await import('../../packages/web-ui/src/lib/stores/contained-text.js');
const { setContainmentErasureForTests } = await import('../core/containment-erasure.js');
const { reloadConfig } = await import('../core/config.js');

describe('the run route takes a contained-origin context (real engine)', () => {
  // Built at runtime, never a literal: this repo is public and the commit scan looks for keys.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_FEATURE_SHOPIFY_BULK_READ', 'LYNOX_FEATURE_BULK_RUNS', 'MISTRAL_API_KEY'];
  const saved: Record<string, string | undefined> = {};
  let api: InstanceType<typeof LynoxHTTPApi> | undefined;
  let baseUrl: string;
  let dir: string | undefined;

  async function post(path: string, body: Record<string, unknown>, method = 'POST'): Promise<string> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.text();
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-contained-origin-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
    delete process.env['LYNOX_FEATURE_BULK_RUNS'];
    // No provider key reaches a run here; the fetch stub below stays as the second guard.
    delete process.env['MISTRAL_API_KEY'];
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

  async function runWith(context: Record<string, unknown>): Promise<ChatContextRef[]> {
    const { sessionId } = JSON.parse(await post('/api/sessions', {})) as { sessionId: string };
    seen.length = 0;
    await post(`/api/sessions/${sessionId}/run`, { task: 'improve the descriptions', context });
    return [...seen];
  }

  it('hands the reference to the resolver', async () => {
    expect(await runWith({ kind: 'contained-origin', id: 't-old' })).toEqual([{ kind: 'contained-origin', id: 't-old' }]);
  });

  it('drops a kind it does not take, and one without an id', async () => {
    expect(await runWith({ kind: 'contained-elsewhere', id: 't-old' })).toEqual([]);
    expect(await runWith({ kind: 'contained-origin' })).toEqual([]);
  });

  it('hands the instance\'s state along: by default no bulk run is promised', async () => {
    ways.length = 0;
    await runWith({ kind: 'contained-origin', id: 't-old' });
    expect(ways).toHaveLength(1);
    expect(ways[0]!.wayOut).toEqual({ bulkRuns: false, bulkRunsBy: 'config', shopifyBulk: false, managed: false, bulkPlanLocked: false });
    expect(ways[0]!.text).not.toContain('bulk_plan');
    expect(ways[0]!.text).toContain('LYNOX_FEATURE_SHOPIFY_BULK_READ');
  });

  it('promises the bulk run once bulk runs are on and may read a Shopify store', async () => {
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = 'true';
    try {
      JSON.parse(await post('/api/config', { bulk_runs_enabled: true }, 'PUT'));
      ways.length = 0;
      await runWith({ kind: 'contained-origin', id: 't-old' });
      expect(ways[0]!.wayOut).toEqual({ bulkRuns: true, bulkRunsBy: 'config', shopifyBulk: true, managed: false, bulkPlanLocked: false });
      expect(ways[0]!.text).toContain('plan it as a bulk run (bulk_plan)');
    } finally {
      delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
      await post('/api/config', { bulk_runs_enabled: false }, 'PUT');
    }
  });

  it('on a managed instance names the control plane for bulk runs, and the config says what holds', async () => {
    const cfg = async (): Promise<Record<string, unknown>> => {
      const res = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: `Bearer ${SECRET}` } });
      return ((await res.json()) as Record<string, unknown>)['bulk_runs'] as Record<string, unknown>;
    };
    expect((await cfg())['shopify']).toBe(false);
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = 'true';
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    try {
      expect((await cfg())['shopify']).toBe(true);
      ways.length = 0;
      await runWith({ kind: 'contained-origin', id: 't-old' });
      expect(ways[0]!.wayOut).toEqual({ bulkRuns: false, bulkRunsBy: 'control-plane', shopifyBulk: true, managed: true, bulkPlanLocked: false });
      expect(ways[0]!.text).toContain('support@lynox.ai');
    } finally {
      delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
      delete process.env['LYNOX_BILLING_TIER'];
    }
  });

  it('on a pool tier the control plane opened, bulk runs the owner turned off are the owner\'s to turn on, on both sides', async () => {
    const cfg = async (): Promise<Record<string, unknown>> => {
      const res = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: `Bearer ${SECRET}` } });
      return ((await res.json()) as Record<string, unknown>)['bulk_runs'] as Record<string, unknown>;
    };
    // What the line above the input names as the way for bulk runs, read by the UI's own reader.
    const uiOwnerWay = (b: Record<string, unknown>): boolean => {
      const keys = originLineKeys(true, { managed: 'managed', bulk_runs: b });
      expect(keys.includes('contained.way_setting')).not.toBe(keys.includes('contained.way_support'));
      return keys.includes('contained.way_setting');
    };
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = 'true';
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    process.env['LYNOX_FEATURE_BULK_RUNS'] = '1';
    try {
      await post('/api/config', { bulk_runs_enabled: false }, 'PUT');
      ways.length = 0;
      await runWith({ kind: 'contained-origin', id: 't-old' });
      expect(ways[0]!.wayOut).toEqual({ bulkRuns: false, bulkRunsBy: 'config', shopifyBulk: true, managed: true, bulkPlanLocked: false });
      expect(ways[0]!.text).toContain('bulk runs are turned off on this instance');
      expect(ways[0]!.text).not.toContain('support@lynox.ai');
      const opened = await cfg();
      expect(opened['on']).toBe(false);
      expect(uiOwnerWay(opened)).toBe(true);

      // The control plane closes it again: now support is the way, on both sides.
      process.env['LYNOX_FEATURE_BULK_RUNS'] = '';
      ways.length = 0;
      await runWith({ kind: 'contained-origin', id: 't-old' });
      expect(ways[0]!.wayOut?.bulkRunsBy).toBe('control-plane');
      expect(ways[0]!.text).toContain('support@lynox.ai');
      expect(uiOwnerWay(await cfg())).toBe(false);
    } finally {
      delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
      delete process.env['LYNOX_BILLING_TIER'];
      delete process.env['LYNOX_FEATURE_BULK_RUNS'];
      await post('/api/config', { bulk_runs_enabled: false }, 'PUT');
    }
  });

  it('on a chat model that may not plan a bulk run, does not tell it to plan the store change as one', async () => {
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = 'true';
    // Should a run still reach the model after the context is resolved, no request leaves this host.
    const realFetch = globalThis.fetch;
    const outbound: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      outbound.push(new URL(url).host);
      throw new Error('no network in this test');
    }) as typeof fetch;
    try {
      JSON.parse(await post('/api/config', { bulk_runs_enabled: true, provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' }, 'PUT'));
      ways.length = 0;
      await runWith({ kind: 'contained-origin', id: 't-old' });
      expect(ways[0]!.wayOut).toEqual({ bulkRuns: true, bulkRunsBy: 'config', shopifyBulk: true, managed: false, bulkPlanLocked: true });
      expect(ways[0]!.text).not.toContain('bulk_plan');
      expect(ways[0]!.text).not.toMatch(/plan it as a bulk run/);
      expect(ways[0]!.text).toContain('do not read the store with http_request here');
      // Whatever the run sent went to Mistral and was stopped here.
      expect(outbound.every(h => h.endsWith('.mistral.ai'))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
      await post('/api/config', { bulk_runs_enabled: false, provider: 'anthropic', api_base_url: '', openai_model_id: '' }, 'PUT');
    }
  });

  it('the config says what a chat that read a store keeps and where it reports, and the UI reads it', async () => {
    const contained = async (): Promise<unknown> => {
      const res = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: `Bearer ${SECRET}` } });
      return (await res.json()) as unknown;
    };
    const off = await contained();
    expect((off as Record<string, unknown>)['contained']).toEqual({ keeps: false, keyword_way: false, erasure: false, mistral_store: false });
    expect(containedNoticeKeys(readContainedView(true, off))).toEqual({ title: 'contained.notice_title', body: ['contained.notice_body'] });
    const restore = setContainmentErasureForTests(true);
    try {
      const on = await contained();
      expect(((on as Record<string, unknown>)['contained'] as Record<string, unknown>)['erasure']).toBe(true);
      expect(readContainedView(true, on).erasure).toBe(true);
    } finally {
      restore();
    }
  });

  it('the config says when the chat model may not plan a bulk run, and the UI reads the same lines from it', async () => {
    const bulk = async (): Promise<Record<string, unknown>> => {
      const res = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: `Bearer ${SECRET}` } });
      return ((await res.json()) as Record<string, unknown>)['bulk_runs'] as Record<string, unknown>;
    };
    process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'] = 'true';
    try {
      await post('/api/config', { bulk_runs_enabled: true, provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' }, 'PUT');
      const locked = await bulk();
      expect(locked['plan_locked']).toBe(true);
      expect(originLineKeys(true, { bulk_runs: locked })).toEqual(['contained.origin_line_locked', 'contained.origin_line_draft']);
      expect(planLockLineShown(true, { bulk_runs: locked })).toBe(true);
      // Bulk runs off: no lock, today's lines.
      await post('/api/config', { bulk_runs_enabled: false }, 'PUT');
      expect((await bulk())['plan_locked']).toBe(false);
      // Another provider: no lock.
      await post('/api/config', { bulk_runs_enabled: true, provider: 'anthropic', api_base_url: '', openai_model_id: '' }, 'PUT');
      const open = await bulk();
      expect(open['plan_locked']).toBe(false);
      expect(originLineKeys(true, { bulk_runs: open })).toEqual(['contained.origin_line']);
      expect(planLockLineShown(true, { bulk_runs: open })).toBe(false);
    } finally {
      delete process.env['LYNOX_FEATURE_SHOPIFY_BULK_READ'];
      await post('/api/config', { bulk_runs_enabled: false, provider: 'anthropic', api_base_url: '', openai_model_id: '' }, 'PUT');
    }
  });

  it('positive control: an established kind reaches the resolver the same way', async () => {
    expect(await runWith({ kind: 'run', id: 'r-1' })).toEqual([{ kind: 'run', id: 'r-1' }]);
  });
});
