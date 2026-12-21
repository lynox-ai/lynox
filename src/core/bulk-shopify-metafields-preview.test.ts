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
import { createHash } from 'node:crypto';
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
import { numbersIn } from './bulk-unsourced.js';
import { bulkWriterFor, runBulkEffect } from './bulk-apply.js';
import { bulkRunContract, externalRunWriter } from './bulk-external-writer.js';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';
import { shopifyMetafieldBeforeImage, shopifyMetafieldDefinitionOf } from './bulk-shopify.js';
import { SHOPIFY_METAFIELD_TYPES, SHOPIFY_METAFIELD_TYPES_SETTING, SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS, SHOPIFY_READ_DOCUMENTS, shopifyClaimAfter } from './shopify-graphql.js';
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
  requests: { query: string; variables: Record<string, unknown>; at: number }[];
  /** Run before the store answers a write: what someone else does to the store in that moment. */
  beforeWrite?: (query: string, variables: Record<string, unknown>) => void;
  /** An answer of the store's own to one request, in place of the usual one; null for the usual one. */
  answer?: (query: string, variables: Record<string, unknown>) => Response | null;
  /** Armed: the client's own profile limit holds back the next request, before it is sent. */
  localLimit?: boolean;
}
let s: Store;

/** A metafield's digest as the store makes one: 64 hex digits, a new one for each value written. */
const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex');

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
    s.requests.push({ query, variables, at: Date.now() });
    const own = s.answer?.(query, variables) ?? null;
    if (own !== null) return own;
    if (query.startsWith('mutation')) {
      s.beforeWrite?.(query, variables);
      return new Response(JSON.stringify({ data: query.includes('metafieldsDelete') ? remove(variables) : set(variables) }), { status: 200 });
    }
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

const productOf = (gid: string) => s.products.get(Number(gid.slice(gid.lastIndexOf('/') + 1)));
const indices = (variables: Record<string, unknown>): string[] => Object.keys(variables).filter((n) => /^k\d+$/.test(n)).map((n) => n.slice(1));

/** `metafieldsSet` as Shopify answers it (measured 2026-12-09): all fields or none. */
function set(variables: Record<string, unknown>): unknown {
  const p = productOf(variables['o'] as string)!;
  const refuse = (code: string, message: string): unknown => ({ metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0'], message, code }] } });
  for (const i of indices(variables)) {
    const key = variables[`k${i}`] as string;
    const type = (s.definitions.get(key)?.[0] as { type: { name: string } } | undefined)?.type.name;
    if (type !== undefined && variables[`t${i}`] !== type) return refuse('INVALID_TYPE', `Type '${String(variables[`t${i}`])}' must be consistent with the definition's type: '${type}'.`);
    if (variables[`v${i}`] === '') return refuse('INVALID_VALUE', 'Value can\'t be blank.');
    const now = p.metafields.get(key);
    const d = variables[`d${i}`];
    if (now !== undefined && d !== now.digest) return refuse('STALE_OBJECT', 'The resource has been updated since it was loaded. Try again with an updated `compareDigest` value.');
    if (now === undefined && d !== null) return refuse('INVALID_COMPARE_DIGEST', 'Invalid `compareDigest` value.');
  }
  const written = indices(variables).map((i) => {
    const key = variables[`k${i}`] as string;
    const value = variables[`v${i}`] as string;
    p.metafields.set(key, { value, digest: digestOf(value) });
    return { key, value, compareDigest: digestOf(value) };
  });
  return { metafieldsSet: { metafields: written, userErrors: [] } };
}

/** `metafieldsDelete` as Shopify answers it: a field already gone is `null` in its place. */
function remove(variables: Record<string, unknown>): unknown {
  const p = productOf(variables['o'] as string)!;
  const deleted = indices(variables).map((i) => {
    const key = variables[`k${i}`] as string;
    return p.metafields.delete(key) ? { ownerId: variables['o'], namespace: 'custom', key } : null;
  });
  return { metafieldsDelete: { deletedMetafields: deleted, userErrors: [] } };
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
    rateLimit: () => {
      if (s.localLimit !== true) return null;
      s.localLimit = false;
      return 'profile limit';
    },
    rateLimitFreesInMs: () => 100,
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

function startedList(after: Record<string, unknown> = { [MATERIAL]: 'Beige', [DELIVERY]: '2026-12-24' }): string {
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
    expect(shopifyMetafieldBeforeImage({ product: { id: gid, title: 'Blue mug', handle: 'blue-mug', m0: null, m1: { key: 'material', value: 'Cotton', compareDigest: digest('a') } } }, gid, fields)).toEqual({
      value: { [DELIVERY]: null, [MATERIAL]: 'Cotton' },
      digests: { [DELIVERY]: null, [MATERIAL]: digest('a') },
      title: 'Blue mug',
      // Beside the title, what tells it from another product of that title (U-685).
      handle: 'blue-mug',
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
      { phase: 'metafields', targets: [product(10), product(20)], fields: [DELIVERY, MATERIAL], texts: false },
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
      { form: 'shopify_product_metafields', op: 'set', gid: product(10), after: { [MATERIAL]: 'Beige', [DELIVERY]: '2026-12-24' }, types: { delivery_date: 'date', material: 'single_line_text_field' }, digests: { [MATERIAL]: digest('a'), [DELIVERY]: null } },
      { form: 'shopify_product_metafields', op: 'set', gid: product(20), after: { [MATERIAL]: 'Beige', [DELIVERY]: '2026-12-24' }, types: { delivery_date: 'date', material: 'single_line_text_field' }, digests: { [MATERIAL]: null, [DELIVERY]: null } },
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

  it('halts for now, not for good, when the store answers a definition read with an error', async () => {
    fill();
    s.answer = (query) => query.includes('metafieldDefinitions') ? new Response(JSON.stringify({ errors: [{ message: 'Internal error' }] }), { status: 200 }) : null;
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    // Once the store answers, the run goes on and binds.
    s.answer = undefined;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.metafieldTypesOf(id)).toEqual({ delivery_date: 'date', material: 'single_line_text_field' });
  });

  it.each([
    ['a redirect', (): Response => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/' } })],
    ['a refusal', (): Response => new Response('bad request', { status: 400 })],
  ])('stops, outside the run\'s contract, when the store answers a definition read with %s', async (_name, answer) => {
    fill();
    s.answer = (query) => query.includes('metafieldDefinitions') ? answer() : null;
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
    expect(ledger.metafieldTypesOf(id)).toBeNull();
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

describe('applying a metafield run, and taking it back', () => {
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION, asked_scope: ['read_products', 'write_products'], granted_scope: ['read_products', 'write_products'] }),
    writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
      const stored = rr.contractJson === null ? null : parseBulkContract(rr.contractJson);
      const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply });
      return granted === null ? null : client(granted);
    })),
  });
  const mutations = (): { query: string; variables: Record<string, unknown> }[] => s.requests.filter((r) => r.query.startsWith('mutation'));
  const stored = (n: number): Record<string, string> => Object.fromEntries([...s.products.get(n)!.metafields].map(([k, m]) => [k, m.value]));

  /** A run written to both products: the probe on the first, then the rest. */
  async function written(): Promise<string> {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    expect((await apply(id)).status).not.toBe('refused');
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    await apply(id);
    return id;
  }

  async function undone(id: string): Promise<string> {
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(undo.status.id, 'bulk_undo');
    return undo.status.id;
  }

  it('checks the definitions again, then sets each product\'s fields as their bound types against the digests it read', async () => {
    const id = await written();
    expect(ledger.getStatus(id)).toMatchObject({ applied: 2, failed: 0 });
    expect(stored(10)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(mutations()[0]!.variables).toEqual({
      o: product(10), k0: 'delivery_date', t0: 'date', v0: '2026-12-24', d0: null,
      k1: 'material', t1: 'single_line_text_field', v1: 'Beige', d1: digest('a'),
    });
  });

  it('sends every set, forward and back, with the type the run is bound to', async () => {
    const id = await written();
    const forward = mutations().filter((m) => m.query.includes('metafieldsSet'));
    await undone(id);
    const back = mutations().filter((m) => m.query.includes('metafieldsSet'));
    expect(forward.length).toBeGreaterThan(0);
    expect(back.length).toBeGreaterThan(0);
    const bound: Record<string, string> = { delivery_date: 'date', material: 'single_line_text_field' };
    for (const m of [...forward, ...back]) {
      for (const i of indices(m.variables)) {
        expect(m.variables[`t${i}`]).toBe(bound[m.variables[`k${i}`] as string]);
      }
    }
  });

  it('reads, with fixed values, no product texts in its preview, its apply or its undo: only the metafields, the title and the handle', async () => {
    const valueReads = (): void => {
      const reads = s.requests.filter((r) => r.query.includes('metafield(namespace'));
      expect(reads.length).toBeGreaterThan(0);
      for (const r of reads) expect(SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS).toContain(r.query);
    };
    fill();
    s.requests.length = 0;
    const id = await previewed();
    valueReads();
    s.requests.length = 0;
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    valueReads();
    const written2 = await written();
    await undone(written2);
    valueReads();
  });

  it('reads every definition again before the first target of a pass', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(id);
    expect(s.requests.slice(0, 3).map((r) => r.query)).toEqual([
      SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, expect.stringContaining('metafield(namespace'),
    ]);
    expect(s.requests.slice(0, 2).map((r) => r.variables['k'])).toEqual(['delivery_date', 'material']);
  });

  it('halts for good, before any write, when a definition changed after the approval', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.definitions.set('delivery_date', [definition('delivery_date', 'single_line_text_field')]);
    expect((await apply(id)).status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.metafieldDefinitionRefused);
    expect(mutations()).toEqual([]);
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('halts for good when a definition is gone after the approval', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.definitions.delete('material');
    await apply(id);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.metafieldDefinitionRefused);
    expect(mutations()).toEqual([]);
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('halts for now, and blames no product, when the store answers a definition read in the apply with an error', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.answer = (query) => query.includes('metafieldDefinitions') ? new Response('not found', { status: 404 }) : null;
    await apply(id);
    expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.unavailable, conflicts: 0, failed: 0, applied: 0 });
    expect(mutations()).toEqual([]);
    s.answer = undefined;
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    expect(ledger.getStatus(id)).toMatchObject({ applied: 1 });
  });

  it('counts a field saved again since the preview, with the same value, as a conflict: the store refuses the stale digest', async () => {
    fill();
    const id = await previewed();
    s.products.get(10)!.metafields.set('material', { value: 'Cotton', digest: digest('c') });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(stored(10)).toEqual({ material: 'Cotton' });
    // The set went out with the digest of the preview, and the store refused it.
    expect(mutations().map((m) => m.variables['d1'])).toEqual([digest('a')]);
  });

  it('counts a field set since the preview as a conflict, and sends nothing to it', async () => {
    fill();
    const id = await previewed();
    s.products.get(20)!.metafields.set('delivery_date', { value: '2027-01-01', digest: digest('d') });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(id);
    expect(mutations()).toEqual([]);
    expect(ledger.getStatus(id)).toMatchObject({ applied: 1, conflicts: 1 });
  });

  it('takes back what it wrote: a field it set over a value gets that value back first, then a field it filled is removed', async () => {
    const id = await written();
    await undone(id);
    expect(stored(10)).toEqual({ material: 'Cotton' });
    expect(stored(20)).toEqual({});
    // Product 10: the set of the material, against the run's own digest, before the removal of the date.
    const ten = mutations().filter((m) => m.variables['o'] === product(10));
    expect(ten.map((m) => m.query.includes('metafieldsDelete') ? 'delete' : 'set')).toEqual(['set', 'delete']);
    expect(ten[0]!.variables).toEqual({ o: product(10), k0: 'material', t0: 'single_line_text_field', v0: 'Cotton', d0: digestOf('Beige') });
    expect(ten[1]!.variables).toEqual({ o: product(10), k0: 'delivery_date' });
  });

  it('removes nothing whose digest is no longer the run\'s own, even with the same value', async () => {
    const id = await written();
    s.products.get(20)!.metafields.set('delivery_date', { value: '2026-12-24', digest: digest('e') });
    await undone(id);
    expect(mutations().filter((m) => m.variables['o'] === product(20))).toEqual([]);
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
  });

  const is20 = (r: { variables: Record<string, unknown> }): boolean => Object.values(r.variables).includes(product(20));
  const removalsOf20 = () => s.requests.filter((r) => r.query.includes('metafieldsDelete') && is20(r));
  const readsOf20 = () => s.requests.filter((r) => !r.query.startsWith('mutation') && !r.query.includes('metafieldDefinitions') && is20(r));
  const tooMany = (): Response => new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
  // The first removal sent for product 20 is rate limited by the store; `during` is what happens in the wait.
  function limitFirstRemoval(during: () => void = () => {}, limit: () => Response = tooMany, n = 20, times = 1): void {
    let limited = 0;
    s.answer = (query, variables) => {
      if (!query.includes('metafieldsDelete') || variables['o'] !== product(n) || limited >= times) return null;
      limited++;
      during();
      return limit();
    };
  }

  it('waits out a rate-limited removal, reads the target again, and then removes its fields', async () => {
    const id = await written();
    limitFirstRemoval();
    const started = Date.now();
    const undo = await undone(id);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(removalsOf20()).toHaveLength(2);
    // A read of the target stands between the limited removal and the one sent after the wait.
    const at = (r: unknown): number => s.requests.indexOf(r as (typeof s.requests)[number]);
    const [first, second] = removalsOf20();
    expect(readsOf20().some((r) => at(r) > at(first) && at(r) < at(second))).toBe(true);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, conflicts: 0, sentUnknown: 0 });
    expect(stored(20)).toEqual({});
  });

  it('reads the target again before it removes its fields after the store answers the removal as throttled', async () => {
    const id = await written();
    limitFirstRemoval(() => {}, () => new Response(JSON.stringify({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }), { status: 200, headers: { 'Retry-After': '1' } }));
    const undo = await undone(id);
    const [first, second] = removalsOf20();
    expect(second).toBeDefined();
    const at = (r: unknown): number => s.requests.indexOf(r as (typeof s.requests)[number]);
    expect(readsOf20().some((r) => at(r) > at(first) && at(r) < at(second))).toBe(true);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, conflicts: 0, sentUnknown: 0 });
    expect(stored(20)).toEqual({});
  });

  it('fails the target after a second rate limit on its removal, with two removals sent and no third', async () => {
    const id = await written();
    limitFirstRemoval(() => {}, tooMany, 20, 2);
    const undo = await undone(id);
    expect(removalsOf20()).toHaveLength(2);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0, sentUnknown: 0 });
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
  });

  it('halts the pass on a refused credential in the read after the wait, with no second removal', async () => {
    const id = await written();
    let refused = false;
    limitFirstRemoval(() => {
      const removal = s.answer!;
      s.answer = (query, variables) => {
        if (!refused && !query.startsWith('mutation') && !query.includes('metafieldDefinitions') && Object.values(variables).includes(product(20))) {
          refused = true;
          return new Response('no', { status: 401 });
        }
        return removal(query, variables);
      };
    });
    const undo = await undone(id);
    expect(refused).toBe(true);
    expect(removalsOf20()).toHaveLength(1);
    expect(ledger.getStatus(undo)).toMatchObject({ haltReason: BULK_HALT_REASONS.unauthorized, failed: 0, sentUnknown: 0 });
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
  });

  it('halts the pass on a forbidden answer to the read after the wait as a refused read, as on any read, with no second removal', async () => {
    const id = await written();
    let forbidden = false;
    limitFirstRemoval(() => {
      const removal = s.answer!;
      s.answer = (query, variables) => {
        if (!forbidden && !query.startsWith('mutation') && !query.includes('metafieldDefinitions') && Object.values(variables).includes(product(10))) {
          forbidden = true;
          return new Response('no', { status: 403 });
        }
        return removal(query, variables);
      };
    }, tooMany, 10);
    const undo = await undone(id);
    expect(forbidden).toBe(true);
    // Product 20 was taken back first in this pass: a 403 on a write would now fail product 10 alone.
    const at = (r: unknown): number => s.requests.indexOf(r as (typeof s.requests)[number]);
    const removals10 = s.requests.filter((r) => r.query.includes('metafieldsDelete') && r.variables['o'] === product(10));
    expect(removalsOf20().some((r) => at(r) < at(removals10[0]))).toBe(true);
    expect(stored(20)).toEqual({});
    expect(removals10).toHaveLength(1);
    // The set went out before the removal: the material is back, the date not yet removed, and the
    // target's send stays open for the owner.
    expect(ledger.getStatus(undo)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenRead, failed: 0, sentUnknown: 1 });
    expect(stored(10)).toEqual({ material: 'Cotton', delivery_date: '2026-12-24' });
  });

  it('waits out a rate-limited removal on a target it also sets back, then removes its field and sets the other back once', async () => {
    const id = await written();
    limitFirstRemoval(() => {}, tooMany, 10);
    const started = Date.now();
    const undo = await undone(id);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    const of10 = (kind: string) => s.requests.filter((r) => r.query.includes(kind) && r.variables['o'] === product(10));
    expect(of10('metafieldsDelete')).toHaveLength(2);
    expect(of10('metafieldsSet')).toHaveLength(1);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, conflicts: 0, sentUnknown: 0 });
    expect(stored(10)).toEqual({ material: 'Cotton' });
  });

  it('counts the target as a conflict when the field was saved again during the wait, even with the same value, and removes nothing more', async () => {
    const id = await written();
    limitFirstRemoval(() => { s.products.get(20)!.metafields.set('delivery_date', { value: '2026-12-24', digest: digest('f') }); });
    const undo = await undone(id);
    expect(removalsOf20()).toHaveLength(1);
    expect(ledger.getStatus(undo)).toMatchObject({ conflicts: 1 });
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(s.products.get(20)!.metafields.get('delivery_date')).toEqual({ value: '2026-12-24', digest: digest('f') });
  });

  it('fails the target, with no second removal, when the read after the wait is rate limited too, and removes its fields on a resume', async () => {
    const id = await written();
    let readLimited = false;
    limitFirstRemoval(() => {
      const removal = s.answer!;
      s.answer = (query, variables) => {
        if (!readLimited && !query.startsWith('mutation') && !query.includes('metafieldDefinitions') && Object.values(variables).includes(product(20))) {
          readLimited = true;
          return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
        }
        return removal(query, variables);
      };
    });
    const undo = await undone(id);
    expect(readLimited).toBe(true);
    expect(removalsOf20()).toHaveLength(1);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0, sentUnknown: 0 });
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    s.answer = undefined;
    s.requests.length = 0;
    expect(ledger.resume(undo, { checksum: ledger.computeChecksum(undo)! })).toMatchObject({ ok: true });
    await apply(undo, 'bulk_undo');
    expect(removalsOf20()).toHaveLength(1);
    expect(stored(20)).toEqual({});
  });

  it('counts the target as a conflict, with no second removal, when the read after the wait finds no readable fields', async () => {
    const id = await written();
    let unreadable = false;
    limitFirstRemoval(() => {
      const removal = s.answer!;
      s.answer = (query, variables) => {
        if (!unreadable && !query.startsWith('mutation') && !query.includes('metafieldDefinitions') && Object.values(variables).includes(product(20))) {
          unreadable = true;
          return new Response(JSON.stringify({ data: { product: { id: product(20), m0: 'not a metafield', m1: null } } }), { status: 200 });
        }
        return removal(query, variables);
      };
    });
    const undo = await undone(id);
    expect(unreadable).toBe(true);
    expect(removalsOf20()).toHaveLength(1);
    expect(ledger.getStatus(undo)).toMatchObject({ conflicts: 1 });
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
  });

  it('waits out its own profile limit on a removal it never sent, reads the target again, and then removes its fields', async () => {
    const id = await written();
    // The client's limit holds back the removal for product 20: armed by the read before it.
    let armed = false;
    s.answer = (query, variables) => {
      if (!armed && !query.startsWith('mutation') && !query.includes('metafieldDefinitions') && Object.values(variables).includes(product(20))) {
        armed = true;
        s.localLimit = true;
      }
      return null;
    };
    const undo = await undone(id);
    // Its limit frees in 100 ms: the writer waited that out between the two reads, not the full
    // second it waits on a limit that cannot say when it frees.
    const [firstRead, secondRead] = readsOf20();
    const waited = secondRead!.at - firstRead!.at;
    expect(waited).toBeGreaterThanOrEqual(100);
    expect(waited).toBeLessThan(900);
    expect(armed).toBe(true);
    expect(s.localLimit).toBe(false);
    // Held back before it left: the store saw one removal, after a second read of the target.
    const [removal] = removalsOf20();
    expect(removalsOf20()).toHaveLength(1);
    expect(readsOf20().filter((r) => s.requests.indexOf(r) < s.requests.indexOf(removal!))).toHaveLength(2);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, conflicts: 0, sentUnknown: 0 });
    expect(stored(20)).toEqual({});
  });

  it('records a removal that found every field already gone as found, not as written', async () => {
    const id = await written();
    s.beforeWrite = (query, variables) => {
      if (query.includes('metafieldsDelete') && variables['o'] === product(20)) s.products.get(20)!.metafields.clear();
    };
    const undo = await undone(id);
    expect(stored(20)).toEqual({});
    const rows = engineDb.getDb().prepare('SELECT target_key, result FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(undo) as { target_key: string; result: string }[];
    const results = Object.fromEntries(rows.map((r) => [engineDb.dec(r.target_key), engineDb.dec(r.result)]));
    expect(results[product(20)]).toBe('already');
    expect(results[product(10)]).toBe('written');
  });

  it('counts a target whose write was not read back as a conflict in the undo, and takes back the others', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    // The read after the write to product 20 fails: the write stands, its digests are unknown.
    let sent = false;
    s.answer = (query, variables) => {
      if (query.startsWith('mutation') && variables['o'] === product(20)) { sent = true; return null; }
      return sent && !query.startsWith('mutation') && variables['id'] === product(20) ? new Response('busy', { status: 503 }) : null;
    };
    await apply(id);
    s.answer = undefined;
    expect(ledger.getStatus(id)).toMatchObject({ applied: 2 });
    const undo = await undone(id);
    expect(mutations().filter((m) => m.variables['o'] === product(20))).toEqual([]);
    expect(stored(20)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(stored(10)).toEqual({ material: 'Cotton' });
    // One conflict, and the undo is not halted for it.
    expect(ledger.getStatus(undo)).toMatchObject({ conflicts: 1, applied: 1 });
    expect(ledger.getStatus(undo)!.haltReason).not.toBe(BULK_HALT_REASONS.contract);
  });

  it('takes a removal answer that names other fields than it asked to remove as no clear answer', async () => {
    const id = await written();
    s.answer = (query, variables) => query.includes('metafieldsDelete') && variables['o'] === product(20)
      ? new Response(JSON.stringify({ data: { metafieldsDelete: { deletedMetafields: [{ ownerId: product(20), namespace: 'custom', key: 'other' }, null], userErrors: [] } } }), { status: 200 })
      : null;
    const undo = await undone(id);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, sentUnknown: 1 });
  });

  it('takes a removal answer that names the right fields in another order than sent as no clear answer', async () => {
    const id = await written();
    s.products.get(20)!.metafields.clear();
    s.products.get(20)!.metafields.set('delivery_date', { value: '2026-12-24', digest: digestOf('2026-12-24') });
    s.products.get(20)!.metafields.set('material', { value: 'Beige', digest: digestOf('Beige') });
    // Product 20 had neither field before the run: its undo removes both, sorted delivery_date, material.
    s.answer = (query, variables) => query.includes('metafieldsDelete') && variables['o'] === product(20)
      ? new Response(JSON.stringify({ data: { metafieldsDelete: { deletedMetafields: [
        { ownerId: product(20), namespace: 'custom', key: 'material' }, { ownerId: product(20), namespace: 'custom', key: 'delivery_date' },
      ], userErrors: [] } } }), { status: 200 })
      : null;
    const undo = await undone(id);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, sentUnknown: 1 });
  });

  it('halts the pass, and blames no product, when a definition read is rate limited twice in a row', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.answer = (query) => query.includes('metafieldDefinitions') ? new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } }) : null;
    await apply(id);
    expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.unavailable, conflicts: 0, failed: 0, applied: 0 });
    expect(mutations()).toEqual([]);
  });

  it('halts the pass, and blames no product, when the next definition is rate limited after a wait on the one before', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    // Sorted: delivery_date, then material. The first read of each is rate limited.
    const seen = new Set<string>();
    s.answer = (query, variables) => {
      if (!query.includes('metafieldDefinitions')) return null;
      const key = variables['k'] as string;
      if (seen.has(key)) return null;
      seen.add(key);
      return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
    };
    s.requests.length = 0;
    await apply(id);
    expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.unavailable, conflicts: 0, failed: 0, applied: 0 });
    expect(mutations()).toEqual([]);
    // The first limit was waited out and its field read again; the limit on the next one halted.
    expect(s.requests.map((r) => r.variables['k'])).toEqual(['delivery_date', 'delivery_date', 'material']);
  });

  it('waits out a single rate limit on a definition read, then checks the rest and writes', async () => {
    fill();
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    let limitedOnce = false;
    s.answer = (query) => {
      if (!query.includes('metafieldDefinitions') || limitedOnce) return null;
      limitedOnce = true;
      return new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } });
    };
    s.requests.length = 0;
    const started = Date.now();
    await apply(id);
    // The store asked for one second; the writer waited it before it read again.
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(ledger.getStatus(id)).toMatchObject({ applied: 1, failed: 0, conflicts: 0 });
    // It stops at the one target the approval allowed, not for the limit.
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.maxTargets);
    const definitionReads = s.requests.filter((r) => r.query === SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition).map((r) => r.variables['k']);
    expect(definitionReads).toEqual(['delivery_date', 'delivery_date', 'material']);
    expect(mutations()).toHaveLength(1);
  });

  it('counts a target whose set the store refuses as a conflict, and removes nothing of it', async () => {
    const id = await written();
    s.beforeWrite = (query, variables) => {
      // Someone saves the material in the moment before the set.
      if (query.includes('metafieldsSet') && variables['o'] === product(10)) s.products.get(10)!.metafields.set('material', { value: 'Beige', digest: digest('f') });
    };
    const undo = await undone(id);
    expect(stored(10)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, sentUnknown: 0, conflicts: 1 });
    expect(s.requests.filter((r) => r.query.includes('metafieldsDelete') && r.variables['o'] === product(10))).toEqual([]);
  });

  const setsOf10 = () => s.requests.filter((r) => r.query.includes('metafieldsSet') && r.variables['o'] === product(10));
  const removalsOf10 = () => s.requests.filter((r) => r.query.includes('metafieldsDelete') && r.variables['o'] === product(10));

  it('fails a target whose set the store answers with a server error, with every field as it was and nothing removed', async () => {
    const id = await written();
    s.answer = (query, variables) => query.includes('metafieldsSet') && variables['o'] === product(10) ? new Response('down', { status: 500 }) : null;
    const undo = await undone(id);
    expect(setsOf10()).toHaveLength(1);
    expect(removalsOf10()).toEqual([]);
    expect(stored(10)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0 });
  });

  it('fails a target alone on a forbidden set after another write of the pass went through, and removes nothing of it', async () => {
    const id = await written();
    // Product 20 is taken back first (a removal only); the set of product 10 is then refused.
    s.answer = (query, variables) => query.includes('metafieldsSet') && variables['o'] === product(10) ? new Response('no', { status: 403 }) : null;
    const undo = await undone(id);
    expect(stored(20)).toEqual({});
    expect(setsOf10()).toHaveLength(1);
    expect(removalsOf10()).toEqual([]);
    expect(stored(10)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0, sentUnknown: 0 });
  });

  it('halts the pass as a refused write on a forbidden set before any write of the pass went through, and removes nothing', async () => {
    const id = await written();
    // Product 20, taken back first, was saved again since: a conflict, nothing sent to it.
    s.products.get(20)!.metafields.set('delivery_date', { value: '2026-12-24', digest: digest('e') });
    s.answer = (query, variables) => query.includes('metafieldsSet') && variables['o'] === product(10) ? new Response('no', { status: 403 }) : null;
    const undo = await undone(id);
    expect(setsOf10()).toHaveLength(1);
    expect(removalsOf10()).toEqual([]);
    expect(stored(10)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ haltReason: BULK_HALT_REASONS.forbiddenWrite, conflicts: 1 });
  });

  it('fails a target whose removal the store answers with a server error after its set went through, half written and its send open, with nothing removed', async () => {
    const id = await written();
    s.answer = (query, variables) => query.includes('metafieldsDelete') && variables['o'] === product(10) ? new Response('down', { status: 500 }) : null;
    const undo = await undone(id);
    expect(setsOf10()).toHaveLength(1);
    expect(stored(10)).toEqual({ material: 'Cotton', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0, sentUnknown: 1, passUnclear: 1 });
  });

  it.each([
    ['a refused credential', () => new Response('no', { status: 401 }), BULK_HALT_REASONS.unauthorized],
    ['an access denied for the run', () => new Response(JSON.stringify({ errors: [{ message: 'x', extensions: { code: 'ACCESS_DENIED' } }] }), { status: 200 }), BULK_HALT_REASONS.unauthorized],
    ['a document too costly', () => new Response(JSON.stringify({ errors: [{ message: 'x', extensions: { code: 'MAX_COST_EXCEEDED' } }] }), { status: 200 }), BULK_HALT_REASONS.formCost],
  ] as const)('halts the run on %s to a removal after its set went through, not failing the target alone', async (_what, answer, reason) => {
    const id = await written();
    s.answer = (query, variables) => query.includes('metafieldsDelete') && variables['o'] === product(10) ? answer() : null;
    const undo = await undone(id);
    expect(setsOf10()).toHaveLength(1);
    expect(stored(10)).toEqual({ material: 'Cotton', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ haltReason: reason });
  });

  it('reads the target again after a rate-limited set, and counts a removed field saved during the wait as a conflict with nothing written', async () => {
    const id = await written();
    let limited = false;
    s.answer = (query, variables) => {
      if (limited || !query.includes('metafieldsSet') || variables['o'] !== product(10)) return null;
      limited = true;
      s.products.get(10)!.metafields.set('delivery_date', { value: '2026-12-24', digest: digest('h') });
      return tooMany();
    };
    const undo = await undone(id);
    expect(limited).toBe(true);
    expect(setsOf10()).toHaveLength(1);
    expect(removalsOf10()).toEqual([]);
    expect(stored(10)).toEqual({ material: 'Beige', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, conflicts: 1 });
  });

  it('fails, not conflicts, a target whose removal the store refuses as stale after its set went through', async () => {
    const id = await written();
    s.answer = (query, variables) => query.includes('metafieldsDelete') && variables['o'] === product(10)
      ? new Response(JSON.stringify({ data: { metafieldsDelete: { deletedMetafields: null, userErrors: [{ field: null, message: 'stale', code: 'STALE_OBJECT' }] } } }), { status: 200 })
      : null;
    const undo = await undone(id);
    expect(stored(10)).toEqual({ material: 'Cotton', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0 });
  });

  it('sends no second set when the removal after it is rate limited and sent again', async () => {
    const id = await written();
    limitFirstRemoval(() => {}, tooMany, 10);
    const undo = await undone(id);
    expect(setsOf10()).toHaveLength(1);
    expect(removalsOf10()).toHaveLength(2);
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 0, conflicts: 0, sentUnknown: 0 });
    expect(stored(10)).toEqual({ material: 'Cotton' });
  });

  it('fails, not conflicts, a target whose removed field was saved again during the wait after its set went through', async () => {
    const id = await written();
    limitFirstRemoval(() => { s.products.get(10)!.metafields.set('delivery_date', { value: '2026-12-24', digest: digest('g') }); }, tooMany, 10);
    const undo = await undone(id);
    expect(removalsOf10()).toHaveLength(1);
    expect(stored(10)).toEqual({ material: 'Cotton', delivery_date: '2026-12-24' });
    expect(ledger.getStatus(undo)).toMatchObject({ failed: 1, conflicts: 0 });
  });
});

describe('the claims a metafield run states without a source', () => {
  const approve = (id: string) => ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });

  it('marks a claim word a text metafield adds that nothing the read holds carries, and the approval waits for it', async () => {
    fill();
    const id = await previewed({ [MATERIAL]: 'Bio-Baumwolle', [DELIVERY]: '2026-12-24' });
    // What the preview read is kept: the run is not compared with its before-images alone.
    expect(ledger.unsourcedCounts(id)).toMatchObject({ targets: 2, of: 2, read: true, seen: 0, sameValue: true });
    expect(ledger.getPreview(id).map((t) => t.unsourced?.map((u) => [u.field, u.claims]))).toEqual([
      // Product 10's read holds cotton; product 20 has no material to carry it.
      [[MATERIAL, ['organic|#w']]],
      [[MATERIAL, ['cotton|#w', 'organic|#w']]],
    ]);
    expect(approve(id)).toMatchObject({ ok: false, reason: 'unsourced_unseen' });
  });

  it('takes a number from the title the read answered, never from a digest', async () => {
    fill();
    // A digest of digits only: read as a number anywhere in the answer, it would carry the one the text states.
    const digits = '7'.repeat(64);
    s.products.get(10)!.metafields.set('material', { value: 'Cotton', digest: digits });
    s.products.set(30, { title: `Mug ${digits}`, metafields: new Map() });
    const id = await previewed({ [MATERIAL]: `Nr. ${digits}`, [DELIVERY]: '2026-12-24' });
    const marked = ledger.getPreview(id).map((t) => [t.key, t.unsourced?.map((u) => u.claims) ?? null]);
    expect(marked).toEqual([
      [product(10), [[`${numbersIn(digits)[0]!.value}|`]]],
      [product(20), [[`${numbersIn(digits)[0]!.value}|`]]],
      // The title the same read answered is a source.
      [product(30), null],
    ]);
  });

  it('does not check a field whose bound type is a setting: a weight is what the owner wrote into the run', async () => {
    fill();
    s.definitions.set('weight', [definition('weight', 'weight')]);
    const id = await previewed({ 'metafield:custom.weight': '{"value":0.5,"unit":"kilograms"}' });
    expect(ledger.metafieldTypesOf(id)).toEqual({ weight: 'weight' });
    expect(ledger.unsourcedCounts(id)).toMatchObject({ targets: 0, of: 2 });
    expect(ledger.getPreview(id).every((t) => t.unsourced === undefined)).toBe(true);
    expect(approve(id)).toMatchObject({ ok: true });
  });

  it('takes the acknowledgement of a list without the setting beside it: the page, the count and the acknowledgement check the same fields', async () => {
    fill();
    s.definitions.set('weight', [definition('weight', 'weight')]);
    const id = await previewed({ [MATERIAL]: 'Bio', 'metafield:custom.weight': '{"value":0.5,"unit":"kilograms"}' });
    const shown = ledger.getPreview(id);
    expect(shown.map((t) => t.unsourcedList?.flatMap((c) => c.ids))).toEqual([['organic|#w'], ['organic|#w']]);
    expect(ledger.ackUnsourced(id, shown.map((t) => ({ seq: t.seq, hash: t.unsourcedHash! })))).toEqual({ ok: true, acked: 2 });
    expect(ledger.unsourcedCounts(id)).toMatchObject({ targets: 2, seen: 2 });
    expect(approve(id)).toMatchObject({ ok: true });
  });
});

describe('shopifyClaimAfter', () => {
  const field = (key: string): string => `metafield:custom.${key}`;

  /** A value of each type a run may write, in the shape the store holds it. */
  const SAMPLE: Readonly<Record<string, string>> = {
    single_line_text_field: 'Bio', multi_line_text_field: 'Bio\nBaumwolle', number_integer: '-14', number_decimal: '10.4',
    boolean: 'true', date: '2026-12-24', dimension: '{"value":25,"unit":"centimeters"}',
    weight: '{"value":2.5,"unit":"kilograms"}', volume: '{"value":20,"unit":"milliliters"}',
  };

  it('leaves out every type that is a setting when its value has the setting\'s shape, and keeps every other type a run may write', () => {
    for (const type of SHOPIFY_METAFIELD_TYPES) {
      const kept = shopifyClaimAfter({ [field('x')]: SAMPLE[type], title: 't' }, { x: type });
      expect([type, kept]).toEqual([type, SHOPIFY_METAFIELD_TYPES_SETTING.includes(type) ? { title: 't' } : { [field('x')]: SAMPLE[type], title: 't' }]);
    }
    expect(SHOPIFY_METAFIELD_TYPES.filter((t) => !SHOPIFY_METAFIELD_TYPES_SETTING.includes(t))).toEqual(['single_line_text_field', 'multi_line_text_field']);
  });

  it('takes a measure in any spelling of a one-word unit as a setting', () => {
    for (const unit of ['kilograms', 'KILOGRAMS', 'cubic_meters', 'kg']) {
      expect(shopifyClaimAfter({ [field('w')]: `{"value":0.5,"unit":"${unit}"}` }, { w: 'weight' })).toEqual({});
    }
  });

  it.each([
    ['a measure with a key beside value and unit', 'weight', '{"value":0.5,"unit":"kilograms","note":"klinisch bewiesen"}'],
    ['a measure whose unit is a sentence', 'weight', '{"value":0.5,"unit":"kg, klinisch bewiesen"}'],
    ['a measure whose value is no number', 'weight', '{"value":"0.5 bio","unit":"kg"}'],
    ['a measure that is no object', 'dimension', '["value",25]'],
    ['a measure that is no JSON', 'volume', '20 ml bio'],
    ['a yes or no that is a word', 'boolean', 'ja, bio'],
    ['a number with a word', 'number_integer', '14 bio'],
    ['a decimal with a word', 'number_decimal', '10.4 bio'],
    ['a date with a word', 'date', '2026-12-24 bio'],
  ])('checks %s like any text', (_name, type, value) => {
    expect(shopifyClaimAfter({ [field('x')]: value }, { x: type })).toEqual({ [field('x')]: value });
  });

  it('checks a type it does not know, a field whose type is not bound, and a run without bindings', () => {
    expect(shopifyClaimAfter({ [field('x')]: 'v' }, { x: 'rich_text_field' })).toEqual({ [field('x')]: 'v' });
    expect(shopifyClaimAfter({ [field('x')]: 'v' }, { y: 'weight' })).toEqual({ [field('x')]: 'v' });
    expect(shopifyClaimAfter({ [field('x')]: 'v' }, null)).toEqual({ [field('x')]: 'v' });
    // A bound name read from the object's own keys only.
    expect(shopifyClaimAfter({ [field('constructor')]: 'v' }, {})).toEqual({ [field('constructor')]: 'v' });
  });
});
