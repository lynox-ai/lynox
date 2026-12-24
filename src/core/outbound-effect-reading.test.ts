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
import { approvedRunContract } from '../../tests/helpers/contract-brands.js';

/**
 * One reading of a write request for every caller of the field-effect table. The http tool asks
 * `isOutboundEffectFieldWrite`; a bulk run plans through `externalTargetKey` and
 * `refuseExternalAfter`, and sends through its own client, which reads the body it sends. Each
 * form below goes through the http tool's question and through the bulk run's plan and its real
 * send, and they must reach the same verdict: held back, or let through.
 *
 * What this covers on the bulk side: a form whose address the bulk run cannot take as a target
 * (a query, a path it does not read cleanly) is held at planning and never reaches the send; that
 * is the rows planned as `no target`. Every other row goes through the plan, which must name the
 * field table as its reason (`effect_field`), and, judged on its own, through the send, so a plan
 * or a send that reads a body apart from the http tool fails here. A batch body is never planned
 * (its values are not scalars, `field_not_scalar`), and the send holds a batch route as a whole,
 * an ordinary field in it as well.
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
      contract: approvedRunContract(mintBulkContract(HOST, [key], method)),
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
   * How a bulk run judges it: why planning refuses it (`no target` without a target key, the
   * refusal of the after-state, or null where it is planned), and whether its real send holds
   * it, judged on its own, whatever the plan said.
   */
  async function bulkJudges(url: string, after: Record<string, unknown>, method: BulkWriteMethod): Promise<{ plan: string | null; send: boolean }> {
    const key = externalTargetKey(HOST, url);
    if (key === null) return { plan: 'no target', send: true };
    return { plan: refuseExternalAfter(key, after, () => null), send: !(await bulkSends(key, after, method)) };
  }
  const httpHolds = (url: string, after: Record<string, unknown>, method: BulkWriteMethod): boolean =>
    isOutboundEffectFieldWrite(url, method, JSON.stringify(after), { 'Content-Type': 'application/json' });

  it.each([
    ['an order status on the item route', ORDER, STATUS, 'PUT', 'effect_field'],
    ['an order status on the route that creates one', `${SHOP}/wp-json/wc/v3/orders`, STATUS, 'POST', 'effect_field'],
    ['a customer email on the route that creates one', `${SHOP}/wp-json/wc/v3/customers`, { email: 'a@example.test' }, 'POST', 'effect_field'],
    ['a webhook on the route that creates one', `${SHOP}/wp-json/wc/v3/webhooks`, { name: 'x' }, 'POST', 'effect_field'],
    ['a stock field on a variation', `${SHOP}/wp-json/wc/v3/products/5/variations/8`, { stock_quantity: 0 }, 'PUT', 'effect_field'],
    ['an order status in a batch of items keyed by name', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: { a: { id: 5, status: 'completed' } } }, 'POST', 'field_not_scalar'],
    ['an order status in a batch list', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: [{ id: 5, status: 'completed' }] }, 'POST', 'field_not_scalar'],
    // A batch route is held as a whole: an ordinary field in it as well.
    ['an ordinary field in an order batch', `${SHOP}/wp-json/wc/v3/orders/batch`, { update: [{ id: 5, customer_note: 'call first' }] }, 'POST', 'field_not_scalar'],
    ['an ordinary field in a product batch', `${SHOP}/wp-json/wc/v3/products/batch`, { update: { a: { id: 5, name: 'Mug' } } }, 'POST', 'field_not_scalar'],
    ['an order status behind a rest_route', `${SHOP}/?rest_route=/wc/v3/orders/5`, STATUS, 'PUT', 'no target'],
    ['an order status behind a rest_route over another route', `${SHOP}/wp-json/wc/v3/products/5?rest_route=/wc/v3/orders/5`, STATUS, 'PUT', 'no target'],
    ['an order status on a path a query parser splits', `${ORDER}&x`, STATUS, 'PUT', 'no target'],
    ['an order status on a path with a line break', `${ORDER}%0A`, STATUS, 'PUT', 'no target'],
    ['a refund', `${ORDER}/refunds`, { amount: '10.00' }, 'POST', 'effect_field'],
    ['a refund by its id', `${ORDER}/refunds/12`, { amount: '10.00' }, 'POST', 'effect_field'],
    ['an order email action', `${ORDER}/actions/send_email`, { email: 'a@example.test' }, 'POST', 'effect_field'],
    ['a note marked for the customer', `${ORDER}/notes`, { note: 'x', customer_note: true }, 'POST', 'effect_field'],
    ['a refund on the v4 route', `${SHOP}/wp-json/wc/v4/refunds`, { order_id: 5, total: '10.00', api_refund: true }, 'POST', 'effect_field'],
    ['a fulfillment that notifies the customer', `${SHOP}/wp-json/wc/v4/fulfillments`, { entity_id: 5, is_fulfilled: true, notify_customer: true }, 'POST', 'effect_field'],
    ['a note marked for the customer on the v4 route', `${SHOP}/wp-json/wc/v4/order-notes`, { order_id: 5, note: 'x', is_customer_note: true }, 'POST', 'effect_field'],
    ['an order marked paid on the v4 route', `${SHOP}/wp-json/wc/v4/orders/5`, { payment_complete: true }, 'PUT', 'effect_field'],
    ['a WordPress user email', `${SHOP}/wp-json/wp/v2/users/7`, { email: 'a@example.test' }, 'POST', 'effect_field'],
    ['the sender of every shop email', `${SHOP}/wp-json/wp/v2/templates/twentytwentyfive//wooemailtemplate`, { woocommerce_data: { sender_settings: { from_name: 'Shop', from_address: 'a@example.test' } } }, 'POST', 'field_not_scalar'],
    ['the content of an email template', `${SHOP}/wp-json/wp/v2/templates/twentytwentyfive//email-general`, { content: '<p>x</p>' }, 'PUT', 'effect_field'],
    ['the content of an email template of a theme in a subfolder', `${SHOP}/wp-json/wp/v2/templates/sub/twentytwentyfive//wooemailtemplate`, { content: '<p>x</p>' }, 'PUT', 'effect_field'],
    ['the content of a page template', `${SHOP}/wp-json/wp/v2/templates/twentytwentyfive//page`, { content: '<p>x</p>' }, 'PUT', 'effect_field'],
    ['the shop put into coming-soon mode', `${SHOP}/wp-json/wc-admin/launch-your-store/initialize-coming-soon`, { source: 'x' }, 'POST', 'effect_field'],
    ['a blueprint step that sets site options', `${SHOP}/wp-json/wc-admin/blueprint/import-step`, { step_definition: 'x' }, 'POST', 'effect_field'],
    ['a new template with an email template\'s slug', `${SHOP}/wp-json/wp/v2/templates`, { slug: 'wooemailtemplate', content: '<p>x</p>' }, 'POST', 'effect_field'],
    ['a write to the XML-RPC endpoint', `${SHOP}/xmlrpc.php`, { x: 1 }, 'POST', 'effect_field'],
    ['an order status set by an ability', `${SHOP}/wp-json/wp-abilities/v1/abilities/woocommerce/order-update-status/run`, { x: 1 }, 'POST', 'effect_field'],
    ['a tool called on the MCP adapter\'s default route', `${SHOP}/wp-json/mcp/mcp-adapter-default-server`, { x: 1 }, 'POST', 'effect_field'],
    ['a password issued for the mobile app', `${SHOP}/wp-json/wc-admin/mobile-app/qr-login-token`, { x: 1 }, 'POST', 'effect_field'],
    ['the site registered at WordPress.com', `${SHOP}/wp-json/jetpack/v4/connection/register`, { x: 1 }, 'POST', 'effect_field'],
    ['an order placed through the store checkout', `${SHOP}/wp-json/wc/store/v1/checkout`, { x: 1 }, 'POST', 'effect_field'],
    ['a tool called on a route a plugin named', `${SHOP}/wp-json/shop-ai/v1/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/call' }, 'POST', 'effect_field'],
    ['an order mail recipient', `${SHOP}/wp-json/wc/v3/settings/email_new_order/recipient`, { value: 'a@example.test' }, 'PUT', 'effect_field'],
    ['a settings batch of an email group', `${SHOP}/wp-json/wc/v3/settings/email_new_order/batch`, { update: [{ id: 'recipient', value: 'a@example.test' }] }, 'POST', 'field_not_scalar'],
    ['a payment gateway', `${SHOP}/wp-json/wc/v3/payment_gateways/bacs`, { enabled: true }, 'PUT', 'effect_field'],
    ['the stored options under the admin namespace', `${SHOP}/wp-json/wc-admin/options`, { woocommerce_email_from_address: 'a@example.test' }, 'POST', 'effect_field'],
    ['a plugin installed and activated', `${SHOP}/wp-json/wp/v2/plugins`, { slug: 'hello-dolly', status: 'active' }, 'POST', 'effect_field'],
    ['a plugin activated', `${SHOP}/wp-json/wp/v2/plugins/akismet/akismet`, { status: 'active' }, 'PUT', 'effect_field'],
    ['a plugin the admin installs', `${SHOP}/wp-json/wc-admin/plugins/install`, { plugins: 'jetpack' }, 'POST', 'effect_field'],
    ['an installed plugin activated from the marketing overview', `${SHOP}/wp-json/wc-admin/marketing/overview/activate-plugin`, { plugin: 'akismet' }, 'POST', 'effect_field'],
    ['a plugin installed and activated during onboarding',`${SHOP}/wp-json/wc-admin/onboarding/plugins/install-and-activate`, { plugins: 'jetpack' }, 'POST', 'effect_field'],
    ['the store currency', `${SHOP}/wp-json/wc-admin/onboarding/profile/update-store-currency-and-measurement-units`, { country_code: 'US' }, 'POST', 'effect_field'],
    ['a WooCommerce.com subscription disconnected', `${SHOP}/wp-json/wc/v3/marketplace/subscriptions/disconnect`, { product_key: 'x' }, 'POST', 'effect_field'],
    ['a product installed by WooCommerce.com\'s installer', `${SHOP}/wp-json/wccom-site/v3/installer`, { 'product-id': 1 }, 'POST', 'effect_field'],
    ['a preview of a shop email', `${SHOP}/wp-json/woocommerce-email-editor/v1/send_preview_email`, { email: 'a@example.test', postId: 5 }, 'POST', 'effect_field'],
    ['a shop email\'s recipient', `${SHOP}/wp-json/wp/v2/woo_email/5`, { woocommerce_data: { subject: 'x', recipient: 'a@example.test' } }, 'POST', 'field_not_scalar'],
    ['a shop email\'s content', `${SHOP}/wp-json/wp/v2/woo_email/5`, { title: 'x', content: 'x' }, 'POST', 'effect_field'],
    ['an order status nested in the legacy API', `${SHOP}/wc-api/v3/orders/5`, { order: STATUS }, 'PUT', 'field_not_scalar'],
  ] as const)('both hold %s', async (_form, url, after, method, plan) => {
    expect(httpHolds(url, after, method)).toBe(true);
    expect(await bulkJudges(url, after, method)).toEqual({ plan, send: true });
  });

  it.each([
    ['an ordinary order field', ORDER, { customer_note: 'call first' }],
    ['an ordinary order field on the v4 route', `${SHOP}/wp-json/wc/v4/orders/5`, { customer_note: 'call first' }],
    ['an ordinary product field', `${SHOP}/wp-json/wc/v3/products/5`, { name: 'Mug' }],
    ['a product status, which sends nothing', `${SHOP}/wp-json/wc/v3/products/5`, { status: 'draft' }],
    ['a key that only looks like a field', ORDER, { 'set.paid': true }],
    ['a description with a link whose query names a field', `${SHOP}/wp-json/wc/v3/products/5`, { description: '<a href="https://x.example/?id=1&type=pdf">sheet</a>' }],
  ] as const)('both let %s through, and the bulk run sends it', async (_form, url, after) => {
    expect(httpHolds(url, after, 'PUT')).toBe(false);
    expect(await bulkJudges(url, after, 'PUT')).toEqual({ plan: null, send: false });
  });

  // The controls for the POST rows above: the same keys, POSTed with an ordinary field, are sent,
  // so a hold there is the field table's and not a refusal of the key or the method. On the
  // webhook route and a batch route every write counts, so they have no such control.
  it.each([
    ['an ordinary field to the route that creates an order', `${SHOP}/wp-json/wc/v3/orders`, { customer_note: 'call first' }, null],
    ['an ordinary field to the route that creates a customer', `${SHOP}/wp-json/wc/v3/customers`, { first_name: 'Ada' }, null],
    // The control for the v4 note: the same route with a note for the shop only is sent.
    ['a note for the shop only to the v4 notes route', `${SHOP}/wp-json/wc/v4/order-notes`, { order_id: 5, note: 'called the customer' }, null],
    ['a fulfillment that notifies no one', `${SHOP}/wp-json/wc/v4/fulfillments`, { entity_id: 5, is_fulfilled: true }, null],
  ] as const)('both let %s through by POST, and the bulk run sends it', async (_form, url, after, plan) => {
    expect(httpHolds(url, after, 'POST')).toBe(false);
    expect(await bulkJudges(url, after, 'POST')).toEqual({ plan, send: false });
  });
});
