import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { ApiStore } from '../core/api-store.js';
import type { EngineDb } from '../core/engine-db.js';
import { ConnectionStore } from '../core/connection-store.js';
import type { RequestPrincipal } from '../core/request-principal.js';
import { RESTORE_LOCK_FILE } from '../core/restore-lock.js';
import { setContainmentErasureForTests, storeErasureConnDigest, storeErasureFilesStatus } from '../core/containment-erasure.js';
import { STORE_ERASURE_CONN_GOLDEN, STORE_ERASURE_DONE_MAX, type StoreErasureFilesStatus } from '../contract/http.js';

/**
 * The two routes over the profile files from before engine.db, on a real engine of a managed
 * instance: the owner's discard of what the cleanup left (`POST /api/apis/flat-files/discard`), and
 * the control plane's read of whether store erasures wait on those files
 * (`GET /api/admin/store-erasure/files`).
 */
describe('the routes over the profile files from before engine.db (real engine)', () => {
  // Built at run time: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ADMIN = `a-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_HTTP_ADMIN_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_VAULT_KEY_SOURCE', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MIGRATION_TOKEN'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi;
  let dir: string;
  let base: string;
  let restoreSwitch: () => void;
  let resolver: (req: IncomingMessage) => RequestPrincipal;

  const engine = (): { getApiStore: () => ApiStore | null; getEngineDb: () => EngineDb | null; sweepConnectionErasures: () => void } =>
    (api as unknown as { engine: { getApiStore: () => ApiStore | null; getEngineDb: () => EngineDb | null; sweepConnectionErasures: () => void } }).engine;
  const store = (): ApiStore => engine().getApiStore()!;
  const db = (): import('better-sqlite3').Database => engine().getEngineDb()!.getDb();
  const apis = (): string => join(dir, 'apis');
  const owner = (): string => {
    const key = createHmac('sha256', 'lynox-session').update(SECRET).digest();
    const payload = `${randomBytes(8).toString('hex')}.${Buffer.from(JSON.stringify({ v: 1, kind: 'owner' }), 'utf8').toString('base64url')}.${String(Math.floor(Date.now() / 1000))}`;
    return `lynox_session=${payload}.${createHmac('sha256', key).update(payload).digest('hex')}`;
  };
  const discard = (count: unknown, headers: Record<string, string> = { cookie: owner() }): Promise<Response> =>
    fetch(`${base}/api/apis/flat-files/discard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify({ count }),
    });
  const status = (headers: Record<string, string> = { authorization: `Bearer ${ADMIN}` }): Promise<Response> =>
    fetch(`${base}/api/admin/store-erasure/files`, { headers });
  const profile = (id: string): string => JSON.stringify({ id, name: id, base_url: `https://${id}.example/v1`, description: id, auth: { type: 'none' } });
  /** apis/ with `z.json` (unknown id), `bad.json` (no JSON), a directory with a file, and a link to a directory outside. */
  const fourEntries = (): string => {
    mkdirSync(apis(), { recursive: true });
    writeFileSync(join(apis(), 'z.json'), profile('z'));
    writeFileSync(join(apis(), 'bad.json'), '{');
    mkdirSync(join(apis(), 'd'));
    writeFileSync(join(apis(), 'd', 'inner'), 'x');
    const target = mkdtempSync(join(dir, 'outside-'));
    writeFileSync(join(target, 'keep.json'), profile('k'));
    symlinkSync(target, join(apis(), 'l'));
    return target;
  };
  const setImport = (state: 'open' | 'done' | 'lost'): void => {
    db().prepare("INSERT INTO api_flat_import (id, state, changed_at) VALUES (1, ?, '2026-12-01T00:00:00.000Z') ON CONFLICT (id) DO UPDATE SET state = excluded.state").run(state);
  };
  const importState = (): string | undefined => (db().prepare('SELECT state FROM api_flat_import WHERE id = 1').get() as { state: string } | undefined)?.state;
  /** A store erasure row in the state given. */
  const run = (id: string, o: { state: 'running' | 'failed'; failedStep?: string | null; markedAt: string; filesPending?: boolean; released?: boolean; conn?: string }): void => {
    db().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, released_at, sinks_json, deadline)
      VALUES (?, 'api', ?, 'owner_remove', 'vault_purged', 6, ?, ?, ?, ?, ?, '2027-01-30T00:00:00.000Z')`).run(
      id, o.conn ?? `conn-${id}`, o.state, o.failedStep ?? null, o.markedAt, o.released === true ? '2026-12-20T00:00:00.000Z' : null,
      o.filesPending === true ? JSON.stringify({ 'flat-files': { state: 'pending', count: 1, code: 'unrecognised' } }) : '{}',
    );
  };
  /** A finished store erasure, released and done on `doneAt`. */
  const doneRun = (id: string, conn: string, doneAt: string): void => {
    db().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, done_at, sinks_json, deadline)
      VALUES (?, 'api', ?, 'owner_remove', 'released', 7, 'done', '2025-12-01T00:00:00.000Z', ?, ?, '{}', '2027-01-30T00:00:00.000Z')`).run(id, conn, doneAt, doneAt);
  };
  /** Run `fn` as a self-hosted instance. */
  const selfHosted = async (fn: () => Promise<void>): Promise<void> => {
    const tier = process.env['LYNOX_BILLING_TIER'];
    const id = process.env['LYNOX_MANAGED_INSTANCE_ID'];
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
    try { await fn(); } finally {
      if (tier !== undefined) process.env['LYNOX_BILLING_TIER'] = tier;
      if (id !== undefined) process.env['LYNOX_MANAGED_INSTANCE_ID'] = id;
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-flat-files-routes-'));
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
    restoreSwitch = setContainmentErasureForTests(true);
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      api = new LynoxHTTPApi();
      await api.init();
      await api.start(0);
    } finally { stderr.mockRestore(); }
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    resolver = (api as unknown as { _principalResolver: (req: IncomingMessage) => RequestPrincipal })._principalResolver;
  }, 120_000);

  afterEach(() => {
    api.setPrincipalResolverForTesting(resolver);
    rmSync(apis(), { recursive: true, force: true });
    rmSync(join(dir, RESTORE_LOCK_FILE), { force: true });
    db().prepare('DELETE FROM containment_erasures').run();
    db().prepare('DELETE FROM api_flat_import').run();
    store().flatFilesPass();
  });

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      restoreSwitch();
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('lynox.ownerSessionsGeneration')];
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  describe('the owner\'s discard', () => {
    it('with the count shown, every entry goes, a link as the link, the directory too, and lost ends; the target outside stays', async () => {
      const target = fourEntries();
      setImport('lost');
      store().flatFilesPass();
      expect(store().flatFilesLeft()?.count).toBe(4);
      const res = await discard(4);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ removed: 4 });
      expect(existsSync(apis())).toBe(false);
      expect(readdirSync(target)).toEqual(['keep.json']);
      expect(importState()).toBe('done');
    });

    it('with another count nothing goes, and the answer names the entries', async () => {
      fourEntries();
      const res = await discard(3);
      expect(res.status).toBe(409);
      const body = await res.json() as { code: string; count: number; names: string[] };
      expect(body).toMatchObject({ code: 'count_changed', count: 4 });
      expect(body.names.map((n) => JSON.parse(n) as string)).toEqual(['bad.json', 'd', 'l', 'z.json']);
      expect(readdirSync(apis()).length).toBe(4);
    });

    it('under a restore lock nothing goes, and the answer names the lock file', async () => {
      fourEntries();
      writeFileSync(join(dir, RESTORE_LOCK_FILE), 'not a lock');
      const res = await discard(4);
      expect(res.status).toBe(409);
      const body = await res.json() as { code: string; error: string };
      expect(body.code).toBe('restore_lock');
      expect(body.error).toContain(RESTORE_LOCK_FILE);
      expect(readdirSync(apis()).length).toBe(4);
    });

    it('apis/ as a link to a directory outside: refused, the target intact', async () => {
      const target = mkdtempSync(join(dir, 'outside-'));
      writeFileSync(join(target, 'a.json'), profile('a'));
      mkdirSync(join(target, 'sub'));
      symlinkSync(target, apis());
      const res = await discard(2);
      expect(res.status).toBe(409);
      expect((await res.json() as { code: string }).code).toBe('not_a_file');
      expect(readdirSync(target).sort()).toEqual(['a.json', 'sub']);
    });

    it('a mandate and the control plane\'s bearer are refused; on this managed instance so is the user bearer; nothing goes', async () => {
      fourEntries();
      api.setPrincipalResolverForTesting(() => ({ kind: 'mandate', email: 'eva@example.invalid', mandateId: 'grant-1' }));
      expect((await discard(4)).status).toBe(403);
      api.setPrincipalResolverForTesting(resolver);
      expect((await discard(4, { authorization: `Bearer ${ADMIN}` })).status).toBe(403);
      const bearer = await discard(4, { authorization: `Bearer ${SECRET}` });
      expect(bearer.status).toBe(403);
      expect((await bearer.json() as { code: string }).code).toBe('session_required');
      // The instance's migration token, valid, and nothing else: it opens only the migration routes.
      const token = 'b'.repeat(64);
      process.env['LYNOX_MIGRATION_TOKEN'] = token;
      expect((await discard(4, { 'x-migration-token': token })).status).toBe(401);
      expect(readdirSync(apis()).length).toBe(4);
    });

    it('on a self-hosted instance the user bearer discards', async () => {
      fourEntries();
      await selfHosted(async () => {
        const res = await discard(4, { authorization: `Bearer ${SECRET}` });
        expect(res.status).toBe(200);
      });
      expect(existsSync(apis())).toBe(false);
    });

    it('with the import open, the owner\'s view says so, so the confirmation can name the profile files not yet imported', async () => {
      mkdirSync(apis(), { recursive: true });
      writeFileSync(join(apis(), 'valid.json'), profile('valid'));
      writeFileSync(join(apis(), '.lynox-del-000000000000000000000000'), profile('q'));
      setImport('open');
      store().flatFilesPass();
      const page = await (await fetch(`${base}/api/api-profiles`, { headers: { cookie: owner() } })).json() as { flatFilesLeft?: { importOpen: boolean; count: number } };
      expect(page.flatFilesLeft).toMatchObject({ importOpen: true, count: 2 });
      setImport('done');
      store().flatFilesPass();
      const later = await (await fetch(`${base}/api/api-profiles`, { headers: { cookie: owner() } })).json() as { flatFilesLeft?: { importOpen: boolean } };
      expect(later.flatFilesLeft?.importOpen).toBe(false);
    });
  });

  describe('the control plane\'s read', () => {
    it('two runs held at files on different days and one held at the vault: held, from the earlier day, two runs, three open; nothing names a connection, a run or the host', async () => {
      run('r1', { state: 'failed', failedStep: 'files', markedAt: '2026-12-03T10:00:00.000Z' });
      run('r2', { state: 'running', markedAt: '2026-12-01T22:00:00.000Z', filesPending: true });
      run('r3', { state: 'failed', failedStep: 'vault', markedAt: '2026-11-30T08:00:00.000Z' });
      const res = await status();
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ held: true, since: '2026-12-01', runs: 2, open_runs: 3, open_since: '2026-11-30', open_set: '4e7988b29bbe4fd3', left_count: 0, left_code: null, done: [] });
      expect(text).not.toMatch(/conn-|r1|r2|r3|127\.0\.0\.1|localhost/);
    });

    it('a run running with the files sink pending is held; so is one failed at files with no sink', async () => {
      run('a', { state: 'running', markedAt: '2026-12-02T00:00:00.000Z', filesPending: true });
      expect(await (await status()).json()).toMatchObject({ held: true, runs: 1 });
      db().prepare('DELETE FROM containment_erasures').run();
      run('b', { state: 'failed', failedStep: 'files', markedAt: '2026-12-02T00:00:00.000Z' });
      expect(await (await status()).json()).toMatchObject({ held: true, runs: 1 });
    });

    it('only a run failed at the vault: not held, one open, from its day; a released run is not open', async () => {
      run('v', { state: 'failed', failedStep: 'vault', markedAt: '2026-12-05T12:00:00.000Z' });
      expect(await (await status()).json()).toEqual({ held: false, since: null, runs: 0, open_runs: 1, open_since: '2026-12-05', open_set: '0777dafc1646c543', left_count: 0, left_code: null, done: [] });
      db().prepare('DELETE FROM containment_erasures').run();
      run('done', { state: 'failed', failedStep: 'files', markedAt: '2026-12-05T12:00:00.000Z', released: true });
      expect(await (await status()).json()).toEqual({ held: false, since: null, runs: 0, open_runs: 0, open_since: null, open_set: null, left_count: 0, left_code: null, done: [] });
    });

    it('open_set stays for the same open runs and changes when a run is replaced on the same day, opens or ends', async () => {
      const set = async (): Promise<unknown> => ((await (await status()).json()) as Record<string, unknown>)['open_set'];
      run('old', { state: 'failed', failedStep: 'files', markedAt: '2026-12-05T09:00:00.000Z' });
      const first = await set();
      expect(first).toMatch(/^[0-9a-f]{16}$/);
      expect(await set()).toBe(first);
      // Replaced on the same day: count and day stay, the set does not.
      db().prepare('DELETE FROM containment_erasures').run();
      run('new', { state: 'failed', failedStep: 'files', markedAt: '2026-12-05T11:00:00.000Z' });
      expect(await (await status()).json()).toMatchObject({ runs: 1, open_runs: 1, open_since: '2026-12-05' });
      const replaced = await set();
      expect(replaced).toMatch(/^[0-9a-f]{16}$/);
      expect(replaced).not.toBe(first);
      // A second run opens, then ends: the set changes and comes back to the one run's.
      run('more', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z' });
      const two = await set();
      expect(two).not.toBe(replaced);
      db().prepare("UPDATE containment_erasures SET released_at = '2026-12-05T13:00:00.000Z' WHERE id = 'more'").run();
      expect(await set()).toBe(replaced);
      // Ids that only differ in how they split are different sets.
      db().prepare('DELETE FROM containment_erasures').run();
      run('a', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z' });
      run('bc', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z' });
      const split1 = await set();
      db().prepare('DELETE FROM containment_erasures').run();
      run('ab', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z' });
      run('c', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z' });
      expect(await set()).not.toBe(split1);
      // The same runs marked in another order are the same set, digested in id order: the
      // connections sort the other way, so neither insertion order nor an index over them decides.
      db().prepare('DELETE FROM containment_erasures').run();
      run('z', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z', conn: 'conn-a' });
      run('a', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z', conn: 'conn-z' });
      expect(await set()).toBe('06e18e12a487625d');
      db().prepare('DELETE FROM containment_erasures').run();
      run('a', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z', conn: 'conn-z' });
      run('z', { state: 'running', markedAt: '2026-12-05T12:00:00.000Z', conn: 'conn-a' });
      expect(await set()).toBe('06e18e12a487625d');
    });

    it('a read that fails answers 503, never zeros', async () => {
      run('r', { state: 'failed', failedStep: 'files', markedAt: '2026-12-02T00:00:00.000Z' });
      const real = db().prepare.bind(db());
      const spy = vi.spyOn(db(), 'prepare').mockImplementation(((sql: string) => {
        if (sql.includes('FROM containment_erasures')) throw new Error('disk I/O error');
        return real(sql);
      }) as never);
      try {
        const res = await status();
        expect(res.status).toBe(503);
        expect(await res.text()).not.toMatch(/"held"|"runs"/);
      } finally { spy.mockRestore(); }
    });

    it('while the last pass could not record what it left, the read answers 503; the next pass that records ends that', async () => {
      fourEntries();
      store().flatFilesPass();
      expect((await status()).status).toBe(200);
      const write = vi.spyOn(ConnectionStore.prototype, 'setFlatLeft').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
      try {
        store().flatFilesPass();
      } finally { write.mockRestore(); }
      const stale = await status();
      expect(stale.status).toBe(503);
      expect(await stale.text()).not.toMatch(/"held"|"left_count"/);
      store().flatFilesPass();
      expect((await status()).status).toBe(200);
    });

    it('the user bearer and a mandate are refused, no auth is unauthorized', async () => {
      expect((await status({ authorization: `Bearer ${SECRET}` })).status).toBe(403);
      expect((await status({})).status).toBe(401);
      api.setPrincipalResolverForTesting(() => ({ kind: 'mandate', email: 'eva@example.invalid', mandateId: 'grant-1' }));
      expect((await status({ cookie: owner() })).status).toBe(403);
    });

    it('the request writes its control-plane trail', async () => {
      const before = (db().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE actor_kind = 'cp-admin' AND action LIKE 'GET /api/admin/store-erasure/files%'").get() as { n: number }).n;
      expect((await status()).status).toBe(200);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      const after = (db().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE actor_kind = 'cp-admin' AND action LIKE 'GET /api/admin/store-erasure/files%'").get() as { n: number }).n;
      // The attempt and its outcome.
      expect(after).toBe(before + 2);
    });

    it('without a state row it reports no leftover, whatever the pass keeps in memory; after the owner discards, the next sweep resumes the run and it is no longer held', async () => {
      mkdirSync(apis(), { recursive: true });
      writeFileSync(join(apis(), 'notes.txt'), 'my notes');
      store().flatFilesPass();
      expect(store().flatFilesLeft()).toMatchObject({ count: 1, code: 'unrecognised' });
      run('h', { state: 'failed', failedStep: 'files', markedAt: '2026-12-02T00:00:00.000Z' });
      expect(await (await status()).json()).toMatchObject({ held: true, left_count: 0, left_code: null });
      expect((await discard(1)).status).toBe(200);
      engine().sweepConnectionErasures();
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      expect(await (await status()).json()).toMatchObject({ held: false });
    });

    it('answers the contract\'s golden bytes for one run held at files, a recorded leftover and one finished run', async () => {
      run('g', { state: 'failed', failedStep: 'files', markedAt: '2026-01-01T09:00:00.000Z' });
      doneRun('d-1', 'conn-d', '2026-01-01T23:59:00.000Z');
      setImport('done');
      db().prepare("UPDATE api_flat_import SET left_count = 1, left_code = 'unrecognised' WHERE id = 1").run();
      const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'contract', 'fixtures', 'store-erasure-files-status.json'), 'utf8')) as unknown;
      // The fixture carries obviously fake digests and ids (contract S4); the real ones are pinned here.
      const body = await (await status()).json() as Record<string, unknown>;
      expect(body['open_set']).toBe('e2d36675dc1af86e');
      expect(body['done']).toEqual([{ id: 'd-1', conn: storeErasureConnDigest('conn-d', ADMIN), day: '2026-01-01' }]);
      expect({ ...body, open_set: '0000000000000abc', done: [{ id: 'TEST-ERASURE-1', conn: '000000000000000d', day: '2026-01-01' }] }).toEqual(fixture);
    });

    it('lists finished runs newest first by id, keyed connection digest and day, never the connection id, and at most the contract\'s maximum', async () => {
      doneRun('old', 'shopify-first-store', '2026-03-01T10:00:00.000Z');
      doneRun('new', 'shopify-second-store', '2026-03-02T01:00:00.000Z');
      run('open', { state: 'running', markedAt: '2026-03-03T00:00:00.000Z', conn: 'shopify-third-store' });
      run('rel', { state: 'failed', failedStep: 'files', markedAt: '2026-03-03T00:00:00.000Z', released: true, conn: 'shopify-fourth-store' });
      // A run that is not done is left out even with a finish time, and the same time is ordered by id.
      run('fin', { state: 'failed', markedAt: '2026-03-03T00:00:00.000Z', conn: 'shopify-fifth-store' });
      db().prepare("UPDATE containment_erasures SET done_at = '2026-03-09T00:00:00.000Z' WHERE id = 'fin'").run();
      doneRun('tie-b', 'shopify-sixth-store', '2026-02-01T00:00:00.000Z');
      doneRun('tie-a', 'shopify-seventh-store', '2026-02-01T00:00:00.000Z');
      const res = await status();
      const text = await res.text();
      const body = JSON.parse(text) as StoreErasureFilesStatus;
      expect(body.done).toEqual([
        { id: 'new', conn: storeErasureConnDigest('shopify-second-store', ADMIN), day: '2026-03-02' },
        { id: 'old', conn: storeErasureConnDigest('shopify-first-store', ADMIN), day: '2026-03-01' },
        { id: 'tie-a', conn: storeErasureConnDigest('shopify-seventh-store', ADMIN), day: '2026-02-01' },
        { id: 'tie-b', conn: storeErasureConnDigest('shopify-sixth-store', ADMIN), day: '2026-02-01' },
      ]);
      for (const d of body.done!) expect(d.conn).toMatch(/^[0-9a-f]{16}$/);
      // The digest is keyed: the plain sha256 of the id is not what is sent.
      expect(body.done![0]!.conn).not.toBe(createHash('sha256').update('shopify-second-store').digest('hex').slice(0, 16));
      expect(text).not.toMatch(/shopify-|store"/);
      db().prepare('DELETE FROM containment_erasures').run();
      for (let i = 0; i < STORE_ERASURE_DONE_MAX + 5; i++) doneRun(`m-${String(i).padStart(3, '0')}`, `c-${String(i)}`, new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString());
      const many = await (await status()).json() as StoreErasureFilesStatus;
      expect(many.done).toHaveLength(STORE_ERASURE_DONE_MAX);
      expect(many.done![0]!.id).toBe(`m-${String(STORE_ERASURE_DONE_MAX + 4).padStart(3, '0')}`);
      expect(many.done!.map((d) => d.id)).not.toContain('m-004');
    });

    it('a finished run whose finish time is no time is left out, and the rest of the answer still reads', async () => {
      doneRun('ok', 'conn-ok', '2026-05-01T00:00:00.000Z');
      doneRun('bad', 'conn-bad', 'not a time');
      run('o', { state: 'running', markedAt: '2026-05-02T00:00:00.000Z' });
      const res = await status();
      expect(res.status).toBe(200);
      const body = await res.json() as StoreErasureFilesStatus;
      expect(body.open_runs).toBe(1);
      expect(body.done).toEqual([{ id: 'ok', conn: storeErasureConnDigest('conn-ok', ADMIN), day: '2026-05-01' }]);
      // It takes no place in the list either: with the maximum of readable rows, all of them are listed.
      for (let i = 1; i < STORE_ERASURE_DONE_MAX; i++) doneRun(`r-${String(i)}`, `c-${String(i)}`, new Date(Date.UTC(2026, 3, 1) + i * 60_000).toISOString());
      const full = await (await status()).json() as StoreErasureFilesStatus;
      expect(full.done).toHaveLength(STORE_ERASURE_DONE_MAX);
      expect(full.done!.map((d) => d.id)).toContain('ok');
    });

    it('a finished run whose finish time only SQLite reads is left out too, and the answer still reads', async () => {
      doneRun('ok', 'conn-ok', '2026-05-01T00:00:00.000Z');
      doneRun('sql-only', 'conn-sql-only', 'now');
      const res = await status();
      expect(res.status).toBe(200);
      const body = await res.json() as StoreErasureFilesStatus;
      expect(body.done).toEqual([{ id: 'ok', conn: storeErasureConnDigest('conn-ok', ADMIN), day: '2026-05-01' }]);
    });

    it('the connection digest reproduces the contract\'s vector, and without an admin secret it is null', () => {
      expect(storeErasureConnDigest(STORE_ERASURE_CONN_GOLDEN.connectionId, STORE_ERASURE_CONN_GOLDEN.secret)).toBe(STORE_ERASURE_CONN_GOLDEN.conn);
      expect(storeErasureConnDigest('x', 'secret-a')).not.toBe(storeErasureConnDigest('x', 'secret-b'));
      doneRun('s', 'conn-s', '2026-04-01T00:00:00.000Z');
      for (const none of [undefined, null, '']) {
        expect(storeErasureFilesStatus(db(), none).done).toEqual([{ id: 's', conn: null, day: '2026-04-01' }]);
      }
    });

    it('a recorded code outside the vocabulary is answered as error', async () => {
      setImport('done');
      for (const [stored, answered] of [['ERR_INVALID_ARG_TYPE', 'error'], ['gone', 'error'], ['EACCES', 'EACCES'], ['restore_lock', 'restore_lock']] as const) {
        db().prepare('UPDATE api_flat_import SET left_count = 1, left_code = ? WHERE id = 1').run(stored);
        expect((await (await status()).json() as { left_code: string }).left_code, stored).toBe(answered);
      }
    });

    it('nothing of it reaches the health answer', async () => {
      run('r1', { state: 'failed', failedStep: 'files', markedAt: '2026-12-03T10:00:00.000Z' });
      const health = await (await fetch(`${base}/api/health`)).text();
      const keys = [...health.matchAll(/"([a-zA-Z_]+)"\s*:/g)].map((m) => m[1]!);
      const contract = readFileSync(join(import.meta.dirname, '..', 'contract', 'http.ts'), 'utf8');
      const iface = /export interface StoreErasureFilesStatus \{([\s\S]*?)\n\}/.exec(contract)![1]!;
      const fields = [...iface.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]!);
      expect(fields.length).toBe(9);
      for (const f of fields) expect(keys).not.toContain(f);
      expect(keys.filter((k) => /erasure|flat|apis|left_/i.test(k))).toEqual([]);
    });
  });
});
