import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { DataStore } from '../core/data-store.js';
import { ArtifactStore } from '../core/artifact-store.js';
import { corruptOverHttp, hiddenOverHttp, STORE_CONNECTION_EXPORT_NOTE } from '../core/stamp-read-rule.js';

/**
 * The read rule for stamped tables on the routes (`stamp-read-rule.ts`): the owner reads a table
 * holding data read through a store connection; anyone else over HTTP reads as a reader without a
 * chat, so the list leaves it out and a read by name is refused; the owner's data export leaves it
 * out too and says so, since the table goes with its connection.
 */
describe('stamped tables on the HTTP routes', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret
  // scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];
  const COLS = [{ name: 'sku', type: 'string' as const }];
  const OWNER = { kind: 'owner' } as const;
  const ROW = { grants: null, runId: null, writtenBy: null, untrusted: false };

  const dataStoreOf = (): DataStore => {
    const ds = (api as unknown as { engine: { getDataStore: () => DataStore | null } }).engine.getDataStore();
    if (ds === null) throw new Error('fixture: no data store');
    return ds;
  };
  const get = (path: string): Promise<Response> => fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${SECRET}` } });
  const asMandate = (): void => { api.setPrincipalResolverForTesting(() => ({ kind: 'mandate', email: 'ida@example.invalid' })); };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-ds-read-rule-http-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    const ds = dataStoreOf();
    for (const name of ['clean_list', 'shop_report']) {
      ds.createCollection({ name, scope: { type: 'global', id: '' }, columns: COLS, uniqueKey: ['sku'] }, OWNER);
      ds.insertRecords({ collection: name, records: [{ sku: `${name}-1` }], stamp: ROW }, OWNER);
    }
    // The stamp a contained chat's write leaves, set by hand: the routes only read it.
    (ds as unknown as { db: Database.Database }).db
      .prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)')
      .run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }]));
    expect(ds.stampOf('shop_report')).toEqual([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }]);
  }, 120_000);

  afterEach(() => { api.setPrincipalResolverForTesting(() => ({ kind: 'owner' })); });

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

  const names = async (res: Response): Promise<string[]> =>
    ((await res.json()) as { collections: Array<{ name: string }> }).collections.map((c) => c.name).sort();

  it('the owner lists and reads the stamped table', async () => {
    expect(await names(await get('/api/datastore/collections'))).toEqual(['clean_list', 'shop_report']);
    const res = await get('/api/datastore/shop_report');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { rows: Array<{ sku: string }> }).rows.map((r) => r.sku)).toEqual(['shop_report-1']);
  });

  it('a helper does not see the stamped table in the list, and reading it by name answers as for a table that is not there', async () => {
    asMandate();
    expect(await names(await get('/api/datastore/collections'))).toEqual(['clean_list']);
    expect((await get('/api/datastore/clean_list')).status).toBe(200);
    const res = await get('/api/datastore/shop_report');
    const missing = await get('/api/datastore/no_such_table');
    expect(res.status).toBe(404);
    expect(missing.status).toBe(404);
    const body = JSON.stringify(await res.json());
    expect(body).toBe(JSON.stringify(await missing.json()));
    expect(body).toContain(hiddenOverHttp('table'));
    expect(body).not.toMatch(/shop_report|acme|shop-x/);
  });

  it('the owner\'s export carries the stamped table and names it, with what that means for the copy', async () => {
    const res = await get('/api/export');
    expect(res.status).toBe(200);
    const dump = (await res.json()) as { datastore?: Record<string, unknown[]>; datastore_from_store_connections?: { tables: string[]; note: string } };
    expect(Object.keys(dump.datastore ?? {})).toEqual(expect.arrayContaining(['clean_list', 'shop_report']));
    expect(dump.datastore_from_store_connections).toEqual({ tables: ['shop_report'], note: STORE_CONNECTION_EXPORT_NOTE });
    expect(JSON.stringify(dump.datastore?.['shop_report'])).toMatch(/shop_report-1/);
  });

  it('the owner\'s export carries no stamped table once its connection is erased', async () => {
    const ds = dataStoreOf();
    expect(ds.dropStampedFor({ kind: 'api', connectionId: 'shop-x' })).toBe(1);
    try {
      const dump = (await (await get('/api/export')).json()) as { datastore?: Record<string, unknown[]>; datastore_from_store_connections?: unknown };
      expect(Object.keys(dump.datastore ?? {})).toContain('clean_list');
      expect(Object.keys(dump.datastore ?? {})).not.toContain('shop_report');
      expect(dump.datastore_from_store_connections).toBeUndefined();
      expect(JSON.stringify(dump)).not.toMatch(/shop_report-1/);
    } finally {
      // The table the other tests read, as the fixture made it.
      ds.createCollection({ name: 'shop_report', scope: { type: 'global', id: '' }, columns: COLS, uniqueKey: ['sku'] }, OWNER);
      ds.insertRecords({ collection: 'shop_report', records: [{ sku: 'shop_report-1' }], stamp: ROW }, OWNER);
      (ds as unknown as { db: Database.Database }).db
        .prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)')
        .run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }]));
    }
  });

  it('the export log counts a stamped table it could not read, never names it', async () => {
    const ds = dataStoreOf();
    const realWalk = ds.listRecordsForExport.bind(ds);
    const walk = vi.spyOn(ds, 'listRecordsForExport').mockImplementation((p) => {
      if (p.collection === 'shop_report' || p.collection === 'clean_list') throw new Error('disk');
      return realWalk(p);
    });
    const lines: string[] = [];
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
    try {
      const dump = (await (await get('/api/export')).json()) as { datastore_may_be_incomplete?: boolean };
      expect(dump.datastore_may_be_incomplete).toBe(true);
      const line = lines.find((l) => l.includes('truncated or unreadable')) ?? '';
      expect(line).toContain('clean_list');
      expect(line).toContain('1 with data read through a store connection or a stamp that could not be read');
      expect(line).not.toContain('shop_report');
    } finally {
      err.mockRestore();
      walk.mockRestore();
    }
  });

  it('the export names a table stamped while it was being walked', async () => {
    const ds = dataStoreOf();
    const real = ds.stampOf.bind(ds);
    const realWalk = ds.listRecordsForExport.bind(ds);
    let walked = false;
    // clean_list is clean until its rows have been read; every look after that sees it stamped.
    const walk = vi.spyOn(ds, 'listRecordsForExport').mockImplementation((p) => {
      const rows = realWalk(p);
      if (p.collection === 'clean_list') walked = true;
      return rows;
    });
    const spy = vi.spyOn(ds, 'stampOf').mockImplementation((name: string) =>
      name === 'clean_list' && walked ? [{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }] : real(name));
    try {
      const dump = (await (await get('/api/export')).json()) as { datastore?: Record<string, unknown[]>; datastore_from_store_connections?: { tables: string[] } };
      expect(walked).toBe(true);
      expect([...(dump.datastore_from_store_connections?.tables ?? [])].sort()).toEqual(['clean_list', 'shop_report']);
    } finally {
      spy.mockRestore();
      walk.mockRestore();
    }
  });

  it.each([
    ['a stamp row', JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }])],
    ['an unreadable stamp row', '{not json'],
  ])('a CRM table with %s exports empty and marked unread, not as stamped, and the rest still goes out', async (_label, stampJson) => {
    const db = (dataStoreOf() as unknown as { db: Database.Database }).db;
    db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('contacts', stampJson);
    try {
      const res = await get('/api/export');
      expect(res.status).toBe(200);
      const dump = (await res.json()) as {
        contacts?: unknown[]; contacts_may_be_incomplete?: boolean; datastore?: Record<string, unknown[]>;
        datastore_may_be_incomplete?: boolean; datastore_from_store_connections?: { tables: string[] };
      };
      expect(dump.contacts).toEqual([]);
      expect(dump.contacts_may_be_incomplete).toBe(true);
      expect(Object.keys(dump.datastore ?? {})).toContain('clean_list');
      // Named as store connection data is the stamped table (shop_report) only; the CRM table counts as unread.
      expect(dump.datastore_from_store_connections?.tables).toEqual(['shop_report']);
      expect(dump.datastore).toHaveProperty('contacts', []);
      expect(dump.datastore_may_be_incomplete).toBe(true);
    } finally {
      db.prepare('DELETE FROM collection_stamps WHERE collection = ?').run('contacts');
    }
  });

  it('refuses a mandate a CRM-named table with a stamp row openly, which it sees listed, not as a missing table', async () => {
    const ds = dataStoreOf();
    const db = (ds as unknown as { db: Database.Database }).db;
    ds.createCollection({ name: 'people', scope: { type: 'global', id: '' }, columns: COLS, uniqueKey: ['sku'] }, OWNER);
    ds.insertRecords({ collection: 'people', records: [{ sku: 'people-1' }], stamp: ROW }, OWNER);
    db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('people', '{not json');
    asMandate();
    try {
      expect(await names(await get('/api/datastore/collections'))).toContain('people');
      const res = await get('/api/datastore/people');
      expect(res.status).toBe(403);
      const body = JSON.stringify(await res.json());
      expect(body).toContain(corruptOverHttp('table'));
      expect(body).not.toMatch(/people-1/);
      expect((await get('/api/datastore/no_such_table')).status).toBe(404);
    } finally {
      db.prepare('DELETE FROM collection_stamps WHERE collection = ?').run('people');
      ds.dropCollection('people', OWNER);
    }
  });

  it.each([
    ['a stamp row', JSON.stringify([{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }])],
    ['an unreadable stamp row', '{not json'],
  ])('a user table under a CRM name with %s, which the CRM does not walk, exports empty and marked unread', async (_label, stampJson) => {
    const ds = dataStoreOf();
    const db = (ds as unknown as { db: Database.Database }).db;
    ds.createCollection({ name: 'people', scope: { type: 'global', id: '' }, columns: COLS, uniqueKey: ['sku'] }, OWNER);
    ds.insertRecords({ collection: 'people', records: [{ sku: 'people-1' }], stamp: ROW }, OWNER);
    db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('people', stampJson);
    try {
      const dump = (await (await get('/api/export')).json()) as {
        datastore?: Record<string, unknown[]>; datastore_may_be_incomplete?: boolean; datastore_from_store_connections?: { tables: string[] };
      };
      expect(dump.datastore).toHaveProperty('people', []);
      expect(dump.datastore_may_be_incomplete).toBe(true);
      expect(dump.datastore_from_store_connections?.tables).toEqual(['shop_report']);
      expect(JSON.stringify(dump)).not.toMatch(/people-1/);
    } finally {
      db.prepare('DELETE FROM collection_stamps WHERE collection = ?').run('people');
      ds.dropCollection('people', OWNER);
    }
  });

  describe('a stamped report on the artifact routes', () => {
    type EngineWithStore = { _artifactStore: ArtifactStore | null };
    let before: ArtifactStore | null = null;
    beforeAll(() => {
      // A stamped report as the stamped root holds it, read by a store opened on this data dir.
      const contained = join(dir, 'artifacts-contained');
      mkdirSync(contained, { recursive: true });
      writeFileSync(join(contained, 'abcdef12.html'), '# Sales by product');
      writeFileSync(join(contained, 'index.json'), JSON.stringify([{ id: 'abcdef12', title: 'Shop report', type: 'markdown', version: 1, createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', threadId: 'shop-chat', stamp: [{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }] }]));
      const engine = (api as unknown as { engine: EngineWithStore }).engine;
      before = engine._artifactStore;
      engine._artifactStore = new ArtifactStore();
    });
    afterAll(() => { (api as unknown as { engine: EngineWithStore }).engine._artifactStore = before; });

    it('the owner lists and reads it, marked stamped', async () => {
      const list = (await (await get('/api/artifacts')).json()) as { artifacts: Array<{ id: string; stamped?: boolean }> };
      expect(list.artifacts.find((a) => a.id === 'abcdef12')?.stamped).toBe(true);
      const res = await get('/api/artifacts/abcdef12');
      expect(res.status).toBe(200);
      expect(((await res.json()) as { content: string }).content).toBe('# Sales by product');
    });

    it('anyone else gets neither it in the list nor more than a missing id gets', async () => {
      asMandate();
      const list = (await (await get('/api/artifacts')).json()) as { artifacts: Array<{ id: string }> };
      expect(list.artifacts.map((a) => a.id)).not.toContain('abcdef12');
      const res = await get('/api/artifacts/abcdef12');
      const missing = await get('/api/artifacts/00000000');
      expect(res.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(JSON.stringify(await res.json())).toBe(JSON.stringify(await missing.json()));
    });

    it('anyone else cannot delete it, and it is still there for the owner afterwards', async () => {
      asMandate();
      const res = await fetch(`${baseUrl}/api/artifacts/abcdef12`, { method: 'DELETE', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(403);
      // The route's own owner-only refusal, not some other 403 on the way.
      expect(((await res.json()) as { error: string }).error).toBe('Only the owner of this instance can delete an artifact.');
      api.setPrincipalResolverForTesting(() => ({ kind: 'owner' }));
      const read = await get('/api/artifacts/abcdef12');
      expect(read.status).toBe(200);
      expect(((await read.json()) as { content: string }).content).toBe('# Sales by product');
      expect(existsSync(join(dir, 'artifacts-contained', 'abcdef12.html'))).toBe(true);
    });
  });
});
