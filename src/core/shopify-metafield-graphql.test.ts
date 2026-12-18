/**
 * The documents and bodies of the metafield form: the definition read, the read of a product's
 * metafields, and the two writes, set and delete. Constants of the engine; only a product GID,
 * keys of `custom`, the bound types, the values and the digests are bound into them.
 */
import { describe, it, expect } from 'vitest';
import {
  SHOPIFY_METAFIELD_DELETE_DOCUMENTS, SHOPIFY_METAFIELD_PAIRS_MAX, SHOPIFY_METAFIELD_READ_DOCUMENTS, SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS,
  SHOPIFY_METAFIELD_SET_DOCUMENTS, SHOPIFY_METAFIELD_TYPES, SHOPIFY_READ_DOCUMENTS,
  shopifyMetafieldDefinitionReadBody, shopifyMetafieldDeleteBody, shopifyMetafieldField, shopifyMetafieldKeyOf,
  shopifyMetafieldReadBody, shopifyMetafieldSetBody, shopifyWriteRequest,
} from './shopify-graphql.js';

const P1 = 'gid://shopify/Product/101';
const D1 = 'a'.repeat(64);
const D2 = '0123456789abcdef'.repeat(4);
const f = shopifyMetafieldField;
const body = (b: string | null): { query: string; variables: Record<string, unknown> } => JSON.parse(b!) as { query: string; variables: Record<string, unknown> };

describe('the metafield field', () => {
  it('names a key of custom and reads back only one the engine writes', () => {
    expect(f('material')).toBe('metafield:custom.material');
    expect(shopifyMetafieldKeyOf('metafield:custom.material')).toBe('material');
    for (const field of ['metafield:global.title_tag', 'metafield:custom.', 'metafield:custom.Material', 'metafield:custom.a', 'metafield:custom.a-b', 'metafield:custom.x.y', 'title', `metafield:custom.${'a'.repeat(65)}`]) {
      expect(shopifyMetafieldKeyOf(field), field).toBeNull();
    }
  });
});

describe('the metafield documents', () => {
  it('hold one for each number of fields up to the cap', () => {
    for (const docs of [SHOPIFY_METAFIELD_READ_DOCUMENTS, SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS, SHOPIFY_METAFIELD_SET_DOCUMENTS, SHOPIFY_METAFIELD_DELETE_DOCUMENTS]) {
      expect(docs).toHaveLength(SHOPIFY_METAFIELD_PAIRS_MAX);
      expect(Object.isFrozen(docs)).toBe(true);
    }
  });

  it('each holds one operation, no fragment, only scalar variables, and the namespace as a literal', () => {
    const all = [SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, ...SHOPIFY_METAFIELD_READ_DOCUMENTS, ...SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS, ...SHOPIFY_METAFIELD_SET_DOCUMENTS, ...SHOPIFY_METAFIELD_DELETE_DOCUMENTS];
    for (const doc of all) {
      expect(doc.match(/\b(?:query|mutation|subscription)\s*\(/g), doc).toHaveLength(1);
      expect(doc).not.toMatch(/\bfragment\b/);
      expect(doc).not.toContain('...');
      const declared = /^(?:query|mutation)\(([^)]*)\)/.exec(doc)![1]!;
      for (const decl of declared.split(',')) expect(decl.trim(), doc).toMatch(/^\$\w+: (?:ID!|String!|String)$/);
      expect(doc).not.toMatch(/namespace: \$/);
      for (const ns of doc.matchAll(/namespace: "([^"]*)"/g)) expect(ns[1]).toBe('custom');
    }
  });

  it('reads definitions only of products, and no read writes', () => {
    expect(SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition).toContain('ownerType: PRODUCT');
    for (const doc of [SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, ...SHOPIFY_METAFIELD_READ_DOCUMENTS, ...SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS]) {
      expect(doc.startsWith('query(')).toBe(true);
      expect(doc).not.toMatch(/\bmutation\b/);
    }
  });

  // The type of a write is the one bound to the run, sent every time: Shopify sets the definition's
  // type itself when none is sent (measured), so only a sent type is checked against the definition.
  it('every set input sends a type and a digest, and the delete input sends neither', () => {
    for (const [i, doc] of SHOPIFY_METAFIELD_SET_DOCUMENTS.entries()) {
      const inputs = [...doc.matchAll(/\{ownerId: [^}]*\}/g)].map((m) => m[0]);
      expect(inputs).toHaveLength(i + 1);
      inputs.forEach((input, j) => expect(input).toBe(`{ownerId: $o, namespace: "custom", key: $k${String(j)}, type: $t${String(j)}, value: $v${String(j)}, compareDigest: $d${String(j)}}`));
      expect(doc).toContain('userErrors { field message code }');
      expect(doc).toMatch(/^mutation\(.*\) \{ metafieldsSet\(/);
    }
    for (const [i, doc] of SHOPIFY_METAFIELD_DELETE_DOCUMENTS.entries()) {
      const inputs = [...doc.matchAll(/\{ownerId: [^}]*\}/g)].map((m) => m[0]);
      expect(inputs).toHaveLength(i + 1);
      inputs.forEach((input, j) => expect(input).toBe(`{ownerId: $o, namespace: "custom", key: $k${String(j)}}`));
      // A delete answers a UserError without `code` (measured).
      expect(doc).toContain('userErrors { field message }');
      expect(doc).toMatch(/^mutation\(.*\) \{ metafieldsDelete\(/);
    }
  });

  it('the type list holds scalars only', () => {
    expect(SHOPIFY_METAFIELD_TYPES).toEqual(['single_line_text_field', 'multi_line_text_field', 'number_integer', 'number_decimal', 'boolean', 'date', 'dimension', 'weight', 'volume']);
  });
});

describe('the metafield read bodies', () => {
  it('read a definition by key, and nothing for a key the engine does not write', () => {
    expect(body(shopifyMetafieldDefinitionReadBody('material'))).toEqual({ query: SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, variables: { k: 'material' } });
    for (const key of ['Material', 'a', 'x"y', '']) expect(shopifyMetafieldDefinitionReadBody(key), key).toBeNull();
  });

  it('read a product\'s fields in sorted order, and nothing for another target or field', () => {
    expect(body(shopifyMetafieldReadBody(P1, [f('weight_note'), f('material')], true))).toEqual({
      query: SHOPIFY_METAFIELD_READ_DOCUMENTS[1], variables: { id: P1, k0: 'material', k1: 'weight_note' },
    });
    expect(body(shopifyMetafieldReadBody(P1, [f('weight_note'), f('material')], false))).toEqual({
      query: SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS[1], variables: { id: P1, k0: 'material', k1: 'weight_note' },
    });
    for (const texts of [true, false]) {
      expect(shopifyMetafieldReadBody('gid://shopify/MediaImage/1', [f('material')], texts)).toBeNull();
      expect(shopifyMetafieldReadBody(P1, [], texts)).toBeNull();
      expect(shopifyMetafieldReadBody(P1, ['title'], texts)).toBeNull();
      expect(shopifyMetafieldReadBody(P1, [f('material'), f('material')], texts)).toBeNull();
      expect(shopifyMetafieldReadBody(P1, Array.from({ length: SHOPIFY_METAFIELD_PAIRS_MAX + 1 }, (_, i) => f(`key_${String(i)}`)), texts)).toBeNull();
    }
  });

  it('read without the texts only the id, title and handle beside the metafields', () => {
    for (const [i, doc] of SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS.entries()) {
      const product = /product\(id: \$id\) \{ (.*) \} \}$/.exec(doc)![1]!;
      expect(product.replace(/m\d+: metafield\(namespace: "custom", key: \$k\d+\) \{ key value compareDigest \}/g, '').trim(), doc).toBe('id title handle');
      expect(doc).toBe(SHOPIFY_METAFIELD_READ_DOCUMENTS[i]!.replace(' descriptionHtml productType vendor tags seo { title description }', ''));
    }
  });
});

describe('the metafield set body', () => {
  const types = { material: 'single_line_text_field', weight_note: 'multi_line_text_field' };

  it('binds key, type, value and digest of each field, in sorted order whatever order the keys came in', () => {
    const a = shopifyMetafieldSetBody(P1, { [f('weight_note')]: 'about 2 kg', [f('material')]: 'Oak' }, types, { [f('material')]: D1, [f('weight_note')]: null });
    const b = shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak', [f('weight_note')]: 'about 2 kg' }, types, { [f('weight_note')]: null, [f('material')]: D1 });
    expect(a).toBe(b);
    expect(body(a)).toEqual({
      query: SHOPIFY_METAFIELD_SET_DOCUMENTS[1],
      variables: { o: P1, k0: 'material', t0: 'single_line_text_field', v0: 'Oak', d0: D1, k1: 'weight_note', t1: 'multi_line_text_field', v1: 'about 2 kg', d1: null },
    });
  });

  it('sends the bound type of every field, never an empty or missing one', () => {
    const sent = body(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, { material: 'single_line_text_field' }, { [f('material')]: null }));
    expect(sent.variables['t0']).toBe('single_line_text_field');
    expect(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, {}, { [f('material')]: null })).toBeNull();
    expect(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, { material: '' }, { [f('material')]: null })).toBeNull();
    for (const type of ['json', 'rich_text_field', 'product_reference', 'list.single_line_text_field', 'url', 'money']) {
      expect(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, { material: type }, { [f('material')]: null }), type).toBeNull();
    }
  });

  it('needs a digest entry for every field: null for an empty one, else 64 hex digits', () => {
    expect(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, types, {})).toBeNull();
    for (const digest of ['', 'x', 'A'.repeat(64), `${D2}0`, D2.slice(1)]) {
      expect(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, types, { [f('material')]: digest }), digest).toBeNull();
    }
    expect(body(shopifyMetafieldSetBody(P1, { [f('material')]: 'Oak' }, types, { [f('material')]: D2 })).variables['d0']).toBe(D2);
  });

  it('builds nothing for an empty or non-text value, another target, a field outside custom, or too many', () => {
    const digests = { [f('material')]: null };
    for (const value of ['', null, 1, true]) expect(shopifyMetafieldSetBody(P1, { [f('material')]: value }, types, digests), String(value)).toBeNull();
    expect(shopifyMetafieldSetBody('gid://shopify/MediaImage/1', { [f('material')]: 'Oak' }, types, digests)).toBeNull();
    expect(shopifyMetafieldSetBody(P1, { 'metafield:global.title_tag': 'Oak' }, { title_tag: 'single_line_text_field' }, { 'metafield:global.title_tag': null })).toBeNull();
    expect(shopifyMetafieldSetBody(P1, { title: 'Oak' }, types, { title: null })).toBeNull();
    expect(shopifyMetafieldSetBody(P1, {}, types, {})).toBeNull();
    const many = Object.fromEntries(Array.from({ length: SHOPIFY_METAFIELD_PAIRS_MAX + 1 }, (_, i) => [f(`key_${String(i)}`), 'x']));
    const manyTypes = Object.fromEntries(Array.from({ length: SHOPIFY_METAFIELD_PAIRS_MAX + 1 }, (_, i) => [`key_${String(i)}`, 'single_line_text_field']));
    const manyDigests = Object.fromEntries(Object.keys(many).map((k) => [k, null]));
    expect(shopifyMetafieldSetBody(P1, many, manyTypes, manyDigests)).toBeNull();
  });
});

describe('the metafield delete body', () => {
  it('removes the fields of an after-state that is all null, and nothing else', () => {
    expect(body(shopifyMetafieldDeleteBody(P1, { [f('weight_note')]: null, [f('material')]: null }))).toEqual({
      query: SHOPIFY_METAFIELD_DELETE_DOCUMENTS[1], variables: { o: P1, k0: 'material', k1: 'weight_note' },
    });
    expect(shopifyMetafieldDeleteBody(P1, { [f('material')]: 'Oak' })).toBeNull();
    expect(shopifyMetafieldDeleteBody(P1, { [f('material')]: null, [f('weight_note')]: '' })).toBeNull();
    expect(shopifyMetafieldDeleteBody(P1, {})).toBeNull();
    expect(shopifyMetafieldDeleteBody(P1, { title: null })).toBeNull();
    expect(shopifyMetafieldDeleteBody('gid://shopify/Product/0', { [f('material')]: null })).toBeNull();
  });
});

describe('the write request of the metafield form', () => {
  it('sets with the bound types and digests, and removes only by its own op', () => {
    const after = { [f('material')]: 'Oak' };
    const types = { material: 'single_line_text_field' };
    const digests = { [f('material')]: D1 };
    expect(shopifyWriteRequest({ form: 'shopify_product_metafields', op: 'set', gid: P1, after, types, digests })).toBe(shopifyMetafieldSetBody(P1, after, types, digests));
    expect(shopifyWriteRequest({ form: 'shopify_product_metafields', op: 'delete', gid: P1, after: { [f('material')]: null } })).toBe(shopifyMetafieldDeleteBody(P1, { [f('material')]: null }));
    expect(shopifyWriteRequest({ form: 'shopify_product_metafields', op: 'delete', gid: P1, after })).toBeNull();
  });
});
