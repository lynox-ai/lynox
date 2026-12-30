import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';
import type { Engine } from '../core/engine.js';
import Database from 'better-sqlite3';

/**
 * The backup plan on a real engine: only the owner's browser session sets it, a token cannot, an
 * instance the hosting provider runs offers none, a `backup_schedule` in the config sets nothing,
 * and the plan's trigger runs in the real worker loop and leaves a backup.
 */
describe('backup plan routes (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_INSTANCE_ID'];

  const withToken = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  /** The owner's browser session, without the token: a request carrying both counts as the token. */
  const asOwner = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        cookie: `lynox_session=${webUiLoginSession(SECRET, null)!.token}`,
        'sec-fetch-site': 'same-origin',
        'Content-Type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const backupRows = (): Array<{ id: string; confirmed_at: string | null }> =>
    engine().getEngineDb()!.getDb().prepare("SELECT id, confirmed_at FROM triggers WHERE effect = 'backup'").all() as Array<{ id: string; confirmed_at: string | null }>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-backup-plan-route-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    mkdirSync(join(dir, 'workspace'), { recursive: true });
    writeFileSync(join(dir, 'workspace', 'a.md'), 'twelve bytes');
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  it('starts with no plan', async () => {
    const res = await asOwner('GET', '/api/backups/schedule');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ managed: false, plan: 'off', confirmed: true, nextRunAt: null });
  });

  it('refuses a token, the owner\'s included, and writes nothing', async () => {
    const res = await withToken('PUT', '/api/backups/schedule', { plan: 'daily' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe('session_only');
    expect(backupRows()).toEqual([]);
  });

  it('refuses a plan that is not off, daily or weekly', async () => {
    for (const plan of ['hourly', '* * * * *', '', null]) {
      expect((await asOwner('PUT', '/api/backups/schedule', { plan })).status).toBe(400);
    }
    expect(backupRows()).toEqual([]);
  });

  it('a backup_schedule written through the config sets no plan', async () => {
    const res = await asOwner('PUT', '/api/config', { backup_schedule: '* * * * *' });
    expect(res.status).toBeLessThan(500);
    expect(backupRows()).toEqual([]);
    expect(((await (await asOwner('GET', '/api/backups/schedule')).json()) as { plan: string }).plan).toBe('off');
  });

  it('the owner\'s session sets the plan, stamped, and the worker loop runs it', async () => {
    const res = await asOwner('PUT', '/api/backups/schedule', { plan: 'daily' });
    expect(res.status).toBe(200);
    const state = await res.json() as { plan: string; confirmed: boolean; nextRunAt: string };
    expect(state).toMatchObject({ managed: false, plan: 'daily', confirmed: true });
    const rows = backupRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.confirmed_at).toBeTruthy();

    const before = ((await (await withToken('GET', '/api/backups')).json()) as { backups: unknown[] }).backups.length;
    engine().getEngineDb()!.getDb().prepare("UPDATE triggers SET next_run_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(rows[0]!.id);
    const loop = (engine() as unknown as { _workerLoop: { tick: () => Promise<void> } | null })._workerLoop;
    expect(loop, 'the server started the worker loop').not.toBeNull();
    await loop!.tick();
    let after = before;
    for (let i = 0; i < 100 && after === before; i++) {
      await new Promise((r) => setTimeout(r, 100));
      after = ((await (await withToken('GET', '/api/backups')).json()) as { backups: unknown[] }).backups.length;
    }
    expect(after).toBe(before + 1);
    // The schedule goes on: the next run is the next 03:00 UTC, not the past.
    const next = engine().getEngineDb()!.getDb().prepare('SELECT next_run_at FROM triggers WHERE id = ?').get(rows[0]!.id) as { next_run_at: string };
    expect(Date.parse(next.next_run_at)).toBeGreaterThan(Date.now());
  }, 60_000);

  it('changing and switching off keeps at most one trigger', async () => {
    expect(((await (await asOwner('PUT', '/api/backups/schedule', { plan: 'weekly' })).json()) as { plan: string }).plan).toBe('weekly');
    expect(backupRows()).toHaveLength(1);
    expect(((await (await asOwner('PUT', '/api/backups/schedule', { plan: 'off' })).json()) as { plan: string }).plan).toBe('off');
    expect(backupRows()).toEqual([]);
  });

  it('the plan\'s trigger cannot be edited or deleted through the task routes', async () => {
    await asOwner('PUT', '/api/backups/schedule', { plan: 'daily' });
    const id = backupRows()[0]!.id;
    expect((await withToken('PATCH', `/api/tasks/${id}`, { scheduleCron: '* * * * *' })).status).toBe(409);
    expect((await withToken('DELETE', `/api/tasks/${id}`)).status).toBe(409);
    expect(backupRows().map((r) => r.id)).toEqual([id]);
    await asOwner('PUT', '/api/backups/schedule', { plan: 'off' });
  });

  it('is the owner\'s alone: a helper\'s session is refused by the route\'s owner-only stance', () => {
    const route = (api as unknown as { routeStancesForTesting: () => Array<{ method: string; path: string; scope: string; stance?: { kind: string } }> })
      .routeStancesForTesting().find((r) => `${r.method} ${r.path}` === 'PUT /api/backups/schedule');
    expect(route?.stance?.kind).toBe('owner-only');
    expect(route?.scope).toBe('user');
  });

  it('with an admin secret set, the owner\'s session still sets the plan, and the admin token does not', async () => {
    const before = process.env['LYNOX_HTTP_ADMIN_SECRET'];
    const ADMIN = `a-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_HTTP_ADMIN_SECRET'] = ADMIN;
    try {
      const byAdminToken = await fetch(`${baseUrl}/api/backups/schedule`, {
        method: 'PUT', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ plan: 'daily' }),
      });
      expect(byAdminToken.status).toBe(403);
      expect(backupRows()).toEqual([]);
      const res = await asOwner('PUT', '/api/backups/schedule', { plan: 'daily' });
      expect(res.status).toBe(200);
      expect(backupRows()).toHaveLength(1);
      expect((await asOwner('PUT', '/api/backups/schedule', { plan: 'off' })).status).toBe(200);
    } finally {
      if (before === undefined) delete process.env['LYNOX_HTTP_ADMIN_SECRET'];
      else process.env['LYNOX_HTTP_ADMIN_SECRET'] = before;
    }
  });

  it('on an instance the hosting provider runs: no plan is offered and none can be set', async () => {
    for (const marker of ['LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE']) {
      process.env[marker] = 'x';
      try {
        expect(await (await asOwner('GET', '/api/backups/schedule')).json()).toEqual({ managed: true });
        expect((await asOwner('PUT', '/api/backups/schedule', { plan: 'daily' })).status).toBe(403);
        expect(backupRows()).toEqual([]);
      } finally {
        delete process.env[marker];
      }
    }
  });
  // The restore's confirmation asks what the restore would take away for good: the live stamped
  // data, which the safety backup before it leaves out. Gated as the restore is.
  it('the restore preview counts the live stamped collections and keyword cards, and is refused where the restore is', async () => {
    const preview = async (): Promise<unknown> => {
      const res = await withToken('GET', '/api/backups/restore-preview');
      expect(res.status).toBe(200);
      return ((await res.json()) as { live_stamped: unknown }).live_stamped;
    };
    expect(await preview()).toEqual({ tables: 0, cards: 0 });
    engine().getEngineDb()!.getDb().prepare(`INSERT INTO keyword_cards (id, thread_id, stamp_json, state, accepted_json, not_in_catalog_json, created_at)
      VALUES ('card-p', 'shop-chat', '[]', 'proposed', '[]', '[]', '2026-12-26T00:00:00.000Z')`).run();
    const store = new Database(join(dir, 'datastore.db'));
    try {
      store.pragma('busy_timeout = 5000');
      // Stamp records alone, without their collections: the preview counts the records.
      store.pragma('foreign_keys = OFF');
      store.exec('CREATE TABLE IF NOT EXISTS collection_stamps (collection TEXT PRIMARY KEY, stamp_json TEXT NOT NULL)');
      store.prepare("INSERT INTO collection_stamps (collection, stamp_json) VALUES ('shop_a', '[]'), ('shop_b', 'not a stamp')").run();
    } finally {
      store.close();
    }
    try {
      expect(await preview()).toEqual({ tables: 2, cards: 1 });
      process.env['LYNOX_BILLING_TIER'] = 'starter';
      try {
        expect((await withToken('GET', '/api/backups/restore-preview')).status).toBe(403);
      } finally {
        delete process.env['LYNOX_BILLING_TIER'];
      }
    } finally {
      engine().getEngineDb()!.getDb().prepare("DELETE FROM keyword_cards WHERE id = 'card-p'").run();
      const clean = new Database(join(dir, 'datastore.db'));
      try { clean.prepare("DELETE FROM collection_stamps WHERE collection IN ('shop_a', 'shop_b')").run(); } finally { clean.close(); }
    }
  });
});
