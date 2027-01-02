/**
 * A Shopify store as the source of an external bulk run, read end to end: the plan, the list
 * read by id through the store's GraphQL API, the before-images, and the switch that stops it —
 * under the run's stored read contract, the in-memory copy that grants each exact body
 * (`withShopifyRead`), and the real client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }]) },
}));

// A preset without its pinned API version, for one test: the run then has no endpoint at all.
const noApiVersion = vi.hoisted(() => ({ on: false }));
vi.mock('./shopify-graphql.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shopify-graphql.js')>();
  return { ...actual, shopifyGraphqlEndpoint: (host: string) => (noApiVersion.on ? null : actual.shopifyGraphqlEndpoint(host)) };
});

import dns from 'node:dns/promises';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setPinnedTransportForTests } from './network-guard.js';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_HALT_REASONS, BULK_TARGET_TITLE_MAX, bulkTargetTitleCell, type BulkRunForPreview } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { BulkHostBudget, externalClient, externalWriter, graphqlWriteAnswer, parseBulkContract, type ExternalClient, type ExternalRead } from './bulk-external.js';
import {
  BULK_LIST_FORMS, SHOPIFY_FILTERED_LIST_FORM, isOfferedListSource, listPageUrl, listQueryParams, listReadContract, maxListPages, parseListSource,
  shopifyListFiltersOf, type BulkListSource,
} from './bulk-list.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { bulkWriterFor, runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { bulkRunContract, externalRunWriter } from './bulk-external-writer.js';
import { shopifyConnectedBy, shopifyMediaAccess, shopifyBeforeImage, shopifyContextOf, shopifyInFilter, shopifyListPage, shopifyNoMatchSentence, shopifyNoneLeftSentence, shopifyPairedAfter, shopifyProductWriteAccess, shopifySeoEntityFields, shopifyTargetIo, shopifyTitlesNotFound } from './bulk-shopify.js';
import { SHOPIFY_READ_DOCUMENTS, shopifyProductReadBody, shopifyProductWriteBody } from './shopify-graphql.js';
import { createToolContext } from './tool-context.js';
import { MARKUP_MAX_TAGS, canonicalHtml, htmlEqual, normalizeHtml } from './html-tree.js';
import { MARKUP_PARSER_RULE_VERSION, MARKUP_RULE_VERSION } from './bulk-html.js';
import { ApiStore } from './api-store.js';
import { TriggerStore } from './trigger-store.js';
import { SecretStore } from './secret-store.js';
import { REMINDER_BODY_MAX, WorkerLoop } from './worker-loop.js';
import { mintStorePass } from './store-pass.js';
import { withListQuery, withShopifyApply, withShopifyRead, type ListQueryConstraints, type ShopifyReadPhase } from '../tools/permission-guard.js';
import { bulkPlanTool, bulkPlanAnswer } from '../tools/builtin/bulk.js';
import type Anthropic from '@anthropic-ai/sdk';
import { runBulkJudge, type BulkJudgeDeps } from './bulk-judge.js';
import { SHOPIFY_CONTEXT_FIELDS, judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import type { callForStructuredJson } from './llm-helper.js';
import ts from 'typescript';
import { mentions } from '../../tests/helpers/source-calls.js';
import { FIXTURE_BASE, buildView, byFile, diskHost, fixtureView, listDiff, pinDiff, type Finding, type View, type Watched } from '../../tests/helpers/compiler-view.js';
import { BULK_MAX_TARGETS } from './bulk-plan.js';
import { BULK_NOTICES } from './bulk-notices.js';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';
import { EXPORT_TABLES } from './export-tables.js';

/** A connection that asked for and was granted `write_products`, confirmed under the current
 *  customer text: every field of a Shopify run is covered. */
const WRITES_PRODUCTS = { asked_scope: ['read_products', 'write_products'], granted_scope: ['read_products', 'write_products'] };
const confirmedGrant = (): unknown => ({ ...WRITES_PRODUCTS, consent_version: SHOPIFY_CONSENT_VERSION });
import type { IAgent } from '../types/index.js';

const HOST = 'acme.myshopify.com';
// The store connection of HOST, granted the scope image alt texts need (`shopifyMediaAccess`), so a
// plan in the image form gets past the scope check to what this file tests.
const IMAGE_WRITING_STORE = {
  getByHostname: (h: string) => h === HOST ? { base_url: `https://${HOST}`, auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: HOST.split('.')[0] }, scope: 'read_products write_products write_files' } }, oauth_grant: { granted_scope: ['read_products', 'write_products', 'write_files'], asked_scope: ['read_products', 'write_products', 'write_files'], store_binding: 'bound' } } : undefined,
};
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const gid = (n: number): string => `gid://shopify/Product/${String(n)}`;
const scan = (): null => null;
const FLAG = 'LYNOX_FEATURE_SHOPIFY_BULK_READ';

describe('shopifyListPage', () => {
  const page = (...nodes: unknown[]): unknown => ({ products: { nodes } });

  it('takes the nodes in id order, moving the cursor to the last product id', () => {
    expect(shopifyListPage(page({ id: gid(5) }, { id: gid(9) }), 4)).toEqual({
      kind: 'page', items: [{ key: gid(5), id: gid(5) }, { key: gid(9), id: gid(9) }], lastId: 9, count: 2,
    });
    expect(shopifyListPage(page(), 4)).toEqual({ kind: 'page', items: [], lastId: 4, count: 0 });
  });

  it('refuses a page that does not continue after the last id, or goes back within itself', () => {
    expect(shopifyListPage(page({ id: gid(4) }), 4)).toEqual({ kind: 'order' });
    expect(shopifyListPage(page({ id: gid(7) }, { id: gid(6) }), 4)).toEqual({ kind: 'order' });
    expect(shopifyListPage(page({ id: gid(7) }, { id: gid(7) }), 4)).toEqual({ kind: 'order' });
  });

  it('makes an unusable node an invalid target that leaves the cursor where it was', () => {
    const got = shopifyListPage(page('x', {}, { id: 7 }, { id: 'gid://shopify/Collection/8' }, { id: gid(9) }), 4);
    expect(got).toEqual({
      kind: 'page', lastId: 9, count: 5,
      items: [{ invalid: 'list_item_not_object' }, { invalid: 'list_item_no_id' }, { invalid: 'list_item_bad_id' }, { invalid: 'list_item_bad_id' }, { key: gid(9), id: gid(9) }],
    });
    expect(shopifyListPage(page({ id: 'nope' }), 4)).toMatchObject({ lastId: 4 });
  });

  it('leaves out, on a full page only, the unusable nodes after its last product: the next page holds them again', () => {
    const full = [...Array.from({ length: 248 }, (_, i) => ({ id: gid(i + 5) })), { id: 'x' }, { id: 'y' }];
    const got = shopifyListPage(page(...full), 4);
    expect(got).toMatchObject({ kind: 'page', lastId: 252, count: 250 });
    expect(got.kind === 'page' && got.items).toHaveLength(248);
    // Not on a short page, which is the last one, and not before the last product.
    expect(shopifyListPage(page({ id: gid(5) }, { id: 'x' }), 4)).toMatchObject({ items: [{ key: gid(5), id: gid(5) }, { invalid: 'list_item_bad_id' }] });
    const middle = [{ id: 'x' }, ...Array.from({ length: 249 }, (_, i) => ({ id: gid(i + 5) }))];
    expect(shopifyListPage(page(...middle), 4)).toMatchObject({ items: expect.arrayContaining([{ invalid: 'list_item_bad_id' }]) });
  });

  it('is no page where the nodes are not an array', () => {
    for (const data of [null, [], { products: null }, { products: { nodes: {} } }, { products: { edges: [] } }]) {
      expect(shopifyListPage(data, 0), JSON.stringify(data)).toEqual({ kind: 'not_a_list' });
    }
  });
});

describe('shopifyBeforeImage', () => {
  it('makes the product\'s fields flat, taking only those the answer holds', () => {
    // The read also answers the context's fields (type, vendor, tags): never part of the before-image.
    const product = { id: gid(3), title: 'Mug', descriptionHtml: '<p>x</p>', seo: { title: 'T', description: null }, vendor: 'v', productType: 'Cup', tags: ['a'] };
    expect(shopifyBeforeImage({ product }, gid(3))).toEqual({ value: { title: 'Mug', descriptionHtml: '<p>x</p>', seo_title: 'T', seo_description: null } });
    expect(shopifyBeforeImage({ product: { id: gid(3), seo: null } }, gid(3))).toEqual({ value: {} });
  });

  it('says why there is none: gone, another product, or not a product', () => {
    expect(shopifyBeforeImage({ product: null }, gid(3))).toEqual({ invalid: 'not_found' });
    expect(shopifyBeforeImage({ product: { id: gid(4), title: 'x' } }, gid(3))).toEqual({ invalid: 'list_item_mismatch' });
    for (const data of [null, {}, { product: 'x' }, { product: [] }]) {
      expect(shopifyBeforeImage(data, gid(3)), JSON.stringify(data)).toEqual({ invalid: 'before_not_object' });
    }
  });
});

describe('a Shopify list source', () => {
  const parse = (input: unknown, host = HOST): BulkListSource => parseListSource(host, input, 'PATCH', scan);

  it('is the store\'s products: no path, filters, id field or write verb', () => {
    const s = parse({ form: 'shopify', after: { seo_title: 'New', title: 'T' } });
    expect(s).toEqual({ form: 'shopify', path: '', filters: {}, idField: 'id', method: null, after: { seo_title: 'New', title: 'T' } });
    expect(isOfferedListSource(s)).toBe(true);
    expect(isOfferedListSource({ ...s, path: '/admin' })).toBe(false);
    expect(isOfferedListSource({ ...s, method: 'PATCH' })).toBe(false);
    // Filters belong to the filtered form only: under `shopify` they would be read as every product.
    expect(isOfferedListSource({ ...s, filters: { vendor: 'Acme' } })).toBe(false);
  });

  it('is refused off a store host, with a path or id field, and for a field the before-image has not', () => {
    expect(() => parse({ form: 'shopify', after: { title: 'x' } }, 'shop.example.com')).toThrow(/<store>\.myshopify\.com/);
    expect(() => parse({ form: 'shopify', after: { title: 'x' } }, 'admin.shopify.com')).toThrow(/<store>\.myshopify\.com/);
    for (const key of ['path', 'id_field']) {
      expect(() => parse({ form: 'shopify', [key]: 'x', after: { title: 'x' } }), key).toThrow(new RegExp(`source_list\\.${key} is not given`));
    }
    expect(() => parse({ form: 'shopify', after: { title: 'x', vendor: 'y' } })).toThrow(/may only set: title, descriptionHtml, seo_title, seo_description\./);
    expect(() => parse({ form: 'shopify', after: { id: 'x' } })).toThrow(/must not set the id field/);
    expect(() => parse({ form: 'shopify', after: {} })).toThrow(/non-empty object/);
  });

  // A judge's template (every field null) and a stored source pass the parse; an empty
  // description is refused where the planner writes one (bulk_plan, below).
  it('takes a description as text, and a judge\'s null template for it', () => {
    expect(parse({ form: 'shopify', after: { descriptionHtml: '<p>y</p>' } }).after).toEqual({ descriptionHtml: '<p>y</p>' });
    expect(parse({ form: 'shopify', after: { descriptionHtml: null } }).after).toEqual({ descriptionHtml: null });
  });

  it('is read under a contract that names no path and grants no write verb, with no page address or query', () => {
    const s = parse({ form: 'shopify', after: { title: 'x' } });
    expect(listReadContract(HOST, s)).toMatchObject({ httpMethods: ['GET'], hostPatterns: [HOST], pathPatterns: [] });
    expect(listQueryParams(s)).toBeUndefined();
    expect(() => listPageUrl(HOST, s, 1)).toThrow(/no page address/);
    expect(maxListPages('shopify')).toBe(Math.ceil(BULK_MAX_TARGETS / 250) + 1);
  });
});

// ── End to end ────────────────────────────────────────────────────────────────

interface Store {
  /** Product number → its fields. */
  products: Map<number, Record<string, unknown>>;
  /** Every request: its method and the variables of its body. */
  requests: { method: string; url: string; variables: Record<string, unknown> }[];
  /** Answer a list page after this id with this instead. */
  listAnswer?: (afterId: number) => unknown;
  /** Answer a product read with this instead. */
  productAnswer?: (id: string) => unknown;
  /** Answer a product write with this instead of applying it. */
  writeAnswer?: (id: string) => unknown;
  /** Product number → its product type, vendor and status (`ACTIVE`, as the store answers it), for a
   *  filtered list; a product not here has none of them. */
  groups?: Map<number, { product_type?: string; vendor?: string; status?: string }>;
}

/** A write's variables applied to a product the way Shopify applies `productUpdate`. */
function applyWrite(p: Record<string, unknown>, v: Record<string, unknown>): void {
  if ('title' in v) p['title'] = v['title'];
  if ('descriptionHtml' in v) p['descriptionHtml'] = v['descriptionHtml'];
  if ('seoTitle' in v || 'seoDescription' in v) p['seo'] = { title: v['seoTitle'] ?? null, description: v['seoDescription'] ?? null };
}

function store(n: number): Store {
  const s: Store = { products: new Map(), requests: [] };
  for (let i = 1; i <= n; i++) s.products.set(i * 10, { title: `T${String(i)}`, descriptionHtml: `<p>${String(i)}</p>`, seo: { title: null, description: `D${String(i)}` } });
  return s;
}

function serve(s: Store): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '23.227.38.65', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (req) => {
    const body = JSON.parse(req.body?.toString('utf8') ?? '{}') as { query?: string; variables?: Record<string, unknown> };
    const variables = body.variables ?? {};
    s.requests.push({ method: req.method, url: req.url, variables });
    if (body.query?.startsWith('mutation') === true) {
      const id = variables['id'] as string;
      const special = s.writeAnswer?.(id);
      if (special !== undefined) return new Response(JSON.stringify(special), { status: 200 });
      const p = s.products.get(Number(id.slice(id.lastIndexOf('/') + 1)));
      if (p !== undefined) applyWrite(p, variables);
      return new Response(JSON.stringify({ data: { productUpdate: { product: p === undefined ? null : { id }, userErrors: [] } } }), { status: 200 });
    }
    if (typeof variables['q'] === 'string') {
      // The search as the store reads it, strictly: a `$q` of another shape fails the test.
      // A term is one quoted value, or a list of them joined by OR in parentheses, all of one key.
      const m = /^id:>(\d+)((?: AND (?:(?:product_type|vendor|status|title):"[^"]*"|\((?:product_type|vendor|status|title):"[^"]*"(?: OR (?:product_type|vendor|status|title):"[^"]*")+\)))*)$/.exec(variables['q'])!;
      const afterId = Number(m[1]);
      const terms = [...m[2]!.matchAll(/ AND (?:\(([^)]*)\)|((?:product_type|vendor|status|title):"[^"]*"))/g)].map((t) => {
        const parts = [...(t[1] ?? t[2]!).matchAll(/(product_type|vendor|status|title):"([^"]*)"/g)];
        const key = parts[0]![1] as 'product_type' | 'vendor' | 'status' | 'title';
        if (parts.some((x) => x[1] !== key)) throw new Error(`an OR group mixes keys: ${variables['q'] as string}`);
        return [key, parts.map((x) => x[2]!)] as const;
      });
      const special = s.listAnswer?.(afterId);
      if (special !== undefined) return new Response(JSON.stringify(special), { status: 200 });
      // Matched like Shopify matches a quoted value: whole value, letter case ignored (measured,
      // M-F1), and diacritics folded, so `Gemuse` lists `Gemüse` too (measured, M-F2).
      const folded = (t: string): string => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
      // A title is the product's own, matched whole as the store's search takes it (measured 2026-12-13).
      const inGroup = (id: number): boolean => terms.every(([k, vs]) => {
        const held = k === 'title' ? s.products.get(id)?.['title'] as string | undefined : s.groups?.get(id)?.[k];
        return held !== undefined && vs.some((v) => folded(held) === folded(v));
      });
      const ids = [...s.products.keys()].filter((id) => id > afterId && inGroup(id)).sort((a, b) => a - b).slice(0, variables['n'] as number);
      return new Response(JSON.stringify({ data: { products: { nodes: ids.map((id) => ({ id: gid(id) })) } } }), { status: 200 });
    }
    const id = variables['id'] as string;
    const special = s.productAnswer?.(id);
    if (special !== undefined) return new Response(JSON.stringify(special), { status: 200 });
    const n = Number(id.slice(id.lastIndexOf('/') + 1));
    const p = s.products.get(n);
    // A product of a group answers its product type and vendor as the store holds them.
    const g = s.groups?.get(n);
    const group = { ...(g?.product_type !== undefined ? { productType: g.product_type } : {}), ...(g?.vendor !== undefined ? { vendor: g.vendor } : {}), ...(g?.status !== undefined ? { status: g.status } : {}) };
    return new Response(JSON.stringify({ data: { product: p === undefined ? null : { id, ...p, ...group } } }), { status: 200 });
  });
}

function client(contract: NonNullable<ReturnType<typeof parseBulkContract>>): ExternalClient {
  return externalClient({
    contract,
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers, _m, out) => {
      headers['X-Shopify-Access-Token'] = 'fixture';
      if (out !== undefined) out.pass = mintStorePass(`https://${HOST}`, 'X-Shopify-Access-Token', 'fixture');
      return { id: 'fixture', grantId: 'grant-1' };
    },
    rateLimit: () => null,
    rateLimitFreesInMs: () => null,
    scan,
    connectedAccount: () => true,
    recordRead: null,
  });
}

/** What the worker's client factory is handed, call by call. */
let minted: (ShopifyReadPhase | 'none')[];

/** The client the worker builds: from the run's OWN stored contract, each grant only on a copy. */
const workerClientFor = (run: BulkRunForPreview, listQuery?: ListQueryConstraints, shopifyRead?: ShopifyReadPhase): ExternalClient | null => {
  minted.push(shopifyRead ?? 'none');
  const stored = ledger.runReadContract(run.id);
  if (!stored) return null;
  if (shopifyRead !== undefined) return client(withShopifyRead(stored, HOST, shopifyRead));
  return client(listQuery === undefined ? stored : withListQuery(stored, listQuery));
};

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let restore: () => void;
let s: Store;

const deps = (extra: Partial<BulkPreviewDeps> = {}): BulkPreviewDeps =>
  ({ ledger, clientFor: workerClientFor, budget: new BulkHostBudget(100_000, 0), sleep: async () => {}, shopifyEnabled: () => true, ...extra });

const source = (after: Record<string, unknown> = { seo_title: 'New title' }): BulkListSource => parseListSource(HOST, { form: 'shopify', after }, 'PATCH', scan);

function startedList(src: BulkListSource = source()): string {
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
  if (!out.ok) throw new Error(out.reason);
  const started = ledger.resumePreview(out.status.id, Date.now(), { listChecksum: ledger.listStartChecksum(out.status.id)! });
  if (!started.ok) throw new Error(started.reason);
  return out.status.id;
}

beforeEach(() => {
  minted = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  s = store(0);
  restore = serve(s);
});
afterEach(() => {
  restore();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

function fill(n: number): void {
  for (const [k, v] of store(n).products) s.products.set(k, v);
}

describe('reading a store\'s product list', () => {
  it('reads page after page from the last id, each page under a grant minted for its one body, then halts for the owner', async () => {
    fill(300);
    const id = startedList();
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('done');
    // Two pages: 250 products, then the 50 after the 250th id (2500).
    expect(s.requests.map((r) => [r.method, r.url, r.variables['q']])).toEqual([['POST', ENDPOINT, 'id:>0'], ['POST', ENDPOINT, 'id:>2500']]);
    expect(minted).toEqual([{ phase: 'list', afterId: 0, filters: {} }, { phase: 'list', afterId: 2500, filters: {} }]);
    const list = ledger.getListRun(id)!;
    expect(list).toMatchObject({ state: 'done', page: 2, lastId: 3000, calls: 2 });
    expect(ledger.getStatus(id)).toMatchObject({ total: 300, phase: 'planned', haltReason: BULK_HALT_REASONS.listed, writeForm: 'unmeasured' });
    expect(ledger.externalTargetKeys(id).slice(0, 2)).toEqual([gid(10), gid(20)]);
    // The contract it closes with grants no write verb and names no path.
    expect(parseBulkContract(ledger.getListRun(id)!.contractJson)).toMatchObject({ httpMethods: ['GET'], pathPatterns: [] });
  });

  it('goes on in a later tick from the last id recorded, not from the start', async () => {
    fill(300);
    const id = startedList();
    // The first tick's time runs out once its first page is sent.
    const out1 = await runBulkPreview(id, deps({ now: () => (s.requests.length === 0 ? 0 : 1e12) }));
    expect(out1.status).toBe('pending');
    expect(ledger.getListRun(id)).toMatchObject({ state: 'pending', page: 1, lastId: 2500 });
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(s.requests.map((r) => r.variables['q'])).toEqual(['id:>0', 'id:>2500']);
  });

  it.each([
    ['a page out of id order', (a: number) => (a === 0 ? { data: { products: { nodes: [{ id: gid(20) }, { id: gid(10) }] } } } : undefined), BULK_HALT_REASONS.listOrder],
    ['a GraphQL error the engine has no row for', () => ({ errors: [{ message: 'x', extensions: { code: 'BAD_USER_INPUT' } }], data: null }), BULK_HALT_REASONS.listReadFailed],
    ['a closed store', () => ({ errors: [{ message: 'x', extensions: { code: 'SHOP_INACTIVE' } }] }), BULK_HALT_REASONS.shopInactive],
    ['a document too costly', () => ({ errors: [{ message: 'x', extensions: { code: 'MAX_COST_EXCEEDED' } }] }), BULK_HALT_REASONS.formCost],
    ['nodes that are not a list', () => ({ data: { products: { nodes: {} } } }), BULK_HALT_REASONS.listNotAList],
    ['a full page of unusable ids', () => ({ data: { products: { nodes: Array.from({ length: 250 }, () => ({ id: 'x' })) } } }), BULK_HALT_REASONS.listNoProgress],
  ])('halts on %s, recording nothing of that page', async (_name, answer, reason) => {
    fill(3);
    s.listAnswer = answer;
    const id = startedList();
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(reason);
    if (reason !== BULK_HALT_REASONS.listNoProgress) expect(ledger.getStatus(id)!.total).toBe(0);
    expect(out.summary).not.toContain('gid://');
  });
});

describe('reading a store\'s product list narrowed by a filter', () => {
  const filtered = (filters: Record<string, string | string[]>): BulkListSource =>
    parseListSource(HOST, { form: 'shopify', filters, after: { seo_title: 'New title' } }, 'PATCH', scan);
  /** Products 10..60; 20, 40 and 60 are tees, 40 and 60 of Acme, 50 an Acme mug, 30 of Beta. */
  function groups(): void {
    fill(6);
    s.groups = new Map([[20, { product_type: 'Tee' }], [30, { vendor: 'Beta' }], [40, { product_type: 'Tee', vendor: 'Acme' }], [50, { product_type: 'Mug', vendor: 'Acme' }], [60, { product_type: 'Tee', vendor: 'Acme' }]]);
  }
  /** Replace a planned run's stored source, then start it under the checksum of what is now stored. */
  function storedAs(id: string, src: unknown): void {
    engineDb.getDb().prepare('UPDATE bulk_runs SET list_source = ? WHERE id = ?').run(engineDb.enc(JSON.stringify(src)), id);
  }
  function planned(src: BulkListSource): string {
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
    if (!out.ok) throw new Error(out.reason);
    return out.status.id;
  }
  function start(id: string): void {
    const started = ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! });
    if (!started.ok) throw new Error(started.reason);
  }

  it('a loop that no longer holds its trigger\'s run lease does not close the store\'s list it read, and says it was displaced', async () => {
    groups();
    const id = startedList(filtered({ vendor: 'Acme', product_type: 'Tee' }));
    const out = await runBulkPreview(id, deps({ underLease: () => false }));
    expect(out).toMatchObject({ status: 'halted', displaced: true });
    expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', haltReason: null });
    expect(ledger.getListRun(id)!.state).toBe('pending');
  });

  it('a loop that holds the lease closes the store\'s list with the write it handed the lease', async () => {
    groups();
    const id = startedList(filtered({ vendor: 'Acme', product_type: 'Tee' }));
    const seen: Array<string | null> = [];
    const out = await runBulkPreview(id, deps({ underLease: (write) => { seen.push(ledger.getStatus(id)!.haltReason); write(); seen.push(ledger.getStatus(id)!.haltReason); return true; } }));
    expect(out.status).toBe('done');
    expect(seen).toEqual([null, BULK_HALT_REASONS.listed]);
  });

  it('is stored under the filtered form, and sends the filter in $q of every page and every grant', async () => {
    groups();
    const src = filtered({ vendor: 'Acme', product_type: 'Tee' });
    expect(src).toEqual({ form: SHOPIFY_FILTERED_LIST_FORM, path: '', filters: { vendor: 'Acme', product_type: 'Tee' }, idField: 'id', method: null, after: { seo_title: 'New title' } });
    const id = startedList(src);
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('done');
    // product_type before vendor, whatever order the planner wrote them in.
    expect(s.requests.map((r) => r.variables['q'])).toEqual(['id:>0 AND product_type:"Tee" AND vendor:"Acme"']);
    expect(minted).toEqual([{ phase: 'list', afterId: 0, filters: { vendor: 'Acme', product_type: 'Tee' } }]);
    expect(ledger.externalTargetKeys(id)).toEqual([gid(40), gid(60)]);
  });

  it('reads a list of values as one search, pages on with it, and leaves out a product spelled as none of them', async () => {
    fill(600);
    // 600 products, so the two listed groups fill more than one page: two groups listed, one not; one of the listed spelled with a fold only Shopify makes.
    s.groups = new Map([...s.products.keys()].map((k) => [k, { product_type: k % 3 === 0 ? 'Tee' : k % 3 === 1 ? 'Kaffee' : 'Mug' }]));
    const folded = [...s.products.keys()].find((k) => k % 3 === 1)!;
    s.groups.set(folded, { product_type: 'Kaffée' });
    const src = filtered({ product_type: ['Tee', 'Kaffee'] });
    expect(src.filters).toEqual({ product_type: ['Tee', 'Kaffee'] });
    const id = startedList(src);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const pages = s.requests.map((r) => r.variables['q']).filter((q) => typeof q === 'string');
    expect(pages[0]).toBe('id:>0 AND (product_type:"Tee" OR product_type:"Kaffee")');
    expect(pages.every((q) => / AND \(product_type:"Tee" OR product_type:"Kaffee"\)$/.test(q as string))).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
    expect(minted.length).toBeGreaterThan(1);
    for (const m of minted) expect(m).toMatchObject({ phase: 'list', filters: { product_type: ['Tee', 'Kaffee'] } });
    const listed = [...s.products.keys()].filter((k) => k % 3 !== 2).sort((a, b) => a - b);
    expect(ledger.externalTargetKeys(id)).toEqual(listed.map((k) => gid(k)));
    // The read of each listed product, under the flag: the check after it decides what stays.
    vi.stubEnv(FLAG, '1');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const preview = ledger.getPreview(id);
    // Kaffée is listed by the store's fold, and left out by the check, which does not fold.
    expect(preview.filter((t) => t.error === 'not_in_filter').map((t) => t.key)).toEqual([gid(folded)]);
  });

  // A run meant for the products the shop shows names status active: without it the search lists
  // drafts, archived products and gift cards too, and the targets name none of them as such.
  describe('a status', () => {
    /** Products 10..60: 20 a draft tee, 30 archived, 40 an active tee, 50 an active mug, 60 a gift card (active); 10 has no status. */
    function statuses(): void {
      fill(6);
      s.groups = new Map([[20, { product_type: 'Tee', status: 'DRAFT' }], [30, { status: 'ARCHIVED' }], [40, { product_type: 'Tee', status: 'ACTIVE' }], [50, { product_type: 'Mug', status: 'ACTIVE' }], [60, { product_type: 'Gift Card', status: 'ACTIVE' }]]);
    }

    it('is sent as a status term after the group, and lists only products of that status', async () => {
      statuses();
      const src = filtered({ status: 'active', product_type: 'Tee' });
      expect(src).toMatchObject({ form: SHOPIFY_FILTERED_LIST_FORM, filters: { status: 'active', product_type: 'Tee' } });
      const id = startedList(src);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(s.requests.map((r) => r.variables['q'])).toEqual(['id:>0 AND product_type:"Tee" AND status:"active"']);
      expect(minted).toEqual([{ phase: 'list', afterId: 0, filters: { status: 'active', product_type: 'Tee' } }]);
      expect(ledger.externalTargetKeys(id)).toEqual([gid(40)]);
    });

    it('takes a list of statuses as one search, any one of which matches', async () => {
      statuses();
      const id = startedList(filtered({ status: ['draft', 'archived'] }));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(s.requests.map((r) => r.variables['q'])).toEqual(['id:>0 AND (status:"draft" OR status:"archived")']);
      expect(ledger.externalTargetKeys(id)).toEqual([gid(20), gid(30)]);
    });

    it('leaves out a listed product whose read status is not the filter\'s, as not_in_filter', async () => {
      statuses();
      // A search that dropped the status term: the store lists every tee, the check after the read keeps the active one.
      s.listAnswer = (a) => (a === 0 ? { data: { products: { nodes: [{ id: gid(20) }, { id: gid(40) }] } } } : { data: { products: { nodes: [] } } });
      const id = startedList(filtered({ status: 'active' }));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      vi.stubEnv(FLAG, '1');
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.getPreview(id).filter((t) => t.error === 'not_in_filter').map((t) => t.key)).toEqual([gid(20)]);
    });

    const STATUS_NO_MATCH: [string, Record<string, string | string[]>, string][] = [
      ['en', { status: 'archived', product_type: 'Mug' }, 'List read: no product matches both the group and the status in the filter. Check them in the store, then ask lynox in a chat to plan the list again.'],
      ['de', { status: 'archived', product_type: 'Mug' }, 'Liste gelesen: Kein Produkt passt zugleich zur Gruppe und zum Status aus dem Filter. Prüf beides im Shop und bitte lynox im Chat, die Liste neu zu planen.'],
    ];
    it.each(STATUS_NO_MATCH)('says in %s that no product of the group matched %j among that status', async (lang, filters, text) => {
      statuses();
      const out = await runBulkPreview(startedList(filtered(filters)), deps({ notices: BULK_NOTICES[lang as 'en' | 'de'] }));
      expect(out.status).toBe('done');
      expect(out.summary.startsWith(`${text} `), out.summary).toBe(true);
      expect(out.summary.length).toBeLessThanOrEqual(REMINDER_BODY_MAX);
    });

    it('names the status alone when only a status filters, in both languages, one or several', () => {
      expect(shopifyNoMatchSentence({ status: 'draft' }, BULK_NOTICES.en)).toBe('List read: no product has the status in the filter. Check the products\' status in the store, then ask lynox in a chat to plan the list again.');
      expect(shopifyNoMatchSentence({ status: ['draft', 'archived'] }, BULK_NOTICES.de)).toBe('Liste gelesen: Kein Produkt hat einen der Status aus dem Filter. Prüf den Status der Produkte im Shop und bitte lynox im Chat, die Liste neu zu planen.');
      const all = { total: 2, invalidReasons: { not_in_filter: 2 } };
      expect(shopifyNoneLeftSentence({ status: 'active' }, all, BULK_NOTICES.en)).toBe('Preview: products found, but none with the status in the filter. Ask lynox in a chat to plan the list again.');
      expect(shopifyNoneLeftSentence({ status: 'active' }, all, BULK_NOTICES.de)).toBe('Vorschau: Produkte gefunden, aber keines hat den Status aus dem Filter. Bitte lynox im Chat, die Liste neu zu planen.');
      // A group with a status closes its first sentence with the clause; without one it reads as before.
      // A group read among one status names neither as the one to blame; without a status it reads as before.
      expect(shopifyNoneLeftSentence({ vendor: 'A', status: 'active' }, all, BULK_NOTICES.en)).toBe('Preview: products found, but none with both group and status as in the filter. Ask lynox in a chat to plan again with the spellings the store shows.');
      expect(shopifyNoneLeftSentence({ vendor: 'A', status: 'active' }, all, BULK_NOTICES.de)).toBe('Vorschau: Produkte gefunden, aber bei keinem stimmen Gruppe und Status beide mit dem Filter überein. Bitte lynox im Chat, mit den Schreibweisen aus dem Shop neu zu planen.');
      expect(shopifyNoneLeftSentence({ vendor: 'A' }, all, BULK_NOTICES.en)).toBe(BULK_NOTICES.en.listNoneLeft('vendor'));
    });
  });

  it('pages on from the last id with the same filter', async () => {
    fill(300);
    s.groups = new Map([...s.products.keys()].map((k) => [k, { product_type: 'Tee' }]));
    const id = startedList(filtered({ product_type: 'Tee' }));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(s.requests.map((r) => r.variables['q'])).toEqual(['id:>0 AND product_type:"Tee"', 'id:>2500 AND product_type:"Tee"']);
  });

  // The finding and the next step, word for word (ux U-123): the summary is pushed to the owner in
  // the owner's language and is what the task tool gives a model, so it holds no instruction to a
  // model, never the planner's value, and fits web push's cut with its counts.
  const NO_MATCH: [string, Record<string, string>, string][] = [
    ['en', { product_type: 'Hoodie Secret' }, 'List read: no product has the product type in the filter. Check the value in the store, then ask lynox in a chat to plan the list again.'],
    ['en', { vendor: 'Hoodie Secret' }, 'List read: no product has the vendor in the filter. Check the value in the store, then ask lynox in a chat to plan the list again.'],
    // Each value matches products here (tees; Beta's 30), but no product holds both.
    ['en', { product_type: 'Tee', vendor: 'Beta' }, 'List read: no product has both the product type and the vendor in the filter. Check both values in the store, then ask lynox in a chat to plan the list again.'],
    ['de', { product_type: 'Hoodie Secret' }, 'Liste gelesen: Kein Produkt hat den Produkttyp aus dem Filter. Prüf den Wert im Shop und bitte lynox im Chat, die Liste neu zu planen.'],
    ['de', { vendor: 'Hoodie Secret' }, 'Liste gelesen: Kein Produkt hat den Anbieter aus dem Filter. Prüf den Wert im Shop und bitte lynox im Chat, die Liste neu zu planen.'],
    ['de', { product_type: 'Tee', vendor: 'Beta' }, 'Liste gelesen: Kein Produkt hat zugleich Produkttyp und Anbieter aus dem Filter. Prüf beide Werte im Shop und bitte lynox im Chat, die Liste neu zu planen.'],
  ];
  it.each(NO_MATCH)('says in %s that no product matched %j: the push text word for word, then the counts', async (lang, filters, text) => {
    groups();
    const out = await runBulkPreview(startedList(filtered(filters)), deps({ notices: BULK_NOTICES[lang as 'en' | 'de'] }));
    expect(out.status).toBe('done');
    expect(out.summary.startsWith(`${text} `), out.summary).toBe(true);
    expect(out.summary.slice(text.length + 1)).toBe(BULK_NOTICES[lang as 'en' | 'de'].previewCounts(0, 0, 0, 0));
    expect(out.summary.length).toBeLessThanOrEqual(REMINDER_BODY_MAX);
    for (const instruction of ['Tell the user', 'Sag dem Nutzer', 'Hoodie', 'Secret', 'Beta']) expect(out.summary).not.toContain(instruction);
  });

  it('keeps the sentence of an empty list without a filter', async () => {
    const summary = (await runBulkPreview(startedList(), deps())).summary;
    expect(summary.startsWith('Bulk list read done. The list holds no target that could be planned.'), summary).toBe(true);
  });

  it('keeps the German sentence of an empty list without a filter', async () => {
    const summary = (await runBulkPreview(startedList(), deps({ notices: BULK_NOTICES.de }))).summary;
    expect(summary.startsWith('Liste gelesen. Sie enthält kein Ziel, das sich planen lässt.'), summary).toBe(true);
  });

  // Shopify's search folds diacritics (M-F2): `Gemuse` lists `Gemüse` too. The preview compares
  // each listed product with the filter on the raw read answer, up to ASCII letter case only
  // (PRD shopify-preset §22.4), and leaves out what the filter does not name.
  describe('a product the search lists under a folded spelling', () => {
    const FOLDED: [string, 'product_type' | 'vendor'][] = [['product type', 'product_type'], ['vendor', 'vendor']];
    /** 10 holds the value, 20 its diacritic neighbour, 30 the value in ASCII capitals. */
    function neighbours(key: 'product_type' | 'vendor'): void {
      fill(3);
      s.groups = new Map([[10, { [key]: 'Gemuse' }], [20, { [key]: 'Gemüse' }], [30, { [key]: 'GEMUSE' }]]);
    }
    async function read(src: BulkListSource): Promise<string> {
      vi.stubEnv(FLAG, '1');
      const id = startedList(src);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      // The store's search listed all three: the folded neighbour is the engine's to leave out.
      expect(ledger.externalTargetKeys(id)).toEqual([gid(10), gid(20), gid(30)]);
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      return id;
    }
    const apply = (id: string): Promise<{ status: string }> => runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
      writerFor: (run) => bulkWriterFor(run, null, (r) => {
        const granted = ledger.shopifyApplyOf(r.id);
        const stored = ledger.approvedRunContract(r.id);
        if (granted === null || stored === null) return null;
        const c = client(withShopifyApply(stored, HOST, granted, r.id));
        return externalWriter(c, { sleep: async () => {}, io: shopifyTargetIo(c, ENDPOINT) });
      }),
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each(FOLDED)('is listed by the %s filter, left out as not_in_filter, and never written, while ASCII capitals pass', async (_name, key) => {
      neighbours(key);
      const id = await read(filtered({ [key]: 'Gemuse' }));
      expect(ledger.getPreview(id).map((t) => [t.key, t.change, t.error])).toEqual([
        [gid(10), 'update', null], [gid(20), 'invalid', 'not_in_filter'], [gid(30), 'update', null],
      ]);
      expect(ledger.getStatus(id)!.invalidReasons).toEqual({ not_in_filter: 1 });
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
      expect(ledger.shopifyApplyOf(id)!.writes.map((w) => w.gid)).not.toContain(gid(20));
      s.requests.length = 0;
      await apply(id);
      expect(ledger.confirmProbe(id)).toEqual({ ok: true });
      expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
      await apply(id);
      expect(s.requests.filter((r) => 'seoTitle' in r.variables).map((r) => r.variables['id'])).toEqual([gid(10), gid(30)]);
      expect(s.products.get(20)!['seo']).toEqual({ title: null, description: 'D2' });
    });

    // Found in the dress rehearsal of the filtered run on the development store (05.11.): the
    // resume after the probe cleared every unwritten target's error, the reason a left-out
    // product's sentence is read from included.
    it('keeps the reason of every left-out product through the resume, and clears a failed write to retry it', async () => {
      fill(4);
      s.groups = new Map([[10, { product_type: 'Gemuse' }], [20, { product_type: 'Gemüse' }], [30, { product_type: 'Gemuse' }], [40, { product_type: 'Gemuse' }]]);
      // 30 is listed, then gone when it is read.
      s.productAnswer = (id) => id === gid(30) ? { data: { product: null } } : undefined;
      vi.stubEnv(FLAG, '1');
      const id = startedList(filtered({ product_type: 'Gemuse' }));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.externalTargetKeys(id)).toEqual([gid(10), gid(20), gid(30), gid(40)]);
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      const reasons = (): (string | null)[] => ledger.getPreview(id).map((t) => t.error);
      expect(reasons()).toEqual([null, 'not_in_filter', 'not_found', null]);
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
      await apply(id);
      // The counter-witness: a target the run may write whose write failed is retried, so its error goes.
      const forty = ledger.getPreview(id).find((t) => t.key === gid(40))!;
      ledger.recordFailed(id, forty.seq, 'write_failed');
      expect(reasons()).toEqual([null, 'not_in_filter', 'not_found', 'write_failed']);
      expect(ledger.confirmProbe(id)).toEqual({ ok: true });
      expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
      expect(reasons()).toEqual([null, 'not_in_filter', 'not_found', null]);
      expect(ledger.getStatus(id)!.invalidReasons).toEqual({ not_in_filter: 1, not_found: 1 });
      await apply(id);
      expect(ledger.getPreview(id).map((t) => [t.error, t.written])).toEqual([[null, true], ['not_in_filter', false], ['not_found', false], [null, true]]);
    });

    it('leaves out a product whose answer lacks the filtered field, and keeps the summary of a list that kept some', async () => {
      neighbours('product_type');
      // 30 lists under the filter, but its read answers no product type: fail closed.
      s.productAnswer = (id) => id === gid(30) ? { data: { product: { id, title: 'T3', descriptionHtml: '<p>3</p>', seo: { title: null, description: 'D3' } } } } : undefined;
      vi.stubEnv(FLAG, '1');
      const id = startedList(filtered({ product_type: 'Gemuse' }));
      await runBulkPreview(id, deps());
      expect(ledger.resumePreview(id).ok).toBe(true);
      const out = await runBulkPreview(id, deps());
      expect(ledger.getPreview(id).map((t) => t.error)).toEqual([null, 'not_in_filter', 'not_in_filter']);
      expect(out.summary.startsWith('Bulk preview done.'), out.summary).toBe(true);
    });

    // ux U-143, all six word for word: the finding, then the way out that changes what is checked.
    it('words every case as ux decided it (U-143)', () => {
      expect([BULK_NOTICES.en.listNoneLeft('product_type'), BULK_NOTICES.en.listNoneLeft('vendor'), BULK_NOTICES.en.listNoneLeft('both')]).toEqual([
        'Preview: products found, but none with the product type spelled as in the filter. Ask lynox in a chat to plan again with the spelling the store shows.',
        'Preview: products found, but none with the vendor spelled as in the filter. Ask lynox in a chat to plan again with the spelling the store shows.',
        'Preview: products found, but none with both product type and vendor spelled as in the filter. Ask lynox in a chat to plan again with the spellings the store shows.',
      ]);
      expect([BULK_NOTICES.de.listNoneLeft('product_type'), BULK_NOTICES.de.listNoneLeft('vendor'), BULK_NOTICES.de.listNoneLeft('both')]).toEqual([
        'Vorschau: Produkte gefunden, aber bei keinem ist der Produkttyp wie im Filter geschrieben. Bitte lynox im Chat, mit der Schreibweise aus dem Shop neu zu planen.',
        'Vorschau: Produkte gefunden, aber bei keinem ist der Anbieter wie im Filter geschrieben. Bitte lynox im Chat, mit der Schreibweise aus dem Shop neu zu planen.',
        'Vorschau: Produkte gefunden, aber bei keinem sind Produkttyp und Anbieter beide wie im Filter geschrieben. Bitte lynox im Chat, mit der Schreibweise aus dem Shop neu zu planen.',
      ]);
    });

    // ux U-175: with a list of values the sentences speak of values; one value each reads as above.
    it('words every case of a filter with a list of values as ux decided it (U-175)', () => {
      const en = BULK_NOTICES.en; const de = BULK_NOTICES.de;
      expect([en.listNoMatch('product_type', true), en.listNoMatch('vendor', true), en.listNoMatch('both', true)]).toEqual([
        'List read: no product has any of the product types in the filter. Check the values in the store, then ask lynox in a chat to plan the list again.',
        'List read: no product has any of the vendors in the filter. Check the values in the store, then ask lynox in a chat to plan the list again.',
        'List read: no product has both a product type and a vendor in the filter. Check the values in the store, then ask lynox in a chat to plan the list again.',
      ]);
      expect([de.listNoMatch('product_type', true), de.listNoMatch('vendor', true), de.listNoMatch('both', true)]).toEqual([
        'Liste gelesen: Kein Produkt hat einen der Produkttypen aus dem Filter. Prüf die Werte im Shop und bitte lynox im Chat, die Liste neu zu planen.',
        'Liste gelesen: Kein Produkt hat einen der Anbieter aus dem Filter. Prüf die Werte im Shop und bitte lynox im Chat, die Liste neu zu planen.',
        'Liste gelesen: Kein Produkt hat zugleich einen Produkttyp und einen Anbieter aus dem Filter. Prüf die Werte im Shop und bitte lynox im Chat, die Liste neu zu planen.',
      ]);
      expect([en.listNoneLeft('product_type', true), en.listNoneLeft('vendor', true), en.listNoneLeft('both', true)]).toEqual([
        'Preview: products found, but none with a product type spelled as one in the filter. Ask lynox in a chat to plan again with the spellings the store shows.',
        'Preview: products found, but none with a vendor spelled as one in the filter. Ask lynox in a chat to plan again with the spellings the store shows.',
        'Preview: products found, but none with both product type and vendor spelled as a value in the filter. Ask lynox in a chat to plan again with the spellings the store shows.',
      ]);
      expect([de.listNoneLeft('product_type', true), de.listNoneLeft('vendor', true), de.listNoneLeft('both', true)]).toEqual([
        'Vorschau: Produkte gefunden, aber bei keinem ist der Produkttyp so geschrieben wie einer im Filter. Bitte lynox im Chat, mit den Schreibweisen aus dem Shop neu zu planen.',
        'Vorschau: Produkte gefunden, aber bei keinem ist der Anbieter so geschrieben wie einer im Filter. Bitte lynox im Chat, mit den Schreibweisen aus dem Shop neu zu planen.',
        'Vorschau: Produkte gefunden, aber bei keinem sind Produkttyp und Anbieter beide wie im Filter geschrieben. Bitte lynox im Chat, mit den Schreibweisen aus dem Shop neu zu planen.',
      ]);
      // One value each: the sentence of U-143/U-123, unchanged, whether `many` is left out or false.
      for (const say of [en, de]) for (const kind of ['product_type', 'vendor', 'both'] as const) {
        expect(say.listNoMatch(kind, false)).toBe(say.listNoMatch(kind));
        expect(say.listNoneLeft(kind, false)).toBe(say.listNoneLeft(kind));
      }
    });

    it('picks the sentence of values when any filter lists them, and of one value otherwise', () => {
      const say = BULK_NOTICES.en; const all = { total: 2, invalidReasons: { not_in_filter: 2 } };
      expect(shopifyNoneLeftSentence({ product_type: ['Tee', 'Mug'] }, all, say)).toBe(say.listNoneLeft('product_type', true));
      expect(shopifyNoneLeftSentence({ product_type: 'Tee', vendor: ['A', 'B'] }, all, say)).toBe(say.listNoneLeft('both', true));
      expect(shopifyNoneLeftSentence({ product_type: 'Tee', vendor: 'A' }, all, say)).toBe(say.listNoneLeft('both'));
      expect(shopifyNoMatchSentence({ vendor: ['A', 'B'] }, say)).toBe(say.listNoMatch('vendor', true));
      expect(shopifyNoMatchSentence({ vendor: 'A' }, say)).toBe(say.listNoMatch('vendor'));
      // A list of statuses is counted for a status alone, never for a group: one type beside it is one type.
      expect(shopifyNoMatchSentence({ status: ['draft', 'archived'] }, say)).toBe(say.listNoMatch('status', true));
      expect(shopifyNoMatchSentence({ status: 'draft' }, say)).toBe(say.listNoMatch('status'));
      expect(shopifyNoneLeftSentence({ product_type: 'Tee', status: ['draft', 'archived'] }, all, say)).toBe(say.listNoneLeft('group_status'));
      expect(shopifyNoMatchSentence({ product_type: 'Tee', status: ['draft', 'archived'] }, say)).toBe(say.listNoMatch('group_status'));
    });

    it('says nothing of a run without targets, or of one where another reason left a target out', () => {
      const say = BULK_NOTICES.en;
      expect(shopifyNoneLeftSentence({ product_type: 'Gemuse' }, { total: 0, invalidReasons: {} }, say)).toBeNull();
      expect(shopifyNoneLeftSentence({ product_type: 'Gemuse' }, { total: 2, invalidReasons: { not_in_filter: 1, read_failed: 1 } }, say)).toBeNull();
      expect(shopifyNoneLeftSentence({ product_type: 'Gemuse' }, null, say)).toBeNull();
      expect(shopifyNoneLeftSentence({}, { total: 2, invalidReasons: { not_in_filter: 2 } }, say)).toBeNull();
      // Twin: the same run with every target out as not_in_filter says it.
      expect(shopifyNoneLeftSentence({ product_type: 'Gemuse' }, { total: 2, invalidReasons: { not_in_filter: 2 } }, say)).toBe(say.listNoneLeft('product_type'));
    });

    it('fits web push\'s cut with the largest counts a run can have, in both languages and for every filter', () => {
      for (const say of [BULK_NOTICES.en, BULK_NOTICES.de]) for (const kind of ['product_type', 'vendor', 'both', 'status', 'group_status'] as const) {
        // The sentence comes only when every target is out as not_in_filter: its counts are 0 read
        // or judged and N invalid of N, at most BULK_MAX_TARGETS.
        const counts = [say.previewCounts(0, BULK_MAX_TARGETS, 0, BULK_MAX_TARGETS), say.judgeCounts(0, BULK_MAX_TARGETS, 0, BULK_MAX_TARGETS)];
        for (const c of counts) for (const many of [false, true]) expect(`${say.listNoneLeft(kind, many)} ${c}`.length, `${kind} ${String(many)} ${c}`).toBeLessThanOrEqual(REMINDER_BODY_MAX);
        // A list that matched nothing has read nothing: its counts are all 0.
        for (const many of [false, true]) expect(`${say.listNoMatch(kind, many)} ${say.previewCounts(0, 0, 0, 0)}`.length, `${kind} ${String(many)}`).toBeLessThanOrEqual(REMINDER_BODY_MAX);
      }
    });

    it.each([
      ['en', { product_type: 'Gemuse' }, 'Preview: products found, but none with the product type spelled as in the filter. Ask lynox in a chat to plan again with the spelling the store shows.'],
      ['de', { vendor: 'Gemuse' }, 'Vorschau: Produkte gefunden, aber bei keinem ist der Anbieter wie im Filter geschrieben. Bitte lynox im Chat, mit der Schreibweise aus dem Shop neu zu planen.'],
      ['en', { product_type: 'Gemuse', vendor: 'Gemuse' }, 'Preview: products found, but none with both product type and vendor spelled as in the filter. Ask lynox in a chat to plan again with the spellings the store shows.'],
      ['de', { product_type: 'Gemuse', vendor: 'Gemuse' }, 'Vorschau: Produkte gefunden, aber bei keinem sind Produkttyp und Anbieter beide wie im Filter geschrieben. Bitte lynox im Chat, mit der Schreibweise aus dem Shop neu zu planen.'],
    ])('says in %s that the search listed products none of which is spelled as %j, when every listed one fell out as not_in_filter', async (lang, filters, text) => {
      fill(2);
      const spelled = (v: string): Record<string, string> => Object.fromEntries(Object.keys(filters).map((k) => [k, v]));
      s.groups = new Map([[10, spelled('Gemüse')], [20, spelled('Gémuse')]]);
      vi.stubEnv(FLAG, '1');
      const id = startedList(filtered(filters));
      await runBulkPreview(id, deps({ notices: BULK_NOTICES[lang as 'en' | 'de'] }));
      expect(ledger.externalTargetKeys(id)).toEqual([gid(10), gid(20)]);
      expect(ledger.resumePreview(id).ok).toBe(true);
      const out = await runBulkPreview(id, deps({ notices: BULK_NOTICES[lang as 'en' | 'de'] }));
      expect(out.status).toBe('done');
      // Word for word, then the counts, within web push's cut; never the planner's value.
      expect(out.summary.startsWith(`${text} `), out.summary).toBe(true);
      expect(out.summary.slice(text.length + 1)).toBe(BULK_NOTICES[lang as 'en' | 'de'].previewCounts(0, 2, 0, 2));
      expect(out.summary.length).toBeLessThanOrEqual(REMINDER_BODY_MAX);
      expect(out.summary).not.toContain('Gemuse');
    });
  });

  it.each([
    ['a value the rule no longer takes', { form: SHOPIFY_FILTERED_LIST_FORM, filters: { vendor: 'Acme OR x' } }, BULK_HALT_REASONS.listFilterWithdrawn],
    ['a key the rule does not know', { form: SHOPIFY_FILTERED_LIST_FORM, filters: { tag: 'Acme' } }, BULK_HALT_REASONS.listFilterWithdrawn],
    ['no filter at all', { form: SHOPIFY_FILTERED_LIST_FORM, filters: {} }, BULK_HALT_REASONS.listFilterWithdrawn],
    ['filters under the unfiltered form', { form: 'shopify', filters: { vendor: 'Acme' } }, BULK_HALT_REASONS.listFormWithdrawn],
  ])('halts before anything is minted or sent on a stored source with %s', async (_name, change, reason) => {
    groups();
    const id = planned(filtered({ vendor: 'Acme' }));
    storedAs(id, { ...filtered({ vendor: 'Acme' }), ...change });
    start(id);
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(reason);
    expect(minted).toEqual([]);
    expect(s.requests).toEqual([]);
  });

  it('a loop that no longer holds its trigger\'s run lease writes no halt on a withdrawn source and says it was displaced', async () => {
    groups();
    const id = planned(filtered({ vendor: 'Acme' }));
    storedAs(id, { ...filtered({ vendor: 'Acme' }), filters: { tag: 'Acme' } });
    start(id);
    const out = await runBulkPreview(id, deps({ underLease: () => false }));
    expect(out).toMatchObject({ status: 'halted', displaced: true });
    expect(ledger.getStatus(id)!.haltReason).toBeNull();
    expect(minted).toEqual([]);
    expect(s.requests).toEqual([]);
  });

  it('a loop that holds the lease halts a withdrawn source with the write it handed the lease', async () => {
    groups();
    const id = planned(filtered({ vendor: 'Acme' }));
    storedAs(id, { ...filtered({ vendor: 'Acme' }), filters: { tag: 'Acme' } });
    start(id);
    const seen: Array<string | null> = [];
    const out = await runBulkPreview(id, deps({ underLease: (write) => { seen.push(ledger.getStatus(id)!.haltReason); write(); seen.push(ledger.getStatus(id)!.haltReason); return true; } }));
    expect(out.status).toBe('halted');
    expect(out.displaced).toBeUndefined();
    expect(seen).toEqual([null, BULK_HALT_REASONS.listFilterWithdrawn]);
  });

  it('is refused by an engine from before the filter, which read a shopify source as every product', () => {
    // isOfferedListSource as it stood before the filtered form, verbatim but for the import names:
    // the filtered form is neither `shopify` nor a list form of its own, so the old engine halts.
    const before = (source: BulkListSource): boolean => {
      if (source.form === 'shopify') return source.path === '' && source.method === null;
      return Object.hasOwn(BULK_LIST_FORMS, source.form) && BULK_LIST_FORMS[source.form as keyof typeof BULK_LIST_FORMS].path.test(source.path);
    };
    expect(before(filtered({ vendor: 'Acme' }))).toBe(false);
    expect(before(source())).toBe(true);
  });

  it('binds the start checksum to the filter, in both directions', () => {
    const id = planned(filtered({ vendor: 'Acme' }));
    const shown = ledger.listStartChecksum(id)!;
    // Another value, no filter, and back to the shown one.
    storedAs(id, filtered({ vendor: 'Acmf' }));
    expect(ledger.listStartChecksum(id)).not.toBe(shown);
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: shown })).toEqual({ ok: false, reason: 'checksum' });
    storedAs(id, source());
    expect(ledger.listStartChecksum(id)).not.toBe(shown);
    // Back to the source as recorded: the shown checksum holds again.
    storedAs(id, ledger.getListRun(planned(filtered({ vendor: 'Acme' })))!.source);
    expect(ledger.listStartChecksum(id)).toBe(shown);
    // And an unfiltered run's checksum moves when a filter is added.
    const all = planned(source());
    const shownAll = ledger.listStartChecksum(all)!;
    storedAs(all, filtered({ vendor: 'Acme' }));
    expect(ledger.resumePreview(all, Date.now(), { listChecksum: shownAll })).toEqual({ ok: false, reason: 'checksum' });
  });

  it('shows the owner the filters of a store\'s product list, none as {} so the page names every status, and nothing for its images', () => {
    expect(shopifyListFiltersOf({ source: filtered({ product_type: 'Tee', vendor: 'Acme' }) })).toEqual({ product_type: 'Tee', vendor: 'Acme' });
    expect(shopifyListFiltersOf({ source: filtered({ status: 'active' }) })).toEqual({ status: 'active' });
    expect(shopifyListFiltersOf({ source: source() })).toEqual({});
    expect(shopifyListFiltersOf({ source: parseListSource(HOST, { form: 'shopify_media', after: { alt: 'x' } }, 'PATCH', scan) })).toBeNull();
    expect(shopifyListFiltersOf(null)).toBeNull();
  });
});

// A run over a few products the owner names by title (to try lynox on one product first).
describe('reading a store\'s products named by title', () => {
  const named = (title: string | string[]): BulkListSource =>
    parseListSource(HOST, { form: 'shopify', filters: { title }, after: { seo_title: 'New title' } }, 'PATCH', scan);
  /** Read each listed product too, under the flag, as the owner's start does. */
  async function previewed(id: string): Promise<Awaited<ReturnType<typeof runBulkPreview>>> {
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    vi.stubEnv(FLAG, '1');
    expect(ledger.resumePreview(id).ok).toBe(true);
    return runBulkPreview(id, deps());
  }

  it('lists exactly the products of that title, under a grant for that title', async () => {
    fill(4);
    const id = startedList(named('T2'));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(s.requests.map((r) => r.variables['q'])).toEqual(['id:>0 AND title:"T2"']);
    expect(minted).toEqual([{ phase: 'list', afterId: 0, filters: { title: 'T2' } }]);
    expect(ledger.externalTargetKeys(id)).toEqual([gid(20)]);
  });

  it('previews the products found and says how many named titles no product holds, without naming them', async () => {
    fill(4);
    const id = startedList(named(['T3', 'Gibt es nicht']));
    const out = await previewed(id);
    expect(out.status).toBe('done');
    expect(ledger.getStatus(id)!.phase).toBe('previewed');
    expect(ledger.getPreview(id).map((t) => t.key)).toEqual([gid(30)]);
    expect(out.summary).toContain(BULK_NOTICES.en.titlesNotFound(1, 2));
    expect(out.summary).not.toContain('Gibt es nicht');
    expect(shopifyTitlesNotFound(ledger.getListRun(id)!.source.filters, ledger.targetTitles(id, 5), ledger.getStatus(id)!.total)).toEqual(['Gibt es nicht']);
  });

  it('says nothing is missing where every title was found', async () => {
    fill(4);
    const id = startedList(named(['T1', 'T4']));
    const out = await previewed(id);
    expect(out.summary).not.toContain('match no product');
    expect(shopifyTitlesNotFound(ledger.getListRun(id)!.source.filters, ledger.targetTitles(id, 5), ledger.getStatus(id)!.total)).toEqual([]);
  });

  it('takes both products of a title two products share, for the owner to see in the preview', async () => {
    fill(4);
    s.products.get(40)!['title'] = 'T2';
    const id = startedList(named('T2'));
    expect((await previewed(id)).status).toBe('done');
    expect(ledger.getPreview(id).map((t) => t.key)).toEqual([gid(20), gid(40)]);
  });

  it('halts before any product is read where more than five products hold the titles named', async () => {
    fill(7);
    for (const p of s.products.values()) p['title'] = 'Same';
    const id = startedList(named('Same'));
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.listTooLarge);
    // Only the list was searched: no product's read was sent.
    expect(s.requests.every((r) => typeof r.variables['q'] === 'string')).toBe(true);
  });

  it('keeps the title of a product refused for the markup its new text holds, so a missing title is still named', async () => {
    fill(4);
    s.products.get(20)!['title'] = 'Bio Tee';
    const src = parseListSource(HOST, { form: 'shopify', filters: { title: ['Bio Tee', 'Gibt es nicht'] }, after: { seo_title: 'New > title' } }, 'PATCH', scan);
    const id = startedList(src);
    const out = await previewed(id);
    expect(out.status).toBe('done');
    expect(ledger.getPreview(id).map((t) => [t.key, t.change, t.error])).toEqual([[gid(20), 'invalid', 'markup_in_text']]);
    expect(ledger.targetTitles(id, 5)).toEqual(['Bio Tee']);
    expect(shopifyTitlesNotFound(ledger.getListRun(id)!.source.filters, ledger.targetTitles(id, 5), ledger.getStatus(id)!.total)).toEqual(['Gibt es nicht']);
    expect(out.summary).toContain(BULK_NOTICES.en.titlesNotFound(1, 2));
  });

  it('leaves out a product the search lists under another spelling of the title, and does not name that title as missing', async () => {
    fill(4);
    s.products.get(20)!['title'] = 'Grüntee';
    const id = startedList(named(['Gruntee', 'Gibt es nicht']));
    const out = await previewed(id);
    expect(out.status).toBe('done');
    // Listed by the store's fold, left out by the check after the read, which does not fold: never written.
    expect(ledger.getPreview(id).map((t) => [t.key, t.change, t.error])).toEqual([[gid(20), 'invalid', 'not_in_filter']]);
    const status = ledger.getStatus(id)!;
    expect(shopifyTitlesNotFound(ledger.getListRun(id)!.source.filters, ledger.targetTitles(id, 5), status.total)).toEqual(['Gibt es nicht']);
    // Every listed product fell out: that sentence leads, the count of the missing title follows.
    expect(out.summary).toContain(`${BULK_NOTICES.en.listNoneLeft('title', true)} ${BULK_NOTICES.en.titlesNotFound(1, 2)}`);
  });

  it('takes five products of one title', async () => {
    fill(5);
    for (const p of s.products.values()) p['title'] = 'Same';
    const id = startedList(named('Same'));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.externalTargetKeys(id)).toHaveLength(5);
  });

  it('says no product has the title where the store lists none', async () => {
    fill(4);
    const id = startedList(named('Gibt es nicht'));
    const out = await runBulkPreview(id, deps());
    expect(out.summary).toContain(BULK_NOTICES.en.listNoMatch('title'));
  });

  it('keeps the products its list read: one given the title after the list was read is not added', async () => {
    fill(4);
    const id = startedList(named('T2'));
    await previewed(id);
    const before = s.requests.filter((r) => typeof r.variables['q'] === 'string').length;
    s.products.get(30)!['title'] = 'T2';
    expect(ledger.resumePreview(id).ok).toBe(false);
    expect(ledger.externalTargetKeys(id)).toEqual([gid(20)]);
    expect(s.requests.filter((r) => typeof r.variables['q'] === 'string')).toHaveLength(before);
  });
});

describe('the cost a list read states', () => {
  it('counts every request of the tick, the page that ends it included', async () => {
    fill(300);
    s.listAnswer = (a) => (a > 0 ? { errors: [{ message: 'x', extensions: { code: 'THROTTLED' } }] } : undefined);
    const id = startedList();
    const out = await runBulkPreview(id, deps({ costPerCallUsd: 0.01 }));
    expect(out.status).toBe('pending');
    expect(s.requests).toHaveLength(2);
    expect(out.summary).toContain('2 API calls this pass');
  });
});

describe('reading a listed store\'s before-images', () => {
  async function listed(n: number): Promise<string> {
    fill(n);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    minted = [];
    s.requests.length = 0;
    return id;
  }

  it('reads each product under one grant for the listed targets, its fields made flat over the after-state', async () => {
    const id = await listed(3);
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('done');
    expect(minted).toEqual([{ phase: 'read', form: 'shopify_product', targets: [gid(10), gid(20), gid(30)] }]);
    expect(s.requests.map((r) => [r.method, r.variables['id']])).toEqual([['POST', gid(10)], ['POST', gid(20)], ['POST', gid(30)]]);
    expect(ledger.getStatus(id)).toMatchObject({ phase: 'previewed', changes: { invalid: 0 } });
    const before = engineDb.getDb().prepare('SELECT before FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { before: string }[];
    expect(JSON.parse(engineDb.dec(before[0]!.before))).toEqual({ absent: false, value: { seo_title: null, seo_description: 'D1' } });
  });

  it.each([
    ['a product that is gone', { data: { product: null } }, 'not_found'],
    ['another product', { data: { product: { id: gid(99), seo: { title: 'x' } } } }, 'list_item_mismatch'],
    ['a GraphQL error', { errors: [{ message: 'x', extensions: { code: 'BAD_USER_INPUT' } }] }, 'read_failed'],
  ])('makes the target invalid for %s', async (_name, answer, error) => {
    const id = await listed(2);
    s.productAnswer = (g) => (g === gid(10) ? answer : undefined);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const rows = engineDb.getDb().prepare('SELECT change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id);
    expect(rows).toEqual([{ change: 'invalid', error }, { change: 'update', error: null }]);
  });

  it('refuses in the preview a description whose canonical form is past the reading bounds, and the run neither sends it nor halts on its contract', async () => {
    // A `b` left open before 2,000 paragraphs: within the bounds as written, past their tags once
    // each copy and paragraph is written with its end tag. Stored so, the grant and the send could
    // not read it.
    const value = `<p><b>a${'<p>a'.repeat(2000)}</b></p>`;
    fill(3);
    for (const p of s.products.values()) p['descriptionHtml'] = '<p><b>x</b></p>';
    // CONTROL: the third already holds the description, so only its title changes and it is written.
    s.products.get(30)!['descriptionHtml'] = value;
    const id = startedList(source({ descriptionHtml: value, seo_title: 'New title' }));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.getPreview(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'not_canonical'], ['invalid', 'not_canonical'], ['update', null]]);
    vi.stubEnv(FLAG, '1');
    try {
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
      expect(ledger.shopifyApplyOf(id)?.writes.map((w) => w.gid)).toEqual([gid(30)]);
      s.requests.length = 0;
      await runBulkEffect(id, 'bulk_apply', {
        ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
        writerFor: (run) => bulkWriterFor(run, null, (r) => {
          const granted = ledger.shopifyApplyOf(r.id);
          const stored = ledger.approvedRunContract(r.id);
          if (granted === null || stored === null) return null;
          const c = client(withShopifyApply(stored, HOST, granted, r.id));
          return externalWriter(c, { sleep: async () => {}, io: shopifyTargetIo(c, ENDPOINT) });
        }),
      });
      // Only the third is written, its description as the store already held it.
      expect(s.requests.filter((r) => 'descriptionHtml' in r.variables).map((r) => [r.variables['id'], r.variables['descriptionHtml'] === value])).toEqual([[gid(30), true]]);
      expect(s.requests.filter((r) => 'seoTitle' in r.variables).map((r) => r.variables['id'])).toEqual([gid(30)]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(ledger.getStatus(id)).toMatchObject({ haltReason: null, applied: 1 });
    expect([10, 20].map((n) => s.products.get(n)!['descriptionHtml'])).toEqual(['<p><b>x</b></p>', '<p><b>x</b></p>']);
  });

  it('halts the run on a closed store', async () => {
    const id = await listed(2);
    s.productAnswer = () => ({ errors: [{ message: 'x', extensions: { code: 'SHOP_INACTIVE' } }] });
    expect((await runBulkPreview(id, deps())).status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.shopInactive);
    expect(s.requests).toHaveLength(1);
  });

  // An external run never creates (see bulk-external-apply.test.ts, „an external run never
  // creates“): a listed product the store no longer has when it is read is refused, not planned
  // as a product to add, so no undo of the run can remove one.
  it('refuses a listed product the store no longer has when it is read, rather than planning a create', async () => {
    const id = await listed(3);
    s.productAnswer = (g) => (g === gid(20) ? { data: { product: null } } : undefined);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const rows = engineDb.getDb().prepare('SELECT seq, change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id);
    expect(rows).toEqual([
      { seq: 0, change: 'update', error: null }, { seq: 1, change: 'invalid', error: 'not_found' }, { seq: 2, change: 'update', error: null },
    ]);
    expect(ledger.getStatus(id)!.changes.create).toBe(0);
  });
});

describe('a listed store with an unusable id', () => {
  it('reads only the listed products: an invalid target is no key the read grant is minted for', async () => {
    fill(2);
    s.listAnswer = (a) => (a === 0 ? { data: { products: { nodes: [{ id: gid(10) }, { id: 'nope' }, { id: gid(20) }] } } } : undefined);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    minted = [];
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(minted).toEqual([{ phase: 'read', form: 'shopify_product', targets: [gid(10), gid(20)] }]);
    expect(ledger.getStatus(id)).toMatchObject({ phase: 'previewed', invalidReasons: { list_item_bad_id: 1 } });
  });
});

describe('the worker\'s client for a Shopify run', () => {
  type Factory = (run: Pick<BulkRunForPreview, 'id' | 'targetSystem' | 'contractJson' | 'delegatedPlanner'>, listQuery?: ListQueryConstraints, shopifyRead?: ShopifyReadPhase) => ExternalClient | null;

  it('grants exactly the reads it was handed, on a copy of the stored contract', async () => {
    const id = startedList();
    const engine = { getApiStore: () => new ApiStore(), getSecretStore: () => new SecretStore(), getToolContext: () => createToolContext({}), getAuditLog: () => null };
    const factory = await (WorkerLoop.prototype as unknown as { bulkClientFactory: (this: unknown, mode: 'read', ledger: BulkLedger) => Promise<Factory> }).bulkClientFactory.call({ engine }, 'read', ledger);
    const run = { id, targetSystem: `http:${HOST}`, contractJson: ledger.getListRun(id)!.contractJson, delegatedPlanner: null };
    const page0 = { form: 'shopify_products_list', afterId: 0, filters: {} } as const;
    const read10 = { form: 'shopify_product_read', gid: gid(10) } as const;
    // Past the grant: what stops it is the store's own refusal, named through the worker's attach
    // (this process has no control plane, so it is a self-hosted one), and nothing is sent.
    const selfHosted = { kind: 'store_refused', reason: 'shopifySelfHosted' };
    expect(await factory(run, undefined, { phase: 'list', afterId: 0, filters: {} })!.graphqlRead(ENDPOINT, page0)).toEqual(selfHosted);
    expect(await factory(run, undefined, { phase: 'read', form: 'shopify_product', targets: [gid(10)] })!.graphqlRead(ENDPOINT, read10)).toEqual(selfHosted);
    // The stored contract alone grants no read; a grant holds its own body and no other.
    expect(await factory(run)!.graphqlRead(ENDPOINT, page0)).toEqual({ kind: 'not_granted' });
    expect(await factory(run, undefined, { phase: 'list', afterId: 5, filters: {} })!.graphqlRead(ENDPOINT, page0)).toEqual({ kind: 'not_granted' });
    expect(await factory(run, undefined, { phase: 'read', form: 'shopify_product', targets: [gid(20)] })!.graphqlRead(ENDPOINT, read10)).toEqual({ kind: 'not_granted' });
    expect(await factory(run, undefined, { phase: 'list', afterId: 0, filters: {} })!.graphqlRead(ENDPOINT, read10)).toEqual({ kind: 'not_granted' });
    // A grant it cannot mint — no store host, a key that is no product — is no client at all.
    expect(factory({ ...run, targetSystem: 'http:shop.example.com' }, undefined, { phase: 'list', afterId: 0, filters: {} })).toBeNull();
    expect(factory({ ...run, targetSystem: 'workspace' }, undefined, { phase: 'list', afterId: 0, filters: {} })).toBeNull();
    expect(factory(run, undefined, { phase: 'read', form: 'shopify_product', targets: ['https://acme.myshopify.com/x'] })).toBeNull();
    expect(s.requests).toEqual([]);
  });
});

describe('the switch', () => {
  it('halts a run on its next tick once it is off, before anything is minted or sent — in the list and in the reads', async () => {
    fill(3);
    const id = startedList();
    expect((await runBulkPreview(id, deps({ shopifyEnabled: () => false }))).status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.shopifyReadOff);
    expect(minted).toEqual([]);
    expect(s.requests).toEqual([]);

    const id2 = (() => { engineDb.getDb().prepare('DELETE FROM bulk_runs').run(); return startedList(); })();
    expect((await runBulkPreview(id2, deps())).status).toBe('done');
    expect(ledger.resumePreview(id2).ok).toBe(true);
    minted = [];
    s.requests.length = 0;
    expect((await runBulkPreview(id2, deps({ shopifyEnabled: () => false }))).status).toBe('halted');
    expect(ledger.getStatus(id2)!.haltReason).toBe(BULK_HALT_REASONS.shopifyReadOff);
    expect(minted).toEqual([]);
    expect(s.requests).toEqual([]);
  });

  it('halts as a missing setting of lynox\'s, not as an unreachable store, when the preset pins no API version', async () => {
    fill(3);
    const id = startedList();
    noApiVersion.on = true;
    try {
      expect((await runBulkPreview(id, deps())).status).toBe('halted');
    } finally {
      noApiVersion.on = false;
    }
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.shopifyNoApiVersion);
    expect(minted).toEqual([]);
    expect(s.requests).toEqual([]);
  });

  it('halts as unreachable, not as a missing setting, when the run\'s host is not a store\'s', async () => {
    fill(3);
    const src = source();
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: 'api.example.com', source: src, readContract: listReadContract('api.example.com', src) });
    if (!out.ok) throw new Error(out.reason);
    const started = ledger.resumePreview(out.status.id, Date.now(), { listChecksum: ledger.listStartChecksum(out.status.id)! });
    if (!started.ok) throw new Error(started.reason);
    expect((await runBulkPreview(out.status.id, deps())).status).toBe('halted');
    expect(ledger.getStatus(out.status.id)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
    expect(minted).toEqual([]);
    expect(s.requests).toEqual([]);
  });

  it('is the engine flag when the worker gives no answer of its own', async () => {
    fill(3);
    const id = startedList();
    vi.stubEnv(FLAG, '0');
    try {
      expect((await runBulkPreview(id, deps({ shopifyEnabled: undefined }))).status).toBe('halted');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.shopifyReadOff);
  });
});

describe('bulk_plan with a Shopify source', () => {
  const agent = (): IAgent => ({ toolContext: { bulkLedger: ledger, apiStore: IMAGE_WRITING_STORE }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL }) as unknown as IAgent;
  const plan = (input: Record<string, unknown>): Promise<string> => bulkPlanAnswer(
    { target_system: 'http', target_host: HOST, source_list: { form: 'shopify', after: { title: 'x' } }, ...input } as Parameters<typeof bulkPlanTool.handler>[0], agent(),
  );

  it('records the run with the switch on, and refuses it with the switch off', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({})).toMatch(/List dry run recorded/);
    } finally {
      vi.unstubAllEnvs();
    }
    engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
    expect(await plan({})).toMatch(/switched off on this instance/);
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });

  it('records a filtered list under its own form, and does not take that form as input', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ source_list: { form: 'shopify', filters: { product_type: 'Tee' }, after: { title: 'x' } } })).toMatch(/List dry run recorded/);
      const id = (engineDb.getDb().prepare('SELECT id FROM bulk_runs').get() as { id: string }).id;
      expect(ledger.getListRun(id)!.source).toMatchObject({ form: SHOPIFY_FILTERED_LIST_FORM, filters: { product_type: 'Tee' } });
      engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
      // The stored form is no input: it would skip the filter checks of the shopify form.
      expect(await plan({ source_list: { form: SHOPIFY_FILTERED_LIST_FORM, filters: { product_type: 'Tee' }, after: { title: 'x' } } })).toMatch(/source_list\.form must be one of: woocommerce, shopify, shopify_media, shopify_metafields, shopify_translation\./);
      // Refused as a form, not as a Shopify form that lacks something: it is no Shopify form to the planner.
      expect(await plan({ source_list: { form: SHOPIFY_FILTERED_LIST_FORM, filters: { product_type: 'Tee' }, after: { title: 'x' } }, write_method: 'PATCH' })).toMatch(/source_list\.form must be one of/);
      expect(await plan({ source_list: { form: 'shopify', filters: { product_type: 'Tee OR Mug' }, after: { title: 'x' } } })).toMatch(/is OR, AND or NOT in any letter case/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });

  it('takes a judge whose fields are writable, the description included, and refuses one that names another field', async () => {
    const judged = (schema: Record<string, unknown>): Promise<string> => plan({ source_list: { form: 'shopify' }, judge: { rule: 'r', schema } });
    vi.stubEnv(FLAG, '1');
    try {
      expect(await judged({ title: { type: 'string', maxLength: 255 }, seo_title: { type: 'string', maxLength: 70 } })).toMatch(/List dry run recorded/);
      expect(await judged({ descriptionHtml: { type: 'string', maxLength: 2000 } })).toMatch(/List dry run recorded/);
      expect(await judged({ vendor: { type: 'string', maxLength: 50 } })).toMatch(/may only set: title, descriptionHtml, seo_title, seo_description/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 2 });
  });

  // PRD shopify-preset §21.4 item 10: a description takes up to 32,000 characters, every other field 2,000.
  it('takes a judged description up to 32,000 characters, and no other field above 2,000', async () => {
    const judged = (schema: Record<string, unknown>, filters?: Record<string, string>): Promise<string> =>
      plan({ source_list: { form: 'shopify', ...(filters !== undefined ? { filters } : {}) }, judge: { rule: 'r', schema } });
    vi.stubEnv(FLAG, '1');
    try {
      expect(await judged({ descriptionHtml: { type: 'string', maxLength: 32_000 } })).toMatch(/List dry run recorded/);
      engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
      expect(await judged({ descriptionHtml: { type: 'string', maxLength: 32_000 } }, { vendor: 'Acme' })).toMatch(/List dry run recorded/);
      engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
      expect(await judged({ descriptionHtml: { type: 'string', maxLength: 32_001 } })).toMatch(/text field descriptionHtml needs maxLength \(1–32000\) or enum/);
      expect(await judged({ title: { type: 'string', maxLength: 2_001 } })).toMatch(/text field title needs maxLength \(1–2000\) or enum/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });

  // A verdict the write document cannot carry would be judged and paid for, then fail every target.
  it.each([
    ['number', { title: { type: 'number' } }, /judge\.schema\.title must be type "string" for form shopify/],
    ['integer', { seo_title: { type: 'string', maxLength: 70 }, seo_description: { type: 'integer' } }, /judge\.schema\.seo_description must be type "string"/],
    ['boolean', { title: { type: 'boolean' } }, /judge\.schema\.title must be type "string"/],
  ])('refuses a judge whose field is a %s, and takes the same field as text', async (_type, schema, refusal) => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ source_list: { form: 'shopify' }, judge: { rule: 'r', schema } })).toMatch(refusal);
      expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
      const asText = Object.fromEntries(Object.keys(schema).map((f) => [f, { type: 'string', maxLength: 70 }]));
      expect(await plan({ source_list: { form: 'shopify' }, judge: { rule: 'r', schema: asText } })).toMatch(/List dry run recorded/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names the writable fields first when a judge names a field the store cannot be written, whatever its type', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ source_list: { form: 'shopify' }, judge: { rule: 'r', schema: { descriptionHtml: { type: 'boolean' } } } })).toMatch(/judge\.schema\.descriptionHtml must be type "string"/);
      expect(await plan({ source_list: { form: 'shopify' }, judge: { rule: 'r', schema: { vendor: { type: 'number' } } } })).toMatch(/may only set: title, descriptionHtml, seo_title, seo_description/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // M6b (iii): Shopify ignores a null description and clears it on "" — neither is a run's purpose.
  it('refuses a description the planner sets to null or an empty text, filtered or not, and takes one as text', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      for (const empty of [null, '']) {
        expect(await plan({ source_list: { form: 'shopify', after: { title: 'x', descriptionHtml: empty } } }), String(empty))
          .toMatch(/source_list\.after\.descriptionHtml must be the new description as text: the store ignores null, and a text that shows nothing leaves the page empty\./);
        expect(await plan({ source_list: { form: 'shopify', filters: { vendor: 'Acme' }, after: { descriptionHtml: empty } } }), String(empty))
          .toMatch(/descriptionHtml must be the new description as text/);
      }
      expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
      // Another field may still be emptied: an empty SEO pair falls back to the store's own text.
      expect(await plan({ source_list: { form: 'shopify', after: { seo_title: '', seo_description: null } } })).toMatch(/List dry run recorded/);
      expect(await plan({ source_list: { form: 'shopify', after: { descriptionHtml: '<p>Neu</p>' } } })).toMatch(/List dry run recorded/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses an after-state that is not text or null, and takes text and null', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ source_list: { form: 'shopify', after: { title: 5 } } })).toMatch(/may only hold text or null for form shopify/);
      expect(await plan({ source_list: { form: 'shopify', after: { seo_title: 'x', seo_description: true } } })).toMatch(/may only hold text or null for form shopify/);
      expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
      expect(await plan({ source_list: { form: 'shopify', after: { seo_title: 'x', seo_description: null } } })).toMatch(/List dry run recorded/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a judge on the image form: a judge is decided for products only', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ source_list: { form: 'shopify_media' }, judge: { rule: 'r', schema: { alt: { type: 'string', maxLength: 512 } } } }))
        .toMatch(/source_list\.form shopify_media does not take judge yet/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });

  it('takes a judge on the metafield form, with the metafields it decides as the planned template', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ source_list: { form: 'shopify_metafields' }, judge: {
        rule: 'Take the material from the tags.', schema: { 'metafield:custom.material': { type: 'string', maxLength: 50 } },
        context: ['tags'], literal: ['metafield:custom.material'],
      } })).toMatch(/List dry run recorded/);
      const id = (engineDb.getDb().prepare('SELECT id FROM bulk_runs').get() as { id: string }).id;
      expect(ledger.getListRun(id)!.source).toMatchObject({ after: { 'metafield:custom.material': null } });
      expect(ledger.getJudgeRuleForOwner(id)).toMatchObject({ context: ['tags'], literal: ['metafield:custom.material'] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a write method', async () => {
    vi.stubEnv(FLAG, '1');
    try {
      expect(await plan({ write_method: 'POST' })).toMatch(/does not take write_method/);
      expect(await plan({ source_list: { form: 'shopify', after: { descriptionHtml: '<p>x</p>' } }, write_method: 'POST' })).toMatch(/does not take write_method/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });
});

// Only the bulk client factory mints a Shopify read grant, and only the preview writes out what it
// grants: any other caller would be a way to a store's GraphQL API outside a bulk run's ledger rows.
// Read from the syntax tree, so a comment neither counts nor hides anything. It is a tripwire, not
// the boundary: that is what `withShopifyRead` checks in what it is handed.
describe('who mints a Shopify read grant', () => {
  const NAME = 'withShopifyRead';
  /** `access`: every way into a watched module other than a named import or export, or a lazy
   *  load whose members are taken by name; every dynamic import or require whose path is not
   *  written out; and every loader word outside the forms listed in `LOADER_FORMS`. Through those,
   *  a call needs no name (a namespace's computed property, a loaded module's, a require that was
   *  renamed), so a name count cannot see it. Watched: the grant's definition and the two wrappers
   *  that call it. The loader words are `require`, `createRequire`, `module`, Node's module
   *  specifier, which hands out a require of any name, and `getBuiltinModule`, which hands out
   *  Node's module by a name it is given: each is refused by default, so a new spelling (a wrapped
   *  computed key, a named import of the module's default) is refused too.
   *  `named`: for each wrapper, how often the file names it — as code, never in a comment, an
   *  escape decoded. */
  interface Found { mint: number; phase: number; access: string[]; named: Record<Wrapper, number> }
  const WRAPPERS = ['bulkRunContract', 'catalogPageReader', 'withShopifyCatalogRead'] as const;
  type Wrapper = typeof WRAPPERS[number];
  const WATCHED_MODULE = /(?:^|\/)(?:permission-guard|bulk-external-writer|shop-catalog-terms)(?:\.[cm]?[jt]s)?(?:[?#].*)?$/;
  /** The words that reach a module loader, as a name, a string or a module specifier. */
  const LOADER_WORDS = new Set(['require', 'createRequire', 'module', 'node:module', 'getBuiltinModule']);
  /** The import that takes `createRequire` from Node's module, and nothing else from it. */
  const importsCreateRequireOnly = (n: ts.ImportDeclaration): boolean => {
    const clause = n.importClause;
    return clause !== undefined && clause.name === undefined && clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)
      && clause.namedBindings.elements.length > 0
      && clause.namedBindings.elements.every((e) => e.propertyName === undefined && e.name.text === 'createRequire');
  };
  /**
   * The forms a loader word may take, each by its literal and its syntax node, and what each counts
   * as (`null`: not counted). Every other place a loader word stands is refused by default.
   * - `require`, called directly: the path decides (see the call check below).
   * - `require` or `createRequire`, as a name a declaration gives (a local, a parameter, a member):
   *   every read of such a member is refused, as it names the word again.
   * - `createRequire`, taken by name from Node's module, or called directly: counted, so the tree's
   *   uses are read where they are.
   * - Node's module, as the specifier of an import that takes `createRequire` and nothing else.
   * - `module`, as the string value of a property named `type` (a package.json's).
   * - `getBuiltinModule`, called directly as a method with the module's name written out: the name
   *   is then a string this scan reads, and Node's module by any spelling is refused above.
   */
  const LOADER_FORMS: ReadonlyArray<{ word: string; is: (n: ts.Node) => boolean; counts: string | null }> = [
    { word: 'require', is: (n) => ts.isIdentifier(n) && ts.isCallExpression(n.parent) && n.parent.expression === n, counts: null },
    { word: 'require', is: (n) => ts.isIdentifier(n) && declares(n), counts: null },
    { word: 'createRequire', is: (n) => ts.isIdentifier(n) && declares(n), counts: null },
    { word: 'createRequire', is: (n) => ts.isIdentifier(n) && ts.isImportSpecifier(n.parent) && n.parent.name === n && n.parent.propertyName === undefined
      && ts.isImportDeclaration(n.parent.parent.parent.parent) && importsCreateRequireOnly(n.parent.parent.parent.parent), counts: 'createRequire' },
    { word: 'createRequire', is: (n) => ts.isIdentifier(n) && ts.isCallExpression(n.parent) && n.parent.expression === n, counts: 'createRequire' },
    { word: 'node:module', is: (n) => ts.isStringLiteral(n) && ts.isImportDeclaration(n.parent) && n.parent.moduleSpecifier === n && importsCreateRequireOnly(n.parent), counts: null },
    { word: 'module', is: (n) => ts.isStringLiteral(n) && ts.isPropertyAssignment(n.parent) && n.parent.initializer === n && nameOf(n.parent.name) === 'type', counts: null },
    { word: 'getBuiltinModule', is: (n) => ts.isIdentifier(n) && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n
      && ts.isCallExpression(n.parent.parent) && n.parent.parent.expression === n.parent && written(n.parent.parent.arguments[0]) !== null, counts: null },
  ];
  const written = (n: ts.Node | undefined): string | null =>
    n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
  /** A name that declares something (a variable, a parameter, a member), not one that reads a value. */
  const declares = (n: ts.Identifier): boolean => {
    const p = n.parent;
    return (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p)
      || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isFunctionDeclaration(p)) && p.name === n;
  };
  /** `const { a, b: c } = await import(p)`: every member taken by a name written out, none by a
   *  computed one or a rest. */
  const takenByName = (call: ts.CallExpression): boolean => {
    const aw = call.parent;
    const decl = ts.isAwaitExpression(aw) ? aw.parent : undefined;
    return decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer === aw && ts.isObjectBindingPattern(decl.name)
      && decl.name.elements.every((e) => e.dotDotDotToken === undefined && (e.propertyName === undefined || ts.isIdentifier(e.propertyName)));
  };
  function sources(d: string): string[] {
    return readdirSync(d).flatMap((name) => {
      const p = join(d, name);
      if (statSync(p).isDirectory()) return sources(p);
      return /\.(?:ts|mts|cts|tsx)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name) ? [p] : [];
    });
  }
  const nameOf = (n: ts.PropertyName | ts.BindingName | undefined): string | null =>
    n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : null;
  /** Every identifier or string that names the minting function (an alias, a destructure, a
   *  property, a re-export, an escape: the parser decodes it), and every object or type literal
   *  that has a `phase` with an `afterId`, `targets` or `fields` — a read phase written out, in any
   *  order or quoting, shorthand included. */
  function scan(file: string, text: string): Found {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const found: Found = { mint: 0, phase: 0, access: [], named: { bulkRunContract: 0, catalogPageReader: 0 } };
    const visit = (node: ts.Node): void => {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text.includes(NAME)) found.mint++;
      if (ts.isImportDeclaration(node) && node.importClause !== undefined && !node.importClause.isTypeOnly && WATCHED_MODULE.test(written(node.moduleSpecifier) ?? '')) {
        if (node.importClause.name !== undefined) found.access.push('default import');
        if (node.importClause.namedBindings !== undefined && ts.isNamespaceImport(node.importClause.namedBindings)) found.access.push('namespace import');
      }
      if (ts.isExportDeclaration(node) && !node.isTypeOnly && WATCHED_MODULE.test(written(node.moduleSpecifier) ?? '')) {
        if (node.exportClause === undefined) found.access.push('export *');
        else if (ts.isNamespaceExport(node.exportClause)) found.access.push('export * as');
      }
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && WATCHED_MODULE.test(written(node.moduleReference.expression) ?? '')) found.access.push('import = require');
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && LOADER_WORDS.has(node.text)) {
        const form = LOADER_FORMS.find((f) => f.word === node.text && f.is(node));
        if (form === undefined) found.access.push(`${node.text} outside a loader form`);
        else if (form.counts !== null) found.access.push(form.counts);
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        const kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'import' : 'require';
        const path = written(node.arguments[0]);
        if (path === null) found.access.push(`${kind} of a path not written out`);
        else if (WATCHED_MODULE.test(path)) found.access.push(kind === 'import' && takenByName(node) ? 'named load of a watched module' : `${kind} of a watched module`);
      }
      if (ts.isObjectLiteralExpression(node) || ts.isTypeLiteralNode(node)) {
        const members: readonly ts.Node[] = ts.isObjectLiteralExpression(node) ? node.properties : node.members;
        const names = new Set(members.map((m) => nameOf((m as { name?: ts.PropertyName }).name)));
        if (names.has('phase') && (names.has('afterId') || names.has('targets') || names.has('fields'))) found.phase++;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    for (const w of WRAPPERS) found.named[w] = mentions(sf, w).length;
    return found;
  }
  /** The whole source tree, parsed once for both counts. Parsing every file is the slow part
   *  (seconds on a quiet machine), so the two tests that count over the tree share one pass. */
  let tree: Record<string, Found> | null = null;
  function parsed(): Record<string, Found> {
    const root = join(__dirname, '..');
    tree ??= Object.fromEntries(sources(root).map((f) => [f.slice(root.length + 1), scan(f, readFileSync(f, 'utf8'))]));
    return tree;
  }
  function count(key: 'mint' | 'phase'): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [f, found] of Object.entries(parsed())) if (found[key] > 0) out[f] = found[key];
    return out;
  }
  /** A pass over the whole tree takes about twice as long on a busy shared runner as on a quiet
   *  one, and the default ten seconds were overrun there. The bound stays: a pass that takes over
   *  a minute still fails, a slow one does not. */
  const TREE_SCAN_MS = 60_000;

  it('sees a call, an alias, a destructure, a property, a re-export and an escape — and not a comment', () => {
    for (const text of ['x = withShopifyRead(a, b, c)', "import { withShopifyRead as g } from './p.js'", 'const { withShopifyRead: w } = await import(m)', "pg['withShopifyRead'](a)", 'export { withShopifyRead } from "./p.js"', 'with\\u0053hopifyRead(a)']) {
      expect(scan('x.ts', text).mint, text).toBe(1);
    }
    expect(scan('x.ts', "const t = 'image/*'; withShopifyRead(a); // */\nconst u = 'a//b'; withShopifyRead(b);").mint).toBe(2);
    expect(scan('x.ts', '// withShopifyRead(a)\n/* withShopifyRead */ x').mint).toBe(0);
  });

  it('sees a read phase written out in any order, quoting or shorthand, and not another phase', () => {
    for (const text of ["f({ phase: 'list', afterId: n })", 'f({ targets: keys, "phase": "read" })', 'f({ phase, targets })', "type P = { readonly phase: 'list'; readonly afterId: number }", "f({ phase: 'definitions', fields })"]) {
      expect(scan('x.ts', text).phase, text).toBe(1);
    }
    expect(scan('x.ts', "log.record({ phase: 'read', runId })").phase).toBe(0);
  });

  it('sees a wrapper named in code, through an alias, a property or an escape — and not in a comment or inside another word', () => {
    for (const [text, contract, reader] of [
      ['bulkRunContract(a)', 1, 0],
      ["import { catalogPageReader as r } from './shop-catalog-terms.js'", 0, 1],
      ["w['bulkRunContract'](a)", 1, 0],
      ['const { catalogPageReader: r } = await import(m)', 0, 1],
      ['bulk\\u0052unContract(a)', 1, 0],
      ["const t = 'a /* b'; bulkRunContract(a); // */ x", 1, 0],
      ['const t = `${f(\')\')}`; catalogPageReader(a)', 0, 1],
      ['bulkRunContract(a); bulkRunContract(b); catalogPageReader(c)', 2, 1],
      ['// bulkRunContract(a)\n/* catalogPageReader */ x', 0, 0],
      ["const t = 'see bulkRunContract here'; bulkRunContractOld(a)", 0, 0],
    ] as const) {
      expect(scan('x.ts', text).named, text).toEqual({ bulkRunContract: contract, catalogPageReader: reader, withShopifyCatalogRead: 0 });
    }
  });

  it('sees a way into the module that needs no name, and a dynamic path not written out', () => {
    // Each of these reaches the grant with no `withShopifyRead` written anywhere: `pg[k](a)`. The
    // two wrappers that call it are held the same way: their namespace is as good as its own.
    for (const [text, access] of [
      ["import * as pg from '../tools/permission-guard.js'; pg[k](a)", 'namespace import'],
      ["import pg from '../tools/permission-guard.js'", 'default import'],
      ["import g, { x } from './permission-guard.js'", 'default import'],
      ["export * from '../tools/permission-guard.js'", 'export *'],
      ["export * as pg from '../tools/permission-guard.js'", 'export * as'],
      ["import pg = require('../tools/permission-guard.js')", 'import = require'],
      ["const pg = await import('../tools/permission-guard.js'); pg[k](a)", 'import of a watched module'],
      ['const pg = await import(`../tools/permission-guard`)', 'import of a watched module'],
      ["const pg = await import('../tools/permission-guard.js?v=2')", 'import of a watched module'],
      ["const pg = require('./permission-guard.ts')", 'require of a watched module'],
      ["const pg = (0, require)('./permission-guard.js')", 'require outside a loader form'],
      ["const pg = (require as any)('./permission-guard.js')", 'require outside a loader form'],
      ['const pg = require.call(null, p)', 'require outside a loader form'],
      ["const { [k]: f } = await import('./bulk-external-writer.js')", 'import of a watched module'],
      ["const { a, ...rest } = await import('./bulk-external-writer.js')", 'import of a watched module'],
      ["import * as m from 'node:module'; m[k](u)", 'node:module outside a loader form'],
      ["import M from 'node:module'", 'node:module outside a loader form'],
      ["import { default as M } from 'node:module'", 'node:module outside a loader form'],
      ["import { Module } from 'node:module'", 'node:module outside a loader form'],
      ["import type { Module } from 'node:module'", 'node:module outside a loader form'],
      ["const m = require('module')", 'module outside a loader form'],
      ["const m = await import('node:module')", 'node:module outside a loader form'],
      ["const mk = nm['createRequire']", 'createRequire outside a loader form'],
      ["const mk = nm[('createRequire')]", 'createRequire outside a loader form'],
      ["const r = nm['require' as const]", 'require outside a loader form'],
      ["const r = nm['require' satisfies string]", 'require outside a loader form'],
      ["const r = nm[<string>'require']", 'require outside a loader form'],
      ["const r = nm[(0, 'require')]", 'require outside a loader form'],
      ['const r = nm[`require`]', 'require outside a loader form'],
      ["const k = 'require'; nm[k](p)", 'require outside a loader form'],
      ["const r = process.mainModule?.require", 'require outside a loader form'],
      ["const m = process.getBuiltinModule('node:mod' + 'ule')", 'getBuiltinModule outside a loader form'],
      ["const o = { type: 'module' }; const m = process.getBuiltinModule(o.type)", 'getBuiltinModule outside a loader form'],
      ['const m = process.getBuiltinModule(`node:${n}`)', 'getBuiltinModule outside a loader form'],
      ["const m = process.getBuiltinModule('node:module')", 'node:module outside a loader form'],
      ["const m = process.getBuiltinModule('module')", 'module outside a loader form'],
      ["const m = process['getBuiltinModule']('node:fs')", 'getBuiltinModule outside a loader form'],
      ["const { getBuiltinModule: g } = process", 'getBuiltinModule outside a loader form'],
      ['const g = process.getBuiltinModule; g(n)', 'getBuiltinModule outside a loader form'],
      ["const o = { spec: 'module' }", 'module outside a loader form'],
      ["import * as w from './bulk-external-writer.js'; w[k](a)", 'namespace import'],
      ["export * from '../../core/shop-catalog-terms.js'", 'export *'],
      ["const w = await import('./bulk-external-writer.js')", 'import of a watched module'],
      ['const r = createRequire(import.meta.url); r(p)', 'createRequire'],
      ["const r = nodeModule.createRequire(u)", 'createRequire outside a loader form'],
      ['const m = await import(p); m[k](a)', 'import of a path not written out'],
      ['await import(`../tools/${n}.js`)', 'import of a path not written out'],
      ['require(p)', 'require of a path not written out'],
    ] as const) {
      expect(scan('x.ts', text).access, text).toEqual([access]);
    }
    // A named import or export is what the name count sees; a type has no call; another module is not this one.
    for (const text of ["import { withShopifyRead as g } from '../tools/permission-guard.js'", "export { withShopifyRead } from './permission-guard.js'",
      "import type * as T from '../tools/permission-guard.js'", "export type * from '../tools/permission-guard.js'", "import '../tools/permission-guard.js'",
      "type G = typeof import('../tools/permission-guard.js')", "await import('./bulk-ledger.js')", "import * as p from './permission-guard-notes.js'",
      "import { catalogPageReader } from './shop-catalog-terms.js'", "const x = { require: 1, createRequire: 2 }", 'const require = make(u)',
      "require('../package.json')", "import { readFileSync } from 'node:fs'", "JSON.stringify({ type: 'module' })",
      "const fs = process.getBuiltinModule('node:fs')"]) {
      expect(scan('x.ts', text).access, text).toEqual([]);
    }
    // A lazy load whose members are all taken by a name written out is what the name count sees;
    // it is still listed, so the tree's lazy loads are counted where they are.
    for (const text of ["const { externalRunWriter } = await import('./bulk-external-writer.js')", "const { a, b: c } = await import('../tools/permission-guard.js')"]) {
      expect(scan('x.ts', text).access, text).toEqual(['named load of a watched module']);
    }
    // Each word outside its form is listed where it stands: a way into Node's module that takes more
    // than `createRequire`, or takes it under another name, is refused for both.
    for (const [text, access] of [
      ["const { createRequire: mk } = await import('node:module')", ['createRequire outside a loader form', 'node:module outside a loader form']],
      ["import { createRequire as cr } from 'node:module'", ['createRequire outside a loader form', 'node:module outside a loader form']],
      ["export { createRequire } from 'node:module'", ['createRequire outside a loader form', 'node:module outside a loader form']],
      ["import { Module, createRequire } from 'node:module'", ['createRequire outside a loader form', 'node:module outside a loader form']],
      ["import M, { createRequire } from 'node:module'", ['createRequire outside a loader form', 'node:module outside a loader form']],
      ["const pg = module.require('./permission-guard.js')", ['module outside a loader form', 'require outside a loader form']],
      ["const pg = module['require']('./permission-guard.js')", ['module outside a loader form', 'require outside a loader form']],
    ] as const) {
      expect(scan('x.ts', text).access, text).toEqual(access);
    }
    // The entry point's way to its package.json, in every form it takes: the import, the call that
    // makes the local require, and the call of that require with a path written out.
    expect(scan('x.ts', "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst pkg = require('../package.json');").access)
      .toEqual(['createRequire', 'createRequire']);
  });

  it('lists the forms a loader word may take, and refuses every other one by default', () => {
    // The allowlist itself: a new form is added here, read, and given its own test row above.
    expect(LOADER_FORMS.map((f) => `${f.word}${f.counts === null ? '' : ` (counted as ${f.counts})`}`)).toEqual([
      'require', 'require', 'createRequire', 'createRequire (counted as createRequire)', 'createRequire (counted as createRequire)', 'node:module', 'module',
      'getBuiltinModule',
    ]);
    expect([...LOADER_WORDS]).toEqual(['require', 'createRequire', 'module', 'node:module', 'getBuiltinModule']);
  });

  it('is named by its definition and the worker\'s bulk client contract, and nothing else', () => {
    // permission-guard: the definition. bulk-external-writer: the import from it and the one call
    // in `bulkRunContract`, which only the worker's bulk client factory calls. The catalog page has
    // its own grant, `withShopifyCatalogRead`, which builds its contract itself and is called only by
    // `catalogPageReader`, which mints the catalog phase only.
    expect(count('mint')).toEqual({ 'tools/permission-guard.ts': 1, 'core/bulk-external-writer.ts': 2 });
    const naming = (w: Wrapper): string[] => Object.entries(parsed()).filter(([, found]) => found.named[w] > 0).map(([f]) => f).sort();
    expect(naming('bulkRunContract')).toEqual(['core/bulk-external-writer.ts', 'core/worker-loop.ts']);
    expect(naming('catalogPageReader')).toEqual(['core/shop-catalog-terms.ts', 'tools/builtin/catalog-read.ts']);
    expect(naming('withShopifyCatalogRead')).toEqual(['core/shop-catalog-terms.ts', 'tools/permission-guard.ts']);
  }, TREE_SCAN_MS);

  it('is reached only through a named import, and a lazy load, a computed path or a createRequire only where they already are', () => {
    // No file takes a watched module whole. The worker loads the bulk writer lazily, twice, and takes
    // the run writer and the contract from it by name. The dynamic imports whose path is computed
    // load a plugin, an agent definition and the Web UI handler, each from a path the file builds
    // itself, and the entry point imports and calls `createRequire` to read its package.json; a new
    // one of any of these could load the grant's module, so it is counted here and read before it is added.
    const access: Record<string, string[]> = {};
    for (const [f, found] of Object.entries(parsed())) if (found.access.length > 0) access[f] = found.access;
    const computed = ['import of a path not written out'];
    expect(access).toEqual({
      'core/worker-loop.ts': ['named load of a watched module', 'named load of a watched module'], 'index.ts': ['createRequire', 'createRequire'],
      'core/plugins.ts': computed, 'orchestrator/agent-registry.ts': computed, 'server/http-api.ts': computed,
    });
  }, TREE_SCAN_MS);

  it('is handed a phase written out only by the preview and the catalog page grant', () => {
    // permission-guard: the seven members of the phase type (two lists, the read, a product's
    // metafields, their definitions, a translation run's reads, a chat's catalog page), and the
    // catalog page `withShopifyCatalogRead` writes out itself.
    // bulk-preview: the list page (of products or of images), a metafield run's definitions, and
    // the read — of a product, an image, a product's metafields, or a product's translations.
    expect(count('phase')).toEqual({ 'tools/permission-guard.ts': 8, 'core/bulk-preview.ts': 6 });
    // And the one the catalog grant writes is the catalog's: a product read or a list there would
    // read more fields. Read from the syntax tree, never the text: a comment is no phase, and a
    // phase that is not a string literal (a variable, a shorthand, a template) is a value this wall
    // cannot see.
    const guard = join(__dirname, '..', 'tools', 'permission-guard.ts');
    const gsf = ts.createSourceFile(guard, readFileSync(guard, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let catalogGrant: ts.FunctionDeclaration | undefined;
    gsf.forEachChild((n) => { if (ts.isFunctionDeclaration(n) && n.name?.text === 'withShopifyCatalogRead') catalogGrant = n; });
    const written: string[] = [];
    const visitWritten = (n: ts.Node): void => {
      if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && n.name.text === 'phase') {
        written.push(ts.isStringLiteral(n.initializer) ? n.initializer.text : '<not a string literal>');
      }
      ts.forEachChild(n, visitWritten);
    };
    if (catalogGrant !== undefined) visitWritten(catalogGrant);
    expect(written).toEqual(['catalog']);
    const path = join(__dirname, 'shop-catalog-terms.ts');
    const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const phases: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'phase') phases.push('<shorthand>');
      if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && n.name.text === 'phase') {
        phases.push(ts.isStringLiteral(n.initializer) ? n.initializer.text : '<not a string literal>');
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    // The chat's catalog read writes no phase: it hands the guard a host and a cursor, nothing more.
    expect(phases).toEqual([]);
  }, TREE_SCAN_MS);

  // The catalog grant's callers put to the compiler (`tests/helpers/compiler-view.ts`). The word
  // scans above stay as they are, the floor; the view only adds refusals. It takes the build's own
  // file list from tsconfig.json, resolves every reference to the grant's module instead of reading
  // its specifier, and counts `withShopifyCatalogRead` by the symbol a name stands for, in value
  // positions. The rest of this wall (the loader words, the mint and phase counts) is not rebuilt.
  const ROOT = join(__dirname, '..', '..');
  const PG = 'tools/permission-guard.ts';
  const CATALOG: Watched[] = [{ owner: PG, name: 'withShopifyCatalogRead' }];
  /** Who takes the grant from its module: the catalog page reader's file, by name. */
  const CALLERS: Record<string, string[]> = { withShopifyCatalogRead: ['core/shop-catalog-terms.ts'] };
  /** Value positions naming it: its declaration; the import and the one call in the reader's file. */
  const CALLER_COUNTS: Record<string, number> = { [PG]: 1, 'core/shop-catalog-terms.ts': 2 };
  const UNWRITTEN: Record<string, number> = { 'core/plugins.ts': 1, 'orchestrator/agent-registry.ts': 1, 'server/http-api.ts': 1 };
  const judgeCatalog = (v: View, unwritten: Record<string, number>): Finding[] => [
    ...v.configErrors.map((e) => ({ file: 'tsconfig.json', reason: `config: ${e}` })),
    ...v.findings,
    ...listDiff('takes', v.taking(PG, ['withShopifyCatalogRead']), CALLERS),
    ...pinDiff('count withShopifyCatalogRead', v.counts[`${PG}#withShopifyCatalogRead`] ?? {}, CALLER_COUNTS),
    ...pinDiff('load by a path not written out', v.unwritten, unwritten),
  ];
  /** Today's tables above, as they judge one file under today's walk filter. */
  const TODAY_MINT: Record<string, number> = { 'tools/permission-guard.ts': 1, 'core/bulk-external-writer.ts': 2 };
  const TODAY_PHASE: Record<string, number> = { 'tools/permission-guard.ts': 8, 'core/bulk-preview.ts': 6 };
  const TODAY_NAMING: Record<Wrapper, string[]> = {
    bulkRunContract: ['core/bulk-external-writer.ts', 'core/worker-loop.ts'], catalogPageReader: ['core/shop-catalog-terms.ts', 'tools/builtin/catalog-read.ts'],
    withShopifyCatalogRead: ['core/shop-catalog-terms.ts', 'tools/permission-guard.ts'],
  };
  const TODAY_ACCESS: Record<string, string[]> = {
    'core/worker-loop.ts': ['named load of a watched module', 'named load of a watched module'], 'index.ts': ['createRequire', 'createRequire'],
    'core/plugins.ts': ['import of a path not written out'], 'orchestrator/agent-registry.ts': ['import of a path not written out'], 'server/http-api.ts': ['import of a path not written out'],
  };
  const floor = (rel: string, text: string): Finding[] => {
    const name = rel.split('/').pop() ?? rel;
    if (!/\.(?:ts|mts|cts|tsx)$/.test(name) || /\.test\.|\.d\.ts$/.test(name)) return [];
    const f = scan(rel, text);
    const out: Finding[] = [];
    const say = (reason: string): void => { out.push({ file: rel, reason: `floor: ${reason}` }); };
    if (f.mint > 0 && f.mint !== TODAY_MINT[rel]) say('mints');
    if (f.phase > 0 && f.phase !== TODAY_PHASE[rel]) say('writes a phase');
    if (f.access.length > 0 && JSON.stringify(f.access) !== JSON.stringify(TODAY_ACCESS[rel] ?? [])) say('reaches the module or a loader');
    for (const w of WRAPPERS) if (f.named[w] > 0 && !TODAY_NAMING[w].includes(rel)) say(`names ${w}`);
    return out;
  };
  /** Floor and view together over the stand-in tree with `files` on top: each file's refusals. */
  const guard = (files: Record<string, string>): Record<string, string[]> => byFile([
    ...judgeCatalog(fixtureView(ROOT, files, CATALOG), {}),
    ...Object.entries({ ...FIXTURE_BASE, ...files }).flatMap(([path, text]) => floor(path.slice('src/'.length), text)),
  ]);
  /** Building the view of the real tree takes about ten seconds on a quiet machine. */
  const VIEW_MS = 180_000;

  it('is taken, by the compiler\'s reading, only by the catalog page reader\'s file', () => {
    const v = buildView(diskHost(ROOT), CATALOG);
    expect(byFile(judgeCatalog(v, UNWRITTEN))).toEqual({});
    expect(v.taking(PG, ['withShopifyCatalogRead'])).toEqual(CALLERS);
    expect(v.resolveFrom('core/shop-catalog-terms.ts', '../tools/permission-guard.js')).toBe(realpathSync(join(ROOT, 'src', PG)));
  }, VIEW_MS);

  it('refuses nothing on the stand-in tree', () => {
    expect(guard({})).toEqual({});
  });

  const TAKE = "import { withShopifyCatalogRead } from '../tools/permission-guard.js';\nexport const c = withShopifyCatalogRead('h', 0);";
  const withLine = (path: string, line: string): Record<string, string> => ({ [path]: `${FIXTURE_BASE[path] ?? ''}\n${line}` });
  // Each row: the files it adds or replaces, and every refusal of the whole tree, floor ones marked.
  // A row without a `floor:` reason is one today's scan lets through.
  const ROWS: ReadonlyArray<readonly [string, Record<string, string>, Record<string, string[]>]> = [
    ['R1: a compiled .test.tsx the walk skips', { 'src/core/x.test.tsx': TAKE },
      { 'core/x.test.tsx': ['census: .tsx', 'count withShopifyCatalogRead: 2, pinned 0', 'takes withShopifyCatalogRead: 1, pinned 0'] }],
    ['L3: an excluded test file a build file imports is compiled', { 'src/core/kit.test.ts': TAKE, 'src/core/uses.ts': "import { c } from './kit.test.js';\nexport const d = c;" },
      { 'core/kit.test.ts': ['count withShopifyCatalogRead: 2, pinned 0', 'takes withShopifyCatalogRead: 1, pinned 0'] }],
    ['M2: the grant held by a const the allowed file exports, and a third file calling it', {
      ...withLine('src/core/shop-catalog-terms.ts', 'export const read = withShopifyCatalogRead;'),
      'src/core/third.ts': "import { read } from './shop-catalog-terms.js';\nread('h', 0);",
    }, { 'core/shop-catalog-terms.ts': ['count withShopifyCatalogRead: 4, pinned 2'], 'core/third.ts': ['count withShopifyCatalogRead: 2, pinned 0'] }],
    ['M2: the grant re-exported by the allowed file, and a third file calling it', {
      ...withLine('src/core/shop-catalog-terms.ts', 'export { withShopifyCatalogRead as grant };'),
      'src/core/third.ts': "import { grant } from './shop-catalog-terms.js';\ngrant('h', 0);",
    }, { 'core/shop-catalog-terms.ts': ['count withShopifyCatalogRead: 3, pinned 2'], 'core/third.ts': ['count withShopifyCatalogRead: 2, pinned 0'] }],
    // The pattern's property name names the export, and so does the local it binds, then the call.
    ['M3: a lazy load taking the grant under another name', { 'src/core/lazy.ts': "const { withShopifyCatalogRead: read } = await import('../tools/permission-guard.js');\nread('h', 0);" },
      { 'core/lazy.ts': ['count withShopifyCatalogRead: 3, pinned 0', 'floor: names withShopifyCatalogRead', 'floor: reaches the module or a loader', 'takes withShopifyCatalogRead: 1, pinned 0'] }],
    ['M4: the grant handed out in an object literal, and a consumer', {
      ...withLine('src/tools/permission-guard.ts', 'export const kit = { withShopifyCatalogRead };'),
      'src/core/consumer.ts': "import { kit } from '../tools/permission-guard.js';\nkit.withShopifyCatalogRead('h', 0);",
    }, { 'tools/permission-guard.ts': ['count withShopifyCatalogRead: 2, pinned 1'], 'core/consumer.ts': ['count withShopifyCatalogRead: 1, pinned 0', 'floor: names withShopifyCatalogRead'] }],
    ['M1: a loader cast, loading the grant\'s module', { 'src/tools/m1.ts': "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url) as NodeJS.Require;\nload('./permission-guard.js');" },
      { 'tools/m1.ts': ['floor: reaches the module or a loader', 'loader escape: createRequire'] }],
    ['M1: a loader assigned, loading the grant\'s module', { 'src/tools/m1.ts': "import { createRequire } from 'node:module';\nlet load: NodeJS.Require;\nload = createRequire(import.meta.url);\nload('./permission-guard.js');" },
      { 'tools/m1.ts': ['floor: reaches the module or a loader', 'loader escape: createRequire'] }],
  ];

  it.each(ROWS)('refuses a caller of the catalog grant, and says why: %s', (_label, files, expected) => {
    expect(guard(files)).toEqual(expected);
  });

  // Every input the rows above show the word scan refusing, fed through floor and view together over
  // one tree (a file each), is still refused.
  const TODAY: readonly string[] = [
    "const t = 'image/*'; withShopifyRead(a); // */\nconst u = 'a//b'; withShopifyRead(b);",
    "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nconst pkg = require('../package.json');",
    'x = withShopifyRead(a, b, c)', "import { withShopifyRead as g } from './p.js'", 'const { withShopifyRead: w } = await import(m)',
    "pg['withShopifyRead'](a)", 'export { withShopifyRead } from "./p.js"', 'with\\u0053hopifyRead(a)', "f({ phase: 'list', afterId: n })",
    'f({ targets: keys, "phase": "read" })', 'f({ phase, targets })', "type P = { readonly phase: 'list'; readonly afterId: number }",
    "f({ phase: 'definitions', fields })", 'bulkRunContract(a)', "import { catalogPageReader as r } from './shop-catalog-terms.js'",
    "w['bulkRunContract'](a)", 'const { catalogPageReader: r } = await import(m)', 'bulk\\u0052unContract(a)',
    "const t = 'a /* b'; bulkRunContract(a); // */ x", 'const t = `${f(\')\')}`; catalogPageReader(a)',
    'bulkRunContract(a); bulkRunContract(b); catalogPageReader(c)', "import * as pg from '../tools/permission-guard.js'; pg[k](a)",
    "import pg from '../tools/permission-guard.js'", "import g, { x } from './permission-guard.js'", "export * from '../tools/permission-guard.js'",
    "export * as pg from '../tools/permission-guard.js'", "import pg = require('../tools/permission-guard.js')",
    "const pg = await import('../tools/permission-guard.js'); pg[k](a)", 'const pg = await import(`../tools/permission-guard`)',
    "const pg = await import('../tools/permission-guard.js?v=2')", "const pg = require('./permission-guard.ts')",
    "const pg = (0, require)('./permission-guard.js')", "const pg = (require as any)('./permission-guard.js')", 'const pg = require.call(null, p)',
    "const { [k]: f } = await import('./bulk-external-writer.js')", "const { a, ...rest } = await import('./bulk-external-writer.js')",
    "import * as m from 'node:module'; m[k](u)", "import M from 'node:module'", "import { default as M } from 'node:module'",
    "import { Module } from 'node:module'", "import type { Module } from 'node:module'", "const m = require('module')",
    "const m = await import('node:module')", "const mk = nm['createRequire']", "const mk = nm[('createRequire')]",
    "const r = nm['require' as const]", "const r = nm['require' satisfies string]", "const r = nm[<string>'require']",
    "const r = nm[(0, 'require')]", 'const r = nm[`require`]', "const k = 'require'; nm[k](p)", "const r = process.mainModule?.require",
    "const m = process.getBuiltinModule('node:mod' + 'ule')", "const o = { type: 'module' }; const m = process.getBuiltinModule(o.type)",
    'const m = process.getBuiltinModule(`node:${n}`)', "const m = process.getBuiltinModule('node:module')",
    "const m = process.getBuiltinModule('module')", "const m = process['getBuiltinModule']('node:fs')", "const { getBuiltinModule: g } = process",
    'const g = process.getBuiltinModule; g(n)', "const o = { spec: 'module' }", "import * as w from './bulk-external-writer.js'; w[k](a)",
    "export * from '../../core/shop-catalog-terms.js'", "const w = await import('./bulk-external-writer.js')",
    'const r = createRequire(import.meta.url); r(p)', "const r = nodeModule.createRequire(u)", 'const m = await import(p); m[k](a)',
    'await import(`../tools/${n}.js`)', 'require(p)', "const { externalRunWriter } = await import('./bulk-external-writer.js')",
    "const { a, b: c } = await import('../tools/permission-guard.js')", "const { createRequire: mk } = await import('node:module')",
    "import { createRequire as cr } from 'node:module'", "export { createRequire } from 'node:module'",
    "import { Module, createRequire } from 'node:module'", "import M, { createRequire } from 'node:module'",
    "const pg = module.require('./permission-guard.js')", "const pg = module['require']('./permission-guard.js')",
  ];

  /** The floor alone over the stand-in tree with `files` on top: each file's refusals, no view. */
  const floorOnly = (files: Record<string, string>): Record<string, string[]> =>
    byFile(Object.entries({ ...FIXTURE_BASE, ...files }).flatMap(([path, text]) => floor(path.slice('src/'.length), text)));

  it('still refuses every input today\'s scan refuses', () => {
    const files = Object.fromEntries(TODAY.map((text, i) => [`src/core/outside-${String(i)}.ts`, text]));
    const today = floorOnly(files);
    // Not vacuous: the floor by itself refuses each input's own file.
    for (const [path, text] of Object.entries(files)) expect(today[path.slice('src/'.length)]?.length ?? 0, text).toBeGreaterThan(0);
    // Monotone, per file of the tree: every reason the floor gives is among the guard's for that file.
    const found = guard(files);
    for (const [file, reasons] of Object.entries(today)) expect(found[file], file).toEqual(expect.arrayContaining(reasons));
  });
});

describe('shopifyPairedAfter', () => {
  const value = { title: 'T', seo_title: 'ST', seo_description: 'SD' };

  it('adds the other seo field at its value when the after-state sets only one', () => {
    expect(shopifyPairedAfter({ seo_title: 'N' }, value)).toEqual({ seo_title: 'N', seo_description: 'SD' });
    expect(shopifyPairedAfter({ title: 'x', seo_description: 'N' }, value)).toEqual({ title: 'x', seo_description: 'N', seo_title: 'ST' });
    expect(shopifyPairedAfter({ seo_title: 'N' }, { seo_description: null })).toEqual({ seo_title: 'N', seo_description: null });
  });

  it('returns the after-state itself when both or neither are set', () => {
    for (const after of [{ title: 'x' }, { seo_title: 'a', seo_description: 'b' }]) expect(shopifyPairedAfter(after, value)).toBe(after);
  });

  it('adds a partner the product does not hold as missing', () => {
    const got = shopifyPairedAfter({ seo_title: 'N' }, { title: 'T' });
    expect(Object.hasOwn(got, 'seo_description')).toBe(true);
    expect(got['seo_description']).toBeUndefined();
  });
});

describe('the seo pair of a Shopify run', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const read = async (): Promise<string> => {
    vi.stubEnv(FLAG, '1');
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    return id;
  };
  const targets = (id: string): { seq: number; key: string; change: string; error: string | null }[] =>
    (engineDb.getDb().prepare('SELECT seq, target_key, change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { seq: number; target_key: string; change: string; error: string | null }[])
      .map((r) => ({ seq: r.seq, key: engineDb.dec(r.target_key), change: r.change, error: r.error }));

  it('is completed from the product before the run is approved, so the write sends both', async () => {
    fill(2);
    const id = await read();
    const [first, second] = targets(id);
    expect([first!.change, second!.change]).toEqual(['update', 'update']);
    const after = ledger.loadTarget(id, first!.seq)!.after;
    expect(after).toEqual({ absent: false, value: { seo_title: 'New title', seo_description: 'D1' } });
    expect(shopifyProductWriteBody(first!.key, (after as { value: Record<string, unknown> }).value)).not.toBeNull();
    expect(ledger.loadTarget(id, second!.seq)!.after).toEqual({ absent: false, value: { seo_title: 'New title', seo_description: 'D2' } });
  });

  it('is classified against the completed after-state: a product that holds it already is unchanged', async () => {
    fill(2);
    s.products.set(10, { ...s.products.get(10)!, seo: { title: 'New title', description: 'D1' } });
    const id = await read();
    expect(targets(id).map((t) => t.change)).toEqual(['unchanged', 'update']);
  });

  it('makes a product that holds no seo invalid, not a write of one field', async () => {
    fill(2);
    s.products.set(10, { ...s.products.get(10)!, seo: null });
    const id = await read();
    expect(targets(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'field_missing'], ['update', null]]);
  });

  it('is completed in a judge\'s verdict too, which may set one seo field', async () => {
    fill(1);
    const id = await read();
    // Set up by hand, without a judge's model call: the ledger completes the verdict itself.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'planned', halt_reason = NULL WHERE id = ?`).run(id);
    const [only] = targets(id);
    expect(ledger.claimJudge(id, only!.seq, 't', Date.now(), 60_000)).toBe(true);
    expect(ledger.recordJudgement(id, only!.seq, 't', { after: { seo_title: 'Judged' } })).toBe(true);
    expect(ledger.loadTarget(id, only!.seq)!.after).toEqual({ absent: false, value: { seo_title: 'Judged', seo_description: 'D1' } });
    expect(targets(id)[0]!.change).toBe('update');
  });
});

describe('a product run\'s description classified as HTML (PRD shopify-preset §21.2 item 5)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const REFORMATTED = '<P>x<br/></P>';
  const CANONICAL = '<p>x<br></p>';
  /** One product listed and read, then set back to unread with a description in its planned after-state. */
  async function unreadWithDescription(after: Record<string, unknown> = { seo_title: null, seo_description: 'D1', descriptionHtml: CANONICAL }): Promise<[string, number]> {
    vi.stubEnv(FLAG, '1');
    fill(1);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const seq = ledger.getPreview(id)[0]!.seq;
    const db = engineDb.getDb();
    db.prepare(`UPDATE bulk_runs SET phase = 'planned', halt_reason = NULL WHERE id = ?`).run(id);
    db.prepare('UPDATE bulk_targets SET before = NULL, change = ?, after_planned = ? WHERE run_id = ? AND seq = ?')
      .run('update', engineDb.enc(JSON.stringify(after)), id, seq);
    return [id, seq];
  }

  it('shows only the other field as changed when the product holds the description in another form', async () => {
    const [id, seq] = await unreadWithDescription({ seo_title: 'Neu', seo_description: 'D1', descriptionHtml: CANONICAL });
    expect(ledger.recordRead(id, seq, { before: { seo_title: null, seo_description: 'D1', descriptionHtml: REFORMATTED } })).toBe(true);
    const [t] = ledger.getPreview(id);
    expect(t!.change).toBe('update');
    expect(t!.diff).toEqual({ kind: 'fields', fields: [{ field: 'seo_title', before: null, after: 'Neu' }] });
    expect(t!.changedFields).toBe(1);
    expect(t!.sentUnchanged).toEqual(['descriptionHtml', 'seo_description']);
  });

  it('still shows a description with one character changed as changed', async () => {
    const [id, seq] = await unreadWithDescription({ seo_title: 'Neu', seo_description: 'D1', descriptionHtml: '<p>y<br></p>' });
    expect(ledger.recordRead(id, seq, { before: { seo_title: null, seo_description: 'D1', descriptionHtml: REFORMATTED } })).toBe(true);
    const [t] = ledger.getPreview(id);
    expect(t!.diff).toEqual({ kind: 'fields', fields: [
      { field: 'descriptionHtml', before: REFORMATTED, after: '<p>y<br></p>' },
      { field: 'seo_title', before: null, after: 'Neu' },
    ] });
    expect(t!.changedFields).toBe(2);
    expect(t!.sentUnchanged).toEqual(['seo_description']);
  });

  it('is unchanged at the preview when the product holds the planned description in another form', async () => {
    const [id, seq] = await unreadWithDescription();
    expect(ledger.recordRead(id, seq, { before: { seo_title: null, seo_description: 'D1', descriptionHtml: REFORMATTED } })).toBe(true);
    expect(ledger.getPreview(id)[0]!.change).toBe('unchanged');
  });

  it('is unchanged at the settle step when a verdict sets the description the product holds in another form', async () => {
    const [id, seq] = await unreadWithDescription();
    expect(ledger.recordRead(id, seq, { before: { seo_title: null, seo_description: 'D1', descriptionHtml: REFORMATTED } })).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'planned', halt_reason = NULL WHERE id = ?`).run(id);
    expect(ledger.claimJudge(id, seq, 't', Date.now(), 60_000)).toBe(true);
    expect(ledger.recordJudgement(id, seq, 't', { after: { seo_title: null, descriptionHtml: CANONICAL } })).toBe(true);
    expect(ledger.getPreview(id)[0]!.change).toBe('unchanged');
  });
});

describe('a planned text of a Shopify run (PRD shopify-preset §20.2 item 5)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  /** Listed and read with the plan's `after`: one product, its title and seo as the store holds them. */
  async function planned(after: Record<string, unknown>, prepare?: () => void): Promise<[string, string | null]> {
    vi.stubEnv(FLAG, '1');
    fill(1);
    prepare?.();
    const id = startedList(source(after));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const t = ledger.getPreview(id)[0]!;
    return [t.change, t.error];
  }

  it('leaves a product out where the plan puts markup into its title or seo title', async () => {
    // The SEO check runs first (PRD shopify-preset §23.1 item 5).
    expect(await planned({ title: 'New <script>x()</script>' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ title: 'New <a href="https://evil.example/">deal</a>' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ seo_title: 'New <script>x()</script>' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ seo_title: 'New > title' })).toEqual(['invalid', 'markup_in_text']);
    expect(await planned({ title: 'New title' })).toEqual(['update', null]);
  });

  it('lets the plan keep a hidden character the title already holds', async () => {
    const held = (): void => { s.products.set(10, { ...s.products.get(10)!, title: 'Old\u200btitle' }); };
    expect(await planned({ title: 'New\u200btitle' }, held)).toEqual(['update', null]);
    expect(await planned({ title: 'New\u200b\u200btitle' }, held)).toEqual(['invalid', 'hidden_char']);
  });

  it('does not hold the seo partner the store already holds against the plan', async () => {
    const held = (): void => { s.products.set(10, { ...s.products.get(10)!, seo: { title: 'Old', description: 'Size < 40, A -> B' } }); };
    expect(await planned({ seo_title: 'New title' }, held)).toEqual(['update', null]);
  });
});

describe('the SEO check of a planned Shopify text (PRD shopify-preset §23)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  async function planned(after: Record<string, unknown>, prepare?: () => void): Promise<[string, string | null]> {
    vi.stubEnv(FLAG, '1');
    fill(1);
    prepare?.();
    const id = startedList(source(after));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const t = ledger.getPreview(id)[0]!;
    return [t.change, t.error];
  }

  it('leaves a product out where the plan puts a link or an address into a title or SEO field', async () => {
    expect(await planned({ seo_description: 'Mehr auf https://evil.example/deal' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ seo_title: 'Jetzt auf evil.com' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ seo_description: 'Fragen an info@evil.example' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ title: 'Filter https://evil.example' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ seo_description: 'Glaskaraffe für 5.5 l, inkl. MwSt & Versand – 20 € günstiger' })).toEqual(['update', null]);
  });

  it('counts only the store host as own on a run without a judge', async () => {
    // A2 stores start domains for judged runs only: the shop's public domain is refused here, fail-closed.
    expect(await planned({ seo_title: 'Acmewater.ch – Glaskaraffe' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ seo_title: `Mehr auf ${HOST}` })).toEqual(['update', null]);
  });

  it('does not check the seo partner the store already holds, only what the plan writes', async () => {
    const linked = (): void => { s.products.set(10, { ...s.products.get(10)!, seo: { title: 'Old', description: 'Mehr auf https://evil.example' } }); };
    expect(await planned({ seo_title: 'New title' }, linked)).toEqual(['update', null]);
    expect(await planned({ seo_description: 'Neu auf https://evil.example' }, linked)).toEqual(['invalid', 'seo_text_refused']);
  });

  it('lets a title keep a dotted word it held, and refuses a new domain beside it', async () => {
    const held = (): void => { s.products.set(10, { ...s.products.get(10)!, title: 'Kurs für Node.js' }); };
    expect(await planned({ title: 'Neuer Kurs für Node.js' }, held)).toEqual(['update', null]);
    expect(await planned({ title: 'Neuer Kurs für Node.js' })).toEqual(['invalid', 'seo_text_refused']);
    expect(await planned({ title: 'Neuer Kurs für Node.js auf evil.com' }, held)).toEqual(['invalid', 'seo_text_refused']);
  });
});

describe('applying a Shopify run', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const previewed = async (): Promise<string> => {
    vi.stubEnv(FLAG, '1');
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    return id;
  };
  /** The worker's writer: the run's stored contract, granted the run's own reads and writes. */
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
    writerFor: (run) => bulkWriterFor(run, null, (r) => {
      const granted = ledger.shopifyApplyOf(r.id);
      const stored = ledger.approvedRunContract(r.id);
      if (granted === null || stored === null) return null;
      const c = client(withShopifyApply(stored, HOST, granted, r.id));
      return externalWriter(c, { sleep: async () => {}, io: shopifyTargetIo(c, ENDPOINT) });
    }),
  });
  const writes = (): Record<string, unknown>[] => s.requests.filter((r) => 'seoTitle' in r.variables).map((r) => r.variables);

  it('writes its probe, one product with the whole seo pair, and goes wide only after this run\'s probe is confirmed', async () => {
    fill(3);
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(id);
    expect(writes()).toEqual([{ id: gid(10), seoTitle: 'New title', seoDescription: 'D1' }]);
    expect(s.products.get(10)!['seo']).toEqual({ title: 'New title', description: 'D1' });
    expect(s.products.get(20)!['seo']).toEqual({ title: null, description: 'D2' });

    const checksum = ledger.computeChecksum(id)!;
    expect(ledger.resume(id, { checksum, maxTargets: 3 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_product', cause: 'own_missing' }], step: 'confirm' } });
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum, maxTargets: 3 })).toMatchObject({ ok: true });
    await apply(id);
    expect(writes().map((w) => w['id'])).toEqual([gid(10), gid(20), gid(30)]);
    expect(s.products.get(30)!['seo']).toEqual({ title: 'New title', description: 'D3' });
  });

  it('writes exactly two of three when the owner took one out before approving, and leaves that product as it was', async () => {
    fill(3);
    const id = await previewed();
    const twenty = ledger.getPreview(id).find((t) => t.key === gid(20))!.seq;
    expect(ledger.deselectTarget(id, twenty, { checksum: ledger.computeChecksum(id)! }).ok).toBe(true);
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(id);
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    await apply(id);
    expect(writes().map((w) => w['id'])).toEqual([gid(10), gid(30)]);
    expect(s.products.get(20)!['seo']).toEqual({ title: null, description: 'D2' });
    // The minted apply grant names only the writing products: the deselected one gets no body.
    expect(ledger.shopifyApplyOf(id)!.writes.map((w) => w.gid)).not.toContain(gid(20));
  });

  it('does not lend its probe to another run on the same store', async () => {
    fill(2);
    const first = await previewed();
    ledger.approve(first, { checksum: ledger.computeChecksum(first)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(first);
    expect(ledger.confirmProbe(first)).toEqual({ ok: true });
    s.products.set(10, { ...s.products.get(10)!, seo: { title: null, description: 'D1' } });
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(first);
    const second = await previewed();
    expect(ledger.approve(second, { checksum: ledger.computeChecksum(second)!, unmeasuredConfirmed: true, maxTargets: 2 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_product', cause: 'other_run' }], step: null } });
  });

  it('records a write the store refuses with userErrors as refused, and the product as it was', async () => {
    fill(1);
    s.writeAnswer = () => ({ data: { productUpdate: { product: null, userErrors: [{ field: ['seo'], message: 'nope' }] } } });
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    expect(s.products.get(10)!['seo']).toEqual({ title: null, description: 'D1' });
    // Refused, not unclear: the store said it did not write, so nothing waits to be checked.
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 1, sentUnknown: 0 });
  });

  it('halts a run approved before the switch went off, before anything is sent', async () => {
    fill(2);
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    vi.stubEnv(FLAG, '0');
    s.requests.length = 0;
    expect((await apply(id)).status).toBe('refused');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.shopifyWriteOff);
    expect(s.requests).toEqual([]);
    expect(s.products.get(10)!['seo']).toEqual({ title: null, description: 'D1' });
  });

  /** A planned after-state as a ledger that changed after the preview would hold it: planted in the
   *  row, past the checks the preview ran, which is what the apply's own checks are tested against. */
  const plant = (runId: string, key: string, extra: Record<string, unknown>): void => {
    const db = engineDb.getDb();
    const seq = ledger.getPreview(runId).find((t) => t.key === key)!.seq;
    const row = db.prepare('SELECT after_planned FROM bulk_targets WHERE run_id = ? AND seq = ?').get(runId, seq) as { after_planned: string };
    const after = { ...(JSON.parse(engineDb.dec(row.after_planned)) as Record<string, unknown>), ...extra };
    db.prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc(JSON.stringify(after)), runId, seq);
  };

  it('mints no write for a description that fails the markup check once more, and keeps the others (§21.2 item 3)', async () => {
    fill(3);
    const id = await previewed();
    plant(id, gid(10), { descriptionHtml: '<p>x</p><script>steal()</script>' });
    plant(id, gid(20), { descriptionHtml: '<p>y<br></p>' });
    const granted = ledger.shopifyApplyOf(id)!;
    expect(granted.writes.map((w) => w.gid)).toEqual([gid(20), gid(30)]);
    // Left out of the writes only: its read stays granted, so the apply reads it and halts on the refused request.
    expect(granted.reads).toEqual([gid(10), gid(20), gid(30)]);
  });

  it.each([
    ['an embedded frame', '<p>x</p><iframe src="https://evil.example/"></iframe>'],
    ['an event handler', '<p>x</p><img src="x" onerror="steal()">'],
  ])('mints no write for a description with %s', async (_what, value) => {
    fill(2);
    const id = await previewed();
    plant(id, gid(10), { descriptionHtml: value });
    expect(ledger.shopifyApplyOf(id)!.writes.map((w) => w.gid)).toEqual([gid(20)]);
  });

  it('mints no write for a description that is not the bytes the check read: a tag the parser drops, a non-canonical form', async () => {
    fill(2);
    const id = await previewed();
    // The parser drops a `<body>` and its attributes from a fragment: the check sees `<p>neu</p>`, the page runs the handler.
    plant(id, gid(10), { descriptionHtml: '<body onload=alert(1)><p>neu</p>' });
    plant(id, gid(20), { descriptionHtml: '<p>y<br/></p>' });
    expect(ledger.shopifyApplyOf(id)!.writes).toEqual([]);
  });

  it('mints nothing for a run on a store host whose list form is not found', async () => {
    fill(1);
    const id = await previewed();
    plant(id, gid(10), { descriptionHtml: '<p>x</p><script>steal()</script>' });
    // No list form up the family, and a stored contract whose methods name one write verb: the
    // run's own form reads as none. No product form is assumed for it, so no read and no write is
    // built, the description's included.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET list_source = NULL, contract_json = ? WHERE id = ?`)
      .run(JSON.stringify({ httpMethods: ['GET', 'HEAD'] }), id);
    expect(ledger.htmlFieldsOf(id)).not.toContain('descriptionHtml');
    expect(ledger.shopifyApplyOf(id)).toBeNull();
  });

  it('mints an undo\'s description only as its source\'s before-image, byte for byte', async () => {
    fill(1);
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    const db = engineDb.getDb();
    // The source held a description with markup the rule would refuse as added: the undo restores it.
    const held = '<p>1</p><script>theirs()</script>';
    const src = db.prepare('SELECT before FROM bulk_targets WHERE run_id = ? AND seq = 0').get(id) as { before: string };
    const image = JSON.parse(engineDb.dec(src.before)) as { absent: false; value: Record<string, unknown> };
    db.prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = 0')
      .run(engineDb.enc(JSON.stringify({ absent: false, value: { ...image.value, descriptionHtml: held } })), id);
    plant(undo.status.id, gid(10), { descriptionHtml: held });
    expect(ledger.shopifyApplyOf(undo.status.id)!.writes.map((w) => w.gid)).toEqual([gid(10)]);
    // One character off the before-image is not the source's state: no write.
    plant(undo.status.id, gid(10), { descriptionHtml: `${held} ` });
    expect(ledger.shopifyApplyOf(undo.status.id)!.writes).toEqual([]);
  });

  // A connection confirmed under no recorded text, or another one, covers a product's title and SEO
  // texts and nothing else: a run that writes a description halts before its first write.
  describe('a connection not confirmed under the current text', () => {
    const CURRENT = { consent_version: SHOPIFY_CONSENT_VERSION, consented_at: '2026-11-27T10:00:00.000Z' };
    /** The run applied under exactly `grant`. */
    const applyRaw = (id: string, grant: unknown, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string; summary: string; pushSummary?: string }> => runBulkEffect(id, effect, {
      ledger, trailFor: () => null, shopifyGrantOf: (host) => (host === HOST ? grant : undefined),
      writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
        const stored = ledger.approvedRunContract(rr.id);
        const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
        return granted === null ? null : client(granted);
      })),
    });
    /** The run applied under `grant` with `write_products` asked for and granted: what is tested is the text. */
    const applyUnder = (id: string, grant: unknown, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string; summary: string }> =>
      applyRaw(id, { ...WRITES_PRODUCTS, ...(grant as object | undefined) }, effect);
    const productWrites = (): unknown[] => s.requests.filter((r) => 'seoTitle' in r.variables || 'descriptionHtml' in r.variables);
    /** A previewed one-product run whose after-state also writes the description, approved. */
    const describing = async (): Promise<string> => {
      fill(1);
      vi.stubEnv(FLAG, '1');
      const id = startedList(source({ seo_title: 'New title', descriptionHtml: '<p>Neu</p>' }));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
      s.requests.length = 0;
      return id;
    };

    it.each([
      ['a grant with no version', undefined],
      ['a grant from before the version was recorded', { origin: 'callback', asked_scope: ['write_products'] }],
      ['a grant with a time but no version', { consented_at: '2026-11-19T10:00:00.000Z' }],
      ['an earlier text', { consent_version: '0123456789abcdef', consented_at: '2026-11-19T10:00:00.000Z' }],
      ['a version that is no string', { consent_version: 1 }],
    ])('writes nothing under %s, and says which field and the way on', async (_what, grant) => {
      const id = await describing();
      const out = await applyUnder(id, grant);
      expect(out.status).toBe('refused');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
      // The outcome carries the reason it halted on, which the worker tells its end by
      // (worker-loop-bulk-halt-readers.test.ts).
      expect(out.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
      // No write step: nothing was sent to the store, and the product is as it was.
      expect(s.requests).toEqual([]);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 0, sentUnknown: 0 });
      expect(out.summary).toContain('lynox wrote nothing. This Shopify connection does not yet let lynox change the description. Reconnect Shopify (Settings → API connections), then ask lynox in the chat to plan the run again.');
    });

    it('writes the description once the connection was confirmed under the current text', async () => {
      const id = await describing();
      expect((await applyUnder(id, CURRENT)).status).not.toBe('refused');
      expect(ledger.getStatus(id)!.haltReason).toBeNull();
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
    });

    it('writes a run of titles and SEO texts alone under no recorded text', async () => {
      fill(1);
      const id = await previewed();
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
      s.requests.length = 0;
      await applyUnder(id, undefined);
      expect(ledger.getStatus(id)!.haltReason).toBeNull();
      expect(productWrites()).toHaveLength(1);
      expect(s.products.get(10)!['seo']).toEqual({ title: 'New title', description: 'D1' });
    });

    it('holds on every resume until the connection is confirmed again, then writes', async () => {
      const id = await describing();
      await applyUnder(id, undefined);
      expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
      expect((await applyUnder(id, { consent_version: '0123456789abcdef' })).status).toBe('refused');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
      expect(s.requests).toEqual([]);
      expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
      await applyUnder(id, CURRENT);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
    });

    it('lets an undo restore a description under any connection', async () => {
      const id = await describing();
      await applyUnder(id, CURRENT);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
      const undo = ledger.planUndo(id);
      if (!undo.ok) throw new Error(undo.reason);
      await runBulkPreview(undo.status.id, deps());
      ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, unmeasuredConfirmed: true, maxTargets: 1 });
      await applyUnder(undo.status.id, undefined, 'bulk_undo');
      expect(ledger.getStatus(undo.status.id)!.haltReason).not.toBe(BULK_HALT_REASONS.consentOutdated);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
    });

    /** The run applied under the current text, undone, and the undo of that undo planned and approved. */
    const redoOf = async (): Promise<string> => {
      const id = await describing();
      await applyUnder(id, CURRENT);
      const undo = ledger.planUndo(id);
      if (!undo.ok) throw new Error(undo.reason);
      await runBulkPreview(undo.status.id, deps());
      ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, unmeasuredConfirmed: true, maxTargets: 1 });
      await applyUnder(undo.status.id, CURRENT, 'bulk_undo');
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      const redo = ledger.planUndo(undo.status.id);
      if (!redo.ok) throw new Error(redo.reason);
      expect(ledger.getRunForApply(redo.status.id)).toMatchObject({ kind: 'undo', sourceRunId: undo.status.id });
      await runBulkPreview(redo.status.id, deps());
      ledger.approve(redo.status.id, { checksum: ledger.computeChecksum(redo.status.id)!, unmeasuredConfirmed: true, maxTargets: 1 });
      s.requests.length = 0;
      return redo.status.id;
    };

    // An undo of an undo writes the new description again: it is held like the run that first wrote it.
    it('holds an undo of an undo once the connection no longer carries the current text', async () => {
      const redo = await redoOf();
      const out = await applyUnder(redo, undefined, 'bulk_undo');
      expect(out.status).toBe('refused');
      expect(ledger.getStatus(redo)!.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
      expect(s.requests).toEqual([]);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
    });

    it('lets an undo of an undo write under the current text', async () => {
      const redo = await redoOf();
      await applyUnder(redo, CURRENT, 'bulk_undo');
      expect(ledger.getStatus(redo)!.haltReason).toBeNull();
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
    });

    // A run on a store host whose rows do not make it a Shopify run is read by neither the consent
    // nor the markup check before sending: it halts before its writer is built.
    it.each([
      ['no grant', undefined],
      ['the current text', CURRENT],
    ])('halts a run on a store host that is not a Shopify run by its rows, under %s', async (_what, grant) => {
      fill(1);
      vi.stubEnv(FLAG, '1');
      const id = startedList(source({ seo_title: 'New title', descriptionHtml: '<p>Neu</p>' }));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      engineDb.getDb().prepare(`UPDATE bulk_targets SET target_key = ? WHERE run_id = ?`)
        .run(engineDb.enc(`https://${HOST}/admin/api/2025-01/products/10.json`), id);
      expect(ledger.shopifyApplyOf(id)).toBeNull();
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
      s.requests.length = 0;
      const out = await applyUnder(id, grant);
      expect(out.status).toBe('refused');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
      expect(s.requests).toEqual([]);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
    });

    // The product form writes only through a connection that asked for `write_products` and was
    // granted it: an app may grant it unasked, and then nobody saw the consent page.
    describe('a connection that did not ask for write_products', () => {
      const GRANTED_ONLY = { granted_scope: ['read_products', 'write_products'], consent_version: SHOPIFY_CONSENT_VERSION };
      /** A previewed one-product run of a title and SEO texts alone, which any text covers, approved. */
      const titling = async (): Promise<string> => {
        fill(1);
        const id = await previewed();
        expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
        s.requests.length = 0;
        return id;
      };

      it.each([
        ['no grant', undefined],
        ['a grant that recorded no ask, though the app granted write_products', GRANTED_ONLY],
        ['a grant whose ask is no list', { ...GRANTED_ONLY, asked_scope: 'write_products' }],
        ['a grant that asked to read only', { ...GRANTED_ONLY, asked_scope: ['read_products'] }],
      ])('writes nothing under %s, not even a title, and says how to ask', async (_what, grant) => {
        const id = await titling();
        const product = JSON.stringify(s.products.get(10));
        const out = await applyRaw(id, grant);
        expect(out.status).toBe('refused');
        expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.productWriteNotAsked);
        // Carried by the outcome, which the worker tells its end by (worker-loop-bulk-halt-readers.test.ts).
        expect(out.haltReason).toBe(BULK_HALT_REASONS.productWriteNotAsked);
        expect(s.requests).toEqual([]);
        expect(JSON.stringify(s.products.get(10))).toBe(product);
        expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 0, sentUnknown: 0 });
        expect(out.summary).toContain('lynox wrote nothing. When this Shopify connection was set up, lynox did not ask for permission to change products.');
        // The push says it shorter and points to the run page; the run result keeps the way.
        expect(out.pushSummary).toContain('lynox wrote nothing. When connecting, lynox did not ask Shopify for permission to change products. What to do is under Bulk runs.');
        // The short reason the run page and a push show, in both languages.
        expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.productWriteNotAsked);
        expect(BULK_NOTICES.en.halted('apply', BULK_HALT_REASONS.productWriteNotAsked)).toContain('This Shopify connection may not change products. Ask lynox in the chat how to get that permission, then have the run planned again.');
        expect(BULK_NOTICES.de.halted('apply', BULK_HALT_REASONS.productWriteNotAsked)).toContain('Diese Shopify-Verbindung darf keine Produkte ändern. Frag lynox im Chat, wie du die Erlaubnis bekommst, und plane den Lauf dann neu.');
      });

      it('writes nothing under a grant that asked for write_products but was not granted it, and says where to allow it', async () => {
        const id = await titling();
        const out = await applyRaw(id, { ...WRITES_PRODUCTS, granted_scope: ['read_products'], consent_version: SHOPIFY_CONSENT_VERSION });
        expect(out.status).toBe('refused');
        expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.productWriteNotAsked);
        expect(s.requests).toEqual([]);
        expect(out.summary).toContain('lynox wrote nothing. Shopify did not give this connection permission to change products. Allow it in the app settings in Shopify, then ask lynox in the chat to connect Shopify again and plan the run again.');
        expect(out.pushSummary).toContain('lynox wrote nothing. Shopify does not let this connection change products. What to do is under Bulk runs.');
      });

      it('writes once the connection asked for write_products and was granted it', async () => {
        const id = await titling();
        await applyRaw(id, GRANTED_ONLY);
        expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
        await applyRaw(id, { ...GRANTED_ONLY, asked_scope: ['read_products', 'write_products'] });
        expect(ledger.getStatus(id)!.haltReason).toBeNull();
        expect(productWrites()).toHaveLength(1);
        expect(s.products.get(10)!['seo']).toEqual({ title: 'New title', description: 'D1' });
      });

      it('says after a first write that what was written stays, and pushes that short with the counts', async () => {
        fill(2);
        const id = await previewed();
        expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
        s.requests.length = 0;
        await applyRaw(id, { ...GRANTED_ONLY, asked_scope: ['read_products', 'write_products'] });
        expect(productWrites()).toHaveLength(1);
        expect(ledger.confirmProbe(id)).toEqual({ ok: true });
        expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
        const out = await applyRaw(id, GRANTED_ONLY);
        expect(out.status).toBe('refused');
        expect(productWrites()).toHaveLength(1);
        expect(out.summary).toMatch(/^lynox writes nothing more in this run; what it already wrote stays\. When this Shopify connection was set up/);
        expect(out.pushSummary).toMatch(/^lynox writes nothing more; what it wrote stays\. When connecting, lynox did not ask Shopify for permission to change products\. What to do is under Bulk runs\. (?:.* )?1 applied, of 2 targets\.$/);
      });

      it('does not say it wrote nothing when a send of the run has an unclear end', async () => {
        const id = await titling();
        // A loop marked the target sent and died before recording what came of it.
        ledger.markSent(id, ledger.getPreview(id)[0]!.seq, null);
        const out = await applyRaw(id, GRANTED_ONLY);
        expect(out.status).toBe('refused');
        expect(out.summary).toMatch(/^lynox writes nothing more in this run; what it already wrote stays\./);
        expect(out.pushSummary).toMatch(/^lynox writes nothing more; what it wrote stays\./);
        // The push names the unclear send first, then the counts.
        expect(out.pushSummary).toMatch(/What to do is under Bulk runs\. 1 unclear: sent without a clear answer, not sent again\. 0 applied, of 1 targets\.$/);
      });

      it('lets an undo restore what a run wrote, under a connection that no longer asks', async () => {
        const id = await titling();
        const seoBefore = JSON.stringify(s.products.get(10)!['seo']);
        await applyRaw(id, confirmedGrant());
        expect(s.products.get(10)!['seo']).toEqual({ title: 'New title', description: 'D1' });
        const undo = ledger.planUndo(id);
        if (!undo.ok) throw new Error(undo.reason);
        await runBulkPreview(undo.status.id, deps());
        expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
        await applyRaw(undo.status.id, GRANTED_ONLY, 'bulk_undo');
        expect(ledger.getStatus(undo.status.id)!.haltReason).toBeNull();
        expect(JSON.stringify(s.products.get(10)!['seo'])).toBe(seoBefore);
      });

      it('holds an undo of an undo under a connection that did not ask: it writes the new values again', async () => {
        const redo = await redoOf();
        const out = await applyRaw(redo, GRANTED_ONLY, 'bulk_undo');
        expect(out.status).toBe('refused');
        expect(ledger.getStatus(redo)!.haltReason).toBe(BULK_HALT_REASONS.productWriteNotAsked);
        expect(s.requests).toEqual([]);
        expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      });
    });

    // A loop whose lease another loop took over writes no halt on that loop's run when it finds
    // the run held back: the halt holds the lease in the same statement, as every other one does.
    describe('a loop that lost its lease before a Shopify run is held back', () => {
      /** The run approved; its lease taken by loop B, then over by loop A once B's lapsed. */
      const takenOver = (approvedTrigger: string): { triggerId: string; holder: string } => {
        const triggers = new TriggerStore(engineDb);
        const later = new Date(Date.now() + 15 * 60_000).toISOString();
        expect(triggers.claimLease(approvedTrigger, 'B', later, new Date().toISOString())).toBe('claimed');
        engineDb.getDb().prepare('UPDATE triggers SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), approvedTrigger);
        expect(triggers.claimLease(approvedTrigger, 'A', later, new Date().toISOString())).not.toBe('held');
        expect(triggers.leaseOf(approvedTrigger)!.holder).toBe('A');
        return { triggerId: approvedTrigger, holder: 'B' };
      };
      const approved = (id: string): string => {
        const out = ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
        if (!out.ok) throw new Error(out.reason);
        s.requests.length = 0;
        return out.triggerId;
      };
      const cases: [string, () => Promise<{ id: string; grant: unknown }>][] = [
        ['a store-host run that is not a Shopify run by its rows (contract)', async () => {
          fill(1);
          vi.stubEnv(FLAG, '1');
          const id = startedList(source({ seo_title: 'New title', descriptionHtml: '<p>Neu</p>' }));
          expect((await runBulkPreview(id, deps())).status).toBe('done');
          expect(ledger.resumePreview(id).ok).toBe(true);
          expect((await runBulkPreview(id, deps())).status).toBe('done');
          engineDb.getDb().prepare(`UPDATE bulk_targets SET target_key = ? WHERE run_id = ?`)
            .run(engineDb.enc(`https://${HOST}/admin/api/2025-01/products/10.json`), id);
          expect(ledger.shopifyApplyOf(id)).toBeNull();
          return { id, grant: CURRENT };
        }],
        ['a product run through a connection that did not ask for write_products', async () => {
          fill(1);
          return { id: await previewed(), grant: undefined };
        }],
        ['a run that writes a description under an earlier consent text', async () => {
          fill(1);
          vi.stubEnv(FLAG, '1');
          const id = startedList(source({ seo_title: 'New title', descriptionHtml: '<p>Neu</p>' }));
          expect((await runBulkPreview(id, deps())).status).toBe('done');
          expect(ledger.resumePreview(id).ok).toBe(true);
          expect((await runBulkPreview(id, deps())).status).toBe('done');
          return { id, grant: { ...WRITES_PRODUCTS, consent_version: '0123456789abcdef' } };
        }],
      ];
      it.each(cases)('records no halt on the other loop\'s run and pushes nothing: %s', async (_what, setup) => {
        const { id, grant } = await setup();
        const lease = takenOver(approved(id));
        const product = JSON.stringify(s.products.get(10));
        const out = await runBulkEffect(id, 'bulk_apply', {
          ledger, trailFor: () => null, lease, shopifyGrantOf: (host) => (host === HOST ? grant : undefined),
          writerFor: () => { throw new Error('a displaced loop builds no writer'); },
        });
        expect(out.status).toBe('displaced');
        expect(out.pushSummary).toBeUndefined();
        expect(ledger.getStatus(id)!.haltReason).toBeNull();
        expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 0, sentUnknown: 0 });
        expect(s.requests).toEqual([]);
        expect(JSON.stringify(s.products.get(10))).toBe(product);
      });
    });
  });

  /** An applied run on product 10 and its planned undo, whose description is the source's before-image `held`. */
  const undoOf = async (held: string): Promise<{ id: string; undo: string }> => {
    fill(1);
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    const db = engineDb.getDb();
    const src = db.prepare('SELECT before FROM bulk_targets WHERE run_id = ? AND seq = 0').get(id) as { before: string };
    const image = JSON.parse(engineDb.dec(src.before)) as { absent: false; value: Record<string, unknown> };
    db.prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = 0')
      .run(engineDb.enc(JSON.stringify({ absent: false, value: { ...image.value, descriptionHtml: held } })), id);
    plant(undo.status.id, gid(10), { descriptionHtml: held });
    expect(ledger.shopifyApplyOf(undo.status.id)!.writes.map((w) => w.gid)).toEqual([gid(10)]);
    return { id, undo: undo.status.id };
  };

  it('mints no undo whose description a write up the chain kept marked, when the ledger changed after planning', async () => {
    const held = '<p>1</p><script>theirs()</script>';
    const { id, undo } = await undoOf(held);
    // The ledger after planning: the source now comes from a run whose write the store kept with
    // that very value, marked. The before-image check alone passes it.
    const db = engineDb.getDb();
    db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied)
      VALUES ('marked-src', 'r', ?, 'restorable', 'done', 1, 1)`).run(`http:${HOST}`);
    db.prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, applied_at, result, after_actual, shop_added_markup)
      VALUES ('marked-src', 0, ?, 'update', '2026-11-01T00:00:00.000Z', ?, ?, 1)`)
      .run(engineDb.enc(gid(10)), engineDb.enc('written'), engineDb.enc(JSON.stringify({ value: { descriptionHtml: held }, estimated: false })));
    db.prepare(`UPDATE bulk_runs SET source_run_id = 'marked-src' WHERE id = ?`).run(id);
    db.prepare('UPDATE bulk_targets SET source_seq = 0 WHERE run_id = ? AND seq = 0').run(id);
    expect(ledger.shopifyApplyOf(undo)!.writes).toEqual([]);
    // Its read stays granted: the apply reads it and halts on the refused request.
    expect(ledger.shopifyApplyOf(undo)!.reads).toEqual([gid(10)]);
  });

  it('mints no undo whose description a write of another family kept marked, recorded after planning', async () => {
    const held = '<p>1</p><script>theirs()</script>';
    const { id, undo } = await undoOf(held);
    const db = engineDb.getDb();
    // A run of its own family, on the same store and list form as the undo's source.
    db.exec('CREATE TEMP TABLE other_run AS SELECT * FROM bulk_runs WHERE 0');
    db.prepare('INSERT INTO other_run SELECT * FROM bulk_runs WHERE id = ?').run(id);
    db.exec(`UPDATE other_run SET id = 'other-family', source_run_id = NULL; INSERT INTO bulk_runs SELECT * FROM other_run; DROP TABLE other_run`);
    const mark = db.prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, applied_at, result, after_planned, after_actual, shop_added_markup)
      VALUES ('other-family', ?, ?, 'update', '2026-11-01T00:00:00.000Z', ?, ?, ?, 1)`);
    const sent = engineDb.enc(JSON.stringify({ descriptionHtml: '<p>2</p>' }));
    // On another product, and on this one with another value: neither is this undo's after-state.
    mark.run(0, engineDb.enc(gid(11)), engineDb.enc('written'), sent, engineDb.enc(JSON.stringify({ value: { descriptionHtml: held }, estimated: false })));
    mark.run(1, engineDb.enc(gid(10)), engineDb.enc('written'), sent, engineDb.enc(JSON.stringify({ value: { descriptionHtml: '<p>2</p><script>theirs()</script>' }, estimated: false })));
    expect(ledger.shopifyApplyOf(undo)!.writes.map((w) => w.gid)).toEqual([gid(10)]);
    // No link to the undo's family: its chain check alone passes it.
    db.prepare(`UPDATE bulk_targets SET after_actual = ? WHERE run_id = 'other-family' AND seq = 1`)
      .run(engineDb.enc(JSON.stringify({ value: { descriptionHtml: held }, estimated: false })));
    expect(ledger.shopifyApplyOf(undo)!.writes).toEqual([]);
    expect(ledger.shopifyApplyOf(undo)!.reads).toEqual([gid(10)]);
  });

  it('leaves out, without throwing, a write whose stored before-image or after-state does not parse', async () => {
    const held = '<p>1</p>';
    const { id, undo } = await undoOf(held);
    const db = engineDb.getDb();
    db.prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = 0').run(engineDb.enc('{broken'), id);
    expect(() => ledger.shopifyApplyOf(undo)).not.toThrow();
    expect(ledger.shopifyApplyOf(undo)!).toMatchObject({ writes: [], reads: [gid(10)] });
  });

  it('leaves out, without throwing, an apply\'s write whose before-image or after-state does not parse, and keeps the others', async () => {
    fill(3);
    const id = await previewed();
    plant(id, gid(20), { descriptionHtml: '<p>y</p>' });
    const seq = Object.fromEntries(ledger.getPreview(id).map((t) => [t.key, t.seq]));
    const db = engineDb.getDb();
    db.prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc('{broken'), id, seq[gid(20)]);
    db.prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc('[1'), id, seq[gid(10)]);
    expect(() => ledger.shopifyApplyOf(id)).not.toThrow();
    expect(ledger.shopifyApplyOf(id)!.writes.map((w) => w.gid)).toEqual([gid(30)]);
    expect(ledger.shopifyApplyOf(id)!.reads).toEqual([gid(10), gid(20), gid(30)]);
  });

  it('finds a description the store reformatted as planned when resuming, and sends nothing to it (§21.2 item 5)', async () => {
    fill(1);
    const id = await previewed();
    plant(id, gid(10), { descriptionHtml: '<p>Neu<br/></p>' });
    // A dead loop's write: the store holds the planned seo pair and the description as Shopify keeps it.
    s.products.set(10, { title: 'T1', descriptionHtml: '<p>Neu<br></p>', seo: { title: 'New title', description: 'D1' } });
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    // The store is read here by a writer of its own: what is under test is the comparison in the
    // apply loop, not the grant.
    const sent: string[] = [];
    const reader: TargetWriter = {
      readsBack: true,
      async read(key, fields) {
        const p = s.products.get(Number(key.slice(key.lastIndexOf('/') + 1)));
        if (p === undefined || fields === null) return 'foreign';
        const seo = p['seo'] as { title: unknown; description: unknown };
        const all: Record<string, unknown> = { title: p['title'], descriptionHtml: p['descriptionHtml'], seo_title: seo.title, seo_description: seo.description };
        return { absent: false, value: Object.fromEntries(fields.map((f) => [f, all[f] ?? null])) };
      },
      async write(key) { sent.push(key); return 'written'; },
    };
    await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant, writerFor: () => reader });
    expect(sent).toEqual([]);
    // Found in the store's own form, which the comparison explains: no rewrite.
    expect(ledger.getStatus(id)).toMatchObject({ applied: 1, conflicts: 0, hostRewrote: 0 });
  });

  it('resumes a description the store holds with a stretch the parser drops as a conflict, not as planned', async () => {
    fill(1);
    const id = await previewed();
    plant(id, gid(10), { descriptionHtml: '<p>Neu</p>' });
    s.products.set(10, { title: 'T1', descriptionHtml: '<body onload=alert(1)><p>Neu</p>', seo: { title: 'New title', description: 'D1' } });
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    const sent: string[] = [];
    const reader: TargetWriter = {
      readsBack: true,
      async read(key, fields) {
        const p = s.products.get(Number(key.slice(key.lastIndexOf('/') + 1)));
        if (p === undefined || fields === null) return 'foreign';
        const seo = p['seo'] as { title: unknown; description: unknown };
        const all: Record<string, unknown> = { title: p['title'], descriptionHtml: p['descriptionHtml'], seo_title: seo.title, seo_description: seo.description };
        return { absent: false, value: Object.fromEntries(fields.map((f) => [f, all[f] ?? null])) };
      },
      async write(key) { sent.push(key); return 'written'; },
    };
    await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant, writerFor: () => reader });
    expect(sent).toEqual([]);
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0, conflicts: 1 });
  });

  it('compares a product run\'s descriptions as HTML, its undo\'s too, and nothing on a run that is not a store\'s', async () => {
    fill(1);
    const id = await previewed();
    expect(ledger.comparedAsHtml(id)).toContain('descriptionHtml');
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.comparedAsHtml(undo.status.id)).toContain('descriptionHtml');
    const db = engineDb.getDb();
    db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied) VALUES ('woo', 'x', 'http:shop.example.com', 'restorable', 'done', 0, 0)`).run();
    expect(ledger.comparedAsHtml('woo')).toEqual([]);
    // The store's saved form likewise: a product run and its undo, no other run.
    expect([ledger.comparedInSavedForm(id), ledger.comparedInSavedForm(undo.status.id), ledger.comparedInSavedForm('woo')]).toEqual([true, true, false]);
  });

  it('takes back what it wrote, both seo fields, beyond one target and with the switch off', async () => {
    fill(2);
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    await apply(id);
    expect(s.products.get(20)!['seo']).toEqual({ title: 'New title', description: 'D2' });

    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    vi.stubEnv(FLAG, '0');
    // An undo takes back what an approved run wrote: no probe of its own, and not stopped by the switch.
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    s.requests.length = 0;
    expect((await apply(undo.status.id, 'bulk_undo')).status).toBe('done');
    expect(writes()).toEqual([
      { id: gid(20), seoTitle: null, seoDescription: 'D2' },
      { id: gid(10), seoTitle: null, seoDescription: 'D1' },
    ]);
    expect(s.products.get(10)!['seo']).toEqual({ title: null, description: 'D1' });
    expect(s.products.get(20)!['seo']).toEqual({ title: null, description: 'D2' });
  });

  // A value the store saves in its own form (m009, m009c): a resumed loop finds it as planned
  // instead of taking it for someone else's change.
  describe('a value the store saved in its own form', () => {
    /** The worker's own writer for the run, as the worker builds it. */
    const applyLive = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
      ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
      writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
        const stored = ledger.approvedRunContract(rr.id);
        const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
        return granted === null ? null : client(granted);
      })),
    });
    const previewedWith = async (after: Record<string, unknown>): Promise<string> => {
      vi.stubEnv(FLAG, '1');
      const id = startedList(source(after));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      return id;
    };
    const row = (runId: string): { before: unknown; after_planned: unknown; after_actual: unknown } => {
      const r = engineDb.getDb().prepare('SELECT before, after_planned, after_actual FROM bulk_targets WHERE run_id = ?').get(runId) as Record<string, string | null>;
      const dec = (v: string | null): unknown => (v === null ? null : JSON.parse(engineDb.dec(v)));
      return { before: dec(r['before']!), after_planned: dec(r['after_planned']!), after_actual: dec(r['after_actual']!) };
    };
    const approved = (id: string): void => {
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    };

    it('finds a title trimmed and a SEO title sent as the same text as planned, and sends nothing (m009)', async () => {
      fill(1);
      const id = await previewedWith({ title: 'Neu ', seo_title: 'Neu ' });
      approved(id);
      // A dead loop's write, as the store keeps it: the title trimmed, the SEO title equal to it read as null.
      s.products.set(10, { title: 'Neu', descriptionHtml: '<p>1</p>', seo: { title: null, description: 'D1' } });
      s.requests.length = 0;
      await applyLive(id);
      expect(writes()).toEqual([]);
      expect(ledger.getStatus(id)).toMatchObject({ applied: 1, conflicts: 0, hostRewrote: 0 });
    });

    it('finds a SEO title the store read as null as planned by the title read with it, and records what it holds', async () => {
      fill(1);
      s.products.set(10, { ...s.products.get(10)!, seo: { title: 'Old', description: 'D1' } });
      const id = await previewed();
      plant(id, gid(10), { seo_title: 'T1' });
      approved(id);
      // A loop marked it sent, wrote it, and died before recording it; the store read the SEO title equal to the title as null.
      ledger.markSent(id, ledger.getPreview(id)[0]!.seq, null);
      s.products.set(10, { ...s.products.get(10)!, seo: { title: null, description: 'D1' } });
      s.requests.length = 0;
      await applyLive(id);
      expect(writes()).toEqual([]);
      expect(ledger.getStatus(id)).toMatchObject({ applied: 1, conflicts: 0 });
      // The title read beside the image is in no row: the ledger and the undo hold the run's fields only.
      expect(row(id)).toEqual({
        before: { absent: false, value: { seo_title: 'Old', seo_description: 'D1' } },
        after_planned: { seo_title: 'T1', seo_description: 'D1' },
        after_actual: { value: { seo_title: null, seo_description: 'D1' }, estimated: false },
      });
      const undo = ledger.planUndo(id);
      if (!undo.ok) throw new Error(undo.reason);
      expect(row(undo.status.id).after_planned).toEqual({ seo_title: 'Old', seo_description: 'D1' });
    });

    it('takes a SEO title for a conflict where the read holds no title, another title, or another SEO title', async () => {
      for (const kept of [
        { seo: { title: null, description: 'D1' } },
        { title: 'Fremd', seo: { title: null, description: 'D1' } },
        // Someone else's SEO title, one space off the title: the store holds it, and it is not the plan.
        { title: 'T1', seo: { title: 'T1 ', description: 'D1' } },
      ]) {
        s.products.clear();
        fill(1);
        s.products.set(10, { ...s.products.get(10)!, seo: { title: 'Old', description: 'D1' } });
        const id = await previewed();
        plant(id, gid(10), { seo_title: 'T1' });
        approved(id);
        s.products.set(10, { descriptionHtml: '<p>1</p>', ...kept });
        s.requests.length = 0;
        await applyLive(id);
        expect(writes()).toEqual([]);
        expect(ledger.getStatus(id)).toMatchObject({ applied: 0, conflicts: 1 });
      }
    });

    it('does not take a new title with no SEO title for the product\'s old one', async () => {
      fill(1);
      const id = await previewedWith({ title: 'Neu', seo_title: null });
      approved(id);
      // Someone else's state: the old title, its SEO title read as null.
      s.products.set(10, { title: 'Alt', descriptionHtml: '<p>1</p>', seo: { title: null, description: 'D1' } });
      s.requests.length = 0;
      await applyLive(id);
      expect(writes()).toEqual([]);
      expect(ledger.getStatus(id)).toMatchObject({ applied: 0, conflicts: 1 });
    });

    // The store was measured to read a SEO title equal to the title as null, so a read holding it as
    // text is not expected. What a read answers is taken as it is: should the store ever hold it, a
    // plan that clears the SEO title is a change, and the write is sent.
    it('takes a read as it is: a SEO title held equal to the title is no null', async () => {
      fill(2);
      s.products.set(10, { ...s.products.get(10)!, seo: { title: 'T1', description: 'D1' } });
      const id = await previewedWith({ seo_title: null });
      expect(ledger.getPreview(id).map((t) => [t.key, t.change])).toEqual([[gid(10), 'update'], [gid(20), 'unchanged']]);
      approved(id);
      s.requests.length = 0;
      await applyLive(id);
      expect(ledger.getStatus(id)).toMatchObject({ applied: 1, conflicts: 0 });
      expect(writes()).toEqual([{ id: gid(10), seoTitle: null, seoDescription: 'D1' }]);
    });

    it('classifies a SEO title equal to the product\'s title as no change, and another one as a change', async () => {
      fill(3);
      s.products.set(10, { ...s.products.get(10)!, title: 'New title' });
      // The owner's own SEO title, one space off the title: the store holds it, so planning that SEO title is a change.
      s.products.set(30, { ...s.products.get(30)!, title: 'New title', seo: { title: 'New title ', description: 'D3' } });
      const id = await previewed();
      expect(ledger.getPreview(id).map((t) => [t.key, t.change])).toEqual([[gid(10), 'unchanged'], [gid(20), 'update'], [gid(30), 'update']]);
    });
  });

  // PRD shopify-preset §21.7, the tests on a description end to end through the store.
  describe('a description written, read back and undone (§21.7)', () => {
    const SCRIPT = '<script>steal()</script>';
    const applyLive = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
      ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
      writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
        const stored = ledger.approvedRunContract(rr.id);
        const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
        return granted === null ? null : client(granted);
      })),
    });
    const previewedWith = async (after: Record<string, unknown>): Promise<string> => {
      vi.stubEnv(FLAG, '1');
      const id = startedList(source(after));
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      expect(ledger.resumePreview(id).ok).toBe(true);
      expect((await runBulkPreview(id, deps())).status).toBe('done');
      return id;
    };
    const approvedOne = (id: string): void => {
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    };
    const plannedUndo = (id: string): string => {
      const undo = ledger.planUndo(id);
      if (!undo.ok) throw new Error(undo.reason);
      return undo.status.id;
    };
    const descriptionWrites = (): unknown[] => s.requests.filter((r) => 'descriptionHtml' in r.variables).map((r) => r.variables['descriptionHtml']);
    const anyWrites = (): Record<string, unknown>[] => s.requests.filter((r) => Object.keys(r.variables).some((k) => k !== 'id')).map((r) => r.variables);
    const stored = (runId: string, column: 'before' | 'after_planned'): unknown => {
      const r = engineDb.getDb().prepare(`SELECT ${column} AS v FROM bulk_targets WHERE run_id = ? AND seq = 0`).get(runId) as { v: string | null };
      return r.v === null ? null : JSON.parse(engineDb.dec(r.v));
    };
    /** The store keeps what is written, and appends `extra` to the description it keeps. */
    const keepsWithMarkup = (extra: string): void => {
      s.writeAnswer = (id) => {
        const p = s.products.get(Number(id.slice(id.lastIndexOf('/') + 1)))!;
        applyWrite(p, s.requests[s.requests.length - 1]!.variables);
        p['descriptionHtml'] = `${String(p['descriptionHtml'])}${extra}`;
        return { data: { productUpdate: { product: { id }, userErrors: [] } } };
      };
    };

    it('mints no undo write for a description equal to its source\'s before-image only under normalizeHtml (#5)', async () => {
      fill(1);
      const id = await previewed();
      approvedOne(id);
      await apply(id);
      const undo = plannedUndo(id);
      const db = engineDb.getDb();
      const held = '<p>1</p>';
      const src = stored(id, 'before') as { absent: false; value: Record<string, unknown> };
      db.prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = 0')
        .run(engineDb.enc(JSON.stringify({ absent: false, value: { ...src.value, descriptionHtml: held } })), id);
      // Equal under the comparison the store's own form passes, and still not the source's bytes.
      const reformatted = '<P>1</P>';
      expect(normalizeHtml(reformatted)).toBe(normalizeHtml(held));
      expect(htmlEqual(reformatted, held)).toBe(true);
      // The counter-witness on the same rows: the bytes themselves are minted.
      plant(undo, gid(10), { descriptionHtml: held });
      expect(ledger.shopifyApplyOf(undo)!.writes.map((w) => w.gid)).toEqual([gid(10)]);
      plant(undo, gid(10), { descriptionHtml: reformatted });
      expect(ledger.shopifyApplyOf(undo)!.writes).toEqual([]);
    });

    it('asks the undo of a measured run that filled an empty description for the confirmation: writing the empty description back is unmeasured', async () => {
      fill(1);
      s.products.get(10)!['descriptionHtml'] = '';
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      expect(ledger.getStatus(id)!.writeForm).toBe('measured');
      // Approved on its measured form, without the confirmation it did not need.
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
      expect((await applyLive(id)).status).toBe('done');
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
      const undo = plannedUndo(id);
      // Its own rows write back the source's before-state, the empty description.
      expect(stored(undo, 'after_planned')).toMatchObject({ descriptionHtml: '' });
      expect(ledger.getStatus(undo)).toMatchObject({ kind: 'undo', writeForm: 'unmeasured' });
      expect(ledger.writeFormUnconfirmed(undo)).toBe(true);
      const checksum = ledger.computeChecksum(undo)!;
      expect(ledger.approve(undo, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
      expect(ledger.getStatus(undo)!.phase).toBe('previewed');
      expect(ledger.approve(undo, { checksum, unmeasuredConfirmed: true })).toMatchObject({ ok: true });
      expect(ledger.writeFormUnconfirmed(undo)).toBe(false);
    });

    it('halts a write left out of the phase with contract, before its write request leaves (#4b)', async () => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
      // Past the preview's check, as a ledger changed after it would hold it.
      plant(id, gid(10), { descriptionHtml: `<p>x</p>${SCRIPT}` });
      approvedOne(id);
      s.requests.length = 0;
      expect((await apply(id)).status).toBe('halted');
      expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.contract, applied: 0 });
      expect(anyWrites()).toEqual([]);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      // The read was granted and sent; the write was left out of the phase, not the run.
      expect(s.requests.map((r) => r.variables)).toEqual([{ id: gid(10) }]);
      expect(ledger.shopifyApplyOf(id)).toMatchObject({ reads: [gid(10)], writes: [], markupRuleChanged: false });
    });

    it('assumes no form for a run whose list form cannot be told: nothing is granted, and it stays a Shopify run', async () => {
      fill(1);
      const setForm = (id: string, form: string | null): void => {
        const row = engineDb.getDb().prepare('SELECT list_source FROM bulk_runs WHERE id = ?').get(id) as { list_source: string };
        const source = JSON.parse(engineDb.dec(row.list_source)) as Record<string, unknown>;
        engineDb.getDb().prepare('UPDATE bulk_runs SET list_source = ?, list_form = NULL WHERE id = ?')
          .run(form === null ? null : engineDb.enc(JSON.stringify({ ...source, form })), id);
      };
      for (const form of ['shopify_bogus', null]) {
        const id = await previewedWith({ title: 'Neu' });
        approvedOne(id);
        expect(ledger.shopifyApplyOf(id)).not.toBeNull();
        setForm(id, form);
        // No product form is assumed: no read, no write is built.
        expect(ledger.shopifyApplyOf(id)).toBeNull();
        // Still a Shopify run: it covers no write key, rather than an ordinary run's.
        expect(ledger.writeKeysOfRun(id)).toEqual({ host: HOST, form: null, method: null, kinds: [] });
        // Its values are still checked as a product's: the description stays an HTML field.
        expect(ledger.htmlFieldsOf(id)).toContain('descriptionHtml');
        // Switching the store's bulk reads off stops it like every Shopify run.
        vi.stubEnv(FLAG, '');
        expect(ledger.isWriteSwitchedOff(id)).toBe(true);
        vi.stubEnv(FLAG, '1');
        expect(ledger.isWriteSwitchedOff(id)).toBe(false);
        // Its writes are not measured: no form says how the store saves them.
        expect(ledger.getStatus(id)).toMatchObject({ writeForm: 'unmeasured' });
        s.requests.length = 0;
        // The approval covers the list source, so its own check stops the run first; nothing is sent.
        expect((await apply(id)).status).toBe('refused');
        expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.checksum, applied: 0 });
        expect(s.requests).toEqual([]);
        expect(s.products.get(10)!['title']).not.toBe('Neu');
      }
    });

    it('halts an approved run whose form cannot be told on its contract, even under a matching checksum', async () => {
      fill(1);
      const id = await previewedWith({ title: 'Neu' });
      approvedOne(id);
      engineDb.getDb().prepare('UPDATE bulk_runs SET list_source = NULL, list_form = NULL WHERE id = ?').run(id);
      // Sealed again over the changed row, so the checksum no longer stops it first.
      engineDb.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(id), id);
      s.requests.length = 0;
      expect((await apply(id)).status).toBe('refused');
      expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.contract, applied: 0 });
      expect(s.requests).toEqual([]);
      expect(s.products.get(10)!['title']).not.toBe('Neu');
    });

    describe('a run previewed under an older markup rule', () => {
      const ruleVersion = (id: string): unknown =>
        (engineDb.getDb().prepare('SELECT markup_rule_version AS v FROM bulk_runs WHERE id = ?').get(id) as { v: unknown }).v;
      const setRuleVersion = (id: string, v: number | null): void => {
        engineDb.getDb().prepare('UPDATE bulk_runs SET markup_rule_version = ? WHERE id = ?').run(v, id);
      };

      it('keeps the rule version the preview showed the values under', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        expect(ruleVersion(id)).toBe(MARKUP_RULE_VERSION);
      });

      it('halts with its own cause and sends nothing when the current rule refuses a value', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        // What a stricter rule now refuses, in a run whose preview ran under the rule before it.
        plant(id, gid(10), { descriptionHtml: `<p>x</p>${SCRIPT}` });
        setRuleVersion(id, MARKUP_RULE_VERSION - 1);
        approvedOne(id);
        s.requests.length = 0;
        const first = await apply(id) as { status: string; summary?: string; pushSummary?: string };
        expect(first.status).toBe('refused');
        expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.markupRuleChanged, applied: 0 });
        // The summary says nothing was written and the way on; the push takes the short form.
        expect(first.summary).toContain(BULK_NOTICES.en.markupRuleChanged(true));
        expect(first.pushSummary).toContain(BULK_NOTICES.en.halted('apply', BULK_HALT_REASONS.markupRuleChanged));
        // Halted before the writer is built: not even the read leaves.
        expect(s.requests).toEqual([]);
        expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
        // The current rule, never the run's older one: the write is still left out.
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: true });
        // A resume meets the same halt.
        expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
        expect((await apply(id)).status).toBe('refused');
        expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.markupRuleChanged);
        expect(s.requests).toEqual([]);
        // Where an earlier pass of the run wrote a target, the summary says what was written stays.
        engineDb.getDb().prepare('UPDATE bulk_runs SET targets_applied = 1 WHERE id = ?').run(id);
        expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
        const later = await apply(id) as { status: string; summary?: string };
        expect(later.summary).toContain(BULK_NOTICES.en.markupRuleChanged(false));
        expect(s.requests).toEqual([]);
      });

      it('halts a run previewed before shorter shortcode starts were read at a value that rule let through', async () => {
        const name = (n: number) => Array.from({ length: n }, () => 'a').join('.');
        const closers = Array.from({ length: 30 }, (_, k) => `[/${name(k + 1)}]`).join('');
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        plant(id, gid(10), { descriptionHtml: `<p>x [${name(31)}]x[/${name(31)}]${closers}</p>` });
        // Refused by the current rule as more than its check reads; version 6 read no shorter start.
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
        setRuleVersion(id, 6);
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: true });
      });

      it('halts a run previewed before a pair across another pair was read at a value that rule let through', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        plant(id, gid(10), { descriptionHtml: '<p>x [outer][embed]evil.example/x[y /][/outer][/embed]</p>' });
        // Refused by the current rule; version 7 read no pair that opens inside another and closes after it.
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
        setRuleVersion(id, 7);
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: true });
      });

      it('does not name a value the run already wrote as the cause of a halt', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        plant(id, gid(10), { descriptionHtml: `<p>x</p>${SCRIPT}` });
        setRuleVersion(id, null);
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: true });
        // Written in an earlier pass: left out as before, and not the cause of a halt.
        engineDb.getDb().prepare("UPDATE bulk_targets SET applied_at = '2026-12-03T10:00:00.000Z' WHERE run_id = ?").run(id);
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
      });

      it('halts a run from before the version was kept only where the current rule refuses a value, with the same cause', async () => {
        fill(1);
        const refused = await previewedWith({ descriptionHtml: '<p>x</p>' });
        plant(refused, gid(10), { descriptionHtml: `<p>x</p>${SCRIPT}` });
        setRuleVersion(refused, null);
        approvedOne(refused);
        s.requests.length = 0;
        expect((await apply(refused)).status).toBe('refused');
        expect(ledger.getStatus(refused)).toMatchObject({ haltReason: BULK_HALT_REASONS.markupRuleChanged, applied: 0 });
        expect(s.requests).toEqual([]);
      });

      it('writes a run from before the version was kept as before, when the current rule passes its values', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        setRuleVersion(id, null);
        approvedOne(id);
        expect((await apply(id)).status).not.toBe('halted');
        expect(ledger.getStatus(id)).toMatchObject({ haltReason: null, applied: 1 });
        expect(s.products.get(10)!['descriptionHtml']).toBe('<p>x</p>');
      });

      it('keeps a run\'s checksum whatever version it holds, none included', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        const kept = ledger.computeChecksum(id);
        setRuleVersion(id, null);
        expect(ledger.computeChecksum(id)).toBe(kept);
        setRuleVersion(id, MARKUP_RULE_VERSION - 1);
        expect(ledger.computeChecksum(id)).toBe(kept);
      });

      it('takes no version from the approval, and an approval does not change it', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        setRuleVersion(id, MARKUP_RULE_VERSION - 1);
        // Whatever the approving side sends along, the run keeps what its preview set.
        const params = { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1, markupRuleVersion: MARKUP_RULE_VERSION, markup_rule_version: MARKUP_RULE_VERSION };
        expect(ledger.approve(id, params)).toMatchObject({ ok: true });
        expect(ruleVersion(id)).toBe(MARKUP_RULE_VERSION - 1);
      });

      // The parser this engine holds writes `<` and `>` in an attribute value as references: such a
      // value, stored by an engine with the parser before, is not the canonical form any longer.
      const LINKED = '<p><a href="/x?q=a>b">x</a></p>';

      it('halts a run previewed with the parser before where a value to send is not this parser\'s canonical form', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        plant(id, gid(10), { descriptionHtml: LINKED });
        setRuleVersion(id, MARKUP_PARSER_RULE_VERSION - 1);
        approvedOne(id);
        // The current rule passes the value: it is held for its bytes alone.
        expect(ledger.shopifyApplyOf(id)).toMatchObject({ markupRuleChanged: false });
        s.requests.length = 0;
        expect((await apply(id)).status).toBe('refused');
        expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.markupRuleChanged, applied: 0 });
        expect(s.requests).toEqual([]);
        expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      });

      it('CONTROL: halts the same value previewed with this parser at the send, not as a changed rule', async () => {
        fill(1);
        const id = await previewedWith({ descriptionHtml: '<p>x</p>' });
        plant(id, gid(10), { descriptionHtml: LINKED });
        setRuleVersion(id, MARKUP_PARSER_RULE_VERSION);
        approvedOne(id);
        expect((await apply(id)).status).not.toBe('done');
        expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.contract, applied: 0 });
        expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      });
    });

    it('marks an undo whose read-back holds markup it did not send, though its before-image holds that markup (#12)', async () => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      keepsWithMarkup(SCRIPT);
      expect((await applyLive(id)).status).toBe('halted');
      expect(ledger.getPreview(id)[0]).toMatchObject({ written: true, shopAddedMarkup: true });
      const undo = plannedUndo(id);
      // The undo expects what the store kept, the script with it, and sends the source's before-image.
      expect(stored(undo, 'before')).toEqual({ absent: false, value: { descriptionHtml: `<p>Neu</p>${SCRIPT}` } });
      expect(stored(undo, 'after_planned')).toEqual({ descriptionHtml: '<p>1</p>' });
      expect(ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! })).toMatchObject({ ok: true });
      s.requests.length = 0;
      expect((await applyLive(undo, 'bulk_undo')).status).toBe('halted');
      expect(descriptionWrites()).toEqual(['<p>1</p>']);
      expect(ledger.getStatus(undo)).toMatchObject({ applied: 1, haltReason: BULK_HALT_REASONS.markupAddedByShop });
      expect(ledger.getPreview(undo)[0]).toMatchObject({ written: true, shopAddedMarkup: true });
    });

    // A new run, of another family, reads the marked description as the product's state.
    it('leaves a product out of a new run whose description is what an earlier write left marked, reformatted too', async () => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      keepsWithMarkup(SCRIPT);
      expect((await applyLive(id)).status).toBe('halted');
      expect(ledger.getPreview(id)[0]).toMatchObject({ written: true, shopAddedMarkup: true });
      const row = (runId: string): { change: string; error: string | null } =>
        engineDb.getDb().prepare('SELECT change, error FROM bulk_targets WHERE run_id = ? AND seq = 0').get(runId) as { change: string; error: string | null };
      for (const kept of [`<p>Neu</p>${SCRIPT}`, `<P>Neu</P>${SCRIPT.replace('<script>', '<SCRIPT >')}`]) {
        s.products.get(10)!['descriptionHtml'] = kept;
        const next = await previewedWith({ descriptionHtml: '<p>Neuer</p>' });
        expect(ledger.getRunForApply(next)).toMatchObject({ kind: 'apply' });
        expect(row(next)).toEqual({ change: 'invalid', error: 'before_has_shop_markup' });
        // Left out by its name: the title this read answered is kept, encrypted like the rest.
        expect(ledger.getPreview(next)[0]!.title).toBe('T1');
        const cell = (engineDb.getDb().prepare('SELECT target_title FROM bulk_targets WHERE run_id = ? AND seq = 0').get(next) as { target_title: string | null }).target_title;
        expect(cell !== null && cell !== 'T1').toBe(true);
        expect(stored(next, 'before')).toEqual({ absent: false, value: expect.objectContaining({ descriptionHtml: kept }) });
        expect(ledger.shopifyApplyOf(next)!.writes).toEqual([]);
      }
      // The owner changed the text since: the product is no longer what the store added to.
      s.products.get(10)!['descriptionHtml'] = `<p>Neu, vom Inhaber</p>${SCRIPT}`;
      const owned = await previewedWith({ descriptionHtml: '<p>Neuer</p>' });
      expect(row(owned)).toEqual({ change: 'update', error: null });
    });

    it('stores a planner\'s description in its canonical form, and the write sends exactly those bytes (#19)', async () => {
      fill(1);
      const raw = '<p>a<br/>b</p>';
      const canonical = canonicalHtml(raw);
      expect(canonical).toBe('<p>a<br>b</p>');
      const id = await previewedWith({ descriptionHtml: raw });
      expect(stored(id, 'after_planned')).toEqual({ descriptionHtml: canonical });
      approvedOne(id);
      s.requests.length = 0;
      expect((await apply(id)).status).toBe('done');
      expect(ledger.getStatus(id)).toMatchObject({ applied: 1 });
      expect(descriptionWrites()).toEqual([canonical]);
      expect(s.products.get(10)!['descriptionHtml']).toBe(canonical);
    });

    it('undoes a description the store holds in a normalised form, with no conflict, and compares the undo of the undo as HTML (#3)', async () => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      await apply(id);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
      // The store's own form of what the run wrote: equal under normalizeHtml, not byte for byte.
      s.products.get(10)!['descriptionHtml'] = '<P>Neu</P>';
      expect(htmlEqual('<P>Neu</P>', '<p>Neu</p>')).toBe(true);
      const undo = plannedUndo(id);
      expect(ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! })).toMatchObject({ ok: true });
      s.requests.length = 0;
      expect((await apply(undo, 'bulk_undo')).status).toBe('done');
      expect(ledger.getStatus(undo)).toMatchObject({ applied: 1, conflicts: 0 });
      expect(descriptionWrites()).toEqual(['<p>1</p>']);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      const redo = plannedUndo(undo);
      expect(ledger.comparedAsHtml(redo)).toContain('descriptionHtml');
    });

    it('does not write a description past the reading bounds that shows nothing: the markup check refuses it', async () => {
      fill(1);
      // More tags than the check reads, flat and canonical: only the bound refuses it.
      const id = await previewedWith({ descriptionHtml: '<p></p>'.repeat(MARKUP_MAX_TAGS / 2 + 1) });
      expect(ledger.getPreview(id)[0]).toMatchObject({ change: 'invalid', error: 'not_canonical' });
      expect(ledger.shopifyApplyOf(id)!.writes).toEqual([]);
    });

    it('finds by the HTML comparison alone a target only the plain image holds as planned, and sends nothing (#9)', async () => {
      fill(1);
      s.products.set(10, { ...s.products.get(10)!, seo: { title: 'Old', description: 'D1' } });
      const id = await previewedWith({ seo_title: 'T1', descriptionHtml: '<p>Neu</p>' });
      expect(stored(id, 'after_planned')).toEqual({ seo_title: 'T1', seo_description: 'D1', descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      // A dead loop's write as a store holds it: the description in its own form, the SEO title
      // as text equal to the title. The saved form reads that SEO title as null, so only the
      // plain image, compared as HTML, holds the target as planned.
      s.products.set(10, { title: 'T1', descriptionHtml: '<P>Neu</P>', seo: { title: 'T1', description: 'D1' } });
      s.requests.length = 0;
      await applyLive(id);
      expect(anyWrites()).toEqual([]);
      // Found only under the HTML comparison: the store's form of the planned description, not a rewrite.
      expect(ledger.getStatus(id)).toMatchObject({ applied: 1, conflicts: 0, hostRewrote: 0 });
    });

    // #10, the twin of #12's halt: a store that only wraps the text in a paragraph, or only
    // reformats it, adds no markup of its own, and the run neither marks nor halts.
    it.each([
      ['wraps plain text in a paragraph', 'Neu', (sent: string) => `<p>${sent}</p>`],
      ['reformats what it was sent', '<p>Neu</p>', (sent: string) => `${sent.replace('<p>', '<P>')}\n`],
    ])('does not mark or halt a Shopify write whose read-back the store only %s (#10)', async (_name, planned, kept) => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: planned });
      approvedOne(id);
      s.writeAnswer = (gidOf) => {
        const p = s.products.get(Number(gidOf.slice(gidOf.lastIndexOf('/') + 1)))!;
        applyWrite(p, s.requests[s.requests.length - 1]!.variables);
        p['descriptionHtml'] = kept(String(p['descriptionHtml']));
        return { data: { productUpdate: { product: { id: gidOf }, userErrors: [] } } };
      };
      expect((await applyLive(id)).status).toBe('done');
      expect(ledger.getStatus(id)).toMatchObject({ applied: 1, haltReason: null });
      expect(ledger.getPreview(id)[0]!.shopAddedMarkup).not.toBe(true);
    });

    /** A Shopify run whose one write the store kept with a script added: written, marked, halted. */
    const markedRun = async (): Promise<string> => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      keepsWithMarkup(SCRIPT);
      expect((await applyLive(id)).status).toBe('halted');
      expect(ledger.getPreview(id)[0]).toMatchObject({ written: true, shopAddedMarkup: true });
      keepsWithMarkup('');
      return id;
    };
    const approvedUndo = (id: string): string => {
      const undo = plannedUndo(id);
      expect(ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! })).toMatchObject({ ok: true });
      return undo;
    };

    it('refuses, in the undo of an undo, the description the store kept with its script (#11)', async () => {
      const id = await markedRun();
      const u1 = approvedUndo(id);
      expect((await applyLive(u1, 'bulk_undo')).status).toBe('done');
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
      const redo = plannedUndo(u1);
      expect(ledger.getPreview(redo)[0]).toMatchObject({ change: 'invalid', error: 'shop_added_markup' });
      expect(ledger.shopifyApplyOf(redo)!.writes).toEqual([]);
    });

    it.each([
      // As a ledger from before the check at planning would hold it.
      ['the marked description', `<p>Neu</p>${SCRIPT}`],
      // Laid out with a line break more. Constructed: it isolates the comparison the check before
      // sending makes against the marked read-back, which reads past such a line break.
      ['the marked description laid out otherwise', `<p>Neu</p>\n${SCRIPT}`],
    ])('sends nothing for an undo planted with %s (#11)', async (_name, planted) => {
      const id = await markedRun();
      const u1 = approvedUndo(id);
      await applyLive(u1, 'bulk_undo');
      expect(ledger.getPreview(u1)[0]).toMatchObject({ written: true });
      // u2 is refused at planning; the test plants it as planned anyway, and the apply checks again.
      const u2 = plannedUndo(u1);
      engineDb.getDb().prepare(
        `UPDATE bulk_targets SET change = 'update', undo = 'restorable', error = NULL, before = ?, after_planned = ? WHERE run_id = ? AND seq = 0`,
      ).run(
        engineDb.enc(JSON.stringify({ absent: false, value: { descriptionHtml: '<p>1</p>' } })),
        engineDb.enc(JSON.stringify({ descriptionHtml: planted })),
        u2,
      );
      // u1's before-image set to the planted value too. A real undo copies its source's read-back
      // here; the test sets it so the planted value passes the byte check before sending and only
      // the comparison with the marked read-back can stop it.
      engineDb.getDb().prepare(`UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = 0`)
        .run(engineDb.enc(JSON.stringify({ absent: false, value: { descriptionHtml: planted } })), u1);
      expect(ledger.approve(u2, { checksum: ledger.computeChecksum(u2)! })).toMatchObject({ ok: true });
      s.requests.length = 0;
      await applyLive(u2, 'bulk_undo');
      expect(descriptionWrites()).toEqual([]);
      expect(ledger.getPreview(u2)[0]!.written).not.toBe(true);
      expect(s.products.get(10)!['descriptionHtml']).toBe('<p>1</p>');
    });

    it('records neither a Shopify write as applied nor its mark when the mark\'s write fails (#13; both together: #12)', async () => {
      fill(1);
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      keepsWithMarkup(SCRIPT);
      const db = engineDb.getDb();
      db.exec(`CREATE TRIGGER fail_mark BEFORE UPDATE OF shop_added_markup ON bulk_targets
        WHEN NEW.shop_added_markup = 1 BEGIN SELECT RAISE(ABORT, 'injected mark failure'); END`);
      s.requests.length = 0;
      await expect(applyLive(id)).rejects.toThrow(/injected mark failure/);
      db.exec('DROP TRIGGER fail_mark');
      // The store received the write, and its read-back was to be marked.
      expect(descriptionWrites()).toEqual(['<p>Neu</p>']);
      expect(db.prepare('SELECT applied_at, shop_added_markup FROM bulk_targets WHERE run_id = ?').all(id))
        .toEqual([{ applied_at: null, shop_added_markup: 0 }]);
      expect(ledger.getStatus(id)).toMatchObject({ applied: 0 });
    });

    it('lists in an undo of a Shopify run the script its description restores (#18)', async () => {
      fill(1);
      s.products.get(10)!['descriptionHtml'] = `<p>1</p>${SCRIPT}`;
      const id = await previewedWith({ descriptionHtml: '<p>Neu</p>' });
      approvedOne(id);
      expect((await applyLive(id)).status).toBe('done');
      const undo = plannedUndo(id);
      expect(ledger.getPreview(undo)[0]!.markupChanges).toEqual([{
        field: 'descriptionHtml',
        added: [{ kind: 'element', namespace: 'html', element: 'script', attributes: [], text: 'steal()', inTemplate: false }],
        removed: [],
        addsOutsideAllowlist: true,
        addsOnlyPassive: false,
      }]);
      expect(ledger.htmlFieldsOf(undo)).toContain('descriptionHtml');
    });
  });
});

describe('approving a Shopify run', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const previewed = async (): Promise<string> => {
    vi.stubEnv(FLAG, '1');
    fill(2);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.getStatus(id)!.phase).toBe('previewed');
    return id;
  };

  /** Replaces one writing target's change and approved after-state, as a planner could have stored them; its seq. */
  const plantTarget = (id: string, change: string, after: Record<string, unknown>): number => {
    const seq = (engineDb.getDb().prepare("SELECT seq FROM bulk_targets WHERE run_id = ? AND change = 'update' ORDER BY seq LIMIT 1").get(id) as { seq: number }).seq;
    engineDb.getDb().prepare('UPDATE bulk_targets SET change = ?, after_planned = ? WHERE run_id = ? AND seq = ?')
      .run(change, engineDb.enc(JSON.stringify(after)), id, seq);
    return seq;
  };

  it('writes a measured form without a confirmation, and still one target before its own probe', async () => {
    const id = await previewed();
    // The run changes only the SEO title; the unchanged description goes with it as the pair the body sends.
    const afters = (engineDb.getDb().prepare("SELECT after_planned FROM bulk_targets WHERE run_id = ? AND change = 'update'").all(id) as { after_planned: string }[])
      .map((r) => JSON.parse(engineDb.dec(r.after_planned)) as Record<string, unknown>);
    expect(afters.length).toBeGreaterThan(0);
    for (const a of afters) expect(Object.keys(a).sort()).toEqual(['seo_description', 'seo_title']);
    expect(ledger.getStatus(id)!.writeForm).toBe('measured');
    const checksum = ledger.computeChecksum(id)!;
    expect(ledger.approve(id, { checksum, maxTargets: 2 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_product', cause: 'own_missing' }], step: null } });
    expect(ledger.approve(id, { checksum, maxTargets: 1 })).toMatchObject({ ok: true });
    // Its probe is its own: confirming it covers this run only, measured form or not, so the
    // owner's page does not say it reaches later runs.
    ledger.setPhase(id, ['approved'], 'writing');
    const seq = (engineDb.getDb().prepare("SELECT seq FROM bulk_targets WHERE run_id = ? AND change = 'update' ORDER BY seq LIMIT 1").get(id) as { seq: number }).seq;
    expect(ledger.claimTarget(id, seq)).toBe(true);
    ledger.recordApplied({ id, kind: 'apply', sourceRunId: null }, seq, 'written');
    ledger.halt(id, BULK_HALT_REASONS.maxTargets);
    expect(ledger.probeKey(id)).not.toBeNull();
    expect(ledger.probeWidens(id)).toBe(false);
    // The first judged run on a store counts by the same keys as this probe: the form is the kind.
    // A Shopify probe is the run's own, filed under its run and the form.
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    const keys = ledger.writeKeysOfRun(id)!;
    expect(keys).toEqual({ host: HOST, form: 'shopify_product', method: 'POST', kinds: ['shopify_product'] });
    expect(engineDb.getDb().prepare('SELECT host, method, kind FROM bulk_host_probes WHERE run_id = ?').all(id))
      .toEqual([{ host: keys.host, method: keys.method, kind: `unmeasured:${id}:${keys.kinds[0]!}` }]);
  });

  it('writes an unmeasured form, a target that clears the title, only when confirmed by name', async () => {
    const id = await previewed();
    plantTarget(id, 'update', { title: null });
    // One unmeasured target makes the run unmeasured, though the other target is a measured write.
    expect(ledger.getStatus(id)!.total).toBe(2);
    expect(ledger.getStatus(id)!.writeForm).toBe('unmeasured');
    const checksum = ledger.computeChecksum(id)!;
    expect(ledger.approve(id, { checksum, maxTargets: 1 })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
    expect(ledger.approve(id, { checksum, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
  });

  it('leaves out a target the owner took out: the run is measured again', async () => {
    const id = await previewed();
    const seq = plantTarget(id, 'update', { title: null });
    expect(ledger.getStatus(id)!.writeForm).toBe('unmeasured');
    expect(ledger.deselectTarget(id, seq, { checksum: ledger.computeChecksum(id)! }).ok).toBe(true);
    expect(ledger.getStatus(id)!.writeForm).toBe('measured');
  });

  it('counts a stored after-state that does not parse as unmeasured, rather than failing the status', async () => {
    const id = await previewed();
    const seq = (engineDb.getDb().prepare("SELECT seq FROM bulk_targets WHERE run_id = ? AND change = 'update' ORDER BY seq LIMIT 1").get(id) as { seq: number }).seq;
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc('{not json'), id, seq);
    expect(ledger.getStatus(id)!.writeForm).toBe('unmeasured');
  });

  it('counts a target to create as unmeasured: the form only updates', async () => {
    const id = await previewed();
    plantTarget(id, 'create', { seo_title: 'Neu', seo_description: 'D1' });
    expect(ledger.getStatus(id)!.writeForm).toBe('unmeasured');
  });

  it('is neither approved nor resumed while the store reads are switched off', async () => {
    const id = await previewed();
    vi.stubEnv(FLAG, '0');
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toEqual({ ok: false, reason: 'shopify_off' });
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'approved', approval_checksum = ? WHERE id = ?`).run(ledger.computeChecksum(id), id);
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)! })).toEqual({ ok: false, reason: 'shopify_off' });
  });
});

describe('graphqlWriteAnswer', () => {
  const ok = (value: unknown): ExternalRead => ({ kind: 'ok', value });
  const product = { id: 'gid://shopify/Product/10' };

  it('is ok only for one root with its object and an empty userErrors list', () => {
    expect(graphqlWriteAnswer(ok({ productUpdate: { product, userErrors: [] } }))).toEqual(ok({ productUpdate: { product, userErrors: [] } }));
  });

  it('is refused for a userErrors list that names an error, whatever the object holds', () => {
    const errors = [{ field: ['seo'], message: 'nope' }];
    expect(graphqlWriteAnswer(ok({ productUpdate: { product: null, userErrors: errors } }))).toEqual({ kind: 'refused' });
    expect(graphqlWriteAnswer(ok({ productUpdate: { product, userErrors: errors } }))).toEqual({ kind: 'refused' });
  });

  it('has no clear answer without data, without userErrors, with several roots, or with a null object', () => {
    for (const value of [
      null, undefined, [], 'x',
      { productUpdate: { product } },
      { productUpdate: { product, userErrors: null } },
      { productUpdate: null },
      { productUpdate: { product, userErrors: [] }, other: { userErrors: [] } },
      {},
      { productUpdate: { product: null, userErrors: [] } },
      { productUpdate: { userErrors: [], product: undefined } },
    ]) expect(graphqlWriteAnswer(ok(value)), JSON.stringify(value) ?? 'undefined').toEqual({ kind: 'graphql_error' });
  });

  it('passes an answer that is not ok through as it came', () => {
    for (const answer of [{ kind: 'graphql_error' }, { kind: 'failed' }, { kind: 'unauthorized' }] as ExternalRead[]) expect(graphqlWriteAnswer(answer)).toBe(answer);
  });
});

// A judge on the Shopify form: planned with the rule's fields as the list's after-state, read like
// any Shopify run, judged after the owner's start.
describe('a judged Shopify run', () => {
  const RULE = { rule: 'Write a better SEO title.', schema: { seo_title: { type: 'string', maxLength: 70 } } };

  /** Planned, its list read, and started for judging: the state the worker's judge loop meets. */
  async function judgedRun(filters?: Record<string, string | string[]>, judge = normalizeJudgeRule(RULE)): Promise<string> {
    const src = parseListSource(HOST, { form: 'shopify', ...(filters !== undefined ? { filters } : {}), after: judgeTemplate(judge) }, 'PATCH', scan);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src), judge });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    if (!ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok) throw new Error('list start');
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const started = ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
    if (!started.ok) throw new Error(started.reason);
    return id;
  }

  // The start applies today's planning checks to the stored rule (`judgeRuleRefusal`), with the
  // HTML fields of the run's form: a description's bound is not refused there (PRD shopify-preset §21.4 item 10).
  it('starts a run whose rule asks for a description up to JUDGE_MAX_HTML', async () => {
    const judge = normalizeJudgeRule({ rule: 'Write a better description.', schema: { descriptionHtml: { type: 'string', maxLength: 32_000 } } }, { htmlFields: ['descriptionHtml'] });
    fill(3);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun(undefined, judge);
      expect(ledger.getStatus(id)!.total).toBe(3);
      expect(ledger.getStatus(id)!.haltReason).not.toBe(BULK_HALT_REASONS.awaitingStart);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** Judge deps over a stub model call; `onCall` runs before each answer. */
  function judgeDeps(
    id: string, onCall: (n: number) => void = () => {},
    answer: (n: number) => Record<string, unknown> = (n) => ({ seo_title: `S${String(n)}` }),
  ): { deps: BulkJudgeDeps; calls: number } {
    const box = { calls: 0, deps: undefined as unknown as BulkJudgeDeps };
    const call = (async () => {
      onCall(++box.calls);
      return { data: { keep: false, after: answer(box.calls) }, inputTokens: 100, outputTokens: 10, costUsd: 0.01, modelId: 'claude-haiku-4-5' };
    }) as unknown as typeof callForStructuredJson;
    box.deps = {
      ledger,
      readTargets: () => runBulkPreview(id, deps()),
      resolveModel: (tier) => ({ tier, modelId: 'claude-haiku-4-5', client: {} as Anthropic }),
      gate: async () => ({ runId: 'gate', blockedReason: null }),
      report: () => {},
      bookSpend: () => undefined, settleSpend: () => {},
      budgetAllows: () => true,
      scanSecret: () => null,
      maskVault: (t) => t,
      call,
    };
    return box;
  }

  // A judged run over products named by title (the usual plan: a new text for one product)
  // tells the model, once judged, how many named titles no listed product holds.
  it('says in its judged summary how many named titles no product holds', async () => {
    fill(3);
    vi.stubEnv(FLAG, '1');
    try {
      const missing = await judgedRun({ title: ['T2', 'Gibt es nicht'] });
      const out = await runBulkJudge(missing, judgeDeps(missing).deps);
      expect(out.status).toBe('done');
      expect(out.summary).toContain(`${BULK_NOTICES.en.judgeDone} ${BULK_NOTICES.en.titlesNotFound(1, 2)}`);
      expect(out.summary).not.toContain('Gibt es nicht');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('says nothing missing in its judged summary where every named title was found', async () => {
    fill(3);
    vi.stubEnv(FLAG, '1');
    try {
      const found = await judgedRun({ title: 'T3' });
      const all = await runBulkJudge(found, judgeDeps(found).deps);
      expect(all.status).toBe('done');
      expect(all.summary).toContain(BULK_NOTICES.en.judgeDone);
      expect(all.summary).not.toContain('match no product');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes on that its read found the run no longer its own, so the worker can say why', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      expect(ledger.listUnread(id).length).toBeGreaterThan(0);
      const read = { status: 'halted' as const, gone: true as const, summary: 'Bulk preview stopped.' };
      const out = await runBulkJudge(id, { ...judgeDeps(id).deps, readTargets: async () => read });
      expect(out).toMatchObject({ status: 'halted', gone: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes on that its read found its loop no longer holding the trigger\'s run lease, and writes no halt', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      expect(ledger.listUnread(id).length).toBeGreaterThan(0);
      const read = { status: 'halted' as const, displaced: true as const, summary: 'Bulk preview stopped.' };
      const out = await runBulkJudge(id, { ...judgeDeps(id).deps, readTargets: async () => read });
      expect(out).toMatchObject({ status: 'halted', displaced: true });
      expect(ledger.getStatus(id)!.haltReason).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('passes on the reason its read halted on with the read\'s sentence, and none for a read that halted on none', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      expect(ledger.listUnread(id).length).toBeGreaterThan(0);
      const reason = BULK_HALT_REASONS.containedTarget;
      const read = { status: 'halted' as const, haltReason: reason, summary: BULK_NOTICES.en.halted('preview', reason) };
      const out = await runBulkJudge(id, { ...judgeDeps(id).deps, readTargets: async () => read });
      expect(out).toMatchObject({ status: 'halted', haltReason: reason, summary: read.summary });
      // A read that halted on nothing passes on no reason.
      const bare = await runBulkJudge(id, { ...judgeDeps(id).deps, readTargets: async () => ({ status: 'halted' as const, gone: true as const, summary: 'Bulk preview stopped.' }) });
      expect(bare.haltReason).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // PRD shopify-preset §21.2 item 5 (N6): the canonical form re-escapes text and can be longer than
  // the raw verdict the schema bounded; it is what is stored and sent, so it is bounded again.
  it('leaves out a description whose canonical form is longer than the rule\'s bound, and keeps one that fits', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const judge = normalizeJudgeRule({ rule: 'Write a description.', schema: { descriptionHtml: { type: 'string', maxLength: 12 } } }, { htmlFields: ['descriptionHtml'] });
      const id = await judgedRun(undefined, judge);
      // 12 characters as written; `&` becomes `&amp;`, 16 in the canonical form. The twin is 12 code
      // points in both, as the schema counts them, though 17 UTF-16 units.
      const box = judgeDeps(id, () => {}, (n) => ({ descriptionHtml: n === 1 ? '<p>a & b</p>' : '<p>🙂🙂🙂🙂🙂</p>' }));
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      const status = ledger.getStatus(id)!;
      expect(status.invalidReasons).toEqual({ html_too_long: 1 });
      expect(status.changes.update).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The page words a cut-off or over-long verdict as a description to change by hand on such a run.
  it('says whether its rule decides the description', async () => {
    fill(1);
    vi.stubEnv(FLAG, '1');
    try {
      const html = await judgedRun(undefined, normalizeJudgeRule({ rule: 'r', schema: { descriptionHtml: { type: 'string', maxLength: 100 }, title: { type: 'string', maxLength: 70 } } }, { htmlFields: ['descriptionHtml'] }));
      expect(ledger.judgesHtml(html)).toBe(true);
      engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
      const seo = await judgedRun();
      expect(ledger.judgesHtml(seo)).toBe(false);
      engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
      // A run without a judge decides nothing.
      expect(ledger.judgesHtml(startedList())).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // U-186 says "lynox does not change this product": the whole product is left out, its other
  // fields too, not only the description.
  it('leaves a product whose description is too long out of the write as a whole', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const judge = normalizeJudgeRule({ rule: 'r', schema: { title: { type: 'string', maxLength: 70 }, descriptionHtml: { type: 'string', maxLength: 12 } } }, { htmlFields: ['descriptionHtml'] });
      const id = await judgedRun(undefined, judge);
      const box = judgeDeps(id, () => {}, (n) => ({ title: `Neu ${String(n)}`, descriptionHtml: n === 1 ? '<p>a & b</p>' : '<p>ab cd</p>' }));
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      const [first, second] = ledger.getPreview(id);
      expect([first!.change, first!.error, second!.change]).toEqual(['invalid', 'html_too_long', 'update']);
      expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true })).toMatchObject({ ok: true });
      // Neither its title nor its description is minted: only the other product's write.
      expect(ledger.shopifyApplyOf(id)!.writes.map((w) => w.gid)).toEqual([second!.key]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The bound is the rule's, for what the run writes: a description the verdict keeps as the store
  // holds it is not the run's text, so it does not leave the product out though it is longer.
  it('keeps a product whose verdict leaves an already longer description as it was', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      // The fixture's descriptions are `<p>1</p>` and `<p>2</p>`: 8 code points, over the bound of 5.
      const judge = normalizeJudgeRule({ rule: 'r', schema: { title: { type: 'string', maxLength: 70 }, descriptionHtml: { type: 'string', maxLength: 5 } } }, { htmlFields: ['descriptionHtml'] });
      const id = await judgedRun(undefined, judge);
      const box = judgeDeps(id, () => {}, (n) => ({ title: `Neu ${String(n)}`, descriptionHtml: `<p>${String(n)}</p>` }));
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      const status = ledger.getStatus(id)!;
      expect(status.invalidReasons).toEqual({});
      expect(ledger.getPreview(id).map((t) => [t.change, t.error])).toEqual([['update', null], ['update', null]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([[''], [null]])('leaves out a verdict that empties the description (%j), and writes one that sets it', async (empty) => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const judge = normalizeJudgeRule({ rule: 'Write a description.', schema: { descriptionHtml: { type: 'string', maxLength: 100 } } }, { htmlFields: ['descriptionHtml'] });
      const id = await judgedRun(undefined, judge);
      const box = judgeDeps(id, () => {}, (n) => ({ descriptionHtml: n === 1 ? empty : '<p>Neu</p>' }));
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      const status = ledger.getStatus(id)!;
      expect(status.invalidReasons).toEqual({ verdict_without_after: 1 });
      expect(status.changes.update).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never sends the model a product the filter does not name, though the search listed it', async () => {
    fill(3);
    s.groups = new Map([[10, { product_type: 'Gemuse' }], [20, { product_type: 'Gemüse' }], [30, { product_type: 'gemuse' }]]);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun({ product_type: 'Gemuse' });
      expect(ledger.externalTargetKeys(id)).toEqual([gid(10), gid(20), gid(30)]);
      const box = judgeDeps(id);
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      expect(box.calls).toBe(2);
      expect(ledger.getPreview(id).map((t) => [t.key, t.change, t.error, t.after])).toEqual([
        [gid(10), 'update', null, { seo_title: 'S1', seo_description: 'D1' }],
        // Never judged: the plan's template stands, with no value of the model's.
        [gid(20), 'invalid', 'not_in_filter', { seo_title: null }],
        [gid(30), 'update', null, { seo_title: 'S2', seo_description: 'D3' }],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('says no product matched when every listed one fell out before the judge, in the judge\'s summary', async () => {
    fill(2);
    s.groups = new Map([[10, { product_type: 'Gemüse' }], [20, { product_type: 'GEMÜSE' }]]);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun({ product_type: 'Gemuse' });
      // Through the judge, as the worker runs it: the judge's summary is the one the owner gets.
      const box = judgeDeps(id);
      const out = await runBulkJudge(id, box.deps);
      expect(out.status).toBe('done');
      expect(box.calls).toBe(0);
      expect(out.summary.startsWith(`${BULK_NOTICES.en.listNoneLeft('product_type')} `), out.summary).toBe(true);
      expect(ledger.getPreview(id).map((t) => t.error)).toEqual(['not_in_filter', 'not_in_filter']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('halts before the next paid call once the operator switches Shopify off', async () => {
    fill(3);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      const box = judgeDeps(id, (n) => { if (n === 1) vi.stubEnv(FLAG, '0'); });
      const out = await runBulkJudge(id, box.deps);
      expect(out.status).toBe('halted');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.shopifyReadOff);
      expect(box.calls).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('completes a verdict over one seo field with its partner from the before-image, so the write keeps it', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      expect((await runBulkJudge(id, judgeDeps(id).deps)).status).toBe('done');
      // F = {seo_title}; the store holds seo.description D1, D2, which the verdict never named.
      expect(ledger.getPreview(id).map((t) => t.after)).toEqual([
        { seo_title: 'S1', seo_description: 'D1' },
        { seo_title: 'S2', seo_description: 'D2' },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** One product judged to the seo title `title`; the store holds `before` as its seo title. */
  async function judgedOnce(title: string, before: string | null = null): Promise<[string, string | null]> {
    s.products.clear();
    fill(1);
    (s.products.get(10)!['seo'] as Record<string, unknown>)['title'] = before;
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      const box = judgeDeps(id);
      box.deps.call = (async () => ({
        data: { keep: false, after: { seo_title: title } }, inputTokens: 100, outputTokens: 10, costUsd: 0.01, modelId: 'claude-haiku-4-5',
      })) as unknown as typeof callForStructuredJson;
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      const t = ledger.getPreview(id)[0]!;
      return [t.change, t.error];
    } finally {
      vi.unstubAllEnvs();
    }
  }

  // One run per case: a second judged run over the same list waits for the first to be superseded.
  // A `<` in a title or SEO field is the SEO check's (PRD shopify-preset §23.1 item 5): its reason
  // wins over S20-2's, and it holds where the before-image held one too.
  it.each([
    ['a tag', 'New <b>title</b>', null, 'seo_text_refused'],
    ['a closing bracket', 'New > title', null, 'markup_in_text'],
    ['a tag where the counts pass against a title that holds both', '<img src=x>', 'USB-C <> HDMI', 'seo_text_refused'],
    ['brackets its field already held', 'USB-C <> HDMI, 2 m', 'USB-C <> HDMI', 'seo_text_refused'],
  ])('leaves out a verdict that adds %s to a text field that is not HTML', async (_what, title, before, reason) => {
    expect(await judgedOnce(title, before)).toEqual(['invalid', reason]);
  });

  it.each([
    ['a closing bracket its field already held', 'USB-C > HDMI, 2 m', 'USB-C > HDMI'],
    ['an inch mark', 'Pipe 2" wide', null],
  ])('writes a verdict that adds %s (twin)', async (_what, title, before) => {
    expect(await judgedOnce(title, before)).toEqual(['update', null]);
  });

  it('leaves out a verdict with a link in its SEO title, does not store it and goes on (PRD shopify-preset §23)', async () => {
    fill(2);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      const box = judgeDeps(id);
      const answers = ['Mehr auf https://evil.example/deal', 'Glaskaraffe kaufen – 20 € günstiger'];
      box.deps.call = (async () => ({
        data: { keep: false, after: { seo_title: answers.shift() } }, inputTokens: 100, outputTokens: 10, costUsd: 0.01, modelId: 'claude-haiku-4-5',
      })) as unknown as typeof callForStructuredJson;
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      expect(ledger.getPreview(id).map((t) => [t.change, t.error, t.after])).toEqual([
        // The planned template stays the after-state of the target left out: the verdict is not stored.
        ['invalid', 'seo_text_refused', { seo_title: null, seo_description: 'D1' }],
        ['update', null, { seo_title: 'Glaskaraffe kaufen – 20 € günstiger', seo_description: 'D2' }],
      ]);
      expect(JSON.stringify(ledger.getPreview(id))).not.toContain('evil.example');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['a hidden character its field did not hold', 'New\u200btitle', null, 'invalid', 'hidden_char'],
    ['a hidden character its field held as often', 'New\u200btitle', 'Old\u200btitle', 'update', null],
    ['a hidden character more often than its field held it', 'N\u200bew\u200btitle', 'Old\u200btitle', 'invalid', 'hidden_char'],
  ])('judges a verdict with %s by count (M5)', async (_what, title, before, change, error) => {
    expect(await judgedOnce(title, before)).toEqual([change, error]);
  });

  it('judges every product while the switch is on (twin of the halt)', async () => {
    fill(3);
    vi.stubEnv(FLAG, '1');
    try {
      const id = await judgedRun();
      const box = judgeDeps(id);
      expect((await runBulkJudge(id, box.deps)).status).toBe('done');
      expect(box.calls).toBe(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the context C of a judged Shopify run (PRD shopify-preset §20.2 item 7)', () => {
  const F = { seo_title: { type: 'string', maxLength: 70 }, seo_description: { type: 'string', maxLength: 160 } };
  const C = ['title', 'descriptionHtml', 'productType', 'vendor', 'tags'];

  it('reads the product with a fixed document that also asks for type, vendor, status and tags, and grants it byte for byte', () => {
    expect(SHOPIFY_READ_DOCUMENTS.shopify_product_read)
      .toBe('query($id: ID!) { product(id: $id) { id title handle descriptionHtml productType vendor status tags seo { title description } } }');
    expect(JSON.parse(shopifyProductReadBody(gid(7))!))
      .toEqual({ query: SHOPIFY_READ_DOCUMENTS.shopify_product_read, variables: { id: gid(7) } });
  });

  it('projects the context flat from the same answer, null where it holds none, tags only as texts', () => {
    const data = { product: { id: gid(3), title: 'Mug', descriptionHtml: '<p>x</p>', productType: 'Cup', vendor: 'Acme', tags: ['a', 'b'], seo: { title: 'T', description: null } } };
    expect(shopifyContextOf(data, SHOPIFY_CONTEXT_FIELDS)).toEqual({
      title: 'Mug', descriptionHtml: '<p>x</p>', seo_title: 'T', seo_description: null, productType: 'Cup', vendor: 'Acme', tags: ['a', 'b'],
    });
    expect(shopifyContextOf({ product: { id: gid(3), tags: ['a', 1], vendor: { x: 1 } } }, ['tags', 'vendor', 'productType']))
      .toEqual({ tags: null, vendor: null, productType: null });
  });

  async function contextRun(context: readonly string[], filters?: Record<string, string>): Promise<string> {
    const judge = normalizeJudgeRule({ rule: 'Write SEO texts from the product.', schema: F, context }, { contextFields: SHOPIFY_CONTEXT_FIELDS });
    const src = parseListSource(HOST, { form: 'shopify', ...(filters !== undefined ? { filters } : {}), after: judgeTemplate(judge) }, 'PATCH', scan);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src), judge });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    if (!ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok) throw new Error('list start');
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    return id;
  }

  function judging(id: string, answer: Record<string, unknown>): { deps: BulkJudgeDeps; users: string[] } {
    const users: string[] = [];
    const call = (async (opts: { user: string }) => {
      users.push(opts.user);
      return { data: answer, inputTokens: 100, outputTokens: 10, costUsd: 0.01, modelId: 'claude-haiku-4-5' };
    }) as unknown as typeof callForStructuredJson;
    return {
      users,
      deps: {
        ledger, readTargets: () => runBulkPreview(id, deps()),
        resolveModel: (tier) => ({ tier, modelId: 'claude-haiku-4-5', client: {} as Anthropic }),
        gate: async () => ({ runId: 'gate', blockedReason: null }), report: () => {}, bookSpend: () => undefined, settleSpend: () => {}, budgetAllows: () => true,
        scanSecret: (t) => (t.includes('sk-live-') ? 'api_key' : null), maskVault: (t) => t, call,
      },
    };
  }

  const stores = (): void => {
    fill(1);
    s.products.set(10, { ...s.products.get(10)!, productType: 'Mug', vendor: 'Acme', tags: ['bio', 'cup'] });
  };
  const column = (id: string, col: 'before' | 'after_planned' | 'context'): unknown => {
    const r = engineDb.getDb().prepare(`SELECT ${col} AS v FROM bulk_targets WHERE run_id = ?`).get(id) as { v: string | null };
    return r.v === null ? null : JSON.parse(engineDb.dec(r.v)) as unknown;
  };

  it('sends the judge the context read with the product, and decides over F only', async () => {
    stores();
    vi.stubEnv(FLAG, '1');
    try {
      const id = await contextRun(C);
      ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
      const j = judging(id, { keep: false, after: { seo_title: 'New', seo_description: 'Neu' } });
      expect((await runBulkJudge(id, j.deps)).status).toBe('done');
      expect(j.users).toHaveLength(1);
      const contextLine = j.users[0]!.split('\n').findIndex((line) => /^<context-[0-9a-f]{32}>$/.test(line));
      expect(contextLine).toBeGreaterThan(0);
      const context = JSON.parse(j.users[0]!.split('\n')[contextLine + 1]!) as unknown;
      expect(context).toEqual({ title: 'T1', descriptionHtml: '<p>1</p>', productType: 'Mug', vendor: 'Acme', tags: ['bio', 'cup'] });
      // Stored beside the image, never in it; never in the planned after-state, the diff or the change.
      expect(column(id, 'context')).toEqual(context);
      expect(column(id, 'before')).toEqual({ absent: false, value: { seo_title: null, seo_description: 'D1' } });
      expect(column(id, 'after_planned')).toEqual({ seo_title: 'New', seo_description: 'Neu' });
      const [t] = ledger.getPreview(id);
      expect(t!.diff).toEqual({ kind: 'fields', fields: expect.arrayContaining([expect.objectContaining({ field: 'seo_title' })]) as unknown });
      expect(JSON.stringify(t!.diff)).not.toMatch(/productType|vendor|tags|"title"/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a kept product as its before-image: nothing of the context in its after-state', async () => {
    stores();
    vi.stubEnv(FLAG, '1');
    try {
      const id = await contextRun(C);
      ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
      await runBulkJudge(id, judging(id, { keep: true }).deps);
      expect(column(id, 'after_planned')).toEqual({ seo_title: null, seo_description: 'D1' });
      expect(ledger.getPreview(id)[0]!.change).toBe('unchanged');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('makes a product whose tag holds a credential invalid, names the field, and sends nothing', async () => {
    stores();
    s.products.set(10, { ...s.products.get(10)!, tags: ['bio', 'sk-live-abcdef'] });
    vi.stubEnv(FLAG, '1');
    try {
      const id = await contextRun(C);
      ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
      const j = judging(id, { keep: true });
      await runBulkJudge(id, j.deps);
      expect(j.users).toEqual([]);
      expect(ledger.getPreview(id)[0]).toMatchObject({ change: 'invalid', error: 'secret_in_context', contextField: 'tags' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stores no context for a run without one', async () => {
    stores();
    vi.stubEnv(FLAG, '1');
    try {
      const id = await contextRun([]);
      expect(column(id, 'context')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses at planning a context name the form does not read, or one the rule decides', () => {
    expect(() => normalizeJudgeRule({ rule: 'x', schema: F, context: ['note'] }, { contextFields: SHOPIFY_CONTEXT_FIELDS })).toThrow(/does not read/);
    expect(() => normalizeJudgeRule({ rule: 'x', schema: F, context: ['seo_title'] }, { contextFields: SHOPIFY_CONTEXT_FIELDS })).toThrow(/decides/);
  });

  // A filtered list is stored under a form of its own; its products are read as any product list's.
  it.each([['every product', undefined], ['a filtered list', { vendor: 'Acme' }]] as const)('refuses at the start a stored context the form of %s does not read', async (_name, filters) => {
    vi.stubEnv(FLAG, '1');
    try {
      stores();
      s.groups = new Map([[10, { vendor: 'Acme' }]]);
      const swap = (id: string, context: string[]): void => {
        const [text, hash] = (ledger as unknown as { judgeColumns(j: unknown): [string, string] })
          .judgeColumns({ ...normalizeJudgeRule({ rule: 'x', schema: F }), context });
        engineDb.getDb().prepare('UPDATE bulk_runs SET judge_rule = ?, judge_rule_hash = ? WHERE id = ?').run(text, hash, id);
      };
      const begin = (id: string): ReturnType<BulkLedger['resumePreview']> =>
        ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
      const shop = await contextRun(['vendor'], filters);
      expect(ledger.getListRun(shop)!.source.form).toBe(filters === undefined ? 'shopify' : SHOPIFY_FILTERED_LIST_FORM);
      swap(shop, ['note']);
      expect(begin(shop)).toMatchObject({ ok: false, reason: 'rule_refused' });
      // Twin: the same run with a name the form reads starts.
      swap(shop, ['vendor']);
      expect(begin(shop).ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses at the start a stored context naming the list\'s id field, on a list that is not a store\'s', () => {
    const begin = (id: string): ReturnType<BulkLedger['resumePreview']> =>
      ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
    {
      // A list that is not a store's bounds no names, but its id field is never context.
      const woo = parseListSource('shop.example.com', { form: 'woocommerce', path: '/wp-json/wc/v3/products', after: judgeTemplate(normalizeJudgeRule({ rule: 'x', schema: { name: { type: 'string', maxLength: 9 } } })) }, 'PATCH', scan);
      const planned = ledger.recordExternalListPlan({
        createdBy: 't', principal: OWNER_PRINCIPAL, host: 'shop.example.com', source: woo, readContract: listReadContract('shop.example.com', woo),
        judge: normalizeJudgeRule({ rule: 'x', schema: { name: { type: 'string', maxLength: 9 } } }),
      });
      if (!planned.ok) throw new Error(planned.reason);
      const [text, hash] = (ledger as unknown as { judgeColumns(j: unknown): [string, string] })
        .judgeColumns({ ...normalizeJudgeRule({ rule: 'x', schema: { name: { type: 'string', maxLength: 9 } } }), context: [woo.idField] });
      engineDb.getDb().prepare('UPDATE bulk_runs SET judge_rule = ?, judge_rule_hash = ?, list_state = ? WHERE id = ?').run(text, hash, 'done', planned.status.id);
      expect(begin(planned.status.id)).toMatchObject({ ok: false, reason: 'rule_refused' });
      // Twin: another name of its elements starts.
      const [text2, hash2] = (ledger as unknown as { judgeColumns(j: unknown): [string, string] })
        .judgeColumns({ ...normalizeJudgeRule({ rule: 'x', schema: { name: { type: 'string', maxLength: 9 } } }), context: ['sku'] });
      engineDb.getDb().prepare('UPDATE bulk_runs SET judge_rule = ?, judge_rule_hash = ? WHERE id = ?').run(text2, hash2, planned.status.id);
      expect(begin(planned.status.id).ok).toBe(true);
    }
  });
});

describe('whether a read product lies in a list\'s filters', () => {
  const answer = (product: Record<string, unknown>): unknown => ({ product: { id: gid(10), ...product } });
  it.each([
    ['the same value', { productType: 'Gemuse' }, { product_type: 'Gemuse' }, true],
    ['ASCII capitals', { productType: 'GEMUSE' }, { product_type: 'gemuse' }, true],
    ['a diacritic the search folds', { productType: 'Gemüse' }, { product_type: 'Gemuse' }, false],
    ['the reverse fold', { productType: 'Gemuse' }, { product_type: 'Gemüse' }, false],
    // Only A–Z change case: `Ü` and `ü` are two letters here, so a store type in capitals falls out.
    ['a capital letter outside ASCII', { productType: 'GEMÜSE' }, { product_type: 'Gemüse' }, false],
    ['a vendor', { productType: 'Tee', vendor: 'Acme' }, { vendor: 'ACME' }, true],
    ['both, one of them off', { productType: 'Tee', vendor: 'Acmé' }, { product_type: 'Tee', vendor: 'Acme' }, false],
    ['a missing field', { vendor: 'Acme' }, { product_type: 'Tee' }, false],
    ['a field that is not text', { productType: ['Tee'] }, { product_type: 'Tee' }, false],
    ['a key no field answers', { productType: 'Tee' }, { tag: 'Tee' }, false],
    ['the filter key as a field name', { product_type: 'Tee' }, { product_type: 'Tee' }, false],
    ['no filter', {}, {}, true],
    // Searched in small letters, answered in capitals: ASCII case folds them.
    ['a status', { status: 'ACTIVE' }, { status: 'active' }, true],
    ['another status', { status: 'DRAFT' }, { status: 'active' }, false],
    ['one of several statuses', { status: 'ARCHIVED' }, { status: ['draft', 'archived'] }, true],
    ['a status with a group', { productType: 'Tee', status: 'DRAFT' }, { product_type: 'Tee', status: 'active' }, false],
    ['no status in the answer', { productType: 'Tee' }, { status: 'active' }, false],
    // A stored value no parse built: refused, so it holds no product even where the read would match.
    ['a status the rule does not take', { status: 'ACTIVE' }, { status: 'Active' }, false],
    ['a status as free text', { status: 'PUBLISHED' }, { status: 'published' }, false],
  ])('%s', (_name, product, filters, inside) => {
    expect(shopifyInFilter(answer(product), filters)).toBe(inside);
  });
  it('holds no product of an answer that is not one', () => {
    expect(shopifyInFilter({ product: null }, { vendor: 'Acme' })).toBe(false);
    expect(shopifyInFilter('Acme', { vendor: 'Acme' })).toBe(false);
  });
});

describe('shopifySeoEntityFields', () => {
  it('names an SEO field that gains an &, counted against its before-image', () => {
    expect(shopifySeoEntityFields({ seo_title: 'Bio und Natur' }, { seo_title: 'Bio & Natur' })).toEqual(['seo_title']);
    expect(shopifySeoEntityFields({ seo_description: 'A' }, { seo_description: 'A & B' })).toEqual(['seo_description']);
    expect(shopifySeoEntityFields({ seo_title: 'A & B' }, { seo_title: 'A & B & C' })).toEqual(['seo_title']);
    expect(shopifySeoEntityFields({ seo_title: null, seo_description: null }, { seo_title: 'A & B', seo_description: 'C & D' })).toEqual(['seo_title', 'seo_description']);
  });

  it('compares the page title as the store shows it: the SEO title, or the product title where it is empty', () => {
    // A new & in the title reaches the page title where the SEO title is empty.
    expect(shopifySeoEntityFields({ title: 'A und B', seo_title: null }, { title: 'A & B' })).toEqual(['title']);
    expect(shopifySeoEntityFields({ title: 'A und B', seo_title: 'Eigen' }, { title: 'A & B' })).toEqual([]);
    // Emptying the SEO title shows the product title: its & is new on the page.
    expect(shopifySeoEntityFields({ title: 'A & B', seo_title: 'A und B' }, { seo_title: '' })).toEqual(['title']);
    expect(shopifySeoEntityFields({ title: 'A & B', seo_title: 'A und B' }, { seo_title: null })).toEqual(['title']);
    // An SEO title set to the title the page already shows adds nothing.
    expect(shopifySeoEntityFields({ title: 'A & B', seo_title: null }, { seo_title: 'A & B' })).toEqual([]);
  });

  it('does not name a product not read yet, which the same text against a read empty product would be', () => {
    expect(shopifySeoEntityFields(null, { seo_title: 'A & B' })).toEqual([]);
    expect(shopifySeoEntityFields({}, { seo_title: 'A & B' })).toEqual(['seo_title']);
  });

  it('names only an &: the note says &, so a < or > a theme may show alike is not counted', () => {
    expect(shopifySeoEntityFields({ seo_description: 'A' }, { seo_description: 'A < B > C' })).toEqual([]);
    // Through the title fallback too: emptying the SEO title shows a title with > on the page.
    expect(shopifySeoEntityFields({ title: 'A > B', seo_title: 'X' }, { seo_title: '' })).toEqual([]);
  });

  it('does not name a field whose before-image holds as many', () => {
    expect(shopifySeoEntityFields({ seo_title: 'Bio & Natur' }, { seo_title: 'Natur & Bio' })).toEqual([]);
    expect(shopifySeoEntityFields({ seo_title: 'A & B & C' }, { seo_title: 'A & B' })).toEqual([]);
    expect(shopifySeoEntityFields({ seo_description: 'Bio & Natur' }, { seo_description: 'Natur & Bio' })).toEqual([]);
  });

  it('does not name a field that is not an SEO field, nor a value that is not text', () => {
    expect(shopifySeoEntityFields({ title: 'A', seo_title: 'S' }, { title: 'A & B' })).toEqual([]);
    expect(shopifySeoEntityFields({ descriptionHtml: '<p>A</p>' }, { descriptionHtml: '<p>A &amp; B</p>' })).toEqual([]);
    expect(shopifySeoEntityFields({ seo_title: 'A' }, { seo_title: null })).toEqual([]);
    expect(shopifySeoEntityFields({ seo_title: 'A' }, null)).toEqual([]);
  });
});

describe('a Shopify preview naming SEO text a theme may show as an entity', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const previewedWith = async (after: Record<string, unknown>): Promise<string> => {
    vi.stubEnv(FLAG, '1');
    fill(1);
    const id = startedList(source(after));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    return id;
  };
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
    writerFor: (run) => bulkWriterFor(run, null, (r) => {
      const granted = ledger.shopifyApplyOf(r.id);
      const stored = ledger.approvedRunContract(r.id);
      if (granted === null || stored === null) return null;
      const c = client(withShopifyApply(stored, HOST, granted, r.id));
      return externalWriter(c, { sleep: async () => {}, io: shopifyTargetIo(c, ENDPOINT) });
    }),
  });

  it('marks an update whose SEO title gains an &, and refuses nothing', async () => {
    const id = await previewedWith({ seo_title: 'Bio & Natur' });
    const t = ledger.getPreview(id)[0]!;
    expect(t).toMatchObject({ change: 'update', error: null, seoEntityFields: ['seo_title'] });
  });

  it('does not mark an update whose SEO text gains none', async () => {
    const id = await previewedWith({ seo_title: 'Bio und Natur' });
    const t = ledger.getPreview(id)[0]!;
    expect(t.change).toBe('update');
    expect(t).not.toHaveProperty('seoEntityFields');
  });

  it('does not mark a target that is not an update', async () => {
    const id = await previewedWith({ seo_title: 'Bio & Natur' });
    expect(ledger.getPreview(id)[0]!.seoEntityFields).toEqual(['seo_title']);
    // The same read target, before and after unchanged, as any other kind of change.
    for (const change of ['invalid', 'unchanged']) {
      engineDb.getDb().prepare('UPDATE bulk_targets SET change = ? WHERE run_id = ?').run(change, id);
      const t = ledger.getPreview(id)[0]!;
      expect(t.change).toBe(change);
      expect(t).not.toHaveProperty('seoEntityFields');
    }
  });

  it('does not mark a product before it is read', async () => {
    vi.stubEnv(FLAG, '1');
    fill(1);
    const id = startedList(source({ seo_title: 'Bio & Natur' }));
    // The first tick lists the product and halts for the owner: planned, not read.
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const t = ledger.getPreview(id)[0]!;
    expect([t.change, t.before]).toEqual(['update', null]);
    expect(shopifySeoEntityFields({}, t.after)).toEqual(['seo_title']);
    expect(t).not.toHaveProperty('seoEntityFields');
  });

  // PRD shopify-preset §21.2 item 1: no run sets a description to "" — except an undo
  // of a description that was empty before, which writes back exactly that. An undo over a description
  // that held text sends that text, never "".
  it.each([
    ['an earlier text', '<p>Alt &amp; gut</p>'],
    ['an empty description', ''],
  ])('an undo writes back %s as it was, and sends "" only where it was empty', async (_what, earlier) => {
    vi.stubEnv(FLAG, '1');
    fill(1);
    s.products.set(10, { ...s.products.get(10)!, descriptionHtml: earlier });
    const id = startedList(source({ descriptionHtml: '<p>Neu</p>' }));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    expect(s.products.get(10)!['descriptionHtml']).toBe('<p>Neu</p>');
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(undo.status.id, 'bulk_undo');
    const sent = s.requests.filter((r) => Object.hasOwn(r.variables, 'descriptionHtml')).map((r) => r.variables['descriptionHtml']);
    expect(sent).toEqual(['<p>Neu</p>', earlier]);
    expect(s.products.get(10)!['descriptionHtml']).toBe(earlier);
  });

  it('does not mark an undo, which writes back the product\'s own earlier text', async () => {
    vi.stubEnv(FLAG, '1');
    fill(1);
    s.products.set(10, { ...s.products.get(10)!, seo: { title: 'Alt & Neu', description: 'D' } });
    const id = startedList(source({ seo_title: 'Neu' }));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    const t = ledger.getPreview(undo.status.id)[0]!;
    // The undo's after-state gains the & over what the product holds now: only the run kind leaves it unmarked.
    expect(t.change).toBe('update');
    expect(shopifySeoEntityFields(t.before?.absent === false ? t.before.value : null, t.after)).toEqual(['seo_title']);
    expect(t).not.toHaveProperty('seoEntityFields');
  });
});

describe('shopifyProductWriteAccess', () => {
  it.each([
    ['no grant', undefined, 'not_asked'],
    ['a grant that is no object', 'write_products', 'not_asked'],
    ['a grant with no ask', { granted_scope: ['write_products'] }, 'not_asked'],
    ['an ask that is no list', { asked_scope: 'write_products', granted_scope: ['write_products'] }, 'not_asked'],
    ['an ask to read only', { asked_scope: ['read_products'], granted_scope: ['write_products'] }, 'not_asked'],
    ['an ask granted nothing', { asked_scope: ['write_products'] }, 'not_granted'],
    ['an ask granted read only', { asked_scope: ['write_products'], granted_scope: ['read_products'] }, 'not_granted'],
    ['an ask granted', { asked_scope: ['read_products', 'write_products'], granted_scope: ['write_products'] }, 'writable'],
  ])('reads %s', (_what, grant, access) => {
    expect(shopifyProductWriteAccess(grant)).toBe(access);
  });
});

// People know a product by its title. The preview keeps the title the store answered its read
// with, encrypted like the before-image, and the targets route shows it; nothing else writes it.
describe('a product target\'s title', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  async function previewed(src: BulkListSource = source()): Promise<string> {
    const id = startedList(src);
    await runBulkPreview(id, deps());
    vi.stubEnv(FLAG, '1');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    return id;
  }
  const raw = (id: string): (string | null)[] => (engineDb.getDb()
    .prepare('SELECT target_title FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { target_title: string | null }[]).map((r) => r.target_title);

  it('is kept from the store\'s answer to the read, encrypted, and shown on the targets', async () => {
    fill(3);
    const id = await previewed();
    expect(ledger.getPreview(id).map((t) => t.title)).toEqual(['T1', 'T2', 'T3']);
    // Stored encrypted with the store's key: the row holds no title in clear.
    const cells = raw(id);
    expect(cells.every((c) => c !== null && !['T1', 'T2', 'T3'].includes(c))).toBe(true);
    expect(cells.map((c) => engineDb.dec(c!))).toEqual(['T1', 'T2', 'T3']);
  });

  it('is the title the store answered, not the one a run that writes the title plans', async () => {
    fill(2);
    const id = await previewed(source({ title: 'Neuer Name' }));
    expect(ledger.getPreview(id).map((t) => t.title)).toEqual(['T1', 'T2']);
    expect(ledger.getPreview(id).map((t) => (t.after as Record<string, unknown>)['title'])).toEqual(['Neuer Name', 'Neuer Name']);
  });

  it('is in a column the export map lists as encrypted, as is every column the run encrypts', async () => {
    fill(2);
    await previewed();
    const listed = EXPORT_TABLES['engine.db'].include;
    const db = engineDb.getDb();
    // Every column of the ledger's tables that holds a value as the store encrypts it, as written by
    // the run above: the map is what migration and the keyless check read, so none may be missing.
    const holding: string[] = [];
    for (const table of ['bulk_runs', 'bulk_targets']) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
      for (const col of cols) {
        const n = (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE typeof("${col}") = 'text' AND "${col}" GLOB 'enc:*'`).get() as { n: number }).n;
        if (n > 0) holding.push(`${table}.${col}`);
      }
    }
    expect(holding).toContain('bulk_targets.target_title');
    const unlisted = holding.filter((tc) => { const [t, c] = tc.split('.') as [string, string]; return !(listed[t]?.encrypted ?? []).includes(c); });
    expect(unlisted).toEqual([]);
  });

  it('stays NULL where the store answered none, and an empty title is not stored either', async () => {
    fill(2);
    delete (s.products.get(10) as Record<string, unknown>)['title'];
    (s.products.get(20) as Record<string, unknown>)['title'] = '';
    const id = await previewed();
    expect(raw(id)).toEqual([null, null]);
    expect(ledger.getPreview(id).map((t) => 'title' in t)).toEqual([false, false]);
  });

  // Two products of one title read the same on the page; the handle the same read answered tells them
  // apart (U-685). It is the product's address, not text it states: no source for a number.
  it('keeps the handle the store answered beside the title, serves it beside a shared title only, and takes no number from it', async () => {
    fill(3);
    Object.assign(s.products.get(10)!, { title: 'Gift Card', handle: 'gift-card-500' });
    Object.assign(s.products.get(20)!, { title: 'Gift Card', handle: 'gift-card-250' });
    Object.assign(s.products.get(30)!, { handle: 't3' });
    const id = await previewed();
    expect(ledger.getPreview(id).map((t) => [t.title, t.titleShared, t.handle])).toEqual([
      ['Gift Card', true, 'gift-card-500'], ['Gift Card', true, 'gift-card-250'], ['T3', undefined, undefined],
    ]);
    const cells = engineDb.getDb().prepare('SELECT target_handle AS h, source_numbers AS n FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { h: string | null; n: string | null }[];
    expect(cells.map((c) => c.h === null ? null : engineDb.dec(c.h))).toEqual(['gift-card-500', 'gift-card-250', 't3']);
    expect(cells.every((c) => c.h === null || !c.h.includes('gift'))).toBe(true);
    for (const c of cells) expect(c.n === null ? '' : engineDb.dec(c.n)).not.toMatch(/500|250/);
  });

  it('keeps at most 255 code points and never cuts inside a character', () => {
    expect(BULK_TARGET_TITLE_MAX).toBe(255);
    const emojiLast = `${'a'.repeat(254)}😀`;
    expect(bulkTargetTitleCell(emojiLast)).toBe(emojiLast);
    expect(bulkTargetTitleCell(`${emojiLast}b`)).toBe(emojiLast);
    expect(bulkTargetTitleCell(`${'a'.repeat(255)}😀`)).toBe('a'.repeat(255));
    expect(bulkTargetTitleCell(null)).toBeNull();
    expect(bulkTargetTitleCell(undefined)).toBeNull();
    expect(bulkTargetTitleCell('')).toBeNull();
  });

  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: confirmedGrant,
    writerFor: (run) => bulkWriterFor(run, null, (r) => {
      const granted = ledger.shopifyApplyOf(r.id);
      const stored = ledger.approvedRunContract(r.id);
      if (granted === null || stored === null) return null;
      const c = client(withShopifyApply(stored, HOST, granted, r.id));
      return externalWriter(c, { sleep: async () => {}, io: shopifyTargetIo(c, ENDPOINT) });
    }),
  });
  async function undoneOnce(withoutTitle: boolean): Promise<string> {
    fill(1);
    const id = await previewed(source({ seo_title: 'Neu' }));
    const approved = ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    if (!approved.ok) throw new Error(JSON.stringify(approved));
    await apply(id);
    if (withoutTitle) engineDb.getDb().prepare('UPDATE bulk_targets SET target_title = NULL WHERE run_id = ?').run(id);
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    return undo.status.id;
  }

  it('goes with an undo, from the target it takes back, still encrypted', async () => {
    const undoId = await undoneOnce(false);
    expect(ledger.getPreview(undoId).map((t) => t.title)).toEqual(['T1']);
    const [cell] = raw(undoId);
    expect(cell).not.toBe('T1');
    expect(engineDb.dec(cell!)).toBe('T1');
  });

  it('stays NULL on an undo whose source target had none', async () => {
    const undoId = await undoneOnce(true);
    expect(raw(undoId)).toEqual([null]);
    expect(ledger.getPreview(undoId).map((t) => 'title' in t)).toEqual([false]);
  });

  it('is not part of what the judge reads', () => {
    const src = readFileSync(join(__dirname, 'bulk-ledger.ts'), 'utf8');
    const judge = src.slice(src.indexOf('  loadJudgeTarget('), src.indexOf('  loadJudgeTarget(') + 800);
    expect(judge).toContain('SELECT target_key, before, context FROM bulk_targets');
    expect(judge).not.toContain('target_title');
  });
});

// What a store connection allows the image form. A connection that cannot write at all has its own
// case, before the scope: Shopify ended its authorization, or its token is not bound to the store.
describe('shopifyMediaAccess', () => {
  const asked = ['read_products', 'write_files'];
  const profile = (grant: Record<string, unknown> | undefined) => ({
    base_url: `https://${HOST}`,
    auth: { type: 'oauth2' as const, oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, scope: 'read_products write_files' } },
    ...(grant === undefined ? {} : { oauth_grant: grant }),
  }) as Parameters<typeof shopifyMediaAccess>[0];
  const live = { asked_scope: asked, granted_scope: asked, store_binding: 'bound' };

  it('is writable over a bound, live grant that asked for write_files and holds it', () => {
    expect(shopifyMediaAccess(profile(live), HOST)).toBe('writable');
    expect(shopifyMediaAccess(profile({ ...live, state: 'connected' }), HOST)).toBe('writable');
  });

  it('is revoked where Shopify ended the authorization, whatever the scope or binding', () => {
    expect(shopifyMediaAccess(profile({ ...live, state: 'revoked' }), HOST)).toBe('revoked');
    expect(shopifyMediaAccess(profile({ state: 'revoked', store_binding: 'bound' }), HOST)).toBe('revoked');
    expect(shopifyMediaAccess(profile({ ...live, state: 'revoked', store_binding: undefined }), HOST)).toBe('revoked');
  });

  it('is unbound where the grant carries no store binding, whatever the scope', () => {
    expect(shopifyMediaAccess(profile({ asked_scope: asked, granted_scope: asked }), HOST)).toBe('unbound');
    expect(shopifyMediaAccess(profile({ granted_scope: ['read_products'] }), HOST)).toBe('unbound');
    expect(shopifyMediaAccess(profile(undefined), HOST)).toBe('unbound');
    // A refresh that left no refresh token is no revocation.
    expect(shopifyMediaAccess(profile({ asked_scope: asked, granted_scope: asked, state: 'no-refresh' }), HOST)).toBe('unbound');
  });

  it('is expired where a refresh of the token failed, before the binding that refresh took away', () => {
    // What the refresh leaves: the binding gone, the grant `refresh-dead`.
    expect(shopifyMediaAccess(profile({ asked_scope: asked, granted_scope: asked, state: 'refresh-dead' }), HOST)).toBe('expired');
    expect(shopifyMediaAccess(profile({ ...live, state: 'refresh-dead' }), HOST)).toBe('expired');
    // A revocation stays one; the refresh never overwrites it.
    expect(shopifyMediaAccess(profile({ state: 'revoked', asked_scope: asked, granted_scope: asked }), HOST)).toBe('revoked');
    expect(shopifyMediaAccess(profile({ ...live, state: 'refresh-dead' }), 'other.myshopify.com')).toBe('no_connection');
  });

  it('keeps the scope cases on a bound grant, and no_connection before everything', () => {
    expect(shopifyMediaAccess(profile({ store_binding: 'bound', granted_scope: asked }), HOST)).toBe('not_asked');
    expect(shopifyMediaAccess(profile({ store_binding: 'bound', asked_scope: asked, granted_scope: ['read_products'] }), HOST)).toBe('not_granted');
    expect(shopifyMediaAccess(profile({ ...live, state: 'revoked' }), 'other.myshopify.com')).toBe('no_connection');
    expect(shopifyMediaAccess(undefined, HOST)).toBe('no_connection');
  });
});

// Who set up the store connection a run writes through: named only where a mandate did (U-301).
describe('shopifyConnectedBy', () => {
  const profile = (grant: Record<string, unknown>, shop = 'acme') => ({
    base_url: `https://${shop}.myshopify.com`,
    auth: { type: 'oauth2' as const, oauth: { preset_id: 'shopify', preset_params: { shop }, scope: 'read_products' } },
    oauth_grant: grant,
  }) as Parameters<typeof shopifyConnectedBy>[0];
  const names: Record<string, string> = { 'grant-e': 'Eva Muster' };
  const displayNameOf = (id: string): string | null => names[id] ?? null;

  it('names a mandate by the name its grant was shown under, else by its address', () => {
    expect(shopifyConnectedBy(profile({ connected_by: 'mandate:eva@kanzlei.example', connected_mandate_id: 'grant-e' }), HOST, displayNameOf)).toEqual({ by: 'Eva Muster' });
    expect(shopifyConnectedBy(profile({ connected_by: 'mandate:eva@kanzlei.example', connected_mandate_id: 'grant-x' }), HOST, displayNameOf)).toEqual({ by: 'eva@kanzlei.example' });
    expect(shopifyConnectedBy(profile({ connected_by: 'mandate:eva@kanzlei.example' }), HOST, displayNameOf)).toEqual({ by: 'eva@kanzlei.example' });
    expect(shopifyConnectedBy(profile({ connected_by: 'mandate:' }), HOST, displayNameOf)).toEqual({ by: null });
  });

  it('names no one for the owner\'s own connection, one from before the tag, or another store\'s', () => {
    expect(shopifyConnectedBy(profile({ connected_by: 'owner' }), HOST, displayNameOf)).toBeNull();
    expect(shopifyConnectedBy(profile({}), HOST, displayNameOf)).toBeNull();
    expect(shopifyConnectedBy(profile({ connected_by: 'mandate:eva@kanzlei.example' }, 'other'), HOST, displayNameOf)).toBeNull();
    expect(shopifyConnectedBy(undefined, HOST, displayNameOf)).toBeNull();
  });
});
