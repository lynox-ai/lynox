import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { acquireSlot } from '../core/export-slot.js';
import { ArtifactStore } from '../core/artifact-store.js';
import type { DataStore } from '../core/data-store.js';
import type { RunHistory } from '../core/run-history.js';
import type { EngineDb } from '../core/engine-db.js';
import { STAMPED_ERASURE_CONFIRM } from '../core/stamped-search.js';

/**
 * `POST /api/privacy/stamped/search` and `POST /api/privacy/stamped/erase` on a real engine: the
 * owner finds an identifier in stamped reports and tables and erases one of them; nobody else
 * reaches either route, and no tool calls what they call. The store-level behaviour is in
 * `artifact-store-stamps.test.ts`, `data-store-stamps.test.ts` and `stamped-search.test.ts`.
 * Every name here is invented.
 */
describe('the owner\'s routes for stamped data (real engine)', () => {
  // Built at RUNTIME, never a literal: a key-shaped fixture string is what the commit-time
  // secret scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ADMIN = `a-${randomBytes(12).toString('hex')}`;
  const ENV = [
    'LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_HTTP_ADMIN_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY',
    'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE',
  ];
  const saved: Record<string, string | undefined> = {};
  const NAME = 'Wilma Trostberg';
  const EMAIL = 'wilma@trostberg.invalid';
  const STAMP = [{ kind: 'api', connectionId: 'shop-x', host: 'acme.myshopify.com' }];
  const OWNER = { kind: 'owner' } as const;
  const ROW = { grants: null, runId: null, writtenBy: null, untrusted: false };
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;

  type Engine = {
    _artifactStore: ArtifactStore | null;
    getDataStore: () => DataStore | null;
    getRunHistory: () => RunHistory | null;
    getEngineDb: () => EngineDb | null;
  };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const ds = (): DataStore => engine().getDataStore()!;
  const dsRaw = (): Database.Database => (ds() as unknown as { db: Database.Database }).db;
  const runsRaw = (): Database.Database => (engine().getRunHistory() as unknown as { db: Database.Database }).db;
  const auditRows = (action: string): Array<{ action: string; target: string; phase: string }> =>
    engine().getEngineDb()!.getDb().prepare('SELECT action, target, phase FROM audit_log WHERE action = ? ORDER BY id').all(action) as never;

  async function post(path: string, body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${SECRET}` }): Promise<{ status: number; body: Record<string, unknown>; cache: string | null }> {
    const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown>, cache: res.headers.get('cache-control') };
  }
  const search = (term: unknown, headers?: Record<string, string>) => post('/api/privacy/stamped/search', { term }, headers);
  const erase = (kind: string, id: string, headers?: Record<string, string>, confirm: unknown = STAMPED_ERASURE_CONFIRM) =>
    post('/api/privacy/stamped/erase', { kind, id, confirm }, headers);

  let n = 0;
  /** A stamped report as the stamped root holds it, with two versions and a note of the run that saved it. */
  function seedReport(): string {
    n++;
    const id = `abcd${String(n).padStart(4, '0')}`;
    const contained = join(dir, 'artifacts-contained');
    mkdirSync(join(contained, 'versions'), { recursive: true });
    const indexPath = join(contained, 'index.json');
    const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf-8')) as unknown[] : [];
    index.push({ id, title: 'Returns this week', type: 'markdown', version: 2, createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z', threadId: 'shop-chat', stamp: STAMP });
    writeFileSync(join(contained, `${id}.html`), `# Returns\n\n- ${NAME} (${EMAIL})`);
    writeFileSync(join(contained, 'versions', `${id}.v1.html`), `# Returns\n\n- ${NAME}`);
    writeFileSync(indexPath, JSON.stringify(index));
    engine()._artifactStore = new ArtifactStore();
    engine().getRunHistory()!.recordArtifactRun(id, 1, `run-${String(n)}`, 'x');
    return id;
  }
  const reportFiles = (id: string): string[] => readdirSync(join(dir, 'artifacts-contained'), { recursive: true }).map(String).filter((f) => f.includes(id));
  const runNotes = (id: string): unknown => runsRaw().prepare('SELECT count(*) AS n FROM artifact_run_refs WHERE artifact_id = ?').get(id);

  function seedTable(stamped: boolean): string {
    n++;
    const name = `${stamped ? 'shop' : 'clean'}_orders_${String(n)}`;
    ds().createCollection({ name, scope: { type: 'global', id: '' }, columns: [{ name: 'customer', type: 'string' }, { name: 'email', type: 'string' }] }, OWNER);
    ds().insertRecords({ collection: name, records: [{ customer: NAME, email: EMAIL }], stamp: ROW }, OWNER);
    // The stamp a contained chat's write leaves, set by hand: the routes only read it.
    if (stamped) dsRaw().prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run(name, JSON.stringify(STAMP));
    return name;
  }
  const tableThere = (name: string): boolean => ds().getCollectionInfo(name, OWNER) !== null;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-stamped-owner-erasure-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    for (const k of ['LYNOX_HTTP_ADMIN_SECRET', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE']) delete process.env[k];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    if (engine().getRunHistory() === null || engine().getDataStore() === null) throw new Error('fixture: stores not open');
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

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); api.setPrincipalResolverForTesting(() => ({ kind: 'owner' })); });

  it('the owner finds a name in a stamped report and a stamped table, not in a clean table, and the trail holds counts only', async () => {
    const report = seedReport();
    const table = seedTable(true);
    const clean = seedTable(false);
    const r = await search(NAME);
    expect(r.status).toBe(200);
    expect(r.cache).toBe('no-store');
    expect((r.body['reports'] as Array<{ id: string }>).map((x) => x.id)).toContain(report);
    const names = (r.body['tables'] as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain(table);
    expect(names).not.toContain(clean);
    expect(r.body['complete']).toBe(true);
    const rows = auditRows('stamped-search');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => x.phase === 'read')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Trostberg|shop_orders/);
  });

  it('refuses a missing, too long or too short term', async () => {
    expect((await search(undefined)).status).toBe(400);
    expect((await search('x'.repeat(201))).status).toBe(400);
    const short = await search('ab');
    expect([short.status, short.body['code']]).toEqual([400, 'term_too_short']);
  });

  it('the owner erases one stamped report with its versions and its run notes; the others stay', async () => {
    const a = seedReport();
    const b = seedReport();
    expect(runNotes(a)).toEqual({ n: 1 });
    const r = await erase('report', a);
    expect(r.status).toBe(200);
    expect(r.cache).toBe('no-store');
    expect(r.body).toEqual({ erased: true, kind: 'report' });
    expect(reportFiles(a)).toEqual([]);
    expect(runNotes(a)).toEqual({ n: 0 });
    expect(reportFiles(b).length).toBe(2);
    expect(runNotes(b)).toEqual({ n: 1 });
    const rows = auditRows('stamped-erasure').filter((x) => x.target.startsWith(`stamped-report:${a}`));
    expect(rows.map((x) => x.phase)).toEqual(['attempt', 'done']);
  });

  it('the owner erases one stamped table; the trail never names it', async () => {
    const table = seedTable(true);
    const other = seedTable(true);
    const collectionId = ds().collectionIdOf(table);
    const r = await erase('table', table);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ erased: true, kind: 'table' });
    expect(tableThere(table)).toBe(false);
    expect(tableThere(other)).toBe(true);
    const rows = auditRows('stamped-erasure');
    expect(JSON.stringify(rows)).not.toContain(table);
    expect(collectionId).toBeDefined();
    expect(rows.filter((x) => x.target.startsWith(`stamped-table:${String(collectionId)}`)).map((x) => x.phase)).toEqual(['attempt', 'done']);
  });

  it('answers 404 for a clean report and a clean table, and both stay', async () => {
    const clean = engine()._artifactStore!.save({ title: 'My notes', content: `Call ${NAME}`, type: 'markdown' }, OWNER);
    const r = await erase('report', clean.id);
    expect([r.status, r.body['code']]).toEqual([404, 'not_found']);
    expect(engine()._artifactStore!.get(clean.id, OWNER)?.content).toBe(`Call ${NAME}`);
    const table = seedTable(false);
    expect((await erase('table', table)).status).toBe(404);
    expect(tableThere(table)).toBe(true);
  });

  it('refuses without the confirmation word or with an unknown kind, and erases nothing', async () => {
    const a = seedReport();
    expect((await erase('report', a, undefined, null)).status).toBe(400);
    expect((await erase('folder', a)).status).toBe(400);
    expect(reportFiles(a).length).toBe(2);
  });

  it('refuses while a chat is running, and erases nothing', async () => {
    const table = seedTable(true);
    const running = (api as unknown as { runningSessions: Map<string, unknown> }).runningSessions;
    running.set('busy-thread', { streamAlive: true, takeover: () => {}, lastEventAt: Date.now() });
    try {
      const r = await erase('table', table);
      expect([r.status, r.body['code']]).toEqual([409, 'runs_active']);
    } finally {
      running.delete('busy-thread');
    }
    expect(tableThere(table)).toBe(true);
  });

  it('refuses while an export holds the slot, and erases nothing', async () => {
    const a = seedReport();
    const taken = acquireSlot(dir, 'export', 'command');
    if (!taken.ok) throw new Error('fixture: slot held');
    try {
      const r = await erase('report', a);
      expect([r.status, r.body['code']]).toEqual([409, 'export_running']);
    } finally {
      taken.slot.release();
    }
    expect(reportFiles(a).length).toBe(2);
  });

  it('names the running export first when a chat runs too, and erases nothing', async () => {
    const table = seedTable(true);
    const taken = acquireSlot(dir, 'export', 'command');
    if (!taken.ok) throw new Error('fixture: slot held');
    const running = (api as unknown as { runningSessions: Map<string, unknown> }).runningSessions;
    running.set('busy-thread', { streamAlive: true, takeover: () => {}, lastEventAt: Date.now() });
    try {
      const r = await erase('table', table);
      expect([r.status, r.body['code']]).toEqual([409, 'export_running']);
    } finally {
      running.delete('busy-thread');
      taken.slot.release();
    }
    expect(tableThere(table)).toBe(true);
  });

  it('refuses while an erasure is marked as running, and erases nothing', async () => {
    const table = seedTable(true);
    const flag = api as unknown as { erasureInProgress: boolean };
    flag.erasureInProgress = true;
    try {
      const r = await erase('table', table);
      expect([r.status, r.body['code']]).toEqual([409, 'erasure_in_progress']);
    } finally {
      flag.erasureInProgress = false;
    }
    expect(tableThere(table)).toBe(true);
  });

  it.each([
    ['a mandate', { kind: 'mandate', email: 'ida@example.invalid' }],
    ['the control plane', { kind: 'cp-admin' }],
  ] as const)('refuses %s on both routes, and erases nothing', async (_label, principal) => {
    const a = seedReport();
    const table = seedTable(true);
    api.setPrincipalResolverForTesting(() => principal);
    expect((await search(NAME)).status).toBe(403);
    expect((await erase('report', a)).status).toBe(403);
    expect((await erase('table', table)).status).toBe(403);
    api.setPrincipalResolverForTesting(() => ({ kind: 'owner' }));
    expect(reportFiles(a).length).toBe(2);
    expect(tableThere(table)).toBe(true);
  });

  it('refuses the instance bearer on a provisioned instance, on both routes', async () => {
    const a = seedReport();
    vi.stubEnv('LYNOX_HTTP_ADMIN_SECRET', ADMIN);
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test');
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    const s = await search(NAME);
    expect([s.status, s.body['code']]).toEqual([403, 'session_required']);
    expect(s.body['error']).toBe('On a managed instance this is done in the web app, signed in as the owner.');
    const e = await erase('report', a);
    expect([e.status, e.body['code']]).toEqual([403, 'session_required']);
    expect(reportFiles(a).length).toBe(2);
  });

  it('erases no report while run history is not open and its database is there', async () => {
    const a = seedReport();
    vi.spyOn(engine(), 'getRunHistory').mockReturnValue(null);
    const r = await erase('report', a);
    expect([r.status, r.body['code']]).toEqual([503, 'stores_unavailable']);
    expect(reportFiles(a).length).toBe(2);
  });

  it('answers 404 for a report id of another shape, and writes no trail row for it', async () => {
    const before = auditRows('stamped-erasure').length;
    const r = await erase('report', EMAIL);
    expect([r.status, r.body['code']]).toEqual([404, 'not_found']);
    expect(auditRows('stamped-erasure').length).toBe(before);
    expect(JSON.stringify(auditRows('stamped-erasure'))).not.toContain('trostberg');
  });

  it('answers 409 ambiguous for an id both kinds of report storage hold, and erases nothing', async () => {
    const clean = engine()._artifactStore!.save({ title: 'My notes', content: 'Mine', type: 'markdown' }, OWNER);
    writeFileSync(join(dir, 'artifacts-contained', `${clean.id}.html`), '# also here');
    engine()._artifactStore = new ArtifactStore();
    const r = await erase('report', clean.id);
    expect([r.status, r.body['code']]).toEqual([409, 'ambiguous']);
    expect(r.body['error']).toBe('Both kinds of report storage hold this id, so nothing was erased. Write to support@lynox.ai.');
    expect(existsSync(join(dir, 'artifacts-contained', `${clean.id}.html`))).toBe(true);
    rmSync(join(dir, 'artifacts-contained', `${clean.id}.html`));
  });

  it('answers erased with the scrub owed when only the scrub after the drop fails, and says so in the trail', async () => {
    const table = seedTable(true);
    const collectionId = ds().collectionIdOf(table);
    vi.spyOn(ds(), 'scrubFreedPages').mockImplementationOnce(() => { throw new Error('checkpoint blocked'); });
    const r = await erase('table', table);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ erased: true, kind: 'table', scrub_owed: true });
    expect(tableThere(table)).toBe(false);
    expect(auditRows('stamped-erasure').filter((x) => x.target.startsWith(`stamped-table:${String(collectionId)}`)).map((x) => [x.phase, x.target]))
      .toEqual([['attempt', `stamped-table:${String(collectionId)}`], ['done', `stamped-table:${String(collectionId)} erased:1 scrub:owed`]]);
  });
});

/**
 * The store methods these routes call take no reader or writer: they are the owner's. No tool
 * may call them, so neither a chat nor a writer without one reaches them. Outside tests, every
 * mention of each name counts (a call, a `.bind`, a destructuring, a quoted key, a comment): it
 * is named where it is defined and in exactly the places listed, in http-api.ts by the exact
 * number the two routes need. A new mention anywhere fails here, and is looked at.
 */
describe('who names the owner\'s erasure and search of stamped data', () => {
  const ROOT = fileURLToPath(new URL('../..', import.meta.url));
  const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = join(d, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name.startsWith('.') ? [] : files(p);
    return /\.(ts|js|mjs|svelte)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
  const sources = (): string[] => [...files(join(ROOT, 'src')), ...files(join(ROOT, 'packages'))];
  const EXPECTED: Record<string, Record<string, number>> = {
    eraseStampedReport: { 'src/core/artifact-store.ts': 1, 'src/server/http-api.ts': 1 },
    eraseStampedCollection: { 'src/core/data-store.ts': 1, 'src/server/http-api.ts': 1 },
    // http-api.ts: the import, the type of the result, the call.
    searchStamped: { 'src/core/stamped-search.ts': 1, 'src/server/http-api.ts': 3 },
    // stamped-search.ts: the type of the view, the call.
    stampedForSearch: { 'src/core/artifact-store.ts': 1, 'src/core/stamped-search.ts': 2 },
  };

  it.each(Object.entries(EXPECTED))('%s is named only where it is defined and where the routes need it', (name, want) => {
    const word = new RegExp(`\\b${name}\\b`, 'g');
    const found: Record<string, number> = {};
    for (const f of sources()) {
      const n = (readFileSync(f, 'utf-8').match(word) ?? []).length;
      if (n > 0) found[relative(ROOT, f)] = n;
    }
    // The positive control is the definition itself: the scan reads the tree it means to read.
    expect(found).toEqual(want);
  });
});
