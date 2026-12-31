/**
 * The GraphQL documents a bulk run sends to a Shopify store: for products, one that lists their
 * ids and one that reads a product's before-image; for product images, one that lists the media
 * of products and one that reads an image's `alt`; and one write document for each. Constants
 * of the engine — a model never supplies a document, only the run's ledger supplies the values
 * bound into one.
 *
 * Shopify reads by `POST` (shopify.dev, "GraphQL queries are executed by sending POST HTTP
 * requests"), and `contractGrants` refuses a `POST` to a GraphQL endpoint under every other
 * contract. These bodies are the only ones a contract can let through there, and only byte for
 * byte (`withShopifyRead` in `permission-guard.ts`).
 */
import { OAUTH_PRESETS } from './oauth-presets.js';
import { isWebhookSubscriptionId, isWebhookTopic, type WebhookTopic } from './webhook-topics.js';
import {
  isShopifyTranslationDigest, isShopifyTranslationKey, isShopifyTranslationLocale, isShopifyTranslationValue,
  SHOPIFY_SHOP_LOCALES_DOCUMENT, SHOPIFY_TRANSLATION_READ_DOCUMENT, SHOPIFY_TRANSLATION_REGISTER_DOCUMENT,
  SHOPIFY_TRANSLATION_REMOVE_DOCUMENT, shopifyTranslationKeyOf,
} from './shopify-translation-shape.js';

/** The read forms. Closed: a form id that is not one of these mints nothing. */
export type ShopifyReadForm = 'shopify_products_list' | 'shopify_product_read' | 'shopify_media_list' | 'shopify_media_read' | 'shopify_metafield_definition' | 'shopify_catalog_list';

/** Products per list page: Shopify's maximum for `first` ("up to a maximum of 250 resources", shopify.dev pagination, read 2026-10-22). */
export const SHOPIFY_LIST_PAGE_SIZE = 250;

/**
 * Products per page of the media list, each with up to {@link SHOPIFY_MEDIA_PER_PRODUCT} media.
 * The page's requested cost was 100 of the 1,000-point cap on a development store (PRD
 * shopify-preset §16.8, M8), and at most 12,500 media ids keep a page well under the byte cap.
 */
export const SHOPIFY_MEDIA_LIST_PAGE_SIZE = 50;

/** Media read per product: Shopify's maximum for `first`, and as many media as a product holds. */
export const SHOPIFY_MEDIA_PER_PRODUCT = 250;

/**
 * One operation each, no fragment definition, no named spread, no `mutation` or `subscription`
 * anywhere — a test pins it. The image read narrows its one root field with an inline type
 * condition (`... on MediaImage`): a `node` that is not an image then answers no fields
 * (PRD shopify-preset §16.3 item 3). The media list selects each medium's type instead, so it
 * needs none.
 */
export const SHOPIFY_READ_DOCUMENTS: Readonly<Record<ShopifyReadForm, string>> = Object.freeze({
  shopify_products_list: 'query($n: Int!, $q: String!) { products(first: $n, sortKey: ID, query: $q) { nodes { id } } }',
  shopify_product_read: 'query($id: ID!) { product(id: $id) { id title handle descriptionHtml productType vendor status tags seo { title description } } }',
  shopify_media_list: 'query($n: Int!, $q: String!, $m: Int!) { products(first: $n, sortKey: ID, query: $q) { nodes { id title media(first: $m) { nodes { id mediaContentType } pageInfo { hasNextPage } } } } }',
  shopify_media_read: 'query($id: ID!) { node(id: $id) { ... on MediaImage { id alt } } }',
  // The namespace and the owner type are literals: a definition outside `custom` or of another
  // owner cannot be read, so it cannot be bound. `first: 2` so a second answer shows as one too many.
  shopify_metafield_definition: 'query($k: String!) { metafieldDefinitions(first: 2, ownerType: PRODUCT, namespace: "custom", key: $k) { nodes { namespace key ownerType type { name } } } }',
  // The catalog a chat's terms are matched against (`shop-catalog-terms.ts`): only the fields the
  // rule reads and the three the filter checks, no description, no tags, no handle.
  shopify_catalog_list: 'query($n: Int!, $q: String!) { products(first: $n, sortKey: ID, query: $q) { nodes { id title productType vendor status isGiftCard onlineStoreUrl category { name } } pageInfo { hasNextPage } } }',
});

/**
 * The search of every catalog page, before its cursor: active, published in the Online Store, no
 * gift card (measured on a development store, 2026-12-15). The store's reading of it is not the
 * evidence; each node's own fields are checked again (`catalogProductOf`).
 */
export const SHOPIFY_CATALOG_SEARCH = 'status:active AND published_status:published AND gift_card:false';

/** A store host as the preset derives it: one subdomain label of `myshopify.com`, nothing else.
 *  A DNS label holds at most 63 characters; a longer one names no store. */
const STORE_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;

/** Whether `host` is exactly a store host — a bare name, no port, path, query or trailing dot. */
export function isShopifyStoreHostName(host: string): boolean {
  return STORE_HOST.test(host);
}

/** A product's GID, its number a safe integer ≥ 1. */
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/([1-9][0-9]*)$/;

/** The number of a product GID, or null when `gid` is not one. */
export function productGidNumber(gid: string): number | null {
  const m = PRODUCT_GID.exec(gid);
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/** An image's GID, its number a safe integer ≥ 1. */
const MEDIA_IMAGE_GID = /^gid:\/\/shopify\/MediaImage\/([1-9][0-9]*)$/;

/** The number of an image's GID, or null when `gid` is not one. */
export function mediaImageGidNumber(gid: string): number | null {
  const m = MEDIA_IMAGE_GID.exec(gid);
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/** The store's Admin GraphQL endpoint at the preset's pinned version, or null without a pin or for a host that is not exactly a store's. */
export function shopifyGraphqlEndpoint(host: string): string | null {
  const version = shopifyAdminApiVersion();
  if (version === null || !isShopifyStoreHostName(host)) return null;
  return `https://${host}/admin/api/${version}/graphql.json`;
}

/** The fields a Shopify list may be narrowed by, in the order `$q` names them (PRD shopify-preset §22).
 *  `status` is a product's state in the store: without it the search lists every product, in every
 *  status, gift cards included, so a run meant to leave drafts and archived products out names it. */
export const SHOPIFY_LIST_FILTER_KEYS = ['product_type', 'vendor', 'status', 'title'] as const;
export type ShopifyListFilterKey = (typeof SHOPIFY_LIST_FILTER_KEYS)[number];
/** The values `status` takes, as the store's search spells them; the read answers them in capitals.
 *  The four of the Admin API's `ProductStatus` (2026-10, read from the schema). */
export const SHOPIFY_LIST_STATUS_VALUES = ['active', 'draft', 'archived', 'unlisted'] as const;

/** Whether a `status` filter's value is one of {@link SHOPIFY_LIST_STATUS_VALUES} as written, or a list
 *  of 2 or more different ones. Nothing else: no other word reaches the search under this key. */
export function isShopifyStatusValues(value: unknown): value is ShopifyListFilterValue {
  const known = (v: unknown): boolean => typeof v === 'string' && (SHOPIFY_LIST_STATUS_VALUES as readonly string[]).includes(v);
  if (typeof value === 'string') return known(value);
  return Array.isArray(value) && value.length >= 2 && value.every(known) && new Set(value).size === value.length;
}

/** The one sentence a refused `status` value gives. */
export const SHOPIFY_STATUS_REFUSAL = `source_list.filters.status may hold ${SHOPIFY_LIST_STATUS_VALUES.join(', ')} as written, or a list of 2 or more different ones.`;
/** How many values one filter may list: a store's groups. Measured on a development store
 *  (2026-11-06, Admin API 2026-10): 250 values of about 40 characters in one search, 13 362
 *  characters, listed exactly; the longest a list here can build (2 × 50 × 255) is not measured.
 *  Either way it fails closed: a search the store refuses fails the read, and a term it dropped
 *  is caught by the check after the read (`shopifyInFilter`). */
export const SHOPIFY_LIST_FILTER_MAX_VALUES = 50;
/** One filter's value: one value, or a list of 2–{@link SHOPIFY_LIST_FILTER_MAX_VALUES}, any of which matches. */
export type ShopifyListFilterValue = string | readonly string[];
/** A Shopify list's filters: each key at most once, none when the list reads every product. */
export type ShopifyListFilters = Readonly<Partial<Record<ShopifyListFilterKey, ShopifyListFilterValue>>>;

/** A filter's values as a list: one value is a list of one. */
export function shopifyFilterValues(value: ShopifyListFilterValue): readonly string[] {
  return typeof value === 'string' ? [value] : value;
}

/** A text with only `A`–`Z` made lower case: no locale and no Unicode case mapping takes part. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/**
 * Whether a filter's value is one value the rule takes, or a list of 2–{@link SHOPIFY_LIST_FILTER_MAX_VALUES}
 * such values, no two equal up to ASCII letter case (the check after the read could not tell them
 * apart). Values the store's search folds together (`Gemüse`, `Gemuse`) are taken: they only
 * overlap. A list of one, or an empty one, is refused rather than read as one value or as no filter.
 */
export function isShopifyFilterValues(value: unknown): value is ShopifyListFilterValue {
  if (typeof value === 'string') return isShopifyFilterValue(value);
  if (!Array.isArray(value) || value.length < 2 || value.length > SHOPIFY_LIST_FILTER_MAX_VALUES) return false;
  if (!value.every((v) => isShopifyFilterValue(v))) return false;
  return new Set((value as string[]).map(asciiLower)).size === value.length;
}

/**
 * The punctuation a filter value may hold inside a word, besides `-` (which has a rule of its
 * own). Each is measured literal inside a quoted Shopify search value; `,` is not (PRD §22.4,
 * M-F1), so it is left out. The refusal sentence names this set, and a test holds the two equal.
 */
const FILTER_PUNCTUATION = "_.&'/+";

/** The one sentence every refusal of the value rule gives; the key is filled in, never the value. */
export function shopifyFilterRefusal(key: string): string {
  return `source_list.filters.${key} may hold ${SHOPIFY_FILTER_VALUE_RULE}.`;
}

/** The one sentence a refused list of values gives: its size and its duplicates, never a value. */
export function shopifyFilterListRefusal(key: string): string {
  return `source_list.filters.${key} as a list holds 2 to ${String(SHOPIFY_LIST_FILTER_MAX_VALUES)} values, no two the same up to letter case; for one value give it as text.`;
}

/** What a filter value may hold, in the words of its refusal; the form's rules in bulk_plan say the same. */
export const SHOPIFY_FILTER_VALUE_RULE = `letters, digits, single spaces and ${[...FILTER_PUNCTUATION].join(' ')} ; every word starts with a letter or digit, - stands only between two letters or digits, no run of letters and digits is OR, AND or NOT in any letter case (so Forget-Me-Not and Salt and Pepper are refused), and at most 255 characters`;

const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;
const ALLOWED_CODE_POINT = /^[\p{L}\p{M}\p{N} -]$/u;
const MODIFIER_LETTER = /^\p{Lm}$/u;
const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
/** `OR`, `AND`, `NOT` in any ASCII letter case — spelled out, so no locale and no Unicode folding takes part. */
const SEARCH_WORD = /^(?:[Oo][Rr]|[Aa][Nn][Dd]|[Nn][Oo][Tt])$/;

/**
 * Whether a filter value is one the engine puts between the quotes of a Shopify search as it
 * stands: taken as written or refused, never escaped, trimmed or normalised (PRD shopify-preset
 * §22.2 item 2). Every rule fails closed: a value it refuses is reached by a run over every
 * product instead, while a value it took wrongly could change what the search lists.
 */
export function isShopifyFilterValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const cps = [...value];
  if (cps.length < 1 || cps.length > 255) return false;
  // A fullwidth `ＯＲ` or a decomposed letter would read as another word or match nothing.
  if (value.normalize('NFKC') !== value) return false;
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i]!;
    const allowed = (ALLOWED_CODE_POINT.test(c) || FILTER_PUNCTUATION.includes(c)) && !MODIFIER_LETTER.test(c) && !DEFAULT_IGNORABLE.test(c);
    if (!allowed) return false;
    // Every word starts with a letter or a digit: the value's first code point, and each after a space.
    if ((i === 0 || cps[i - 1] === ' ') && !LETTER_OR_DIGIT.test(c)) return false;
    // No trailing space; a double space is refused above, as a word that starts with a space.
    if (c === ' ' && i === cps.length - 1) return false;
    // `-` opens a negated term in Shopify's search: only between two letters or digits.
    if (c === '-' && !(i > 0 && LETTER_OR_DIGIT.test(cps[i - 1]!) && i < cps.length - 1 && LETTER_OR_DIGIT.test(cps[i + 1]!))) return false;
  }
  // A word is a run of letters, marks and digits; every other allowed character separates words.
  return !value.split(/[^\p{L}\p{M}\p{N}]+/u).some((w) => SEARCH_WORD.test(w));
}

/** How many products a run may name by title: a few to try lynox on, not a group. A store's
 *  search takes `title:"…"` as the whole title, up to letter case, and no part of it (measured on a
 *  development store, 2026-12-13, Admin API 2026-10), so each title lists the products of that title. */
export const SHOPIFY_LIST_TITLE_MAX = 5;

/** Whether a `title` filter's value is one title the value rule takes, or a list of 2–{@link SHOPIFY_LIST_TITLE_MAX} of them. */
export function isShopifyTitleValues(value: unknown): value is ShopifyListFilterValue {
  return isShopifyFilterValues(value) && (typeof value === 'string' || value.length <= SHOPIFY_LIST_TITLE_MAX);
}

/** The one sentence a refused `title` filter gives: its size and that it stands alone, never a value. */
export const SHOPIFY_TITLE_REFUSAL = `source_list.filters.title names 1 to ${String(SHOPIFY_LIST_TITLE_MAX)} products by their whole title as the store shows it (one as text, 2 to ${String(SHOPIFY_LIST_TITLE_MAX)} as a list, no two the same up to letter case), and stands alone: no product_type, vendor or status beside it.`;

/** The value rule of one filter key: `status` takes its four words, `title` a few titles, the groups the value rule. */
export function shopifyFilterValueCheck(key: string): (value: unknown) => value is ShopifyListFilterValue {
  return key === 'status' ? isShopifyStatusValues : key === 'title' ? isShopifyTitleValues : isShopifyFilterValues;
}

/** Whether `filters` names only known keys, at least one, each with a value the rule takes; a
 *  `title` names the products of the run by itself, so no other key stands beside it. */
export function isShopifyListFilters(filters: unknown): filters is ShopifyListFilters {
  if (typeof filters !== 'object' || filters === null || Array.isArray(filters)) return false;
  const keys = Object.keys(filters);
  return keys.length > 0
    && keys.every((k) => (SHOPIFY_LIST_FILTER_KEYS as readonly string[]).includes(k))
    && (!keys.includes('title') || keys.length === 1)
    && keys.every((k) => shopifyFilterValueCheck(k)((filters as Record<string, unknown>)[k]));
}

/** `$q` of one list page: the products after `afterId`, then each filter as a quoted value, a list
 *  as its values joined by OR in parentheses (without them `id:>N AND a OR b` would not bind the
 *  cursor to `b`). One value builds as it always did. */
function shopifyListQuery(afterId: number, filters: ShopifyListFilters): string {
  let q = `id:>${String(afterId)}`;
  for (const key of SHOPIFY_LIST_FILTER_KEYS) {
    const value = filters[key];
    if (value === undefined) continue;
    q += typeof value === 'string' ? ` AND ${key}:"${value}"` : ` AND (${value.map((v) => `${key}:"${v}"`).join(' OR ')})`;
  }
  return q;
}

/**
 * The body of one list page: the products after `afterId`, by id, within `filters`. `afterId`
 * is the last id the run listed (0 before the first page); a value that is not a safe integer
 * ≥ 0 builds nothing, so the cursor can neither round nor be steered. `filters` is `{}` for a
 * list of every product; filters the value rule refuses build nothing, so neither a grant nor a
 * request can carry them.
 */
export function shopifyListBody(afterId: number, filters: ShopifyListFilters): string | null {
  if (!Number.isSafeInteger(afterId) || afterId < 0) return null;
  if (Object.keys(filters).length > 0 && !isShopifyListFilters(filters)) return null;
  return JSON.stringify({
    query: SHOPIFY_READ_DOCUMENTS.shopify_products_list,
    variables: { n: SHOPIFY_LIST_PAGE_SIZE, q: shopifyListQuery(afterId, filters) },
  });
}

/** The body that reads one product's before-image, or null when `gid` is not a product GID. */
export function shopifyProductReadBody(gid: string): string | null {
  if (productGidNumber(gid) === null) return null;
  return JSON.stringify({ query: SHOPIFY_READ_DOCUMENTS.shopify_product_read, variables: { id: gid } });
}

/** The body of one media list page: the products after `afterId`, by id, each with its media. Null as {@link shopifyListBody}. */
export function shopifyMediaListBody(afterId: number): string | null {
  if (!Number.isSafeInteger(afterId) || afterId < 0) return null;
  return JSON.stringify({
    query: SHOPIFY_READ_DOCUMENTS.shopify_media_list,
    variables: { n: SHOPIFY_MEDIA_LIST_PAGE_SIZE, q: `id:>${String(afterId)}`, m: SHOPIFY_MEDIA_PER_PRODUCT },
  });
}

/** The body of one catalog page: the active, public products after `afterId`, by id. Null as {@link shopifyListBody}. */
export function shopifyCatalogListBody(afterId: number): string | null {
  if (!Number.isSafeInteger(afterId) || afterId < 0) return null;
  return JSON.stringify({
    query: SHOPIFY_READ_DOCUMENTS.shopify_catalog_list,
    variables: { n: SHOPIFY_LIST_PAGE_SIZE, q: `${SHOPIFY_CATALOG_SEARCH} AND id:>${String(afterId)}` },
  });
}

/** The body that reads one image's `alt`, or null when `gid` is not an image's GID. */
export function shopifyMediaReadBody(gid: string): string | null {
  if (mediaImageGidNumber(gid) === null) return null;
  return JSON.stringify({ query: SHOPIFY_READ_DOCUMENTS.shopify_media_read, variables: { id: gid } });
}

/**
 * The body that reads a target's before-image, by the form its run writes with, never by the type
 * its GID names: a product's read for the product form, an image's for the image form. Null for a
 * GID that is not of its form's type. A form added to {@link ShopifySingleDocumentWriteForm} has
 * no read here until it is named below: the switch has no default.
 */
export function shopifyTargetReadBody(form: ShopifySingleDocumentWriteForm, gid: string): string | null {
  switch (form) {
    case 'shopify_product': return shopifyProductReadBody(gid);
    case 'shopify_media_alt': return shopifyMediaReadBody(gid);
  }
  return unknownForm(form);
}

/** The end of a switch over a closed form union: reached only by a form the switch does not name, which the type forbids. Null, never a body. */
function unknownForm(form: never): null {
  void form;
  return null;
}

/** The write forms. Closed, like {@link ShopifyReadForm}. */
export type ShopifyWriteForm = 'shopify_product' | 'shopify_media_alt' | 'shopify_product_metafields' | 'shopify_product_translation';

/** The write forms with one fixed document each; the metafield form has one per number of fields ({@link SHOPIFY_METAFIELD_SET_DOCUMENTS}),
 *  the translation form one to register a text and one to remove it (`shopify-translation-shape.ts`). */
export type ShopifySingleDocumentWriteForm = Exclude<ShopifyWriteForm, 'shopify_product_metafields' | 'shopify_product_translation'>;

/**
 * One operation each, no fragment; the input object is a literal and only scalars are variables,
 * so no field outside the document can reach the store — a test pins it. `userErrors` is selected,
 * or a refusal could not be told from a success. A field the document does not name cannot be sent,
 * nor cleared. `descriptionHtml` is in it (PRD shopify-preset §21): Shopify stores the HTML it is
 * sent unfiltered, `<script>` included, and rewrites its formatting (§16.8 M6), so it is written
 * only through the engine's markup check, its canonical bytes and a comparison that normalises
 * (`bulk-html.ts`, `html-tree.ts`); a run that does not set it sends no variable for it, which
 * leaves the description untouched (§16.8 M10).
 */
export const SHOPIFY_WRITE_DOCUMENTS: Readonly<Record<ShopifySingleDocumentWriteForm, string>> = Object.freeze({
  shopify_product: 'mutation($id: ID!, $title: String, $descriptionHtml: String, $seoTitle: String, $seoDescription: String) { productUpdate(product: {id: $id, title: $title, descriptionHtml: $descriptionHtml, seo: {title: $seoTitle, description: $seoDescription}}) { product { id } userErrors { field message } } }',
  // `productUpdateMedia` is deprecated in favour of `fileUpdate` (PRD shopify-preset §16.3 item 3).
  shopify_media_alt: 'mutation($id: ID!, $alt: String) { fileUpdate(files: [{id: $id, alt: $alt}]) { files { id alt } userErrors { field message code } } }',
});

/** A product field of the flat image and the variable that writes it, in the order a body names them. */
const PRODUCT_WRITE_VARIABLES: ReadonlyArray<readonly [field: string, variable: string]> = [
  ['title', 'title'],
  ['descriptionHtml', 'descriptionHtml'],
  ['seo_title', 'seoTitle'],
  ['seo_description', 'seoDescription'],
];

/** The product fields a Shopify run may set: those the write document names. */
export const SHOPIFY_WRITABLE_FIELDS: readonly string[] = Object.freeze(PRODUCT_WRITE_VARIABLES.map(([field]) => field));

/**
 * The body that writes `after` to the product `gid`, or null when it does not fit: `gid` not a
 * product GID, a field that is not one of {@link SHOPIFY_WRITABLE_FIELDS}, a value that is neither a string nor `null`,
 * no field at all, or one `seo` field without the other. Shopify clears the `seo` field a write
 * leaves out once the other is sent (measured, PRD shopify-preset §16.8 M10), so a body never
 * names only one; the read completes the pair before the run is approved. The variables follow
 * a fixed order, so equal after-states build equal bytes whatever order their keys came in.
 */
export function shopifyProductWriteBody(gid: string, after: Readonly<Record<string, unknown>>): string | null {
  if (productGidNumber(gid) === null) return null;
  const variables = shopifyProductWriteVariables(after);
  if (variables === null) return null;
  return JSON.stringify({ query: SHOPIFY_WRITE_DOCUMENTS.shopify_product, variables: { id: gid, ...variables } });
}

/**
 * The variables a product write sets for `after`, the `id` left out, in body order; null where
 * {@link shopifyProductWriteBody} builds no body for it. The one place that decides which fields a
 * product write sends: the body is built from it, and so is the field set a run's write form is
 * judged by (`bulk-write-forms.ts`), so the two cannot disagree.
 */
export function shopifyProductWriteVariables(after: Readonly<Record<string, unknown>>): Readonly<Record<string, string | null>> | null {
  const known = new Set(PRODUCT_WRITE_VARIABLES.map(([f]) => f));
  const fields = Object.keys(after);
  if (fields.length === 0 || fields.some((f) => !known.has(f))) return null;
  if (Object.hasOwn(after, 'seo_title') !== Object.hasOwn(after, 'seo_description')) return null;
  const variables: Record<string, string | null> = {};
  for (const [field, variable] of PRODUCT_WRITE_VARIABLES) {
    if (!Object.hasOwn(after, field)) continue;
    const value = after[field];
    if (value !== null && typeof value !== 'string') return null;
    variables[variable] = value;
  }
  return variables;
}

/** The Admin API version the engine sends every store request at, or null without a pin. */
export function shopifyAdminApiVersion(): string | null {
  const version = OAUTH_PRESETS.get('shopify')?.adminApiVersion;
  return version ?? null;
}

/** The image fields a media run may set: the one the write document names. */
export const SHOPIFY_MEDIA_WRITABLE_FIELDS: readonly string[] = Object.freeze(['alt']);

/**
 * The longest `alt` Shopify stores: 512 characters (`ALT_VALUE_LIMIT_EXCEEDED`). Counted in code
 * points: measured not to be bytes, but code points and UTF-16 units were not told apart (PRD
 * shopify-preset §16.8, M9). If Shopify counts units, a longer one fails its target, nothing more.
 */
export const SHOPIFY_ALT_MAX_CHARS = 512;

/** Whether `alt` is one Shopify stores: at most {@link SHOPIFY_ALT_MAX_CHARS} characters. */
export function isShopifyAltLength(alt: string): boolean {
  return [...alt].length <= SHOPIFY_ALT_MAX_CHARS;
}

/**
 * The body that writes `after` to the image `gid`, or null when it does not fit: `gid` not an
 * image's GID, a field other than `alt`, or an `alt` that is neither text nor `null` or longer
 * than Shopify stores. `null` is sent as `""`: Shopify ignores an `alt` of `null` and keeps the
 * value, while `""` clears it (measured, PRD shopify-preset §16.8 M9), so a cleared `alt` is
 * always written as the empty string.
 */
export function shopifyMediaAltWriteBody(gid: string, after: Readonly<Record<string, unknown>>): string | null {
  if (mediaImageGidNumber(gid) === null) return null;
  const fields = Object.keys(after);
  if (fields.length !== 1 || fields[0] !== 'alt') return null;
  const value = after['alt'];
  if (value !== null && typeof value !== 'string') return null;
  const alt = value ?? '';
  if (!isShopifyAltLength(alt)) return null;
  return JSON.stringify({ query: SHOPIFY_WRITE_DOCUMENTS.shopify_media_alt, variables: { id: gid, alt } });
}

/** The one namespace a metafield run writes: the store owner's own. Another namespace is another row. */
export const SHOPIFY_METAFIELD_NAMESPACE = 'custom';

/** The prefix of a metafield's field in a flat image: `metafield:custom.<key>`. */
export const SHOPIFY_METAFIELD_FIELD_PREFIX = `metafield:${SHOPIFY_METAFIELD_NAMESPACE}.`;

/** The most metafields one run writes per product: one document each for 1 to this many. */
export const SHOPIFY_METAFIELD_PAIRS_MAX = 5;

/**
 * The metafield types a run may write: scalar values only. Closed — a reference, a list, rich
 * text, JSON, a URL or money is not written, whatever the store's definition says.
 */
export const SHOPIFY_METAFIELD_TYPES: readonly string[] = Object.freeze([
  'single_line_text_field', 'multi_line_text_field', 'number_integer', 'number_decimal', 'boolean',
  'date', 'dimension', 'weight', 'volume',
]);

/** A measure as a metafield holds it: exactly a finite `value` and a `unit` that is one word. The
 *  unit is not held against Shopify's list: its spelling is not measured on a store, and a wrong list
 *  would mark every measure again. A word without blanks or signs states no claim. */
function isMeasureValue(v: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(v); } catch { return false; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const o = parsed as Record<string, unknown>;
  return Object.keys(o).sort().join(',') === 'unit,value' && typeof o['value'] === 'number' && Number.isFinite(o['value'])
    && typeof o['unit'] === 'string' && /^[A-Za-z_]{1,24}$/.test(o['unit']);
}

/** The metafield types whose value is a setting the owner wrote into the run, not a text that states a
 *  claim, each with the shape its value must have to count as one: a number, a yes or no, a date, a
 *  measure. A value of another shape is checked like any text. */
const SHOPIFY_METAFIELD_SETTING_SHAPES: Readonly<Record<string, (v: string) => boolean>> = Object.freeze({
  number_integer: (v: string) => /^-?[0-9]{1,16}$/.test(v),
  number_decimal: (v: string) => /^-?[0-9]{1,13}(\.[0-9]{1,9})?$/.test(v),
  boolean: (v: string) => v === 'true' || v === 'false',
  date: (v: string) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v),
  dimension: isMeasureValue,
  weight: isMeasureValue,
  volume: isMeasureValue,
});

/**
 * The metafield types whose fields are not checked for claims without a source, as a value without a
 * letter is not ({@link SHOPIFY_METAFIELD_SETTING_SHAPES}). A list of what is left out, never "all but
 * text": a type added above with free text in it is checked until it is named here.
 */
export const SHOPIFY_METAFIELD_TYPES_SETTING: readonly string[] = Object.freeze(Object.keys(SHOPIFY_METAFIELD_SETTING_SHAPES));

/** A metafield run's after-state without the fields whose bound type is a setting and whose value has
 *  that setting's shape: what is checked for claims without a source. Any other field, one whose type
 *  is not bound, or any other after-state, is left as it is. */
export function shopifyClaimAfter(after: unknown, types: Readonly<Record<string, string>> | null): unknown {
  if (types === null || after === null || typeof after !== 'object' || Array.isArray(after)) return after;
  const kept: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(after as Record<string, unknown>)) {
    const type = field.startsWith(SHOPIFY_METAFIELD_FIELD_PREFIX) && Object.hasOwn(types, field.slice(SHOPIFY_METAFIELD_FIELD_PREFIX.length))
      ? types[field.slice(SHOPIFY_METAFIELD_FIELD_PREFIX.length)] : undefined;
    const shape = type !== undefined && Object.hasOwn(SHOPIFY_METAFIELD_SETTING_SHAPES, type) ? SHOPIFY_METAFIELD_SETTING_SHAPES[type] : undefined;
    if (shape === undefined || typeof value !== 'string' || !shape(value)) kept[field] = value;
  }
  return kept;
}

/** A metafield key the engine writes: lower-case letters, digits and `_`, 2 to 64 of them. Narrower than Shopify's own. */
const METAFIELD_KEY = /^[a-z0-9_]{2,64}$/;

/** A `compareDigest` as Shopify returns it: 64 hex digits (measured, 2026-12-09). */
const METAFIELD_DIGEST = /^[0-9a-f]{64}$/;

/** Whether `v` is a `compareDigest` as Shopify answers one: 64 lower-case hex digits (measured). */
export function isShopifyMetafieldDigest(v: unknown): v is string {
  return typeof v === 'string' && METAFIELD_DIGEST.test(v);
}

/** Whether `key` is a metafield key the engine writes. */
export function isShopifyMetafieldKey(key: string): boolean {
  return METAFIELD_KEY.test(key);
}

/** Whether `type` is one of {@link SHOPIFY_METAFIELD_TYPES}. */
export function isShopifyMetafieldType(type: string): boolean {
  return SHOPIFY_METAFIELD_TYPES.includes(type);
}

/**
 * The metafield types a judged run may write: text only. An allow list, not the types a judge may
 * not write: a value is checked against its source word for word only as text (`bulk-literal.ts`),
 * nothing checks a judged value against its type before Shopify does, and a type Shopify adds
 * later stays out until it is named here.
 */
export const SHOPIFY_METAFIELD_JUDGE_TYPES: readonly string[] = Object.freeze(['single_line_text_field', 'multi_line_text_field']);

/** Whether a judged run may write a metafield of `type` ({@link SHOPIFY_METAFIELD_JUDGE_TYPES}). */
export function isShopifyMetafieldJudgeType(type: string): boolean {
  return SHOPIFY_METAFIELD_JUDGE_TYPES.includes(type);
}

/** The field of the metafield `key` in a flat image. */
export function shopifyMetafieldField(key: string): string {
  return `${SHOPIFY_METAFIELD_FIELD_PREFIX}${key}`;
}

/** The key of a metafield field, or null when `field` is not one the engine writes. */
export function shopifyMetafieldKeyOf(field: string): string | null {
  if (!field.startsWith(SHOPIFY_METAFIELD_FIELD_PREFIX)) return null;
  const key = field.slice(SHOPIFY_METAFIELD_FIELD_PREFIX.length);
  return isShopifyMetafieldKey(key) ? key : null;
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

/** Documents indexed by the number of fields minus one, built once: a constant of the engine like the others. */
function metafieldDocuments(build: (n: number) => string): readonly string[] {
  return Object.freeze(range(SHOPIFY_METAFIELD_PAIRS_MAX).map((i) => build(i + 1)));
}

/**
 * The reads of a product's metafields, one aliased field per key, the namespace a literal. A
 * metafield the product does not have answers `null`. With them the product's own texts, type,
 * vendor and tags, as `shopify_product_read` reads them: the context a judged run's preview reads
 * (`shopifyContextOf`), never part of the before-image, so never compared or written.
 */
export const SHOPIFY_METAFIELD_READ_DOCUMENTS: readonly string[] = metafieldDocuments((n) =>
  `query($id: ID!, ${range(n).map((i) => `$k${String(i)}: String!`).join(', ')}) { product(id: $id) { id title handle descriptionHtml productType vendor tags seo { title description } ${range(n).map((i) => `m${String(i)}: metafield(namespace: "custom", key: $k${String(i)}) { key value compareDigest }`).join(' ')} } }`);

/**
 * The same reads without the product's texts: only the title and handle that name the product,
 * and the metafields. Every read that needs no context takes these — a run with fixed values,
 * and every apply and undo, which compare and write only the metafields.
 */
export const SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS: readonly string[] = metafieldDocuments((n) =>
  `query($id: ID!, ${range(n).map((i) => `$k${String(i)}: String!`).join(', ')}) { product(id: $id) { id title handle ${range(n).map((i) => `m${String(i)}: metafield(namespace: "custom", key: $k${String(i)}) { key value compareDigest }`).join(' ')} } }`);

/**
 * The writes of a product's metafields: one `metafieldsSet` with every field, the namespace a
 * literal, the type and the digest variables. A `compareDigest` of `null` means "only if the
 * product has none"; a digest means "only if it is still this value" (measured, 2026-12-09) —
 * Shopify writes nothing of the call otherwise.
 */
export const SHOPIFY_METAFIELD_SET_DOCUMENTS: readonly string[] = metafieldDocuments((n) =>
  `mutation($o: ID!, ${range(n).map((i) => `$k${String(i)}: String!, $t${String(i)}: String!, $v${String(i)}: String!, $d${String(i)}: String`).join(', ')}) { metafieldsSet(metafields: [${range(n).map((i) => `{ownerId: $o, namespace: "custom", key: $k${String(i)}, type: $t${String(i)}, value: $v${String(i)}, compareDigest: $d${String(i)}}`).join(', ')}]) { metafields { key value compareDigest } userErrors { field message code } } }`);

/**
 * The removal of metafields a run itself set, for an undo of a field that was empty before.
 * Shopify takes no digest here (measured, 2026-12-09), so the caller reads first; a metafield
 * already gone answers `null` in `deletedMetafields`, not an error.
 */
export const SHOPIFY_METAFIELD_DELETE_DOCUMENTS: readonly string[] = metafieldDocuments((n) =>
  `mutation($o: ID!, ${range(n).map((i) => `$k${String(i)}: String!`).join(', ')}) { metafieldsDelete(metafields: [${range(n).map((i) => `{ownerId: $o, namespace: "custom", key: $k${String(i)}}`).join(', ')}]) { deletedMetafields { ownerId namespace key } userErrors { field message } } }`);

/** The keys of `fields`, sorted, or null when one is not a metafield field, one repeats, or there are none or too many. */
/** The keys of the metafield fields `fields`, sorted — the order every metafield document takes
 *  them in — or null when they do not fit (none, too many, one not a metafield field, a repeat). */
export function shopifyMetafieldKeysOf(fields: readonly string[]): string[] | null {
  return metafieldKeysOf(fields);
}

function metafieldKeysOf(fields: readonly string[]): string[] | null {
  if (fields.length === 0 || fields.length > SHOPIFY_METAFIELD_PAIRS_MAX) return null;
  const keys = fields.map(shopifyMetafieldKeyOf);
  if (keys.some((k) => k === null)) return null;
  const sorted = (keys as string[]).slice().sort();
  return sorted.some((k, i) => i > 0 && k === sorted[i - 1]) ? null : sorted;
}

/** The body that reads one metafield definition of products in `custom`, or null for a key the engine does not write. */
export function shopifyMetafieldDefinitionReadBody(key: string): string | null {
  if (!isShopifyMetafieldKey(key)) return null;
  return JSON.stringify({ query: SHOPIFY_READ_DOCUMENTS.shopify_metafield_definition, variables: { k: key } });
}

/** The body that reads the metafields `fields` of the product `gid`, keys in sorted order, with the
 *  product's texts only when `texts` (a judged run's preview); null when they do not fit. */
export function shopifyMetafieldReadBody(gid: string, fields: readonly string[], texts: boolean): string | null {
  if (productGidNumber(gid) === null) return null;
  const keys = metafieldKeysOf(fields);
  if (keys === null) return null;
  const variables: Record<string, string> = { id: gid };
  keys.forEach((k, i) => { variables[`k${String(i)}`] = k; });
  const documents = texts ? SHOPIFY_METAFIELD_READ_DOCUMENTS : SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS;
  return JSON.stringify({ query: documents[keys.length - 1], variables });
}

/**
 * The body that sets the metafields of `after` on the product `gid`, or null when it does not
 * fit: `gid` not a product GID; a field that is not a metafield field, repeats, or is one too
 * many; a value that is not text or is empty (Shopify refuses an empty one, measured); a field
 * without a type in `types` or with one outside {@link SHOPIFY_METAFIELD_TYPES}; a field without
 * an entry in `digests`, or one that is neither `null` nor a digest. Keys in sorted order, so
 * equal after-states build equal bytes.
 */
export function shopifyMetafieldSetBody(
  gid: string, after: Readonly<Record<string, unknown>>,
  types: Readonly<Record<string, string>>, digests: Readonly<Record<string, string | null>>,
): string | null {
  if (productGidNumber(gid) === null) return null;
  const keys = metafieldKeysOf(Object.keys(after));
  if (keys === null) return null;
  const variables: Record<string, string | null> = { o: gid };
  for (const [i, key] of keys.entries()) {
    const field = shopifyMetafieldField(key);
    const value = after[field];
    const type = Object.hasOwn(types, key) ? types[key] : undefined;
    const digest = Object.hasOwn(digests, field) ? digests[field] : undefined;
    if (typeof value !== 'string' || value === '') return null;
    if (type === undefined || !isShopifyMetafieldType(type)) return null;
    if (digest === undefined || (digest !== null && !METAFIELD_DIGEST.test(digest))) return null;
    const n = String(i);
    variables[`k${n}`] = key;
    variables[`t${n}`] = type;
    variables[`v${n}`] = value;
    variables[`d${n}`] = digest;
  }
  return JSON.stringify({ query: SHOPIFY_METAFIELD_SET_DOCUMENTS[keys.length - 1], variables });
}

/**
 * The body that removes the metafields of `after` from the product `gid`, or null when it does
 * not fit: as {@link shopifyMetafieldSetBody}, and every value must be `null` — a removal is only
 * the undo of a field that was empty before, never a value of a plan.
 */
export function shopifyMetafieldDeleteBody(gid: string, after: Readonly<Record<string, unknown>>): string | null {
  if (productGidNumber(gid) === null) return null;
  const fields = Object.keys(after);
  const keys = metafieldKeysOf(fields);
  if (keys === null || fields.some((f) => after[f] !== null)) return null;
  const variables: Record<string, string> = { o: gid };
  keys.forEach((k, i) => { variables[`k${String(i)}`] = k; });
  return JSON.stringify({ query: SHOPIFY_METAFIELD_DELETE_DOCUMENTS[keys.length - 1], variables });
}

/** A translation target's key: the product, the locale and the text, as `gid://shopify/Product/<n>#<locale>/<key>`. */
const TRANSLATION_TARGET = /^(gid:\/\/shopify\/Product\/[1-9][0-9]*)#([^/#]+)\/([a-z_]+)$/;

/** A translation target's key, or null when one part is not one a translation run writes. One key
 *  per text, so an undo is one write per target, and the locale is in it, so two locales never share one. */
export function shopifyTranslationTargetKey(gid: string, locale: string, key: string): string | null {
  if (productGidNumber(gid) === null || !isShopifyTranslationLocale(locale) || !isShopifyTranslationKey(key)) return null;
  return `${gid}#${locale}/${key}`;
}

/** The parts of a translation target's key, or null when it is not one ({@link shopifyTranslationTargetKey}). */
export function shopifyTranslationTargetOf(targetKey: string): { gid: string; locale: string; key: string } | null {
  const m = TRANSLATION_TARGET.exec(targetKey);
  if (m === null) return null;
  const [, gid, locale, key] = m as unknown as [string, string, string, string];
  return shopifyTranslationTargetKey(gid, locale, key) === targetKey ? { gid, locale, key } : null;
}

/** The body that reads the product `gid`'s translatable texts and their translation into `locale`; null when one does not fit. */
export function shopifyTranslationReadBody(gid: string, locale: string): string | null {
  if (productGidNumber(gid) === null || !isShopifyTranslationLocale(locale)) return null;
  return JSON.stringify({ query: SHOPIFY_TRANSLATION_READ_DOCUMENT, variables: { id: gid, l: locale } });
}

/** The body that reads the store's locales. */
export function shopifyShopLocalesReadBody(): string {
  return JSON.stringify({ query: SHOPIFY_SHOP_LOCALES_DOCUMENT, variables: {} });
}

/**
 * The reads of a translation run's targets: the store's locales once, then each product once in
 * the run's one locale, however many of its texts are targets. Null when a key is no translation
 * target or the targets name more than one locale.
 */
export function shopifyTranslationReadBodies(targets: readonly string[]): string[] | null {
  const products = new Set<string>();
  let locale: string | null = null;
  for (const t of targets) {
    const target = shopifyTranslationTargetOf(t);
    if (target === null || (locale !== null && target.locale !== locale)) return null;
    locale = target.locale;
    products.add(target.gid);
  }
  const reads = [...products].map((gid) => shopifyTranslationReadBody(gid, locale as string));
  return reads.some((b) => b === null) ? null : [shopifyShopLocalesReadBody(), ...(reads as string[])];
}

/** The one field of `after`, or null when it holds none or more than one, or one that is not a translation field. */
function translationFieldOf(after: Readonly<Record<string, unknown>>): { field: string; key: string } | null {
  const fields = Object.keys(after);
  if (fields.length !== 1) return null;
  const field = fields[0] as string;
  const key = shopifyTranslationKeyOf(field);
  return key === null ? null : { field, key };
}

/**
 * The body that writes the one translated text of `after` into `locale` on the product `gid`, or
 * null when it does not fit: `gid` not a product GID; `after` not exactly one translation field;
 * its value empty, not text, or over the key's bound; `locale` not one a run writes; no digest for
 * the field in `digests`, or one of another shape. The digest is the one the read found for the
 * text translated: Shopify writes nothing when it no longer matches (`INVALID_TRANSLATABLE_CONTENT`,
 * measured 2026-12-15).
 */
export function shopifyTranslationRegisterBody(
  gid: string, after: Readonly<Record<string, unknown>>, locale: string, digests: Readonly<Record<string, string | null>>,
): string | null {
  if (productGidNumber(gid) === null || !isShopifyTranslationLocale(locale)) return null;
  const one = translationFieldOf(after);
  if (one === null) return null;
  const value = after[one.field];
  const digest = Object.hasOwn(digests, one.field) ? digests[one.field] : undefined;
  if (!isShopifyTranslationValue(one.key, value) || !isShopifyTranslationDigest(digest)) return null;
  return JSON.stringify({ query: SHOPIFY_TRANSLATION_REGISTER_DOCUMENT, variables: { id: gid, k: one.key, v: value, l: locale, d: digest } });
}

/**
 * The body that removes the one translated text of `after` (its value `null`) in `locale` from the
 * product `gid`, for an undo of a text that had no translation before; null when it does not fit.
 * An empty text is never written in its place: a removal is a removal.
 */
export function shopifyTranslationRemoveBody(gid: string, after: Readonly<Record<string, unknown>>, locale: string): string | null {
  if (productGidNumber(gid) === null || !isShopifyTranslationLocale(locale)) return null;
  const one = translationFieldOf(after);
  if (one === null || after[one.field] !== null) return null;
  return JSON.stringify({ query: SHOPIFY_TRANSLATION_REMOVE_DOCUMENT, variables: { id: gid, k: one.key, l: locale } });
}

/**
 * One read a bulk run sends: a list page after the last id, or one target's before-image. A
 * product list page's `filters` is required, `{}` for every product: a caller that forgot them
 * would otherwise send an unfiltered page under a filtered run's grant.
 */
export type ShopifyRead =
  | { readonly form: 'shopify_products_list'; readonly afterId: number; readonly filters: ShopifyListFilters }
  | { readonly form: 'shopify_product_read'; readonly gid: string }
  | { readonly form: 'shopify_media_list'; readonly afterId: number }
  | { readonly form: 'shopify_media_read'; readonly gid: string }
  | { readonly form: 'shopify_metafield_read'; readonly gid: string; readonly fields: readonly string[] }
  | { readonly form: 'shopify_metafield_value_read'; readonly gid: string; readonly fields: readonly string[] }
  | { readonly form: 'shopify_metafield_definition'; readonly key: string }
  | { readonly form: 'shopify_catalog_list'; readonly afterId: number }
  | { readonly form: 'shopify_translation_read'; readonly gid: string; readonly locale: string }
  | { readonly form: 'shopify_shop_locales' }
  /** The app's own webhook subscriptions, ids only: never their addresses, which carry route tokens. */
  | { readonly form: 'shopify_webhook_subscriptions' };

/** The room a list search has in its trail row when the caller does not say: the row holds 400
 *  characters (`audit-log.ts` TARGET_MAX) and cuts the rest unmarked, and `POST <host>/admin/api/
 *  <version>/graphql.json shopify_products_list ` takes 59 of them plus the host, 77 for a store
 *  name of 63 characters (the longest a DNS label holds). The client passes the room its own
 *  row has, so a shorter store name leaves more. */
export const SHOPIFY_READ_DETAIL_MAX = 264;

/**
 * The search of a list page as its trail row names it: as sent where it fits; otherwise the
 * search as sent up to the end of the last whole value that fits, then how many values it leaves
 * out. It is the sent text itself, operators and all, cut at a value's end and saying so: never
 * a value cut in two, never a cut the row does not say, never a search that was not sent.
 */
function shopifyListDetail(afterId: number, filters: ShopifyListFilters, room: number): string {
  const sent = shopifyListQuery(afterId, filters);
  if (sent.length <= room) return sent;
  // The same text as `shopifyListQuery`, with the offset where each value's term ends.
  let q = `id:>${String(afterId)}`;
  const ends: number[] = [];
  for (const key of SHOPIFY_LIST_FILTER_KEYS) {
    const value = filters[key];
    if (value === undefined) continue;
    const values = shopifyFilterValues(value);
    q += typeof value === 'string' ? ' AND ' : ' AND (';
    values.forEach((v, i) => {
      q += `${i === 0 ? '' : ' OR '}${key}:"${v}"`;
      ends.push(q.length);
    });
    if (typeof value !== 'string') q += ')';
  }
  // Never name a search other than the one sent: should the two ever differ, name no value.
  if (q !== sent) ends.length = 0;
  const cut = (left: number): string => ` … [cut here: ${String(left)} of ${String(ends.length)} values left out]`;
  let shown = 0;
  while (shown < ends.length && ends[shown]! + cut(ends.length - shown - 1).length <= room) shown++;
  const kept = shown === 0 ? `id:>${String(afterId)}` : sent.slice(0, ends[shown - 1]);
  return `${kept}${cut(ends.length - shown)}`;
}

/**
 * The body a read sends and the line its actor-trail row names — both built here from the
 * form and the value bound into it, so the row cannot say other than what was sent and no
 * caller's text reaches the trail. A list search too long for the row names the values that
 * fit and how many it leaves out ({@link shopifyListDetail}). Null for a value that does not fit.
 */
export function shopifyReadRequest(read: ShopifyRead, room = SHOPIFY_READ_DETAIL_MAX): { body: string; detail: string } | null {
  const sent = (body: string | null, detail: string): { body: string; detail: string } | null =>
    body === null ? null : { body, detail: `${read.form} ${detail}` };
  switch (read.form) {
    case 'shopify_products_list': return sent(shopifyListBody(read.afterId, read.filters), shopifyListDetail(read.afterId, read.filters, room));
    case 'shopify_media_list': return sent(shopifyMediaListBody(read.afterId), `id:>${String(read.afterId)}`);
    case 'shopify_metafield_read': return sent(shopifyMetafieldReadBody(read.gid, read.fields, true), read.gid);
    case 'shopify_metafield_value_read': return sent(shopifyMetafieldReadBody(read.gid, read.fields, false), read.gid);
    case 'shopify_metafield_definition': return sent(shopifyMetafieldDefinitionReadBody(read.key), `custom.${read.key}`);
    case 'shopify_product_read': return sent(shopifyProductReadBody(read.gid), read.gid);
    case 'shopify_media_read': return sent(shopifyMediaReadBody(read.gid), read.gid);
    case 'shopify_translation_read': return sent(shopifyTranslationReadBody(read.gid, read.locale), `${read.gid} ${read.locale}`);
    case 'shopify_shop_locales': return sent(shopifyShopLocalesReadBody(), 'shopLocales');
    case 'shopify_catalog_list': return sent(shopifyCatalogListBody(read.afterId), `id:>${String(read.afterId)}`);
    case 'shopify_webhook_subscriptions': return sent(shopifyWebhookListBody(), `first:${String(SHOPIFY_WEBHOOK_LIST_PAGE_SIZE)}`);
  }
  return unknownForm(read);
}

/**
 * One write a bulk run sends: a product's fields or an image's `alt`, set to its approved
 * after-state; or a product's metafields, set (with the type bound to each and the digest each
 * must still have) or removed.
 */
export type ShopifyWrite =
  | {
    readonly form: ShopifySingleDocumentWriteForm;
    readonly gid: string;
    readonly after: Readonly<Record<string, unknown>>;
  }
  | {
    readonly form: 'shopify_product_metafields';
    readonly op: 'set';
    readonly gid: string;
    readonly after: Readonly<Record<string, unknown>>;
    readonly types: Readonly<Record<string, string>>;
    readonly digests: Readonly<Record<string, string | null>>;
  }
  | {
    readonly form: 'shopify_product_metafields';
    readonly op: 'delete';
    readonly gid: string;
    readonly after: Readonly<Record<string, unknown>>;
    /** What the read just before the removal must find for each field: `metafieldsDelete` takes
     *  no digest, so this is compared by the writer, never sent. */
    readonly digests: Readonly<Record<string, string | null>>;
  }
  | {
    readonly form: 'shopify_product_translation';
    readonly op: 'register';
    readonly gid: string;
    /** Exactly one translation field and its text. */
    readonly after: Readonly<Record<string, unknown>>;
    readonly locale: string;
    /** The digest the read found for the text translated, by field. */
    readonly digests: Readonly<Record<string, string | null>>;
  }
  | {
    readonly form: 'shopify_product_translation';
    readonly op: 'remove';
    readonly gid: string;
    /** Exactly one translation field, its value `null`. */
    readonly after: Readonly<Record<string, unknown>>;
    readonly locale: string;
  };

/** Every write the engine's GraphQL client sends: a bulk run's, or one about the instance's own subscriptions. */
export type ShopifyGraphqlWrite = ShopifyWrite | ShopifyWebhookWrite;

/**
 * A webhook subscription the instance creates for one of its triggers, or deletes. Not a bulk
 * run's write: only the subscription grant (`withShopifyWebhookSubscription`) admits these bodies,
 * and only with the callback address it built itself.
 */
export type ShopifyWebhookWrite =
  | { readonly form: 'shopify_webhook_subscription'; readonly op: 'create'; readonly topic: WebhookTopic; readonly callbackUrl: string }
  | { readonly form: 'shopify_webhook_subscription'; readonly op: 'delete'; readonly gid: string };

/**
 * The subscription documents. One operation each, no fragment; only scalars are variables. The
 * create selects the new subscription's id and never its address; the list selects ids only, so
 * an answer never carries a callback URL (and with it a route token) into the engine.
 */
export const SHOPIFY_WEBHOOK_DOCUMENTS = Object.freeze({
  create: 'mutation($topic: WebhookSubscriptionTopic!, $uri: String!) { webhookSubscriptionCreate(topic: $topic, webhookSubscription: {uri: $uri}) { webhookSubscription { id } userErrors { field message } } }',
  delete: 'mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } } }',
  list: 'query($n: Int!) { webhookSubscriptions(first: $n) { nodes { id } pageInfo { hasNextPage } } }',
});

/** Subscriptions read in one list call: Shopify's maximum for `first`. A store with more is not read to its end. */
export const SHOPIFY_WEBHOOK_LIST_PAGE_SIZE = 250;

/** A topic as the Admin API's `WebhookSubscriptionTopic` enum names it. */
export function shopifyWebhookTopicEnum(topic: WebhookTopic): string {
  return topic.replace('/', '_').toUpperCase();
}

/** The create body, or null for a topic outside the list or an address that is not https. */
export function shopifyWebhookCreateBody(topic: WebhookTopic, callbackUrl: string): string | null {
  if (!isWebhookTopic(topic) || !/^https:\/\/[^\s"\\]+$/.test(callbackUrl)) return null;
  return JSON.stringify({ query: SHOPIFY_WEBHOOK_DOCUMENTS.create, variables: { topic: shopifyWebhookTopicEnum(topic), uri: callbackUrl } });
}

/** The delete body, or null for an id that is not a subscription's. */
export function shopifyWebhookDeleteBody(gid: string): string | null {
  if (!isWebhookSubscriptionId(gid)) return null;
  return JSON.stringify({ query: SHOPIFY_WEBHOOK_DOCUMENTS.delete, variables: { id: gid } });
}

/** The list body: ids only. */
export function shopifyWebhookListBody(): string {
  return JSON.stringify({ query: SHOPIFY_WEBHOOK_DOCUMENTS.list, variables: { n: SHOPIFY_WEBHOOK_LIST_PAGE_SIZE } });
}

/** What a write's trail line names: its form and target, never a body or an address. */
export function shopifyWriteDetail(write: ShopifyGraphqlWrite): string {
  if (write.form === 'shopify_webhook_subscription') return write.op === 'create' ? `${write.form} create ${write.topic}` : `${write.form} delete ${write.gid}`;
  return `${write.form} ${write.gid}`;
}

/** The body a write sends, built here from the form, the target and its after-state; null when they do not fit. */
export function shopifyWriteRequest(write: ShopifyGraphqlWrite): string | null {
  switch (write.form) {
    case 'shopify_media_alt': return shopifyMediaAltWriteBody(write.gid, write.after);
    case 'shopify_product': return shopifyProductWriteBody(write.gid, write.after);
    case 'shopify_product_metafields':
      return write.op === 'set'
        ? shopifyMetafieldSetBody(write.gid, write.after, write.types, write.digests)
        : shopifyMetafieldDeleteBody(write.gid, write.after);
    case 'shopify_product_translation':
      return write.op === 'register'
        ? shopifyTranslationRegisterBody(write.gid, write.after, write.locale, write.digests)
        : shopifyTranslationRemoveBody(write.gid, write.after, write.locale);
    case 'shopify_webhook_subscription':
      return write.op === 'create' ? shopifyWebhookCreateBody(write.topic, write.callbackUrl) : shopifyWebhookDeleteBody(write.gid);
  }
  return unknownForm(write);
}
