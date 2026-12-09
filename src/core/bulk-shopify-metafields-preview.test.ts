/**
 * A metafield run's preview against a store that answers as Shopify does: the definition of each
 * field read and bound before the list, then every product's fields read with the digest a write
 * of each must still find — under the run's stored contract, the in-memory copies that grant each
 * exact body, and the real client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }]) },
}));

import dns from 'node:dns/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setPinnedTransportForTests } from './network-guard.js';
import { EngineDb } from './engine-db.js';
import { BULK_HALT_REASONS, BulkLedger, type BulkRunForPreview } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { BulkHostBudget, externalClient, parseBulkContract, type ExternalClient } from './bulk-external.js';
import { listReadContract, parseListSource } from './bulk-list.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { shopifyMetafieldBeforeImage, shopifyMetafieldDefinitionOf } from './bulk-shopify.js';
import { SHOPIFY_READ_DOCUMENTS } from './shopify-graphql.js';
import { createToolContext } from './tool-context.js';
import { mintStorePass } from './store-pass.js';
import { withShopifyRead, type ListQueryConstraints, type ShopifyReadPhase } from '../tools/permission-guard.js';

const HOST = 'acme.myshopify.com';
const product = (n: number): string => `gid://shopify/Product/${String(n)}`;
const scan = (): null => null;
const digest = (c: string): string => c.repeat(64);
const MATERIAL = 'metafield:custom.material';
const DELIVERY = 'metafield:custom.delivery_date';

interface Store {
  /** Product number → its title and metafields (key → value and digest). */
  products: Map<number, { title: string; metafields: Map<string, { value: string; digest: string }> }>;
  /** Key → the definition nodes the store answers for it. */
  definitions: Map<string, unknown[]>;
  requests: { query: string; variables: Record<string, unknown> }[];
}
let s: Store;

const definition = (key: string, type: string, extra: Record<string, unknown> = {}): unknown =>
  ({ namespace: 'custom', key, ownerType: 'PRODUCT', type: { name: type }, ...extra });

/** Products 10 and 20: 10 has the material set, neither has a delivery date. */
function fill(): void {
  s.products.set(10, { title: 'Blue mug', metafields: new Map([['material', { value: 'Cotton', digest: digest('a') }]]) });
  s.products.set(20, { title: 'Red mug', metafields: new Map() });
  s.definitions.set('material', [definition('material', 'single_line_text_field')]);
  s.definitions.set('delivery_date', [definition('delivery_date', 'date')]);
}

function serve(): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '23.227.38.65', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (req) => {
    const body = JSON.parse(req.body?.toString('utf8') ?? '{}') as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    s.requests.push({ query, variables });
    if (query.includes('metafieldDefinitions')) {
      return new Response(JSON.stringify({ data: { metafieldDefinitions: { nodes: s.definitions.get(variables['k'] as string) ?? [] } } }), { status: 200 });
    }
    if (typeof variables['q'] === 'string') {
      const afterId = Number(/^id:>(\d+)$/.exec(variables['q'])![1]);
      const ids = [...s.products.keys()].filter((id) => id > afterId).sort((a, b) => a - b).slice(0, variables['n'] as number);
      return new Response(JSON.stringify({ data: { products: { nodes: ids.map((id) => ({ id: product(id) })) } } }), { status: 200 });
    }
    const id = variables['id'] as string;
    const p = s.products.get(Number(id.slice(id.lastIndexOf('/') + 1)));
    if (p === undefined) return new Response(JSON.stringify({ data: { product: null } }), { status: 200 });
    const answer: Record<string, unknown> = { id, title: p.title };
    for (const [name, key] of Object.entries(variables)) {
      if (!/^k\d+$/.test(name)) continue;
      const m = p.metafields.get(key as string);
      answer[`m${name.slice(1)}`] = m === undefined ? null : { key, value: m.value, compareDigest: m.digest };
    }
    return new Response(JSON.stringify({ data: { product: answer } }), { status: 200 });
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

let minted: (ShopifyReadPhase | 'none')[];
const workerClientFor = (run: BulkRunForPreview, _listQuery?: ListQueryConstraints, shopifyRead?: ShopifyReadPhase): ExternalClient | null => {
  minted.push(shopifyRead ?? 'none');
  const stored = parseBulkContract(run.contractJson);
  if (!stored) return null;
  return client(shopifyRead === undefined ? stored : withShopifyRead(stored, HOST, shopifyRead));
};

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let restore: () => void;

const deps = (): BulkPreviewDeps =>
  ({ ledger, clientFor: workerClientFor, budget: new BulkHostBudget(100_000, 0), sleep: async () => {}, shopifyEnabled: () => true });

function startedList(after: Record<string, unknown> = { [MATERIAL]: 'Wool', [DELIVERY]: '2026-12-24' }): string {
  const src = parseListSource(HOST, { form: 'shopify_metafields', after }, 'PATCH', scan);
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
  if (!out.ok) throw new Error(out.reason);
  const started = ledger.resumePreview(out.status.id, Date.now(), { listChecksum: ledger.listStartChecksum(out.status.id)! });
  if (!started.ok) throw new Error(started.reason);
  return out.status.id;
}

async function previewed(after?: Record<string, unknown>): Promise<string> {
  const id = startedList(after);
  expect((await runBulkPreview(id, deps())).status).toBe('done');
  expect(ledger.resumePreview(id).ok).toBe(true);
  expect((await runBulkPreview(id, deps())).status).toBe('done');
  return id;
}

beforeEach(() => {
  minted = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-metafields-preview-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb);
  s = { products: new Map(), definitions: new Map(), requests: [] };
  restore = serve();
  vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
});
afterEach(() => {
  restore();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('shopifyMetafieldDefinitionOf', () => {
  const answer = (...nodes: unknown[]): unknown => ({ metafieldDefinitions: { nodes } });

  it('binds exactly one definition of products in custom, of a type lynox writes', () => {
    expect(shopifyMetafieldDefinitionOf(answer(definition('material', 'single_line_text_field')), 'material'))
      .toEqual({ namespace: 'custom', key: 'material', type: 'single_line_text_field' });
  });

  it.each([
    ['none', answer()],
    ['two', answer(definition('material', 'single_line_text_field'), definition('material', 'single_line_text_field'))],
    ['another owner', answer(definition('material', 'single_line_text_field', { ownerType: 'PRODUCTVARIANT' }))],
    ['another namespace', answer(definition('material', 'single_line_text_field', { namespace: 'shopify' }))],
    ['another key', answer(definition('materials', 'single_line_text_field'))],
    ['a type lynox does not write', answer(definition('material', 'json'))],
    ['a reference type', answer(definition('material', 'product_reference'))],
    ['no type', answer({ namespace: 'custom', key: 'material', ownerType: 'PRODUCT' })],
    ['no list', { metafieldDefinitions: {} }],
  ])('binds nothing for %s', (_name, data) => {
    expect(shopifyMetafieldDefinitionOf(data, 'material')).toBeNull();
  });
});

describe('shopifyMetafieldBeforeImage', () => {
  const fields = [MATERIAL, DELIVERY];
  const gid = product(10);

  it('takes each field in the order the document asked for it, a missing one as null with no digest', () => {
    // Sorted keys: delivery_date is m0, material m1.
    expect(shopifyMetafieldBeforeImage({ product: { id: gid, title: 'Blue mug', m0: null, m1: { key: 'material', value: 'Cotton', compareDigest: digest('a') } } }, gid, fields)).toEqual({
      value: { [DELIVERY]: null, [MATERIAL]: 'Cotton' },
      digests: { [DELIVERY]: null, [MATERIAL]: digest('a') },
      title: 'Blue mug',
    });
  });

  it.each([
    ['a product that is gone', { product: null }, 'not_found'],
    ['another product', { product: { id: product(11), m0: null, m1: null } }, 'list_item_mismatch'],
    ['a field under another key', { product: { id: gid, m0: { key: 'material', value: 'x', compareDigest: digest('a') }, m1: null } }, 'before_not_object'],
    ['a digest that is no digest', { product: { id: gid, m0: null, m1: { key: 'material', value: 'x', compareDigest: 'abc' } } }, 'before_not_object'],
    ['a value that is not text', { product: { id: gid, m0: null, m1: { key: 'material', value: 3, compareDigest: digest('a') } } }, 'before_not_object'],
    ['a field left out', { product: { id: gid, m0: null } }, 'before_not_object'],
  ])('refuses %s', (_name, data, invalid) => {
    expect(shopifyMetafieldBeforeImage(data, gid, fields)).toEqual({ invalid });
  });
});

describe('previewing a metafield run', () => {
  it('reads each field\'s definition before the list, binds its type, and reads every product\'s fields with their digests', async () => {
    fill();
    const id = await previewed();
    expect(minted).toEqual([
      { phase: 'definitions', fields: [DELIVERY, MATERIAL] },
      { phase: 'list', afterId: 0, filters: {} },
      { phase: 'metafields', targets: [product(10), product(20)], fields: [DELIVERY, MATERIAL] },
    ]);
    expect(s.requests.slice(0, 2).map((r) => [r.query, r.variables])).toEqual([
      [SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, { k: 'delivery_date' }],
      [SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, { k: 'material' }],
    ]);
    expect(ledger.metafieldTypesOf(id)).toEqual({ delivery_date: 'date', material: 'single_line_text_field' });
    expect(ledger.getStatus(id)!.phase).toBe('previewed');
    const shown = ledger.getPreview(id);
    expect(shown.map((t) => [t.key, t.title ?? null, t.before])).toEqual([
      [product(10), 'Blue mug', { absent: false, value: { [DELIVERY]: null, [MATERIAL]: 'Cotton' } }],
      [product(20), 'Red mug', { absent: false, value: { [DELIVERY]: null, [MATERIAL]: null } }],
    ]);
    // What the apply grant will send: each set as its bound type, with the digest it read.
    const apply = ledger.shopifyApplyOf(id)!;
    expect(apply.writes).toEqual([
      { form: 'shopify_product_metafields', op: 'set', gid: product(10), after: { [MATERIAL]: 'Wool', [DELIVERY]: '2026-12-24' }, types: { delivery_date: 'date', material: 'single_line_text_field' }, digests: { [MATERIAL]: digest('a'), [DELIVERY]: null } },
      { form: 'shopify_product_metafields', op: 'set', gid: product(20), after: { [MATERIAL]: 'Wool', [DELIVERY]: '2026-12-24' }, types: { delivery_date: 'date', material: 'single_line_text_field' }, digests: { [MATERIAL]: null, [DELIVERY]: null } },
    ]);
  });

  it('reads the definitions once: a later tick of the same run does not ask again', async () => {
    fill();
    const id = await previewed();
    expect(s.requests.filter((r) => r.query === SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition)).toHaveLength(2);
    expect(ledger.getStatus(id)!.phase).toBe('previewed');
  });

  it.each([
    ['has no definition', (): void => { s.definitions.delete('delivery_date'); }],
    ['is defined as a type lynox does not write', (): void => { s.definitions.set('delivery_date', [definition('delivery_date', 'json')]); }],
    ['is defined for variants', (): void => { s.definitions.set('delivery_date', [definition('delivery_date', 'date', { ownerType: 'PRODUCTVARIANT' })]); }],
  ])('stops for good, before any list read, when a field %s', async (_name, change) => {
    fill();
    change();
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.metafieldDefinitionRefused);
    expect(s.requests.every((r) => r.query === SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition)).toBe(true);
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    // Final: the run is planned again, not continued.
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! })).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('makes a product that is gone invalid, and reads the others', async () => {
    fill();
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    s.products.delete(20);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const rows = engineDb.getDb().prepare('SELECT change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id);
    expect(rows).toEqual([{ change: 'update', error: null }, { change: 'invalid', error: 'not_found' }]);
  });
});
