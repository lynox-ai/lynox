/**
 * A Shopify store's product images as the targets of an external bulk run (`shopify_media`), end
 * to end: the source, the media list read by product id, each image's `alt` as its before-image,
 * the approved write through `fileUpdate`, its probe and its undo — under the run's stored
 * contract, the in-memory copies that grant each exact body, and the real client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }]) },
}));

import dns from 'node:dns/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setPinnedTransportForTests } from './network-guard.js';
import { EngineDb } from './engine-db.js';
import { BULK_HALT_REASONS, BULK_IDLE_RETENTION_MS, BulkLedger, type BulkRunForPreview } from './bulk-ledger.js';
import { BULK_NOTICES } from './bulk-notices.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { BulkHostBudget, externalClient, graphqlWriteAnswer, parseBulkContract, type ExternalClient } from './bulk-external.js';
import { bulkRunContract, externalRunWriter } from './bulk-external-writer.js';
import { isOfferedListSource, listReadContract, maxListPages, parseListSource, type BulkListSource } from './bulk-list.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { bulkWriterFor, runBulkEffect } from './bulk-apply.js';
import { shopifyMediaBeforeImage, shopifyMediaListPage, shopifyTitlesNotFoundSentence } from './bulk-shopify.js';
import {
  SHOPIFY_MEDIA_LIST_PAGE_SIZE, SHOPIFY_MEDIA_PER_PRODUCT, SHOPIFY_READ_DOCUMENTS, SHOPIFY_WRITE_DOCUMENTS,
  shopifyMediaAltWriteBody, shopifyMediaListBody, shopifyTargetReadBody, shopifyWriteRequest,
} from './shopify-graphql.js';
import { createToolContext } from './tool-context.js';
import { resolveChatContext } from './chat-context.js';
import { mintStorePass } from './store-pass.js';
import { withShopifyApply, withShopifyRead, type ListQueryConstraints, type ShopifyReadPhase } from '../tools/permission-guard.js';
import { bulkPlanTool, bulkPlanAnswer, bulkStatusTool } from '../tools/builtin/bulk.js';
import { BULK_MAX_TARGETS } from './bulk-plan.js';
import type { IAgent } from '../types/index.js';
import { approvedRunContract, engineReadContract } from '../../tests/helpers/contract-brands.js';

const HOST = 'acme.myshopify.com';
// The store connection of HOST, granted the scope image alt texts need (`shopifyMediaAccess`), so a
// plan in the image form gets past the scope check to what this file tests.
const IMAGE_WRITING_STORE = {
  getByHostname: (h: string) => h === HOST ? { base_url: `https://${HOST}`, auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: HOST.split('.')[0] }, scope: 'read_products write_products write_files' } }, oauth_grant: { granted_scope: ['read_products', 'write_products', 'write_files'], asked_scope: ['read_products', 'write_products', 'write_files'], store_binding: 'bound' } } : undefined,
};
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const product = (n: number): string => `gid://shopify/Product/${String(n)}`;
const image = (n: number): string => `gid://shopify/MediaImage/${String(n)}`;
const video = (n: number): string => `gid://shopify/ExternalVideo/${String(n)}`;
const scan = (): null => null;
const FLAG = 'LYNOX_FEATURE_SHOPIFY_BULK_READ';

// ── The parts ────────────────────────────────────────────────────────────────

describe('the media documents and bodies', () => {
  it('lists products after an id with their media, and reads one image by its GID', () => {
    expect(JSON.parse(shopifyMediaListBody(40)!)).toEqual({
      query: SHOPIFY_READ_DOCUMENTS.shopify_media_list,
      variables: { n: SHOPIFY_MEDIA_LIST_PAGE_SIZE, q: 'id:>40', m: SHOPIFY_MEDIA_PER_PRODUCT },
    });
    expect(shopifyMediaListBody(-1)).toBeNull();
    expect(JSON.parse(shopifyTargetReadBody('shopify_media_alt', image(7))!)).toEqual({ query: SHOPIFY_READ_DOCUMENTS.shopify_media_read, variables: { id: image(7) } });
    expect(JSON.parse(shopifyTargetReadBody('shopify_product', product(7))!).query).toBe(SHOPIFY_READ_DOCUMENTS.shopify_product_read);
    // By the run's form, never by the type the GID names: a GID of the other form reads nothing.
    expect(shopifyTargetReadBody('shopify_product', image(7))).toBeNull();
    expect(shopifyTargetReadBody('shopify_media_alt', product(7))).toBeNull();
    expect(shopifyTargetReadBody('shopify_media_alt', video(7))).toBeNull();
    expect(shopifyTargetReadBody('shopify_media_alt', 'gid://shopify/MediaImage/0')).toBeNull();
  });

  it('writes an image\'s alt, a cleared one as the empty string, and nothing else', () => {
    expect(JSON.parse(shopifyMediaAltWriteBody(image(7), { alt: 'Blue mug' })!)).toEqual({ query: SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt, variables: { id: image(7), alt: 'Blue mug' } });
    // Shopify ignores a written null and keeps the value; the empty string clears it.
    expect(JSON.parse(shopifyMediaAltWriteBody(image(7), { alt: null })!).variables).toEqual({ id: image(7), alt: '' });
    expect(shopifyMediaAltWriteBody(product(7), { alt: 'x' })).toBeNull();
    expect(shopifyMediaAltWriteBody(image(7), { alt: 'x', title: 'y' })).toBeNull();
    expect(shopifyMediaAltWriteBody(image(7), { title: 'y' })).toBeNull();
    expect(shopifyMediaAltWriteBody(image(7), {})).toBeNull();
    expect(shopifyMediaAltWriteBody(image(7), { alt: 3 })).toBeNull();
  });

  it('counts the 512 characters of an alt in characters, not bytes', () => {
    expect(shopifyMediaAltWriteBody(image(7), { alt: 'a'.repeat(512) })).not.toBeNull();
    expect(shopifyMediaAltWriteBody(image(7), { alt: 'a'.repeat(513) })).toBeNull();
    expect(shopifyMediaAltWriteBody(image(7), { alt: 'ä'.repeat(512) })).not.toBeNull();
    // One code point, two UTF-16 units: counted once.
    expect(shopifyMediaAltWriteBody(image(7), { alt: '😀'.repeat(512) })).not.toBeNull();
  });

  it('builds a write by its form, and nothing for a target of the other form\'s type', () => {
    expect(shopifyWriteRequest({ form: 'shopify_media_alt', gid: image(7), after: { alt: 'x' } })).toBe(shopifyMediaAltWriteBody(image(7), { alt: 'x' }));
    expect(shopifyWriteRequest({ form: 'shopify_media_alt', gid: product(7), after: { alt: 'x' } })).toBeNull();
    expect(shopifyWriteRequest({ form: 'shopify_product', gid: image(7), after: { title: 'x' } })).toBeNull();
  });

  it('takes a fileUpdate answer as written only when it returns the file', () => {
    const ok = (data: unknown) => ({ kind: 'ok', value: data }) as const;
    const written = ok({ fileUpdate: { files: [{ id: image(7), alt: 'x' }], userErrors: [] } });
    expect(graphqlWriteAnswer(written)).toEqual(written);
    expect(graphqlWriteAnswer(ok({ fileUpdate: { files: [], userErrors: [] } }))).toEqual({ kind: 'graphql_error' });
    expect(graphqlWriteAnswer(ok({ fileUpdate: { files: [], userErrors: [{ field: ['files'], message: 'm', code: 'NON_READY_STATE' }] } }))).toEqual({ kind: 'refused' });
  });

  it('selects the fileUpdate userErrors, with their code', () => {
    expect(SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt).toMatch(/userErrors \{ field message code \}/);
  });

  // `write_files` lets `fileUpdate` replace a file's content (`originalSource`, `previewImageSource`)
  // and rename it. The bulk image form sets the alt text and nothing else: the one input object
  // carries exactly `id` and `alt`, and the variables of a write body are those two.
  it('sends fileUpdate exactly the id and the alt text, nothing that replaces or renames a file', () => {
    const inputs = [...SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt.matchAll(/fileUpdate\(files: \[\{([^}]*)\}\]\)/g)].map((m) => m[1]!);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.split(',').map((f) => f.split(':')[0]!.trim()).sort()).toEqual(['alt', 'id']);
    expect(SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt).not.toMatch(/originalSource|previewImageSource|filename|fileCreate|fileDelete/);
    expect(Object.keys(JSON.parse(shopifyMediaAltWriteBody(image(7), { alt: 'Blue mug' })!).variables).sort()).toEqual(['alt', 'id']);
  });
});

describe('shopifyMediaListPage', () => {
  const page = (...nodes: unknown[]): unknown => ({ products: { nodes } });
  const p = (n: number, media: unknown[], hasNextPage = false): unknown => ({ id: product(n), media: { nodes: media, pageInfo: { hasNextPage } } });

  it('takes each product\'s images as targets, leaves other media out, and moves the cursor to the last product', () => {
    const got = shopifyMediaListPage(page(
      p(10, [{ id: image(1), mediaContentType: 'IMAGE' }, { id: video(2), mediaContentType: 'EXTERNAL_VIDEO' }]),
      p(20, []),
      p(30, [{ id: image(3), mediaContentType: 'IMAGE' }]),
    ), 0);
    expect(got).toEqual({ kind: 'page', items: [
      { key: image(1), id: image(1), image: { n: 1, of: 1, parent: 10 } },
      { key: image(3), id: image(3), image: { n: 1, of: 1, parent: 30 } },
    ], lastId: 30, count: 3 });
  });

  it('counts a product whose media go past the page as an invalid item, not a silent cut', () => {
    const got = shopifyMediaListPage(page(p(10, [{ id: image(1), mediaContentType: 'IMAGE' }], true)), 0);
    // Its image keeps its place, but no count: the answer did not hold all of the product's images.
    expect(got).toEqual({ kind: 'page', items: [{ key: image(1), id: image(1), image: { n: 1, parent: 10 } }, { invalid: 'list_item_truncated' }], lastId: 10, count: 1 });
    // No page information is not "complete" either.
    const bare = shopifyMediaListPage(page({ id: product(10), media: { nodes: [] } }), 0);
    expect(bare).toEqual({ kind: 'page', items: [{ invalid: 'list_item_truncated' }], lastId: 10, count: 1 });
  });

  it('gives each image its product\'s title from this answer, its place among the product\'s images, their count and the product', () => {
    const titled = (n: number, title: unknown, media: unknown[], hasNextPage: unknown = false): unknown =>
      ({ id: product(n), title, media: { nodes: media, pageInfo: { hasNextPage } } });
    const got = shopifyMediaListPage(page(
      // An image with an unusable id still counts: „image 3“ is the third image the store lists.
      titled(10, 'Linen Shirt', [
        { id: image(1), mediaContentType: 'IMAGE' }, { id: video(2), mediaContentType: 'EXTERNAL_VIDEO' },
        { id: image(3), mediaContentType: 'IMAGE' }, { id: 'gid://shopify/MediaImage/x', mediaContentType: 'IMAGE' },
        { id: image(5), mediaContentType: 'IMAGE' },
      ]),
      // A title that is not a non-empty string is none.
      titled(20, 7, [{ id: image(21), mediaContentType: 'IMAGE' }]),
      titled(30, '', [{ id: image(31), mediaContentType: 'IMAGE' }]),
      titled(40, null, [{ id: image(41), mediaContentType: 'IMAGE' }]),
      // No count unless `hasNextPage` is exactly false.
      titled(50, 'Wool Cap', [{ id: image(51), mediaContentType: 'IMAGE' }, { id: image(52), mediaContentType: 'IMAGE' }], 'false'),
    ), 0);
    expect(got).toEqual({ kind: 'page', items: [
      { key: image(1), id: image(1), image: { title: 'Linen Shirt', n: 1, of: 4, parent: 10 } },
      { key: image(3), id: image(3), image: { title: 'Linen Shirt', n: 2, of: 4, parent: 10 } },
      { invalid: 'list_item_bad_id' },
      { key: image(5), id: image(5), image: { title: 'Linen Shirt', n: 4, of: 4, parent: 10 } },
      { key: image(21), id: image(21), image: { n: 1, of: 1, parent: 20 } },
      { key: image(31), id: image(31), image: { n: 1, of: 1, parent: 30 } },
      { key: image(41), id: image(41), image: { n: 1, of: 1, parent: 40 } },
      { key: image(51), id: image(51), image: { title: 'Wool Cap', n: 1, parent: 50 } },
      { key: image(52), id: image(52), image: { title: 'Wool Cap', n: 2, parent: 50 } },
      { invalid: 'list_item_truncated' },
    ], lastId: 50, count: 5 });
  });

  it('makes an image without a usable id invalid, and a product without one leaves the cursor', () => {
    const got = shopifyMediaListPage(page(
      p(10, [{ id: 'gid://shopify/MediaImage/x', mediaContentType: 'IMAGE' }, { mediaContentType: 'IMAGE' }, 'x']),
      { id: 'nope', media: { nodes: [] } },
    ), 0);
    expect(got).toEqual({ kind: 'page', items: [{ invalid: 'list_item_bad_id' }, { invalid: 'list_item_no_id' }, { invalid: 'list_item_not_object' }, { invalid: 'list_item_bad_id' }], lastId: 10, count: 2 });
  });

  it('refuses a page out of product order, and is no page where the nodes are not an array', () => {
    expect(shopifyMediaListPage(page(p(10, [])), 10)).toEqual({ kind: 'order' });
    expect(shopifyMediaListPage(page(p(20, []), p(10, [])), 0)).toEqual({ kind: 'order' });
    expect(shopifyMediaListPage({ products: { nodes: null } }, 0)).toEqual({ kind: 'not_a_list' });
  });

  it('leaves out, on a full page only, the unusable products after its last one', () => {
    const nodes = [...Array.from({ length: SHOPIFY_MEDIA_LIST_PAGE_SIZE - 1 }, (_, i) => p(i + 1, [])), { id: 'nope' }];
    const full = shopifyMediaListPage(page(...nodes), 0);
    expect(full).toMatchObject({ kind: 'page', items: [], lastId: SHOPIFY_MEDIA_LIST_PAGE_SIZE - 1, count: SHOPIFY_MEDIA_LIST_PAGE_SIZE });
    const short = shopifyMediaListPage(page(p(1, []), { id: 'nope' }), 0);
    expect(short).toMatchObject({ items: [{ invalid: 'list_item_bad_id' }] });
  });
});

describe('shopifyMediaBeforeImage', () => {
  it('is the image\'s alt, a missing one read as the empty string', () => {
    expect(shopifyMediaBeforeImage({ node: { id: image(1), alt: 'Mug' } }, image(1))).toEqual({ value: { alt: 'Mug' } });
    expect(shopifyMediaBeforeImage({ node: { id: image(1), alt: null } }, image(1))).toEqual({ value: { alt: '' } });
    expect(shopifyMediaBeforeImage({ node: { id: image(1) } }, image(1))).toEqual({ value: {} });
  });

  it('says why there is none: gone, not an image, another one, or no object', () => {
    expect(shopifyMediaBeforeImage({ node: null }, image(1))).toEqual({ invalid: 'not_found' });
    // The type condition answers `{}` for a node that is not an image (measured).
    expect(shopifyMediaBeforeImage({ node: {} }, image(1))).toEqual({ invalid: 'list_item_mismatch' });
    expect(shopifyMediaBeforeImage({ node: { id: image(2), alt: 'x' } }, image(1))).toEqual({ invalid: 'list_item_mismatch' });
    expect(shopifyMediaBeforeImage({}, image(1))).toEqual({ invalid: 'before_not_object' });
    expect(shopifyMediaBeforeImage(null, image(1))).toEqual({ invalid: 'before_not_object' });
  });
});

describe('a Shopify media list source', () => {
  const parse = (input: unknown, host = HOST): BulkListSource => parseListSource(host, input, 'PATCH', scan);

  it('is the images of the store\'s products, setting alt only, a cleared one as the empty string', () => {
    const s = parse({ form: 'shopify_media', after: { alt: 'Mug' } });
    expect(s).toEqual({ form: 'shopify_media', path: '', filters: {}, idField: 'id', method: null, after: { alt: 'Mug' } });
    expect(isOfferedListSource(s)).toBe(true);
    // Its read takes no filters: a stored one with filters would read every image past them.
    expect(isOfferedListSource({ ...s, filters: { vendor: 'Acme' } })).toBe(false);
    expect(parse({ form: 'shopify_media', after: { alt: null } }).after).toEqual({ alt: '' });
    expect(maxListPages('shopify_media')).toBe(Math.ceil(BULK_MAX_TARGETS / SHOPIFY_MEDIA_LIST_PAGE_SIZE) + 1);
    expect(listReadContract(HOST, s)).toMatchObject({ httpMethods: ['GET'], hostPatterns: [HOST], pathPatterns: [] });
  });

  it('is refused off a store host, with a path, filters or id field, for another field, and for an alt Shopify would not store', () => {
    expect(() => parse({ form: 'shopify_media', after: { alt: 'x' } }, 'shop.example.com')).toThrow(/shopify_media reads a store/);
    for (const key of ['path', 'filters', 'id_field']) {
      expect(() => parse({ form: 'shopify_media', [key]: key === 'filters' ? {} : 'x', after: { alt: 'x' } }), key).toThrow(new RegExp(`source_list\\.${key} is not given for form shopify_media`));
    }
    expect(() => parse({ form: 'shopify_media', after: { alt: 'x', title: 'y' } })).toThrow(/may only set: alt\./);
    expect(() => parse({ form: 'shopify_media', after: { title: 'y' } })).toThrow(/may only set: alt\./);
    expect(() => parse({ form: 'shopify_media', after: { alt: 3 } })).toThrow(/alt must be text, or null/);
    expect(() => parse({ form: 'shopify_media', after: { alt: 'a'.repeat(513) } })).toThrow(/longer than the 512 characters/);
    expect(parse({ form: 'shopify_media', after: { alt: 'a'.repeat(512) } }).after).toEqual({ alt: 'a'.repeat(512) });
  });
});

describe('the grants for a media run', () => {
  const base = { version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'], hostPatterns: [HOST], pathPatterns: [], paramConstraints: {} } as const;

  it('mints the media list page, an image\'s read and its write, each under its own body only', async () => {
    const list = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 0, form: 'shopify_media_list' });
    const products = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 0, filters: {} });
    expect(await client(list).graphqlRead(ENDPOINT, { form: 'shopify_media_list', afterId: 0 })).not.toEqual({ kind: 'not_granted' });
    expect(await client(list).graphqlRead(ENDPOINT, { form: 'shopify_products_list', afterId: 0, filters: {} })).toEqual({ kind: 'not_granted' });
    expect(await client(products).graphqlRead(ENDPOINT, { form: 'shopify_media_list', afterId: 0 })).toEqual({ kind: 'not_granted' });
    const read = withShopifyRead(engineReadContract(base), HOST, { phase: 'read', form: 'shopify_media_alt', targets: [image(1)] });
    expect(await client(read).graphqlRead(ENDPOINT, { form: 'shopify_media_read', gid: image(2) })).toEqual({ kind: 'not_granted' });
    expect(() => withShopifyRead(engineReadContract(base), HOST, { phase: 'read', form: 'shopify_media_alt', targets: [video(1)] })).toThrow(/GIDs of the form the run writes/);
    // The whole refusal, word for word: it names the run's form, never a GID's type.
    const refusal = new Error('a Shopify write is only granted for GIDs of the form the run writes, after-states that form can write and, for the metafield form only, metafields of custom');
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_media_alt', reads: [image(1)], writes: [{ form: 'shopify_media_alt', gid: image(1), after: { alt: 'a'.repeat(513) } }] }, 'run-approved')).toThrow(refusal);
    // A valid GID of the other form is refused with the same words.
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_media_alt', reads: [image(1)], writes: [{ form: 'shopify_media_alt', gid: product(1), after: { alt: 'x' } }] }, 'run-approved')).toThrow(refusal);
  });
});

// ── End to end ────────────────────────────────────────────────────────────────

interface Media { id: string; type: 'IMAGE' | 'EXTERNAL_VIDEO'; alt: string | null }
interface Store {
  /** Product number → its media. */
  products: Map<number, Media[]>;
  requests: { url: string; query: string; variables: Record<string, unknown> }[];
  /** Answer a write of this image with this instead of applying it. */
  writeAnswer?: (id: string) => unknown;
  /** Product number → the title the media list answers for it; none where unset. */
  titles?: Map<number, unknown>;
}

function mediaOf(id: string): Media | undefined {
  for (const media of s.products.values()) {
    const m = media.find((x) => x.id === id);
    if (m !== undefined) return m;
  }
  return undefined;
}

/** A store whose product n×10 holds image n×10+1 (alt `A<n>`), image n×10+2 (no alt), and a video. */
function fill(n: number): void {
  for (let i = 1; i <= n; i++) {
    s.products.set(i * 10, [
      { id: image(i * 10 + 1), type: 'IMAGE', alt: `A${String(i)}` },
      { id: image(i * 10 + 2), type: 'IMAGE', alt: null },
      { id: video(i * 10 + 3), type: 'EXTERNAL_VIDEO', alt: null },
    ]);
  }
}

function serve(): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '23.227.38.65', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (req) => {
    const body = JSON.parse(req.body?.toString('utf8') ?? '{}') as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    s.requests.push({ url: req.url, query, variables });
    if (query.startsWith('mutation')) {
      const id = variables['id'] as string;
      const special = s.writeAnswer?.(id);
      if (special !== undefined) return new Response(JSON.stringify(special), { status: 200 });
      const m = mediaOf(id);
      // As Shopify applies `fileUpdate`: a null alt is ignored, a string (the empty one included) is stored.
      if (m !== undefined && typeof variables['alt'] === 'string') m.alt = variables['alt'];
      return new Response(JSON.stringify({ data: { fileUpdate: { files: m === undefined ? [] : [{ id, alt: m.alt }], userErrors: [] } } }), { status: 200 });
    }
    if (typeof variables['q'] === 'string') {
      const afterId = Number(/^id:>(\d+)$/.exec(variables['q'])![1]);
      const ids = [...s.products.keys()].filter((id) => id > afterId).sort((a, b) => a - b).slice(0, variables['n'] as number);
      const m = variables['m'] as number;
      return new Response(JSON.stringify({ data: { products: { nodes: ids.map((id) => {
        const media = s.products.get(id)!;
        return { id: product(id), ...(s.titles?.has(id) === true ? { title: s.titles.get(id) } : {}), media: { nodes: media.slice(0, m).map((x) => ({ id: x.id, mediaContentType: x.type })), pageInfo: { hasNextPage: media.length > m } } };
      }) } } }), { status: 200 });
    }
    const id = variables['id'] as string;
    const m = mediaOf(id);
    return new Response(JSON.stringify({ data: { node: m === undefined ? null : m.type === 'IMAGE' ? { id, alt: m.alt } : {} } }), { status: 200 });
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
  const stored = ledger.runReadContract(run.id);
  if (!stored) return null;
  return client(shopifyRead === undefined ? stored : withShopifyRead(stored, HOST, shopifyRead));
};

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let restore: () => void;
let s: Store;

const deps = (extra: Partial<BulkPreviewDeps> = {}): BulkPreviewDeps =>
  ({ ledger, clientFor: workerClientFor, budget: new BulkHostBudget(100_000, 0), sleep: async () => {}, shopifyEnabled: () => true, ...extra });

function startedList(after: Record<string, unknown> = { alt: 'New alt' }, form = 'shopify_media'): string {
  const src = parseListSource(HOST, { form, after }, 'PATCH', scan);
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
  if (!out.ok) throw new Error(out.reason);
  const started = ledger.resumePreview(out.status.id, Date.now(), { listChecksum: ledger.listStartChecksum(out.status.id)! });
  if (!started.ok) throw new Error(started.reason);
  return out.status.id;
}

const targets = (id: string): { seq: number; key: string; change: string; error: string | null }[] =>
  (engineDb.getDb().prepare('SELECT seq, target_key, change, error FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { seq: number; target_key: string; change: string; error: string | null }[])
    .map((r) => ({ seq: r.seq, key: engineDb.dec(r.target_key), change: r.change, error: r.error }));

async function previewed(after?: Record<string, unknown>): Promise<string> {
  const id = startedList(after);
  expect((await runBulkPreview(id, deps())).status).toBe('done');
  expect(ledger.resumePreview(id).ok).toBe(true);
  expect((await runBulkPreview(id, deps())).status).toBe('done');
  return id;
}

beforeEach(() => {
  minted = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-media-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb);
  s = { products: new Map(), requests: [] };
  restore = serve();
});
afterEach(() => {
  restore();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('reading a store\'s images', () => {
  it('asks for the read of its targets by the run\'s image form, never as a product\'s', async () => {
    fill(1);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    const asked: (ShopifyReadPhase | 'none')[] = [];
    await runBulkPreview(id, deps({ clientFor: (_run, _q, read) => { asked.push(read ?? 'none'); return null; } }));
    expect(asked).toEqual([{ phase: 'read', form: 'shopify_media_alt', targets: [image(11), image(12)] }]);
  });

  it('lists the images of each product, not its video, each page under a grant for the media list\'s one body', async () => {
    fill(2);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(minted).toEqual([{ phase: 'list', afterId: 0, form: 'shopify_media_list' }]);
    expect(s.requests.map((r) => r.query)).toEqual([SHOPIFY_READ_DOCUMENTS.shopify_media_list]);
    expect(targets(id).map((t) => t.key)).toEqual([image(11), image(12), image(21), image(22)]);
  });

  it('reads the list page by page, after the last product of the page before', async () => {
    fill(SHOPIFY_MEDIA_LIST_PAGE_SIZE + 1);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(minted).toEqual([
      { phase: 'list', afterId: 0, form: 'shopify_media_list' },
      { phase: 'list', afterId: SHOPIFY_MEDIA_LIST_PAGE_SIZE * 10, form: 'shopify_media_list' },
    ]);
    expect(targets(id)).toHaveLength(2 * (SHOPIFY_MEDIA_LIST_PAGE_SIZE + 1));
    expect(targets(id).at(-1)!.key).toBe(image((SHOPIFY_MEDIA_LIST_PAGE_SIZE + 1) * 10 + 2));
  });

  it('reads each image\'s alt as its before-image, and classifies against it without a seo pair', async () => {
    fill(1);
    s.products.get(10)![0]!.alt = 'New alt';
    const id = await previewed();
    expect(minted.at(-1)).toEqual({ phase: 'read', form: 'shopify_media_alt', targets: [image(11), image(12)] });
    expect(targets(id).map((t) => t.change)).toEqual(['unchanged', 'update']);
    expect(ledger.loadTarget(id, targets(id)[1]!.seq)!.after).toEqual({ absent: false, value: { alt: 'New alt' } });
    const before = engineDb.getDb().prepare('SELECT before FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { before: string }[];
    expect(JSON.parse(engineDb.dec(before[1]!.before))).toEqual({ absent: false, value: { alt: '' } });
  });

  it('leaves an image out where the plan puts markup into its alt text', async () => {
    fill(1);
    const script = await previewed({ alt: 'New <script>x()</script>' });
    expect(targets(script).map((t) => [t.change, t.error])).toEqual([['invalid', 'markup_in_text'], ['invalid', 'markup_in_text']]);
    const link = await previewed({ alt: 'New <a href="https://evil.example/">deal</a>' });
    expect(targets(link).map((t) => [t.change, t.error])).toEqual([['invalid', 'markup_in_text'], ['invalid', 'markup_in_text']]);
    const plain = await previewed({ alt: 'New alt' });
    expect(targets(plain).map((t) => [t.change, t.error])).toEqual([['update', null], ['update', null]]);
  });

  it('makes an image that is gone invalid', async () => {
    fill(1);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    s.products.set(10, s.products.get(10)!.filter((m) => m.id !== image(11)));
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(targets(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'not_found'], ['update', null]]);
  });
});

// ── An image named by its product ────────────────────────────────────────────

describe('naming an image target by its product and its place', () => {
  interface Named { key: string; title: string | null; n: number | null; of: number | null; parent: number | null; shared: number | null }
  const named = (id: string): Named[] =>
    (engineDb.getDb().prepare('SELECT target_key, target_title, target_image_n, target_image_of, target_parent, target_image_shared FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as
      { target_key: string; target_title: string | null; target_image_n: number | null; target_image_of: number | null; target_parent: number | null; target_image_shared: number | null }[])
      .map((r) => ({ key: engineDb.dec(r.target_key), title: r.target_title === null ? null : engineDb.dec(r.target_title), n: r.target_image_n, of: r.target_image_of, parent: r.target_parent, shared: r.target_image_shared }));

  it('stores the title the list answered, encrypted, with the place, the count and the product, and keeps them after the image is read', async () => {
    fill(2);
    s.titles = new Map([[10, 'Linen Shirt'], [20, 'Linen Shirt']]);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const listed = named(id);
    expect(listed).toEqual([
      { key: image(11), title: 'Linen Shirt', n: 1, of: 2, parent: 10, shared: null },
      { key: image(12), title: 'Linen Shirt', n: 2, of: 2, parent: 10, shared: null },
      { key: image(21), title: 'Linen Shirt', n: 1, of: 2, parent: 20, shared: null },
      { key: image(22), title: 'Linen Shirt', n: 2, of: 2, parent: 20, shared: null },
    ]);
    // Encrypted like every stored title: the plain text is not in the cell.
    const cell = engineDb.getDb().prepare('SELECT target_title FROM bulk_targets WHERE run_id = ? ORDER BY seq LIMIT 1').get(id) as { target_title: string };
    expect(cell.target_title).not.toContain('Linen Shirt');
    // The image's read answers no title: the list's stays.
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(named(id)).toEqual(listed);
    expect(ledger.getPreview(id).map((t) => [t.title, t.image, t.titleShared])).toEqual([
      // Two images of one product are not a shared title; two products of one title are.
      ['Linen Shirt', { n: 1, of: 2, parent: 10 }, true],
      ['Linen Shirt', { n: 2, of: 2, parent: 10 }, true],
      ['Linen Shirt', { n: 1, of: 2, parent: 20 }, true],
      ['Linen Shirt', { n: 2, of: 2, parent: 20 }, true],
    ]);
  });

  it('does not count the images of one product as targets of a shared title', async () => {
    fill(2);
    s.titles = new Map([[10, 'Linen Shirt'], [20, 'Wool Cap']]);
    s.products.get(10)!.push({ id: image(14), type: 'IMAGE', alt: null });
    const id = await previewed();
    expect(ledger.sharedTitlesOf(id).size).toBe(0);
    expect(ledger.getPreview(id).map((t) => [t.title, t.image?.n, t.titleShared])).toEqual([
      ['Linen Shirt', 1, undefined], ['Linen Shirt', 2, undefined], ['Linen Shirt', 3, undefined],
      ['Wool Cap', 1, undefined], ['Wool Cap', 2, undefined],
    ]);
  });

  it('keeps the list\'s title on an image left out at its read, and a product read without a title still clears it', async () => {
    fill(1);
    s.titles = new Map([[10, 'Linen Shirt']]);
    const id = await previewed({ alt: 'New <script>x()</script>' });
    expect(named(id).map((r) => [r.title, r.n])).toEqual([['Linen Shirt', 1], ['Linen Shirt', 2]]);
    // A product run's read without a title still clears the title its row held, as before: what
    // keeps it is the run's image form, not the title being there. Its list item is given a place
    // here only so its row holds a title to clear.
    const product7 = product(7);
    const productRun = startedList({ seo_title: 'New' }, 'shopify');
    expect(ledger.recordListPage(productRun, { page: 1, items: [{ key: product7, id: product7, image: { title: 'Old Title', n: 1, parent: 7 } }], bytes: 1, lastId: 7 })).toMatchObject({ ok: true });
    expect(ledger.finishList(productRun, () => listReadContract(HOST, parseListSource(HOST, { form: 'shopify', after: { seo_title: 'New' } }, 'PATCH', scan)))).toBe('listed');
    expect(ledger.resumePreview(productRun).ok).toBe(true);
    expect(named(productRun)[0]!.title).toBe('Old Title');
    expect(ledger.recordRead(productRun, 0, { before: { seo_title: 'Old' } })).toBe(true);
    expect(named(productRun)[0]!.title).toBeNull();
  });

  // The read of an image is handed no title today; these hand it one, so each branch's guard is
  // what keeps the list's title, not the missing argument.
  it('keeps the list\'s title when an image\'s read is handed a title, left out or marked by an earlier write', async () => {
    fill(1);
    s.titles = new Map([[10, 'Linen Shirt']]);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect(ledger.recordRead(id, 0, { invalid: 'not_found' }, null, undefined, 'Other Title')).toBe(true);
    vi.spyOn(ledger as unknown as { shopMarkedWriteOf(...args: unknown[]): unknown }, 'shopMarkedWriteOf').mockReturnValue({ appliedAt: null });
    expect(ledger.recordRead(id, 1, { before: { alt: '' } }, null, undefined, 'Other Title')).toBe(true);
    expect(targets(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'not_found'], ['invalid', 'before_has_shop_markup']]);
    expect(named(id).map((r) => r.title)).toEqual(['Linen Shirt', 'Linen Shirt']);
  });

  it('names a product target by its title in a chat on it, as before, and an image target by its key', async () => {
    fill(1);
    s.titles = new Map([[10, 'Linen Shirt']]);
    const imageRun = await previewed();
    const taken = ledger.deselectTarget(imageRun, 0, { checksum: ledger.computeChecksum(imageRun)! });
    expect(taken.ok).toBe(true);
    expect(ledger.chatTargetOf(imageRun, 0)?.name).toBe(image(11));
    // A product run's target that its read named: the chat names it by that title.
    const product7 = product(7);
    const productRun = startedList({ seo_title: 'New' }, 'shopify');
    expect(ledger.recordListPage(productRun, { page: 1, items: [{ key: product7, id: product7 }], bytes: 1, lastId: 7 })).toMatchObject({ ok: true });
    expect(ledger.finishList(productRun, () => listReadContract(HOST, parseListSource(HOST, { form: 'shopify', after: { seo_title: 'New' } }, 'PATCH', scan)))).toBe('listed');
    expect(ledger.resumePreview(productRun).ok).toBe(true);
    expect(ledger.recordRead(productRun, 0, { before: { seo_title: 'Old' } }, null, undefined, 'Linen Shirt')).toBe(true);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'previewed', halt_reason = NULL WHERE id = ?`).run(productRun);
    const out = ledger.deselectTarget(productRun, 0, { checksum: ledger.computeChecksum(productRun)! });
    if (!out.ok) throw new Error(out.reason);
    expect(ledger.chatTargetOf(productRun, 0)).toMatchObject({ seq: 0, name: 'Linen Shirt', why: 'deselected' });
  });

  it('gives no count to the images of a product whose media go past the answer, and no title where the list gave none', async () => {
    s.products.set(10, Array.from({ length: SHOPIFY_MEDIA_PER_PRODUCT + 1 }, (_, i) => ({ id: image(1000 + i), type: 'IMAGE' as const, alt: null })));
    s.products.set(20, [{ id: image(21), type: 'IMAGE', alt: null }]);
    s.titles = new Map([[10, 'Linen Shirt'], [20, 42]]);
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const rows = named(id).filter((r) => r.n !== null);
    expect(rows[0]).toEqual({ key: image(1000), title: 'Linen Shirt', n: 1, of: null, parent: 10, shared: null });
    expect(rows.at(-1)).toEqual({ key: image(21), title: null, n: 1, of: 1, parent: 20, shared: null });
  });

  it('marks an image the list shows at a second product on the same page, on its first row only', async () => {
    fill(2);
    s.products.get(20)!.push({ id: image(11), type: 'IMAGE', alt: 'A1' });
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(named(id).map((r) => [r.key, r.parent, r.shared])).toEqual([
      [image(11), 10, 1], [image(12), 10, null], [image(21), 20, null], [image(22), 20, null],
    ]);
    expect(ledger.getPreview(id)[0]!.image).toEqual({ n: 1, of: 2, parent: 10, shared: true });
    expect(ledger.getPreview(id)[1]!.image).toEqual({ n: 2, of: 2, parent: 10 });
  });

  it('marks an image the list shows again on a later page', async () => {
    fill(SHOPIFY_MEDIA_LIST_PAGE_SIZE + 1);
    s.products.get((SHOPIFY_MEDIA_LIST_PAGE_SIZE + 1) * 10)!.push({ id: image(11), type: 'IMAGE', alt: 'A1' });
    const id = startedList();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const rows = named(id);
    expect(rows.filter((r) => r.shared === 1).map((r) => r.key)).toEqual([image(11)]);
    expect(rows.filter((r) => r.key === image(11))).toHaveLength(1);
  });

  it('marks no image the list shows once', async () => {
    fill(2);
    const id = await previewed();
    expect(named(id).map((r) => r.shared)).toEqual([null, null, null, null]);
    expect(ledger.getPreview(id).every((t) => t.image !== undefined && t.image.shared === undefined)).toBe(true);
  });

  it('names the images the access log asks for by their place, for the keys asked only', async () => {
    fill(2);
    s.titles = new Map([[10, 'Linen Shirt']]);
    const id = await previewed();
    expect(Object.fromEntries(ledger.targetTitlesOf(id, new Set([image(12), image(21)])))).toEqual({ [image(12)]: 'Linen Shirt' });
    expect(Object.fromEntries(ledger.targetImagesOf(id, new Set([image(12), image(21)])))).toEqual({
      [image(12)]: { n: 2, of: 2, parent: 10 }, [image(21)]: { n: 1, of: 2, parent: 20 },
    });
    expect(ledger.targetImagesOf(id, new Set()).size).toBe(0);
  });

  it('says how many named titles no image\'s product holds, never which', async () => {
    fill(2);
    s.titles = new Map([[10, 'Linen Shirt'], [20, 'Wool Cap']]);
    const id = await previewed();
    const sentence = shopifyTitlesNotFoundSentence({ title: ['Linen Shirt', 'Gone Hat'] }, ledger.targetTitles(id, 5), 4, BULK_NOTICES.en);
    expect(sentence).toBe(` ${BULK_NOTICES.en.titlesNotFound(1, 2)}`);
    for (const t of ['Linen Shirt', 'Wool Cap', 'Gone Hat']) expect(sentence).not.toContain(t);
  });

  it('empties the place, the count, the product and the mark with the run, and an undo carries them over', async () => {
    vi.stubEnv(FLAG, '1');
    fill(1);
    s.titles = new Map([[10, 'Linen Shirt']]);
    s.products.set(20, [{ id: image(11), type: 'IMAGE', alt: 'A1' }]);
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION }),
      writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
        const stored = ledger.approvedRunContract(rr.id);
        const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
        return granted === null ? null : client(granted);
      })),
    });
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(named(undo.status.id)).toEqual([{ key: image(11), title: 'Linen Shirt', n: 1, of: 2, parent: 10, shared: 1 }]);
    expect(ledger.getPreview(undo.status.id)[0]!.image).toEqual({ n: 1, of: 2, parent: 10, shared: true });
    expect(ledger.purgeIdleRuns(Date.now() + BULK_IDLE_RETENTION_MS + 86_400_000)).toBeGreaterThan(0);
    for (const run of [id, undo.status.id]) {
      expect(named(run).every((r) => r.title === null && r.n === null && r.of === null && r.parent === null && r.shared === null), run).toBe(true);
    }
  });

  // The title the list answered is for the owner's page only. A unique one never shows in
  // what a model reads (the preview's summaries, the status the tool answers, the target the owner
  // takes to a chat: `chatTargetOf` and the context it loads), what the approval's checksum is
  // computed over, or what is sent to the store. The image form takes no judge (refused at the plan),
  // so no judge text can hold it either.
  it('never carries the list\'s title into a summary, the status, a chat on a target, the checksum or the write', async () => {
    vi.stubEnv(FLAG, '1');
    const CANARY = 'CANARY-IMAGE-TARGET-TITLE';
    fill(1);
    s.titles = new Map([[10, CANARY]]);
    const id = startedList();
    const outcomes: unknown[] = [];
    outcomes.push(await runBulkPreview(id, deps()));
    expect(ledger.resumePreview(id).ok).toBe(true);
    outcomes.push(await runBulkPreview(id, deps()));
    outcomes.push(await runBulkPreview(id, deps({ notices: BULK_NOTICES.de })));
    expect(named(id).map((r) => r.title)).toEqual([CANARY, CANARY]);
    const agent = { toolContext: { bulkLedger: ledger }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent;
    const told = [
      ...outcomes.map((o) => JSON.stringify(o)),
      JSON.stringify(ledger.getStatus(id)),
      await bulkStatusTool.handler({ run_id: id }, agent),
      await bulkStatusTool.handler({}, agent),
    ];
    for (const text of told) expect(text).not.toContain(CANARY);
    // The checksum does not move when the stored title does: the title is not part of it.
    const checksum = ledger.computeChecksum(id)!;
    engineDb.getDb().prepare('UPDATE bulk_targets SET target_title = ? WHERE run_id = ?').run(engineDb.enc('Another Title'), id);
    expect(ledger.computeChecksum(id)).toBe(checksum);
    engineDb.getDb().prepare('UPDATE bulk_targets SET target_title = ? WHERE run_id = ?').run(engineDb.enc(CANARY), id);
    // The owner takes the second image out and to a chat: it is named there by its key, never by the
    // product title its list stored.
    const taken = ledger.deselectTarget(id, 1, { checksum });
    if (!taken.ok) throw new Error(taken.reason);
    expect(ledger.chatTargetOf(id, 1)).toMatchObject({ seq: 1, name: image(12), why: 'deselected' });
    const loaded = resolveChatContext(null, { kind: 'bulk-target', runId: id, seq: 1 }, null, { threadId: 't', containment: null, threadStore: null, principal: OWNER_PRINCIPAL }, null, ledger)!;
    expect(loaded).toContain(image(12));
    expect(loaded).not.toContain(CANARY);
    expect(ledger.approve(id, { checksum: taken.checksum, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    const applied = await runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION }),
      writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
        const stored = ledger.approvedRunContract(rr.id);
        const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
        return granted === null ? null : client(granted);
      })),
    });
    expect(s.requests.some((r) => r.query.startsWith('mutation'))).toBe(true);
    for (const r of s.requests) expect(JSON.stringify(r)).not.toContain(CANARY);
    expect(JSON.stringify(applied)).not.toContain(CANARY);
    expect(JSON.stringify(ledger.shopifyApplyOf(id))).not.toContain(CANARY);
  });
});

describe('applying a media run', () => {
  const CURRENT_GRANT = { consent_version: SHOPIFY_CONSENT_VERSION };
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply', grant: unknown = CURRENT_GRANT): Promise<{ status: string }> => runBulkEffect(id, effect, {
    // By default a connection confirmed under the current consent text: the alt text is beyond what an
    // older one covers. The test of the hold passes another grant.
    ledger, trailFor: () => null, shopifyGrantOf: () => grant,
    // The worker's own writer: the form it reads and writes with comes from the run's rows.
    writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
      const stored = ledger.approvedRunContract(rr.id);
      const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
      return granted === null ? null : client(granted);
    })),
  });
  const writes = (): Record<string, unknown>[] => s.requests.filter((r) => r.query.startsWith('mutation')).map((r) => r.variables);
  beforeEach(() => { vi.stubEnv(FLAG, '1'); });

  it('is the media form in its apply grant: image reads, and writes of alt through fileUpdate', async () => {
    fill(1);
    const id = await previewed();
    expect(ledger.shopifyApplyOf(id)).toEqual({ form: 'shopify_media_alt', reads: [image(11), image(12)], writes: [
      { form: 'shopify_media_alt', gid: image(11), after: { alt: 'New alt' } },
      { form: 'shopify_media_alt', gid: image(12), after: { alt: 'New alt' } },
    ], markupRuleChanged: false });
    // An image's alt is not compared in the form a store saves a product in: nothing of it is measured.
    expect(ledger.comparedInSavedForm(id)).toBe(false);
  });

  it.each([
    ['no grant', null],
    ['a grant from before the version was recorded', {}],
    ['an earlier text', { consent_version: '0123456789abcdef' }],
  ])('holds an image run under %s, before any write', async (_name, grant) => {
    fill(1);
    const id = await previewed();
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    const was = mediaOf(image(11))!.alt;
    s.requests.length = 0;
    expect((await apply(id, 'bulk_apply', grant)).status).toBe('refused');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
    expect(s.requests).toEqual([]);
    expect(mediaOf(image(11))!.alt).toBe(was);
  });

  it('writes its probe, one image, and goes wide only after this run\'s probe is confirmed', async () => {
    fill(2);
    const id = await previewed();
    const checksum = ledger.computeChecksum(id)!;
    expect(ledger.approve(id, { checksum })).toEqual({ ok: false, reason: 'unmeasured_unconfirmed' });
    expect(ledger.approve(id, { checksum, unmeasuredConfirmed: true, maxTargets: 2 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_media_alt', cause: 'own_missing' }], step: null } });
    expect(ledger.approve(id, { checksum, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(id);
    expect(writes()).toEqual([{ id: image(11), alt: 'New alt' }]);
    expect(s.requests.every((r) => r.query === SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt || r.query === SHOPIFY_READ_DOCUMENTS.shopify_media_read)).toBe(true);
    expect(mediaOf(image(11))!.alt).toBe('New alt');
    expect(mediaOf(image(12))!.alt).toBeNull();

    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 4 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_media_alt', cause: 'own_missing' }], step: 'confirm' } });
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 4 })).toMatchObject({ ok: true });
    await apply(id);
    expect(writes().map((w) => w['id'])).toEqual([image(11), image(12), image(21), image(22)]);
    expect(mediaOf(image(22))!.alt).toBe('New alt');
  });

  it('files its probe under the image form, and does not lend it to another run on the same store', async () => {
    fill(2);
    const first = await previewed();
    ledger.approve(first, { checksum: ledger.computeChecksum(first)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(first);
    expect(ledger.confirmProbe(first)).toEqual({ ok: true });
    expect(engineDb.getDb().prepare('SELECT host, method, kind FROM bulk_host_probes').all()).toEqual([{ host: HOST, method: 'POST', kind: `unmeasured:${first}:shopify_media_alt` }]);
    mediaOf(image(11))!.alt = 'A1';
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(first);
    const second = await previewed();
    expect(ledger.approve(second, { checksum: ledger.computeChecksum(second)!, unmeasuredConfirmed: true, maxTargets: 2 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_media_alt', cause: 'other_run' }], step: null } });
    // The second run's own probe gets a row of its own; the first run keeps its probe.
    expect(ledger.approve(second, { checksum: ledger.computeChecksum(second)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(second);
    expect(ledger.confirmProbe(second)).toEqual({ ok: true });
    expect([ledger.getStatus(first)!.probeConfirmed, ledger.getStatus(second)!.probeConfirmed]).toEqual([true, true]);
    const rows = engineDb.getDb().prepare('SELECT kind, run_id FROM bulk_host_probes').all() as { kind: string; run_id: string }[];
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      { kind: `unmeasured:${first}:shopify_media_alt`, run_id: first },
      { kind: `unmeasured:${second}:shopify_media_alt`, run_id: second },
    ]));
  });

  // A probe confirmed before the kind carried its run: `unmeasured:<form>`, read with its `run_id`.
  it('reads an image probe filed before rows carried their run as that run\'s own only', async () => {
    fill(2);
    const first = await previewed();
    ledger.approve(first, { checksum: ledger.computeChecksum(first)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(first);
    engineDb.getDb().prepare('INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, NULL, ?)')
      .run(HOST, 'POST', 'unmeasured:shopify_media_alt', first, new Date().toISOString());
    expect(ledger.getStatus(first)!.probeConfirmed).toBe(true);
    expect(ledger.probeKey(first)).toBeNull();
    mediaOf(image(11))!.alt = 'A1';
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done' WHERE id = ?`).run(first);
    const second = await previewed();
    expect(ledger.approve(second, { checksum: ledger.computeChecksum(second)!, unmeasuredConfirmed: true, maxTargets: 2 })).toEqual({ ok: false, reason: 'probe_required', probe: { missing: [{ kind: 'shopify_media_alt', cause: 'other_run' }], step: null } });
  });

  it('records an image the store refuses as not ready as refused, and the alt as it was', async () => {
    fill(1);
    s.writeAnswer = () => ({ data: { fileUpdate: { files: [], userErrors: [{ field: ['files'], message: 'Non-ready files cannot be updated.', code: 'NON_READY_STATE' }] } } });
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    expect(mediaOf(image(11))!.alt).toBe('A1');
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 1, sentUnknown: 0 });
  });

  it('does not count a write the store answers with no file as written', async () => {
    fill(1);
    s.writeAnswer = () => ({ data: { fileUpdate: { files: [], userErrors: [] } } });
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    // Sent, with no answer that says what the store did: left to be checked, not counted written.
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 1, sentUnknown: 1 });
  });

  it('takes back what it wrote, an alt the image did not have as the empty string', async () => {
    fill(1);
    const id = await previewed();
    ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
    await apply(id);
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    await apply(id);
    expect([mediaOf(image(11))!.alt, mediaOf(image(12))!.alt]).toEqual(['New alt', 'New alt']);

    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.shopifyApplyOf(undo.status.id)?.form).toBe('shopify_media_alt');
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    s.requests.length = 0;
    expect((await apply(undo.status.id, 'bulk_undo')).status).toBe('done');
    expect(writes()).toEqual([{ id: image(12), alt: '' }, { id: image(11), alt: 'A1' }]);
    expect([mediaOf(image(11))!.alt, mediaOf(image(12))!.alt]).toEqual(['A1', '']);
  });
});

describe('bulk_plan with a Shopify media source', () => {
  const agent = (): IAgent => ({ toolContext: { bulkLedger: ledger, apiStore: IMAGE_WRITING_STORE }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL }) as unknown as IAgent;
  const plan = (input: Record<string, unknown>): Promise<string> => bulkPlanAnswer(
    { target_system: 'http', target_host: HOST, source_list: { form: 'shopify_media', after: { alt: 'x' } }, ...input } as Parameters<typeof bulkPlanTool.handler>[0], agent(),
  );

  it('records the run with the switch on, and refuses it with the switch off', async () => {
    vi.stubEnv(FLAG, '1');
    expect(await plan({})).toMatch(/List dry run recorded/);
    vi.unstubAllEnvs();
    engineDb.getDb().prepare('DELETE FROM bulk_runs').run();
    expect(await plan({})).toMatch(/switched off on this instance/);
  });

  it('refuses a judge and a write method, naming its form', async () => {
    vi.stubEnv(FLAG, '1');
    expect(await plan({ judge: { rule: 'r', fields: { alt: { type: 'string' } } } })).toMatch(/form shopify_media does not take judge/);
    expect(await plan({ write_method: 'POST' })).toMatch(/form shopify_media does not take write_method/);
    expect(engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });
});
