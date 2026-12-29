/**
 * What `api_setup view` tells the model about reading a store connected through the built-in
 * Shopify provider (`storeEndpointNote`): the GraphQL endpoint at the pinned version, built from the
 * stored host. Without it the model guessed an older version, and its read was asked as a send.
 */
import { describe, it, expect } from 'vitest';
import type { ApiProfile } from '../../core/api-store.js';
import { shopifyAdminApiVersion, shopifyGraphqlEndpoint } from '../../core/shopify-graphql.js';
import { storeEndpointNote } from './api-setup.js';

const store = (base_url: string, preset_id = 'shopify'): ApiProfile => ({
  id: 'shop-acme', name: 'Acme', base_url, description: 'stub',
  auth: { type: 'oauth2', oauth: { preset_id, preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
} as ApiProfile);

describe('storeEndpointNote', () => {
  it('names the store\'s GraphQL endpoint at the pinned version', () => {
    const endpoint = `https://acme.myshopify.com/admin/api/${shopifyAdminApiVersion()!}/graphql.json`;
    expect(shopifyGraphqlEndpoint('acme.myshopify.com')).toBe(endpoint);
    expect(storeEndpointNote(store('https://acme.myshopify.com'))).toBe(`\n\nReading this store: send POST to ${endpoint} with one GraphQL query as {"query": "…"} in the body and no header but Content-Type and Accept; the engine attaches the access token. Use this version: it is the one the engine's own requests to the store use.`);
    expect(storeEndpointNote(store('https://acme.myshopify.com/admin/api/2026-10'))).toContain(endpoint);
  });

  it('says nothing for a profile on another provider, without a provider, or on a host that is no store', () => {
    expect(storeEndpointNote(store('https://acme.myshopify.com', 'google'))).toBe('');
    expect(storeEndpointNote({ ...store('https://acme.myshopify.com'), auth: { type: 'bearer', token_key: 'T' } } as ApiProfile)).toBe('');
    expect(storeEndpointNote(store('https://api.example.com'))).toBe('');
  });
});
