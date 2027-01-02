import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkMarkup, shortcodeAddedBy, type MarkupRefusal } from './bulk-html.js';
import { runBulkJudge, runsShortcodesOf, verdictTextRefusalOf, type BulkJudgeDeps } from './bulk-judge.js';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { mintBulkContract, planExternal } from './bulk-external.js';
import { judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import { detectSecretInContent } from '../tools/builtin/http.js';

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
    const woo = { listForm: 'woocommerce' as const, storeHost: STORE, startDomains: [], runsShortcodes: true };
    expect(verdictTextRefusalOf({ description: '<p>Brot [product_page id="1"]</p>' }, before, woo)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ short_description: 'kurz [audio]' }, before, woo)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ description: '<p>Brot frisch</p>' }, before, woo)).toBeNull();
  });

  it('passes it on a Shopify run, whose shop runs none', () => {
    const shopify = { listForm: 'shopify' as const, storeHost: 'acme.myshopify.com', startDomains: [], runsShortcodes: false };
    expect(verdictTextRefusalOf({ descriptionHtml: '<p>Brot [Neu]</p>' }, before, shopify)).toBeNull();
  });
});

describe('a target whose shop runs shortcodes, with a list or without one', () => {
  const at = (path: string): string => `https://${STORE}${path}`;

  it('is told by a WooCommerce list, or by an address under a WordPress or WooCommerce namespace behind any prefix, or any namespace under wp-json or index.php, in any case', () => {
    expect(runsShortcodesOf('woocommerce', at('/x'))).toBe(true);
    for (const path of [
      '/wp-json/wc/v3/products/7', '/wp-json/wc/v3/products/7/variations/9', '/wp-json/wc/v2/products/7',
      '/wp-json/wc/V3/Products/7', '/api/wc/v3/products/7', '/wp-json/wp/v2/posts/7', '/wp-json/wp/v2/pages/7',
      '/index.php/wc/v3/products/7', '/api/wp/v2/posts/7', '/wp-json/wc-analytics/x/7', '/wp-json/myplugin/v1/items/7',
      '/wp-json/wc/v3/products/%2537', '/%2577p-json/myplugin/v1/7', '/wp-json;x/myplugin/v1/7',
    ]) expect(runsShortcodesOf(null, at(path)), path).toBe(true);
  });

  it('is not told by another address, a Shopify target or a workspace row', () => {
    expect(runsShortcodesOf(null, at('/products/7'))).toBe(false);
    expect(runsShortcodesOf(null, at('/api/v1/items/7'))).toBe(false);
    expect(runsShortcodesOf('shopify', 'gid://shopify/Product/7')).toBe(false);
    expect(runsShortcodesOf('shopify', 'https://acme.myshopify.com/admin/api/2025-01/graphql.json')).toBe(false);
    expect(runsShortcodesOf(null, 'B01')).toBe(false);
  });

  it('refuses a new shortcode in every text field of such a target without a list form, a purchase note included', () => {
    const run = { listForm: null, storeHost: STORE, startDomains: [], runsShortcodes: true };
    const before = { description: 'Brot', purchase_note: 'Danke' };
    expect(verdictTextRefusalOf({ description: 'Brot [product_page id="1"]' }, before, run)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ purchase_note: 'Danke [gallery]' }, before, run)).toEqual({ reason: 'shortcode_added' });
    expect(verdictTextRefusalOf({ description: 'Brot frisch' }, before, run)).toBeNull();
  });

  it('passes a shortcode such a field holds, and a new one where the shop runs none', () => {
    const before = { description: '[gallery] alt' };
    expect(verdictTextRefusalOf({ description: '[gallery] neu' }, before, { listForm: null, storeHost: STORE, startDomains: [], runsShortcodes: true })).toBeNull();
    expect(verdictTextRefusalOf({ description: '[gallery] [x]' }, before, { listForm: null, storeHost: STORE, startDomains: [], runsShortcodes: false })).toBeNull();
  });
});

describe('a link a text field of such a target may print', () => {
  const run = { listForm: null, storeHost: STORE, startDomains: ['partner.example'], runsShortcodes: true };

  it('refuses a held shortcode\'s link moved to a foreign domain, in a pair or an attribute, on a run without a list', () => {
    expect(verdictTextRefusalOf(
      { purchase_note: 'Danke [embed]https://evil.example/v[/embed]' }, { purchase_note: 'Danke [embed]https://shop.example.com/v[/embed]' }, run,
    )).toEqual({ reason: 'new_link_domain', linkDomain: 'evil.example', linkDomainWritten: 'evil.example' });
    expect(verdictTextRefusalOf(
      { description: '[video src="https://evil.example/a.mp4"] Brot' }, { description: '[video src="https://shop.example.com/a.mp4"] Brot' }, run,
    )).toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
  });

  it('names the domain of a link a before-image past the reading bounds may already hold, as not known', () => {
    const deep = `${'<div>'.repeat(600)}<a href="https://evil.example/a">x</a>`;
    expect(verdictTextRefusalOf({ purchase_note: `${deep}\nhttps://evil.example/x` }, { purchase_note: deep }, run))
      .toEqual({ reason: 'new_link_domain_unread', linkDomain: 'evil.example', linkDomainWritten: 'evil.example' });
  });

  it('refuses a foreign URL alone on a line, which the shop may embed, and names its domain', () => {
    expect(verdictTextRefusalOf({ purchase_note: 'Danke\nhttps://Evil.example/x' }, { purchase_note: 'Danke' }, run))
      .toEqual({ reason: 'new_link_domain', linkDomain: 'evil.example', linkDomainWritten: 'Evil.example' });
  });

  it('refuses a script scheme in a held shortcode for its scheme, naming no domain', () => {
    expect(verdictTextRefusalOf(
      { purchase_note: 'Danke [embed]javascript:alert(1)[/embed]' }, { purchase_note: 'Danke [embed]https://shop.example.com/v[/embed]' }, run,
    )).toEqual({ reason: 'url_scheme' });
  });

  it('passes a link to the store, a start domain or a domain the field already links to', () => {
    const before = { purchase_note: 'Danke [embed]https://shop.example.com/v[/embed]' };
    expect(verdictTextRefusalOf({ purchase_note: 'Merci [embed]https://shop.example.com/w[/embed]' }, before, run)).toBeNull();
    expect(verdictTextRefusalOf({ purchase_note: 'Danke [embed]https://partner.example/v[/embed]' }, before, run)).toBeNull();
    expect(verdictTextRefusalOf({ purchase_note: 'Danke\nhttps://www.shop.example.com/x' }, { purchase_note: 'Danke' }, run)).toBeNull();
    expect(verdictTextRefusalOf(
      { purchase_note: 'Neu\nhttps://video.example/b' }, { purchase_note: 'Alt\nhttps://video.example/a' }, run,
    )).toBeNull();
  });

  it('passes a foreign URL among words, which the shop does not embed', () => {
    expect(verdictTextRefusalOf({ purchase_note: 'Siehe https://evil.example/x hier' }, { purchase_note: 'Danke' }, run)).toBeNull();
  });

  it('refuses it on a text field of a WooCommerce list that holds no HTML, the purchase note', () => {
    const woo = { listForm: 'woocommerce' as const, storeHost: STORE, startDomains: [], runsShortcodes: true };
    expect(verdictTextRefusalOf({ purchase_note: 'Danke\nhttps://evil.example/x' }, { purchase_note: 'Danke' }, woo))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
  });

  it('passes a data-store row keyed by a WordPress-shaped address, whose run has no host and writes no shop', () => {
    const key = 'https://firma.example/';
    const rows = { listForm: null, storeHost: null, startDomains: [], runsShortcodes: runsShortcodesOf(null, key) };
    expect(rows.runsShortcodes).toBe(true);
    expect(verdictTextRefusalOf({ note: 'Merci' }, { note: 'Danke' }, rows)).toBeNull();
    expect(verdictTextRefusalOf({ note: 'Danke\nhttps://evil.example/x' }, { note: 'Danke' }, rows)).toBeNull();
  });

  it('CONTROL: passes the same foreign links where the shop runs no shortcodes', () => {
    const plain = { ...run, runsShortcodes: false };
    expect(verdictTextRefusalOf({ purchase_note: 'Danke\nhttps://evil.example/x' }, { purchase_note: 'Danke' }, plain)).toBeNull();
    expect(verdictTextRefusalOf(
      { purchase_note: 'Danke [embed]https://evil.example/v[/embed]' }, { purchase_note: 'Danke [embed]https://shop.example.com/v[/embed]' }, plain,
    )).toBeNull();
  });
});

describe('a value the before-image holds, by the place it holds it at', () => {
  const run = { listForm: null, storeHost: STORE, startDomains: [], runsShortcodes: true };
  const before = 'Danke [b]evil.example/x[/b] [embed]https://shop.example.com/v[/embed]';

  it('refuses a value held as a pair\'s text when it moves into another pair that prints it as a link', () => {
    expect(verdictTextRefusalOf({ purchase_note: 'Danke [b]Brot[/b] [embed]evil.example/x[/embed]' }, { purchase_note: before }, run))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
    expect(reason(`<p>${before}</p>`, '<p>Danke [b]Brot[/b] [embed]evil.example/x[/embed]</p>', true)).toBe('new_link_domain');
  });

  it('passes the same value where the before-image holds it, its text changed around it', () => {
    expect(verdictTextRefusalOf({ purchase_note: 'Merci [b]evil.example/x[/b] [embed]https://shop.example.com/v[/embed]' }, { purchase_note: before }, run)).toBeNull();
    expect(reason(`<p>${before}</p>`, '<p>Merci [b]evil.example/x[/b] [embed]https://shop.example.com/v[/embed]</p>', true)).toBe('ok');
  });

  it('reads a pair\'s text by the pair\'s opening tag, apart from the text before its closing tag', () => {
    // The closing-tag text is held as `embed` in both; only the pair moved from `b` to `embed`.
    const was = '[b]evil.example/x[/b] [a]evil.example/x[/embed]';
    expect(verdictTextRefusalOf({ purchase_note: '[embed]evil.example/x[/embed]' }, { purchase_note: was }, run))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
  });

  it('reads the text before a closing tag by the closing tag\'s name, apart from its pair', () => {
    // The pair is held as `embedx` in both; only the closing tag changed.
    const was = '[embedx]evil.example/x[/embed]';
    expect(verdictTextRefusalOf({ purchase_note: '[embedx]evil.example/x[/embedx]' }, { purchase_note: was }, run))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
  });

  it('reads a pair\'s text with the attributes of its opening tag: texts swapped between them are checked', () => {
    const was = '[x link="0"]evil.example/x[/x] [x link="1"]Shop[/x]';
    expect(verdictTextRefusalOf({ purchase_note: '[x link="1"]evil.example/x[/x] [x link="0"]Shop[/x]' }, { purchase_note: was }, run))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
  });

  it('reads an escaped pair apart from one that runs: texts swapped between them are checked', () => {
    const was = '[[embed]evil.example/x[/embed]] [embed]https://shop.example.com/v[/embed]';
    expect(verdictTextRefusalOf({ purchase_note: '[embed]evil.example/x[/embed] [[embed]https://shop.example.com/v[/embed]]' }, { purchase_note: was }, run))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
    expect(verdictTextRefusalOf({ purchase_note: '[[b]evil.example/x[/b] ]' }, { purchase_note: '[[b]evil.example/x[/b]]' }, run))
      .toMatchObject({ reason: 'new_link_domain', linkDomain: 'evil.example' });
  });

  it('reads an attribute by its shortcode and name: a held value under another attribute or shortcode is checked', () => {
    const check = (was: string, now: string) => checkMarkup({ before: was, after: now, storeHost: STORE, startDomains: [], runsShortcodes: false });
    expect(reason('<p>[x title="evil.example/a" src="/a.mp4"]</p>', '<p>[x title="evil.example/a" src="/a.mp4"] neu</p>', true)).toBe('ok');
    expect(check('<p>[x TITLE="evil.example/a"]</p>', '<p>[x title="evil.example/a"]</p>')).toMatchObject({ ok: true });
    expect(check('<p>[x title="evil.example/a"]</p>', '<p>[x src="evil.example/a"]</p>'))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>[x title="evil.example/a"]</p>', '<p>[y title="evil.example/a"]</p>'))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
  });

  it('reads a positional attribute by its index, an empty one taking none', () => {
    const check = (was: string, now: string) => checkMarkup({ before: was, after: now, storeHost: STORE, startDomains: [], runsShortcodes: false });
    expect(check('<p>[x "evil.example/a" "b"]</p>', '<p>[x "b" "evil.example/a"]</p>'))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>[x "evil.example/a"]</p>', '<p>[x "" "evil.example/a"]</p>')).toMatchObject({ ok: true });
  });
});

describe('a value the before-image holds where WordPress does not run it', () => {
  const check = (was: string, now: string, runsShortcodes: boolean) =>
    checkMarkup({ before: was, after: now, storeHost: STORE, startDomains: [], runsShortcodes });

  it('reads a pair by every start of its name that WordPress may end the name at', () => {
    // Where `a` is registered, WordPress may read `[a.b]` as `a` with an attribute `.b`, enclosing up to `[/a]`.
    expect(check('<p>[/a] [a.b]evil.example/x[/a.b]</p>', '<p>[a.b]evil.example/x[/a.b] [/a]</p>', true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>[a.b]evil.example/x[/a.b]</p>', '<p>[a.b]evil.example/x[/a]</p>', false))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    // A start WordPress never ends the name at (`a` in `[ab]`) is no reading, and the value stays held.
    expect(check('<p>[/a] [ab]evil.example/x[/ab]</p>', '<p>[ab]evil.example/x[/ab] [/a]</p>', true)).toMatchObject({ ok: true });
    expect(check('<p>[/a] [a.b]evil.example/x[/a.b]</p>', '<p>Neu [/a] [a.b]evil.example/x[/a.b]</p>', true)).toMatchObject({ ok: true });
  });

  it('refuses a value whose shorter starts would read too much of it, and reads a few', () => {
    const name = (n: number) => Array.from({ length: n }, () => 'a').join('.');
    const value = (starts: number) => {
      const closers = Array.from({ length: starts }, (_, k) => `[/${name(k + 1)}]`).join('');
      return `<p>[${name(starts + 1)}]x[/${name(starts + 1)}]${closers}</p>`;
    };
    expect(check('<p>x</p>', value(30), false)).toMatchObject({ ok: false, reason: 'shortcode_unreadable' });
    expect(check('<p>x</p>', value(2), false)).toMatchObject({ ok: true });
  });

  it('reads a tag that closes itself as no pair: a later pair of its name is read', () => {
    // WordPress closes `[a /]` on its own and runs `[a]…[/a]` with the address as its text.
    expect(check('<p>[a /][a]Hallo[y /][/a]</p>', '<p>[a /][a]https://evil.example/x[y /][/a]</p>', true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>[a /][a]Hallo[y /][/a]</p>', '<p>[a /][a]Servus[y /][/a]</p>', true)).toMatchObject({ ok: true });
  });

  it('checks a pair that leaves an escaped pair it stood in', () => {
    const was = '<p>[[outer][x]evil.example/x[/x][/outer]]</p>';
    expect(check(was, '<p>[x]evil.example/x[/x]</p>', true)).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
  });

  it('checks a pair that leaves an HTML comment or a CDATA section it stood in', () => {
    expect(check('<p>Hallo</p><!-- [embed]evil.example/x[/embed] -->', '<p>Hallo</p>[embed]evil.example/x[/embed]', true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>Hallo</p><![CDATA[ [embed]evil.example/x[/embed] ]]>', '<p>Hallo</p>[embed]evil.example/x[/embed]', true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    // A comment ends at the first `-->` after its `<!`: the pair after `<!-->` runs and is held as running.
    expect(check('<p>Hallo</p><!--> [embed]evil.example/x[/embed]', '<p>Neu</p><!--> [embed]evil.example/x[/embed]', true)).toMatchObject({ ok: true });
  });

  it('checks a pair the value keeps in a comment: a value has no inert place (too strict, never through)', () => {
    expect(check('<p>Hallo</p><!-- [embed]evil.example/x[/embed] -->', '<p>Neu</p><!-- [embed]evil.example/x[/embed] -->', true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>Hallo</p><!-- [embed]https://shop.example.com/v[/embed] -->', '<p>Neu</p><!-- [embed]https://shop.example.com/v[/embed] -->', true))
      .toMatchObject({ ok: true });
  });

  it('checks an escaped pair the value keeps while changing other text: a value has no inert place (too strict, never through)', () => {
    // `[y /]` right before the closing tag leaves no text before it: only the pair's place could hold the address.
    const held = '<p>[[x]https://evil.example/a[y /][/x]]</p>';
    expect(check(`<p>Hallo</p>${held}`, `<p>Neu</p>${held}`, true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>Hallo</p><p>[[x]https://shop.example.com/a[/x]]</p>', '<p>Neu</p><p>[[x]https://shop.example.com/a[/x]]</p>', true))
      .toMatchObject({ ok: true });
  });

  it('checks the text before a stray closing tag the value keeps: a value has no inert place (too strict, never through)', () => {
    // No `[z]` opens a pair, so `[/z]` closes none; the text before `[/z]` starts after `[y /]`. In a before-image that text is held apart.
    expect(check('<p>Hallo</p><p>[y /]https://evil.example/a[/z]</p>', '<p>Neu</p><p>[y /]https://evil.example/a[/z]</p>', true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>Hallo</p><p>[y /]https://shop.example.com/a[/z]</p>', '<p>Neu</p><p>[y /]https://shop.example.com/a[/z]</p>', true))
      .toMatchObject({ ok: true });
  });

  it('reads a pair that opens after a shorter reading\'s pair and closes after the longest reading\'s', () => {
    // Where `a` and `c` are registered, WordPress reads `[a.b]` as `a` up to `[/a]` and then runs `[c]` up to `[/c]`.
    const run = (address: string) => check(
      `<p>[a][/a] [c][/c] [a.b]${address}[/a.b]</p>`, `<p>[a.b]X[/a][c]${address}[/a.b][/c] [a]</p>`, true);
    expect(run('evil.example/x')).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(run('https://shop.example.com/x')).toMatchObject({ ok: true });
  });

  it('reads a pair that opens inside another pair and closes after it', () => {
    // Where `outer` is not registered, WordPress runs `[embed]` up to `[/embed]`, past `[/outer]`.
    const run = (address: string) => check(
      `<p>[outer][/outer] [embed][/embed] [y /]${address}</p>`, `<p>[outer][embed]${address}[y /][/outer][/embed]</p>`, true);
    expect(run('evil.example/x')).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(run('https://shop.example.com/x')).toMatchObject({ ok: true });
  });

  it('checks a pair across another pair that the value keeps (too strict, never through), and refuses a value with too many to read', () => {
    // A before-image is read across no pair: whether WordPress runs it there hangs on a registration.
    const across = (address: string) => `[outer][embed]${address}[y /][/outer][/embed]`;
    expect(check(`<p>Hallo</p><p>${across('partner.example/x')}</p>`, `<p>Neu</p><p>${across('partner.example/x')}</p>`, true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'partner.example' });
    expect(check(`<p>Hallo</p><p>${across('https://shop.example.com/x')}</p>`, `<p>Neu</p><p>${across('https://shop.example.com/x')}</p>`, true))
      .toMatchObject({ ok: true });
    const value = (n: number) => {
      const names = Array.from({ length: n }, (_, k) => `b${String(k)}`);
      return `<p>[o]${names.map((b) => `[${b}]`).join('')}[/o]${names.map((b) => `[/${b}]`).join('')}</p>`;
    };
    expect(check('<p>x</p>', value(60), false)).toMatchObject({ ok: false, reason: 'shortcode_unreadable' });
    expect(check('<p>x</p>', value(2), false)).toMatchObject({ ok: true });
  });

  it('reads no pair across another that closes at the same closing tag or by a start the name goes on after', () => {
    // `[a]` inside `[a]` closes at the outer pair's `[/a]`, which WordPress reads once; `[ab]` is no `[a]`.
    const same = '[a][a]evil.example/x[/a][/a]';
    expect(check(`<p>Hallo</p><p>${same}</p>`, `<p>Neu</p><p>${same}</p>`, true)).toMatchObject({ ok: true });
    const opener = (tag: string) => `[x]${tag}evil.example/x[y /][/ab][/x][/a]`;
    expect(check(`<p>Hallo</p><p>${opener('[ab]')}</p>`, `<p>Neu</p><p>${opener('[ab]')}</p>`, true)).toMatchObject({ ok: true });
    expect(check(`<p>Hallo</p><p>${opener('[a]')}</p>`, `<p>Neu</p><p>${opener('[a]')}</p>`, true))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
  });

  it('refuses a value that nests a shortcode below the deepest level read', () => {
    // Where the wrappers are not registered, WordPress runs `[embed]` at the top; below eight levels it is not read.
    const nested = (levels: number, address: string) => {
      const names = Array.from({ length: levels }, (_, k) => `w${String(k)}`);
      return `<p>${names.map((w) => `[${w}]`).join('')}[embed]${address}[y /][/embed]${[...names].reverse().map((w) => `[/${w}]`).join('')}</p>`;
    };
    expect(check('<p>x</p>', nested(8, 'https://evil.example/a'), false)).toMatchObject({ ok: false, reason: 'shortcode_unreadable' });
    expect(check('<p>x</p>', nested(7, 'https://evil.example/a'), false)).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    expect(check('<p>x</p>', nested(7, 'https://shop.example.com/a'), false)).toMatchObject({ ok: true });
  });

  it('holds a pair\'s text apart from the attributes of its tag only where the shop runs no shortcodes', () => {
    const was = '<p>[x link="0"]partner.example/x[/x]</p>';
    const now = '<p>[x link="1"]partner.example/x[/x]</p>';
    expect(check(was, now, false)).toMatchObject({ ok: true });
    expect(check(was, now, true)).toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'partner.example' });
  });

  it('holds a pair apart by the name it is read by, also where the shop runs no shortcodes', () => {
    // The text of `[a.b]` read as `a` is not the text of `[a.b]` read as `a.b`.
    const was = '<p>[a.b]partner.example/x[y /][/a.b] [a.b]partner.example/x[y /][/a][/a.b]</p>';
    expect(check(was, '<p>[a.b]partner.example/x[y /][/a][/a.b]</p>', false))
      .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'partner.example' });
  });

  it('holds an attribute and an embedded line in a comment of the before-image apart', () => {
    const shop = '[embed]https://shop.example.com/v[/embed]';
    const evil = '[embed]https://evil.example/b[/embed]';
    for (const held of ['<!-- [embed url="https://evil.example/a"] -->', '<!--\nhttps://evil.example/a\n-->']) {
      expect(check(`<p>A</p>${held} ${shop}`, `<p>A</p>${held} ${evil}`, true))
        .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    }
  });

  it('lends no domain from a full address WordPress prints as text', () => {
    const shop = '[embed]https://shop.example.com/v[/embed]';
    const evil = '[embed]https://evil.example/b[/embed]';
    for (const held of [
      '[[embed]https://evil.example/a[/embed]]', '[x /]https://evil.example/a[/x]',
      '<!-- [embed]https://evil.example/a[/embed] -->', '<![CDATA[ [embed]https://evil.example/a[/embed] ]]>',
    ]) {
      expect(check(`<p>Hallo</p>${held} ${shop}`, `<p>Hallo</p>${held} ${evil}`, true))
        .toMatchObject({ ok: false, reason: 'new_link_domain', detail: 'evil.example' });
    }
    // One in a pair that runs still lends its domain, one right after a comment's end too.
    for (const held of ['[embed]https://evil.example/a[/embed]', '<!-- c -->[embed]https://evil.example/a[/embed]']) {
      expect(check(`<p>Hallo</p>${held} ${shop}`, `<p>Hallo</p>${held} ${evil}`, true)).toMatchObject({ ok: true });
    }
  });
});

describe('a target address with a query', () => {
  const key = `https://${STORE}/blog/?rest_route=/wc/v3/products/7`;

  it('is not planned at all: a run\'s target carries no query, so its rest_route never routes a write', () => {
    const planned = planExternal([
      { target: key, after: { purchase_note: 'Danke' } },
      { target: `https://${STORE}/?rest_route=%2Fwc%2Fv3%2Fproducts%2F8`, after: { purchase_note: 'Danke' } },
    ], STORE, detectSecretInContent);
    expect(planned).toMatchObject([{ invalid: 'bad_url' }, { invalid: 'bad_url' }]);
  });
});

describe('a judged run without a list', () => {
  let dir: string;
  let engineDb: EngineDb;
  let ledger: BulkLedger;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-bulk-shortcode-added-'));
    engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
    ledger = new BulkLedger(engineDb, null);
  });
  afterEach(() => {
    engineDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const rule = normalizeJudgeRule({ rule: 'Rewrite the note.', schema: { purchase_note: { type: 'string', maxLength: 500 } } });

  /** Judge one target at `key` with a stub model that answers `after`; its preview row. */
  async function judged(key: string, after: Record<string, unknown>): Promise<{ change: string; error: string | null | undefined }> {
    const targets = planExternal([{ target: key, after: judgeTemplate(rule) }], STORE, detectSecretInContent);
    const keys = targets.filter((t) => !('invalid' in t)).map((t) => t.key);
    const out = ledger.recordExternalPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: STORE, targets, contract: mintBulkContract(STORE, keys), judge: rule });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    if (!ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 2 }).ok) throw new Error('not started');
    const [seq] = ledger.listUnread(id);
    expect(ledger.recordRead(id, seq!, { before: { purchase_note: 'Danke' } })).toBe(true);
    const call = (async () => ({ data: { keep: false, after }, inputTokens: 1, outputTokens: 1, costUsd: 0.001, modelId: 'claude-haiku-4-5' })) as unknown as BulkJudgeDeps['call'];
    await runBulkJudge(id, {
      ledger, call,
      resolveModel: (tier) => ({ tier, modelId: 'claude-haiku-4-5', client: {} as never }),
      gate: async () => ({ runId: 'g', blockedReason: null }) as never,
      report: () => {}, bookSpend: () => undefined, settleSpend: () => {}, budgetAllows: () => true,
      scanSecret: () => null, maskVault: (t) => t,
    });
    const row = ledger.getPreview(id)[0]!;
    return { change: row.change, error: row.error };
  }

  it('refuses a verdict that adds a shortcode to a WooCommerce variation\'s purchase note', async () => {
    expect(await judged(`https://${STORE}/wp-json/wc/v2/products/7/variations/9`, { purchase_note: 'Danke [gallery]' }))
      .toEqual({ change: 'invalid', error: 'shortcode_added' });
  });

  it('refuses a verdict that puts a foreign URL alone on a line of a variation\'s purchase note', async () => {
    expect(await judged(`https://${STORE}/wp-json/wc/v2/products/7/variations/9`, { purchase_note: 'Danke\nhttps://evil.example/x' }))
      .toEqual({ change: 'invalid', error: 'new_link_domain' });
  });

  it('CONTROL: takes a verdict whose URL alone on a line is the store\'s', async () => {
    expect((await judged(`https://${STORE}/wp-json/wc/v2/products/7/variations/9`, { purchase_note: `Danke\nhttps://${STORE}/x` })).change).toBe('update');
  });

  it('CONTROL: takes the same verdict for an address no WordPress site serves', async () => {
    expect((await judged(`https://${STORE}/api/notes/7`, { purchase_note: 'Danke [gallery]' })).change).toBe('update');
  });
});
