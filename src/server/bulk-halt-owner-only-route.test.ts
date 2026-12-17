import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { BULK_HALT_REASONS, BulkLedger } from '../core/bulk-ledger.js';
import { OWNER_PRINCIPAL } from '../core/request-principal.js';
import { BULK_HALT_OWNER_ONLY_KEY, BULK_HALT_OWNER_ONLY_SHOWN, bulkHaltOwnerOnly } from '../core/bulk-notices.js';
import type { EngineDb } from '../core/engine-db.js';
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';

/**
 * A halt whose cause is for the owner alone (`bulkHaltOwnerOnly`) reaches any other reader of the run
 * routes only under its neutral key and sentence, never its cause; the owner reads the cause. Every
 * other halt reads the same for both. On a booted engine; no model is needed.
 */
describe('the run routes give an owner-only halt cause to the owner alone (real engine)', () => {
  // Built at runtime, never a literal: this repo is public and the commit scan looks for keys.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_DURABLE_MEMORY_ENABLED'];
  const saved: Record<string, string | undefined> = {};
  let api: InstanceType<typeof LynoxHTTPApi> | undefined;
  let baseUrl: string;
  let dir: string | undefined;
  const MANDATE = {
    kind: 'mandate' as const, email: 'recipient@example.invalid', display: 'TEST-DISPLAY',
    mandate_id: 'TEST-MANDATE-1', mandate_expires_at: '2100-01-01T00:00:00.000Z',
  };

  type Engine = { getEngineDb: () => EngineDb | null };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const db = (): EngineDb => engine().getEngineDb()!;

  async function call(path: string, init: { method?: string; body?: Record<string, unknown>; cookie?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (init.cookie !== undefined) headers['Cookie'] = `lynox_session=${init.cookie}`;
    else headers['Authorization'] = `Bearer ${SECRET}`;
    return fetch(`${baseUrl}${path}`, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  }
  async function newChat(cookie?: string): Promise<string> {
    const res = await call('/api/sessions', { method: 'POST', body: {}, ...(cookie !== undefined ? { cookie } : {}) });
    const text = await res.text();
    const id = (JSON.parse(text) as { sessionId?: unknown }).sessionId;
    // A chat that was not created would make every check below pass for the wrong reason.
    if (typeof id !== 'string' || id === '') throw new Error(`no chat: ${String(res.status)} ${text}`);
    return id;
  }
  const mandateCookie = (): string => webUiLoginSession(SECRET, MANDATE)!.token;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-halt-owner-only-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    // A mandate signs in only where durable knowledge is on.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    await call('/api/config', { method: 'PUT', body: { bulk_runs_enabled: true } });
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

  type Shown = { id: string; haltReason: string | null; haltKey: string | null };
  /** A run of its own, halted while writing on `reason`, as the halt leaves it in the ledger. */
  async function haltedOn(reason: string): Promise<string> {
    const ledger = new BulkLedger(db(), null);
    const id = ledger.recordDryRun({
      createdBy: await newChat(), principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
    }).id;
    db().getDb().prepare("UPDATE bulk_runs SET phase = 'writing', halt_reason = ? WHERE id = ?").run(reason, id);
    return id;
  }
  const detail = async (id: string, cookie?: string): Promise<Shown> => {
    const res = await call(`/api/bulk/runs/${id}`, cookie !== undefined ? { cookie } : {});
    expect(res.status).toBe(200);
    return (await res.json()) as Shown;
  };
  const listed = async (id: string, cookie?: string): Promise<Shown> => {
    const res = await call('/api/bulk/runs', cookie !== undefined ? { cookie } : {});
    expect(res.status).toBe(200);
    const run = ((await res.json()) as { runs: Shown[] }).runs.find((r) => r.id === id);
    if (run === undefined) throw new Error(`run ${id} not listed`);
    return run;
  };
  const OWNER_ONLY = [
    ['writeFormUnconfirmed', BULK_HALT_REASONS.writeFormUnconfirmed],
    ['targetCollectionChanged', BULK_HALT_REASONS.targetCollectionChanged],
  ] as const;

  it('names exactly the two owner-only causes, under a key no halt reason has', () => {
    expect([...bulkHaltOwnerOnly()].sort()).toEqual(OWNER_ONLY.map(([, text]) => text).sort());
    expect(Object.keys(BULK_HALT_REASONS)).not.toContain(BULK_HALT_OWNER_ONLY_KEY);
    expect(Object.values(BULK_HALT_REASONS)).not.toContain(BULK_HALT_OWNER_ONLY_SHOWN);
  });

  for (const [key, text] of OWNER_ONLY) {
    it(`gives a mandate the neutral key and sentence for ${key}, in the run and in the list, and no part of the cause`, async () => {
      const id = await haltedOn(text);
      for (const shown of [await detail(id, mandateCookie()), await listed(id, mandateCookie())]) {
        expect(shown.haltKey).toBe(BULK_HALT_OWNER_ONLY_KEY);
        expect(shown.haltReason).toBe(BULK_HALT_OWNER_ONLY_SHOWN);
      }
      const raw = JSON.stringify(await detail(id, mandateCookie())) + JSON.stringify(await listed(id, mandateCookie()));
      expect(raw).not.toContain(text);
      expect(raw).not.toContain(`"${key}"`);
    });

    it(`gives the owner the cause of ${key}, in the run and in the list`, async () => {
      const id = await haltedOn(text);
      for (const shown of [await detail(id), await listed(id)]) {
        expect(shown.haltKey).toBe(key);
        expect(shown.haltReason).toBe(text);
      }
    });
  }

  it('gives a mandate every other halt as it gives the owner', async () => {
    const id = await haltedOn(BULK_HALT_REASONS.consentOutdated);
    for (const shown of [await detail(id, mandateCookie()), await listed(id, mandateCookie()), await detail(id), await listed(id)]) {
      expect(shown.haltKey).toBe('consentOutdated');
      expect(shown.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
    }
  });
});
