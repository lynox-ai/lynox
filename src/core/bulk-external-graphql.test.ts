/**
 * A bulk run's GraphQL read (`ExternalClient.graphqlRead`):
 * a POST that is a read — granted only as the exact body the engine built, attached and
 * trailed as a read — and an answer that GraphQL's own errors decide, not the HTTP status.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }]) },
}));

import { setPinnedTransportForTests } from './network-guard.js';
import { mintStorePass } from './store-pass.js';
import { externalClient, graphqlAnswer, type ExternalClient } from './bulk-external.js';
import { createToolContext } from './tool-context.js';
import { withShopifyApply, withShopifyRead, withShopifyWebhookSubscription } from '../tools/permission-guard.js';
import { shopifyProductReadBody, type ShopifyRead } from './shopify-graphql.js';
import { TARGET_MAX, httpTarget } from './audit-log.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { approvedRunContract, engineReadContract } from '../../tests/helpers/contract-brands.js';

const HOST = 'acme.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const TOKEN = 'shpat_test_value_0002';
const H = 'X-Shopify-Access-Token';
const P1 = 'gid://shopify/Product/101';
const BODY = shopifyProductReadBody(P1)!;
const R1: ShopifyRead = { form: 'shopify_product_read', gid: P1 };
const base: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: [],
  hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
};

let sent: { url: string; method: string; headers: Record<string, string>; body: string | undefined }[];
let answer: { status: number; body: string; headers?: Record<string, string> };
let restore: () => void;

beforeEach(() => {
  sent = [];
  answer = { status: 200, body: JSON.stringify({ data: { product: { id: P1, title: 'Mug' } } }) };
  restore = setPinnedTransportForTests(async (req) => {
    sent.push({ url: req.url, method: req.method, headers: { ...req.headers }, body: req.body?.toString('utf8') });
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
  });
});
afterEach(() => restore());

function client(opts: { contract?: CapabilityContract; methods?: string[]; recordRead?: ((url: string, detail?: string) => boolean) | null } = {}): ExternalClient {
  return externalClient({
    contract: opts.contract ?? withShopifyRead(engineReadContract(base), HOST, { phase: 'read', form: 'shopify_product', targets: [P1] }),
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers, method, out) => {
      opts.methods?.push(method);
      headers[H] = TOKEN;
      if (out !== undefined) out.pass = mintStorePass(`https://${HOST}`, H, TOKEN);
      return { id: 'fixture', grantId: 'grant-1' };
    },
    rateLimit: () => null,
    rateLimitFreesInMs: () => null,
    scan: () => null,
    // A preset profile: the account is connected, where an unmeasured write is refused.
    connectedAccount: () => true,
    recordRead: opts.recordRead ?? null,
  });
}

describe('graphqlRead — the request', () => {
  it('posts the granted body unchanged, attached as a read, on a connected account', async () => {
    const methods: string[] = [];
    const read = await client({ methods }).graphqlRead(ENDPOINT, R1);
    expect(read).toEqual({ kind: 'ok', value: { product: { id: P1, title: 'Mug' } }, bytes: Buffer.byteLength(answer.body) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: ENDPOINT, method: 'POST', body: BODY });
    expect(sent[0]!.headers['content-type']).toBe('application/json');
    expect(methods).toEqual(['GET']);
  });

  it('sends nothing for a body the contract did not mint, or under a contract without the grant', async () => {
    expect((await client().graphqlRead(ENDPOINT, { form: 'shopify_product_read', gid: 'gid://shopify/Product/202' })).kind).toBe('not_granted');
    const plain = approvedRunContract({ ...base, httpMethods: ['POST'], pathPatterns: ['/admin/api/2026-10/graphql.json'] });
    expect((await client({ contract: plain }).graphqlRead(ENDPOINT, R1)).kind).toBe('not_granted');
    expect(sent).toHaveLength(0);
  });

  it('goes to a GraphQL endpoint only: an ordinary contract that grants POST elsewhere lets no read by', async () => {
    const other = `https://${HOST}/admin/api/2026-10/products/1.json`;
    const plain = approvedRunContract({ ...base, httpMethods: ['GET', 'POST'], pathPatterns: ['/admin/api/2026-10/products/1.json'] });
    expect((await client({ contract: plain }).graphqlRead(other, R1)).kind).toBe('not_granted');
    expect(sent).toHaveLength(0);
  });

  it('builds the body itself, and a value that does not fit sends nothing', async () => {
    expect((await client().graphqlRead(ENDPOINT, { form: 'shopify_product_read', gid: 'gid://shopify/Product/101 OR 1' })).kind).toBe('not_granted');
    expect((await client().graphqlRead(ENDPOINT, { form: 'shopify_products_list', afterId: -1, filters: {} })).kind).toBe('not_granted');
    expect(sent).toHaveLength(0);
  });

  it('records the read with its form and bound value before it is sent, and sends nothing unrecorded', async () => {
    const rows: [string, string | undefined][] = [];
    const listing = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 7, filters: {} });
    await client({ recordRead: (url, detail) => { rows.push([url, detail]); return true; } }).graphqlRead(ENDPOINT, R1);
    await client({ contract: listing, recordRead: (url, detail) => { rows.push([url, detail]); return true; } }).graphqlRead(ENDPOINT, { form: 'shopify_products_list', afterId: 7, filters: {} });
    const filtered = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 7, filters: { product_type: 'Tee', vendor: 'Acme' } });
    await client({ contract: filtered, recordRead: (url, detail) => { rows.push([url, detail]); return true; } })
      .graphqlRead(ENDPOINT, { form: 'shopify_products_list', afterId: 7, filters: { product_type: 'Tee', vendor: 'Acme' } });
    expect(rows).toEqual([
      [ENDPOINT, `shopify_product_read ${P1}`], [ENDPOINT, 'shopify_products_list id:>7'],
      [ENDPOINT, 'shopify_products_list id:>7 AND product_type:"Tee" AND vendor:"Acme"'],
    ]);
    expect((await client({ recordRead: () => false }).graphqlRead(ENDPOINT, R1)).kind).toBe('unrecorded');
    expect(sent).toHaveLength(3);
  });

  it('records a list search too long for its row as the sent text cut at a value, the row as full as the trail\'s bound allows', async () => {
    // Values of many lengths, so the room the row has is met at every distance from a value's end.
    for (let L = 12; L <= 44; L++) {
      const values = Array.from({ length: 50 }, (_, i) => `G${String(i).padStart(2, '0')}${'x'.repeat(L - 3)}`);
      const filters = { product_type: values, vendor: 'Acme' };
      const rows: string[] = [];
      const listing = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 7, filters });
      await client({ contract: listing, recordRead: (url, detail) => { rows.push(`${httpTarget('POST', url)} ${detail!}`); return true; } })
        .graphqlRead(ENDPOINT, { form: 'shopify_products_list', afterId: 7, filters });
      const row = rows[0]!;
      // The row fits what the trail keeps, so the trail's own cut never reaches it.
      expect(row.length, `L=${String(L)}`).toBeLessThanOrEqual(TARGET_MAX);
      const m = /^(.* shopify_products_list (.*)) … \[cut here: (\d+) of 51 values left out\]$/.exec(row)!;
      const sentQuery = `id:>7 AND (${values.map((v) => `product_type:"${v}"`).join(' OR ')}) AND vendor:"Acme"`;
      expect(sentQuery.startsWith(m[2]!)).toBe(true);
      expect(m[2]!.endsWith('"')).toBe(true);
      const kept = [...m[2]!.matchAll(/product_type:"/g)].length;
      expect(Number(m[3])).toBe(51 - kept);
      // As full as the bound allows: one more value would not fit.
      expect(`${m[1]!} OR product_type:"${values[kept]!}" … [cut here: ${String(50 - kept)} of 51 values left out]`.length, `L=${String(L)}`)
        .toBeGreaterThan(TARGET_MAX);
    }
    expect(sent).toHaveLength(33);
  });

  it('caps the answer like a GET', async () => {
    answer = { status: 200, body: JSON.stringify({ data: { product: { id: P1, title: 'x'.repeat(2000) } } }) };
    expect((await client().graphqlRead(ENDPOINT, R1, undefined, 1000)).kind).toBe('too_large');
  });
});

describe('graphqlWrite on a connected account', () => {
  const AFTER = { title: 'Neu' };
  const apply = withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product', reads: [P1], writes: [{ form: 'shopify_product', gid: P1, after: AFTER }] }, 'run-approved');

  it('sends the write the apply grant minted, though its form is not a measured one', async () => {
    answer = { status: 200, body: JSON.stringify({ data: { productUpdate: { product: { id: P1 }, userErrors: [] } } }) };
    const methods: string[] = [];
    const reads: string[] = [];
    expect((await client({ contract: apply, methods, recordRead: (url) => { reads.push(url); return true; } }).graphqlWrite(ENDPOINT, { form: 'shopify_product', gid: P1, after: AFTER })).kind).toBe('ok');
    expect(sent).toHaveLength(1);
    // Attached as the write it is, and recorded as no read.
    expect(methods).toEqual(['POST']);
    expect(reads).toEqual([]);
  });

  it('sends no write that was not minted: under a read grant, or another value under an apply grant', async () => {
    expect((await client().graphqlWrite(ENDPOINT, { form: 'shopify_product', gid: P1, after: AFTER })).kind).toBe('not_granted');
    expect((await client({ contract: apply }).graphqlWrite(ENDPOINT, { form: 'shopify_product', gid: P1, after: { title: 'Anders' } })).kind).toBe('not_granted');
    expect(sent).toHaveLength(0);
  });
});

describe('graphqlRead — the answer', () => {
  const err = (...codes: (string | undefined)[]): string =>
    JSON.stringify({ data: { product: { id: P1, title: null } }, errors: codes.map((code) => ({ message: 'provider text', ...(code ? { extensions: { code } } : {}) })) });

  it.each([
    ['ACCESS_DENIED', 'unauthorized'],
    ['SHOP_INACTIVE', 'shop_inactive'],
    ['MAX_COST_EXCEEDED', 'form_cost'],
    ['INTERNAL_SERVER_ERROR', 'failed'],
    ['SOMETHING_NEW', 'graphql_error'],
    [undefined, 'graphql_error'],
  ])('a 200 with %s is %s, its partial data unused', async (code, kind) => {
    answer = { status: 200, body: err(code) };
    expect(await client().graphqlRead(ENDPOINT, R1)).toEqual({ kind });
  });

  it('THROTTLED waits as a 429 does, Retry-After honoured', async () => {
    answer = { status: 200, body: err('THROTTLED'), headers: { 'retry-after': '3' } };
    expect(await client().graphqlRead(ENDPOINT, R1)).toEqual({ kind: 'retry_after', ms: 3000 });
  });

  it('several codes: the first of the table decides, not the first in the answer', async () => {
    answer = { status: 200, body: err('SOMETHING_NEW', 'INTERNAL_SERVER_ERROR', 'ACCESS_DENIED', 'THROTTLED') };
    expect((await client().graphqlRead(ENDPOINT, R1)).kind).toBe('retry_after');
    answer = { status: 200, body: err('INTERNAL_SERVER_ERROR', 'MAX_COST_EXCEEDED') };
    expect((await client().graphqlRead(ENDPOINT, R1)).kind).toBe('form_cost');
  });

  it('HTTP decides before the body, and an empty errors list is no error', async () => {
    answer = { status: 401, body: err('THROTTLED') };
    expect((await client().graphqlRead(ENDPOINT, R1)).kind).toBe('unauthorized');
    answer = { status: 200, body: JSON.stringify({ data: { product: null }, errors: [] }) };
    expect(await client().graphqlRead(ENDPOINT, R1)).toMatchObject({ kind: 'ok', value: { product: null } });
  });

  it('an answer that is not one object is an error, not data', () => {
    for (const value of [null, [], 'x', 3]) expect(graphqlAnswer({ kind: 'ok', value }, null, 0)).toEqual({ kind: 'graphql_error' });
    for (const errors of ['oops', null, {}]) expect(graphqlAnswer({ kind: 'ok', value: { errors, data: { a: 1 } } }, null, 0)).toEqual({ kind: 'graphql_error' });
  });
});

describe('the worker\'s trail row of a GraphQL read', () => {
  it('names the POST to the endpoint and the form with its bound value; a GET stays as it was', async () => {
    const { bulkReadRecorder } = await import('./worker-loop.js');
    const { httpTarget } = await import('./audit-log.js');
    const rows: string[] = [];
    const recorderOf = (() => (target: string) => { rows.push(target); }) as unknown as Parameters<typeof bulkReadRecorder>[2];
    const record = bulkReadRecorder({ id: 'run-1', delegatedPlanner: { kind: 'mandate', email: 'h@example.invalid', mandateId: 'g-1' } } as Parameters<typeof bulkReadRecorder>[0], null, recorderOf, httpTarget)!;
    expect(record(ENDPOINT, `shopify_product_read ${P1}`)).toBe(true);
    expect(record(`https://${HOST}/admin/api/2026-10/products/1.json`)).toBe(true);
    expect(rows).toEqual([
      `POST ${HOST}/admin/api/2026-10/graphql.json shopify_product_read ${P1}`,
      httpTarget('GET', `https://${HOST}/admin/api/2026-10/products/1.json`),
    ]);
  });
});

// No bulk request to a store names a webhook: a subscription's address carries a trigger's route
// token. Refused before the contract, the attach or the send, whatever the run's contract grants.
describe('a bulk request that names a webhook', () => {
  // The run's contract grants each of these paths, so only the webhook check stands between them and the store.
  const REST_READ: CapabilityContract = { ...base, httpMethods: ['GET'], pathPatterns: ['/admin/api/2026-10/webhooks.json', '/admin/api/2026-10/webhooks/1.json', '/admin/api/2026-10/web%2568ooks.json', '/admin/api/2026-10/products/1.json'] };

  it('a preview read of the REST subscriptions is refused before it is sent; a product read under the same contract goes', async () => {
    const methods: string[] = [];
    const c = client({ contract: engineReadContract(REST_READ, 'run-webhook-rest'), methods });
    expect((await c.get(`https://${HOST}/admin/api/2026-10/webhooks.json`)).kind).toBe('blocked');
    expect((await c.get(`https://${HOST}/admin/api/2026-10/webhooks/1.json`)).kind).toBe('blocked');
    expect((await c.get(`https://${HOST}/admin/api/2026-10/web%2568ooks.json`)).kind).toBe('blocked');
    expect(sent).toEqual([]);
    expect(methods).toEqual([]);
    answer = { status: 200, body: '{"product":{"id":1}}' };
    expect((await c.get(`https://${HOST}/admin/api/2026-10/products/1.json`)).kind).toBe('ok');
    expect(sent).toHaveLength(1);
  });

  it('a GraphQL read of the subscriptions under a run\'s contract is refused before it is sent', async () => {
    const methods: string[] = [];
    const read = await client({ methods }).graphqlRead(ENDPOINT, { form: 'shopify_webhook_subscriptions' });
    expect(read.kind).toBe('blocked');
    expect(sent).toEqual([]);
    expect(methods).toEqual([]);
  });

  it('control: the instance\'s own grant for its subscriptions still lists them', async () => {
    answer = { status: 200, body: JSON.stringify({ data: { webhookSubscriptions: { nodes: [], pageInfo: { hasNextPage: false } } } }) };
    const read = await client({ contract: withShopifyWebhookSubscription(HOST, { phase: 'list' }) }).graphqlRead(ENDPOINT, { form: 'shopify_webhook_subscriptions' });
    expect(read.kind).toBe('ok');
    expect(sent).toHaveLength(1);
  });
});
