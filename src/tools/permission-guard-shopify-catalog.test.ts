import { describe, it, expect } from 'vitest';
import { contractGrants, withShopifyCatalogRead, withShopifyRead } from './permission-guard.js';
import { engineReadContract } from '../../tests/helpers/contract-brands.js';
import { SHOPIFY_CATALOG_SEARCH, SHOPIFY_READ_DOCUMENTS, shopifyCatalogListBody, shopifyListBody, shopifyReadRequest, shopifyShopLocalesReadBody, shopifyTranslationReadBodies, shopifyTranslationReadBody, shopifyTranslationTargetKey } from '../core/shopify-graphql.js';
import type { CapabilityContract } from '../types/capability-contract.js';

// The catalog read a chat's terms are matched against: one page's body, nothing more.

const HOST = 'my-store.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const base: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
  hostPatterns: [HOST], pathPatterns: ['/admin/api/2026-10/graphql.json'], paramConstraints: {},
};
const JSON_TYPE = { 'content-type': 'application/json' };
const catalog = withShopifyCatalogRead(HOST, 500);
const listing = withShopifyRead(engineReadContract(base), HOST, { phase: 'list', afterId: 500, filters: {} });
const CAT_500 = shopifyCatalogListBody(500)!;
const post = (contract: CapabilityContract, body: unknown, extra: Record<string, unknown> = {}): boolean =>
  contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: JSON_TYPE, body, ...extra }, contract);

describe('the catalog document', () => {
  it('asks for the rule\'s fields and the filter\'s, and nothing else', () => {
    expect(SHOPIFY_READ_DOCUMENTS.shopify_catalog_list).toBe(
      'query($n: Int!, $q: String!) { products(first: $n, sortKey: ID, query: $q) { nodes { id title productType vendor status isGiftCard onlineStoreUrl category { name } } pageInfo { hasNextPage } } }',
    );
    for (const field of ['descriptionHtml', 'description', 'tags', 'handle', 'seo', 'variants', 'metafield', 'media', 'endCursor', 'after']) {
      expect(SHOPIFY_READ_DOCUMENTS.shopify_catalog_list).not.toContain(field);
    }
  });

  it('binds a full page, the fixed search and the cursor, and builds nothing for a cursor that is not a safe integer', () => {
    expect(JSON.parse(CAT_500)).toEqual({
      query: SHOPIFY_READ_DOCUMENTS.shopify_catalog_list,
      variables: { n: 250, q: `${SHOPIFY_CATALOG_SEARCH} AND id:>500` },
    });
    expect(SHOPIFY_CATALOG_SEARCH).toBe('status:active AND published_status:published AND gift_card:false');
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, Infinity]) expect(shopifyCatalogListBody(bad)).toBeNull();
    expect(shopifyCatalogListBody(0)).not.toBeNull();
  });

  it('names its form and cursor in the trail row, and sends the body the grant holds', () => {
    expect(shopifyReadRequest({ form: 'shopify_catalog_list', afterId: 500 })).toEqual({ body: CAT_500, detail: 'shopify_catalog_list id:>500' });
    expect(shopifyReadRequest({ form: 'shopify_catalog_list', afterId: -3 })).toBeNull();
  });
});

describe('withShopifyCatalogRead', () => {
  it('grants that one page\'s body, byte for byte', () => {
    expect(post(catalog, CAT_500)).toBe(true);
  });

  it('refuses another cursor, another search, another selection and the same body read differently', () => {
    expect(post(catalog, shopifyCatalogListBody(499))).toBe(false);
    expect(post(catalog, shopifyCatalogListBody(501))).toBe(false);
    const doc = SHOPIFY_READ_DOCUMENTS.shopify_catalog_list;
    expect(post(catalog, JSON.stringify({ query: doc, variables: { n: 250, q: 'id:>500' } }))).toBe(false);
    expect(post(catalog, JSON.stringify({ query: doc, variables: { n: 250, q: `${SHOPIFY_CATALOG_SEARCH} AND id:>500 OR id:>0` } }))).toBe(false);
    expect(post(catalog, JSON.stringify({ query: doc, variables: { n: 251, q: `${SHOPIFY_CATALOG_SEARCH} AND id:>500` } }))).toBe(false);
    expect(post(catalog, JSON.stringify({ query: doc.replace('vendor', 'vendor descriptionHtml tags'), variables: { n: 250, q: `${SHOPIFY_CATALOG_SEARCH} AND id:>500` } }))).toBe(false);
    expect(post(catalog, JSON.parse(CAT_500))).toBe(false);
    expect(post(catalog, ` ${CAT_500}`)).toBe(false);
  });

  it('holds the catalog form to its phase, and the list form to its own', () => {
    expect(post(catalog, shopifyListBody(500, {}))).toBe(false);
    expect(post(listing, CAT_500)).toBe(false);
  });

  // A translation run's reads: the store's locales and one product in the run's one locale.
  const TARGETS = [shopifyTranslationTargetKey('gid://shopify/Product/101', 'fr', 'title')!];
  const translating = withShopifyRead(engineReadContract(base), HOST, { phase: 'translations', targets: TARGETS });

  it('grants no read of a translation run under the catalog phase', () => {
    expect(post(catalog, shopifyShopLocalesReadBody())).toBe(false);
    expect(post(catalog, shopifyTranslationReadBody('gid://shopify/Product/101', 'fr'))).toBe(false);
  });

  it('grants no catalog page under a translation run\'s phase', () => {
    for (const body of shopifyTranslationReadBodies(TARGETS)!) expect(post(translating, body)).toBe(true);
    for (const afterId of [0, 1, 500]) expect(post(translating, shopifyCatalogListBody(afterId))).toBe(false);
  });

  it('refuses a writing document, another verb and another address', () => {
    const write = JSON.stringify({ query: 'mutation($id: ID!) { productDelete(input: {id: $id}) { deletedProductId } }', variables: { id: 'gid://shopify/Product/1' } });
    expect(post(catalog, write)).toBe(false);
    expect(contractGrants('http_request', { method: 'PUT', url: ENDPOINT, headers: JSON_TYPE, body: CAT_500 }, catalog)).toBe(false);
    expect(post(catalog, CAT_500, { url: 'https://other.myshopify.com/admin/api/2026-10/graphql.json' })).toBe(false);
    expect(post(catalog, CAT_500, { url: `${ENDPOINT}?x=1` })).toBe(false);
  });

  it('mints nothing for a cursor that is not a safe integer, nor on a host that is not a store\'s', () => {
    expect(() => withShopifyCatalogRead(HOST, -1)).toThrow();
    expect(() => withShopifyCatalogRead(HOST, 0.5)).toThrow();
    expect(() => withShopifyCatalogRead('example.com', 0)).toThrow();
  });

  // The catalog page is read only on the contract the guard builds for it: a run's read contract,
  // or one whose field says reviewed, is refused for the catalog phase.
  it('grants no catalog page on any contract handed in, branded or not', () => {
    expect(() => withShopifyRead(engineReadContract(base), HOST, { phase: 'catalog', afterId: 0 })).toThrow(/reviewed contract/);
    expect(() => withShopifyRead(base, HOST, { phase: 'catalog', afterId: 0 })).toThrow(/reviewed contract/);
  });
});
