import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

import dns from 'node:dns/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_TARGET_TITLE_MAX, isWooProductKey } from './bulk-ledger.js';
import { BulkHostBudget, externalClient, mintBulkContract, planExternal, type ExternalClient } from './bulk-external.js';
import { decodeNameEntities, runBulkPreview, wooProductNameOf, wooProductSlugOf, type BulkPreviewDeps } from './bulk-preview.js';
import { setPinnedTransportForTests } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { detectSecretInContent } from '../tools/builtin/http.js';

/**
 * A WooCommerce product target is shown by its name: the preview's read of the product answers it,
 * and the ledger stores it as the target's title beside the before-image. Any other target keeps
 * none, and the name is never the plan's.
 */

const HOST = 'shop.example.com';
const WOO = (id: number): string => `https://${HOST}/wp-json/wc/v3/products/${String(id)}`;
const OTHER = (id: number): string => `https://${HOST}/products/${String(id)}`;

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

function serve(items: Map<string, Record<string, unknown>>): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (input) => {
    const item = items.get(new URL(input.url).pathname);
    if (!item) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(JSON.stringify(item), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

function client(keys: string[]): ExternalClient {
  return externalClient({
    contract: mintBulkContract(HOST, keys),
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers) => { headers['authorization'] = 'Bearer not-a-real-token-only-a-fixture'; return { id: 'fixture', grantId: 'grant-1' }; },
    rateLimit: () => null,
    rateLimitFreesInMs: () => null,
    scan: detectSecretInContent,
    connectedAccount: () => false,
    recordRead: null,
  });
}

function planRun(rows: { target: string; after: unknown }[]): string {
  const targets = planExternal(rows, HOST, detectSecretInContent);
  const keys = targets.filter((t) => !('invalid' in t)).map((t) => t.key);
  const out = ledger.recordExternalPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, contract: mintBulkContract(HOST, keys) });
  if (!out.ok) throw new Error(out.reason);
  if (!ledger.resumePreview(out.status.id).ok) throw new Error('not started');
  return out.status.id;
}

const deps = (c: ExternalClient): BulkPreviewDeps =>
  ({ ledger, clientFor: () => c, budget: new BulkHostBudget(10_000, 0), sleep: async () => {} });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-woo-name-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('wooProductNameOf', () => {
  it('names a WooCommerce product by the name its read answered, under a site in a subfolder too and with a closing slash', () => {
    expect(wooProductNameOf(WOO(11), { id: 11, name: 'Teekanne Gusseisen', price: '13.00' })).toBe('Teekanne Gusseisen');
    expect(wooProductNameOf(`https://${HOST}/shop/wp-json/wc/v3/products/7`, { name: 'Tasse' })).toBe('Tasse');
    expect(wooProductNameOf(`${WOO(11)}/`, { name: 'Teekanne' })).toBe('Teekanne');
  });

  it('names nothing for another target, a product without a name, or an answer that is not a record', () => {
    expect(wooProductNameOf(OTHER(11), { name: 'Teekanne' })).toBeUndefined();
    expect(wooProductNameOf(`https://${HOST}/wp-json/wc/v3/products/11/variations/3`, { name: 'Rot' })).toBeUndefined();
    expect(wooProductNameOf(`https://${HOST}/wp-json/wc/v3/products/categories`, { name: 'Küche' })).toBeUndefined();
    expect(wooProductNameOf(WOO(11), { title: 'Teekanne' })).toBeUndefined();
    expect(wooProductNameOf(WOO(11), { name: '   ' })).toBeUndefined();
    expect(wooProductNameOf(WOO(11), { name: 42 })).toBeUndefined();
    expect(wooProductNameOf(WOO(11), ['Teekanne'])).toBeUndefined();
    expect(wooProductNameOf(WOO(11), null)).toBeUndefined();
    expect(wooProductNameOf('not a url', { name: 'Teekanne' })).toBeUndefined();
  });
});

// Beside the name, the slug tells two products of one name apart on the run's page (U-685).
describe('wooProductSlugOf', () => {
  it('takes the slug a named product\'s read answered, as the address bar shows it', () => {
    expect(wooProductSlugOf(WOO(11), { name: 'Teekanne', slug: 'teekanne-2' })).toBe('teekanne-2');
    expect(wooProductSlugOf(WOO(11), { name: 'Grüntee', slug: 'gr%c3%bcntee' })).toBe('grüntee');
    // One that does not decode stays as it came.
    expect(wooProductSlugOf(WOO(11), { name: 'Tee', slug: 'tee-%zz' })).toBe('tee-%zz');
  });

  it('takes none for another target, a product without a name or a slug, or an answer that is not a record', () => {
    expect(wooProductSlugOf(OTHER(11), { name: 'Teekanne', slug: 'teekanne' })).toBeUndefined();
    expect(wooProductSlugOf(`https://${HOST}/wp-json/wc/v3/products/11/variations/3`, { name: 'Rot', slug: 'rot' })).toBeUndefined();
    expect(wooProductSlugOf(WOO(11), { slug: 'teekanne' })).toBeUndefined();
    expect(wooProductSlugOf(WOO(11), { name: 'Teekanne' })).toBeUndefined();
    expect(wooProductSlugOf(WOO(11), { name: 'Teekanne', slug: '  ' })).toBeUndefined();
    expect(wooProductSlugOf(WOO(11), { name: 'Teekanne', slug: 7 })).toBeUndefined();
    expect(wooProductSlugOf(WOO(11), null)).toBeUndefined();
  });
});

describe('wooProductsOnly', () => {
  it('says yes only when every target the run stores is a WooCommerce product', () => {
    expect(ledger.wooProductsOnly(planRun([{ target: WOO(11), after: { regular_price: '19.90' } }, { target: `https://${HOST}/shop/wp-json/wc/v3/products/7/`, after: { regular_price: '19.90' } }]))).toBe(true);
  });

  it('says no for a run whose last target is no product', () => {
    expect(ledger.wooProductsOnly(planRun([{ target: WOO(11), after: { regular_price: '19.90' } }, { target: OTHER(12), after: { regular_price: '19.90' } }]))).toBe(false);
  });

  it('says no for a run whose first target is no product', () => {
    expect(ledger.wooProductsOnly(planRun([{ target: OTHER(12), after: { regular_price: '19.90' } }, { target: WOO(11), after: { regular_price: '19.90' } }]))).toBe(false);
  });

  it('says no for a run with a product\'s variation among its targets, and for a run it does not know', () => {
    expect(ledger.wooProductsOnly(planRun([{ target: WOO(11), after: { regular_price: '19.90' } }, { target: `https://${HOST}/wp-json/wc/v3/products/11/variations/3`, after: { regular_price: '19.90' } }]))).toBe(false);
    expect(ledger.wooProductsOnly('no-such-run')).toBe(false);
  });

  it('says no where a target key cannot be read, and asks again next time', () => {
    const id = planRun([{ target: WOO(11), after: { regular_price: '19.90' } }]);
    const dec = vi.spyOn(engineDb, 'dec').mockImplementation(() => { throw new Error('broken'); });
    try {
      expect(ledger.wooProductsOnly(id)).toBe(false);
    } finally {
      dec.mockRestore();
    }
    expect(ledger.wooProductsOnly(id)).toBe(true);
  });

  it('reads a run\'s targets once, and again only after eight other runs were asked', () => {
    // One external run reads at a time: each is ended before the next is planned.
    const ids = Array.from({ length: 9 }, (_, i) => {
      const id = planRun([{ target: WOO(20 + i), after: { regular_price: '19.90' } }]);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted' WHERE id = ?`).run(id);
      return id;
    });
    const [first, ...rest] = ids;
    if (first === undefined) throw new Error('no run');
    const last = rest[rest.length - 1];
    if (last === undefined) throw new Error('no run');
    const dec = vi.spyOn(engineDb, 'dec');
    try {
      expect(ledger.wooProductsOnly(first)).toBe(true);
      expect(ledger.wooProductsOnly(first)).toBe(true);
      expect(dec).toHaveBeenCalledTimes(1);
      for (const id of rest.slice(0, 7)) expect(ledger.wooProductsOnly(id)).toBe(true);
      expect(dec).toHaveBeenCalledTimes(8);
      // Seven other runs asked: the first one's answer is still kept.
      expect(ledger.wooProductsOnly(first)).toBe(true);
      expect(dec).toHaveBeenCalledTimes(8);
      expect(ledger.wooProductsOnly(last)).toBe(true);
      expect(dec).toHaveBeenCalledTimes(9);
      expect(ledger.wooProductsOnly(last)).toBe(true);
      expect(dec).toHaveBeenCalledTimes(9);
      expect(ledger.wooProductsOnly(first)).toBe(true);
      expect(dec).toHaveBeenCalledTimes(10);
    } finally {
      dec.mockRestore();
    }
  });
});

describe('wooProductsOnly on a data-store run', () => {
  it('says no whatever its keys look like', () => {
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: WOO(11), before: { absent: false, value: { regular_price: '13.00' } }, after: { regular_price: '19.90' } }],
    }).id;
    expect(ledger.wooProductsOnly(id)).toBe(false);
  });
});

describe('isWooProductKey', () => {
  it('knows a product by its address only, under a subfolder and with a closing slash too', () => {
    expect([WOO(11), `https://${HOST}/shop/wp-json/wc/v3/products/7`, `${WOO(11)}/`].map(isWooProductKey)).toEqual([true, true, true]);
    expect([OTHER(11), `https://${HOST}/wp-json/wc/v3/products/categories`, `https://${HOST}/wp-json/wc/v3/products/11/variations/3`, `https://${HOST}/?rest_route=/wc/v3/products/11`, 'not a url'].map(isWooProductKey))
      .toEqual([false, false, false, false, false]);
  });
});

describe('decodeNameEntities (U-550)', () => {
  it('decodes a name exactly once, named and numeric entities alike', () => {
    expect(decodeNameEntities('Kanne &amp; Becher')).toBe('Kanne & Becher');
    expect(decodeNameEntities('Kanne &amp;amp; Becher')).toBe('Kanne &amp; Becher');
    expect(decodeNameEntities('&#38;amp;')).toBe('&amp;');
    expect(decodeNameEntities('Tee &#8211; Set')).toBe('Tee \u2013 Set');
    expect(decodeNameEntities('Tee &#x2013; Set')).toBe('Tee \u2013 Set');
    expect(decodeNameEntities('&quot;Bio&quot; &uuml;ber &ndash; 0,8&nbsp;l')).toBe('"Bio" \u00FCber \u2013 0,8\u00A0l');
  });

  it('turns a numeric bidi entity into the character, so the page can show it as such', () => {
    expect(decodeNameEntities('Kanne &#8238;gnirts&#8236;')).toBe('Kanne \u202Egnirts\u202C');
  });

  it('leaves an unknown name, NUL, a surrogate, a value outside Unicode and markup as written', () => {
    expect(decodeNameEntities('&foo; &#0; &#xD800; &#1114112; <b>x</b>')).toBe('&foo; &#0; &#xD800; &#1114112; <b>x</b>');
    expect(decodeNameEntities('&lt;b&gt;x&lt;/b&gt;')).toBe('<b>x</b>');
    expect(decodeNameEntities('AT&T & Co')).toBe('AT&T & Co');
  });

  it('wooProductNameOf decodes the name and drops one that is blank after decoding', () => {
    expect(wooProductNameOf(WOO(11), { name: 'Kanne &amp; Becher' })).toBe('Kanne & Becher');
    expect(wooProductNameOf(WOO(11), { name: 'Kanne &amp;amp; Becher' })).toBe('Kanne &amp; Becher');
    expect(wooProductNameOf(WOO(11), { name: '&nbsp;' })).toBeUndefined();
  });
});

describe('a WooCommerce bulk target read by the preview', () => {
  it('stores the product name, decoded once, as the target title, and none for a target that is not a WooCommerce product', async () => {
    const items = new Map<string, Record<string, unknown>>([
      ['/wp-json/wc/v3/products/11', { id: 11, name: 'Teekanne &amp; Becher', regular_price: '13.00' }],
      ['/wp-json/wc/v3/products/12', { id: 12, regular_price: '9.00' }],
      ['/products/13', { id: 13, name: 'Kein Woo-Produkt', regular_price: '5.00' }],
    ]);
    const restore = serve(items);
    try {
      const keys = [WOO(11), WOO(12), OTHER(13)];
      const runId = planRun(keys.map((target) => ({ target, after: { regular_price: '14.00' } })));
      expect((await runBulkPreview(runId, deps(client(keys)))).status).toBe('done');
      const preview = ledger.getPreview(runId);
      expect(preview.map((t) => [t.key, t.title])).toEqual([
        [WOO(11), 'Teekanne & Becher'],
        [WOO(12), undefined],
        [OTHER(13), undefined],
      ]);
      // The name is shown, never written or compared: the before-image holds the written field only.
      expect(preview[0]!.before).toEqual({ absent: false, value: { regular_price: '13.00' } });
    } finally {
      restore();
    }
  });

  it('keeps the slug beside the name, and serves it beside a name another product of the run holds', async () => {
    const items = new Map<string, Record<string, unknown>>([
      ['/wp-json/wc/v3/products/41', { id: 41, name: 'Teekanne', slug: 'teekanne', regular_price: '1.00' }],
      ['/wp-json/wc/v3/products/42', { id: 42, name: 'teekanne ', slug: 'teekanne-2', regular_price: '1.00' }],
      ['/wp-json/wc/v3/products/43', { id: 43, name: 'Tasse', slug: 'tasse', regular_price: '1.00' }],
    ]);
    const restore = serve(items);
    try {
      const keys = [WOO(41), WOO(42), WOO(43)];
      const runId = planRun(keys.map((target) => ({ target, after: { regular_price: '2.00' } })));
      expect((await runBulkPreview(runId, deps(client(keys)))).status).toBe('done');
      expect(ledger.getPreview(runId).map((t) => [t.title, t.titleShared, t.handle])).toEqual([
        ['Teekanne', true, 'teekanne'], ['teekanne ', true, 'teekanne-2'], ['Tasse', undefined, undefined],
      ]);
    } finally {
      restore();
    }
  });

  it('keeps a name with control and bidi characters as the store answered it, cut to the title bound', async () => {
    const tricky = 'Kanne\u202Egnirts\u202C\u0007\nzwei';
    const long = 'x'.repeat(BULK_TARGET_TITLE_MAX + 20);
    const items = new Map<string, Record<string, unknown>>([
      ['/wp-json/wc/v3/products/21', { id: 21, name: tricky, regular_price: '1.00' }],
      ['/wp-json/wc/v3/products/22', { id: 22, name: long, regular_price: '1.00' }],
    ]);
    const restore = serve(items);
    try {
      const keys = [WOO(21), WOO(22)];
      const runId = planRun(keys.map((target) => ({ target, after: { regular_price: '2.00' } })));
      expect((await runBulkPreview(runId, deps(client(keys)))).status).toBe('done');
      const preview = ledger.getPreview(runId);
      // Stored as text, unchanged: the page makes such characters visible where it shows them.
      expect(preview[0]!.title).toBe(tricky);
      expect(preview[1]!.title).toBe('x'.repeat(BULK_TARGET_TITLE_MAX));
    } finally {
      restore();
    }
  });

  it('refuses a new shortcode on a WooCommerce product of a run without a list, in any text field, and offers none to copy', async () => {
    const items = new Map<string, Record<string, unknown>>([
      ['/wp-json/wc/v3/products/21', { id: 21, name: 'Brot', description: 'Alt' }],
      ['/wp-json/wc/v3/products/22', { id: 22, name: 'Zopf', purchase_note: 'Danke' }],
      ['/wp-json/wc/v3/products/23', { id: 23, name: 'Tasse', description: '[gallery] alt' }],
      ['/products/24', { id: 24, name: 'Kein Woo-Produkt', description: 'Alt' }],
    ]);
    const restore = serve(items);
    try {
      const keys = [WOO(21), WOO(22), WOO(23), OTHER(24)];
      const afters = [
        { description: 'Neu [product_page id="1"]' }, { purchase_note: 'Danke [gallery]' },
        { description: '[gallery] neu' }, { description: 'Neu [gallery]' },
      ];
      const runId = planRun(keys.map((target, i) => ({ target, after: afters[i] })));
      expect((await runBulkPreview(runId, deps(client(keys)))).status).toBe('done');
      expect(ledger.getPreview(runId).map((t) => [t.change, t.error, t.refusedValues])).toEqual([
        ['invalid', 'shortcode_added', undefined],
        ['invalid', 'shortcode_added', undefined],
        ['update', null, undefined],
        ['update', null, undefined],
      ]);
    } finally {
      restore();
    }
  });

  it('takes the name from the store, never from the plan', async () => {
    const items = new Map<string, Record<string, unknown>>([
      ['/wp-json/wc/v3/products/31', { id: 31, name: 'Aus dem Shop', regular_price: '1.00' }],
    ]);
    const restore = serve(items);
    try {
      const runId = planRun([{ target: WOO(31), after: { regular_price: '2.00', name: 'Aus dem Plan' } }]);
      expect((await runBulkPreview(runId, deps(client([WOO(31)])))).status).toBe('done');
      expect(ledger.getPreview(runId)[0]!.title).toBe('Aus dem Shop');
    } finally {
      restore();
    }
  });
});
