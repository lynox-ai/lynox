import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The boot of `restore-quiet-http.test.ts` without `LYNOX_RESTORE_QUIET`. What the quiet
 * engine keeps off starts here, the customer is let in, and the control plane's erasure routes
 * refuse before they read anything: so the quiet test's absences are the flag's doing.
 */
describe('the same engine without the quiet variable: the positive control (real engine)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ADMIN = `a-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_HTTP_ADMIN_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_VAULT_KEY_SOURCE', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_RESTORE_QUIET', 'LYNOX_FEATURE_INBOUND_WEBHOOKS', 'LYNOX_FEATURE_UNIFIED_INBOX'];
  const saved: Record<string, string | undefined> = {};
  let api: import('./http-api.js').LynoxHTTPApi;
  let quietMod: typeof import('../core/restore-quiet.js');
  let dir: string;
  let base: string;
  // Every request that leaves the process through fetch, the engine's model clients included.
  const outbound: string[] = [];
  let realFetch: typeof fetch;

  const engineOf = (): Record<string, unknown> => (api as unknown as { engine: Record<string, unknown> }).engine;
  const cookie = (): string => {
    const key = createHmac('sha256', 'lynox-session').update(SECRET).digest();
    const payload = `${randomBytes(8).toString('hex')}.${Buffer.from(JSON.stringify({ v: 1, kind: 'owner' }), 'utf8').toString('base64url')}.${String(Math.floor(Date.now() / 1000))}`;
    return `lynox_session=${payload}.${createHmac('sha256', key).update(payload).digest('hex')}`;
  };
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Response> =>
    realFetch(`${base}${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body }) });
  const cp = { authorization: `Bearer ${ADMIN}` };
  const expectQuiet = async (res: Response): Promise<void> => {
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'This instance is being restored and is not available yet.', code: 'restore_quiet' });
    expect(res.headers.getSetCookie()).toEqual([]);
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-restore-quiet-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_HTTP_ADMIN_SECRET'] = ADMIN;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = randomBytes(48).toString('base64');
    delete process.env['LYNOX_VAULT_KEY_SOURCE'];
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'TEST-INSTANCE-1';
    delete process.env['LYNOX_MANAGED_MODE'];
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'http://127.0.0.1:9';
    process.env['LYNOX_FEATURE_INBOUND_WEBHOOKS'] = 'true';
    // On, so the inbox's absence in the quiet boot is the quiet state's doing, not its switch's.
    process.env['LYNOX_FEATURE_UNIFIED_INBOX'] = 'true';
    delete process.env['LYNOX_RESTORE_QUIET'];
    vi.resetModules();
    realFetch = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      outbound.push(String(input instanceof Request ? input.url : input));
      return realFetch(input, init);
    }) as typeof fetch;
    const { reloadConfig } = await import('../core/config.js');
    reloadConfig();
    quietMod = await import('../core/restore-quiet.js');
    const { LynoxHTTPApi } = await import('./http-api.js');
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: import('node:http').Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is not quiet, says so, and lets the customer in', async () => {
    expect(quietMod.restoreQuiet()).toBe(false);
    const res = await call('GET', '/api/admin/restore-quiet', cp);
    expect(await res.json()).toEqual({ quiet: false });
    expect((await call('GET', '/api/config', { authorization: `Bearer ${SECRET}` })).status).toBe(200);
    expect((await call('GET', '/api/config', { cookie: cookie() })).status).toBe(200);
    // A browser gets no restore page from an engine that is not quiet.
    const browser = await call('GET', '/login', { accept: 'text/html,*/*;q=0.8', 'accept-language': 'de' });
    expect(browser.status).not.toBe(503);
    expect(await browser.text()).not.toContain('wiederhergestellt');
  });

  it('refuses the control plane\'s erasure routes before it reads anything', async () => {
    for (const [path, body] of [['/api/admin/connections/erase', '{"connectionId":"conn-1"}'], ['/api/admin/connections/erasure-status', '{"runId":"nope"}'], ['/api/admin/connections/erasure-retry', '{"runId":"nope"}']] as const) {
      const res = await call('POST', path, cp, body);
      expect(res.status).toBe(409);
      expect((await res.json() as { code?: string }).code).toBe('not_restore_quiet');
    }
  });

  it('started what the quiet engine keeps off', () => {
    const e = engineOf();
    expect(e['_workerLoop']).not.toBeNull();
    expect(e['_bulkSweepTimer']).not.toBeNull();
    expect(e['_inboxRuntime']).not.toBeNull();
    expect(e['_mailContext']).not.toBeNull();
    expect(e['_erasureSweepTimer']).not.toBeNull();
  });

  it('builds a model client whose requests are not refused', async () => {
    const { createLLMClient } = await import('../core/llm-client.js');
    const client = createLLMClient({ provider: 'anthropic', apiKey: 'x', apiBaseURL: 'http://127.0.0.1:9' });
    let thrown: unknown = null;
    try { await client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }); } catch (err) { thrown = err; }
    expect(thrown).not.toBeInstanceOf(quietMod.RestoreQuietError);
  });
});
