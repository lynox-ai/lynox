/**
 * The inventory form's documents and rules: the quantity a product variant has available at one
 * location of a Shopify store, read before a bulk run writes it, written to an approved value
 * only from the value just read, and written back the same way when the run is undone.
 *
 * Standalone on purpose: the bulk run does not reach this form yet. Like the other forms'
 * documents (`shopify-graphql.ts`), these are constants of the engine. A model never supplies a
 * document, only the values bound into one, and each body is built here byte for byte.
 *
 * What the documents assume of Shopify (Admin GraphQL 2026-10, read on shopify.dev 2026-12-28,
 * not yet measured against a store):
 * - `inventorySetQuantities` sets an absolute quantity. Each quantity names `changeFromQuantity`,
 *   the quantity the writer expects to replace; a stored quantity that differs refuses the write
 *   with `CHANGE_FROM_QUANTITY_STALE`. The older `compareQuantity` does not exist at 2026-10.
 * - From 2026-07 the mutation needs an idempotency key, given with `@idempotent(key:)`.
 * - `name` is `available` (setting `on_hand` is deprecated); `reason` is a free string Shopify
 *   checks against its own list, `correction` among them.
 * - The scopes are `write_inventory` for the write, `read_inventory` for the level and
 *   `read_locations` for the store's locations.
 */
import { createHash } from 'node:crypto';

/** The quantity name the form reads and writes. */
export const SHOPIFY_INVENTORY_QUANTITY_NAME = 'available';

/** The reason every write of the form gives Shopify; the store's inventory history shows it. */
export const SHOPIFY_INVENTORY_REASON = 'correction';

/**
 * The highest quantity the form writes. lynox's own bound, not one Shopify states: a supplier's
 * stock is far below it, and a value above it is an error in the source, never a stock.
 */
export const SHOPIFY_INVENTORY_QUANTITY_MAX = 1_000_000;

/**
 * The read of one target: the inventory item, whether Shopify tracks it, and its `available`
 * quantity at the one location. `inventoryLevel` is null where the item is not stocked there.
 */
export const SHOPIFY_INVENTORY_READ_DOCUMENT =
  'query($i: ID!, $l: ID!) { inventoryItem(id: $i) { id tracked inventoryLevel(locationId: $l) { quantities(names: ["available"]) { name quantity } } } }';

/**
 * The write of one target. `name`, `reason` and the one quantity are part of the document, so a
 * body can name no other quantity, reason or target than the variables bound here.
 * `changeFromQuantity` is `Int!`: a body that would skip the check cannot be built.
 */
export const SHOPIFY_INVENTORY_SET_DOCUMENT =
  'mutation($i: ID!, $l: ID!, $q: Int!, $f: Int!, $k: String!) { inventorySetQuantities(input: {name: "available", reason: "correction", quantities: [{inventoryItemId: $i, locationId: $l, quantity: $q, changeFromQuantity: $f}]}) @idempotent(key: $k) { inventoryAdjustmentGroup { id } userErrors { field message code } } }';

/** How many variants the SKU lookup reads: more than one exact match, or a full page, is not unique. */
export const SHOPIFY_SKU_LOOKUP_PAGE = 50;

/** The lookup of a SKU: the variants Shopify's search finds for it, checked for an exact match here. */
export const SHOPIFY_VARIANT_BY_SKU_DOCUMENT =
  `query($q: String!) { productVariants(first: ${String(SHOPIFY_SKU_LOOKUP_PAGE)}, query: $q) { nodes { id sku product { id title } inventoryItem { id tracked } } } }`;

/** How many locations the location read takes: a store with more is refused, not read in part. */
export const SHOPIFY_LOCATIONS_PAGE = 50;

/** The store's locations, for the location a run writes at. */
export const SHOPIFY_LOCATIONS_DOCUMENT =
  `query { locations(first: ${String(SHOPIFY_LOCATIONS_PAGE)}) { nodes { id name isActive } pageInfo { hasNextPage } } }`;

/** Every document of the form; exactly one of them writes. */
export const SHOPIFY_INVENTORY_DOCUMENTS: readonly string[] = Object.freeze([
  SHOPIFY_INVENTORY_READ_DOCUMENT, SHOPIFY_INVENTORY_SET_DOCUMENT, SHOPIFY_VARIANT_BY_SKU_DOCUMENT, SHOPIFY_LOCATIONS_DOCUMENT,
]);

const INVENTORY_ITEM_GID = /^gid:\/\/shopify\/InventoryItem\/[1-9][0-9]{0,18}$/;
const LOCATION_GID = /^gid:\/\/shopify\/Location\/[1-9][0-9]{0,18}$/;
const VARIANT_GID = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,18}$/;
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/[1-9][0-9]{0,18}$/;
const TARGET_KEY = /^(gid:\/\/shopify\/InventoryItem\/[1-9][0-9]{0,18})@(gid:\/\/shopify\/Location\/[1-9][0-9]{0,18})$/;

/** The key of one target: an inventory item at one location. Null when either id is not one. */
export function shopifyInventoryTargetKey(item: string, location: string): string | null {
  if (!INVENTORY_ITEM_GID.test(item) || !LOCATION_GID.test(location)) return null;
  return `${item}@${location}`;
}

/** The inventory item and location of a target key; null for any other text. */
export function shopifyInventoryTargetOf(key: string): { item: string; location: string } | null {
  const m = TARGET_KEY.exec(key);
  return m === null ? null : { item: m[1]!, location: m[2]! };
}

/** Whether a value is a quantity the form writes: a whole number from 0 to the bound. */
export function isShopifyInventoryQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= SHOPIFY_INVENTORY_QUANTITY_MAX;
}

/**
 * Whether a value is a quantity Shopify may report: any whole number, a negative one included
 * (an oversold item). The before-image holds it as read; {@link shopifyInventoryPlanOf} decides
 * whether the form may write from it.
 */
function isStoredQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/** The body of a target's read; null for a key that is not a target. */
export function shopifyInventoryReadBody(targetKey: string): string | null {
  const target = shopifyInventoryTargetOf(targetKey);
  if (target === null) return null;
  return JSON.stringify({ query: SHOPIFY_INVENTORY_READ_DOCUMENT, variables: { i: target.item, l: target.location } });
}

/** What a target's read found. */
export type ShopifyInventoryBefore =
  | { readonly value: { readonly quantity: number } }
  | { readonly invalid: 'not_found' | 'not_tracked' | 'not_stocked' | 'unreadable' };

/**
 * The before-image of a target from its read's `data`: the `available` quantity, only for the
 * item asked for, tracked by Shopify, stocked at the location and reported exactly once.
 */
export function shopifyInventoryBeforeImage(data: unknown, targetKey: string): ShopifyInventoryBefore {
  const target = shopifyInventoryTargetOf(targetKey);
  if (target === null || data === null || typeof data !== 'object') return { invalid: 'unreadable' };
  const item = (data as { inventoryItem?: unknown }).inventoryItem;
  if (item === null) return { invalid: 'not_found' };
  if (item === undefined || typeof item !== 'object') return { invalid: 'unreadable' };
  const { id, tracked, inventoryLevel } = item as { id?: unknown; tracked?: unknown; inventoryLevel?: unknown };
  if (id !== target.item) return { invalid: 'unreadable' };
  if (tracked === false) return { invalid: 'not_tracked' };
  if (tracked !== true) return { invalid: 'unreadable' };
  if (inventoryLevel === null) return { invalid: 'not_stocked' };
  if (inventoryLevel === undefined || typeof inventoryLevel !== 'object') return { invalid: 'unreadable' };
  const quantities = (inventoryLevel as { quantities?: unknown }).quantities;
  if (!Array.isArray(quantities)) return { invalid: 'unreadable' };
  const available = quantities.filter((q) => q !== null && typeof q === 'object' && (q as { name?: unknown }).name === SHOPIFY_INVENTORY_QUANTITY_NAME);
  if (available.length !== 1) return { invalid: 'unreadable' };
  const quantity = (available[0] as { quantity?: unknown }).quantity;
  return isStoredQuantity(quantity) ? { value: { quantity } } : { invalid: 'unreadable' };
}

/**
 * What a target's write would be, decided before the person approves: a write; nothing, where
 * the store already holds the quantity (a write that changes nothing is not sent); or none that
 * can be undone, where the stored quantity is one the form cannot write back (negative, from an
 * oversold item, or above the bound). Such a target is refused, never written without a way back.
 */
export type ShopifyInventoryPlan = 'write' | 'unchanged' | 'not_reversible';

/** The plan of a target from its stored quantity and the approved one. */
export function shopifyInventoryPlanOf(stored: number, quantity: number): ShopifyInventoryPlan {
  if (!isShopifyInventoryQuantity(quantity)) throw new Error('shopifyInventoryPlanOf: the approved quantity is one the form writes');
  if (!isShopifyInventoryQuantity(stored)) return 'not_reversible';
  return stored === quantity ? 'unchanged' : 'write';
}

/**
 * One write of the form: a target set to `quantity`, from the quantity `from` the person approved
 * it against. `set` writes the approved value; `undo` writes the before-image back, from the
 * approved value. `from` is the approved before-image held by the ledger, never a read made at
 * apply time: a store that moved since the approval then refuses the write as stale, instead of
 * the write overwriting what changed in between. `attempt` is the step's attempt as
 * {@link shopifyInventoryNextAttempt} gives it from the ledger, never a caller's count: a send
 * whose answer was lost keeps its attempt, so Shopify answers a resend from its record of the
 * first send instead of applying the change twice.
 */
export interface ShopifyInventoryWrite {
  readonly op: 'set' | 'undo';
  readonly runId: string;
  readonly target: string;
  readonly quantity: number;
  readonly from: number;
  readonly attempt: number;
}

/**
 * The idempotency key of a write: the same for the same run, target, step and values, so a send
 * the store already took is not taken twice; another for anything else. Hex of a SHA-256, so it
 * carries nothing of the run but its hash.
 */
export function shopifyInventoryIdempotencyKey(write: ShopifyInventoryWrite): string {
  const parts = [write.runId, write.target, write.op, write.from, write.quantity, write.attempt];
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

/**
 * The body of a write; null when it does not fit: a target that is not one, a run without an id,
 * an attempt that is not a count, a quantity or a starting quantity the form does not write (so
 * every write that is built can be undone), or a write that would change nothing.
 */
export function shopifyInventorySetBody(write: ShopifyInventoryWrite): string | null {
  const target = shopifyInventoryTargetOf(write.target);
  if (target === null || write.runId === '' || !Number.isSafeInteger(write.attempt) || write.attempt < 0) return null;
  if (!isShopifyInventoryQuantity(write.quantity) || !isShopifyInventoryQuantity(write.from) || write.quantity === write.from) return null;
  return JSON.stringify({
    query: SHOPIFY_INVENTORY_SET_DOCUMENT,
    variables: { i: target.item, l: target.location, q: write.quantity, f: write.from, k: shopifyInventoryIdempotencyKey(write) },
  });
}

/**
 * The attempt the next send of a step carries, from the last send of that step in the run and
 * its answer, or null where the step must not be sent again under this approval:
 * - no send yet: attempt 0;
 * - the answer was lost or unreadable (a timeout among them): the same attempt, so the same
 *   key, and a send the store already took is answered from its record, not applied again;
 * - written: a new attempt only where the step was undone since (applied again after an
 *   undo); otherwise none, the step is done;
 * - stale or refused: none. The store moved or refused the write; a new send needs a new
 *   approval against what the store now holds.
 */
export function shopifyInventoryNextAttempt(
  last: { readonly attempt: number; readonly answer: ShopifyInventoryWriteAnswer['kind'] } | null, undoneSince: boolean,
): number | null {
  if (last === null) return 0;
  if (!Number.isSafeInteger(last.attempt) || last.attempt < 0) return null;
  switch (last.answer) {
    case 'unreadable': return last.attempt;
    case 'written': return undoneSince ? last.attempt + 1 : null;
    case 'stale': case 'refused': return null;
  }
}

/**
 * The undo of a write: the before-image written back, checked against the approved value the
 * write left. A store that has moved on since refuses it, as it refuses a stale write.
 */
export function shopifyInventoryUndoOf(write: ShopifyInventoryWrite, attempt: number): ShopifyInventoryWrite {
  return { op: 'undo', runId: write.runId, target: write.target, quantity: write.from, from: write.quantity, attempt };
}

/** What a write's answer says. */
export type ShopifyInventoryWriteAnswer =
  | { readonly kind: 'written' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'refused'; readonly codes: readonly string[] }
  | { readonly kind: 'unreadable' };

/**
 * A write's answer from its `data`. Written only without user errors and with an adjustment
 * group; `CHANGE_FROM_QUANTITY_STALE` alone is stale (the store changed since the read); every
 * other error is a refusal, named by its codes.
 */
export function shopifyInventoryWriteAnswer(data: unknown): ShopifyInventoryWriteAnswer {
  if (data === null || typeof data !== 'object') return { kind: 'unreadable' };
  const payload = (data as { inventorySetQuantities?: unknown }).inventorySetQuantities;
  if (payload === null || typeof payload !== 'object') return { kind: 'unreadable' };
  const { userErrors, inventoryAdjustmentGroup } = payload as { userErrors?: unknown; inventoryAdjustmentGroup?: unknown };
  if (!Array.isArray(userErrors)) return { kind: 'unreadable' };
  if (userErrors.length === 0) {
    return inventoryAdjustmentGroup !== null && typeof inventoryAdjustmentGroup === 'object' ? { kind: 'written' } : { kind: 'unreadable' };
  }
  const codes = userErrors.map((e) => (e !== null && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : 'UNKNOWN'));
  return codes.every((c) => c === 'CHANGE_FROM_QUANTITY_STALE') ? { kind: 'stale' } : { kind: 'refused', codes };
}

/**
 * The SKUs the lookup takes: 1 to 64 letters, digits and `. _ / -`, starting with a letter or
 * digit. Narrower than what Shopify stores, so the quoted search term can hold nothing but the
 * SKU; a supplier line with another SKU becomes an open point, not a search.
 */
const LOOKUP_SKU = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;

/** Whether a SKU is one the lookup takes. */
export function isShopifyLookupSku(sku: string): boolean {
  return LOOKUP_SKU.test(sku);
}

/** The body of a SKU's lookup; null for a SKU the lookup does not take. */
export function shopifyVariantBySkuBody(sku: string): string | null {
  if (!isShopifyLookupSku(sku)) return null;
  return JSON.stringify({ query: SHOPIFY_VARIANT_BY_SKU_DOCUMENT, variables: { q: `sku:"${sku}"` } });
}

/** What a SKU's lookup found. */
export type ShopifySkuMatch =
  | { readonly kind: 'one'; readonly sku: string; readonly variant: string; readonly item: string; readonly product: string; readonly title: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'several' }
  | { readonly kind: 'not_tracked' }
  | { readonly kind: 'unreadable' };

/**
 * The variant a SKU names, from its lookup's `data`. Shopify's search may match more than the
 * exact SKU, so only variants whose `sku` equals it byte for byte count. Exactly one, tracked, is
 * a match; none, more than one, or a full page (where another may follow) is not.
 */
export function shopifySkuMatch(data: unknown, sku: string): ShopifySkuMatch {
  if (data === null || typeof data !== 'object') return { kind: 'unreadable' };
  const variants = (data as { productVariants?: unknown }).productVariants;
  if (variants === null || typeof variants !== 'object') return { kind: 'unreadable' };
  const nodes = (variants as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return { kind: 'unreadable' };
  if (nodes.length >= SHOPIFY_SKU_LOOKUP_PAGE) return { kind: 'several' };
  const exact = nodes.filter((n) => n !== null && typeof n === 'object' && (n as { sku?: unknown }).sku === sku);
  if (exact.length === 0) return { kind: 'none' };
  if (exact.length > 1) return { kind: 'several' };
  const node = exact[0] as { id?: unknown; product?: unknown; inventoryItem?: unknown };
  const product = node.product as { id?: unknown; title?: unknown } | null | undefined;
  const item = node.inventoryItem as { id?: unknown; tracked?: unknown } | null | undefined;
  if (typeof node.id !== 'string' || product === null || typeof product !== 'object' || item === null || typeof item !== 'object') return { kind: 'unreadable' };
  if (!VARIANT_GID.test(node.id) || typeof product.id !== 'string' || !PRODUCT_GID.test(product.id) || typeof product.title !== 'string') return { kind: 'unreadable' };
  if (typeof item.id !== 'string' || !INVENTORY_ITEM_GID.test(item.id)) return { kind: 'unreadable' };
  if (item.tracked !== true) return item.tracked === false ? { kind: 'not_tracked' } : { kind: 'unreadable' };
  return { kind: 'one', sku, variant: node.id, item: item.id, product: product.id, title: product.title };
}

/** The body of the location read. */
export function shopifyLocationsBody(): string {
  return JSON.stringify({ query: SHOPIFY_LOCATIONS_DOCUMENT });
}

/** The store's active locations, from the location read's `data`; null when the read is not whole. */
export function shopifyActiveLocations(data: unknown): { readonly id: string; readonly name: string }[] | null {
  if (data === null || typeof data !== 'object') return null;
  const locations = (data as { locations?: unknown }).locations;
  if (locations === null || typeof locations !== 'object') return null;
  const { nodes, pageInfo } = locations as { nodes?: unknown; pageInfo?: unknown };
  if (!Array.isArray(nodes) || pageInfo === null || typeof pageInfo !== 'object' || (pageInfo as { hasNextPage?: unknown }).hasNextPage !== false) return null;
  const active: { id: string; name: string }[] = [];
  for (const n of nodes) {
    if (n === null || typeof n !== 'object') return null;
    const { id, name, isActive } = n as { id?: unknown; name?: unknown; isActive?: unknown };
    if (typeof id !== 'string' || !LOCATION_GID.test(id) || typeof name !== 'string' || typeof isActive !== 'boolean') return null;
    if (isActive) active.push({ id, name });
  }
  return active;
}

/** Why a supplier's line becomes an open point instead of a change. */
export type SupplierLineOpen =
  | 'sku_unreadable' | 'sku_not_found' | 'sku_not_unique' | 'sku_not_tracked'
  | 'quantity_not_whole' | 'date_unreadable' | 'date_past';

/** One line of a supplier's mail, as the run read it. */
export interface SupplierLine {
  readonly sku: string;
  /** The quantity as the mail states it, before any reading as a number. */
  readonly quantity: string;
  /** The delivery date as the mail states it; absent when the line names none. */
  readonly date?: string | undefined;
}

/** A line's place in the diff list: a change for one variant, or an open point with its reason. */
export type SupplierLineVerdict =
  | { readonly kind: 'change'; readonly sku: string; readonly item: string; readonly variant: string; readonly product: string; readonly title: string; readonly quantity: number; readonly date: string | null }
  | { readonly kind: 'open'; readonly reason: SupplierLineOpen };

const ISO_DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const SWISS_DATE = /^([0-9]{1,2})\.([0-9]{1,2})\.([0-9]{4})$/;
const WHOLE = /^(?:0|[1-9][0-9]*)$/;

/**
 * A date as `YYYY-MM-DD`, from `YYYY-MM-DD` or `D.M.YYYY`; null for any other text or a day the
 * calendar does not have.
 */
export function supplierDate(text: string): string | null {
  const iso = ISO_DATE.exec(text);
  const swiss = iso === null ? SWISS_DATE.exec(text) : null;
  const parts = iso !== null ? [iso[1]!, iso[2]!, iso[3]!] : swiss !== null ? [swiss[3]!, swiss[2]!, swiss[1]!] : null;
  if (parts === null) return null;
  const [y, m, d] = parts.map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * The narrow, mechanical rule that decides whether a supplier's line is a change: the SKU names
 * exactly one tracked variant of the store, the quantity is a whole number from 0 to the bound
 * as written (no sign, no separator, no decimals), and a date, if the line has one, is a real
 * day no earlier than `today` (`YYYY-MM-DD`, the store's day). Anything else is an open point.
 * There is no check of plausibility or content: the person approving the list does that.
 * `match` must be the lookup of this line's SKU; one of another SKU throws.
 */
export function supplierLineVerdict(line: SupplierLine, match: ShopifySkuMatch | null, today: string): SupplierLineVerdict {
  if (!ISO_DATE.test(today) || supplierDate(today) !== today) throw new Error('supplierLineVerdict: today is a day as YYYY-MM-DD');
  if (match === null || !isShopifyLookupSku(line.sku)) return { kind: 'open', reason: 'sku_unreadable' };
  switch (match.kind) {
    case 'none': return { kind: 'open', reason: 'sku_not_found' };
    case 'several': return { kind: 'open', reason: 'sku_not_unique' };
    case 'not_tracked': return { kind: 'open', reason: 'sku_not_tracked' };
    case 'unreadable': return { kind: 'open', reason: 'sku_unreadable' };
    case 'one': if (match.sku !== line.sku) throw new Error('supplierLineVerdict: the match is the lookup of another SKU'); break;
  }
  const quantity = WHOLE.test(line.quantity) ? Number(line.quantity) : NaN;
  if (!isShopifyInventoryQuantity(quantity)) return { kind: 'open', reason: 'quantity_not_whole' };
  let date: string | null = null;
  if (line.date !== undefined) {
    date = supplierDate(line.date);
    if (date === null) return { kind: 'open', reason: 'date_unreadable' };
    if (date < today) return { kind: 'open', reason: 'date_past' };
  }
  return { kind: 'change', sku: line.sku, item: match.item, variant: match.variant, product: match.product, title: match.title, quantity, date };
}
