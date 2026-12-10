import { describe, it, expect } from 'vitest';
import { BULK_UNMEASURED_CONFIRMATION, BULK_UNMEASURED_NOTE, MEASURED_SHOPIFY_FORMS, MEASURED_WRITE_FORMS, isMeasuredShopifySend, isMeasuredShopifyWrite, isMeasuredWriteForm, writeFormOf } from './bulk-write-forms.js';
import { SHOPIFY_WRITE_DOCUMENTS, shopifyAdminApiVersion, shopifyProductWriteBody } from './shopify-graphql.js';
import { OUTBOUND_EFFECT_FIELDS, OUTBOUND_EFFECT_PATHS, isOutboundEffectWrite, normalizeWritePath } from './outbound-write.js';

describe('measured write forms', () => {
  it('knows WooCommerce products on any host, with each verb that was measured', () => {
    for (const host of ['shop.example.com', 'another-shop.example']) {
      for (const method of ['PUT', 'PATCH', 'POST']) expect(isMeasuredWriteForm(host, '/wp-json/wc/v3/products/42', method), `${host} ${method}`).toBe(true);
    }
  });

  it('knows bexio contacts on bexio\'s host, written with POST only', () => {
    expect(isMeasuredWriteForm('api.bexio.com', '/2.0/contact/7', 'POST')).toBe(true);
    expect(isMeasuredWriteForm('api.bexio.com', '/2.0/contact/7', 'PUT')).toBe(false);
    expect(isMeasuredWriteForm('api.bexio.com', '/2.0/contact/7', 'PATCH')).toBe(false);
    expect(isMeasuredWriteForm('bexio.example.com', '/2.0/contact/7', 'POST')).toBe(false);
  });

  // What a bulk run may write to bexio is this table's bexio entry and nothing else: the whole table
  // is pinned, and the check is asked about bexio's other paths and verbs, on its host with and
  // without the trailing dot a URL may carry. Widening it is a change to make on purpose.
  it('lets a bulk run write exactly one bexio form, and pins the whole table', () => {
    expect(MEASURED_WRITE_FORMS.map((f) => [f.host, String(f.path), f.methods])).toEqual([
      [null, String(/^\/wp-json\/wc\/v3\/products\/[0-9]+$/), ['PUT', 'PATCH', 'POST']],
      ['api.bexio.com', String(/^\/2\.0\/contact\/[0-9]+$/), ['POST']],
    ]);
    const paths = ['/2.0/contact/7', '/2.0/kb_invoice/7', '/2.0/kb_offer/7', '/2.0/note/7', '/2.0/task/7', '/3.0/contact/7', '/2.0/contact/7/relation'];
    const allowed: string[] = [];
    for (const host of ['api.bexio.com', 'api.bexio.com.']) {
      for (const path of paths) {
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) if (isMeasuredWriteForm(host, path, method)) allowed.push(`${method} ${host}${path}`);
      }
    }
    expect(allowed).toEqual(['POST api.bexio.com/2.0/contact/7']);
  });

  it('knows nothing else: another resource, a nested one, a prefix, a non-numeric id, another verb', () => {
    const host = 'shop.example.com';
    expect(isMeasuredWriteForm(host, '/wp-json/wc/v3/orders/42', 'PUT')).toBe(false);
    expect(isMeasuredWriteForm(host, '/wp-json/wc/v3/products/42/variations/3', 'PUT')).toBe(false);
    expect(isMeasuredWriteForm(host, '/shop/wp-json/wc/v3/products/42', 'PUT')).toBe(false);
    expect(isMeasuredWriteForm(host, '/wp-json/wc/v3/products/42x', 'PUT')).toBe(false);
    expect(isMeasuredWriteForm(host, '/wp-json/wc/v3/products/', 'PUT')).toBe(false);
    expect(isMeasuredWriteForm(host, '/wp-json/wc/v3/products/42', 'DELETE')).toBe(false);
    expect(isMeasuredWriteForm('api.bexio.com', '/2x0/contact/7', 'POST')).toBe(false);
  });

  it('calls a run measured only when every target is', () => {
    const woo = (i: number): string => `/wp-json/wc/v3/products/${String(i)}`;
    expect(writeFormOf('shop.example.com', [woo(1), woo(2)], 'PATCH')).toBe('measured');
    expect(writeFormOf('shop.example.com', [woo(1), '/wp-json/wc/v3/orders/2'], 'PATCH')).toBe('unmeasured');
    expect(writeFormOf('shop.example.com', ['/wp-json/wc/v3/orders/2', woo(1)], 'PATCH')).toBe('unmeasured');
    expect(writeFormOf('shop.example.com', [], 'PATCH')).toBe('unmeasured');
    expect(writeFormOf('shop.example.com', [woo(1)], null)).toBe('unmeasured');
  });

  // "Measured" frees a form from the notice and the per-run probe, never from the field-effect
  // table (outbound-write.ts): that block holds in the client whatever the form or the approval.
  // A measured form that lies on the table needs a test that drives it through approval into that
  // block; `DRIVEN` names the overlaps that have one.
  /** One overlap: the form, the table entry's path and the fields it holds, so a second entry on the same path is not let through by the first's test. */
  const overlap = (form: { path: RegExp }, entry: { path: RegExp; fields: readonly string[] | 'any' }): string =>
    `${form.path.source} ${entry.path.source} ${entry.fields === 'any' ? 'any' : entry.fields.join(',')}`;
  /** The overlaps of a measured form and the field-effect table a test drives through approval into the block. */
  const DRIVEN = new Set([
    '^\\/wp-json\\/wc\\/v3\\/products\\/[0-9]+$ \\/wc(?:-[a-z0-9]+)?(?:\\/v\\d+)?\\/products(?:\\/\\d+)$ stock_status,in_stock,stock_quantity,manage_stock,backorders,inventory_delta,type,variations',
  ]);

  it('lists no form that also lies on the field-effect table, unless a test drives it through approval into the block', () => {
    // Each allowed overlap is one that exists: a stale entry would let a later one through unread.
    for (const key of DRIVEN) {
      expect(MEASURED_WRITE_FORMS.some((f) => OUTBOUND_EFFECT_FIELDS.some((e) => key === overlap(f, e))), key).toBe(true);
    }
    expect(MEASURED_WRITE_FORMS.length * OUTBOUND_EFFECT_FIELDS.length * OUTBOUND_EFFECT_PATHS.length).toBeGreaterThan(0);
    for (const form of MEASURED_WRITE_FORMS) {
      // One concrete target of the form, built from its own pattern. The pattern must match the
      // whole path and hold only plain path characters and `[0-9]+`, or a sample would not stand
      // for the paths it matches.
      const source = form.path.source;
      const literal = source.replace(/^\^|\$$/g, '').replace(/\\[/.]/g, '').replace(/\[0-9\]\+/g, '');
      expect(source.startsWith('^') && source.endsWith('$') && /^[A-Za-z0-9_-]*$/.test(literal),
        `cannot build a sample target for ${source}`).toBe(true);
      const sample = source.replace(/^\^|\$$/g, '').replace(/\\([/.])/g, '$1').replace(/\[0-9\]\+/g, '7');
      expect(form.path.test(sample), `cannot build a sample target for ${source}`).toBe(true);
      const advice = 'write a test that drives this form through approval into that block, then allow this overlap here';
      // As the client reads it: `normalizeWritePath` lower-cases and splits as the block does.
      const normalized = normalizeWritePath(sample);
      expect(normalized.ambiguous, `cannot build a sample target for ${source}`).toBe(false);
      const seen = normalized.path;
      for (const entry of OUTBOUND_EFFECT_FIELDS) {
        const sameHost = form.host === null || entry.host === undefined || form.host === entry.host;
        // Driven through approval into the block: bulk-external-apply.test.ts, "an approved
        // WooCommerce product run never sends a field its stock status follows from".
        if (DRIVEN.has(overlap(form, entry))) continue;
        expect(sameHost && entry.path.test(seen),
          `measured form ${form.host ?? 'any host'} ${sample} carries a field of the field-effect table (${entry.says}): ${advice}`).toBe(false);
      }
      for (const entry of OUTBOUND_EFFECT_PATHS) {
        if (form.host !== null && form.host !== entry.host) continue;
        for (const method of form.methods) {
          expect(isOutboundEffectWrite(`https://${entry.host}${sample}`, method),
            `measured form ${form.host ?? 'any host'} ${sample} is a path of the outbound-effect table: ${advice}`).toBe(false);
        }
      }
    }
  });

  it('carries the approved texts word for word', () => {
    expect(BULK_UNMEASURED_NOTE).toBe('lynox has not checked this kind of change with this provider. It can trigger something else there, such as emails to your customers, a payment or an invoice.');
    expect(BULK_UNMEASURED_CONFIRMATION).toBe('I know lynox has not checked this kind of change, and I approve it anyway.');
  });
});

describe('measured Shopify write forms', () => {
  const doc = SHOPIFY_WRITE_DOCUMENTS.shopify_product;

  it('holds for the document and the API version that were measured, and for nothing else', () => {
    // A changed document or another version is a form nobody measured: it must be measured again.
    expect(MEASURED_SHOPIFY_FORMS.map((f) => [f.form, f.document, f.apiVersion])).toEqual([[
      'shopify_product',
      'mutation($id: ID!, $title: String, $descriptionHtml: String, $seoTitle: String, $seoDescription: String) { productUpdate(product: {id: $id, title: $title, descriptionHtml: $descriptionHtml, seo: {title: $seoTitle, description: $seoDescription}}) { product { id } userErrors { field message } } }',
      '2026-10',
    ]]);
    expect(doc).toBe(MEASURED_SHOPIFY_FORMS[0]!.document);
    expect(shopifyAdminApiVersion()).toBe('2026-10');
    const seo = { seoTitle: 'T', seoDescription: 'D' };
    expect(isMeasuredShopifySend('shopify_product', seo, doc, '2026-10')).toBe(true);
    expect(isMeasuredShopifySend('shopify_product', seo, doc.replace('title: $title, ', 'title: $title, handle: $title, '), '2026-10')).toBe(false);
    expect(isMeasuredShopifySend('shopify_product', seo, doc, '2027-01')).toBe(false);
    expect(isMeasuredShopifySend('shopify_product', seo, doc, null)).toBe(false);
    // Only the form that was measured: the same variables under another form are not.
    expect(isMeasuredShopifySend('shopify_media_alt', seo, doc, '2026-10')).toBe(false);
  });

  it('holds for the seo pair, the title, and both, with values and with the pair cleared', () => {
    for (const after of [
      { seo_title: 'T', seo_description: 'D' },
      { seo_title: null, seo_description: 'D' },
      { seo_title: '', seo_description: '' },
      { seo_title: null, seo_description: null },
      { title: 'Neu' },
      { title: 'Neu', seo_title: 'T', seo_description: null },
    ]) expect(isMeasuredShopifyWrite('shopify_product', after), JSON.stringify(after)).toBe(true);
  });

  // The description sets, each measured on its own: one test per set, so a set dropped from the table fails by name.
  for (const [name, after] of [
    ['the description alone', { descriptionHtml: '<p>Neu</p>' }],
    ['the description with the title', { title: 'Neu', descriptionHtml: '<p>Neu</p>' }],
    ['the description with the seo pair', { descriptionHtml: '<p>Neu</p>', seo_title: 'T', seo_description: 'D' }],
    ['the description with the title and the seo pair', { title: 'Neu', descriptionHtml: '<p>Neu</p>', seo_title: 'T', seo_description: null }],
  ] as const) {
    it(`holds for ${name}`, () => {
      expect(isMeasuredShopifyWrite('shopify_product', after)).toBe(true);
    });
  }

  it('does not hold for a description that is null or empty, alone or beside measured fields', () => {
    // The store answers a null description with success and keeps the old one; an empty one clears it.
    for (const after of [
      { descriptionHtml: null },
      { descriptionHtml: '' },
      { title: 'Neu', descriptionHtml: null },
      { descriptionHtml: '', seo_title: 'T', seo_description: 'D' },
    ]) expect(isMeasuredShopifyWrite('shopify_product', after), JSON.stringify(after)).toBe(false);
  });

  it('does not hold for a title cleared, a field the document does not name, one seo field alone, or an image', () => {
    for (const after of [
      { title: null },
      { title: '' },
      { title: '', seo_title: 'T', seo_description: 'D' },
      { title: '', descriptionHtml: '<p>x</p>' },
      { descriptionHtml: '<p>x</p>', seo_title: 'T' },
      { seo_title: 'T' },
      { vendor: 'X' },
      {},
    ]) expect(isMeasuredShopifyWrite('shopify_product', after), JSON.stringify(after)).toBe(false);
    expect(isMeasuredShopifyWrite('shopify_media_alt', { alt: 'Bild' })).toBe(false);
  });

  it('judges exactly the variables the write body sends', () => {
    // The set comes from the body's own variables, not from what changed: an unchanged seo
    // description is still sent with the pair, so the write is the pair, which was measured.
    const after = { seo_title: 'Neu', seo_description: 'wie bisher' };
    const body = JSON.parse(shopifyProductWriteBody('gid://shopify/Product/1', after)!) as { variables: Record<string, unknown> };
    expect(Object.keys(body.variables).filter((k) => k !== 'id').sort()).toEqual(['seoDescription', 'seoTitle']);
    expect(isMeasuredShopifyWrite('shopify_product', after)).toBe(true);
    // The same field set judged on its own (what a diff against the before-image would see) is not measured.
    expect(isMeasuredShopifySend('shopify_product', { seoTitle: 'Neu' }, doc, '2026-10')).toBe(false);
  });
});
