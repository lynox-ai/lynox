import { describe, it, expect, afterEach } from 'vitest';
import {
  GATE_READ_MAX_BYTES, PLUGIN_DOOR_SAYS, UNCLEAR_SAYS, goesThroughPluginDoor, isPaymentDoorName, outboundEffectField, outboundEffectOfWrite, outboundEffectReasons,
  pluginDoorAllowKey, pluginDoorAllowSnapshot, pluginDoorOffer, setPluginDoorAllowSource, type PluginDoor,
} from './outbound-write.js';

/**
 * The owner's yes to treat one plugin door on one shop like any other write: the name the engine
 * reads for a door (only where it is read exactly), the one point where an allowed door stops
 * holding a write, and the doors no yes can be given for.
 */

const SHOP = 'https://shop.example.com';
const JSON_CT = { 'content-type': 'application/json' };
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const allow = (...doors: readonly [string, PluginDoor, string][]): ReadonlySet<string> => new Set(doors.map(([h, d, n]) => pluginDoorAllowKey(h, d, n)));

afterEach(() => { setPluginDoorAllowSource(null); });

describe('the name of a plugin door', () => {
  it.each([
    ['a REST route under WordPress\'s prefix', `${SHOP}/wp-json/acme-pay/v1/orders`, '{"x":1}', JSON_CT, 'rest', 'acme-pay/v1'],
    ['the same route as a rest_route', `${SHOP}/?rest_route=/acme-pay/v1/orders`, '{"x":1}', JSON_CT, 'rest', 'acme-pay/v1'],
    ['the same route escaped and in capitals', `${SHOP}/wp-json/Acme%2Dpay/V1/orders`, '{"x":1}', JSON_CT, 'rest', 'acme-pay/v1'],
    ['a route with its version deeper in the namespace', `${SHOP}/wp-json/acme/pay/v2/orders/5`, '{"x":1}', JSON_CT, 'rest', 'acme/pay/v2'],
    ['a route without a version segment', `${SHOP}/wp-json/acme/orders`, '{"x":1}', JSON_CT, 'rest', 'acme'],
    ['a route whose second segment only starts like a version', `${SHOP}/wp-json/acme/v1x/orders`, '{"x":1}', JSON_CT, 'rest', 'acme'],
    ['a wc-ajax action', `${SHOP}/?wc-ajax=acme_x`, '{"x":1}', JSON_CT, 'wc_ajax', 'acme_x'],
    // An action is its hook's name as written: escapes are read, capitals stay.
    ['a wc-ajax action escaped and in capitals', `${SHOP}/?wc%2Dajax=ACME%5Fx`, '{"x":1}', JSON_CT, 'wc_ajax', 'ACME_x'],
    ['a wc-ajax action in a form body alone', `${SHOP}/`, 'wc-ajax=acme_x&n=1', FORM, 'wc_ajax', 'acme_x'],
    ['the same wc-ajax action in the URL and the body', `${SHOP}/?wc-ajax=acme_x`, 'wc-ajax=acme_x&n=1', FORM, 'wc_ajax', 'acme_x'],
    ['an admin-ajax action in the body', `${SHOP}/wp-admin/admin-ajax.php`, 'action=acme_x&n=1', FORM, 'admin_ajax', 'acme_x'],
    ['an admin-ajax action in the query', `${SHOP}/wp-admin/admin-ajax.php?action=acme_x`, '{"x":1}', JSON_CT, 'admin_ajax', 'acme_x'],
    ['the same admin-ajax action in the query and the body', `${SHOP}/wp-admin/admin-ajax.php?action=acme_x`, 'action=acme_x', FORM, 'admin_ajax', 'acme_x'],
  ] as const)('is read for %s', (_how, url, body, headers, door, name) => {
    expect(pluginDoorOffer(url, 'POST', body, headers)).toEqual({ host: 'shop.example.com', door, name });
  });

  it('keys the shop by its scheme and port where they are not https on the default port', () => {
    expect(pluginDoorOffer('http://shop.example.com:8080/wp-json/acme-pay/v1/x', 'POST', '{}', JSON_CT)).toEqual({ host: 'http://shop.example.com:8080', door: 'rest', name: 'acme-pay/v1' });
  });

  // Each of these goes through a door, but its name is not read exactly: no yes is offered.
  it.each([
    ['a route under the prefix and a rest_route at once', `${SHOP}/wp-json/acme-pay/v1/x?rest_route=/acme-pay/v1/x`, '{}', JSON_CT],
    ['two rest_routes', `${SHOP}/?rest_route=/acme-pay/v1/x`, 'rest_route=/other/v1/y', FORM],
    ['a plugin route under WooCommerce\'s namespace, shared by plugins', `${SHOP}/wp-json/wc/v3/acme`, '{}', JSON_CT],
    ['the store cart\'s extensions route', `${SHOP}/wp-json/wc/store/v1/cart/extensions`, '{"namespace":"acme"}', JSON_CT],
    ['wc-ajax twice in the URL', `${SHOP}/?wc-ajax=acme_x&wc-ajax=acme_x`, '{}', JSON_CT],
    ['wc-ajax with another action in the body', `${SHOP}/?wc-ajax=acme_x`, 'wc-ajax=acme_y', FORM],
    ['wc-ajax twice in the body', `${SHOP}/`, 'wc-ajax=acme_x&wc-ajax=acme_y', FORM],
    ['wc-ajax encoded twice', `${SHOP}/?wc%252Dajax=acme_x`, '{}', JSON_CT],
    ['wc-ajax in the path', `${SHOP}/wc-ajax/acme_x`, '{}', JSON_CT],
    ['wc-ajax inside a value', `${SHOP}/?wc-ajax=acme_x&note=wc-ajax`, '{}', JSON_CT],
    ['wc-ajax in a JSON body read as a form', `${SHOP}/?wc-ajax=acme_x`, '{"wc-ajax":"acme_x"}', FORM],
    ['an admin-ajax action that differs between URL and body', `${SHOP}/wp-admin/admin-ajax.php?action=acme_x`, 'action=acme_y', FORM],
    ['two admin-ajax actions in the body', `${SHOP}/wp-admin/admin-ajax.php`, 'action=acme_x&action=acme_y', FORM],
    ['an admin-ajax request without an action', `${SHOP}/wp-admin/admin-ajax.php`, 'n=1', FORM],
    ['an admin-post action, which runs other hooks', `${SHOP}/wp-admin/admin-post.php`, 'action=acme_x', FORM],
    ['an admin-ajax action in a multipart body', `${SHOP}/wp-admin/admin-ajax.php`, '--b\r\nContent-Disposition: form-data; name="action"\r\n\r\nacme_x\r\n--b--\r\n', { 'content-type': 'multipart/form-data; boundary=b' }],
    ['an admin-ajax action in the query with a multipart body', `${SHOP}/wp-admin/admin-ajax.php?action=acme_x`, '--b\r\nContent-Disposition: form-data; name="action"\r\n\r\nacme_y\r\n--b--\r\n', { 'content-type': 'multipart/form-data; boundary=b' }],
    ['an admin-ajax action in a body too large to read', `${SHOP}/wp-admin/admin-ajax.php`, `action=acme_x&pad=${'a'.repeat(GATE_READ_MAX_BYTES)}`, FORM],
    ['a wc-ajax action in a body too large to read', `${SHOP}/?wc-ajax=acme_x`, `pad=${'a'.repeat(GATE_READ_MAX_BYTES)}&wc-ajax=acme_x`, FORM],
    ['two doors at once', `${SHOP}/wp-json/acme-pay/v1/x?wc-ajax=acme_x`, '{}', JSON_CT],
  ] as const)('is not offered for %s', (_how, url, body, headers) => {
    // The write goes through a door all the same: the question is asked as before.
    expect(goesThroughPluginDoor(url, 'POST', body, headers)).toBe(true);
    expect(pluginDoorOffer(url, 'POST', body, headers)).toBeNull();
  });

  // CONTROL for the table above: without the second reading, each is offered.
  it('is offered once the second reading is gone', () => {
    expect(pluginDoorOffer(`${SHOP}/wp-json/acme-pay/v1/x`, 'POST', '{}', JSON_CT)).not.toBeNull();
    expect(pluginDoorOffer(`${SHOP}/?wc-ajax=acme_x`, 'POST', 'n=1', FORM)).not.toBeNull();
    expect(pluginDoorOffer(`${SHOP}/wp-admin/admin-ajax.php`, 'POST', 'action=acme_x', FORM)).not.toBeNull();
  });
});

describe('the doors no yes is offered for', () => {
  it.each([
    ['PayPal Payments\' wc-ajax order', `${SHOP}/?wc-ajax=ppc-create-order`, '{}', JSON_CT],
    ['Stripe\'s wc-ajax action', `${SHOP}/?wc-ajax=wc_stripe_create_order`, '{}', JSON_CT],
    ['Stripe\'s namespace', `${SHOP}/wp-json/wc-stripe/v1/x`, '{}', JSON_CT],
    ['a PayPal namespace', `${SHOP}/wp-json/ppcp/v1/x`, '{}', JSON_CT],
    ['Mollie\'s admin-ajax action', `${SHOP}/wp-admin/admin-ajax.php`, 'action=mollie_apple_pay_x', FORM],
    ['Payrexx\'s namespace', `${SHOP}/wp-json/payrexx/v1/x`, '{}', JSON_CT],
    ['TWINT\'s namespace', `${SHOP}/wp-json/acme-twint/v1/x`, '{}', JSON_CT],
  ] as const)('%s', (_how, url, body, headers) => {
    expect(goesThroughPluginDoor(url, 'POST', body, headers)).toBe(true);
    expect(pluginDoorOffer(url, 'POST', body, headers)).toBeNull();
  });

  it('reads the provider\'s name in either spelling', () => {
    for (const name of ['wc_stripe_x', 'wc-stripe/v1', 'ppc-create-order', 'ppc_x', 'ppcp/v1', 'acme/ppcp-x', 'mollie/v1', 'payrexx_x', 'twint/v1', 'WC-PayPal-x']) expect(isPaymentDoorName(name), name).toBe(true);
    for (const name of ['acme-pay/v1', 'acme_x', 'appcx', 'shipping/v1']) expect(isPaymentDoorName(name), name).toBe(false);
  });

  it('holds a payment provider\'s door even with a yes stored for it', () => {
    const allows = allow(['shop.example.com', 'wc_ajax', 'ppc-create-order'], ['shop.example.com', 'rest', 'payrexx/v1']);
    expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=ppc-create-order`, 'POST', '{}', JSON_CT, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.wc_ajax });
    expect(outboundEffectOfWrite(`${SHOP}/wp-json/payrexx/v1/x`, 'POST', '{}', JSON_CT, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.rest });
  });

  it.each([
    ['the classic checkout beside the door', `${SHOP}/?wc-ajax=acme_x`, 'woocommerce_checkout_place_order=1', FORM, 'POST'],
    ['a tool call beside the door', `${SHOP}/wp-json/acme-pay/v1/x`, '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"x"}}', JSON_CT, 'POST'],
    ['a route that is not plain beside the door', `${SHOP}/?rest_route=/acme-pay/v1/x%20y`, '{}', JSON_CT, 'POST'],
    ['a delete', `${SHOP}/wp-json/acme-pay/v1/x`, undefined, JSON_CT, 'DELETE'],
  ] as const)('is not offered where another reason holds the write too: %s', (_how, url, body, headers, method) => {
    expect(pluginDoorOffer(url, method, body, headers)).toBeNull();
  });

  it('is not offered for a read', () => {
    expect(pluginDoorOffer(`${SHOP}/wp-json/acme-pay/v1/x`, 'GET', undefined, JSON_CT)).toBeNull();
  });
});

describe('a door the owner let be treated like any other write', () => {
  const host = 'shop.example.com';

  it('no longer holds a write through that door on that shop, for every reader', () => {
    const allows = allow([host, 'rest', 'ns-a/v1']);
    const url = `${SHOP}/wp-json/ns-a/v1/orders/5`;
    // CONTROL: held without the yes.
    expect(outboundEffectOfWrite(url, 'POST', '{"x":1}', JSON_CT)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.rest });
    expect(outboundEffectOfWrite(url, 'POST', '{"x":1}', JSON_CT, allows)).toBeNull();
    expect(outboundEffectReasons(url, 'POST', '{"x":1}', JSON_CT, allows)).toEqual([]);
    expect(goesThroughPluginDoor(url, 'POST', '{"x":1}', JSON_CT, allows)).toBe(false);
    // A bulk run's reading of a planned after-state.
    expect(outboundEffectField(url, { x: 1 }, allows)).toBeNull();
    expect(outboundEffectField(url, { x: 1 })).not.toBeNull();
  });

  it.each([
    ['another version', `${SHOP}/wp-json/ns-a/v2/orders`],
    ['a segment that only starts like the version', `${SHOP}/wp-json/ns-a/v1x/orders`],
    ['another namespace with the same version', `${SHOP}/wp-json/ns-b/v1/orders`],
    ['a namespace that only starts like it', `${SHOP}/wp-json/ns-ab/v1/orders`],
    ['the same door on another shop', 'https://other.example.com/wp-json/ns-a/v1/orders'],
    ['the same door on the shop over http', 'http://shop.example.com/wp-json/ns-a/v1/orders'],
  ] as const)('still holds %s', (_how, url) => {
    expect(outboundEffectOfWrite(url, 'POST', '{"x":1}', JSON_CT, allow([host, 'rest', 'ns-a/v1']))).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.rest });
  });

  it('matches a wc-ajax action exactly', () => {
    const allows = allow([host, 'wc_ajax', 'x']);
    expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=x`, 'POST', '{}', JSON_CT, allows)).toBeNull();
    for (const other of ['y', 'x2', 'xx']) {
      expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=${other}`, 'POST', '{}', JSON_CT, allows), other).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.wc_ajax });
    }
    // The same name as an admin-ajax action is another door.
    expect(outboundEffectOfWrite(`${SHOP}/wp-admin/admin-ajax.php`, 'POST', 'action=x', FORM, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.admin_ajax });
  });

  // WordPress runs `wc_ajax_{action}` and `wp_ajax_{action}` by the name as written: another case
  // is another hook, possibly another plugin's.
  it.each([
    ['wc_ajax', `${SHOP}/?wc-ajax=ACME_X`, '{}', JSON_CT, `${SHOP}/?wc-ajax=acme_x`],
    ['admin_ajax', `${SHOP}/wp-admin/admin-ajax.php`, 'action=ACME_X', FORM, `${SHOP}/wp-admin/admin-ajax.php`],
  ] as const)('matches a %s action in its case: another case stays held', (door, url, body, headers, control) => {
    const allows = allow([host, door, 'acme_x']);
    expect(outboundEffectOfWrite(url, 'POST', body, headers, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS[door] });
    // CONTROL: the action as allowed is lifted.
    expect(outboundEffectOfWrite(control, 'POST', door === 'admin_ajax' ? 'action=acme_x' : body, headers, allows)).toBeNull();
  });

  // A route under a first segment of WordPress's or WooCommerce's own is never named, so no yes
  // stored for a bare `wc` or `wp` lifts it; nor a route that names a payment provider anywhere.
  it.each([
    ['a versionless route under wc', `${SHOP}/wp-json/wc/acme/x`, 'wc'],
    ['the versionless cart extensions', `${SHOP}/wp-json/wc/store/cart/extensions`, 'wc'],
    ['the versioned cart extensions', `${SHOP}/wp-json/wc/store/v1/cart/extensions`, 'wc/store/v1'],
    ['the cart extensions as a rest_route', `${SHOP}/?rest_route=/wc/store/cart/extensions`, 'wc'],
    ['WooCommerce\'s point-of-sale namespace', `${SHOP}/wp-json/wc/pos/v1/orders`, 'wc/pos/v1'],
    ['a commerce-protocol namespace under wc', `${SHOP}/wp-json/wc/ucp/v1/checkout`, 'wc/ucp/v1'],
    ['a commerce-protocol namespace on its own', `${SHOP}/wp-json/ucp/v1/checkout`, 'ucp/v1'],
    ['an agent-readiness namespace', `${SHOP}/wp-json/agent-readiness/v1/order`, 'agent-readiness/v1'],
    ['a versionless payment route under wc', `${SHOP}/wp-json/wc/stripe/x`, 'wc'],
    ['a route under wp', `${SHOP}/wp-json/wp/acme/x`, 'wp'],
    ['a route under batch', `${SHOP}/wp-json/batch/acme/x`, 'batch'],
    ['a route under oembed', `${SHOP}/wp-json/oembed/acme/x`, 'oembed'],
    ['a route under wccom-site', `${SHOP}/wp-json/wccom-site/acme/x`, 'wccom-site'],
    ['a route under woocommerce', `${SHOP}/wp-json/woocommerce/acme/v1/x`, 'woocommerce/acme/v1'],
    ['a route under woocommerce-email-editor', `${SHOP}/wp-json/woocommerce-email-editor/acme/x`, 'woocommerce-email-editor'],
    ['a route under jetpack', `${SHOP}/wp-json/jetpack/acme/x`, 'jetpack'],
    ['Jetpack\'s modules under wpcom', `${SHOP}/wp-json/wpcom/v2/memberships/status`, 'wpcom/v2'],
    ['a versionless route under wpcom', `${SHOP}/wp-json/wpcom/acme/x`, 'wpcom'],
    ['a wpcom route as a rest_route', `${SHOP}/?rest_route=/wpcom/v2/memberships/status`, 'wpcom/v2'],
    ['a route under ucp', `${SHOP}/wp-json/ucp/acme/x`, 'ucp'],
    ['a route under agent-readiness', `${SHOP}/wp-json/agent-readiness/acme/x`, 'agent-readiness'],
    ['a route under a wc- segment', `${SHOP}/wp-json/wc-acme/v1/x`, 'wc-acme/v1'],
    ['a route under a wp- segment', `${SHOP}/wp-json/wp-acme/v1/x`, 'wp-acme/v1'],
    ['a payment route below a plugin\'s namespace', `${SHOP}/wp-json/acme/v1/stripe-intent`, 'acme/v1'],
  ] as const)('offers nothing for %s, and a yes stored for its first segment lifts nothing', (_how, url, stored) => {
    expect(pluginDoorOffer(url, 'POST', '{"x":1}', JSON_CT)).toBeNull();
    expect(outboundEffectOfWrite(url, 'POST', '{"x":1}', JSON_CT, allow([host, 'rest', stored]))).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.rest });
  });

  it('tells a part not read beside an allowed door only where a part is in fact not read', () => {
    const url = `${SHOP}/wp-json/wc/v3/orders/5?wc-ajax=acme_x`;
    const allows = allow([host, 'wc_ajax', 'acme_x']);
    // CONTROL: without the yes, the door is named.
    expect(outboundEffectReasons(url, 'POST', '{"x":1}', JSON_CT)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax]);
    // With the yes the write is still held, as `wc-ajax` reads every field, but every name is
    // read: no reason is made up, the general note stands.
    expect(outboundEffectOfWrite(url, 'POST', '{"x":1}', JSON_CT, allows)).not.toBeNull();
    expect(outboundEffectReasons(url, 'POST', '{"x":1}', JSON_CT, allows)).toEqual([]);
    // An entry it meets is named, as without the key.
    expect(outboundEffectReasons(url, 'POST', '{"status":"cancelled"}', JSON_CT, allows))
      .toEqual(outboundEffectReasons(`${SHOP}/wp-json/wc/v3/orders/5`, 'POST', '{"status":"cancelled"}', JSON_CT));
    // A name that is in fact not read is told.
    expect(outboundEffectReasons(url, 'POST', 'x-y=1', FORM, allows)).toEqual([UNCLEAR_SAYS.part_unread]);
  });

  it('still holds a door whose name is not read exactly', () => {
    const allows = allow([host, 'wc_ajax', 'x']);
    expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=x`, 'POST', 'wc-ajax=y', FORM, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.wc_ajax });
    expect(outboundEffectOfWrite(`${SHOP}/?wc%252Dajax=x`, 'POST', '{}', JSON_CT, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.wc_ajax });
    // A multipart body whose parts may name another action than the query.
    const parts = '--b\r\nContent-Disposition: form-data; name="action"\r\n\r\ny\r\n--b--\r\n';
    expect(outboundEffectOfWrite(`${SHOP}/wp-admin/admin-ajax.php?action=x`, 'POST', parts, { 'content-type': 'multipart/form-data; boundary=b' }, allow([host, 'admin_ajax', 'x'])))
      .toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.admin_ajax });
    // An admin-ajax request that names admin-post besides.
    expect(outboundEffectOfWrite(`${SHOP}/wp-admin/admin-ajax.php?to=admin-post`, 'POST', 'action=x', FORM, allow([host, 'admin_ajax', 'x'])))
      .toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.admin_ajax });
    // CONTROL: the same yes lifts the plain request.
    expect(outboundEffectOfWrite(`${SHOP}/wp-admin/admin-ajax.php?action=x`, 'POST', 'n=1', FORM, allow([host, 'admin_ajax', 'x']))).toBeNull();
  });

  it('lifts only the door: what else holds the write still does', () => {
    const allows = allow([host, 'wc_ajax', 'acme_x']);
    expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=acme_x`, 'POST', 'woocommerce_checkout_place_order=1', FORM, allows)).not.toBeNull();
    // A second door the yes does not name.
    expect(outboundEffectOfWrite(`${SHOP}/wp-json/acme-pay/v1/x?wc-ajax=acme_x`, 'POST', '{}', JSON_CT, allows)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.rest });
  });

  // A WordPress network in subfolders of one host is one shop to the key: its sites share a yes.
  it('is the same yes for a site of a network in a subfolder of the shop', () => {
    expect(outboundEffectOfWrite(`${SHOP}/site2/wp-json/ns-a/v1/x`, 'POST', '{}', JSON_CT, allow([host, 'rest', 'ns-a/v1']))).toBeNull();
  });

  it('is read from the engine\'s source when the caller passes none, one snapshot per reading', () => {
    const url = `${SHOP}/wp-json/ns-a/v1/x`;
    let reads = 0;
    setPluginDoorAllowSource(() => { reads += 1; return allow([host, 'rest', 'ns-a/v1']); });
    expect(outboundEffectOfWrite(url, 'POST', '{}', JSON_CT)).toBeNull();
    expect(reads).toBe(1);
    expect(pluginDoorAllowSnapshot().size).toBe(1);
    // The yes taken back: held again.
    setPluginDoorAllowSource(() => new Set());
    expect(outboundEffectOfWrite(url, 'POST', '{}', JSON_CT)).not.toBeNull();
    // A source that fails allows nothing.
    setPluginDoorAllowSource(() => { throw new Error('db gone'); });
    expect(outboundEffectOfWrite(url, 'POST', '{}', JSON_CT)).not.toBeNull();
    // Without a source, nothing either.
    setPluginDoorAllowSource(null);
    expect(outboundEffectOfWrite(url, 'POST', '{}', JSON_CT)).not.toBeNull();
  });
});
