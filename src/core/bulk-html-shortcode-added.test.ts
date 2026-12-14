import { describe, it, expect } from 'vitest';
import { checkMarkup, shortcodeAddedBy, type MarkupRefusal } from './bulk-html.js';
import { verdictTextRefusalOf, wooTargetOf } from './bulk-judge.js';

const STORE = 'shop.example.com';

function reason(before: string | null, after: string, runsShortcodes: boolean): MarkupRefusal | 'ok' {
  const r = checkMarkup({ before, after, storeHost: STORE, startDomains: [], runsShortcodes });
  return r.ok ? 'ok' : r.reason;
}

describe('checkMarkup on a shop that runs shortcodes', () => {
  it('refuses a new bracketed text, a registered name or not', () => {
    expect(reason('<p>Brot</p>', '<p>Brot [gallery ids="1"]</p>', true)).toBe('shortcode_added');
    expect(reason('<p>Brot</p>', '<p>Brot [Neu]</p>', true)).toBe('shortcode_added');
    expect(reason(null, 'Brot [x]', true)).toBe('shortcode_added');
  });

  it('passes a shortcode the field holds, its text changed around it', () => {
    expect(reason('<p>Alt</p>[gallery ids="1"]', '<p>Neu</p>[gallery ids="1"]', true)).toBe('ok');
    expect(reason('[embed]https://shop.example.com/v[/embed] alt', '[embed]https://shop.example.com/v[/embed] neu', true)).toBe('ok');
  });

  it('counts each tag: one more of a held shortcode is refused, as many as before pass', () => {
    expect(reason('<p>[x] a</p>', '<p>[x] a [x]</p>', true)).toBe('shortcode_added');
    expect(reason('<p>[x] a [x]</p>', '<p>[x] b [x]</p>', true)).toBe('ok');
    expect(shortcodeAddedBy('[x][x]', '[x]')).toBe('[x]');
    expect(shortcodeAddedBy('[x][x]', '[x][x]')).toBeNull();
  });

  it('reads opening, closing, nested and self-closing tags alike', () => {
    expect(reason('<p>[a]t</p>', '<p>[a]t[/a]</p>', true)).toBe('shortcode_added');
    expect(reason('<p>[a][/a]</p>', '<p>[a][b][/b][/a]</p>', true)).toBe('shortcode_added');
    expect(reason('<p>[a][b][/b][/a] x</p>', '<p>[a][b][/b][/a] y</p>', true)).toBe('ok');
    expect(reason('<p>t</p>', '<p>t [a /]</p>', true)).toBe('shortcode_added');
    expect(reason('<p>[a /] t</p>', '<p>[a /] u</p>', true)).toBe('ok');
    expect(shortcodeAddedBy('[a][b][/b][/a]', '[a][/a]')).toBe('[b]');
  });

  it('refuses a new shortcode as added, not as one to copy by hand, and a foreign link in it for the link', () => {
    expect(reason('<p>t</p>', '<p>t [x a="1 & 2"]</p>', true)).toBe('shortcode_added');
    expect(reason('<p>t</p>', '<p>t [embed]https://other.example/v[/embed]</p>', true)).toBe('new_link_domain');
  });

  it('refuses a bracket the canonical form sent spells from a reference', () => {
    expect(reason('<p>t</p>', '<p>t &#91;gallery&#93;</p>', true)).toBe('shortcode_added');
    // Held as references, it is not added: refused only as the shortcode the canonical form would change.
    expect(reason('<p>&#91;gallery&#93; a</p>', '<p>&#91;gallery&#93; b</p>', true)).toBe('shortcode_changed');
  });

  it('passes the same text where the shop runs no shortcodes', () => {
    expect(reason('<p>Brot</p>', '<p>Brot [gallery ids="1"]</p>', false)).toBe('ok');
    expect(reason('<p>[x] a</p>', '<p>[x] a [x]</p>', false)).toBe('ok');
  });
});

describe('a verdict\'s HTML fields by list form', () => {
  const before = { description: '<p>Brot</p>', short_description: 'kurz', descriptionHtml: '<p>Brot</p>' };

  it('refuses a new shortcode in either HTML field of a WooCommerce run', () => {
    const woo = { listForm: 'woocommerce' as const, storeHost: STORE, startDomains: [], wooTarget: true };
    expect(verdictTextRefusalOf({ description: '<p>Brot [product_page id="1"]</p>' }, before, woo)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ short_description: 'kurz [audio]' }, before, woo)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ description: '<p>Brot frisch</p>' }, before, woo)).toBeNull();
  });

  it('passes it on a Shopify run, whose shop runs none', () => {
    const shopify = { listForm: 'shopify' as const, storeHost: 'acme.myshopify.com', startDomains: [], wooTarget: false };
    expect(verdictTextRefusalOf({ descriptionHtml: '<p>Brot [Neu]</p>' }, before, shopify)).toBeNull();
  });
});

describe('a WooCommerce product, with a list or without one', () => {
  const WOO = 'https://shop.example.com/wp-json/wc/v3/products/7';

  it('is told by the list form or by the product\'s address', () => {
    expect(wooTargetOf('woocommerce', 'https://shop.example.com/x')).toBe(true);
    expect(wooTargetOf(null, WOO)).toBe(true);
    expect(wooTargetOf(null, 'https://shop.example.com/products/7')).toBe(false);
    expect(wooTargetOf('shopify', 'gid://shopify/Product/7')).toBe(false);
  });

  it('refuses a new shortcode in every text field of a product without a list form, a purchase note included', () => {
    const run = { listForm: null, storeHost: STORE, startDomains: [], wooTarget: true };
    const before = { description: 'Brot', purchase_note: 'Danke' };
    expect(verdictTextRefusalOf({ description: 'Brot [product_page id="1"]' }, before, run)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ purchase_note: 'Danke [gallery]' }, before, run)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ description: 'Brot frisch' }, before, run)).toBeNull();
  });

  it('passes a shortcode such a field holds, and a new one where the target is no WooCommerce product', () => {
    const before = { description: '[gallery] alt' };
    expect(verdictTextRefusalOf({ description: '[gallery] neu' }, before, { listForm: null, storeHost: STORE, startDomains: [], wooTarget: true })).toBeNull();
    expect(verdictTextRefusalOf({ description: '[gallery] [x]' }, before, { listForm: null, storeHost: STORE, startDomains: [], wooTarget: false })).toBeNull();
  });
});
