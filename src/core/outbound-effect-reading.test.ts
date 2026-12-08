import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

import dns from 'node:dns/promises';
import { externalClient, externalTargetKey, mintBulkContract, refuseExternalAfter, type BulkWriteMethod } from './bulk-external.js';
import { isOutboundEffectFieldWrite } from './outbound-write.js';
import { setPinnedTransportForTests } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { detectSecretInContent } from '../tools/builtin/http.js';

/**
 * One reading of a write request for every caller of the field-effect table. The http tool asks
 * `isOutboundEffectFieldWrite`; a bulk run plans through `externalTargetKey` and
 * `refuseExternalAfter`, and sends through its own client, which reads the body it sends. Each
 * form below goes through the http tool's question and through the bulk run's plan and its real
 * send, and they must reach the same verdict: held back, or let through.
 *
 * What this covers on the bulk side: a form whose address the bulk run cannot take as a target
 * (a query, a path it does not read cleanly) is held at planning and never reaches the send; that
 * is the `planned: false` rows. Every other row goes through the plan and, judged on its own, through
 * the send, so a plan or a send that reads a body apart from the http tool fails here.
 */
describe('the http tool and a bulk run judge a write request alike', () => {
  const HOST = 'shop.example.com';
  const SHOP = `https://${HOST}`;
  const ORDER = `${SHOP}/wp-json/wc/v3/orders/5`;
  const STATUS = { status: 'completed' };
  let restore: (() => void) | undefined;
  afterEach(() => { restore?.(); restore = undefined; });

  /** Whether the bulk run's real send sends this write, with a contract that grants it. */
  async function bulkSends(key: string, after: Record<string, unknown>, method: BulkWriteMethod): Promise<boolean> {
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
    let sent = 0;
    restore = setPinnedTransportForTests(async () => { sent++; return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); });
    const client = externalClient({
      contract: mintBulkContract(HOST, [key], method),
      hostPolicy: createToolContext({}),
      ackHosts: undefined,
      attach: async (_u, headers) => { headers['authorization'] = 'Bearer not-a-real-token-only-a-fixture'; return { id: 'fixture', grantId: 'grant-1' }; },
      rateLimit: () => null,
      rateLimitFreesInMs: () => null,
      scan: detectSecretInContent,
      connectedAccount: () => false,
      recordRead: null,
    });
    const answer = await client.write(key, method, after);
    restore();
    restore = undefined;
    expect(answer.kind === 'not_granted').toBe(sent === 0);
    return sent > 0;
  }

  /**
   * How a bulk run judges it: whether planning holds it (no target key, or an after-state it
   * refuses), and whether its real send holds it, judged on its own, whatever the plan said.
   */
  async function bulkJudges(url: string, after: Record<string, unknown>, method: BulkWriteMethod, planned: boolean): Promise<{ plan: boolean; send: boolean }> {
    const key = externalTargetKey(HOST, url);
    expect(key !== null).toBe(planned);
    if (key === null) return { plan: true, send: true };
    return { plan: refuseExternalAfter(key, after, () => null) !== null, send: !(await bulkSends(key, after, method)) };
  }
  const httpHolds = (url: string, after: Record<string, unknown>, method: BulkWriteMethod): boolean =>
    isOutboundEffectFieldWrite(url, method, JSON.stringify(after), { 'Content-Type': 'application/json' });

  it.each([
    ['an order status on the item route', ORDER, STATUS, 'PUT', true],
    ['an order status on the route that creates one', `${SHOP}/wp-json/wc/v3/orders`, STATUS, 'POST', true],
    ['a customer email on the route that creates one', `${SHOP}/wp-json/wc/v3/customers`, { email: 'a@example.test' }, 'POST', true],
    ['a webhook on the route that creates one', `${SHOP}/wp-json/wc/v3/webhooks`, { name: 'x' }, 'POST', true],
    ['a stock field on a variation', `${SHOP}/wp-json/wc/v3/products/5/variations/8`, { stock_quantity: 0 }, 'PUT', true],
    ['an order status in a batch of items keyed by name', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: { a: { id: 5, status: 'completed' } } }, 'POST', true],
    ['an order status in a batch list', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: [{ id: 5, status: 'completed' }] }, 'POST', true],
    ['an order status behind a rest_route', `${SHOP}/?rest_route=/wc/v3/orders/5`, STATUS, 'PUT', false],
    ['an order status behind a rest_route over another route', `${SHOP}/wp-json/wc/v3/products/5?rest_route=/wc/v3/orders/5`, STATUS, 'PUT', false],
    ['an order status on a path a query parser splits', `${ORDER}&x`, STATUS, 'PUT', false],
    ['an order status on a path with a line break', `${ORDER}%0A`, STATUS, 'PUT', false],
  ] as const)('both hold %s', async (_form, url, after, method, planned) => {
    expect(httpHolds(url, after, method)).toBe(true);
    expect(await bulkJudges(url, after, method, planned)).toEqual({ plan: true, send: true });
  });

  it.each([
    ['an ordinary order field', ORDER, { customer_note: 'call first' }],
    ['an ordinary product field', `${SHOP}/wp-json/wc/v3/products/5`, { name: 'Mug' }],
    ['a product status, which sends nothing', `${SHOP}/wp-json/wc/v3/products/5`, { status: 'draft' }],
    ['a key that only looks like a field', ORDER, { 'set.paid': true }],
    ['a description with a link whose query names a field', `${SHOP}/wp-json/wc/v3/products/5`, { description: '<a href="https://x.example/?id=1&type=pdf">sheet</a>' }],
  ] as const)('both let %s through, and the bulk run sends it', async (_form, url, after) => {
    expect(httpHolds(url, after, 'PUT')).toBe(false);
    expect(await bulkJudges(url, after, 'PUT', true)).toEqual({ plan: false, send: false });
  });
});
