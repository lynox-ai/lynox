import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';

/**
 * The boot before the owner's decision, through the HTTP API of a booted engine: a managed instance
 * that picked Mistral boots with the Shopify exchange on. The engine leaves the pick, sends nothing
 * to a model, answers `/api/health` with `degraded` (the operator's alert) and tells the page it is
 * held. Only the owner can decide; the decision is stamped with its time and actor, moves the pick
 * once and is answered the same way when it is given again.
 */
const { LynoxHTTPApi } = await import('./http-api.js');
const { reloadConfig } = await import('../core/config.js');
const { _resetVaultKeySource } = await import('../core/vault-key-source.js');
const { createLLMClient } = await import('../core/llm-client.js');
const { PROVIDER_SWITCH_HELD } = await import('../core/exchange-provider-reset.js');
const { PROVIDER_NOT_ON_LIST_REFUSAL } = await import('../core/contained-providers.js');

const MISTRAL = { provider: 'openai', api_base_url: 'https://api.eu.mistral.ai/v1', openai_model_id: 'mistral-large-2512' };

describe('the Shopify exchange on an instance that picked Mistral, before the owner decides (real engine)', () => {
  // Built at runtime, never a literal: this repo is public and the commit scan looks for keys.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const POOL_KEY = `sk-ant-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_VAULT_KEY_SOURCE', 'LYNOX_BILLING_TIER', 'LYNOX_SHOPIFY_EXCHANGE', 'ANTHROPIC_API_KEY', 'MISTRAL_API_KEY', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_DURABLE_MEMORY_ENABLED'];
  const saved: Record<string, string | undefined> = {};
  let api: InstanceType<typeof LynoxHTTPApi> | undefined;
  // A client a caller builds while held and keeps (as the inbox classifier does from boot).
  let kept: ReturnType<typeof createLLMClient> | undefined;
  let baseUrl: string;
  let dir: string;

  async function call(method: string, path: string): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  }
  const stored = (): Record<string, unknown> => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')) as Record<string, unknown>;
  const stampFile = (): string => join(dir, 'provider-consent.json');

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-provider-held-http-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    // A managed tier boots only with a vault key of the delivered form in its environment.
    process.env['LYNOX_VAULT_KEY'] = randomBytes(48).toString('base64');
    delete process.env['LYNOX_VAULT_KEY_SOURCE'];
    _resetVaultKeySource();
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    process.env['LYNOX_SHOPIFY_EXCHANGE'] = '1';
    process.env['ANTHROPIC_API_KEY'] = POOL_KEY;
    delete process.env['MISTRAL_API_KEY'];
    // A managed tier boots with its control plane named; nothing here calls it.
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.example.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'zz-inst';
    // A mandate is let in only with durable knowledge on, as on the fleet.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    writeFileSync(join(dir, 'config.json'), JSON.stringify(MISTRAL));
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
      rmSync(dir, { recursive: true, force: true });
      _resetVaultKeySource();
      reloadConfig();
    }
  });

  it('booted with the pick left as it was, and tells the page it is held', async () => {
    expect(stored()).toEqual(MISTRAL);
    const { status, json } = await call('GET', '/api/config');
    expect(status).toBe(200);
    expect(json['provider_switch_held']).toBe(true);
    expect(json['provider_reset']).toBeNull();
  });

  it('answers /api/health with degraded while held', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(((await res.json()) as Record<string, unknown>)['status']).toBe('degraded');
  });

  it('sends nothing to a model on any wire while held', async () => {
    kept = createLLMClient({ provider: 'anthropic', apiKey: POOL_KEY, apiBaseURL: 'http://127.0.0.1:9' });
    for (const opts of [{ provider: 'anthropic' as const, apiKey: POOL_KEY }, { provider: 'openai' as const, apiBaseURL: MISTRAL.api_base_url, apiKey: 'k', openaiModelId: MISTRAL.openai_model_id }]) {
      const client = createLLMClient(opts);
      expect(() => client.messages.create({ model: 'm', max_tokens: 1, messages: [] }), opts.provider).toThrow(PROVIDER_SWITCH_HELD);
      expect(() => client.beta.messages.stream({ model: 'm', max_tokens: 1, messages: [] }), opts.provider).toThrow(PROVIDER_SWITCH_HELD);
    }
  });

  it('refuses the connection test, which would send a probe with the pool key', async () => {
    const res = await fetch(`${baseUrl}/api/llm/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'anthropic' }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['error']).toBe(PROVIDER_SWITCH_HELD);
    // The page words it for its reader by the code.
    expect(body['code']).toBe('provider_switch_held');
  });

  it('refuses a chat turn before the model, with a code the chat words for its reader, and keeps it with the turn', async () => {
    const engine = (api as unknown as { engine: { createSession: (o: object) => { sessionId: string; run: (t: string) => Promise<string> }; getThreadStore: () => { getMessages: (id: string) => Array<{ role: string; display_only: number; content_json: string }> } | null } }).engine;
    const events: Array<Record<string, unknown>> = [];
    const session = engine.createSession({ onStream: (e: Record<string, unknown>) => { events.push(e); } });
    const said = await session.run('Hallo');
    expect(said).toBe(PROVIDER_SWITCH_HELD);
    expect(events.filter((e) => e['type'] === 'warning')).toEqual([expect.objectContaining({ code: 'run_blocked', reason: 'provider_switch_held', detail: PROVIDER_SWITCH_HELD })]);
    // The turn and its note, display only: nothing of it goes to a model later.
    const kept = engine.getThreadStore()?.getMessages(session.sessionId) ?? [];
    expect(kept.map((m) => [m.role, m.display_only, JSON.parse(m.content_json) as unknown])).toEqual([
      ['user', 1, 'Hallo'],
      ['assistant', 1, { _lynox_note: { code: 'provider_switch_held', detail: PROVIDER_SWITCH_HELD } }],
    ]);
  });

  it('refuses a run from the workflow library, as a trigger start by hand, with a code the page words', async () => {
    const res = await call('POST', '/api/workflows/zz-none/run');
    expect(res.status).toBe(409);
    expect(res.json['error']).toBe(PROVIDER_SWITCH_HELD);
    expect(res.json['code']).toBe('provider_switch_held');
  });

  it('a person with access cannot decide', async () => {
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const mandate = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-HELD',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    if (mandate === undefined) throw new Error('fixture: no mandate cookie');
    const as = (method: string, path: string): Promise<Response> => fetch(`${baseUrl}${path}`, {
      method,
      headers: { cookie: `lynox_session=${mandate}`, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    });
    const read = await as('GET', '/api/config');
    expect(((await read.json()) as Record<string, unknown>)['provider_switch_held']).toBe(true);
    expect((await as('POST', '/api/config/provider-switch/consent')).status).toBe(403);
    expect(existsSync(stampFile())).toBe(false);
    expect(stored()).toEqual(MISTRAL);
  });

  it('the owner decides: stamped with time and actor, the pick moves, no line follows, the hold ends', async () => {
    const res = await call('POST', '/api/config/provider-switch/consent');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, held: false });
    const stamp = JSON.parse(readFileSync(stampFile(), 'utf-8')) as Record<string, unknown>;
    expect(stamp['by']).toBe('owner');
    expect(typeof stamp['at']).toBe('string');
    expect(stored()['provider']).toBe('anthropic');
    expect(stored()['api_base_url']).toBeUndefined();
    expect(existsSync(join(dir, 'provider-reset.json'))).toBe(false);
    const cfg = await call('GET', '/api/config');
    expect(cfg.json['provider_switch_held']).toBe(false);
    expect(cfg.json['provider_reset']).toBeNull();
    const health = await fetch(`${baseUrl}/api/health`);
    expect(((await health.json()) as Record<string, unknown>)['status']).toBe('ok');
    // The control for the library's refusal: the same call now passes the hold and is refused
    // further on, for a workflow that does not exist.
    const run = await call('POST', '/api/workflows/zz-none/run');
    expect(run.status).toBe(400);
    expect(run.json['code']).not.toBe('provider_switch_held');
    expect(run.json['error']).not.toBe(PROVIDER_SWITCH_HELD);
  });

  it('a client kept from the hold is held no longer once the owner decided, without a restart', () => {
    // The kept client now builds the client its options name. Its base is not on the provider list,
    // so that client refuses in its own words, without sending: the request has left the hold.
    expect(() => kept?.messages.create({ model: 'm', max_tokens: 1, messages: [] })).toThrow(PROVIDER_NOT_ON_LIST_REFUSAL);
  });

  it('a second decision changes nothing', async () => {
    const before = readFileSync(stampFile(), 'utf-8');
    const res = await call('POST', '/api/config/provider-switch/consent');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, held: false });
    expect(readFileSync(stampFile(), 'utf-8')).toBe(before);
  });
});
