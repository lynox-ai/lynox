/**
 * The inventory form's documents and rules (`shopify-inventory.ts`): what each document may
 * name, the bodies built from them byte for byte, the before-image, the write and its undo, the
 * answer of a write, the SKU lookup, the locations, and the rule that turns a supplier's line
 * into a change or an open point. Each rule has a twin that passes beside the case it refuses.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  SHOPIFY_INVENTORY_DOCUMENTS, SHOPIFY_INVENTORY_QUANTITY_MAX, SHOPIFY_INVENTORY_READ_DOCUMENT, SHOPIFY_INVENTORY_SET_DOCUMENT,
  SHOPIFY_LOCATIONS_DOCUMENT, SHOPIFY_SKU_LOOKUP_PAGE, SHOPIFY_VARIANT_BY_SKU_DOCUMENT,
  isShopifyInventoryQuantity, isShopifyLookupSku, shopifyActiveLocations, shopifyInventoryBeforeImage, shopifyInventoryIdempotencyKey,
  shopifyInventoryNextAttempt, shopifyInventoryPlanOf, shopifyInventoryReadBody, shopifyInventorySetBody, shopifyInventoryTargetKey, shopifyInventoryTargetOf, shopifyInventoryUndoOf,
  shopifyInventoryWriteAnswer, shopifyLocationsBody, shopifySkuMatch, shopifyVariantBySkuBody, supplierDate, supplierLineVerdict,
  type ShopifyInventoryWrite, type ShopifySkuMatch,
} from './shopify-inventory.js';

const ITEM = 'gid://shopify/InventoryItem/4401';
const LOC = 'gid://shopify/Location/77';
const KEY = `${ITEM}@${LOC}`;
const RUN = 'run-1';
const body = (b: string | null): { query: string; variables: Record<string, unknown> } => JSON.parse(b!) as { query: string; variables: Record<string, unknown> };
const write = (over: Partial<ShopifyInventoryWrite> = {}): ShopifyInventoryWrite => ({ op: 'set', runId: RUN, target: KEY, quantity: 12, from: 5, attempt: 0, ...over });
const level = (quantities: unknown, over: Record<string, unknown> = {}): unknown => ({ inventoryItem: { id: ITEM, tracked: true, inventoryLevel: { quantities }, ...over } });

describe('the documents', () => {
  it('only the set document writes, and it names one mutation', () => {
    const writing = SHOPIFY_INVENTORY_DOCUMENTS.filter((d) => d.startsWith('mutation'));
    expect(writing).toEqual([SHOPIFY_INVENTORY_SET_DOCUMENT]);
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT.match(/inventory[A-Z][A-Za-z]*\(/g)).toEqual(['inventorySetQuantities(']);
    for (const d of SHOPIFY_INVENTORY_DOCUMENTS.filter((x) => x !== SHOPIFY_INVENTORY_SET_DOCUMENT)) expect(d.startsWith('query')).toBe(true);
  });

  it('the write fixes the quantity name and the reason, and cannot skip the check of the quantity it replaces', () => {
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).toContain('name: "available"');
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).toContain('reason: "correction"');
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).toContain('$f: Int!');
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).toContain('changeFromQuantity: $f');
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).toContain('@idempotent(key: $k)');
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).not.toContain('compareQuantity');
    expect(SHOPIFY_INVENTORY_SET_DOCUMENT).not.toContain('on_hand');
  });

  it('the reads read one item at one location, a SKU\'s variants and the locations', () => {
    expect(SHOPIFY_INVENTORY_READ_DOCUMENT).toContain('inventoryLevel(locationId: $l)');
    expect(SHOPIFY_INVENTORY_READ_DOCUMENT).toContain('quantities(names: ["available"])');
    expect(SHOPIFY_VARIANT_BY_SKU_DOCUMENT).toContain(`productVariants(first: ${String(SHOPIFY_SKU_LOOKUP_PAGE)}, query: $q)`);
    expect(SHOPIFY_LOCATIONS_DOCUMENT).toContain('pageInfo { hasNextPage }');
  });
});

describe('the target key', () => {
  it('joins an inventory item and a location, and reads them back', () => {
    expect(shopifyInventoryTargetKey(ITEM, LOC)).toBe(KEY);
    expect(shopifyInventoryTargetOf(KEY)).toEqual({ item: ITEM, location: LOC });
  });

  it('takes no other id in either place', () => {
    expect(shopifyInventoryTargetKey('gid://shopify/Product/4401', LOC)).toBeNull();
    expect(shopifyInventoryTargetKey(ITEM, 'gid://shopify/Product/77')).toBeNull();
    expect(shopifyInventoryTargetKey('gid://shopify/InventoryItem/0', LOC)).toBeNull();
    expect(shopifyInventoryTargetOf(`${LOC}@${ITEM}`)).toBeNull();
    expect(shopifyInventoryTargetOf(`${KEY} `)).toBeNull();
    expect(shopifyInventoryTargetOf(`${KEY}@${LOC}`)).toBeNull();
  });
});

describe('the quantity the form writes', () => {
  it('is a whole number from 0 to the bound', () => {
    for (const q of [0, 1, SHOPIFY_INVENTORY_QUANTITY_MAX]) expect(isShopifyInventoryQuantity(q)).toBe(true);
    for (const q of [-1, 1.5, SHOPIFY_INVENTORY_QUANTITY_MAX + 1, Number.NaN, '3', null]) expect(isShopifyInventoryQuantity(q)).toBe(false);
  });
});

describe('the read and its before-image', () => {
  it('reads the one target, by item and location', () => {
    expect(body(shopifyInventoryReadBody(KEY))).toEqual({ query: SHOPIFY_INVENTORY_READ_DOCUMENT, variables: { i: ITEM, l: LOC } });
    expect(shopifyInventoryReadBody('gid://shopify/Product/1')).toBeNull();
  });

  it('takes the available quantity of the item asked for, a negative one too', () => {
    expect(shopifyInventoryBeforeImage(level([{ name: 'available', quantity: 7 }]), KEY)).toEqual({ value: { quantity: 7 } });
    expect(shopifyInventoryBeforeImage(level([{ name: 'available', quantity: -2 }]), KEY)).toEqual({ value: { quantity: -2 } });
  });

  it('names an item Shopify does not have, does not track, or does not stock there', () => {
    expect(shopifyInventoryBeforeImage({ inventoryItem: null }, KEY)).toEqual({ invalid: 'not_found' });
    expect(shopifyInventoryBeforeImage(level([{ name: 'available', quantity: 7 }], { tracked: false }), KEY)).toEqual({ invalid: 'not_tracked' });
    expect(shopifyInventoryBeforeImage(level(null, { inventoryLevel: null }), KEY)).toEqual({ invalid: 'not_stocked' });
  });

  it('reads nothing it cannot be sure of', () => {
    const cases: unknown[] = [
      null, {}, level([{ name: 'available', quantity: 7 }], { id: 'gid://shopify/InventoryItem/9' }),
      level([{ name: 'available', quantity: 7 }], { tracked: 'yes' }),
      level([]), level([{ name: 'on_hand', quantity: 7 }]),
      level([{ name: 'available', quantity: 7 }, { name: 'available', quantity: 8 }]),
      level([{ name: 'available', quantity: 7.5 }]), level([{ name: 'available', quantity: '7' }]),
    ];
    for (const data of cases) expect(shopifyInventoryBeforeImage(data, KEY)).toEqual({ invalid: 'unreadable' });
    expect(shopifyInventoryBeforeImage(level([{ name: 'available', quantity: 7 }]), 'gid://shopify/Product/1')).toEqual({ invalid: 'unreadable' });
  });

  it('takes the available quantity beside others', () => {
    expect(shopifyInventoryBeforeImage(level([{ name: 'on_hand', quantity: 9 }, { name: 'available', quantity: 7 }]), KEY)).toEqual({ value: { quantity: 7 } });
  });
});

describe('the write', () => {
  it('binds the target, the approved quantity, the approved before-image and a key, byte for byte', () => {
    const key = shopifyInventoryIdempotencyKey(write());
    expect(shopifyInventorySetBody(write())).toBe(JSON.stringify({
      query: SHOPIFY_INVENTORY_SET_DOCUMENT, variables: { i: ITEM, l: LOC, q: 12, f: 5, k: key },
    }));
  });

  it('writes neither from nor to a quantity it could not write back', () => {
    expect(shopifyInventorySetBody(write({ from: -3 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ from: SHOPIFY_INVENTORY_QUANTITY_MAX + 1 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ quantity: -3 }))).toBeNull();
    expect(body(shopifyInventorySetBody(write({ from: 0 }))).variables.f).toBe(0);
    expect(body(shopifyInventorySetBody(write({ from: SHOPIFY_INVENTORY_QUANTITY_MAX }))).variables.f).toBe(SHOPIFY_INVENTORY_QUANTITY_MAX);
  });

  it('sends no write that changes nothing', () => {
    expect(shopifyInventorySetBody(write({ quantity: 5, from: 5 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ quantity: 6, from: 5 }))).not.toBeNull();
  });

  it('every write it builds has an undo it builds', () => {
    let built = 0;
    for (const from of [-1, 0, 5, SHOPIFY_INVENTORY_QUANTITY_MAX, SHOPIFY_INVENTORY_QUANTITY_MAX + 1]) {
      for (const quantity of [0, 6, SHOPIFY_INVENTORY_QUANTITY_MAX]) {
        const set = write({ from, quantity });
        if (shopifyInventorySetBody(set) === null) continue;
        built += 1;
        expect(shopifyInventorySetBody(shopifyInventoryUndoOf(set, 0))).not.toBeNull();
      }
    }
    // From 0, 5 and the bound to each of 0, 6 and the bound, less the two that change nothing.
    expect(built).toBe(7);
  });

  it('builds no body for a write that does not fit', () => {
    expect(shopifyInventorySetBody(write({ target: 'gid://shopify/Product/1' }))).toBeNull();
    expect(shopifyInventorySetBody(write({ runId: '' }))).toBeNull();
    expect(shopifyInventorySetBody(write({ quantity: 1.5 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ quantity: SHOPIFY_INVENTORY_QUANTITY_MAX + 1 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ from: 1.5 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ from: Number.NaN }))).toBeNull();
    expect(shopifyInventorySetBody(write({ attempt: -1 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ attempt: 0.5 }))).toBeNull();
    expect(shopifyInventorySetBody(write({ attempt: 3 }))).not.toBeNull();
  });

  it('keys the same write the same, and any other write another way', () => {
    const k = shopifyInventoryIdempotencyKey(write());
    expect(shopifyInventoryIdempotencyKey(write())).toBe(k);
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(k).toBe(createHash('sha256').update(JSON.stringify([RUN, KEY, 'set', 5, 12, 0]), 'utf8').digest('hex'));
    const others = [write({ runId: 'run-2' }), write({ target: `${ITEM}@gid://shopify/Location/78` }), write({ op: 'undo' }), write({ from: 6 }), write({ quantity: 13 }), write({ attempt: 1 })];
    for (const o of others) expect(shopifyInventoryIdempotencyKey(o)).not.toBe(k);
  });

  it('undoes a write by writing the before-image back, from the approved value', () => {
    const undo = shopifyInventoryUndoOf(write(), 0);
    expect(undo).toEqual({ op: 'undo', runId: RUN, target: KEY, quantity: 5, from: 12, attempt: 0 });
    expect(shopifyInventoryUndoOf(write(), 2).attempt).toBe(2);
    expect(body(shopifyInventorySetBody(undo)).variables).toMatchObject({ q: 5, f: 12 });
    expect(shopifyInventoryIdempotencyKey(undo)).not.toBe(shopifyInventoryIdempotencyKey(write()));
  });

});

describe('the attempt of the next send', () => {
  it('starts at 0', () => {
    expect(shopifyInventoryNextAttempt(null, false)).toBe(0);
  });

  it('keeps the attempt, and so the key, where the answer was lost', () => {
    expect(shopifyInventoryNextAttempt({ attempt: 2, answer: 'unreadable' }, false)).toBe(2);
    expect(shopifyInventoryNextAttempt({ attempt: 2, answer: 'unreadable' }, true)).toBe(2);
    const resend = write({ attempt: shopifyInventoryNextAttempt({ attempt: 0, answer: 'unreadable' }, false)! });
    expect(shopifyInventoryIdempotencyKey(resend)).toBe(shopifyInventoryIdempotencyKey(write()));
  });

  it('counts up only for a step applied again after its undo', () => {
    expect(shopifyInventoryNextAttempt({ attempt: 0, answer: 'written' }, true)).toBe(1);
    expect(shopifyInventoryNextAttempt({ attempt: 0, answer: 'written' }, false)).toBeNull();
  });

  it('sends nothing again under this approval after a stale or refused answer', () => {
    for (const answer of ['stale', 'refused'] as const) {
      expect(shopifyInventoryNextAttempt({ attempt: 0, answer }, false)).toBeNull();
      expect(shopifyInventoryNextAttempt({ attempt: 0, answer }, true)).toBeNull();
    }
  });

  it('takes no attempt that is not a count', () => {
    expect(shopifyInventoryNextAttempt({ attempt: -1, answer: 'unreadable' }, false)).toBeNull();
    expect(shopifyInventoryNextAttempt({ attempt: 0.5, answer: 'written' }, true)).toBeNull();
  });
});

describe('the plan of a target', () => {
  it('writes where the store holds another quantity it could write back', () => {
    expect(shopifyInventoryPlanOf(5, 12)).toBe('write');
    expect(shopifyInventoryPlanOf(0, SHOPIFY_INVENTORY_QUANTITY_MAX)).toBe('write');
  });

  it('sends nothing where the store already holds the quantity', () => {
    expect(shopifyInventoryPlanOf(12, 12)).toBe('unchanged');
  });

  it('refuses a target whose stored quantity it could not write back', () => {
    expect(shopifyInventoryPlanOf(-3, 12)).toBe('not_reversible');
    expect(shopifyInventoryPlanOf(SHOPIFY_INVENTORY_QUANTITY_MAX + 1, 12)).toBe('not_reversible');
  });

  it('takes only an approved quantity the form writes', () => {
    expect(() => shopifyInventoryPlanOf(5, -1)).toThrow();
    expect(() => shopifyInventoryPlanOf(5, 1.5)).toThrow();
  });
});

describe('the answer of a write', () => {
  const answer = (userErrors: unknown, group: unknown = { id: 'gid://shopify/InventoryAdjustmentGroup/1' }): unknown => ({ inventorySetQuantities: { inventoryAdjustmentGroup: group, userErrors } });

  it('is written only without errors and with an adjustment', () => {
    expect(shopifyInventoryWriteAnswer(answer([]))).toEqual({ kind: 'written' });
    expect(shopifyInventoryWriteAnswer(answer([], null))).toEqual({ kind: 'unreadable' });
  });

  it('is stale where the store changed since the read, and refused for anything else', () => {
    expect(shopifyInventoryWriteAnswer(answer([{ code: 'CHANGE_FROM_QUANTITY_STALE', field: ['input'], message: 'x' }], null))).toEqual({ kind: 'stale' });
    expect(shopifyInventoryWriteAnswer(answer([{ code: 'INVALID_LOCATION', field: [], message: 'x' }], null))).toEqual({ kind: 'refused', codes: ['INVALID_LOCATION'] });
    expect(shopifyInventoryWriteAnswer(answer([{ code: 'CHANGE_FROM_QUANTITY_STALE' }, { code: 'INVALID_REASON' }], null))).toEqual({ kind: 'refused', codes: ['CHANGE_FROM_QUANTITY_STALE', 'INVALID_REASON'] });
    expect(shopifyInventoryWriteAnswer(answer([{ message: 'no code' }], null))).toEqual({ kind: 'refused', codes: ['UNKNOWN'] });
  });

  it('reads nothing else as written', () => {
    for (const data of [null, {}, { inventorySetQuantities: null }, { inventorySetQuantities: { inventoryAdjustmentGroup: {} } }]) {
      expect(shopifyInventoryWriteAnswer(data)).toEqual({ kind: 'unreadable' });
    }
  });
});

describe('the SKU lookup', () => {
  const node = (sku: string, over: Record<string, unknown> = {}): unknown => ({
    id: `gid://shopify/ProductVariant/${sku.length}`, sku, product: { id: 'gid://shopify/Product/5', title: 'Teelicht' }, inventoryItem: { id: ITEM, tracked: true }, ...over,
  });
  const found = (nodes: unknown[]): unknown => ({ productVariants: { nodes } });

  it('takes SKUs of letters, digits and . _ / -, starting with a letter or digit, quoted in the search', () => {
    for (const sku of ['A1', 'TL-100/blau', 'x_1.2']) expect(isShopifyLookupSku(sku)).toBe(true);
    for (const sku of ['', '-A1', 'A 1', 'A"1', 'A\\1', 'A:1', 'Ä1', 'A'.repeat(65)]) expect(isShopifyLookupSku(sku)).toBe(false);
    expect(isShopifyLookupSku('A'.repeat(64))).toBe(true);
    expect(body(shopifyVariantBySkuBody('TL-100'))).toEqual({ query: SHOPIFY_VARIANT_BY_SKU_DOCUMENT, variables: { q: 'sku:"TL-100"' } });
    expect(shopifyVariantBySkuBody('A"1')).toBeNull();
  });

  it('matches exactly one tracked variant whose SKU is the SKU byte for byte', () => {
    expect(shopifySkuMatch(found([node('TL-100'), node('TL-1000')]), 'TL-100')).toEqual({
      kind: 'one', sku: 'TL-100', variant: 'gid://shopify/ProductVariant/6', item: ITEM, product: 'gid://shopify/Product/5', title: 'Teelicht',
    });
  });

  it('matches none where only similar SKUs are found', () => {
    expect(shopifySkuMatch(found([node('TL-1000'), node('tl-100')]), 'TL-100')).toEqual({ kind: 'none' });
    expect(shopifySkuMatch(found([]), 'TL-100')).toEqual({ kind: 'none' });
  });

  it('is not unique for two exact matches, or a full page where another may follow', () => {
    expect(shopifySkuMatch(found([node('TL-100'), node('TL-100')]), 'TL-100')).toEqual({ kind: 'several' });
    const page = Array.from({ length: SHOPIFY_SKU_LOOKUP_PAGE }, (_, i) => node(i === 0 ? 'TL-100' : `TL-${String(i + 200)}`));
    expect(shopifySkuMatch(found(page), 'TL-100')).toEqual({ kind: 'several' });
    expect(shopifySkuMatch(found(page.slice(0, SHOPIFY_SKU_LOOKUP_PAGE - 1)), 'TL-100').kind).toBe('one');
  });

  it('names a variant Shopify does not track, and reads nothing it cannot be sure of', () => {
    expect(shopifySkuMatch(found([node('TL-100', { inventoryItem: { id: ITEM, tracked: false } })]), 'TL-100')).toEqual({ kind: 'not_tracked' });
    for (const data of [null, {}, { productVariants: null }, { productVariants: {} }, found([node('TL-100', { inventoryItem: null })]),
      found([node('TL-100', { inventoryItem: { id: 'gid://shopify/Product/1', tracked: true } })]), found([node('TL-100', { product: { id: 'p' } })]),
      found([node('TL-100', { id: '' })]), found([node('TL-100', { id: 'gid://shopify/Product/6' })]),
      found([node('TL-100', { product: { id: 'gid://shopify/Collection/5', title: 'Teelicht' } })])]) {
      expect(shopifySkuMatch(data, 'TL-100')).toEqual({ kind: 'unreadable' });
    }
  });
});

describe('the locations', () => {
  const read = (nodes: unknown[], hasNextPage: unknown = false): unknown => ({ locations: { nodes, pageInfo: { hasNextPage } } });

  it('reads the active locations of a whole page', () => {
    expect(shopifyLocationsBody()).toBe(JSON.stringify({ query: SHOPIFY_LOCATIONS_DOCUMENT }));
    expect(shopifyActiveLocations(read([{ id: LOC, name: 'Lager', isActive: true }, { id: 'gid://shopify/Location/78', name: 'Alt', isActive: false }])))
      .toEqual([{ id: LOC, name: 'Lager' }]);
  });

  it('reads nothing of a store with more locations than a page, or a node it cannot be sure of', () => {
    expect(shopifyActiveLocations(read([{ id: LOC, name: 'Lager', isActive: true }], true))).toBeNull();
    expect(shopifyActiveLocations({ locations: { nodes: [{ id: LOC, name: 'Lager', isActive: true }], pageInfo: {} } })).toBeNull();
    expect(shopifyActiveLocations(read([{ id: 'gid://shopify/Product/1', name: 'x', isActive: true }]))).toBeNull();
    expect(shopifyActiveLocations(read([{ id: LOC, name: 'Lager' }]))).toBeNull();
    expect(shopifyActiveLocations(null)).toBeNull();
  });
});

describe('the rule for a supplier\'s line', () => {
  const TODAY = '2026-12-28';
  const one: ShopifySkuMatch = { kind: 'one', sku: 'TL-100', variant: 'gid://shopify/ProductVariant/6', item: ITEM, product: 'gid://shopify/Product/5', title: 'Teelicht' };
  const change = { kind: 'change', sku: 'TL-100', item: ITEM, variant: one.variant, product: one.product, title: 'Teelicht' };

  it('makes a change of a unique SKU, a whole quantity and a date that has not passed', () => {
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40', date: '2026-12-28' }, one, TODAY)).toEqual({ ...change, quantity: 40, date: '2026-12-28' });
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '0', date: '3.1.2027' }, one, TODAY)).toEqual({ ...change, quantity: 0, date: '2027-01-03' });
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, one, TODAY)).toEqual({ ...change, quantity: 40, date: null });
  });

  it('opens a point for a SKU that names no one tracked variant', () => {
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, { kind: 'none' }, TODAY)).toEqual({ kind: 'open', reason: 'sku_not_found' });
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, { kind: 'several' }, TODAY)).toEqual({ kind: 'open', reason: 'sku_not_unique' });
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, { kind: 'not_tracked' }, TODAY)).toEqual({ kind: 'open', reason: 'sku_not_tracked' });
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, { kind: 'unreadable' }, TODAY)).toEqual({ kind: 'open', reason: 'sku_unreadable' });
    expect(supplierLineVerdict({ sku: 'TL 100', quantity: '40' }, null, TODAY)).toEqual({ kind: 'open', reason: 'sku_unreadable' });
    expect(supplierLineVerdict({ sku: 'TL 100', quantity: '40' }, one, TODAY)).toEqual({ kind: 'open', reason: 'sku_unreadable' });
  });

  it('opens a point for a quantity that is not a whole number as written', () => {
    for (const quantity of ['-1', '4.5', '4,5', '1\'000', '+4', '04', ' 4', '4 Stück', '', String(SHOPIFY_INVENTORY_QUANTITY_MAX + 1), '1e3']) {
      expect(supplierLineVerdict({ sku: 'TL-100', quantity }, one, TODAY)).toEqual({ kind: 'open', reason: 'quantity_not_whole' });
    }
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: String(SHOPIFY_INVENTORY_QUANTITY_MAX) }, one, TODAY).kind).toBe('change');
  });

  it('opens a point for a date that cannot be read or has passed', () => {
    for (const date of ['28/12/2026', '2026-02-30', '31.11.2026', 'morgen', '', '2026-1-5']) {
      expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40', date }, one, TODAY)).toEqual({ kind: 'open', reason: 'date_unreadable' });
    }
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40', date: '2026-12-27' }, one, TODAY)).toEqual({ kind: 'open', reason: 'date_past' });
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40', date: '27.12.2026' }, one, TODAY)).toEqual({ kind: 'open', reason: 'date_past' });
  });

  it('refuses a match of another SKU', () => {
    expect(() => supplierLineVerdict({ sku: 'TL-200', quantity: '40' }, one, TODAY)).toThrow();
    expect(supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, one, TODAY).kind).toBe('change');
  });

  it('refuses a today that is not a day', () => {
    expect(() => supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, one, '28.12.2026')).toThrow();
    expect(() => supplierLineVerdict({ sku: 'TL-100', quantity: '40' }, one, '2026-02-30')).toThrow();
  });

  it('reads both date forms as the same day', () => {
    expect(supplierDate('2027-01-03')).toBe('2027-01-03');
    expect(supplierDate('03.01.2027')).toBe('2027-01-03');
    expect(supplierDate('2028-02-29')).toBe('2028-02-29');
    expect(supplierDate('29.2.2027')).toBeNull();
  });
});
