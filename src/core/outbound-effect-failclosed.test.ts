import { describe, it, expect } from 'vitest';
import { isOutboundEffectFieldWrite, outboundEffectOfWrite } from './outbound-write.js';

/**
 * The reading behind the field-effect table does not rebuild how PHP renames a field name or how
 * WordPress takes a route from `rest_route`. A name that is not plain (`[a-z0-9_]` only) on a route
 * the table names makes every field count; a `rest_route` value that is not a plain route
 * (`/` and `[a-z0-9_/.-]` only) makes the request unclear. Each list below ends with a form no
 * reading here was written for: it must be held all the same.
 */
describe('the field reading refuses what it does not read', () => {
  const SHOP = 'https://shop.example.com';
  const ORDER = `${SHOP}/wp-json/wc/v3/orders/5`;
  const PRODUCT = `${SHOP}/wp-json/wc/v3/products/5`;
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const MULTIPART = { 'Content-Type': 'multipart/form-data; boundary=x' };
  const part = (name: string): string => `--x\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n1\r\n--x--\r\n`;

  const NOT_PLAIN = [
    'set.paid',
    'set paid',
    'set[paid',
    'Set_Paid',
    'set_paid[]',
    // Invented: a name no rule here was written for.
    'set\u0001paid',
  ];

  it.each(NOT_PLAIN)('a query name %j on an order counts every field', (name) => {
    expect(isOutboundEffectFieldWrite(`${ORDER}?${encodeURIComponent(name)}=1`, 'PUT', undefined)).toBe(true);
  });

  it.each(NOT_PLAIN)('a form name %j on an order counts every field', (name) => {
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', `${encodeURIComponent(name)}=1`, FORM)).toBe(true);
  });

  it.each(NOT_PLAIN)('a part name %j on an order counts every field', (name) => {
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', part(name), MULTIPART)).toBe(true);
  });

  it('reads a plain form or query meta_data as an entry not read', () => {
    expect(outboundEffectOfWrite(ORDER, 'PUT', 'meta_data=x', FORM)?.field).toBe('meta_data');
    expect(outboundEffectOfWrite(`${ORDER}?meta_data=x`, 'PUT', undefined)?.field).toBe('meta_data');
    expect(isOutboundEffectFieldWrite(`${SHOP}/wp-json/wc/v3/coupons/5`, 'PUT', 'meta_data=x', FORM)).toBe(false);
  });

  it('counts every field on a product too, by the table\'s own first field', () => {
    expect(outboundEffectOfWrite(`${PRODUCT}?note.x=1`, 'PUT', undefined)?.field).toBe('stock_status');
  });

  it('keeps the flow of ordinary plain names, and of a name that is not plain off the table\'s routes', () => {
    expect(isOutboundEffectFieldWrite(`${ORDER}?customer_note=1`, 'PUT', undefined)).toBe(false);
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', 'customer_note=x&consumer_key=ck_1', FORM)).toBe(false);
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', part('customer_note'), MULTIPART)).toBe(false);
    expect(isOutboundEffectFieldWrite(`${SHOP}/wp-json/wc/v3/coupons/5?set.paid=1`, 'PUT', undefined)).toBe(false);
    expect(isOutboundEffectFieldWrite('https://api.example.com/v1/items?filter[a]=1', 'POST', undefined)).toBe(false);
  });

  it('reads a body without a type as a form, as WordPress does, and one under another type by its plain names alone', () => {
    // WordPress parses a body sent without a Content-Type as a form: a JSON text read so has a
    // name that is not plain, so every field counts until the body says it is JSON.
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', '{"customer_note":"x"}')).toBe(true);
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', 'set.paid=1')).toBe(true);
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', '{"customer_note":"x"}', { 'Content-Type': 'application/json' })).toBe(false);
    // Under a type no server here parses as a form, a name that is not plain names nothing, and a
    // plain one still counts, for a server that reads it as written.
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', 'set.paid=1', { 'Content-Type': 'text/plain' })).toBe(false);
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', 'set_paid=1', { 'Content-Type': 'text/plain' })).toBe(true);
  });

  // WordPress parses a body as a form under a type it does not know: empty, `0`, or nothing with a
  // `/` before the first `;` (`WP_REST_Request::get_content_type`).
  it.each([
    ['x', ORDER, 'set.paid=1'],
    ['form', ORDER, '%20status=completed'],
    ['urlencoded; charset=utf-8', `${SHOP}/wp-json/wc/v3/customers/7`, '%20email=a%40example.test&%20password=x'],
    ['x;application/json', PRODUCT, 'stock.quantity=0'],
    ['', ORDER, 'set.paid=1'],
    ['0', ORDER, 'set.paid=1'],
  ])('under a type %j WordPress does not know, a form name that is not plain counts every field', (type, url, body) => {
    expect(isOutboundEffectFieldWrite(url, 'PUT', body, { 'Content-Type': type })).toBe(true);
    expect(isOutboundEffectFieldWrite(url, 'PATCH', body, { 'Content-Type': type })).toBe(true);
  });

  const NOT_PLAIN_ROUTE = [
    '/WC/v3/orders/5',
    '/wc/v3/orders/5\t',
    'wc/v3/orders/5',
    '/wc/v3/orders/5\u00a0',
    '/wc/v3/orders/5,',
    // Invented: a route no rule here was written for.
    '/wc/v3/orders/5\u000b',
  ];

  it.each(NOT_PLAIN_ROUTE)('a rest_route %j makes the request unclear', (route) => {
    const hit = outboundEffectOfWrite(`${SHOP}/?rest_route=${encodeURIComponent(route)}`, 'PUT', '{"customer_note":"x"}', { 'Content-Type': 'application/json' });
    expect(hit?.says).toBe('WordPress may route this request to another resource than its address names');
  });

  it.each(NOT_PLAIN_ROUTE)('a rest_route %j in a form body makes the request unclear', (route) => {
    expect(isOutboundEffectFieldWrite(`${SHOP}/`, 'PUT', `rest_route=${encodeURIComponent(route)}&customer_note=x`, FORM)).toBe(true);
  });

  it('keeps the flow of a plain rest_route that sets no field of the table, and of one to a route it does not hold', () => {
    expect(outboundEffectOfWrite(`${SHOP}/?rest_route=/wc/v3/orders/5`, 'PUT', '{"customer_note":"x"}', { 'Content-Type': 'application/json' })).toBeNull();
    expect(outboundEffectOfWrite(`${SHOP}/?rest_route=/wp/v2/posts/1`, 'PUT', '{"title":"x"}', { 'Content-Type': 'application/json' })).toBeNull();
    expect(isOutboundEffectFieldWrite(`${SHOP}/?rest_route=/wc/v3/orders/5`, 'PUT', '{"status":"completed"}', { 'Content-Type': 'application/json' })).toBe(true);
  });

  it.each([
    'rest.route',
    'rest route',
    'REST_ROUTE',
    'rest_route[]',
    // Invented: a spelling no rule here was written for.
    'rest\u0001route',
  ])('a name %j that may be rest_route makes a write on any path unclear', (name) => {
    const hit = outboundEffectOfWrite(`${SHOP}/blog/hello?${encodeURIComponent(name)}=${encodeURIComponent('/wc/v3/orders/5')}`, 'PUT', '{"customer_note":"x"}', { 'Content-Type': 'application/json' });
    expect(hit?.says).toBe('WordPress may route this request to another resource than its address names');
  });

  it('keeps the flow of a name that is not plain and cannot be rest_route, off the table\'s routes', () => {
    expect(outboundEffectOfWrite(`${SHOP}/blog/hello?utm.source=x`, 'PUT', '{"customer_note":"x"}', { 'Content-Type': 'application/json' })).toBeNull();
  });
});
