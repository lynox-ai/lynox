/**
 * A paginated GET list as the source of an external bulk run (PRD bulk-loop §3.2): the run's
 * targets are the elements of one list on its host, known only once the list is read.
 *
 * This module decides what a list source may be and what its pages turn into; it sends
 * nothing. Three rules carry it:
 *
 * - The ADDRESS the engine reads is built here, never taken from a source. The path is a
 *   plain one under the run's host; the query holds only the names of the list's form (a
 *   provider's documented filters, paging and order), each once, in a fixed order, with a
 *   value of a narrow alphabet. The model that plans a run chooses filter VALUES, never
 *   names: a name decides how a server routes the request, and which names a framework reads
 *   as a route or a method is not a closed set — so the open set is refused, not listed.
 * - A TARGET is `<list path>/<id>`, with the id taken from one top-level field of the
 *   element and held to the same narrow alphabet. No link the provider returns is followed or
 *   used as an address: that would let the provider's content decide where the run writes.
 * - Nothing of an element reaches the model or a log. What a page is decides a fixed reason.
 */
import { BULK_MAX_SOURCE_BYTES, BULK_MAX_TARGET_BYTES, BULK_MAX_TARGETS, BulkSourceError } from './bulk-plan.js';
import { readWithinBounds, walkHtml } from './html-tree.js';
import { externalTargetKey, isPlainObject, isScalar, BULK_WRITE_METHODS, type BulkWriteMethod, type ExternalImage } from './bulk-external.js';
import { isMailProviderTarget } from './bulk-mail-targets.js';
import { isShopifyTranslationLocale, isShopifyTranslationValue, shopifyTranslationKeyOf } from './shopify-translation-shape.js';
import { TRANSLATION_LANGUAGES, translationLanguageOf } from './bulk-judge-rule.js';
import { urlScanForms } from './url-scan-forms.js';
import type { BulkInvalidReason } from './bulk-ledger.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { LIST_QUERY_MAX } from '../tools/permission-guard.js';
import {
  SHOPIFY_ALT_MAX_CHARS, SHOPIFY_LIST_FILTER_KEYS, SHOPIFY_LIST_PAGE_SIZE, SHOPIFY_MEDIA_LIST_PAGE_SIZE, SHOPIFY_MEDIA_WRITABLE_FIELDS, SHOPIFY_METAFIELD_PAIRS_MAX, SHOPIFY_WRITABLE_FIELDS,
  shopifyMetafieldKeyOf,
  isShopifyAltLength, isShopifyFilterValue, isShopifyFilterValues, isShopifyListFilters, isShopifyStatusValues, isShopifyStoreHostName, isShopifyTitleValues, SHOPIFY_STATUS_REFUSAL, SHOPIFY_TITLE_REFUSAL, shopifyFilterListRefusal, shopifyFilterRefusal,
  type ShopifyListFilterValue, type ShopifyWriteForm,
} from './shopify-graphql.js';

/** One provider's list shape: the filters it documents, how it pages and how it orders. */
export interface BulkListFormSpec {
  /** The paths a list of this form lives at — anchored, no `.` segment, no `%`, no trailing
   *  slash. Its filter names mean what they mean only there: a form chosen for any path
   *  would make its names an allowlist everywhere. */
  readonly path: RegExp;
  /** Filter names the planner may give values for. */
  readonly filters: readonly string[];
  readonly pageParam: string;
  readonly perPageParam: string;
  readonly perPage: number;
  /** Fixed parameters that make paging stable: without an order, a page boundary moves. */
  readonly order: readonly (readonly [string, string])[];
  /** The parameter that narrows each element to its id field where the server honours it:
   *  what the list is read for is which targets exist, and the read-back of each target is a
   *  GET of its own. */
  readonly fieldsParam: string;
}

/**
 * The list forms a run can read. WooCommerce first: its REST API pages with `page` and
 * `per_page` (at most 100) and orders by any of a fixed set of fields; ordering by `id`
 * keeps an element from moving between pages while the list is read, unless one is deleted
 * or added at a position already passed. WooCommerce authenticates with a key pair, so it
 * needs no token renewal on the worker path: the key pair stays in the host's API profile.
 */
export const BULK_LIST_FORMS = {
  woocommerce: {
    // The products list: the filters below are the products list's own.
    path: /^\/wp-json\/wc\/v3\/products$/,
    filters: ['category', 'tag', 'status', 'sku', 'type', 'stock_status'],
    pageParam: 'page',
    perPageParam: 'per_page',
    perPage: 50,
    order: [['orderby', 'id'], ['order', 'asc']],
    // WordPress's REST `_fields`: a host that ignores it sends whole records, and the page and
    // byte caps still bound what is read.
    fieldsParam: '_fields',
  },
} as const satisfies Record<string, BulkListFormSpec>;
export type BulkListForm = keyof typeof BULK_LIST_FORMS;

/**
 * A Shopify store's products, read through its GraphQL API (`bulk-shopify.ts`). Not a row of
 * {@link BULK_LIST_FORMS}: it has no path, no query and no page number — its pages are asked
 * for by id, with documents of the engine's. Its source holds no path, `id` as the id field and
 * no write verb, and no filters: a list narrowed by filters is stored under
 * {@link SHOPIFY_FILTERED_LIST_FORM}.
 */
export const SHOPIFY_LIST_FORM = 'shopify';
/**
 * A Shopify list narrowed by `product_type`/`vendor`/`status` (PRD shopify-preset §22), as it is STORED.
 * The planner never names it: its input is `shopify` with `filters`. A form of its own so that an
 * engine from before the filter, which reads a `shopify` source as every product, refuses this
 * one (`isOfferedListSource`) instead of reading the whole store under a start given for a group.
 */
export const SHOPIFY_FILTERED_LIST_FORM = 'shopify_filtered';

/**
 * A Shopify store's product images, read like {@link SHOPIFY_LIST_FORM} — by product id, with
 * documents of the engine's — with each product's images as targets. A run of its own: one run
 * writes one form, so its probe and its apply grant are that form's (`shopify_media_alt`).
 */
export const SHOPIFY_MEDIA_LIST_FORM = 'shopify_media';

/**
 * A Shopify store's products, read like {@link SHOPIFY_LIST_FORM}, with metafields of `custom`
 * as the fields a run sets. A run of its own, written with `shopify_product_metafields`: each
 * field's type is the one its definition in the store holds, bound to the run at its preview.
 */
export const SHOPIFY_METAFIELDS_LIST_FORM = 'shopify_metafields';
/**
 * A Shopify store's products with their texts translated into one locale (the source's `locale`):
 * each text a target of its own (`shopifyTranslationTargetKey`), written with
 * `shopify_product_translation`. Planned only with a judge and a locale the code names a language
 * for (`parseShopifyTranslationListSource`), and none writes before the connection's grant and
 * confirmed text cover translations (`translationWriteAccess`).
 */
export const SHOPIFY_TRANSLATION_LIST_FORM = 'shopify_translation';
export type ShopifyListSourceForm = typeof SHOPIFY_LIST_FORM | typeof SHOPIFY_FILTERED_LIST_FORM | typeof SHOPIFY_MEDIA_LIST_FORM | typeof SHOPIFY_METAFIELDS_LIST_FORM | typeof SHOPIFY_TRANSLATION_LIST_FORM;
export type BulkListSourceForm = BulkListForm | ShopifyListSourceForm;

/** Whether `form` is one of a Shopify store's list forms as stored: its products, filtered or not, their images, or their metafields. */
export function isShopifyListForm(form: unknown): form is ShopifyListSourceForm {
  return form === SHOPIFY_LIST_FORM || form === SHOPIFY_FILTERED_LIST_FORM || form === SHOPIFY_MEDIA_LIST_FORM || form === SHOPIFY_METAFIELDS_LIST_FORM
    || form === SHOPIFY_TRANSLATION_LIST_FORM;
}

/** Elements that only hold text: a description built of these and nothing else shows only its text. */
const TEXT_ONLY_ELEMENTS: ReadonlySet<string> = new Set([
  'p', 'br', 'div', 'span', 'strong', 'em', 'b', 'i', 'u', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);
/** Text that shows nothing: white space, the no-break space, and the code points no font draws. */
const INVISIBLE_TEXT = /^[\s\u00a0\p{Default_Ignorable_Code_Point}]*$/u;
const HTML_NS = 'http://www.w3.org/1999/xhtml';

/**
 * Whether the HTML `value` shows nothing on a product page: its tree holds no text but white space,
 * and every element in it is a text element without attributes. Comments do not count. An image,
 * an embed or any attribute makes it not blank, so a description of one image stays allowed.
 * A value past the reading bounds ({@link readWithinBounds}) is not walked here and counts as not
 * blank: the markup check refuses such a value before it is written (`not_canonical`).
 */
export function isBlankHtml(value: string): boolean {
  const tree = readWithinBounds(value);
  if (tree === null) return false;
  return walkHtml(tree).every((node) =>
    node.kind === 'comment'
    || (node.kind === 'text' && INVISIBLE_TEXT.test(node.value))
    || (node.kind === 'element' && node.namespace === HTML_NS && TEXT_ONLY_ELEMENTS.has(node.name) && node.attrs.length === 0));
}

/**
 * Whether `value` is a product description no run may set: `null`, which Shopify ignores, or a text
 * that shows nothing (`isBlankHtml`), `""` among them, which clears the page
 * (PRD shopify-preset §16.8 M6b (iii)). Neither is a run's purpose, and an empty text from a model is
 * far more often its failure. On a Shopify products list only; an undo, which writes back a
 * before-image that was empty, does not ask.
 */
export function isEmptyShopifyDescription(form: BulkListSourceForm | null, field: string, value: unknown): boolean {
  return (form === SHOPIFY_LIST_FORM || form === SHOPIFY_FILTERED_LIST_FORM) && field === 'descriptionHtml'
    && (value === null || (typeof value === 'string' && isBlankHtml(value)));
}

/** The write form a Shopify list's targets are written with. */
export function shopifyWriteFormOfList(form: ShopifyListSourceForm): ShopifyWriteForm {
  switch (form) {
    case SHOPIFY_MEDIA_LIST_FORM: return 'shopify_media_alt';
    case SHOPIFY_METAFIELDS_LIST_FORM: return 'shopify_product_metafields';
    case SHOPIFY_TRANSLATION_LIST_FORM: return 'shopify_product_translation';
    case SHOPIFY_LIST_FORM: case SHOPIFY_FILTERED_LIST_FORM: return 'shopify_product';
  }
}

/** What a list source holds once checked: everything the engine needs to read and plan it. */
export interface BulkListSource {
  form: BulkListSourceForm;
  /** The list's path on the run's host: `/seg/seg`, no trailing slash, no query. Empty for Shopify. */
  path: string;
  /** Filter name → value, names from the form only. A list of values only in a Shopify list's
   *  filters (`ShopifyListFilterValue`); every other form takes one value each. */
  filters: Record<string, ShopifyListFilterValue>;
  /** The top-level field of an element that holds its id. */
  idField: string;
  /** The verb the targets are written with; null for a Shopify list, which is read only. */
  method: BulkWriteMethod | null;
  /** The after-state every listed target is planned with (until a judgement replaces it). */
  after: ExternalImage;
  /** The locale a translation list writes into ({@link SHOPIFY_TRANSLATION_LIST_FORM}); no other form has one. */
  locale?: string;
}

/** Shown with every list run where the owner starts or approves it (PRD bulk-loop §3.2): a
 *  list read page by page is not a snapshot. */
export const BULK_LIST_NOTE =
  'The list was read page by page, not at one instant: an element added, removed or re-sorted on the host while it ' +
  'was read can be missing from the targets, or listed once only though it moved.';

/** A value the engine puts into a query or an id into a path: nothing a parser could split. */
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** At most this many bytes of one page are read. */
export const BULK_LIST_PAGE_BYTES = 4 * 1024 * 1024;

/** Pages one list may take: enough for `BULK_MAX_TARGETS` elements, plus the short last one. */
export function maxListPages(form: BulkListSourceForm): number {
  // A media list's pages count products: its page cap is in products, as its cursor is.
  const perPage = form === SHOPIFY_MEDIA_LIST_FORM ? SHOPIFY_MEDIA_LIST_PAGE_SIZE
    : isShopifyListForm(form) ? SHOPIFY_LIST_PAGE_SIZE
      : BULK_LIST_FORMS[form].perPage;
  return Math.ceil(BULK_MAX_TARGETS / perPage) + 1;
}

/** Whether a list source is a Shopify store's products, filtered or not, or their images. */
export function isShopifyListSource(source: BulkListSource): boolean {
  return isShopifyListForm(source.form);
}

/** A Shopify product list's filters as the owner is shown them ({} for none), or null for any other list. */
export function shopifyListFiltersOf(list: { readonly source: BulkListSource } | null): Record<string, ShopifyListFilterValue> | null {
  if (list === null) return null;
  if (list.source.form === SHOPIFY_FILTERED_LIST_FORM) return { ...list.source.filters };
  // A store's products without a filter: none, but said, so the page can name what that reads —
  // every product in every status. Null stays for every list that is not a store's products.
  return list.source.form === SHOPIFY_LIST_FORM ? {} : null;
}

/** The cap on one page's body: the page cap, or what is left of the source's byte budget. */
export function listPageCap(bytesReadSoFar: number): number {
  return Math.max(0, Math.min(BULK_LIST_PAGE_BYTES, BULK_MAX_SOURCE_BYTES - bytesReadSoFar));
}

function isListForm(v: unknown): v is BulkListForm {
  return typeof v === 'string' && Object.hasOwn(BULK_LIST_FORMS, v);
}

/** Whether a stored list source is still one a run may read: its form is still offered and
 *  its path still that form's. A source planned before a form was narrowed is not. */
export function isOfferedListSource(source: BulkListSource): boolean {
  // Only a translation list names a locale: any other source that carries one was changed after it was planned.
  if (source.locale !== undefined && source.form !== SHOPIFY_TRANSLATION_LIST_FORM) return false;
  if (source.form === SHOPIFY_LIST_FORM) return source.path === '' && source.method === null && Object.keys(source.filters).length === 0;
  if (source.form === SHOPIFY_FILTERED_LIST_FORM) return source.path === '' && source.method === null && isShopifyListFilters(source.filters);
  // A media list reads every image: one stored with filters would be read past them.
  if (source.form === SHOPIFY_MEDIA_LIST_FORM) return source.path === '' && source.method === null && Object.keys(source.filters).length === 0;
  if (source.form === SHOPIFY_METAFIELDS_LIST_FORM) {
    return source.path === '' && source.method === null && Object.keys(source.filters).length === 0 && isShopifyMetafieldAfter(source.after);
  }
  if (source.form === SHOPIFY_TRANSLATION_LIST_FORM) {
    return source.path === '' && source.method === null && Object.keys(source.filters).length === 0
      && isShopifyTranslationLocale(source.locale) && isShopifyTranslationAfter(source.after);
  }
  if (!isOfferedListPath(source)) return false;
  const spec: BulkListFormSpec = BULK_LIST_FORMS[source.form as BulkListForm];
  // The filters by the rule `parseListSource` holds them to: a stored source cannot have been
  // planned with anything else, so one that carries more was changed after it was planned.
  return Object.entries(source.filters).every(
    ([name, value]) => spec.filters.includes(name) && typeof value === 'string' && TOKEN_RE.test(value));
}

/** Whether {@link listPageUrl} can build a stored source's address: its form has a spec and
 *  every filter holds one value. Whether the address is still one a run may read is
 *  {@link isOfferedListSource}'s question; this one only asks whether there is an address. */
export function hasListPageUrl(source: BulkListSource): boolean {
  return isListForm(source.form) && Object.values(source.filters).every((value) => typeof value === 'string');
}

/** Whether a stored source of a list form other than Shopify's still has a form that is offered
 *  and that form's path: one that has, and is still not offered, fails on its filters. */
export function isOfferedListPath(source: BulkListSource): boolean {
  return isListForm(source.form) && BULK_LIST_FORMS[source.form].path.test(source.path);
}

/**
 * Check a list source as the planner gave it. Throws {@link BulkSourceError} with a fixed
 * message; nothing of the input is echoed, since a refusal text is read by the model.
 * `scan` is the egress secret scan, run on the address and the after-state.
 */
export function parseListSource(host: string, input: unknown, method: BulkWriteMethod, scan: (text: string) => string | null, opts: { judged?: boolean } = {}): BulkListSource {
  if (!isPlainObject(input)) throw new BulkSourceError('source_list must be an object.');
  const form = input['form'] ?? 'woocommerce';
  if (form === SHOPIFY_LIST_FORM) return parseShopifyListSource(host, input, scan);
  if (form === SHOPIFY_MEDIA_LIST_FORM) return parseShopifyMediaListSource(host, input, scan);
  // A judged run's after is its rule's template (`judgeTemplate`), which only the judge's plan sets.
  if (form === SHOPIFY_METAFIELDS_LIST_FORM) return parseShopifyMetafieldListSource(host, input, scan, opts.judged === true);
  if (form === SHOPIFY_TRANSLATION_LIST_FORM) return parseShopifyTranslationListSource(host, input, scan, opts.judged === true);
  if (!isListForm(form)) throw new BulkSourceError(`source_list.form must be one of: ${[...Object.keys(BULK_LIST_FORMS), SHOPIFY_LIST_FORM, SHOPIFY_MEDIA_LIST_FORM, SHOPIFY_METAFIELDS_LIST_FORM, SHOPIFY_TRANSLATION_LIST_FORM].join(', ')}.`);
  const spec: BulkListFormSpec = BULK_LIST_FORMS[form];

  const path = input['path'];
  if (typeof path !== 'string') throw new BulkSourceError('source_list.path must be the list\'s path, such as /wp-json/wc/v3/products.');
  const listUrl = `https://${host}${path}`;
  // The same rules a written target is held to, on the address the list is read at. Under
  // today's only form its path rule below is stricter still; this one holds for any form.
  if (externalTargetKey(host, listUrl) !== listUrl) throw new BulkSourceError('source_list.path is not a plain path on target_host.');
  // Before the form's own path rule, so that this refusal holds whatever a form admits.
  if (isMailProviderTarget(listUrl)) throw new BulkSourceError('A bulk run does not read or write a mail provider\'s API.');
  if (!spec.path.test(path)) throw new BulkSourceError(`source_list.path is not a list of the form ${form}.`);

  const rawFilters = input['filters'] ?? {};
  if (!isPlainObject(rawFilters)) throw new BulkSourceError('source_list.filters must be an object of filter names and values.');
  const filters: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawFilters)) {
    if (!spec.filters.includes(name)) {
      throw new BulkSourceError(`source_list.filters may only use: ${spec.filters.join(', ')}.`);
    }
    const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    if (typeof text !== 'string' || !TOKEN_RE.test(text)) {
      throw new BulkSourceError('A source_list filter value must be 1–64 letters, digits, - or _.');
    }
    filters[name] = text;
  }

  const idField = input['id_field'] ?? 'id';
  if (typeof idField !== 'string' || !FIELD_RE.test(idField)) throw new BulkSourceError('source_list.id_field must be one top-level field name.');

  if (!(BULK_WRITE_METHODS as readonly string[]).includes(method)) throw new BulkSourceError('write_method must be PATCH, PUT or POST.');

  const after = checkAfter(input['after'], idField, scan);

  const source: BulkListSource = { form, path, filters, idField, method, after };
  // The first page's address is what every page's address is, but for the page number.
  if (urlScanForms(listPageUrl(host, source, 1)).some((f) => scan(f) !== null)) {
    throw new BulkSourceError('The list address looks like it carries a credential.');
  }
  // The longest page address must be one the read grant admits, or the list would stop
  // partway through at the page whose number made it too long.
  const longest = listPageUrl(host, source, maxListPages(form));
  if (longest.length - longest.indexOf('?') - 1 > LIST_QUERY_MAX) {
    throw new BulkSourceError('source_list.filters and id_field make the list address too long.');
  }
  return source;
}

/**
 * A Shopify list source as the planner gave it: on a store host, the products — every one, or
 * those of one product type, vendor and/or status — and no path or id field. A filter value is taken
 * as written or refused, never rewritten ({@link isShopifyFilterValue}). The after-state may
 * only name the fields the write document sets ({@link SHOPIFY_WRITABLE_FIELDS}). Checked like any
 * list's after-state otherwise. A judge's template (every field `null`) and a stored source pass
 * here too, so an empty description is refused where the planner writes one, in `bulk_plan`
 * ({@link isEmptyShopifyDescription}), and where a verdict sets one, at the step that settles it
 * (`emptiesDescription`, `bulk-judge.ts`).
 */
function parseShopifyListSource(host: string, input: Record<string, unknown>, scan: (text: string) => string | null): BulkListSource {
  if (!isShopifyStoreHostName(host)) throw new BulkSourceError('source_list.form shopify reads a store: target_host must be <store>.myshopify.com.');
  for (const key of ['path', 'id_field']) {
    if (input[key] !== undefined) throw new BulkSourceError(`source_list.${key} is not given for form shopify: it reads the store's products.`);
  }
  const filters = parseShopifyFilters(input['filters'], scan);
  const after = checkAfter(input['after'], 'id', scan);
  if (!Object.keys(after).every((k) => SHOPIFY_WRITABLE_FIELDS.includes(k))) {
    throw new BulkSourceError(`source_list.after may only set: ${SHOPIFY_WRITABLE_FIELDS.join(', ')}.`);
  }
  // The write document takes text or null only: a number would fail every target at apply.
  if (!Object.values(after).every((v) => v === null || typeof v === 'string')) {
    throw new BulkSourceError('source_list.after may only hold text or null for form shopify: the store takes its product fields as text.');
  }
  // A filtered list is stored under its own form, so an older engine refuses it (SHOPIFY_FILTERED_LIST_FORM).
  const form = Object.keys(filters).length > 0 ? SHOPIFY_FILTERED_LIST_FORM : SHOPIFY_LIST_FORM;
  return { form, path: '', filters, idField: 'id', method: null, after };
}

/**
 * A Shopify list's filters as the planner gave them: absent for every product; otherwise an
 * object naming `product_type`, `vendor`, `status` or several, or `title` alone, each value one its
 * rule takes. An empty object or an empty value is refused, never read as "no filter": that would turn a run over
 * one group into a run over the whole store.
 */
function parseShopifyFilters(raw: unknown, scan: (text: string) => string | null): Record<string, ShopifyListFilterValue> {
  if (raw === undefined) return {};
  const allowed = SHOPIFY_LIST_FILTER_KEYS.join(', ');
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) {
    throw new BulkSourceError(`source_list.filters for form shopify must name one or more of ${allowed}.`);
  }
  const filters: Record<string, ShopifyListFilterValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(SHOPIFY_LIST_FILTER_KEYS as readonly string[]).includes(key)) throw new BulkSourceError(`source_list.filters for form shopify may only use: ${allowed}.`);
    // A status is one of three words, as the store's search spells them: no free text under this key.
    if (key === 'status') {
      if (!isShopifyStatusValues(value)) throw new BulkSourceError(SHOPIFY_STATUS_REFUSAL);
      filters[key] = typeof value === 'string' ? value : [...(value as string[])];
      continue;
    }
    // One value, or a list of them taken as written, in the planner's order: never folded to one
    // value, never deduplicated, never trimmed — a list the rule refuses is refused whole.
    if (Array.isArray(value)) {
      for (const v of value) {
        if (!isShopifyFilterValue(v)) throw new BulkSourceError(shopifyFilterRefusal(key));
        if (scan(v) !== null) throw new BulkSourceError(`source_list.filters.${key} holds something that looks like a credential.`);
      }
      // Its size and its duplicates: after each value, so a refused value is named as such.
      // A few products by title, never a group's worth: its own rule and cap, not the groups' list size.
      if (key === 'title' && !isShopifyTitleValues(value)) throw new BulkSourceError(SHOPIFY_TITLE_REFUSAL);
      if (!isShopifyFilterValues(value)) throw new BulkSourceError(shopifyFilterListRefusal(key));
      filters[key] = [...(value as string[])];
      continue;
    }
    if (!isShopifyFilterValue(value)) throw new BulkSourceError(shopifyFilterRefusal(key));
    if (scan(value) !== null) throw new BulkSourceError(`source_list.filters.${key} holds something that looks like a credential.`);
    filters[key] = value;
  }
  // A title names the run's products by itself: a group or a status beside it is refused, not dropped.
  if (filters['title'] !== undefined && Object.keys(filters).length > 1) throw new BulkSourceError(SHOPIFY_TITLE_REFUSAL);
  return filters;
}

/**
 * A Shopify media list source as the planner gave it: on a store host, the images of its
 * products, nothing else to choose. The after-state sets `alt` only, as text Shopify stores: at
 * most {@link SHOPIFY_ALT_MAX_CHARS} characters, and `null` as `""` — Shopify ignores a written
 * `null`, and the empty string is what clears it (PRD shopify-preset §16.8 M9).
 */
function parseShopifyMediaListSource(host: string, input: Record<string, unknown>, scan: (text: string) => string | null): BulkListSource {
  if (!isShopifyStoreHostName(host)) throw new BulkSourceError('source_list.form shopify_media reads a store: target_host must be <store>.myshopify.com.');
  for (const key of ['path', 'filters', 'id_field']) {
    if (input[key] !== undefined) throw new BulkSourceError(`source_list.${key} is not given for form shopify_media: it reads the images of the store's products.`);
  }
  const checked = checkAfter(input['after'], 'id', scan, PLACEHOLDER_REFUSAL_MEDIA);
  if (!Object.keys(checked).every((k) => SHOPIFY_MEDIA_WRITABLE_FIELDS.includes(k))) {
    throw new BulkSourceError(`source_list.after may only set: ${SHOPIFY_MEDIA_WRITABLE_FIELDS.join(', ')}.`);
  }
  const alt = checked['alt'];
  if (alt !== null && typeof alt !== 'string') throw new BulkSourceError('source_list.after.alt must be text, or null to clear it.');
  if (typeof alt === 'string' && !isShopifyAltLength(alt)) {
    throw new BulkSourceError(`source_list.after.alt is longer than the ${String(SHOPIFY_ALT_MAX_CHARS)} characters Shopify stores.`);
  }
  return { form: SHOPIFY_MEDIA_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { alt: alt ?? '' } };
}

/**
 * Whether `after` is a metafield run's after-state: 1 to {@link SHOPIFY_METAFIELD_PAIRS_MAX}
 * metafields of `custom` the engine writes, each set to text that is not empty — Shopify refuses
 * an empty value (measured), and clearing a field is not a plan's to do. A judged run's is its
 * rule's template instead (`judgeTemplate`): every field null until its verdict. `judged`
 * undefined takes either, as a stored source is read without its run's rule.
 */
function isShopifyMetafieldAfter(after: Readonly<Record<string, unknown>>, judged?: boolean): boolean {
  const fields = Object.keys(after);
  if (fields.length === 0 || fields.length > SHOPIFY_METAFIELD_PAIRS_MAX || fields.some((f) => shopifyMetafieldKeyOf(f) === null)) return false;
  const set = fields.every((f) => typeof after[f] === 'string' && after[f] !== '');
  const template = fields.every((f) => after[f] === null);
  return judged === undefined ? set || template : judged ? template : set;
}

/**
 * Whether `after` is a translation list's after-state: one or more of its texts
 * (`tr_title`, `tr_meta_title`, `tr_meta_description`, `tr_body_html`), each a text within its key's bound, or each
 * `null` for a template a judge fills.
 */
function isShopifyTranslationAfter(after: Readonly<Record<string, unknown>>): boolean {
  const fields = Object.keys(after);
  const keys = fields.map(shopifyTranslationKeyOf);
  if (fields.length === 0 || keys.some((k) => k === null)) return false;
  const set = fields.every((f, i) => isShopifyTranslationValue(keys[i] as string, after[f]));
  const template = fields.every((f) => after[f] === null);
  return set || template;
}

/**
 * A translation list as the planner gave it: on a store host, one of every product's title, SEO
 * texts and description translated into one locale the code names a language for ({@link TRANSLATION_LANGUAGES}),
 * each text decided by a judge. Never a template: one text the owner confirmed would be written
 * as the translation of every product. Planning opens no write: a run writes only once the
 * connection's grant and confirmed text cover translations (`translationWriteAccess`, bulk-apply.ts).
 */
function parseShopifyTranslationListSource(host: string, input: Record<string, unknown>, scan: (text: string) => string | null, judged: boolean): BulkListSource {
  if (!isShopifyStoreHostName(host)) throw new BulkSourceError('source_list.form shopify_translation reads a store: target_host must be <store>.myshopify.com.');
  for (const key of ['path', 'filters', 'id_field']) {
    if (input[key] !== undefined) throw new BulkSourceError(`source_list.${key} is not given for form shopify_translation: it reads the store's products.`);
  }
  if (!judged) throw new BulkSourceError('source_list.form shopify_translation is planned with a judge: each product\'s text is translated on its own, never set to one text.');
  const locale = input['locale'];
  if (typeof locale !== 'string' || !isShopifyTranslationLocale(locale) || translationLanguageOf(locale) === null) {
    throw new BulkSourceError(`source_list.locale must be one of: ${Object.keys(TRANSLATION_LANGUAGES).join(', ')}.`);
  }
  const checked = checkAfter(input['after'], 'id', scan);
  if (!isShopifyTranslationAfter(checked) || !Object.values(checked).every((v) => v === null)) {
    throw new BulkSourceError('source_list.after may only name tr_title, tr_meta_title, tr_meta_description and tr_body_html, as the judge\'s template.');
  }
  // Each text is a target of its own, and a verdict is written only for its target's own field: a
  // run of several fields would show the judge fields its target does not translate.
  if (Object.keys(checked).length !== 1) {
    throw new BulkSourceError('A shopify_translation run translates one field: plan one run per field (tr_title, tr_meta_title, tr_meta_description or tr_body_html), one after another.');
  }
  return { form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { ...checked }, locale };
}

/**
 * A metafield list as the planner gave it: a store's products, each set to the same metafield
 * values. Which type each is written as is not the planner's to say: the preview reads it from
 * the store's definition and binds it to the run.
 */
function parseShopifyMetafieldListSource(host: string, input: Record<string, unknown>, scan: (text: string) => string | null, judged: boolean): BulkListSource {
  if (!isShopifyStoreHostName(host)) throw new BulkSourceError('source_list.form shopify_metafields reads a store: target_host must be <store>.myshopify.com.');
  for (const key of ['path', 'filters', 'id_field']) {
    if (input[key] !== undefined) throw new BulkSourceError(`source_list.${key} is not given for form shopify_metafields: it reads the store's products.`);
  }
  const checked = checkAfter(input['after'], 'id', scan);
  if (!isShopifyMetafieldAfter(checked, judged)) {
    throw new BulkSourceError(`source_list.after may only set 1 to ${String(SHOPIFY_METAFIELD_PAIRS_MAX)} metafields of the store's own namespace, named metafield:custom.<key> (lower-case letters, digits and _), each to text that is not empty.`);
  }
  return { form: SHOPIFY_METAFIELDS_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { ...checked } };
}

/** A list's after-state, checked: a non-empty object of scalars, not the id field, within the
 *  byte cap, and nothing the egress scan takes for a credential. */
function checkAfter(after: unknown, idField: string, scan: (text: string) => string | null, placeholderRefusal = PLACEHOLDER_REFUSAL): ExternalImage {
  if (!isPlainObject(after) || Object.keys(after).length === 0) throw new BulkSourceError('source_list.after must be a non-empty object of the fields to set.');
  if (!Object.values(after).every(isScalar)) throw new BulkSourceError('source_list.after may only hold text, numbers, true/false or null.');
  // A run that rewrote the field it identifies its targets by could not check that the
  // target it read back is the one it listed.
  if (Object.hasOwn(after, idField)) throw new BulkSourceError('source_list.after must not set the id field.');
  const afterText = JSON.stringify(after);
  if (Buffer.byteLength(afterText, 'utf8') > BULK_MAX_TARGET_BYTES) throw new BulkSourceError('source_list.after is too large.');
  if (scan(afterText) !== null) throw new BulkSourceError('source_list.after holds something that looks like a credential.');
  if (Object.values(after).some((v) => typeof v === 'string' && PLACEHOLDER_RE.test(v))) throw new BulkSourceError(placeholderRefusal);
  return after as ExternalImage;
}

/**
 * A placeholder in a list's after-state: `{{ … }}`, `{% … %}`, `${ … }`, `<% … %>`, `%%name%%` or
 * `{name}` (also `{$name}`, `{0}`, `{Größe}`, `{product-name}`, `{product name}`).
 * Nothing fills it in: the after-state is written as it stands into every target, so a model that
 * meant "each product's own name" would write the placeholder itself into the whole store. Refused
 * on the syntax, not on a guess at the intent — a text that really holds such braces is rare in a
 * field written to every target, and a judge can still write it.
 */
// No `\s*` before the closing brace: the name may hold spaces, and two runs that both take them
// would backtrack quadratically on a long unclosed brace.
const PLACEHOLDER_RE = /\{\{|\{%|\$\{|<%|%%[\p{L}\p{N}_]+%%|\{\s*\$?[\p{L}\p{N}_][\p{L}\p{N}_. -]*\}/u;
export const PLACEHOLDER_REFUSAL =
  'source_list.after holds a placeholder such as {{name}} or {title}: a list\'s after is written as it stands into every target, and nothing fills it in. ' +
  'Give the literal text; for a value that differs per target, use a judge where the form takes one. ' +
  'If the user wants such braces as literal text, plan a judge whose rule gives that exact text, or tell the user in one sentence that a fixed text cannot hold them; never drop the braces without saying so.';
/** Form shopify_media takes no judge: there is no way to a per-image text, and saying so saves the retry. */
export const PLACEHOLDER_REFUSAL_MEDIA =
  'source_list.after holds a placeholder such as {{name}} or {title}: a list\'s after is written as it stands into every target, and nothing fills it in. ' +
  'Form shopify_media writes one alt text into every image and takes no judge: give that one text, without such braces. ' +
  'If the user wanted a different alt text per image, or braces as literal text, tell them in one sentence that this run cannot do that.';

/** A filter value of a list form other than Shopify's, which parses one value each: a list there
 *  is a source no parse built, so it throws rather than reach an address or a grant. */
function oneValue(value: ShopifyListFilterValue): string {
  if (typeof value !== 'string') throw new RangeError('only a Shopify list takes a list of filter values');
  return value;
}

/**
 * The address of one page. Built here, in a fixed order — filters by name, then the form's
 * order, page size and page — from values {@link parseListSource} checked, so it holds
 * nothing a server could read as another parameter.
 */
export function listPageUrl(host: string, source: BulkListSource, page: number): string {
  if (isShopifyListForm(source.form)) throw new RangeError('a Shopify list has no page address');
  if (!Number.isSafeInteger(page) || page < 1 || page > maxListPages(source.form)) throw new RangeError('page out of range');
  const spec: BulkListFormSpec = BULK_LIST_FORMS[source.form];
  const pairs: [string, string][] = Object.keys(source.filters).sort().map((n) => [n, oneValue(source.filters[n]!)]);
  pairs.push(...spec.order.map(([n, v]): [string, string] => [n, v]));
  const fields = listFieldsValue(source);
  if (fields !== null) pairs.push([spec.fieldsParam, fields]);
  pairs.push([spec.perPageParam, String(spec.perPage)], [spec.pageParam, String(page)]);
  return `https://${host}${source.path}?${pairs.map(([n, v]) => `${n}=${v}`).join('&')}`;
}

/**
 * The contract a list is read under, stored with the run and shown to the owner before the
 * read starts: GET on the list's path on its host, nothing else. The query its pages carry is
 * granted only on an in-memory copy (`withListQuery` with {@link listQueryParams}). A Shopify
 * list's contract names no path: its reads are granted on an in-memory copy too, by the exact
 * bodies the engine builds for them (`withShopifyRead`), and it grants no write verb.
 */
export function listReadContract(host: string, source: BulkListSource): CapabilityContract {
  return {
    version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
    hostPatterns: [host], pathPatterns: isShopifyListForm(source.form) ? [] : [source.path], paramConstraints: {},
  };
}

/** The query names a page address may carry, each with the values it may take; none for a
 *  Shopify list, whose pages carry no query. */
export function listQueryParams(source: BulkListSource): Record<string, { enum?: string[]; regex?: string }> | undefined {
  if (isShopifyListForm(source.form)) return undefined;
  const spec: BulkListFormSpec = BULK_LIST_FORMS[source.form];
  const out: Record<string, { enum?: string[]; regex?: string }> = {};
  for (const [n, v] of Object.entries(source.filters)) out[n] = { enum: [oneValue(v)] };
  for (const [n, v] of spec.order) out[n] = { enum: [v] };
  const fields = listFieldsValue(source);
  if (fields !== null) out[spec.fieldsParam] = { enum: [fields] };
  out[spec.perPageParam] = { enum: [String(spec.perPage)] };
  // Exactly the pages the engine may ask for: a pattern over the digits would grant more.
  out[spec.pageParam] = { enum: Array.from({ length: maxListPages(source.form) }, (_, i) => String(i + 1)) };
  return out;
}

/** A field name the fields parameter may carry: a plain lower-case name. One starting with `_`
 *  is a server's own (`_links`, `_embedded`), and naming it there can make the server add
 *  linked records to the page — the opposite of what the parameter is for. */
const FIELDS_VALUE_RE = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * The value of the form's fields parameter for this list, or null when the id field is not a
 * plain name: then no fields parameter is sent, and whole records come back, bounded by the
 * page and byte caps. One answer for both the page address and its grant.
 */
export function listFieldsValue(source: BulkListSource): string | null {
  return FIELDS_VALUE_RE.test(source.idField) ? source.idField : null;
}

/** A page as read: its elements, or `null` when it is not a JSON array. */
export function listPageElements(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

/** An element's id as the text it is addressed by, or why it has none. */
export function listItemId(element: unknown, idField: string): { id: string } | { invalid: BulkInvalidReason } {
  if (!isPlainObject(element)) return { invalid: 'list_item_not_object' };
  if (!Object.hasOwn(element, idField)) return { invalid: 'list_item_no_id' };
  const raw = element[idField];
  // A number only while it is exact: past 2^53 it is a neighbour's id, and `1e21` renders
  // as `1e+21`. The rendered text is checked again either way.
  const text = typeof raw === 'number' ? (Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : null) : typeof raw === 'string' ? raw : null;
  if (text === null || !ID_RE.test(text)) return { invalid: 'list_item_bad_id' };
  return { id: text };
}

/**
 * The target an element names: `<list path>/<id>` on the host, or why it names none. The
 * prefix check below cannot fail for an id {@link listItemId} accepted; it stands so that a
 * later change to how a key is built cannot make a key leave the list (PRD bulk-loop §3.2).
 */
export function listItemKey(host: string, source: BulkListSource, element: unknown): { key: string; id: string } | { invalid: BulkInvalidReason } {
  const got = listItemId(element, source.idField);
  if ('invalid' in got) return got;
  const key = externalTargetKey(host, `https://${host}${source.path}/${got.id}`);
  if (key === null) return { invalid: 'list_item_bad_id' };
  if (!isUnderList(host, source, key)) return { invalid: 'list_item_outside_list' };
  return { key, id: got.id };
}

/** Whether `key` is exactly one segment below the list's path on its host. */
export function isUnderList(host: string, source: BulkListSource, key: string): boolean {
  let url: URL;
  try {
    url = new URL(key);
  } catch {
    return false;
  }
  if (url.hostname !== host || url.search !== '' || url.hash !== '') return false;
  const prefix = `${source.path}/`;
  const rest = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : null;
  return rest !== null && rest !== '' && !rest.includes('/');
}

/** Whether a target read back is the element that was listed: the same id in the same field. */
export function isSameListItem(value: unknown, idField: string, id: string): boolean {
  const got = listItemId(value, idField);
  return 'id' in got && got.id === id;
}
