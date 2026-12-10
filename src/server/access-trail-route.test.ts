import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { AuditLog, TRAIL_FORM } from '../core/audit-log.js';
import { NAMED_READ_ACTIONS } from '../core/audit-trail-view.js';

// Google is never reached from this file: a test that wants a title answers for it here, and
// every other call goes the real way.
const { mockGoogleFetch } = vi.hoisted(() => ({ mockGoogleFetch: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>() }));
vi.mock('../core/connector-egress.js', async (importActual) => {
  const actual = await importActual<typeof import('../core/connector-egress.js')>();
  return {
    ...actual,
    googleFetch: (url: string, init: RequestInit, ctx: Parameters<typeof actual.googleFetch>[2]) =>
      (mockGoogleFetch.getMockImplementation() !== undefined ? mockGoogleFetch(url, init) : actual.googleFetch(url, init, ctx)),
  };
});

/**
 * The owner's view of the actor trail (`GET /api/access-trail`) — measured on a real engine,
 * through the real dispatcher, with rows a mandate's reads really wrote. The owner reads them;
 * the mandate may not; a row from before the trail's current form is not shown.
 */
describe('the owner\'s view of the actor trail (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret
  // scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let dir: string;
  let base: string;
  let mandateCookie: string;
  let ownerCookie: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];

  type Inner = {
    engine: {
      engineDb: { getDb: () => import('better-sqlite3').Database; enc: (text: string) => string };
      getThreadStore: () => import('../core/thread-store.js').ThreadStore | null;
      getBulkLedger: () => unknown;
    };
    rateCounts: Map<string, unknown>;
    server: Server | null;
    _dispatchRoute: WeakMap<object, { method: string; routePath: string; pathname: string }>;
    _recordMandateRefusal: (req: object, principal: unknown) => void;
  };
  type Entry = { kind: string; target?: string | null; person?: { email: string | null }; writeSteps?: number | null; name?: string; status?: string | null; action?: string; unnamed?: true; title?: string };
  type Page = { entries: Entry[]; before: number | null; complete: boolean };
  const inner = (): Inner => api as unknown as Inner;

  const ask = async (path: string, cookie: string): Promise<Response> => {
    inner().rateCounts.clear();
    return fetch(`${base}${path}`, { headers: { cookie: `lynox_session=${cookie}` } });
  };
  const targetsOf = (page: Page): (string | null | undefined)[] => page.entries.map((e) => e.target);
  const crmOf = (): import('../core/crm.js').CRM => {
    const crm = (inner().engine as unknown as { getCRM(): import('../core/crm.js').CRM | null }).getCRM();
    if (crm === null) throw new Error('fixture: no CRM');
    return crm;
  };
  const STAMP = { grants: null, runId: null, writtenBy: null, untrusted: false } as const;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-access-trail-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    // A mandate is let in only on the durable memory tools (660a-2), as on the fleet.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = inner().server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-VIEW',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    ownerCookie = o;

    // Two reads by the mandate, each leaving its row through the real dispatcher.
    for (const path of ['/api/threads/t-1', '/api/threads/t-2']) await (await ask(path, mandateCookie)).arrayBuffer();
    // An owner's read writes no row at all, so the owner's row in the current form is written
    // here, as is a mandate row from before the current form (no `trail_form`).
    const db = inner().engine.engineDb.getDb();
    db.prepare(
      `INSERT INTO audit_log (ts, actor_kind, action, target, phase, correlation_id, trail_form)
       VALUES (?, 'owner', 'trigger.run', 't-owner', 'attempt', 'c-owner', ?)`,
    ).run(new Date().toISOString(), TRAIL_FORM);
    db.prepare(
      `INSERT INTO audit_log (ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id)
       VALUES (?, 'mandate', 'ida@example.invalid', 'IDA', 'TEST-MANDATE-VIEW', 'GET /api/threads/:id', '/api/threads/t-old', 'read', 'c-old')`,
    ).run(new Date().toISOString());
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

  it('shows the owner the mandate\'s rows, newest first, and nothing else', async () => {
    const res = await ask('/api/access-trail', ownerCookie);
    expect(res.status).toBe(200);
    const page = await res.json() as Page;
    expect(targetsOf(page)).toEqual(['/api/threads/t-2', '/api/threads/t-1']);
    expect(page.entries.every((e) => e.person?.email === 'ida@example.invalid')).toBe(true);
    expect(page.before).toBeNull();
    expect(page.complete).toBe(true);
  });

  it('does not show a row written before the trail\'s current form', async () => {
    const page = await (await ask('/api/access-trail', ownerCookie)).json() as Page;
    expect(targetsOf(page)).not.toContain('/api/threads/t-old');
    // The row is there, so the route left it out, not the fixture.
    const n = inner().engine.engineDb.getDb().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target = '/api/threads/t-old'").get() as { n: number };
    expect(n.n).toBe(1);
  });

  it('pages back from the oldest row of a full page', async () => {
    const first = await (await ask('/api/access-trail?limit=1', ownerCookie)).json() as Page;
    expect(targetsOf(first)).toEqual(['/api/threads/t-2']);
    expect(first.before).not.toBeNull();
    const next = await (await ask(`/api/access-trail?limit=1&before=${String(first.before)}`, ownerCookie)).json() as Page;
    expect(targetsOf(next)).toEqual(['/api/threads/t-1']);
  });

  it('refuses a mandate', async () => {
    const res = await ask('/api/access-trail', mandateCookie);
    expect(res.status).toBe(403);
    await res.arrayBuffer();
  });

  it('names what a read was about from the store at the time it is asked, and nothing for what is gone', async () => {
    const db = inner().engine.engineDb.getDb();
    const threads = inner().engine.getThreadStore();
    if (threads === null) throw new Error('fixture: no thread store');
    threads.createThread('th-named', { title: 'Angebot Testfirma' });
    const insert = db.prepare(
      `INSERT INTO audit_log (ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id, trail_form)
       VALUES (?, 'mandate', 'ida@example.invalid', 'IDA', 'TEST-MANDATE-VIEW', ?, ?, 'read', ?, ?)`,
    );
    const at = new Date().toISOString();
    insert.run(at, 'GET /api/threads/:id/messages', '/api/threads/th-named/messages', 'c-named', TRAIL_FORM);
    insert.run(at, 'GET /api/threads/:id', '/api/threads/th-gone', 'c-gone', TRAIL_FORM);
    const byTarget = async (): Promise<Map<string | null | undefined, Entry>> =>
      new Map(((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries.map((e) => [e.target, e] as const));

    let page = await byTarget();
    expect(page.get('/api/threads/th-named/messages')?.name).toBe('Angebot Testfirma');
    // No such chat: no name, and the route with its id is all the entry says.
    expect(page.get('/api/threads/th-gone')).toBeDefined();
    expect(page.get('/api/threads/th-gone')?.name).toBeUndefined();
    // Renamed, then deleted: the name of today, then none.
    threads.updateThread('th-named', { title: 'Angebot Testfirma, neu' });
    page = await byTarget();
    expect(page.get('/api/threads/th-named/messages')?.name).toBe('Angebot Testfirma, neu');
    threads.deleteThread('th-named');
    page = await byTarget();
    expect(page.get('/api/threads/th-named/messages')?.name).toBeUndefined();
    // Never written into a row.
    const stored = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target LIKE '%Angebot%' OR action LIKE '%Angebot%'").get() as { n: number };
    expect(stored.n).toBe(0);
  });

  it('names the product read of a bulk run by the title its run stored, with bulk runs off or on, read when asked and never written into a row', async () => {
    const edb = inner().engine.engineDb;
    const db = edb.getDb();
    const HOST = 'shop.example.myshopify.com';
    // Names come from the ledger whether bulk runs are on or off: the owner may review a helper's run after switching them off.
    const bulkSwitch = (on: boolean): void => { (inner().engine as unknown as { _applyBulkSwitch(on: boolean): void })._applyBulkSwitch(on); };
    try {
      db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase) VALUES ('run-named', 'h', ?, 'restorable', 'previewed')`).run(`https://${HOST}`);
      const target = db.prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, target_title) VALUES ('run-named', ?, ?, 'unchanged', ?)`);
      target.run(1, edb.enc('gid://shopify/Product/7'), edb.enc('Teekanne Blau'));
      target.run(2, edb.enc('gid://shopify/Product/8'), null);
      const insert = db.prepare(
        `INSERT INTO audit_log (ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id, run_id, trail_form)
         VALUES (?, 'mandate', 'ida@example.invalid', 'IDA', 'TEST-MANDATE-VIEW', 'bulk:read', ?, 'read', ?, 'run-named', ?)`,
      );
      const at = new Date().toISOString();
      const read = (gid: string): string => `POST ${HOST}/admin/api/2026-10/graphql.json shopify_product_read ${gid}`;
      insert.run(at, read('gid://shopify/Product/7'), 'c-bulk-7', TRAIL_FORM);
      insert.run(at, read('gid://shopify/Product/8'), 'c-bulk-8', TRAIL_FORM);
      const byTarget = async (): Promise<Map<string | null | undefined, Entry & { runId?: string }>> =>
        new Map(((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries.map((e) => [e.target, e] as const));

      // Off (this engine's default), then on.
      expect(inner().engine.getBulkLedger()).toBeNull();
      let page = await byTarget();
      expect(page.get(read('gid://shopify/Product/7'))?.name).toBe('Teekanne Blau');
      bulkSwitch(true);
      page = await byTarget();
      expect(page.get(read('gid://shopify/Product/7'))?.name).toBe('Teekanne Blau');
      expect(page.get(read('gid://shopify/Product/7'))?.runId).toBe('run-named');
      // A product the run holds no title for: no name, the row as it was.
      expect(page.get(read('gid://shopify/Product/8'))).toBeDefined();
      expect(page.get(read('gid://shopify/Product/8'))?.name).toBeUndefined();
      // Looked up per answer, never kept: the run's stored title changed in the ledger shows as
      // changed, and with the run's targets gone the read names nothing. (The name is the title the
      // run stored when it read the product, not the product's title in the shop today.)
      db.prepare(`UPDATE bulk_targets SET target_title = ? WHERE run_id = 'run-named' AND seq = 1`).run(edb.enc('Teekanne Rot'));
      page = await byTarget();
      expect(page.get(read('gid://shopify/Product/7'))?.name).toBe('Teekanne Rot');
      db.prepare(`DELETE FROM bulk_targets WHERE run_id = 'run-named'`).run();
      page = await byTarget();
      expect(page.get(read('gid://shopify/Product/7'))?.name).toBeUndefined();
      // Never written into a row.
      const stored = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target LIKE '%Teekanne%' OR action LIKE '%Teekanne%'").get() as { n: number };
      expect(stored.n).toBe(0);
    } finally {
      bulkSwitch(false);
    }
  });

  it('says a remember step whose entry waits for review is saved for review, from the knowledge store', async () => {
    const db = inner().engine.engineDb.getDb();
    db.prepare("INSERT INTO knowledge_entries (id, text, status) VALUES ('k-review', 'x', 'pending_review')").run();
    const insert = db.prepare(
      `INSERT INTO audit_log (ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id, trail_form)
       VALUES (?, 'mandate', 'ida@example.invalid', 'IDA', 'TEST-MANDATE-VIEW', 'instance:remember#create:create', ?, ?, 'c-review', ?)`,
    );
    const at = new Date().toISOString();
    insert.run(at, 'knowledge', 'attempt', TRAIL_FORM);
    insert.run(at, 'knowledge wrote=all created=k-review', 'returned', TRAIL_FORM);
    const page = await (await ask('/api/access-trail', ownerCookie)).json() as Page;
    expect(page.entries.find((e) => e.kind === 'step' && e.action === 'instance:remember#create:create')?.status).toBe('review');
  });

  // Last, as it adds a run past the page bound to the shared engine.
  it('says a page is not complete, and counts no steps of a run it holds in part', async () => {
    const db = inner().engine.engineDb.getDb();
    const insert = db.prepare(
      `INSERT INTO audit_log (ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id, plan_run, trail_form)
       VALUES (?, 'mandate', 'ida@example.invalid', 'IDA', 'TEST-MANDATE-VIEW', ?, ?, ?, ?, 'k-long', ?)`,
    );
    const at = new Date().toISOString();
    db.transaction(() => {
      insert.run(at, 'plan:run', 'trigger=po-1', 'attempt', 'k-long', TRAIL_FORM);
      for (let i = 0; i < 5005; i++) {
        insert.run(at, 'http_request:POST', null, 'attempt', `c-long-${String(i)}`, TRAIL_FORM);
        insert.run(at, 'http_request:POST', null, 'returned', `c-long-${String(i)}`, TRAIL_FORM);
      }
    })();
    const page = await (await ask('/api/access-trail?limit=1', ownerCookie)).json() as Page;
    expect(page.complete).toBe(false);
    const plan = page.entries.find((e) => e.kind === 'plan');
    expect(plan).toBeDefined();
    expect(plan?.writeSteps).toBeNull();
  });

  it('names an artifact by its title and a knowledge entry by its name, looked up when asked and never written into a row', async () => {
    const db = inner().engine.engineDb.getDb();
    const artifacts = (inner().engine as unknown as { getArtifactStore(): import('../core/artifact-store.js').ArtifactStore | null }).getArtifactStore();
    if (artifacts === null) throw new Error('fixture: no artifact store');
    const art = artifacts.save({ title: 'angebot-brunner.md', content: '<p>x</p>' });
    const kept = artifacts.save({ title: 'offerte-keller.md', content: '<p>y</p>' });
    // The subject graph is off on this engine; its store stands in for the lookup the route makes.
    const engineAny = inner().engine as unknown as { _subjectStore: unknown };
    const savedSubjects = engineAny._subjectStore;
    const subjectNames = new Map<string, string>([['sub-anna', 'Anna Keller']]);
    engineAny._subjectStore = { getSubject: (id: string) => (subjectNames.has(id) ? { id, name: subjectNames.get(id)! } : null) };
    try {
      // The helper's reads, each leaving its row through the real dispatcher.
      for (const path of [`/api/artifacts/${art.id}`, `/api/artifacts/${kept.id}`, '/api/subjects/sub-anna/footprint']) {
        await (await ask(path, mandateCookie)).arrayBuffer();
      }
      const byTarget = async (): Promise<Map<string | null | undefined, Entry>> =>
        new Map(((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries.map((e) => [e.target, e] as const));

      let page = await byTarget();
      expect(page.get(`/api/artifacts/${art.id}`)?.name).toBe('angebot-brunner.md');
      expect(page.get(`/api/artifacts/${kept.id}`)?.name).toBe('offerte-keller.md');
      expect(page.get('/api/subjects/sub-anna/footprint')?.name).toBe('Anna Keller');
      // Renamed: the name of today.
      artifacts.save({ id: art.id, title: 'angebot-brunner-v2.md', content: '<p>x2</p>' });
      subjectNames.set('sub-anna', 'Anna Keller-Brunner');
      page = await byTarget();
      expect(page.get(`/api/artifacts/${art.id}`)?.name).toBe('angebot-brunner-v2.md');
      expect(page.get('/api/subjects/sub-anna/footprint')?.name).toBe('Anna Keller-Brunner');
      // Gone: deleted, its file removed behind the index's back, the entry purged — the row stays, without a name.
      artifacts.delete(art.id);
      rmSync(artifacts.pathFor(kept.id), { force: true });
      subjectNames.delete('sub-anna');
      page = await byTarget();
      for (const target of [`/api/artifacts/${art.id}`, `/api/artifacts/${kept.id}`, '/api/subjects/sub-anna/footprint']) {
        expect(page.get(target), target).toBeDefined();
        expect(page.get(target)?.name, target).toBeUndefined();
      }
      // The rows the dispatcher wrote carry ids, never a name.
      const rows = db.prepare("SELECT target FROM audit_log WHERE target LIKE '/api/artifacts/%' OR target LIKE '/api/subjects/%'").all() as { target: string }[];
      expect(rows.map((r) => r.target).sort()).toEqual([`/api/artifacts/${art.id}`, `/api/artifacts/${kept.id}`, '/api/subjects/sub-anna/footprint'].sort());
    } finally {
      engineAny._subjectStore = savedSubjects;
    }
  });

  it('names no object for a read whose id came with an escaped letter, which the handler looked up as sent', async () => {
    const db = inner().engine.engineDb.getDb();
    const threads = inner().engine.getThreadStore();
    if (threads === null) throw new Error('fixture: no thread store');
    threads.createThread('th-esc', { title: 'Offerte Escaped' });
    const artifacts = (inner().engine as unknown as { getArtifactStore(): import('../core/artifact-store.js').ArtifactStore | null }).getArtifactStore();
    if (artifacts === null) throw new Error('fixture: no artifact store');
    const art = artifacts.save({ title: 'preisliste-esc.md', content: '<p>z</p>' });
    const engineAny = inner().engine as unknown as { _subjectStore: unknown };
    const savedSubjects = engineAny._subjectStore;
    engineAny._subjectStore = { getSubject: (id: string) => (id === 'sub-esc' ? { id, name: 'Brunner Esc AG' } : null) };
    // The first letter of each id sent escaped (`%74` = `t`, …): the handler looks the id up as sent.
    const escapedFirst = (id: string): string => `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;
    const reads = [
      { plain: '/api/threads/th-esc', escaped: `/api/threads/${escapedFirst('th-esc')}`, name: 'Offerte Escaped' },
      { plain: `/api/artifacts/${art.id}`, escaped: `/api/artifacts/${escapedFirst(art.id)}`, name: 'preisliste-esc.md' },
      { plain: '/api/subjects/sub-esc/footprint', escaped: `/api/subjects/${escapedFirst('sub-esc')}/footprint`, name: 'Brunner Esc AG' },
    ];
    try {
      const answers = new Map<string, { status: number; body: string }>();
      for (const r of reads) {
        for (const path of [r.plain, r.escaped]) {
          const res = await ask(path, mandateCookie);
          answers.set(path, { status: res.status, body: await res.text() });
        }
      }
      // The escaped reads were not served the object: the artifact 404, the chat as missing. (The
      // footprint has no reader on this engine, the plain read included; its lookup is the view's.)
      expect(answers.get(reads[0]!.escaped)?.body).toContain('"thread":null');
      expect(answers.get(reads[0]!.plain)?.body).toContain('Offerte Escaped');
      expect(answers.get(reads[1]!.escaped)?.status).toBe(404);
      expect(answers.get(reads[1]!.plain)?.status).toBe(200);

      const page = ((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries;
      const at = (target: string): Entry | undefined => page.find((e) => e.target === target);
      for (const r of reads) {
        // The plain read still names its object.
        expect(at(r.plain)?.name, r.plain).toBe(r.name);
        // The escaped read stands with the id as sent, and without the object's name.
        const sent = r.escaped.replace('%', '%25');
        expect(at(sent), sent).toBeDefined();
        expect(at(sent)?.name, sent).toBeUndefined();
      }
      // The rows carry the id as the handler looked it up, never the undone one for an escaped read.
      const rows = db.prepare("SELECT target FROM audit_log WHERE target LIKE '%esc%' OR target LIKE ?").all(`/api/artifacts/%${art.id.slice(1)}`) as { target: string }[];
      expect(rows.map((r) => r.target).sort()).toEqual([...reads.map((r) => r.plain), ...reads.map((r) => r.escaped.replace('%', '%25'))].sort());
    } finally {
      engineAny._subjectStore = savedSubjects;
    }
  });

  it('names a contact read whose name came with an escaped letter like the plain one, its row holding the name undone', async () => {
    crmOf().upsertContact({ name: 'Anna Esc' }, STAMP);
    const plain = '/api/crm/contacts/Anna%20Esc/deals';
    const escaped = '/api/crm/contacts/%41nna%20Esc/deals';
    for (const path of [plain, escaped]) await (await ask(path, mandateCookie)).arrayBuffer();
    // Both rows carry the name undone, as its handler undoes it (`decodeURIComponent`), not the escape as sent.
    const db = inner().engine.engineDb.getDb();
    const rows = db.prepare("SELECT target FROM audit_log WHERE target LIKE '/api/crm/contacts/%Esc%'").all() as { target: string }[];
    expect(rows.map((r) => r.target)).toEqual(['/api/crm/contacts/Anna Esc/deals', '/api/crm/contacts/Anna Esc/deals']);
    const page = ((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries;
    const named = page.filter((e) => e.target === '/api/crm/contacts/Anna Esc/deals');
    expect(named.map((e) => e.name)).toEqual(['Anna Esc', 'Anna Esc']);
  });

  it('names no contact for a read whose name holds a key behind an encoded slash, not even by its first part', async () => {
    crmOf().upsertContact({ name: 'Bea' }, STAMP);
    const key = `AKIA${'IOSFODNN7EXAMPLE'}`;
    await (await ask(`/api/crm/contacts/Bea%2F${key}/deals`, mandateCookie)).arrayBuffer();
    const page = ((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries;
    const row = page.find((e) => e.action === 'GET /api/crm/contacts/:name/deals' && (e.target ?? '').includes('Bea'));
    expect(row?.target).toBe('/api/crm/contacts/Bea%2F***MPLE/deals');
    // `Bea` is a contact, but the read was of `Bea/<key>`, which none is.
    expect(row?.name).toBeUndefined();
  });

  it('writes a named read refused for a mandate with its id as sent, so the view names no object for an escaped one', async () => {
    const threads = inner().engine.getThreadStore();
    if (threads === null) throw new Error('fixture: no thread store');
    threads.createThread('abc-ref', { title: 'Refused Named' });
    const mandate = { kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandateId: 'TEST-MANDATE-VIEW' };
    // No named read refuses a mandate today (the census below), so the refusal is written as its
    // writer would write it for one: the route as dispatched, the path as sent.
    for (const pathname of ['/api/threads/abc-ref', '/api/threads/%61bc-ref']) {
      const req = {};
      inner()._dispatchRoute.set(req, { method: 'GET', routePath: '/api/threads/:id', pathname });
      inner()._recordMandateRefusal(req, mandate);
    }
    const page = ((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries;
    const at = (target: string): Entry | undefined => page.find((e) => e.target === target && e.action === 'GET /api/threads/:id');
    expect(at('/api/threads/abc-ref')?.name).toBe('Refused Named');
    expect(at('/api/threads/%2561bc-ref')).toBeDefined();
    expect(at('/api/threads/%2561bc-ref')?.name).toBeUndefined();
  });

  it('names no contact for a read whose name the CRM does not know exactly, while the known name is named', async () => {
    crmOf().upsertDeal({ title: 'Angebot Zoe', contact_name: 'Zoe' }, STAMP);
    for (const path of ['/api/crm/contacts/Zoe/deals', '/api/crm/contacts/Zoe%E2%80%8B/deals', '/api/crm/contacts/Zoe%20/interactions', '/api/crm/contacts/Zoe%CD%8F/deals']) {
      await (await ask(path, mandateCookie)).arrayBuffer();
    }
    const page = ((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries;
    const zoe = page.filter((e) => (e.target ?? '').startsWith('/api/crm/contacts/Zoe'));
    expect(zoe.map((e) => [e.target, e.name]).sort()).toEqual([
      ['/api/crm/contacts/Zoe /interactions', undefined],
      ['/api/crm/contacts/Zoe/deals', 'Zoe'],
      // The row writes the hidden character escaped, as sent.
      ['/api/crm/contacts/Zoe%E2%80%8B/deals', undefined],
      // A combining grapheme joiner, which shows as nothing and is written as is.
      [`/api/crm/contacts/Zoe${'\u034f'}/deals`, undefined],
    ].sort());
  });

  it('asks the CRM once per contact name for one answer, and again for the next', async () => {
    crmOf().upsertContact({ name: 'Ida Once' }, STAMP);
    for (const path of ['/api/crm/contacts/Ida%20Once/deals', '/api/crm/contacts/Ida%20Once/interactions', '/api/crm/contacts/Ida%20Once/deals', '/api/crm/contacts/Ida%20Twice/deals']) {
      await (await ask(path, mandateCookie)).arrayBuffer();
    }
    const crm = crmOf();
    const spy = vi.spyOn(crm, 'hasName');
    try {
      const page = ((await (await ask('/api/access-trail', ownerCookie)).json()) as Page).entries;
      expect(page.filter((e) => e.name === 'Ida Once')).toHaveLength(3);
      const asked = (): string[] => spy.mock.calls.map((c) => c[0]).filter((n) => n.startsWith('Ida'));
      expect(asked().sort()).toEqual(['Ida Once', 'Ida Twice']);
      await (await ask('/api/access-trail', ownerCookie)).arrayBuffer();
      expect(asked().sort()).toEqual(['Ida Once', 'Ida Once', 'Ida Twice', 'Ida Twice']);
    } finally {
      spy.mockRestore();
    }
  });

  it('names no contact while the CRM cannot answer, and asks it once per name for that answer', async () => {
    for (const path of ['/api/crm/contacts/Una%20Down/deals', '/api/crm/contacts/Una%20Down/interactions']) {
      await (await ask(path, mandateCookie)).arrayBuffer();
    }
    const spy = vi.spyOn(crmOf(), 'hasName').mockImplementation(() => { throw new Error('database is locked'); });
    try {
      const res = await ask('/api/access-trail', ownerCookie);
      expect(res.status).toBe(200);
      const una = ((await res.json()) as Page).entries.filter((e) => (e.target ?? '').startsWith('/api/crm/contacts/Una'));
      expect(una.map((e) => e.name)).toEqual([undefined, undefined]);
      expect(spy.mock.calls.filter((c) => c[0] === 'Una Down')).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('has a route for every read the view names, none refusing a mandate by its stance or scope', () => {
    // Only a refusal inside a handler (`_refuseUnlessOwner`) is not seen here; its row is written
    // with the id as sent like any refusal (the test above).
    const table = api.routeStancesForTesting();
    expect(NAMED_READ_ACTIONS.size).toBe(16);
    for (const action of NAMED_READ_ACTIONS) {
      const route = table.find((r) => `${r.method} ${r.path}` === action);
      expect(route, action).toBeDefined();
      expect(route?.scope, action).toBe('user');
      expect(route?.stance?.kind, action).not.toBe('owner-only');
    }
  });
  it('shows a mandate\'s write to a Google document the owner had not named with its title, read when asked and never stored', async () => {
    const db = inner().engine.engineDb.getDb();
    const log = new AuditLog(db);
    const principal = { kind: 'mandate' as const, email: 'ida@example.invalid', display: 'IDA', mandateId: 'TEST-MANDATE-VIEW' };
    const write = (c: string, id: string, targetNamed: boolean): void => {
      const target = `google_docs replace document=${id}`;
      log.record({ principal, correlationId: c, action: 'google_docs:replace', target, phase: 'attempt', targetNamed });
      log.record({ principal, correlationId: c, action: 'google_docs:replace', target, phase: 'returned' });
    };
    write('c-doc-unnamed', 'doc-unnamed-0001', false);
    write('c-doc-named', 'doc-named-000001', true);
    const engine = inner().engine as unknown as { getGoogleAuth(): unknown };
    const spy = vi.spyOn(engine, 'getGoogleAuth').mockReturnValue({ getAccessToken: async () => 'tok', hostPolicy: undefined });
    const docs = (page: Page): Array<[string | null | undefined, true | undefined, string | undefined]> =>
      page.entries.filter((e) => (e.target ?? '').includes('document=doc-')).map((e): [string | null | undefined, true | undefined, string | undefined] => [e.target, e.unnamed, e.title])
        // Both writes fall in the same millisecond here: compared by target, not by order.
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    try {
      mockGoogleFetch.mockImplementation(async () => new Response(JSON.stringify({ title: 'Kunden\u202Eliste' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const page = await (await ask('/api/access-trail', ownerCookie)).json() as Page;
      expect(docs(page)).toEqual([
        ['google_docs replace document=doc-named-000001', undefined, undefined],
        ['google_docs replace document=doc-unnamed-0001', true, 'Kundenliste'],
      ]);
      // Only the file the owner had not named is looked up.
      expect(mockGoogleFetch.mock.calls.map((c) => c[0])).toEqual(['https://docs.googleapis.com/v1/documents/doc-unnamed-0001?fields=title']);
      // The title is in the answer only, never in a row.
      const stored = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target LIKE '%Kunden%' OR action LIKE '%Kunden%'").get() as { n: number };
      expect(stored.n).toBe(0);

      // Google cannot be reached: the step keeps its mark and shows its ID.
      mockGoogleFetch.mockReset().mockImplementation(async () => { throw new Error('network down'); });
      const again = await (await ask('/api/access-trail', ownerCookie)).json() as Page;
      expect(docs(again)).toEqual([
        ['google_docs replace document=doc-named-000001', undefined, undefined],
        ['google_docs replace document=doc-unnamed-0001', true, undefined],
      ]);
    } finally {
      spy.mockRestore();
      mockGoogleFetch.mockReset();
    }
  });
});
