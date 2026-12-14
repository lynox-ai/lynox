/**
 * The translation form as a member of the closed Shopify write forms, before it is wired: every
 * place that switches over the forms names it, and every one that would read or write for a run
 * answers nothing (fail-closed). Its bodies are built only from the engine's own documents.
 */
import { describe, it, expect, vi } from 'vitest';
import { shopifyReadRequest, shopifyTranslationReadBody, shopifyTranslationRegisterBody, shopifyTranslationRemoveBody, shopifyShopLocalesReadBody, shopifyWriteRequest } from './shopify-graphql.js';
import { shopifyTargetBeforeImage, shopifyTargetIo } from './bulk-shopify.js';
import { isMeasuredShopifyWrite } from './bulk-write-forms.js';
import type { ExternalClient } from './bulk-external.js';
import { withShopifyApply } from '../tools/permission-guard.js';
import type { CapabilityContract } from '../types/capability-contract.js';

const HOST = 'my-store.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const P1 = 'gid://shopify/Product/101';
const D1 = '0123456789abcdef'.repeat(4);
const base: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: [],
  hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
};

describe('the translation form, before it is wired', () => {
  it('builds its write bodies only from its own builders', () => {
    expect(shopifyWriteRequest({ form: 'shopify_product_translation', op: 'register', gid: P1, after: { tr_title: 'Titre' }, locale: 'fr', digests: { tr_title: D1 } }))
      .toBe(shopifyTranslationRegisterBody(P1, { tr_title: 'Titre' }, 'fr', { tr_title: D1 }));
    expect(shopifyWriteRequest({ form: 'shopify_product_translation', op: 'remove', gid: P1, after: { tr_title: null }, locale: 'fr' }))
      .toBe(shopifyTranslationRemoveBody(P1, { tr_title: null }, 'fr'));
    expect(shopifyWriteRequest({ form: 'shopify_product_translation', op: 'register', gid: P1, after: { title: 'Titre' }, locale: 'fr', digests: { title: D1 } })).toBeNull();
  });

  it('reads with its own documents, and names what it read', () => {
    expect(shopifyReadRequest({ form: 'shopify_translation_read', gid: P1, locale: 'it' })).toEqual({ body: shopifyTranslationReadBody(P1, 'it'), detail: `shopify_translation_read ${P1} it` });
    expect(shopifyReadRequest({ form: 'shopify_shop_locales' })).toEqual({ body: shopifyShopLocalesReadBody(), detail: 'shopify_shop_locales shopLocales' });
    expect(shopifyReadRequest({ form: 'shopify_translation_read', gid: P1, locale: 'IT' })).toBeNull();
  });

  it('is no product: the product io reads nothing for it and writes nothing', async () => {
    const graphqlRead = vi.fn();
    const graphqlWrite = vi.fn();
    const io = shopifyTargetIo({ graphqlRead, graphqlWrite } as unknown as ExternalClient, ENDPOINT, 'shopify_product_translation');
    expect(await io.read(P1)).toEqual({ kind: 'ok', value: null });
    expect(await io.write(P1, { tr_title: 'Titre' })).toEqual({ kind: 'refused' });
    expect(graphqlRead).not.toHaveBeenCalled();
    expect(graphqlWrite).not.toHaveBeenCalled();
    expect(shopifyTargetBeforeImage('shopify_product_translation', { product: { id: P1, title: 'x' } }, P1)).toEqual({ invalid: 'before_not_object' });
  });

  it('has no measured write yet (M2, M3)', () => {
    expect(isMeasuredShopifyWrite('shopify_product_translation', { tr_title: 'Titre' })).toBe(false);
  });

  it('is granted nothing on an apply: not its write, not a read standing in for its own', () => {
    expect(() => withShopifyApply(base, HOST, { form: 'shopify_product_translation', reads: [P1], writes: [] })).toThrow(/can write/);
    expect(() => withShopifyApply(base, HOST, {
      form: 'shopify_product_translation', reads: [P1],
      writes: [{ form: 'shopify_product_translation', op: 'register', gid: P1, after: { tr_title: 'Titre' }, locale: 'fr', digests: { tr_title: D1 } }],
    })).toThrow(/can write/);
  });
});
