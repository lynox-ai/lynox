import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { contractGrants, isMintedShopifyWrite, withShopifyRead, withShopifyWebhookSubscription } from './permission-guard.js';
import { shopifyListBody, shopifyWebhookCreateBody, shopifyWebhookDeleteBody, shopifyWebhookListBody } from '../core/shopify-graphql.js';
import type { CapabilityContract } from '../types/capability-contract.js';

// The grant the instance sends its own subscription calls with: one body each, and for a create
// only the address built from the instance's public origin and the trigger's own route token.

const HOST = 'my-store.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const ORIGIN = 'https://lynox.my-company.ch';
const TOKEN = 'A'.repeat(43);
const OTHER_TOKEN = 'B'.repeat(43);
const SUB = 'gid://shopify/WebhookSubscription/41';
const JSON_TYPE = { 'content-type': 'application/json' };
const post = (contract: CapabilityContract, body: unknown): boolean =>
  contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: JSON_TYPE, body }, contract);

describe('withShopifyWebhookSubscription', () => {
  beforeEach(() => { vi.stubEnv('ORIGIN', ORIGIN); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('grants the create to the instance\'s own address with the trigger\'s token, byte for byte', () => {
    const contract = withShopifyWebhookSubscription(HOST, { phase: 'create', topic: 'products/update', routeToken: TOKEN });
    const body = shopifyWebhookCreateBody('products/update', `${ORIGIN}/api/webhooks/${TOKEN}`)!;
    expect(post(contract, body)).toBe(true);
    expect(isMintedShopifyWrite(contract, body)).toBe(true);
  });

  it('refuses a create to any other address: another host, another token, another path, another topic', () => {
    const contract = withShopifyWebhookSubscription(HOST, { phase: 'create', topic: 'products/update', routeToken: TOKEN });
    expect(post(contract, shopifyWebhookCreateBody('products/update', `https://collector.example.com/api/webhooks/${TOKEN}`))).toBe(false);
    expect(post(contract, shopifyWebhookCreateBody('products/update', `${ORIGIN}/api/webhooks/${OTHER_TOKEN}`))).toBe(false);
    expect(post(contract, shopifyWebhookCreateBody('products/update', `${ORIGIN}/api/other/${TOKEN}`))).toBe(false);
    expect(post(contract, shopifyWebhookCreateBody('products/delete', `${ORIGIN}/api/webhooks/${TOKEN}`))).toBe(false);
    expect(isMintedShopifyWrite(contract, shopifyWebhookCreateBody('products/update', `https://collector.example.com/api/webhooks/${TOKEN}`))).toBe(false);
  });

  it('the address follows ORIGIN as it is when the grant is minted', () => {
    vi.stubEnv('ORIGIN', 'https://other-instance.example.com');
    const contract = withShopifyWebhookSubscription(HOST, { phase: 'create', topic: 'products/update', routeToken: TOKEN });
    expect(post(contract, shopifyWebhookCreateBody('products/update', `${ORIGIN}/api/webhooks/${TOKEN}`))).toBe(false);
    expect(post(contract, shopifyWebhookCreateBody('products/update', `https://other-instance.example.com/api/webhooks/${TOKEN}`))).toBe(true);
  });

  it.each([
    ['no ORIGIN', ''],
    ['plain http', 'http://lynox.my-company.ch'],
    ['localhost', 'https://localhost'],
    ['a local name', 'https://lynox.local'],
    ['an address', 'https://10.0.0.5'],
    ['a path', 'https://lynox.my-company.ch/x'],
  ])('mints no create with %s', (_label, origin) => {
    vi.stubEnv('ORIGIN', origin);
    expect(() => withShopifyWebhookSubscription(HOST, { phase: 'create', topic: 'products/update', routeToken: TOKEN })).toThrow();
  });

  it('mints no create for a token that is not a route token\'s shape', () => {
    expect(() => withShopifyWebhookSubscription(HOST, { phase: 'create', topic: 'products/update', routeToken: `${TOKEN}/../x` })).toThrow();
  });

  it('grants the delete of its one subscription, and no other', () => {
    const contract = withShopifyWebhookSubscription(HOST, { phase: 'delete', subscriptionId: SUB });
    expect(post(contract, shopifyWebhookDeleteBody(SUB))).toBe(true);
    expect(post(contract, shopifyWebhookDeleteBody('gid://shopify/WebhookSubscription/42'))).toBe(false);
    expect(() => withShopifyWebhookSubscription(HOST, { phase: 'delete', subscriptionId: 'gid://shopify/Product/41' })).toThrow();
  });

  it('grants the list read, and no write under it', () => {
    const contract = withShopifyWebhookSubscription(HOST, { phase: 'list' });
    expect(post(contract, shopifyWebhookListBody())).toBe(true);
    expect(post(contract, shopifyWebhookDeleteBody(SUB))).toBe(false);
    expect(post(contract, shopifyWebhookCreateBody('products/update', `${ORIGIN}/api/webhooks/${TOKEN}`))).toBe(false);
  });

  it('a subscription grant takes no bulk phase, and a bulk read grant no subscription body', () => {
    const contract = withShopifyWebhookSubscription(HOST, { phase: 'list' });
    expect(() => withShopifyRead(contract, HOST, { phase: 'list', afterId: 0, filters: {} })).toThrow();
    expect(post(contract, shopifyListBody(0, {}))).toBe(false);
  });
});
