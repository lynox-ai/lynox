import { describe, it, expect } from 'vitest';
import { externalTargetKey, refuseExternalAfter } from './bulk-external.js';
import { isOutboundEffectFieldWrite } from './outbound-write.js';

/**
 * One reading of a write request for every caller of the field-effect table: the http tool asks
 * `isOutboundEffectFieldWrite`, a bulk run plans through `externalTargetKey` and
 * `refuseExternalAfter` and sends through `isOutboundEffectFieldWrite` again. Each form below goes
 * through both, and both must reach the same verdict: held back, or let through. A form that one
 * reads apart from the other fails here, not in a later fix.
 */
describe('the http tool and a bulk run judge a write request alike', () => {
  const HOST = 'shop.example.com';
  const SHOP = `https://${HOST}`;
  const ORDER = `${SHOP}/wp-json/wc/v3/orders/5`;
  const STATUS = { status: 'completed' };

  /** Held by a bulk run: not planned (no target key, or an after-state it refuses), or not sent. */
  const bulkHolds = (url: string, after: Record<string, unknown>, method = 'PUT'): boolean => {
    const key = externalTargetKey(HOST, url);
    if (key === null) return true;
    if (refuseExternalAfter(key, after, () => null) !== null) return true;
    return isOutboundEffectFieldWrite(key, method, JSON.stringify(after));
  };
  const httpHolds = (url: string, after: Record<string, unknown>, method = 'PUT'): boolean =>
    isOutboundEffectFieldWrite(url, method, JSON.stringify(after));

  it.each([
    ['an order status on the item route', ORDER, STATUS, 'PUT'],
    ['an order status on the route that creates one', `${SHOP}/wp-json/wc/v3/orders`, STATUS, 'POST'],
    ['a customer email on the route that creates one', `${SHOP}/wp-json/wc/v3/customers`, { email: 'a@example.test' }, 'POST'],
    ['a webhook on the route that creates one', `${SHOP}/wp-json/wc/v3/webhooks`, { name: 'x' }, 'POST'],
    ['a stock field on a variation', `${SHOP}/wp-json/wc/v3/products/5/variations/8`, { stock_quantity: 0 }, 'PUT'],
    ['an order status behind a rest_route', `${SHOP}/?rest_route=/wc/v3/orders/5`, STATUS, 'PUT'],
    ['an order status behind a rest_route over another route', `${SHOP}/wp-json/wc/v3/products/5?rest_route=/wc/v3/orders/5`, STATUS, 'PUT'],
    ['an order status on a path a query parser splits', `${ORDER}&x`, STATUS, 'PUT'],
    ['an order status on a path with a line break', `${ORDER}%0A`, STATUS, 'PUT'],
    ['an order status in a batch of items keyed by name', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: { a: { id: 5, status: 'completed' } } }, 'POST'],
    ['an order status in a batch list', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: [{ id: 5, status: 'completed' }] }, 'POST'],
  ] as const)('both hold %s', (_form, url, after, method) => {
    expect(httpHolds(url, after, method)).toBe(true);
    expect(bulkHolds(url, after, method)).toBe(true);
  });

  it.each([
    ['an ordinary order field', ORDER, { customer_note: 'call first' }],
    ['an ordinary product field', `${SHOP}/wp-json/wc/v3/products/5`, { name: 'Mug' }],
    ['a product status, which sends nothing', `${SHOP}/wp-json/wc/v3/products/5`, { status: 'draft' }],
    ['a key that only looks like a field', ORDER, { 'set.paid': true }],
  ] as const)('both let %s through', (_form, url, after) => {
    expect(httpHolds(url, after)).toBe(false);
    expect(bulkHolds(url, after)).toBe(false);
  });
});
