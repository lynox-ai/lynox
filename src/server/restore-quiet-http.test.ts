import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The quiet state after a restore: a real managed engine booted with
 * `LYNOX_RESTORE_QUIET=true`. It answers the health check and, to the control plane's admin bearer,
 * its quiet list; everything else gets one fixed 503 before any route runs. Nothing that reads or
 * passes on store data starts at boot, and no model request leaves the process. The engine is
 * imported only after the variable is set: it is read once, when its module loads.
 * The same boot without the variable is `restore-quiet-off-http.test.ts` (the positive control).
 */
describe('an engine held quiet after a restore (real engine)', () => {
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
    process.env['LYNOX_RESTORE_QUIET'] = 'true';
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

  it('reads the variable as quiet, and the control plane can see it', async () => {
    expect(quietMod.restoreQuiet()).toBe(true);
    const res = await call('GET', '/api/admin/restore-quiet', cp);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ quiet: true });
  });

  it('answers the health check', async () => {
    expect((await call('GET', '/api/health')).status).toBe(200);
    expect((await call('GET', '/health')).status).toBe(200);
  });

  it('shows a browser opening the instance a sentence in its language, still 503, and keeps the JSON for every other request', async () => {
    const browser = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
    const page = async (res: Response, lang: 'de' | 'en', sentence: string): Promise<void> => {
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('vary')).toBe('Accept, Accept-Language');
      expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'none'; style-src 'sha256-/);
      expect(res.headers.getSetCookie()).toEqual([]);
      const html = await res.text();
      expect(html).toContain(`<html lang="${lang}">`);
      expect(html).toContain(`<p>${sentence}</p>`);
      expect(html).not.toContain('restore_quiet');
    };
    const de = 'Diese Instanz wird gerade wiederhergestellt und ist noch nicht erreichbar. Lade die Seite später neu.';
    const en = 'This instance is being restored and is not available yet. Reload the page later.';
    await page(await call('GET', '/', { accept: browser, 'accept-language': 'de-CH,de;q=0.9,en;q=0.8' }), 'de', de);
    await page(await call('GET', '/login', { accept: browser, 'accept-language': 'en-US,en;q=0.9' }), 'en', en);
    await page(await call('GET', '/', { accept: browser }), 'en', en);
    await page(await call('GET', '/api/config', { accept: 'text/html', 'accept-language': 'de', cookie: cookie() }), 'de', de);
    // Not a page request: data, a wildcard, no Accept, HTML refused by weight, or not a GET.
    await expectQuiet(await call('GET', '/', { accept: 'application/json', 'accept-language': 'de' }));
    await expectQuiet(await call('GET', '/', { accept: '*/*', 'accept-language': 'de' }));
    await expectQuiet(await call('GET', '/', { 'accept-language': 'de' }));
    await expectQuiet(await call('GET', '/', { accept: 'text/html;q=0, application/json', 'accept-language': 'de' }));
    await expectQuiet(await call('POST', '/api/sessions', { accept: browser, 'accept-language': 'de', cookie: cookie() }, '{}'));
    // The health check and the control plane's quiet list are not touched by it.
    expect((await call('GET', '/api/health', { accept: browser })).status).toBe(200);
    expect(await (await call('GET', '/api/admin/restore-quiet', { ...cp, accept: browser })).json()).toEqual({ quiet: true });
  });

  it('refuses every route, and the paths answered before auth, to the customer: a session, the user bearer, or nobody', async () => {
    const routes = api.routeStancesForTesting();
    expect(routes.length).toBeGreaterThan(100);
    const paths = routes.map((r) => ({ method: r.method, path: r.path.replace(/:([A-Za-z_]+)/g, 'x') }));
    // Answered before auth on a normal engine: the web UI, a webhook, both OAuth callbacks, CORS.
    paths.push({ method: 'GET', path: '/' }, { method: 'GET', path: '/login' }, { method: 'POST', path: `/api/webhooks/${'a'.repeat(32)}` },
      { method: 'GET', path: '/api/google/callback' }, { method: 'GET', path: '/api/profiles/oauth/callback' }, { method: 'OPTIONS', path: '/api/sessions' });
    for (const who of [{ authorization: `Bearer ${SECRET}` }, { cookie: cookie() }, {}]) {
      for (const p of paths) {
        const res = await call(p.method, p.path, who, p.method === 'GET' || p.method === 'OPTIONS' ? undefined : '{}');
        if (res.status !== 503) throw new Error(`${p.method} ${p.path} answered ${String(res.status)} with ${JSON.stringify(Object.keys(who))}`);
        await expectQuiet(res);
      }
    }
  }, 120_000);

  it('lets the control plane reach its quiet list only: the data export and the Google routes among the refused', async () => {
    const cpRoutes = api.routeStancesForTesting().filter((r) => r.cpAdmin).map((r) => `${r.method} ${r.path}`);
    // An exact set: every entry is a registered control-plane route, none is a typo.
    for (const key of quietMod.RESTORE_QUIET_ROUTES) expect(cpRoutes).toContain(key);
    const refused = cpRoutes.filter((k) => !quietMod.RESTORE_QUIET_ROUTES.has(k));
    expect(refused).toEqual(expect.arrayContaining(['GET /api/export', 'GET /api/admin/google/status', 'POST /api/admin/google/revoke']));
    for (const key of refused) {
      const [method, path] = key.split(' ') as [string, string];
      await expectQuiet(await call(method, path, cp, method === 'GET' ? undefined : '{}'));
    }
    // A wrong bearer on a quiet route: the same answer, no 401.
    await expectQuiet(await call('GET', '/api/admin/restore-quiet', { authorization: 'Bearer nope' }));
  });

  it('runs the erasure routes for the control plane: the id checked, then the erasure itself decides', async () => {
    const bad = await call('POST', '/api/admin/connections/erase', cp, '{"connectionId":""}');
    expect(bad.status).toBe(400);
    // Reached the erasure: refused by its own switch, which is off in this build.
    const erase = await call('POST', '/api/admin/connections/erase', cp, '{"connectionId":"conn-1"}');
    expect(erase.status).toBe(409);
    expect((await erase.json() as { code?: string }).code).toBe('store_erasure_off');
    expect((await call('POST', '/api/admin/connections/erasure-status', cp, '{"runId":"nope"}')).status).toBe(404);
    expect((await call('POST', '/api/admin/connections/erasure-retry', cp, '{"runId":"nope"}')).status).toBe(404);
  });

  it('records who started an erasure in the trail, and retries or reads only the run it is given', async () => {
    const e = engineOf() as unknown as { getEngineDb: () => { getDb: () => import('better-sqlite3').Database }; getAuditLog: () => unknown };
    const db = e.getEngineDb().getDb();
    const trail = (): Array<{ action: string; target: string | null; phase: string }> =>
      ((e.getAuditLog() as { db: import('better-sqlite3').Database }).db.prepare("SELECT action, target, phase FROM audit_log WHERE actor_kind = 'cp-admin' ORDER BY id").all()) as Array<{ action: string; target: string | null; phase: string }>;
    const at = new Date().toISOString();
    const seed = (id: string, conn: string, state: 'running' | 'failed' | 'done'): void => {
      db.prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, ?, ?, ?, ?)")
        .run(id, conn, state, state === 'failed' ? 'threads' : null, at, at);
    };
    // One run per connection, as the table keeps it.
    seed('run-failed', 'conn-run', 'failed');
    seed('run-done', 'conn-done', 'done');
    seed('run-running', 'conn-running', 'running');
    const before = trail().length;

    // The erase call's outcome row names the connection and what came of it.
    await call('POST', '/api/admin/connections/erase', cp, '{"connectionId":"conn-1"}');
    const eraseRows = trail().slice(before).filter((r) => r.action.startsWith('POST /api/admin/connections/erase'));
    expect(eraseRows.map((r) => r.target)).toEqual(['connectionId conn-1', 'connectionId conn-1 -> store_erasure_off']);

    // With the erasure switched on, the three outcomes that name a run each keep their own word:
    // only `erasure` says this call started the run. The erasure's own answer is stubbed, so the
    // route's mapping is what is read here; the longest id the route takes keeps its outcome whole,
    // the longest word with a run id as long as the engine's included.
    const { setContainmentErasureForTests } = await import('../core/containment-erasure.js');
    const erasure = (engineOf() as unknown as { getToolContext: () => { containmentErasure: { begin: (id: string) => unknown } } }).getToolContext().containmentErasure;
    const longId = `c${'x'.repeat(199)}`;
    const restoreSwitch = setContainmentErasureForTests(true);
    const begin = vi.spyOn(erasure, 'begin')
      .mockReturnValueOnce({ kind: 'started', id: 'run-new' })
      .mockReturnValueOnce({ kind: 'existing', id: 'run-new' })
      .mockReturnValueOnce({ kind: 'unreadable', id: '00000000-0000-4000-8000-000000000009' });
    try {
      const mark = trail().length;
      const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
      for (const conn of [longId, longId, longId]) {
        const res = await call('POST', '/api/admin/connections/erase', cp, JSON.stringify({ connectionId: conn }));
        answers.push({ status: res.status, body: await res.json() as Record<string, unknown> });
      }
      expect(answers.map((a) => a.status)).toEqual([202, 202, 409]);
      expect(answers.map((a) => a.body['erasureId'])).toEqual(['run-new', 'run-new', '00000000-0000-4000-8000-000000000009']);
      const outcomes = trail().slice(mark).filter((r) => r.action.startsWith('POST /api/admin/connections/erase') && r.target?.includes(' -> ')).map((r) => r.target);
      expect(outcomes).toEqual([`connectionId ${longId} -> erasure run-new`, `connectionId ${longId} -> existing run-new`, `connectionId ${longId} -> store_unreadable 00000000-0000-4000-8000-000000000009`]);
    } finally {
      begin.mockRestore();
      restoreSwitch();
    }

    // A retry takes the run's own connection: a foreign one in the body changes nothing.
    const retried = await call('POST', '/api/admin/connections/erasure-retry', cp, '{"runId":"run-failed","connectionId":"conn-foreign"}');
    expect(retried.status).toBe(202);
    expect(db.prepare("SELECT count(*) AS n FROM containment_erasures WHERE connection_id = 'conn-foreign'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT connection_id FROM containment_erasures WHERE id = 'run-failed'").get()).toEqual({ connection_id: 'conn-run' });
    // Neither a finished nor a running run starts again.
    for (const id of ['run-done', 'run-running']) {
      const res = await call('POST', '/api/admin/connections/erasure-retry', cp, JSON.stringify({ runId: id }));
      expect(res.status).toBe(409);
    }
    // An unknown run: a fixed text that does not echo the id.
    const unknown = await call('POST', '/api/admin/connections/erasure-status', cp, '{"runId":"run-zz-unknown"}');
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).not.toContain('run-zz-unknown');
    // The status of one run: states, counts and times.
    const status = await call('POST', '/api/admin/connections/erasure-status', cp, '{"runId":"run-done"}');
    expect(status.status).toBe(200);
    expect(Object.keys(await status.json() as object).sort()).toEqual(['attempts', 'blockingInVault', 'connectionId', 'doneAt', 'failedStep', 'id', 'markedAt', 'phase', 'state', 'steps']);
    // Every status and retry call left its run id in the trail.
    const targets = trail().slice(before).map((r) => r.target);
    for (const id of ['run-failed', 'run-done', 'run-running', 'run-zz-unknown']) expect(targets).toContain(`runId ${id}`);
  });

  it('does not charge the refused requests to the limiter', async () => {
    for (let i = 0; i < 620; i++) await call('GET', '/api/config', { authorization: `Bearer ${SECRET}` });
    expect((await call('GET', '/api/admin/restore-quiet', cp)).status).toBe(200);
  }, 120_000);

  it('started nothing that reads or passes on store data, and kept the erasure sweep', () => {
    const e = engineOf();
    expect(e['_workerLoop']).toBeNull();
    expect(e['_bulkSweepTimer']).toBeNull();
    expect(e['_approvalSweepTimer']).toBeNull();
    expect(e['_approvalExecutorTimer']).toBeNull();
    expect(e['_mailContext']).toBeNull();
    expect(e['_scheduledSendPoller']).toBeNull();
    expect(e['_inboxRuntime']).toBeNull();
    expect(e['_erasureSweepTimer']).not.toBeNull();
  });

  it('refuses a run and every model request before any provider call', async () => {
    const before = outbound.length;
    const engine = engineOf() as unknown as { createSession: () => { run: (t: string) => Promise<string> } };
    await expect(engine.createSession().run('hello')).rejects.toBeInstanceOf(quietMod.RestoreQuietError);
    const { createLLMClient } = await import('../core/llm-client.js');
    const client = createLLMClient({ provider: 'anthropic', apiKey: 'x' });
    expect(() => client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] })).toThrow(quietMod.RestoreQuietError);
    expect(() => client.beta.messages.stream({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] })).toThrow(quietMod.RestoreQuietError);
    const { Agent } = await import('../core/agent.js');
    await expect(Agent.prototype.send.call({} as never, 'hi')).rejects.toBeInstanceOf(quietMod.RestoreQuietError);
    expect(outbound.slice(before).filter((u) => !u.startsWith(base))).toEqual([]);
  });
});
