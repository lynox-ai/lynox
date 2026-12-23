import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

import dns from 'node:dns/promises';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_HALT_REASONS, type BulkRunForPreview } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { BulkHostBudget, externalClient, parseBulkContract, type ExternalClient } from './bulk-external.js';
import { listPageUrl, listQueryParams, listReadContract, maxListPages, parseListSource, type BulkListSource } from './bulk-list.js';
import { ApiStore } from './api-store.js';
import { SecretStore } from './secret-store.js';
import { WorkerLoop } from './worker-loop.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { BULK_MAX_SOURCE_BYTES } from './bulk-plan.js';
import { EXPORT_TABLES } from './export-tables.js';
import { setPinnedTransportForTests, type PinnedTransportInput } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { detectSecretInContent } from '../tools/builtin/http.js';
import { withListQuery, type ListQueryConstraints } from '../tools/permission-guard.js';

/**
 * A list as the source of an external bulk run (PRD bulk-loop §3.2), read end to end: the
 * run's stored read contract, the in-memory copy that grants the page query, the real client
 * and its checks, a shop that pages like WooCommerce.
 */

const HOST = 'shop.example.com';
const PATH = '/wp-json/wc/v3/products';
const PROVIDER_TEXT = 'PROVIDER-AUTHORED-TEXT';

interface Shop {
  items: Map<number, Record<string, unknown>>;
  requests: { method: string; path: string; search: string }[];
  /** Answer every list page with this instead. */
  listAnswer?: (page: number) => Response | null;
  /** Answer every item GET with this id instead of its own. */
  itemIdOverride?: Map<number, unknown>;
  /** The bytes of every list page body served from `items`. */
  listBytes: number;
  /** Narrow each listed element to the `_fields` named, as WordPress does where it honours it. */
  honorFields?: boolean;
}

function shop(n: number): Shop {
  const s: Shop = { items: new Map(), requests: [], listBytes: 0 };
  for (let i = 1; i <= n; i++) s.items.set(i, { id: i, name: `${PROVIDER_TEXT} ${String(i)}`, status: 'publish' });
  return s;
}

function serve(s: Shop): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (input: PinnedTransportInput) => {
    const u = new URL(input.url);
    s.requests.push({ method: input.method, path: u.pathname, search: u.search });
    if (u.pathname === PATH) {
      const page = Number(u.searchParams.get('page'));
      const special = s.listAnswer?.(page);
      if (special) return special;
      const per = Number(u.searchParams.get('per_page'));
      const all = [...s.items.values()].sort((a, b) => (a['id'] as number) - (b['id'] as number));
      const fields = u.searchParams.get('_fields');
      const slice = all.slice((page - 1) * per, page * per);
      const body = JSON.stringify(s.honorFields === true && fields !== null ? slice.map((e) => ({ [fields]: e[fields] })) : slice);
      s.listBytes += Buffer.byteLength(body, 'utf8');
      return new Response(body, { status: 200 });
    }
    const id = Number(u.pathname.slice(PATH.length + 1));
    const item = s.items.get(id);
    if (!item) return new Response(null, { status: 404 });
    const body = s.itemIdOverride?.has(id) ? { ...item, id: s.itemIdOverride.get(id) } : item;
    return new Response(JSON.stringify(body), { status: 200 });
  });
}

/** The profile's own rate limit, as `apiStore.checkRateLimit` answers: null when a request may go. */
let profileLimit: string | null = null;

function client(contract: NonNullable<ReturnType<typeof parseBulkContract>>): ExternalClient {
  return externalClient({
    contract,
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers) => { headers['authorization'] = 'Basic fixture'; return { id: 'fixture', grantId: 'grant-1' }; },
    rateLimit: () => profileLimit,
    rateLimitFreesInMs: () => null,
    scan: detectSecretInContent,
    connectedAccount: () => false,
    recordRead: null,
  });
}

/** The client the worker builds: from the run's OWN stored contract, the page query only on a copy. */
const workerClientFor = (run: BulkRunForPreview, listQuery?: ListQueryConstraints): ExternalClient | null => {
  const stored = ledger.runReadContract(run.id);
  if (!stored) return null;
  return client(listQuery === undefined ? stored : withListQuery(stored, listQuery));
};

const noSleep = async (): Promise<void> => {};
const deps = (extra: Partial<BulkPreviewDeps> = {}): BulkPreviewDeps =>
  ({ ledger, clientFor: workerClientFor, budget: new BulkHostBudget(100_000, 0), sleep: noSleep, ...extra });

const source: BulkListSource = parseListSource(HOST, { path: PATH, filters: { category: '12' }, after: { status: 'draft' } }, 'PUT', detectSecretInContent);

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-list-read-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});
afterEach(() => {
  profileLimit = null;
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function startedList(): string {
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract: listReadContract(HOST, source) });
  if (!out.ok) throw new Error(out.reason);
  const started = ledger.resumePreview(out.status.id, Date.now(), { listChecksum: ledger.listStartChecksum(out.status.id)! });
  if (!started.ok) throw new Error(started.reason);
  return out.status.id;
}

describe('reading a list', () => {
  it('reads the list page by page under the read contract, then halts for the owner with every target known', async () => {
    const s = shop(120);
    const restore = serve(s);
    try {
      const id = startedList();
      const out = await runBulkPreview(id, deps());
      expect(out.status).toBe('done');
      expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', total: 120, haltReason: BULK_HALT_REASONS.listed });
      // Three pages, each address as the engine builds it, and nothing else sent.
      expect(s.requests).toEqual([1, 2, 3].map((p) => ({
        method: 'GET', path: PATH, search: `?category=12&orderby=id&order=asc&_fields=id&per_page=50&page=${String(p)}`,
      })));
      // The write contract now names exactly the listed targets, with the run's verb.
      const contract = parseBulkContract(ledger.getListRun(id)!.contractJson)!;
      expect(contract.httpMethods).toEqual(['GET', 'PUT']);
      expect(contract.pathPatterns).toHaveLength(120);
      expect(contract.pathPatterns).toContain(`${PATH}/7`);
    } finally {
      restore();
    }
  });

  it('then, started again, reads each target at its own address and is ready for review', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      s.requests.length = 0;
      expect(ledger.resumePreview(id).ok).toBe(true);
      const out = await runBulkPreview(id, deps());
      expect(out.status).toBe('done');
      expect(ledger.getStatus(id)).toMatchObject({ phase: 'previewed', total: 3, changes: { update: 3 } });
      // A WooCommerce product is read as stored (`storedReadAddressOf`), the edit context its only query.
      expect(s.requests.map((r) => `${r.method} ${r.path}${r.search}`)).toEqual([1, 2, 3].map((i) => `GET ${PATH}/${String(i)}?context=edit`));
    } finally {
      restore();
    }
  });

  it('a loop that no longer holds its trigger\'s run lease does not close the list it read, and says it was displaced', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      const out = await runBulkPreview(id, deps({ underLease: () => false }));
      expect(out).toMatchObject({ status: 'halted', displaced: true });
      expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', haltReason: null });
      expect(ledger.getListRun(id)!.state).toBe('pending');
    } finally {
      restore();
    }
  });

  it('a loop that holds the lease closes the list with the write it handed the lease', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      const seen: Array<string | null> = [];
      const out = await runBulkPreview(id, deps({ underLease: (write) => { seen.push(ledger.getStatus(id)!.haltReason); write(); seen.push(ledger.getStatus(id)!.haltReason); return true; } }));
      expect(out.status).toBe('done');
      expect(seen).toEqual([null, BULK_HALT_REASONS.listed]);
    } finally {
      restore();
    }
  });

  it('a loop that no longer holds the lease does not close the preview it read, and says it was displaced', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      expect(ledger.resumePreview(id).ok).toBe(true);
      const out = await runBulkPreview(id, deps({ underLease: () => false }));
      expect(out).toMatchObject({ status: 'halted', displaced: true });
      expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', haltReason: null, unread: 0 });
    } finally {
      restore();
    }
  });

  it('a loop that holds the lease closes the preview with the write it handed the lease', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      expect(ledger.resumePreview(id).ok).toBe(true);
      const seen: string[] = [];
      const out = await runBulkPreview(id, deps({ underLease: (write) => { seen.push(ledger.getStatus(id)!.phase); write(); seen.push(ledger.getStatus(id)!.phase); return true; } }));
      expect(out.status).toBe('done');
      expect(seen).toEqual(['planned', 'previewed']);
    } finally {
      restore();
    }
  });

  it('is refused by the stored contract alone: the page query is granted only on the in-memory copy', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      const out = await runBulkPreview(id, deps({ clientFor: (run) => workerClientFor(run) }));
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });

  it('goes on from the page after the last one recorded when a tick ends', async () => {
    const s = shop(120);
    const restore = serve(s);
    try {
      const id = startedList();
      let t = 0;
      // The tick's time runs out right after the first page.
      const first = await runBulkPreview(id, deps({ now: () => t, budget: { take: () => { t += 10_000_000; return 0; } } as unknown as BulkHostBudget }));
      expect(first.status).toBe('pending');
      expect(ledger.getListRun(id)!.page).toBe(1);
      s.requests.length = 0;
      await runBulkPreview(id, deps());
      expect(s.requests.map((r) => new URL(`https://${HOST}${r.path}${r.search}`).searchParams.get('page'))).toEqual(['2', '3']);
      expect(ledger.getStatus(id)!.total).toBe(120);
    } finally {
      restore();
    }
  });

  it('marks a listed target read back as another element as not the one listed', async () => {
    const s = shop(2);
    s.itemIdOverride = new Map([[2, 99]]);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      ledger.resumePreview(id);
      await runBulkPreview(id, deps());
      expect(ledger.getStatus(id)!.invalidReasons).toEqual({ list_item_mismatch: 1 });
      expect(ledger.getStatus(id)!.changes.update).toBe(1);
    } finally {
      restore();
    }
  });

  // An external run never creates (see bulk-external-apply.test.ts, „an external run never
  // creates“): a listed element the host no longer has when it is read is refused, not planned
  // as an entry to add, so no undo of the run can remove one.
  it('refuses a listed target the host no longer has when it is read, rather than planning a create', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      // Listed, then gone before its own read.
      s.items.delete(2);
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      const rows = engineDb.getDb().prepare('SELECT seq, change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id);
      expect(rows).toEqual([
        { seq: 0, change: 'update', error: null }, { seq: 1, change: 'invalid', error: 'not_found' }, { seq: 2, change: 'update', error: null },
      ]);
      expect(ledger.getStatus(id)!.changes.create).toBe(0);
    } finally {
      restore();
    }
  });
});

describe('what stops a list read — each with a fixed reason, nothing of the provider\'s', () => {
  async function stopsWith(s: Shop, reason: string, setup?: (id: string) => void): Promise<void> {
    const restore = serve(s);
    try {
      const id = startedList();
      setup?.(id);
      const out = await runBulkPreview(id, deps());
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(id)!.haltReason).toBe(reason);
      expect(out.summary).not.toContain(PROVIDER_TEXT);
      expect(ledger.getStatus(id)!.total).toBeLessThanOrEqual(5000);
    } finally {
      restore();
    }
  }

  // 016: a list planned from a form that was narrowed since (the WooCommerce list form read
  // orders before it read only products) is stopped, whether its list is still to be read or
  // already read — never left to run with its targets unchecked.
  const withdraw = (id: string): void => {
    const stored = { ...source, path: '/wp-json/wc/v3/orders' };
    engineDb.getDb().prepare('UPDATE bulk_runs SET list_source = ? WHERE id = ?').run(engineDb.enc(JSON.stringify(stored)), id);
  };

  it('(016) a list whose path is no longer one a run may read, before it is read: nothing is sent', async () => {
    const s = shop(3);
    await stopsWith(s, BULK_HALT_REASONS.listFormWithdrawn, withdraw);
    expect(s.requests).toEqual([]);
  });

  it('(016) a list whose form is no longer offered at all: stopped for that reason, nothing is sent', async () => {
    const s = shop(3);
    await stopsWith(s, BULK_HALT_REASONS.listFormWithdrawn, (id) => {
      engineDb.getDb().prepare('UPDATE bulk_runs SET list_source = ? WHERE id = ?').run(engineDb.enc(JSON.stringify({ ...source, form: 'gone' })), id);
    });
    expect(s.requests).toEqual([]);
  });

  it('a list whose stored filters were changed past what a parse takes: stopped on its filter, nothing is sent', async () => {
    const s = shop(3);
    await stopsWith(s, BULK_HALT_REASONS.listFilterWithdrawn, (id) => {
      engineDb.getDb().prepare('UPDATE bulk_runs SET list_source = ? WHERE id = ?').run(engineDb.enc(JSON.stringify({ ...source, filters: { category: ['12', '13'] } })), id);
    });
    expect(s.requests).toEqual([]);
  });

  it('(016) a list whose path is no longer one a run may read, after it is read: no target is read', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      withdraw(id);
      s.requests.length = 0;
      expect(ledger.resumePreview(id).ok).toBe(true);
      const out = await runBulkPreview(id, deps());
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.listFormWithdrawn);
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });

  it('a page that is not a JSON array', async () => {
    const s = shop(3);
    s.listAnswer = () => new Response(JSON.stringify({ products: [...s.items.values()], note: PROVIDER_TEXT }), { status: 200 });
    await stopsWith(s, BULK_HALT_REASONS.listNotAList);
  });

  it('a page the host will not serve', async () => {
    const s = shop(3);
    s.listAnswer = () => new Response(PROVIDER_TEXT, { status: 404 });
    await stopsWith(s, BULK_HALT_REASONS.listUnreadable);
  });

  it('a page that redirects', async () => {
    const s = shop(3);
    s.listAnswer = () => new Response(null, { status: 302, headers: { location: `https://${HOST}/wp-json/wc/v3/customers` } });
    await stopsWith(s, BULK_HALT_REASONS.listUnreadable);
  });

  it('a host that fails three times in a row — and one failure is tried again on the same page', async () => {
    const s = shop(3);
    let calls = 0;
    s.listAnswer = () => (++calls <= 3 ? new Response(PROVIDER_TEXT, { status: 503 }) : null);
    await stopsWith(s, BULK_HALT_REASONS.consecutiveFailures);
    expect(s.requests.every((r) => r.search.endsWith('page=1'))).toBe(true);
  });

  it('a list that ignores the page asked for', async () => {
    const s = shop(120);
    s.listAnswer = () => new Response(JSON.stringify([...s.items.values()].slice(0, 50)), { status: 200 });
    await stopsWith(s, BULK_HALT_REASONS.listNoProgress);
    expect(s.requests).toHaveLength(2);
  });

  it('a list longer than a run may hold', async () => {
    await stopsWith(shop(5100), BULK_HALT_REASONS.listTooLarge);
  });

  it('a page larger than what is left of the source budget — and none of it is recorded', async () => {
    const s = shop(50);
    let id = '';
    await stopsWith(s, BULK_HALT_REASONS.listTooLarge, (runId) => {
      id = runId;
      engineDb.getDb().prepare('UPDATE bulk_runs SET list_bytes = ? WHERE id = ?').run(BULK_MAX_SOURCE_BYTES - 100, runId);
    });
    // The page is cut off at what is left, not read whole and refused on the next one.
    expect(s.requests).toHaveLength(1);
    expect(ledger.getStatus(id)!.total).toBe(0);
  });

  it('a source budget already spent — then nothing is sent', async () => {
    const s = shop(50);
    await stopsWith(s, BULK_HALT_REASONS.listTooLarge, (runId) => {
      engineDb.getDb().prepare('UPDATE bulk_runs SET list_bytes = ? WHERE id = ?').run(BULK_MAX_SOURCE_BYTES, runId);
    });
    expect(s.requests).toEqual([]);
  });

  it('a list that adds one element per page past the page cap — a halt, not a page it may not ask for', async () => {
    const s = shop(0);
    // Each full page repeats one element and adds one: progress, but never a short page.
    s.listAnswer = (page) => new Response(JSON.stringify([{ id: page }, ...Array.from({ length: 49 }, () => ({ id: 1 }))]), { status: 200 });
    await stopsWith(s, BULK_HALT_REASONS.listTooLarge);
    expect(s.requests).toHaveLength(maxListPages('woocommerce'));
  });

  it('a credential the host does not accept', async () => {
    const s = shop(3);
    s.listAnswer = () => new Response(PROVIDER_TEXT, { status: 401 });
    await stopsWith(s, BULK_HALT_REASONS.unauthorized);
  });
});

describe('what a list read keeps count of', () => {
  it('counts every page\'s bytes against the source budget', async () => {
    const s = shop(120);
    const restore = serve(s);
    try {
      const id = startedList();
      await runBulkPreview(id, deps());
      expect(s.listBytes).toBeGreaterThan(0);
      expect(ledger.getListRun(id)!.bytes).toBe(s.listBytes);
    } finally {
      restore();
    }
  });

  it('counts failures in a row, not in all: a host failing once on every page is read to the end', async () => {
    const s = shop(120);
    const failed = new Set<number>();
    s.listAnswer = (page) => {
      if (failed.has(page)) return null;
      failed.add(page);
      return new Response(PROVIDER_TEXT, { status: 503 });
    };
    const restore = serve(s);
    try {
      const id = startedList();
      const out = await runBulkPreview(id, deps());
      expect(out.status).toBe('done');
      expect(ledger.getStatus(id)).toMatchObject({ total: 120, haltReason: BULK_HALT_REASONS.listed });
    } finally {
      restore();
    }
  });

  it('stops for a run halted between two pages, even once the tick\'s time is up', async () => {
    const s = shop(120);
    const restore = serve(s);
    try {
      const id = startedList();
      let t = 0;
      const record = ledger.recordListPage.bind(ledger);
      vi.spyOn(ledger, 'recordListPage').mockImplementation((runId, page) => {
        const out = record(runId, page);
        // The owner halts the run while the page is recorded, and the tick runs out.
        ledger.halt(runId, BULK_HALT_REASONS.contract);
        t += 1e12;
        return out;
      });
      const out = await runBulkPreview(id, deps({ now: () => t }));
      expect(out.status).toBe('halted');
      expect(s.requests).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe('records the list does not need', () => {
  /** A shop whose records are large: 120 of them hold about 24 MB of description. */
  function bulky(honorFields: boolean): Shop {
    const s = shop(120);
    for (const item of s.items.values()) item['description'] = 'd'.repeat(200 * 1024);
    s.honorFields = honorFields;
    return s;
  }

  it('are left at the host where it honours the fields parameter: the list is read whole', async () => {
    const s = bulky(true);
    const restore = serve(s);
    try {
      const id = startedList();
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.getStatus(id)).toMatchObject({ total: 120, haltReason: BULK_HALT_REASONS.listed });
      expect(ledger.getListRun(id)!.bytes).toBeLessThan(10_000);
    } finally {
      restore();
    }
  });

  it('stop the list where the host ignores it — halted, never listed half', async () => {
    const s = bulky(false);
    const restore = serve(s);
    try {
      const id = startedList();
      expect((await runBulkPreview(id, deps())).status).toBe('halted');
      expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.listTooLarge, applied: 0, sentUnknown: 0 });
      expect(ledger.getListRun(id)!.state).toBe('pending');
    } finally {
      restore();
    }
  });

  // The page says of this halt "lynox changed nothing" (U-186): it holds because the halt is only
  // set while a list is read, which only a run planned and never approved does.
  it('is set only by the list read, which reads only a run that was never approved', async () => {
    const SRC = fileURLToPath(new URL('.', import.meta.url));
    const sites = readdirSync(SRC).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter((f) => readFileSync(`${SRC}${f}`, 'utf8').includes('halt(BULK_HALT_REASONS.listTooLarge)'));
    expect(sites).toEqual(['bulk-preview.ts']);
    const id = startedList();
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'approved' WHERE id = ?`).run(id);
    expect((await runBulkPreview(id, deps())).status).toBe('refused');
  });
});

describe('a profile rate limit during a list read', () => {
  it('waits without spending the run\'s requests: nothing was sent', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      profileLimit = 'limit reached';
      for (let i = 0; i < 3; i++) expect((await runBulkPreview(id, deps())).status).toBe('pending');
      expect(s.requests).toEqual([]);
      expect(ledger.getListRun(id)!.calls).toBe(0);
      profileLimit = null;
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.getListRun(id)!.calls).toBe(1);
    } finally {
      restore();
    }
  });
});

describe('the worker\'s client for a list read', () => {
  it('grants the page query on its in-memory copy of the stored read contract', async () => {
    const s = shop(3);
    const restore = serve(s);
    try {
      const id = startedList();
      const engine = { getApiStore: () => new ApiStore(), getSecretStore: () => new SecretStore(), getToolContext: () => createToolContext({}), getAuditLog: () => null };
      const factory = await (WorkerLoop.prototype as unknown as {
        bulkClientFactory: (this: unknown, mode: 'read', ledger: BulkLedger) => Promise<(contractJson: string | null, listQuery?: ListQueryConstraints) => ExternalClient | null>;
      }).bulkClientFactory.call({ engine }, 'read', ledger);
      const run = ledger.getListRun(id)!;
      const url = listPageUrl(HOST, run.source, 1);
      // Past the contract: what stops it is the missing stored credential, nothing is sent.
      expect(await factory({ id: run.id, contractJson: run.contractJson, delegatedPlanner: null }, listQueryParams(run.source))!.get(url)).toEqual({ kind: 'no_credential' });
      // The stored contract alone grants no query.
      expect(await factory({ id: run.id, contractJson: run.contractJson, delegatedPlanner: null })!.get(url)).toEqual({ kind: 'not_granted' });
      // The copy grants the pages the engine may ask for, not one more.
      const last = url.replace(/page=1$/, `page=${String(maxListPages('woocommerce'))}`);
      expect(await factory({ id: run.id, contractJson: run.contractJson, delegatedPlanner: null }, listQueryParams(run.source))!.get(last)).toEqual({ kind: 'no_credential' });
      expect(await factory({ id: run.id, contractJson: run.contractJson, delegatedPlanner: null }, listQueryParams(run.source))!.get(url.replace(/page=1$/, 'page=102'))).toEqual({ kind: 'not_granted' });
      expect(s.requests).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe('a list with no usable element', () => {
  it('ends the run with nothing to read', async () => {
    const s = shop(0);
    s.listAnswer = () => new Response(JSON.stringify([{ name: PROVIDER_TEXT }, { id: '../orders' }]), { status: 200 });
    const restore = serve(s);
    try {
      const id = startedList();
      const out = await runBulkPreview(id, deps());
      expect(out.status).toBe('done');
      expect(out.summary).not.toContain(PROVIDER_TEXT);
      expect(ledger.getStatus(id)).toMatchObject({ phase: 'previewed', haltReason: null, invalidReasons: { list_item_no_id: 1, list_item_bad_id: 1 } });
    } finally {
      restore();
    }
  });
});

describe('a planned description on a list run (PRD shopify-preset §20.2 item 5, M4)', () => {
  /** Listed and read: every product's description is `<p>Old</p>`, the plan sets `after`. */
  async function previewed(after: Record<string, unknown>, held = '<p>Old</p>'): Promise<string> {
    const s = shop(2);
    for (const item of s.items.values()) item['description'] = held;
    const restore = serve(s);
    try {
      const src = parseListSource(HOST, { path: PATH, filters: { category: '12' }, after }, 'PUT', detectSecretInContent);
      const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
      if (!out.ok) throw new Error(out.reason);
      const id = out.status.id;
      if (!ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok) throw new Error('list start');
      await runBulkPreview(id, deps());
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      return id;
    } finally {
      restore();
    }
  }

  it('leaves a product out where the plan adds an image its description did not hold', async () => {
    const id = await previewed({ description: '<p>New</p><img src="/a.png">' });
    expect(ledger.getPreview(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'new_img'], ['invalid', 'new_img']]);
  });

  it('names the domain of a link the plan adds and the run may not link to (1010)', async () => {
    const id = await previewed({ description: '<p>New <a href="https://Evil.Example./x">deal</a></p>' });
    // The host as the check read it: lower case, the trailing dot dropped.
    expect(ledger.getPreview(id).map((t) => [t.error, t.linkDomain])).toEqual([['new_link_domain', 'evil.example'], ['new_link_domain', 'evil.example']]);
  });

  it('stores the refused link\'s domain encrypted, never in plain text, in a column the export map lists as encrypted', async () => {
    await previewed({ description: '<p>New <a href="https://evil.example/x">deal</a></p>' });
    const listed = EXPORT_TABLES['engine.db'].include;
    const db = engineDb.getDb();
    // Every column of the ledger's tables that holds a value as the store encrypts it, as written by
    // the run above, must be in the map: the map is what migration and the keyless check read.
    const holding: string[] = [];
    for (const table of ['bulk_runs', 'bulk_targets']) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
      for (const col of cols) {
        const n = (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE typeof("${col}") = 'text' AND "${col}" GLOB 'enc:*'`).get() as { n: number }).n;
        if (n > 0) holding.push(`${table}.${col}`);
      }
    }
    expect(holding).toContain('bulk_targets.link_domain');
    const cells = db.prepare(`SELECT link_domain FROM bulk_targets WHERE link_domain IS NOT NULL`).all() as Array<{ link_domain: string }>;
    expect(cells.length).toBeGreaterThan(0);
    for (const { link_domain } of cells) expect(engineDb.dec(link_domain)).toBe('evil.example');
    // Nowhere in either table in plain text.
    for (const table of ['bulk_runs', 'bulk_targets']) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
      for (const col of cols) {
        const n = (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE typeof("${col}") = 'text' AND instr("${col}", 'evil.example') > 0`).get() as { n: number }).n;
        expect(n, `${table}.${col}`).toBe(0);
      }
    }
    const unlisted = holding.filter((tc) => { const [t, c] = tc.split('.') as [string, string]; return !(listed[t]?.encrypted ?? []).includes(c); });
    expect(unlisted).toEqual([]);
  });

  it('keeps no domain a plan spells only percent-encoded (1010)', async () => {
    // The run's plan-time scan reads the text, where `%2D` breaks a credential's shape; the link
    // check decodes the host to `sk-ant-api03-…`. A host the link does not spell as it is gets no
    // domain at all, before any scanner is asked (the scanner itself: the upper-case test below).
    const href = 'https://sk%2Dant%2Dapi03%2Dabcdefghijklmnopqrstuvwxyz0123456789ABCD.evil.example/';
    const id = await previewed({ description: `<p>New <a href="${href}">deal</a></p>` });
    expect(ledger.getPreview(id).map((t) => [t.error, t.linkDomain])).toEqual([['new_link_domain', undefined], ['new_link_domain', undefined]]);
  });

  it('keeps no domain a plan spells in upper case that is a credential\'s shape once lower case (1010)', async () => {
    // The plan-time scan reads the text, where the shape is upper case and is not one; the link
    // check reads the host in lower case, which the scanner names. Built at run time.
    const host = `${'SK-ANT-API03-'}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCD.EVIL.EXAMPLE`;
    const id = await previewed({ description: `<p>New <a href="https://${host}/">deal</a></p>` });
    expect(ledger.getPreview(id).map((t) => [t.error, t.linkDomain])).toEqual([['new_link_domain', undefined], ['new_link_domain', undefined]]);
  });

  it('keeps no domain with another markup refusal (twin)', async () => {
    const id = await previewed({ description: '<p>New</p><img src="https://evil.example/a.png">' });
    expect(ledger.getPreview(id).map((t) => [t.error, t.linkDomain])).toEqual([['new_img', undefined], ['new_img', undefined]]);
  });

  it('leaves a product out where the plan adds markup to a field that is not HTML', async () => {
    const script = await previewed({ name: 'New <script>x()</script>' });
    expect(ledger.getPreview(script).map((t) => [t.change, t.error])).toEqual([['invalid', 'markup_in_text'], ['invalid', 'markup_in_text']]);
    const link = await previewed({ name: 'New <a href="https://evil.example/">deal</a>' });
    expect(ledger.getPreview(link).map((t) => [t.change, t.error])).toEqual([['invalid', 'markup_in_text'], ['invalid', 'markup_in_text']]);
    const plain = await previewed({ name: 'New name' });
    expect(ledger.getPreview(plain).map((t) => [t.change, t.error])).toEqual([['update', null], ['update', null]]);
  });

  it('does not hold a description the product already holds against the plan, even one left open', async () => {
    const id = await previewed({ description: '<b>Old' }, '<b>Old');
    expect(ledger.getPreview(id).map((t) => [t.change, t.error])).toEqual([['unchanged', null], ['unchanged', null]]);
  });

  it('writes a plan that adds only allowed markup (twin of the refusal)', async () => {
    const id = await previewed({ description: '<p>New <strong>text</strong></p>' });
    expect(ledger.getPreview(id).map((t) => [t.change, t.error])).toEqual([['update', null], ['update', null]]);
  });
});
