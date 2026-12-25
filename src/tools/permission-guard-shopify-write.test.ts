import { describe, it, expect } from 'vitest';
import { contractGrants, withShopifyApply, withShopifyRead } from './permission-guard.js';
import { SHOPIFY_WRITABLE_FIELDS, SHOPIFY_WRITE_DOCUMENTS, shopifyMetafieldDefinitionReadBody, shopifyMetafieldDeleteBody, shopifyMetafieldField, shopifyMetafieldReadBody, shopifyMetafieldSetBody, shopifyProductReadBody, shopifyProductWriteBody } from '../core/shopify-graphql.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { approvedRunContract, engineReadContract } from '../../tests/helpers/contract-brands.js';

// What an approved Shopify run's apply may send: each target's read, and each target's one write
// of the after-state its ledger row holds — and everything else it must still refuse.

const HOST = 'my-store.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const P1 = 'gid://shopify/Product/101';
const P2 = 'gid://shopify/Product/202';
const base: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: [],
  hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
};
const JSON_TYPE = { 'content-type': 'application/json' };
const AFTER_P1 = { title: 'Neu', seo_title: 'SEO neu', seo_description: 'alt bleibt' };
const apply = withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product', reads: [P1, P2], writes: [{ form: 'shopify_product', gid: P1, after: AFTER_P1 }] }, 'run-approved');
const WRITE_P1 = shopifyProductWriteBody(P1, AFTER_P1)!;
const post = (contract: CapabilityContract, body: unknown, extra: Record<string, unknown> = {}): boolean =>
  contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: JSON_TYPE, body, ...extra }, contract);

describe('withShopifyApply — what it grants', () => {
  it('grants each target\'s read and the one write of its after-state, byte for byte', () => {
    expect(post(apply, shopifyProductReadBody(P1))).toBe(true);
    expect(post(apply, shopifyProductReadBody(P2))).toBe(true);
    expect(post(apply, WRITE_P1)).toBe(true);
  });

  it('builds the write from the form\'s document, the after-state as its variables', () => {
    expect(JSON.parse(WRITE_P1)).toEqual({
      query: SHOPIFY_WRITE_DOCUMENTS.shopify_product,
      variables: { id: P1, title: 'Neu', seoTitle: 'SEO neu', seoDescription: 'alt bleibt' },
    });
  });
});

describe('withShopifyApply — what it refuses', () => {
  it('binds the write to its target and its value: another product, or another value, is another body', () => {
    expect(post(apply, shopifyProductWriteBody(P2, AFTER_P1))).toBe(false);
    expect(post(apply, shopifyProductWriteBody(P1, { ...AFTER_P1, title: 'Anders' }))).toBe(false);
    expect(post(apply, shopifyProductWriteBody(P1, { title: 'Neu' }))).toBe(false);
  });

  it('compares the bytes that are sent, not a reading of them', () => {
    expect(post(apply, JSON.parse(WRITE_P1))).toBe(false);
    expect(post(apply, ` ${WRITE_P1}`)).toBe(false);
    const parsed = JSON.parse(WRITE_P1) as { query: string; variables: Record<string, unknown> };
    expect(post(apply, JSON.stringify({ ...parsed, operationName: null }))).toBe(false);
    expect(post(apply, JSON.stringify({ query: parsed.query, variables: { ...parsed.variables, handle: 'x' } }))).toBe(false);
    expect(post(apply, JSON.stringify({ query: parsed.query.replace('title: $title, ', 'title: $title, status: ACTIVE, '), variables: parsed.variables }))).toBe(false);
    expect(post(apply, JSON.stringify([parsed]))).toBe(false);
  });

  it('refuses a call that passes no body, another address, another verb, another media type', () => {
    expect(contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: JSON_TYPE }, apply)).toBe(false);
    expect(post(apply, WRITE_P1, { url: `https://${HOST}/admin/api/unstable/graphql.json` })).toBe(false);
    expect(post(apply, WRITE_P1, { url: `${ENDPOINT}?x=1` })).toBe(false);
    for (const method of ['GET', 'PUT', 'PATCH']) expect(contractGrants('http_request', { method, url: ENDPOINT, headers: JSON_TYPE, body: WRITE_P1 }, apply)).toBe(false);
    expect(post(apply, WRITE_P1, { headers: { 'content-type': 'application/graphql' } })).toBe(false);
  });

  it('a read grant admits no write, and an apply grant no list page', () => {
    const preview = withShopifyRead(engineReadContract(base), HOST, { phase: 'read', form: 'shopify_product', targets: [P1] });
    expect(post(preview, WRITE_P1)).toBe(false);
    expect(post(apply, JSON.stringify({ query: 'query($n: Int!, $q: String!) { products(first: $n, sortKey: ID, query: $q) { nodes { id } } }', variables: { n: 250, q: 'id:>0' } }))).toBe(false);
  });

  it('a stored or copied contract carries none of it', () => {
    expect(post(JSON.parse(JSON.stringify(apply)) as CapabilityContract, WRITE_P1)).toBe(false);
    expect(post({ ...apply }, WRITE_P1)).toBe(false);
  });

  it('is never minted for a write its form cannot make, nor from a contract that grants a write verb', () => {
    // A description is a field of the form now (PRD shopify-preset §21): what keeps its markup in
    // bounds is the ledger's filter before the mint (`shopifyApplyOf`), tested in bulk-shopify.test.ts.
    for (const after of [{ seo_title: 'nur eins' }, { handle: 'x' }, { title: 3 }, {}, { descriptionHtml: 3 }]) {
      expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product', reads: [P1], writes: [{ form: 'shopify_product', gid: P1, after }] }, 'run-approved'), JSON.stringify(after)).toThrow(/can write/);
    }
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product', reads: [P1], writes: [{ form: 'shopify_product', gid: 'gid://shopify/MediaImage/1', after: { title: 'x' } }] }, 'run-approved')).toThrow(/can write/);
    expect(() => withShopifyApply(approvedRunContract({ ...base, httpMethods: ['GET', 'POST'] }), HOST, { form: 'shopify_product', reads: [P1], writes: [] }, 'run-approved')).toThrow(/no write verb/);
    for (const origin of ['authorship', 'reviewed', undefined] as const) {
      expect(() => withShopifyApply({ ...base, origin }, HOST, { form: 'shopify_product', reads: [P1], writes: [] }, 'run-approved'), String(origin)).toThrow(/reviewed/);
    }
    // The run's one form decides: a write of another form, or a read of a GID of another form's type, is no grant.
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_media_alt', reads: ['gid://shopify/MediaImage/1'], writes: [{ form: 'shopify_product', gid: P1, after: { title: 'x' } }] }, 'run-approved')).toThrow(/can write/);
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_media_alt', reads: [P1], writes: [] }, 'run-approved')).toThrow(/can write/);
  });
});

describe('shopifyProductWriteBody', () => {
  it('names the variables in one fixed order, whatever order the after-state\'s keys came in', () => {
    const a = shopifyProductWriteBody(P1, { seo_description: 'd', title: 't', seo_title: 's' });
    const b = shopifyProductWriteBody(P1, { title: 't', seo_title: 's', seo_description: 'd' });
    expect(a).toBe(b);
    expect(Object.keys((JSON.parse(a!) as { variables: object }).variables)).toEqual(['id', 'title', 'seoTitle', 'seoDescription']);
    const withDescription = shopifyProductWriteBody(P1, { seo_description: 'd', descriptionHtml: '<p>x</p>', title: 't', seo_title: 's' });
    expect(Object.keys((JSON.parse(withDescription!) as { variables: object }).variables)).toEqual(['id', 'title', 'descriptionHtml', 'seoTitle', 'seoDescription']);
  });

  // An unsent variable leaves its field untouched (PRD shopify-preset §16.8 M10): a run over titles
  // cannot clear a description, as it would if the variable went as null.
  it('sends no descriptionHtml variable for a run that does not set it, and the description as given for one that does', () => {
    const titles = JSON.parse(shopifyProductWriteBody(P1, { title: 't' })!) as { variables: Record<string, unknown> };
    expect(Object.hasOwn(titles.variables, 'descriptionHtml')).toBe(false);
    const seo = JSON.parse(shopifyProductWriteBody(P1, { seo_title: 's', seo_description: 'd' })!) as { variables: Record<string, unknown> };
    expect(Object.hasOwn(seo.variables, 'descriptionHtml')).toBe(false);
    const described = JSON.parse(shopifyProductWriteBody(P1, { descriptionHtml: '<p>Neu &amp; gut</p>' })!) as { variables: Record<string, unknown> };
    expect(described.variables).toEqual({ id: P1, descriptionHtml: '<p>Neu &amp; gut</p>' });
  });

  it('sends an empty field as null, and never one seo field without the other', () => {
    expect(JSON.parse(shopifyProductWriteBody(P1, { seo_title: null, seo_description: null })!)).toMatchObject({ variables: { id: P1, seoTitle: null, seoDescription: null } });
    expect(shopifyProductWriteBody(P1, { seo_title: 'x' })).toBeNull();
    expect(shopifyProductWriteBody(P1, { title: 'x', seo_description: 'y' })).toBeNull();
    expect(shopifyProductWriteBody(P1, { title: 'x' })).not.toBeNull();
  });

  it('builds nothing for a field outside the form, a value that is not a string or null, or no field', () => {
    for (const after of [{ status: 'ACTIVE' }, { title: 1 }, { title: true }, {}, { descriptionHtml: 1 }, { title: 'x', descriptionHtml: ['<p>x</p>'] }, { bodyHtml: '<p>x</p>' }]) expect(shopifyProductWriteBody(P1, after), JSON.stringify(after)).toBeNull();
    expect(shopifyProductWriteBody('gid://shopify/Product/0', { title: 'x' })).toBeNull();
  });
});

describe('the write documents', () => {
  it('each holds one mutation, no fragment, and only scalar variables', () => {
    for (const doc of Object.values(SHOPIFY_WRITE_DOCUMENTS)) {
      expect(doc.startsWith('mutation(')).toBe(true);
      expect(doc.match(/\b(?:query|mutation|subscription)\s*\(/g)).toHaveLength(1);
      expect(doc).not.toMatch(/\bfragment\b/);
      expect(doc).not.toContain('...');
      const declared = /^mutation\(([^)]*)\)/.exec(doc)![1]!;
      for (const decl of declared.split(',')) expect(decl.trim()).toMatch(/^\$\w+: (?:ID!|String)$/);
      expect(doc).toContain('userErrors {');
    }
  });

  // The product form writes the description (PRD shopify-preset §21) and nothing else of the
  // product's own: no handle, status, vendor, type, tags, price or variant.
  it('the product form writes title, description and the two SEO fields, and the image form only alt', () => {
    expect(SHOPIFY_WRITABLE_FIELDS).toEqual(['title', 'descriptionHtml', 'seo_title', 'seo_description']);
    expect(SHOPIFY_WRITE_DOCUMENTS.shopify_product).toContain('productUpdate(product: {id: $id, title: $title, descriptionHtml: $descriptionHtml, seo: {title: $seoTitle, description: $seoDescription}})');
    expect(SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt).not.toMatch(/descriptionHtml/i);
  });
});

// The metafield form: each target read by its bound metafields, each field's definition read again
// before the first write, and the set (with the bound type and the digest) or the delete of the
// fields the ledger holds — nothing of another field, type, digest or namespace.
describe('withShopifyApply — the metafield form', () => {
  const M = shopifyMetafieldField('material');
  const N = shopifyMetafieldField('weight_note');
  const DIGEST = 'b'.repeat(64);
  const TYPES = { material: 'single_line_text_field', weight_note: 'multi_line_text_field' };
  const SET = { form: 'shopify_product_metafields', op: 'set', gid: P1, after: { [M]: 'Oak' }, types: TYPES, digests: { [M]: DIGEST } } as const;
  const DEL = { form: 'shopify_product_metafields', op: 'delete', gid: P2, after: { [N]: null } } as const;
  const fields = [M, N];
  const mf = withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product_metafields', reads: [P1, P2], writes: [SET, DEL], metafields: { fields } }, 'run-approved');

  it('grants each target\'s metafield read, each field\'s definition read, and the bound set and delete', () => {
    expect(post(mf, shopifyMetafieldReadBody(P1, fields, false))).toBe(true);
    expect(post(mf, shopifyMetafieldReadBody(P2, fields, false))).toBe(true);
    expect(post(mf, shopifyMetafieldDefinitionReadBody('material'))).toBe(true);
    expect(post(mf, shopifyMetafieldDefinitionReadBody('weight_note'))).toBe(true);
    expect(post(mf, shopifyMetafieldSetBody(P1, { [M]: 'Oak' }, TYPES, { [M]: DIGEST }))).toBe(true);
    expect(post(mf, shopifyMetafieldDeleteBody(P2, { [N]: null }))).toBe(true);
  });

  it('refuses another value, type, digest, target, or a delete the ledger does not hold', () => {
    expect(post(mf, shopifyMetafieldSetBody(P1, { [M]: 'Pine' }, TYPES, { [M]: DIGEST }))).toBe(false);
    expect(post(mf, shopifyMetafieldSetBody(P1, { [M]: 'Oak' }, { material: 'multi_line_text_field' }, { [M]: DIGEST }))).toBe(false);
    expect(post(mf, shopifyMetafieldSetBody(P1, { [M]: 'Oak' }, TYPES, { [M]: null }))).toBe(false);
    expect(post(mf, shopifyMetafieldSetBody(P1, { [M]: 'Oak' }, TYPES, { [M]: 'c'.repeat(64) }))).toBe(false);
    expect(post(mf, shopifyMetafieldSetBody(P2, { [M]: 'Oak' }, TYPES, { [M]: DIGEST }))).toBe(false);
    expect(post(mf, shopifyMetafieldDeleteBody(P1, { [M]: null }))).toBe(false);
    expect(post(mf, shopifyMetafieldDeleteBody(P2, { [N]: null, [M]: null }))).toBe(false);
    // The type dropped from the set: Shopify would then take the definition's own (measured).
    const sent = JSON.parse(shopifyMetafieldSetBody(P1, { [M]: 'Oak' }, TYPES, { [M]: DIGEST })!) as { query: string; variables: Record<string, unknown> };
    expect(post(mf, JSON.stringify({ query: sent.query.replace(', type: $t0', '').replace(', $t0: String!', ''), variables: { ...sent.variables, t0: undefined } }))).toBe(false);
  });

  it('reads no product\'s own fields and no other metafield under it', () => {
    expect(post(mf, shopifyProductReadBody(P1))).toBe(false);
    expect(post(mf, shopifyMetafieldReadBody(P1, [M], false))).toBe(false);
    expect(post(mf, shopifyMetafieldDefinitionReadBody('other_key'))).toBe(false);
  });

  it('reads no product\'s texts beside its metafields, judged run or not: an apply compares only the metafields', () => {
    expect(post(mf, shopifyMetafieldReadBody(P1, fields, true))).toBe(false);
    expect(post(mf, shopifyMetafieldReadBody(P2, fields, true))).toBe(false);
  });

  it('is never minted for a metafield write without its fields, nor for named fields with another form', () => {
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product_metafields', reads: [P1], writes: [SET] }, 'run-approved')).toThrow(/can write/);
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product', reads: [P1], writes: [{ form: 'shopify_product', gid: P1, after: AFTER_P1 }], metafields: { fields } }, 'run-approved')).toThrow(/can write/);
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product_metafields', reads: [P1], writes: [SET], metafields: { fields: ['title'] } }, 'run-approved')).toThrow(/can write/);
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product_metafields', reads: [P1], writes: [{ ...SET, types: {} }], metafields: { fields } }, 'run-approved')).toThrow(/can write/);
  });
});

describe('withShopifyRead — the metafield phases', () => {
  const M = shopifyMetafieldField('material');

  it('grants a target\'s metafield read and a field\'s definition read, and no write', () => {
    const read = withShopifyRead(engineReadContract(base), HOST, { phase: 'metafields', targets: [P1], fields: [M], texts: false });
    expect(post(read, shopifyMetafieldReadBody(P1, [M], false))).toBe(true);
    expect(post(read, shopifyProductReadBody(P1))).toBe(false);
    const defs = withShopifyRead(engineReadContract(base), HOST, { phase: 'definitions', fields: [M] });
    expect(post(defs, shopifyMetafieldDefinitionReadBody('material'))).toBe(true);
    expect(post(defs, shopifyMetafieldSetBody(P1, { [M]: 'Oak' }, { material: 'single_line_text_field' }, { [M]: null }))).toBe(false);
  });

  it('is never minted for a field outside custom or a target that is not a product', () => {
    expect(() => withShopifyRead(engineReadContract(base), HOST, { phase: 'definitions', fields: ['metafield:global.title_tag'] })).toThrow(/metafields of custom/);
    expect(() => withShopifyRead(engineReadContract(base), HOST, { phase: 'metafields', targets: ['gid://shopify/MediaImage/1'], fields: [M], texts: false })).toThrow(/metafields of custom/);
  });

  it('grants the read with the product\'s texts only to a judged run\'s preview, and the one without only to a run with fixed values', () => {
    const fixed = withShopifyRead(engineReadContract(base), HOST, { phase: 'metafields', targets: [P1], fields: [M], texts: false });
    expect(post(fixed, shopifyMetafieldReadBody(P1, [M], true))).toBe(false);
    const judged = withShopifyRead(engineReadContract(base), HOST, { phase: 'metafields', targets: [P1], fields: [M], texts: true });
    expect(post(judged, shopifyMetafieldReadBody(P1, [M], true))).toBe(true);
    expect(post(judged, shopifyMetafieldReadBody(P1, [M], false))).toBe(false);
  });
});
