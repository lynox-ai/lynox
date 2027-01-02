/**
 * The control plane's admin reads stamped data as the owner on one route only, the owner's export
 * (`GET /api/export`). Every route it reaches is called here with its bearer, on a managed instance
 * holding a stamped table and a stamped report, down its success path: none but the export answers
 * with either. A route without a success path below, or one that stops early, fails the test.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { DataStore } from '../core/data-store.js';
import type { ArtifactStore } from '../core/artifact-store.js';
import type { KeywordCardStore } from '../core/keyword-cards.js';

describe('the control plane\'s admin and stamped data', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ADMIN = `a-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_HTTP_ADMIN_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];
  const saved: Record<string, string | undefined> = {};
  /** What only the stamped table, the stamped report and the keyword card hold. */
  const STAMPED = /shop_report|abcdef12|Sales by product|Shop report|zzcardform/;
  /** The keyword card's one catalog form. */
  const CARD_FORM = 'zzcardform lampe';
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;

  interface EngineView { getDataStore: () => DataStore | null; getArtifactStore: () => ArtifactStore | null; getKeywordCardStore: () => KeywordCardStore | null }
  const engineOf = (): EngineView => (api as unknown as { engine: EngineView }).engine;
  const call = (token: string, method: string, path: string, body: unknown = {}): Promise<Response> => fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-lynox-cp-request': randomBytes(16).toString('hex') },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
  /**
   * Each route the control plane reaches, with the request that takes it down its success path
   * and what that path answers: the status, and a part of the body only that path writes.
   */
  const SUCCESS: Readonly<Record<string, { body?: unknown; status: number; marker: string }>> = {
    'GET /api/export': { status: 200, marker: '"datastore_from_store_connections"' },
    'GET /api/admin/workspace/status': { status: 200, marker: '"workspace_root_mode"' },
    'GET /api/admin/google/status': { status: 200, marker: '"available":true' },
    'POST /api/admin/google/revoke': { body: { delete_drive_backups: false }, status: 200, marker: '"ok":true' },
    'POST /api/admin/mandates/revoke': { body: { revoked_mandate_ids: [] }, status: 200, marker: '"newly_revoked":0' },
    'POST /api/admin/owner-sessions/end': { body: {}, status: 200, marker: '"ended":true' },
    'GET /api/admin/store-erasure/files': { status: 200, marker: '"open_runs":' },
    // The quiet state after a restore: on an instance that is not held quiet, these answer their refusal and read nothing.
    'GET /api/admin/restore-quiet': { status: 200, marker: '"quiet":false' },
    'POST /api/admin/connections/erase': { body: { connectionId: 'conn-1' }, status: 409, marker: '"not_restore_quiet"' },
    'POST /api/admin/connections/erasure-status': { body: { runId: 'e-1' }, status: 409, marker: '"not_restore_quiet"' },
    'POST /api/admin/connections/erasure-retry': { body: { runId: 'e-1' }, status: 409, marker: '"not_restore_quiet"' },
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-cp-stamped-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_HTTP_ADMIN_SECRET'] = ADMIN;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    // A stamped report as the stamped root holds it, there before the engine opens its store.
    const contained = join(dir, 'artifacts-contained');
    mkdirSync(contained, { recursive: true });
    writeFileSync(join(contained, 'abcdef12.html'), '# Sales by product');
    writeFileSync(join(contained, 'index.json'), JSON.stringify([{ id: 'abcdef12', title: 'Shop report', type: 'markdown', version: 1, createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', threadId: 'shop-chat', stamp: [{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }] }]));
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    // Managed from here on: the bearer's scope is read per request, and a managed boot would want
    // the platform's vault key delivery, which is no part of what is checked here.
    process.env['LYNOX_BILLING_TIER'] = 'managed';

    const ds = engineOf().getDataStore();
    if (ds === null) throw new Error('fixture: no data store');
    ds.createCollection({ name: 'shop_report', scope: { type: 'global', id: '' }, columns: [{ name: 'sku', type: 'string' }], uniqueKey: ['sku'] }, { kind: 'owner' });
    ds.insertRecords({ collection: 'shop_report', records: [{ sku: 'shop_report-1' }], stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
    (ds as unknown as { db: Database.Database }).db
      .prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)')
      .run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }]));
    // A chat that read from the store, and one that did not.
    const engineAny = (api as unknown as { engine: { getThreadStore: () => { createThread: (id: string, o: { title: string }) => unknown; appendMessages: (id: string, m: unknown[], seq: number) => unknown } | null; getToolContext: () => { containment?: { contain: (c: { kind: 'thread'; id: string }, conn: { kind: string; connectionId: string }, host: string) => void } } } }).engine;
    const threads = engineAny.getThreadStore();
    const containment = engineAny.getToolContext().containment;
    if (threads === null || containment === undefined) throw new Error('fixture: no thread store or containment');
    threads.createThread('shop-chat', { title: 'Shop chat zzshoptitle' });
    threads.appendMessages('shop-chat', [{ role: 'user', content: 'zzshoptext' }], 0);
    containment.contain({ kind: 'thread', id: 'shop-chat' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');
    threads.createThread('plain-chat', { title: 'Plain chat' });
    threads.appendMessages('plain-chat', [{ role: 'user', content: 'zzplaintext' }], 0);
    const cards = engineOf().getKeywordCardStore();
    if (cards === null) throw new Error('fixture: no keyword card store');
    const card = cards.propose('shop-chat', [{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }], { accepted: [{ input: 'Lampe', catalogForm: CARD_FORM }], notInCatalog: [], truncated: null, nothingPublic: false });
    if (!card.ok) throw new Error('fixture: no card');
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

  it('holds a stamped table and a stamped report the owner reads', async () => {
    expect(engineOf().getDataStore()?.stampOf('shop_report')).not.toBeNull();
    expect(engineOf().getArtifactStore()?.stampOf('abcdef12')).not.toBeNull();
    expect(await (await call(SECRET, 'GET', '/api/artifacts')).text()).toContain('abcdef12');
    // The admin bearer is the control plane's here: a route not registered for it is refused.
    expect(await (await call(ADMIN, 'GET', '/api/artifacts')).text()).toContain('The control plane reaches only the routes registered for it');
  });

  it('answers the control plane with neither on any route it reaches, down its success path, but the export', async () => {
    const engine = (api as unknown as { engine: Record<string, unknown> }).engine;
    // A Google connection, so the Google routes run past their "not connected" answer.
    const google = {
      consentSeq: 0, foreignGrant: false,
      isAuthenticated: () => false,
      getAccountInfo: () => ({ scopes: [] }),
      revoke: async () => ({ revokedAtGoogle: true }),
    };
    const spies = [
      vi.spyOn(engine as never, 'getGoogleAuth' as never).mockReturnValue(google as never),
      vi.spyOn(engine as never, 'withGoogleAuthToRevoke' as never).mockImplementation((async (fn: (g: unknown) => Promise<unknown>) => fn(google)) as never),
      vi.spyOn(engine as never, 'recordGoogleRemoval' as never).mockImplementation((() => undefined) as never),
    ];
    try {
      const reached = api.routeStancesForTesting().filter((r) => r.cpAdmin).map((r) => `${r.method} ${r.path}`);
      // Every route has its success path here, and every success path a route.
      expect([...reached].sort()).toEqual(Object.keys(SUCCESS).sort());
      const leaking: string[] = [];
      for (const key of reached) {
        const want = SUCCESS[key]!;
        const [method, path] = key.split(' ') as [string, string];
        const res = await call(ADMIN, method, path, want.body);
        const text = await res.text();
        expect(res.status, `${key}: ${text.slice(0, 200)}`).toBe(want.status);
        expect(text, key).toContain(want.marker);
        if (STAMPED.test(text)) leaking.push(key);
        if (key === 'GET /api/export') {
          expect(text, 'the export carries the stamped rows').toContain('shop_report-1');
          // The keyword cards go only into the owner's archive (`export-archive.ts`), not into this export.
          expect(text, 'the quick export carries no keyword card').not.toContain(CARD_FORM);
        }
      }
      expect(leaking).toEqual(['GET /api/export']);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  /** The export the control plane fetches, with the request id it sends (`undefined`: none). */
  const cpExport = async (requestId: string | undefined): Promise<{ text: string; json: Record<string, unknown> }> => {
    const headers: Record<string, string> = { Authorization: `Bearer ${ADMIN}` };
    if (requestId !== undefined) headers['x-lynox-cp-request'] = requestId;
    const res = await fetch(`${baseUrl}/api/export`, { headers });
    expect(res.status).toBe(200);
    const text = await res.text();
    return { text, json: JSON.parse(text) as Record<string, unknown> };
  };

  it('carries the stamped table and the contained chat for the owner\'s request', async () => {
    const { text, json } = await cpExport(randomBytes(16).toString('hex'));
    expect(text).toContain('shop_report-1');
    expect(text).toContain('zzshoptext');
    expect(text).toContain('zzshoptitle');
    expect(json['withheld_without_owner_request']).toBeUndefined();
  });

  for (const [what, id] of [['no request id', undefined], ['a malformed request id', 'not-an-id']] as const) {
    it(`leaves out the stamped table and the contained chat's content with ${what}, and says so`, async () => {
      const { text, json } = await cpExport(id);
      expect(text).not.toMatch(/shop_report|zzshoptext|zzshoptitle/);
      expect(json['withheld_without_owner_request']).toEqual({ contained_threads: 1, store_tables: 1, note: expect.stringContaining('could not confirm that this copy came from a request you made') });
      // The rest goes out as before.
      expect(text).toContain('zzplaintext');
      const shop = (json['threads'] as Array<{ id: string; contained: boolean; content_withheld?: boolean; messages: unknown[] }>).find((t) => t.id === 'shop-chat');
      expect(shop).toMatchObject({ contained: true, content_withheld: true, messages: [] });
      expect(json['datastore_from_store_connections']).toBeUndefined();
      // Nothing else is short here, so the flags come from what was left out.
      expect([json['threads_may_be_incomplete'], json['datastore_may_be_incomplete']]).toEqual([true, true]);
    });
  }

  it('reads no row of a table stamped before the walk without the owner\'s request, and counts it as withheld, not as unread', async () => {
    const ds = engineOf().getDataStore();
    if (ds === null) throw new Error('fixture: no data store');
    const walk = ds.listRecordsForExport.bind(ds);
    const walked: string[] = [];
    // A walk of the stamped table would fail here: read, it would be counted as unread, not withheld.
    const spy = vi.spyOn(ds, 'listRecordsForExport').mockImplementation(((opts: { collection: string }) => {
      walked.push(opts.collection);
      if (opts.collection === 'shop_report') throw new Error('walk failed');
      return walk(opts as never);
    }) as never);
    const err = vi.spyOn(process.stderr, 'write');
    try {
      const { json } = await cpExport(undefined);
      expect(walked, 'the stamped table is never read without the request').not.toContain('shop_report');
      // Positive control: the walk did run for the other tables.
      expect(walked.length).toBeGreaterThan(0);
      expect(json['withheld_without_owner_request']).toMatchObject({ store_tables: 1 });
      expect(err.mock.calls.some(([line]) => String(line).includes('could not be read and were left out'))).toBe(false);
    } finally {
      spy.mockRestore();
      err.mockRestore();
    }
  });

  it('withholds a table stamped during the walk, one whose stamp cannot be read, one dropped during its walk and a chat whose state cannot be read; a failed walk is counted, never named', async () => {
    const ds = engineOf().getDataStore();
    if (ds === null) throw new Error('fixture: no data store');
    const db = (ds as unknown as { db: Database.Database }).db;
    const names = ['late_list', 'odd_list', 'flaky_list', 'gone_list'];
    const spies: Array<{ mockRestore: () => void }> = [];
    try {
      const make = (name: string, value: string): void => {
        ds.createCollection({ name, scope: { type: 'global', id: '' }, columns: [{ name: 'sku', type: 'string' }], uniqueKey: ['sku'] }, { kind: 'owner' });
        ds.insertRecords({ collection: name, records: [{ sku: value }], stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
      };
      make('late_list', 'zzlaterow');
      make('odd_list', 'zzoddrow');
      make('flaky_list', 'zzflakyrow');
      make('gone_list', 'zzgonerow');
      db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('odd_list', 'not json');
      expect(ds.stampOf('odd_list')).toBe('unreadable');
      const walk = ds.listRecordsForExport.bind(ds);
      const engine = (api as unknown as { engine: { getToolContext: () => { containment?: { threadStates: (ids: readonly string[]) => { contained: Set<string>; unknown: Set<string> } } } } }).engine;
      const containment = engine.getToolContext().containment;
      if (containment === undefined) throw new Error('fixture: no containment');
      const states = containment.threadStates.bind(containment);
      spies.push(
        vi.spyOn(ds, 'listRecordsForExport').mockImplementation(((opts: { collection: string }) => {
          // A stamp lands while the table is walked.
          if (opts.collection === 'late_list') db.prepare('INSERT OR IGNORE INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('late_list', JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }]));
          if (opts.collection === 'flaky_list') throw new Error('walk failed');
          const page = walk(opts as never);
          // The table is dropped after its rows were read, with any stamp it had.
          if (opts.collection === 'gone_list') ds.dropCollection('gone_list', { kind: 'owner' });
          return page;
        }) as never),
        vi.spyOn(containment, 'threadStates').mockImplementation((ids) => {
          const got = states(ids);
          return { contained: got.contained, unknown: new Set([...got.unknown, 'plain-chat']) };
        }),
      );
      const { text, json } = await cpExport(undefined);
      expect(text).not.toMatch(/zzlaterow|zzoddrow|zzgonerow|late_list|odd_list|flaky_list|gone_list|zzplaintext|zzshoptext/);
      expect(json['withheld_without_owner_request']).toMatchObject({ contained_threads: 2, store_tables: 4 });
      expect(json['datastore_from_store_connections']).toBeUndefined();
      expect(json['datastore_may_be_incomplete']).toBe(true);
      expect(json['threads_may_be_incomplete']).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
      for (const name of names) {
        try {
          db.prepare('DELETE FROM collection_stamps WHERE collection = ?').run(name);
          ds.dropCollection(name, { kind: 'owner' });
        } catch { /* already gone */ }
      }
    }
  });
});
