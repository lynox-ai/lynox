import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { DataStore } from '../core/data-store.js';
import { corruptOverHttp, hiddenOverHttp, STAMPED_TABLES_EXPORT_NOTE } from '../core/stamp-read-rule.js';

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

  it('the owner\'s export leaves the stamped table out and says why', async () => {
    const res = await get('/api/export');
    expect(res.status).toBe(200);
    const dump = (await res.json()) as { datastore?: Record<string, unknown[]>; datastore_left_out?: { tables: number; reason: string } };
    expect(Object.keys(dump.datastore ?? {})).toContain('clean_list');
    expect(Object.keys(dump.datastore ?? {})).not.toContain('shop_report');
    expect(dump.datastore_left_out).toEqual({ tables: 1, reason: STAMPED_TABLES_EXPORT_NOTE });
    expect(JSON.stringify(dump)).not.toMatch(/shop_report-1/);
  });

  it('the export leaves out a table stamped while it was being walked', async () => {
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
      const dump = (await (await get('/api/export')).json()) as { datastore?: Record<string, unknown[]>; datastore_left_out?: { tables: number } };
      expect(walked).toBe(true);
      expect(Object.keys(dump.datastore ?? {})).not.toContain('clean_list');
      expect(dump.datastore_left_out?.tables).toBe(2);
      expect(JSON.stringify(dump)).not.toMatch(/clean_list-1/);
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
        datastore_may_be_incomplete?: boolean; datastore_left_out?: { tables: number };
      };
      expect(dump.contacts).toEqual([]);
      expect(dump.contacts_may_be_incomplete).toBe(true);
      expect(Object.keys(dump.datastore ?? {})).toContain('clean_list');
      // Left out are the stamped tables (shop_report) only; the CRM table counts as unread.
      expect(dump.datastore_left_out?.tables).toBe(1);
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
        datastore?: Record<string, unknown[]>; datastore_may_be_incomplete?: boolean; datastore_left_out?: { tables: number };
      };
      expect(dump.datastore).toHaveProperty('people', []);
      expect(dump.datastore_may_be_incomplete).toBe(true);
      expect(dump.datastore_left_out?.tables).toBe(1);
      expect(JSON.stringify(dump)).not.toMatch(/people-1/);
    } finally {
      db.prepare('DELETE FROM collection_stamps WHERE collection = ?').run('people');
      ds.dropCollection('people', OWNER);
    }
  });
});
